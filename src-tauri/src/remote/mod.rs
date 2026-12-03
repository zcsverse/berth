//! 远程访问：tailnet 上的浏览器打开的就是桌面 GUI 本身；另一台 Berth 也经设备 socket 用同一协议
//! 使用本机的项目（只传数据，界面是它自己的）。无显示器的设备上由 `berth-gui --headless` 提供
//! （同一份代码，Tauri 换 MockRuntime，主窗口是不渲染的 mock webview，派发不变）。
//!
//! 客户端只有一份：`src/lib/transport/remote-line.js`。浏览器页面里它与 `shim.js` 一起注入
//! （shim 实现 `__TAURI_INTERNALS__`）；另一台 Berth 由 `src/lib/transport/device.ts` 使用。本服务端：
//! - `GET /__berth/ws?client=<页面 id>&received=<已收条数>[&z=1]`：每个浏览器页面一条 WebSocket，命令请求 / 响应（带 id 多路复用）、订阅的事件
//!   （`listen_any`）、终端输出包都在上面。命令交给主窗口 webview 的 `on_message`，走 Tauri 自己的
//!   命令分发与 ACL，所有命令无需逐个适配；唯一的 Channel 命令 `terminal_attach_channel` 在这里直接
//!   attach。断线期间消息留在有界队列里，重连后补发。
//! - `GET /__berth/term?client=<页面 id>&received=<已收条数>[&z=1]`：终端专线，每页一条，只走终端：
//!   attach / resize / detach 命令（帧格式同上）、按键字节流、终端输出与输入确认。专线上只有小帧，
//!   回显不排在大响应后面，命令线丢包重传也不拖住终端；断线接管与补发同命令线。
//! - 其余 GET：前端静态资源（dev 转发 devUrl，正式版读内嵌资源）。
//!
//! 为什么是一条 WebSocket：每个命令一个 HTTP 请求时，浏览器同主机只开 6 个连接，突发的几十个
//! 命令把槽位占满，终端输入也排在后面（宿主执行 0–26ms，浏览器端等了 3–114s）。
//!
//! 带宽按 100 kbps 级中继设计：大于 1KB 的 JSON 响应 gzip；终端输出按路 deflate；attach 快照
//! 的 ANSI 不走 base64（`FLAG_SNAPSHOT`），原始字节 gzip 比 base64 后再 gzip 小三成；响应带 ETag（轮询未变只回「未变」）；
//! 大响应切成小块与终端、事件轮流发，打开大文件不卡住终端回显；正式版 `/_next/static/` 永久缓存。
//! 鉴权：设置页设访问密码，浏览器先过登录页（`/__berth/login`）拿 cookie；没设密码不监听。
//!
//! 帧格式（大端）：
//! - 页面 → 宿主，二进制：`[u32 meta 长度][meta JSON][请求体]`，meta =
//!   `{id, cmd, json, h?, etag?}`；`cmd` 为 `__subscribe`（请求体是事件名数组）/ `__log` 时不带 id。
//! - 页面 → 宿主，文本 `ping`：页面在前台时定时发，宿主立即回 `{"pong":true}`；只有它能证明上行
//!   还通（对端 RST 后下行可能还在收数据，页面的输入却全丢了）。
//! - 终端专线，页面 → 宿主，二进制 `[4][u32 channel][u64 偏移][按键字节]`（首字节 4；命令帧首字节是
//!   u32 meta 长度的高位，恒为 0）：偏移是这路 attach 的累计输入字节数，宿主按偏移去重（重连补发恰好
//!   执行一次），比已收位置大则视为页面丢弃了过期输入、直接跳过；序号由宿主按 termd 契约生成。
//! - 宿主 → 页面，文本：`{"resumed":bool}`（每次连上的第一条）、`{"e":事件,"p":载荷}`、`{}`（心跳）、
//!   `{"pong":true}`。页面带 `ze=1` 时，不小于 `GZIP_MIN_BYTES` 的事件改发二进制
//!   `[5][gzip 后的 {"e":事件,"p":载荷}]`。
//! - 宿主 → 页面，二进制：`[1][u32 channel][u32 序号][终端包]`；页面带 `z=1` 时改发
//!   `[3][u32 channel][deflate 块]`：每路终端一个 raw deflate 上下文（sync flush），解出
//!   `[u32 长度][终端包]` 序列，序号由页面按到达顺序自数。TUI 重绘高度重复，共享上下文约省 90%；
//!   `[2][u32 id][u8 flags][u32 宿主耗时 ms][u64 etag][响应块]`，flags 见 `FLAG_*`；
//!   终端专线另有 `[4][u32 channel][u64 偏移]`：该偏移之前的输入已写进终端，页面可丢弃缓冲。

use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::{Duration, Instant};

