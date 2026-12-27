//! Client for the local GUI control socket.

use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use berth_control_proto::{
    decode_frame, encode_frame, EditorRenderParams, EditorRenderResult, ErrorKind, GuiStatus,
    HelloClient, HelloParams, HelloResult, KnowledgeDigestParams, KnowledgeDigestResult,
    ProjectEntry, RpcError, RpcRequest, RpcResponse, CAPABILITY_AGENT_CHANGED,
    CAPABILITY_EDITOR_RENDER, CAPABILITY_FILE_OPEN, CAPABILITY_FILE_OPEN_WAIT,
    CAPABILITY_GUI_STATUS, CAPABILITY_KNOWLEDGE_DIGEST, CAPABILITY_PROJECT,
    CONTROL_WIRE_VERSION, MAX_FRAME_BYTES, RPC_DAEMON_UNAVAILABLE, RPC_INCOMPATIBLE_VERSION,
    RPC_INTERNAL_ERROR, RPC_INVALID_PARAMS, RPC_INVALID_REQUEST, RPC_METHOD_NOT_FOUND,
    RPC_NOT_FOUND, RPC_REJECTED,
};
use berth_term_ipc::{connect_blocking, endpoint_for_label, BlockingLocalStream, LocalEndpoint};

const GUI_ENDPOINT_ENV: &str = "BERTH_GUI_ENDPOINT";
const GUI_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Result of a GUI status probe.
#[derive(Debug)]
pub(crate) struct GuiClientError {
    /// Stable process exit code.
    pub(crate) exit_code: u8,
    /// Human-readable diagnostic.
    pub(crate) message: String,
    /// Machine-readable error kind used by `--json`.
    pub(crate) kind: &'static str,
    /// 操作可能已经开始（超时/断连后无法确认结果）；JSON 输出标记
    /// `outcome: "unknown"`，调用方不得盲目重放写请求（父契约 §5）。
    pub(crate) outcome_unknown: bool,
}

impl GuiClientError {
    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            exit_code: crate::EXIT_GUI_UNAVAILABLE,
            message: message.into(),
            kind: "gui_unavailable",
            outcome_unknown: false,
        }
    }

    fn incompatible(message: impl Into<String>) -> Self {
        Self {
            exit_code: crate::EXIT_INCOMPATIBLE,
            message: message.into(),
            kind: "incompatible_version",
            outcome_unknown: false,
        }
    }

    fn protocol(message: impl Into<String>) -> Self {
        Self {
            exit_code: 1,
            message: message.into(),
            kind: "protocol",
            outcome_unknown: false,
        }
    }

    fn rejected(message: impl Into<String>) -> Self {
        Self {
            exit_code: crate::EXIT_REJECTED,
            message: message.into(),
            kind: "rejected",
            outcome_unknown: false,
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            exit_code: crate::EXIT_TARGET_NOT_FOUND,
            message: message.into(),
            kind: "not_found",
            outcome_unknown: false,
        }
    }

    fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            exit_code: crate::EXIT_USER_ERROR,
            message: message.into(),
            kind: "invalid_params",
            outcome_unknown: false,
        }
    }

    /// 已连接后的等待超时：操作可能已经开始，结果未知。
    fn timed_out(message: impl Into<String>) -> Self {
        Self {
            exit_code: crate::EXIT_OPERATION_TIMEOUT,
            message: message.into(),
            kind: "timeout",
            outcome_unknown: true,
        }
    }

    /// 已建立连接的只读工作区查询超时，不误报 GUI 未运行。
    fn for_workspace_probe(mut self) -> Self {
        if self.exit_code == crate::EXIT_GUI_UNAVAILABLE {
            self.exit_code = crate::EXIT_OPERATION_TIMEOUT;
            self.kind = "timeout";
        }
        self
    }

    /// 标记操作结果未知（请求发出后的连接中断同样适用）。
    fn with_unknown_outcome(mut self) -> Self {
        self.outcome_unknown = true;
        self
    }
}

/// Serializes a runtime error for the CLI's JSON output mode.
pub(crate) fn error_json(error: &GuiClientError) -> String {
    let mut value = serde_json::json!({
        "error": {
            "kind": error.kind,
            "message": error.message,
        }
    });
    if error.outcome_unknown {
        value["error"]["outcome"] = serde_json::json!("unknown");
    }
    value.to_string()
}

/// Resolves the GUI endpoint: `--gui` → `BERTH_GUI_ENDPOINT` → per-user
/// default label.
pub(crate) fn resolve_gui_endpoint(cli_override: Option<&OsString>) -> io::Result<LocalEndpoint> {
    let env_value = std::env::var_os(GUI_ENDPOINT_ENV);
    let explicit = cli_override
        .or(env_value.as_ref())
        .filter(|value| !value.is_empty());
    let Some(value) = explicit else {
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

/// One hello-negotiated control connection.
#[derive(Debug)]
pub(crate) struct GuiControlSession {
    /// 复用同一 BufReader 贯穿握手与后续所有请求，避免丢弃预读缓冲中的下一帧字节。
    reader: BufReader<BlockingLocalStream>,
    next_id: u64,
}

impl GuiControlSession {
    /// Connects and negotiates hello. `required_capability` is checked against
    /// the advertised server capabilities.
    pub(crate) fn connect(
        endpoint: &LocalEndpoint,
        required_capability: &str,
    ) -> Result<Self, GuiClientError> {
        let stream = connect_blocking(endpoint, GUI_CONNECT_TIMEOUT).map_err(|error| {
            GuiClientError::unavailable(format!(
                "GUI control socket is unavailable at '{}': {error}",
                endpoint_display(endpoint)
            ))
        })?;
        stream
            .set_read_timeout(Some(GUI_CONNECT_TIMEOUT))
            .map_err(|error| {
                GuiClientError::protocol(format!("failed to configure GUI read timeout: {error}"))
            })?;
        stream
            .set_write_timeout(Some(GUI_CONNECT_TIMEOUT))
            .map_err(|error| {
                GuiClientError::protocol(format!("failed to configure GUI write timeout: {error}"))
            })?;

        let mut reader = BufReader::new(stream);
        let hello = RpcRequest::hello(
            1,
            HelloParams {
                wire_version: CONTROL_WIRE_VERSION,
                client: HelloClient {
                    name: "berth-cli".to_owned(),
                    version: env!("CARGO_PKG_VERSION").to_owned(),
                },
                capabilities: Vec::new(),
            },
        );
        write_frame(reader.get_mut(), &hello)?;
        let hello_response: RpcResponse = read_frame(&mut reader, GUI_CONNECT_TIMEOUT)?;
        ensure_response_id(&hello_response, 1)?;
        let hello_result: HelloResult = decode_response(hello_response)?;
        if hello_result.wire_version != CONTROL_WIRE_VERSION {
            return Err(GuiClientError::incompatible(format!(
                "GUI control wire version {} is incompatible with client version {}",
                hello_result.wire_version, CONTROL_WIRE_VERSION
            )));
        }
        if !hello_result
            .capabilities
            .iter()
            .any(|capability| capability == required_capability)
        {
            return Err(GuiClientError::incompatible(format!(
                "GUI control server does not advertise {required_capability}"
            )));
        }
        Ok(Self { reader, next_id: 2 })
    }

    /// 借宿主连一台组网设备；成功后连接改作字节流，一并返回已预读的字节。
    pub(crate) fn mesh_dial(
        mut self,
        params: &berth_control_proto::MeshDialParams,
        budget: Duration,
    ) -> Result<(BlockingLocalStream, Vec<u8>), GuiClientError> {
        let request = RpcRequest::mesh_dial(self.next_request_id(), params);
        let _: serde_json::Value = self.call_with_budget(request, budget)?;
        let buffered = self.reader.buffer().to_vec();
        Ok((self.reader.into_inner(), buffered))
    }

    /// 分配连接内单调递增的请求 ID（1 已用于 `berth.hello`）。
    pub(crate) fn next_request_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1).max(2);
        id
    }

    /// Sends one request and returns the typed result.
    pub(crate) fn call<T: serde::de::DeserializeOwned>(
        &mut self,
        request: RpcRequest,
    ) -> Result<T, GuiClientError> {
        self.call_with_budget(request, GUI_CONNECT_TIMEOUT)
    }

    /// 以指定超时预算发送单条请求并解码结果。
    pub(crate) fn call_with_budget<T: serde::de::DeserializeOwned>(
        &mut self,
        request: RpcRequest,
        budget: Duration,
    ) -> Result<T, GuiClientError> {
        let id = request.id;
        write_frame(self.reader.get_mut(), &request)?;
        let response: RpcResponse = read_frame(&mut self.reader, budget)?;
        ensure_response_id(&response, id)?;
        decode_response(response)
    }

    fn send_and_recv_raw(
        &mut self,
        request: &RpcRequest,
        budget: Duration,
    ) -> Result<RpcResponse, RawCallError> {
        write_frame_raw(self.reader.get_mut(), request)?;
        read_frame_raw(&mut self.reader, budget)
    }

    pub(crate) fn call_workspace_probe<T: serde::de::DeserializeOwned>(
        &mut self,
        request: RpcRequest,
        budget: Duration,
    ) -> Result<T, GuiClientError> {
        self.call_with_budget(request, budget)
            .map_err(GuiClientError::for_workspace_probe)
    }
}

