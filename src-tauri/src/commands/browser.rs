//! 原生通用浏览器 Tab（基于 Tauri 3 CEF Child WebView）。
//!
//! - 所有浏览器 Tab 共享同一套持久化登录态/Cookie（像日常浏览器一样，全项目通用）。
//! - 拦截 `target="_blank"`，经 `browser://open-tab` 在 Berth 内打开新 Tab。
//! - 提供 `eval` / `snapshot` / `console` / `click` / `fill` / `fetch_rendered`，
//!   供前端工具栏、Agent MCP 与智能搜索复用。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use berth_core::remote::{BrowserStreamControl, BrowserStreamFrame, BrowserStreamSession};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl,
};
use tauri_runtime_cef::{
    allocate_devtools_message_id, AsCefWebviewAttributes, AsCefWebviewDispatcher, DevToolsProtocol,
    WebviewBuilderCefExt, WebviewCefExt,
};

use crate::app_error::AppCommandError;

const MAIN_WINDOW: &str = "main";
const DEFAULT_EVAL_TIMEOUT_MS: u64 = 10_000;
const MAX_FETCH_TIMEOUT_MS: u64 = 30_000;
const LABEL_PREFIX: &str = "browser-tab-";
const BRIDGE_BINDING_NAME: &str = "__berthBridge";
const MAX_BRIDGE_PAYLOAD_BYTES: usize = 65_536;
const MAX_BRIDGE_TEXT_CHARS: usize = 8_000;

/// 注入到每个浏览器 Tab 的极轻量脚本：
/// 1. 捕获 console.error / console.warn / 未捕获异常；
/// 2. 同步 Berth 主题 `--selection` 默认选区色（不加 `!important`，不覆盖网页自定义样式）；
/// 3. 非编辑区划词 ~100ms 防抖后通过 CDP `Runtime.addBinding` 安全回传选区与坐标；
/// 4. 冒泡阶段拦截未被网页消费的 `contextmenu`，屏蔽原生菜单并回传右键上下文。
const CONSOLE_INIT_SCRIPT: &str = r#"
(() => {
  if (!window.__berthConsoleHooked) {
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
  }

  if (window.__berthPointerBridgeHooked) return;
  window.__berthPointerBridgeHooked = true;

  // 1. 选区默认主题色同步（不加 !important，保留网页自定义 ::selection）
  let pendingSelectionColor = null;
  const applySelectionColor = (color) => {
    try {
      const safe = typeof color === "string" ? color.trim() : "";
      if (safe && (safe.length > 128 || /[{};<>]/.test(safe))) return;
      pendingSelectionColor = safe;
      const mount = document.head || document.documentElement;
      if (!mount) return;
      let style = document.getElementById("__berth-selection-style");
      if (!style) {
        style = document.createElement("style");
        style.id = "__berth-selection-style";
        mount.appendChild(style);
      }
      style.textContent = safe ? `::selection { background-color: ${safe}; }` : "";
    } catch {}
  };
  window.__berthSetSelectionColor = applySelectionColor;
  document.addEventListener("DOMContentLoaded", () => {
    if (pendingSelectionColor !== null) applySelectionColor(pendingSelectionColor);
  });

  // 2. 安全桥接：只向 CDP Runtime.addBinding 发送纯 JSON，不接触任何特权 IPC
  const emitBridge = (payload) => {
    try {
      if (typeof window.__berthBridge !== "function") return;
      window.__berthBridge(JSON.stringify(payload));
    } catch {}
  };

  const toElement = (node) => {
    if (!node) return null;
    if (node.nodeType === 1) return node;
    return node.parentElement || null;
  };

  const isEditable = (node) => {
    let el = toElement(node);
    while (el) {
      if (el.isContentEditable) return true;
      const tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      el = el.parentElement;
    }
    return false;
  };

  let pointerDown = false;
  let selectionTimer = null;
  let hasActiveSelection = false;

  const clearRemoteSelection = () => {
    if (!hasActiveSelection) return;
    hasActiveSelection = false;
    emitBridge({
      kind: "selection",
      text: "",
      rect: { left: 0, top: 0, right: 0, bottom: 0 },
      url: location.href,
      title: document.title || "",
    });
  };

  const syncSelectionNow = () => {
    selectionTimer = null;
    if (pointerDown) return;
    try {
      if (isEditable(document.activeElement)) {
        clearRemoteSelection();
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        clearRemoteSelection();
        return;
      }
      const text = sel.toString().trim();
      if (!text) {
        clearRemoteSelection();
        return;
      }
      const range = sel.getRangeAt(0);
      if (
        isEditable(sel.anchorNode) ||
        isEditable(sel.focusNode) ||
        isEditable(range.commonAncestorContainer)
      ) {
        clearRemoteSelection();
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        clearRemoteSelection();
        return;
      }
      hasActiveSelection = true;
      emitBridge({
        kind: "selection",
        text: text.slice(0, 8000),
        rect: {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
        },
        url: location.href,
        title: document.title || "",
      });
    } catch {}
  };

  const scheduleSelectionSync = (delayMs) => {
    if (selectionTimer !== null) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(syncSelectionNow, delayMs);
  };

  document.addEventListener("pointerdown", (event) => {
    pointerDown = true;
    if (event.button === 0) clearRemoteSelection();
  }, true);

  document.addEventListener("pointerup", (event) => {
    pointerDown = false;
    if (event.button === 0) scheduleSelectionSync(100);
  }, true);

  document.addEventListener("mouseup", (event) => {
    pointerDown = false;
    if (event.button === 0) scheduleSelectionSync(100);
  }, true);

  document.addEventListener("selectionchange", () => {
    if (!pointerDown) scheduleSelectionSync(100);
  });

  window.addEventListener("scroll", () => {
    if (selectionTimer !== null) {
      clearTimeout(selectionTimer);
      selectionTimer = null;
    }
    clearRemoteSelection();
  }, true);

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") clearRemoteSelection();
  }, true);

  // 3. 冒泡阶段右键拦截：尊重网页自身 defaultPrevented（如 Figma / 在线表格）
  document.addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (selectionTimer !== null) {
      clearTimeout(selectionTimer);
      selectionTimer = null;
    }
    try {
      const target = toElement(event.target);
      const linkEl = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
      const mediaEl = target && typeof target.closest === "function"
        ? target.closest("img[src], video[src], audio[src]")
        : null;
      const editable = isEditable(target);
      let selectionText = "";
      if (editable && target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        const start = typeof target.selectionStart === "number" ? target.selectionStart : 0;
        const end = typeof target.selectionEnd === "number" ? target.selectionEnd : 0;
        if (end > start && typeof target.value === "string") {
          selectionText = target.value.slice(start, end).trim();
        }
      } else {
        selectionText = (window.getSelection()?.toString() || "").trim();
      }
      emitBridge({
        kind: "contextmenu",
        x: event.clientX,
        y: event.clientY,
        selectionText: selectionText.slice(0, 8000),
        linkUrl: linkEl && typeof linkEl.href === "string" ? linkEl.href : "",
        srcUrl: mediaEl ? (mediaEl.currentSrc || mediaEl.getAttribute("src") || "") : "",
        isEditable: editable,
        url: location.href,
        title: document.title || "",
      });
    } catch {}
  }, false);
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
static CDP_BRIDGED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static CDP_PENDING: OnceLock<CdpPendingMap> = OnceLock::new();
static SELECTION_COLOR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static NEXT_DOWNLOAD_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_DOWNLOADS: OnceLock<Mutex<Vec<ActiveDownload>>> = OnceLock::new();
static SCREENCASTS: OnceLock<Mutex<HashMap<String, ScreencastEntry>>> = OnceLock::new();

