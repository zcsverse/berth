//! 原生通用浏览器 Tab（基于 Tauri 3 CEF Child WebView）。
//!
//! - 所有浏览器 Tab 共享同一套持久化登录态/Cookie（像日常浏览器一样，全项目通用）。
//! - 拦截 `target="_blank"`，经 `browser://open-tab` 在 Berth 内打开新 Tab。
//! - 提供 `eval` / `snapshot` / `console` / `click` / `fill` / `fetch_rendered`，
//!   供前端工具栏、Agent MCP 与智能搜索复用。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager,
    WebviewBuilder, WebviewUrl,
};
use tauri_runtime_cef::{
    allocate_devtools_message_id, AsCefWebviewDispatcher, DevToolsProtocol, WebviewCefExt,
};

use crate::app_error::AppCommandError;

const MAIN_WINDOW: &str = "main";
const DEFAULT_EVAL_TIMEOUT_MS: u64 = 10_000;
const MAX_FETCH_TIMEOUT_MS: u64 = 30_000;
const LABEL_PREFIX: &str = "browser-tab-";

/// 注入到每个浏览器 Tab 的极轻量脚本：捕获 console.error / console.warn / 未捕获异常。
const CONSOLE_INIT_SCRIPT: &str = r#"
(() => {
  if (window.__berthConsoleHooked) return;
  window.__berthConsoleHooked = true;
  const logs = [];
  const MAX = 100;
  const push = (level, args) => {
    try {
      const text = Array.from(args).map((item) => {
        if (typeof item === "string") return item;
        if (item instanceof Error) return item.stack || item.message;
        try { return JSON.stringify(item); } catch { return String(item); }
      }).join(" ");
      logs.push({ level, text: text.slice(0, 2000), at: Date.now() });
      if (logs.length > MAX) logs.shift();
    } catch {}
  };
  for (const level of ["error", "warn"]) {
    const orig = console[level];
    console[level] = function (...args) {
      push(level, args);
      return orig ? orig.apply(this, args) : undefined;
    };
  }
  window.addEventListener("error", (e) => {
    push("error", [e.message || "Script error", e.filename ? `${e.filename}:${e.lineno}` : ""]);
  });
  window.addEventListener("unhandledrejection", (e) => {
    push("error", ["Unhandled rejection:", e.reason]);
  });
  window.__berthReadConsole = () => logs.slice();
})();
"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserTabMeta {
    tab_id: String,
    label: String,
    url: String,
    title: String,
    /// 用户界面上当前可见（Agent 只能点击/填写可见 Tab）。
    visible: bool,
    /// 当前逻辑视口宽高（用于远程画面坐标换算）。
    width: f64,
    height: f64,
    /// 远程端最近一次截图/输入的时间；有值表示桌面没显示它、正被放在屏幕外供远程使用。
    #[serde(skip)]
    remote_seen: Option<Instant>,
    /// 已施加到原生 WebView 上的状态，只由 [`apply_native_state`] 读写；`None` 表示未知（刚创建）。
    #[serde(skip)]
    applied: Option<NativeState>,
}

/// 桌面界面给出的期望位置（逻辑像素 x, y, width, height）。
type DesktopRect = (f64, f64, f64, f64);

/// 桌面界面对某个 Tab 的期望摆放。`seq` 由前端单调递增，后端只接受更新的，
/// 命令并发执行、到达乱序时以前端最后一次给出的为准。
#[derive(Debug, Default)]
struct DesktopPlacement {
    seq: u64,
    rect: Option<DesktopRect>,
}

/// 原生 WebView 的显示状态。
#[derive(Debug, Clone, Copy, PartialEq)]
enum NativeState {
    Hidden,
    Desktop(DesktopRect),
    /// 桌面没显示、远程端正在用：放在屏幕外保持映射。
    Offscreen(f64, f64),
}

type CdpPendingMap = Mutex<HashMap<i32, tokio::sync::oneshot::Sender<Result<Value, String>>>>;

static TABS: OnceLock<Mutex<HashMap<String, BrowserTabMeta>>> = OnceLock::new();
// 独立于 TABS：前端的摆放可能早于 WebView 创建到达，不能因为 Tab 还没建好就丢掉。
// ponytail: Tab 关闭后才迟到的摆放会留下一条几十字节的记录，按 Tab 数量计，不回收。
static PLACEMENTS: OnceLock<Mutex<HashMap<String, DesktopPlacement>>> = OnceLock::new();
static CDP_OBSERVERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static CDP_PENDING: OnceLock<CdpPendingMap> = OnceLock::new();

fn tabs_map() -> &'static Mutex<HashMap<String, BrowserTabMeta>> {
    TABS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn placements() -> &'static Mutex<HashMap<String, DesktopPlacement>> {
    PLACEMENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cdp_observers() -> &'static Mutex<HashSet<String>> {
    CDP_OBSERVERS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn cdp_pending() -> &'static CdpPendingMap {
    CDP_PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 记录桌面期望摆放；`seq` 不比已记录的新就丢弃并返回 false。不带 `seq`（Agent 隐藏创建）总是接受。