/// 区分传输断连与协议/超时异常，用于长连接决定是否自动重连重试一次。
#[derive(Debug)]
enum RawCallError {
    /// 写/读遇到断连或 EOF，复用连接时可丢弃并重连重试一次。
    TransportBroken(GuiClientError),
    /// 超时或帧损坏，连接状态已不可信，丢弃连接但不重试。
    ConnectionDirty(GuiClientError),
}

impl RawCallError {
    fn into_client_error(self) -> GuiClientError {
        match self {
            Self::TransportBroken(err) | Self::ConnectionDirty(err) => err,
        }
    }
}

/// 可复用的 GUI 控制面长连接：首次调用完成 `berth.hello` 握手，
/// 后续请求复用同一条 socket 与 `BufReader`；若复用连接遇传输断连，自动重连重试一次。
#[derive(Debug)]
pub(crate) struct GuiControlConnection {
    cli_override: Option<OsString>,
    required_capability: &'static str,
    session: Option<GuiControlSession>,
}

impl GuiControlConnection {
    pub(crate) fn new(
        cli_override: Option<OsString>,
        required_capability: &'static str,
    ) -> Self {
        Self {
            cli_override,
            required_capability,
            session: None,
        }
    }

    /// 复用连接执行 `browser.action`；若复用旧连接时遇断连，丢弃旧连接并重连重试一次。
    pub(crate) fn call_browser_action(
        &mut self,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, GuiClientError> {
        let budget = browser_action_budget(&params);
        if let Some(session) = self.session.as_mut() {
            let id = session.next_request_id();
            let request = RpcRequest::browser_action(id, params.clone());
            match session.send_and_recv_raw(&request, budget) {
                Ok(response) => {
                    if let Err(err) = ensure_response_id(&response, id) {
                        self.session = None;
                        return Err(err);
                    }
                    return decode_response(response);
                }
                Err(RawCallError::TransportBroken(_)) => {
                    // 复用连接已断开，丢弃旧连接后向下走重连重试一次。
                    self.session = None;
                }
                Err(RawCallError::ConnectionDirty(err)) => {
                    self.session = None;
                    return Err(err);
                }
            }
        }

        let mut session = open_session(
            self.required_capability,
            self.cli_override.as_ref(),
            LaunchPolicy::ProbeOnly,
            None,
        )?;
        let id = session.next_request_id();
        let request = RpcRequest::browser_action(id, params);
        let response = match session.send_and_recv_raw(&request, budget) {
            Ok(response) => response,
            Err(err) => return Err(err.into_client_error()),
        };
        ensure_response_id(&response, id)?;
        self.session = Some(session);
        decode_response(response)
    }
}

/// 连接失败时的拉起策略（父契约 §2：诊断与只读查询不启动进程）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LaunchPolicy {
    /// `gui status` / `project ls` / `doctor`：连接失败即返回，不拉起。
    ProbeOnly,
    /// `open`：默认端点失败时尝试拉起（显式端点仍不拉起）。
    AllowLaunch,
}

/// 连接 GUI 控制面；按策略决定默认端点不可达时是否拉起 GUI。
/// `launch_deadline` 让 `--wait` 的总预算覆盖自动拉起阶段。
fn open_session(
    required_capability: &str,
    cli_override: Option<&OsString>,
    policy: LaunchPolicy,
    launch_deadline: Option<Instant>,
) -> Result<GuiControlSession, GuiClientError> {
    let endpoint = resolve_gui_endpoint(cli_override).map_err(|error| {
        GuiClientError::unavailable(format!(
            "GUI control socket endpoint is unavailable: {error}"
        ))
    })?;

    match GuiControlSession::connect(&endpoint, required_capability) {
        Ok(session) => Ok(session),
        Err(error) if error.exit_code == crate::EXIT_GUI_UNAVAILABLE => {
            // 显式端点（--gui 或环境变量）视为用户自管，不自动拉起。
            let env_value = std::env::var_os(GUI_ENDPOINT_ENV);
            let explicit = cli_override.or(env_value.as_ref());
            if policy == LaunchPolicy::ProbeOnly || explicit.is_some_and(|value| !value.is_empty())
            {
                return Err(error);
            }
            let launched = crate::gui_launch::try_launch_gui(launch_deadline)
                .map_err(GuiClientError::unavailable)?;
            if !launched {
                return Err(error);
            }
            GuiControlSession::connect(&endpoint, required_capability)
        }
        Err(error) => Err(error),
    }
}

/// 问已运行的 GUI 的版本与进程号，不拉起。
pub(crate) fn probe_status(cli_override: Option<&OsString>) -> Result<GuiStatus, GuiClientError> {
    open_session(CAPABILITY_GUI_STATUS, cli_override, LaunchPolicy::ProbeOnly, None)?
        .call(RpcRequest::gui_status(2))
}

/// `berth gui status`
pub(crate) fn status(cli_override: Option<&OsString>, json: bool) -> Result<(), GuiClientError> {
    let status = probe_status(cli_override)?;
    if json {
        let encoded = serde_json::to_string(&status).map_err(|error| {
            GuiClientError::protocol(format!("failed to encode status JSON: {error}"))
        })?;
        println!("{encoded}");
    } else {
        println!("version: {}", status.version);
        println!("pid: {}", status.pid);
        println!("wire_version: {}", status.wire_version);
        println!("capabilities: {}", status.capabilities.join(", "));
    }
    Ok(())
}

/// 首次抽取 PDF / Office 可能要几十秒，页面回话另有自己的上限。
const CONTENT_BUDGET: Duration = Duration::from_secs(45);

/// `berth.find`：在 Berth 里找东西；`text` 直接给人和 Agent 读。只问已运行的 GUI，不拉起。
/// 带 `path` 时宿主必须声明认识它，否则旧宿主会拿正在看的内容当答案。
pub(crate) fn find(
    cli_override: Option<&OsString>,
    params: &berth_control_proto::FindParams,
) -> Result<berth_control_proto::FindResult, GuiClientError> {
    let capability = match params.path {
        Some(_) => berth_control_proto::CAPABILITY_FIND_PATH,
        None => berth_control_proto::CAPABILITY_FIND,
    };
    let mut session = open_session(capability, cli_override, LaunchPolicy::ProbeOnly, None)?;
    let request = RpcRequest::find(session.next_request_id(), params);
    session.call_workspace_probe(request, CONTENT_BUDGET)
}

