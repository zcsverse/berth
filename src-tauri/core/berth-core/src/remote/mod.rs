//! 远程访问：tailnet 上的浏览器打开的就是桌面 GUI 本身；另一台 Berth 也经设备 socket 用同一协议
//! 使用本机的项目（只传数据，界面是它自己的）。桌面（berth-gui）与无头宿主（berth-host）共用本服务，
//! 宿主差异只在 [`Shell`]：核心路由表以外的命令、事件来源、前端资源。
//!
//! 客户端只有一份：`src/lib/transport/remote-line.js`。浏览器页面里它与 `shim.js` 一起注入
//! （shim 实现 `window.__BERTH_REMOTE__`）；另一台 Berth 由 `src/lib/transport/device.ts` 使用。
//!
//! 浏览器经 HTTPS（设置页导入的证书）连上来，命令与事件走 HTTP/2：每个命令一条流，多路复用、
//! 流控、取消（RST_STREAM）、压缩与「未变」（ETag / 304）都是协议与浏览器自带的。设备 socket 上是
//! 明文 h2c（另一台 Berth 的 Rust 端发起，见 `devices::workspace`）。本服务端：
//! - `POST /__berth/invoke/<命令>`：请求体沿用原 Tauri IPC 形状（JSON 或原始字节，按 Content-Type）；
//!   `Berth-H-<名>` 头去掉前缀后作为 IPC 头。命令先查核心路由表（[`crate::router`]），查不到交给
//!   [`Shell::invoke`]（桌面是 berth-desktop-host 的 `DesktopHostShell`）。成功 200、命令出错 422（JSON 错误值）；attach / resize 的
//!   快照以 `SNAPSHOT_MIME` 回（ANSI 原始字节不走 base64，gzip 后比 base64 小三成）。
//!   `Berth-Call: <页面 id>:<调用 id>`：断线后页面用同一 id 重发，执行中的等同一结果、已完成的回放，
//!   非幂等命令不会执行两次。`Berth-Term: <页面 id>`：终端 attach / resize / detach 落在这一页的终端专线上。
//!   `Server-Timing: host;dur=<毫秒>` 是宿主执行耗时，页面据此区分慢在宿主还是慢在线路。
//! - `GET /__berth/events?client=<页面 id>&received=<已收条数>`：事件流（SSE，`id:` 即条数，浏览器
//!   自带重连时以 `Last-Event-ID` 续传）。首条 `hello` 带 `resumed`：宿主丢了这一页的状态（重启、
//!   掉线太久、断线期间事件溢出）时为 false，页面整页重拉。`beat` 是空闲心跳。支持 deflate 时
//!   整条流共用一个压缩上下文（逐条 sync flush）。
//! - `POST /__berth/subscribe?client=<页面 id>`（请求体是事件名数组）、`POST /__berth/log`、`GET /__berth/ping`。
//! - `GET /__berth/term?client=<页面 id>&received=<已收条数>[&z=1]`：终端专线 WebSocket，每页一条，只走
//!   按键字节流、终端输出与输入确认；单独一条 TCP，命令线上的大响应与丢包重传不拖住回显。断线接管
//!   与补发同事件流。
//! - 其余 GET：前端静态资源（dev 转发 devUrl，正式版读内嵌资源）。
//!
//! 鉴权：设置页设访问密码，浏览器先过登录页（`/__berth/login`）拿 cookie；没设密码或证书不监听。
//!
//! 终端专线帧（大端，二进制）：
//! - 页面 → 宿主 `[4][u32 channel][u64 偏移][按键字节]`：偏移是这路 attach 的累计输入字节数，宿主按
//!   偏移去重（重连补发恰好执行一次），比已收位置大则视为页面丢弃了过期输入、直接跳过；序号由宿主按
//!   termd 契约生成。页面 → 宿主文本 `ping`：宿主立即回 `{"pong":true}`。
//! - 宿主 → 页面：文本 `{"resumed":bool,"from":n}`（每次连上的第一条；`from` 为续不上时页面重新计数的起点）、`{}`（心跳）、`{"pong":true}`；二进制
//!   `[1][u32 channel][u32 序号][终端包]`，页面带 `z=1` 时改发 `[3][u32 channel][deflate 块]`：每路终端
//!   一个 raw deflate 上下文（sync flush），解出 `[u32 长度][终端包]` 序列，序号由页面按到达顺序自数
//!   （TUI 重绘高度重复，共享上下文约省 90%）；`[4][u32 channel][u64 偏移]`：该偏移之前的输入已写进终端。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use futures::{SinkExt, StreamExt};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Bytes, Frame, Incoming};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::app_error::AppCommandError;
use crate::call_steps::Steps;
use crate::terminal::packet::TerminalPacketSink;
use crate::terminal::error::{TerminalError, TerminalErrorCode};
use crate::terminal::manager::{TerminalManager, TerminalOperationError};
use crate::Core;
use tracing::Instrument;

pub mod assets;
pub mod desktop_rpc;
mod shell;
pub use desktop_rpc::{
    DesktopRpcCaller, DesktopRpcCancel, DesktopRpcError, DesktopRpcErrorCode, DesktopRpcHub,
    DesktopRpcRequest, DesktopRpcResponse, DesktopRpcStreamFrame,
};
pub use shell::{
    remote_desktop_noop, BrowserStreamControl, BrowserStreamFrame, BrowserStreamSession, HeaderMap,
    InvokeBody, InvokeError, InvokeResponse, InvokeResponseBody, Pending, Shell,
    REMOTE_DESKTOP_NOOP_COMMANDS,
};

pub mod listen;

/// 正式版与 dev 实例同时运行时各占一个端口。
/// 本实例的默认端口：dev 与正式版同机并存。
fn port() -> u16 {
    crate::instance::pick(7421, 7420)
}
/// 上传附件、保存大文件是最大的请求体；超出视为异常。
const MAX_BODY_BYTES: usize = 128 * 1024 * 1024;
/// 小于此大小不压缩：gzip 头尾开销抵掉收益。
const GZIP_MIN_BYTES: usize = 1024;
/// 每个页面的待发事件上限：满了就标记溢出，重连后让页面整页重载。
const EVENT_QUEUE: usize = 4096;
/// 页面断线超过这么久就不再给它排队事件，只记下错过了（重连后整页重拉，不补发攒下的事件洪水）。
/// 手机切到别的 App 几分钟再回来照常排队补发，不必重载（总量由 `EVENT_QUEUE` 封顶）。
const EVENT_GRACE: Duration = Duration::from_secs(5 * 60);
/// 终端输出单独排队，满了推流等待（宿主侧按既有机制改发重同步）。
const TERMINAL_QUEUE: usize = 256;
/// 页面断线超过这么久就丢弃它的队列、调用记录与终端 attach（重连时页面就得整页重载）。断线超过
/// `EVENT_GRACE` 的页面回来本来就要重载，留久了只占内存；页面真正关掉时 shim 发 `CLOSE_BYE`，不等这么久。
const CLIENT_TTL: Duration = Duration::from_secs(10 * 60);
/// 设备 socket 上的连接（另一台 Berth）不受 `EVENT_GRACE` 限制：它重连见 `resumed: false` 不会重载，
/// 断线期间的事件照旧排队补发，留得也久。
const TRUSTED_CLIENT_TTL: Duration = Duration::from_secs(2 * 60 * 60);
/// 最近发出的事件 / 终端消息留这么多字节：连接无声断掉时，已交给旧连接却没到页面的那几条按页面报的
/// 已收条数补发（终端包按序号交付，丢一包后面全卡住）。
const SENT_KEEP_BYTES: usize = 2 * 1024 * 1024;
/// 页面关闭（不是切后台）时 shim 用的关闭码：宿主立即丢弃这一页。
const CLOSE_BYE: u16 = 4000;
/// 空闲时的心跳间隔：页面久收不到数据就判定连接已死并重连（iOS 切后台后连接常无声断掉）。
const HEARTBEAT: Duration = Duration::from_secs(15);
/// h2 连接的 PING：对端久不回就关连接，死连接上的流随之结束、页面的请求出错重发。
const H2_PING: Duration = Duration::from_secs(15);
const H2_PING_TIMEOUT: Duration = Duration::from_secs(20);
/// TLS 握手的时限：扫描器、半开连接不留任务。
const TLS_HANDSHAKE: Duration = Duration::from_secs(20);
/// 远程诊断：超过它的事件、超过它的单次发送记 warn。
const LARGE_EVENT_BYTES: usize = 64 * 1024;
/// 远程 SSE 上 `folder://workspace-state-event` 超过此阈值时退化为轻量 `requires_resync` 通知，
/// 避免整棵目录树 JSON 堵住慢链路 SSE；前端收到后走带压缩与 ETag 的 HTTP/2 快照拉取。
const REMOTE_WORKSPACE_EVENT_COMPACT_BYTES: usize = 16 * 1024;
/// 远程页面这么久什么都没收下就断开；比页面自己判定断线（`remote-line.js` 的 `DEAD_MS`）久。
const SEND_STUCK: Duration = Duration::from_secs(30);
const SLOW_SEND: Duration = Duration::from_secs(1);
/// 内核里没发出的数据上限（约一个 TLS 记录 / h2 帧）：其余留在 h2 的各流队列里，按流轮转发出，
/// 小响应、终端回显不排在内核里几 MB 的大响应后面。
#[cfg(unix)]
const UNSENT_BYTES: usize = 16 * 1024;
/// 对端上行在途数据上限（h2 接收窗口，hyper 默认 1MB）：浏览器无法限制自己的发送缓冲，
/// 大上传会把弱网上行队列灌满，同连接上的 ping、终端输入、小命令排在后面几秒。
/// 代价是单连接上传吞吐不超过 窗口 / RTT（RTT 200ms 约 1.3MB/s）。
const RECV_WINDOW: u32 = 256 * 1024;
/// 最近完成的调用结果留着：断线时没收到的，页面重连后重发同一 id 直接补。
/// 按总字节限；放不下的结果断线后让页面重试。
const DONE_MAX_BYTES: usize = 4 * 1024 * 1024;
const JSON_MIME: &str = "application/json";
/// attach / resize 的快照：`[u32 meta 长度][快照 JSON（无 ansiBase64）][ANSI 原始字节]`，
/// 页面在本地补回 `ansiBase64`。
const SNAPSHOT_MIME: &str = "application/x-berth-snapshot";
/// 注入页面的脚本：协议客户端（与本机 Berth 连对方设备共用一份，去掉 `export` 成页面内函数）
/// 加上 `shim.js`，包在一个函数作用域里。
fn build_shim(line: &str, shim: &str) -> String {
    format!(
        "(function(){{\n{}\n{}\n}})()",
        line.replacen("export function createRemoteSession", "function createRemoteSession", 1),
        shim
    )
}

static SHIM: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    build_shim(
        include_str!("../../../../../src/lib/transport/remote-line.js"),
        include_str!("shim.js"),
    )
});

/// 页面要注入的脚本。dev（转发 Next dev server）下每次从源码读：改 `remote-line.js` / `shim.js`
/// 后刷新页面即生效，不必重编宿主；读不到（源码不在编译时的位置）用编进二进制的那份。
fn shim(dev: bool) -> std::borrow::Cow<'static, str> {
    if dev {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let line = std::fs::read_to_string(root.join("../../../src/lib/transport/remote-line.js"));
        let shim = std::fs::read_to_string(root.join("src/remote/shim.js"));
        if let (Ok(line), Ok(shim)) = (line, shim) {
            return std::borrow::Cow::Owned(build_shim(&line, &shim));
        }
    }
    std::borrow::Cow::Borrowed(SHIM.as_str())
}
/// 设备 socket 在数据目录下的文件名（`berth node` 的设备视图按同名报给对方）。
#[cfg(unix)]
pub const DEVICE_SOCKET: &str = "remote.sock";

const FRAME_TERMINAL: u8 = 1;
const FRAME_TERMINAL_DEFLATE: u8 = 3;
/// 终端专线：页面 → 宿主为按键字节流，宿主 → 页面为输入确认。
const FRAME_INPUT: u8 = 4;
/// 输入遇到终端执行队列满时的重试：每次间隔与最多次数（约 5 秒）。
const INPUT_RETRY_DELAY: Duration = Duration::from_millis(20);
const INPUT_RETRIES: usize = 250;

/// 登录防爆破：同 IP 连续输错 5 次锁定 5 分钟。
const MAX_LOGIN_FAILURES: u32 = 5;
const LOGIN_LOCKOUT: Duration = Duration::from_secs(5 * 60);
/// 活跃时间写库节流间隔。
const SESSION_TOUCH_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// 跨进程撤销会话检测周期（保证 CLI 撤销在 2 秒内踢下线）。
const SESSION_SYNC_INTERVAL: Duration = Duration::from_millis(1500);

type Body = UnsyncBoxBody<Bytes, Infallible>;

#[derive(Debug, Clone, Copy)]
struct ConnInfo {
    trusted: bool,
    is_tls: bool,
    peer_ip: Option<IpAddr>,
}

#[derive(Debug, Default)]
struct LoginAttempt {
    failures: u32,
    locked_until: Option<Instant>,
}

/// 本地桌面宿主的一次性握手凭证与可轮换会话凭证状态。
struct LocalDesktopAuthState {
    bootstrap_token: Option<String>,
    session_token: Option<String>,
}

/// 本地桌面（Electron 薄壳）专属鉴权状态：与远程密码/Cookie 体系解耦。
struct LocalDesktopAuth {
    state: Mutex<LocalDesktopAuthState>,
    /// DesktopRPC 专用 32 字节随机十六进制凭证，与 bootstrap/session 严格隔离。
    rpc_token: String,
    /// 插件页面静态资源（`/__berth/plugin/<token>/...`）专用只读凭证，与 session/rpc 严格隔离。
    plugin_token: String,
}

impl LocalDesktopAuth {
    fn new() -> (Arc<Self>, String, String, String) {
        let bootstrap = generate_random_hex_token();
        let rpc_token = generate_random_hex_token();
        let plugin_token = generate_random_hex_token();
        let auth = Arc::new(Self {
            state: Mutex::new(LocalDesktopAuthState {
                bootstrap_token: Some(bootstrap.clone()),
                session_token: None,
            }),
            rpc_token: rpc_token.clone(),
            plugin_token: plugin_token.clone(),
        });
        (auth, bootstrap, rpc_token, plugin_token)
    }

    /// 校验插件静态资源路径里的本地桌面专用凭证。
    fn verify_plugin(&self, candidate: &str) -> bool {
        constant_time_eq(self.plugin_token.as_bytes(), candidate.as_bytes())
    }

    /// 校验 DesktopRPC 建连请求头中的专用凭证（`Authorization: Bearer <rpcToken>` 或 `X-Berth-Desktop-Rpc-Token`）。
    fn verify_rpc(&self, headers: &HeaderMap) -> bool {
        let candidate = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .or_else(|| {
                headers
                    .get("x-berth-desktop-rpc-token")
                    .and_then(|value| value.to_str().ok())
            });
        let Some(candidate) = candidate else {
            return false;
        };
        constant_time_eq(self.rpc_token.as_bytes(), candidate.as_bytes())
    }

    /// 用一次性 `bootstrap_token` 兑换会话凭证；无论是否成功，已消费的 `bootstrap_token` 不可复用。
    fn exchange(&self, candidate: &str) -> Option<String> {
        let mut guard = self.state.lock().expect("local desktop auth");
        let expected = guard.bootstrap_token.as_deref()?;
        if !constant_time_eq(expected.as_bytes(), candidate.as_bytes()) {
            return None;
        }
        guard.bootstrap_token = None;
        let session_token = generate_random_hex_token();
        guard.session_token = Some(session_token.clone());
        Some(session_token)
    }

    /// 校验本地桌面请求头中的会话凭证（`Authorization: Bearer <token>` 或 `X-Berth-Local-Session`）。
    fn verify_session(&self, headers: &HeaderMap) -> bool {
        let candidate = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .or_else(|| {
                headers
                    .get("x-berth-local-session")
                    .and_then(|value| value.to_str().ok())
            });
        let Some(candidate) = candidate else {
            return false;
        };
        let guard = self.state.lock().expect("local desktop auth");
        let Some(expected) = guard.session_token.as_deref() else {
            return false;
        };
        constant_time_eq(expected.as_bytes(), candidate.as_bytes())
    }
}