fn set_desktop_placement(tab_id: &str, seq: Option<u64>, rect: Option<DesktopRect>) -> bool {
    let Ok(mut map) = placements().lock() else {
        return false;
    };
    let placement = map.entry(tab_id.to_owned()).or_default();
    if let Some(seq) = seq {
        if seq <= placement.seq {
            return false;
        }
        placement.seq = seq;
    }
    placement.rect = rect;
    true
}

fn desktop_rect(tab_id: &str) -> Option<DesktopRect> {
    placements()
        .lock()
        .ok()
        .and_then(|map| map.get(tab_id).and_then(|placement| placement.rect))
}

fn rect_from_args(
    args: &BrowserActionArgs,
    default_width: f64,
    default_height: f64,
) -> Option<DesktopRect> {
    let width = args.width.unwrap_or(default_width);
    let height = args.height.unwrap_or(default_height);
    (args.visible.unwrap_or(true) && width >= 4.0 && height >= 4.0)
        .then(|| (args.x.unwrap_or(0.0), args.y.unwrap_or(0.0), width, height))
}

/// 期望状态：桌面摆放优先，其次远程在用（屏幕外），否则隐藏。
fn desired_native_state(tab_id: &str, meta: &BrowserTabMeta) -> NativeState {
    if let Some(rect) = desktop_rect(tab_id) {
        NativeState::Desktop(rect)
    } else if meta.remote_seen.is_some() {
        NativeState::Offscreen(meta.width, meta.height)
    } else {
        NativeState::Hidden
    }
}

/// 原生 WebView 显隐与位置的唯一写入口。在主线程执行、执行时才读最新期望状态，
/// 所以调用多少次、以什么顺序到达都收敛到同一结果；与上次施加的相同则不动原生视图。
fn apply_native_state<R: tauri::Runtime>(app: &AppHandle<R>, tab_id: &str) {
    let main_app = app.clone();
    let tab_id = tab_id.to_owned();
    let _ = app.run_on_main_thread(move || {
        let Ok(webview) = get_child_webview(&main_app, &tab_id) else {
            return;
        };
        let (desired, previous) = {
            let Ok(mut map) = tabs_map().lock() else {
                return;
            };
            let Some(meta) = map.get_mut(&tab_id) else {
                return;
            };
            let desired = desired_native_state(&tab_id, meta);
            if meta.applied == Some(desired) {
                return;
            }
            let previous = meta.applied.replace(desired);
            meta.visible = matches!(desired, NativeState::Desktop(_));
            if let NativeState::Desktop((_, _, width, height)) = desired {
                meta.width = width;
                meta.height = height;
                meta.remote_seen = None;
            }
            (desired, previous)
        };
        // 已显示着就不重复 show，避免反复触发 was_hidden(0) / XMapWindow
        let was_shown = matches!(
            previous,
            Some(NativeState::Desktop(_) | NativeState::Offscreen(..))
        );
        match desired {
            NativeState::Hidden => {
                let _ = webview.hide();
            }
            NativeState::Desktop((x, y, width, height)) => {
                let _ = webview.set_bounds(make_bounds(x, y, width, height));
                if !was_shown {
                    let _ = webview.show();
                }
                raise_browser_overlays(&main_app);
            }
            NativeState::Offscreen(width, height) => {
                let _ = webview.set_bounds(make_offscreen_bounds(width, height));
                if !was_shown {
                    let _ = webview.show();
                }
            }
        }
    });
}

/// 为指定 WebView 注册一次性的 CDP 结果分发监听（重复调用幂等）。
fn ensure_cdp_observer<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    tab_id: &str,
) -> Result<(), AppCommandError>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let already = cdp_observers()
        .lock()
        .map(|set| set.contains(tab_id))
        .unwrap_or(false);
    if already {
        return Ok(());
    }
    webview
        .on_dev_tools_protocol(|protocol| {
            if let DevToolsProtocol::MethodResult {
                message_id,
                success,
                result,
            } = protocol
            {
                let tx = cdp_pending()
                    .lock()
                    .ok()
                    .and_then(|mut map| map.remove(&message_id));
                if let Some(tx) = tx {
                    let parsed = if result.is_empty() {
                        Value::Object(Default::default())
                    } else {
                        serde_json::from_slice(&result).unwrap_or_else(|_| {
                            Value::String(String::from_utf8_lossy(&result).into_owned())
                        })
                    };
                    if success {
                        let _ = tx.send(Ok(parsed));
                    } else {
                        let _ = tx.send(Err(parsed.to_string()));
                    }
                }
            }
        })
        .map_err(|e| AppCommandError::task_execution_failed(format!("cdp observer failed: {e}")))?;
    if let Ok(mut set) = cdp_observers().lock() {
        set.insert(tab_id.to_owned());
    }
    Ok(())
}