/// `space.edit`：整理空间，返回一句结果。
pub(crate) fn space_edit(
    cli_override: Option<&OsString>,
    params: &berth_control_proto::SpaceParams,
) -> Result<String, GuiClientError> {
    let mut session =
        open_session(berth_control_proto::CAPABILITY_SPACE_EDIT, cli_override, LaunchPolicy::ProbeOnly, None)?;
    let request = RpcRequest::space_edit(session.next_request_id(), params);
    let done: serde_json::Value = session.call(request)?;
    Ok(done["text"].as_str().unwrap_or_default().to_owned())
}

/// 页面卡死时要等两轮问话再加一次截图。
const UI_INSPECT_BUDGET: Duration = Duration::from_secs(15);

/// `ui.inspect`：用户眼前的界面。只问已运行的 GUI，不拉起。
pub(crate) fn ui_inspect(cli_override: Option<&OsString>, screenshot: bool) -> Result<serde_json::Value, GuiClientError> {
    let mut session = open_session(
        berth_control_proto::CAPABILITY_UI_INSPECT,
        cli_override,
        LaunchPolicy::ProbeOnly,
        None,
    )?;
    let request = RpcRequest::ui_inspect(session.next_request_id(), screenshot);
    session.call_workspace_probe(request, UI_INSPECT_BUDGET)
}

/// 宿主卡住时不多等：答不上来本身就是结论。
const HOST_STATE_BUDGET: Duration = Duration::from_secs(8);

/// `host.state`：宿主此刻的内部状态。只问已运行的 GUI，不拉起。
pub(crate) fn host_state(cli_override: Option<&OsString>) -> Result<serde_json::Value, GuiClientError> {
    let mut session = open_session(
        berth_control_proto::CAPABILITY_HOST_STATE,
        cli_override,
        LaunchPolicy::ProbeOnly,
        None,
    )?;
    let request = RpcRequest::host_state(session.next_request_id());
    session.call_workspace_probe(request, HOST_STATE_BUDGET)
}

/// 摘要要逐个解析会话：读取预算比普通查询宽。
const KNOWLEDGE_DIGEST_BUDGET: Duration = Duration::from_secs(120);

/// `berth knowledge digest`：GUI 用项目会话浏览器读取项目族的 Agent 会话并压成摘要。
/// 只读查询，GUI 不在时不拉起。
pub(crate) fn knowledge_digest(
    cli_override: Option<&OsString>,
    params: &KnowledgeDigestParams,
) -> Result<KnowledgeDigestResult, GuiClientError> {
    let mut session = open_session(
        CAPABILITY_KNOWLEDGE_DIGEST,
        cli_override,
        LaunchPolicy::ProbeOnly,
        None,
    )?;
    session.call_with_budget(
        RpcRequest::knowledge_digest(2, params),
        KNOWLEDGE_DIGEST_BUDGET,
    )
}

/// 渲染的总等待：窗口侧最多等 30 秒，再留出写文件与回帧的时间。
const EDITOR_RENDER_BUDGET: Duration = Duration::from_secs(40);

/// 插件脚本的 `berth.editor.render`：请已开着的窗口用插件嵌入页面渲染文件；GUI 不在时不拉起。
pub(crate) fn editor_render(
    params: &EditorRenderParams,
) -> Result<EditorRenderResult, GuiClientError> {
    let mut session = open_session(
        CAPABILITY_EDITOR_RENDER,
        None,
        LaunchPolicy::ProbeOnly,
        None,
    )?;
    session.call_with_budget(RpcRequest::editor_render(2, params), EDITOR_RENDER_BUDGET)
}


/// 控制已运行 Berth 桌面端的内置通用浏览器（共享登录态 Chromium）。
pub(crate) fn browser_action(
    params: serde_json::Value,
) -> Result<serde_json::Value, GuiClientError> {
    browser_action_with_endpoint(None, params)
}

/// 控制已运行 Berth 桌面端的内置通用浏览器（支持显式指定控制面端点）。
pub(crate) fn browser_action_with_endpoint(
    cli_override: Option<&OsString>,
    params: serde_json::Value,
) -> Result<serde_json::Value, GuiClientError> {
    let mut session = open_session(
        berth_control_proto::CAPABILITY_BROWSER,
        cli_override,
        LaunchPolicy::ProbeOnly,
        None,
    )?;
    let budget = browser_action_budget(&params);
    session.call_with_budget(RpcRequest::browser_action(2, params), budget)
}

fn browser_action_budget(params: &serde_json::Value) -> Duration {
    // 宿主侧把 timeoutMs 限在 30s 内，渲染等待之后还有逐次 eval 与快照（最多约 8s）。
    let timeout_ms = params["timeoutMs"].as_u64().unwrap_or(10_000).min(30_000);
    Duration::from_millis(timeout_ms) + Duration::from_secs(10)
}

/// Agent hook 之后唤醒 GUI 立即刷新；GUI 没开就算了，不拉起。
pub(crate) fn agent_changed(cli_override: Option<&OsString>) -> Result<(), GuiClientError> {
    let mut session = open_session(
        CAPABILITY_AGENT_CHANGED,
        cli_override,
        LaunchPolicy::ProbeOnly,
        None,
    )?;
    session
        .call::<serde_json::Value>(RpcRequest::agent_changed(2))
        .map(drop)
}

/// `berth project add <path>`
pub(crate) fn project_add(
    cli_override: Option<&OsString>,
    path: String,
    json: bool,
) -> Result<(), GuiClientError> {
    let mut session = open_session(
        CAPABILITY_PROJECT,
        cli_override,
        LaunchPolicy::ProbeOnly,
        None,
    )?;
    let entry: ProjectEntry = session.call(RpcRequest::project_add(2, path))?;
    if json {
        let encoded = serde_json::to_string(&entry).map_err(|error| {
            GuiClientError::protocol(format!("failed to encode project JSON: {error}"))
        })?;
        println!("{encoded}");
    } else {
        println!("{} {} ({})", entry.id, entry.name, entry.path);
    }
    Ok(())
}

/// `berth open <path>[:line]` 的目标解析结果。
#[derive(Debug)]
pub(crate) struct OpenTarget {
    pub(crate) path: String,
    pub(crate) line: Option<u32>,
}

/// 解析 `open` 目标（父契约 §3）：
///
/// - `--line` 显式指定时优先，且必须为正整数；
/// - 相对路径按调用者 cwd 转绝对；存在性、类型与 canonicalize 由服务端负责；
/// - `path:N` 简写仅在后缀为正整数时拆分 —— 后缀非正整数（含 Windows
///   盘符 `C:\…`、冒号文件名）不拆，整体作为路径；
/// - target 整体指向存在的文件时优先按该文件解释（真实文件名可以含
///   冒号或数字后缀）。
pub(crate) fn parse_open_target(
    target: &str,
    explicit_line: Option<u32>,
) -> Result<OpenTarget, GuiClientError> {
    if explicit_line == Some(0) {
        return Err(GuiClientError::invalid_params(
            "--line must be a positive integer",
        ));
    }
    if target.is_empty() {
        return Err(GuiClientError::invalid_params("path cannot be empty"));
    }

    let absolute = if PathBuf::from(target).is_absolute() {
        target.to_owned()
    } else {
        let cwd = std::env::current_dir().map_err(|error| {
            GuiClientError::invalid_params(format!(
                "cannot resolve relative path '{target}': {error}"
            ))
        })?;
        cwd.join(target).display().to_string()
    };

    if PathBuf::from(&absolute).is_file() {
        return Ok(OpenTarget {
            path: absolute,
            line: explicit_line,
        });
    }

    let (path, shorthand_line) = match absolute.rsplit_once(':') {
        Some((path, suffix)) if !suffix.is_empty() => match suffix.parse::<u32>() {
            Ok(line) if line > 0 => (path.to_owned(), Some(line)),
            // 后缀不是正整数：整体作为路径（覆盖 Windows 盘符与冒号文件名）。
            _ => (absolute.clone(), None),
        },
        _ => (absolute.clone(), None),
    };
    Ok(OpenTarget {
        path,
        line: explicit_line.or(shorthand_line),
    })
}