fn generate_random_hex_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut out = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 本地桌面宿主句柄：持有监听端口、一次性握手凭证、DesktopRPC 凭证/枢纽与优雅停机通道。
pub struct LocalDesktopHandle {
    pub port: u16,
    pub bootstrap_token: String,
    pub rpc_token: String,
    pub plugin_token: String,
    pub desktop_rpc: Arc<DesktopRpcHub>,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl LocalDesktopHandle {
    /// 停止接受新的本地连接。
    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for LocalDesktopHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// 本进程的远程访问宿主与本地桌面宿主，供诊断看连着哪些页面。
static HOSTS: Mutex<Vec<std::sync::Weak<Remote>>> = Mutex::new(Vec::new());

/// 连着的页面：从哪来、断了多久、各开了几个终端、还有多少消息没发出去。
pub(crate) fn pages() -> Result<Vec<serde_json::Value>, String> {
    let hosts: Vec<Arc<Remote>> = crate::rt::peek(&HOSTS, |hosts| hosts.iter().filter_map(std::sync::Weak::upgrade).collect())?;
    let mut pages = Vec::new();
    for remote in hosts {
        let clients: Vec<_> =
            crate::rt::peek(&remote.clients, |clients| clients.iter().map(|(id, client)| (id.clone(), client.clone())).collect())?;
        for (id, client) in clients {
            pages.push(serde_json::json!({
                "page": short_id(&id),
                "from": crate::rt::peek(&client.peer, Clone::clone)?,
                "disconnectedMs": crate::rt::peek(&client.disconnected_at, |at| at.map(|at| at.elapsed().as_millis() as u64))?,
                "terminals": crate::rt::peek(&client.channels, HashMap::len)?,
                "queued": client.tx.max_capacity() - client.tx.capacity(),
                "lagged": client.lagged.load(Ordering::Relaxed),
            }));
        }
    }
    pages.sort_by_key(|page| page["page"].to_string());
    Ok(pages)
}

/// 有没有页面会收到这个事件：桌面窗口和远程浏览器都经这里订阅，没有订阅的就收不到。
/// 断线不久的也算，它可能正在重连。
pub(crate) fn has_listener(event: &str) -> bool {
    let hosts: Vec<Arc<Remote>> =
        HOSTS.lock().expect("remote hosts").iter().filter_map(std::sync::Weak::upgrade).collect();
    hosts.iter().any(|remote| remote.clients.lock().expect("remote clients").values().any(|client| client.listens(event)))
}

struct Remote {
    core: Arc<Core>,
    shell: Arc<dyn Shell>,
    clients: Mutex<HashMap<String, Arc<Client>>>,
    /// 已向宿主订阅的事件名；不退订，每个名字一个闭包。
    hooked: Mutex<HashSet<String>>,
    /// 当前密码哈希（用于校验密码与派生插件令牌）；`None` 时拒绝密码登录。
    session: std::sync::RwLock<Option<String>>,
    /// 会话令牌哈希盐（与 `keyring_store` 同步，热路径无锁计算）。
    salt: std::sync::RwLock<Option<String>>,
    /// 有效的多设备会话：`token_hash -> session_id`，与 `remote_sessions` 表同步。
    sessions: std::sync::RwLock<HashMap<String, String>>,
    /// 会话最近活跃写库节流表：`session_id -> 上次写库时刻`。
    last_touch: Mutex<HashMap<String, Instant>>,
    /// 登录防爆破计数器：`IpAddr -> 失败记录`。
    login_guard: Mutex<HashMap<IpAddr, LoginAttempt>>,
    /// 聚合事件 WebSocket 连接的撤销通知器：`(session_id, Notify)`。
    ws_mux_revokers: Mutex<Vec<(Option<String>, Arc<Notify>)>>,
    /// 本地桌面模式鉴权状态；非本地桌面宿主为 `None`。
    local_desktop: Option<Arc<LocalDesktopAuth>>,
    /// 本地桌面双向 DesktopRPC 枢纽；非本地桌面宿主为 `None`。
    desktop_rpc: Option<Arc<DesktopRpcHub>>,
}

/// 一个页面（shim 生成的随机 id）：事件流与调用去重。终端专线另是一个（`<页面 id>/term`）。
struct Client {
    /// 页面：事件（SSE 消息）；终端专线：终端包与输入确认。
    tx: mpsc::Sender<Bytes>,
    rx: Mutex<mpsc::Receiver<Bytes>>,
    /// 第几条连接：新连接接管队列，旧连接（可能已无声断开）随即结束。
    generation: AtomicU64,
    takeover: Notify,
    calls: Mutex<Calls>,
    sent: Mutex<Sent>,
    events: Mutex<HashSet<String>>,
    /// 页面能解 deflate-raw：之后 attach 的终端输出压缩发送。
    deflate: AtomicBool,
    /// 经设备 socket 连上的（另一台 Berth）：断线期间事件照旧排队，见 `TRUSTED_CLIENT_TTL`。
    trusted: AtomicBool,
    /// 是终端专线（`/__berth/term`）。
    terminal_line: bool,
    /// 终端专线：channel → 这路 attach 的输入状态。
    channels: Mutex<HashMap<u32, TermChannel>>,
    lagged: AtomicBool,
    disconnected_at: Mutex<Option<Instant>>,
    /// 绑定该连接的持久会话 ID（撤销会话时据此立即踢断）。
    session_id: Mutex<Option<String>>,
    /// 是否已被主动撤销。
    revoked: AtomicBool,
    /// 页面从哪来（`100.64.0.10 iOS Safari`）：页面日志带上它，多设备同时连着时分得清。
    peer: Mutex<Option<String>>,
    /// 这一页在用的目录监听（路径、要不要文件树与 Git）；页面没了就归还。
    watches: Mutex<Vec<(String, bool)>>,
}

tokio::task_local! {
    /// 正在执行的命令是哪一页发来的。
    static PAGE: Arc<Client>;
}

/// 当前命令那一页在用的目录监听；不是页面发来的（没带调用编号）为 `None`。
pub(crate) fn page_watches<R>(edit: impl FnOnce(&mut Vec<(String, bool)>) -> R) -> Option<R> {
    PAGE.try_with(|page| edit(&mut page.watches.lock().expect("client watches"))).ok()
}

/// 刷新、崩溃、被系统杀掉的页面不会自己来停监听。
impl Drop for Client {
    fn drop(&mut self) {
        let watches = std::mem::take(self.watches.get_mut().unwrap_or_else(PoisonError::into_inner));
        if watches.is_empty() {
            return;
        }
        crate::rt::spawn(async move {
            for (root, full) in watches {
                if let Err(error) = crate::workspace_state::stop_workspace_state_stream_core(root, full).await {
                    tracing::warn!("[remote] cannot stop watching for a closed page: {error}");
                }
            }
        });
    }
}

/// 页面的调用：页面 id 内调用 id 唯一；断线后页面用同一 id 重发。
#[derive(Default)]
struct Calls {
    /// 执行中：重发的请求等同一个结果。
    running: HashMap<u64, Vec<oneshot::Sender<Arc<Reply>>>>,
    done: VecDeque<(u64, Arc<Reply>)>,
    done_bytes: usize,
    /// 执行过的 id：结果已从 `done` 挤出时，重发据此回「请重试」而不是再执行一次。
    // ponytail: 每次调用留 8 字节，页面存活期间不清理；页面至多断线 `CLIENT_TTL` 后整体回收。
    seen: HashSet<u64>,
}

/// 一次调用的结果，可回放给重发的请求。
struct Reply {
    ok: bool,
    mime: &'static str,
    body: Bytes,
    took: Duration,
}

/// 发给这一页的数据消息（不含首条 `resumed`/`hello` 与心跳）：总条数与最近的若干条。
#[derive(Default)]
struct Sent {
    count: u64,
    recent: VecDeque<Bytes>,
    recent_bytes: usize,
}

impl Sent {
    fn record(&mut self, message: Bytes) {
        self.count += 1;
        self.recent_bytes += message.len();
        self.recent.push_back(message);
        while self.recent_bytes > SENT_KEEP_BYTES {
            let Some(old) = self.recent.pop_front() else {
                break;
            };
            self.recent_bytes -= old.len();
        }
    }

    /// 页面已收 `received` 条：返回还没到它手里的那些；缺口已不在保留范围内时返回 None。
    fn missing(&self, received: u64) -> Option<Vec<Bytes>> {
        let gap = usize::try_from(self.count.checked_sub(received)?).ok()?;
        let start = self.recent.len().checked_sub(gap)?;
        Some(self.recent.range(start..).cloned().collect())
    }
}

/// 启动远程访问：监听地址按设置页（`listen`）绑定，可在运行中改（命令 `get_remote_access` /
/// `update_remote_access`，见 [`routes`]）。每个 [`Core`] 只启动一次。
pub async fn host(core: Arc<Core>, shell: Arc<dyn Shell>) {
    let conn = core.db.conn.clone();
    let remote = Arc::new(Remote {
        core: core.clone(),
        shell,
        clients: Mutex::default(),
        hooked: Mutex::default(),
        session: std::sync::RwLock::default(),
        salt: std::sync::RwLock::default(),
        sessions: std::sync::RwLock::default(),
        last_touch: Mutex::default(),
        login_guard: Mutex::default(),
        ws_mux_revokers: Mutex::default(),
        local_desktop: None,
        desktop_rpc: None,
    });
    HOSTS.lock().expect("remote hosts").push(Arc::downgrade(&remote));
    tokio::spawn(reap(remote.clone()));
    tokio::spawn(sync_sessions_loop(remote.clone()));
    let settings = match listen::load(&conn).await {
        Ok(settings) => settings,
        Err(error) => {
            tracing::warn!("[remote] load settings: {error}");
            listen::RemoteAccessSettings::default()
        }
    };
    #[cfg(unix)]
    tokio::spawn(device_socket(remote.clone()));
    let listeners = Arc::new(listen::Listeners::new(remote, conn));
    if core.remote.set(listeners.clone()).is_err() {
        tracing::warn!("[remote] already hosted for this core");
        return;
    }
    listeners.apply(&settings).await;
}

/// 启动本地桌面模式宿主：强制仅绑定 `127.0.0.1:0`，不扩大远程监听。
/// 返回实际监听端口、一次性 `bootstrap_token` 与 DesktopRPC 专用 `rpc_token`。
pub async fn host_local_desktop(
    core: Arc<Core>,
    shell: Arc<dyn Shell>,
) -> std::io::Result<LocalDesktopHandle> {
    host_local_desktop_with_rpc(core, shell, Arc::new(DesktopRpcHub::new())).await
}

/// 启动本地桌面模式宿主，并复用调用方预先构造的 [`DesktopRpcHub`]（便于与 Shell / control 共享）。
pub async fn host_local_desktop_with_rpc(
    core: Arc<Core>,
    shell: Arc<dyn Shell>,
    desktop_rpc: Arc<DesktopRpcHub>,
) -> std::io::Result<LocalDesktopHandle> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let (local_auth, bootstrap_token, rpc_token, plugin_token) = LocalDesktopAuth::new();
    let remote = Arc::new(Remote {
        core: core.clone(),
        shell,
        clients: Mutex::default(),
        hooked: Mutex::default(),
        session: std::sync::RwLock::default(),
        salt: std::sync::RwLock::default(),
        sessions: std::sync::RwLock::default(),
        last_touch: Mutex::default(),
        login_guard: Mutex::default(),
        ws_mux_revokers: Mutex::default(),
        local_desktop: Some(local_auth),
        desktop_rpc: Some(desktop_rpc.clone()),
    });
    HOSTS.lock().expect("remote hosts").push(Arc::downgrade(&remote));
    tokio::spawn(reap(remote.clone()));
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    tokio::spawn(accept_loop_local_desktop(listener, remote, shutdown_rx));
    Ok(LocalDesktopHandle {
        port,
        bootstrap_token,
        rpc_token,
        plugin_token,
        desktop_rpc,
        shutdown_tx: Some(shutdown_tx),
    })
}

async fn accept_loop_local_desktop(
    listener: tokio::net::TcpListener,
    remote: Arc<Remote>,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    loop {
        tokio::select! {
            _ = &mut shutdown_rx => {
                break;
            }
            accepted = listener.accept() => {
                let Ok((socket, peer)) = accepted else {
                    continue;
                };
                if !peer.ip().is_loopback() {
                    continue;
                }
                let _ = socket.set_nodelay(true);
                limit_unsent(&socket);
                let remote = remote.clone();
                tokio::spawn(serve_connection(
                    socket,
                    remote,
                    ConnInfo {
                        trusted: false,
                        is_tls: false,
                        peer_ip: Some(peer.ip()),
                    },
                ));
            }
        }
    }
}

/// 远程访问设置：没启动（启动早期）时报「正在启动」。
fn listeners(core: &Core) -> Result<&Arc<listen::Listeners>, AppCommandError> {
    core.remote
        .get()
        .ok_or_else(|| AppCommandError::task_execution_failed("Remote access is starting"))
}

/// 是否有至少一个远程浏览器页面当前在线（不含终端专线与设备 socket 连接）。
/// 无头宿主 `berth serve` 用它向 `control.sock` 报告「主窗口」是否可见。
pub fn has_connected_client(core: &Core) -> bool {
    core.remote
        .get()
        .is_some_and(|listeners| listeners.has_connected_client())
}

impl Remote {
    pub(super) fn has_connected_client(&self) -> bool {
        let clients = self.clients.lock().expect("remote clients");
        clients.values().any(|client| {
            !client.terminal_line
                && !client.trusted.load(Ordering::Relaxed)
                && client
                    .disconnected_at
                    .lock()
                    .expect("client disconnected_at")
                    .is_none()
        })
    }

    /// 从数据库重新同步有效会话，并将已失效会话的活跃连接立即踢下线。
    pub(super) async fn refresh_sessions(&self, conn: &sea_orm::DatabaseConnection) {
        let Ok(active) = listen::active_session_hashes(conn).await else {
            return;
        };
        let valid_ids: HashSet<String> = active.values().cloned().collect();
        *self.sessions.write().expect("remote sessions") = active;
        let clients = self.clients.lock().expect("remote clients");
        for client in clients.values() {
            if client.trusted.load(Ordering::Relaxed) {
                continue;
            }
            if let Some(sid) = client.session_id.lock().expect("client session_id").as_deref() {
                if !valid_ids.contains(sid) {
                    client.revoke();
                }
            }
        }
        drop(clients);
        let mut revokers = self.ws_mux_revokers.lock().expect("ws_mux_revokers");
        revokers.retain(|(sid, notify)| {
            if let Some(sid) = sid.as_deref() {
                if !valid_ids.contains(sid) {
                    notify.notify_waiters();
                    return false;
                }
            }
            true
        });
    }

    /// 立即断开指定会话绑定的全部活跃 SSE/WS 连接。
    pub(super) fn disconnect_session(&self, session_id: &str) {
        let clients = self.clients.lock().expect("remote clients");
        for client in clients.values() {
            if client
                .session_id
                .lock()
                .expect("client session_id")
                .as_deref()
                == Some(session_id)
            {
                client.revoke();
            }
        }
        drop(clients);
        let mut revokers = self.ws_mux_revokers.lock().expect("ws_mux_revokers");
        revokers.retain(|(sid, notify)| {
            if sid.as_deref() == Some(session_id) {
                notify.notify_waiters();
                false
            } else {
                true
            }
        });
    }

    /// 立即断开全部浏览器客户端连接（不影响受信任的设备 socket）。
    pub(super) fn revoke_all_clients(&self) {
        let clients = self.clients.lock().expect("remote clients");
        for client in clients.values() {
            if !client.trusted.load(Ordering::Relaxed) {
                client.revoke();
            }
        }
        drop(clients);
        let mut revokers = self.ws_mux_revokers.lock().expect("ws_mux_revokers");
        for (_, notify) in revokers.drain(..) {
            notify.notify_waiters();
        }
    }

    fn register_session_in_memory(&self, raw_token: &str, session_id: &str) {
        let Some(salt) = self.salt.read().expect("remote salt").clone() else {
            return;
        };
        let hash = listen::hash_session_token(&salt, raw_token);
        self.sessions
            .write()
            .expect("remote sessions")
            .insert(hash, session_id.to_owned());
    }

    /// 是否存在仍在线的非受信任浏览器连接（含终端专线与聚合 WS），用于决定是否需要定期查库同步撤销状态。
    /// 已断线但尚在 `CLIENT_TTL` 宽限期内的客户端不计入，避免无活跃浏览器时每 1.5s 空转查库。
    fn has_active_browser_session(&self) -> bool {
        let has_c = {
            let clients = self.clients.lock().expect("remote clients");
            clients.values().any(|client| {
                !client.trusted.load(Ordering::Relaxed)
                    && client
                        .disconnected_at
                        .lock()
                        .expect("client disconnected_at")
                        .is_none()
            })
        };
        has_c || !self.ws_mux_revokers.lock().expect("ws_mux_revokers").is_empty()
    }

    fn register_ws_revoker(&self, session_id: Option<String>) -> Arc<Notify> {
        let notify = Arc::new(Notify::new());
        self.ws_mux_revokers
            .lock()
            .expect("ws_mux_revokers")
            .push((session_id, notify.clone()));
        notify
    }

    fn unregister_ws_revoker(&self, notify: &Arc<Notify>) {
        self.ws_mux_revokers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(_, existing)| !Arc::ptr_eq(existing, notify));
    }
}

/// 聚合事件 / 浏览器流 WebSocket 撤销通知器的 RAII 守卫：
/// 无论正常退出、提前 return、任务取消还是 panic，Drop 时都会自动注销，避免泄漏 `ws_mux_revokers`。
struct WsRevokerGuard {
    remote: Arc<Remote>,
    notify: Arc<Notify>,
}

impl WsRevokerGuard {
    fn new(remote: &Arc<Remote>, session_id: Option<String>) -> Self {
        let notify = remote.register_ws_revoker(session_id);
        Self {
            remote: remote.clone(),
            notify,
        }
    }

    fn notify(&self) -> &Arc<Notify> {
        &self.notify
    }
}

impl Drop for WsRevokerGuard {
    fn drop(&mut self) {
        self.remote.unregister_ws_revoker(&self.notify);
    }
}

pub(crate) fn routes(table: &mut crate::router::Table) {
    use listen::RemoteAccessSettings;
    crate::routes! { table;
        get_remote_access(core) => async { listeners(&core)?.status().await };
        // `password`：不传不改，空串清除（清除后不再监听）。
        update_remote_access(core, settings: RemoteAccessSettings, password: Option<String>) =>
            async { listeners(&core)?.update(settings, password).await };
        create_remote_pairing(core, device_name: Option<String>) =>
            async { listeners(&core)?.create_pairing(device_name).await };
        revoke_remote_session(core, session_id: String) =>
            async { listeners(&core)?.revoke_session(&session_id).await };
        revoke_all_remote_sessions(core) =>
            async { listeners(&core)?.revoke_all_sessions().await };
    }
}

/// 设备窗口的入口：数据目录下仅本用户可读写的 Unix socket，另一台设备经 `ssh -L` 转发进来。
/// 能连上就已过了本用户的 SSH 认证，所以免登录；不设访问密码也监听。明文（h2c / h1）。
#[cfg(unix)]
async fn device_socket(remote: Arc<Remote>) {
    use std::os::unix::fs::PermissionsExt;
    let path = remote.core.data_dir.join(DEVICE_SOCKET);
    let _ = std::fs::remove_file(&path);
    let listener = match tokio::net::UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(error) => {
            tracing::warn!("[remote] bind {}: {error}", path.display());
            return;
        }
    };
    // ponytail: bind 与改权限之间有极短窗口；数据目录本身属于本用户。
    if let Err(error) = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)) {
        tracing::warn!("[remote] chmod {}: {error}", path.display());
        return;
    }
    loop {
        if let Ok((socket, _)) = listener.accept().await {
            small_send_buffer(&socket);
            tokio::spawn(serve_connection(
                socket,
                remote.clone(),
                ConnInfo {
                    trusted: true,
                    is_tls: false,
                    peer_ip: None,
                },
            ));
        }
    }
}

/// 一个监听地址的接受循环（支持纯 HTTP 与可选 TLS）；任务被 abort 时只停接受新连接。
async fn accept_loop(
    listener: tokio::net::TcpListener,
    remote: Arc<Remote>,
    tls: Option<Arc<listen::Tls>>,
) {
    loop {
        let Ok((socket, peer)) = listener.accept().await else {
            continue;
        };
        // 终端回显一个字节也立刻发，不等 Nagle 攒包。
        let _ = socket.set_nodelay(true);
        limit_unsent(&socket);
        drop_when_stuck(&socket, SEND_STUCK);
        let remote = remote.clone();
        let peer_ip = Some(peer.ip());
        match &tls {
            Some(tls) => {
                let acceptor = tls.acceptor();
                tokio::spawn(async move {
                    if let Ok(Ok(stream)) =
                        tokio::time::timeout(TLS_HANDSHAKE, acceptor.accept(socket)).await
                    {
                        serve_connection(
                            stream,
                            remote,
                            ConnInfo {
                                trusted: false,
                                is_tls: true,
                                peer_ip,
                            },
                        )
                        .await;
                    }
                });
            }
            None => {
                tokio::spawn(serve_connection(
                    socket,
                    remote,
                    ConnInfo {
                        trusted: false,
                        is_tls: false,
                        peer_ip,
                    },
                ));
            }
        }
    }
}

/// 设备 socket 的发送缓冲压小：节点按链路节奏读，读不动时这里的写就阻塞，h2 的按流轮转
/// （大响应与小响应、事件交替）才起作用；默认缓冲会先吞下几百 KB 再排进链路。
#[cfg(unix)]
fn small_send_buffer(socket: &tokio::net::UnixStream) {
    use std::os::fd::AsRawFd;
    let size = UNSENT_BYTES as libc::c_int;
    // SAFETY: fd 在 socket 存活期间有效，参数是指向 c_int 的指针与其长度。
    let _ = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_SNDBUF,
            std::ptr::addr_of!(size).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
}

/// 一条连接上的 HTTP：h2（命令、事件、静态资源）或 h1（纯 HTTP / WebSocket 升级）。
/// `conn.trusted` 的连接（设备 socket）免登录。
async fn serve_connection<S>(socket: S, remote: Arc<Remote>, conn: ConnInfo)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let service = service_fn(move |request| {
        let remote = remote.clone();
        async move { Ok::<_, Infallible>(handle(&remote, request, conn).await) }
    });
    let mut builder = auto::Builder::new(TokioExecutor::new());
    builder
        .http2()
        .timer(TokioTimer::new())
        .initial_connection_window_size(RECV_WINDOW)
        .initial_stream_window_size(RECV_WINDOW)
        .keep_alive_interval(H2_PING)
        .keep_alive_timeout(H2_PING_TIMEOUT);
    let _ = builder
        .serve_connection_with_upgrades(TokioIo::new(socket), service)
        .await;
}

/// 内核里没发出的数据最多留 `UNSENT_BYTES`，其余留在 h2 的流队列。不限时内核发送缓冲可涨到
/// 4MB，在 ~200kbps 的链路上要排几分钟：按流轮转失效，宿主 8ms 的命令浏览器等了 26s。
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn limit_unsent(socket: &tokio::net::TcpStream) {
    #[cfg(target_os = "linux")]
    use libc::TCP_NOTSENT_LOWAT;
    // libc crate 没给 apple 导出；值取自 macOS `<netinet/tcp.h>`。
    #[cfg(target_os = "macos")]
    const TCP_NOTSENT_LOWAT: libc::c_int = 0x201;
    tcp_option(socket, TCP_NOTSENT_LOWAT, UNSENT_BYTES as libc::c_int, "TCP_NOTSENT_LOWAT");
}

/// 发出的数据这么久没有一点被对方收下就断开。手机挂起页面后连接还在、却不再收，默认要等系统重传
/// 约 17 分钟才报错：这期间写一直卡着，宿主当它连着，消息攒满队列。看的是有没有进展，慢但在收的
/// 不会断；h2 自己有 PING，WebSocket 只能靠它。
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn drop_when_stuck(socket: &tokio::net::TcpStream, after: Duration) {
    #[cfg(target_os = "linux")]
    let (option, value) = (libc::TCP_USER_TIMEOUT, after.as_millis());
    // 同样的作用，单位是秒；值取自 macOS `<netinet/tcp.h>` 的 `TCP_RXT_CONNDROPTIME`。
    #[cfg(target_os = "macos")]
    let (option, value) = (0x80, after.as_secs());
    tcp_option(socket, option, value as libc::c_int, "send timeout");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn tcp_option(socket: &tokio::net::TcpStream, option: libc::c_int, value: libc::c_int, name: &str) {
    use std::os::fd::AsRawFd;
    // SAFETY: fd 在 socket 存活期间有效，参数是指向 c_int 的指针与其长度。
    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::IPPROTO_TCP,
            option,
            std::ptr::addr_of!(value).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if result != 0 {
        tracing::warn!("[remote] {name} failed: {}", std::io::Error::last_os_error());
    }
}

// ponytail: Windows 没有这个选项，有 Windows 宿主的弱网实测再定。
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn limit_unsent(_socket: &tokio::net::TcpStream) {}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn drop_when_stuck(_socket: &tokio::net::TcpStream, _after: Duration) {}

/// 丢掉断线太久的页面：接收端随之释放，挂在上面的终端推流发送失败后 detach。
async fn reap(remote: Arc<Remote>) {
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let mut clients = remote.clients.lock().expect("remote clients");
        clients.retain(|_, client| !client.expired());
    }
}

/// 定期同步 SQLite 中的有效会话表：确保 CLI 跨进程撤销设备会话在 2 秒内强制断开其连接。
async fn sync_sessions_loop(remote: Arc<Remote>) {
    loop {
        tokio::time::sleep(SESSION_SYNC_INTERVAL).await;
        if remote.has_active_browser_session() {
            remote.refresh_sessions(&remote.core.db.conn).await;
        }
    }
}

impl Client {
    fn new(terminal_line: bool) -> Self {
        let (tx, rx) = mpsc::channel(if terminal_line {
            TERMINAL_QUEUE
        } else {
            EVENT_QUEUE
        });
        Client {
            tx,
            rx: Mutex::new(rx),
            generation: AtomicU64::new(0),
            takeover: Notify::new(),
            calls: Mutex::default(),
            sent: Mutex::default(),
            events: Mutex::default(),
            deflate: AtomicBool::new(false),
            trusted: AtomicBool::new(false),
            terminal_line,
            channels: Mutex::default(),
            lagged: AtomicBool::new(false),
            disconnected_at: Mutex::new(Some(Instant::now())),
            session_id: Mutex::new(None),
            revoked: AtomicBool::new(false),
            peer: Mutex::new(None),
            watches: Mutex::default(),
        }
    }

    fn set_session_id(&self, sid: Option<String>) {
        if let Some(sid) = sid {
            *self.session_id.lock().expect("client session_id") = Some(sid);
        }
        self.revoked.store(false, Ordering::Relaxed);
    }

    fn revoke(&self) {
        self.revoked.store(true, Ordering::Relaxed);
        self.takeover.notify_waiters();
    }

    /// 断线多久了；连着时为 None。
    fn away_for(&self) -> Option<Duration> {
        self.disconnected_at
            .lock()
            .expect("client disconnected_at")
            .map(|since| since.elapsed())
    }

    /// 断线太久，该丢弃了。
    fn expired(&self) -> bool {
        let ttl = if self.trusted.load(Ordering::Relaxed) {
            TRUSTED_CLIENT_TTL
        } else {
            CLIENT_TTL
        };
        self.away_for().is_some_and(|away| away > ttl)
    }

    /// 订阅了这个事件，而且连着或断线不久。
    fn listens(&self, event: &str) -> bool {
        self.events.lock().expect("client events").contains(event)
            && self.away_for().is_none_or(|away| away <= EVENT_GRACE)
    }

    /// 这一页要不要收这条事件：断线超过 `EVENT_GRACE` 的浏览器页不再排队，记下错过了，重连时 `resumed: false`。
    fn takes_event(&self, event: &str) -> bool {
        if !self.events.lock().expect("client events").contains(event) {
            return false;
        }
        let gone = !self.trusted.load(Ordering::Relaxed)
            && self.away_for().is_some_and(|away| away > EVENT_GRACE);
        if gone {
            self.lagged.store(true, Ordering::Relaxed);
        }
        !gone
    }

    fn queue_event(&self, message: Bytes) {
        if self.tx.try_send(message).is_err() {
            self.lagged.store(true, Ordering::Relaxed);
        }
    }