/// 发送单条 CDP 方法调用并异步等待返回结果。
async fn cdp_call<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    tab_id: &str,
    method: &str,
    params: Value,
    timeout_ms: u64,
) -> Result<Value, AppCommandError>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    ensure_cdp_observer(webview, tab_id)?;
    let message_id = allocate_devtools_message_id()
        .map_err(|e| AppCommandError::task_execution_failed(format!("cdp id failed: {e}")))?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    if let Ok(mut map) = cdp_pending().lock() {
        map.insert(message_id, tx);
    }
    let payload = json!({
        "id": message_id,
        "method": method,
        "params": params,
    });
    let bytes = serde_json::to_vec(&payload)
        .map_err(|e| AppCommandError::task_execution_failed(format!("cdp encode failed: {e}")))?;
    if let Err(err) = webview.send_dev_tools_message(&bytes) {
        if let Ok(mut map) = cdp_pending().lock() {
            map.remove(&message_id);
        }
        return Err(AppCommandError::task_execution_failed(format!(
            "cdp send failed: {err}"
        )));
    }
    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(Ok(value))) => Ok(value),
        Ok(Ok(Err(err))) => Err(AppCommandError::task_execution_failed(format!(
            "cdp `{method}` error: {err}"
        ))),
        Ok(Err(_)) => Err(AppCommandError::task_execution_failed(format!(
            "cdp `{method}` channel closed"
        ))),
        Err(_) => {
            if let Ok(mut map) = cdp_pending().lock() {
                map.remove(&message_id);
            }
            Err(AppCommandError::task_execution_failed(format!(
                "cdp `{method}` timed out"
            )))
        }
    }
}

/// 用户界面上是否摆着这个 Tab（以期望状态为准，不等原生视图施加完）。
fn tab_visible(tab_id: &str) -> bool {
    desktop_rect(tab_id).is_some()
}

/// Linux X11 下在主线程队列尾部把可见的浏览器子 WebView 提到 `main` 之上，
/// 确保排在刚发出的 `set_bounds` / `show` / `reload` 之后生效。
fn raise_browser_overlays<R: tauri::Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "linux")]
    {
        let app_clone = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = app_clone.get_window(MAIN_WINDOW) {
                crate::cef_focus::raise_overlay_webviews(&window);
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
    }
}

/// Berth 主界面的源（dev 是 devUrl，正式版是应用协议）。浏览器 Tab 载入它会被 Tauri 当成本地页面、
/// 拿到 IPC 权限，所以 Tab 里一律不许打开。
fn app_origin<R: tauri::Runtime>(app: &AppHandle<R>) -> Option<String> {
    app.get_webview(MAIN_WINDOW)
        .and_then(|webview| webview.url().ok())
        .map(|url| url.origin().ascii_serialization())
        // 自定义协议是 opaque 源（"null"），外部网页本来就到不了，不必拦，也免得误伤 about:blank。
        .filter(|origin| origin != "null")
}

fn ensure_not_app_origin<R: tauri::Runtime>(
    app: &AppHandle<R>,
    url: &tauri::Url,
) -> Result<(), AppCommandError> {
    if app_origin(app).is_some_and(|origin| origin == url.origin().ascii_serialization()) {
        return Err(AppCommandError::invalid_input(format!(
            "cannot open Berth's own origin in a browser tab: {url}"
        )));
    }
    Ok(())
}

fn label_for(tab_id: &str) -> String {
    let safe: String = tab_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("{LABEL_PREFIX}{safe}")
}

/// 规范化用户输入地址：支持 `:3000`、`localhost:5173`、裸域名或搜索词。
pub(crate) fn normalize_url(raw: &str) -> Result<tauri::Url, AppCommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return tauri::Url::parse("https://www.google.com")
            .map_err(|e| AppCommandError::invalid_input(e.to_string()));
    }
    let candidate = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_owned()
    } else if trimmed.starts_with(':') {
        format!("http://localhost{trimmed}")
    } else if trimmed.starts_with("localhost")
        || trimmed.starts_with("127.0.0.1")
        || trimmed.starts_with("[::1]")
    {
        format!("http://{trimmed}")
    } else if !trimmed.contains(' ') && trimmed.contains('.') {
        format!("https://{trimmed}")
    } else {
        format!(
            "https://www.google.com/search?q={}",
            urlencoding::encode(trimmed)
        )
    };
    tauri::Url::parse(&candidate)
        .map_err(|e| AppCommandError::invalid_input(format!("无效 URL `{raw}`: {e}")))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserActionArgs {
    pub action: String,
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default)]
    pub visible: Option<bool>,
    /// 桌面摆放序号（`open` / `bounds`），见 [`DesktopPlacement`]。
    #[serde(default)]
    pub seq: Option<u64>,
    #[serde(default)]
    pub js: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub delta_x: Option<f64>,
    #[serde(default)]
    pub delta_y: Option<f64>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub quality: Option<u8>,
}

