//! 客户端连接：建字节流（第一版是 ssh 子进程）、心跳判活、断线退避重连并从确认点续传。
//!
//! [`Client`] 是一条节点连接的句柄：一个后台任务持有 [`Session`] 与当前字节流，请求经通道交给它。
//! 字节流断了会话不丢：排队与未确认的消息在重连后续上，调用方只看到 [`Status`] 的变化。

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::sync::{oneshot, watch};
use tokio::time::Instant;

use crate::api::{self, ApiError, Push, Reply, Request};
use crate::{Decoder, Event, Outgoing, Session, SessionId};

/// 发心跳的间隔。
const PING_EVERY: Duration = Duration::from_secs(5);
/// 这么久没收到任何帧就当字节流断了（保证 15 秒内发现断线）。
const DEAD_AFTER: Duration = Duration::from_secs(12);
/// 休眠唤醒或切网时主动探活的截止时间：超时直接重建连接，不等常规 12 秒判死。
/// 页面每次切回前台都会触发，留足余量，不误断蜂窝网络 / 跨境 / 大上传中的慢链路。
const WAKE_PROBE_DEADLINE: Duration = Duration::from_secs(5);
/// 建一条字节流（含 ssh 登录）的上限。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// 写不出去这么久就当字节流断了。
const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
/// 重连退避：1、2、4、8 … 秒，封顶 15 秒。
const BACKOFF_MAX: Duration = Duration::from_secs(15);
/// 往返时延超过该阈值时状态标记为 `degraded`。
const DEGRADED_RTT_MS: u64 = 500;
/// 连续这么多次心跳都超过阈值才算降级：中继链路常有单次尖峰（平时 200ms，偶尔一次 1.7s），
/// 按单次判会在线 / 降级来回翻，日志与状态点跟着刷。
const DEGRADED_STREAK: u32 = 3;

/// 本次心跳后连续超阈值的次数：超了加一，没超清零。
fn high_rtt_streak(streak: u32, rtt_ms: u64) -> u32 {
    if rtt_ms > DEGRADED_RTT_MS {
        streak.saturating_add(1)
    } else {
        0
    }
}

/// Mesh 当前实际选中的传输路径，不能由中继配置是否存在推断。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MeshPath {
    /// 当前选中的路径直接使用 IP。
    Direct,
    /// 当前选中的路径经过中继。
    Relay,
}

/// 只在连接建立或收到心跳回复时读取该连接的路径。
pub type MeshPathProbe = Box<dyn Fn() -> Option<MeshPath> + Send>;

/// 一条字节流。
pub struct Link {
    /// 读端。
    pub reader: Box<dyn AsyncRead + Send + Unpin>,
    /// 写端。
    pub writer: Box<dyn AsyncWrite + Send + Unpin>,
    /// 字节流断开时说明原因用（如 ssh 的最后一行 stderr）。
    pub reason: Option<Arc<Mutex<String>>>,
    /// 随字节流一起释放的资源（如 ssh 子进程，释放即结束）。
    pub guard: Option<Box<dyn Send>>,
    /// 非 Mesh 通道不提供路径采样器。
    pub mesh_path: Option<MeshPathProbe>,
}

/// 建字节流的函数：每次重连调用一次。
pub type Connector =
    Box<dyn FnMut() -> Pin<Box<dyn Future<Output = io::Result<Link>> + Send>> + Send>;

/// 精确断连根因码分类，供前端与诊断视图直接展示。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorReason {
    /// SSH 公钥或主机密钥认证失败。
    SshAuthFailed,
    /// 网络不可达或 DNS 解析失败。
    NetworkUnreachable,
    /// 端口被拒或连接超时（SSH 报的）。
    PortBlocked,
    /// 对端在时限内没有回应：建连超时、心跳无回音、写不出去。由出错处直接给出，不按文本猜。
    Unresponsive,
    /// 远端未安装 `berth`。
    BerthNotInstalled,
    /// 远端协议或 `berth` 版本不兼容。
    VersionMismatch,
    /// 远端宿主（GUI 或无头服务）未运行。
    HostNotRunning,
    /// 其他未知原因。
    Unknown,
}