    /// 新连接接管这一页（旧连接随即结束）：返回第几条连接、宿主是否还保有这一页的状态、要补发的消息。
    /// 不保有（宿主重启、页面掉线太久被回收、断线期间溢出、旧连接上丢的已补不回）且页面之前连上过时，
    /// 页面整页重载。最后一项是这条连接从第几条之后发起：续不上时页面按它重新计数，否则页面拿着旧宿主的
    /// 条数，之后每次重连都对不上（一直 `resumed: false`，或者条数凑巧够了就补错内容）。
    fn connect(&self, received: u64) -> (u64, bool, Vec<Bytes>, u64) {
        self.takeover.notify_waiters();
        let generation = {
            // 与 `disconnect` 同在这把锁里改：旧连接不会在新连接接上之后才标记断线
            let mut disconnected_at = self.disconnected_at.lock().expect("client disconnected_at");
            *disconnected_at = None;
            self.generation.fetch_add(1, Ordering::SeqCst) + 1
        };
        let lagged = self.lagged.swap(false, Ordering::Relaxed);
        let (missing, count) = {
            let sent = self.sent.lock().expect("client sent");
            (sent.missing(received), sent.count)
        };
        let resumed = generation > 1 && !lagged && missing.is_some();
        let missing = missing.unwrap_or_default();
        let from = count - missing.len() as u64;
        (generation, resumed, missing, from)
    }

    /// 连接结束；被新连接接管的不算断线。
    fn disconnect(&self, generation: u64) -> bool {
        let mut disconnected_at = self.disconnected_at.lock().expect("client disconnected_at");
        if self.generation.load(Ordering::SeqCst) != generation {
            return false;
        }
        *disconnected_at = Some(Instant::now());
        true
    }

    fn next_outgoing(&self) -> impl Future<Output = Option<Bytes>> + '_ {
        std::future::poll_fn(move |cx| self.rx.lock().expect("client rx").poll_recv(cx))
    }

    /// 一次调用结束：叫醒等它的请求，结果留给之后的重发。
    fn finish(&self, id: u64, reply: Arc<Reply>) {
        let mut calls = self.calls.lock().expect("client calls");
        let waiters = calls.running.remove(&id).unwrap_or_default();
        let size = reply.body.len();
        if size <= DONE_MAX_BYTES {
            while calls.done_bytes + size > DONE_MAX_BYTES {
                let Some((_, old)) = calls.done.pop_front() else {
                    break;
                };
                calls.done_bytes -= old.body.len();
            }
            calls.done_bytes += size;
            calls.done.push_back((id, reply.clone()));
        }
        drop(calls);
        for waiter in waiters {
            let _ = waiter.send(reply.clone());
        }
    }
}

/// 按调用 id 只执行一次：执行中的等同一个结果，已完成的回放；结果已不在的回「请重试」。
/// 执行在单独的任务里：页面中止请求（流被重置）时执行照常完成，结果留给可能的重发。
async fn once<F>(client: Arc<Client>, id: u64, run: F) -> Arc<Reply>
where
    F: Future<Output = Reply> + Send + 'static,
{
    let (tx, rx) = oneshot::channel();
    {
        let mut calls = client.calls.lock().expect("client calls");
        if let Some((_, reply)) = calls.done.iter().find(|(done, _)| *done == id) {
            return reply.clone();
        }
        if let Some(waiters) = calls.running.get_mut(&id) {
            waiters.push(tx);
        } else if !calls.seen.insert(id) {
            return Arc::new(failed(
                "The connection dropped before the reply arrived; retry.",
            ));
        } else {
            calls.running.insert(id, vec![tx]);
            let client = client.clone();
            tokio::spawn(async move {
                let reply = Arc::new(run.await);
                client.finish(id, reply);
            });
        }
    }
    rx.await
        .unwrap_or_else(|_| Arc::new(failed("The command was dropped without a response.")))
}

fn failed(message: &str) -> Reply {
    Reply {
        ok: false,
        mime: JSON_MIME,
        body: serde_json::to_vec(message).unwrap_or_default().into(),
        took: Duration::ZERO,
    }
}

impl Remote {
    fn client(&self, id: &str) -> Arc<Client> {
        self.clients
            .lock()
            .expect("remote clients")
            .entry(id.to_owned())
            .or_insert_with(|| Arc::new(Client::new(id.ends_with("/term"))))
            .clone()
    }

    /// 页面的线路连上时记下它从哪来；第一次见或换了来源（换网络、换设备）记一条。
    fn note_page(&self, page: &str, ip: Option<IpAddr>, headers: &HeaderMap) {
        let ua = headers
            .get(header::USER_AGENT)
            .and_then(|value| value.to_str().ok())
            .map(short_agent)
            .unwrap_or("?");
        // 没有 IP 的是经设备 socket（`remote.sock`）连上的另一台 Berth；远程浏览器经它中转时带着中转机名
        let from = match ip {
            Some(ip) => ip.to_string(),
            None => headers
                .get(VIA_HEADER)
                .and_then(|value| value.to_str().ok())
                .map(via_name)
                .filter(|name| !name.is_empty())
                .map_or_else(|| "socket".to_owned(), |name| format!("via {name}")),
        };
        let label = format!("{from} {ua}");
        let client = self.client(page);
        let mut peer = client.peer.lock().expect("client peer");
        if peer.as_deref() == Some(label.as_str()) {
            return;
        }
        // 与页面的 drop / reconnected 同级：日志默认只留 warn，记成 info 就看不到了
        tracing::warn!(
            target: crate::logging::REMOTE_PAGE_TARGET,
            "[remote] page {} connected from {label}",
            short_id(page)
        );
        *peer = Some(label);
    }

    fn subscribe(self: &Arc<Self>, client: &Client, mut events: HashSet<String>) {
        // 页面传来的名字不可信：只收字母数字与 `-/:_`（原 Tauri 壳对 `.` 等字符直接 panic，持锁时
        // 会毒化 `hooked`）。宿主事件名都在这个字符集内，其余名字本机也收不到，丢掉即可。
        events.retain(|event| {
            event
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '/' | ':' | '_'))
        });
        let mut hooked = self.hooked.lock().expect("remote hooked");
        for event in &events {
            if hooked.insert(event.clone()) {
                let remote = self.clone();
                let name = event.clone();
                self.shell.listen(
                    event,
                    Box::new(move |payload| remote.broadcast(&name, payload)),
                );
            }
        }
        *client.events.lock().expect("client events") = events;
    }

    fn broadcast(&self, event: &str, payload: &str) {
        let compacted = compact_large_remote_event(event, payload);
        let effective_payload = compacted.as_deref().unwrap_or(payload);
        let line = format!(
            "{{\"e\":{},\"p\":{}}}",
            serde_json::to_string(event).unwrap_or_default(),
            if effective_payload.is_empty() {
                "null"
            } else {
                effective_payload
            }
        );
        if line.len() > LARGE_EVENT_BYTES {
            // 事件整条发、不切块：慢链路上一条大事件会让后面的事件都等它
            tracing::warn!("[remote] large event {event}: {} bytes", line.len());
        }
        let line = Bytes::from(line);
        for client in self.clients.lock().expect("remote clients").values() {
            if client.takes_event(event) {
                client.queue_event(line.clone());
            }
        }
    }
}

/// 远程 SSE 推送保护：超大 `folder://workspace-state-event`（如整棵目录树替换）不走未压缩 SSE，
/// 改发同 seq 的轻量 `requires_resync: true` 信号，由前端按需走 HTTP/2 压缩快照补齐。
fn compact_large_remote_event(event: &str, payload: &str) -> Option<String> {
    if event != "folder://workspace-state-event"
        || payload.len() <= REMOTE_WORKSPACE_EVENT_COMPACT_BYTES
    {
        return None;
    }
    #[derive(serde::Deserialize)]
    struct WorkspaceEventHeader {
        root_path: String,
        seq: u64,
        version: u16,
        kind: String,
    }
    let header: WorkspaceEventHeader = serde_json::from_str(payload).ok()?;
    serde_json::to_string(&serde_json::json!({
        "root_path": header.root_path,
        "seq": header.seq,
        "version": header.version,
        "kind": header.kind,
        "payload": [],
        "requires_resync": true,
        "changed_paths": [],
    }))
    .ok()
}

/// 本机 webview 的源：正式版 Electron 的应用协议 `berth-app://app`（`electron/main.cjs` 注册），
/// dev 是 Next dev server。设备页面的事件流与终端专线从这里跨源直连回环端口。
const WEBVIEW_ORIGINS: &[&str] = &["berth-app://app"];
const DEV_ORIGIN: &str = "http://localhost:3000";

/// 浏览器带来的 `Origin` 是否可信。没有 `Origin` 的是非浏览器客户端（宿主代发的设备请求、
/// reqwest、CLI），放行；有就只认：与请求自身 `Host` 同源、本机 webview、证书里的主机名（https）。
/// 同 IP 不同端口的页面不算同源——cookie 的同站判断不看端口，这里要看。
fn origin_allowed(origin: Option<&str>, host: Option<&str>, cert_hostnames: &[String]) -> bool {
    let Some(origin) = origin else {
        return true;
    };
    if WEBVIEW_ORIGINS.contains(&origin) || (cfg!(debug_assertions) && origin == DEV_ORIGIN) {
        return true;
    }
    let Some((scheme, authority)) = origin.split_once("://") else {
        return false;
    };
    if host.is_some_and(|host| host.eq_ignore_ascii_case(authority)) {
        return true;
    }
    // 证书主机名可能经反向代理访问（`Host` 被改写、端口不同），只认 https。
    let name = authority.rsplit_once(':').map_or(authority, |(name, _)| name);
    scheme == "https" && cert_hostnames.iter().any(|cert| cert.eq_ignore_ascii_case(name))
}

/// 不可信 `Origin` 的请求记一条日志，同一 (origin, path) 只记一次。
// ponytail: 当前只记录、照常放行；观察一个 dev 周期确认无误报后改为拒绝，并把 trusted 响应的
// `Access-Control-Allow-Origin: *` 收为回显允许的 origin。去重表满 256 条就清空重来。
fn check_origin(request: &Request<Incoming>, path: &str, trusted: bool) {
    let headers = request.headers();
    let origin = headers.get(header::ORIGIN).and_then(|value| value.to_str().ok());
    // h2 没有 `Host` 头，取 `:authority`。
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .or_else(|| request.uri().authority().map(|authority| authority.as_str()));
    if origin_allowed(origin, host, &listen::cert_hostnames()) {
        return;
    }
    // 沙箱 iframe 内的插件页属于不透明源（`Origin: null`），取 `/__berth/plugin/<token>/...`
    // 资源本身由 URL 令牌鉴权，属正常行为，不记告警。
    if path.starts_with("/__berth/plugin/") && origin == Some("null") {
        return;
    }
    // 插件页地址里带令牌，不进日志。
    let path = if path.starts_with("/__berth/plugin/") {
        "/__berth/plugin/*"
    } else {
        path
    };
    static SEEN: Mutex<Option<HashSet<(String, String)>>> = Mutex::new(None);
    let origin = origin.unwrap_or_default();
    let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    let seen = seen.get_or_insert_with(HashSet::new);
    if seen.len() >= 256 {
        seen.clear();
    }
    if !seen.insert((origin.to_owned(), path.to_owned())) {
        return;
    }
    let websocket = headers
        .get(header::UPGRADE)
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"));
    tracing::warn!(
        "[remote] untrusted origin {origin} path={path} trusted={trusted} websocket={websocket} host={}",
        host.unwrap_or_default()
    );
}

fn allowed_local_desktop_origin(origin: &str) -> bool {
    origin == "berth-app://app"
        || origin == "http://127.0.0.1"
        || origin == "http://localhost"
        || origin.starts_with("http://127.0.0.1:")
        || origin.starts_with("http://localhost:")
}

/// 本机桌面页面的 CORS 预检应答（Origin 已校验）。允许的头固定为 `*, Authorization`：命令请求带
/// `berth-h-*`、`if-none-match` 等随调用变化的头组合，回显请求头时缓存只覆盖那一种组合，换一种就再预检一次。
/// `*` 只对不带凭据的请求生效（渲染进程的 fetch / EventSource 都不带凭据），`Authorization` 不受 `*` 覆盖，单列。
fn local_preflight() -> Response<Body> {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, HEAD, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "*, Authorization")
        .header(header::ACCESS_CONTROL_MAX_AGE, "7200")
        .body(empty())
        .unwrap_or_default()
}

fn attach_local_desktop_cors(response: &mut Response<Body>, origin: &str) {
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        return;
    }
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
    }
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
        HeaderValue::from_static("true"),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("ETag, Server-Timing, Content-Type, X-Berth-Background"),
    );
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
}

#[derive(Deserialize)]
struct LocalSessionRequest {
    #[serde(rename = "bootstrapToken")]
    bootstrap_token: Option<String>,
}

async fn exchange_local_session(
    auth: &LocalDesktopAuth,
    request: Request<Incoming>,
) -> Response<Body> {
    if request.method() != Method::POST {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "POST only");
    }
    let header_token = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::to_owned);
    let Some(body) = read_body(request, 16 * 1024).await else {
        return plain(StatusCode::PAYLOAD_TOO_LARGE, "too large");
    };
    let body_token = if body.is_empty() {
        None
    } else {
        serde_json::from_slice::<LocalSessionRequest>(&body)
            .ok()
            .and_then(|parsed| parsed.bootstrap_token)
    };
    let Some(candidate) = body_token.or(header_token) else {
        return plain(StatusCode::UNAUTHORIZED, "missing bootstrap token");
    };
    let Some(session_token) = auth.exchange(&candidate) else {
        return plain(StatusCode::UNAUTHORIZED, "invalid bootstrap token");
    };
    let payload = serde_json::json!({
        "sessionToken": session_token,
        "sessionId": "local-desktop",
    })
    .to_string();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, JSON_MIME)
        .header(header::CACHE_CONTROL, "no-store")
        .body(full(payload.into_bytes()))
        .unwrap_or_default()
}

async fn handle(remote: &Arc<Remote>, request: Request<Incoming>, conn: ConnInfo) -> Response<Body> {
    let is_local_loopback =
        remote.local_desktop.is_some() && conn.peer_ip.is_some_and(|ip| ip.is_loopback());
    let local_cors_origin = if is_local_loopback {
        request
            .headers()
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
            .filter(|origin| allowed_local_desktop_origin(origin))
            .map(str::to_owned)
    } else {
        None
    };

    if is_local_loopback
        && request.method() == Method::OPTIONS
        && request.uri().path().starts_with("/__berth/")
    {
        if let Some(origin) = local_cors_origin.as_deref() {
            let mut resp = local_preflight();
            attach_local_desktop_cors(&mut resp, origin);
            return resp;
        }
        return plain(StatusCode::FORBIDDEN, "origin not allowed");
    }

    let mut response = handle_inner(remote, request, conn).await;
    if let Some(origin) = local_cors_origin.as_deref() {
        attach_local_desktop_cors(&mut response, origin);
    }
    response
}

async fn handle_inner(
    remote: &Arc<Remote>,
    request: Request<Incoming>,
    conn: ConnInfo,
) -> Response<Body> {
    let trusted = conn.trusted;
    let path = request.uri().path().to_owned();
    if path == "/__berth/local-session" {
        if let Some(auth) = remote.local_desktop.as_deref() {
            if conn.peer_ip.is_some_and(|ip| ip.is_loopback()) {
                return exchange_local_session(auth, request).await;
            }
        }
        return plain(StatusCode::NOT_FOUND, "unknown endpoint");
    }
    if path == desktop_rpc::DESKTOP_RPC_PATH {
        if let (Some(auth), Some(hub)) = (
            remote.local_desktop.as_deref(),
            remote.desktop_rpc.as_ref(),
        ) {
            if conn.peer_ip.is_some_and(|ip| ip.is_loopback()) {
                if !auth.verify_rpc(request.headers()) {
                    return plain(StatusCode::UNAUTHORIZED, "invalid rpc token");
                }
                return desktop_rpc::upgrade(hub.clone(), request);
            }
        }
        return plain(StatusCode::NOT_FOUND, "unknown endpoint");
    }
    if !(remote.local_desktop.is_some() && conn.peer_ip.is_some_and(|ip| ip.is_loopback())) {
        check_origin(&request, &path, trusted);
    }
    if path == "/__berth/login" {
        return login(remote, request, conn).await;
    }
    if path == "/__berth/pair" {
        return pair(remote, request, conn).await;
    }
    // 插件页是不透明源，取自己的资源不带 cookie：靠地址里的令牌鉴权（本地桌面走专属 plugin_token，远程走 `plugin_token`）。
    if let Some(rest) = path.strip_prefix("/__berth/plugin/") {
        let (token, rest) = rest.split_once('/').unwrap_or((rest, ""));
        let local_plugin_authed = remote.local_desktop.as_deref().is_some_and(|auth| {
            conn.peer_ip.is_some_and(|ip| ip.is_loopback()) && auth.verify_plugin(token)
        });
        if !trusted && !local_plugin_authed && plugin_token(remote).as_deref() != Some(token) {
            return plain(StatusCode::UNAUTHORIZED, "sign in required");
        }
        if request.method() != Method::GET {
            return plain(StatusCode::METHOD_NOT_ALLOWED, "GET only");
        }
        let headers = request.headers().clone();
        return plugin_page(token, &format!("/{rest}"), &headers).await;
    }
    // 清单与图标由浏览器不带 cookie 地取（添加到主屏幕），放行；其余都要登录。
    let public = path == "/manifest.webmanifest" || path.starts_with("/icon");
    // 沙箱 iframe（不透明源）发出的跨源请求 Origin 恒为 "null"，严禁通过本地桌面会话鉴权。
    let opaque_origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        == Some("null");
    let local_desktop_authed = !opaque_origin
        && remote.local_desktop.as_deref().is_some_and(|auth| {
            conn.peer_ip.is_some_and(|ip| ip.is_loopback())
                && auth.verify_session(request.headers())
        });
    let session_id = if trusted {
        None
    } else if local_desktop_authed {
        Some("local-desktop".to_owned())
    } else {
        signed_in(remote, request.headers())
    };
    if !public && !trusted && session_id.is_none() {
        if request.method() == Method::GET && !path.starts_with("/__berth/") {
            return html(StatusCode::UNAUTHORIZED, LOGIN_PAGE);
        }
        return plain(StatusCode::UNAUTHORIZED, "sign in required");
    }
    if let Some(cmd) = path.strip_prefix("/__berth/invoke/") {
        let cmd = urlencoding::decode(cmd).map(|cmd| cmd.into_owned());
        return match cmd {
            Ok(cmd) => call(remote, request, cmd).await,
            Err(_) => plain(StatusCode::BAD_REQUEST, "invalid command"),
        };
    }
    if let Some(rest) = path.strip_prefix("/__berth/device/") {
        return device_line(request, rest).await;
    }
    let query = query(&request);
    match path.as_str() {
        "/__berth/events" => return events(remote, &request, &query, trusted, session_id),
        "/__berth/events-ws" => return events_ws(remote, request, trusted, session_id),
        "/__berth/rpc" => {
            if let Some(page) = query.get("client") {
                remote.note_page(page, conn.peer_ip, request.headers());
            }
            return rpc_ws(remote, request, session_id);
        }
        "/__berth/browser-stream" => {
            return browser_stream_ws(remote, request, &query, session_id);
        }
        "/__berth/term" => {
            return match query.get("client") {
                Some(client) => {
                    remote.note_page(client, conn.peer_ip, request.headers());
                    upgrade(
                    remote,
                    request,
                    format!("{client}/term"),
                    query.get("received").and_then(|value| value.parse().ok()).unwrap_or(0),
                    (query.get("z").is_some_and(|value| value == "1"), trusted),
                    session_id,
                    )
                }
                None => plain(StatusCode::BAD_REQUEST, "client is required"),
            };
        }
        "/__berth/ping" => return empty_response(StatusCode::NO_CONTENT),
        "/__berth/background" => return background_image(&request).await,
        "/__berth/subscribe" | "/__berth/log" => {
            if request.method() != Method::POST {
                return plain(StatusCode::METHOD_NOT_ALLOWED, "POST only");
            }
            let headers = request.headers().clone();
            let Some(body) = read_body(request, 1024 * 1024).await else {
                return plain(StatusCode::PAYLOAD_TOO_LARGE, "too large");
            };
            return log_or_subscribe(remote, &headers, &path, &query, &body);
        }
        _ => {}
    }
    // 不认识的接口不落到静态页：回 200 的页面会让旧版客户端把「没有这个接口」当成成功、反复重试。
    if path.starts_with("/__berth/") {
        return plain(StatusCode::NOT_FOUND, "unknown endpoint");
    }
    if request.method() != Method::GET {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "GET only");
    }
    let headers = request.headers().clone();
    // 静态导出的路由跳转先取 `<页面>.txt`（RSC 载荷），失败时 Next 整页导航到这个 URL，
    // 浏览器就把 `workspace.txt` 当文件下载。Next 的 RSC 请求（导航与预取）一律带 `RSC: 1`，
    // 不带的就是整页导航，送回页面本身；不靠 `Sec-Fetch-Dest`（老 iOS / App 内置浏览器不发）。
    if path.ends_with(".txt") && !headers.contains_key("rsc") {
        let page = path.trim_end_matches(".txt").trim_end_matches("index");
        return Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, if page.is_empty() { "/" } else { page })
            .body(empty())
            .unwrap_or_default();
    }
    let query = request
        .uri()
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    match remote.shell.asset(&path, &query, &headers).await {
        Ok((mime, mut bytes)) => {
            if mime.starts_with("text/html") {
                bytes = inject_shim(
                    bytes,
                    plugin_token(remote).as_deref().unwrap_or("-"),
                    remote.shell.headless(),
                    remote.shell.dev(),
                );
            }
            let immutable = immutable_asset(&path, remote.shell.dev());
            respond(
                &headers,
                StatusCode::OK,
                &mime,
                bytes.into(),
                immutable.then_some(path.as_str()),
            )
        }
        Err(error) => plain(StatusCode::NOT_FOUND, &error),
    }
}

fn query<B>(request: &Request<B>) -> HashMap<String, String> {
    parse_query(request.uri().query().unwrap_or_default())
}

fn parse_query(query: &str) -> HashMap<String, String> {
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect()
}

async fn read_body(request: Request<Incoming>, limit: usize) -> Option<Bytes> {
    http_body_util::Limited::new(request.into_body(), limit)
        .collect()
        .await
        .ok()
        .map(|body| body.to_bytes())
}

/// `POST /__berth/invoke/<命令>`：以桌面主窗口的身份执行，按 `Berth-Call` 去重。
async fn call(remote: &Arc<Remote>, request: Request<Incoming>, cmd: String) -> Response<Body> {
    if request.method() != Method::POST {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "POST only");
    }
    let headers = request.headers().clone();
    let Some(body) = read_body(request, MAX_BODY_BYTES).await else {
        return plain(
            StatusCode::PAYLOAD_TOO_LARGE,
            &format!("The request body exceeds {MAX_BODY_BYTES} bytes."),
        );
    };
    call_buffered(remote, headers, body, cmd).await
}

