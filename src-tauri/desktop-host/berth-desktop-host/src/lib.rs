//! `berth-desktop-host` 核心运行库：
//! 为 Electron 桌面薄壳提供本地仅监听 `127.0.0.1:0` 的独立 Rust 宿主，
//! 复用 `berth-core`（绝不回调 `berth-cli`、不链接任何图形栈）。

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use berth_core::event_bridge::EventEmitter;
use berth_core::platform::{paths, process};
use berth_core::remote::{
    BrowserStreamSession, DesktopRpcCaller, DesktopRpcHub, InvokeBody, InvokeError, InvokeResponse,
    InvokeResponseBody, LocalDesktopHandle, Pending, Shell,
};
use berth_core::terminal::manager::TerminalManager;
use berth_core::Core;
use berth_project_core::instance::{default_data_dir, BuildInstance, DataInstance};
use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

/// 本地桌面握手协议版本。
pub const DESKTOP_HOST_PROTOCOL_VERSION: u32 = 1;

type Deliver = Box<dyn Fn(&str) + Send + Sync>;

/// 命令行解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostArgs {
    pub local_desktop: bool,
    pub data_dir: Option<PathBuf>,
    pub berth_home: Option<PathBuf>,
    pub static_dir: Option<PathBuf>,
    pub protocol_version: u32,
}

impl Default for HostArgs {
    fn default() -> Self {
        Self {
            local_desktop: true,
            data_dir: None,
            berth_home: None,
            static_dir: None,
            protocol_version: DESKTOP_HOST_PROTOCOL_VERSION,
        }
    }
}

/// 解析命令行参数。
pub fn parse_args<I, S>(args: I) -> Result<HostArgs, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut parsed = HostArgs::default();
    let mut iter = args.into_iter();
    // 跳过 argv[0]
    let _ = iter.next();
    while let Some(arg) = iter.next() {
        let arg = arg.as_ref();
        match arg {
            "--local-desktop" => {
                parsed.local_desktop = true;
            }
            "--data-dir" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--data-dir requires a value".to_owned())?;
                parsed.data_dir = Some(PathBuf::from(value.as_ref()));
            }
            "--berth-home" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--berth-home requires a value".to_owned())?;
                parsed.berth_home = Some(PathBuf::from(value.as_ref()));
            }
            "--static-dir" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--static-dir requires a value".to_owned())?;
                parsed.static_dir = Some(PathBuf::from(value.as_ref()));
            }
            "--protocol-version" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--protocol-version requires a value".to_owned())?;
                let ver: u32 = value
                    .as_ref()
                    .parse()
                    .map_err(|_| format!("invalid --protocol-version: {}", value.as_ref()))?;
                if ver != DESKTOP_HOST_PROTOCOL_VERSION {
                    return Err(format!(
                        "unsupported protocol version {ver}; expected {DESKTOP_HOST_PROTOCOL_VERSION}"
                    ));
                }
                parsed.protocol_version = ver;
            }
            other => {
                return Err(format!("unknown argument: {other}"));
            }
        }
    }
    Ok(parsed)
}

/// 启动就绪后写到 stdout 的唯一一行握手 JSON。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeInfo {
    pub protocol: u32,
    pub host_version: String,
    pub port: u16,
    pub bootstrap_token: String,
    /// DesktopRPC 专用鉴权凭证，仅供 Electron Main 进程建连，严禁下发给任何 Renderer。
    pub rpc_token: String,
    /// 插件静态资源（`/__berth/plugin/<token>/...`）专用只读凭证。
    pub plugin_token: String,
    pub pid: u32,
    /// 宿主实际写日志的目录（取自 `paths::berth_logs_root`）；Electron 只用它，不自行推导。
    pub logs_dir: String,
}

/// 桌面宿主外壳：把 `EventEmitter` 事件分发给本地远程服务，并提供静态资源读取与浏览器投屏桥接。
struct DesktopHostShell {
    listeners: Mutex<HashMap<String, Vec<Deliver>>>,
    static_dir: PathBuf,
    dev_renderer_url: Option<String>,
    desktop_rpc: Arc<DesktopRpcHub>,
}

