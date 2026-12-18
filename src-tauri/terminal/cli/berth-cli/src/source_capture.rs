//! 网页来源归档编排模块：CLI (`berth source capture`) 与 MCP (`berth_source_capture`) 共用。
//!
//! 复用现有 GUI 控制面 `browser.action` 与 `berth_core::knowledge::source_capture::capture_web_source`，
//! 与桌面 GUI 100% 共用同一套核心归档逻辑。

use std::ffi::OsString;
use std::fmt;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::gui_client::{self, GuiClientError};
use crate::CliError;

/// 同 session 并发抓图上限（与核心回退抓取并发度保持一致）。
const IMAGE_FETCH_CONCURRENCY: usize = 4;

/// 网页来源归档冲突处理策略（与 `berth_core::knowledge::source_capture::ConflictPolicy` 一一对应）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CaptureConflictPolicy {
    Conflict,
    SaveAsNew,
    Update,
}

impl CaptureConflictPolicy {
    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "conflict" => Ok(Self::Conflict),
            "save_as_new" | "saveAsNew" => Ok(Self::SaveAsNew),
            "update" => Ok(Self::Update),
            other => Err(format!(
                "invalid onConflict '{other}'; expected one of: conflict, save_as_new, update"
            )),
        }
    }
}

/// CLI 与 MCP 共用的网页归档选项。
#[derive(Debug, Clone)]
pub(crate) struct SourceCaptureOptions {
    pub(crate) target: String,
    pub(crate) folder: Option<String>,
    pub(crate) archive_original: bool,
    pub(crate) download_images: bool,
    pub(crate) deduplicate: bool,
    pub(crate) note_id: Option<String>,
    pub(crate) base_rev: Option<i64>,
    pub(crate) on_conflict: Option<CaptureConflictPolicy>,
}

impl Default for SourceCaptureOptions {
    fn default() -> Self {
        Self {
            target: "active".to_owned(),
            folder: None,
            archive_original: true,
            download_images: true,
            deduplicate: true,
            note_id: None,
            base_rev: None,
            on_conflict: None,
        }
    }
}

/// 结构化采集错误，便于 CLI `--json` 与 MCP 稳定识别错误类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SourceCaptureError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
    pub(crate) exit_code: u8,
}

impl SourceCaptureError {
    pub(crate) fn browser_unavailable(message: impl Into<String>) -> Self {
        Self {
            code: "browser_unavailable",
            message: message.into(),
            exit_code: crate::EXIT_GUI_UNAVAILABLE,
        }
    }

    pub(crate) fn no_active_browser_tab(message: impl Into<String>) -> Self {
        Self {
            code: "no_active_browser_tab",
            message: message.into(),
            exit_code: crate::EXIT_TARGET_NOT_FOUND,
        }
    }

    pub(crate) fn page_navigated(message: impl Into<String>) -> Self {
        Self {
            code: "page_navigated",
            message: message.into(),
            exit_code: crate::EXIT_REJECTED,
        }
    }

    pub(crate) fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_params",
            message: message.into(),
            exit_code: crate::EXIT_USER_ERROR,
        }
    }

    pub(crate) fn capture_failed(message: impl Into<String>) -> Self {
        Self {
            code: "capture_failed",
            message: message.into(),
            exit_code: 1,
        }
    }

    pub(crate) fn to_json_value(&self) -> Value {
        json!({
            "error": {
                "code": self.code,
                "message": self.message,
            }
        })
    }

    pub(crate) fn into_cli_error(self, json_mode: bool) -> CliError {
        let json_message = json_mode.then(|| self.to_json_value().to_string());
        CliError {
            exit_code: self.exit_code,
            message: self.to_string(),
            json_message,
        }
    }
}

impl fmt::Display for SourceCaptureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