/// 按 SSH / 节点错误原文归类精确根因码。
pub fn classify_error(raw: &str) -> ErrorReason {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("permission denied")
        || lower.contains("publickey")
        || lower.contains("authentication failed")
        || lower.contains("host key verification failed")
        || lower.contains("too many authentication failures")
    {
        return ErrorReason::SshAuthFailed;
    }
    if lower.contains("network is unreachable")
        || lower.contains("no route to host")
        || lower.contains("could not resolve hostname")
        || lower.contains("name or service not known")
        || lower.contains("temporary failure in name resolution")
        || lower.contains("unreachable")
    {
        return ErrorReason::NetworkUnreachable;
    }
    if lower.contains("connection refused")
        || lower.contains("connection timed out")
        || lower.contains("operation timed out")
        || lower.contains("timed out")
    {
        return ErrorReason::PortBlocked;
    }
    if lower.contains("command not found")
        || lower.contains("not recognized")
        || lower.contains("no such file or directory")
        || lower.contains("cannot find the file")
        || lower.contains("device.noberth")
    {
        return ErrorReason::BerthNotInstalled;
    }
    if lower.contains("version")
        || lower.contains("protocol")
        || lower.contains("berthoutdated")
        || lower.contains("mismatch")
        || lower.contains("unknown variant")
        || lower.contains("unrecognized subcommand")
    {
        return ErrorReason::VersionMismatch;
    }
    if lower.contains("windowunavailable")
        || lower.contains("remote.sock")
        || lower.contains("host not running")
    {
        return ErrorReason::HostNotRunning;
    }
    ErrorReason::Unknown
}

/// 当前活跃传输通道类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportKind {
    /// OpenSSH 管道。
    Ssh,
    /// QUIC 多路复用通道（经 SSH 引导升级）。
    Quic,
    /// 星型组网（iroh：能打洞就直连，否则经守望节点中继）。
    Mesh,
}

/// 连接状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Status {
    /// 正在建字节流或握手；`attempt > 0` 即重连中。
    Connecting {
        /// 连续失败次数。
        attempt: u32,
    },
    /// 在线（带最近一次心跳测得的实时 RTT 毫秒数与传输通道）。
    Online {
        /// 最近一次应用层心跳往返时延（毫秒）。
        #[serde(skip_serializing_if = "Option::is_none")]
        rtt_ms: Option<u64>,
        /// 当前传输通道。
        transport: TransportKind,
        /// 仅在 Mesh 已选定路径时返回。
        #[serde(skip_serializing_if = "Option::is_none")]
        mesh_path: Option<MeshPath>,
    },
    /// 在线但高延迟（RTT 超过阈值）。
    Degraded {
        /// 最近一次应用层心跳往返时延（毫秒）。
        rtt_ms: u64,
        /// 当前传输通道。
        transport: TransportKind,
        /// 仅在 Mesh 已选定路径时返回。
        #[serde(skip_serializing_if = "Option::is_none")]
        mesh_path: Option<MeshPath>,
    },
    /// 断开，`retry_in_ms` 后自动重连（[`Client::retry`] 立即重连）。
    Offline {
        /// 原因。
        error: String,
        /// 精确根因码。
        reason_code: ErrorReason,
        /// 连续失败次数。
        attempt: u32,
        /// 距下次重连的毫秒数。
        retry_in_ms: u64,
    },
    /// 不会自动重连（对方拒绝，如协议版本不一致）；[`Client::retry`] 再试。
    Failed {
        /// 原因。
        error: String,
        /// 精确根因码。
        reason_code: ErrorReason,
    },
}

impl Status {
    /// 当前是否处于可用连接状态（`online` 或 `degraded`）。
    pub fn is_online(&self) -> bool {
        matches!(self, Self::Online { .. } | Self::Degraded { .. })
    }
}

/// 一个请求的回复去处。
type ReplyTx = oneshot::Sender<Result<(Value, Vec<u8>), ApiError>>;

enum Cmd {
    Request {
        id: u64,
        outgoing: Outgoing,
        reply: ReplyTx,
    },
    Cancel(u64),
    Retry,
    Yield(Instant),
    UpgradeLink(Link),
}

/// 一条节点连接。drop 后后台任务结束、字节流关闭。
pub struct Client {
    tx: UnboundedSender<Cmd>,
    status: watch::Receiver<Status>,
    sessions: watch::Receiver<u64>,
    next_id: AtomicU64,
}

impl Client {
    /// 开始连接；返回句柄与对方推送（隧道字节）的接收端。`connector` 建的是 ssh 字节流。
    pub fn start(connector: Connector) -> (Self, UnboundedReceiver<(Push, Vec<u8>)>) {
        Self::start_as(connector, TransportKind::Ssh)
    }

