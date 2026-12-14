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
    /// 管理端：只有它能操作同网其他设备。旧版守望节点不报（`None`），设备入站按否处理。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub controller: Option<bool>,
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

// ─── Hub 轻量同步协议 DTO ───────────────────────────────────────────────

/// 单个同步条目 `meta` 序列化后的最大字节数（16 KiB），防止将大正文塞入目录流。
pub const MAX_SYNC_META_BYTES: usize = 16 * 1024;

/// 单个同步条目写入请求体最大字节数（8 MiB）。
pub const MAX_SYNC_BODY_BYTES: usize = 8 * 1024 * 1024;

/// `sync_changes` 默认分页大小。
pub const DEFAULT_SYNC_CHANGES_LIMIT: usize = 500;

/// `sync_changes` 单次允许的最大分页大小。
pub const MAX_SYNC_CHANGES_LIMIT: usize = 2000;

/// `SyncKind` 允许的最大字节长度。
pub const MAX_SYNC_KIND_LEN: usize = 48;

/// Hub 轻量同步支持的公共资源类型（内置常用类型 + 任意合法自定义 `snake_case` 命名空间）。
///
/// 校验规则：`1..=48` 字节，须以 ASCII 小写字母 `[a-z]` 开头，其余字符仅允许 `[a-z0-9_]`。
/// JSON 与 URL 路径均直接序列化为原始字符串，与既有线协议和 `hub_sync.db` 100% 兼容；
/// 以后客户端新增任意轻资产类型时，公网 Hub 无需重新编译升级。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SyncKind {
    /// 设备在线状态、节点信息与项目/空间地址簿（`"device_project"`）。
    DeviceProject,
    /// 全局任务与状态（`"task"`）。
    Task,
    /// 显式共享的知识/笔记（`"knowledge"`）。
    Knowledge,
    /// 跨设备共享的个人待办（"todo"）。
    Todo,
    /// 信任设备间加密同步的模型服务商配置（`"provider"`）。
    Provider,
    /// 跨设备共享的轻量记忆条目（`"memory"`）。
    Memory,
    /// 跨设备共享的专家配置与提示词（`"expert"`）。
    Expert,
    /// 任意合法自定义轻量同步命名空间（`1..=48` 字节，`[a-z][a-z0-9_]*`）。
    Custom(String),
}

impl SyncKind {
    pub(crate) fn is_text(&self) -> bool {
        matches!(self, Self::Knowledge | Self::Todo)
    }

    /// 返回资源类型对应的协议字符串标识。
    pub fn as_str(&self) -> &str {
        match self {
            Self::DeviceProject => "device_project",
            Self::Task => "task",
            Self::Knowledge => "knowledge",
            Self::Todo => "todo",
            Self::Provider => "provider",
            Self::Memory => "memory",
            Self::Expert => "expert",
            Self::Custom(s) => s.as_str(),
        }
    }

    /// 校验字符串是否为合法的 `SyncKind` 命名空间。
    pub fn is_valid_name(s: &str) -> bool {
        let bytes = s.as_bytes();
        if bytes.is_empty() || bytes.len() > MAX_SYNC_KIND_LEN {
            return false;
        }
        if !bytes[0].is_ascii_lowercase() {
            return false;
        }
        bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    }
}

impl std::fmt::Display for SyncKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::str::FromStr for SyncKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "device_project" => Ok(Self::DeviceProject),
            "task" => Ok(Self::Task),
            "knowledge" => Ok(Self::Knowledge),
            "todo" => Ok(Self::Todo),
            "provider" => Ok(Self::Provider),
            "memory" => Ok(Self::Memory),
            "expert" => Ok(Self::Expert),
            other if Self::is_valid_name(other) => Ok(Self::Custom(other.to_owned())),
            other => Err(format!(
                "非法的同步资源类型 `{other}`（须为 1..={MAX_SYNC_KIND_LEN} 字节，以小写字母开头且仅含 [a-z0-9_]）"
            )),
        }
    }
}

impl Serialize for SyncKind {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for SyncKind {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        std::str::FromStr::from_str(&raw).map_err(serde::de::Error::custom)
    }
}

