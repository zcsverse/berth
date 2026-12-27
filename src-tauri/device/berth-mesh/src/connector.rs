//! 将 `iroh` 双向流适配为 [`berth_node::client::Connector`] 与 [`berth_node::client::Link`]。

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant};

use berth_node::client::{Connector, Link, MeshPath};
use iroh::endpoint::{
    Connection, ConnectionError, RecvStream, RemoteInfo, SendStream, WeakConnectionHandle,
};
use iroh::{Endpoint, EndpointAddr, RelayUrl};
use tokio::task::JoinHandle;

use crate::{NodeId, ALPN_BERTH_MESH, CLOSE_CODE_NORMAL, CLOSE_CODE_UNAUTHORIZED};

/// 目标节点连接描述：包含节点公钥、可选自定义中继地址与已知直连地址。
#[derive(Debug, Clone)]
pub struct PeerTarget {
    /// 目标节点公钥标识。
    pub node_id: NodeId,
    /// 可选自定义中继地址。
    pub relay_url: Option<RelayUrl>,
    /// 可选已知直连 IP/端口列表。
    pub direct_addrs: Vec<SocketAddr>,
}

impl PeerTarget {
    /// 仅以目标 [`NodeId`] 创建目标描述。
    pub fn new(node_id: NodeId) -> Self {
        Self {
            node_id,
            relay_url: None,
            direct_addrs: Vec::new(),
        }
    }

    /// 附加自定义中继地址。
    pub fn with_relay(mut self, relay_url: Option<RelayUrl>) -> Self {
        self.relay_url = relay_url;
        self
    }

    /// 附加直连地址列表。
    pub fn with_direct_addrs(mut self, addrs: impl IntoIterator<Item = SocketAddr>) -> Self {
        self.direct_addrs.extend(addrs);
        self
    }

    /// 转换为 [`iroh::EndpointAddr`]。
    pub fn to_endpoint_addr(&self) -> EndpointAddr {
        let mut addr = EndpointAddr::new(self.node_id);
        if let Some(relay_url) = &self.relay_url {
            addr = addr.with_relay_url(relay_url.clone());
        }
        for sock_addr in &self.direct_addrs {
            addr = addr.with_ip_addr(*sock_addr);
        }
        addr
    }
}

impl From<PeerTarget> for EndpointAddr {
    fn from(target: PeerTarget) -> Self {
        target.to_endpoint_addr()
    }
}

/// 随 [`Link`] 生命周期绑定释放的连接守卫。
///
/// 当上层丢弃 [`Link`] 时主动发送 QUIC 关闭帧并终止断连原因监听任务，避免连接与任务泄漏。
struct IrohLinkGuard {
    conn: Connection,
    watcher: JoinHandle<()>,
}

impl Drop for IrohLinkGuard {
    fn drop(&mut self) {
        self.conn.close(CLOSE_CODE_NORMAL.into(), b"link closed");
        self.watcher.abort();
    }
}

/// 将已建立的 `iroh` 连接及其双向流封装为 [`berth_node::client::Link`]。
///
/// 会同时挂载连接关闭监控，在底层连接被对端拒绝、超时或断开时填充精确断连原因。
pub fn link_from_connection(conn: Connection, send: SendStream, recv: RecvStream) -> Link {
    let reason = Arc::new(Mutex::new(String::new()));
    let reason_slot = reason.clone();
    let watched_conn = conn.clone();
    let watcher = tokio::spawn(async move {
        let err = watched_conn.closed().await;
        let text = format_connection_error(&err);
        if !text.is_empty() {
            if let Ok(mut guard) = reason_slot.lock() {
                if guard.is_empty() {
                    *guard = text;
                }
            }
        }
    });

    track(&conn);

    // 中继连接可在握手后切换为直连；每次都只读取当前选中的路径。
    let active = conn.clone();
    Link {
        mesh_path: Some(Box::new(move || {
            let paths = active.paths();
            let selected = paths.iter().find(|path| path.is_selected())?;
            if selected.is_ip() {
                Some(MeshPath::Direct)
            } else if selected.is_relay() {
                Some(MeshPath::Relay)
            } else {
                None
            }
        })),
        reader: Box::new(recv),
        writer: Box::new(send),
        reason: Some(reason),
        guard: Some(Box::new(IrohLinkGuard { conn, watcher })),
    }
}

/// 每个对端现有的连接（出站与入站）。只存弱引用，连接的生命周期仍归各自的 [`Link`]。
static CONNECTIONS: LazyLock<Mutex<HashMap<NodeId, Vec<WeakConnectionHandle>>>> =
    LazyLock::new(Default::default);