    /// 同 [`Self::start`]；`transport` 是 `connector` 建出的字节流类型，状态里如实上报。
    pub fn start_as(
        connector: Connector,
        transport: TransportKind,
    ) -> (Self, UnboundedReceiver<(Push, Vec<u8>)>) {
        let (tx, rx) = unbounded_channel();
        let (pushes, pushes_rx) = unbounded_channel();
        let (status_tx, status) = watch::channel(Status::Connecting { attempt: 0 });
        let (sessions_tx, sessions) = watch::channel(0);
        let mut id = [0u8; 16];
        id[..8].copy_from_slice(&random_u64().to_le_bytes());
        id[8..].copy_from_slice(&random_u64().to_le_bytes());
        let actor = Actor {
            session: Session::client(SessionId(id)),
            rx,
            pending: HashMap::new(),
            pushes,
            status: status_tx,
            sessions: sessions_tx,
            connector,
            attempt: 0,
            pending_ping: None,
            rtt_ms: None,
            high_rtt: 0,
            connector_transport: transport,
            mesh_path: None,
            transport,
        };
        tokio::spawn(actor.run());
        let client = Self {
            tx,
            status,
            sessions,
            next_id: AtomicU64::new(1),
        };
        (client, pushes_rx)
    }

    /// 当前状态与变化通知。
    pub fn status(&self) -> watch::Receiver<Status> {
        self.status.clone()
    }

    /// 对方新建会话的次数：首次连上为 1，断线后续上原会话不变；再增加说明对方重启过或旧会话已过期，
    /// 之前打开的流在对方那边都不在了，不会再有推送，也不会有 [`Push::Closed`]。
    pub fn sessions(&self) -> watch::Receiver<u64> {
        self.sessions.clone()
    }

    /// 立即重连（跳过退避；`Failed` 后也会再试）。
    pub fn retry(&self) {
        let _ = self.tx.send(Cmd::Retry);
    }

    /// 有终端交互（按键）：到 `until` 之前这条连接的非交互流量半速、不探测，给它让路。
    pub fn yield_until(&self, until: std::time::Instant) {
        let _ = self.tx.send(Cmd::Yield(until.into()));
    }

    /// 将当前已建立的 SSH 字节流无缝切换至新建立的 QUIC 字节流（零丢包、不断会话）。
    pub fn upgrade_to_quic(&self, link: Link) {
        let _ = self.tx.send(Cmd::UpgradeLink(link));
    }

    /// 经当前已建立的 SSH 通道向远端发起 QUIC 引导升级；
    /// 若远端不支持、证书指纹校验失败或 UDP 握手超时（≤ 2 秒），返回 `false` 并无感保留 SSH 管道。
    pub async fn try_upgrade_quic(&self, host: &str) -> bool {
        let Ok((value, _)) = self
            .request(&Request::QuicBootstrap, &[], Duration::from_secs(3))
            .await
        else {
            return false;
        };
        let Ok(info) = serde_json::from_value::<crate::quic::QuicBootstrapInfo>(value) else {
            return false;
        };
        let Ok(link) = crate::quic::connect_quic(
            host,
            info.port,
            &info.cert_sha256,
            &info.token,
            crate::quic::DEFAULT_HANDSHAKE_TIMEOUT,
        )
        .await
        else {
            return false;
        };
        self.upgrade_to_quic(link);
        true
    }

    /// 发一个请求，`timeout` 内没有回复返回 `timeout` 错误；断线期间请求排队，续上后发出。
    /// 调用时即排进会话（多次调用按调用顺序发出），返回的 future 被 drop 即撤销请求。
    pub fn request(
        &self,
        request: &Request,
        body: &[u8],
        timeout: Duration,
    ) -> impl Future<Output = Result<(Value, Vec<u8>), ApiError>> + Send + 'static {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let deadline = (Instant::now() + timeout).into_std();
        let outgoing = Outgoing::request(id, request.priority(), api::encode(request, body))
            .deadline(deadline);
        let (reply, answer) = oneshot::channel();
        let sent = self.tx.send(Cmd::Request {
            id,
            outgoing,
            reply,
        });
        let guard = CancelOnDrop {
            tx: self.tx.clone(),
            id: sent.is_ok().then_some(id),
        };
        async move {
            // 整个守卫移进 future（只捕获字段会让它在这里就被 drop）。
            let mut guard = guard;
            let result = answer
                .await
                .unwrap_or_else(|_| Err(ApiError::new("closed", "node connection closed")));
            guard.id = None;
            result
        }
    }
}

