//! Control request handlers.
//!
//! Each handler reuses the same core implementation as the corresponding
//! Tauri command; the control socket adds no new business logic.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

use serde_json::Value;
use berth_control_proto::{
    ErrorKind, FileOpenParams, FileOpenResult, FileOpenState, FileOpenWaitResult,
    KnowledgeDigestParams, ProjectAddParams,
    ProjectEntry, ProjectListParams, ProjectScope, RpcRequest, TargetBindingRef,
    WorkspaceContextParams,
};
use berth_project_core::service::catalog::{list_catalog, CatalogScope};

use super::pending;
use super::{ControlContext, TerminalSelection};

/// 事件名：CLI `berth open` 请求 GUI 在 main 窗口打开文件。
pub const WORKSPACE_OPEN_FILE_EVENT: &str = "workspace://open-file";
/// `agent.changed` 转发给前端的唤醒事件（无载荷）。
pub const AGENT_CHANGED_EVENT: &str = "agent://changed";

/// 数据库与事件发射器依赖；`None` 表示控制面在无 deps 环境下运行
/// （例如单元测试中的裸 context），此时 project/file 方法返回内部错误。
#[derive(Clone)]
pub struct ControlDeps {
    pub db: Arc<crate::db::AppDatabase>,
    pub emitter: crate::event_bridge::EventEmitter,
    pub host: HostView,
}

