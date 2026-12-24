//! 到对方 GUI 的线路：对方项目在本机 Berth 里直接用，界面是本机的，属于对方项目的调用
//! 由前端（`src/lib/transport/device.ts`）经这里发给对方 GUI，只传参数与结果。
//!
//! 本机每台设备一个回环端口，接到的每条连接作为一条隧道流经这台设备唯一的节点会话
//! （[`super::Node`]，[`Request::Connect`] 等）送到对方 `berth node`，再接到对方 GUI 的设备 socket
//! （`remote::DEVICE_SOCKET`）。命令由这里的 h2c 客户端发（[`fetch`]，到对方这一段多路复用在
//! 一条流上；页面到本机宿主这一段仍是 HTTP/1.1，见 `device.ts` 的 `deviceFetch`），事件流与终端专线由页面直连
//! 端口。会话自带优先级与基于时延的拥塞控制：终端专线插队，命令与事件普通，其余只用空闲带宽
//! （S3 实测，见任务 11-01-device-window）；有按键时文件传输再让路一会儿。隧道自带 zstd，这条线上不再 gzip。

use crate::call_steps::{set_method, step, TimedSend};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use berth_node::api::{Lane, Push, Request};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::unbounded_channel;

use super::Node;

/// 每台设备固定一个本机端口：页面 origin 不变，webview 缓存的外壳下次直接命中。dev 与正式版错开。
fn port_base() -> u16 {
    crate::instance::pick(48000, 47000)
}
/// 隧道请求的截止时间：断线期间排队，续上后发出；超过视为这条流坏了。
const REQUEST_DEADLINE: Duration = Duration::from_secs(300);
const CHUNK: usize = 16 * 1024;
/// 终端专线上有按键后，后台 Bulk 传输让路这么久（不拖慢 Normal 打开文件/命令）。
const TRANSFER_YIELD: Duration = Duration::from_secs(2);

/// 当前 `Proxy` 在活跃 [`Node`] 上占用的隧道流编号集合（切换会话时批量注销）。
type Sinks = Arc<Mutex<HashSet<u64>>>;

/// 一台设备的本机端口。新连接走当前节点（`current`）：对方换了 berth 路径、节点会话重建后，
/// 端口不变，后来的连接改走新会话。
/// 内部另开两条仅本机 Rust 使用的随机回环端口（交互高优道与后台低优道），
/// 与普通命令 h2c 物理分流到不同 `berth-node` 隧道流，消除队头阻塞。
struct Proxy {
    port: u16,
    interactive_port: u16,
    bulk_port: u16,
    current: Arc<Mutex<(Arc<Node>, Sinks)>>,
    /// 到对方 GUI 的普通道 h2c 客户端（经 `port`）：节点会话换了，旧连接随隧道流关闭，下一个请求重连。
    http: reqwest::Client,
    /// 到对方 GUI 的高优交互道 h2c 客户端（经 `interactive_port`，`Lane::Interactive`）。
    interactive_http: reqwest::Client,
    /// 到对方 GUI 的后台低优道 h2c 客户端（经 `bulk_port`，`Lane::Bulk`）。
    bulk_http: reqwest::Client,
}

fn build_h2c_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .http2_prior_knowledge()
        .no_proxy()
        // 隧道无声断掉时由 PING 发现，关掉连接让请求出错、下一个请求重连。
        .http2_keep_alive_interval(Duration::from_secs(15))
        .http2_keep_alive_timeout(Duration::from_secs(20))
        .http2_keep_alive_while_idle(true)
        .build()
        .map_err(|error| error.to_string())
}

fn spawn_listener(
    listener: TcpListener,
    current: Arc<Mutex<(Arc<Node>, Sinks)>>,
    forced_lane: Option<Lane>,
) {
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                continue;
            };
            let _ = socket.set_nodelay(true);
            let (node, sinks) = current.lock().expect("proxy lock").clone();
            tokio::spawn(stream(socket, node, sinks, forced_lane));
        }
    });
}

static PROXIES: LazyLock<Mutex<HashMap<i32, Proxy>>> = LazyLock::new(Mutex::default);
static NEXT_STREAM: AtomicU64 = AtomicU64::new(1);

/// 绑定节点会话与本代理的活跃流集合（推送路由已在 [`Node`] 内按流号共享分发）。
fn attach(node: &Arc<Node>) -> Result<(Arc<Node>, Sinks), String> {
    Ok((node.clone(), Arc::default()))
}

