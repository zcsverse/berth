//! `berth node stdio|serve`：让另一台设备上的 Berth 经 ssh 操作本机。
//!
//! - `stdio`：对方执行 `ssh <本机> berth node stdio`，这里只做中继：stdin/stdout ↔ 本机常驻的 `serve`
//!   （不在就拉起）。ssh 断了只是中继退出。
//! - `serve`：每个数据实例一个，常驻。按会话 id 保留 [`Session`]：字节流断了，会话、终端订阅与排队的
//!   回复都还在，对方换一条连接重新握手就从确认点续上。没有连接的会话 [`LINGER`] 后清理，
//!   没有会话 [`LINGER`] 后退出。
//!
//! 请求直接调与 `berth project / terminal / session / task / knowledge` 相同的领域代码，不经 GUI、
//! 不起 `berth` 子进程。终端输入、尺寸、接入按发出顺序在每会话一个的工作者里执行，其余请求并发。

mod exec;
mod vfs;
mod views;

use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use berth_node::api::{ApiError, RemoteExecSpec, Request};
use berth_node::server::{files, Answer, BoxFuture, Duplex, Handler, Hub};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::time::Instant;

use crate::{CliError, EXIT_DAEMON_UNAVAILABLE, EXIT_TARGET_NOT_FOUND, EXIT_USER_ERROR};

/// 没有连接的会话保留多久；没有会话的服务保留多久。
const LINGER: Duration = Duration::from_secs(600);

/// 请求处理的共用环境。
pub(crate) struct Ctx {
    /// 实例数据目录（用于审计日志等落盘路径）。
    data_dir: PathBuf,
    /// 节点探针运行时（周期流量累计 + 异步 TCPing 环形探测）。
    probe: Arc<berth_node::probe::ProbeRuntime>,
}

impl Ctx {
    /// 按数据目录初始化节点环境，流量账本落盘于 `<data_dir>/probe-traffic.json`。
    pub(crate) fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            probe: Arc::new(berth_node::probe::ProbeRuntime::new(
                data_dir.join("probe-traffic.json"),
            )),
        }
    }
}

impl Handler for Ctx {
    fn handle(&self, request: Request, body: Vec<u8>) -> BoxFuture<Answer> {
        Box::pin(handle(self.probe.clone(), request, body))
    }

    fn connect_host(&self) -> BoxFuture<Option<Box<dyn Duplex>>> {
        Box::pin(async {
            let conn = connect_host(&data_dir().join("remote.sock")).await?;
            Some(Box::new(conn) as Box<dyn Duplex>)
        })
    }

    fn open_exec(&self, spec: RemoteExecSpec) -> BoxFuture<Result<Box<dyn Duplex>, ApiError>> {
        Box::pin(exec::open_exec(self.data_dir.clone(), spec))
    }
}

/// 文件访问范围：对方库里全部项目的根目录。
async fn scope() -> Result<files::Scope, ApiError> {
    let roots: Vec<PathBuf> = views::catalog()
        .await?
        .into_iter()
        .map(|entry| PathBuf::from(entry.path))
        .collect();
    Ok(files::Scope::new(roots))
}

/// 拉起无头宿主后仍连不上，这段时间内不再拉起、不再空等。
const HOST_LAUNCH_BACKOFF: Duration = Duration::from_secs(60);
/// 上次拉起宿主失败的时刻。
static HOST_LAUNCH_FAILED: std::sync::Mutex<Option<std::time::Instant>> =
    std::sync::Mutex::new(None);

/// 连设备 socket；宿主没在运行而这里能起无头宿主（无显示器）时直接拉起 `berth serve`，等它监听。
/// 拉起失败后 [`HOST_LAUNCH_BACKOFF`] 内只试连一次：对方页面每几秒探测一次，不能每次都起进程、空等 5 秒。
async fn connect_host(socket: &Path) -> Option<UnixStream> {
    if let Ok(conn) = UnixStream::connect(socket).await {
        return Some(conn);
    }
    if !crate::gui_launch::can_launch_host() {
        return None;
    }
    let failed = *HOST_LAUNCH_FAILED.lock().expect("host launch lock");
    if failed.is_some_and(|at| at.elapsed() < HOST_LAUNCH_BACKOFF) {
        return None;
    }
    // 两条线同时到时各拉一次，多出的那个无头宿主拿不到锁会自行退出。
    let _ = tokio::task::spawn_blocking(crate::gui_launch::spawn_headless_host).await;
    for _ in 0..50 {
        if let Ok(conn) = UnixStream::connect(socket).await {
            return Some(conn);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    *HOST_LAUNCH_FAILED.lock().expect("host launch lock") = Some(std::time::Instant::now());
    None
}

fn api_error(error: CliError) -> ApiError {
    let kind = match error.exit_code {
        EXIT_TARGET_NOT_FOUND => "not_found",
        EXIT_USER_ERROR => "invalid",
        EXIT_DAEMON_UNAVAILABLE | crate::EXIT_GUI_UNAVAILABLE | crate::EXIT_INCOMPATIBLE => {
            "unavailable"
        }
        crate::EXIT_OPERATION_TIMEOUT => "timeout",
        crate::EXIT_REJECTED => "forbidden",
        _ => "internal",
    };
    ApiError::new(kind, error.message)
}

fn internal(error: impl ToString) -> ApiError {
    ApiError::new("internal", error.to_string())
}

/// 节点服务的 socket：按数据目录区分实例（正式版与 dev 各一个）。
fn socket_path() -> io::Result<PathBuf> {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join(format!("berth-node-{}", rustix::process::getuid().as_raw()));
    std::fs::create_dir_all(&dir)?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    }
    let data = data_dir();
    let digest = Sha256::digest(data.as_os_str().as_encoded_bytes());
    let name: String = digest[..6].iter().map(|b| format!("{b:02x}")).collect();
    Ok(dir.join(format!("{name}.sock")))
}

/// 本实例的数据目录（与 GUI 同一解析）。
pub(crate) fn data_dir() -> PathBuf {
    std::env::var_os("BERTH_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            berth_project_core::instance::default_data_dir(crate::project::build_instance())
        })
}