/// 轻量同步资源头（用于目录增量流、写入回执与实时推送，绝不包含 `body`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncItemHeader {
    /// 资源类型。
    pub kind: SyncKind,
    /// 在 `kind` 内稳定的唯一标识。
    pub id: String,
    /// 单调递增的内容版本号（每次有效写入或软删除 +1）。
    pub revision: u64,
    /// Hub 全局单调递增变更序号（增量同步游标）。
    pub seq: u64,
    /// 轻量元数据 JSON（不含正文）。
    pub meta: serde_json::Value,
    /// Hub 确认时间戳（Unix 毫秒）。
    pub updated_at: i64,
    /// 写入方设备标识（由认证连接主体决定，不信任客户端自报）。
    pub updated_by: String,
    /// 软删除墓碑标记。
    pub deleted: bool,
}

/// 完整同步资源记录（仅按需读取时返回，包含 `body`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncItem {
    /// 资源类型。
    pub kind: SyncKind,
    /// 在 `kind` 内稳定的唯一标识。
    pub id: String,
    /// 单调递增的内容版本号。
    pub revision: u64,
    /// Hub 全局单调递增变更序号。
    pub seq: u64,
    /// 轻量元数据 JSON。
    pub meta: serde_json::Value,
    /// 完整正文或加密载荷。
    pub body: serde_json::Value,
    /// Hub 确认时间戳（Unix 毫秒）。
    pub updated_at: i64,
    /// 写入方设备标识。
    pub updated_by: String,
    /// 软删除墓碑标记。
    pub deleted: bool,
}

/// `GET /hub/sync/changes` 增量同步响应体（绝不含 `body`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncChangesResponse {
    /// 按 `seq` 升序排列的轻量条目列表。
    pub items: Vec<SyncItemHeader>,
    /// Hub 当前全局最新 `seq`。
    pub latest_seq: u64,
    /// 是否仍有后续分页条目待拉取。
    #[serde(default)]
    pub has_more: bool,
}

/// `PUT /hub/sync/items/{kind}/{id}` 请求体。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PutSyncItemRequest {
    /// 乐观锁基准版本号（新建必须为 `0`，更新必须与当前 `revision` 一致）。
    pub base_rev: u64,
    /// 轻量元数据 JSON（严格限制体积，不含正文）。
    pub meta: serde_json::Value,
    /// 完整正文或加密载荷。
    pub body: serde_json::Value,
}

/// `DELETE /hub/sync/items/{kind}/{id}` 可选请求体（亦可经 query `base_rev` 传递）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteSyncItemRequest {
    /// 乐观锁基准版本号（必须与当前 `revision` 一致）。
    pub base_rev: u64,
}

/// 乐观锁版本冲突详情（HTTP 409）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncConflict {
    /// Hub 当前最新版本号（记录不存在时为 `0`）。
    pub current_rev: u64,
    /// Hub 当前最新轻量元数据（记录不存在时为 `null`）。
    pub current_meta: serde_json::Value,
    /// 当前是否处于软删除状态。
    #[serde(default)]
    pub deleted: bool,
}

/// `get_item` 调用结果。
#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum GetItemOutcome {
    /// 命中内容更新（或未传 `if_none_match_rev`），返回完整资源记录。
    Item(SyncItem),
    /// 版本号与 Hub 一致，未变更（0 正文传输）。
    NotModified,
    /// 目标资源不存在。
    NotFound,
}

/// `put_item` / `delete_item` 写入结果。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteItemOutcome {
    /// 写入或软删除已提交，返回最新轻量头。
    Applied(SyncItemHeader),
    /// 乐观锁版本冲突，拒绝静默覆盖。
    Conflict(SyncConflict),
}

pub(crate) const SYNC_BATCH_LIMIT: usize = 100;

/// 一次性导入条目。只允许创建，重复提交不能覆盖后续修改或恢复墓碑。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportSyncItem {
    /// 资源类型。
    pub kind: SyncKind,
    /// 由导入方稳定生成的标识。
    pub id: String,
    /// 目录信息。
    pub meta: serde_json::Value,
    /// 完整正文。
    pub body: serde_json::Value,
}

impl SyncItemHeader {
    pub(crate) fn with_body(&self, body: serde_json::Value) -> SyncItem {
        SyncItem {
            kind: self.kind.clone(),
            id: self.id.clone(),
            revision: self.revision,
            seq: self.seq,
            meta: self.meta.clone(),
            body,
            updated_at: self.updated_at,
            updated_by: self.updated_by.clone(),
            deleted: self.deleted,
        }
    }
}
