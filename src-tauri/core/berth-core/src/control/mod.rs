//! 宿主的本地 control socket（CLI `berth` → 桌面或 berth-host）。
//!
//! 监听器只协商共享线协议并分发宿主、项目、文件打开与当前工作区查询；
//! handler 复用核心命令的业务实现。长期交接入口
//! [`workspace_open_file_handoff`] 只供主窗口领取与回执 CLI `file.open` 请求。

use std::io;
use std::path::PathBuf;
#[cfg(unix)]
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::fs::{FileTypeExt, MetadataExt};

use berth_control_proto::{
    decode_frame, encode_response_frame, error_code, validate_request, ErrorKind, FileOpenState,
    GuiStatus, HelloParams, HelloResult, HelloServer, RpcRequest, RpcResponse,
    CAPABILITY_FILE_OPEN, CAPABILITY_FILE_OPEN_WAIT, CAPABILITY_GUI_STATUS, CAPABILITY_PROJECT,
    CAPABILITY_WORKSPACE_CONTEXT, CAPABILITY_KNOWLEDGE_DIGEST, CAPABILITY_AGENT_CHANGED, CAPABILITY_EDITOR_RENDER,
    CONTROL_WIRE_VERSION,
    MAX_FRAME_BYTES, METHOD_HELLO,
};
#[cfg(unix)]
use berth_term_ipc::connect_blocking;
use berth_term_ipc::{endpoint_for_label, LocalEndpoint, LocalListener, LocalStream, PeerIdentity};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

mod handlers;
pub mod open_targets;
mod pending;
pub mod render;

pub use handlers::{
    register_browser_handler, BrowserActionFuture, BrowserActionHandler, ControlDeps,
};
use crate::router::Caller;
use crate::Core;

const GUI_ENDPOINT_ENV: &str = "BERTH_GUI_ENDPOINT";
const CONTROL_IO_TIMEOUT: Duration = Duration::from_secs(5);

/// 主窗口当前显示的终端，给阅读区协作；只存 ID，不存 pane 地址或终端正文。
#[derive(Default)]
pub struct CurrentTerminalSelection(RwLock<TerminalSelection>);

#[derive(Clone, Default, PartialEq)]
pub struct TerminalSelection {
    /// 各 tab 组当前显示的终端，含聚焦项；每次全量上报，不依赖历史状态。
    pub visible: Vec<String>,
}

impl CurrentTerminalSelection {
    pub fn get(&self) -> TerminalSelection {
        self.0.read().expect("terminal selection lock").clone()
    }

    /// 返回可见集合是否变化；变化时旧 contextRef 需失效。
    fn update(&self, next: TerminalSelection) -> bool {
        let mut selected = self.0.write().expect("terminal selection lock");
        let changed = next != *selected;
        *selected = next;
        changed
    }

    pub fn clear(&self) {
        self.update(TerminalSelection::default());
    }
}

/// owner 转入后台后仍可读的宽限期：覆盖「提问后立刻切走」，长期后台则失效。
pub const WORKSPACE_HIDDEN_GRACE: Duration = Duration::from_secs(30);

/// 本机窗口与远程页面共用一份工作区状态：最近获得焦点的客户端是 owner。
/// 按焦点而非可见性判定：Linux 上被遮挡的窗口仍报告 visible，不能借此抢走 owner。
/// 其他客户端的上报一律忽略；owner 转入后台时只记下时间，宽限期后读取失效。
#[derive(Default)]
pub struct WorkspacePresence(RwLock<Presence>);

#[derive(Default)]
struct Presence {
    owner: Option<String>,
    hidden_at: Option<Instant>,
}

impl WorkspacePresence {
    /// 返回这次上报是否写入共享状态。未带客户端标识的旧调用方按前台写入。
    pub fn admit(&self, client_id: Option<&str>, hidden: bool, focused: bool) -> bool {
        self.admit_at(client_id, hidden, focused, Instant::now())
    }

    fn admit_at(&self, client_id: Option<&str>, hidden: bool, focused: bool, now: Instant) -> bool {
        let Some(id) = client_id else { return true };
        let mut presence = self.0.write().expect("workspace presence lock");
        let is_owner = presence.owner.as_deref() == Some(id);
        if hidden {
            if is_owner && presence.hidden_at.is_none() {
                presence.hidden_at = Some(now);
            }
            return false;
        }
        // 没有有效 owner 时（首个客户端、原 owner 已过宽限期）可见客户端直接接管。
        let vacant = presence.owner.is_none() || !Presence::live(presence.hidden_at, now);
        if !(focused || is_owner || vacant) {
            return false;
        }
        presence.owner = Some(id.to_owned());
        presence.hidden_at = None;
        true
    }

    pub fn active(&self) -> bool {
        self.active_at(Instant::now())
    }

    fn active_at(&self, now: Instant) -> bool {
        Presence::live(self.0.read().expect("workspace presence lock").hidden_at, now)
    }
}

impl Presence {
    fn live(hidden_at: Option<Instant>, now: Instant) -> bool {
        hidden_at.is_none_or(|at| now.duration_since(at) < WORKSPACE_HIDDEN_GRACE)
    }
}