/// 命令的执行与回应（HTTP 与命令线 WebSocket 共用）：请求体已读完。
async fn call_buffered(
    remote: &Arc<Remote>,
    headers: HeaderMap,
    body: Bytes,
    cmd: String,
) -> Response<Body> {
    let text = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let json = text(header::CONTENT_TYPE.as_str()).is_some_and(|value| value.starts_with(JSON_MIME));
    let term = text("berth-term").map(|page| remote.client(&format!("{page}/term")));
    let mut forwarded = HeaderMap::new();
    for (name, value) in &headers {
        if let Some(name) = name.as_str().strip_prefix("berth-h-") {
            if let Ok(name) = HeaderName::from_bytes(name.as_bytes()) {
                forwarded.insert(name, value.clone());
            }
        }
    }
    let id = call_id(&headers);
    let name = id.as_ref().map(|(page, id)| format!("{}:{id}", short_id(page)));
    let from = id.as_ref().and_then(|(page, _)| remote.client(page).peer.lock().expect("client peer").clone());
    // 期间的日志都带上：哪次调用、哪个命令、从哪来。用 error 级别才不会被日志级别关掉。
    let span = tracing::error_span!(
        CALL_SPAN,
        id = name.as_deref(),
        command = %cmd,
        method = tracing::field::Empty,
        from = from.as_deref(),
    );
    let steps = Steps::new(name, cmd.clone(), from);
    let run = execute(remote.clone(), steps, term, cmd, json, forwarded, body).instrument(span.clone());
    let reply = match id {
        Some((page, id)) => {
            let client = remote.client(&page);
            once(client.clone(), id, PAGE.scope(client, run)).await
        }
        None => Arc::new(run.await),
    };
    let status = if reply.ok {
        StatusCode::OK
    } else {
        StatusCode::UNPROCESSABLE_ENTITY
    };
    let mut response = respond(&headers, status, reply.mime, reply.body.clone(), None);
    if let Ok(timing) = HeaderValue::from_str(&format!("host;dur={}", reply.took.as_millis())) {
        response
            .headers_mut()
            .insert(HeaderName::from_static("server-timing"), timing);
    }
    response
}

/// 日志里的页面 id：取 uuid 前 8 位，其后的线路后缀（`/term`）保留。
fn short_id(id: &str) -> String {
    let (page, line) = id.split_once('/').map_or((id, None), |(page, line)| (page, Some(line)));
    let page: String = page.chars().take(8).collect();
    match line {
        Some(line) => format!("{page}/{line}"),
        None => page,
    }
}

/// User-Agent 缩成「系统 浏览器」（只为看出是哪台设备）。
/// 远程浏览器经本机转到另一台设备的线路上，标明是哪台机器转来的（只用于对方日志）。
const VIA_HEADER: &str = "berth-via";

/// 主机名只留字母数字与 `-._`，截到 64 字符：拼进握手头、写进日志都安全。
fn via_name(host: &str) -> String {
    host.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
        .take(64)
        .collect()
}

fn short_agent(ua: &str) -> &'static str {
    let os = [
        ("iPhone", "iOS"),
        ("iPad", "iPadOS"),
        ("Android", "Android"),
        ("Macintosh", "macOS"),
        ("Windows", "Windows"),
        ("Linux", "Linux"),
    ]
    .into_iter()
    .find(|(needle, _)| ua.contains(needle))
    .map(|(_, name)| name);
    let browser = [
        ("Electron/", "Electron"),
        ("Edg/", "Edge"),
        ("Firefox/", "Firefox"),
        ("CriOS/", "Chrome"),
        ("Chrome/", "Chrome"),
        ("Safari/", "Safari"),
    ]
    .into_iter()
    .find(|(needle, _)| ua.contains(needle))
    .map(|(_, name)| name);
    match (os, browser) {
        (Some("iOS"), Some("Chrome")) => "iOS Chrome",
        (Some("iOS"), _) => "iOS Safari",
        (Some("iPadOS"), _) => "iPadOS Safari",
        (Some("Android"), _) => "Android Chrome",
        (Some("macOS"), Some("Electron")) => "macOS Electron",
        (Some("macOS"), Some("Chrome" | "Edge")) => "macOS Chrome",
        (Some("macOS"), Some("Firefox")) => "macOS Firefox",
        (Some("macOS"), _) => "macOS Safari",
        (Some("Windows"), Some("Firefox")) => "Windows Firefox",
        (Some("Windows"), Some("Electron")) => "Windows Electron",
        (Some("Windows"), _) => "Windows Chrome",
        (Some("Linux"), Some("Electron")) => "Linux Electron",
        (Some("Linux"), Some("Firefox")) => "Linux Firefox",
        (Some("Linux"), _) => "Linux Chrome",
        _ => "other",
    }
}

/// `Berth-Call: <页面 id>:<调用 id>`。
fn call_id(headers: &HeaderMap) -> Option<(String, u64)> {
    let (page, id) = headers.get("berth-call")?.to_str().ok()?.rsplit_once(':')?;
    Some((page.to_owned(), id.parse().ok()?))
}

/// `POST /__berth/subscribe`、`POST /__berth/log`（HTTP 与命令线 WebSocket 共用）。
/// 日志带 `Berth-Call` 时同一 id 只记一次：断线重发（含备用连接接管后重发）不重复记。
fn log_or_subscribe(
    remote: &Arc<Remote>,
    headers: &HeaderMap,
    path: &str,
    query: &HashMap<String, String>,
    body: &[u8],
) -> Response<Body> {
    if path == "/__berth/log" {
        // 哪个页面、从哪来：`page 8118d3a5 100.64.0.10 iOS Safari: …`（旧页面不带 id，只有 `page: …`）
        let mut who = String::new();
        if let Some((page, id)) = call_id(headers) {
            let client = remote.client(&page);
            if !client.calls.lock().expect("client calls").seen.insert(id) {
                return empty_response(StatusCode::NO_CONTENT);
            }
            who = format!(" {}", short_id(&page));
            let peer = client.peer.lock().expect("client peer").clone();
            if let Some(peer) = peer {
                who = format!("{who} {peer}");
            }
        }
        // 浏览器页面的未捕获错误、慢命令：远端（如 iPad/iPhone Safari）没有开发者工具可看。
        // 移动端息屏/切后台唤醒重连、断连排队假慢请求属正常传输生命周期，分流到
        // `berth_core::remote::transport` 的 debug 层（需要排查弱网时可在日志设置按 target 动态开启）。
        let text = String::from_utf8_lossy(body);
        if crate::logging::is_remote_lifecycle_page_log(&text) {
            tracing::debug!(target: "berth_core::remote::transport", "[remote] page{who}: {text}");
        } else if crate::logging::is_remote_line_page_log(&text) {
            tracing::warn!(target: crate::logging::REMOTE_PAGE_TARGET, "[remote] page{who}: {text}");
        } else {
            tracing::warn!("[remote] page{who}: {text}");
        }
    } else if let Some(client) = query.get("client") {
        let events: HashSet<String> = serde_json::from_slice(body).unwrap_or_default();
        remote.subscribe(&remote.client(client), events);
    }
    empty_response(StatusCode::NO_CONTENT)
}

/// 命令线 WebSocket 上一块回应的大小：多条回应轮流发，小回应不排在大文件后面（同 h2 的多路复用）。
const RPC_CHUNK: usize = 64 * 1024;
const RPC_FIRST: u8 = 1;
const RPC_LAST: u8 = 2;

/// `GET /__berth/rpc`：命令线 WebSocket。页面自己管这条连接（判活、卡住时另开备用竞速），
/// 不像 h2 那样由浏览器管、卡住了页面拆不掉。帧（大端，二进制）：
/// - 页面 → 宿主 `[u32 请求号][u32 头长][{"m","p","h"} JSON][请求体]`：`p` 是 `/__berth/invoke/<命令>`、
///   `/__berth/ping`、`/__berth/log`、`/__berth/subscribe?…`，与同名 HTTP 接口同义（`h` 即请求头）；
/// - 宿主 → 页面 `[u32 请求号][u8 标志][…]`：标志 1 = 首块，其后 `[u16 状态][u32 头长][头 JSON]`；
///   2 = 末块；其余字节是回应体的一段。
///
/// 文本：宿主连上先发 `{"resumed":true}`（这条线没有续传状态，只作「宿主在服务」的首帧），空闲 15 秒
/// 发 `{}`；页面发 `ping` 回 `{"pong":true}`。断线时在途请求由页面在新连接上用同一 `Berth-Call` 重发。
fn rpc_ws(remote: &Arc<Remote>, request: Request<Incoming>, session_id: Option<String>) -> Response<Body> {
    let Some(key) = request.headers().get(header::SEC_WEBSOCKET_KEY) else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let accept = derive_accept_key(key.as_bytes());
    let remote = remote.clone();
    tokio::spawn(async move {
        let upgraded = match hyper::upgrade::on(request).await {
            Ok(upgraded) => upgraded,
            Err(error) => {
                tracing::warn!("[remote] rpc: upgrade failed after 101: {error}");
                return;
            }
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_BODY_BYTES))
            .max_frame_size(Some(MAX_BODY_BYTES));
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config))
                .await;
        serve_rpc(&remote, session_id, socket).await;
    });
    switching_protocols(accept)
}

/// 一条待发的回应：首块带状态与头。
struct RpcOut {
    id: u32,
    head: Option<Vec<u8>>,
    body: Bytes,
    sent: usize,
}

impl RpcOut {
    async fn new(id: u32, response: Response<Body>) -> Self {
        let (parts, body) = response.into_parts();
        let headers: serde_json::Map<String, serde_json::Value> = parts
            .headers
            .iter()
            .filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.into())))
            .collect();
        let headers = serde_json::to_vec(&headers).unwrap_or_default();
        let mut head = Vec::with_capacity(6 + headers.len());
        head.extend_from_slice(&parts.status.as_u16().to_be_bytes());
        head.extend_from_slice(&(headers.len() as u32).to_be_bytes());
        head.extend_from_slice(&headers);
        let body = body.collect().await.map(|body| body.to_bytes()).unwrap_or_default();
        Self { id, head: Some(head), body, sent: 0 }
    }

    /// 下一块；`true` 表示发完了。
    fn next_frame(&mut self) -> (Vec<u8>, bool) {
        let end = (self.sent + RPC_CHUNK).min(self.body.len());
        let last = end == self.body.len();
        let head = self.head.take();
        let flags = if head.is_some() { RPC_FIRST } else { 0 } | if last { RPC_LAST } else { 0 };
        let mut frame = Vec::with_capacity(5 + head.as_ref().map_or(0, Vec::len) + end - self.sent);
        frame.extend_from_slice(&self.id.to_be_bytes());
        frame.push(flags);
        if let Some(head) = head {
            frame.extend_from_slice(&head);
        }
        frame.extend_from_slice(&self.body[self.sent..end]);
        self.sent = end;
        (frame, last)
    }
}

/// 解出一个请求帧并执行；坏帧回 400。
async fn rpc_request(remote: Arc<Remote>, frame: Bytes) -> (u32, Response<Body>) {
    #[derive(Deserialize)]
    struct Head {
        m: String,
        p: String,
        #[serde(default)]
        h: HashMap<String, String>,
    }
    let parsed = (|| {
        let id = u32::from_be_bytes(frame.get(0..4)?.try_into().ok()?);
        let len = u32::from_be_bytes(frame.get(4..8)?.try_into().ok()?) as usize;
        let head = frame.get(8..8usize.checked_add(len)?)?;
        Some((id, serde_json::from_slice::<Head>(head).ok(), frame.slice(8 + len..)))
    })();
    let Some((id, head, body)) = parsed else {
        return (0, plain(StatusCode::BAD_REQUEST, "malformed frame"));
    };
    let Some(head) = head else {
        return (id, plain(StatusCode::BAD_REQUEST, "malformed frame"));
    };
    let mut headers = HeaderMap::new();
    for (name, value) in &head.h {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
            headers.insert(name, value);
        }
    }
    let (path, query) = head.p.split_once('?').unwrap_or((head.p.as_str(), ""));
    let post = head.m.eq_ignore_ascii_case("POST");
    let response = if let Some(cmd) = path.strip_prefix("/__berth/invoke/") {
        match (post, urlencoding::decode(cmd)) {
            (false, _) => plain(StatusCode::METHOD_NOT_ALLOWED, "POST only"),
            (true, Ok(cmd)) => call_buffered(&remote, headers, body, cmd.into_owned()).await,
            (true, Err(_)) => plain(StatusCode::BAD_REQUEST, "invalid command"),
        }
    } else {
        match path {
            "/__berth/ping" => empty_response(StatusCode::NO_CONTENT),
            "/__berth/subscribe" | "/__berth/log" if post => {
                log_or_subscribe(&remote, &headers, path, &parse_query(query), &body)
            }
            "/__berth/subscribe" | "/__berth/log" => plain(StatusCode::METHOD_NOT_ALLOWED, "POST only"),
            _ => plain(StatusCode::NOT_FOUND, "unknown endpoint"),
        }
    };
    (id, response)
}

async fn serve_rpc(
    remote: &Arc<Remote>,
    session_id: Option<String>,
    mut socket: WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>,
) {
    // 改密码 / 撤销会话：关掉连接，页面重连时过不了鉴权，命令回退到 HTTP 拿到 401 回登录页
    let revoker_guard = WsRevokerGuard::new(remote, session_id);
    let revoked = revoker_guard.notify().notified();
    tokio::pin!(revoked);
    revoked.as_mut().enable();
    if socket.send(Message::Text("{\"resumed\":true}".into())).await.is_err() {
        return;
    }
    // 执行在单独的任务里（`once` 另起任务执行）：连接断了这里一并中止，结果留给重发。
    let mut running = tokio::task::JoinSet::new();
    let mut outgoing: VecDeque<RpcOut> = VecDeque::new();
    let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
    loop {
        tokio::select! {
            biased;
            _ = &mut revoked => {
                let _ = socket.close(None).await;
                break;
            }
            incoming = socket.next() => match incoming {
                Some(Ok(Message::Binary(frame))) => {
                    running.spawn(rpc_request(remote.clone(), frame));
                }
                Some(Ok(Message::Text(text))) if text.as_str() == "ping" => {
                    if socket.send(Message::Text("{\"pong\":true}".into())).await.is_err() {
                        break;
                    }
                    heartbeat.reset();
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            Some(Ok((id, response))) = running.join_next(), if !running.is_empty() => {
                outgoing.push_back(RpcOut::new(id, response).await);
            }
            // 轮转：每条回应一次一块
            _ = std::future::ready(()), if !outgoing.is_empty() => {
                let Some(mut out) = outgoing.pop_front() else { continue };
                let (frame, last) = out.next_frame();
                if socket.send(Message::Binary(frame.into())).await.is_err() {
                    break;
                }
                if !last {
                    outgoing.push_back(out);
                }
                heartbeat.reset();
            }
            _ = heartbeat.tick() => {
                if socket.send(Message::Text("{}".into())).await.is_err() {
                    break;
                }
            }
        }
    }
    running.abort_all();
}

/// 执行超过这么久就把各步耗时写进日志。
const SLOW_COMMAND: Duration = Duration::from_secs(1);
/// 一次命令调用的日志范围。
const CALL_SPAN: &str = "call";

async fn execute(
    remote: Arc<Remote>,
    steps: Steps,
    term: Option<Arc<Client>>,
    cmd: String,
    json: bool,
    headers: HeaderMap,
    body: Bytes,
) -> Reply {
    let started = Instant::now();
    let response = steps
        .collect(invoke(&remote, term.as_ref(), &cmd, json, headers, body))
        .await;
    let took = started.elapsed();
    if took >= SLOW_COMMAND {
        // 命令、调用编号、来源在日志范围里（`call_buffered`）；`berth doctor` 按这句认（berth-cli `doctor/trace.rs`）
        tracing::warn!(
            target: crate::logging::REMOTE_PAGE_TARGET,
            ms = took.as_millis() as u64,
            steps = steps.summary(),
            "[remote] slow command"
        );
    }
    {
        // 轮询命令（如 termd 未启动时的 terminal_list_sessions）每 2 秒同样失败一次：
        // 按命令记上次失败，内容变了才记，成功后清掉；各命令互不打断去重。
        static LAST_FAILURE: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());
        let mut last = LAST_FAILURE.lock().unwrap_or_else(|e| e.into_inner());
        if let InvokeResponse::Err(InvokeError(error)) = &response {
            let message = error.to_string();
            let code = error["code"].as_str().unwrap_or_default();
            // 按错误码分：对象不在/已存在/非 Git 目录/本次 attach 已失效，是调用方要处理的业务态，
            // 不是系统故障，只记 debug；其余（含参数错误、内部错误）才 warn。另有两类按命令放过：
            // - `terminal_list_sessions` 在按需启动的 termd 尚未拉起时探测；
            // - `device_fetch` 的失败（设备离线、隧道传输错误）由 `devices::workspace::fetch` 按设备去重记过。
            // 终端「已不在」的几种码与前端 `isTerminalGoneError`（terminal-record-cleanup.ts）一致，改一处须同改另一处
            let expected_non_error = matches!(
                code,
                "not_found"
                    | "terminal_not_found"
                    | "terminal_instance_expired"
                    | "terminal_exited"
                    | "already_exists"
                    | "not_a_git_repository"
                    | "terminal_transport_disconnected"
            ) || (code == "terminal_runtime_unavailable" && cmd == "terminal_list_sessions")
                || (cmd == "device_fetch" && code != "invalid_input");
            if expected_non_error {
                tracing::debug!("[remote] {cmd}: {message}");
            }
            if !expected_non_error && last.get(&cmd) != Some(&message) {
                tracing::warn!("[remote] {cmd} failed: {message}");
                // 命令名来自请求：超量就清空，不让它无界增长
                if last.len() >= 64 {
                    last.clear();
                }
                last.insert(cmd.clone(), message);
            }
        } else {
            last.remove(&cmd);
        }
    }
    let snapshot = cmd == "terminal_attach_channel" || cmd == "terminal_resize_attached";
    let (ok, mime, body) = match response {
        InvokeResponse::Ok(InvokeResponseBody::Json(json)) => (true, JSON_MIME, json.into_bytes()),
        InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) if snapshot => (true, SNAPSHOT_MIME, bytes),
        InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) => (true, "application/octet-stream", bytes),
        InvokeResponse::Err(InvokeError(value)) => {
            (false, JSON_MIME, serde_json::to_vec(&value).unwrap_or_default())
        }
    };
    Reply {
        ok,
        mime,
        body: body.into(),
        took,
    }
}

/// `GET /__berth/events`：这一页的事件流（SSE）。
fn events(
    remote: &Arc<Remote>,
    request: &Request<Incoming>,
    query: &HashMap<String, String>,
    trusted: bool,
    session_id: Option<String>,
) -> Response<Body> {
    let Some(page) = query.get("client") else {
        return plain(StatusCode::BAD_REQUEST, "client is required");
    };
    // 浏览器自带的重连沿用旧地址，但带上最后收到的 id
    let received = request
        .headers()
        .get("last-event-id")
        .and_then(|value| value.to_str().ok()?.parse().ok())
        .or_else(|| query.get("received")?.parse().ok())
        .unwrap_or(0);
    let client = remote.client(page);
    client.trusted.store(trusted, Ordering::Relaxed);
    client.set_session_id(session_id);
    let deflate = accepts(request.headers(), "deflate");
    let (tx, mut rx) = mpsc::channel::<Bytes>(1);
    tokio::spawn(stream_events(page.clone(), client, received, tx, deflate));
    let body = StreamBody::new(futures::stream::poll_fn(move |cx| {
        rx.poll_recv(cx)
            .map(|chunk| chunk.map(|chunk| Ok::<_, Infallible>(Frame::data(chunk))))
    }));
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        // 通知 Nginx 等反向代理禁用 SSE 缓冲，防止弱网/公网反代攒包拖慢心跳导致误判断线。
        .header("x-accel-buffering", "no");
    if deflate {
        response = response.header(header::CONTENT_ENCODING, "deflate");
    }
    if trusted {
        // 另一台 Berth 的页面从自己的源直连回环端口（`device.ts`）；不带 cookie，放行即可。
        response = response.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    }
    response
        .body(BodyExt::boxed_unsync(body))
        .unwrap_or_default()
}

/// 事件流的一条连接：先补发页面没收到的，再接着发队列；空闲时心跳。
async fn stream_events(page: String, client: Arc<Client>, received: u64, body: mpsc::Sender<Bytes>, deflate: bool) {
    let short = short_id(&page);
    let (generation, resumed, missing, from) = client.connect(received);
    let takeover = client.takeover.notified();
    tokio::pin!(takeover);
    takeover.as_mut().enable();
    // 整条流共用一个压缩上下文（zlib 格式，即 `Content-Encoding: deflate`），逐条 sync flush。
    let mut compress = deflate.then(|| flate2::Compress::new(flate2::Compression::fast(), true));
    let mut encode = |text: &[u8]| -> Option<Bytes> {
        let Some(compress) = compress.as_mut() else {
            return Some(Bytes::copy_from_slice(text));
        };
        let mut out = Vec::with_capacity(text.len() / 2 + 64);
        deflate_sync(compress, text, &mut out).then(|| out.into())
    };
    let hello = format!("retry: 1000\nevent: hello\ndata: {{\"resumed\":{resumed},\"from\":{from}}}\n\n");
    let mut ended = "replay failed";
    let mut alive = match encode(hello.as_bytes()) {
        Some(chunk) => body.send(chunk).await.is_ok(),
        None => false,
    };
    for message in missing {
        if !alive {
            break;
        }
        alive = match encode(&message) {
            Some(chunk) => body.send(chunk).await.is_ok(),
            None => false,
        };
    }
    if alive {
        let mut heartbeat =
            tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
        loop {
            let chunk = tokio::select! {
                biased;
                _ = &mut takeover => {
                    ended = "takeover";
                    break;
                }
                _ = body.closed() => {
                    ended = "closed";
                    break;
                }
                line = client.next_outgoing() => {
                    let Some(line) = line else { break };
                    let message = {
                        let mut sent = client.sent.lock().expect("client sent");
                        let mut message = format!("id: {}\ndata: ", sent.count + 1).into_bytes();
                        message.extend_from_slice(&line);
                        message.extend_from_slice(b"\n\n");
                        let message = Bytes::from(message);
                        sent.record(message.clone());
                        message
                    };
                    heartbeat.reset();
                    encode(&message)
                }
                _ = heartbeat.tick() => encode(b"event: beat\ndata: 0\n\n"),
            };
            let Some(chunk) = chunk else {
                ended = "compress failed";
                break;
            };
            let (bytes, started) = (chunk.len(), Instant::now());
            if body.send(chunk).await.is_err() {
                ended = "closed";
                break;
            }
            if started.elapsed() > SLOW_SEND {
                tracing::warn!(
                    "[remote] {short}: slow event send {bytes} bytes in {}ms",
                    started.elapsed().as_millis()
                );
            }
        }
    }
    if client.disconnect(generation) && ended != "closed" {
        if ended == "replay failed" || ended == "takeover" {
            tracing::debug!(
                target: "berth_core::remote::transport",
                "[remote] {short}: event stream {generation} ended: {ended}"
            );
        } else {
            tracing::warn!("[remote] {short}: event stream {generation} ended: {ended}");
        }
    }
}