struct CancelOnDrop {
    tx: UnboundedSender<Cmd>,
    id: Option<u64>,
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if let Some(id) = self.id {
            let _ = self.tx.send(Cmd::Cancel(id));
        }
    }
}

/// 字节流结束的原因。
enum End {
    /// 断了，退避后重连。原因码出错处知道就直接给，不知道（如 SSH 的错误输出）再按文本归类。
    Lost(String, Option<ErrorReason>),
    /// 唤醒探活超时：旧流已半开失效，跳过退避立即重建。
    ReconnectNow,
    /// 对方拒绝，不自动重连。
    Rejected(String),
    /// 已通过 SSH 引导成功升级为 QUIC 字节流，无缝切换不进入离线态。
    Upgraded(Link),
    /// 句柄已 drop。
    Closed,
}

impl End {
    fn unresponsive(error: &str) -> Self {
        End::Lost(error.to_owned(), Some(ErrorReason::Unresponsive))
    }

    /// 连接器 / 字节流的 IO 错误：超时类给出原因码，其余按文本归类（SSH 的错误输出只有文本）。
    fn io(error: &io::Error) -> Self {
        let reason = (error.kind() == io::ErrorKind::TimedOut).then_some(ErrorReason::Unresponsive);
        End::Lost(error.to_string(), reason)
    }
}

struct Actor {
    session: Session,
    rx: UnboundedReceiver<Cmd>,
    pending: HashMap<u64, ReplyTx>,
    pushes: UnboundedSender<(Push, Vec<u8>)>,
    status: watch::Sender<Status>,
    /// 见 [`Client::sessions`]。
    sessions: watch::Sender<u64>,
    connector: Connector,
    attempt: u32,
    /// 最近发出的心跳 `(token, 发送时刻)`，用于收到 Pong 时计算实时 RTT。
    pending_ping: Option<(u64, std::time::Instant)>,
    rtt_ms: Option<u64>,
    /// 连续超过 [`DEGRADED_RTT_MS`] 的心跳次数。
    high_rtt: u32,
    /// `connector` 建出的字节流类型；升级 QUIC 断开后回到它。
    connector_transport: TransportKind,
    mesh_path: Option<MeshPathProbe>,
    transport: TransportKind,
}

fn now() -> std::time::Instant {
    Instant::now().into_std()
}

async fn sleep_until(at: Option<std::time::Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(Instant::from_std(at)).await,
        None => std::future::pending().await,
    }
}

impl Actor {
    async fn run(mut self) {
        let mut pending_quic: Option<Link> = None;
        loop {
            let end = if let Some(link) = pending_quic.take() {
                self.transport = TransportKind::Quic;
                self.serve(link).await
            } else {
                self.transport = self.connector_transport;
                let _ = self.status.send(Status::Connecting {
                    attempt: self.attempt,
                });
                self.connect().await
            };
            let wait = match end {
                End::Closed => return,
                End::Upgraded(link) => {
                    pending_quic = Some(link);
                    continue;
                }
                End::ReconnectNow => {
                    self.attempt = 0;
                    self.pending_ping = None;
                    continue;
                }
                End::Lost(error, reason_code) => {
                    self.attempt += 1;
                    self.pending_ping = None;
                    let reason_code = reason_code.unwrap_or_else(|| classify_error(&error));
                    // 对方没装 berth：再等也一样，每次自动重试却都是一次完整 SSH 握手（实测每 15 秒
                    // 一次、永不停）。按拒绝处理；装好后由用户操作、唤醒或设置页经 `retry` 再试。
                    if reason_code == ErrorReason::BerthNotInstalled {
                        let _ = self.status.send(Status::Failed { error, reason_code });
                        None
                    } else {
                        let delay = backoff(self.attempt);
                        let _ = self.status.send(Status::Offline {
                            error,
                            reason_code,
                            attempt: self.attempt,
                            retry_in_ms: delay.as_millis() as u64,
                        });
                        Some(delay)
                    }
                }
                End::Rejected(error) => {
                    self.pending_ping = None;
                    let reason_code = classify_error(&error);
                    let _ = self.status.send(Status::Failed { error, reason_code });
                    None
                }
            };
            if !self.idle(wait).await {
                return;
            }
        }
    }