/// 浏览器控制桥抽象：生产环境走 GUI control socket，单元测试可注入 mock 实现。
pub(crate) trait BrowserBridge: Send + Sync {
    fn call_action(
        &self,
        action: &str,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, SourceCaptureError>> + Send + '_>>;
}

/// 经现有 GUI 控制面 `browser.action` 调用 Electron 内置浏览器（复用单条握手连接）。
pub(crate) struct GuiBrowserBridge {
    connection: Arc<std::sync::Mutex<gui_client::GuiControlConnection>>,
}

impl GuiBrowserBridge {
    pub(crate) fn new(gui_endpoint: Option<OsString>) -> Self {
        Self {
            connection: Arc::new(std::sync::Mutex::new(
                gui_client::GuiControlConnection::new(
                    gui_endpoint,
                    berth_control_proto::CAPABILITY_BROWSER,
                ),
            )),
        }
    }
}

impl BrowserBridge for GuiBrowserBridge {
    fn call_action(
        &self,
        action: &str,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, SourceCaptureError>> + Send + '_>> {
        let action = action.to_owned();
        let connection = Arc::clone(&self.connection);
        Box::pin(async move {
            let mut params = json!({
                "action": action,
                "payload": payload,
            });
            if let Some(timeout_ms) = params["payload"].get("timeoutMs").and_then(Value::as_u64) {
                params["timeoutMs"] = json!(timeout_ms);
            }
            let res = tokio::task::spawn_blocking(move || {
                let mut conn = connection
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                conn.call_browser_action(params)
            })
            .await
            .map_err(|e| SourceCaptureError::capture_failed(format!("browser task failed: {e}")))?;

            res.map_err(map_gui_client_error)
        })
    }
}

/// 将 GUI 控制面错误分类映射为结构化 `SourceCaptureError`，无桌面宿主时明确返回 `browser_unavailable`。
fn map_gui_client_error(err: GuiClientError) -> SourceCaptureError {
    let lower = err.message.to_ascii_lowercase();
    let is_unavailable = matches!(
        err.kind,
        "gui_unavailable" | "incompatible_version" | "not_found"
    ) || lower.contains("not available")
        || lower.contains("browser_unavailable")
        || lower.contains("desktop rpc")
        || lower.contains("not connected");

    if is_unavailable {
        return SourceCaptureError::browser_unavailable(format!(
            "内置浏览器不可用（需要运行中的 Berth 桌面端连接）：{}",
            err.message
        ));
    }
    SourceCaptureError::capture_failed(err.message)
}

#[derive(Debug, Clone)]
struct ExtractedImageRef {
    src: String,
    alt: Option<String>,
}

#[derive(Debug, Clone)]
struct ExtractedArticlePayload {
    tab_id: String,
    url: String,
    canonical_url: Option<String>,
    navigation_revision: Option<u64>,
    title: String,
    author: Option<String>,
    published: Option<String>,
    site_name: Option<String>,
    captured_at: Option<String>,
    markdown: String,
    clean_html: Option<String>,
    images: Vec<ExtractedImageRef>,
}

fn opt_non_empty_str(val: &Value, key: &str) -> Option<String> {
    val.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// 从 `list` 返回的标签页列表中选择当前可见且活跃的标签页。
fn pick_active_tab_id(list_result: &Value) -> Result<String, SourceCaptureError> {
    let tabs = list_result
        .get("tabs")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SourceCaptureError::capture_failed("浏览器 list 返回格式异常：缺少 tabs 数组")
        })?;

    let active = tabs
        .iter()
        .find(|tab| {
            tab.get("visible").and_then(Value::as_bool) == Some(true)
                && tab.get("sleeping").and_then(Value::as_bool) != Some(true)
        })
        .or_else(|| {
            tabs.iter()
                .find(|tab| tab.get("visible").and_then(Value::as_bool) == Some(true))
        });

    let Some(tab) = active else {
        return Err(SourceCaptureError::no_active_browser_tab(
            "未找到当前激活的内置浏览器标签页，请先在 Berth 中打开网页或显式指定 target tabId",
        ));
    };

    opt_non_empty_str(tab, "tabId").ok_or_else(|| {
        SourceCaptureError::no_active_browser_tab("当前激活浏览器标签页缺少有效 tabId")
    })
}