/// 远程浏览器到另一台设备的线路（`/__berth/device/<设备 id>/__berth/term|events?…`）。桌面页面直接连
/// 宿主为这台设备开的回环端口（`devices::proxy_port`），浏览器在别的机器上连不到，由这里转过去。只转
/// 已开端口的设备，不带浏览器的 cookie。命令不经这里：浏览器调本机的 `device_fetch`。
async fn device_line(request: Request<Incoming>, rest: &str) -> Response<Body> {
    let Some((device, path)) = rest.split_once('/') else {
        return plain(StatusCode::NOT_FOUND, "device line not found");
    };
    let Some(device) = device.parse::<i32>().ok() else {
        return plain(StatusCode::NOT_FOUND, "device line not found");
    };
    let Some(port) = crate::devices::proxy_port(device) else {
        return plain(StatusCode::NOT_FOUND, "device is not connected");
    };
    let query = request
        .uri()
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    match format!("/{path}").as_str() {
        "/__berth/term" => device_ws(request, port, "/__berth/term", &query),
        "/__berth/browser-stream" => device_ws(request, port, "/__berth/browser-stream", &query),
        "/__berth/events" => {
            let Some(http) = crate::devices::device_http(device) else {
                return plain(StatusCode::NOT_FOUND, "device is not connected");
            };
            let mut forward = http.get(format!("http://127.0.0.1:{port}/__berth/events{query}"));
            if let Some(last) = request.headers().get("last-event-id") {
                forward = forward.header("last-event-id", last.as_bytes());
            }
            match forward.send().await {
                Ok(response) if response.status().is_success() => {
                    let stream = response
                        .bytes_stream()
                        .take_while(|chunk| std::future::ready(chunk.is_ok()))
                        .map(|chunk| Ok::<_, Infallible>(Frame::data(chunk.unwrap_or_default())));
                    Response::builder()
                        .header(header::CONTENT_TYPE, "text/event-stream")
                        .header(header::CACHE_CONTROL, "no-cache")
                        .body(BodyExt::boxed_unsync(StreamBody::new(stream)))
                        .unwrap_or_default()
                }
                Ok(response) => plain(StatusCode::BAD_GATEWAY, &response.status().to_string()),
                Err(error) => plain(StatusCode::BAD_GATEWAY, &error.to_string()),
            }
        }
        _ => plain(StatusCode::NOT_FOUND, "device line not found"),
    }
}

/// 设备 WebSocket 专线（终端 / 浏览器投屏）：先回浏览器的升级，再向回环端口发一条同样的升级请求，两边字节原样对拷。
fn device_ws(request: Request<Incoming>, port: u16, path: &str, query: &str) -> Response<Body> {
    let Some(key) = request
        .headers()
        .get(header::SEC_WEBSOCKET_KEY)
        .and_then(|key| key.to_str().ok())
        .map(str::to_owned)
    else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let accept = derive_accept_key(key.as_bytes());
    // 带上浏览器的 UA 与本机名：对方日志里分得清是哪台设备转来的哪个页面（`Remote::note_page`）。
    // 头值已由 hyper 校验不含换行；主机名只留安全字符。
    let agent = request
        .headers()
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .map(|ua| format!("User-Agent: {ua}\r\n"))
        .unwrap_or_default();
    let via = via_name(&sysinfo::System::host_name().unwrap_or_default());
    let head = format!(
        "GET {path}{query} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: Upgrade\r\n\
         Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\n\
         {agent}{VIA_HEADER}: {via}\r\n\r\n"
    );
    tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        let Ok(upgraded) = hyper::upgrade::on(request).await else {
            return;
        };
        let Ok(mut line) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else {
            return;
        };
        let _ = line.set_nodelay(true);
        if line.write_all(head.as_bytes()).await.is_err() {
            return;
        }
        // 对方的响应头不转（浏览器这边已回过 101），读到空行为止；不是 101 就断开，页面按断线重连
        let mut line = tokio::io::BufReader::new(line);
        let mut header_line = String::new();
        let mut first = true;
        loop {
            header_line.clear();
            match line.read_line(&mut header_line).await {
                Ok(0) | Err(_) => return,
                Ok(_) if first && !header_line.contains(" 101 ") => return,
                Ok(_) if header_line == "\r\n" => break,
                Ok(_) => first = false,
            }
        }
        let mut browser = TokioIo::new(upgraded);
        let _ = tokio::io::copy_bidirectional(&mut browser, &mut line).await;
    });
    switching_protocols(accept)
}

fn switching_protocols(accept: String) -> Response<Body> {
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(empty())
        .unwrap_or_default()
}

/// 解码 `URLSearchParams` 编码的 query 参数值（`+` → 空格 + 百分号解码）。
fn decode_query_value(raw: &str) -> String {
    let plus_as_space = raw.replace('+', " ");
    urlencoding::decode(&plus_as_space)
        .map(|v| v.into_owned())
        .unwrap_or(plus_as_space)
}

/// `GET /__berth/browser-stream?tab=<tabId>&w=<宽>&h=<高>&dpr=<像素比>[&url=<初始地址>]`：
/// 浏览器实时投屏 WebSocket（CDP Screencast 二进制推帧 + 低延迟双向鼠标/键盘/缩放控制）。
fn browser_stream_ws(
    remote: &Arc<Remote>,
    request: Request<Incoming>,
    query: &HashMap<String, String>,
    session_id: Option<String>,
) -> Response<Body> {
    let Some(key) = request.headers().get(header::SEC_WEBSOCKET_KEY) else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let Some(tab_id) = query
        .get("tab")
        .map(|s| decode_query_value(s))
        .filter(|s| !s.is_empty())
    else {
        return plain(StatusCode::BAD_REQUEST, "tab is required");
    };
    let url = query
        .get("url")
        .map(|s| decode_query_value(s))
        .filter(|s| !s.is_empty());
    let width = query
        .get("w")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(1280.0);
    let height = query
        .get("h")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(800.0);
    let dpr = query
        .get("dpr")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(1.0);
    let Some(session) = remote
        .shell
        .start_browser_stream(tab_id, url, width, height, dpr)
    else {
        return plain(StatusCode::NOT_IMPLEMENTED, "browser stream unavailable");
    };
    let accept = derive_accept_key(key.as_bytes());
    let remote = remote.clone();
    tokio::spawn(async move {
        let Ok(upgraded) = hyper::upgrade::on(request).await else {
            return;
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_BODY_BYTES))
            .max_frame_size(Some(MAX_BODY_BYTES));
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config))
                .await;
        serve_browser_stream_ws(&remote, session_id, session, socket).await;
    });
    switching_protocols(accept)
}

/// 打包单帧二进制消息：`[u32 BE header_len][UTF-8 JSON header][原始图像字节]`。
fn encode_browser_stream_frame(frame: &BrowserStreamFrame) -> Vec<u8> {
    let header = serde_json::json!({
        "w": frame.width,
        "h": frame.height,
        "url": frame.url,
        "title": frame.title,
        "mime": frame.mime,
    })
    .to_string();
    let header_bytes = header.as_bytes();
    let mut out = Vec::with_capacity(4 + header_bytes.len() + frame.bytes.len());
    out.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(header_bytes);
    out.extend_from_slice(&frame.bytes);
    out
}

async fn serve_browser_stream_ws(
    remote: &Arc<Remote>,
    session_id: Option<String>,
    mut session: BrowserStreamSession,
    mut socket: WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>,
) {
    let revoker_guard = WsRevokerGuard::new(remote, session_id);
    let revoked = revoker_guard.notify().notified();
    tokio::pin!(revoked);
    revoked.as_mut().enable();

    // 若订阅时已有最新帧，立刻推送首帧，减少首屏等待。
    let initial = session.frames.borrow_and_update().clone();
    if let Some(frame) = initial {
        let packet = encode_browser_stream_frame(&frame);
        if socket.send(Message::Binary(packet.into())).await.is_err() {
            return;
        }
    }

    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);

    loop {
        tokio::select! {
            biased;
            _ = &mut revoked => {
                let _ = socket.close(None).await;
                break;
            }
            changed = session.frames.changed() => {
                if changed.is_err() {
                    let _ = socket.close(None).await;
                    break;
                }
                let frame = session.frames.borrow_and_update().clone();
                if let Some(frame) = frame {
                    let packet = encode_browser_stream_frame(&frame);
                    if socket.send(Message::Binary(packet.into())).await.is_err() {
                        break;
                    }
                }
            }
            _ = heartbeat.tick() => {
                if socket.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            }
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(ctrl) = serde_json::from_str::<BrowserStreamControl>(&text) {
                            if session.control.send(ctrl).is_err() {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

/// `GET /__berth/events-ws`：单条 WebSocket 聚合事件通道。
/// 将当前宿主与经其代理的多台 SSH 设备的事件流合并到同一条 WebSocket 上，
/// 彻底避免纯 HTTP/1.1 下多条 SSE 耗尽浏览器 6 连接池上限。
fn events_ws(
    remote: &Arc<Remote>,
    request: Request<Incoming>,
    trusted: bool,
    session_id: Option<String>,
) -> Response<Body> {
    let Some(key) = request.headers().get(header::SEC_WEBSOCKET_KEY) else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let accept = derive_accept_key(key.as_bytes());
    let remote = remote.clone();
    tokio::spawn(async move {
        let upgraded = match hyper::upgrade::on(request).await {
            Ok(upgraded) => upgraded,
            Err(error) => {
                tracing::warn!("[remote] events-ws: upgrade failed after 101: {error}");
                return;
            }
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_BODY_BYTES))
            .max_frame_size(Some(MAX_BODY_BYTES));
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config))
                .await;
        serve_events_ws(&remote, trusted, session_id, socket).await;
    });
    switching_protocols(accept)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum MuxEventCmd {
    Open {
        stream: String,
        client: String,
        #[serde(default)]
        received: u64,
        #[serde(rename = "deviceId")]
        device_id: Option<i32>,
    },
    Subscribe {
        client: String,
        events: HashSet<String>,
    },
    Close {
        stream: String,
    },
}

async fn serve_events_ws(
    remote: &Arc<Remote>,
    trusted: bool,
    session_id: Option<String>,
    mut socket: WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>,
) {
    let revoker_guard = WsRevokerGuard::new(remote, session_id.clone());
    let revoked = revoker_guard.notify().notified();
    tokio::pin!(revoked);
    revoked.as_mut().enable();

    let (out_tx, mut out_rx) = mpsc::channel::<String>(512);
    let mut streams: HashMap<String, tokio::task::JoinHandle<()>> = HashMap::new();
    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);

    loop {
        tokio::select! {
            biased;
            _ = &mut revoked => {
                let _ = socket.close(None).await;
                break;
            }
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if text.as_str() == "ping" {
                            if socket.send(Message::Text("{\"pong\":true}".into())).await.is_err() {
                                break;
                            }
                            continue;
                        }
                        let Ok(cmd) = serde_json::from_str::<MuxEventCmd>(&text) else {
                            continue;
                        };
                        match cmd {
                            MuxEventCmd::Open { stream, client, received, device_id } => {
                                if let Some(old) = streams.remove(&stream) {
                                    old.abort();
                                }
                                let tx = out_tx.clone();
                                let stream_name = stream.clone();
                                let handle = match device_id {
                                    None => {
                                        let c = remote.client(&client);
                                        c.trusted.store(trusted, Ordering::Relaxed);
                                        c.set_session_id(session_id.clone());
                                        tokio::spawn(forward_host_events_ws(stream_name, c, received, tx))
                                    }
                                    Some(device_id) => {
                                        tokio::spawn(forward_device_events_ws(stream_name, device_id, client, received, tx))
                                    }
                                };
                                streams.insert(stream, handle);
                            }
                            MuxEventCmd::Subscribe { client, events } => {
                                remote.subscribe(&remote.client(&client), events);
                            }
                            MuxEventCmd::Close { stream } => {
                                if let Some(handle) = streams.remove(&stream) {
                                    handle.abort();
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
            Some(frame) = out_rx.recv() => {
                if socket.send(Message::Text(frame.into())).await.is_err() {
                    break;
                }
                heartbeat.reset();
            }
            _ = heartbeat.tick() => {
                if socket.send(Message::Text("{\"type\":\"beat\"}".into())).await.is_err() {
                    break;
                }
            }
        }
    }

    for (_, handle) in streams.drain() {
        handle.abort();
    }
}

async fn forward_host_events_ws(
    stream: String,
    client: Arc<Client>,
    received: u64,
    out: mpsc::Sender<String>,
) {
    let (generation, resumed, missing, from) = client.connect(received);
    // 合并线路断开时这个任务是被中止的，走不到末尾：靠放手时标记，否则这一页永远算连着，
    // 消息攒满队列、它占的东西也不归还。
    let _line = EventLine { client: client.clone(), generation };
    let takeover = client.takeover.notified();
    tokio::pin!(takeover);
    takeover.as_mut().enable();

    let hello = serde_json::json!({
        "stream": stream,
        "type": "hello",
        "resumed": resumed,
        "from": from,
    })
    .to_string();
    if out.send(hello).await.is_err() {
        return;
    }

    for message in missing {
        if let Some(frame) = sse_bytes_to_ws_frame(&stream, &message) {
            if out.send(frame).await.is_err() {
                return;
            }
        }
    }

    loop {
        tokio::select! {
            biased;
            _ = &mut takeover => break,
            _ = out.closed() => break,
            line = client.next_outgoing() => {
                let Some(line) = line else { break };
                let (id, line_str) = {
                    let mut sent = client.sent.lock().expect("client sent");
                    let next_id = sent.count + 1;
                    let mut sse = format!("id: {next_id}\ndata: ").into_bytes();
                    sse.extend_from_slice(&line);
                    sse.extend_from_slice(b"\n\n");
                    sent.record(Bytes::from(sse));
                    (next_id, String::from_utf8_lossy(&line).into_owned())
                };
                let frame = format!(
                    "{{\"stream\":{},\"type\":\"event\",\"id\":{id},\"data\":{line_str}}}",
                    serde_json::to_string(&stream).unwrap_or_default()
                );
                if out.send(frame).await.is_err() {
                    break;
                }
            }
        }
    }
}

struct EventLine {
    client: Arc<Client>,
    generation: u64,
}

impl Drop for EventLine {
    fn drop(&mut self) {
        self.client.disconnect(self.generation);
    }
}

fn sse_bytes_to_ws_frame(stream: &str, sse: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(sse).ok()?;
    let mut id: u64 = 0;
    let mut data = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("id: ") {
            id = rest.trim().parse().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("data: ") {
            data = Some(rest.trim());
        }
    }
    let data = data?;
    Some(format!(
        "{{\"stream\":{},\"type\":\"event\",\"id\":{id},\"data\":{data}}}",
        serde_json::to_string(stream).unwrap_or_default()
    ))
}

async fn forward_device_events_ws(
    stream: String,
    device_id: i32,
    client_id: String,
    received: u64,
    out: mpsc::Sender<String>,
) {
    let closed_frame = |reason: &str| {
        serde_json::json!({
            "stream": stream,
            "type": "closed",
            "error": reason,
        })
        .to_string()
    };
    let Some(port) = crate::devices::proxy_port(device_id) else {
        let _ = out.send(closed_frame("device is not connected")).await;
        return;
    };
    let Some(http) = crate::devices::device_http(device_id) else {
        let _ = out.send(closed_frame("device is not connected")).await;
        return;
    };
    let url = format!("http://127.0.0.1:{port}/__berth/events?client={client_id}&received={received}");
    let response = match http.get(url).send().await {
        Ok(resp) if resp.status().is_success() => resp,
        Ok(resp) => {
            let _ = out.send(closed_frame(&resp.status().to_string())).await;
            return;
        }
        Err(error) => {
            let _ = out.send(closed_frame(&error.to_string())).await;
            return;
        }
    };

    let mut body_stream = response.bytes_stream();
    let mut buf = String::new();
    let stream_json = serde_json::to_string(&stream).unwrap_or_default();

    while let Some(chunk) = body_stream.next().await {
        let Ok(bytes) = chunk else {
            break;
        };
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(idx) = buf.find("\n\n") {
            let block = buf[..idx].to_owned();
            buf.drain(..idx + 2);
            let mut event_kind = "";
            let mut id: u64 = 0;
            let mut data = String::new();
            for line in block.lines() {
                if let Some(rest) = line.strip_prefix("event:") {
                    event_kind = rest.trim();
                } else if let Some(rest) = line.strip_prefix("id:") {
                    id = rest.trim().parse().unwrap_or(0);
                } else if let Some(rest) = line.strip_prefix("data:") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(rest.trim_start());
                }
            }
            if data.is_empty() {
                continue;
            }
            let frame = match event_kind {
                "hello" => format!(
                    "{{\"stream\":{stream_json},\"type\":\"hello\",\"data\":{data}}}"
                ),
                "beat" => format!("{{\"stream\":{stream_json},\"type\":\"beat\"}}"),
                _ => format!(
                    "{{\"stream\":{stream_json},\"type\":\"event\",\"id\":{id},\"data\":{data}}}"
                ),
            };
            if out.send(frame).await.is_err() {
                return;
            }
        }
    }
    let _ = out.send(closed_frame("eof")).await;
}

fn upgrade(
    remote: &Arc<Remote>,
    request: Request<Incoming>,
    client_id: String,
    received: u64,
    (deflate, trusted): (bool, bool),
    session_id: Option<String>,
) -> Response<Body> {
    let Some(key) = request.headers().get(header::SEC_WEBSOCKET_KEY) else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let accept = derive_accept_key(key.as_bytes());
    // 先备好这一页的状态再回 101：页面把握手成功当作宿主在服务，回了 101 却发不出首帧会让它空等。
    let client = remote.client(&client_id);
    client.deflate.store(deflate, Ordering::Relaxed);
    client.trusted.store(trusted, Ordering::Relaxed);
    client.set_session_id(session_id);
    let remote = remote.clone();
    let accepted = Instant::now();
    tokio::spawn(async move {
        let short = short_id(&client_id);
        let upgraded = match hyper::upgrade::on(request).await {
            Ok(upgraded) => upgraded,
            Err(error) => {
                tracing::warn!("[remote] {short}: upgrade failed after 101: {error}");
                return;
            }
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_BODY_BYTES))
            .max_frame_size(Some(MAX_BODY_BYTES));
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config))
                .await;
        // 回 101 到开始服务之间不该有等待；慢了说明宿主运行时或锁被占（页面那头记 `drop no hello`）
        if accepted.elapsed() > SLOW_SEND {
            tracing::warn!(
                "[remote] {short}: serve started {}ms after 101",
                accepted.elapsed().as_millis()
            );
        }
        serve_terminal(&remote, &client_id, client, received, socket).await;
    });
    switching_protocols(accept)
}

/// 终端专线的一条连接：接管这一页专线的队列（旧连接随即结束），先补发页面没收到的，再接着发。
async fn serve_terminal(
    remote: &Arc<Remote>,
    client_id: &str,
    client: Arc<Client>,
    received: u64,
    mut socket: WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>,
) {
    let short = short_id(client_id);
    let (generation, resumed, missing, from) = client.connect(received);
    let takeover = client.takeover.notified();
    tokio::pin!(takeover);
    takeover.as_mut().enable();
    let mut bye = false;
    // 连接为什么结束：对端 RST 时页面常收不到 close，要靠页面的探测发现。
    let mut ended = "replay failed".to_owned();
    let first = format!("{{\"resumed\":{resumed},\"from\":{from}}}");
    let mut alive = socket.send(Message::Text(first.into())).await.is_ok();
    for message in missing {
        if !alive {
            break;
        }
        alive = socket.send(Message::Binary(message)).await.is_ok();
    }
    // 最近一次收到页面的帧 / 发出成功：连接结束时记下，与页面的断线日志对照（线路停了还是页面卡了）
    let (mut last_in, mut last_out) = (Instant::now(), Instant::now());
    if alive {
        let mut heartbeat =
            tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
        loop {
            tokio::select! {
                biased;
                _ = &mut takeover => {
                    ended = "takeover".into();
                    break;
                }
                incoming = socket.next() => {
                    // 只算收到的帧，读错 / EOF 不算（断线时它们总在最后一刻到）
                    if matches!(incoming, Some(Ok(_))) {
                        last_in = Instant::now();
                    }
                    match incoming {
                        Some(Ok(Message::Binary(frame))) if frame.first() == Some(&FRAME_INPUT) => {
                            input(&client, &frame);
                        }
                        // 页面的探测：立刻回 pong（证明上行也通），不进补发计数。
                        Some(Ok(Message::Text(text))) if text.as_str() == "ping" => {
                            if socket.send(Message::Text("{\"pong\":true}".into())).await.is_err() {
                                ended = "pong send failed".into();
                                break;
                            }
                            last_out = Instant::now();
                        }
                        Some(Ok(Message::Close(frame))) => {
                            ended = format!("close frame {frame:?}");
                            bye = frame.is_some_and(|frame| u16::from(frame.code) == CLOSE_BYE);
                            break;
                        }
                        Some(Err(error)) => {
                            ended = format!("read error: {error}");
                            break;
                        }
                        None => {
                            ended = "read eof".into();
                            break;
                        }
                        Some(Ok(_)) => {}
                    }
                }
                message = client.next_outgoing() => {
                    let Some(message) = message else { break };
                    client.sent.lock().expect("client sent").record(message.clone());
                    let (bytes, started) = (message.len(), Instant::now());
                    if let Err(error) = socket.send(Message::Binary(message)).await {
                        ended = format!("send error: {error}");
                        break;
                    }
                    last_out = Instant::now();
                    // 一次发送卡住期间读循环不转、pong 也回不去：页面久收不到数据就断线重连
                    if started.elapsed() > SLOW_SEND {
                        tracing::warn!(
                            "[remote] {short}: slow send {bytes} bytes in {}ms",
                            started.elapsed().as_millis()
                        );
                    }
                    heartbeat.reset();
                }
                _ = heartbeat.tick() => {
                    if socket.send(Message::Text("{}".into())).await.is_err() {
                        ended = "heartbeat send failed".into();
                        break;
                    }
                    last_out = Instant::now();
                }
            }
        }
    }
    // 页面正常关掉（bye / CloseFrame Normal/Away）、新连接顶替（takeover）或对端息屏强断
    // （Connection reset by peer / Broken pipe）属移动网络正常生命周期，分流到
    // `berth_core::remote::transport`；其余异常断连保留 warn。
    let benign_disconnect = ended == "takeover"
        || ended.contains("code: Away")
        || ended.contains("code: Normal")
        || ended.contains("Connection reset by peer")
        // 对端没发关闭帧就断（tungstenite 的 ResetWithoutClosingHandshake）：与 RST 同类，页面那头另记 drop
        || ended.contains("without closing handshake")
        || ended.contains("Broken pipe")
        || ended.contains("ConnectionReset");
    if bye {
        tracing::info!(
            target: "berth_core::remote::transport",
            "[remote] {short}: connection {generation} ended: {ended}"
        );
    } else if benign_disconnect {
        tracing::debug!(
            target: "berth_core::remote::transport",
            "[remote] {short}: connection {generation} ended: {ended} last_in={}ms last_out={}ms",
            last_in.elapsed().as_millis(),
            last_out.elapsed().as_millis()
        );
    } else {
        tracing::warn!(
            "[remote] {short}: connection {generation} ended: {ended} last_in={}ms last_out={}ms",
            last_in.elapsed().as_millis(),
            last_out.elapsed().as_millis()
        );
    }
    if !client.disconnect(generation) {
        return;
    }
    if bye {
        // 页面关了：专线与这一页的事件、调用记录一起丢掉
        let mut clients = remote.clients.lock().expect("remote clients");
        clients.remove(client_id);
        clients.remove(client_id.trim_end_matches("/term"));
    }
}

