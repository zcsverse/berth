//! 宿主侧透明远程工作环境（Remote Env）运行时。
//!
//! 职责：
//! 1. 进程级懒初始化 [`RemoteEnvRuntime`]：首次初始化时清理上次异常崩溃残留的孤儿挂载点，
//!    启动本机回环执行代理 [`LocalExecServer`]（监听 `127.0.0.1:0` + 随机令牌）与跨终端共享的
//!    [`MountLeaseManager`]；
//! 2. 为终端启动执行远端目录预检、获取或复用虚拟挂载租约、注册远端命令执行启动器、生成会话级
//!    `PATH` shim 目录（[`ShimDir`]），并返回 [`AcquiredRemoteEnv`]；
//! 3. 维护 `terminal_id -> TerminalRemoteEnvBinding` 活跃绑定表，在终端关闭、终止、启动失败回滚或
//!    宿主退出时释放租约并清理临时 shim 目录。

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use berth_node::api::{RemoteExecSpec, VfsEntryKind};
use berth_node::exec_frame::ExecFrame;
use berth_remote_env::exec::shim::ShimDir;
use berth_remote_env::exec::{
    ExecSession, LocalExecServer, ManagedLeaseResolver, RemoteExecClient, RemoteExecLauncher,
    RemoteExecStream,
};
use berth_remote_env::mount::{cleanup_orphan_mounts, MountLeaseManager};
use berth_remote_env::path_map::OsKind;
use berth_remote_env::vfs::client::NodeVfsBackend;
use berth_remote_env::vfs::{VfsBackend, VfsEngine};
use berth_remote_env::RemoteEnvError;
use serde::Serialize;
use tokio::sync::mpsc::unbounded_channel;
use tokio::sync::OnceCell;

use crate::commands::terminal::RemoteEnvTarget;
use crate::db::AppDatabase;
use crate::event_bridge::EventEmitter;
use crate::platform::paths;

use super::Node;

/// 传给 `berth tools launch` 的一次性远程工作环境上下文参数名。
pub const REMOTE_ENV_LAUNCH_ARG: &str = "--berth-remote-env";

/// 进程级懒初始化的远程工作环境运行时。
static RUNTIME: OnceCell<Arc<RemoteEnvRuntime>> = OnceCell::const_new();

/// 单个终端的远程工作环境活跃绑定。
///
/// - **派生来源**：终端启动前调用 [`acquire_for_terminal`] 写入；
/// - **失效方**：终端关闭/终止/创建失败回滚时调用 [`release_for_terminal`] 或宿主退出调用
///   [`shutdown_all`] 移除并释放租约、清理 shim 目录。
struct TerminalRemoteEnvBinding {
    lease_id: String,
    shim_dir: ShimDir,
}

/// 宿主进程级透明远程工作环境运行时。
struct RemoteEnvRuntime {
    leases: Arc<MountLeaseManager>,
    resolver: Arc<ManagedLeaseResolver>,
    exec_server: LocalExecServer,
    /// `terminal_id -> TerminalRemoteEnvBinding` 活跃绑定表。
    ///
    /// - **派生来源**：[`acquire_for_terminal`] 在挂载与 shim 准备就绪后登记；
    /// - **失效方**：[`release_for_terminal`] 或 [`shutdown_all`] 移除并触发资源回收。
    bindings: Mutex<HashMap<String, TerminalRemoteEnvBinding>>,
}

/// 终端成功获取远程工作环境后的只读描述（用于切换 cwd、注入子进程环境与生成插件上下文）。
#[derive(Debug, Clone)]
pub struct AcquiredRemoteEnv {
    pub mount_path: PathBuf,
    pub exec_shim_dir: PathBuf,
    pub remote_shell_bin: PathBuf,
    pub ipc_addr: String,
    pub ipc_token: String,
    pub lease_id: String,
    pub device_id: i32,
    pub device_name: String,
    pub remote_cwd: String,
    pub target_os: String,
    pub target_arch: String,
    pub target_shell: String,
}

/// 写入一次性 0600 JSON 文件供 `berth tools launch --berth-remote-env <path>` 消费的载荷（匹配 `LaunchContext.remoteEnv`）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LaunchRemoteEnvPayload<'a> {
    device_id: i32,
    device_name: &'a str,
    remote_cwd: &'a str,
    mount_path: String,
    exec_shim_dir: String,
    remote_shell_bin: String,
    target_os: &'a str,
    target_arch: &'a str,
    target_shell: &'a str,
}

/// 将 `Node` 适配为 [`RemoteExecLauncher`]，复用节点唯一连接发起 `ExecOpen`。
struct NodeExecLauncher {
    node: Arc<Node>,
    exec_client: RemoteExecClient,
}

impl NodeExecLauncher {
    fn new(node: Arc<Node>) -> Self {
        // 缓存失效由 LocalExecServer 在冲刷完 stdout/stderr 后统一触发，此处不重复绑定 vfs。
        let exec_client = RemoteExecClient::new(node.data.clone(), None);
        Self { node, exec_client }
    }
}