fn require_tab_id(args: &BrowserActionArgs) -> Result<String, AppCommandError> {
    args.tab_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| AppCommandError::invalid_input("tabId is required"))
}

fn get_child_webview<R: tauri::Runtime>(
    app: &AppHandle<R>,
    tab_id: &str,
) -> Result<tauri::Webview<R>, AppCommandError> {
    let label = label_for(tab_id);
    app.get_webview(&label)
        .ok_or_else(|| AppCommandError::not_found(format!("browser tab `{tab_id}` not found")))
}

async fn eval_json<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    js: &str,
    timeout_ms: u64,
) -> Result<Value, AppCommandError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    webview
        .eval_with_callback(js, move |raw| {
            if let Ok(mut guard) = tx.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(raw);
                }
            }
        })
        .map_err(|e| AppCommandError::task_execution_failed(format!("browser eval failed: {e}")))?;

    let raw = tokio::time::timeout(Duration::from_millis(timeout_ms), rx)
        .await
        .map_err(|_| AppCommandError::task_execution_failed("browser eval timed out"))?
        .map_err(|_| AppCommandError::task_execution_failed("browser eval channel closed"))?;

    Ok(serde_json::from_str(&raw).unwrap_or(Value::String(raw)))
}

fn make_bounds(x: f64, y: f64, width: f64, height: f64) -> tauri::Rect {
    tauri::Rect {
        position: LogicalPosition::new(x.max(0.0), y.max(0.0)).into(),
        size: LogicalSize::new(width.max(1.0), height.max(1.0)).into(),
    }
}

/// 离屏但保持映射的 bounds（放到窗口可见区域之外，不调 hide/was_hidden(1)，
/// 让远程截图与 CDP 鼠标/键盘输入在桌面未展示该 Tab 时仍能正常合成与响应）。
fn make_offscreen_bounds(width: f64, height: f64) -> tauri::Rect {
    tauri::Rect {
        position: LogicalPosition::new(-20_000.0, 0.0).into(),
        size: LogicalSize::new(width.max(320.0), height.max(240.0)).into(),
    }
}

/// 远程端停止截图/输入超过这么久，就把屏幕外的 Tab 隐藏回去，不再持续渲染。
const REMOTE_IDLE: Duration = Duration::from_secs(15);

/// 远程端对桌面不可见的浏览器 Tab 执行截图或输入前，确保它处于屏幕外已映射状态（不卡合成器）。
/// 首次激活时登记看门狗，远程空闲 `REMOTE_IDLE` 后清掉远程状态、重新施加期望状态。
fn ensure_remote_active<R: tauri::Runtime>(
    app: &AppHandle<R>,
    tab_id: &str,
    fallback_width: f64,
    fallback_height: f64,
) {
    if tab_visible(tab_id) {
        return;
    }
    {
        let Ok(mut map) = tabs_map().lock() else {
            return;
        };
        let Some(meta) = map.get_mut(tab_id) else {
            return;
        };
        let first = meta.remote_seen.is_none();
        meta.remote_seen = Some(Instant::now());
        if !first {
            return;
        }
        if meta.width < 4.0 || meta.height < 4.0 {
            meta.width = fallback_width;
            meta.height = fallback_height;
        }
    }
    apply_native_state(app, tab_id);

    let app = app.clone();
    let tab_id = tab_id.to_owned();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(REMOTE_IDLE).await;
            {
                let Ok(mut map) = tabs_map().lock() else {
                    return;
                };
                // Tab 已关闭，或桌面已显示它（施加桌面状态时清了 remote_seen）
                let Some(meta) = map.get_mut(&tab_id) else {
                    return;
                };
                let Some(seen) = meta.remote_seen else {
                    return;
                };
                if seen.elapsed() < REMOTE_IDLE {
                    continue;
                }
                meta.remote_seen = None;
            }
            apply_native_state(&app, &tab_id);
            return;
        }
    });
}

/// Agent 经控制面可用的操作；`eval` / `bounds` 只给界面用。
const CONTROL_ACTIONS: &[&str] = &[
    "open",
    "list",
    "navigate",
    "back",
    "forward",
    "reload",
    "snapshot",
    "console",
    "click",
    "fill",
    "fetch_rendered",
    "close",
];