fn track(conn: &Connection) {
    let mut all = CONNECTIONS.lock().unwrap_or_else(PoisonError::into_inner);
    all.retain(|_, list| {
        list.retain(|conn| {
            conn.upgrade()
                .is_some_and(|conn| conn.close_reason().is_none())
        });
        !list.is_empty()
    });
    all.entry(conn.remote_id())
        .or_default()
        .push(conn.weak_handle());
}

/// 活着的连接每 5 秒有一次保活应答：建连卡了这么久、期间又一个包都没收到的旧连接就是死的。
const SILENT_AFTER: Duration = Duration::from_secs(6);

/// 对端崩溃、断电或休眠后换了端口：只要还有一条旧连接没断，iroh 就把新连接的握手包只发往旧地址，
/// 不试别的地址也不走中继，要等它 30 秒超时。建连卡住时关掉这些旧连接，握手随即改发全部地址。
async fn close_silent_connections(peer: NodeId) {
    let received = |conn: &Connection| conn.stats().udp_rx.datagrams;
    let before: Vec<(WeakConnectionHandle, u64)> = CONNECTIONS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&peer)
        .into_iter()
        .flatten()
        .filter_map(|weak| Some((weak.clone(), received(&weak.upgrade()?))))
        .collect();
    tokio::time::sleep(SILENT_AFTER).await;
    for (weak, count) in before {
        if let Some(conn) = weak.upgrade().filter(|conn| received(conn) == count) {
            conn.close(CLOSE_CODE_NORMAL.into(), b"peer silent");
        }
    }
}

/// 构造基于 `iroh` 的 [`berth_node::client::Connector`]。
///
/// 每次重连时向 `target` 发起 `ALPN_BERTH_MESH` QUIC 连接并打开一条双向流，
/// 返回可直接交给 [`berth_node::client::Client::start`] 的 [`Link`]。
pub fn iroh_connector(endpoint: Endpoint, target: impl Into<EndpointAddr>) -> Connector {
    let target_addr: EndpointAddr = target.into();
    Box::new(move || {
        let endpoint = endpoint.clone();
        let target_addr = target_addr.clone();
        Box::pin(async move {
            // 建连前 iroh 记得的对端地址：建连卡住或失败时一并记下，判断是不是旧路径失效后没切换
            let known = endpoint
                .remote_info(target_addr.id)
                .await
                .map(|info| known_addrs(&info));
            let mut attempt = ConnectAttempt::new(target_addr.id.fmt_short().to_string(), known);
            let peer = target_addr.id;
            let connect = endpoint.connect(target_addr, ALPN_BERTH_MESH);
            tokio::pin!(connect);
            let conn = tokio::select! {
                conn = &mut connect => conn,
                () = close_silent_connections(peer) => connect.await,
            }
            .map_err(|err| {
                let kind = error_kind(&err, io::ErrorKind::ConnectionRefused);
                attempt.failed(io::Error::new(kind, err.to_string()))
            })?;

            attempt.stage = "open_bi";
            let (send, recv) = conn.open_bi().await.map_err(|err| {
                let kind = error_kind(&err, io::ErrorKind::BrokenPipe);
                attempt.failed(io::Error::new(kind, format_connection_error(&err)))
            })?;

            attempt.succeeded();
            Ok(link_from_connection(conn, send, recv))
        })
    })
}

/// 以目标 [`NodeId`] 与可选自定义中继地址构造 [`berth_node::client::Connector`]。
pub fn iroh_connector_with_relay(
    endpoint: Endpoint,
    target_node_id: NodeId,
    relay_url: Option<RelayUrl>,
) -> Connector {
    let target = PeerTarget::new(target_node_id).with_relay(relay_url);
    iroh_connector(endpoint, target)
}

/// 建连超过这么久即使成功也记一条：正常经中继也在 1–2 秒内。
const SLOW_CONNECT: Duration = Duration::from_secs(3);

/// 正在连续建连失败的对端 → 卡在哪一步。离线的对端每轮重连都失败（约 35 秒一轮），
/// 同一步只记第一次，卡的步骤变了再记；连上即清掉，下次断开重新记。
static FAILING: std::sync::LazyLock<Mutex<std::collections::HashMap<String, &'static str>>> =
    std::sync::LazyLock::new(Default::default);

/// 这次失败要不要记：同一对端连续卡在同一步的只记第一次。
fn first_failure_at(peer: &str, stage: &'static str) -> bool {
    let mut failing = FAILING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    failing.insert(peer.to_owned(), stage) != Some(stage)
}