fn valid_client_id(id: &Option<String>) -> bool {
    id.as_ref()
        .is_none_or(|id| !id.is_empty() && id.len() <= 64 && id.trim() == id)
}

/// 低频同步当前可见终端标签，隐藏时不接受旧的选中状态。
pub fn set_current_workspace_terminal(
    core: &Core,
    caller: &Caller,
    terminal_id: Option<String>,
    visible_terminal_ids: Option<Vec<String>>,
    client_id: Option<String>,
    client_hidden: Option<bool>,
    client_focused: Option<bool>,
) -> Result<(), crate::app_error::AppCommandError> {
    if !caller.is_main() {
        return Err(crate::app_error::AppCommandError::permission_denied(
            "only the main window may select a workspace terminal",
        ));
    }
    let mut visible = visible_terminal_ids.unwrap_or_default();
    if let Some(id) = &terminal_id {
        if !visible.contains(id) {
            visible.push(id.clone());
        }
    }
    if !valid_client_id(&client_id) {
        return Err(crate::app_error::AppCommandError::invalid_input(
            "client_id must be a non-empty bounded identifier",
        ));
    }
    if !core
        .workspace_presence
        .admit(
            client_id.as_deref(),
            client_hidden.unwrap_or(false),
            client_focused.unwrap_or(false),
        )
    {
        return Ok(());
    }
    if visible.len() > 16
        || visible
            .iter()
            .any(|id| id.is_empty() || id.len() > 256 || id.trim() != id)
    {
        return Err(crate::app_error::AppCommandError::invalid_input(
            "expected at most 16 non-empty bounded terminal identifiers",
        ));
    }
    let next = if caller.visible() {
        TerminalSelection { visible }
    } else {
        TerminalSelection::default()
    };
    if core.current_terminal.update(next) {
        core.current_document.invalidate_workspace_context();
    }
    Ok(())
}

#[cfg(unix)]
const SOCKET_PROBE_TIMEOUT: Duration = Duration::from_secs(1);

/// 启动尽力可用的 control listener。`main_window` 报告主窗口：不存在为 `None`，否则为是否可见
/// （berth-host 以连着的远程页面为主窗口）。
///
/// 绑定失败只记录诊断，不阻止宿主继续启动。
pub fn spawn(core: &Arc<Core>, main_window: impl Fn() -> Option<bool> + Send + Sync + 'static) {
    let mut context = ControlContext::current();
    context.deps = Some(ControlDeps {
        db: Arc::new(crate::db::AppDatabase {
            conn: core.db.conn.clone(),
        }),
        emitter: core.emitter.clone(),
        host: handlers::HostView::new(core.clone(), main_window),
    });
    crate::rt::spawn(async move {
        let endpoint = match resolve_gui_endpoint() {
            Ok(endpoint) => endpoint,
            Err(error) => {
                tracing::warn!("GUI control endpoint is invalid: {error}");
                return;
            }
        };

        let bound = match bind_endpoint(&endpoint) {
            Ok(bound) => bound,
            Err(error) => {
                tracing::warn!(endpoint = ?endpoint.as_path(), "GUI control listener unavailable: {error}");
                return;
            }
        };

        accept_loop(bound, context).await;
    });
}

/// Resolves the GUI endpoint from the explicit override or the per-user
/// default label.
pub fn resolve_gui_endpoint() -> io::Result<LocalEndpoint> {
    let Some(value) = std::env::var_os(GUI_ENDPOINT_ENV).filter(|value| !value.is_empty()) else {
        return endpoint_for_label("gui");
    };

    if value.to_string_lossy().contains("://") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "BERTH_GUI_ENDPOINT must be a local socket path or named pipe",
        ));
    }

    #[cfg(unix)]
    {
        let path = PathBuf::from(value);
        if !path.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "BERTH_GUI_ENDPOINT must be an absolute Unix socket path",
            ));
        }
        return Ok(LocalEndpoint::from_path(path));
    }

    #[cfg(windows)]
    {
        let lower = value.to_string_lossy().to_ascii_lowercase();
        if !(lower.starts_with(r"\\.\pipe\") || lower.starts_with(r"\\?\pipe\")) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "BERTH_GUI_ENDPOINT must name a Windows local named pipe",
            ));
        }
        return Ok(LocalEndpoint::from_path(PathBuf::from(value)));
    }

    #[allow(unreachable_code)]
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "GUI control endpoints are unsupported on this platform",
    ))
}

#[derive(Clone)]
pub struct ControlContext {
    version: String,
    pid: u32,
    capabilities: Vec<String>,
    deps: Option<ControlDeps>,
}