/// 供 `control.sock`（CLI / Agent MCP）调用的浏览器入口。
/// - `open` 不带 `tabId`：后端生成 id、隐藏创建 WebView，再通知前端建 Tab；返回的 `tabId` 立即可用。
/// - `open` 带 `tabId`：只对已有 Tab 导航，不生成界面上没有对应 Tab 的 WebView。
/// - `click` / `fill` 只作用于用户界面上可见的 Tab。
pub async fn browser_action_from_value<R: tauri::Runtime>(
    app: AppHandle<R>,
    params: Value,
) -> Result<Value, String>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let mut args: BrowserActionArgs = serde_json::from_value(params)
        .map_err(|e| format!("invalid browser action params: {e}"))?;
    if !CONTROL_ACTIONS.contains(&args.action.as_str()) {
        return Err(format!("unsupported browser action: {}", args.action));
    }
    if matches!(args.action.as_str(), "click" | "fill") {
        let tab_id = require_tab_id(&args).map_err(|e| e.to_string())?;
        if !tab_visible(&tab_id) {
            return Err(format!(
                "browser tab `{tab_id}` is not visible; click/fill only work on the tab the user is viewing"
            ));
        }
    }
    if args.action == "close" {
        let tab_id = require_tab_id(&args).map_err(|e| e.to_string())?;
        let closed = browser_action(app.clone(), args)
            .await
            .map_err(|e| e.to_string())?;
        let _ = app.emit("browser://closed", json!({ "tabId": tab_id }));
        return Ok(closed);
    }
    if args.action == "open" {
        if args.tab_id.as_deref().is_some_and(|id| !id.trim().is_empty()) {
            args.action = "navigate".to_owned();
        } else {
            static NEXT_AGENT_TAB: AtomicU64 = AtomicU64::new(1);
            let millis = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let seq = NEXT_AGENT_TAB.fetch_add(1, Ordering::Relaxed);
            args.tab_id = Some(format!("browser:agent-{millis}-{seq}"));
            args.visible = Some(false);
            let opened = open_tab(&app, &args, false).map_err(|e| e.to_string())?;
            let _ = app.emit(
                "browser://open-tab",
                json!({ "tabId": opened["tabId"], "url": opened["url"] }),
            );
            return Ok(opened);
        }
    }
    browser_action(app, args)
        .await
        .map_err(|e| e.to_string())
}