/// 控制面要看的宿主状态：主窗口由宿主报告，其余取自核心。
#[derive(Clone)]
pub struct HostView {
    /// 主窗口：不存在为 `None`，否则为是否可见。
    pub main_window: Arc<dyn Fn() -> Option<bool> + Send + Sync>,
    pub current_document: Arc<
        dyn Fn() -> Option<Arc<crate::workspace_state::current_document::CurrentDocumentContextStore>>
            + Send
            + Sync,
    >,
    /// CLI 只取聚焦项，阅读区协作取可见集合。
    pub current_terminal: Arc<dyn Fn() -> TerminalSelection + Send + Sync>,
    pub terminal_manager:
        Arc<dyn Fn() -> Option<crate::terminal::manager::TerminalManager> + Send + Sync>,
    /// 拥有工作区状态的前端是否仍在前台（或在后台宽限期内）。
    pub workspace_active: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl HostView {
    pub fn new(
        core: Arc<crate::Core>,
        main_window: impl Fn() -> Option<bool> + Send + Sync + 'static,
    ) -> Self {
        let (b, c, d, e) = (core.clone(), core.clone(), core.clone(), core);
        Self {
            main_window: Arc::new(main_window),
            current_document: Arc::new(move || Some(b.current_document.clone())),
            current_terminal: Arc::new(move || c.current_terminal.get()),
            terminal_manager: Arc::new(move || Some(d.terminals.clone_ref())),
            workspace_active: Arc::new(move || e.workspace_presence.active()),
        }
    }
}

type HandlerResult = Result<Value, (ErrorKind, String)>;

fn invalid_params(message: impl Into<String>) -> (ErrorKind, String) {
    (ErrorKind::InvalidParams, message.into())
}

fn internal(message: impl Into<String>) -> (ErrorKind, String) {
    (ErrorKind::Internal, message.into())
}

fn not_found(message: impl Into<String>) -> (ErrorKind, String) {
    (ErrorKind::NotFound, message.into())
}

fn rejected(message: impl Into<String>) -> (ErrorKind, String) {
    (ErrorKind::Rejected, message.into())
}

pub type BrowserActionFuture =
    Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'static>>;
pub type BrowserActionHandler =
    Arc<dyn Fn(Value) -> BrowserActionFuture + Send + Sync + 'static>;

static BROWSER_HANDLER: OnceLock<BrowserActionHandler> = OnceLock::new();

/// 注册桌面端内置浏览器处理回调（由 `berth-gui` 启动时调用）。
pub fn register_browser_handler(handler: BrowserActionHandler) {
    let _ = BROWSER_HANDLER.set(handler);
}

pub(crate) fn browser_registered() -> bool {
    BROWSER_HANDLER.get().is_some()
}

/// `browser.action`：转发给桌面端内置 CEF 通用浏览器。
pub async fn browser_action(request: &RpcRequest) -> HandlerResult {
    let Some(handler) = BROWSER_HANDLER.get() else {
        return Err(not_found(
            "Built-in desktop browser is not available (Berth GUI is not running)",
        ));
    };
    handler(request.params.clone())
        .await
        .map_err(internal)
}

/// `gui.status`：只报告编译期版本与进程信息，不读数据库。
pub fn gui_status(request: &RpcRequest, context: &ControlContext) -> HandlerResult {
    if !request
        .params
        .as_object()
        .is_some_and(|params| params.is_empty())
    {
        return Err(invalid_params("gui.status expects an empty params object"));
    }
    serde_json::to_value(context.status())
        .map_err(|error| internal(format!("failed to encode gui.status: {error}")))
}

/// `agent.changed`：Agent hook 刚报告了状态或群组变化，唤醒前端立即重读（只作唤醒，不带数据）。
pub fn agent_changed(context: &ControlContext) -> HandlerResult {
    if let Some(deps) = context.deps.as_ref() {
        // 先失效本机清单内存缓存，保证前端被唤醒后立刻读到最新的 agent_signal。
        if let Some(manager) = (deps.host.terminal_manager)() {
            manager.invalidate_inventory_cache();
        }
        crate::event_bridge::emit_event(&deps.emitter, AGENT_CHANGED_EVENT, ());
    }
    Ok(serde_json::json!({}))
}

/// `knowledge.digest`：项目族的 Agent 会话摘要，供整理知识库；只读。
pub async fn knowledge_digest(
    request: &RpcRequest,
    context: &ControlContext,
) -> HandlerResult {
    let params: KnowledgeDigestParams = decode_params(request)?;
    let Some(deps) = context.deps.as_ref() else {
        return Err(internal("knowledge.digest requires runtime dependencies"));
    };
    let result = crate::knowledge::digest::digest(&deps.db.conn, params)
        .await
        .map_err(app_error_to_kind)?;
    serde_json::to_value(result)
        .map_err(|error| internal(format!("failed to encode knowledge.digest: {error}")))
}

/// `project.list`：scope=open 取当前打开，scope=all 取全部注册项目。
/// 两个 scope 都走共享 crate 的目录投影，与 CLI `berth project ls` 同源。
pub async fn project_list(request: &RpcRequest, context: &ControlContext) -> HandlerResult {
    let params: ProjectListParams = decode_params(request)?;
    let Some(deps) = context.deps.as_ref() else {
        return Err(internal("project.list requires runtime dependencies"));
    };
    let entries: Vec<ProjectEntry> = list_catalog(&deps.db.conn, catalog_scope(params.scope))
        .await
        .map_err(|error| app_error_to_kind(crate::app_error::AppCommandError::from(error)))?
        .into_iter()
        .map(|entry| ProjectEntry {
            id: i64::from(entry.id),
            path: entry.path,
            name: entry.name,
            is_open: entry.is_open,
        })
        .collect();
    serde_json::to_value(entries).map_err(|error| internal(format!("{error}")))
}

fn catalog_scope(scope: ProjectScope) -> CatalogScope {
    match scope {
        ProjectScope::Open => CatalogScope::Open,
        ProjectScope::All => CatalogScope::All,
    }
}

/// `project.add`：与 GUI 相同的 workspace 打开路径（写库 + 发事件）。
pub async fn project_add(request: &RpcRequest, context: &ControlContext) -> HandlerResult {
    let params: ProjectAddParams = decode_params(request)?;
    let path = std::path::PathBuf::from(&params.path);
    if !path.is_absolute() {
        return Err(invalid_params("path must be absolute"));
    }
    if !path.is_dir() {
        return Err(not_found(format!(
            "project path '{}' is not an existing directory",
            params.path
        )));
    }
    let Some(deps) = context.deps.as_ref() else {
        return Err(internal("project.add requires runtime dependencies"));
    };
    let detail = crate::commands::folders::open_folder_in_workspace_core(
        &deps.emitter,
        &deps.db,
        params.path,
    )
    .await
    .map_err(app_error_to_kind)?;
    let entry = entry_from_detail(detail);
    serde_json::to_value(entry).map_err(|error| internal(format!("{error}")))
}

/// `file.open` 默认等待预算（毫秒）。
const DEFAULT_WAIT_MS: u64 = 30_000;
/// 服务端等待上限（毫秒）：防止单个连接长期占住 handler。
const MAX_WAIT_MS: u64 = 120_000;

/// `file.open`：校验绝对路径存在且为文件，登记 pending 后经 EventEmitter
/// 唤醒主窗口。默认只回 accepted；`wait: true` 时等待主窗口回执终态。
///
/// 发事件或登记成功都不代表文件已打开 —— 打开的完成点在主窗口回执
/// （父契约 §4：不能以 `emit_event` 返回代替打开成功）。
pub async fn file_open(request: &RpcRequest, context: &ControlContext) -> HandlerResult {
    let params: FileOpenParams = decode_params(request)?;
    let path = std::path::PathBuf::from(&params.path);
    if !path.is_absolute() {
        return Err(invalid_params("path must be absolute"));
    }
    if !path.is_file() {
        return Err(not_found(format!(
            "file path '{}' does not name an existing file",
            params.path
        )));
    }
    let Some(deps) = context.deps.as_ref() else {
        return Err(internal("file.open requires runtime dependencies"));
    };
    let want_receipt = params.wait == Some(true);
    let wait_ms = params
        .timeout_ms
        .unwrap_or(DEFAULT_WAIT_MS)
        .min(MAX_WAIT_MS);
    let registered = super::pending::register(
        &params.path,
        params.line,
        std::time::Duration::from_millis(wait_ms),
        want_receipt,
    )
    .map_err(|_| rejected("open request queue is busy; retry later"))?;

    #[derive(serde::Serialize)]
    struct Payload<'a> {
        request_id: u64,
        path: &'a str,
        line: Option<u32>,
    }
    // 事件只作唤醒；主窗口以 claim 领取的列表为准，冷启动与订阅间隙
    // 的请求由 pending 注册表兜底（父契约 §4.2）。
    crate::event_bridge::emit_event(
        &deps.emitter,
        WORKSPACE_OPEN_FILE_EVENT,
        &Payload {
            request_id: registered.id,
            path: &params.path,
            line: params.line,
        },
    );