impl DesktopHostShell {
    fn new(static_dir: PathBuf, desktop_rpc: Arc<DesktopRpcHub>) -> Self {
        let dev_renderer_url = std::env::var("BERTH_RENDERER_URL")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| v.starts_with("http://") || v.starts_with("https://"));
        Self {
            listeners: Mutex::default(),
            static_dir,
            dev_renderer_url,
            desktop_rpc,
        }
    }

    fn emit(&self, event: &str, payload: &serde_json::Value) {
        let listeners = self.listeners.lock().expect("desktop host listeners");
        let Some(delivers) = listeners.get(event) else {
            return;
        };
        let payload = payload.to_string();
        for deliver in delivers {
            deliver(&payload);
        }
    }
}

#[async_trait::async_trait]
impl Shell for DesktopHostShell {
    fn invoke(
        &self,
        cmd: &str,
        body: InvokeBody,
        headers: berth_core::remote::HeaderMap,
    ) -> Pending {
        match cmd {
            // 跨设备请求代理（供远程浏览器经宿主 h2c 隧道转发给其他已连接设备）
            "device_fetch" => Box::pin(async move {
                let data = match body {
                    InvokeBody::Raw(bytes) => bytes,
                    InvokeBody::Json(_) => Vec::new(),
                };
                match berth_core::devices::fetch(&headers, data).await {
                    Ok(bytes) => InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)),
                    Err(err) => {
                        let value = serde_json::to_value(&err)
                            .unwrap_or_else(|_| serde_json::Value::String(err.to_string()));
                        InvokeResponse::Err(InvokeError(value))
                    }
                }
            }),
            // 取消在途的跨设备请求
            "device_fetch_cancel" => {
                if let InvokeBody::Json(value) = body {
                    if let Some(token) = value.get("token").and_then(|v| v.as_str()) {
                        berth_core::devices::fetch_cancel(token.to_owned());
                    }
                }
                Box::pin(async move {
                    InvokeResponse::Ok(InvokeResponseBody::Json("null".to_owned()))
                })
            }
            // 远程内置浏览器控制：经 DesktopRPC 转发到 Electron Main 的 browser-manager
            "browser_action" => {
                let rpc = self.desktop_rpc.clone();
                let params = match body {
                    InvokeBody::Json(value) => value
                        .get("args")
                        .cloned()
                        .unwrap_or(value),
                    InvokeBody::Raw(_) => serde_json::Value::Null,
                };
                Box::pin(async move {
                    match rpc.browser_action(DesktopRpcCaller::Remote, params, None).await {
                        Ok(value) => InvokeResponse::Ok(InvokeResponseBody::Json(
                            value.to_string(),
                        )),
                        Err(err) => InvokeResponse::Err(InvokeError(serde_json::Value::String(
                            err.to_string(),
                        ))),
                    }
                })
            }
            // 远程浏览器端查询更新状态时返回空闲态，避免无意义告警
            "app_update_state" => Box::pin(async move {
                InvokeResponse::Ok(InvokeResponseBody::Json(
                    r#"{"seq":0,"status":"idle"}"#.to_owned(),
                ))
            }),
            // 桌面外观/托盘/系统通知命令仅作用于本地壳，远程端安全忽略不打告警
            "update_appearance_mode"
            | "set_tray_locale"
            | "update_traffic_light_position"
            | "send_notification" => Box::pin(async move {
                InvokeResponse::Ok(InvokeResponseBody::Json("null".to_owned()))
            }),
            _ => {
                let message = format!("{cmd} is not handled by berth-desktop-host");
                Box::pin(async move {
                    InvokeResponse::Err(InvokeError(serde_json::Value::String(message)))
                })
            }
        }
    }

    fn listen(&self, event: &str, deliver: Deliver) {
        self.listeners
            .lock()
            .expect("desktop host listeners")
            .entry(event.to_owned())
            .or_default()
            .push(deliver);
    }

    async fn asset(
        &self,
        path: &str,
        query: &str,
        headers: &berth_core::remote::HeaderMap,
    ) -> Result<(String, Vec<u8>), String> {
        if let Some(ref base) = self.dev_renderer_url {
            return berth_core::remote::assets::from_dev_server(base, path, query, headers).await;
        }
        berth_core::remote::assets::from_dir(&self.static_dir, path).await
    }

    fn headless(&self) -> bool {
        false
    }

    /// 转发 Next dev server 时 chunk 名不带内容哈希，不能按 immutable 永久缓存。
    fn dev(&self) -> bool {
        self.dev_renderer_url.is_some()
    }

    fn start_browser_stream(
        &self,
        tab_id: String,
        url: Option<String>,
        width: f64,
        height: f64,
        dpr: f64,
    ) -> Option<BrowserStreamSession> {
        self.desktop_rpc
            .start_browser_stream(tab_id, url, width, height, dpr)
    }
}

