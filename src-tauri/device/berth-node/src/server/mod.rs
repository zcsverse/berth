//! 节点服务端：按会话 id 保留 [`Session`]，派发请求、写出帧、转发隧道。
//!
//! `berth node serve`（Unix socket / QUIC）与宿主的 mesh 入站共用这一份；两边只在 [`Handler`] 里
//! 各自回答领域请求（设备概览、项目、文件……）。字节流断了，会话、排队的回复都还在，对方换一条连接
//! 重新握手就从确认点续上。没有连接的会话 `linger` 后清理。

pub mod exec;
pub mod files;
pub mod maintain;
mod tunnel;
mod vfs;

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::task::AbortHandle;
use tokio::time::Instant;

use crate::api::{self, ApiError, Lane, Push, RemoteExecSpec, Reply, Request};
use crate::{Decoder, Event, Frame, Outgoing, Priority, Session, SessionId};

/// 新连接必须在这之内发来 Hello。
const HELLO_TIMEOUT: Duration = Duration::from_secs(30);
/// 已握手连接这么久没有收到字节就当断线。
const READ_TIMEOUT: Duration = Duration::from_secs(30);
/// 写不出去这么久就当连接断了。
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

/// 装箱的 `Send` future。
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// 请求处理结果：JSON 值 + 附带的二进制体。
pub type Answer = Result<(Value, Vec<u8>), ApiError>;
/// 阻塞请求（目录、文件、资源采集）同时最多占几个阻塞线程。远端请求碰到挂死的网络盘 / FUSE 会永久
/// 阻塞：有上限时最多卡住这么多个，不会耗尽整个阻塞线程池（2026-12 一次挂死让宿主 512 个阻塞线程
/// 全部卡住，本机与远端命令一起无限排队）。
const BLOCKING_LIMIT: usize = 16;
/// 等一个阻塞请求的上限；超时后线程仍在跑，名额等它真正结束才还。
const BLOCKING_TIMEOUT: Duration = Duration::from_secs(30);
static BLOCKING_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(BLOCKING_LIMIT);

/// 在阻塞线程里回答请求，受 [`BLOCKING_LIMIT`] 与 [`BLOCKING_TIMEOUT`] 约束。
pub async fn blocking(work: impl FnOnce() -> Answer + Send + 'static) -> Answer {
    blocking_in(&BLOCKING_SLOTS, BLOCKING_TIMEOUT, work).await
}

/// 名额满了直接回 `busy`，不排队；名额随任务进阻塞线程，任务结束才释放。
async fn blocking_in(
    slots: &'static tokio::sync::Semaphore,
    timeout: Duration,
    work: impl FnOnce() -> Answer + Send + 'static,
) -> Answer {
    let permit = slots
        .try_acquire()
        .map_err(|_| ApiError::new("busy", "node is busy with other requests"))?;
    let task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    });
    match tokio::time::timeout(timeout, task).await {
        Ok(joined) => joined.map_err(|e| ApiError::new("internal", e.to_string()))?,
        Err(_) => Err(ApiError::new("timeout", "node request timed out")),
    }
}

/// 结果序列化成回答（无二进制体）。
pub fn answer(result: Result<impl serde::Serialize, ApiError>) -> Answer {
    let value = serde_json::to_value(result?).map_err(|e| ApiError::new("internal", e.to_string()))?;
    Ok((value, Vec::new()))
}

/// `Request::Device` 的回答：CLI 节点与宿主 mesh 入站共用，字段只在这里登记。
///
/// - `window`：GUI 远程访问的设备 socket，GUI 没在运行为 `None`；
/// - `hostable`：GUI 没在运行但能起无界面宿主；
/// - `projects`：打开的项目，与对方侧栏同一份数据；
/// - `terminals`：对方的终端列表（id 与对方 GUI 相同），取不到为空；`activeTerminals` 留给旧前端。
pub fn device_overview(
    window: Option<String>,
    hostable: bool,
    projects: impl serde::Serialize,
    active_terminals: usize,
    terminals: impl serde::Serialize,
) -> Value {
    serde_json::json!({
        "window": window,
        "hostable": hostable,
        "host": sysinfo::System::host_name().unwrap_or_default(),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
        "protocol": crate::PROTOCOL_VERSION,
        "remote": crate::REMOTE_PROTOCOL,
        "home": dirs::home_dir().map(|home| home.to_string_lossy().into_owned()).unwrap_or_default(),
        "activeTerminals": active_terminals,
        "terminals": terminals,
        "projects": projects,
    })
}