impl ControlContext {
    fn current() -> Self {
        let mut capabilities = vec![
            CAPABILITY_GUI_STATUS.to_owned(),
            CAPABILITY_PROJECT.to_owned(),
            CAPABILITY_FILE_OPEN.to_owned(),
            CAPABILITY_FILE_OPEN_WAIT.to_owned(),
            CAPABILITY_WORKSPACE_CONTEXT.to_owned(),
            CAPABILITY_KNOWLEDGE_DIGEST.to_owned(),
            CAPABILITY_AGENT_CHANGED.to_owned(),
            CAPABILITY_EDITOR_RENDER.to_owned(),
        ];
        // 只有桌面端注册了内置浏览器才声明（无头宿主没有）。
        if handlers::browser_registered() {
            capabilities.push(berth_control_proto::CAPABILITY_BROWSER.to_owned());
        }
        Self {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            pid: std::process::id(),
            capabilities,
            deps: None,
        }
    }

    fn hello_result(&self) -> HelloResult {
        HelloResult {
            wire_version: CONTROL_WIRE_VERSION,
            server: HelloServer {
                name: "berth-gui".to_owned(),
                version: self.version.clone(),
                pid: self.pid,
            },
            capabilities: self.capabilities.clone(),
        }
    }

    fn status(&self) -> GuiStatus {
        GuiStatus {
            version: self.version.clone(),
            pid: self.pid,
            wire_version: CONTROL_WIRE_VERSION,
            capabilities: self.capabilities.clone(),
        }
    }
}

async fn accept_loop(bound: BoundControl, context: ControlContext) {
    let BoundControl { listener, cleanup } = bound;
    let _cleanup = cleanup;
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                let context = context.clone();
                crate::rt::spawn(async move {
                    handle_connection(stream, peer, context).await;
                });
            }
            Err(error) => {
                tracing::warn!("GUI control accept failed: {error}");
                // Avoid a hot loop if the platform listener temporarily
                // reports an error.  A later accept may still recover it.
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn handle_connection(stream: LocalStream, peer: PeerIdentity, context: ControlContext) {
    if !peer_is_authorized(&peer) {
        tracing::warn!(peer = ?peer, "rejected GUI control peer from another user");
        return;
    }

    // 复用同一 BufReader 贯穿整个连接生命周期，避免多次请求间丢失已预读缓冲字节。
    let mut stream = BufReader::new(stream);

    let hello = match read_request(&mut stream).await {
        Ok(Some(request)) => request,
        Ok(None) => return,
        Err(error) => {
            tracing::debug!("GUI control hello frame rejected: {error}");
            return;
        }
    };

    if let Err(kind) = validate_request(&hello) {
        let _ = send_error(stream.get_mut(), hello.id, kind, "invalid hello request").await;
        return;
    }
    if hello.method != METHOD_HELLO {
        let _ = send_error(
            stream.get_mut(),
            hello.id,
            ErrorKind::MethodNotFound,
            "first control request must be berth.hello",
        )
        .await;
        return;
    }

    let hello_params: HelloParams = match serde_json::from_value(hello.params) {
        Ok(params) => params,
        Err(error) => {
            let _ = send_error(
                stream.get_mut(),
                hello.id,
                ErrorKind::InvalidParams,
                format!("invalid hello parameters: {error}"),
            )
            .await;
            return;
        }
    };
    if hello_params.wire_version != CONTROL_WIRE_VERSION {
        let _ = send_error(
            stream.get_mut(),
            hello.id,
            ErrorKind::IncompatibleVersion,
            format!(
                "unsupported control wire version {}; server supports {}",
                hello_params.wire_version, CONTROL_WIRE_VERSION
            ),
        )
        .await;
        return;
    }

    let hello_response = match RpcResponse::success(hello.id, &context.hello_result()) {
        Ok(response) => response,
        Err(error) => {
            tracing::error!("failed to encode GUI control hello response: {error}");
            return;
        }
    };
    if send_response(stream.get_mut(), &hello_response).await.is_err() {
        return;
    }

    loop {
        match read_request(&mut stream).await {
            Ok(Some(request)) => {
                let response = dispatch_request(&request, &context).await;
                if send_response(stream.get_mut(), &response).await.is_err() {
                    return;
                }
            }
            Ok(None) => return,
            Err(error) => {
                tracing::debug!("GUI control frame rejected: {error}");
                return;
            }
        }
    }
}

/// 分发单个控制请求。未知方法返回 `method_not_found` 而不是断开，
/// 这样同一连接可以继续发后续请求。
async fn dispatch_request(request: &RpcRequest, context: &ControlContext) -> RpcResponse {
    if let Err(kind) = validate_request(request) {
        return RpcResponse::failure(
            request.id,
            error_code(kind),
            "invalid control request",
            kind,
        );
    }
    let result = match request.method.as_str() {
        berth_control_proto::METHOD_GUI_STATUS => handlers::gui_status(request, context),
        berth_control_proto::METHOD_PROJECT_LIST => handlers::project_list(request, context).await,
        berth_control_proto::METHOD_PROJECT_ADD => handlers::project_add(request, context).await,
        berth_control_proto::METHOD_FILE_OPEN => handlers::file_open(request, context).await,
        berth_control_proto::METHOD_WORKSPACE_CONTEXT => {
            handlers::workspace_context(request, context).await
        }
        berth_control_proto::METHOD_KNOWLEDGE_DIGEST => {
            handlers::knowledge_digest(request, context).await
        }
        berth_control_proto::METHOD_AGENT_CHANGED => handlers::agent_changed(context),
        berth_control_proto::METHOD_EDITOR_RENDER => render::editor_render(request, context).await,
        berth_control_proto::METHOD_BROWSER_ACTION => handlers::browser_action(request).await,
        _ => {
            return RpcResponse::failure(
                request.id,
                error_code(ErrorKind::MethodNotFound),
                format!("unknown control method {}", request.method),
                ErrorKind::MethodNotFound,
            );
        }
    };
    match result {
        Ok(value) => RpcResponse::success(request.id, &value).unwrap_or_else(|error| {
            RpcResponse::failure(
                request.id,
                error_code(ErrorKind::Internal),
                format!("failed to encode control response: {error}"),
                ErrorKind::Internal,
            )
        }),
        Err(kind_message) => {
            let (kind, message) = kind_message;
            RpcResponse::failure(request.id, error_code(kind), message, kind)
        }
    }
}

async fn read_request<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<RpcRequest>, ControlIoError> {
    let frame = tokio::time::timeout(CONTROL_IO_TIMEOUT, read_frame(reader))
        .await
        .map_err(|_| ControlIoError::Timeout)??;
    let Some(frame) = frame else {
        return Ok(None);
    };
    decode_frame(&frame)
        .map(Some)
        .map_err(ControlIoError::Frame)
}

async fn read_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Vec<u8>>, ControlIoError> {
    let mut frame = Vec::with_capacity(256);
    // 多允许读 1 字节以区分“恰好达到上限”和“超过上限”。
    let limit = (MAX_FRAME_BYTES + 1) as u64;
    let count = reader
        .take(limit)
        .read_until(b'\n', &mut frame)
        .await
        .map_err(ControlIoError::Io)?;
    if count == 0 {
        return Ok(None);
    }
    if frame.len() > MAX_FRAME_BYTES {
        return Err(ControlIoError::Frame(
            berth_control_proto::FrameError::TooLarge {
                actual: frame.len(),
                maximum: MAX_FRAME_BYTES,
            },
        ));
    }
    if !frame.ends_with(b"\n") {
        return Err(ControlIoError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "control peer closed before newline delimiter",
        )));
    }
    Ok(Some(frame))
}