/// 包装 [`ExecSession`]，在流关闭或释放时自动从 [`Node`] 注销 push 路由，防止泄漏。
struct NodeExecStream {
    inner: ExecSession,
    node: Arc<Node>,
    stream_id: u64,
}

impl Drop for NodeExecStream {
    fn drop(&mut self) {
        self.node.unregister_push_sink(self.stream_id);
    }
}

#[async_trait]
impl RemoteExecStream for NodeExecStream {
    async fn send_frame(&mut self, frame: &ExecFrame) -> Result<(), RemoteEnvError> {
        self.inner.send_frame(frame).await
    }

    async fn next_frame(&mut self) -> Result<Option<ExecFrame>, RemoteEnvError> {
        self.inner.next_frame().await
    }

    async fn close(&mut self) -> Result<(), RemoteEnvError> {
        let res = self.inner.close().await;
        self.node.unregister_push_sink(self.stream_id);
        res
    }
}

#[async_trait]
impl RemoteExecLauncher for NodeExecLauncher {
    async fn launch(
        &self,
        spec: RemoteExecSpec,
    ) -> Result<Box<dyn RemoteExecStream>, RemoteEnvError> {
        let stream_id = self.exec_client.allocate_stream_id();
        let (push_tx, push_rx) = unbounded_channel();
        self.node.register_push_sink(stream_id, push_tx);
        match self
            .exec_client
            .open_with_stream(stream_id, spec, push_rx)
            .await
        {
            Ok(session) => Ok(Box::new(NodeExecStream {
                inner: session,
                node: self.node.clone(),
                stream_id,
            })),
            Err(err) => {
                self.node.unregister_push_sink(stream_id);
                Err(err)
            }
        }
    }
}

/// 获取或懒初始化进程级 [`RemoteEnvRuntime`]。
async fn get_runtime() -> Result<Arc<RemoteEnvRuntime>, String> {
    RUNTIME
        .get_or_try_init(|| async {
            let mounts_dir = paths::remote_mounts_dir();
            let cleaned = cleanup_orphan_mounts(&mounts_dir);
            if !cleaned.is_empty() {
                tracing::info!(
                    count = cleaned.len(),
                    root = %mounts_dir.display(),
                    "已清理上次异常退出遗留的远程环境孤儿挂载点"
                );
            }
            let leases = Arc::new(MountLeaseManager::new(&mounts_dir));
            let resolver = Arc::new(ManagedLeaseResolver::new(leases.clone()));
            let exec_server = LocalExecServer::bind(resolver.clone())
                .await
                .map_err(|err| format!("failed to start local remote-exec server: {err}"))?;
            Ok(Arc::new(RemoteEnvRuntime {
                leases,
                resolver,
                exec_server,
                bindings: Mutex::new(HashMap::new()),
            }))
        })
        .await
        .cloned()
}

/// 为即将启动的终端获取远程工作环境（预检远端目录、挂载租约、注册执行器并生成 shim 目录）。
pub async fn acquire_for_terminal(
    db: &AppDatabase,
    emitter: &EventEmitter,
    mount_root: &Path,
    terminal_id: &str,
    target: &RemoteEnvTarget,
) -> Result<AcquiredRemoteEnv, String> {
    let remote_cwd = target.remote_cwd.trim();
    if remote_cwd.is_empty() {
        return Err("remoteCwd is required".to_owned());
    }

    let runtime = get_runtime().await?;
    let resolved =
        super::resolve_remote_device(db, emitter, mount_root, target.device_id).await?;
    let (remote_os, target_os, target_shell) = normalize_target_os(&resolved.target_os);

    // 预检远端目录：确认目录存在且远端节点支持 VFS 协议。
    let backend = Arc::new(NodeVfsBackend::new(resolved.node.data.clone()));
    let stat = backend
        .stat(remote_cwd)
        .await
        .map_err(map_remote_env_error)?;
    if stat.kind != VfsEntryKind::Dir {
        return Err(format!("remote cwd is not a directory: {remote_cwd}"));
    }

    let vfs = Arc::new(VfsEngine::new(remote_cwd, backend));
    let lease = runtime
        .leases
        .acquire(target.device_id, remote_cwd, remote_os, vfs)
        .await
        .map_err(map_remote_env_error)?;

    runtime.resolver.register_launcher(
        &lease.lease_id,
        Arc::new(NodeExecLauncher::new(resolved.node.clone())),
    );

    let berth_bin = resolve_berth_cli_bin().ok_or_else(|| {
        runtime.leases.release(&lease.lease_id);
        "berth-cli is missing next to Berth; reinstall Berth".to_owned()
    })?;
    let shim_root = paths::remote_shims_dir().join(terminal_id);
    let shim_dir = match ShimDir::create(&shim_root, &berth_bin) {
        Ok(dir) => dir,
        Err(err) => {
            runtime.leases.release(&lease.lease_id);
            return Err(format!("failed to create remote shim dir: {err}"));
        }
    };

    let acquired = AcquiredRemoteEnv {
        mount_path: lease.spec.local_mount_path.clone(),
        exec_shim_dir: shim_dir.path().to_path_buf(),
        remote_shell_bin: shim_dir.remote_shell_bin(),
        ipc_addr: runtime.exec_server.addr_string(),
        ipc_token: runtime.exec_server.token().to_owned(),
        lease_id: lease.lease_id.clone(),
        device_id: resolved.device_id,
        device_name: resolved.device_name,
        remote_cwd: remote_cwd.to_owned(),
        target_os: target_os.to_owned(),
        target_arch: resolved.target_arch,
        target_shell: target_shell.to_owned(),
    };

    // 若同 terminal_id 存在旧绑定，先释放旧租约再写入新绑定。
    let previous = runtime.bindings.lock().expect("remote env bindings lock").insert(
        terminal_id.to_owned(),
        TerminalRemoteEnvBinding {
            lease_id: lease.lease_id,
            shim_dir,
        },
    );
    if let Some(mut old) = previous {
        runtime.leases.release(&old.lease_id);
        let _ = old.shim_dir.cleanup();
    }

    Ok(acquired)
}

