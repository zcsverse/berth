//! 入站 `iroh` 监听器：基于动态 [`NodeId`] 白名单鉴权，拒绝未授权节点并将授权流交由上层会话处理。

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, RwLock};

use berth_node::client::Link;
use iroh::endpoint::Connection;
use iroh::Endpoint;

use crate::connector::link_from_connection;
use crate::{MeshError, NodeId, ALPN_BERTH_MESH, CLOSE_CODE_UNAUTHORIZED};

/// 动态授权节点白名单（线程安全，支持运行时热更新）。
///
/// 权威来源：由外部控制面（如 Hub 同步结果或本地配置）通过 [`Self::allow`] / [`Self::revoke`] / [`Self::replace`] 写入，
/// 监听器每次接收新连接时直接读取当前白名单快照进行鉴权。
#[derive(Debug, Clone, Default)]
pub struct PeerAllowlist {
    inner: Arc<RwLock<HashSet<NodeId>>>,
}

impl PeerAllowlist {
    /// 创建空白名单。
    pub fn new() -> Self {
        Self::default()
    }

    /// 从外部共享的 `Arc<RwLock<HashSet<NodeId>>>` 构造白名单。
    pub fn from_shared(shared: Arc<RwLock<HashSet<NodeId>>>) -> Self {
        Self { inner: shared }
    }

    /// 获取底层共享白名单句柄。
    pub fn shared(&self) -> Arc<RwLock<HashSet<NodeId>>> {
        self.inner.clone()
    }

    /// 允许指定节点入站。
    pub fn allow(&self, node_id: NodeId) -> bool {
        self.inner
            .write()
            .expect("peer allowlist write lock")
            .insert(node_id)
    }

    /// 吊销指定节点的入站权限。
    pub fn revoke(&self, node_id: &NodeId) -> bool {
        self.inner
            .write()
            .expect("peer allowlist write lock")
            .remove(node_id)
    }

    /// 全量替换为新的授权节点集合。
    pub fn replace(&self, nodes: impl IntoIterator<Item = NodeId>) {
        let mut guard = self.inner.write().expect("peer allowlist write lock");
        guard.clear();
        guard.extend(nodes);
    }

    /// 检查指定节点是否在白名单内。
    pub fn contains(&self, node_id: &NodeId) -> bool {
        self.inner
            .read()
            .expect("peer allowlist read lock")
            .contains(node_id)
    }

    /// 返回当前已授权节点数量。
    pub fn len(&self) -> usize {
        self.inner
            .read()
            .expect("peer allowlist read lock")
            .len()
    }

    /// 白名单是否为空。
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 导出当前白名单副本。
    pub fn snapshot(&self) -> HashSet<NodeId> {
        self.inner
            .read()
            .expect("peer allowlist read lock")
            .clone()
    }
}

impl From<Arc<RwLock<HashSet<NodeId>>>> for PeerAllowlist {
    fn from(shared: Arc<RwLock<HashSet<NodeId>>>) -> Self {
        Self::from_shared(shared)
    }
}

impl FromIterator<NodeId> for PeerAllowlist {
    fn from_iter<T: IntoIterator<Item = NodeId>>(iter: T) -> Self {
        let set: HashSet<NodeId> = iter.into_iter().collect();
        Self {
            inner: Arc::new(RwLock::new(set)),
        }
    }
}

/// 通过白名单校验并已建立双向流的入站节点链路。
pub struct AcceptedLink {
    peer_id: NodeId,
    link: Link,
}

impl AcceptedLink {
    /// 由已认证对端与链路构造 [`AcceptedLink`]。
    pub(crate) fn from_parts(peer_id: NodeId, link: Link) -> Self {
        Self { peer_id, link }
    }

    /// 返回已通过 TLS 认证的对端 [`NodeId`]。
    pub fn peer_id(&self) -> NodeId {
        self.peer_id
    }

    /// 取出可直接交给 `berth-node` 会话循环的 [`Link`]。
    pub fn into_link(self) -> Link {
        self.link
    }

    /// 拆分为 `(peer_id, link)`。
    pub fn into_parts(self) -> (NodeId, Link) {
        (self.peer_id, self.link)
    }
}

/// 入站 `iroh` 节点监听器。
///
/// 收到新连接并完成 Ed25519 TLS 认证后，立即校验对端 [`NodeId`] 是否在 [`PeerAllowlist`] 内：
/// 未授权连接立即以 [`CLOSE_CODE_UNAUTHORIZED`] 关闭，不会进入 `berth-node` 握手或业务会话。
#[derive(Debug, Clone)]
pub struct IrohNodeListener {
    endpoint: Endpoint,
    allowlist: PeerAllowlist,
    alpn: Vec<u8>,
}

