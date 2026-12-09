//! 守望节点 Hub 控制面与客户端共享的协议 DTO。

use serde::{Deserialize, Serialize};

/// `POST /hub/join` 请求体。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinRequest {
    /// 入网令牌（亦可放在 `Authorization: Bearer <token>` 头中）。
    #[serde(default)]
    pub token: String,
    /// 设备 `NodeId`（Ed25519 公钥字符串）。
    pub node_id: String,
    /// 设备显示名。
    pub name: String,
    /// 操作系统标识（如 `linux` / `macos`）。
    pub os: String,
    /// CPU 架构标识（如 `x86_64` / `aarch64`）。
    pub arch: String,
    /// Berth 版本号。
    pub version: String,
}

/// `POST /hub/join` 成功响应体。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinResponse {
    /// 已注册设备的 `NodeId`。
    pub node_id: String,
    /// 长期设备凭据（供后续 `/hub/heartbeat` 与 `/hub/peers` 使用）。
    pub credential: String,
    /// 守望节点中继地址。
    pub relay_url: String,
    /// 守望节点自身的 `NodeId`（用于内网设备将其纳入入站白名单以支持手机网关反代）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_node_id: Option<String>,
}

/// `POST /hub/heartbeat` 请求体。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HeartbeatRequest {
    /// 可选设备 `NodeId`（传入时会与凭据归属设备一致校验）。
    #[serde(default)]
    pub node_id: Option<String>,
    /// 可选更新的设备名。
    #[serde(default)]
    pub name: Option<String>,
    /// 可选更新的版本号。
    #[serde(default)]
    pub version: Option<String>,
}

/// `POST /hub/heartbeat` 成功响应体。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeartbeatResponse {
    /// 心跳是否成功。
    pub ok: bool,
    /// 服务端当前时间戳（Unix 秒）。
    pub server_time: u64,
}

/// `GET /hub/peers` 返回的单个同网设备信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerInfo {
    /// 设备 `NodeId`。
    pub node_id: String,
    /// 设备显示名。
    pub name: String,
    /// 操作系统标识。
    pub os: String,
    /// CPU 架构标识。
    pub arch: String,
    /// Berth 版本号。
    pub version: String,
    /// 当前是否在线。
    pub online: bool,
    /// 最近活跃时间（Unix 秒）。
    pub last_seen: u64,
    /// 守望节点中继地址。
    pub relay_url: String,
}

/// `GET /hub/peers` 成功响应体。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeersResponse {
    /// 同网全部已授权设备列表。
    pub peers: Vec<PeerInfo>,
    /// 守望节点中继地址。
    pub relay_url: String,
}

/// `GET /hub/status` 响应体。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubStatusResponse {
    /// 控制面是否运行中。
    pub running: bool,
    /// 控制面监听地址。
    pub api_addr: String,
    /// 守望节点中继地址。
    pub relay_url: String,
    /// 已注册设备总数。
    pub total_devices: usize,
    /// 当前在线设备数。
    pub online_devices: usize,
    /// 当前有效入网令牌数。
    pub active_tokens: usize,
}