async fn send_response(
    stream: &mut LocalStream,
    response: &RpcResponse,
) -> Result<(), ControlIoError> {
    let frame = encode_response_frame(response).map_err(ControlIoError::Frame)?;
    tokio::time::timeout(CONTROL_IO_TIMEOUT, async {
        stream.write_all(&frame).await?;
        stream.flush().await
    })
    .await
    .map_err(|_| ControlIoError::Timeout)?
    .map_err(ControlIoError::Io)
}

async fn send_error(
    stream: &mut LocalStream,
    id: u64,
    kind: ErrorKind,
    message: impl Into<String>,
) -> Result<(), ControlIoError> {
    let response = RpcResponse::failure(id, error_code(kind), message, kind);
    send_response(stream, &response).await
}

fn peer_is_authorized(peer: &PeerIdentity) -> bool {
    #[cfg(unix)]
    {
        return peer.uid == berth_term_os::identity::real_user_id();
    }
    #[cfg(windows)]
    {
        // `LocalListener` creates a same-user security descriptor and the
        // client validates the server SID.  The shared PeerIdentity.uid is a
        // synthetic zero on Windows and must not be used for authorization.
        let _ = peer;
        return true;
    }
    #[allow(unreachable_code)]
    true
}

#[derive(Debug)]
enum ControlIoError {
    Io(io::Error),
    Timeout,
    Frame(berth_control_proto::FrameError),
}

impl std::fmt::Display for ControlIoError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => error.fmt(formatter),
            Self::Timeout => formatter.write_str("control I/O timed out"),
            Self::Frame(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for ControlIoError {}

struct BoundControl {
    listener: LocalListener,
    #[cfg(unix)]
    cleanup: SocketCleanup,
    #[cfg(windows)]
    cleanup: NoopCleanup,
}

fn bind_endpoint(endpoint: &LocalEndpoint) -> io::Result<BoundControl> {
    #[cfg(unix)]
    {
        return bind_unix_endpoint(endpoint);
    }
    #[cfg(windows)]
    {
        let listener = LocalListener::bind(endpoint)?;
        return Ok(BoundControl {
            listener,
            cleanup: NoopCleanup,
        });
    }
    #[allow(unreachable_code)]
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "GUI control endpoints are unsupported on this platform",
    ))
}

#[cfg(windows)]
#[derive(Debug)]
struct NoopCleanup;