/// 请 GUI 打开文件，请求接收即返回（`accepted` 不代表打开完成）。
pub(crate) fn open_file(
    cli_override: Option<&OsString>,
    target: &str,
    explicit_line: Option<u32>,
) -> Result<berth_control_proto::FileOpenResult, GuiClientError> {
    let target = parse_open_target(target, explicit_line)?;
    let mut session = open_session(
        CAPABILITY_FILE_OPEN,
        cli_override,
        LaunchPolicy::AllowLaunch,
        None,
    )?;
    session.call(RpcRequest::file_open(2, target.path, target.line))
}

/// `berth open <path>[:line] [--line N] [--wait] [--timeout S]`
///
/// 无 `--wait`：请求接收即返回（`accepted` 不代表打开完成）。
/// `--wait`：等待主窗口完成加载、激活与行定位后返回实际终态；拉起与
/// 等待共享 `timeout_secs` 的同一预算（父契约 §2/§5）。
pub(crate) fn open(
    cli_override: Option<&OsString>,
    target: &str,
    explicit_line: Option<u32>,
    wait: bool,
    timeout_secs: u64,
    json: bool,
) -> Result<(), GuiClientError> {
    if !wait {
        let result = open_file(cli_override, target, explicit_line)?;
        if json {
            println!("{}", serde_json::to_string(&result).unwrap_or_default());
        } else if result.accepted {
            // accepted 只表示 GUI 已接收，不代表文件已打开（父契约 §2）。
            println!("accepted {}", parse_open_target(target, explicit_line)?.path);
        }
        return Ok(());
    }

    let target = parse_open_target(target, explicit_line)?;
    let total = Duration::from_secs(timeout_secs);
    let start = Instant::now();

    let deadline = start + total;
    let mut session = open_session(
        CAPABILITY_FILE_OPEN_WAIT,
        cli_override,
        LaunchPolicy::AllowLaunch,
        Some(deadline),
    )?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(GuiClientError::timed_out(
            "GUI launch consumed the entire --timeout budget before the open request was sent",
        ));
    }
    let request = RpcRequest::file_open_wait(
        2,
        target.path.clone(),
        target.line,
        remaining.as_millis() as u64,
    );
    write_frame(session.reader.get_mut(), &request)?;
    let response: RpcResponse =
        read_frame(&mut session.reader, remaining).map_err(|error| match error.exit_code {
            // 预算用尽：操作可能已开始，结果未知。
            crate::EXIT_GUI_UNAVAILABLE => GuiClientError::timed_out(error.message),
            // 请求已发出后的连接异常：结果同样未知。
            _ => error.with_unknown_outcome(),
        })?;
    ensure_response_id(&response, 2)?;
    let result: berth_control_proto::FileOpenWaitResult = decode_response(response)?;

    if result.state == berth_control_proto::FileOpenState::Failed {
        // GUI 已完成但结果是失败：非零退出码让 agent 不解析 JSON 也能感知。
        return Err(GuiClientError {
            exit_code: 1,
            message: result
                .message
                .clone()
                .unwrap_or_else(|| "open failed".to_owned()),
            kind: "open_failed",
            outcome_unknown: false,
        });
    }
    // opened 还必须确认目标文件；状态成功或相同行号不能证明打开了请求的文件。
    let same_path = result.path.len() <= 4096
        && !result.path.contains('\0')
        && Path::new(&result.path).is_absolute()
        && (result.path == target.path
            || matches!(
                (
                    std::fs::canonicalize(&result.path),
                    std::fs::canonicalize(&target.path),
                ),
                (Ok(actual), Ok(requested)) if actual == requested
            ));
    if !same_path {
        return Err(GuiClientError {
            exit_code: crate::EXIT_REJECTED,
            message: "opened path does not match the requested file".into(),
            kind: "location_unconfirmed",
            outcome_unknown: false,
        });
    }
    if let Some(requested) = target.line {
        if result.line != Some(requested) {
            // opened 只证明文件打开；实际行缺失或不符时不能报告定位完成。
            return Err(GuiClientError {
                exit_code: crate::EXIT_REJECTED,
                message: format!("opened {}; requested line {requested}, actual line {:?}; location is unconfirmed", result.path, result.line),
                kind: "location_unconfirmed",
                outcome_unknown: false,
            });
        }
    }
    if json {
        println!(
            "{}",
            serde_json::to_string(&result)
                .map_err(|error| GuiClientError::protocol(error.to_string()))?
        );
    } else if let Some(line) = result.line {
        println!("opened {}:{line}", result.path);
    } else {
        println!("opened {}", result.path);
    }
    Ok(())
}

fn endpoint_display(endpoint: &LocalEndpoint) -> String {
    #[cfg(windows)]
    {
        return endpoint.as_pipe_name().to_string_lossy().into_owned();
    }
    #[cfg(not(windows))]
    endpoint.as_path().display().to_string()
}

fn write_frame<T: serde::Serialize>(
    stream: &mut BlockingLocalStream,
    value: &T,
) -> Result<(), GuiClientError> {
    write_frame_raw(stream, value).map_err(RawCallError::into_client_error)
}

fn write_frame_raw<T: serde::Serialize>(
    stream: &mut BlockingLocalStream,
    value: &T,
) -> Result<(), RawCallError> {
    let frame = encode_frame(value).map_err(|error| {
        RawCallError::ConnectionDirty(GuiClientError::protocol(format!(
            "failed to encode control frame: {error}"
        )))
    })?;
    stream
        .write_all(&frame)
        .and_then(|_| stream.flush())
        .map_err(|error| {
            let timed_out = matches!(
                error.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            );
            let mapped = map_io_error("write control frame", error);
            if timed_out {
                RawCallError::ConnectionDirty(mapped)
            } else {
                RawCallError::TransportBroken(mapped)
            }
        })
}

/// 读取一帧；`budget` 是本次读取的总预算（wait 模式传剩余 deadline，
/// 常规请求传连接超时）。
fn read_frame<T: serde::de::DeserializeOwned>(
    reader: &mut BufReader<BlockingLocalStream>,
    budget: Duration,
) -> Result<T, GuiClientError> {
    read_frame_raw(reader, budget).map_err(RawCallError::into_client_error)
}

fn read_frame_raw<T: serde::de::DeserializeOwned>(
    reader: &mut BufReader<BlockingLocalStream>,
    budget: Duration,
) -> Result<T, RawCallError> {
    let frame = read_raw_frame_from_buf_reader(reader, budget, |reader, remaining| {
        reader
            .get_mut()
            .set_read_timeout(Some(remaining))
            .map_err(|error| {
                GuiClientError::protocol(format!("failed to configure GUI read timeout: {error}"))
            })
    })?;
    decode_frame(&frame).map_err(|error| {
        RawCallError::ConnectionDirty(GuiClientError::protocol(format!(
            "invalid GUI control frame: {error}"
        )))
    })
}