fn parse_extracted_article(
    fallback_tab_id: &str,
    include_clean_html: bool,
    raw: &Value,
) -> Result<ExtractedArticlePayload, SourceCaptureError> {
    let url = opt_non_empty_str(raw, "url").ok_or_else(|| {
        SourceCaptureError::capture_failed("extract_article 返回缺少有效 url，无法归档")
    })?;
    let markdown = raw
        .get("markdown")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let title = raw
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let tab_id = opt_non_empty_str(raw, "tabId").unwrap_or_else(|| fallback_tab_id.to_owned());
    let navigation_revision = raw.get("navigationRevision").and_then(Value::as_u64);
    let clean_html = if include_clean_html {
        opt_non_empty_str(raw, "cleanHtml")
    } else {
        None
    };

    let images = raw
        .get("images")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let src = opt_non_empty_str(item, "src")?;
                    let alt = opt_non_empty_str(item, "alt");
                    Some(ExtractedImageRef { src, alt })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(ExtractedArticlePayload {
        tab_id,
        url,
        canonical_url: opt_non_empty_str(raw, "canonicalUrl"),
        navigation_revision,
        title,
        author: opt_non_empty_str(raw, "author"),
        published: opt_non_empty_str(raw, "published"),
        site_name: opt_non_empty_str(raw, "siteName"),
        captured_at: opt_non_empty_str(raw, "capturedAt"),
        markdown,
        clean_html,
        images,
    })
}

/// 切页防误存校验：比对提取时的 `navigationRevision` 与 `url` 和最新 `nav_state`。
pub(crate) fn verify_tab_not_navigated(
    extracted_url: &str,
    extracted_revision: Option<u64>,
    nav_state: &Value,
) -> Result<(), SourceCaptureError> {
    if let (Some(expected_rev), Some(current_rev)) = (
        extracted_revision,
        nav_state.get("navigationRevision").and_then(Value::as_u64),
    ) {
        if current_rev != expected_rev {
            return Err(SourceCaptureError::page_navigated(format!(
                "采集期间页面已切换（navigationRevision 由 {expected_rev} 变为 {current_rev}），已中止归档以避免存错文章"
            )));
        }
    }

    if let Some(current_url) = opt_non_empty_str(nav_state, "url") {
        if current_url != extracted_url.trim() {
            return Err(SourceCaptureError::page_navigated(format!(
                "采集期间页面 URL 已切换（由 {} 变为 {}），已中止归档以避免存错文章",
                extracted_url.trim(),
                current_url
            )));
        }
    }

    Ok(())
}

/// 零依赖标准 RFC 4648 Base64 编码，用于将临时落盘的图片字节传给归档服务。
#[cfg(feature = "serve")]
fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut chunks = input.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

/// 读取 Electron 落盘的图片临时文件并编码为 base64，无论读取成功或失败均立即删除临时文件。
#[cfg(feature = "serve")]
async fn read_and_remove_temp_image_base64(temp_path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let path = std::path::PathBuf::from(&temp_path);
        let read_res = std::fs::read(&path);
        let _ = std::fs::remove_file(&path);
        read_res
            .map(|bytes| encode_base64(&bytes))
            .map_err(|err| format!("读取临时图片文件失败 ({temp_path}): {err}"))
    })
    .await
    .map_err(|err| format!("读取临时图片任务异常中止: {err}"))?
}