#[cfg(windows)]
impl Drop for NoopCleanup {
    fn drop(&mut self) {}
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SocketIdentity {
    device: u64,
    inode: u64,
}

#[cfg(unix)]
#[derive(Debug)]
struct SocketCleanup {
    path: PathBuf,
    identity: SocketIdentity,
}

#[cfg(unix)]
impl Drop for SocketCleanup {
    fn drop(&mut self) {
        let Ok(metadata) = std::fs::symlink_metadata(&self.path) else {
            return;
        };
        if metadata.file_type().is_symlink()
            || !metadata.file_type().is_socket()
            || metadata.uid() != berth_term_os::identity::real_user_id()
        {
            return;
        }
        let identity = SocketIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        };
        if identity == self.identity {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(unix)]
fn bind_unix_endpoint(endpoint: &LocalEndpoint) -> io::Result<BoundControl> {
    let path = endpoint.as_path();
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "GUI control socket '{}' has no parent directory",
                path.display()
            ),
        )
    })?;
    ensure_socket_parent(parent)?;
    prepare_socket_path(path)?;

    let listener = LocalListener::bind(endpoint)?;
    let identity = match socket_identity_at(path) {
        Ok(identity) => identity,
        Err(error) => {
            drop(listener);
            return Err(error);
        }
    };
    if let Err(error) = enforce_socket_permissions(path, identity) {
        // The listener has just created this inode.  Release it before trying
        // to remove the path, and only remove the same inode; a concurrent
        // replacement must be left untouched.
        drop(listener);
        remove_socket_if_identity_matches(path, identity);
        return Err(error);
    }
    Ok(BoundControl {
        listener,
        cleanup: SocketCleanup {
            path: path.to_path_buf(),
            identity,
        },
    })
}

#[cfg(unix)]
fn socket_identity_at(path: &Path) -> io::Result<SocketIdentity> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.file_type().is_socket() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("GUI control path '{}' is not a Unix socket", path.display()),
        ));
    }
    if metadata.uid() != berth_term_os::identity::real_user_id() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "GUI control socket '{}' has unsafe ownership",
                path.display()
            ),
        ));
    }
    Ok(SocketIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
    })
}

#[cfg(unix)]
fn enforce_socket_permissions(path: &Path, expected: SocketIdentity) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    if socket_identity_at(path)? != expected {
        return Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            format!(
                "GUI control socket '{}' changed while binding",
                path.display()
            ),
        ));
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink()
        || !metadata.file_type().is_socket()
        || metadata.uid() != berth_term_os::identity::real_user_id()
        || (SocketIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        }) != expected
        || metadata.permissions().mode() & 0o777 != 0o600
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "GUI control socket '{}' has unsafe permissions or identity",
                path.display()
            ),
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn remove_socket_if_identity_matches(path: &Path, expected: SocketIdentity) {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return;
    };
    if metadata.file_type().is_symlink()
        || !metadata.file_type().is_socket()
        || metadata.uid() != berth_term_os::identity::real_user_id()
    {
        return;
    }
    let identity = SocketIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
    };
    if identity == expected {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(unix)]
fn ensure_socket_parent(parent: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    reject_symlink_components(parent)?;
    let mut missing = Vec::new();
    let mut cursor = parent;
    loop {
        match std::fs::symlink_metadata(cursor) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        format!(
                            "GUI control parent '{}' is not a plain directory",
                            cursor.display()
                        ),
                    ));
                }
                break;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                missing.push(cursor.to_path_buf());
                cursor = cursor.parent().ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!(
                            "GUI control parent '{}' has no existing ancestor",
                            parent.display()
                        ),
                    )
                })?;
            }
            Err(error) => return Err(error),
        }
    }

    if missing.is_empty() {
        return validate_existing_socket_parent(parent);
    }

    // Existing shared ancestors (for example `/tmp`) are not modified.  Only
    // directories created for this endpoint receive owner-only permissions.
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true).mode(0o700);
    builder.create(parent)?;
    for path in missing {
        let metadata = std::fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "GUI control parent '{}' is not a plain directory",
                    path.display()
                ),
            ));
        }
        if metadata.uid() != berth_term_os::identity::real_user_id() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "GUI control parent '{}' has unsafe ownership",
                    path.display()
                ),
            ));
        }
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
        let mode = std::fs::symlink_metadata(&path)?.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "GUI control parent '{}' has unsafe permissions",
                    path.display()
                ),
            ));
        }
    }
    validate_existing_socket_parent(parent)
}

#[cfg(unix)]
fn validate_existing_socket_parent(parent: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    let metadata = std::fs::symlink_metadata(parent)?;
    if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "GUI control parent '{}' is not a plain directory",
                parent.display()
            ),
        ));
    }
    if metadata.uid() != berth_term_os::identity::real_user_id() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "GUI control parent '{}' has unsafe ownership",
                parent.display()
            ),
        ));
    }
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "GUI control parent '{}' must be owner-only",
                parent.display()
            ),
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn reject_symlink_components(path: &Path) -> io::Result<()> {
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component.as_os_str());
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                if !trusted_platform_directory_alias(&current)? {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        format!(
                            "GUI control path component '{}' is a symlink",
                            current.display()
                        ),
                    ));
                }
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => break,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn trusted_platform_directory_alias(path: &Path) -> io::Result<bool> {
    #[cfg(target_os = "macos")]
    {
        let expected = if path == Path::new("/tmp") {
            Some(Path::new("/private/tmp"))
        } else if path == Path::new("/var") {
            Some(Path::new("/private/var"))
        } else {
            None
        };
        let Some(expected) = expected else {
            return Ok(false);
        };
        Ok(std::fs::canonicalize(path)? == std::fs::canonicalize(expected)?)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Ok(false)
    }
}