fn runtime() -> Result<tokio::runtime::Runtime, CliError> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(CliError::from_runtime)
}

// ─── stdio：中继 ──────────────────────────────────────────────────────

/// `berth node stdio`
pub(crate) fn stdio() -> Result<(), CliError> {
    let path = socket_path().map_err(CliError::from_runtime)?;
    runtime()?.block_on(async {
        let stream = connect_or_spawn(&path)
            .await
            .map_err(CliError::from_runtime)?;
        let (mut from_node, mut to_node) = stream.into_split();
        let up = async {
            let _ = pipe(&mut tokio::io::stdin(), &mut to_node).await;
            let _ = to_node.shutdown().await;
        };
        let mut stdout = tokio::io::stdout();
        let down = pipe(&mut from_node, &mut stdout);
        tokio::select! {
            _ = up => {}
            _ = down => {}
        }
        Ok::<_, CliError>(())
    })?;
    // 阻塞在读 stdin 的线程不会自己结束：直接退出，不等它。
    std::process::exit(0)
}

/// 逐块转发并立即 flush（交互字节不能攒在缓冲里）。
async fn pipe(
    from: &mut (impl tokio::io::AsyncRead + Unpin),
    to: &mut (impl tokio::io::AsyncWrite + Unpin),
) -> io::Result<()> {
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = from.read(&mut buf).await?;
        if n == 0 {
            return Ok(());
        }
        to.write_all(&buf[..n]).await?;
        to.flush().await?;
    }
}