struct ScreencastEntry {
    tx: tokio::sync::watch::Sender<Option<Arc<BrowserStreamFrame>>>,
    subscribers: usize,
    has_frame: bool,
}

#[derive(Debug, Clone)]
struct ActiveDownload {
    id: String,
    tab_id: String,
    url: String,
    file_name: String,
    path: PathBuf,
}

fn tabs_map() -> &'static Mutex<HashMap<String, BrowserTabMeta>> {
    TABS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn placements() -> &'static Mutex<HashMap<String, DesktopPlacement>> {
    PLACEMENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cdp_observers() -> &'static Mutex<HashSet<String>> {
    CDP_OBSERVERS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn cdp_bridged() -> &'static Mutex<HashSet<String>> {
    CDP_BRIDGED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn cdp_pending() -> &'static CdpPendingMap {
    CDP_PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn selection_color_store() -> &'static Mutex<Option<String>> {
    SELECTION_COLOR.get_or_init(|| Mutex::new(None))
}

fn active_downloads() -> &'static Mutex<Vec<ActiveDownload>> {
    ACTIVE_DOWNLOADS.get_or_init(|| Mutex::new(Vec::new()))
}

fn screencasts() -> &'static Mutex<HashMap<String, ScreencastEntry>> {
    SCREENCASTS.get_or_init(|| Mutex::new(HashMap::new()))
}

const MAX_ACTIVE_DOWNLOADS: usize = 256;
const MAX_DOWNLOAD_FILENAME_CHARS: usize = 180;

/// 从单个路径片段清洗出安全的纯文件名，剔除路径穿越、分隔符及跨平台非法字符。
fn clean_file_name_segment(raw: &str) -> Option<String> {
    let last_part = raw
        .split(['/', '\\'])
        .rev()
        .map(str::trim)
        .find(|seg| !seg.is_empty() && *seg != "." && *seg != "..")?;
    let mut cleaned = String::with_capacity(last_part.len());
    for ch in last_part.chars() {
        if ch.is_control()
            || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    let cleaned = cleaned.replace("..", "_");
    let trimmed = cleaned.trim().trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return None;
    }
    if trimmed.chars().count() <= MAX_DOWNLOAD_FILENAME_CHARS {
        return Some(trimmed.to_owned());
    }
    // 过长时尽量保留扩展名，避免超出文件系统文件名长度上限。
    let path = Path::new(trimmed);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty() && e.chars().count() <= 16);
    if let Some(ext) = ext {
        let stem_budget = MAX_DOWNLOAD_FILENAME_CHARS.saturating_sub(ext.chars().count() + 1);
        let stem: String = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("download")
            .chars()
            .take(stem_budget.max(1))
            .collect();
        Some(format!("{stem}.{ext}"))
    } else {
        Some(trimmed.chars().take(MAX_DOWNLOAD_FILENAME_CHARS).collect())
    }
}

/// 从 CEF 建议文件名或下载 URL 中安全提取纯文件名，空或非法时兜底为 `"download"`。
fn sanitize_download_file_name(suggested: &Path, url: &tauri::Url) -> String {
    let suggested_str = suggested.to_string_lossy();
    if let Some(name) = clean_file_name_segment(&suggested_str) {
        return name;
    }
    if let Some(segments) = url.path_segments() {
        if let Some(seg) = segments.rev().find(|s| !s.is_empty()) {
            let decoded = urlencoding::decode(seg)
                .map(|c| c.into_owned())
                .unwrap_or_else(|_| seg.to_owned());
            if let Some(name) = clean_file_name_segment(&decoded) {
                return name;
            }
        }
    }
    "download".to_owned()
}

/// 解析系统下载目录并确保目录存在：优先系统 Downloads，兜底 `~/Downloads`，再兜底系统临时目录。
fn resolve_download_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> PathBuf {
    let candidates = [
        app.path().download_dir().ok(),
        app.path().home_dir().ok().map(|home| home.join("Downloads")),
        Some(std::env::temp_dir()),
    ];
    for dir in candidates.into_iter().flatten() {
        if std::fs::create_dir_all(&dir).is_ok() {
            return dir;
        }
    }
    std::env::temp_dir()
}

/// 在目标目录下分配不与已有文件冲突的落盘路径（如 `report (1).pdf`）。
fn allocate_unique_download_path(dir: &Path, file_name: &str) -> (String, PathBuf) {
    let direct = dir.join(file_name);
    if !direct.exists() {
        return (file_name.to_owned(), direct);
    }
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(file_name);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty());
    for index in 1..=9_999u32 {
        let candidate_name = match ext {
            Some(ext) => format!("{stem} ({index}).{ext}"),
            None => format!("{stem} ({index})"),
        };
        let candidate_path = dir.join(&candidate_name);
        if !candidate_path.exists() {
            return (candidate_name, candidate_path);
        }
    }
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let fallback_name = match ext {
        Some(ext) => format!("{stem}-{ts}.{ext}"),
        None => format!("{stem}-{ts}"),
    };
    let fallback_path = dir.join(&fallback_name);
    (fallback_name, fallback_path)
}

fn record_active_download(entry: ActiveDownload) {
    if let Ok(mut list) = active_downloads().lock() {
        if list.len() >= MAX_ACTIVE_DOWNLOADS {
            let overflow = list.len() + 1 - MAX_ACTIVE_DOWNLOADS;
            list.drain(0..overflow);
        }
        list.push(entry);
    }
}

fn take_active_download(tab_id: &str, url: &str, path: Option<&Path>) -> Option<ActiveDownload> {
    let mut list = active_downloads().lock().ok()?;
    if let Some(target_path) = path {
        if let Some(pos) = list
            .iter()
            .position(|item| item.tab_id == tab_id && item.path == target_path)
        {
            return Some(list.remove(pos));
        }
    }
    list.iter()
        .position(|item| item.tab_id == tab_id && item.url == url)
        .map(|pos| list.remove(pos))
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

fn sanitize_selection_color(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    if trimmed.contains(['{', '}', ';', '<', '>']) {
        return None;
    }
    Some(trimmed.to_owned())
}

fn apply_selection_color_to_webview<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    color: Option<&str>,
) {
    let encoded = serde_json::to_string(color.unwrap_or("")).unwrap_or_else(|_| "\"\"".to_owned());
    let script = format!(
        "window.__berthSetSelectionColor && window.__berthSetSelectionColor({encoded});"
    );
    let _ = webview.eval(&script);
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    raw.chars().take(max_chars).collect()
}

fn finite_f64(value: Option<&Value>) -> f64 {
    value
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .unwrap_or(0.0)
}