/// 与设备领域无关的请求：资源采集、探针、运维、目录浏览与项目文件。CLI 节点与宿主 mesh 入站共用；
/// `scope` 只在文件类请求时才求值。
pub async fn common_request(
    probe: Arc<crate::probe::ProbeRuntime>,
    scope: impl Future<Output = Result<files::Scope, ApiError>>,
    request: Request,
    body: Vec<u8>,
) -> Answer {
    match request {
        Request::Dirs { path } => blocking(move || answer(files::dirs(path.as_deref()))).await,
        Request::Stats => {
            blocking(move || {
                let stats = crate::stats::collect()
                    .map_err(|message| ApiError::new("internal", message))?;
                let _ = probe.record_net_sample(stats.net.rx, stats.net.tx);
                answer(Ok(stats))
            })
            .await
        }
        Request::ProbeSync { config } => {
            probe.sync(config);
            answer(Ok(serde_json::json!({ "ok": true })))
        }
        Request::ProbeSnapshot => blocking(move || answer(Ok(probe.snapshot()))).await,
        Request::ProbeHistory { hours } => blocking(move || answer(Ok(probe.history(hours)))).await,
        Request::ServiceLogs { lines } => maintain::logs(lines).await,
        Request::ServiceRestart => maintain::restart().await,
        Request::SelfUpdate { version } => maintain::self_update(version).await,
        request => {
            let scope = scope.await?;
            blocking(move || files::request(&scope, request, &body)).await
        }
    }
}

/// 字节流写端。
pub type Writer = Box<dyn AsyncWrite + Send + Unpin>;

/// 可读可写的字节流（隧道连本机设备 socket 用）。
pub trait Duplex: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Duplex for T {}

/// 领域请求的回答方：CLI 与宿主各一份。
pub trait Handler: Send + Sync + 'static {
    /// 隧道（`Connect` / `Send` / `Shut` / `ExecOpen`）与 `QuicBootstrap` 之外的请求。
    fn handle(&self, request: Request, body: Vec<u8>) -> BoxFuture<Answer>;
    /// 隧道要连的本机设备 socket（GUI 远程访问）；连不上为 `None`。
    fn connect_host(&self) -> BoxFuture<Option<Box<dyn Duplex>>>;
    /// 打开远端流式命令执行隧道；默认返回 `unsupported`，保持对旧实现的兼容。
    fn open_exec(&self, _spec: RemoteExecSpec) -> BoxFuture<Result<Box<dyn Duplex>, ApiError>> {
        Box::pin(async { Err(ApiError::new("unsupported", "remote exec not supported")) })
    }
}

/// 连接另一端是谁、能否执行操作类请求（[`Request::read_only`] 之外的）。
///
/// 每个请求都实时问一次 `may_operate`：对方被降级或吊销后，下一个请求就被拒，不必另外断开。
#[derive(Clone)]
pub struct Peer {
    /// 会话按 (对方, 会话号) 区分，别的设备拿到会话号也接管不了。
    id: String,
    may_operate: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Peer {
    /// 完全信任：本机 socket、经 ssh 起的节点（凭的是对方机器的 ssh 登录）。
    pub fn trusted() -> Self {
        Self::new(String::new(), || true)
    }

    /// 组网设备等：`id` 区分会话，`may_operate` 每个操作请求前实时求值。
    pub fn new(id: String, may_operate: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self {
            id,
            may_operate: Arc::new(may_operate),
        }
    }
}

/// 全部会话。
pub struct Hub {
    sessions: Mutex<HashMap<(String, SessionId), UnboundedSender<Cmd>>>,
    epoch: AtomicU64,
    handler: Arc<dyn Handler>,
    linger: Duration,
}

impl Hub {
    /// 新建；没有连接的会话 `linger` 后清理。
    pub fn new(handler: Arc<dyn Handler>, linger: Duration) -> Arc<Self> {
        Arc::new(Self {
            sessions: Mutex::new(HashMap::new()),
            epoch: AtomicU64::new(0),
            handler,
            linger,
        })
    }

