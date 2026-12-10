//! 节点服务端：按会话 id 保留 [`Session`]，派发请求、写出帧、转发隧道。
//!
//! `berth node serve`（Unix socket / QUIC）与宿主的 mesh 入站共用这一份；两边只在 [`Handler`] 里
//! 各自回答领域请求（设备概览、项目、文件……）。字节流断了，会话、排队的回复都还在，对方换一条连接
//! 重新握手就从确认点续上。没有连接的会话 `linger` 后清理。

pub mod files;
mod tunnel;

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

/// 全部会话。
pub struct Hub {
    sessions: Mutex<HashMap<SessionId, UnboundedSender<Cmd>>>,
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
    pub async fn serve<R: AsyncRead + Unpin>(self: &Arc<Self>, mut reader: R, writer: Writer) {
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
        let tx = self.route(*session);
        if tx
            .send(Cmd::Transport {
                epoch,
                writer,
                hello,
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

    fn route(self: &Arc<Self>, id: SessionId) -> UnboundedSender<Cmd> {
        let mut sessions = self.sessions.lock().expect("hub lock");
        if let Some(tx) = sessions.get(&id).filter(|tx| !tx.is_closed()) {
            return tx.clone();
        }
        let (tx, rx) = unbounded_channel();
        sessions.insert(id, tx.clone());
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
            } => {
                // 旧字节流（若还在）随之关闭。
                self.writer = Some((epoch, writer));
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
        let connector: crate::client::Connector = Box::new(move || {
            let hub = hub.clone();
            Box::pin(async move {
                let (client_io, server_io) = tokio::io::duplex(64 * 1024);
                let (sr, sw) = tokio::io::split(server_io);
                tokio::spawn(async move {
                    hub.serve(sr, Box::new(sw)).await;
                });
                let (cr, cw) = tokio::io::split(client_io);
                Ok(Link {
                    reader: Box::new(cr),
                    writer: Box::new(cw),
                    reason: None,
                    guard: None,
                })
            })
        });
        Client::start(connector)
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