/// 处理来自外部网页 CDP `Runtime.bindingCalled` 的受限纯数据事件，转发到主窗口。
fn handle_cdp_binding_event<R: tauri::Runtime>(
    app: &AppHandle<R>,
    tab_id: &str,
    params: &[u8],
) {
    if params.len() > MAX_BRIDGE_PAYLOAD_BYTES * 2 {
        return;
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(params) else {
        return;
    };
    if parsed.get("name").and_then(Value::as_str) != Some(BRIDGE_BINDING_NAME) {
        return;
    }
    let Some(payload_str) = parsed.get("payload").and_then(Value::as_str) else {
        return;
    };
    if payload_str.len() > MAX_BRIDGE_PAYLOAD_BYTES {
        return;
    }
    let Ok(msg) = serde_json::from_str::<Value>(payload_str) else {
        return;
    };
    let (fallback_url, fallback_title) = tabs_map()
        .lock()
        .ok()
        .and_then(|map| {
            map.get(tab_id)
                .map(|meta| (meta.url.clone(), meta.title.clone()))
        })
        .unwrap_or_default();
    let url = msg
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or(fallback_url);
    let title = msg
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or(fallback_title);

    match msg.get("kind").and_then(Value::as_str) {
        Some("selection") => {
            let text = truncate_chars(
                msg.get("text").and_then(Value::as_str).unwrap_or_default(),
                MAX_BRIDGE_TEXT_CHARS,
            );
            let rect = msg.get("rect");
            let left = finite_f64(rect.and_then(|r| r.get("left")));
            let top = finite_f64(rect.and_then(|r| r.get("top")));
            let right = finite_f64(rect.and_then(|r| r.get("right")));
            let bottom = finite_f64(rect.and_then(|r| r.get("bottom")));
            let _ = app.emit(
                "browser://selection",
                json!({
                    "tabId": tab_id,
                    "text": text,
                    "rect": {
                        "left": left,
                        "top": top,
                        "right": right,
                        "bottom": bottom,
                    },
                    "url": url,
                    "title": title,
                }),
            );
        }
        Some("contextmenu") => {
            let x = finite_f64(msg.get("x"));
            let y = finite_f64(msg.get("y"));
            let selection_text = truncate_chars(
                msg.get("selectionText")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                MAX_BRIDGE_TEXT_CHARS,
            );
            let link_url = msg
                .get("linkUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 4_096));
            let src_url = msg
                .get("srcUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 4_096));
            let is_editable = msg
                .get("isEditable")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let _ = app.emit(
                "browser://contextmenu",
                json!({
                    "tabId": tab_id,
                    "x": x,
                    "y": y,
                    "selectionText": selection_text,
                    "linkUrl": link_url,
                    "srcUrl": src_url,
                    "isEditable": is_editable,
                    "url": url,
                    "title": title,
                }),
            );
        }
        _ => {}
    }
}

/// 为指定 WebView 注册一次性的 CDP 结果与事件分发监听（重复调用幂等）。
fn ensure_cdp_observer<R: tauri::Runtime>(
    app: &AppHandle<R>,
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
    let event_app = app.clone();
    let event_tab_id = tab_id.to_owned();
    webview
        .on_dev_tools_protocol(move |protocol| match protocol {
            DevToolsProtocol::MethodResult {
                message_id,
                success,
                result,
            } => {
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
            DevToolsProtocol::Event { method, params } => {
                if method == "Runtime.bindingCalled" {
                    handle_cdp_binding_event(&event_app, &event_tab_id, &params);
                } else if method == "Page.screencastFrame" {
                    handle_screencast_frame_event(&event_app, &event_tab_id, &params);
                }
            }
            DevToolsProtocol::Message(_) => {}
        })
        .map_err(|e| AppCommandError::task_execution_failed(format!("cdp observer failed: {e}")))?;
    if let Ok(mut set) = cdp_observers().lock() {
        set.insert(tab_id.to_owned());
    }
    Ok(())
}

/// 为指定 WebView 安装 CDP `Runtime.addBinding` 安全数据通道（幂等，跨导航持久生效）。
fn ensure_cdp_bridge<R: tauri::Runtime>(
    app: &AppHandle<R>,
    webview: &tauri::Webview<R>,
    tab_id: &str,
) where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    if ensure_cdp_observer(app, webview, tab_id).is_err() {
        return;
    }
    let already = cdp_bridged()
        .lock()
        .map(|set| set.contains(tab_id))
        .unwrap_or(false);
    if already {
        return;
    }
    let send_method = |method: &str, params: Value| -> bool {
        let Ok(message_id) = allocate_devtools_message_id() else {
            return false;
        };
        let Ok(bytes) = serde_json::to_vec(&json!({
            "id": message_id,
            "method": method,
            "params": params,
        })) else {
            return false;
        };
        webview.send_dev_tools_message(&bytes).is_ok()
    };
    let ok_enable = send_method("Runtime.enable", json!({}));
    let ok_binding = send_method(
        "Runtime.addBinding",
        json!({ "name": BRIDGE_BINDING_NAME }),
    );
    if ok_enable && ok_binding {
        if let Ok(mut set) = cdp_bridged().lock() {
            set.insert(tab_id.to_owned());
        }
    }
}

/// 发送单条 CDP 方法调用并异步等待返回结果。
async fn cdp_call<R: tauri::Runtime>(
    app: &AppHandle<R>,
    webview: &tauri::Webview<R>,
    tab_id: &str,
    method: &str,
    params: Value,
    timeout_ms: u64,
) -> Result<Value, AppCommandError>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    ensure_cdp_observer(app, webview, tab_id)?;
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
/// 复用 `core_bridge::app_local_url` 作为单一权威来源，避免同步调用 `webview.url()` 阻塞主线程
/// 或在 CEF 启动占位页期间返回 `"null"` 导致漏拦。
fn app_origin<R: tauri::Runtime>(app: &AppHandle<R>) -> Option<String> {
    let origin = crate::core_bridge::app_local_url(app)
        .origin()
        .ascii_serialization();
    // 自定义协议（如 MockRuntime 的 tauri://）是 opaque 源（"null"），外部网页本来就到不了，不必拦，也免得误伤 about:blank。
    (origin != "null").then_some(origin)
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
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub forward: Option<bool>,
    #[serde(default)]
    pub match_case: Option<bool>,
    #[serde(default)]
    pub find_next: Option<bool>,
    #[serde(default)]
    pub percent: Option<u32>,
    #[serde(default)]
    pub color: Option<String>,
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
                if seen.elapsed() < REMOTE_IDLE || has_active_screencast(&tab_id) {
                    continue;
                }
                meta.remote_seen = None;
            }
            apply_native_state(&app, &tab_id);
            return;
        }
    });
}

fn has_active_screencast(tab_id: &str) -> bool {
    screencasts()
        .lock()
        .ok()
        .and_then(|map| map.get(tab_id).map(|entry| entry.subscribers > 0))
        .unwrap_or(false)
}

/// 无需等待返回值的轻量 CDP 调用（用于 Screencast Ack、实时鼠标/键盘输入等低延迟路径）。
fn send_cdp_fire_and_forget<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    method: &str,
    params: Value,
) -> bool
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let Ok(message_id) = allocate_devtools_message_id() else {
        return false;
    };
    let Ok(bytes) = serde_json::to_vec(&json!({
        "id": message_id,
        "method": method,
        "params": params,
    })) else {
        return false;
    };
    webview.send_dev_tools_message(&bytes).is_ok()
}

/// 将远程容器逻辑尺寸与 DPR 折算为 `Page.startScreencast` 的物理像素上限。
fn compute_screencast_bounds(width: f64, height: f64, dpr: f64) -> (u32, u32) {
    let scale = dpr.clamp(1.0, 2.0);
    let max_w = (width.clamp(320.0, 2560.0) * scale)
        .round()
        .clamp(320.0, 2560.0) as u32;
    let max_h = (height.clamp(240.0, 2000.0) * scale)
        .round()
        .clamp(240.0, 2560.0) as u32;
    (max_w, max_h)
}