/// 确保这台设备的本机端口在监听，并让它走 `node` 这个节点会话；返回端口。
pub(super) async fn port(device: i32, node: &Arc<Node>) -> Result<u16, String> {
    // 两条线同时来要端口：排队，后来的直接拿到先来的结果。
    static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _starting = STARTING.lock().await;
    if let Some(proxy) = PROXIES.lock().expect("proxies lock").get(&device) {
        let mut current = proxy.current.lock().expect("proxy lock");
        if !Arc::ptr_eq(&current.0, node) {
            // 旧会话上的连接一律关掉：前端随即重连，走新会话（否则老连接仍连着旧的对方）。
            let stale: Vec<u64> = current.1.lock().expect("sinks lock").drain().collect();
            tracing::warn!(
                "[device] 设备 {device} 节点会话已换新，关闭旧会话上的 {} 条隧道流",
                stale.len()
            );
            for stream_id in stale {
                current.0.unregister_push_sink(stream_id);
            }
            *current = attach(node)?;
        }
        return Ok(proxy.port);
    }
    let port = port_base() + device as u16;
    let v4 = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| format!("127.0.0.1:{port}: {error}"))?;
    // 前端连 `localhost`（CSP 只放行它），webview 可能先试 ::1。
    let v6 = TcpListener::bind(("::1", port)).await.ok();
    let current = Arc::new(Mutex::new(attach(node)?));
    for listener in std::iter::once(v4).chain(v6) {
        spawn_listener(listener, current.clone(), None);
    }
    // 高优交互道与后台低优道使用仅本机 Rust 可见的随机回环端口，零协议改动实现 TCP / h2c 物理分流。
    let interactive_listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|error| format!("127.0.0.1:0 (interactive): {error}"))?;
    let interactive_port = interactive_listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    spawn_listener(interactive_listener, current.clone(), Some(Lane::Interactive));

    let bulk_listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|error| format!("127.0.0.1:0 (bulk): {error}"))?;
    let bulk_port = bulk_listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    spawn_listener(bulk_listener, current.clone(), Some(Lane::Bulk));

    let http = build_h2c_client()?;
    let interactive_http = build_h2c_client()?;
    let bulk_http = build_h2c_client()?;
    PROXIES.lock().expect("proxies lock").insert(
        device,
        Proxy {
            port,
            interactive_port,
            bulk_port,
            current,
            http,
            interactive_http,
            bulk_http,
        },
    );
    Ok(port)
}

/// 这台设备已在监听的本机端口；`device.connect` 之前为 `None`。远程浏览器连不到宿主的回环地址，
/// 由远程服务按设备 id 转发到这里（`remote::device_line`）。
pub fn proxy_port(device: i32) -> Option<u16> {
    PROXIES
        .lock()
        .expect("proxies lock")
        .get(&device)
        .map(|proxy| proxy.port)
}

/// 到这台设备 GUI 的 h2c 客户端；`device.connect` 之前为 `None`。
pub fn device_http(device: i32) -> Option<reqwest::Client> {
    PROXIES
        .lock()
        .expect("proxies lock")
        .get(&device)
        .map(|proxy| proxy.http.clone())
}

/// 按通道优先级选取对应端口与 h2c 客户端；`device.connect` 之前或节点明确离线时为 `None`。
fn device_lane_endpoint(device: i32, lane: Lane) -> Option<(u16, reqwest::Client)> {
    let proxies = PROXIES.lock().expect("proxies lock");
    let proxy = proxies.get(&device)?;
    let disconnected = proxy.current.lock().expect("proxy lock").0.is_disconnected();
    if disconnected {
        return None;
    }
    Some(match lane {
        Lane::Interactive => (proxy.interactive_port, proxy.interactive_http.clone()),
        Lane::Bulk => (proxy.bulk_port, proxy.bulk_http.clone()),
        Lane::Normal => (proxy.port, proxy.http.clone()),
    })
}

/// 隧道优先级只认页面给的 `berth-lane` 头（`remote-line.js` 的 `INTERACTIVE_COMMANDS` /
/// `BULK_COMMANDS` 是唯一定义），没有就是普通道。
fn resolve_fetch_lane(lane_header: &str) -> Lane {
    match lane_header.trim().to_ascii_lowercase().as_str() {
        "interactive" => Lane::Interactive,
        "bulk" => Lane::Bulk,
        _ => Lane::Normal,
    }
}

