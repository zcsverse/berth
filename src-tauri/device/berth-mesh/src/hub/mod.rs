//! 守望节点 Hub：星型控制面（令牌与设备注册表）+ 受白名单保护的内嵌 `iroh-relay` + 手机免 VPN 网关。

mod api;
mod gateway;
mod relay;
mod store;
// 存储层不依赖 Hub 服务端：未入网设备的本机知识库也用它（见 ADR-003）。
pub(crate) use crate::sync_store;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use iroh::RelayUrl;

pub use api::{
    HeartbeatRequest, HeartbeatResponse, HubStatusResponse, JoinRequest, JoinResponse, PeerInfo,
    PeersResponse,
};
pub use relay::HubRelay;
pub use store::{
    unix_now_secs, CreatedJoinToken, DeviceRegistration, HubDeviceRecord, HubStore, HubSummary,
    JoinTokenRecord, DEFAULT_ONLINE_TTL_SECS, HUB_STATE_FILE,
};
pub use sync_store::{
    unix_now_millis, HubSyncStore, SyncStoreError, SyncValidationError, HUB_SYNC_DB_FILE,
};

use crate::hub::gateway::GatewayPool;
use crate::{MeshEndpoint, MeshEndpointConfig, MeshError, NodeId, NodeIdentity, PeerAllowlist};

/// Hub 自身持久化身份文件名（用于网关主动拨号连入内网设备，Unix 权限 `0600`）。
pub const HUB_IDENTITY_FILE: &str = "hub_identity.key";

/// [`HubServer`] 启动配置。
#[derive(Debug, Clone)]
pub struct HubConfig {
    /// 控制面 HTTP/HTTPS 监听地址（例如 `0.0.0.0:7443` 或 `127.0.0.1:0`）。
    pub api_bind: SocketAddr,
    /// 内嵌 `iroh-relay` 监听地址（例如 `0.0.0.0:3340` 或 `127.0.0.1:0`）。
    pub relay_bind: SocketAddr,
    /// 对外通告的中继地址（如 `https://relay.example.com`）；省略时使用实际监听地址，通配主机替换为请求的 Hub 主机。
    pub public_relay_url: Option<RelayUrl>,
    /// Hub 持久化数据目录（存放 `hub_state.json` 与 `hub_identity.key`，权限 `0600`）。
    pub data_dir: PathBuf,
    /// 可选控制面 TLS 证书 PEM 路径（须与 `tls_key` 成对提供）。
    pub tls_cert: Option<PathBuf>,
    /// 可选控制面 TLS 私钥 PEM 路径（须与 `tls_cert` 成对提供）。
    pub tls_key: Option<PathBuf>,
    /// 可选手机网关访问密码（启动时写入加盐哈希；省略则沿用已持久化配置或保持网关关闭）。
    pub gateway_password: Option<String>,
}

impl HubConfig {
    /// 构造默认配置（无 TLS，纯 HTTP 控制面 + 内嵌中继）。
    pub fn new(api_bind: SocketAddr, relay_bind: SocketAddr, data_dir: PathBuf) -> Self {
        Self {
            api_bind,
            relay_bind,
            public_relay_url: None,
            data_dir,
            tls_cert: None,
            tls_key: None,
            gateway_password: None,
        }
    }
}

/// 运行中的 Berth 守望节点 Hub 实例（控制面 + 受白名单保护的内嵌中继 + 手机网关）。
pub struct HubServer {
    api: api::HubApiHandle,
    relay: HubRelay,
    gateway: Arc<GatewayPool>,
    hub_node_id: NodeId,
    store: HubStore,
    sync_store: HubSyncStore,
    allowlist: PeerAllowlist,
    sweeper: tokio::task::JoinHandle<()>,
}

impl std::fmt::Debug for HubServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HubServer")
            .field("hub_node_id", &self.hub_node_id.to_string())
            .field("api_addr", &self.api.local_addr)
            .field("relay_url", self.relay.relay_url())
            .finish()
    }
}

/// 每天清一次没人引用的内容块（条目更新、删除后留下的）。
async fn sweep_chunks(store: HubSyncStore) {
    const DAY: Duration = Duration::from_secs(24 * 60 * 60);
    let mut daily = tokio::time::interval(DAY);
    loop {
        daily.tick().await;
        let store = store.clone();
        match tokio::task::spawn_blocking(move || store.sweep_chunks(DAY)).await {
            Ok(Ok(0)) => {}
            Ok(Ok(count)) => tracing::info!("Hub 清掉了 {count} 个没人引用的内容块"),
            Ok(Err(err)) => tracing::warn!("Hub 清理内容块失败: {err}"),
            Err(err) => tracing::warn!("Hub 清理内容块失败: {err}"),
        }
    }
}

