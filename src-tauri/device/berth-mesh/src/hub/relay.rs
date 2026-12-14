//! 受白名单保护的内嵌 `iroh-relay` 服务。
//!
//! 通过 [`iroh_relay::server::AccessControl`] 将 Hub 的动态 [`PeerAllowlist`] 绑定到中继握手阶段，
//! 任何未在 Hub 注册的节点尝试连接中继时都会被立即拒绝，防止公网盗刷。

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use iroh::RelayUrl;
use iroh_relay::server::{Access, AccessControl, ClientRequest, RelayConfig, Server, ServerConfig};

use crate::{MeshError, NodeId, PeerAllowlist};

/// 基于 [`PeerAllowlist`] 的中继访问控制器。
#[derive(Debug, Clone)]
struct NodeIdAccessControl {
    allowlist: PeerAllowlist,
}

impl AccessControl for NodeIdAccessControl {
    async fn on_connect(&self, request: &ClientRequest) -> Access {
        let peer = request.endpoint_id();
        if self.allowlist.contains(&peer) {
            Access::Allow
        } else {
            tracing::warn!(%peer, "拒绝未注册节点连接 Berth Hub 中继");
            Access::Deny {
                reason: Some("node not registered in berth hub".to_owned()),
            }
        }
    }
}

/// 运行中的受控 `iroh-relay` 实例。
pub struct HubRelay {
    server: Server,
    http_addr: SocketAddr,
    relay_url: RelayUrl,
}

impl std::fmt::Debug for HubRelay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HubRelay")
            .field("http_addr", &self.http_addr)
            .field("relay_url", &self.relay_url)
            .finish()
    }
}

impl HubRelay {
    /// 启动受 `allowlist` 保护的中继服务。
    ///
    /// - `bind_addr`：中继 HTTP 监听地址（支持 `127.0.0.1:0` 自动分配端口）。
    /// - `public_url`：显式中继地址；省略且监听通配地址时，Hub 自身只拨本机回环。
    pub async fn spawn(
        bind_addr: SocketAddr,
        allowlist: PeerAllowlist,
        public_url: Option<RelayUrl>,
    ) -> Result<Self, MeshError> {
        let mut relay = RelayConfig::new(bind_addr);
        relay.access = Arc::new(NodeIdAccessControl { allowlist });

        let mut config = ServerConfig::default();
        config.relay = Some(relay);

        let server = Server::spawn(config)
            .await
            .map_err(|err| MeshError::Hub(format!("启动内嵌 iroh-relay 失败: {err}")))?;

        let http_addr = server
            .http_addr()
            .ok_or_else(|| MeshError::Hub("内嵌 iroh-relay 未暴露 HTTP 监听地址".into()))?;

        // 监听地址不能直接用作目标地址；外部通告另由控制面按请求主机生成。
        let dial_ip = match http_addr.ip() {
            IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
            ip => ip,
        };
        let dial_addr = SocketAddr::new(dial_ip, http_addr.port());
        let relay_url = match public_url {
            Some(url) => url,
            None => format!("http://{dial_addr}")
                .parse()
                .map_err(|err| MeshError::Hub(format!("构造中继 URL 失败: {err}")))?,
        };

        Ok(Self {
            server,
            http_addr,
            relay_url,
        })
    }

    /// 返回中继实际绑定的本地监听地址。
    pub fn http_addr(&self) -> SocketAddr {
        self.http_addr
    }

    /// 返回 Hub 自身连接该中继时使用的 [`RelayUrl`]。
    pub fn relay_url(&self) -> &RelayUrl {
        &self.relay_url
    }

    /// 主动踢断指定节点在当前中继上的所有活跃连接（吊销设备时使用）。
    pub fn disconnect_peer(&self, node_id: NodeId) {
        if let Some(service) = self.server.relay_service() {
            service.clients().disconnect(node_id, None);
        }
    }

    /// 优雅关闭内嵌中继服务。
    pub async fn shutdown(self) -> Result<(), MeshError> {
        self.server
            .shutdown()
            .await
            .map_err(|err| MeshError::Hub(format!("关闭内嵌 iroh-relay 失败: {err}")))
    }
}
