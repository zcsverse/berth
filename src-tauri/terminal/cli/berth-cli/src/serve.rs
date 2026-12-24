//! `berth serve`：无头宿主 = `berth-core` + 远程访问服务，不链接任何图形栈。
//!
//! 浏览器经远程访问（HTTPS，设置里的地址、密码与证书）或另一台 Berth 经设备 socket
//! （`<数据目录>/remote.sock`，`ssh -L` 转发）使用本机项目。命令只认核心路由表；桌面专属命令
//! （窗口、托盘、剪贴板、对话框、更新…）明确报不支持。
//!
//! 环境变量：`BERTH_DATA_DIR`（默认与正式版桌面同一数据目录，GUI 在运行时不启动）、`BERTH_INSTANCE`（`dev`）、
//! `BERTH_HOME`、`BERTH_STATIC_DIR`（前端静态导出目录，默认可执行文件旁的 `out/`）、`BERTH_LOG`（日志级别）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use berth_core::event_bridge::EventEmitter;
use berth_core::platform::{paths, process};
use berth_core::remote::{InvokeBody, InvokeError, InvokeResponse, Pending, Shell};
use berth_core::terminal::manager::TerminalManager;
use berth_core::Core;
use berth_project_core::instance::{default_data_dir, BuildInstance, DataInstance};

use crate::CliError;

#[cfg(feature = "embed-frontend")]
mod embedded_frontend {
    include!(concat!(env!("OUT_DIR"), "/embedded_frontend.rs"));
}

type Deliver = Box<dyn Fn(&str) + Send + Sync>;

/// 前端静态资源来源：优先级为 显式 `BERTH_STATIC_DIR` > 编译期内嵌前端 > 可执行文件旁 `out/`。
enum StaticSource {
    /// 显式 `BERTH_STATIC_DIR` 或可执行文件旁 `out/` 目录。
    Dir(PathBuf),
    /// 编译期内嵌前端（`--features embed-frontend`）。
    #[cfg(feature = "embed-frontend")]
    Embedded(usize),
}

impl StaticSource {
    fn resolve() -> Self {
        if let Some(dir) = paths::env_var("STATIC_DIR").filter(|dir| !dir.is_empty()) {
            return Self::Dir(PathBuf::from(dir));
        }
        #[cfg(feature = "embed-frontend")]
        if embedded_frontend::EMBEDDED_FILES_COUNT > 0 {
            return Self::Embedded(embedded_frontend::EMBEDDED_FILES_COUNT);
        }
        let sibling = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.join("out")))
            .unwrap_or_else(|| PathBuf::from("out"));
        Self::Dir(sibling)
    }

    fn describe(&self) -> String {
        match self {
            Self::Dir(dir) => dir.display().to_string(),
            #[cfg(feature = "embed-frontend")]
            Self::Embedded(count) => format!("embedded ({count} files)"),
        }
    }
}

/// 无头宿主的外壳：事件在进程内分发给远程服务，前端资源按 [`StaticSource`] 解析。
struct HeadlessShell {
    listeners: Mutex<HashMap<String, Vec<Deliver>>>,
    static_source: StaticSource,
}