#[cfg(unix)]
fn prepare_socket_path(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};

    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if metadata.file_type().is_symlink() || !metadata.file_type().is_socket() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "GUI control path '{}' exists but is not a Unix socket",
                path.display()
            ),
        ));
    }
    if metadata.uid() != berth_term_os::identity::real_user_id() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "GUI control socket '{}' has unsafe ownership",
                path.display()
            ),
        ));
    }

    let endpoint = LocalEndpoint::from_path(path.to_path_buf());
    match connect_blocking(&endpoint, SOCKET_PROBE_TIMEOUT) {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            format!("GUI control socket '{}' is already in use", path.display()),
        )),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
            ) =>
        {
            // Re-check the inode after the probe.  If another process
            // replaced the path while we were connecting, never unlink its
            // socket (or a different file).
            let current = match std::fs::symlink_metadata(path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(error),
            };
            if current.file_type().is_symlink() || !current.file_type().is_socket() {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!(
                        "GUI control path '{}' changed to a non-socket",
                        path.display()
                    ),
                ));
            }
            if current.uid() != berth_term_os::identity::real_user_id() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "GUI control socket '{}' changed to another owner",
                        path.display()
                    ),
                ));
            }
            if current.dev() != metadata.dev() || current.ino() != metadata.ino() {
                return Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    format!(
                        "GUI control socket '{}' changed while probing",
                        path.display()
                    ),
                ));
            }
            match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error),
            }
        }
        Err(error) => Err(io::Error::new(
            error.kind(),
            format!("cannot prove GUI control socket is stale: {error}"),
        )),
    }
}

/// [`workspace_open_file_handoff`] 的请求体：领取或回执，仅此两种操作。
#[derive(Debug, serde::Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum OpenFileHandoffRequest {
    /// 领取所有未过期、未回执的 `file.open` 请求。
    Claim,
    /// 回执一条请求的终态；首次回执生效，重复回执幂等忽略。
    Complete {
        /// 领取时拿到的关联 ID。
        request_id: u64,
        /// 终态。
        state: FileOpenState,
        /// viewer 实际打开的路径；旧前端缺字段时不能确认成功。
        path: Option<String>,
        /// 实际定位行（无法报告时为 None）。
        line: Option<u32>,
        /// 失败诊断。
        message: Option<String>,
    },
}

/// [`workspace_open_file_handoff`] 的返回：领取结果或回执确认。
#[derive(Debug, serde::Serialize)]
#[serde(untagged)]
pub enum OpenFileHandoffResult {
    /// 领取到的待处理请求列表。
    Claimed(Vec<pending::ClaimedOpenFile>),
    /// 回执已被记录（首次或重复均返回成功）。
    Settled,
}