/// 释放指定终端持有的远程工作环境租约并清理其临时 `ShimDir`。
pub fn release_for_terminal(terminal_id: &str) {
    let Some(runtime) = RUNTIME.get() else {
        return;
    };
    let binding = runtime
        .bindings
        .lock()
        .expect("remote env bindings lock")
        .remove(terminal_id);
    if let Some(mut binding) = binding {
        runtime.leases.release(&binding.lease_id);
        let _ = binding.shim_dir.cleanup();
    }
}

/// 宿主退出时释放全部远程工作环境绑定并立即卸载全部虚拟挂载。
pub async fn shutdown_all() {
    let Some(runtime) = RUNTIME.get() else {
        return;
    };
    let drained: Vec<TerminalRemoteEnvBinding> = {
        let mut bindings = runtime.bindings.lock().expect("remote env bindings lock");
        bindings.drain().map(|(_, binding)| binding).collect()
    };
    for mut binding in drained {
        let _ = binding.shim_dir.cleanup();
    }
    runtime.leases.shutdown_all().await;
}

/// 将远程工作环境上下文写入 0600 一次性临时 JSON 文件，返回 `["--berth-remote-env", <path>]`。
///
/// 由 `berth tools launch` 读完即删；启动异常未消费的过期文件在下次写入时按时间清理。
pub fn write_launch_context_file(acquired: &AcquiredRemoteEnv) -> Result<Vec<String>, String> {
    let dir = paths::remote_shims_dir().join("launch-ctx");
    let fail = |err: std::io::Error| format!("cannot write remote env launch context: {err}");
    std::fs::create_dir_all(&dir).map_err(fail)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(fail)?;
    }
    sweep_stale_files(&dir, Duration::from_secs(600));

    let payload = LaunchRemoteEnvPayload {
        device_id: acquired.device_id,
        device_name: &acquired.device_name,
        remote_cwd: &acquired.remote_cwd,
        mount_path: acquired.mount_path.to_string_lossy().into_owned(),
        exec_shim_dir: acquired.exec_shim_dir.to_string_lossy().into_owned(),
        remote_shell_bin: acquired.remote_shell_bin.to_string_lossy().into_owned(),
        target_os: &acquired.target_os,
        target_arch: &acquired.target_arch,
        target_shell: &acquired.target_shell,
    };
    let body = serde_json::to_vec(&payload).map_err(|err| err.to_string())?;
    let path = dir.join(format!("{}.json", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&path)
        .and_then(|mut file| file.write_all(&body))
        .map_err(fail)?;

    Ok(vec![
        REMOTE_ENV_LAUNCH_ARG.to_owned(),
        path.to_string_lossy().into_owned(),
    ])
}

/// 将 `exec_shim_dir` 拼接到当前 `PATH` 最前面（Linux/macOS 用 `:`，Windows 用 `;`）。
pub fn prepend_shim_to_path(shim_dir: &Path, base_path: Option<&str>) -> String {
    let shim = shim_dir.to_string_lossy();
    let sep = if cfg!(windows) { ';' } else { ':' };
    let existing = base_path
        .map(str::to_owned)
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    if existing.is_empty() {
        shim.into_owned()
    } else {
        format!("{shim}{sep}{existing}")
    }
}

fn resolve_berth_cli_bin() -> Option<PathBuf> {
    crate::terminal::manager::runtime::resolve_cli_binary()
        .or_else(|| std::env::current_exe().ok())
}

fn normalize_target_os(raw: &str) -> (OsKind, &'static str, &'static str) {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.contains("win") {
        (OsKind::Windows, "windows", "powershell")
    } else if lower.contains("mac") || lower.contains("darwin") {
        (OsKind::Macos, "macos", "bash")
    } else {
        (OsKind::Linux, "linux", "bash")
    }
}

fn map_remote_env_error(err: RemoteEnvError) -> String {
    match err {
        RemoteEnvError::Unsupported(_) => "device.berthOutdated".to_owned(),
        RemoteEnvError::WinFspMissing => "remoteEnv.winfspMissing".to_owned(),
        other => other.to_string(),
    }
}

fn sweep_stale_files(dir: &Path, max_age: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > max_age);
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}