/// 使用 `BufReader` 分块读取到换行符，复用缓冲区避免丢失连续多帧中的预读字节，
/// 且仅在缓冲区为空、即将发起底层读系统调用前更新 socket 读超时。
fn read_raw_frame_from_buf_reader<S, F>(
    reader: &mut BufReader<S>,
    budget: Duration,
    mut configure_timeout: F,
) -> Result<Vec<u8>, RawCallError>
where
    S: Read,
    F: FnMut(&mut BufReader<S>, Duration) -> Result<(), GuiClientError>,
{
    let mut frame = Vec::with_capacity(256);
    let deadline = Instant::now() + budget;
    loop {
        if reader.buffer().is_empty() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(RawCallError::ConnectionDirty(GuiClientError::unavailable(
                    "timed out waiting for GUI control response",
                )));
            }
            configure_timeout(reader, remaining).map_err(RawCallError::ConnectionDirty)?;
        }

        let buf = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => {
                let timed_out = matches!(
                    error.kind(),
                    io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                );
                let mapped = map_io_error("read control frame", error);
                return Err(if timed_out {
                    RawCallError::ConnectionDirty(mapped)
                } else {
                    RawCallError::TransportBroken(mapped)
                });
            }
        };

        if buf.is_empty() {
            return Err(RawCallError::TransportBroken(GuiClientError::protocol(
                "GUI control server closed before completing a frame",
            )));
        }

        if let Some(newline_pos) = buf.iter().position(|&byte| byte == b'\n') {
            let take = newline_pos + 1;
            if frame.len().saturating_add(take) > MAX_FRAME_BYTES {
                return Err(RawCallError::ConnectionDirty(GuiClientError::protocol(
                    "GUI control frame exceeds 1 MiB",
                )));
            }
            frame.extend_from_slice(&buf[..take]);
            reader.consume(take);
            return Ok(frame);
        }

        let take = buf.len();
        if frame.len().saturating_add(take) > MAX_FRAME_BYTES {
            return Err(RawCallError::ConnectionDirty(GuiClientError::protocol(
                "GUI control frame exceeds 1 MiB",
            )));
        }
        frame.extend_from_slice(buf);
        reader.consume(take);
    }
}

fn map_io_error(operation: &str, error: io::Error) -> GuiClientError {
    if matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    ) {
        GuiClientError::unavailable(format!("GUI control socket {operation} timed out: {error}"))
    } else {
        GuiClientError::protocol(format!("failed to {operation}: {error}"))
    }
}

fn ensure_response_id(response: &RpcResponse, expected: u64) -> Result<(), GuiClientError> {
    if response.jsonrpc != berth_control_proto::JSONRPC_VERSION {
        return Err(GuiClientError::protocol(
            "GUI control response has an invalid jsonrpc version",
        ));
    }
    if response.id != expected {
        return Err(GuiClientError::protocol(format!(
            "GUI control response id {} does not match request id {expected}",
            response.id
        )));
    }
    Ok(())
}

fn decode_response<T: serde::de::DeserializeOwned>(
    response: RpcResponse,
) -> Result<T, GuiClientError> {
    match response.decode_result() {
        Ok(result) => Ok(result),
        Err(error) => Err(map_rpc_error(error)),
    }
}