/// 当 Tab 未在桌面屏幕上显示时，将其屏幕外视口尺寸同步为远程容器尺寸，消除留白与拉伸模糊。
fn sync_remote_viewport<R: tauri::Runtime>(
    app: &AppHandle<R>,
    tab_id: &str,
    width: f64,
    height: f64,
) {
    if tab_visible(tab_id) {
        return;
    }
    let target_w = width.clamp(320.0, 2560.0).round();
    let target_h = height.clamp(240.0, 2000.0).round();
    let changed = {
        let Ok(mut map) = tabs_map().lock() else {
            return;
        };
        let Some(meta) = map.get_mut(tab_id) else {
            return;
        };
        meta.remote_seen = Some(Instant::now());
        if (meta.width - target_w).abs() >= 2.0 || (meta.height - target_h).abs() >= 2.0 {
            meta.width = target_w;
            meta.height = target_h;
            true
        } else {
            false
        }
    };
    if changed {
        apply_native_state(app, tab_id);
    }
}

/// 处理 CDP `Page.screencastFrame` 事件：
/// 注意本回调运行在 CEF UI（主）线程上，**严禁**在此线程同步调用 `webview.send_dev_tools_message`
/// （后者会向主线程投递消息并 `rx.recv()` 等待回复，导致主线程自死锁）。
/// 因此把 Ack 与 Base64 解码全部丢给 `spawn_blocking` 异步执行。
fn handle_screencast_frame_event<R: tauri::Runtime>(
    app: &AppHandle<R>,
    tab_id: &str,
    params: &[u8],
) where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let app = app.clone();
    let tab_id = tab_id.to_owned();
    let raw = params.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(payload) = serde_json::from_slice::<Value>(&raw) else {
            return;
        };
        if let Some(session_id) = payload.get("sessionId").and_then(Value::as_i64) {
            if let Ok(webview) = get_child_webview(&app, &tab_id) {
                let _ = send_cdp_fire_and_forget(
                    &webview,
                    "Page.screencastFrameAck",
                    json!({ "sessionId": session_id }),
                );
            }
        }
        let Some(data_b64) = payload.get("data").and_then(Value::as_str) else {
            return;
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data_b64) else {
            return;
        };
        let meta_obj = payload.get("metadata");
        let meta_w = meta_obj
            .and_then(|m| m.get("deviceWidth"))
            .and_then(Value::as_f64);
        let meta_h = meta_obj
            .and_then(|m| m.get("deviceHeight"))
            .and_then(Value::as_f64);

        let (fallback_w, fallback_h, url, title) = tabs_map()
            .lock()
            .ok()
            .and_then(|mut map| {
                let meta = map.get_mut(&tab_id)?;
                meta.remote_seen = Some(Instant::now());
                Some((meta.width, meta.height, meta.url.clone(), meta.title.clone()))
            })
            .unwrap_or((1280.0, 800.0, String::new(), String::new()));

        let width = meta_w.filter(|v| *v > 0.0).unwrap_or(fallback_w);
        let height = meta_h.filter(|v| *v > 0.0).unwrap_or(fallback_h);

        let frame = Arc::new(BrowserStreamFrame {
            bytes,
            width,
            height,
            url,
            title,
            mime: "image/jpeg",
        });

        if let Ok(mut map) = screencasts().lock() {
            if let Some(entry) = map.get_mut(&tab_id) {
                entry.has_frame = true;
                let _ = entry.tx.send(Some(frame));
            }
        }
    });
}

/// 补截一帧静态画面（用于首帧保底或手动刷新，防止完全静止页面在 Screencast 启动后长时间无帧）。
async fn push_snapshot_frame<R: tauri::Runtime>(
    app: &AppHandle<R>,
    webview: &tauri::Webview<R>,
    tab_id: &str,
) where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let Ok(res) = cdp_call(
        app,
        webview,
        tab_id,
        "Page.captureScreenshot",
        json!({
            "format": "jpeg",
            "quality": 85,
            "fromSurface": true,
        }),
        6_000,
    )
    .await
    else {
        return;
    };
    let Some(data_b64) = res.get("data").and_then(Value::as_str) else {
        return;
    };
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data_b64) else {
        return;
    };
    let (width, height, url, title) = tabs_map()
        .lock()
        .ok()
        .and_then(|map| {
            let meta = map.get(tab_id)?;
            Some((meta.width, meta.height, meta.url.clone(), meta.title.clone()))
        })
        .unwrap_or((1280.0, 800.0, String::new(), String::new()));
    let frame = Arc::new(BrowserStreamFrame {
        bytes,
        width,
        height,
        url,
        title,
        mime: "image/jpeg",
    });
    if let Ok(mut map) = screencasts().lock() {
        if let Some(entry) = map.get_mut(tab_id) {
            entry.has_frame = true;
            let _ = entry.tx.send(Some(frame));
        }
    }
}

/// 将 WebSocket 传来的鼠标/键盘控制事件直接经 CDP 派发给宿主 CEF WebView。
fn dispatch_stream_control<R: tauri::Runtime>(
    app: &AppHandle<R>,
    webview: &tauri::Webview<R>,
    tab_id: &str,
    ctrl: BrowserStreamControl,
) where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    match ctrl {
        BrowserStreamControl::Resize { width, height, dpr } => {
            sync_remote_viewport(app, tab_id, width, height);
            let (max_w, max_h) = compute_screencast_bounds(width, height, dpr);
            let _ = send_cdp_fire_and_forget(
                webview,
                "Page.startScreencast",
                json!({
                    "format": "jpeg",
                    "quality": 85,
                    "maxWidth": max_w,
                    "maxHeight": max_h,
                    "everyNthFrame": 1,
                }),
            );
        }
        BrowserStreamControl::Mouse {
            kind,
            x,
            y,
            button,
            buttons,
            click_count,
            delta_x,
            delta_y,
            modifiers,
        } => {
            let x = x.max(0.0);
            let y = y.max(0.0);
            let modifiers = modifiers.unwrap_or(0);
            match kind.as_str() {
                "wheel" => {
                    let _ = send_cdp_fire_and_forget(
                        webview,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseWheel",
                            "x": x,
                            "y": y,
                            "deltaX": delta_x.unwrap_or(0.0),
                            "deltaY": delta_y.unwrap_or(0.0),
                            "modifiers": modifiers,
                        }),
                    );
                }
                "move" => {
                    let _ = send_cdp_fire_and_forget(
                        webview,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseMoved",
                            "x": x,
                            "y": y,
                            "button": button.unwrap_or_else(|| "none".to_owned()),
                            "buttons": buttons.unwrap_or(0),
                            "modifiers": modifiers,
                        }),
                    );
                }
                "down" => {
                    let _ = send_cdp_fire_and_forget(
                        webview,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mousePressed",
                            "x": x,
                            "y": y,
                            "button": button.unwrap_or_else(|| "left".to_owned()),
                            "buttons": buttons.unwrap_or(1),
                            "clickCount": click_count.unwrap_or(1),
                            "modifiers": modifiers,
                        }),
                    );
                }
                "up" => {
                    let _ = send_cdp_fire_and_forget(
                        webview,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseReleased",
                            "x": x,
                            "y": y,
                            "button": button.unwrap_or_else(|| "left".to_owned()),
                            "buttons": buttons.unwrap_or(0),
                            "clickCount": click_count.unwrap_or(1),
                            "modifiers": modifiers,
                        }),
                    );
                }
                "dblclick" => {
                    let btn = button.unwrap_or_else(|| "left".to_owned());
                    for count in [1_i64, 2_i64] {
                        let _ = send_cdp_fire_and_forget(
                            webview,
                            "Input.dispatchMouseEvent",
                            json!({
                                "type": "mousePressed",
                                "x": x,
                                "y": y,
                                "button": btn,
                                "buttons": 1,
                                "clickCount": count,
                                "modifiers": modifiers,
                            }),
                        );
                        let _ = send_cdp_fire_and_forget(
                            webview,
                            "Input.dispatchMouseEvent",
                            json!({
                                "type": "mouseReleased",
                                "x": x,
                                "y": y,
                                "button": btn,
                                "buttons": 0,
                                "clickCount": count,
                                "modifiers": modifiers,
                            }),
                        );
                    }
                }
                _ => {
                    let btn = button.unwrap_or_else(|| "left".to_owned());
                    let _ = send_cdp_fire_and_forget(
                        webview,
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y, "modifiers": modifiers }),
                    );
                    let _ = send_cdp_fire_and_forget(
                        webview,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mousePressed",
                            "x": x,
                            "y": y,
                            "button": btn,
                            "buttons": 1,
                            "clickCount": click_count.unwrap_or(1),
                            "modifiers": modifiers,
                        }),
                    );
                    let _ = send_cdp_fire_and_forget(
                        webview,
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseReleased",
                            "x": x,
                            "y": y,
                            "button": btn,
                            "buttons": 0,
                            "clickCount": click_count.unwrap_or(1),
                            "modifiers": modifiers,
                        }),
                    );
                }
            }
        }
        BrowserStreamControl::Key {
            kind,
            key,
            code,
            text,
            modifiers,
            vk,
        } => {
            let cdp_type = if kind == "up" { "keyUp" } else { "rawKeyDown" };
            let modifiers = modifiers.unwrap_or(0);
            let mut payload = json!({
                "type": cdp_type,
                "key": key,
                "modifiers": modifiers,
            });
            if let Some(code) = code.filter(|s| !s.is_empty()) {
                payload["code"] = Value::String(code);
            }
            if let Some(vk) = vk.filter(|v| *v > 0) {
                payload["windowsVirtualKeyCode"] = json!(vk);
                payload["nativeVirtualKeyCode"] = json!(vk);
            }
            if cdp_type == "rawKeyDown" {
                if let Some(t) = text.filter(|s| !s.is_empty()) {
                    // 带可打印字符且无 Ctrl/Alt/Meta 修饰键时，用 keyDown 让 Chromium 同时触发 char 事件。
                    if modifiers & (2 | 1 | 4) == 0 {
                        payload["type"] = Value::String("keyDown".to_owned());
                        payload["text"] = Value::String(t.clone());
                        payload["unmodifiedText"] = Value::String(t);
                    }
                }
            }
            let _ = send_cdp_fire_and_forget(webview, "Input.dispatchKeyEvent", payload);
        }
        BrowserStreamControl::InsertText { text } => {
            if !text.is_empty() {
                let _ = send_cdp_fire_and_forget(
                    webview,
                    "Input.insertText",
                    json!({ "text": text }),
                );
            }
        }
        BrowserStreamControl::Refresh => {
            let app = app.clone();
            let webview = webview.clone();
            let tab_id = tab_id.to_owned();
            tauri::async_runtime::spawn(async move {
                push_snapshot_frame(&app, &webview, &tab_id).await;
            });
        }
    }
}