/// 判定本机连接应进入的隧道分道：若 listener 指定了固定分道则优先采用，否则按首包请求行分道。
fn classify_stream_lane(head: &[u8], forced_lane: Option<Lane>) -> Lane {
    if let Some(lane) = forced_lane {
        return lane;
    }
    if head.starts_with(b"GET /__berth/term") {
        Lane::Interactive
    } else if head.starts_with(b"PRI * HTTP/2.0") || head.starts_with(b"GET /__berth/events") {
        Lane::Normal
    } else {
        Lane::Bulk
    }
}

/// 各设备最近一次 [`fetch`] 传输错误（只记变化）；有记录即隧道有未恢复的故障，计入可达状态
/// （`super::compose_line`）。派生来源：[`fetch`] 的传输错误；失效方：之后任一次 [`fetch`] 成功、
/// 复核 ping 通（`super::open_line`）、节点链路断开（`super::forget_line_facts`）。
static FETCH_FAILURES: LazyLock<Mutex<HashMap<i32, String>>> = LazyLock::new(Mutex::default);

/// 这台设备的隧道是否有未恢复的传输故障。
pub(super) fn tunnel_failing(device: i32) -> bool {
    FETCH_FAILURES.lock().expect("fetch failures").contains_key(&device)
}

/// 清掉隧道故障记录（不推送，由调用方决定）；返回之前是否有记录。
pub(super) fn clear_tunnel_failure(device: i32) -> bool {
    FETCH_FAILURES.lock().expect("fetch failures").remove(&device).is_some()
}

/// 经普通道 h2c 向对方 GUI 发一次 `GET /__berth/ping`，`deadline` 内拿到任何 HTTP 响应即隧道通。
pub(super) async fn ping(device: i32, deadline: Duration) -> Result<(), String> {
    let (port, http) =
        device_lane_endpoint(device, Lane::Normal).ok_or_else(|| "device.notConnected".to_owned())?;
    http.get(format!("http://127.0.0.1:{port}/__berth/ping"))
        .timeout(deadline)
        .timed_send()
        .await
        .map(|_| ())
        .map_err(|error| error.without_url().to_string())
}

struct ActiveFetch {
    device: i32,
    abort: tokio::task::AbortHandle,
}

/// 进行中的 [`fetch`]：页面中止或节点断开时按令牌/设备取消（丢掉请求即重置这条 h2 流）。
static FETCHES: LazyLock<Mutex<HashMap<String, ActiveFetch>>> = LazyLock::new(Mutex::default);
static NEXT_FETCH_KEY: AtomicU64 = AtomicU64::new(1);