/// 统一桌面浏览器命令入口。
#[tauri::command]
pub async fn browser_action<R: tauri::Runtime>(
    app: AppHandle<R>,
    args: BrowserActionArgs,
) -> Result<Value, AppCommandError>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    match args.action.as_str() {
        "open" => open_tab(&app, &args, false),
        "navigate" => {
            let tab_id = require_tab_id(&args)?;
            let url = normalize_url(args.url.as_deref().unwrap_or_default())?;
            ensure_not_app_origin(&app, &url)?;
            let webview = get_child_webview(&app, &tab_id)?;
            webview
                .navigate(url.clone())
                .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
            if let Ok(mut map) = tabs_map().lock() {
                if let Some(meta) = map.get_mut(&tab_id) {
                    meta.url = url.to_string();
                }
            }
            if tab_visible(&tab_id) {
                raise_browser_overlays(&app);
            }
            Ok(json!({ "url": url.to_string() }))
        }
        "bounds" => {
            let tab_id = require_tab_id(&args)?;
            let rect = rect_from_args(&args, 0.0, 0.0);
            let accepted = set_desktop_placement(&tab_id, args.seq, rect);
            if accepted {
                apply_native_state(&app, &tab_id);
            }
            Ok(json!({ "visible": rect.is_some(), "accepted": accepted }))
        }
        "back" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            let _ = webview.eval("window.history.back()");
            Ok(json!({ "ok": true }))
        }
        "forward" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            let _ = webview.eval("window.history.forward()");
            Ok(json!({ "ok": true }))
        }
        "reload" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            webview
                .reload()
                .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
            if tab_visible(&tab_id) {
                raise_browser_overlays(&app);
            }
            Ok(json!({ "ok": true }))
        }
        "close" => {
            let tab_id = require_tab_id(&args)?;
            if let Ok(webview) = get_child_webview(&app, &tab_id) {
                let _ = webview.close();
            }
            if let Ok(mut map) = tabs_map().lock() {
                map.remove(&tab_id);
            }
            if let Ok(mut map) = placements().lock() {
                map.remove(&tab_id);
            }
            if let Ok(mut set) = cdp_observers().lock() {
                set.remove(&tab_id);
            }
            Ok(json!({ "closed": tab_id }))
        }
        "list" => {
            let items: Vec<BrowserTabMeta> = tabs_map()
                .lock()
                .map(|map| map.values().cloned().collect())
                .unwrap_or_default();
            Ok(json!({ "tabs": items }))
        }
        "eval" => {
            let tab_id = require_tab_id(&args)?;
            let js = args
                .js
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppCommandError::invalid_input("js is required"))?;
            let webview = get_child_webview(&app, &tab_id)?;
            let timeout = args.timeout_ms.unwrap_or(DEFAULT_EVAL_TIMEOUT_MS);
            eval_json(&webview, js, timeout).await
        }
        "console" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            let timeout = args.timeout_ms.unwrap_or(5_000);
            eval_json(
                &webview,
                "(() => typeof window.__berthReadConsole === 'function' ? window.__berthReadConsole() : [])()",
                timeout,
            )
            .await
        }
        "snapshot" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            let timeout = args.timeout_ms.unwrap_or(DEFAULT_EVAL_TIMEOUT_MS);
            eval_json(&webview, SNAPSHOT_SCRIPT, timeout).await
        }
        "click" => {
            let tab_id = require_tab_id(&args)?;
            let selector = args
                .selector
                .as_deref()
                .ok_or_else(|| AppCommandError::invalid_input("selector is required"))?;
            let webview = get_child_webview(&app, &tab_id)?;
            let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".into());
            let script = format!(
                r#"(() => {{
                  const el = document.querySelector({sel_json});
                  if (!el) return {{ ok: false, error: "element not found" }};
                  el.scrollIntoView({{ block: "center" }});
                  el.click();
                  return {{ ok: true, tag: el.tagName, text: (el.innerText || "").slice(0, 120) }};
                }})()"#
            );
            eval_json(&webview, &script, args.timeout_ms.unwrap_or(5_000)).await
        }
        "fill" => {
            let tab_id = require_tab_id(&args)?;
            let selector = args
                .selector
                .as_deref()
                .ok_or_else(|| AppCommandError::invalid_input("selector is required"))?;
            let text = args.text.as_deref().unwrap_or_default();
            let webview = get_child_webview(&app, &tab_id)?;
            let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".into());
            let txt_json = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
            let script = format!(
                r#"(() => {{
                  const el = document.querySelector({sel_json});
                  if (!el) return {{ ok: false, error: "element not found" }};
                  el.focus();
                  if ("value" in el) {{
                    el.value = {txt_json};
                    el.dispatchEvent(new Event("input", {{ bubbles: true }}));
                    el.dispatchEvent(new Event("change", {{ bubbles: true }}));
                  }} else if (el.isContentEditable) {{
                    el.textContent = {txt_json};
                    el.dispatchEvent(new Event("input", {{ bubbles: true }}));
                  }}
                  return {{ ok: true }};
                }})()"#
            );
            eval_json(&webview, &script, args.timeout_ms.unwrap_or(5_000)).await
        }
        "screenshot" => {
            let tab_id = require_tab_id(&args)?;
            let req_w = args.width.unwrap_or(960.0).max(320.0);
            let req_h = args.height.unwrap_or(680.0).max(320.0);
            let webview = match get_child_webview(&app, &tab_id) {
                Ok(w) => w,
                Err(_) if args.url.is_some() => {
                    // 手机远程打开桌面尚未挂载的 Tab：直接在屏幕外创建、不 hide，避免 was_hidden(1)
                    // 让合成器停帧、CDP 截图与输入失效；下面 ensure_remote_active 登记远程空闲回收。
                    let open_args = BrowserActionArgs {
                        action: "open".to_owned(),
                        tab_id: Some(tab_id.clone()),
                        url: args.url.clone(),
                        width: Some(req_w),
                        height: Some(req_h),
                        visible: Some(false),
                        ..Default::default()
                    };
                    let _ = open_tab(&app, &open_args, true)?;
                    get_child_webview(&app, &tab_id)?
                }
                Err(e) => return Err(e),
            };
            ensure_remote_active(&app, &tab_id, req_w, req_h);
            let quality = args.quality.unwrap_or(72).clamp(35, 95);
            let res = cdp_call(
                &webview,
                &tab_id,
                "Page.captureScreenshot",
                json!({
                    "format": "jpeg",
                    "quality": quality,
                    "fromSurface": true,
                }),
                args.timeout_ms.unwrap_or(8_000),
            )
            .await?;
            let data = res
                .get("data")
                .and_then(Value::as_str)
                .ok_or_else(|| AppCommandError::task_execution_failed("empty screenshot data"))?;
            let meta = tabs_map()
                .lock()
                .ok()
                .and_then(|map| map.get(&tab_id).cloned());
            let (width, height, url, title) = match meta {
                Some(m) => (m.width, m.height, m.url, m.title),
                None => (960.0, 680.0, String::new(), String::new()),
            };
            Ok(json!({
                "dataUrl": format!("data:image/jpeg;base64,{data}"),
                "width": width,
                "height": height,
                "url": url,
                "title": title,
            }))
        }
        "mouse" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            ensure_remote_active(&app, &tab_id, 960.0, 680.0);
            let x = args.x.unwrap_or(0.0).max(0.0);
            let y = args.y.unwrap_or(0.0).max(0.0);
            let kind = args.kind.as_deref().unwrap_or("click");
            let timeout = args.timeout_ms.unwrap_or(4_000);
            match kind {
                "wheel" => {
                    let dx = args.delta_x.unwrap_or(0.0);
                    let dy = args.delta_y.unwrap_or(0.0);
                    cdp_call(
                        &webview,
                        &tab_id,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseWheel",
                            "x": x,
                            "y": y,
                            "deltaX": dx,
                            "deltaY": dy,
                        }),
                        timeout,
                    )
                    .await?;
                }
                _ => {
                    let _ = cdp_call(
                        &webview,
                        &tab_id,
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y }),
                        timeout,
                    )
                    .await;
                    cdp_call(
                        &webview,
                        &tab_id,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mousePressed",
                            "x": x,
                            "y": y,
                            "button": "left",
                            "clickCount": 1,
                        }),
                        timeout,
                    )
                    .await?;
                    cdp_call(
                        &webview,
                        &tab_id,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseReleased",
                            "x": x,
                            "y": y,
                            "button": "left",
                            "clickCount": 1,
                        }),
                        timeout,
                    )
                    .await?;
                }
            }
            Ok(json!({ "ok": true }))
        }
        "input" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            ensure_remote_active(&app, &tab_id, 960.0, 680.0);
            let timeout = args.timeout_ms.unwrap_or(4_000);
            if let Some(text) = args.text.as_deref().filter(|s| !s.is_empty()) {
                cdp_call(
                    &webview,
                    &tab_id,
                    "Input.insertText",
                    json!({ "text": text }),
                    timeout,
                )
                .await?;
            }
            if let Some(key) = args.key.as_deref().filter(|s| !s.is_empty()) {
                let (code, vk, text) = match key {
                    "Enter" => ("Enter", 13, Some("\r")),
                    "Backspace" => ("Backspace", 8, None),
                    "Tab" => ("Tab", 9, None),
                    "Escape" => ("Escape", 27, None),
                    other => (other, 0, None),
                };
                let mut down = json!({
                    "type": "rawKeyDown",
                    "key": key,
                    "code": code,
                    "windowsVirtualKeyCode": vk,
                });
                if let Some(t) = text {
                    down["text"] = Value::String(t.to_owned());
                    down["unmodifiedText"] = Value::String(t.to_owned());
                }
                cdp_call(&webview, &tab_id, "Input.dispatchKeyEvent", down, timeout).await?;
                cdp_call(
                    &webview,
                    &tab_id,
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "keyUp",
                        "key": key,
                        "code": code,
                        "windowsVirtualKeyCode": vk,
                    }),
                    timeout,
                )
                .await?;
            }
            Ok(json!({ "ok": true }))
        }
        "fetch_rendered" => fetch_rendered(&app, &args).await,
        other => Err(AppCommandError::invalid_input(format!(
            "unsupported browser action: {other}"
        ))),
    }
}