async fn connect_or_spawn(path: &Path) -> io::Result<UnixStream> {
    if let Ok(stream) = UnixStream::connect(path).await {
        return Ok(stream);
    }
    use std::os::unix::process::CommandExt;
    // 独立进程组：ssh 会话结束时不随之收到信号。
    std::process::Command::new(std::env::current_exe()?)
        .args(["node", "serve"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match UnixStream::connect(path).await {
            Ok(stream) => return Ok(stream),
            Err(error) if Instant::now() >= deadline => return Err(error),
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

// ─── serve：常驻服务 ──────────────────────────────────────────────────

/// `berth node serve`
pub(crate) fn serve() -> Result<(), CliError> {
    let path = socket_path().map_err(CliError::from_runtime)?;
    let executable = std::env::current_exe()
        .ok()
        .and_then(|path| Executable::new(path).ok());
    let data = data_dir();
    let ctx = Ctx::new(&data);
    runtime()?
        .block_on(serve_at(&path, ctx, LINGER, executable, Some(data)))
        .map_err(CliError::from_runtime)
}

struct Executable {
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl Executable {
    fn new(path: PathBuf) -> io::Result<Self> {
        let metadata = std::fs::metadata(&path)?;
        Ok(Self {
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }

    fn replaced(&self) -> bool {
        std::fs::metadata(&self.path)
            .is_ok_and(|metadata| (metadata.dev(), metadata.ino()) != (self.device, self.inode))
    }
}

/// 已有服务在跑时直接返回；残留的 socket 文件先删掉。
fn bind(path: &Path) -> io::Result<Option<UnixListener>> {
    match UnixListener::bind(path) {
        Ok(listener) => Ok(Some(listener)),
        Err(error) if error.kind() == io::ErrorKind::AddrInUse => {
            if std::os::unix::net::UnixStream::connect(path).is_ok() {
                return Ok(None);
            }
            std::fs::remove_file(path)?;
            UnixListener::bind(path).map(Some)
        }
        Err(error) => Err(error),
    }
}

async fn serve_at(
    path: &Path,
    ctx: Ctx,
    linger: Duration,
    executable: Option<Executable>,
    mesh: Option<PathBuf>,
) -> io::Result<()> {
    let Some(listener) = bind(path)? else {
        return Ok(());
    };
    ctx.probe.start_background();
    let hub = Hub::new(Arc::new(ctx), linger);
    let mesh_held = Arc::new(AtomicBool::new(false));
    if let Some(data) = mesh {
        tokio::spawn(mesh_fallback(data, hub.clone(), mesh_held.clone()));
    }
    let mut idle_since = Some(Instant::now());
    let socket = std::fs::metadata(path)?;
    let mut check = tokio::time::interval(Duration::from_secs(5).min(linger));
    check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let check_executable = tokio::select! {
            accepted = listener.accept() => {
                if let Ok((stream, _)) = accepted {
                    tokio::spawn(connection(hub.clone(), stream));
                }
                false
            }
            _ = check.tick() => true,
        };
        if check_executable && executable.as_ref().is_some_and(Executable::replaced) {
            remove_socket(path, &socket);
            return Ok(());
        }
        if !mesh_held.load(Ordering::Relaxed) && hub.is_idle() {
            let since = *idle_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= linger {
                remove_socket(path, &socket);
                return Ok(());
            }
        } else {
            idle_since = None;
        }
    }
}

/// 已入网时 mesh 身份归宿主：宿主没在跑就拉起无头宿主；拉不起（只装了 CLI，或有显示器而 GUI 没开）
/// 由节点兜底持有身份（`held` 期间不因空闲退出），宿主出现后让出（宿主每 5 秒重试接手）。
async fn mesh_fallback(data: PathBuf, hub: Arc<Hub>, held: Arc<AtomicBool>) {
    let socket = data.join("remote.sock");
    let mut daemon: Option<berth_mesh::MeshInboundHandle> = None;
    loop {
        let joined = matches!(berth_mesh::MeshMembership::load(&data), Ok(Some(_)));
        if !joined || connect_host(&socket).await.is_some() {
            if let Some(daemon) = daemon.take() {
                daemon.shutdown().await;
            }
        } else if daemon.is_none() {
            let hub = hub.clone();
            daemon = berth_mesh::MeshInboundDaemon::start(
                &data,
                env!("CARGO_PKG_VERSION"),
                move |accepted| {
                    let hub = hub.clone();
                    async move {
                        let berth_node::client::Link {
                            reader,
                            writer,
                            guard,
                            ..
                        } = accepted.into_link();
                        hub.serve(reader, writer).await;
                        drop(guard);
                    }
                },
            )
            .await
            .ok()
            .flatten();
        }
        held.store(daemon.is_some(), Ordering::Relaxed);
        if !joined {
            return;
        }
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

fn remove_socket(path: &Path, original: &std::fs::Metadata) {
    if std::fs::metadata(path)
        .is_ok_and(|current| (current.dev(), current.ino()) == (original.dev(), original.ino()))
    {
        let _ = std::fs::remove_file(path);
    }
}

/// 一条字节流：交给会话中枢。
async fn connection(hub: Arc<Hub>, stream: UnixStream) {
    let (reader, writer) = stream.into_split();
    hub.serve(reader, Box::new(writer)).await;
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(work).await.map_err(internal)?
}

fn value(result: Result<impl serde::Serialize, ApiError>) -> Result<(Value, Vec<u8>), ApiError> {
    Ok((serde_json::to_value(result?).map_err(internal)?, Vec::new()))
}

/// 请求（隧道之外）。
async fn handle(
    probe: Arc<berth_node::probe::ProbeRuntime>,
    request: Request,
    body: Vec<u8>,
) -> Answer {
    match request {
        Request::Device => value(views::device().await),
        Request::ProjectAdd { path } => value(blocking(move || views::project_add(&path)).await),
        Request::Dirs { path } => value(blocking(move || files::dirs(path.as_deref())).await),
        Request::Stats => {
            value(
                blocking(move || {
                    let stats = berth_node::stats::collect()
                        .map_err(|message| ApiError::new("internal", message))?;
                    let _ = probe.record_net_sample(stats.net.rx, stats.net.tx);
                    Ok(stats)
                })
                .await,
            )
        }
        Request::ProbeSync { config } => {
            probe.sync(config);
            value(Ok::<_, ApiError>(json!({ "ok": true })))
        }
        Request::ProbeSnapshot => {
            value(blocking(move || Ok(probe.snapshot())).await)
        }
        Request::ProbeHistory { hours } => {
            value(blocking(move || Ok(probe.history(hours))).await)
        }
        request if vfs::is_vfs_request(&request) => {
            let scope = scope().await?;
            blocking(move || vfs::request(&scope, request, &body)).await
        }
        request => {
            let scope = scope().await?;
            blocking(move || files::request(&scope, request, &body)).await
        }
    }
}

#[cfg(test)]
mod tests;