    /// 没有会话。
    pub fn is_idle(&self) -> bool {
        self.sessions.lock().expect("hub lock").is_empty()
    }

    /// 一条字节流：读到 Hello 后交给对应会话（按 `SessionId` 接管续传），之后把收到的帧转过去。
    pub async fn serve<R: AsyncRead + Unpin>(self: &Arc<Self>, reader: R, writer: Writer) {
        self.serve_as(reader, writer, Peer::trusted()).await
    }

    /// 同 [`Self::serve`]，按 `peer` 的权限处理请求。
    pub async fn serve_as<R: AsyncRead + Unpin>(
        self: &Arc<Self>,
        mut reader: R,
        writer: Writer,
        peer: Peer,
    ) {
        let mut decoder = Decoder::synced();
        let mut buf = vec![0; 64 * 1024];
        let hello = tokio::time::timeout(
            HELLO_TIMEOUT,
            read_frame(&mut reader, &mut decoder, &mut buf),
        )
        .await;
        let Ok(Ok(hello @ Frame::Hello { .. })) = hello else {
            return;
        };
        let Frame::Hello { session, .. } = &hello else {
            unreachable!("matched above")
        };
        let epoch = self.epoch.fetch_add(1, Ordering::Relaxed);
        let tx = self.route((peer.id.clone(), *session));
        if tx
            .send(Cmd::Transport {
                epoch,
                writer,
                hello,
                peer,
            })
            .is_err()
        {
            return;
        }
        loop {
            let message = match read_frame(&mut reader, &mut decoder, &mut buf).await {
                Ok(frame) => Cmd::Frame { epoch, frame },
                Err(_) => Cmd::Lost { epoch },
            };
            let lost = matches!(message, Cmd::Lost { .. });
            if tx.send(message).is_err() || lost {
                return;
            }
        }
    }

    fn route(self: &Arc<Self>, id: (String, SessionId)) -> UnboundedSender<Cmd> {
        let mut sessions = self.sessions.lock().expect("hub lock");
        if let Some(tx) = sessions.get(&id).filter(|tx| !tx.is_closed()) {
            return tx.clone();
        }
        let (tx, rx) = unbounded_channel();
        sessions.insert(id.clone(), tx.clone());
        let actor = Actor::new(
            self.handler.clone(),
            Arc::downgrade(self),
            tx.clone(),
            rx,
            self.linger,
        );
        let hub = self.clone();
        tokio::spawn(async move {
            actor.run().await;
            hub.sessions.lock().expect("hub lock").remove(&id);
        });
        tx
    }
}

async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    decoder: &mut Decoder,
    buf: &mut [u8],
) -> io::Result<Frame> {
    loop {
        match decoder.next_frame() {
            Ok(Some(frame)) => return Ok(frame),
            Ok(None) => {}
            Err(error) => return Err(io::Error::new(io::ErrorKind::InvalidData, error)),
        }
        let n = tokio::time::timeout(READ_TIMEOUT, reader.read(buf))
            .await
            .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        decoder.push(&buf[..n]);
    }
}

/// 会话收到的输入。
enum Cmd {
    /// 新字节流。
    Transport {
        epoch: u64,
        writer: Writer,
        hello: Frame,
        peer: Peer,
    },
    /// 字节流上的一帧。
    Frame { epoch: u64, frame: Frame },
    /// 字节流断了。
    Lost { epoch: u64 },
    /// 请求处理完。
    Reply {
        id: u64,
        priority: Priority,
        payload: Vec<u8>,
    },
    /// 推送给客户端。
    Push(Push, Vec<u8>),
    /// 远端命令执行隧道已打开或失败。
    ExecOpened {
        id: u64,
        stream: u64,
        result: Result<Box<dyn Duplex>, ApiError>,
    },
}