use futures::{SinkExt, StreamExt};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use tauri::ipc::{CallbackFn, InvokeBody, InvokeError, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{Listener, Manager};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::app_error::AppCommandError;
use crate::commands::terminal::{attach_terminal_to_sink, TerminalPacketSink};
use crate::terminal::error::{TerminalError, TerminalErrorCode};
use crate::terminal::manager::{TerminalManager, TerminalOperationError};

pub mod listen;

/// 正式版与 dev 实例同时运行时各占一个端口。
const PORT: u16 = if cfg!(debug_assertions) { 7421 } else { 7420 };
/// 上传附件、保存大文件是最大的请求体；超出视为异常。
const MAX_BODY_BYTES: usize = 128 * 1024 * 1024;
/// 小于此大小不压缩：gzip 头尾开销抵掉收益。
const GZIP_MIN_BYTES: usize = 1024;
/// 每个页面的待发事件上限：满了就标记溢出，重连后让页面整页重载。
const EVENT_QUEUE: usize = 4096;
/// 页面断线超过这么久就不再给它排队事件，只记下错过了（重连后整页重拉，不补发攒下的事件洪水）。
/// 手机切到别的 App 几分钟再回来照常排队补发，不必重载（总量由 `EVENT_QUEUE` 封顶）。
const EVENT_GRACE: Duration = Duration::from_secs(5 * 60);
/// 终端输出单独排队，满了推流等待（宿主侧按既有机制改发重同步），不挤占事件。
const TERMINAL_QUEUE: usize = 256;
/// 命令响应块（每块至多 `CHUNK_BYTES`）的排队上限，约 64 MB：满了说明页面收不动，断开让它重拉。
const RESPONSE_QUEUE: usize = 4096;
/// 页面断线超过这么久就丢弃它的队列与终端 attach（重连时页面就得整页重载）。断线超过
/// `EVENT_GRACE` 的页面回来本来就要重载，留久了只占内存；页面真正关掉时 shim 发 `CLOSE_BYE`，不等这么久。
const CLIENT_TTL: Duration = Duration::from_secs(10 * 60);
/// 设备 socket 上的连接（另一台 Berth）不受 `EVENT_GRACE` 限制：它重连见 `resumed: false` 不会重载，
/// 断线期间的事件照旧排队补发，留得也久。
const TRUSTED_CLIENT_TTL: Duration = Duration::from_secs(2 * 60 * 60);
/// 最近发出的数据消息留这么多字节：连接无声断掉时，已交给旧连接却没到页面的那几条按页面报的
/// 已收条数补发（终端包按序号交付，丢一包后面全卡住）。
const SENT_KEEP_BYTES: usize = 2 * 1024 * 1024;
/// 页面关闭（不是切后台）时 shim 用的关闭码：宿主立即丢弃这一页。
const CLOSE_BYE: u16 = 4000;
/// 空闲时的心跳间隔：shim 久收不到数据就判定连接已死并重连（iOS 切后台后连接常无声断掉）。
const HEARTBEAT: Duration = Duration::from_secs(15);
/// 远程诊断：超过它的事件（压缩前）、超过它的单次发送记 warn。
const LARGE_EVENT_BYTES: usize = 64 * 1024;
const SLOW_SEND: Duration = Duration::from_secs(1);
/// 响应切块大小：3 Mbps 下约 40ms 一块，块与块之间让终端和事件插队。
const CHUNK_BYTES: usize = 16 * 1024;
/// 内核未发送数据上限：约一块响应，慢链路上排队不超过百毫秒级。
#[cfg(target_os = "linux")]
const UNSENT_LOWAT: usize = CHUNK_BYTES;
/// 最近完成的响应留着：断线时没收到的，页面重连后重发同一 id 直接补。
/// 按总字节限：断线的页面要留半小时；放不下的响应断线后让页面重试。
const DONE_MAX_BYTES: usize = 4 * 1024 * 1024;
/// 桌面主窗口：浏览器的命令都以它的身份执行（同一套 ACL 与窗口作用域）。
const MAIN_WINDOW: &str = "main";
/// 注入页面的脚本：协议客户端（与本机 Berth 连对方设备共用一份，去掉 `export` 成页面内函数）
/// 加上 `shim.js`，包在一个函数作用域里。
static SHIM: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    const LINE: &str = include_str!("../../../src/lib/transport/remote-line.js");
    format!(
        "(function(){{\n{}\n{}\n}})()",
        LINE.replacen("export function createRemoteSession", "function createRemoteSession", 1),
        include_str!("shim.js")
    )
});
/// 设备 socket 在数据目录下的文件名（`berth node` 的设备视图按同名报给对方）。
#[cfg(unix)]
pub const DEVICE_SOCKET: &str = "remote.sock";

const FRAME_TERMINAL: u8 = 1;
const FRAME_RESPONSE: u8 = 2;
const FRAME_TERMINAL_DEFLATE: u8 = 3;
/// 终端专线：页面 → 宿主为按键字节流，宿主 → 页面为输入确认。
const FRAME_INPUT: u8 = 4;
/// gzip 压缩的事件（页面带 `ze=1` 才发）。
const FRAME_EVENT_GZIP: u8 = 5;
/// 输入遇到终端执行队列满时的重试：每次间隔与最多次数（约 5 秒）。
const INPUT_RETRY_DELAY: Duration = Duration::from_millis(20);
const INPUT_RETRIES: usize = 250;
const FLAG_OK: u8 = 1;
const FLAG_JSON: u8 = 2;
const FLAG_FIRST: u8 = 4;
const FLAG_LAST: u8 = 8;
const FLAG_GZIP: u8 = 16;
const FLAG_NOT_MODIFIED: u8 = 32;
/// attach 快照：响应体是 `[u32 meta 长度][快照 JSON（无 ansiBase64）][ANSI 原始字节]`，
/// 页面在本地补回 `ansiBase64`。
const FLAG_SNAPSHOT: u8 = 64;

type Body = UnsyncBoxBody<Bytes, Infallible>;
type Pending = Pin<Box<dyn Future<Output = InvokeResponse> + Send>>;

struct Remote<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    clients: Mutex<HashMap<String, Arc<Client>>>,
    /// 已挂 `listen_any` 的事件名；不卸载，每个名字一个闭包。
    hooked: Mutex<HashSet<String>>,
    /// 主窗口 URL，只用来让 IPC 按本地来源鉴权，来源不变就取一次。`webview.url()` 在 Linux 上
    /// 同步等主线程回话：每条命令都取的话，主线程一忙，命令连接的收发循环就跟着停住，
    /// 页面久收不到 pong 就判定断线重连（日志里成串的 `drop silent`）。
    main_url: std::sync::OnceLock<tauri::Url>,
    /// 已登录浏览器 cookie 的值（`listen` 按密码算出）；`None` 时一律拒绝。
    session: std::sync::RwLock<Option<String>>,
}

/// 一个浏览器页面（shim 生成的随机 id）。
struct Client {
    tx: mpsc::Sender<Message>,
    terminal_tx: mpsc::Sender<Message>,
    response_tx: mpsc::Sender<Message>,
    rx: Mutex<Receivers>,
    /// 第几条连接：新连接接管队列，旧连接（可能已无声断开）随即结束。
    generation: AtomicU64,
    takeover: Notify,
    calls: Mutex<Calls>,
    sent: Mutex<Sent>,
    events: Mutex<HashSet<String>>,
    /// 页面能解 deflate-raw：之后 attach 的终端输出压缩发送。
    deflate: AtomicBool,
    /// 页面能解 gzip 事件帧（`ze=1`）：大事件压缩后以二进制帧发。
    gzip_events: AtomicBool,
    /// 经设备 socket 连上的（另一台 Berth）：断线期间事件照旧排队，见 `TRUSTED_CLIENT_TTL`。
    trusted: AtomicBool,
    /// 是终端专线（`/__berth/term`）。
    terminal_line: bool,
    /// 终端专线：channel → 这路 attach 的输入状态。
    channels: Mutex<HashMap<u32, TermChannel>>,
    lagged: AtomicBool,
    disconnected_at: Mutex<Option<Instant>>,
}

struct Receivers {
    events: mpsc::Receiver<Message>,
    terminal: mpsc::Receiver<Message>,
    responses: mpsc::Receiver<Message>,
    /// 轮流发的起点：终端刷屏时命令响应照样有份。
    turn: usize,
}

/// 页面的命令 id 单调递增；重连后页面重发还没收到响应的请求（同一 id）。
#[derive(Default)]
struct Calls {
    last_id: u64,
    running: HashSet<u64>,
    done: VecDeque<(u64, Vec<Message>)>,
    done_bytes: usize,
}

/// 发给这一页的数据消息（不含首条 `resumed` 与心跳）：总条数与最近的若干条。
#[derive(Default)]
struct Sent {
    count: u64,
    recent: VecDeque<Message>,
    recent_bytes: usize,
}

impl Sent {
    fn record(&mut self, message: &Message) {
        self.count += 1;
        self.recent_bytes += message.len();
        self.recent.push_back(message.clone());
        while self.recent_bytes > SENT_KEEP_BYTES {
            let Some(old) = self.recent.pop_front() else {
                break;
            };
            self.recent_bytes -= old.len();
        }
    }