/// `offscreen`：远程端创建桌面不可见的 Tab，放到屏幕外保持映射（不 hide）。
fn open_tab<R: tauri::Runtime>(
    app: &AppHandle<R>,
    args: &BrowserActionArgs,
    offscreen: bool,
) -> Result<Value, AppCommandError> {
    let tab_id = require_tab_id(args)?;
    let url = normalize_url(args.url.as_deref().unwrap_or_default())?;
    ensure_not_app_origin(app, &url)?;
    let label = label_for(&tab_id);
    let width = args.width.unwrap_or(800.0);
    let height = args.height.unwrap_or(600.0);
    // 远程端创建不代表桌面摆放，不能覆盖桌面已先到的摆放；
    // 序号过期（之后的摆放已先到）时保留已记录的，不影响下面创建 / 导航
    if !offscreen {
        set_desktop_placement(&tab_id, args.seq, rect_from_args(args, 800.0, 600.0));
    }

    if let Some(existing) = app.get_webview(&label) {
        // 视图重新挂载时带的是当前地址：相同就不导航，保留页面状态与历史。
        let current = tabs_map()
            .lock()
            .ok()
            .and_then(|map| map.get(&tab_id).map(|meta| meta.url.clone()));
        if args.url.is_some() && current.as_deref() != Some(url.as_str()) {
            let _ = existing.navigate(url.clone());
        }
        apply_native_state(app, &tab_id);
        return Ok(
            json!({ "tabId": tab_id, "label": label, "url": url.to_string(), "reused": true }),
        );
    }

    let window = app
        .get_window(MAIN_WINDOW)
        .ok_or_else(|| AppCommandError::not_found("main window not found"))?;

    let nav_app = app.clone();
    let nav_tab_id = tab_id.clone();
    let title_app = app.clone();
    let title_tab_id = tab_id.clone();
    let new_win_app = app.clone();
    let blocked_origin = app_origin(app);

    // 先建在屏幕外，再由 apply_native_state 摆到期望位置：建好之前到达的摆放也不丢，隐藏创建也不闪
    let bounds = match desktop_rect(&tab_id) {
        Some((x, y, width, height)) => make_bounds(x, y, width, height),
        None => make_offscreen_bounds(width, height),
    };
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url.clone()))
        .position(bounds.position)
        .size(bounds.size)
        .initialization_script(CONSOLE_INIT_SCRIPT)
        .on_navigation(move |next_url| {
            if blocked_origin.as_deref() == Some(next_url.origin().ascii_serialization().as_str()) {
                return false;
            }
            let next_str = next_url.to_string();
            if let Ok(mut map) = tabs_map().lock() {
                if let Some(meta) = map.get_mut(&nav_tab_id) {
                    meta.url = next_str.clone();
                }
            }
            let _ = nav_app.emit(
                "browser://navigated",
                json!({ "tabId": nav_tab_id, "url": next_str }),
            );
            true
        })
        .on_document_title_changed(move |_webview, title| {
            if let Ok(mut map) = tabs_map().lock() {
                if let Some(meta) = map.get_mut(&title_tab_id) {
                    meta.title = title.clone();
                }
            }
            let _ = title_app.emit(
                "browser://title-changed",
                json!({ "tabId": title_tab_id, "title": title }),
            );
        })
        .on_new_window(move |target_url, _features| {
            let _ = new_win_app.emit(
                "browser://open-tab",
                json!({ "url": target_url.to_string() }),
            );
            NewWindowResponse::Deny
        });

    window.add_child(builder).map_err(|e| {
        AppCommandError::task_execution_failed(format!("failed to create browser webview: {e}"))
    })?;

    if let Ok(mut map) = tabs_map().lock() {
        map.insert(
            tab_id.clone(),
            BrowserTabMeta {
                tab_id: tab_id.clone(),
                label: label.clone(),
                url: url.to_string(),
                title: url.host_str().unwrap_or("Browser").to_owned(),
                visible: false,
                width: width.max(1.0),
                height: height.max(1.0),
                remote_seen: None,
                applied: None,
            },
        );
    }
    if offscreen {
        ensure_remote_active(app, &tab_id, width, height);
    }
    apply_native_state(app, &tab_id);

    Ok(json!({ "tabId": tab_id, "label": label, "url": url.to_string(), "reused": false }))
}