/// 一个会话：持有 [`Session`] 与当前字节流，派发请求、写出帧。
struct Actor {
    handler: Arc<dyn Handler>,
    hub: std::sync::Weak<Hub>,
    session: Session,
    writer: Option<(u64, Writer)>,
    /// 当前字节流另一端的权限。
    may_operate: Arc<dyn Fn() -> bool + Send + Sync>,
    tx: UnboundedSender<Cmd>,
    rx: UnboundedReceiver<Cmd>,
    tasks: HashMap<u64, AbortHandle>,
    next_push: u64,
    tunnels: tunnel::Tunnels,
    idle_since: Option<Instant>,
    linger: Duration,
}

impl Actor {
    fn new(
        handler: Arc<dyn Handler>,
        hub: std::sync::Weak<Hub>,
        tx: UnboundedSender<Cmd>,
        rx: UnboundedReceiver<Cmd>,
        linger: Duration,
    ) -> Self {
        Self {
            handler,
            hub,
            session: Session::server(),
            writer: None,
            may_operate: Arc::new(|| false),
            tx,
            rx,
            tasks: HashMap::new(),
            next_push: 1,
            tunnels: tunnel::Tunnels::default(),
            idle_since: Some(Instant::now()),
            linger,
        }
    }

    async fn run(mut self) {
        loop {
            self.flush().await;
            let session = &self.session;
            self.tunnels
                .backlog(|priority| session.queued_bytes(priority));
            if self.drain_events() {
                continue;
            }
            let wake = self.session.next_timeout().map(Instant::from_std);
            let expire = self.idle_since.map(|since| since + self.linger);
            tokio::select! {
                cmd = self.rx.recv() => match cmd {
                    Some(cmd) => self.on_cmd(cmd),
                    None => break,
                },
                _ = sleep_until(wake) => self.session.handle_timeout(std::time::Instant::now()),
                _ = sleep_until(expire) => break,
            }
        }
        for task in self.tasks.values() {
            task.abort();
        }
    }

    fn lost(&mut self) {
        self.writer = None;
        self.session.disconnected();
        self.idle_since = Some(Instant::now());
    }

    async fn flush(&mut self) {
        let now = std::time::Instant::now();
        while let Some(bytes) = self.session.poll_transmit(now) {
            let Some((_, writer)) = self.writer.as_mut() else {
                return;
            };
            let written = tokio::time::timeout(WRITE_TIMEOUT, writer.write_all(&bytes)).await;
            if !matches!(written, Ok(Ok(()))) {
                self.lost();
                return;
            }
        }
    }

    /// 处理会话事件；返回是否有事件（可能产生了要写出的帧）。
    fn drain_events(&mut self) -> bool {
        let mut any = false;
        while let Some(event) = self.session.poll_event() {
            any = true;
            match event {
                Event::Message(message) if !message.reply => {
                    self.dispatch(message.id, &message.payload)
                }
                Event::Cancelled { id, reply: false } => {
                    if let Some(task) = self.tasks.remove(&id) {
                        task.abort();
                    }
                }
                _ => {}
            }
        }
        any
    }

    fn reply(&mut self, id: u64, priority: Priority, result: Answer) {
        let payload = match result {
            Ok((value, body)) => api::encode(&Reply::Ok(value), &body),
            Err(error) => api::encode(&Reply::Err(error), &[]),
        };
        self.session.send(Outgoing::reply(id, priority, payload));
    }