    /// 页面已收 `received` 条：返回还没到它手里的那些；缺口已不在保留范围内时返回 None。
    fn missing(&self, received: u64) -> Option<Vec<Message>> {
        let gap = usize::try_from(self.count.checked_sub(received)?).ok()?;
        let start = self.recent.len().checked_sub(gap)?;
        Some(self.recent.range(start..).cloned().collect())
    }
}

#[derive(Deserialize)]
struct Meta {
    #[serde(default)]
    id: u64,
    cmd: String,
    #[serde(default)]
    json: bool,
    #[serde(default)]
    h: HashMap<String, String>,
    etag: Option<String>,
}

/// 启动远程访问：监听地址按设置页（`listen`）绑定，可在运行中改。
pub async fn host<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    let remote = Arc::new(Remote {
        app: app.clone(),
        clients: Mutex::default(),
        hooked: Mutex::default(),
        main_url: std::sync::OnceLock::new(),
        session: std::sync::RwLock::default(),
    });
    tokio::spawn(reap(remote.clone()));
    let conn = app.state::<crate::db::AppDatabase>().conn.clone();
    let settings = match listen::load(&conn).await {
        Ok(settings) => settings,
        Err(error) => {
            tracing::warn!("[remote] load settings: {error}");
            listen::RemoteAccessSettings::default()
        }
    };
    #[cfg(unix)]
    tokio::spawn(device_socket(remote.clone()));
    app.manage(listen::Listeners::new(remote, conn));
    app.state::<listen::Listeners<R>>().apply(&settings).await;
}

/// 设备窗口的入口：数据目录下仅本用户可读写的 Unix socket，另一台设备经 `ssh -L` 转发进来。
/// 能连上就已过了本用户的 SSH 认证，所以免登录；不设访问密码也监听。
#[cfg(unix)]
async fn device_socket<R: tauri::Runtime>(remote: Arc<Remote<R>>) {
    use std::os::unix::fs::PermissionsExt;
    let Some(data) = std::env::var_os("BERTH_DATA_DIR") else {
        return;
    };
    let path = std::path::PathBuf::from(data).join(DEVICE_SOCKET);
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
            tokio::spawn(serve_connection(socket, remote.clone(), true));
        }
    }
}

/// 一个监听地址的接受循环；任务被 abort 时只停接受新连接。
async fn accept_loop<R: tauri::Runtime>(listener: tokio::net::TcpListener, remote: Arc<Remote<R>>) {
    loop {
        let Ok((socket, _)) = listener.accept().await else {
            continue;
        };
        // 终端回显一个字节也立刻发，不等 Nagle 攒包。
        let _ = socket.set_nodelay(true);
        limit_unsent(&socket);
        tokio::spawn(serve_connection(socket, remote.clone(), false));
    }
}

/// 设备 socket 的发送缓冲压小：节点按链路节奏读，读不动时这里的写就阻塞，分块轮转
/// （大响应与小响应、事件交替）才起作用；默认缓冲会先吞下几百 KB 再排进链路。
#[cfg(unix)]
fn small_send_buffer(socket: &tokio::net::UnixStream) {
    use std::os::fd::AsRawFd;
    let size = CHUNK_BYTES as libc::c_int;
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

/// 一条连接上的 HTTP / WebSocket；`trusted` 的连接（设备 socket）免登录。
async fn serve_connection<R: tauri::Runtime, S>(socket: S, remote: Arc<Remote<R>>, trusted: bool)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let service = service_fn(move |request| {
        let remote = remote.clone();
        async move { Ok::<_, Infallible>(handle(&remote, request, trusted).await) }
    });
    let _ = http1::Builder::new()
        .serve_connection(TokioIo::new(socket), service)
        .with_upgrades()
        .await;
}

/// 内核里没发出的数据最多留 `UNSENT_LOWAT`，其余留在应用队列。不限时内核发送缓冲可涨到
/// 4MB，在 ~200kbps 的中继上要排几分钟：轮流调度失效，宿主 8ms 的命令浏览器等了 26s，
/// 终端回显也排在大输出后面。
#[cfg(target_os = "linux")]
fn limit_unsent(socket: &tokio::net::TcpStream) {
    use std::os::fd::AsRawFd;
    let lowat = UNSENT_LOWAT as libc::c_int;
    // SAFETY: fd 在 socket 存活期间有效，参数是指向 c_int 的指针与其长度。
    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::IPPROTO_TCP,
            libc::TCP_NOTSENT_LOWAT,
            std::ptr::addr_of!(lowat).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if result != 0 {
        tracing::warn!(
            "[remote] TCP_NOTSENT_LOWAT failed: {}",
            std::io::Error::last_os_error()
        );
    }
}

// ponytail: 只在 Linux 设；macOS 宿主要远程时再补（同名选项）。
#[cfg(not(target_os = "linux"))]
fn limit_unsent(_socket: &tokio::net::TcpStream) {}

/// 丢掉断线太久的页面：接收端随之释放，挂在上面的终端推流发送失败后 detach。
async fn reap<R: tauri::Runtime>(remote: Arc<Remote<R>>) {
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let mut clients = remote.clients.lock().expect("remote clients");
        clients.retain(|_, client| !client.expired());
    }
}

impl Client {
    fn new(terminal_line: bool) -> Self {
        let (tx, events) = mpsc::channel(EVENT_QUEUE);
        let (terminal_tx, terminal) = mpsc::channel(TERMINAL_QUEUE);
        let (response_tx, responses) = mpsc::channel(RESPONSE_QUEUE);
        Client {
            tx,
            terminal_tx,
            response_tx,
            rx: Mutex::new(Receivers {
                events,
                terminal,
                responses,
                turn: 0,
            }),
            generation: AtomicU64::new(0),
            takeover: Notify::new(),
            calls: Mutex::default(),
            sent: Mutex::default(),
            events: Mutex::default(),
            deflate: AtomicBool::new(false),
            gzip_events: AtomicBool::new(false),
            trusted: AtomicBool::new(false),
            terminal_line,
            channels: Mutex::default(),
            lagged: AtomicBool::new(false),
            disconnected_at: Mutex::new(Some(Instant::now())),
        }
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

    fn queue_event(&self, message: Message) {
        if self.tx.try_send(message).is_err() {
            self.lagged.store(true, Ordering::Relaxed);
        }
    }

    /// 响应排队；满了说明页面收不动：断开当前连接，页面重连见 `resumed: false` 整页重拉。
    fn queue_response(&self, message: Message) {
        if let Err(mpsc::error::TrySendError::Full(_)) = self.response_tx.try_send(message) {
            self.lagged.store(true, Ordering::Relaxed);
            self.takeover.notify_waiters();
        }
    }
}

impl<R: tauri::Runtime> Remote<R> {
    fn client(&self, id: &str) -> Arc<Client> {
        self.clients
            .lock()
            .expect("remote clients")
            .entry(id.to_owned())
            .or_insert_with(|| Arc::new(Client::new(id.ends_with("/term"))))
            .clone()
    }