/// 并发调用 Electron `fetch_image` 抓取同 session 图片（上限 4 并发），失败保留 `error` 不静默丢弃。
#[cfg(feature = "serve")]
async fn fetch_images_via_bridge(
    bridge: Arc<dyn BrowserBridge>,
    tab_id: &str,
    images: &[ExtractedImageRef],
) -> Vec<berth_core::knowledge::source_capture::CapturedImageInput> {
    use berth_core::knowledge::source_capture::CapturedImageInput;

    if images.is_empty() {
        return Vec::new();
    }

    let mut slots: Vec<Option<CapturedImageInput>> = vec![None; images.len()];
    let mut join_set = tokio::task::JoinSet::new();
    let mut next_idx = 0usize;

    let spawn_one = |set: &mut tokio::task::JoinSet<(usize, CapturedImageInput)>, idx: usize| {
        let bridge = Arc::clone(&bridge);
        let tab_id = tab_id.to_owned();
        let img = images[idx].clone();
        set.spawn(async move {
            let input = match bridge
                .call_action(
                    "fetch_image",
                    json!({
                        "tabId": tab_id,
                        "url": img.src,
                        "allowTempFile": true,
                    }),
                )
                .await
            {
                Ok(val) if val.get("ok").and_then(Value::as_bool) == Some(true) => {
                    let content_type = opt_non_empty_str(&val, "contentType");
                    if let Some(temp_path) = opt_non_empty_str(&val, "tempPath") {
                        match read_and_remove_temp_image_base64(temp_path).await {
                            Ok(b64) => CapturedImageInput {
                                src: img.src,
                                alt: img.alt,
                                content_type,
                                base64: Some(b64),
                                error: None,
                            },
                            Err(err_msg) => CapturedImageInput {
                                src: img.src,
                                alt: img.alt,
                                content_type: None,
                                base64: None,
                                error: Some(err_msg),
                            },
                        }
                    } else {
                        CapturedImageInput {
                            src: img.src,
                            alt: img.alt,
                            content_type,
                            base64: opt_non_empty_str(&val, "base64"),
                            error: None,
                        }
                    }
                }
                Ok(val) => {
                    if let Some(temp_path) = opt_non_empty_str(&val, "tempPath") {
                        let _ = tokio::task::spawn_blocking(move || {
                            let _ = std::fs::remove_file(temp_path);
                        })
                        .await;
                    }
                    let reason = opt_non_empty_str(&val, "error")
                        .unwrap_or_else(|| "浏览器 fetch_image 返回失败".to_owned());
                    CapturedImageInput {
                        src: img.src,
                        alt: img.alt,
                        content_type: None,
                        base64: None,
                        error: Some(reason),
                    }
                }
                Err(err) => CapturedImageInput {
                    src: img.src,
                    alt: img.alt,
                    content_type: None,
                    base64: None,
                    error: Some(err.message),
                },
            };
            (idx, input)
        });
    };

    while next_idx < images.len() && join_set.len() < IMAGE_FETCH_CONCURRENCY {
        spawn_one(&mut join_set, next_idx);
        next_idx += 1;
    }

    while let Some(joined) = join_set.join_next().await {
        if let Ok((idx, input)) = joined {
            slots[idx] = Some(input);
        }
        if next_idx < images.len() {
            spawn_one(&mut join_set, next_idx);
            next_idx += 1;
        }
    }

    slots
        .into_iter()
        .enumerate()
        .map(|(idx, slot)| {
            slot.unwrap_or_else(|| CapturedImageInput {
                src: images[idx].src.clone(),
                alt: images[idx].alt.clone(),
                content_type: None,
                base64: None,
                error: Some("图片抓取任务异常中止".to_owned()),
            })
        })
        .collect()
}