/// 只走页面终端专线（`/__berth/term`）的命令，在路由表之前由远程层处理。
pub const TERMINAL_LINE_COMMANDS: [&str; 3] = [
    "terminal_attach_channel",
    "terminal_resize_attached",
    "terminal_detach",
];

/// 执行一条命令，结果沿用原 Tauri IPC 形状：核心路由表优先，其余交给宿主。同步部分立即执行。
/// 终端 attach / resize / detach 落在 `term`（这一页的终端专线）上。
fn invoke(
    remote: &Arc<Remote>,
    term: Option<&Arc<Client>>,
    cmd: &str,
    json: bool,
    mut headers: HeaderMap,
    body: Bytes,
) -> Pending {
    let ready = |response: InvokeResponse| -> Pending { Box::pin(async move { response }) };
    let body = if json {
        match serde_json::from_slice(&body) {
            Ok(value) => InvokeBody::Json(value),
            Err(_) if body.is_empty() => InvokeBody::Json(serde_json::Value::Null),
            Err(error) => return ready(failure(error.to_string())),
        }
    } else {
        InvokeBody::Raw(body.to_vec())
    };
    if TERMINAL_LINE_COMMANDS.contains(&cmd) {
        let Some(term) = term else {
            return ready(failure("Terminal calls need the page's terminal line.".into()));
        };
        match cmd {
            "terminal_attach_channel" => {
                let (remote, term) = (remote.clone(), term.clone());
                return Box::pin(async move { attach_terminal(&remote, &term, body).await });
            }
            "terminal_resize_attached" => {
                if let Some(pending) = resize_on_channel(term, &body) {
                    return pending;
                }
            }
            _ => forget_channels(term, &body),
        }
    }
    let content_type = if json {
        JSON_MIME
    } else {
        "application/octet-stream"
    };
    headers
        .entry(header::CONTENT_TYPE)
        .or_insert(HeaderValue::from_static(content_type));
    if let Some(handler) = crate::router::find(cmd) {
        let pending = handler(
            remote.core.clone(),
            crate::router::Caller::main(),
            body,
            headers,
        );
        return Box::pin(async move {
            match pending.await {
                Ok(body) => InvokeResponse::Ok(body),
                Err(error) => InvokeResponse::Err(InvokeError(error)),
            }
        });
    }
    remote.shell.invoke(cmd, body, headers)
}

/// 终端输出走这一页的终端专线：`[1][u32 channel][u32 序号][包]`，由 shim 交给前端 `Channel` 的回调
/// （与桌面 Channel 消息形状相同）。
struct ChannelSink {
    channel: u32,
    index: u64,
    tx: mpsc::Sender<Bytes>,
    deflate: Option<flate2::Compress>,
}

impl TerminalPacketSink for ChannelSink {
    fn min_output_interval(&self) -> std::time::Duration {
        std::time::Duration::from_millis(16)
    }

    async fn send_packet(&mut self, packet: Vec<u8>) -> bool {
        if let Some(compress) = &mut self.deflate {
            let mut input = Vec::with_capacity(4 + packet.len());
            input.extend_from_slice(&(packet.len() as u32).to_be_bytes());
            input.extend_from_slice(&packet);
            let mut frame = Vec::with_capacity(5 + packet.len() / 2 + 64);
            frame.push(FRAME_TERMINAL_DEFLATE);
            frame.extend_from_slice(&self.channel.to_be_bytes());
            if !deflate_sync(compress, &input, &mut frame) {
                return false;
            }
            return self.tx.send(frame.into()).await.is_ok();
        }
        let mut frame = Vec::with_capacity(9 + packet.len());
        frame.push(FRAME_TERMINAL);
        frame.extend_from_slice(&self.channel.to_be_bytes());
        // ponytail: 序号截成 u32，单个 attach 超过 40 亿包才回绕
        frame.extend_from_slice(&(self.index as u32).to_be_bytes());
        frame.extend_from_slice(&packet);
        self.index += 1;
        self.tx.send(frame.into()).await.is_ok()
    }
}

/// 压缩 `input` 并 sync flush，追加到 `out`：对端收到这一块就能解出全部内容。
fn deflate_sync(compress: &mut flate2::Compress, input: &[u8], out: &mut Vec<u8>) -> bool {
    let start = compress.total_in();
    loop {
        if out.capacity() - out.len() < 64 {
            out.reserve(out.capacity().max(256));
        }
        let consumed = (compress.total_in() - start) as usize;
        if compress
            .compress_vec(&input[consumed..], out, flate2::FlushCompress::Sync)
            .is_err()
        {
            return false;
        }
        // 输入吃完且输出没写满，sync flush 才算完成。
        if (compress.total_in() - start) as usize == input.len() && out.len() < out.capacity() {
            return true;
        }
    }
}

async fn attach_terminal(
    remote: &Remote,
    client: &Arc<Client>,
    body: InvokeBody,
) -> InvokeResponse {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        terminal_id: String,
        client_id: String,
        on_output: String,
        #[serde(default)]
        viewport_only: bool,
        #[serde(default)]
        since_seq: Option<u64>,
        #[serde(default)]
        since_backend_instance_id: Option<String>,
    }
    let InvokeBody::Json(value) = body else {
        return failure("terminal_attach_channel expects JSON".into());
    };
    let args: Args = match serde_json::from_value(value) {
        Ok(args) => args,
        Err(error) => return failure(error.to_string()),
    };
    let Some(channel) = args
        .on_output
        .strip_prefix("__CHANNEL__:")
        .and_then(|id| id.parse().ok())
    else {
        return failure("onOutput must be a channel".into());
    };
    let ids = (args.terminal_id.clone(), args.client_id.clone());
    let sink = ChannelSink {
        channel,
        index: 0,
        tx: client.tx.clone(),
        deflate: client
            .deflate
            .load(Ordering::Relaxed)
            .then(|| flate2::Compress::new(flate2::Compression::fast(), false)),
    };
    let manager = remote.core.terminals.clone();
    let options = crate::terminal::protocol::TerminalAttachOptions {
        viewport_only: args.viewport_only,
        since_seq: args.since_seq,
        since_backend_instance_id: args.since_backend_instance_id,
    };
    match manager
        .attach_to_sink_with_options(args.terminal_id, args.client_id, sink, options)
        .await
        .map_err(AppCommandError::from)
    {
        Ok(snapshot) => {
            open_channel(&manager, client, channel, ids);
            snapshot_response(snapshot)
        }
        Err(error) => InvokeResponse::Err(InvokeError(
            serde_json::to_value::<AppCommandError>(error).unwrap_or_default(),
        )),
    }
}

/// 快照响应：ANSI 不走 base64（`SNAPSHOT_MIME`），页面在本地补回 `ansiBase64`。
fn snapshot_response(mut snapshot: crate::terminal::protocol::TerminalSnapshot) -> InvokeResponse {
    let ansi = std::mem::take(&mut snapshot.ansi);
    match serde_json::to_vec(&snapshot) {
        Ok(json) => {
            let mut body = Vec::with_capacity(4 + json.len() + ansi.len());
            body.extend_from_slice(&(json.len() as u32).to_be_bytes());
            body.extend_from_slice(&json);
            body.extend_from_slice(&ansi);
            InvokeResponse::Ok(InvokeResponseBody::Raw(body))
        }
        Err(error) => failure(error.to_string()),
    }
}

/// 专线上一路 attach 的输入：按键与 resize 在同一条有序队列里执行（共用 termd 的输入序号）。
struct TermChannel {
    terminal_id: String,
    client_id: String,
    /// 已收下的输入字节数：页面重连后补发的部分按它去重。
    accepted: u64,
    ops: mpsc::UnboundedSender<TermOp>,
}

enum TermOp {
    Input {
        data: Vec<u8>,
        end: u64,
    },
    Resize {
        rows: u16,
        cols: u16,
        reply: tokio::sync::oneshot::Sender<InvokeResponse>,
    },
}

/// 只在终端专线上登记：按键与 resize 只走专线。
fn open_channel(
    manager: &TerminalManager,
    client: &Arc<Client>,
    channel: u32,
    (terminal_id, client_id): (String, String),
) {
    if !client.terminal_line {
        return;
    }
    let (ops, rx) = mpsc::unbounded_channel();
    tokio::spawn(run_channel(
        manager.clone(),
        client.tx.clone(),
        channel,
        (terminal_id.clone(), client_id.clone()),
        rx,
    ));
    client.channels.lock().expect("client channels").insert(
        channel,
        TermChannel {
            terminal_id,
            client_id,
            accepted: 0,
            ops,
        },
    );
}

/// 页面的按键字节：按偏移去重后排进这路的输入队列。
fn input(client: &Client, frame: &[u8]) {
    let Some((channel, offset, data)) = frame.get(13..).and_then(|data| {
        let channel = u32::from_be_bytes(frame.get(1..5)?.try_into().ok()?);
        let offset = u64::from_be_bytes(frame.get(5..13)?.try_into().ok()?);
        Some((channel, offset, data))
    }) else {
        tracing::warn!("[remote] malformed input frame");
        return;
    };
    let mut channels = client.channels.lock().expect("client channels");
    let Some(state) = channels.get_mut(&channel) else {
        return;
    };
    let end = offset + data.len() as u64;
    if end <= state.accepted {
        return;
    }
    let skip = usize::try_from(state.accepted.saturating_sub(offset)).unwrap_or(usize::MAX);
    state.accepted = end;
    let _ = state.ops.send(TermOp::Input {
        data: data[skip.min(data.len())..].to_vec(),
        end,
    });
}

fn resize_on_channel(client: &Client, body: &InvokeBody) -> Option<Pending> {
    #[derive(Deserialize)]
    struct Args {
        ch: u32,
        rows: u16,
        cols: u16,
    }
    let InvokeBody::Json(value) = body else {
        return None;
    };
    let args: Args = serde_json::from_value(value.clone()).ok()?;
    let (reply, rx) = tokio::sync::oneshot::channel();
    let channels = client.channels.lock().expect("client channels");
    let sent = channels.get(&args.ch).is_some_and(|state| {
        state
            .ops
            .send(TermOp::Resize {
                rows: args.rows,
                cols: args.cols,
                reply,
            })
            .is_ok()
    });
    if !sent {
        return Some(Box::pin(async {
            failure("The terminal is not attached on this connection.".into())
        }));
    }
    Some(Box::pin(async move {
        rx.await
            .unwrap_or_else(|_| failure("The terminal input lane stopped.".into()))
    }))
}

/// detach 前丢掉这路的输入状态（队列里已收下的输入照样写完）；detach 本身照常走命令分发。
fn forget_channels(client: &Client, body: &InvokeBody) {
    let InvokeBody::Json(value) = body else {
        return;
    };
    let field = |name: &str| value.get(name).and_then(|v| v.as_str()).unwrap_or_default();
    let (terminal_id, client_id) = (field("terminalId"), field("clientId"));
    client
        .channels
        .lock()
        .expect("client channels")
        .retain(|_, state| state.terminal_id != terminal_id || state.client_id != client_id);
}

/// 一路 attach 的输入执行者：逐个写入 / resize，序号取 termd 已收下的下一个；写完回确认。
async fn run_channel(
    manager: TerminalManager,
    acks: mpsc::Sender<Bytes>,
    channel: u32,
    ids: (String, String),
    mut ops: mpsc::UnboundedReceiver<TermOp>,
) {
    while let Some(op) = ops.recv().await {
        match op {
            TermOp::Input { data, end } => {
                let result = ordered_write(&manager, &ids, &data).await;
                if let Err(error) = result {
                    tracing::warn!("[remote] terminal input dropped: {error}");
                }
                let mut frame = Vec::with_capacity(13);
                frame.push(FRAME_INPUT);
                frame.extend_from_slice(&channel.to_be_bytes());
                frame.extend_from_slice(&end.to_be_bytes());
                // 队列满时丢掉这条确认：确认是累计的，下一条会覆盖它。
                let _ = acks.try_send(frame.into());
            }
            TermOp::Resize { rows, cols, reply } => {
                let result = ordered_resize(&manager, &ids, cols, rows).await;
                let _ = reply.send(match result {
                    Ok(snapshot) => snapshot_response(snapshot),
                    Err(error) => InvokeResponse::Err(InvokeError(
                        serde_json::to_value(AppCommandError::from(error)).unwrap_or_default(),
                    )),
                });
            }
        }
    }
}

fn is_input_backpressure<T>(result: &Result<T, TerminalOperationError>) -> bool {
    matches!(
        result,
        Err(TerminalOperationError::Runtime(
            TerminalError::InputBackpressure
        )) | Err(TerminalOperationError::Protocol(
            TerminalErrorCode::InputBackpressure
        ))
    )
}

async fn ordered_write(
    manager: &TerminalManager,
    (terminal, client): &(String, String),
    data: &[u8],
) -> Result<(), TerminalOperationError> {
    for _ in 0..INPUT_RETRIES {
        let sequence = manager.accepted_input_sequence(terminal, client)? + 1;
        let result = manager
            .write_attached(terminal, client, sequence, data)
            .await
            .map(|_| ());
        if !is_input_backpressure(&result) {
            return result;
        }
        tokio::time::sleep(INPUT_RETRY_DELAY).await;
    }
    Err(TerminalErrorCode::InputBackpressure.into())
}

async fn ordered_resize(
    manager: &TerminalManager,
    (terminal, client): &(String, String),
    cols: u16,
    rows: u16,
) -> Result<crate::terminal::protocol::TerminalSnapshot, TerminalOperationError> {
    for _ in 0..INPUT_RETRIES {
        let sequence = manager.accepted_input_sequence(terminal, client)? + 1;
        let result = manager
            .resize_attached(terminal, client, sequence, cols, rows)
            .await;
        if !is_input_backpressure(&result) {
            return result;
        }
        tokio::time::sleep(INPUT_RETRY_DELAY).await;
    }
    Err(TerminalErrorCode::InputBackpressure.into())
}

fn failure(message: String) -> InvokeResponse {
    InvokeResponse::Err(InvokeError(serde_json::Value::String(message)))
}

/// 把 shim 插在 `<head>` 最前：先于页面所有脚本执行。插件资源令牌与无头标记一并交给前端。
fn inject_shim(html: Vec<u8>, plugin_token: &str, headless: bool, dev: bool) -> Vec<u8> {
    let text = String::from_utf8_lossy(&html);
    let Some(head) = text.find("<head") else {
        return html;
    };
    let Some(close) = text[head..].find('>') else {
        return html;
    };
    let at = head + close + 1;
    let script = shim(dev);
    let mut injected = String::with_capacity(text.len() + script.len() + 64);
    injected.push_str(&text[..at]);
    injected.push_str("<script>window.__BERTH_PLUGIN_TOKEN__=");
    injected.push_str(&serde_json::to_string(plugin_token).unwrap_or_default());
    injected.push_str(";window.__BERTH_HOST_HEADLESS__=");
    injected.push_str(if headless { "true" } else { "false" });
    injected.push(';');
    injected.push_str(&script);
    injected.push_str("</script>");
    injected.push_str(&text[at..]);
    injected.into_bytes()
}

/// 插件资源地址里的令牌（`/__berth/plugin/<令牌>/<插件>/…`），由 session 派生：随密码一起变，
/// 只能读插件资源，经 Referer 泄露也拿不到 cookie。没设密码时为 `None`，只有设备 socket 能取。
fn plugin_token(remote: &Remote) -> Option<String> {
    use sha2::{Digest, Sha256};
    let session = remote.session.read().expect("remote session").clone()?;
    let digest = format!("{:x}", Sha256::digest(format!("plugin\n{session}")));
    Some(digest[..32].to_owned())
}

/// 插件页面资源（docs/plugin-architecture.md §2.4）。与本页同源，所以页面 iframe 不带
/// allow-same-origin（不透明源，碰不到宿主）；它取自己的资源成了跨源请求，回 CORS 头。
async fn plugin_page(token: &str, path: &str, headers: &HeaderMap) -> Response<Body> {
    // 不透明源下 CSP 的 'self' 不可靠；将允许范围收窄到该插件自身的 `/__berth/plugin/<令牌>/<插件>/` 前缀，
    // 防止沙箱页把请求发往宿主其他接口（如 `/__berth/invoke/*`）。
    let plugin_segment = path.trim_start_matches('/').split('/').next().unwrap_or("");
    let origin = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .map(|host| {
            if !token.is_empty() && !plugin_segment.is_empty() {
                format!(
                    "http://{host}/__berth/plugin/{token}/{plugin_segment}/ https://{host}/__berth/plugin/{token}/{plugin_segment}/"
                )
            } else {
                format!("http://{host} https://{host}")
            }
        })
        .unwrap_or_else(|| "'self'".to_owned());
    let path = path.to_owned();
    let asset = crate::rt::spawn_blocking(move || {
        crate::tool::plugin_page::page_asset(&path, &origin)
    })
    .await
    .unwrap_or_else(|error| Err(error.to_string()));
    match asset {
        Ok(asset) => {
            let mut response =
                respond(headers, StatusCode::OK, asset.mime, asset.bytes.into(), None);
            let target = response.headers_mut();
            target.insert(
                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                HeaderValue::from_static("*"),
            );
            // 地址里带令牌：不随外部图片等请求的 Referer 发出去
            target.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
            if let Some(csp) = asset.csp.and_then(|csp| HeaderValue::from_str(&csp).ok()) {
                target.insert(header::CONTENT_SECURITY_POLICY, csp);
            }
            response
        }
        Err(error) => plain(StatusCode::NOT_FOUND, &error),
    }
}

/// `GET`/`HEAD /__berth/background`：受登录 cookie 保护的只读工作区壁纸端点。
/// 返回原始图片字节 + ETag/304，让远程浏览器直接吃原生磁盘缓存、免 Base64 进 JS 堆。
async fn background_image(request: &Request<Incoming>) -> Response<Body> {
    let method = request.method().clone();
    if method != Method::GET && method != Method::HEAD {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "GET or HEAD only");
    }
    let if_none_match = request
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    let etag = match crate::rt::spawn_blocking(crate::backgrounds::background_etag).await {
        Ok(Ok(Some(etag))) => etag,
        Ok(Ok(None)) => {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header("x-berth-background", "1")
                .header(header::CACHE_CONTROL, "no-store")
                .body(empty())
                .unwrap_or_default();
        }
        Ok(Err(err)) => return plain(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
        Err(err) => return plain(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    };

    let matched = if_none_match.as_deref() == Some(etag.as_str());
    if matched {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header("x-berth-background", "1")
            .header(header::ETAG, &etag)
            .header(header::CACHE_CONTROL, "private, max-age=0, must-revalidate")
            .header("x-content-type-options", "nosniff")
            .body(empty())
            .unwrap_or_default();
    }
    if method == Method::HEAD {
        return Response::builder()
            .status(StatusCode::OK)
            .header("x-berth-background", "1")
            .header(header::ETAG, &etag)
            .header(header::CACHE_CONTROL, "private, max-age=0, must-revalidate")
            .header("x-content-type-options", "nosniff")
            .body(empty())
            .unwrap_or_default();
    }

    match crate::rt::spawn_blocking(crate::backgrounds::read_background_raw).await {
        Ok(Ok(Some(raw))) => Response::builder()
            .status(StatusCode::OK)
            .header("x-berth-background", "1")
            .header(header::CONTENT_TYPE, raw.mime)
            .header(header::ETAG, &raw.etag)
            .header(header::CACHE_CONTROL, "private, max-age=0, must-revalidate")
            .header("x-content-type-options", "nosniff")
            .body(full(Bytes::from(raw.bytes)))
            .unwrap_or_default(),
        Ok(Ok(None)) => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header("x-berth-background", "1")
            .header(header::CACHE_CONTROL, "no-store")
            .body(empty())
            .unwrap_or_default(),
        Ok(Err(err)) => plain(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
        Err(err) => plain(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

/// 与 `If-None-Match` 同义的自定义头（`remote-line.js` 的 `run` 发它）。
const BERTH_IF_NONE_MATCH: &str = "berth-if-none-match";

/// 统一出口：ETag / 304、缓存头、按需 gzip。`immutable` 是内容永不变的静态资源的路径：
/// 永久缓存，压缩结果按路径留着，同一资源不再重复压缩。
fn respond(
    request: &HeaderMap,
    status: StatusCode,
    mime: &str,
    bytes: Bytes,
    immutable: Option<&str>,
) -> Response<Body> {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    let etag = format!("\"{:x}\"", hasher.finish());
    let cache = if immutable.is_some() {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    // 页面跨源调用（Electron、开发态）用 `berth-if-none-match`：脚本设标准 `If-None-Match` 会让
    // 浏览器按 `no-store` 发请求，连预检缓存一起跳过，每次轮询都多一个 OPTIONS（实测）。
    let matched = status == StatusCode::OK
        && [header::IF_NONE_MATCH.as_str(), BERTH_IF_NONE_MATCH]
            .iter()
            .filter_map(|name| request.get(*name))
            .any(|value| value.as_bytes() == etag.as_bytes());
    let builder = Response::builder()
        .header(header::ETAG, &etag)
        .header(header::CACHE_CONTROL, cache);
    if matched {
        return builder
            .status(StatusCode::NOT_MODIFIED)
            .body(empty())
            .unwrap_or_default();
    }
    let builder = builder
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::VARY, "accept-encoding");
    if bytes.len() >= GZIP_MIN_BYTES && compressible(mime) && accepts(request, "gzip") {
        let gzipped = match immutable {
            Some(path) => static_gzip(path, &bytes),
            None => gzip(&bytes, flate2::Compression::fast()).map(Bytes::from),
        };
        if let Some(gzipped) = gzipped {
            return builder
                .header(header::CONTENT_ENCODING, "gzip")
                .body(full(gzipped))
                .unwrap_or_default();
        }
    }
    builder.body(full(bytes)).unwrap_or_default()
}

fn gzip(bytes: &[u8], level: flate2::Compression) -> Option<Vec<u8>> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), level);
    encoder.write_all(bytes).ok()?;
    encoder.finish().ok()
}

/// 路径随内容变、可以永久缓存的静态资源。
/// 正式版的 chunk 名带内容哈希；dev 的不一定，永久缓存会拿到旧代码，只有 `media/`（wasm、worker、字体）带。
/// pdf.js 资源路径带版本号（`/pdfjs/<版本>/`），dev 下也不会变。
fn immutable_asset(path: &str, dev: bool) -> bool {
    path.starts_with("/pdfjs/")
        || path.starts_with("/_next/static/media/")
        || (!dev && path.starts_with("/_next/static/"))
}

/// 永久缓存的静态资源按路径留压缩结果：正式版内嵌资源只有那几个 chunk，总量就是前端包大小。
fn static_gzip(path: &str, bytes: &[u8]) -> Option<Bytes> {
    static CACHE: std::sync::LazyLock<Mutex<HashMap<String, Bytes>>> =
        std::sync::LazyLock::new(Mutex::default);
    if let Some(hit) = CACHE.lock().expect("gzip cache").get(path) {
        return Some(hit.clone());
    }
    let gzipped = Bytes::from(gzip(bytes, flate2::Compression::default())?);
    CACHE
        .lock()
        .expect("gzip cache")
        .insert(path.to_owned(), gzipped.clone());
    Some(gzipped)
}

fn full(bytes: impl Into<Bytes>) -> Body {
    BodyExt::boxed_unsync(Full::new(bytes.into()))
}

fn empty() -> Body {
    full(Vec::new())
}

fn empty_response(status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(empty())
        .unwrap_or_default()
}

fn compressible(mime: &str) -> bool {
    mime.starts_with("text/")
        || mime == SNAPSHOT_MIME
        || ["javascript", "json", "svg", "xml", "wasm"]
            .iter()
            .any(|kind| mime.contains(kind))
}

fn accepts(headers: &HeaderMap, encoding: &str) -> bool {
    headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(',').any(|item| item.trim().starts_with(encoding)))
}

/// 登录 cookie 名：dev 与正式版同 IP 不同端口，cookie 不分端口，名字要分开。
fn session_cookie() -> &'static str {
    crate::instance::pick("berth_remote_dev", "berth_remote")
}
const LOGIN_PAGE: &str = include_str!("login.html");