    if !want_receipt {
        return serde_json::to_value(FileOpenResult { accepted: true })
            .map_err(|error| internal(format!("{error}")));
    }

    let Some(receiver) = registered.receiver else {
        return Err(internal(
            "wait request registered without a receipt channel",
        ));
    };
    match tokio::time::timeout(std::time::Duration::from_millis(wait_ms), receiver).await {
        Ok(Ok(pending::OpenFileOutcome::Opened { path, line })) => {
            serde_json::to_value(FileOpenWaitResult {
                accepted: true,
                state: FileOpenState::Opened,
                path,
                line,
                message: None,
            })
            .map_err(|error| internal(format!("{error}")))
        }
        Ok(Ok(pending::OpenFileOutcome::Failed { message })) => {
            serde_json::to_value(FileOpenWaitResult {
                accepted: true,
                state: FileOpenState::Failed,
                path: params.path.clone(),
                line: None,
                message: Some(message),
            })
            .map_err(|error| internal(format!("{error}")))
        }
        // 等待方还在但通道关闭：注册表被清空（进程退出路径），无法结算。
        Ok(Err(_channel_closed)) => Err(internal(
            "open receipt channel closed before the window settled the request",
        )),
        // 超时后操作可能已经开始，不能声称取消成功（父契约 §4.5）。
        Err(_elapsed) => Err((
            ErrorKind::Timeout,
            "file.open wait timed out; the workspace may still open the file".to_owned(),
        )),
    }
}

fn visible_main(context: &ControlContext) -> Result<&ControlDeps, (ErrorKind, String)> {
    let deps = context
        .deps
        .as_ref()
        .ok_or_else(|| internal("workspace query requires runtime dependencies"))?;
    let visible = (deps.host.main_window)().unwrap_or(false);
    if !visible {
        return Err(not_found("the main workspace window is not visible"));
    }
    if !(deps.host.workspace_active)() {
        return Err(not_found(
            "the Berth window has been in the background too long; bring it to the front and ask again",
        ));
    }
    Ok(deps)
}

fn workspace_error(
    error: crate::workspace_state::current_document::WorkspaceDocumentReadError,
) -> (ErrorKind, String) {
    use crate::workspace_state::current_document::WorkspaceDocumentReadError;
    let kind = match &error {
        WorkspaceDocumentReadError::InvalidParams(_)
        | WorkspaceDocumentReadError::RangeUnavailable { .. } => ErrorKind::InvalidParams,
        WorkspaceDocumentReadError::NotFound => ErrorKind::NotFound,
        WorkspaceDocumentReadError::StaleSnapshot => ErrorKind::StaleSnapshot,
    };
    (kind, error.to_string())
}