/// 为远程 WebSocket 客户端启动 CDP Screencast 实时投屏会话。
pub fn start_browser_stream<R: tauri::Runtime>(
    app: AppHandle<R>,
    tab_id: String,
    url: Option<String>,
    width: f64,
    height: f64,
    dpr: f64,
) -> Option<BrowserStreamSession>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
    R::RuntimeWebviewAttributes: AsCefWebviewAttributes,
{
    if *crate::HEADLESS {
        return None;
    }

    let rx = {
        let mut map = screencasts().lock().ok()?;
        let entry = map.entry(tab_id.clone()).or_insert_with(|| {
            let (tx, _) = tokio::sync::watch::channel(None);
            ScreencastEntry {
                tx,
                subscribers: 0,
                has_frame: false,
            }
        });
        entry.subscribers += 1;
        entry.tx.subscribe()
    };

    let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel();

    tauri::async_runtime::spawn(async move {
        let req_w = width.clamp(320.0, 2560.0).round();
        let req_h = height.clamp(240.0, 2000.0).round();

        // open_tab / ensure_cdp_observer / send_dev_tools_message 内部会同步等主线程，放到 blocking 池。
        let init_app = app.clone();
        let init_tab_id = tab_id.clone();
        let init_url = url.clone();
        let webview = match tauri::async_runtime::spawn_blocking(move || {
            let webview = match get_child_webview(&init_app, &init_tab_id) {
                Ok(w) => w,
                Err(_) => {
                    let open_args = BrowserActionArgs {
                        action: "open".to_owned(),
                        tab_id: Some(init_tab_id.clone()),
                        url: init_url,
                        width: Some(req_w),
                        height: Some(req_h),
                        visible: Some(false),
                        ..Default::default()
                    };
                    open_tab(&init_app, &open_args, true)?;
                    get_child_webview(&init_app, &init_tab_id)?
                }
            };
            ensure_remote_active(&init_app, &init_tab_id, req_w, req_h);
            sync_remote_viewport(&init_app, &init_tab_id, req_w, req_h);
            ensure_cdp_observer(&init_app, &webview, &init_tab_id)?;
            let (max_w, max_h) = compute_screencast_bounds(req_w, req_h, dpr);
            let _ = send_cdp_fire_and_forget(
                &webview,
                "Page.startScreencast",
                json!({
                    "format": "jpeg",
                    "quality": 85,
                    "maxWidth": max_w,
                    "maxHeight": max_h,
                    "everyNthFrame": 1,
                }),
            );
            Ok::<_, AppCommandError>(webview)
        })
        .await
        {
            Ok(Ok(w)) => w,
            Ok(Err(err)) => {
                tracing::warn!("[browser-stream] init failed for `{tab_id}`: {}", err.message);
                decrement_screencast(&app, &tab_id);
                return;
            }
            Err(err) => {
                tracing::warn!("[browser-stream] init join failed for `{tab_id}`: {err}");
                decrement_screencast(&app, &tab_id);
                return;
            }
        };

        // 首帧保底：新开 Tab 或完全静止页面在 200ms / 800ms 内未产生 Screencast 帧时主动补截一帧。
        {
            let snap_app = app.clone();
            let snap_webview = webview.clone();
            let snap_tab_id = tab_id.clone();
            tauri::async_runtime::spawn(async move {
                for delay_ms in [200_u64, 600_u64] {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    let needs_snapshot = screencasts()
                        .lock()
                        .ok()
                        .and_then(|map| {
                            map.get(&snap_tab_id)
                                .map(|e| e.subscribers > 0 && !e.has_frame)
                        })
                        .unwrap_or(false);
                    if !needs_snapshot {
                        break;
                    }
                    push_snapshot_frame(&snap_app, &snap_webview, &snap_tab_id).await;
                }
            });
        }

        while let Some(ctrl) = control_rx.recv().await {
            let ctrl_app = app.clone();
            let ctrl_webview = webview.clone();
            let ctrl_tab_id = tab_id.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                dispatch_stream_control(&ctrl_app, &ctrl_webview, &ctrl_tab_id, ctrl);
            })
            .await;
        }

        let stop_app = app.clone();
        let stop_tab_id = tab_id.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            decrement_screencast(&stop_app, &stop_tab_id);
        })
        .await;
    });

    Some(BrowserStreamSession {
        frames: rx,
        control: control_tx,
    })
}

fn decrement_screencast<R: tauri::Runtime>(app: &AppHandle<R>, tab_id: &str)
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let should_stop = {
        let Ok(mut map) = screencasts().lock() else {
            return;
        };
        let Some(entry) = map.get_mut(tab_id) else {
            return;
        };
        entry.subscribers = entry.subscribers.saturating_sub(1);
        if entry.subscribers == 0 {
            map.remove(tab_id);
            true
        } else {
            false
        }
    };
    if should_stop {
        if let Ok(webview) = get_child_webview(app, tab_id) {
            let _ = send_cdp_fire_and_forget(&webview, "Page.stopScreencast", json!({}));
        }
    }
}