/// 仅在真实 TLS 连接或反代显式传递 `X-Forwarded-Proto: https` 时给 Cookie 附加 `Secure`。
fn is_https_request(is_tls: bool, headers: &HeaderMap) -> bool {
    if is_tls {
        return true;
    }
    headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https"))
}

fn build_session_cookie(raw_token: &str, secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{}={raw_token}; Path=/; HttpOnly{secure_attr}; SameSite=Lax; Max-Age=31536000",
        session_cookie()
    )
}

fn parse_device_name(headers: &HeaderMap) -> String {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let lower = ua.to_ascii_lowercase();
    let os = if lower.contains("iphone") {
        "iPhone"
    } else if lower.contains("ipad") {
        "iPad"
    } else if lower.contains("android") {
        "Android"
    } else if lower.contains("mac os") || lower.contains("macintosh") {
        "macOS"
    } else if lower.contains("windows") {
        "Windows"
    } else if lower.contains("linux") {
        "Linux"
    } else {
        "Browser"
    };
    let browser = if lower.contains("edg/") {
        "Edge"
    } else if lower.contains("chrome/") || lower.contains("crios/") {
        "Chrome"
    } else if lower.contains("firefox/") || lower.contains("fxios/") {
        "Firefox"
    } else if lower.contains("safari/") {
        "Safari"
    } else {
        ""
    };
    if browser.is_empty() {
        os.to_owned()
    } else {
        format!("{os} · {browser}")
    }
}

fn signed_in(remote: &Arc<Remote>, headers: &HeaderMap) -> Option<String> {
    let salt = remote.salt.read().expect("remote salt").clone()?;
    let sessions = remote.sessions.read().expect("remote sessions");
    if sessions.is_empty() {
        return None;
    }
    let cookie_name = session_cookie();
    let session_id = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(name, value)| {
            if name != cookie_name {
                return None;
            }
            let hash = listen::hash_session_token(&salt, value);
            sessions.get(&hash).cloned()
        })?;
    drop(sessions);

    // 节流更新最近活跃时间，避免每次静态资源请求都写 SQLite。
    let should_touch = {
        let mut last = remote.last_touch.lock().expect("last_touch");
        let now = Instant::now();
        match last.get(&session_id) {
            Some(at) if now.duration_since(*at) < SESSION_TOUCH_INTERVAL => false,
            _ => {
                last.insert(session_id.clone(), now);
                true
            }
        }
    };
    if should_touch {
        let conn = remote.core.db.conn.clone();
        let sid = session_id.clone();
        tokio::spawn(async move {
            listen::touch_session(&conn, &sid).await;
        });
    }
    Some(session_id)
}

fn check_login_lockout(remote: &Remote, ip: Option<IpAddr>) -> Option<u64> {
    let ip = ip?;
    let mut guard = remote.login_guard.lock().expect("login_guard");
    let record = guard.get_mut(&ip)?;
    if let Some(until) = record.locked_until {
        let now = Instant::now();
        if until > now {
            return Some(until.duration_since(now).as_secs().max(1));
        }
        record.locked_until = None;
        record.failures = 0;
    }
    None
}

fn record_login_failure(remote: &Remote, ip: Option<IpAddr>) -> Option<u64> {
    let ip = ip?;
    let mut guard = remote.login_guard.lock().expect("login_guard");
    let record = guard.entry(ip).or_default();
    record.failures += 1;
    if record.failures >= MAX_LOGIN_FAILURES {
        record.locked_until = Some(Instant::now() + LOGIN_LOCKOUT);
        return Some(LOGIN_LOCKOUT.as_secs());
    }
    None
}

fn clear_login_failures(remote: &Remote, ip: Option<IpAddr>) {
    if let Some(ip) = ip {
        remote.login_guard.lock().expect("login_guard").remove(&ip);
    }
}

/// `POST /__berth/login`，请求体是密码原文：
/// 连续输错 5 次锁定同 IP 5 分钟；校验通过后在 `remote_sessions` 建独立设备会话并种动态 Cookie。
async fn login(remote: &Arc<Remote>, request: Request<Incoming>, conn: ConnInfo) -> Response<Body> {
    if request.method() != Method::POST {
        return html(StatusCode::OK, LOGIN_PAGE);
    }
    if let Some(retry_after) = check_login_lockout(remote, conn.peer_ip) {
        return Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header(header::RETRY_AFTER, retry_after.to_string())
            .header(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            )
            .body(full(format!("too many attempts; retry after {retry_after}s").into_bytes()))
            .unwrap_or_default();
    }
    let headers = request.headers().clone();
    let Some(body) = read_body(request, 4096).await else {
        return plain(StatusCode::PAYLOAD_TOO_LARGE, "too large");
    };
    let input = String::from_utf8_lossy(&body).into_owned();
    let expected_hash = remote.session.read().expect("remote session").clone();
    match expected_hash {
        Some(expected_hash) if listen::check_password(&input, &expected_hash).await => {
            clear_login_failures(remote, conn.peer_ip);
            let device_name = parse_device_name(&headers);
            let remote_ip = conn
                .peer_ip
                .map(|ip| ip.to_string())
                .unwrap_or_else(|| "unknown".to_owned());
            let Ok((raw_token, info)) =
                listen::create_session(&remote.core.db.conn, &device_name, &remote_ip).await
            else {
                return plain(StatusCode::INTERNAL_SERVER_ERROR, "failed to create session");
            };
            remote.register_session_in_memory(&raw_token, &info.id);
            let secure = is_https_request(conn.is_tls, &headers);
            Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header(
                    header::SET_COOKIE,
                    build_session_cookie(&raw_token, secure),
                )
                .body(empty())
                .unwrap_or_default()
        }
        _ => {
            let locked = record_login_failure(remote, conn.peer_ip);
            tokio::time::sleep(Duration::from_secs(1)).await;
            if let Some(retry_after) = locked {
                return Response::builder()
                    .status(StatusCode::TOO_MANY_REQUESTS)
                    .header(header::RETRY_AFTER, retry_after.to_string())
                    .header(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/plain; charset=utf-8"),
                    )
                    .body(full(
                        format!("too many attempts; retry after {retry_after}s").into_bytes(),
                    ))
                    .unwrap_or_default();
            }
            plain(StatusCode::UNAUTHORIZED, "wrong password")
        }
    }
}

const PAIR_PAGE: &str = r#"<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Berth</title>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        font: 14px system-ui, sans-serif;
      }
      main {
        display: grid;
        gap: 10px;
        text-align: center;
      }
      #error { color: #d33; margin: 0; }
      a { color: inherit; }
    </style>
  </head>
  <body>
    <main>
      <p id="error" role="alert"></p>
      <a id="login" href="/__berth/login" hidden>登录 · Sign in</a>
    </main>
    <script>
      (async () => {
        const token = new URLSearchParams(location.search).get("token") || ""
        const errEl = document.getElementById("error")
        const loginEl = document.getElementById("login")
        if (!token) {
          errEl.textContent = "invalid or expired pairing token"
          loginEl.hidden = false
          return
        }
        try {
          const res = await fetch("/__berth/pair", {
            method: "POST",
            credentials: "same-origin",
            body: token,
          })
          if (res.ok) {
            location.replace("/")
            return
          }
          errEl.textContent = (await res.text()) || "invalid or expired pairing token"
          loginEl.hidden = false
        } catch {
          errEl.textContent = "network error"
          loginEl.hidden = false
        }
      })()
    </script>
  </body>
</html>"#;

fn is_prefetch_request(headers: &HeaderMap) -> bool {
    ["purpose", "sec-purpose", "x-moz"].iter().any(|name| {
        headers
            .get(*name)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("prefetch"))
    })
}

fn pair_get(remote: &Arc<Remote>, headers: &HeaderMap) -> Response<Body> {
    if signed_in(remote, headers).is_some() {
        return Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, "/")
            .body(empty())
            .unwrap_or_default();
    }
    if is_prefetch_request(headers) {
        return empty_response(StatusCode::NO_CONTENT);
    }
    html(StatusCode::OK, PAIR_PAGE)
}

async fn pair_post(
    remote: &Arc<Remote>,
    headers: &HeaderMap,
    token: &str,
    conn: ConnInfo,
) -> Response<Body> {
    if let Some(retry_after) = check_login_lockout(remote, conn.peer_ip) {
        return Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header(header::RETRY_AFTER, retry_after.to_string())
            .header(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            )
            .body(full(
                format!("too many attempts; retry after {retry_after}s").into_bytes(),
            ))
            .unwrap_or_default();
    }

    match listen::consume_pairing(&remote.core.db.conn, token).await {
        Ok(Some(label)) => {
            clear_login_failures(remote, conn.peer_ip);
            let device_name = if label.is_empty() {
                parse_device_name(headers)
            } else {
                label
            };
            let remote_ip = conn
                .peer_ip
                .map(|ip| ip.to_string())
                .unwrap_or_else(|| "unknown".to_owned());
            let Ok((raw_token, info)) =
                listen::create_session(&remote.core.db.conn, &device_name, &remote_ip).await
            else {
                return plain(StatusCode::INTERNAL_SERVER_ERROR, "failed to create session");
            };
            remote.register_session_in_memory(&raw_token, &info.id);
            let secure = is_https_request(conn.is_tls, headers);
            let cookie = build_session_cookie(&raw_token, secure);
            Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header(header::SET_COOKIE, cookie)
                .body(empty())
                .unwrap_or_default()
        }
        _ => {
            let _ = record_login_failure(remote, conn.peer_ip);
            #[cfg(not(test))]
            tokio::time::sleep(Duration::from_secs(1)).await;
            plain(StatusCode::UNAUTHORIZED, "invalid or expired pairing token")
        }
    }
}

/// `GET` / `HEAD` / `POST /__berth/pair`：
/// - `GET` 绝不消费一次性令牌（防止 Safari 等浏览器预加载/预检提前销毁令牌），仅返回轻量提交页；
/// - 仅 `POST` 执行 `consume_pairing` 消费令牌、创建独立会话并下发 Cookie。
async fn pair(remote: &Arc<Remote>, request: Request<Incoming>, conn: ConnInfo) -> Response<Body> {
    let method = request.method().clone();
    if method == Method::HEAD {
        return empty_response(StatusCode::NO_CONTENT);
    }
    if method == Method::GET {
        return pair_get(remote, request.headers());
    }
    if method != Method::POST {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "GET or POST only");
    }
    let headers = request.headers().clone();
    let query_token = query(&request).remove("token");
    let token = if let Some(body) = read_body(request, 4096).await {
        let body_str = String::from_utf8_lossy(&body).trim().to_owned();
        if !body_str.is_empty() {
            body_str
        } else {
            query_token.unwrap_or_default()
        }
    } else {
        return plain(StatusCode::PAYLOAD_TOO_LARGE, "too large");
    };
    pair_post(remote, &headers, &token, conn).await
}

fn html(status: StatusCode, page: &str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        )
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))
        .body(full(page.as_bytes().to_vec()))
        .unwrap_or_default()
}