    fn dispatch(&mut self, id: u64, payload: &[u8]) {
        let (request, body) = match api::decode::<Request>(payload) {
            Ok(decoded) => decoded,
            Err(error) => return self.reply(id, Priority::Normal, Err(error)),
        };
        let body = body.to_vec();
        if !request.read_only() && !(self.may_operate)() {
            return self.reply(
                id,
                request.priority(),
                Err(ApiError::new("forbidden", "device.notController")),
            );
        }
        if request.tunnel() {
            if let Request::ExecOpen { stream, spec } = request {
                let tx = self.tx.clone();
                let open = self.handler.open_exec(spec);
                let task = tokio::spawn(async move {
                    let result = open.await;
                    let _ = tx.send(Cmd::ExecOpened { id, stream, result });
                });
                self.tasks.insert(id, task.abort_handle());
                return;
            }
            let priority = request.priority();
            match request {
                Request::Connect { stream, lane } => self.tunnels.connect(
                    stream,
                    lane,
                    self.handler.connect_host(),
                    self.tx.clone(),
                ),
                Request::Send { stream, offset, .. } => self.tunnels.send(stream, offset, body),
                Request::Shut { stream } => self.tunnels.shut(stream),
                _ => {}
            }
            return self.reply(id, priority, Ok((Value::Null, Vec::new())));
        }
        if matches!(request, Request::QuicBootstrap) {
            let result = match self.hub.upgrade() {
                Some(hub) => start_quic_bootstrap(hub),
                None => Err(ApiError::new("unavailable", "node hub closed")),
            };
            return self.reply(id, Priority::Normal, result);
        }
        let tx = self.tx.clone();
        let priority = request.priority();
        let answer = self.handler.handle(request, body);
        let task = tokio::spawn(async move {
            let payload = match answer.await {
                Ok((value, body)) => api::encode(&Reply::Ok(value), &body),
                Err(error) => api::encode(&Reply::Err(error), &[]),
            };
            let _ = tx.send(Cmd::Reply {
                id,
                priority,
                payload,
            });
        });
        self.tasks.insert(id, task.abort_handle());
    }

    fn on_cmd(&mut self, cmd: Cmd) {
        let now = std::time::Instant::now();
        let current = |epoch: u64, writer: &Option<(u64, Writer)>| {
            writer.as_ref().is_some_and(|(e, _)| *e == epoch)
        };
        match cmd {
            Cmd::Transport {
                epoch,
                writer,
                hello,
                peer,
            } => {
                // 旧字节流（若还在）随之关闭。
                self.writer = Some((epoch, writer));
                // 续上的会话里还开着之前的隧道（终端等）：没有操作权限就全部关掉，不再收到它们的输出。
                if !(peer.may_operate)() {
                    self.tunnels = tunnel::Tunnels::default();
                }
                self.may_operate = peer.may_operate;
                self.idle_since = None;
                if self.session.handle(now, hello).is_err() {
                    // 版本不一致：Reject 已排队，写出后断开。
                    let (tx, epoch) = (self.tx.clone(), epoch);
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        let _ = tx.send(Cmd::Lost { epoch });
                    });
                }
            }
            Cmd::Frame { epoch, frame } if current(epoch, &self.writer) => {
                if self.session.handle(now, frame).is_err() {
                    self.lost();
                }
            }
            Cmd::Lost { epoch } if current(epoch, &self.writer) => self.lost(),
            Cmd::Frame { .. } | Cmd::Lost { .. } => {}
            Cmd::Reply {
                id,
                priority,
                payload,
            } => {
                self.tasks.remove(&id);
                self.session.send(Outgoing::reply(id, priority, payload));
            }
            Cmd::Push(event, body) => self.push(event, body),
            Cmd::ExecOpened { id, stream, result } => {
                self.tasks.remove(&id);
                match result {
                    Ok(conn) => {
                        self.tunnels
                            .attach(stream, Lane::Interactive, conn, self.tx.clone());
                        self.reply(
                            id,
                            Priority::Interactive,
                            Ok((serde_json::json!({}), Vec::new())),
                        );
                    }
                    Err(error) => {
                        self.reply(id, Priority::Interactive, Err(error));
                    }
                }
            }
        }
    }

    fn push(&mut self, event: Push, body: Vec<u8>) {
        let priority = match &event {
            Push::Data { stream, .. } | Push::Closed { stream, .. } => {
                self.tunnels.lane(*stream).into()
            }
        };
        let id = self.next_push;
        self.next_push += 1;
        let payload = api::encode(&event, &body);
        self.session.send(Outgoing::request(id, priority, payload));
    }
}