/// 把页面的一个请求发给对方 GUI（`src/lib/transport/device.ts` 的 `request`）。请求：原始字节体，
/// `berth-device` / `berth-path` / `berth-method` / `berth-token` 说明发到哪；`berth-content-type`
/// 还原成 `content-type`（没有时转发原 `content-type`），其余 `berth-*`、`if-none-match`、
/// `last-event-id` 原样转发。响应 `[u32 头长][{status, headers}][体]`。
pub async fn fetch(
    headers: &hyper::HeaderMap,
    body: Vec<u8>,
) -> Result<Vec<u8>, crate::app_error::AppCommandError> {
    use crate::app_error::AppCommandError;
    let text = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
    };
    let device: i32 = text("berth-device")
        .parse()
        .map_err(|_| AppCommandError::invalid_input("Missing berth-device header"))?;
    let (path, token) = (text("berth-path").to_owned(), text("berth-token").to_owned());
    if !path.starts_with("/__berth/") {
        return Err(AppCommandError::invalid_input("Invalid berth-path header"));
    }
    let method = reqwest::Method::from_bytes(text("berth-method").as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let lane = resolve_fetch_lane(text("berth-lane"));
    let Some((port, http)) = device_lane_endpoint(device, lane) else {
        return Err(AppCommandError::task_execution_failed("device.notConnected"));
    };
    let mut forward = http.request(method, format!("http://127.0.0.1:{port}{path}"));
    // 前端经 Tauri 原始字节 invoke 发送时 Content-Type 会被覆写为 application/octet-stream，
    // 优先还原 berth-content-type，兼容旧客户端直接传 content-type 的情况。
    let content_type = text("berth-content-type");
    if !content_type.is_empty() {
        forward = forward.header("content-type", content_type);
    }
    for (name, value) in headers {
        let name = name.as_str();
        let routing = matches!(
            name,
            "berth-device"
                | "berth-path"
                | "berth-method"
                | "berth-token"
                | "berth-content-type"
                | "berth-lane"
        );
        if !routing
            && (name.starts_with("berth-")
                || (name == "content-type" && content_type.is_empty())
                || matches!(name, "if-none-match" | "last-event-id"))
        {
            forward = forward.header(name, value.as_bytes());
        }
    }
    // 日志里要看得出转发的是哪条命令；与页面慢日志的叫法一致（`remote-line.js` `callLabel`）。
    let target = path.split('?').next().unwrap_or_default();
    set_method(&format!("device_fetch:{target}"));
    let started = std::time::Instant::now();
    let task = tokio::spawn(async move {
        let response = forward.body(body).send().await?;
        let status = response.status().as_u16();
        let headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_owned())))
            .collect();
        let body = response.bytes().await?;
        Ok::<_, reqwest::Error>((status, headers, body))
    });
    let fetch_key = if token.is_empty() {
        format!("__anon:{}", NEXT_FETCH_KEY.fetch_add(1, Ordering::Relaxed))
    } else {
        token
    };
    FETCHES.lock().expect("device fetches").insert(
        fetch_key.clone(),
        ActiveFetch {
            device,
            abort: task.abort_handle(),
        },
    );
    let result = step("device", task).await;
    FETCHES.lock().expect("device fetches").remove(&fetch_key);
    let (status, headers, body) = match result {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            // 传输层错误（隧道流断、连接被关），不是对方命令报错：页面会据此判断线路断开。
            // 断线期间探测每几秒失败一次：同一设备错误没变就不重复记，成功后清掉。
            // 错误文本里带 URL（每个路径不同），按去掉 URL 的文本判断是否变化。
            let message = error.without_url().to_string();
            let appeared = {
                let mut last = FETCH_FAILURES.lock().expect("fetch failures");
                let previous = last.get(&device).cloned();
                if previous.as_ref() != Some(&message) {
                    tracing::warn!(
                        "[device] 设备 {device} 请求 {path} 传输失败（{lane:?}，{}ms）：{message}",
                        started.elapsed().as_millis()
                    );
                    last.insert(device, message.clone());
                }
                previous.is_none()
            };
            // 故障出现：可达状态转 `connecting`，等前端请宿主复核（`device.reconnect`）。
            if appeared {
                super::line_changed(device);
            }
            return Err(AppCommandError::task_execution_failed(message));
        }
        Err(_) => return Err(AppCommandError::task_execution_failed("aborted")),
    };
    if clear_tunnel_failure(device) {
        tracing::info!("[device] 设备 {device} 请求恢复");
        super::line_changed(device);
    }
    let head = serde_json::to_vec(&serde_json::json!({ "status": status, "headers": headers }))
        .unwrap_or_default();
    let mut out = Vec::with_capacity(4 + head.len() + body.len());
    out.extend_from_slice(&(head.len() as u32).to_be_bytes());
    out.extend_from_slice(&head);
    out.extend_from_slice(&body);
    Ok(out)
}

/// 页面中止了一个 [`fetch`]。
pub fn fetch_cancel(token: String) {
    if let Some(active) = FETCHES.lock().expect("device fetches").remove(&token) {
        active.abort.abort();
    }
}

/// 节点进入离线/失败态时立即中止该设备所有已在途的 [`fetch`]，避免继续空等 h2c 超时。
pub(super) fn abort_device_fetches(device: i32) {
    let aborted: Vec<tokio::task::AbortHandle> = {
        let mut guard = FETCHES.lock().expect("device fetches");
        let keys: Vec<String> = guard
            .iter()
            .filter(|(_, v)| v.device == device)
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| guard.remove(&k).map(|active| active.abort))
            .collect()
    };
    for handle in aborted {
        handle.abort();
    }
}

/// 发一个隧道请求：调用时即按顺序排进会话；结果不用等（失败由流关闭体现）。
fn fire(node: &Node, request: Request, body: &[u8]) {
    tokio::spawn(node.data.request(&request, body, REQUEST_DEADLINE));
}