/// 解析前端静态资源目录：显式参数 > `BERTH_STATIC_DIR` > 打包态 `../web` > 可执行文件旁 `out/`。
fn resolve_static_dir(explicit: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = explicit {
        return dir;
    }
    if let Some(dir) = paths::env_var("STATIC_DIR").filter(|dir| !dir.is_empty()) {
        return PathBuf::from(dir);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            // 打包态位于 `<Resources>/bin/berth-desktop-host`，前端静态资源在 `<Resources>/web/`
            if let Some(resources_dir) = exe_dir.parent() {
                let packaged_web = resources_dir.join("web");
                if packaged_web.is_dir() {
                    return packaged_web;
                }
            }
            return exe_dir.join("out");
        }
    }
    PathBuf::from("out")
}

/// 启动后台 OS 线程阻塞读 `stdin`；父进程退出或被 `SIGKILL` 强杀时，管道写端关闭，
/// 该线程会立即收到 EOF（`Ok(0)`）或读错误并触发退出通道。
pub fn spawn_stdin_eof_watcher() -> oneshot::Receiver<()> {
    let (tx, rx) = oneshot::channel();
    std::thread::Builder::new()
        .name("berth-host-stdin-eof".to_owned())
        .spawn(move || {
            let mut stdin = io::stdin().lock();
            let mut buf = [0u8; 64];
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) => break,
                    Ok(_) => continue,
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let _ = tx.send(());
        })
        .expect("spawn stdin eof watcher");
    rx
}

/// 启动本地桌面宿主并运行到收到 `stdin` EOF 或退出信号。
pub fn run(args: HostArgs) -> Result<(), String> {
    if !args.local_desktop {
        return Err("only --local-desktop mode is supported".to_owned());
    }
    if let Some(ref home) = args.berth_home {
        std::env::set_var("BERTH_HOME", home);
    }
    if let Some(ref data) = args.data_dir {
        std::env::set_var("BERTH_DATA_DIR", data);
        // 隔离数据目录启动时，若调用方未显式指定 control socket，则隔离到 data_dir/gui.sock，
        // 避免与同机运行的其他实例或旧 Tauri 壳冲突。
        #[cfg(unix)]
        if std::env::var_os("BERTH_GUI_ENDPOINT").is_none() {
            std::env::set_var("BERTH_GUI_ENDPOINT", data.join("gui.sock"));
        }
    }
    if let Some(ref static_dir) = args.static_dir {
        std::env::set_var("BERTH_STATIC_DIR", static_dir);
    }

    paths::reject_known_legacy_operator_envs()?;

    berth_core::instance::set(match paths::env_var("INSTANCE").as_deref() {
        Some("dev") => BuildInstance::Dev,
        _ => BuildInstance::Release,
    });
    let data_dir =
        paths::resolve_effective_data_dir(&default_data_dir(berth_core::instance::current()));
    std::env::set_var("BERTH_DATA_DIR", &data_dir);

    // 日志只写文件与 stderr，绝不污染 stdout 握手通道；在多线程 runtime 创建前先补全用户登录 Shell 环境。
    let _log = berth_core::logging::init::init_desktop();
    process::ensure_login_shell_env();
    process::ensure_node_in_path();
    process::ensure_user_npm_prefix_in_path();

    #[cfg(unix)]
    let host_lock = {
        // 若同目录只运行着无界面宿主（无桌面 device socket），桌面宿主优先接管（与旧 berth-gui 一致）。
        let device_sock = data_dir.join(berth_core::remote::DEVICE_SOCKET);
        if std::os::unix::net::UnixStream::connect(&device_sock).is_err() {
            berth_core::host_lock::take_over(&data_dir);
        }
        match berth_core::host_lock::hold(&data_dir) {
            Some(lock) => lock,
            None => {
                return Err(format!(
                    "Another Berth host is already serving {}",
                    data_dir.display()
                ));
            }
        }
    };

    let static_dir = resolve_static_dir(args.static_dir);
    let stdin_eof_rx = spawn_stdin_eof_watcher();

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("tokio runtime: {error}"))?;
    berth_core::rt::set_handle(runtime.handle().clone());

    let result = runtime.block_on(async move {
        let (_core, mut handle) = start_local_desktop_core(data_dir, static_dir).await?;
        let handshake = HandshakeInfo {
            protocol: DESKTOP_HOST_PROTOCOL_VERSION,
            host_version: env!("CARGO_PKG_VERSION").to_owned(),
            port: handle.port,
            bootstrap_token: handle.bootstrap_token.clone(),
            rpc_token: handle.rpc_token.clone(),
            plugin_token: handle.plugin_token.clone(),
            pid: std::process::id(),
            logs_dir: paths::berth_logs_root().to_string_lossy().into_owned(),
        };
        let line = serde_json::to_string(&handshake)
            .map_err(|error| format!("serialize handshake: {error}"))?;
        {
            let mut stdout = io::stdout().lock();
            writeln!(stdout, "{line}").map_err(|error| format!("write handshake: {error}"))?;
            stdout
                .flush()
                .map_err(|error| format!("flush handshake: {error}"))?;
        }
        tracing::info!(
            "[berth-desktop-host] ready on 127.0.0.1:{} (pid={})",
            handshake.port,
            handshake.pid
        );

        wait_for_shutdown(stdin_eof_rx).await;
        tracing::info!("[berth-desktop-host] shutting down gracefully (termd left untouched)");
        handle.shutdown();
        Ok::<(), String>(())
    });

    // 显式释放 host_lock；绝不停止或杀死外部 termd 进程。
    #[cfg(unix)]
    drop(host_lock);

    // 不阻塞等待长生命周期后台任务，确保在 ≤1s 内退出。
    runtime.shutdown_background();
    result
}

