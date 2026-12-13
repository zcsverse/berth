#![deny(missing_docs)]
#![forbid(unsafe_code)]

//! Berth 组网传输层（`berth-mesh`）。
//!
//! 基于 `iroh` 提供零 TUN 虚拟网卡、零 root 权限的端到端加密 QUIC 节点传输抽象，
//! 将双向流无缝适配为 [`berth_node::client::Link`]，供上层 `berth-node` 协议直接复用：
//!
//! - [`NodeIdentity`]：持久化 Ed25519 节点身份（Unix 权限严格 `0600`）；
//! - [`MeshEndpoint`]：仅使用自定义中继或纯本地直连，禁用 `n0.computer` 公共中继与公共 DHT；
//! - [`iroh_connector`] / [`iroh_connector_with_relay`]：客户端连接工厂，产出 [`berth_node::client::Connector`]；
//! - [`IrohNodeListener`] 与 [`PeerAllowlist`]：入站连接白名单鉴权与流接收。

pub mod client;
mod connector;
mod endpoint;
#[cfg(feature = "hub")]
pub mod hub;
mod identity;
mod inbound;
mod listener;
pub mod local_import;
pub mod protocol;
pub mod sync_client;

pub use client::{
    format_mesh_target, join_hub, parse_mesh_target, HubClient, MeshMembership, SyncEventStream,
    SyncStreamEvent, MESH_IDENTITY_FILE, MESH_MEMBERSHIP_FILE, MESH_TARGET_PREFIX,
};
pub use connector::{iroh_connector, iroh_connector_with_relay, link_from_connection, PeerTarget};
pub use endpoint::{MeshEndpoint, MeshEndpointConfig};
pub use identity::NodeIdentity;
pub use inbound::{MeshInboundDaemon, MeshInboundHandle};
pub use listener::{AcceptedLink, IrohNodeListener, PeerAllowlist};
pub use local_import::{
    deterministic_local_asset_id, import_local_light_assets, KindImportStats, LocalImportAction,
    LocalImportEntry, LocalImportReport, MAX_LOCAL_IMPORT_FILE_BYTES,
};
pub use sync_client::{
    BoundedBodyLru, HubSyncCacheConfig, HubSyncClientError, HubSyncEngine, HubSyncEngineEvent,
    HubSyncLoopHandle, HubSyncReadResult, HubSyncStatus, HubSyncWriteResult,
    DEFAULT_BODY_CACHE_MAX_BYTES, DEFAULT_BODY_CACHE_MAX_ENTRIES, HUB_SYNC_CATALOG_FILE,
};

pub use iroh::{EndpointAddr, RelayUrl, SecretKey};

/// Berth 组网节点协议使用的 QUIC ALPN 标识。
pub const ALPN_BERTH_MESH: &[u8] = b"berth/mesh/1";

/// 节点唯一公钥标识（Ed25519 公钥，与 `iroh::EndpointId` 等价）。
pub type NodeId = iroh::EndpointId;

/// 正常关闭连接时使用的应用层错误码。
pub const CLOSE_CODE_NORMAL: u32 = 0;

/// 对端未在授权白名单中时使用的应用层拒绝错误码。
pub const CLOSE_CODE_UNAUTHORIZED: u32 = 403;

/// `berth-mesh` 统一错误类型。
#[derive(Debug, thiserror::Error)]
pub enum MeshError {
    /// 文件系统或网络底层 IO 错误。
    #[error("io 错误: {0}")]
    Io(#[from] std::io::Error),
    /// 节点私钥文件内容格式非法。
    #[error("非法节点密钥文件: {0}")]
    InvalidIdentity(String),
    /// 绑定本地 `iroh::Endpoint` 失败。
    #[error("绑定 MeshEndpoint 失败: {0}")]
    Bind(String),
    /// 接受入站连接或建立双向流失败。
    #[error("入站连接失败: {0}")]
    Accept(String),
    /// 守望节点 Hub 控制面、持久化或中继错误。
    #[error("Hub 错误: {0}")]
    Hub(String),
    /// 守望节点 Hub 鉴权失败（设备凭据无效或已被吊销，HTTP 401/403）。
    #[error("Hub 鉴权失败: {0}")]
    Unauthorized(String),
    /// 本数据目录的 mesh 身份已由另一进程持有（入站守护每个数据目录只能有一份）。
    #[error("mesh 身份已被另一进程持有")]
    InboundBusy,
}