/// 浏览器页面缩放离散档位（百分比，范围 50%–200%）。
const ZOOM_STEPS: &[u32] = &[50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];

/// 将缩放百分比转换为 Chromium/CEF 的 `zoom_level`（`factor = 1.2^zoom_level`）。
fn percent_to_zoom_level(percent: u32) -> f64 {
    let clamped = percent.clamp(50, 200);
    if clamped == 100 {
        0.0
    } else {
        (f64::from(clamped) / 100.0).ln() / 1.2_f64.ln()
    }
}

/// 将 CEF `zoom_level` 还原为 50–200 范围内的百分比整数。
fn zoom_level_to_percent(level: f64) -> u32 {
    if !level.is_finite() {
        return 100;
    }
    let raw = (1.2_f64.powf(level) * 100.0).round() as i64;
    raw.clamp(50, 200) as u32
}

/// 按离散缩放档位计算下一个百分比。
fn next_zoom_percent(current: u32, mode: &str) -> u32 {
    match mode {
        "in" => ZOOM_STEPS
            .iter()
            .copied()
            .find(|&step| step > current)
            .unwrap_or(200),
        "out" => ZOOM_STEPS
            .iter()
            .rev()
            .copied()
            .find(|&step| step < current)
            .unwrap_or(50),
        "reset" => 100,
        _ => current.clamp(50, 200),
    }
}

/// 向前端推送指定 Tab 的原生导航栈与加载态。
fn emit_nav_state<R: tauri::Runtime>(
    app: &AppHandle<R>,
    webview: &tauri::Webview<R>,
    tab_id: &str,
    is_loading_override: Option<bool>,
) where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let app = app.clone();
    let tab_id = tab_id.to_owned();
    let _ = webview.with_cef_webview(move |view| {
        use cef::ImplBrowser;
        let browser = view.browser();
        let can_go_back = browser.can_go_back() != 0;
        let can_go_forward = browser.can_go_forward() != 0;
        let is_loading = is_loading_override.unwrap_or_else(|| browser.is_loading() != 0);
        let _ = app.emit(
            "browser://nav-state",
            json!({
                "tabId": tab_id,
                "canGoBack": can_go_back,
                "canGoForward": can_go_forward,
                "isLoading": is_loading,
            }),
        );
    });
}

/// 异步查询指定 Tab 当前的 CEF 原生导航栈与加载态。
async fn query_nav_state<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
) -> Result<Value, AppCommandError>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    webview
        .with_cef_webview(move |view| {
            use cef::ImplBrowser;
            let browser = view.browser();
            let _ = tx.send(json!({
                "canGoBack": browser.can_go_back() != 0,
                "canGoForward": browser.can_go_forward() != 0,
                "isLoading": browser.is_loading() != 0,
            }));
        })
        .map_err(|e| AppCommandError::task_execution_failed(format!("nav_state failed: {e}")))?;
    tokio::time::timeout(Duration::from_secs(2), rx)
        .await
        .map_err(|_| AppCommandError::task_execution_failed("nav_state timed out"))?
        .map_err(|_| AppCommandError::task_execution_failed("nav_state channel closed"))
}