async fn sleep_until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// 启动一次性 QUIC UDP 监听（随机端口、一次性 Ed25519 自签证书指纹、一次性令牌），
/// 等待客户端在 10 秒内接入并校验令牌后，无缝接入 [`Hub::serve`] 接管会话。
fn start_quic_bootstrap(hub: Arc<Hub>) -> Answer {
    let bind_addr = std::net::SocketAddr::from(([0, 0, 0, 0], 0));
    let listener = crate::quic::QuicListener::bind(bind_addr)
        .map_err(|error| ApiError::new("internal", error.to_string()))?;
    let info = listener.info().clone();
    tokio::spawn(async move {
        if let Ok((recv, send, _conn)) = listener
            .accept_authenticated(Duration::from_secs(10))
            .await
        {
            hub.serve(recv, Box::new(send)).await;
            drop(_conn);
            drop(listener);
        }
    });
    let value =
        serde_json::to_value(info).map_err(|error| ApiError::new("internal", error.to_string()))?;
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::RemoteExecExit;
    use crate::client::{Client, Link};
    use crate::exec_frame::{self, ExecFrame, ExecFrameDecoder};

    #[test]
    fn device_overview_unknown_terminals_is_null() {
        // 取不到终端列表是 null（不权威），不能是空数组（会被当成对方没有终端）。
        let unknown = device_overview(None, false, Vec::<Value>::new(), 0, None::<Vec<Value>>);
        assert_eq!(unknown["terminals"], Value::Null);
        let empty = device_overview(None, false, Vec::<Value>::new(), 0, Some(Vec::<Value>::new()));
        assert_eq!(empty["terminals"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn blocking_stuck_task_times_out_and_does_not_queue_others() {
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        let (release, stuck) = std::sync::mpsc::channel::<()>();
        let timeout = Duration::from_millis(50);
        let first = blocking_in(&SLOTS, timeout, move || {
            let _ = stuck.recv();
            Ok((Value::Null, Vec::new()))
        })
        .await;
        assert_eq!(first.unwrap_err().kind, "timeout");
        // 卡住的任务仍占着名额：后来的直接 busy，不排队等它。
        let second = blocking_in(&SLOTS, timeout, || Ok((Value::Null, Vec::new()))).await;
        assert_eq!(second.unwrap_err().kind, "busy");
        release.send(()).unwrap();
        for _ in 0..100 {
            if SLOTS.available_permits() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let third = blocking_in(&SLOTS, timeout, || answer(Ok(1))).await;
        assert_eq!(third.unwrap().0, serde_json::json!(1));
    }

    struct UnsupportedHandler;

    impl Handler for UnsupportedHandler {
        fn handle(&self, _request: Request, _body: Vec<u8>) -> BoxFuture<Answer> {
            Box::pin(async { Err(ApiError::new("unsupported", "not implemented")) })
        }

        fn connect_host(&self) -> BoxFuture<Option<Box<dyn Duplex>>> {
            Box::pin(async { None })
        }
    }

    struct EchoExecHandler;

    impl Handler for EchoExecHandler {
        fn handle(&self, _request: Request, _body: Vec<u8>) -> BoxFuture<Answer> {
            Box::pin(async { Ok((Value::Null, Vec::new())) })
        }

        fn connect_host(&self) -> BoxFuture<Option<Box<dyn Duplex>>> {
            Box::pin(async { None })
        }

        fn open_exec(&self, spec: RemoteExecSpec) -> BoxFuture<Result<Box<dyn Duplex>, ApiError>> {
            Box::pin(async move {
                if spec.argv.is_empty() {
                    return Err(ApiError::new("invalid", "argv is empty"));
                }
                let (tunnel_side, mut exec_side) = tokio::io::duplex(16 * 1024);
                tokio::spawn(async move {
                    let mut stdin_all = Vec::new();
                    while let Ok(Some(frame)) = exec_frame::read_frame(&mut exec_side).await {
                        match frame {
                            ExecFrame::Stdin(bytes) => stdin_all.extend_from_slice(&bytes),
                            ExecFrame::StdinEof => break,
                            _ => {}
                        }
                    }
                    let out = format!("argv={};stdin={}", spec.argv.join(" "), String::from_utf8_lossy(&stdin_all));
                    let _ = exec_frame::write_frame(&mut exec_side, &ExecFrame::Stdout(out.into_bytes())).await;
                    let _ = exec_frame::write_frame(&mut exec_side, &ExecFrame::Stderr(b"warn\n".to_vec())).await;
                    let _ = exec_frame::write_frame(
                        &mut exec_side,
                        &ExecFrame::Exit(RemoteExecExit {
                            exit_code: 0,
                            signal: None,
                            changed_paths: vec!["a.txt".into()],
                            truncated_changes: false,
                        }),
                    )
                    .await;
                    let _ = exec_side.shutdown().await;
                });
                Ok(Box::new(tunnel_side) as Box<dyn Duplex>)
            })
        }
    }

    fn connect_pair(hub: Arc<Hub>) -> (Client, UnboundedReceiver<(Push, Vec<u8>)>) {
        connect_pair_as(hub, Peer::trusted())
    }

    fn connect_pair_as(
        hub: Arc<Hub>,
        peer: Peer,
    ) -> (Client, UnboundedReceiver<(Push, Vec<u8>)>) {
        let connector: crate::client::Connector = Box::new(move || {
            let (hub, peer) = (hub.clone(), peer.clone());
            Box::pin(async move {
                let (client_io, server_io) = tokio::io::duplex(64 * 1024);
                let (sr, sw) = tokio::io::split(server_io);
                tokio::spawn(async move {
                    hub.serve_as(sr, Box::new(sw), peer).await;
                });
                let (cr, cw) = tokio::io::split(client_io);
                Ok(Link {
                    reader: Box::new(cr),
                    writer: Box::new(cw),
                    reason: None,
                    guard: None,
                    mesh_path: None,
                })
            })
        });
        Client::start(connector)
    }

    /// 断线续上原会话不计数；对方重启（换了 [`Hub`]）才算新会话。
    #[tokio::test]
    async fn only_a_restarted_node_counts_as_a_new_session() {
        let new_hub = || Hub::new(Arc::new(UnsupportedHandler), Duration::from_secs(10));
        type Serving = (Arc<Hub>, Option<tokio::task::JoinHandle<()>>);
        let serving: Arc<Mutex<Serving>> = Arc::new(Mutex::new((new_hub(), None)));
        let current = serving.clone();
        let connector: crate::client::Connector = Box::new(move || {
            let current = current.clone();
            Box::pin(async move {
                let (client_io, server_io) = tokio::io::duplex(64 * 1024);
                let (mut near, mut far) = (server_io, tokio::io::duplex(64 * 1024));
                let (sr, sw) = tokio::io::split(far.0);
                let mut current = current.lock().unwrap();
                let hub = current.0.clone();
                tokio::spawn(async move {
                    hub.serve_as(sr, Box::new(sw), Peer::trusted()).await;
                });
                // 中止这段转发即两头同时断线。
                current.1 = Some(tokio::spawn(async move {
                    let _ = tokio::io::copy_bidirectional(&mut near, &mut far.1).await;
                }));
                let (cr, cw) = tokio::io::split(client_io);
                Ok(Link {
                    reader: Box::new(cr),
                    writer: Box::new(cw),
                    reason: None,
                    guard: None,
                    mesh_path: None,
                })
            })
        });
        let (client, _pushes) = Client::start(connector);
        let answered = || async {
            let error = client.request(&Request::Stats, &[], Duration::from_secs(5)).await;
            assert_eq!(error.unwrap_err().kind, "unsupported");
        };
        answered().await;
        assert_eq!(*client.sessions().borrow(), 1);
        serving.lock().unwrap().1.take().unwrap().abort();
        answered().await;
        assert_eq!(*client.sessions().borrow(), 1);
        {
            let mut serving = serving.lock().unwrap();
            serving.0 = new_hub();
            serving.1.take().unwrap().abort();
        }
        // 已发出的请求会随旧会话丢掉，所以先等会话换新，不拿请求去探。
        let mut sessions = client.sessions();
        let renewed = sessions.wait_for(|count| *count == 2);
        tokio::time::timeout(Duration::from_secs(5), renewed).await.unwrap().unwrap();
        answered().await;
        assert_eq!(*client.sessions().borrow(), 2);
    }

    #[tokio::test]
    async fn non_controller_peer_only_gets_read_only_requests_and_is_checked_live() {
        let hub = Hub::new(Arc::new(UnsupportedHandler), Duration::from_secs(10));
        let controller = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = controller.clone();
        let peer = Peer::new("peer-a".into(), move || flag.load(Ordering::Relaxed));
        let (client, _pushes) = connect_pair_as(hub, peer);
        let kind = |request: Request| {
            let client = &client;
            async move {
                client
                    .request(&request, &[], Duration::from_secs(5))
                    .await
                    .unwrap_err()
                    .kind
            }
        };
        // 只读请求放行到处理方（这里处理方一律回 unsupported）；操作请求在入口被拒。
        assert_eq!(kind(Request::Stats).await, "unsupported");
        assert_eq!(kind(Request::Dirs { path: None }).await, "forbidden");
        // 升成管理端后，同一条连接上的下一个请求就放行。
        controller.store(true, Ordering::Relaxed);
        assert_eq!(kind(Request::Dirs { path: None }).await, "unsupported");
    }

    #[tokio::test]
    async fn exec_open_returns_unsupported_by_default() {
        let hub = Hub::new(Arc::new(UnsupportedHandler), Duration::from_secs(10));
        let (client, _pushes) = connect_pair(hub);
        let err = client
            .request(
                &Request::ExecOpen {
                    stream: 1,
                    spec: RemoteExecSpec {
                        cwd: "/srv/app".into(),
                        argv: vec!["echo".into(), "hi".into()],
                        env: vec![],
                        pty_size: None,
                        watch_root: "/srv/app".into(),
                    },
                },
                &[],
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind, "unsupported");
    }

    #[tokio::test]
    async fn exec_open_streams_frames_between_client_and_server() {
        let hub = Hub::new(Arc::new(EchoExecHandler), Duration::from_secs(10));
        let (client, mut pushes) = connect_pair(hub);

        // 非法参数返回 Reply::Err
        let err = client
            .request(
                &Request::ExecOpen {
                    stream: 1,
                    spec: RemoteExecSpec {
                        cwd: "/srv/app".into(),
                        argv: vec![],
                        env: vec![],
                        pty_size: None,
                        watch_root: "/srv/app".into(),
                    },
                },
                &[],
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind, "invalid");

        // 合法请求打开流，收发 ExecFrame
        let (val, _) = client
            .request(
                &Request::ExecOpen {
                    stream: 7,
                    spec: RemoteExecSpec {
                        cwd: "/srv/app".into(),
                        argv: vec!["cat".into()],
                        env: vec![],
                        pty_size: None,
                        watch_root: "/srv/app".into(),
                    },
                },
                &[],
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert_eq!(val, serde_json::json!({}));

        let chunk1 = ExecFrame::Stdin(b"ping-pong".to_vec()).encode().unwrap();
        let chunk2 = ExecFrame::StdinEof.encode().unwrap();
        client
            .request(
                &Request::Send {
                    stream: 7,
                    lane: Lane::Interactive,
                    offset: 0,
                },
                &chunk1,
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        client
            .request(
                &Request::Send {
                    stream: 7,
                    lane: Lane::Interactive,
                    offset: chunk1.len() as u64,
                },
                &chunk2,
                Duration::from_secs(5),
            )
            .await
            .unwrap();

        let mut decoder = ExecFrameDecoder::new();
        let mut received = Vec::new();
        let mut closed = false;
        let deadline = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some((push, body)) = pushes.recv().await {
                match push {
                    Push::Data { stream: 7, .. } => {
                        decoder.push(&body);
                        while let Some(frame) = decoder.next_frame().unwrap() {
                            received.push(frame);
                        }
                    }
                    Push::Closed { stream: 7, .. } => {
                        closed = true;
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await;
        assert!(deadline.is_ok(), "timed out waiting for exec stream");
        assert!(closed);
        assert_eq!(
            received,
            vec![
                ExecFrame::Stdout(b"argv=cat;stdin=ping-pong".to_vec()),
                ExecFrame::Stderr(b"warn\n".to_vec()),
                ExecFrame::Exit(RemoteExecExit {
                    exit_code: 0,
                    signal: None,
                    changed_paths: vec!["a.txt".into()],
                    truncated_changes: false,
                }),
            ]
        );
    }
}