    fn subscribe(self: &Arc<Self>, client: &Client, mut events: HashSet<String>) {
        // 页面传来的名字不可信：Tauri 对非法事件名（如带 `.` 的终端 id）直接 panic，panic 发生在
        // 持锁期间会毒化 `hooked`，之后所有页面一订阅就断线。这类名字本机也收不到，丢掉即可。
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
                self.app.listen_any(event.clone(), move |event| {
                    remote.broadcast(&name, event.payload());
                });
            }
        }
        *client.events.lock().expect("client events") = events;
    }

    fn broadcast(&self, event: &str, payload: &str) {
        let line = format!(
            "{{\"e\":{},\"p\":{}}}",
            serde_json::to_string(event).unwrap_or_default(),
            if payload.is_empty() { "null" } else { payload }
        );
        if line.len() > LARGE_EVENT_BYTES {
            // 事件整条发、不切块：慢链路上一条大事件就能让页面超过判活时限
            tracing::warn!("[remote] large event {event}: {} bytes", line.len());
        }
        // 压缩版按需算一次，所有能解的页面共用。
        let mut gzipped: Option<Option<Message>> = None;
        let text = Message::Text(line.as_str().into());
        for client in self.clients.lock().expect("remote clients").values() {
            if !client.takes_event(event) {
                continue;
            }
            let compressed = (line.len() >= GZIP_MIN_BYTES
                && client.gzip_events.load(Ordering::Relaxed))
            .then(|| {
                gzipped
                    .get_or_insert_with(|| {
                        gzip(
                            vec![FRAME_EVENT_GZIP],
                            line.as_bytes(),
                            flate2::Compression::fast(),
                        )
                        .map(|frame| Message::Binary(frame.into()))
                    })
                    .clone()
            })
            .flatten();
            client.queue_event(compressed.unwrap_or_else(|| text.clone()));
        }
    }
}

async fn handle<R: tauri::Runtime>(remote: &Arc<Remote<R>>, request: Request<Incoming>, trusted: bool) -> Response<Body> {
    let path = request.uri().path().to_owned();
    if path == "/__berth/login" {
        return login(remote, request).await;
    }
    // 插件页是不透明源，取自己的资源不带 cookie：靠地址里的令牌鉴权（见 `plugin_token`）。
    if let Some(rest) = path.strip_prefix("/__berth/plugin/") {
        let (token, rest) = rest.split_once('/').unwrap_or((rest, ""));
        if !trusted && plugin_token(remote).as_deref() != Some(token) {
            return plain(StatusCode::UNAUTHORIZED, "sign in required");
        }
        if request.method() != Method::GET {
            return plain(StatusCode::METHOD_NOT_ALLOWED, "GET only");
        }
        let headers = request.headers().clone();
        return plugin_page(&format!("/{rest}"), &headers).await;
    }
    // 清单与图标由浏览器不带 cookie 地取（添加到主屏幕），放行；其余都要登录。
    let public = path == "/manifest.webmanifest" || path.starts_with("/icon");
    if !public && !trusted && !signed_in(remote, request.headers()) {
        if request.method() == Method::GET && !path.starts_with("/__berth/") {
            return html(StatusCode::UNAUTHORIZED, LOGIN_PAGE);
        }
        return plain(StatusCode::UNAUTHORIZED, "sign in required");
    }
    if let Some(rest) = path.strip_prefix("/__berth/device/") {
        return device_line(request, rest);
    }
    if path == "/__berth/ws" || path == "/__berth/term" {
        let query: HashMap<String, String> = request
            .uri()
            .query()
            .map(|query| {
                query
                    .split('&')
                    .filter_map(|pair| pair.split_once('='))
                    .map(|(key, value)| (key.to_owned(), value.to_owned()))
                    .collect()
            })
            .unwrap_or_default();
        let received = query.get("received").and_then(|value| value.parse().ok());
        let deflate = query.get("z").is_some_and(|value| value == "1");
        let gzip_events = query.get("ze").is_some_and(|value| value == "1");
        // 专线与命令线各是一个独立的 Client（各自的队列、补发计数）。
        let line = |client: &String| {
            if path == "/__berth/term" {
                format!("{client}/term")
            } else {
                client.clone()
            }
        };
        return match query.get("client") {
            Some(client) => upgrade(
                remote,
                request,
                line(client),
                received.unwrap_or(0),
                (deflate, gzip_events, trusted),
            ),
            None => plain(StatusCode::BAD_REQUEST, "client is required"),
        };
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
            .body(full(Vec::new()))
            .unwrap_or_default();
    }
    let query = request
        .uri()
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    match asset(&remote.app, &path, &query, &headers).await {
        Ok((mime, mut bytes)) => {
            if mime.starts_with("text/html") {
                bytes = inject_shim(bytes, plugin_token(remote).as_deref().unwrap_or("-"));
            }
            // 正式版的 chunk 名带内容哈希；dev 的不一定，永久缓存会拿到旧代码。
            // pdf.js 资源路径带版本号（`/pdfjs/<版本>/`），dev 下也不会变。
            let immutable = path.starts_with("/pdfjs/")
                || (!tauri::is_dev() && path.starts_with("/_next/static/"));
            respond(
                &headers,
                StatusCode::OK,
                &mime,
                bytes,
                immutable.then_some(path.as_str()),
            )
        }
        Err(error) => plain(StatusCode::NOT_FOUND, &error),
    }
}

/// 远程浏览器到另一台设备的线路（`/__berth/device/<设备 id>/__berth/ws|term?…`）。桌面页面直接连
/// 宿主为这台设备开的回环端口（`devices::proxy_port`），浏览器在别的机器上连不到，由这里转过去：
/// 先回浏览器的升级，再向回环端口发一条同样的升级请求，两边字节原样对拷。只转已开端口的设备，
/// 不带浏览器的 cookie。
fn device_line(request: Request<Incoming>, rest: &str) -> Response<Body> {
    let Some((device, path)) = rest.split_once('/') else {
        return plain(StatusCode::NOT_FOUND, "device line not found");
    };
    let Some(port) = device.parse().ok().and_then(crate::devices::proxy_port) else {
        return plain(StatusCode::NOT_FOUND, "device is not connected");
    };
    let path = format!("/{path}");
    if path != "/__berth/ws" && path != "/__berth/term" {
        return plain(StatusCode::NOT_FOUND, "device line not found");
    }
    let Some(key) = request
        .headers()
        .get(header::SEC_WEBSOCKET_KEY)
        .and_then(|key| key.to_str().ok())
        .map(str::to_owned)
    else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let query = request
        .uri()
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    let accept = derive_accept_key(key.as_bytes());
    tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        let Ok(upgraded) = hyper::upgrade::on(request).await else {
            return;
        };
        let Ok(mut line) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else {
            return;
        };
        let _ = line.set_nodelay(true);
        let head = format!(
            "GET {path}{query} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: Upgrade\r\n\
             Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\n\r\n"
        );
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
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(empty())
        .unwrap_or_default()
}