/// 调用方终端必须正显示在主窗口：逐个对比可见终端的实时绑定，不信任调用者传入的项目或 pane 编号。
pub async fn workspace_context(request: &RpcRequest, context: &ControlContext) -> HandlerResult {
    let params: WorkspaceContextParams = decode_params(request)?;
    params.validate().map_err(invalid_params)?;
    let deps = visible_main(context)?;
    let visible = (deps.host.current_terminal)().visible;
    if visible.is_empty() {
        return Err(not_found("no terminal is visible in the main window"));
    }
    let mut caller = None;
    let mut lookup_error = None;
    for id in visible {
        match terminal_target_ref(deps, &id).await {
            Ok(target_ref) if target_ref == params.target_ref => {
                caller = Some(id);
                break;
            }
            Ok(_) => {}
            Err(error) => lookup_error = Some(error),
        }
    }
    let Some(terminal_id) = caller else {
        return Err(lookup_error
            .unwrap_or_else(|| rejected("the calling terminal is not visible in the main window")));
    };
    let binding = TargetBindingRef::decode(&params.target_ref).map_err(invalid_params)?;
    let manager = (deps.host.terminal_manager)()
        .ok_or_else(|| internal("terminal manager is unavailable"))?;
    let root = manager
        .session_project_root(&binding.session)
        .await
        .ok_or_else(|| rejected("workspace project is unavailable"))?;
    let store = (deps.host.current_document)()
        .ok_or_else(|| internal("workspace document store is unavailable"))?;
    let (path, _kind) = store
        .workspace_target()
        .ok_or_else(|| not_found("no visible text document"))?;
    if !path.is_empty() {
        // 本地磁盘文件必须严格做根目录与敏感文件隔离校验；空 path 仅代表纯内存/在线快照，绝不触碰磁盘。
        let roots = [root, crate::platform::paths::knowledge_files_dir()];
        if !shared_workspace_file(&roots, std::path::Path::new(&path)).await {
            return Err(rejected("document is unavailable for workspace sharing"));
        }
        if let Some(job) = store.workspace_extraction() {
            store.extract_workspace(job).await;
        }
    }
    let result = store
        .workspace_context(&path, &params)
        .map_err(workspace_error)?;
    visible_main(context)?;
    if !(deps.host.current_terminal)().visible.contains(&terminal_id) {
        return Err(rejected("the calling terminal is no longer visible"));
    }
    Ok(result)
}

/// 共享上下文比文件树的词法检查更严格：同时检查原路径、真实路径和文件类型。
/// 路径须落在某个允许的根目录内，且原路径与真实路径落在同一个根下。
async fn shared_workspace_file(roots: &[std::path::PathBuf], path: &std::path::Path) -> bool {
    for root in roots {
        if shared_under(root, path).await {
            return true;
        }
    }
    false
}

async fn shared_under(root: &std::path::Path, path: &std::path::Path) -> bool {
    fn allowed(root: &std::path::Path, path: &std::path::Path) -> bool {
        path.strip_prefix(root).is_ok_and(|rel| {
            rel.components().all(|part| {
                let std::path::Component::Normal(part) = part else {
                    return false;
                };
                let name = part.to_string_lossy().to_ascii_lowercase();
                !name.starts_with(".env")
                    && !name.starts_with("id_rsa")
                    && !name.starts_with("id_ed25519")
                    && !name.ends_with(".pem")
                    && !name.ends_with(".key")
                    && !name.ends_with(".p12")
                    && !name.ends_with(".pfx")
                    && !matches!(
                        name.as_str(),
                        ".git"
                            | ".ssh"
                            | ".aws"
                            | ".gnupg"
                            | ".npmrc"
                            | ".netrc"
                            | ".git-credentials"
                            | "credentials"
                            | "credentials.json"
                            | "secrets.json"
                    )
            })
        })
    }
    if !root.is_absolute() || !allowed(root, path) {
        return false;
    }
    let (Ok(root), Ok(path)) = (
        tokio::fs::canonicalize(root).await,
        tokio::fs::canonicalize(path).await,
    ) else {
        return false;
    };
    allowed(&root, &path)
        && tokio::fs::metadata(path)
            .await
            .is_ok_and(|meta| meta.is_file())
}

/// 查终端 ID 的实时 pane 绑定并编码成 targetRef；不读取终端正文。
async fn terminal_target_ref(
    deps: &ControlDeps,
    terminal_id: &str,
) -> Result<String, (ErrorKind, String)> {
    let manager = (deps.host.terminal_manager)()
        .ok_or_else(|| internal("terminal manager is unavailable"))?;
    // 留出 control 写帧时间，避免 IPC 挂起时让 CLI 只看见断连。
    let binding = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        manager.current_binding(terminal_id),
    )
    .await
    .map_err(|_| {
        (
            ErrorKind::Timeout,
            "terminal binding lookup timed out".into(),
        )
    })?
    .map_err(|error| match error {
        crate::terminal::error::TerminalError::NotFound(_)
        | crate::terminal::error::TerminalError::InstanceExpired(_) => {
            not_found("selected terminal binding is no longer live")
        }
        crate::terminal::error::TerminalError::RuntimeUnavailable(_) => (
            ErrorKind::DaemonUnavailable,
            "terminal daemon is unavailable".into(),
        ),
        err @ crate::terminal::error::TerminalError::Incompatible(_) => {
            (ErrorKind::IncompatibleVersion, err.to_string())
        }
        other => internal(other.to_string()),
    })?;
    TargetBindingRef {
        version: 1,
        daemon_instance: binding.daemon_instance,
        session: binding.session.as_str().to_owned(),
        pane_id: binding.pane_id.as_u32(),
        generation: binding.generation,
    }
    .encode()
    .map_err(invalid_params)
}