/// 一条本机连接 ↔ 一条隧道流。
async fn stream(socket: TcpStream, node: Arc<Node>, sinks: Sinks, forced_lane: Option<Lane>) {
    let (mut reader, mut writer) = socket.into_split();
    let mut buf = vec![0; CHUNK];
    let n = match reader.read(&mut buf).await {
        Ok(0) | Err(_) => return,
        Ok(n) => n,
    };
    // 按请求行或专用端口分道：终端专线与高优终端控制 / 命令（h2c）与事件流 / 其余（插件页与后台拉取）。
    let head = &buf[..n];
    let lane = classify_stream_lane(head, forced_lane);
    let id = NEXT_STREAM.fetch_add(1, Ordering::Relaxed);
    let (sink, mut pieces) = unbounded_channel();
    node.register_push_sink(id, sink);
    sinks.lock().expect("sinks lock").insert(id);
    fire(&node, Request::Connect { stream: id, lane }, &[]);

    // 下行：按偏移排序写给本机连接。
    let down = {
        tokio::spawn(async move {
            let (mut next, mut pending, mut end) = (0u64, BTreeMap::new(), None);
            while let Some((push, bytes)) = pieces.recv().await {
                match push {
                    Push::Data { offset, .. } => {
                        pending.insert(offset, bytes);
                    }
                    Push::Closed { offset, .. } => end = Some(offset),
                }
                while let Some(bytes) = pending.remove(&next) {
                    next += bytes.len() as u64;
                    if writer.write_all(&bytes).await.is_err() {
                        return;
                    }
                }
                if end.is_some_and(|total| next >= total) {
                    break;
                }
            }
            let _ = writer.shutdown().await;
        })
    };

    // 上行：本机连接读到的依次发出。
    let mut offset = 0u64;
    let mut chunk = buf[..n].to_vec();
    loop {
        if lane == Lane::Interactive {
            node.data
                .yield_until(std::time::Instant::now() + TRANSFER_YIELD);
        }
        fire(
            &node,
            Request::Send {
                stream: id,
                lane,
                offset,
            },
            &chunk,
        );
        offset += chunk.len() as u64;
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => chunk = buf[..n].to_vec(),
        }
    }
    // 浏览器关了连接（不会半关）：节点那边一起关。
    down.abort();
    fire(&node, Request::Shut { stream: id }, &[]);
    node.unregister_push_sink(id);
    sinks.lock().expect("sinks lock").remove(&id);
}

#[cfg(test)]
mod tests {
    use berth_node::api::Lane;

    use super::{classify_stream_lane, resolve_fetch_lane};

    #[test]
    fn resolve_fetch_lane_only_trusts_the_header() {
        assert_eq!(resolve_fetch_lane("interactive"), Lane::Interactive);
        assert_eq!(resolve_fetch_lane(" Bulk "), Lane::Bulk);
        assert_eq!(resolve_fetch_lane("normal"), Lane::Normal);
        assert_eq!(resolve_fetch_lane(""), Lane::Normal);
    }

    #[test]
    fn classify_stream_lane_honors_forced_lane_over_h2_preface() {
        assert_eq!(
            classify_stream_lane(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", Some(Lane::Interactive)),
            Lane::Interactive
        );
        assert_eq!(
            classify_stream_lane(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", Some(Lane::Bulk)),
            Lane::Bulk
        );
        assert_eq!(
            classify_stream_lane(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", None),
            Lane::Normal
        );
        assert_eq!(
            classify_stream_lane(b"GET /__berth/term?client=abc HTTP/1.1\r\n", None),
            Lane::Interactive
        );
    }

    #[tokio::test]
    async fn abort_device_fetches_only_cancels_matching_device() {
        let target = tokio::spawn(std::future::pending::<()>());
        let other = tokio::spawn(std::future::pending::<()>());
        {
            let mut guard = super::FETCHES.lock().expect("device fetches");
            guard.insert(
                "test-target".into(),
                super::ActiveFetch {
                    device: 9101,
                    abort: target.abort_handle(),
                },
            );
            guard.insert(
                "test-other".into(),
                super::ActiveFetch {
                    device: 9102,
                    abort: other.abort_handle(),
                },
            );
        }

        super::abort_device_fetches(9101);
        assert!(target.await.is_err());
        assert!(!other.is_finished());

        super::fetch_cancel("test-other".into());
        assert!(other.await.is_err());
    }
}