fn upgrade<R: tauri::Runtime>(
    remote: &Arc<Remote<R>>,
    request: Request<Incoming>,
    client_id: String,
    received: u64,
    (deflate, gzip_events, trusted): (bool, bool, bool),
) -> Response<Body> {
    let Some(key) = request.headers().get(header::SEC_WEBSOCKET_KEY) else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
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
        let client = remote.client(&client_id);
        client.deflate.store(deflate, Ordering::Relaxed);
        client.gzip_events.store(gzip_events, Ordering::Relaxed);
        client.trusted.store(trusted, Ordering::Relaxed);
        serve(&remote, &client_id, client, received, socket).await;
    });
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(empty())
        .unwrap_or_default()
}

/// 一条连接：接管这一页的队列（旧连接随即结束）。第一条告诉页面宿主是否还保有它的状态：
/// `resumed: false` 且页面之前连上过（宿主重启、页面掉线太久被回收、断线期间事件溢出、
/// 旧连接上丢的消息已补不回），页面就整页重载；否则先补发页面没收到的，再接着发队列。
async fn serve<R: tauri::Runtime>(
    remote: &Arc<Remote<R>>,
    client_id: &str,
    client: Arc<Client>,
    received: u64,
    mut socket: WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>,
) {
    client.takeover.notify_waiters();
    let takeover = client.takeover.notified();
    tokio::pin!(takeover);
    takeover.as_mut().enable();
    let generation = client.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let lagged = client.lagged.swap(false, Ordering::Relaxed);
    *client
        .disconnected_at
        .lock()
        .expect("client disconnected_at") = None;
    let missing = client.sent.lock().expect("client sent").missing(received);
    let resumed = generation > 1 && !lagged && missing.is_some();
    let first = format!("{{\"resumed\":{resumed}}}");
    let mut bye = false;
    // 连接为什么结束：对端 RST 时页面常收不到 close，要靠 shim 的探测发现。
    let mut ended = "replay failed".to_owned();
    let mut alive = socket.send(Message::Text(first.into())).await.is_ok();
    for message in missing.into_iter().flatten() {
        if !alive {
            break;
        }
        alive = socket.send(message).await.is_ok();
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
                        Some(Ok(Message::Binary(frame))) => {
                            if frame.first() == Some(&FRAME_INPUT) {
                                input(&client, &frame);
                            } else {
                                request(remote, &client, frame);
                            }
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
                message = next_outgoing(&client) => {
                    client.sent.lock().expect("client sent").record(&message);
                    let (bytes, started) = (message.len(), Instant::now());
                    if let Err(error) = socket.send(message).await {
                        ended = format!("send error: {error}");
                        break;
                    }
                    last_out = Instant::now();
                    // 一次发送卡住期间读循环不转、pong 也回不去：页面久收不到数据就断线重连
                    if started.elapsed() > SLOW_SEND {
                        tracing::warn!(
                            "[remote] {client_id}: slow send {bytes} bytes in {}ms",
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
    // 页面正常关掉（bye）不必看；其余是断线，带上两个方向各自停了多久
    if bye {
        tracing::info!("[remote] {client_id}: connection {generation} ended: {ended}");
    } else {
        tracing::warn!(
            "[remote] {client_id}: connection {generation} ended: {ended} last_in={}ms last_out={}ms",
            last_in.elapsed().as_millis(),
            last_out.elapsed().as_millis()
        );
    }
    if client.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    if bye {
        remote
            .clients
            .lock()
            .expect("remote clients")
            .remove(client_id);
        return;
    }
    *client
        .disconnected_at
        .lock()
        .expect("client disconnected_at") = Some(Instant::now());
}

/// 终端、事件、命令响应三队轮流取一条。
fn next_outgoing(client: &Client) -> impl Future<Output = Message> + '_ {
    std::future::poll_fn(move |cx| {
        let mut rx = client.rx.lock().expect("client rx");
        for step in 0..3 {
            let which = (rx.turn + step) % 3;
            let polled = match which {
                0 => rx.terminal.poll_recv(cx),
                1 => rx.events.poll_recv(cx),
                _ => rx.responses.poll_recv(cx),
            };
            if let Poll::Ready(Some(message)) = polled {
                rx.turn = which + 1;
                return Poll::Ready(message);
            }
        }
        Poll::Pending
    })
}

/// 解一帧请求并开始执行：派发在读循环里按到达顺序进行（与 webview 自己的 IPC 一样），
/// 等结果在单独的任务里，慢命令不挡后面的命令。
fn request<R: tauri::Runtime>(remote: &Arc<Remote<R>>, client: &Arc<Client>, frame: Bytes) {
    let Some((meta, body)) = split_frame(&frame) else {
        tracing::warn!("[remote] malformed request frame");
        return;
    };
    match meta.cmd.as_str() {
        "__subscribe" => {
            let events: HashSet<String> = serde_json::from_slice(&body).unwrap_or_default();
            remote.subscribe(client, events);
            return;
        }
        "__log" => {
            // 浏览器页面的未捕获错误、慢命令：远端（如 iPad Safari）没有开发者工具可看。
            tracing::warn!("[remote] page: {}", String::from_utf8_lossy(&body));
            return;
        }
        _ => {}
    }
    let id = meta.id;
    {
        let mut calls = client.calls.lock().expect("client calls");
        if let Some((_, frames)) = calls.done.iter().find(|(done, _)| *done == id) {
            // 断线时没收到的响应：原样补发（页面按 id 去重）。
            for frame in frames {
                client.queue_response(frame.clone());
            }
            return;
        }
        if calls.running.contains(&id) {
            return;
        }
        if id <= calls.last_id {
            drop(calls);
            let error = failure("The connection dropped before the reply arrived; retry.".into());
            send_response(client, id, &meta.cmd, error, Duration::ZERO, None);
            return;
        }
        calls.last_id = id;
        calls.running.insert(id);
    }
    let started = Instant::now();
    let client = client.clone();
    let pending = invoke(remote, &client, &meta, body);
    tokio::spawn(async move {
        let response = pending.await;
        send_response(
            &client,
            id,
            &meta.cmd,
            response,
            started.elapsed(),
            meta.etag.as_deref(),
        );
    });
}

fn split_frame(frame: &Bytes) -> Option<(Meta, Bytes)> {
    let len = u32::from_be_bytes(frame.get(..4)?.try_into().ok()?) as usize;
    let meta = serde_json::from_slice(frame.get(4..4 + len)?).ok()?;
    Some((meta, frame.slice(4 + len..)))
}

/// 以桌面主窗口的身份执行一条命令，结果与 Tauri IPC 协议一致。同步部分（含主线程派发）立即执行。
fn invoke<R: tauri::Runtime>(remote: &Arc<Remote<R>>, client: &Arc<Client>, meta: &Meta, body: Bytes) -> Pending {
    let ready = |response: InvokeResponse| -> Pending { Box::pin(async move { response }) };
    let body = if meta.json {
        match serde_json::from_slice(&body) {
            Ok(value) => InvokeBody::Json(value),
            Err(_) if body.is_empty() => InvokeBody::Json(serde_json::Value::Null),
            Err(error) => return ready(failure(error.to_string())),
        }
    } else {
        InvokeBody::Raw(body.to_vec())
    };
    if meta.cmd == "terminal_attach_channel" {
        let remote = remote.clone();
        let client = client.clone();
        return Box::pin(async move { attach_terminal(&remote, &client, body).await });
    }
    if meta.cmd == "terminal_resize_attached" {
        if let Some(pending) = resize_on_channel(client, &body) {
            return pending;
        }
    }
    if meta.cmd == "terminal_detach" {
        forget_channels(client, &body);
    }
    let app = &remote.app;
    let Some(webview) = app.get_webview(MAIN_WINDOW) else {
        return ready(failure(
            "The Berth desktop main window is not open on the host.".into(),
        ));
    };
    let url = match remote.main_url.get() {
        Some(url) => url.clone(),
        None => match webview.url() {
            Ok(url) => remote.main_url.get_or_init(|| url).clone(),
            Err(error) => return ready(failure(error.to_string())),
        },
    };
    let mut headers = HeaderMap::new();
    for (name, value) in &meta.h {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.insert(name, value);
        }
    }
    let content_type = if meta.json {
        "application/json"
    } else {
        "application/octet-stream"
    };
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    let request = InvokeRequest {
        cmd: meta.cmd.clone(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url,
        body,
        headers,
        invoke_key: app.invoke_key().to_owned(),
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    // 与 webview 自己的 IPC 一样在主线程分发：同步命令的线程语义不变。
    let dispatched = app.run_on_main_thread(move || {
        webview.on_message(
            request,
            Box::new(move |_webview, _cmd, response, _callback, _error| {
                let _ = tx.send(response);
            }),
        );
    });
    if let Err(error) = dispatched {
        return ready(failure(error.to_string()));
    }
    Box::pin(async move {
        rx.await
            .unwrap_or_else(|_| failure("The command was dropped without a response.".into()))
    })
}

/// 终端输出走这一页的连接：`[1][u32 channel][u32 序号][包]`，由 shim 交给前端 `Channel` 的回调
/// （与桌面 Channel 消息形状相同）。
struct ChannelSink {
    channel: u32,
    index: u64,
    tx: mpsc::Sender<Message>,
    deflate: Option<flate2::Compress>,
}

impl TerminalPacketSink for ChannelSink {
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
            return self.tx.send(Message::Binary(frame.into())).await.is_ok();
        }
        let mut frame = Vec::with_capacity(9 + packet.len());
        frame.push(FRAME_TERMINAL);
        frame.extend_from_slice(&self.channel.to_be_bytes());
        // ponytail: 序号截成 u32，单个 attach 超过 40 亿包才回绕
        frame.extend_from_slice(&(self.index as u32).to_be_bytes());
        frame.extend_from_slice(&packet);
        self.index += 1;
        self.tx.send(Message::Binary(frame.into())).await.is_ok()
    }
}

/// 压缩 `input` 并 sync flush，追加到 `out`：页面收到这一块就能解出全部内容。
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

async fn attach_terminal<R: tauri::Runtime>(
    remote: &Remote<R>,
    client: &Arc<Client>,
    body: InvokeBody,
) -> InvokeResponse {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        terminal_id: String,
        client_id: String,
        on_output: String,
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
        tx: client.terminal_tx.clone(),
        deflate: client
            .deflate
            .load(Ordering::Relaxed)
            .then(|| flate2::Compress::new(flate2::Compression::fast(), false)),
    };
    let manager = remote.app.state::<TerminalManager>().inner().clone();
    match attach_terminal_to_sink(&manager, args.terminal_id, args.client_id, sink).await {
        Ok(snapshot) => {
            open_channel(&manager, client, channel, ids);
            snapshot_response(snapshot)
        }
        Err(error) => InvokeResponse::Err(InvokeError(
            serde_json::to_value::<AppCommandError>(error).unwrap_or_default(),
        )),
    }
}

/// 快照响应：ANSI 不走 base64（`FLAG_SNAPSHOT`），页面在本地补回 `ansiBase64`。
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
        client.response_tx.clone(),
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
    acks: mpsc::Sender<Message>,
    channel: u32,
    ids: (String, String),
    mut ops: mpsc::UnboundedReceiver<TermOp>,
) {
    while let Some(op) = ops.recv().await {
        match op {
            TermOp::Input { data, end } => {
                let result = ordered(
                    &manager,
                    &ids,
                    move |manager, terminal, client, sequence| {
                        manager
                            .write_attached(terminal, client, sequence, &data)
                            .map(|_| ())
                    },
                )
                .await;
                if let Err(error) = result {
                    tracing::warn!("[remote] terminal input dropped: {error}");
                }
                let mut frame = Vec::with_capacity(13);
                frame.push(FRAME_INPUT);
                frame.extend_from_slice(&channel.to_be_bytes());
                frame.extend_from_slice(&end.to_be_bytes());
                // 队列满时丢掉这条确认：确认是累计的，下一条会覆盖它。
                let _ = acks.try_send(Message::Binary(frame.into()));
            }
            TermOp::Resize { rows, cols, reply } => {
                let result = ordered(
                    &manager,
                    &ids,
                    move |manager, terminal, client, sequence| {
                        manager.resize_attached(terminal, client, sequence, cols, rows)
                    },
                )
                .await;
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

/// 以 termd 已收下的下一个序号执行一次输入操作；执行队列满时稍候重试（没执行的不会重复）。
async fn ordered<T, F>(
    manager: &TerminalManager,
    ids: &(String, String),
    op: F,
) -> Result<T, TerminalOperationError>
where
    T: Send + 'static,
    F: Fn(&TerminalManager, &str, &str, u64) -> Result<T, TerminalOperationError>
        + Send
        + Sync
        + 'static,
{
    let op = Arc::new(op);
    for _ in 0..INPUT_RETRIES {
        let (manager, op) = (manager.clone(), op.clone());
        let (terminal, client) = ids.clone();
        let result = tokio::task::spawn_blocking(move || {
            let sequence = manager.accepted_input_sequence(&terminal, &client)? + 1;
            op(&manager, &terminal, &client, sequence)
        })
        .await
        .unwrap_or_else(|_| Err(TerminalErrorCode::TerminalTransportDisconnected.into()));
        let backpressure = matches!(
            result,
            Err(TerminalOperationError::Runtime(
                TerminalError::InputBackpressure
            )) | Err(TerminalOperationError::Protocol(
                TerminalErrorCode::InputBackpressure
            ))
        );
        if !backpressure {
            return result;
        }
        tokio::time::sleep(INPUT_RETRY_DELAY).await;
    }
    Err(TerminalErrorCode::InputBackpressure.into())
}

fn failure(message: String) -> InvokeResponse {
    InvokeResponse::Err(InvokeError(serde_json::Value::String(message)))
}

/// 响应切块排进这一页的响应队列，并留一份给断线重发。
fn send_response(
    client: &Client,
    id: u64,
    cmd: &str,
    response: InvokeResponse,
    took: Duration,
    etag: Option<&str>,
) {
    if let InvokeResponse::Err(InvokeError(error)) = &response {
        // 轮询命令（如 termd 未启动时的 terminal_list_sessions）每 2 秒同样失败一次：
        // 只在失败内容变化时记，连续重复不刷屏。
        static LAST_FAILURE: Mutex<String> = Mutex::new(String::new());
        let line = format!("{cmd} failed: {error}");
        let mut last = LAST_FAILURE.lock().unwrap_or_else(|e| e.into_inner());
        if *last != line {
            tracing::warn!("[remote] {line}");
            *last = line;
        }
    }
    let snapshot = cmd == "terminal_attach_channel" || cmd == "terminal_resize_attached";
    let frames = response_frames(id, response, took, etag, snapshot);
    for frame in &frames {
        client.queue_response(frame.clone());
    }
    let mut calls = client.calls.lock().expect("client calls");
    calls.running.remove(&id);
    let size: usize = frames.iter().map(Message::len).sum();
    if size <= DONE_MAX_BYTES {
        while calls.done_bytes + size > DONE_MAX_BYTES {
            let Some((_, old)) = calls.done.pop_front() else {
                break;
            };
            calls.done_bytes -= old.iter().map(Message::len).sum::<usize>();
        }
        calls.done_bytes += size;
        calls.done.push_back((id, frames));
    }
}

fn response_frames(
    id: u64,
    response: InvokeResponse,
    took: Duration,
    etag: Option<&str>,
    snapshot: bool,
) -> Vec<Message> {
    let (mut flags, mut bytes) = match response {
        InvokeResponse::Ok(InvokeResponseBody::Json(json)) => {
            (FLAG_OK | FLAG_JSON, json.into_bytes())
        }
        InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) if snapshot => {
            (FLAG_OK | FLAG_SNAPSHOT, bytes)
        }
        InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) => (FLAG_OK, bytes),
        InvokeResponse::Err(InvokeError(value)) => {
            (FLAG_JSON, serde_json::to_vec(&value).unwrap_or_default())
        }
    };
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    let hash = hasher.finish();
    // 只缓存成功结果：出错不回「未变」。
    if flags & FLAG_OK != 0 && etag == Some(format!("{hash:x}").as_str()) {
        flags |= FLAG_NOT_MODIFIED;
        bytes.clear();
    } else if flags & (FLAG_JSON | FLAG_SNAPSHOT) != 0 && bytes.len() >= GZIP_MIN_BYTES {
        if let Some(gzipped) = gzip(Vec::new(), &bytes, flate2::Compression::fast()) {
            flags |= FLAG_GZIP;
            bytes = gzipped;
        }
    }
    let took = u32::try_from(took.as_millis()).unwrap_or(u32::MAX);
    let chunks: Vec<&[u8]> = if bytes.is_empty() {
        vec![&[]]
    } else {
        bytes.chunks(CHUNK_BYTES).collect()
    };
    let last = chunks.len() - 1;
    chunks
        .into_iter()
        .enumerate()
        .map(|(index, chunk)| {
            let mut chunk_flags = flags;
            if index == 0 {
                chunk_flags |= FLAG_FIRST;
            }
            if index == last {
                chunk_flags |= FLAG_LAST;
            }
            let mut frame = Vec::with_capacity(18 + chunk.len());
            frame.push(FRAME_RESPONSE);
            frame.extend_from_slice(&(id as u32).to_be_bytes());
            frame.push(chunk_flags);
            frame.extend_from_slice(&took.to_be_bytes());
            frame.extend_from_slice(&hash.to_be_bytes());
            frame.extend_from_slice(chunk);
            Message::Binary(frame.into())
        })
        .collect()
}

/// 把 shim 插在 `<head>` 最前：先于页面所有脚本执行。插件资源令牌一并交给前端。
fn inject_shim(html: Vec<u8>, plugin_token: &str) -> Vec<u8> {
    let text = String::from_utf8_lossy(&html);
    let Some(head) = text.find("<head") else {
        return html;
    };
    let Some(close) = text[head..].find('>') else {
        return html;
    };
    let at = head + close + 1;
    let mut injected = String::with_capacity(text.len() + SHIM.len() + 20);
    injected.push_str(&text[..at]);
    injected.push_str("<script>window.__BERTH_PLUGIN_TOKEN__=");
    injected.push_str(&serde_json::to_string(plugin_token).unwrap_or_default());
    injected.push(';');
    injected.push_str(&SHIM);
    injected.push_str("</script>");
    injected.push_str(&text[at..]);
    injected.into_bytes()
}

/// 插件资源地址里的令牌（`/__berth/plugin/<令牌>/<插件>/…`），由 session 派生：随密码一起变，
/// 只能读插件资源，经 Referer 泄露也拿不到 cookie。没设密码时为 `None`，只有设备 socket 能取。
fn plugin_token<R: tauri::Runtime>(remote: &Remote<R>) -> Option<String> {
    use sha2::{Digest, Sha256};
    let session = remote.session.read().expect("remote session").clone()?;
    let digest = format!("{:x}", Sha256::digest(format!("plugin\n{session}")));
    Some(digest[..32].to_owned())
}

/// 插件页面资源（docs/plugin-architecture.md §2.4）。与本页同源，所以页面 iframe 不带
/// allow-same-origin（不透明源，碰不到宿主）；它取自己的资源成了跨源请求，回 CORS 头。
async fn plugin_page(path: &str, headers: &HeaderMap) -> Response<Body> {
    // 不透明源下 CSP 的 'self' 不可靠，写明本服务的地址
    let origin = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .map(|host| format!("http://{host} https://{host}"))
        .unwrap_or_else(|| "'self'".to_owned());
    let path = path.to_owned();
    let asset = tokio::task::spawn_blocking(move || {
        crate::commands::plugin_views::page_asset(&path, &origin)
    })
    .await
    .unwrap_or_else(|error| Err(error.to_string()));
    match asset {
        Ok(asset) => {
            let mut response = respond(headers, StatusCode::OK, asset.mime, asset.bytes, None);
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

/// dev 转发 devUrl（Next dev server）；正式版读内嵌资源（自动补 `.html` / `index.html`）。
async fn asset<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    path: &str,
    query: &str,
    headers: &HeaderMap,
) -> Result<(String, Vec<u8>), String> {
    if tauri::is_dev() {
        let base = app
            .config()
            .build
            .dev_url
            .clone()
            .ok_or_else(|| "devUrl is not configured".to_owned())?;
        let url = format!("{}{path}{query}", base.as_str().trim_end_matches('/'));
        // RSC 请求头（`RSC`、`Next-Router-*`、`Next-Url`）必须带上：缺了 Next dev 回整页 HTML，
        // 前端认不出 RSC 载荷，每次路由跳转都退化成整页重载。
        let mut request = reqwest::Client::new().get(&url);
        for (name, value) in headers {
            let name = name.as_str();
            if name == "rsc" || name.starts_with("next-") {
                request = request.header(name, value.as_bytes());
            }
        }
        let response = request.send().await.map_err(|error| error.to_string())?;
        if !response.status().is_success() {
            return Err(format!("{url}: {}", response.status()));
        }
        let mime = response
            .headers()
            .get(header::CONTENT_TYPE.as_str())
            .and_then(|value| value.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let bytes = response.bytes().await.map_err(|error| error.to_string())?;
        return Ok((mime, bytes.to_vec()));
    }
    let asset = app
        .asset_resolver()
        .get(path.to_owned())
        .ok_or_else(|| format!("{path} not found"))?;
    Ok((asset.mime_type, asset.bytes))
}

/// 统一出口：ETag / 304、缓存头、按需 gzip。`immutable` 是内容永不变的静态资源的路径：
/// 永久缓存，压缩结果按路径留着，同一资源不再重复压缩。
fn respond(
    request: &HeaderMap,
    status: StatusCode,
    mime: &str,
    bytes: Vec<u8>,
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
    let matched = status == StatusCode::OK
        && request
            .get(header::IF_NONE_MATCH)
            .is_some_and(|value| value.as_bytes() == etag.as_bytes());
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
    if bytes.len() >= GZIP_MIN_BYTES && compressible(mime) && accepts_gzip(request) {
        let gzipped = match immutable {
            Some(path) => static_gzip(path, &bytes),
            None => gzip(Vec::new(), &bytes, flate2::Compression::default()).map(Bytes::from),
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

/// 压缩后追加到 `out` 之后（帧头可以先放进 `out`）。
fn gzip(out: Vec<u8>, bytes: &[u8], level: flate2::Compression) -> Option<Vec<u8>> {
    let mut encoder = flate2::write::GzEncoder::new(out, level);
    encoder.write_all(bytes).ok()?;
    encoder.finish().ok()
}

/// 永久缓存的静态资源按路径留压缩结果：正式版内嵌资源只有那几个 chunk，总量就是前端包大小。
fn static_gzip(path: &str, bytes: &[u8]) -> Option<Bytes> {
    static CACHE: std::sync::LazyLock<Mutex<HashMap<String, Bytes>>> =
        std::sync::LazyLock::new(Mutex::default);
    if let Some(hit) = CACHE.lock().expect("gzip cache").get(path) {
        return Some(hit.clone());
    }
    let gzipped = Bytes::from(gzip(Vec::new(), bytes, flate2::Compression::default())?);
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

fn compressible(mime: &str) -> bool {
    mime.starts_with("text/")
        || ["javascript", "json", "svg", "xml", "wasm"]
            .iter()
            .any(|kind| mime.contains(kind))
}

fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("gzip"))
}

/// 登录 cookie 名：dev 与正式版同 IP 不同端口，cookie 不分端口，名字要分开。
const SESSION_COOKIE: &str = if cfg!(debug_assertions) {
    "berth_remote_dev"
} else {
    "berth_remote"
};
const LOGIN_PAGE: &str = include_str!("login.html");

fn signed_in<R: tauri::Runtime>(remote: &Remote<R>, headers: &HeaderMap) -> bool {
    let Some(session) = remote.session.read().expect("remote session").clone() else {
        return false;
    };
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .any(|(name, value)| name == SESSION_COOKIE && value == session)
}

/// `POST /__berth/login`，请求体是密码原文：对了种 cookie，错了停一秒再回，拖慢猜密码。
async fn login<R: tauri::Runtime>(remote: &Remote<R>, request: Request<Incoming>) -> Response<Body> {
    if request.method() != Method::POST {
        return html(StatusCode::OK, LOGIN_PAGE);
    }
    let Ok(body) = http_body_util::Limited::new(request.into_body(), 4096)
        .collect()
        .await
    else {
        return plain(StatusCode::PAYLOAD_TOO_LARGE, "too large");
    };
    let input = String::from_utf8_lossy(&body.to_bytes()).into_owned();
    let session = remote.session.read().expect("remote session").clone();
    match session {
        Some(session) if listen::check_password(&input, &session).await => Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(
                header::SET_COOKIE,
                format!(
                    "{SESSION_COOKIE}={session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000"
                ),
            )
            .body(empty())
            .unwrap_or_default(),
        _ => {
            tokio::time::sleep(Duration::from_secs(1)).await;
            plain(StatusCode::UNAUTHORIZED, "wrong password")
        }
    }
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

    fn subscribed(event: &str) -> Client {
        let client = Client::new(false);
        client.events.lock().unwrap().insert(event.to_owned());
        *client.disconnected_at.lock().unwrap() = None;
        client
    }

    fn away(client: &Client, for_: Duration) {
        *client.disconnected_at.lock().unwrap() = Instant::now().checked_sub(for_);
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

    #[test]
    fn pages_disconnected_past_the_ttl_expire() {
        let client = subscribed("e");
        assert!(!client.expired());
        away(&client, CLIENT_TTL + Duration::from_secs(1));
        assert!(client.expired());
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
    fn a_full_response_queue_marks_the_page_lagged() {
        let client = subscribed("e");
        for _ in 0..RESPONSE_QUEUE {
            client.queue_response(Message::Binary(Bytes::from_static(b"x")));
        }
        assert!(!client.lagged.load(Ordering::Relaxed));
        client.queue_response(Message::Binary(Bytes::from_static(b"x")));
        assert!(client.lagged.load(Ordering::Relaxed));
    }

    #[test]
    fn event_frames_gunzip_to_the_plain_line_and_static_assets_compress_once() {
        let line = br#"{"e":"x","p":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#;
        let frame = gzip(vec![FRAME_EVENT_GZIP], line, flate2::Compression::fast()).unwrap();
        assert_eq!(frame[0], FRAME_EVENT_GZIP);
        let mut plain = Vec::new();
        std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&frame[1..]), &mut plain)
            .unwrap();
        assert_eq!(plain, line);

        let first = static_gzip("/_next/static/test.js", line).unwrap();
        // 第二次不再压缩：内容不同也拿回缓存的同一份（同一块内存）。
        let second = static_gzip("/_next/static/test.js", b"changed").unwrap();
        assert_eq!(first.as_ptr(), second.as_ptr());
    }
}