    /// 没有字节流时：照常收请求、处理截止时间，等到重连时刻或 [`Cmd::Retry`]。返回 false 表示句柄已 drop。
    async fn idle(&mut self, wait: Option<Duration>) -> bool {
        let until = wait.map(|delay| now() + delay);
        loop {
            tokio::select! {
                cmd = self.rx.recv() => match cmd {
                    None => return false,
                    Some(Cmd::Retry) => {
                        // 休眠唤醒或手动重试：立即重置退避计数并重连。
                        self.attempt = 0;
                        return true;
                    }
                    Some(cmd) => self.on_cmd(cmd),
                },
                _ = sleep_until(self.session.next_timeout()) => self.on_timeout(),
                _ = sleep_until(until) => return true,
            }
        }
    }

    async fn connect(&mut self) -> End {
        let connecting = tokio::time::timeout(CONNECT_TIMEOUT, (self.connector)());
        tokio::pin!(connecting);
        let link = loop {
            tokio::select! {
                link = &mut connecting => break link,
                cmd = self.rx.recv() => match cmd {
                    None => return End::Closed,
                    Some(cmd) => self.on_cmd(cmd),
                },
                _ = sleep_until(self.session.next_timeout()) => self.on_timeout(),
            }
        };
        match link {
            Ok(Ok(link)) => self.serve(link).await,
            Ok(Err(error)) => End::io(&error),
            Err(_) => End::unresponsive("connection timed out"),
        }
    }

    async fn serve(&mut self, link: Link) -> End {
        let Link {
            mut reader,
            mut writer,
            reason,
            guard: _guard,
            mesh_path,
        } = link;
        self.mesh_path = mesh_path;
        let lost = |fallback: &str| {
            let reason = reason
                .as_ref()
                .map(|reason| reason.lock().expect("reason lock").clone())
                .filter(|reason| !reason.is_empty());
            End::Lost(reason.unwrap_or_else(|| fallback.to_owned()), None)
        };
        self.session.connect();
        let mut decoder = Decoder::awaiting_handshake();
        let mut buf = vec![0; 64 * 1024];
        let started = now();
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut wake_probe_deadline: Option<std::time::Instant> = None;
        let end = loop {
            if let Some(end) = self.flush(&mut writer).await {
                break end;
            }
            if self.drain_events() {
                continue;
            }
            tokio::select! {
                read = reader.read(&mut buf) => match read {
                    Ok(0) => break lost("connection closed"),
                    Ok(n) => {
                        decoder.push(&buf[..n]);
                        if let Some(end) = self.on_frames(&mut decoder) {
                            break end;
                        }
                        // 收到有效帧即证明底层字节流仍存活，解除唤醒探活截止。
                        wake_probe_deadline = None;
                    }
                    Err(error) => break lost(&error.to_string()),
                },
                cmd = self.rx.recv() => match cmd {
                    None => break End::Closed,
                    Some(Cmd::Retry) => {
                        // 休眠唤醒 / 切网 / 手动重连：立即发一次心跳探活，WAKE_PROBE_DEADLINE 内无任何帧直接换新流。
                        let token = random_u64();
                        self.pending_ping = Some((token, now()));
                        self.session.ping(token);
                        if wake_probe_deadline.is_none() {
                            wake_probe_deadline = Some(now() + WAKE_PROBE_DEADLINE);
                        }
                    }
                    Some(Cmd::UpgradeLink(quic_link)) => break End::Upgraded(quic_link),
                    Some(cmd) => self.on_cmd(cmd),
                },
                _ = sleep_until(self.session.next_timeout()) => self.on_timeout(),
                _ = sleep_until(wake_probe_deadline) => {
                    break End::ReconnectNow;
                }
                _ = ping.tick() => {
                    let heard = self.session.last_heard().unwrap_or(started).max(started);
                    if now().duration_since(heard) > DEAD_AFTER {
                        break End::unresponsive("no response from node");
                    }
                    let token = random_u64();
                    self.pending_ping = Some((token, now()));
                    self.session.ping(token);
                }
            }
        };
        self.mesh_path = None;
        self.session.disconnected();
        end
    }

    fn selected_mesh_path(&self) -> Option<MeshPath> {
        if self.transport != TransportKind::Mesh {
            return None;
        }
        self.mesh_path.as_ref().and_then(|probe| probe())
    }