/// 隐藏后台子 WebView 抓取任意网页的真实渲染正文（共享同一套登录态，供 smart-search 与 Agent 复用）。
async fn fetch_rendered<R: tauri::Runtime>(
    app: &AppHandle<R>,
    args: &BrowserActionArgs,
) -> Result<Value, AppCommandError> {
    static NEXT_BG: AtomicU64 = AtomicU64::new(1);
    let url = normalize_url(args.url.as_deref().unwrap_or_default())?;
    ensure_not_app_origin(app, &url)?;
    let window = app
        .get_window(MAIN_WINDOW)
        .ok_or_else(|| AppCommandError::not_found("main window not found"))?;
    let label = format!("browser-bg-{}", NEXT_BG.fetch_add(1, Ordering::Relaxed));
    // 放到窗口可见区域之外而不是 hide：不闪，页面也不按隐藏页降频渲染。
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url.clone()))
        .position(LogicalPosition::new(-20_000.0, 0.0))
        .size(LogicalSize::new(1280.0, 900.0));
    let webview = window
        .add_child(builder)
        .map_err(|e| AppCommandError::task_execution_failed(format!("bg webview failed: {e}")))?;

    // 等待页面完成基础渲染（最多 timeout_ms，默认 10s，上限 30s；CLI 侧的超时按同一上限推算）
    let deadline = tokio::time::Instant::now()
        + Duration::from_millis(
            args.timeout_ms
                .unwrap_or(DEFAULT_EVAL_TIMEOUT_MS)
                .min(MAX_FETCH_TIMEOUT_MS),
        );
    let mut ready = false;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(350)).await;
        if let Ok(val) = eval_json(
            &webview,
            "document.readyState === 'complete' && (document.body?.innerText?.trim()?.length || 0) > 40",
            2_000,
        )
        .await
        {
            if val.as_bool() == Some(true) {
                ready = true;
                break;
            }
        }
    }
    if !ready {
        tokio::time::sleep(Duration::from_millis(400)).await;
    }

    let snapshot = eval_json(&webview, SNAPSHOT_SCRIPT, 5_000).await;
    let _ = webview.close();
    snapshot
}

const SNAPSHOT_SCRIPT: &str = r#"(() => {
  const title = document.title || "";
  const url = location.href;
  const root = document.querySelector("article, main, [role='main']") || document.body;
  const text = ((root && root.innerText) || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 24000);
  const links = Array.from(document.querySelectorAll("a[href]"))
    .slice(0, 60)
    .map((a) => ({
      text: (a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 120),
      href: a.href,
    }))
    .filter((l) => l.href.startsWith("http") && l.text);
  const inputs = Array.from(document.querySelectorAll("input, textarea, select"))
    .slice(0, 30)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute("type") || "",
      name: el.getAttribute("name") || "",
      placeholder: el.getAttribute("placeholder") || "",
      ariaLabel: el.getAttribute("aria-label") || "",
    }));
  return { url, title, text, links, inputs };
})()"#;