/// 初始化 `berth-core` 并启动仅绑定 `127.0.0.1:0` 的本地桌面 HTTP/WS 服务。
pub async fn start_local_desktop_core(
    data_dir: PathBuf,
    static_dir: PathBuf,
) -> Result<(Arc<Core>, LocalDesktopHandle), String> {
    if let Err(error) = berth_tool_core::builtin::ensure() {
        tracing::warn!("[berth-desktop-host] cannot write built-in assets: {error}");
    }
    let db = berth_core::db::open(&data_dir, env!("CARGO_PKG_VERSION"))
        .await
        .map_err(|error| format!("database: {error}"))?;
    let terminals = TerminalManager::new();
    let instance = DataInstance::create_if_missing(&data_dir, berth_core::db::database_file_name());
    if let Err(error) = terminals.configure_project_database(
        &instance,
        db.conn.clone(),
        berth_core::control::resolve_gui_endpoint()
            .map(berth_term_ipc::LocalEndpoint::into_path)
            .map_err(|error| error.to_string()),
    ) {
        tracing::warn!("[berth-desktop-host] terminals: {error}");
    }

    let desktop_rpc = Arc::new(DesktopRpcHub::new());
    let shell = Arc::new(DesktopHostShell::new(static_dir, desktop_rpc.clone()));
    let emitter = {
        let shell = shell.clone();
        EventEmitter::host(move |event, payload| shell.emit(event, payload))
    };
    // 若本机已加入守望节点星型组网，启动入站守护（30s 心跳 + 白名单同步 + IrohNodeListener）。
    tokio::spawn(berth_core::devices::keep_mesh_inbound_running(
        data_dir.clone(),
    ));

    let core = Arc::new(Core::new(db, data_dir, emitter, terminals));
    berth_core::services::start(&core);

    // 将 CLI 浏览器控制请求经 DesktopRPC 转发给 Electron Main。
    let rpc_for_browser = desktop_rpc.clone();
    berth_core::control::register_browser_handler(Arc::new(move |params| {
        let rpc = rpc_for_browser.clone();
        Box::pin(async move {
            rpc.browser_action(DesktopRpcCaller::Cli, params, None)
                .await
                .map_err(|error| error.to_string())
        })
    }));

    // 启动 control socket，并将主窗口可见性回调接入 DesktopRPC。
    let rpc_for_window = desktop_rpc.clone();
    berth_core::control::spawn(&core, move || {
        if !rpc_for_window.is_connected() {
            return None;
        }
        let rpc = rpc_for_window.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(handle)
                if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread =>
            {
                tokio::task::block_in_place(|| {
                    handle.block_on(async move {
                        rpc.window_is_visible(DesktopRpcCaller::Cli, Some(1_000))
                            .await
                            .ok()
                    })
                })
            }
            _ => Some(true),
        }
    });

    let handle =
        berth_core::remote::host_local_desktop_with_rpc(core.clone(), shell.clone(), desktop_rpc)
            .await
            .map_err(|error| format!("bind local desktop listener: {error}"))?;

    // 启动远程访问服务（如 *:7420）：未开启远程访问或未设密码时自动静默待机，配置变更时热启/重载。
    tokio::spawn(berth_core::remote::host(core.clone(), shell));

    Ok((core, handle))
}