    fn on_frames(&mut self, decoder: &mut Decoder) -> Option<End> {
        loop {
            let frame = match decoder.next_frame() {
                Ok(Some(frame)) => frame,
                Ok(None) => return None,
                Err(error) => return Some(End::Lost(error.to_string(), None)),
            };
            match self.session.handle(now(), frame) {
                Ok(()) => {
                    if let (Some((expected, sent_at)), Some((got, pong_at))) =
                        (self.pending_ping, self.session.last_pong())
                    {
                        if expected == got {
                            self.pending_ping = None;
                            let rtt = pong_at.saturating_duration_since(sent_at).as_millis() as u64;
                            self.rtt_ms = Some(rtt);
                            if self.session.is_open() {
                                self.high_rtt = high_rtt_streak(self.high_rtt, rtt);
                                let next = if self.high_rtt >= DEGRADED_STREAK {
                                    Status::Degraded {
                                        rtt_ms: rtt,
                                        transport: self.transport,
                                        mesh_path: self.selected_mesh_path(),
                                    }
                                } else {
                                    Status::Online {
                                        rtt_ms: Some(rtt),
                                        transport: self.transport,
                                        mesh_path: self.selected_mesh_path(),
                                    }
                                };
                                self.status.send_if_modified(|current| {
                                    if *current == next {
                                        return false;
                                    }
                                    *current = next;
                                    true
                                });
                            }
                        }
                    }
                }
                Err(
                    error @ (crate::ProtoError::Rejected(_) | crate::ProtoError::Version { .. }),
                ) => return Some(End::Rejected(error.to_string())),
                Err(error) => return Some(End::Lost(error.to_string(), None)),
            }
        }
    }

    /// 写出所有可发的帧；写失败返回断线。
    async fn flush(&mut self, writer: &mut (dyn AsyncWrite + Send + Unpin)) -> Option<End> {
        let mut wrote = false;
        while let Some(bytes) = self.session.poll_transmit(now()) {
            wrote = true;
            match tokio::time::timeout(WRITE_TIMEOUT, writer.write_all(&bytes)).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => return Some(End::io(&error)),
                Err(_) => return Some(End::unresponsive("write timed out")),
            }
        }
        if wrote {
            if let Err(error) = writer.flush().await {
                return Some(End::io(&error));
            }
        }
        None
    }

    /// 处理会话事件；返回是否有事件。
    fn drain_events(&mut self) -> bool {
        let mut any = false;
        while let Some(event) = self.session.poll_event() {
            any = true;
            match event {
                Event::Connected { resumed } => {
                    if !resumed {
                        self.sessions.send_modify(|count| *count += 1);
                    }
                    self.attempt = 0;
                    let _ = self.status.send(Status::Online {
                        rtt_ms: self.rtt_ms,
                        transport: self.transport,
                        mesh_path: self.selected_mesh_path(),
                    });
                }
                Event::Message(message) if message.reply => {
                    if let Some(reply) = self.pending.remove(&message.id) {
                        let result =
                            api::decode::<Reply>(&message.payload).and_then(|(reply, body)| {
                                match reply {
                                    Reply::Ok(value) => Ok((value, body.to_vec())),
                                    Reply::Err(error) => Err(error),
                                }
                            });
                        let _ = reply.send(result);
                    }
                }
                Event::Message(message) => {
                    if let Ok((push, body)) = api::decode::<Push>(&message.payload) {
                        let _ = self.pushes.send((push, body.to_vec()));
                    }
                }
                Event::TimedOut(id) => {
                    if let Some(reply) = self.pending.remove(&id) {
                        let _ = reply
                            .send(Err(ApiError::new("timeout", "node did not answer in time")));
                    }
                }
                Event::Cancelled { .. } => {}
            }
        }
        any
    }

    fn on_cmd(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Request {
                id,
                outgoing,
                reply,
            } => {
                self.pending.insert(id, reply);
                self.session.send(outgoing);
            }
            Cmd::Cancel(id) => {
                if self.pending.remove(&id).is_some() {
                    self.session.cancel(id);
                }
            }
            Cmd::Retry => {}
            Cmd::UpgradeLink(_) => {}
            Cmd::Yield(until) => self.session.set_yield_until(until.into_std()),
        }
    }

    fn on_timeout(&mut self) {
        self.session.handle_timeout(now());
        self.drain_events();
    }
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_secs(1 << attempt.saturating_sub(1).min(5)).min(BACKOFF_MAX)
}