fn plain(status: StatusCode, message: &str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        )
        .body(full(message.as_bytes().to_vec()))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dev_caches_only_hashed_assets() {
        assert!(immutable_asset("/_next/static/media/embedpdf.928491a4.wasm", true));
        assert!(!immutable_asset("/_next/static/chunks/app.js", true));
        assert!(immutable_asset("/_next/static/chunks/app.js", false));
        assert!(!immutable_asset("/index.html", false));
    }

    #[test]
    fn respond_answers_304_for_either_etag_header() {
        let fresh = respond(&HeaderMap::new(), StatusCode::OK, "application/json", Bytes::from_static(b"{}"), None);
        let etag = fresh.headers()[header::ETAG].clone();
        for name in ["if-none-match", BERTH_IF_NONE_MATCH] {
            let mut request = HeaderMap::new();
            request.insert(HeaderName::from_static(name), etag.clone());
            let response = respond(&request, StatusCode::OK, "application/json", Bytes::from_static(b"{}"), None);
            assert_eq!(response.status(), StatusCode::NOT_MODIFIED, "{name}");
        }
    }

    #[test]
    fn local_preflight_allows_fixed_headers_for_two_hours() {
        let mut response = local_preflight();
        attach_local_desktop_cors(&mut response, "berth-app://app");
        let headers = response.headers();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_HEADERS], "*, Authorization");
        assert_eq!(headers[header::ACCESS_CONTROL_MAX_AGE], "7200");
        assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "berth-app://app");
    }

    #[test]
    fn origin_allowed_only_trusts_same_origin_webview_and_cert_names() {
        let certs = ["berth.example.ts.net".to_owned()];
        let allowed = |origin, host| origin_allowed(origin, host, &certs);
        // 非浏览器客户端不带 Origin。
        assert!(allowed(None, Some("localhost:47001")));
        assert!(allowed(Some("https://192.168.1.5:8443"), Some("192.168.1.5:8443")));
        assert!(allowed(Some("berth-app://app"), Some("localhost:47001")));
        assert!(!allowed(Some("http://tauri.localhost"), Some("localhost:47001")));
        assert!(allowed(Some("http://localhost:3000"), Some("127.0.0.1:48001")));
        assert!(allowed(Some("https://berth.example.ts.net"), Some("127.0.0.1:8443")));
        assert!(allowed(Some("https://BERTH.example.ts.net:8443"), None));
        // 证书主机名只认 https。
        assert!(!allowed(Some("http://berth.example.ts.net"), Some("127.0.0.1:8443")));
        // 同 IP 不同端口：cookie 同站，但不同源。
        assert!(!allowed(Some("http://192.168.1.5:9000"), Some("192.168.1.5:8443")));
        assert!(!allowed(Some("http://localhost:5173"), Some("localhost:47001")));
        assert!(!allowed(Some("https://evil.example"), Some("192.168.1.5:8443")));
        assert!(!allowed(Some("null"), Some("192.168.1.5:8443")));
    }

    fn subscribed(event: &str) -> Client {
        let client = Client::new(false);
        client.events.lock().unwrap().insert(event.to_owned());
        *client.disconnected_at.lock().unwrap() = None;
        client
    }

    fn away(client: &Client, for_: Duration) {
        *client.disconnected_at.lock().unwrap() = Instant::now().checked_sub(for_);
    }

    fn reply(body: &'static [u8]) -> Reply {
        Reply {
            ok: true,
            mime: JSON_MIME,
            body: Bytes::from_static(body),
            took: Duration::ZERO,
        }
    }

    #[test]
    fn a_page_gone_past_the_grace_gets_no_events_and_is_told_to_reload() {
        let client = subscribed("e");
        assert!(client.takes_event("e"));
        assert!(!client.takes_event("other"));
        away(&client, Duration::from_secs(5));
        assert!(client.takes_event("e"), "短暂断线照常排队");
        assert!(!client.lagged.load(Ordering::Relaxed));
        away(&client, EVENT_GRACE + Duration::from_secs(1));
        assert!(!client.takes_event("e"));
        assert!(client.lagged.load(Ordering::Relaxed));
    }

    /// 页面挂起后不再收数据：写要很快报错，宿主才知道它断了；一直在收的慢连接不断。
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_peer_that_stops_taking_data_is_dropped() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        async fn run(reads: bool, limit: Duration) -> Result<std::io::Error, tokio::time::error::Elapsed> {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut peer = tokio::net::TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
            let (mut socket, _) = listener.accept().await.unwrap();
            limit_unsent(&socket);
            drop_when_stuck(&socket, Duration::from_secs(1));
            let reader = tokio::spawn(async move {
                let mut buffer = vec![0; 64 * 1024];
                loop {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    if reads && peer.read(&mut buffer).await.unwrap_or(0) == 0 {
                        break;
                    }
                }
            });
            let write = async {
                loop {
                    if let Err(error) = socket.write_all(&[0; 64 * 1024]).await {
                        break error;
                    }
                }
            };
            let ended = tokio::time::timeout(limit, write).await;
            reader.abort();
            ended
        }
        let (stuck, slow) = tokio::join!(run(false, Duration::from_secs(20)), run(true, Duration::from_secs(3)));
        assert_eq!(stuck.expect("must not hang").kind(), std::io::ErrorKind::TimedOut);
        assert!(slow.is_err(), "slow but reading must stay connected: {slow:?}");
    }

    #[test]
    fn pages_disconnected_past_the_ttl_expire() {
        let client = subscribed("e");
        assert!(!client.expired());
        away(&client, CLIENT_TTL + Duration::from_secs(1));
        assert!(client.expired());
    }

    /// 桌面窗口、远程浏览器、经设备 socket 来的都算；没订阅的、早就离开的不算。
    #[test]
    fn only_pages_that_can_still_answer_count_as_listening() {
        let client = subscribed("e");
        assert!(client.listens("e") && !client.listens("other"));
        away(&client, Duration::from_secs(5));
        assert!(client.listens("e"), "可能正在重连");
        client.trusted.store(true, Ordering::Relaxed);
        assert!(client.listens("e"));
        away(&client, EVENT_GRACE + Duration::from_secs(1));
        assert!(!client.listens("e"));
        assert!(!client.lagged.load(Ordering::Relaxed), "只是看一眼，不改状态");
    }

    #[test]
    fn a_device_socket_page_keeps_queueing_while_away() {
        let client = subscribed("e");
        client.trusted.store(true, Ordering::Relaxed);
        away(&client, EVENT_GRACE + Duration::from_secs(1));
        assert!(
            client.takes_event("e"),
            "另一台 Berth 断线超过宽限也照旧排队"
        );
        assert!(!client.lagged.load(Ordering::Relaxed));
        away(&client, CLIENT_TTL + Duration::from_secs(1));
        assert!(!client.expired());
        away(&client, TRUSTED_CLIENT_TTL + Duration::from_secs(1));
        assert!(client.expired());
    }

    #[test]
    fn dev_reads_the_injected_script_from_source_and_matches_the_built_in_copy() {
        // 源码路径错了会退回内嵌那份、dev 热加载静默失效：两份必须同源（测试时源码与内嵌一致）
        let std::borrow::Cow::Owned(from_disk) = super::shim(true) else {
            panic!("dev 下应从源码读注入脚本");
        };
        assert_eq!(from_disk, *super::SHIM);
        assert!(matches!(super::shim(false), std::borrow::Cow::Borrowed(_)));
    }

    #[test]
    fn a_reconnect_replays_what_the_page_missed() {
        let client = Client::new(true);
        let (first, resumed, ..) = client.connect(0);
        assert!(!resumed, "第一条连接没有可续的状态");
        for message in [&b"a"[..], b"b", b"c"] {
            client.sent.lock().unwrap().record(Bytes::from_static(message));
        }
        assert!(client.disconnect(first));
        let (_, resumed, missing, _) = client.connect(1);
        assert!(resumed);
        assert_eq!(missing, [&b"b"[..], b"c"]);
        assert!(!client.disconnect(first), "被接管的旧连接不算断线");
    }

    #[test]
    fn a_page_from_before_a_host_restart_can_resume_again() {
        // 宿主重启后是全新的计数，页面还拿着旧宿主的 120 条
        let client = Client::new(true);
        let (_, resumed, missing, from) = client.connect(120);
        assert!(!resumed && missing.is_empty());
        for message in [&b"a"[..], b"b"] {
            client.sent.lock().unwrap().record(Bytes::from_static(message));
        }
        let (_, resumed, missing, _) = client.connect(from + 1);
        assert!(resumed);
        assert_eq!(missing, [&b"b"[..]]);
    }

    #[tokio::test]
    async fn a_resent_call_runs_once() {
        let client = Arc::new(Client::new(false));
        let (release, gate) = oneshot::channel::<()>();
        let runs = Arc::new(AtomicU64::new(0));
        let run = |runs: Arc<AtomicU64>| async move {
            runs.fetch_add(1, Ordering::SeqCst);
            reply(b"1")
        };
        let first = tokio::spawn(once(client.clone(), 7, {
            let runs = runs.clone();
            async move {
                let _ = gate.await;
                run(runs).await
            }
        }));
        tokio::task::yield_now().await;
        // 执行中重发：等同一个结果
        let second = tokio::spawn(once(client.clone(), 7, run(runs.clone())));
        tokio::task::yield_now().await;
        let _ = release.send(());
        assert_eq!(first.await.unwrap().body, second.await.unwrap().body);
        // 已完成后重发：回放
        assert_eq!(once(client.clone(), 7, run(runs.clone())).await.body, "1");
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        // 结果被挤出后重发：不再执行，让页面重试
        client.calls.lock().unwrap().done.clear();
        assert!(!once(client, 7, run(runs.clone())).await.ok);
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn static_assets_compress_once() {
        let first = static_gzip("/_next/static/test.js", b"aaaaaaaa").unwrap();
        // 第二次不再压缩：内容不同也拿回缓存的同一份（同一块内存）。
        let second = static_gzip("/_next/static/test.js", b"changed").unwrap();
        assert_eq!(first.as_ptr(), second.as_ptr());
    }

    #[test]
    fn cookie_secure_flag_tracks_tls_and_forwarded_proto() {
        let plain_headers = HeaderMap::new();
        assert!(!is_https_request(false, &plain_headers));
        assert!(is_https_request(true, &plain_headers));
        assert!(!build_session_cookie("tok", false).contains("Secure"));
        assert!(build_session_cookie("tok", true).contains("; Secure;"));

        let mut proxied = HeaderMap::new();
        proxied.insert(
            HeaderName::from_static("x-forwarded-proto"),
            HeaderValue::from_static("https, http"),
        );
        assert!(is_https_request(false, &proxied));
    }

    #[test]
    fn device_name_parses_common_user_agents() {
        let mut h = HeaderMap::new();
        h.insert(
            header::USER_AGENT,
            HeaderValue::from_static("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1"),
        );
        assert_eq!(parse_device_name(&h), "iPhone · Safari");

        h.insert(
            header::USER_AGENT,
            HeaderValue::from_static("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"),
        );
        assert_eq!(parse_device_name(&h), "Linux · Chrome");
    }

    #[test]
    fn sse_frame_converts_to_ws_mux_frame() {
        let frame = sse_bytes_to_ws_frame("host", b"id: 42\ndata: {\"e\":\"x\",\"p\":1}\n\n").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(parsed["stream"], "host");
        assert_eq!(parsed["type"], "event");
        assert_eq!(parsed["id"], 42);
        assert_eq!(parsed["data"]["e"], "x");
    }

    struct DummyShell;

    #[async_trait::async_trait]
    impl Shell for DummyShell {
        fn invoke(&self, cmd: &str, _body: InvokeBody, _headers: HeaderMap) -> Pending {
            let slow = cmd == "slow_command";
            Box::pin(async move {
                if slow {
                    crate::call_steps::set_method("task.list");
                    let work = || std::thread::sleep(SLOW_COMMAND + Duration::from_millis(20));
                    crate::rt::spawn_blocking(work).await.unwrap();
                }
                InvokeResponse::Ok(InvokeResponseBody::Json("null".into()))
            })
        }
        fn listen(&self, _event: &str, _deliver: Box<dyn Fn(&str) + Send + Sync>) {}
        async fn asset(
            &self,
            _path: &str,
            _query: &str,
            _headers: &HeaderMap,
        ) -> Result<(String, Vec<u8>), String> {
            Err("not found".into())
        }
    }

    #[tokio::test]
    async fn pair_get_never_consumes_token_and_post_consumes_once() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let tmp = tempfile::tempdir().unwrap();
        let core = Arc::new(Core::new(
            db,
            tmp.path().to_path_buf(),
            crate::event_bridge::EventEmitter::host(|_, _| {}),
            TerminalManager::new(),
        ));
        let salt = crate::platform::keyring_store::run_blocking(
            crate::platform::keyring_store::get_or_create_remote_access_salt,
        )
        .await
        .unwrap()
        .unwrap();
        let remote = Arc::new(Remote {
            core: core.clone(),
            shell: Arc::new(DummyShell),
            clients: Mutex::default(),
            hooked: Mutex::default(),
            session: std::sync::RwLock::default(),
            salt: std::sync::RwLock::new(Some(salt)),
            sessions: std::sync::RwLock::default(),
            last_touch: Mutex::default(),
            login_guard: Mutex::default(),
            ws_mux_revokers: Mutex::default(),
            local_desktop: None,
            desktop_rpc: None,
        });

        let pairing = listen::create_pairing(
            &core.db.conn,
            Some("Test Safari".to_owned()),
            &["http://100.64.0.1:7420/".to_owned()],
        )
        .await
        .unwrap();

        // 1. 预加载 GET 与多次普通 GET 均不消费一次性令牌
        let mut prefetch_headers = HeaderMap::new();
        prefetch_headers.insert(
            HeaderName::from_static("sec-purpose"),
            HeaderValue::from_static("prefetch"),
        );
        assert_eq!(pair_get(&remote, &prefetch_headers).status(), StatusCode::NO_CONTENT);

        let plain_headers = HeaderMap::new();
        for _ in 0..3 {
            let res = pair_get(&remote, &plain_headers);
            assert_eq!(res.status(), StatusCode::OK);
        }
        assert!(listen::list_sessions(&core.db.conn).await.unwrap().is_empty());

        // 2. 首次 POST 消费令牌、创建持久化会话并下发 Cookie（纯 HTTP 不带 Secure）
        let conn = ConnInfo {
            trusted: false,
            is_tls: false,
            peer_ip: Some("100.64.0.14".parse().unwrap()),
        };
        let first_post = pair_post(&remote, &plain_headers, &pairing.token, conn).await;
        assert_eq!(first_post.status(), StatusCode::NO_CONTENT);
        let set_cookie = first_post
            .headers()
            .get(header::SET_COOKIE)
            .and_then(|v| v.to_str().ok())
            .expect("Set-Cookie must be present")
            .to_owned();
        assert!(!set_cookie.contains("Secure"));
        assert_eq!(listen::list_sessions(&core.db.conn).await.unwrap().len(), 1);

        // 3. 二次 POST 同一令牌必须失败（401）
        let second_post = pair_post(&remote, &plain_headers, &pairing.token, conn).await;
        assert_eq!(second_post.status(), StatusCode::UNAUTHORIZED);

        // 4. 已携带有效 Cookie 再次 GET /__berth/pair 直接 302 跳转首页
        let cookie_pair = set_cookie.split(';').next().unwrap();
        let mut authed_headers = HeaderMap::new();
        authed_headers.insert(header::COOKIE, HeaderValue::from_str(cookie_pair).unwrap());
        let authed_get = pair_get(&remote, &authed_headers);
        assert_eq!(authed_get.status(), StatusCode::FOUND);
        assert_eq!(
            authed_get.headers().get(header::LOCATION).and_then(|v| v.to_str().ok()),
            Some("/")
        );
    }

    #[test]
    fn compact_large_remote_event_shrinks_oversized_workspace_state_event() {
        let small = r#"{"root_path":"/repo","seq":3,"version":1,"kind":"tree","payload":[],"requires_resync":false,"changed_paths":[]}"#;
        assert!(compact_large_remote_event("folder://workspace-state-event", small).is_none());

        let huge_nodes = "a".repeat(REMOTE_WORKSPACE_EVENT_COMPACT_BYTES + 1024);
        let large = format!(
            r#"{{"root_path":"/repo","seq":42,"version":1,"kind":"tree","payload":[{{"type":"tree_replace","nodes":"{huge_nodes}"}}],"requires_resync":false,"changed_paths":["src/a.ts"]}}"#
        );
        let compacted = compact_large_remote_event("folder://workspace-state-event", &large)
            .expect("oversized workspace-state-event should be compacted");
        assert!(compacted.len() < 256);
        let value: serde_json::Value = serde_json::from_str(&compacted).unwrap();
        assert_eq!(value["root_path"], "/repo");
        assert_eq!(value["seq"], 42);
        assert_eq!(value["version"], 1);
        assert_eq!(value["requires_resync"], true);
        assert_eq!(value["payload"], serde_json::json!([]));

        // 其他事件不受影响
        assert!(compact_large_remote_event("other://event", &large).is_none());
    }

    async fn test_remote() -> (Arc<Remote>, tempfile::TempDir) {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let tmp = tempfile::tempdir().unwrap();
        let core = Arc::new(Core::new(
            db,
            tmp.path().to_path_buf(),
            crate::event_bridge::EventEmitter::host(|_, _| {}),
            TerminalManager::new(),
        ));
        let remote = Arc::new(Remote {
            core,
            shell: Arc::new(DummyShell),
            clients: Mutex::default(),
            hooked: Mutex::default(),
            session: std::sync::RwLock::default(),
            salt: std::sync::RwLock::default(),
            sessions: std::sync::RwLock::default(),
            last_touch: Mutex::default(),
            login_guard: Mutex::default(),
            ws_mux_revokers: Mutex::default(),
            local_desktop: None,
            desktop_rpc: None,
        });
        (remote, tmp)
    }

    fn rpc_frame(id: u32, method: &str, path: &str, body: &[u8]) -> Bytes {
        let head = serde_json::json!({ "m": method, "p": path, "h": { "content-type": JSON_MIME } }).to_string();
        let mut frame = Vec::new();
        frame.extend_from_slice(&id.to_be_bytes());
        frame.extend_from_slice(&(head.len() as u32).to_be_bytes());
        frame.extend_from_slice(head.as_bytes());
        frame.extend_from_slice(body);
        frame.into()
    }

    #[tokio::test]
    async fn logs_written_while_a_command_runs_say_which_call_it_was() {
        use tracing_subscriber::prelude::*;
        let (remote, _tmp) = test_remote().await;
        let page = "8118d3a5-db60-4c98-b3ae-6eab6c64e39c";
        remote.note_page(page, Some("100.64.0.10".parse().unwrap()), &HeaderMap::new());
        let file = tempfile::NamedTempFile::new().unwrap();
        let path = file.path().to_owned();
        let writer = move || std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        let layer = crate::logging::init::file_layer().with_writer(writer);
        let _guard = tracing::subscriber::set_default(tracing_subscriber::registry().with(layer));
        let mut headers = HeaderMap::new();
        headers.insert("berth-call", HeaderValue::from_str(&format!("{page}:42")).unwrap());
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(JSON_MIME));
        call_buffered(&remote, headers, Bytes::from_static(b"{}"), "slow_command".into()).await;

        let log = std::fs::read_to_string(file.path()).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        let expected = serde_json::json!([{
            "name": "call", "id": "8118d3a5:42", "command": "slow_command", "method": "task.list", "from": "100.64.0.10 ?",
        }]);
        assert_eq!(line["spans"], expected, "{log}");
        // berth-cli `doctor/trace.rs` 按这几项读
        assert_eq!(line["fields"]["message"], "[remote] slow command", "{log}");
        assert!(line["fields"]["ms"].as_u64().unwrap() >= 1000, "{log}");
        assert!(line["fields"]["steps"].as_str().unwrap().contains("remote/mod.rs:"), "{log}");
        assert!(line["filename"].as_str().unwrap().ends_with("remote/mod.rs") && line["line_number"].is_u64(), "{log}");
    }

    /// 合并线路断开时事件任务是被中止的：这一页也要算断线，否则永远收着消息、不被清理。
    #[tokio::test]
    async fn an_aborted_event_line_counts_as_disconnected() {
        let client = Arc::new(subscribed("e"));
        let (out, mut lines) = mpsc::channel(8);
        let task = tokio::spawn(forward_host_events_ws("s".into(), client.clone(), 0, out));
        assert!(lines.recv().await.unwrap().contains("hello"));
        assert!(client.away_for().is_none());
        task.abort();
        let _ = task.await;
        assert!(client.away_for().is_some());
    }

    /// 刷新、崩溃的页面不会来停监听：清理它时归还，别的页面照常用；归还过的再停不减别人的。
    #[tokio::test]
    async fn a_page_that_is_gone_gives_back_the_folders_it_watched() {
        let (remote, _tmp) = test_remote().await;
        let project = tempfile::tempdir().unwrap();
        let root = project.path().to_str().unwrap().to_owned();
        let calls = AtomicU64::new(1);
        let call = |page: &'static str, cmd: &'static str| {
            let mut headers = HeaderMap::new();
            let id = calls.fetch_add(1, Ordering::Relaxed);
            headers.insert("berth-call", HeaderValue::from_str(&format!("{page}:{id}")).unwrap());
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(JSON_MIME));
            let body = serde_json::json!({ "rootPath": root }).to_string();
            let remote = remote.clone();
            async move { call_buffered(&remote, headers, body.into(), cmd.into()).await.status() }
        };
        let users = || {
            let watched = crate::workspace_state::watched().unwrap();
            let project = watched["projects"].as_array().unwrap().iter().find(|project| project["root"] == *root).cloned();
            project.map_or(0, |project| project["users"].as_u64().unwrap())
        };
        let becomes = |count: u64| async move {
            for _ in 0..200 {
                if users() == count {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            false
        };
        for page in ["gone", "open"] {
            assert_eq!(call(page, "start_workspace_state_stream").await, StatusCode::OK);
        }
        assert_eq!(users(), 2);
        remote.clients.lock().unwrap().remove("gone");
        assert!(becomes(1).await, "{} still held", users());

        // 断线太久被清理的又回来了：先报没有让它重新登记，停也不动别人的
        assert_ne!(call("gone", "get_workspace_snapshot").await, StatusCode::OK);
        assert_eq!(call("gone", "stop_workspace_state_stream").await, StatusCode::OK);
        assert_eq!(users(), 1);
        assert_eq!(call("open", "get_workspace_snapshot").await, StatusCode::OK);
        assert_eq!(call("open", "stop_workspace_state_stream").await, StatusCode::OK);
        assert_eq!(users(), 0);
    }

    #[tokio::test]
    async fn rpc_frames_reach_the_same_handlers_as_http() {
        let (remote, _tmp) = test_remote().await;
        let (id, response) = rpc_request(remote.clone(), rpc_frame(7, "GET", "/__berth/ping", b"")).await;
        assert_eq!((id, response.status()), (7, StatusCode::NO_CONTENT));
        let (id, response) =
            rpc_request(remote.clone(), rpc_frame(8, "POST", "/__berth/invoke/dummy_command", b"{}")).await;
        assert_eq!((id, response.status()), (8, StatusCode::OK));
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], b"null");
        let (_, response) =
            rpc_request(remote.clone(), rpc_frame(9, "GET", "/__berth/invoke/dummy_command", b"")).await;
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        let (_, response) = rpc_request(remote, Bytes::from_static(&[0, 0, 0, 1, 0, 0, 0, 99])).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    /// 收集测试期间记下的日志消息。
    fn logged_messages(body: impl FnOnce()) -> Vec<String> {
        use tracing_subscriber::prelude::*;
        struct Record(Arc<Mutex<Vec<String>>>);
        struct Message<'a>(&'a mut String);
        impl tracing::field::Visit for Message<'_> {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if field.name() == "message" {
                    *self.0 = format!("{value:?}");
                }
            }
        }
        impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Record {
            fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
                let mut text = String::new();
                event.record(&mut Message(&mut text));
                self.0.lock().unwrap().push(text);
            }
        }
        let messages = Arc::new(Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::registry().with(Record(messages.clone()));
        tracing::subscriber::with_default(subscriber, body);
        let out = messages.lock().unwrap().clone();
        out
    }

    #[tokio::test]
    async fn page_logs_say_which_page_and_device_they_came_from_and_a_resent_copy_is_recorded_once() {
        let (remote, _tmp) = test_remote().await;
        let page = "8118d3a5-db60-4c98-b3ae-6eab6c64e39c";
        let mut ua = HeaderMap::new();
        ua.insert(
            header::USER_AGENT,
            HeaderValue::from_static(
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
            ),
        );
        let mut call = HeaderMap::new();
        call.insert("berth-call", HeaderValue::from_str(&format!("{page}:5")).unwrap());
        let no_query = HashMap::new();
        let phone = Some("100.64.0.10".parse().unwrap());
        let messages = logged_messages(|| {
            remote.note_page(page, phone, &ua);
            // 同一页面的另一条线路连上：来源没变不再记
            remote.note_page(page, phone, &ua);
            // 备用连接接管后同一条日志重发一次
            log_or_subscribe(&remote, &call, "/__berth/log", &no_query, b"hello");
            log_or_subscribe(&remote, &call, "/__berth/log", &no_query, b"hello");
            // 没带 id 的（旧页面）照记
            log_or_subscribe(&remote, &HeaderMap::new(), "/__berth/log", &no_query, b"old");
            // 换了网络
            remote.note_page(page, Some("100.64.0.13".parse().unwrap()), &ua);
            // 经另一台 Berth 中转（设备 socket，没有 IP）：标明中转机，主机名里的怪字符去掉
            let mut relayed = ua.clone();
            relayed.insert(VIA_HEADER, HeaderValue::from_static("kkp GA;x"));
            remote.note_page("d3422a7e-0000", None, &relayed);
            // 旧版本中转不带：照旧记成 socket
            remote.note_page("ed849999-0000", None, &HeaderMap::new());
        });
        assert_eq!(
            messages,
            [
                "[remote] page 8118d3a5 connected from 100.64.0.10 iOS Safari",
                "[remote] page 8118d3a5 100.64.0.10 iOS Safari: hello",
                "[remote] page: old",
                "[remote] page 8118d3a5 connected from 100.64.0.13 iOS Safari",
                "[remote] page d3422a7e connected from via kkpGAx iOS Safari",
                "[remote] page ed849999 connected from socket ?",
            ]
        );
    }

    #[test]
    fn short_ids_and_agents_keep_logs_readable() {
        assert_eq!(short_id("8118d3a5-db60-4c98-b3ae-6eab6c64e39c/term"), "8118d3a5/term");
        assert_eq!(short_id("8118d3a5-db60"), "8118d3a5");
        assert_eq!(
            short_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36"),
            "macOS Chrome"
        );
        assert_eq!(
            short_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605.1.15 CriOS/131.0 Mobile Safari/604.1"),
            "iOS Chrome"
        );
        assert_eq!(short_agent("curl/8.0"), "other");
    }

    #[tokio::test]
    async fn rpc_responses_go_out_in_turns_so_a_small_one_is_not_stuck_behind_a_big_one() {
        let big = vec![b'x'; RPC_CHUNK * 3 + 10];
        let mut queue: VecDeque<RpcOut> = VecDeque::new();
        queue.push_back(RpcOut::new(1, respond(&HeaderMap::new(), StatusCode::OK, "application/octet-stream", big.clone().into(), None)).await);
        queue.push_back(RpcOut::new(2, respond(&HeaderMap::new(), StatusCode::OK, JSON_MIME, Bytes::from_static(b"[]"), None)).await);
        // 与 `serve_rpc` 的发送分支同样轮转
        let mut order = Vec::new();
        let mut bodies: HashMap<u32, Vec<u8>> = HashMap::new();
        while let Some(mut out) = queue.pop_front() {
            let (frame, last) = out.next_frame();
            let id = u32::from_be_bytes(frame[0..4].try_into().unwrap());
            let flags = frame[4];
            let mut at = 5;
            if flags & RPC_FIRST != 0 {
                assert_eq!(u16::from_be_bytes(frame[5..7].try_into().unwrap()), 200);
                let len = u32::from_be_bytes(frame[7..11].try_into().unwrap()) as usize;
                let head: serde_json::Value = serde_json::from_slice(&frame[11..11 + len]).unwrap();
                assert!(head["etag"].is_string());
                at = 11 + len;
            }
            assert_eq!(flags & RPC_LAST != 0, last);
            bodies.entry(id).or_default().extend_from_slice(&frame[at..]);
            order.push(id);
            if !last {
                queue.push_back(out);
            }
        }
        assert_eq!(order, [1, 2, 1, 1, 1]);
        assert_eq!(bodies[&1], big);
        assert_eq!(bodies[&2], b"[]");
    }

    #[tokio::test]
    async fn ws_revoker_guard_unregisters_on_drop_and_panic() {
        let (remote, _tmp) = test_remote().await;
        assert!(remote.ws_mux_revokers.lock().unwrap().is_empty());
        assert!(!remote.has_active_browser_session());

        // 正常离开作用域时自动注销
        {
            let _guard = WsRevokerGuard::new(&remote, Some("sess-1".into()));
            assert_eq!(remote.ws_mux_revokers.lock().unwrap().len(), 1);
            assert!(remote.has_active_browser_session());
        }
        assert!(remote.ws_mux_revokers.lock().unwrap().is_empty());
        assert!(!remote.has_active_browser_session());

        // panic 栈展开时也必须自动注销，不泄漏
        let remote_for_panic = remote.clone();
        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _guard = WsRevokerGuard::new(&remote_for_panic, Some("sess-2".into()));
            assert_eq!(remote_for_panic.ws_mux_revokers.lock().unwrap().len(), 1);
            panic!("simulated handler panic");
        }));
        assert!(caught.is_err());
        assert!(remote.ws_mux_revokers.lock().unwrap().is_empty());
        assert!(!remote.has_active_browser_session());
    }

    #[tokio::test]
    async fn has_active_browser_session_ignores_disconnected_and_trusted_clients() {
        let (remote, _tmp) = test_remote().await;
        assert!(!remote.has_active_browser_session());

        // 1. 已断线（在 CLIENT_TTL 宽限期内）的非受信任客户端不触发 has_browser
        let disconnected_browser = Arc::new(Client::new(false));
        assert!(disconnected_browser.disconnected_at.lock().unwrap().is_some());
        remote
            .clients
            .lock()
            .unwrap()
            .insert("browser-1".into(), disconnected_browser.clone());
        assert!(!remote.has_active_browser_session());

        // 2. 在线的受信任设备 socket 客户端不触发 has_browser
        let trusted_client = Arc::new(Client::new(false));
        trusted_client.trusted.store(true, Ordering::Relaxed);
        *trusted_client.disconnected_at.lock().unwrap() = None;
        remote
            .clients
            .lock()
            .unwrap()
            .insert("device-1".into(), trusted_client);
        assert!(!remote.has_active_browser_session());

        // 3. 非受信任客户端变为在线（disconnected_at == None）时触发 has_browser
        *disconnected_browser.disconnected_at.lock().unwrap() = None;
        assert!(remote.has_active_browser_session());

        // 4. 再次断线后立即恢复为 false
        *disconnected_browser.disconnected_at.lock().unwrap() = Some(Instant::now());
        assert!(!remote.has_active_browser_session());
    }
}