fn map_rpc_error(error: RpcError) -> GuiClientError {
    let kind = error.data.as_ref().map(|data| data.kind).or_else(|| {
        Some(match error.code {
            RPC_INVALID_REQUEST => ErrorKind::InvalidRequest,
            RPC_METHOD_NOT_FOUND => ErrorKind::MethodNotFound,
            RPC_INVALID_PARAMS => ErrorKind::InvalidParams,
            RPC_INTERNAL_ERROR => ErrorKind::Internal,
            RPC_INCOMPATIBLE_VERSION => ErrorKind::IncompatibleVersion,
            RPC_NOT_FOUND => ErrorKind::NotFound,
            RPC_DAEMON_UNAVAILABLE => ErrorKind::DaemonUnavailable,
            RPC_REJECTED => ErrorKind::Rejected,
            _ => return None,
        })
    });

    if kind == Some(ErrorKind::IncompatibleVersion) || error.code == RPC_INCOMPATIBLE_VERSION {
        return GuiClientError::incompatible(error.message);
    }

    match kind {
        Some(ErrorKind::NotFound) => GuiClientError::not_found(error.message),
        Some(ErrorKind::DaemonUnavailable) => GuiClientError {
            exit_code: crate::EXIT_DAEMON_UNAVAILABLE,
            message: error.message,
            kind: "daemon_unavailable",
            outcome_unknown: false,
        },
        Some(ErrorKind::Rejected) => GuiClientError::rejected(error.message),
        Some(ErrorKind::InvalidParams) => GuiClientError::invalid_params(error.message),
        Some(ErrorKind::InvalidRequest) => GuiClientError::invalid_params(error.message),
        // 服务端超时：操作可能已经开始，结果未知（父契约 §5）。
        Some(ErrorKind::Timeout) => GuiClientError::timed_out(error.message),
        Some(ErrorKind::Internal) => GuiClientError {
            exit_code: 1,
            message: error.message,
            kind: "internal",
            outcome_unknown: false,
        },
        Some(ErrorKind::MethodNotFound) | None => GuiClientError::protocol(error.message),
        Some(ErrorKind::IncompatibleVersion) => unreachable!("handled above"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[test]
    fn json_error_is_one_machine_readable_object() {
        let error = GuiClientError::unavailable("socket missing");
        let value: serde_json::Value = serde_json::from_str(&error_json(&error)).expect("JSON");
        assert_eq!(value["error"]["kind"], "gui_unavailable");
        assert_eq!(value["error"]["message"], "socket missing");
    }

    #[test]
    fn response_id_validation_is_strict() {
        let response = RpcResponse::success(
            2,
            &GuiStatus {
                version: "0.31.1".to_owned(),
                pid: 1,
                wire_version: CONTROL_WIRE_VERSION,
                capabilities: vec![CAPABILITY_GUI_STATUS.to_owned()],
            },
        )
        .expect("response");
        assert!(ensure_response_id(&response, 2).is_ok());
        assert!(ensure_response_id(&response, 1).is_err());
    }

    #[test]
    fn platform_timeout_kinds_are_reported_as_gui_unavailable() {
        for kind in [io::ErrorKind::TimedOut, io::ErrorKind::WouldBlock] {
            let error = map_io_error("read control frame", io::Error::from(kind));
            assert_eq!(error.exit_code, crate::EXIT_GUI_UNAVAILABLE);
            assert_eq!(error.kind, "gui_unavailable");
        }
    }

    #[test]
    fn workspace_probe_distinguishes_connected_timeout_from_missing_gui() {
        let error = GuiClientError::unavailable("read timed out").for_workspace_probe();
        assert_eq!(error.exit_code, crate::EXIT_OPERATION_TIMEOUT);
        assert_eq!(error.kind, "timeout");
        assert!(!error.outcome_unknown);
        assert_eq!(
            GuiClientError::not_found("no editor")
                .for_workspace_probe()
                .exit_code,
            crate::EXIT_TARGET_NOT_FOUND
        );
    }

    #[test]
    fn incompatible_error_code_maps_without_optional_error_data() {
        let response = RpcResponse {
            jsonrpc: berth_control_proto::JSONRPC_VERSION.to_owned(),
            id: 1,
            result: None,
            error: Some(berth_control_proto::RpcError {
                code: RPC_INCOMPATIBLE_VERSION,
                message: "wire version mismatch".to_owned(),
                data: None,
            }),
        };
        let error = decode_response::<HelloResult>(response).expect_err("must reject version");
        assert_eq!(error.exit_code, crate::EXIT_INCOMPATIBLE);
        assert_eq!(error.kind, "incompatible_version");
    }

    #[test]
    fn known_rpc_error_kind_is_preserved_for_json_output() {
        let response = RpcResponse {
            jsonrpc: berth_control_proto::JSONRPC_VERSION.to_owned(),
            id: 2,
            result: None,
            error: Some(RpcError {
                code: berth_control_proto::RPC_INTERNAL_ERROR,
                message: "GUI failed internally".to_owned(),
                data: Some(berth_control_proto::RpcErrorData {
                    kind: ErrorKind::Internal,
                }),
            }),
        };
        let error = decode_response::<GuiStatus>(response).expect_err("must reject RPC error");
        assert_eq!(error.exit_code, 1);
        assert_eq!(error.kind, "internal");
        let json: serde_json::Value =
            serde_json::from_str(&error_json(&error)).expect("error JSON");
        assert_eq!(json["error"]["kind"], "internal");
    }

    #[test]
    fn gui_status_filter_matches_the_command_name() {
        assert_eq!(berth_control_proto::METHOD_GUI_STATUS, "gui.status");
    }

    #[test]
    fn open_target_parses_path_and_optional_line() {
        let target = parse_open_target("/abs/file.rs:42", None).expect("target");
        assert_eq!(target.path, "/abs/file.rs");
        assert_eq!(target.line, Some(42));

        let target = parse_open_target("/abs/file.rs", None).expect("target");
        assert_eq!(target.path, "/abs/file.rs");
        assert_eq!(target.line, None);

        // --line 优先于 path:N 简写。
        let target = parse_open_target("/abs/file.rs:10", Some(42)).expect("target");
        assert_eq!(target.path, "/abs/file.rs");
        assert_eq!(target.line, Some(42));

        // --line 必须为正整数。
        let error = parse_open_target("/abs/file.rs", Some(0)).expect_err("zero line");
        assert_eq!(error.exit_code, crate::EXIT_USER_ERROR);
    }

    #[test]
    fn open_target_non_positive_suffix_stays_part_of_the_path() {
        // 后缀 0 不是正整数 → 整体作为路径。
        let target = parse_open_target("/abs/file.rs:0", None).expect("target");
        assert_eq!(target.path, "/abs/file.rs:0");
        assert_eq!(target.line, None);

        // 非数字后缀 → 整体作为路径，不再报错。
        let target = parse_open_target("/abs/file.rs:abc", None).expect("target");
        assert_eq!(target.path, "/abs/file.rs:abc");
        assert_eq!(target.line, None);
    }

    #[cfg(windows)]
    #[test]
    fn open_target_keeps_windows_drive_paths_intact() {
        // Windows 盘符是绝对路径：后缀非正整数 → 不拆。
        let target = parse_open_target(r"C:\src\main.rs", None).expect("target");
        assert_eq!(target.path, r"C:\src\main.rs");
        assert_eq!(target.line, None);

        // 盘符 + 正整数行号简写仍可拆。
        let target = parse_open_target(r"C:\src\main.rs:42", None).expect("target");
        assert_eq!(target.path, r"C:\src\main.rs");
        assert_eq!(target.line, Some(42));
    }

    #[test]
    fn open_target_resolves_relative_paths_against_cwd() {
        let target = parse_open_target("relative.rs:42", None).expect("target");
        let cwd = std::env::current_dir().expect("cwd");
        assert_eq!(target.path, cwd.join("relative.rs").display().to_string());
        assert_eq!(target.line, Some(42));

        let target = parse_open_target("relative.rs", None).expect("target");
        assert_eq!(target.path, cwd.join("relative.rs").display().to_string());
        assert_eq!(target.line, None);
    }

    #[cfg(unix)]
    #[test]
    fn open_target_prefers_an_existing_file_with_special_name() {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        // 真实文件名可以带冒号或数字后缀：存在的文件优先整体作为路径。
        let dir = std::env::temp_dir().join(format!(
            "berth-open-target-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let colon_name = dir.join("weird:name.rs");
        let numbered_name = dir.join("plain.rs:42");
        std::fs::write(&colon_name, b"x").expect("write");
        std::fs::write(&numbered_name, b"x").expect("write");

        let target = parse_open_target(colon_name.to_str().expect("utf8"), None).expect("target");
        assert_eq!(target.path, colon_name.display().to_string());
        assert_eq!(target.line, None);

        let target =
            parse_open_target(numbered_name.to_str().expect("utf8"), None).expect("target");
        assert_eq!(target.path, numbered_name.display().to_string());
        assert_eq!(target.line, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_only_session_does_not_attempt_launch() {
        // 不存在的 socket 端点：ProbeOnly 必须直接返回不可达错误，而不是
        // 走拉起分支（本测试环境无 BERTH_GUI_BINARY / sibling / APPIMAGE，
        // 若误入拉起分支同样会失败，但 ProbeOnly 语义由策略分支保证）。
        let missing = LocalEndpoint::from_path(
            std::env::temp_dir().join(format!("berth-missing-gui-{}", std::process::id())),
        );
        let error = GuiControlSession::connect(&missing, CAPABILITY_GUI_STATUS)
            .expect_err("unreachable endpoint");
        assert_eq!(error.exit_code, crate::EXIT_GUI_UNAVAILABLE);
        assert_eq!(error.kind, "gui_unavailable");
    }

    #[test]
    fn server_timeout_maps_to_exit_8_with_unknown_outcome() {
        let response = RpcResponse {
            jsonrpc: berth_control_proto::JSONRPC_VERSION.to_owned(),
            id: 2,
            result: None,
            error: Some(RpcError {
                code: berth_control_proto::RPC_TIMEOUT,
                message: "file.open wait timed out".to_owned(),
                data: Some(berth_control_proto::RpcErrorData {
                    kind: ErrorKind::Timeout,
                }),
            }),
        };
        let error = decode_response::<GuiStatus>(response).expect_err("timeout maps");
        assert_eq!(error.exit_code, crate::EXIT_OPERATION_TIMEOUT);
        assert_eq!(error.kind, "timeout");
        assert!(error.outcome_unknown);
        let json: serde_json::Value =
            serde_json::from_str(&error_json(&error)).expect("error JSON");
        assert_eq!(json["error"]["outcome"], serde_json::json!("unknown"));
    }

    #[test]
    fn timed_out_error_marks_unknown_outcome_in_json() {
        let error = GuiClientError::timed_out("budget exhausted");
        assert_eq!(error.exit_code, crate::EXIT_OPERATION_TIMEOUT);
        let json: serde_json::Value =
            serde_json::from_str(&error_json(&error)).expect("error JSON");
        assert_eq!(json["error"]["kind"], "timeout");
        assert_eq!(json["error"]["outcome"], serde_json::json!("unknown"));
        // 无 outcome 标记的错误不输出该字段。
        let plain = GuiClientError::unavailable("socket missing");
        let plain_json: serde_json::Value =
            serde_json::from_str(&error_json(&plain)).expect("plain JSON");
        assert!(plain_json["error"].get("outcome").is_none());
    }

    #[test]
    fn not_found_and_rejected_map_to_stable_exit_codes() {
        for (code, kind, expected_exit, expected_kind) in [
            (
                berth_control_proto::RPC_NOT_FOUND,
                ErrorKind::NotFound,
                crate::EXIT_TARGET_NOT_FOUND,
                "not_found",
            ),
            (
                berth_control_proto::RPC_REJECTED,
                ErrorKind::Rejected,
                crate::EXIT_REJECTED,
                "rejected",
            ),
            (
                berth_control_proto::RPC_INVALID_PARAMS,
                ErrorKind::InvalidParams,
                crate::EXIT_USER_ERROR,
                "invalid_params",
            ),
        ] {
            let response = RpcResponse {
                jsonrpc: berth_control_proto::JSONRPC_VERSION.to_owned(),
                id: 2,
                result: None,
                error: Some(RpcError {
                    code,
                    message: "msg".to_owned(),
                    data: Some(berth_control_proto::RpcErrorData { kind }),
                }),
            };
            let error = decode_response::<GuiStatus>(response).expect_err("must map error");
            assert_eq!(error.exit_code, expected_exit);
            assert_eq!(error.kind, expected_kind);
        }
    }

    #[cfg(unix)]
    #[test]
    fn gui_status_client_round_trips_hello_and_status_without_daemon() {
        use std::os::unix::net::UnixListener;
        use std::thread;

        static NEXT_SOCKET: AtomicU64 = AtomicU64::new(0);
        let socket = std::env::temp_dir().join(format!(
            "berth-gui-status-client-{}-{}",
            std::process::id(),
            NEXT_SOCKET.fetch_add(1, Ordering::Relaxed)
        ));
        let listener = UnixListener::bind(&socket).expect("fixture listener");
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("fixture accept");
            let hello: RpcRequest = read_fixture_frame(&mut stream);
            assert_eq!(hello.method, berth_control_proto::METHOD_HELLO);
            let hello_response = RpcResponse::success(
                hello.id,
                &HelloResult {
                    wire_version: CONTROL_WIRE_VERSION,
                    server: berth_control_proto::HelloServer {
                        name: "berth-gui".to_owned(),
                        version: "0.31.1".to_owned(),
                        pid: 123,
                    },
                    capabilities: vec![CAPABILITY_GUI_STATUS.to_owned()],
                },
            )
            .expect("hello response");
            stream
                .write_all(&encode_frame(&hello_response).expect("hello frame"))
                .expect("write hello");

            let status_request: RpcRequest = read_fixture_frame(&mut stream);
            assert_eq!(
                status_request.method,
                berth_control_proto::METHOD_GUI_STATUS
            );
            let status_response = RpcResponse::success(
                status_request.id,
                &GuiStatus {
                    version: "0.31.1".to_owned(),
                    pid: 123,
                    wire_version: CONTROL_WIRE_VERSION,
                    capabilities: vec![CAPABILITY_GUI_STATUS.to_owned()],
                },
            )
            .expect("status response");
            stream
                .write_all(&encode_frame(&status_response).expect("status frame"))
                .expect("write status");
        });

        let result = GuiControlSession::connect(
            &LocalEndpoint::from_path(socket.clone()),
            CAPABILITY_GUI_STATUS,
        );
        let mut session = result.expect("session");
        let status: GuiStatus = session
            .call(RpcRequest::gui_status(2))
            .expect("status call");
        server.join().expect("fixture server");
        let _ = std::fs::remove_file(socket);
        assert_eq!(status.pid, 123);
    }

    #[cfg(unix)]
    fn waited_open_with_line(
        actual: Option<u32>,
        requested: Option<u32>,
    ) -> Result<(), GuiClientError> {
        waited_open_with_paths(
            "/synthetic/document.txt",
            "/synthetic/document.txt",
            actual,
            requested,
        )
    }

    #[cfg(unix)]
    fn waited_open_with_paths(
        actual_path: &str,
        requested_path: &str,
        actual: Option<u32>,
        requested: Option<u32>,
    ) -> Result<(), GuiClientError> {
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().expect("synthetic control directory");
        let socket = dir.path().join("gui.sock");
        let listener = UnixListener::bind(&socket).expect("fixture listener");
        let actual_path = actual_path.to_owned();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("fixture accept");
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let hello: RpcRequest = read_fixture_frame(&mut stream);
            let response = RpcResponse::success(
                hello.id,
                &HelloResult {
                    wire_version: CONTROL_WIRE_VERSION,
                    server: berth_control_proto::HelloServer {
                        name: "synthetic-gui".into(),
                        version: "test".into(),
                        pid: 123,
                    },
                    capabilities: vec![CAPABILITY_FILE_OPEN_WAIT.into()],
                },
            )
            .unwrap();
            stream.write_all(&encode_frame(&response).unwrap()).unwrap();
            let request: RpcRequest = read_fixture_frame(&mut stream);
            assert_eq!(request.method, berth_control_proto::METHOD_FILE_OPEN);
            let response = RpcResponse::success(
                request.id,
                &berth_control_proto::FileOpenWaitResult {
                    accepted: true,
                    state: berth_control_proto::FileOpenState::Opened,
                    path: actual_path,
                    line: actual,
                    message: None,
                },
            )
            .unwrap();
            stream.write_all(&encode_frame(&response).unwrap()).unwrap();
        });
        let result = open(
            Some(&socket.into_os_string()),
            requested_path,
            requested,
            true,
            2,
            true,
        );
        server.join().expect("fixture server");
        result
    }

    /// 旧宿主会忽略 `path`、答成正在看的内容：握手时就要拦下，不发请求。
    #[cfg(unix)]
    #[test]
    fn a_host_that_does_not_know_paths_is_never_asked_for_one() {
        use std::os::unix::net::UnixListener;

        let ask = |path: Option<&str>| {
            let dir = tempfile::tempdir().expect("synthetic control directory");
            let socket = dir.path().join("gui.sock");
            let listener = UnixListener::bind(&socket).expect("fixture listener");
            let answers = path.is_none();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("fixture accept");
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let hello: RpcRequest = read_fixture_frame(&mut stream);
                let result = HelloResult {
                    wire_version: CONTROL_WIRE_VERSION,
                    server: berth_control_proto::HelloServer { name: "old-gui".into(), version: "test".into(), pid: 123 },
                    capabilities: vec![berth_control_proto::CAPABILITY_FIND.into()],
                };
                let response = RpcResponse::success(hello.id, &result).unwrap();
                stream.write_all(&encode_frame(&response).unwrap()).unwrap();
                if answers {
                    let request: RpcRequest = read_fixture_frame(&mut stream);
                    let found = berth_control_proto::FindResult { text: "Viewing: other.md".into(), terminals: vec![] };
                    let response = RpcResponse::success(request.id, &found).unwrap();
                    stream.write_all(&encode_frame(&response).unwrap()).unwrap();
                }
            });
            let params = berth_control_proto::FindParams { path: path.map(str::to_owned), ..Default::default() };
            let result = find(Some(&socket.into_os_string()), &params);
            server.join().expect("fixture server");
            result
        };
        assert_eq!(ask(None).expect("old requests still work").text, "Viewing: other.md");
        assert_eq!(ask(Some("/p/a.pdf")).expect_err("must not answer").kind, "incompatible_version");
    }

    #[cfg(unix)]
    #[test]
    fn open_wait_requires_the_requested_line_to_be_confirmed() {
        for actual in [None, Some(2)] {
            let error = waited_open_with_line(actual, Some(7)).expect_err("unconfirmed location");
            assert_eq!(error.exit_code, crate::EXIT_REJECTED);
            assert_eq!(error.kind, "location_unconfirmed");
            assert!(!error.outcome_unknown);
        }
        waited_open_with_line(Some(7), Some(7)).expect("confirmed reveal");
        waited_open_with_line(None, None).expect("opened without a location request");
    }

    #[cfg(unix)]
    #[test]
    fn open_wait_rejects_a_receipt_for_a_different_file() {
        for line in [None, Some(7)] {
            let error = waited_open_with_paths(
                "/synthetic/other.txt",
                "/synthetic/document.txt",
                line,
                line,
            )
            .expect_err("a matching line cannot confirm a different file");
            assert_eq!(error.exit_code, crate::EXIT_REJECTED);
            assert_eq!(error.kind, "location_unconfirmed");
            assert!(!error.outcome_unknown);
        }
    }

    #[cfg(unix)]
    #[test]
    fn open_wait_rejects_invalid_actual_paths() {
        for actual in [
            "document.txt".to_owned(),
            "/synthetic/document.txt\0".to_owned(),
            format!("/{}", "a".repeat(4096)),
        ] {
            let error = waited_open_with_paths(&actual, "/synthetic/document.txt", None, None)
                .expect_err("an actual path must be absolute and bounded");
            assert_eq!(error.exit_code, crate::EXIT_REJECTED);
            assert_eq!(error.kind, "location_unconfirmed");
            assert!(!error.outcome_unknown);
        }
    }

    #[cfg(unix)]
    #[test]
    fn open_wait_accepts_a_canonical_alias_for_the_requested_file() {
        let directory = tempfile::tempdir().expect("synthetic alias directory");
        let document = directory.path().join("document.txt");
        let alias = directory.path().join("alias.txt");
        std::fs::write(&document, "synthetic-only").expect("synthetic document");
        std::os::unix::fs::symlink(&document, &alias).expect("synthetic path alias");
        let canonical = std::fs::canonicalize(&document).expect("canonical document");
        for line in [None, Some(7)] {
            waited_open_with_paths(
                canonical.to_str().expect("UTF-8 temporary path"),
                alias.to_str().expect("UTF-8 temporary path"),
                line,
                line,
            )
            .expect("the actual canonical path confirms the requested alias");
        }
    }

    #[cfg(unix)]
    fn read_fixture_frame<T: serde::de::DeserializeOwned>(
        stream: &mut std::os::unix::net::UnixStream,
    ) -> T {
        let mut frame = Vec::new();
        loop {
            let mut byte = [0_u8; 1];
            stream.read_exact(&mut byte).expect("fixture read");
            frame.push(byte[0]);
            if byte[0] == b'\n' {
                return decode_frame(&frame).expect("fixture decode");
            }
        }
    }

    #[test]
    fn buf_reader_frame_reads_chunked_multiple_frames_and_rejects_oversized() {
        let payload = b"{\"id\":1}\r\n{\"id\":2,\"payload\":\"chunked-body-data\"}\n";
        let mut reader = BufReader::with_capacity(6, io::Cursor::new(&payload[..]));
        let mut timeout_updates = 0usize;

        let first = read_raw_frame_from_buf_reader(&mut reader, Duration::from_secs(1), |_, _| {
            timeout_updates += 1;
            Ok(())
        })
        .expect("first frame");
        assert_eq!(first, b"{\"id\":1}\r\n");

        let second = read_raw_frame_from_buf_reader(&mut reader, Duration::from_secs(1), |_, _| {
            timeout_updates += 1;
            Ok(())
        })
        .expect("second frame");
        assert_eq!(second, b"{\"id\":2,\"payload\":\"chunked-body-data\"}\n");
        assert!(timeout_updates > 0);

        let eof = read_raw_frame_from_buf_reader(&mut reader, Duration::from_secs(1), |_, _| {
            Ok(())
        });
        assert!(matches!(eof, Err(RawCallError::TransportBroken(_))));

        // 恰好 MAX_FRAME_BYTES 字节（含末尾 \n）应允许通过。
        let mut exact = vec![b'x'; MAX_FRAME_BYTES - 1];
        exact.push(b'\n');
        let mut exact_reader = BufReader::with_capacity(4096, io::Cursor::new(exact.clone()));
        let got = read_raw_frame_from_buf_reader(&mut exact_reader, Duration::from_secs(1), |_, _| {
            Ok(())
        })
        .expect("exact max frame must succeed");
        assert_eq!(got, exact);

        // 超过 MAX_FRAME_BYTES 字节应返回 ConnectionDirty。
        let mut oversized = vec![b'y'; MAX_FRAME_BYTES];
        oversized.push(b'\n');
        let mut oversized_reader = BufReader::with_capacity(4096, io::Cursor::new(oversized));
        let err =
            read_raw_frame_from_buf_reader(&mut oversized_reader, Duration::from_secs(1), |_, _| {
                Ok(())
            });
        assert!(matches!(err, Err(RawCallError::ConnectionDirty(_))));
    }

    #[cfg(unix)]
    #[test]
    fn gui_control_connection_reuses_session_and_reconnects_once_on_disconnect() {
        use std::os::unix::net::UnixListener;
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;
        use std::thread;

        let dir = tempfile::tempdir().expect("tempdir");
        let socket = dir.path().join("gui-reuse.sock");
        let listener = UnixListener::bind(&socket).expect("fixture listener");
        let accept_count = Arc::new(AtomicUsize::new(0));
        let hello_count = Arc::new(AtomicUsize::new(0));
        let accept_counter = Arc::clone(&accept_count);
        let hello_counter = Arc::clone(&hello_count);

        let server = thread::spawn(move || {
            // 第 1 条连接：处理 hello + 2 次 browser.action 后主动关闭连接。
            {
                let (mut stream, _) = listener.accept().expect("first accept");
                accept_counter.fetch_add(1, Ordering::SeqCst);
                let hello: RpcRequest = read_fixture_frame(&mut stream);
                assert_eq!(hello.method, berth_control_proto::METHOD_HELLO);
                hello_counter.fetch_add(1, Ordering::SeqCst);
                let hello_resp = RpcResponse::success(
                    hello.id,
                    &HelloResult {
                        wire_version: CONTROL_WIRE_VERSION,
                        server: berth_control_proto::HelloServer {
                            name: "berth-gui".into(),
                            version: "test".into(),
                            pid: 42,
                        },
                        capabilities: vec![berth_control_proto::CAPABILITY_BROWSER.into()],
                    },
                )
                .unwrap();
                stream.write_all(&encode_frame(&hello_resp).unwrap()).unwrap();

                for step in 1..=2 {
                    let req: RpcRequest = read_fixture_frame(&mut stream);
                    assert_eq!(req.method, berth_control_proto::METHOD_BROWSER_ACTION);
                    let resp =
                        RpcResponse::success(req.id, &serde_json::json!({ "step": step })).unwrap();
                    stream.write_all(&encode_frame(&resp).unwrap()).unwrap();
                }
                // 主动断开第 1 条连接，触发客户端下一次调用重连。
            }

            // 第 2 条连接：处理重连后的 hello + 第 3 次 browser.action。
            {
                let (mut stream, _) = listener.accept().expect("second accept");
                accept_counter.fetch_add(1, Ordering::SeqCst);
                let hello: RpcRequest = read_fixture_frame(&mut stream);
                assert_eq!(hello.method, berth_control_proto::METHOD_HELLO);
                hello_counter.fetch_add(1, Ordering::SeqCst);
                let hello_resp = RpcResponse::success(
                    hello.id,
                    &HelloResult {
                        wire_version: CONTROL_WIRE_VERSION,
                        server: berth_control_proto::HelloServer {
                            name: "berth-gui".into(),
                            version: "test".into(),
                            pid: 42,
                        },
                        capabilities: vec![berth_control_proto::CAPABILITY_BROWSER.into()],
                    },
                )
                .unwrap();
                stream.write_all(&encode_frame(&hello_resp).unwrap()).unwrap();

                let req: RpcRequest = read_fixture_frame(&mut stream);
                assert_eq!(req.method, berth_control_proto::METHOD_BROWSER_ACTION);
                let resp =
                    RpcResponse::success(req.id, &serde_json::json!({ "step": 3 })).unwrap();
                stream.write_all(&encode_frame(&resp).unwrap()).unwrap();
            }
        });

        let mut conn = GuiControlConnection::new(
            Some(socket.into_os_string()),
            berth_control_proto::CAPABILITY_BROWSER,
        );
        let r1 = conn
            .call_browser_action(serde_json::json!({ "action": "list", "payload": {} }))
            .expect("call 1");
        assert_eq!(r1["step"], 1);
        let r2 = conn
            .call_browser_action(serde_json::json!({ "action": "nav_state", "payload": {} }))
            .expect("call 2");
        assert_eq!(r2["step"], 2);
        assert_eq!(accept_count.load(Ordering::SeqCst), 1);
        assert_eq!(hello_count.load(Ordering::SeqCst), 1);

        // 等待服务端关闭第 1 条连接后再次调用，应自动重连并重试一次成功。
        let r3 = conn
            .call_browser_action(serde_json::json!({ "action": "fetch_image", "payload": {} }))
            .expect("call 3 after reconnect");
        assert_eq!(r3["step"], 3);

        server.join().expect("fixture server");
        assert_eq!(accept_count.load(Ordering::SeqCst), 2);
        assert_eq!(hello_count.load(Ordering::SeqCst), 2);
    }
}