/// 主窗口与 CLI `file.open` 请求的长期交接入口（claim / complete）。
///
/// 只服务 workspace 文件打开的领取与回执，不是任意动作执行器
/// （A PRD「长期入口论证」）。仅 `main` 窗口可调用。
pub async fn workspace_open_file_handoff(
    caller: &Caller,
    request: OpenFileHandoffRequest,
) -> Result<OpenFileHandoffResult, crate::app_error::AppCommandError> {
    // 拒绝辅助窗口领取/回执（父契约 §4.3）。
    if !caller.is_main() {
        return Err(crate::app_error::AppCommandError::permission_denied(
            "only the main window may hand off open-file requests",
        ));
    }
    match request {
        OpenFileHandoffRequest::Claim => Ok(OpenFileHandoffResult::Claimed(pending::claim())),
        OpenFileHandoffRequest::Complete {
            request_id,
            state,
            path,
            line,
            message,
        } => {
            let outcome = match state {
                FileOpenState::Opened => match path {
                    Some(path) => pending::OpenFileOutcome::Opened { path, line },
                    None => pending::OpenFileOutcome::Failed {
                        message: "workspace did not confirm the actual opened path".into(),
                    },
                },
                FileOpenState::Failed => pending::OpenFileOutcome::Failed {
                    message: message.unwrap_or_else(|| "open failed".to_owned()),
                },
            };
            pending::complete(request_id, outcome);
            Ok(OpenFileHandoffResult::Settled)
        }
    }
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        set_current_workspace_terminal(core | caller, terminal_id: Option<String>, visible_terminal_ids: Option<Vec<String>>, client_id: Option<String>, client_hidden: Option<bool>, client_focused: Option<bool>) =>
            async { set_current_workspace_terminal(&core, &caller, terminal_id, visible_terminal_ids, client_id, client_hidden, client_focused) };
        workspace_open_file_handoff(core | caller, request: OpenFileHandoffRequest) =>
            workspace_open_file_handoff(&caller, request);
        editor_render_complete(core | caller, request_id: u64, image: Option<String>, message: Option<String>) =>
            render::editor_render_complete(&caller, request_id, image, message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::sync::atomic::{AtomicU64, Ordering};

    #[cfg(unix)]
    static TEST_ID: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn focused_client_owns_workspace_and_owner_expires_after_grace() {
        let presence = WorkspacePresence::default();
        let t0 = Instant::now();
        assert!(presence.admit_at(None, true, false, t0), "旧调用方照常写入");
        // 首个可见客户端无需焦点即成为 owner。
        assert!(presence.admit_at(Some("local"), false, false, t0));
        // 被遮挡但仍 visible、没有焦点的客户端不能抢走 owner；后台客户端也不能。
        assert!(!presence.admit_at(Some("remote"), false, false, t0));
        assert!(!presence.admit_at(Some("remote"), true, false, t0));
        assert!(presence.active_at(t0));
        // 获得焦点即接管；原 owner 之后的上报被忽略。
        assert!(presence.admit_at(Some("remote"), false, true, t0));
        assert!(!presence.admit_at(Some("local"), false, false, t0));
        // owner 失焦但仍可见时照常写入。
        assert!(presence.admit_at(Some("remote"), false, false, t0));
        // owner 转入后台：不写入，宽限期内可读，过后失效；重复后台上报不顺延。
        assert!(!presence.admit_at(Some("remote"), true, false, t0));
        assert!(!presence.admit_at(Some("remote"), true, false, t0 + WORKSPACE_HIDDEN_GRACE / 2));
        assert!(presence.active_at(t0 + WORKSPACE_HIDDEN_GRACE / 2));
        assert!(!presence.active_at(t0 + WORKSPACE_HIDDEN_GRACE));
        // 宽限期内其他未聚焦客户端仍不能接管，过期后可以。
        assert!(!presence.admit_at(Some("local"), false, false, t0 + WORKSPACE_HIDDEN_GRACE / 2));
        assert!(presence.admit_at(Some("local"), false, false, t0 + WORKSPACE_HIDDEN_GRACE));
        assert!(presence.active_at(t0 + WORKSPACE_HIDDEN_GRACE));
    }

    #[test]
    fn workspace_terminal_visibility_is_reported_in_full_each_time() {
        let selection = CurrentTerminalSelection::default();
        let shown = |visible: &[&str]| TerminalSelection {
            visible: visible.iter().map(|id| id.to_string()).collect(),
        };
        // 首次上报即可协作，不要求先聚焦过（宿主重启后也能恢复）。
        assert!(selection.update(shown(&["a"])));
        // 同一集合重复上报不让 contextRef 失效。
        assert!(!selection.update(shown(&["a"])));
        assert!(selection.update(shown(&["b"])));
        assert_eq!(selection.get().visible, ["b"]);
        selection.clear();
        assert!(selection.get() == TerminalSelection::default());
    }

    #[test]
    fn dispatch_rejects_unknown_method_and_non_empty_params() {
        let context = ControlContext::current();
        let unknown = RpcRequest::new(1, "unknown", serde_json::json!({}));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        let response = runtime.block_on(dispatch_request(&unknown, &context));
        assert_eq!(
            response
                .error
                .as_ref()
                .and_then(|error| error.data.as_ref())
                .map(|data| data.kind),
            Some(ErrorKind::MethodNotFound)
        );

        let invalid = RpcRequest::new(
            2,
            berth_control_proto::METHOD_GUI_STATUS,
            serde_json::json!({"x": 1}),
        );
        let response = runtime.block_on(dispatch_request(&invalid, &context));
        assert_eq!(
            response
                .error
                .as_ref()
                .and_then(|error| error.data.as_ref())
                .map(|data| data.kind),
            Some(ErrorKind::InvalidParams)
        );

        let invalid = RpcRequest::new(
            3,
            berth_control_proto::METHOD_GUI_STATUS,
            serde_json::Value::Null,
        );
        let response = runtime.block_on(dispatch_request(&invalid, &context));
        assert_eq!(
            response
                .error
                .as_ref()
                .and_then(|error| error.data.as_ref())
                .map(|data| data.kind),
            Some(ErrorKind::InvalidParams)
        );
    }

    #[test]
    fn status_contains_only_stable_control_fields() {
        let status = ControlContext::current().status();
        assert_eq!(status.wire_version, CONTROL_WIRE_VERSION);
        assert_eq!(
            status.capabilities,
            vec![
                CAPABILITY_GUI_STATUS.to_owned(),
                CAPABILITY_PROJECT.to_owned(),
                CAPABILITY_FILE_OPEN.to_owned(),
                CAPABILITY_FILE_OPEN_WAIT.to_owned(),
                CAPABILITY_WORKSPACE_CONTEXT.to_owned(),
                CAPABILITY_KNOWLEDGE_DIGEST.to_owned(),
                CAPABILITY_AGENT_CHANGED.to_owned(),
                CAPABILITY_EDITOR_RENDER.to_owned(),
            ]
        );
        assert!(status.pid > 0);
    }

    #[cfg(unix)]
    #[test]
    fn stale_owned_socket_is_removed_but_regular_file_is_preserved() {
        use std::os::unix::net::UnixListener;

        let root = std::env::temp_dir().join(format!(
            "berth-control-test-{}-{}",
            std::process::id(),
            TEST_ID.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&root).expect("test root");
        let socket = root.join("gui");
        let listener = UnixListener::bind(&socket).expect("bind stale socket");
        drop(listener);
        prepare_socket_path(&socket).expect("remove stale socket");
        assert!(!socket.exists());

        std::fs::write(&socket, b"keep").expect("regular file");
        assert!(prepare_socket_path(&socket).is_err());
        assert!(socket.exists());
        let _ = std::fs::remove_file(&socket);
        let _ = std::fs::remove_dir(&root);
    }

    #[cfg(unix)]
    #[test]
    fn active_socket_is_preserved_during_stale_probe() {
        use std::os::unix::net::UnixListener;

        let root = std::env::temp_dir().join(format!(
            "berth-control-active-test-{}-{}",
            std::process::id(),
            TEST_ID.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&root).expect("test root");
        let socket = root.join("gui");
        let listener = UnixListener::bind(&socket).expect("bind active socket");

        let error = prepare_socket_path(&socket).expect_err("active socket must be busy");
        assert_eq!(error.kind(), io::ErrorKind::AddrInUse);
        assert!(socket.exists(), "active socket must remain in place");

        drop(listener);
        let _ = std::fs::remove_file(&socket);
        let _ = std::fs::remove_dir(&root);
    }

    #[cfg(unix)]
    #[test]
    fn existing_parent_permissions_are_not_changed_when_unsafe() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let root = std::env::temp_dir().join(format!(
            "berth-control-parent-test-{}-{}",
            std::process::id(),
            TEST_ID.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&root).expect("test root");
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755))
            .expect("set test permissions");
        let before = std::fs::symlink_metadata(&root).expect("parent metadata");

        let error = ensure_socket_parent(&root).expect_err("unsafe parent must be rejected");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        let after = std::fs::symlink_metadata(&root).expect("parent metadata after check");
        assert_eq!(before.uid(), after.uid());
        assert_eq!(
            before.permissions().mode() & 0o777,
            after.permissions().mode() & 0o777
        );

        let _ = std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::remove_dir(&root);
    }

    #[test]
    fn read_frame_handles_chunked_multiple_frames_crlf_and_eof() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        runtime.block_on(async {
            // 连续两帧（含 \r\n 与 \n）经小缓冲 BufReader 分块读取，不应丢弃预读字节。
            let payload = b"{\"id\":1}\r\n{\"id\":2,\"body\":\"0123456789abcdef\"}\n";
            let mut reader = BufReader::with_capacity(7, std::io::Cursor::new(&payload[..]));

            let first = read_frame(&mut reader).await.expect("first frame");
            assert_eq!(first, Some(b"{\"id\":1}\r\n".to_vec()));

            let second = read_frame(&mut reader).await.expect("second frame");
            assert_eq!(
                second,
                Some(b"{\"id\":2,\"body\":\"0123456789abcdef\"}\n".to_vec())
            );

            let eof = read_frame(&mut reader).await.expect("clean eof");
            assert_eq!(eof, None);

            // 缺少换行符直接 EOF 必须报错。
            let mut partial = BufReader::new(std::io::Cursor::new(&b"{\"partial\":true}"[..]));
            let err = read_frame(&mut partial)
                .await
                .expect_err("partial frame before eof must fail");
            assert!(matches!(
                err,
                ControlIoError::Io(ref io_err) if io_err.kind() == io::ErrorKind::UnexpectedEof
            ));
        });
    }

    #[test]
    fn read_frame_enforces_max_frame_bytes_boundary() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        runtime.block_on(async {
            // 恰好 MAX_FRAME_BYTES 字节（含末尾 \n）应允许通过。
            let mut exact = vec![b'a'; MAX_FRAME_BYTES - 1];
            exact.push(b'\n');
            let mut exact_reader = BufReader::new(std::io::Cursor::new(exact.clone()));
            let frame = read_frame(&mut exact_reader)
                .await
                .expect("exact max frame must succeed");
            assert_eq!(frame, Some(exact));

            // 超过 MAX_FRAME_BYTES 字节（即使无换行或带换行）都应返回 TooLarge。
            let mut oversized = vec![b'b'; MAX_FRAME_BYTES];
            oversized.push(b'\n');
            let mut oversized_reader = BufReader::new(std::io::Cursor::new(oversized));
            let err = read_frame(&mut oversized_reader)
                .await
                .expect_err("oversized frame must fail");
            assert!(matches!(
                err,
                ControlIoError::Frame(berth_control_proto::FrameError::TooLarge {
                    actual,
                    maximum,
                }) if actual == MAX_FRAME_BYTES + 1 && maximum == MAX_FRAME_BYTES
            ));

            let endless = vec![b'c'; MAX_FRAME_BYTES + 64];
            let mut endless_reader = BufReader::new(std::io::Cursor::new(endless));
            let err = read_frame(&mut endless_reader)
                .await
                .expect_err("oversized unterminated frame must fail");
            assert!(matches!(
                err,
                ControlIoError::Frame(berth_control_proto::FrameError::TooLarge {
                    actual,
                    maximum,
                }) if actual == MAX_FRAME_BYTES + 1 && maximum == MAX_FRAME_BYTES
            ));
        });
    }
}