/// Agent 经控制面可用的操作；`eval` / `bounds` 只给界面用。
const CONTROL_ACTIONS: &[&str] = &[
    "open",
    "list",
    "navigate",
    "back",
    "forward",
    "reload",
    "stop",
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
    R::RuntimeWebviewAttributes: AsCefWebviewAttributes,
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
    R::RuntimeWebviewAttributes: AsCefWebviewAttributes,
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
            webview
                .with_cef_webview(|view| {
                    use cef::ImplBrowser;
                    let browser = view.browser();
                    if browser.can_go_back() != 0 {
                        browser.go_back();
                    }
                })
                .map_err(|e| {
                    AppCommandError::task_execution_failed(format!("browser back failed: {e}"))
                })?;
            emit_nav_state(&app, &webview, &tab_id, None);
            Ok(json!({ "ok": true }))
        }
        "forward" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            webview
                .with_cef_webview(|view| {
                    use cef::ImplBrowser;
                    let browser = view.browser();
                    if browser.can_go_forward() != 0 {
                        browser.go_forward();
                    }
                })
                .map_err(|e| {
                    AppCommandError::task_execution_failed(format!("browser forward failed: {e}"))
                })?;
            emit_nav_state(&app, &webview, &tab_id, None);
            Ok(json!({ "ok": true }))
        }
        "stop" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            webview
                .with_cef_webview(|view| {
                    use cef::ImplBrowser;
                    view.browser().stop_load();
                })
                .map_err(|e| {
                    AppCommandError::task_execution_failed(format!("browser stop failed: {e}"))
                })?;
            emit_nav_state(&app, &webview, &tab_id, Some(false));
            Ok(json!({ "ok": true }))
        }
        "nav_state" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            query_nav_state(&webview).await
        }
        "devtools" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            let mode = args.mode.as_deref().unwrap_or("toggle").to_owned();
            let (tx, rx) = tokio::sync::oneshot::channel();
            webview
                .with_cef_webview(move |view| {
                    use cef::{ImplBrowser, ImplBrowserHost};
                    let open = if let Some(host) = view.browser().host() {
                        let currently_open = host.has_dev_tools() != 0;
                        match mode.as_str() {
                            "open" => {
                                if !currently_open {
                                    host.show_dev_tools(None, None, None, None);
                                }
                                true
                            }
                            "close" => {
                                if currently_open {
                                    host.close_dev_tools();
                                }
                                false
                            }
                            _ => {
                                if currently_open {
                                    host.close_dev_tools();
                                    false
                                } else {
                                    host.show_dev_tools(None, None, None, None);
                                    true
                                }
                            }
                        }
                    } else {
                        false
                    };
                    let _ = tx.send(open);
                })
                .map_err(|e| {
                    AppCommandError::task_execution_failed(format!("browser devtools failed: {e}"))
                })?;
            let open = tokio::time::timeout(Duration::from_secs(2), rx)
                .await
                .ok()
                .and_then(|res| res.ok())
                .unwrap_or(false);
            Ok(json!({ "open": open }))
        }
        "find" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            let query = args.query.clone().unwrap_or_default();
            let forward = i32::from(args.forward.unwrap_or(true));
            let match_case = i32::from(args.match_case.unwrap_or(false));
            let find_next = i32::from(args.find_next.unwrap_or(false));
            webview
                .with_cef_webview(move |view| {
                    use cef::{ImplBrowser, ImplBrowserHost};
                    let Some(host) = view.browser().host() else {
                        return;
                    };
                    if query.is_empty() {
                        host.stop_finding(1);
                    } else {
                        let search_text = cef::CefString::from(query.as_str());
                        host.find(Some(&search_text), forward, match_case, find_next);
                    }
                })
                .map_err(|e| {
                    AppCommandError::task_execution_failed(format!("browser find failed: {e}"))
                })?;
            Ok(json!({ "ok": true }))
        }
        "stop_find" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            webview
                .with_cef_webview(|view| {
                    use cef::{ImplBrowser, ImplBrowserHost};
                    if let Some(host) = view.browser().host() {
                        host.stop_finding(1);
                    }
                })
                .map_err(|e| {
                    AppCommandError::task_execution_failed(format!(
                        "browser stop_find failed: {e}"
                    ))
                })?;
            Ok(json!({ "ok": true }))
        }
        "zoom" => {
            let tab_id = require_tab_id(&args)?;
            let webview = get_child_webview(&app, &tab_id)?;
            let mode = args.mode.clone();
            let explicit_percent = args.percent;
            let (tx, rx) = tokio::sync::oneshot::channel();
            webview
                .with_cef_webview(move |view| {
                    use cef::{ImplBrowser, ImplBrowserHost};
                    let percent = if let Some(host) = view.browser().host() {
                        let current = zoom_level_to_percent(host.zoom_level());
                        if let Some(p) = explicit_percent {
                            let target = p.clamp(50, 200);
                            host.set_zoom_level(percent_to_zoom_level(target));
                            target
                        } else if let Some(m) = mode.as_deref() {
                            match m {
                                "in" | "out" | "reset" => {
                                    let target = next_zoom_percent(current, m);
                                    host.set_zoom_level(percent_to_zoom_level(target));
                                    target
                                }
                                _ => current,
                            }
                        } else {
                            current
                        }
                    } else {
                        100
                    };
                    let _ = tx.send(percent);
                })
                .map_err(|e| {
                    AppCommandError::task_execution_failed(format!("browser zoom failed: {e}"))
                })?;
            let percent = tokio::time::timeout(Duration::from_secs(2), rx)
                .await
                .ok()
                .and_then(|res| res.ok())
                .unwrap_or(100);
            Ok(json!({ "percent": percent }))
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
                // 关闭 Tab 时一并关闭关联的 DevTools 窗口，避免残留孤儿调试窗口。
                let _ = webview.with_cef_webview(|view| {
                    use cef::{ImplBrowser, ImplBrowserHost};
                    if let Some(host) = view.browser().host() {
                        if host.has_dev_tools() != 0 {
                            host.close_dev_tools();
                        }
                    }
                });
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
            if let Ok(mut set) = cdp_bridged().lock() {
                set.remove(&tab_id);
            }
            if let Ok(mut list) = active_downloads().lock() {
                list.retain(|item| item.tab_id != tab_id);
            }
            if let Ok(mut map) = screencasts().lock() {
                map.remove(&tab_id);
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
            let resolved_sel = resolve_browser_selector(selector);
            let sel_json = serde_json::to_string(&resolved_sel).unwrap_or_else(|_| "\"\"".into());
            let script = format!(
                r#"(() => {{
                  const el = document.querySelector({sel_json});
                  if (!el) return {{ ok: false, error: "element not found (hint: re-run snapshot to refresh @eN refs)" }};
                  if (el.disabled || el.getAttribute("aria-disabled") === "true") {{
                    return {{ ok: false, error: "element is disabled" }};
                  }}
                  const rect = el.getBoundingClientRect();
                  const style = window.getComputedStyle(el);
                  if (style.display === "none" || style.visibility === "hidden" || (rect.width === 0 && rect.height === 0)) {{
                    return {{ ok: false, error: "element is not visible" }};
                  }}
                  el.scrollIntoView({{ block: "center" }});
                  el.click();
                  return {{ ok: true, tag: el.tagName, text: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 120) }};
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
            let resolved_sel = resolve_browser_selector(selector);
            let sel_json = serde_json::to_string(&resolved_sel).unwrap_or_else(|_| "\"\"".into());
            let txt_json = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
            let script = format!(
                r#"(() => {{
                  const el = document.querySelector({sel_json});
                  if (!el) return {{ ok: false, error: "element not found (hint: re-run snapshot to refresh @eN refs)" }};
                  if (el.disabled) return {{ ok: false, error: "element is disabled" }};
                  el.scrollIntoView({{ block: "center" }});
                  el.focus();
                  if ("value" in el) {{
                    const proto = el.tagName === "TEXTAREA"
                      ? HTMLTextAreaElement.prototype
                      : el.tagName === "SELECT"
                        ? HTMLSelectElement.prototype
                        : HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                    if (setter) setter.call(el, {txt_json});
                    else el.value = {txt_json};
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
                &app,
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
                        &app,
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
                        &app,
                        &webview,
                        &tab_id,
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y }),
                        timeout,
                    )
                    .await;
                    cdp_call(
                        &app,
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
                        &app,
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
                    &app,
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
                cdp_call(&app, &webview, &tab_id, "Input.dispatchKeyEvent", down, timeout).await?;
                cdp_call(
                    &app,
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
        "theme_selection" => {
            let color = args.color.as_deref().and_then(sanitize_selection_color);
            if let Ok(mut guard) = selection_color_store().lock() {
                *guard = color.clone();
            }
            if let Some(tab_id) = args
                .tab_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Ok(webview) = get_child_webview(&app, tab_id) {
                    apply_selection_color_to_webview(&webview, color.as_deref());
                }
            } else {
                let ids: Vec<String> = tabs_map()
                    .lock()
                    .map(|map| map.keys().cloned().collect())
                    .unwrap_or_default();
                for id in ids {
                    if let Ok(webview) = get_child_webview(&app, &id) {
                        apply_selection_color_to_webview(&webview, color.as_deref());
                    }
                }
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
) -> Result<Value, AppCommandError>
where
    R::WebviewDispatcher: AsCefWebviewDispatcher,
    R::RuntimeWebviewAttributes: AsCefWebviewAttributes,
{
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
    let load_app = app.clone();
    let load_tab_id = tab_id.clone();
    let title_app = app.clone();
    let title_tab_id = tab_id.clone();
    let new_win_app = app.clone();
    let download_app = app.clone();
    let download_tab_id = tab_id.clone();
    let ctx_app = app.clone();
    let ctx_tab_id = tab_id.clone();
    let blocked_origin = app_origin(app);
    let new_win_blocked_origin = blocked_origin.clone();
    let download_blocked_origin = blocked_origin.clone();

    // 先建在屏幕外，再由 apply_native_state 摆到期望位置：建好之前到达的摆放也不丢，隐藏创建也不闪
    let bounds = match desktop_rect(&tab_id) {
        Some((x, y, width, height)) => make_bounds(x, y, width, height),
        None => make_offscreen_bounds(width, height),
    };
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url.clone()))
        .position(bounds.position)
        .size(bounds.size)
        .initialization_script(CONSOLE_INIT_SCRIPT)
        .on_context_menu(move |event| {
            // 普通网页未消费的右键已由 CONSOLE_INIT_SCRIPT 拦截并 preventDefault；
            // 落到 CEF 原生层的典型场景是内置 PDF 插件（MimeHandlerView）和跨域 iframe，
            // 在此直接屏蔽 Chromium 原生菜单并复用 browser://contextmenu 渲染 Berth 菜单。
            let (fallback_url, fallback_title) = tabs_map()
                .lock()
                .ok()
                .and_then(|map| {
                    map.get(&ctx_tab_id)
                        .map(|meta| (meta.url.clone(), meta.title.clone()))
                })
                .unwrap_or_default();
            let page_url = event.page_url.trim();
            let url = if !page_url.is_empty() && !page_url.starts_with("chrome-extension://") {
                page_url.to_owned()
            } else {
                fallback_url
            };
            let selection_text = truncate_chars(event.selection_text.trim(), MAX_BRIDGE_TEXT_CHARS);
            let link_url = {
                let s = event.link_url.trim();
                (!s.is_empty()).then(|| truncate_chars(s, 4_096))
            };
            let src_url = {
                let s = event.src_url.trim();
                (!s.is_empty() && !s.starts_with("chrome-extension://"))
                    .then(|| truncate_chars(s, 4_096))
            };
            let _ = ctx_app.emit(
                "browser://contextmenu",
                json!({
                    "tabId": ctx_tab_id,
                    "x": event.x as f64,
                    "y": event.y as f64,
                    "selectionText": selection_text,
                    "linkUrl": link_url,
                    "srcUrl": src_url,
                    "isEditable": event.is_editable,
                    "url": url,
                    "title": fallback_title,
                }),
            );
            true
        })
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
            // 本回调运行在 CEF UI（主）线程上，避免同步重入主线程消息队列。
            let app_clone = nav_app.clone();
            let tab_id_clone = nav_tab_id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Ok(webview) = get_child_webview(&app_clone, &tab_id_clone) {
                    emit_nav_state(&app_clone, &webview, &tab_id_clone, None);
                }
            });
            true
        })
        .on_page_load(move |webview, payload| {
            let is_loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
            // 注意：`on_page_load` 运行在 CEF UI（主）线程上，严禁同步调用
            // `ensure_cdp_bridge`（内部 `on_dev_tools_protocol` / `send_dev_tools_message`
            // 会向主线程投递消息并 `rx.recv()` 等待回复，在 macOS 上必然触发主线程自死锁）。
            let app_clone = load_app.clone();
            let tab_id_clone = load_tab_id.clone();
            let webview_clone = webview.clone();
            tauri::async_runtime::spawn_blocking(move || {
                emit_nav_state(&app_clone, &webview_clone, &tab_id_clone, Some(is_loading));
                ensure_cdp_bridge(&app_clone, &webview_clone, &tab_id_clone);
                if !is_loading {
                    let color = selection_color_store()
                        .lock()
                        .ok()
                        .and_then(|guard| guard.clone());
                    if color.is_some() {
                        apply_selection_color_to_webview(&webview_clone, color.as_deref());
                    }
                }
            });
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
        .on_new_window(move |target_url, features| {
            // 安全红线：绝不允许外部网页或弹窗导航至 Berth App Origin。
            if new_win_blocked_origin.as_deref()
                == Some(target_url.origin().ascii_serialization().as_str())
            {
                return NewWindowResponse::Deny;
            }
            // 带显式尺寸或位置特征的弹窗（典型如 OAuth 授权窗口）放行原生弹窗，保留 window.opener。
            if features.size().is_some() || features.position().is_some() {
                return NewWindowResponse::Allow;
            }
            let _ = new_win_app.emit(
                "browser://open-tab",
                json!({ "url": target_url.to_string() }),
            );
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    // 安全红线：禁止下载 Berth App Origin 资源。
                    if download_blocked_origin.as_deref()
                        == Some(url.origin().ascii_serialization().as_str())
                    {
                        return false;
                    }
                    let safe_name = sanitize_download_file_name(destination.as_path(), &url);
                    let download_dir = resolve_download_dir(&download_app);
                    let (final_name, final_path) =
                        allocate_unique_download_path(&download_dir, &safe_name);
                    *destination = final_path.clone();

                    let id = format!("dl-{}", NEXT_DOWNLOAD_ID.fetch_add(1, Ordering::Relaxed));
                    record_active_download(ActiveDownload {
                        id: id.clone(),
                        tab_id: download_tab_id.clone(),
                        url: url.to_string(),
                        file_name: final_name.clone(),
                        path: final_path.clone(),
                    });
                    let _ = download_app.emit(
                        "browser://download",
                        json!({
                            "tabId": download_tab_id,
                            "id": id,
                            "fileName": final_name,
                            "path": final_path.to_string_lossy().to_string(),
                            "state": "started",
                        }),
                    );
                    true
                }
                DownloadEvent::Finished { url, path, success } => {
                    if download_blocked_origin.as_deref()
                        == Some(url.origin().ascii_serialization().as_str())
                    {
                        return true;
                    }
                    let url_str = url.to_string();
                    let matched = take_active_download(&download_tab_id, &url_str, path.as_deref());
                    let final_path = path
                        .or_else(|| matched.as_ref().map(|entry| entry.path.clone()));
                    let file_name = final_path
                        .as_deref()
                        .and_then(|p| p.file_name().and_then(|n| n.to_str()))
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .or_else(|| matched.as_ref().map(|entry| entry.file_name.clone()))
                        .unwrap_or_else(|| sanitize_download_file_name(Path::new(""), &url));
                    let id = matched
                        .map(|entry| entry.id)
                        .unwrap_or_else(|| {
                            format!("dl-{}", NEXT_DOWNLOAD_ID.fetch_add(1, Ordering::Relaxed))
                        });
                    let _ = download_app.emit(
                        "browser://download",
                        json!({
                            "tabId": download_tab_id,
                            "id": id,
                            "fileName": file_name,
                            "path": final_path.map(|p| p.to_string_lossy().to_string()),
                            "state": if success { "completed" } else { "failed" },
                        }),
                    );
                    true
                }
                _ => true,
            }
        });

    let webview = window.add_child(builder).map_err(|e| {
        AppCommandError::task_execution_failed(format!("failed to create browser webview: {e}"))
    })?;
    ensure_cdp_bridge(app, &webview, &tab_id);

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