fn decode_params<T: serde::de::DeserializeOwned>(
    request: &RpcRequest,
) -> Result<T, (ErrorKind, String)> {
    serde_json::from_value(request.params.clone())
        .map_err(|error| invalid_params(format!("invalid parameters: {error}")))
}

fn entry_from_detail(detail: crate::models::FolderDetail) -> ProjectEntry {
    ProjectEntry {
        id: i64::from(detail.id),
        path: detail.path,
        name: detail.name,
        is_open: true,
    }
}

fn app_error_to_kind(error: crate::app_error::AppCommandError) -> (ErrorKind, String) {
    let message = error.message.clone();
    use crate::app_error::AppErrorCode as Code;
    match error.code {
        Code::NotFound => not_found(message),
        Code::InvalidInput => invalid_params(message),
        _ => internal(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn workspace_sharing_rejects_sensitive_missing_and_escaped_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let normal = root.join("file.rs");
        let secret = root.join(".env.local");
        let outside = dir.path().join("other.rs");
        assert!(!shared_workspace_file(std::slice::from_ref(&root), &normal).await);
        for path in [&normal, &secret, &outside] {
            std::fs::write(path, "").unwrap();
        }
        assert!(shared_workspace_file(std::slice::from_ref(&root), &normal).await);
        assert!(!shared_workspace_file(std::slice::from_ref(&root), &secret).await);
        assert!(!shared_workspace_file(std::slice::from_ref(&root), &outside).await);
        // 多个允许根：资料目录里的文件可读，敏感名照样拦。
        let library = dir.path().join("library");
        std::fs::create_dir(&library).unwrap();
        let original = library.join("paper.pdf");
        std::fs::write(&original, "").unwrap();
        let roots = [root.clone(), library.clone()];
        assert!(shared_workspace_file(&roots, &original).await);
        assert!(!shared_workspace_file(&roots, &outside).await);
        #[cfg(unix)]
        for (i, target) in [outside, secret].iter().enumerate() {
            let link = root.join(format!("alias{i}"));
            std::os::unix::fs::symlink(target, &link).unwrap();
            assert!(!shared_workspace_file(std::slice::from_ref(&root), &link).await);
        }
    }

    #[test]
    fn file_open_rejects_relative_and_missing_paths() {
        let context = ControlContext::current();
        let relative = RpcRequest::file_open(1, "relative.rs", None);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        let error = runtime
            .block_on(file_open(&relative, &context))
            .expect_err("relative path must be rejected");
        assert_eq!(error.0, ErrorKind::InvalidParams);

        let directory = RpcRequest::file_open(2, "/tmp", None);
        let error = runtime
            .block_on(file_open(&directory, &context))
            .expect_err("directory must be rejected");
        // /tmp 存在但不是文件 → not_found（而非 internal 的缺 deps）。
        assert_eq!(error.0, ErrorKind::NotFound);
    }

    #[test]
    fn workspace_queries_reject_invalid_params_before_accessing_window_state() {
        let context = ControlContext::current();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        // 参数非法时在读窗口状态前就拒绝（裸 context 没有 deps，走到窗口检查会变成 internal）。
        let request = RpcRequest::new(
            1,
            berth_control_proto::METHOD_WORKSPACE_CONTEXT,
            serde_json::json!({"targetRef": "x", "paneIndex": 0}),
        );
        let error = runtime
            .block_on(workspace_context(&request, &context))
            .expect_err("unknown fields are rejected");
        assert_eq!(error.0, ErrorKind::InvalidParams);
    }

    #[test]
    fn project_add_rejects_relative_and_missing_paths() {
        let context = ControlContext::current();
        let relative = RpcRequest::project_add(1, "relative");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        let error = runtime
            .block_on(project_add(&relative, &context))
            .expect_err("relative path must be rejected");
        assert_eq!(error.0, ErrorKind::InvalidParams);

        let missing = RpcRequest::project_add(2, "/nonexistent-dir-for-berth-test");
        let error = runtime
            .block_on(project_add(&missing, &context))
            .expect_err("missing path must be rejected");
        assert_eq!(error.0, ErrorKind::NotFound);
    }
}