/// 不引入随机数依赖：用标准库每次新建的随机哈希种子。
fn random_u64() -> u64 {
    use std::hash::{BuildHasher, RandomState};
    RandomState::new().hash_one(std::time::SystemTime::now())
}

/// POSIX shell 单引号转义。
fn sh_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// 对方 berth 可能在的位置：非交互 ssh 的 PATH 里通常没有它。按顺序取第一个可执行的。
pub(crate) const BERTH_CANDIDATES: &[&str] = &[
    "$HOME/.local/bin/berth",
    "/Applications/berth.app/Contents/MacOS/berth-cli",
    "/Applications/Berth.app/Contents/MacOS/berth-cli",
    "/usr/bin/berth-cli",
];

/// 探测对方 berth 路径的远端命令：找到则打印路径，找不到不输出；都以 0 退出。
/// 非 0 只来自 ssh 本身（连不上），调用方一次握手就同时测了连通与 berth。
/// 上次记下的路径（`preferred`）仍可执行就沿用：对方装了多个 Berth 时不在它们之间来回换。
/// 包一层 `sh -c`，登录 shell 是 fish / zsh 也照样跑。
pub fn probe_command(preferred: Option<&str>) -> String {
    let candidates = preferred
        .map(sh_quote)
        .into_iter()
        .chain(BERTH_CANDIDATES.iter().map(|path| format!("\"{path}\"")))
        .collect::<Vec<_>>()
        .join(" ");
    let script = format!(
        "for b in {candidates} \"$(command -v berth)\"; do [ -n \"$b\" ] && [ -x \"$b\" ] && {{ printf '%s\\n' \"$b\"; exit 0; }}; done; exit 0"
    );
    format!("sh -c {}", sh_quote(&script))
}

/// 在对方机器上起节点的远端命令。
pub fn node_command(berth: &str) -> String {
    format!("{} node stdio", sh_quote(berth))
}

/// ssh 子进程作字节流：`ssh -T <目标> <命令>` 的 stdin/stdout。不弹密码，stderr 最后一行作断线原因。
pub fn ssh(target: String, command: String) -> Connector {
    Box::new(move || {
        let (target, command) = (target.clone(), command.clone());
        Box::pin(async move {
            let mut child = tokio::process::Command::new("ssh")
                .args([
                    "-T",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "StrictHostKeyChecking=accept-new",
                    "-o",
                    "ConnectTimeout=15",
                    // 强制开启 SSH 层 TCP/应用保活，避免 NAT/防火墙静默丢弃空闲连接。
                    "-o",
                    "ServerAliveInterval=10",
                    "-o",
                    "ServerAliveCountMax=3",
                    "-o",
                    "TCPKeepAlive=yes",
                    "--",
                    &target,
                    &command,
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn()?;
            let reader = child.stdout.take().expect("piped stdout");
            let writer = child.stdin.take().expect("piped stdin");
            let stderr = child.stderr.take().expect("piped stderr");
            let reason = Arc::new(Mutex::new(String::new()));
            let last = reason.clone();
            tokio::spawn(async move {
                let mut lines = tokio::io::BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let line = line.trim();
                    if !line.is_empty() {
                        *last.lock().expect("reason lock") = line.to_owned();
                    }
                }
            });
            Ok(Link {
                reader: Box::new(reader),
                writer: Box::new(writer),
                reason: Some(reason),
                guard: Some(Box::new(child)),
                mesh_path: None,
            })
        })
    })
}

/// 通过 `ssh -G <target>` 解析最终连接主机名（兼容 `~/.ssh/config` 别名）；失败时退回解析 `user@host`。
pub async fn resolve_ssh_hostname(target: &str) -> Option<String> {
    if let Ok(output) = tokio::process::Command::new("ssh")
        .args(["-G", "--", target])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .await
    {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                if let Some(host) = line.strip_prefix("hostname ") {
                    let host = host.trim();
                    if !host.is_empty() {
                        return Some(host.to_owned());
                    }
                }
            }
        }
    }
    let host = target.rsplit_once('@').map_or(target, |(_, h)| h);
    let host = host.trim();
    (!host.is_empty()).then(|| host.to_owned())
}

#[cfg(test)]
mod tests;