/// 把 `@e12` / `ref=e12` 短编号解析为 `[data-berth-ref="e12"]`，其余原样作为 CSS selector。
fn resolve_browser_selector(selector: &str) -> String {
    let trimmed = selector.trim();
    let ref_id = trimmed
        .strip_prefix('@')
        .or_else(|| trimmed.strip_prefix("ref="));
    if let Some(id) = ref_id {
        if let Some(rest) = id.strip_prefix('e') {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                return format!(r#"[data-berth-ref="{id}"]"#);
            }
        }
    }
    trimmed.to_owned()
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

  // 清除旧短编号，为当前可见的可交互元素分配确定性 @eN 引用（参考 agent-browser / Playwright MCP）。
  for (const prev of document.querySelectorAll("[data-berth-ref]")) {
    prev.removeAttribute("data-berth-ref");
  }
  const INTERACTIVE_SEL = [
    "a[href]",
    "button",
    "input:not([type='hidden'])",
    "textarea",
    "select",
    "[role='button']",
    "[role='link']",
    "[role='tab']",
    "[role='checkbox']",
    "[role='menuitem']",
    "[contenteditable='true']"
  ].join(",");
  const elements = [];
  let seq = 1;
  for (const el of document.querySelectorAll(INTERACTIVE_SEL)) {
    if (elements.length >= 80) break;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;

    const tag = el.tagName.toLowerCase();
    const roleAttr = el.getAttribute("role") || "";
    const role = roleAttr || (tag === "a" ? "link" : tag === "button" ? "button" : tag);
    const label = (
      el.getAttribute("aria-label") ||
      el.innerText ||
      el.getAttribute("title") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("name") ||
      ""
    ).replace(/\s+/g, " ").trim().slice(0, 100);
    const href = tag === "a" && el.href && el.href.startsWith("http") ? el.href : "";
    if (!label && !href && tag !== "input" && tag !== "textarea" && tag !== "select") continue;

    const refId = `e${seq++}`;
    el.setAttribute("data-berth-ref", refId);
    const item = { ref: refId, role };
    if (label) item.text = label;
    if (href) item.href = href;
    const ph = el.getAttribute("placeholder");
    if (ph && ph !== label) item.placeholder = ph.slice(0, 80);
    if ((tag === "input" || tag === "textarea" || tag === "select") && "value" in el && el.value) {
      const t = (el.getAttribute("type") || "").toLowerCase();
      item.value = t === "password" ? "***" : String(el.value).slice(0, 60);
    }
    if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
    elements.push(item);
  }
  return { url, title, text, links, inputs, elements };
})()"#;
