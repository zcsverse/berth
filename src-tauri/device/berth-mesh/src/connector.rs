//! 将 `iroh` 双向流适配为 [`berth_node::client::Connector`] 与 [`berth_node::client::Link`]。

use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use berth_node::client::{Connector, Link, MeshPath};
use iroh::endpoint::{Connection, ConnectionError, RecvStream, SendStream};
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
            let conn = endpoint
                .connect(target_addr, ALPN_BERTH_MESH)
                .await
                .map_err(|err| io::Error::new(io::ErrorKind::ConnectionRefused, err.to_string()))?;

            let (send, recv) = conn
                .open_bi()
                .await
                .map_err(|err| io::Error::new(io::ErrorKind::BrokenPipe, format_connection_error(&err)))?;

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