impl HubServer {
    /// 启动 Hub：加载持久化状态与 Hub 身份、启动白名单保护的内嵌 `iroh-relay`、网关连接池与控制面 API 服务。
    pub async fn start(config: HubConfig) -> Result<Self, MeshError> {
        let tls = match (&config.tls_cert, &config.tls_key) {
            (Some(cert), Some(key)) => Some((cert.as_path(), key.as_path())),
            (None, None) => None,
            _ => {
                return Err(MeshError::Hub(
                    "tls_cert 与 tls_key 必须同时指定或同时省略".into(),
                ));
            }
        };

        let allowlist = PeerAllowlist::new();
        let store = HubStore::open(&config.data_dir, allowlist.clone())?;
        let sync_store = HubSyncStore::open(&config.data_dir)?;
        if let Some(password) = config.gateway_password.as_deref() {
            store.set_gateway_password(password)?;
        }

        // Hub 自身持有持久 NodeIdentity，并加入自身白名单以经内嵌中继主动连入内网设备。
        let hub_identity = NodeIdentity::load_or_create(config.data_dir.join(HUB_IDENTITY_FILE))?;
        let hub_node_id = hub_identity.node_id();
        store.set_hub_node_id(hub_node_id);

        let infer_host = config.public_relay_url.is_none() && config.relay_bind.ip().is_unspecified();
        let relay =
            HubRelay::spawn(config.relay_bind, allowlist.clone(), config.public_relay_url).await?;
        let relay_url = relay.relay_url().clone();

        // 启动 Hub 网关用的 MeshEndpoint（连向自身内嵌中继）。
        let hub_ep = match MeshEndpoint::bind(
            MeshEndpointConfig::new(hub_identity).with_relay_url(Some(relay_url.clone())),
        )
        .await
        {
            Ok(ep) => ep,
            Err(err) => {
                let _ = relay.shutdown().await;
                return Err(err);
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(5), hub_ep.endpoint().online()).await;
        let gateway = Arc::new(GatewayPool::new(hub_ep, relay_url.clone()));

        let api = match api::spawn_api_server(
            config.api_bind,
            store.clone(),
            sync_store.clone(),
            gateway.clone(),
            hub_node_id,
            if infer_host {
                api::RelayAdvertisement::HubHost(relay.http_addr().port())
            } else {
                api::RelayAdvertisement::Fixed(relay_url.to_string())
            },
            tls,
        )
        .await
        {
            Ok(handle) => handle,
            Err(err) => {
                let _ = relay.shutdown().await;
                return Err(err);
            }
        };

        let sweeper = tokio::spawn(sweep_chunks(sync_store.clone()));
        Ok(Self {
            api,
            relay,
            gateway,
            hub_node_id,
            store,
            sync_store,
            allowlist,
            sweeper,
        })
    }

    /// 返回守望节点自身的 [`NodeId`]。
    pub fn hub_node_id(&self) -> NodeId {
        self.hub_node_id
    }

    /// 返回控制面实际监听地址。
    pub fn api_addr(&self) -> SocketAddr {
        self.api.local_addr
    }

    /// 返回内嵌中继实际监听地址。
    pub fn relay_addr(&self) -> SocketAddr {
        self.relay.http_addr()
    }

    /// 返回 Hub 自身连接的中继 [`RelayUrl`]。
    pub fn relay_url(&self) -> &RelayUrl {
        self.relay.relay_url()
    }

    /// 返回 Hub 持久化存储句柄（可用于签发/吊销令牌、设置网关密码与查询设备）。
    pub fn store(&self) -> &HubStore {
        &self.store
    }

    /// 返回 Hub 轻量同步权威存储句柄。
    pub fn sync_store(&self) -> &HubSyncStore {
        &self.sync_store
    }

    /// 返回共享的已注册节点白名单句柄。
    pub fn allowlist(&self) -> &PeerAllowlist {
        &self.allowlist
    }

    /// 吊销指定设备并立即踢断其在中继、网关连接池与 SSE 同步流上的活跃连接。
    pub fn revoke_device(&self, node_id: NodeId) -> Result<bool, MeshError> {
        let node_id_str = node_id.to_string();
        let removed = self.store.revoke_device(&node_id_str)?;
        self.api.notify_device_revoked(&node_id_str);
        self.gateway.evict(&node_id);
        self.relay.disconnect_peer(node_id);
        Ok(removed)
    }

    /// 优雅停止控制面、网关连接池与内嵌中继服务。
    pub async fn shutdown(self) -> Result<(), MeshError> {
        self.sweeper.abort();
        self.api.shutdown().await;
        if let Ok(pool) = Arc::try_unwrap(self.gateway) {
            pool.shutdown().await;
        }
        self.relay.shutdown().await
    }
}