async fn wait_for_shutdown(stdin_eof_rx: oneshot::Receiver<()>) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                tokio::select! {
                    _ = stdin_eof_rx => {
                        tracing::info!("[berth-desktop-host] stdin EOF received");
                    }
                    _ = tokio::signal::ctrl_c() => {
                        tracing::info!("[berth-desktop-host] SIGINT received");
                    }
                    _ = sigterm.recv() => {
                        tracing::info!("[berth-desktop-host] SIGTERM received");
                    }
                }
            }
            Err(_) => {
                tokio::select! {
                    _ = stdin_eof_rx => {}
                    _ = tokio::signal::ctrl_c() => {}
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        tokio::select! {
            _ = stdin_eof_rx => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_args_supports_local_desktop_flags() {
        let args = parse_args([
            "berth-desktop-host",
            "--local-desktop",
            "--data-dir",
            "/tmp/data",
            "--berth-home",
            "/tmp/home",
            "--static-dir",
            "/tmp/out",
            "--protocol-version",
            "1",
        ])
        .expect("parse args");
        assert!(args.local_desktop);
        assert_eq!(args.data_dir, Some(PathBuf::from("/tmp/data")));
        assert_eq!(args.berth_home, Some(PathBuf::from("/tmp/home")));
        assert_eq!(args.static_dir, Some(PathBuf::from("/tmp/out")));
        assert_eq!(args.protocol_version, 1);
    }

    #[test]
    fn parse_args_rejects_unsupported_protocol_version() {
        let err = parse_args(["berth-desktop-host", "--protocol-version", "99"])
            .expect_err("should reject protocol 99");
        assert!(err.contains("unsupported protocol version"));
    }

    #[tokio::test]
    async fn desktop_host_shell_handles_all_migrated_shell_commands() {
        let shell = DesktopHostShell::new(PathBuf::from("out"), Arc::new(DesktopRpcHub::new()));
        let empty_headers = berth_core::remote::HeaderMap::new();

        // app_update_state 返回标准 idle 状态
        let resp = shell
            .invoke("app_update_state", InvokeBody::Json(serde_json::json!({})), empty_headers.clone())
            .await;
        match resp {
            InvokeResponse::Ok(InvokeResponseBody::Json(json)) => {
                assert!(json.contains(r#""status":"idle""#));
            }
            _ => panic!("expected Ok json for app_update_state"),
        }

        // device_fetch 走 berth_core::devices::fetch（缺 header 返回结构化错误，不再是 not handled）
        let resp = shell
            .invoke("device_fetch", InvokeBody::Raw(Vec::new()), empty_headers.clone())
            .await;
        match resp {
            InvokeResponse::Err(InvokeError(val)) => {
                assert!(!val.to_string().contains("not handled by berth-desktop-host"));
            }
            _ => panic!("expected structured error for missing device header"),
        }

        // device_fetch_cancel & 桌面安全 no-op 均返回 Ok(null)
        for cmd in [
            "device_fetch_cancel",
            "update_appearance_mode",
            "set_tray_locale",
            "update_traffic_light_position",
            "send_notification",
        ] {
            let resp = shell
                .invoke(cmd, InvokeBody::Json(serde_json::json!({})), empty_headers.clone())
                .await;
            assert!(
                matches!(resp, InvokeResponse::Ok(InvokeResponseBody::Json(ref s)) if s == "null"),
                "expected Ok(null) for {cmd}"
            );
        }

        // browser_action 经 DesktopRpcHub 分发（未连接时返回 RPC 错误，不再是 not handled）
        let resp = shell
            .invoke(
                "browser_action",
                InvokeBody::Json(serde_json::json!({ "args": { "action": "list_tabs" } })),
                empty_headers,
            )
            .await;
        match resp {
            InvokeResponse::Err(InvokeError(val)) => {
                assert!(!val.to_string().contains("not handled by berth-desktop-host"));
            }
            _ => panic!("expected rpc error when disconnected"),
        }
    }
}