/// 核心采集编排（可注入 `BrowserBridge`、`HubSyncEngine` 与资料目录根路径，便于单测隔离）。
#[cfg(feature = "serve")]
pub(crate) async fn capture_with_bridge(
    bridge: Arc<dyn BrowserBridge>,
    engine: &berth_mesh::HubSyncEngine,
    data_dir: &Path,
    knowledge_files_root: &Path,
    options: SourceCaptureOptions,
) -> Result<berth_core::knowledge::source_capture::CaptureWebSourceResult, SourceCaptureError> {
    use berth_core::knowledge::source_capture::{
        capture_web_source_with_root, CaptureWebSourceRequest, ConflictPolicy,
    };

    // 1. 定位目标标签页
    let target = options.target.trim();
    let tab_id = if target.is_empty() || target.eq_ignore_ascii_case("active") {
        let list_res = bridge.call_action("list", json!({})).await?;
        pick_active_tab_id(&list_res)?
    } else {
        target.to_owned()
    };

    // 2. 提取正文与页面元信息
    let extracted_raw = bridge
        .call_action(
            "extract_article",
            json!({
                "tabId": tab_id,
                "includeCleanHtml": options.archive_original,
            }),
        )
        .await?;
    let extracted = parse_extracted_article(&tab_id, options.archive_original, &extracted_raw)?;

    // 3. 同 session 并发抓图（失败填入 error，不静默丢弃）
    let captured_images = if options.download_images && !extracted.images.is_empty() {
        fetch_images_via_bridge(Arc::clone(&bridge), &extracted.tab_id, &extracted.images).await
    } else {
        Vec::new()
    };

    // 4. 切页防误存复核：确认抓图期间目标 Tab 未跳转到其他页面
    let nav_state = bridge
        .call_action("nav_state", json!({ "tabId": extracted.tab_id }))
        .await?;
    verify_tab_not_navigated(&extracted.url, extracted.navigation_revision, &nav_state)?;

    // 5. 调用权威核心归档服务
    let on_conflict = options.on_conflict.map(|policy| match policy {
        CaptureConflictPolicy::Conflict => ConflictPolicy::Conflict,
        CaptureConflictPolicy::SaveAsNew => ConflictPolicy::SaveAsNew,
        CaptureConflictPolicy::Update => ConflictPolicy::Update,
    });

    let request = CaptureWebSourceRequest {
        url: extracted.url,
        canonical_url: extracted.canonical_url,
        title: extracted.title,
        author: extracted.author,
        published: extracted.published,
        site_name: extracted.site_name,
        captured_at: extracted.captured_at,
        markdown: extracted.markdown,
        clean_html: extracted.clean_html,
        navigation_revision: extracted.navigation_revision,
        tab_id: Some(extracted.tab_id),
        images: captured_images,
        folder: options.folder,
        archive_original: options.archive_original,
        download_images: options.download_images,
        deduplicate: options.deduplicate,
        note_id: options.note_id,
        base_rev: options.base_rev,
        on_conflict,
    };

    capture_web_source_with_root(engine, data_dir, knowledge_files_root, request)
        .await
        .map_err(|err| SourceCaptureError::capture_failed(err.to_string()))
}

/// 生产环境统一入口（CLI 与 MCP 共用）：打开本地/组网知识库并经 GUI 控制面执行网页归档。
#[cfg(feature = "serve")]
pub(crate) async fn capture_web_source_live(
    gui_endpoint: Option<OsString>,
    options: SourceCaptureOptions,
) -> Result<berth_core::knowledge::source_capture::CaptureWebSourceResult, SourceCaptureError> {
    let data_dir = crate::hub::resolve_client_data_dir(None)
        .map_err(|err| SourceCaptureError::capture_failed(err.message))?;
    let engine = berth_mesh::HubSyncEngine::open(&data_dir, Default::default())
        .map_err(|err| SourceCaptureError::capture_failed(err.to_string()))?;
    let knowledge_files_root = berth_core::platform::paths::knowledge_files_dir();
    let bridge: Arc<dyn BrowserBridge> = Arc::new(GuiBrowserBridge::new(gui_endpoint));
    capture_with_bridge(bridge, &engine, &data_dir, &knowledge_files_root, options).await
}

/// CLI `berth source capture` 执行入口。
pub(crate) fn run_cli_capture(
    gui_endpoint: Option<&OsString>,
    options: SourceCaptureOptions,
    json_output: bool,
) -> Result<(), CliError> {
    #[cfg(feature = "serve")]
    {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(CliError::from_runtime)?;
        let result = runtime
            .block_on(capture_web_source_live(gui_endpoint.cloned(), options))
            .map_err(|err| err.into_cli_error(json_output))?;

        if json_output {
            let encoded =
                serde_json::to_string_pretty(&result).map_err(CliError::from_runtime)?;
            println!("{encoded}");
        } else {
            print_human_summary(&result);
        }
        Ok(())
    }
    #[cfg(not(feature = "serve"))]
    {
        let _ = (gui_endpoint, options);
        Err(
            SourceCaptureError::capture_failed("berth source capture requires the `serve` feature")
                .into_cli_error(json_output),
        )
    }
}