/// 一次建连的观测：卡在哪一步、多久、当时已知的对端地址。
/// 建连被上层超时取消时 future 直接被 drop，由 `Drop` 记下「卡在哪一步被放弃」。
struct ConnectAttempt {
    peer: String,
    known: Option<String>,
    stage: &'static str,
    started: Instant,
    finished: bool,
}

impl ConnectAttempt {
    fn new(peer: String, known: Option<String>) -> Self {
        Self {
            peer,
            known,
            stage: "connect",
            started: Instant::now(),
            finished: false,
        }
    }

    fn known(&self) -> &str {
        self.known.as_deref().unwrap_or("none")
    }

    fn failed(&mut self, error: io::Error) -> io::Error {
        self.finished = true;
        if !first_failure_at(&self.peer, self.stage) {
            return error;
        }
        tracing::warn!(
            "[mesh] {} 建连失败于 {}（{}ms）：{error}；已知地址：{}（同样的失败连上前不再记）",
            self.peer,
            self.stage,
            self.started.elapsed().as_millis(),
            self.known()
        );
        error
    }

    fn succeeded(&mut self) {
        self.finished = true;
        FAILING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.peer);
        if self.started.elapsed() > SLOW_CONNECT {
            tracing::warn!(
                "[mesh] {} 建连慢：{}ms；已知地址：{}",
                self.peer,
                self.started.elapsed().as_millis(),
                self.known()
            );
        }
    }
}

impl Drop for ConnectAttempt {
    fn drop(&mut self) {
        if !self.finished && first_failure_at(&self.peer, self.stage) {
            tracing::warn!(
                "[mesh] {} 建连卡在 {}，{}ms 后被放弃；已知地址：{}（同样的失败连上前不再记）",
                self.peer,
                self.stage,
                self.started.elapsed().as_millis(),
                self.known()
            );
        }
    }
}

fn known_addrs(info: &RemoteInfo) -> String {
    let addrs: Vec<String> = info
        .addrs()
        .map(|addr| format!("{:?}/{:?}", addr.addr(), addr.usage()))
        .collect();
    if addrs.is_empty() {
        "none".to_owned()
    } else {
        addrs.join(", ")
    }
}

/// 错误链里有 QUIC 超时（对端在时限内没回应）就标成 `TimedOut`，上层据此给出原因码，不再按文本猜。
fn error_kind(err: &(dyn std::error::Error + 'static), fallback: io::ErrorKind) -> io::ErrorKind {
    let mut current = Some(err);
    while let Some(error) = current {
        if matches!(
            error.downcast_ref::<ConnectionError>(),
            Some(ConnectionError::TimedOut)
        ) {
            return io::ErrorKind::TimedOut;
        }
        current = error.source();
    }
    fallback
}

fn format_connection_error(err: &ConnectionError) -> String {
    match err {
        ConnectionError::ApplicationClosed(close) => {
            let code = close.error_code.into_inner();
            let reason = String::from_utf8_lossy(&close.reason);
            if code == u64::from(CLOSE_CODE_UNAUTHORIZED) {
                format!("permission denied: {reason}")
            } else if reason.is_empty() {
                format!("peer closed connection (code {code})")
            } else {
                format!("peer closed connection (code {code}): {reason}")
            }
        }
        ConnectionError::TimedOut => "connection timed out".to_owned(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quic_timeout_is_reported_as_timed_out_other_errors_keep_their_kind() {
        assert_eq!(
            error_kind(&ConnectionError::TimedOut, io::ErrorKind::BrokenPipe),
            io::ErrorKind::TimedOut
        );
        assert_eq!(
            error_kind(&ConnectionError::LocallyClosed, io::ErrorKind::BrokenPipe),
            io::ErrorKind::BrokenPipe
        );
    }
}

#[cfg(test)]
mod failure_log_tests {
    use super::*;

    #[test]
    fn a_peer_failing_at_the_same_stage_is_logged_once_until_it_connects() {
        let peer = "failure-log-test-peer";
        assert!(first_failure_at(peer, "connect"));
        // 每轮重连都卡在同一步：不再记
        assert!(!first_failure_at(peer, "connect"));
        assert!(!first_failure_at(peer, "connect"));
        // 卡的步骤变了：记
        assert!(first_failure_at(peer, "open_bi"));
        // 连上后清掉，下次断开重新记
        let mut attempt = ConnectAttempt::new(peer.to_owned(), None);
        attempt.succeeded();
        assert!(first_failure_at(peer, "connect"));
    }
}