impl HeadlessShell {
    fn emit(&self, event: &str, payload: &serde_json::Value) {
        let listeners = self.listeners.lock().expect("host listeners");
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
impl Shell for HeadlessShell {
    fn invoke(
        &self,
        cmd: &str,
        _body: InvokeBody,
        _headers: berth_core::remote::HeaderMap,
    ) -> Pending {
        if let Some(resp) = berth_core::remote::remote_desktop_noop(cmd) {
            return Box::pin(async move { resp });
        }
        let message = format!("{cmd} is not available on a headless Berth host");
        Box::pin(async move {
            InvokeResponse::Err(InvokeError(serde_json::Value::String(message)))
        })
    }

    fn listen(&self, event: &str, deliver: Deliver) {
        self.listeners
            .lock()
            .expect("host listeners")
            .entry(event.to_owned())
            .or_default()
            .push(deliver);
    }

    async fn asset(
        &self,
        path: &str,
        _query: &str,
        _headers: &berth_core::remote::HeaderMap,
    ) -> Result<(String, Vec<u8>), String> {
        match &self.static_source {
            StaticSource::Dir(dir) => berth_core::remote::assets::from_dir(dir, path).await,
            #[cfg(feature = "embed-frontend")]
            StaticSource::Embedded(_) => {
                berth_core::remote::assets::from_embedded(embedded_frontend::lookup, path)
            }
        }
    }

    fn headless(&self) -> bool {
        true
    }
}

/// git 凭证助手（askpass 脚本以 --credential-helper 参数调用）：stdout 是协议通道。
pub(crate) fn run_credential_helper() -> ExitCode {
    let _log = berth_core::logging::init::init_stderr_only();
    berth_core::git::credential::run_credential_helper();
    ExitCode::SUCCESS
}

/// 从用户 login shell 导入基础环境（如 `PATH`、`NVM_DIR`、`CARGO_HOME`、`GOPATH`、`LANG`），
/// 复用 `berth-core` 统一实现，确保无头服务与桌面宿主行为一致。
pub(crate) fn import_login_shell_env() {
    process::ensure_login_shell_env();
}

/// 启动无头宿主并阻塞至收到退出信号。
pub(crate) fn run() -> Result<(), CliError> {
    if let Err(error) = paths::reject_known_legacy_operator_envs() {
        return Err(CliError::user(error));
    }
    berth_term_os::launch_env::leave_pane();
    import_login_shell_env();
    process::ensure_node_in_path();
    process::ensure_user_npm_prefix_in_path();

    // 默认服务正式实例；`BERTH_INSTANCE=dev` 时与 debug 桌面共用 dev 实例（`~/.berth-dev`）。
    berth_core::instance::set(match paths::env_var("INSTANCE").as_deref() {
        Some("dev") => BuildInstance::Dev,
        _ => BuildInstance::Release,
    });
    let data_dir =
        paths::resolve_effective_data_dir(&default_data_dir(berth_core::instance::current()));
    // 子进程（凭证助手、终端里的 berth）按它找数据；此时还没有其他线程。
    std::env::set_var("BERTH_DATA_DIR", &data_dir);
    // 日志写数据目录下 logs/（与桌面同一套：滚动文件 + 设置页的实时日志）。
    let _log = berth_core::logging::init::init_desktop();
    #[cfg(unix)]
    let _lock = match berth_core::host_lock::hold(&data_dir) {
        Some(lock) => lock,
        None => {
            return Err(CliError::user(format!(
                "Another Berth host (desktop GUI or `berth serve`) is already serving {}.\n\
                 Stop the existing host first (`berth service stop` or quit Berth desktop) and retry.",
                data_dir.display()
            )));
        }
    };

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| CliError::user(format!("tokio runtime: {error}")))?;
    berth_core::rt::set_handle(runtime.handle().clone());
    runtime.block_on(serve(data_dir));
    Ok(())
}

async fn serve(data_dir: PathBuf) {
    // 内置专家「Berth 助手」：与桌面同样缺失补上、未改过的随版本更新。
    if let Err(error) = berth_tool_core::builtin::ensure() {
        tracing::warn!("[builtin] cannot write built-in assets: {error}");
    }
    let db = match berth_core::db::open(&data_dir, env!("CARGO_PKG_VERSION")).await {
        Ok(db) => db,
        Err(error) => {
            tracing::error!("[berth-serve] database: {error}");
            std::process::exit(1);
        }
    };
    let terminals = TerminalManager::new();
    let instance = DataInstance::create_if_missing(&data_dir, berth_core::db::database_file_name());
    if let Err(error) = terminals.configure_project_database(
        &instance,
        db.conn.clone(),
        berth_core::control::resolve_gui_endpoint()
            .map(berth_term_ipc::LocalEndpoint::into_path)
            .map_err(|error| error.to_string()),
    ) {
        tracing::warn!("[berth-serve] terminals: {error}");
    }

    let shell = Arc::new(HeadlessShell {
        listeners: Mutex::default(),
        static_source: StaticSource::resolve(),
    });
    let emitter = {
        let shell = shell.clone();
        EventEmitter::host(move |event, payload| shell.emit(event, payload))
    };
    let core = Arc::new(Core::new(db, data_dir.clone(), emitter, terminals));
    berth_core::services::start(&core);
    // 已入网时 mesh 身份归宿主：与桌面同样拉起入站守护。
    tokio::spawn(berth_core::devices::keep_mesh_inbound_running(data_dir.clone()));
    // 常驻无头守护持续采集周期流量与 24h TCPing 历史，与 `berth node` 共享数据目录。
    let probe_runtime = Arc::new(berth_node::probe::ProbeRuntime::in_dir(data_dir.clone()));
    probe_runtime.start_background();
    // 无头宿主同样提供 control.sock，让 `berth open` 等 CLI 控制命令
    // 经 EventEmitter → SSE 推送到在线的远程浏览器页面。
    let control_core = core.clone();
    berth_core::control::spawn(&core, move || {
        berth_core::remote::has_connected_client(&control_core).then_some(true)
    });
    match &shell.static_source {
        StaticSource::Dir(dir) => {
            if !dir.is_dir() || !dir.join("index.html").is_file() {
                tracing::warn!(
                    "[berth-serve] static dir {} is missing or has no index.html; \
                     browser access will return 404 — set BERTH_STATIC_DIR to the matching frontend out/ directory",
                    dir.display()
                );
            }
        }
        #[cfg(feature = "embed-frontend")]
        StaticSource::Embedded(count) => {
            tracing::info!(
                "[berth-serve] serving embedded frontend assets ({count} files)"
            );
        }
    }
    #[cfg(not(feature = "os-keyring"))]
    tracing::info!(
        "[berth-serve] os-keyring feature disabled; secrets stored in local 0600 files under {}",
        data_dir.display()
    );
    tracing::info!(
        "[berth-serve] data {} · static {} · {} core commands",
        data_dir.display(),
        shell.static_source.describe(),
        berth_core::router::names().count()
    );
    berth_core::remote::host(core, shell).await;

    wait_for_shutdown().await;
    tracing::info!("[berth-serve] stopping");
    probe_runtime.flush_history_now();
    #[cfg(unix)]
    {
        let _ = std::fs::remove_file(data_dir.join(berth_core::remote::DEVICE_SOCKET));
    }
}

/// 等待 SIGINT 或（Unix 下的）SIGTERM，收到任一信号后优雅退出并释放单宿主锁。
async fn wait_for_shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {
                        tracing::info!("[berth-serve] received SIGINT");
                    }
                    _ = sigterm.recv() => {
                        tracing::info!("[berth-serve] received SIGTERM");
                    }
                }
            }
            Err(error) => {
                tracing::warn!("[berth-serve] failed to install SIGTERM handler: {error}");
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berth_core::remote::InvokeResponseBody;

    #[tokio::test]
    async fn headless_shell_matches_desktop_remote_behavior_for_desktop_only_commands() {
        let shell = HeadlessShell {
            listeners: Mutex::default(),
            static_source: StaticSource::Dir(PathBuf::from("out")),
        };
        let empty_headers = berth_core::remote::HeaderMap::new();

        // app_update_state 返回空闲态，与桌面宿主远程访问保持一致
        let resp = shell
            .invoke(
                "app_update_state",
                InvokeBody::Json(serde_json::json!({})),
                empty_headers.clone(),
            )
            .await;
        match resp {
            InvokeResponse::Ok(InvokeResponseBody::Json(json)) => {
                assert!(json.contains(r#""status":"idle""#));
            }
            _ => panic!("expected Ok json for app_update_state"),
        }

        // 外观/托盘/系统通知命令安全忽略返回 Ok(null)
        for cmd in [
            "update_appearance_mode",
            "set_tray_locale",
            "update_traffic_light_position",
            "send_notification",
        ] {
            let resp = shell
                .invoke(
                    cmd,
                    InvokeBody::Json(serde_json::json!({})),
                    empty_headers.clone(),
                )
                .await;
            assert!(
                matches!(resp, InvokeResponse::Ok(InvokeResponseBody::Json(ref s)) if s == "null"),
                "expected Ok(null) for {cmd}"
            );
        }

        // 内置浏览器控制属于纯桌面能力，无头宿主明确报不支持
        let resp = shell
            .invoke(
                "browser_action",
                InvokeBody::Json(serde_json::json!({})),
                empty_headers,
            )
            .await;
        match resp {
            InvokeResponse::Err(InvokeError(val)) => {
                assert!(val.to_string().contains("not available on a headless Berth host"));
            }
            _ => panic!("expected Err for browser_action on headless host"),
        }
    }

    #[test]
    fn headless_core_router_exposes_cross_device_and_workspace_commands() {
        // 核实无头宿主共享的 berth_core::router 已覆盖跨设备转发与 Project/Tools/Provider/Agent 启动接口
        for cmd in [
            "device_fetch",
            "device_fetch_cancel",
            "list_all_folder_details",
            "list_open_folder_details",
            "open_folder_in_workspace",
            "tool_assets",
            "list_model_providers",
            "launchbar",
            "terminal_create",
        ] {
            assert!(
                berth_core::router::find(cmd).is_some(),
                "headless host missing core route `{cmd}`"
            );
        }
    }
}