/// MCP `berth_source_capture` 执行入口：仅返回轻量 JSON 回执，绝不回传全文。
pub(crate) async fn run_mcp_capture(options: SourceCaptureOptions) -> Result<String, String> {
    #[cfg(feature = "serve")]
    {
        let result = capture_web_source_live(None, options)
            .await
            .map_err(|err| err.to_string())?;
        serde_json::to_string_pretty(&result).map_err(|err| err.to_string())
    }
    #[cfg(not(feature = "serve"))]
    {
        let _ = options;
        Err("berth_source_capture requires the `serve` feature".to_owned())
    }
}

#[cfg(feature = "serve")]
fn print_human_summary(
    result: &berth_core::knowledge::source_capture::CaptureWebSourceResult,
) {
    println!("status: {}", result.status);
    println!("title: {}", result.title);
    if let Some(id) = result.source_id.as_deref() {
        println!("source_id: {id}");
    }
    if let Some(ref_str) = result.content_ref.as_deref() {
        println!("content_ref: {ref_str}");
    }
    if let Some(folder) = result.folder.as_deref() {
        println!("folder: {folder}");
    }
    println!("dedup_status: {}", result.dedup_status);
    println!(
        "images: {}/{}",
        result.images_succeeded, result.images_total
    );
    if let Some(archive_path) = result.archive_path.as_deref() {
        println!("archive_path: {archive_path}");
    }
    for warning in &result.warnings {
        println!("warning: {warning}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    struct MockBrowserBridge {
        responses: Mutex<VecDeque<(String, Result<Value, SourceCaptureError>)>>,
        calls: Mutex<Vec<(String, Value)>>,
    }

    impl MockBrowserBridge {
        fn new(items: Vec<(&str, Result<Value, SourceCaptureError>)>) -> Self {
            Self {
                responses: Mutex::new(
                    items
                        .into_iter()
                        .map(|(k, v)| (k.to_owned(), v))
                        .collect(),
                ),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn recorded_actions(&self) -> Vec<String> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .map(|(act, _)| act.clone())
                .collect()
        }
    }

    impl BrowserBridge for MockBrowserBridge {
        fn call_action(
            &self,
            action: &str,
            payload: Value,
        ) -> Pin<Box<dyn Future<Output = Result<Value, SourceCaptureError>> + Send + '_>> {
            let action = action.to_owned();
            Box::pin(async move {
                self.calls.lock().unwrap().push((action.clone(), payload));
                let mut queue = self.responses.lock().unwrap();
                if let Some(pos) = queue.iter().position(|(k, _)| k == &action) {
                    let (_, res) = queue.remove(pos).unwrap();
                    res
                } else {
                    Err(SourceCaptureError::capture_failed(format!(
                        "unexpected action: {action}"
                    )))
                }
            })
        }
    }

    #[test]
    fn verify_nav_detects_revision_and_url_changes() {
        // 未切页：放行
        assert!(verify_tab_not_navigated(
            "https://example.com/post",
            Some(3),
            &json!({ "url": "https://example.com/post", "navigationRevision": 3 })
        )
        .is_ok());

        // revision 变化：拒绝
        let err = verify_tab_not_navigated(
            "https://example.com/post",
            Some(3),
            &json!({ "url": "https://example.com/post", "navigationRevision": 4 }),
        )
        .unwrap_err();
        assert_eq!(err.code, "page_navigated");

        // url 变化：拒绝
        let err = verify_tab_not_navigated(
            "https://example.com/post",
            Some(3),
            &json!({ "url": "https://example.com/other", "navigationRevision": 3 }),
        )
        .unwrap_err();
        assert_eq!(err.code, "page_navigated");
    }

    #[tokio::test]
    async fn headless_missing_gui_socket_returns_browser_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let nonexistent_socket = dir.path().join("no-such-gui.sock");
        let bridge = GuiBrowserBridge::new(Some(nonexistent_socket.into_os_string()));
        let err = bridge.call_action("list", json!({})).await.unwrap_err();
        assert_eq!(err.code, "browser_unavailable");
        assert!(err.to_string().contains("browser_unavailable"));
    }

    #[cfg(feature = "serve")]
    #[tokio::test]
    async fn capture_aborts_when_page_navigates_during_image_fetch() {
        let dir = tempfile::tempdir().unwrap();
        let files_dir = dir.path().join("files");
        let engine = berth_mesh::HubSyncEngine::open(dir.path(), Default::default()).unwrap();

        let bridge = Arc::new(MockBrowserBridge::new(vec![
            (
                "list",
                Ok(json!({
                    "tabs": [
                        { "tabId": "browser:bg", "url": "https://a.test/", "visible": false, "sleeping": false },
                        { "tabId": "browser:active", "url": "https://example.com/article", "visible": true, "sleeping": false }
                    ]
                })),
            ),
            (
                "extract_article",
                Ok(json!({
                    "tabId": "browser:active",
                    "url": "https://example.com/article",
                    "canonicalUrl": "https://example.com/article",
                    "navigationRevision": 5,
                    "title": "测试文章",
                    "markdown": "这是一篇足够长的测试正文内容，用于验证切页防误存逻辑在抓图后能够及时中止保存。",
                    "cleanHtml": "<article><p>hello</p></article>",
                    "images": []
                })),
            ),
            (
                "nav_state",
                Ok(json!({
                    "canGoBack": true,
                    "canGoForward": false,
                    "isLoading": false,
                    "url": "https://example.com/another-page",
                    "navigationRevision": 6
                })),
            ),
        ]));

        let err = capture_with_bridge(
            bridge,
            &engine,
            dir.path(),
            &files_dir,
            SourceCaptureOptions::default(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "page_navigated");

        // 确认切页中止后未写入任何知识库笔记
        let hits = crate::knowledge::network::search(&engine, "测试文章", None, 10)
            .await
            .unwrap();
        assert!(hits.is_empty());
    }

    #[cfg(feature = "serve")]
    #[tokio::test]
    async fn capture_returns_no_active_browser_tab_when_all_tabs_hidden() {
        let dir = tempfile::tempdir().unwrap();
        let files_dir = dir.path().join("files");
        let engine = berth_mesh::HubSyncEngine::open(dir.path(), Default::default()).unwrap();

        let bridge = Arc::new(MockBrowserBridge::new(vec![(
            "list",
            Ok(json!({
                "tabs": [
                    { "tabId": "browser:bg", "url": "https://a.test/", "visible": false, "sleeping": false }
                ]
            })),
        )]));

        let err = capture_with_bridge(
            bridge,
            &engine,
            dir.path(),
            &files_dir,
            SourceCaptureOptions::default(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "no_active_browser_tab");
    }

    #[cfg(feature = "serve")]
    #[tokio::test]
    async fn capture_end_to_end_saves_note_and_returns_lightweight_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let files_dir = dir.path().join("files");
        let engine = berth_mesh::HubSyncEngine::open(dir.path(), Default::default()).unwrap();

        // 最小合法 1x1 PNG 的 base64 编码
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let png_byte_len = 68usize;

        let bridge = Arc::new(MockBrowserBridge::new(vec![
            (
                "list",
                Ok(json!({
                    "tabs": [
                        { "tabId": "browser:t1", "url": "https://example.com/guide", "visible": true, "sleeping": false }
                    ]
                })),
            ),
            (
                "extract_article",
                Ok(json!({
                    "tabId": "browser:t1",
                    "url": "https://example.com/guide",
                    "canonicalUrl": "https://example.com/guide",
                    "navigationRevision": 2,
                    "title": "Rust 异步指南",
                    "markdown": "这是一篇关于 Rust 异步编程的完整指南正文，包含图片引用 ![图1](https://example.com/ok.png) 与示例说明。",
                    "cleanHtml": "<article><h1>Rust 异步指南</h1><p>正文内容</p></article>",
                    "images": [
                        { "src": "https://example.com/ok.png", "alt": "图1" },
                        { "src": "http://127.0.0.1/blocked.png", "alt": "内网图" }
                    ]
                })),
            ),
            (
                "fetch_image",
                Ok(json!({
                    "ok": true,
                    "contentType": "image/png",
                    "base64": png_b64,
                    "byteLength": png_byte_len
                })),
            ),
            (
                "fetch_image",
                Ok(json!({
                    "ok": false,
                    "error": "Blocked private address"
                })),
            ),
            (
                "nav_state",
                Ok(json!({
                    "canGoBack": false,
                    "canGoForward": false,
                    "isLoading": false,
                    "url": "https://example.com/guide",
                    "navigationRevision": 2
                })),
            ),
        ]));

        let res = capture_with_bridge(
            Arc::clone(&bridge) as Arc<dyn BrowserBridge>,
            &engine,
            dir.path(),
            &files_dir,
            SourceCaptureOptions {
                folder: Some("reading/rust".to_owned()),
                ..SourceCaptureOptions::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(res.status, "partial");
        assert!(res.source_id.is_some());
        assert!(res.content_ref.as_deref().unwrap().starts_with("knowledge:"));
        assert_eq!(res.folder.as_deref(), Some("reading/rust"));
        assert_eq!(res.images_total, 2);
        assert_eq!(res.images_succeeded, 1);
        assert_eq!(res.failed_images.len(), 1);
        assert!(res.archive_path.is_some());

        // 确认轻量回执中不包含全文 markdown 字段
        let json_val = serde_json::to_value(&res).unwrap();
        assert!(json_val.get("markdown").is_none());
        assert!(json_val.get("cleanHtml").is_none());

        // 确认调用顺序包含 list -> extract_article -> fetch_image -> nav_state
        let actions = bridge.recorded_actions();
        assert_eq!(actions.first().map(String::as_str), Some("list"));
        assert_eq!(actions.get(1).map(String::as_str), Some("extract_article"));
        assert_eq!(actions.last().map(String::as_str), Some("nav_state"));
    }

    #[cfg(feature = "serve")]
    #[tokio::test]
    async fn fetch_images_reads_temp_file_and_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let temp_img_path = dir.path().join("berth-img-test.bin");
        // 最小合法 1x1 PNG 原始字节
        let png_bytes: &[u8] = &[
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00,
            0x00, 0xb5, 0x1c, 0x0c, 0x02, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78,
            0xda, 0x63, 0x64, 0xf8, 0x0f, 0x00, 0x01, 0x05, 0x01, 0x02, 0xc7, 0x18, 0xe3, 0x66,
            0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ];
        std::fs::write(&temp_img_path, png_bytes).unwrap();
        assert!(temp_img_path.exists());

        let bridge = Arc::new(MockBrowserBridge::new(vec![(
            "fetch_image",
            Ok(json!({
                "ok": true,
                "contentType": "image/png",
                "tempPath": temp_img_path.to_string_lossy(),
                "byteLength": png_bytes.len(),
                "finalUrl": "https://cdn.example.com/large.png"
            })),
        )]));

        let inputs = fetch_images_via_bridge(
            Arc::clone(&bridge) as Arc<dyn BrowserBridge>,
            "browser:t1",
            &[ExtractedImageRef {
                src: "https://cdn.example.com/large.png".to_owned(),
                alt: Some("大图".to_owned()),
            }],
        )
        .await;

        assert_eq!(inputs.len(), 1);
        assert!(inputs[0].error.is_none());
        assert_eq!(inputs[0].content_type.as_deref(), Some("image/png"));
        assert_eq!(
            inputs[0].base64.as_deref(),
            Some("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAscY42YAAAAASUVORK5CYII=")
        );
        // 临时文件必须已被立即清理
        assert!(!temp_img_path.exists());

        // 确认请求参数携带 allowTempFile: true
        let calls = bridge.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "fetch_image");
        assert_eq!(
            calls[0].1.get("allowTempFile").and_then(Value::as_bool),
            Some(true)
        );
    }
}