impl IrohNodeListener {
    /// 使用默认 ALPN（[`ALPN_BERTH_MESH`]）创建监听器。
    pub fn new(endpoint: Endpoint, allowlist: PeerAllowlist) -> Self {
        Self {
            endpoint,
            allowlist,
            alpn: ALPN_BERTH_MESH.to_vec(),
        }
    }

    /// 使用自定义 ALPN 创建监听器。
    pub fn with_alpn(endpoint: Endpoint, allowlist: PeerAllowlist, alpn: Vec<u8>) -> Self {
        Self {
            endpoint,
            allowlist,
            alpn,
        }
    }

    /// 返回当前白名单引用（支持在运行期间动态增删授权节点）。
    pub fn allowlist(&self) -> &PeerAllowlist {
        &self.allowlist
    }

    /// 接受下一条通过白名单与 ALPN 校验的已授权 [`Connection`]。
    ///
    /// 若底层 [`Endpoint`] 已关闭，返回 `Ok(None)`。未授权连接会在内部立即被拒绝并继续监听。
    pub async fn accept_connection(&self) -> Result<Option<Connection>, MeshError> {
        loop {
            let Some(incoming) = self.endpoint.accept().await else {
                return Ok(None);
            };
            let conn = match incoming.await {
                Ok(conn) => conn,
                Err(err) => {
                    tracing::debug!("入站 QUIC 握手失败，已忽略: {err}");
                    continue;
                }
            };

            let remote_id = conn.remote_id();
            if conn.alpn() != self.alpn.as_slice() {
                tracing::warn!(
                    peer = %remote_id,
                    "入站连接 ALPN 不匹配，已拒绝"
                );
                conn.close(CLOSE_CODE_UNAUTHORIZED.into(), b"unsupported alpn");
                continue;
            }

            if !self.allowlist.contains(&remote_id) {
                tracing::warn!(
                    peer = %remote_id,
                    "拒绝未在白名单中的入站节点连接"
                );
                conn.close(CLOSE_CODE_UNAUTHORIZED.into(), b"unauthorized peer");
                continue;
            }

            return Ok(Some(conn));
        }
    }

    /// 接受下一条已授权入站连接并打开其首条双向流，封装为 [`AcceptedLink`]。
    ///
    /// 若底层 [`Endpoint`] 已关闭，返回 `Ok(None)`。
    pub async fn accept(&self) -> Result<Option<AcceptedLink>, MeshError> {
        loop {
            let Some(conn) = self.accept_connection().await? else {
                return Ok(None);
            };
            let peer_id = conn.remote_id();
            match conn.accept_bi().await {
                Ok((send, recv)) => {
                    let link = link_from_connection(conn, send, recv);
                    return Ok(Some(AcceptedLink { peer_id, link }));
                }
                Err(err) => {
                    tracing::debug!(peer = %peer_id, "等待授权节点双向流失败: {err}");
                    continue;
                }
            }
        }
    }

    /// 持续监听并将每个授权连接派发至独立异步任务，避免慢客户端阻塞其他节点接入。
    pub async fn serve<F, Fut>(&self, handler: F) -> Result<(), MeshError>
    where
        F: Fn(AcceptedLink) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let handler = Arc::new(handler);
        while let Some(conn) = self.accept_connection().await? {
            let handler = handler.clone();
            tokio::spawn(async move {
                let peer_id = conn.remote_id();
                match conn.accept_bi().await {
                    Ok((send, recv)) => {
                        let link = link_from_connection(conn, send, recv);
                        handler(AcceptedLink { peer_id, link }).await;
                    }
                    Err(err) => {
                        tracing::debug!(peer = %peer_id, "授权节点双向流已关闭: {err}");
                    }
                }
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NodeIdentity;

    #[test]
    fn allowlist_supports_dynamic_allow_revoke_and_replace() {
        let a = NodeIdentity::generate().node_id();
        let b = NodeIdentity::generate().node_id();
        let c = NodeIdentity::generate().node_id();

        let shared = Arc::new(RwLock::new(HashSet::new()));
        let list = PeerAllowlist::from_shared(shared.clone());
        assert!(list.is_empty());

        assert!(list.allow(a));
        assert!(list.contains(&a));
        assert!(!list.contains(&b));
        assert_eq!(list.len(), 1);

        assert!(list.revoke(&a));
        assert!(!list.contains(&a));
        assert!(list.is_empty());

        list.replace([b, c]);
        assert_eq!(list.len(), 2);
        assert!(list.contains(&b));
        assert!(list.contains(&c));
        assert_eq!(shared.read().unwrap().len(), 2);
    }
}
