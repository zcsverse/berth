//! 客户端本地同步引擎与有界 LRU 正文缓存（[`HubSyncEngine`]）。
//!
//! 缓存与数据权威契约：
//! - **权威来源**：守望节点 Hub（`hub_sync.db`）。本模块维护的目录与正文缓存均为派生只读视图；
//! - **轻量目录持久化**：`<data_dir>/hub_sync_catalog.json`（Unix 权限 `0600`），仅存会话身份指纹、`last_seq` 与 `SyncItemHeader`（绝不含 `body`）；
//! - **正文有界 LRU 缓存**：纯内存有界淘汰（默认上限 `200` 条且总字节数 `<= 50 MiB`），按最久未读淘汰；
//! - **会话代次隔离（R01）**：完整比对 `hub_url` + `node_id` + 凭据摘要；退网、切换 Hub 或同地址换身份时立即递增 `generation`、清空目录与缓存、取消旧 SSE 流，所有在途响应在写回前必须匹配当前 `generation` 与身份指纹；
//! - **撤权闭环（R04）**：收到 HTTP `401`/`403`（[`MeshError::Unauthorized`]）时立即置 `unauthorized = true`、清空受限缓存并拒绝回显；真正网络中断仍维持离线只读缓存策略。

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, watch, Notify};
use tokio::task::JoinHandle;

use crate::client::{HubClient, MeshMembership, SyncStreamEvent};
use crate::protocol::{
    GetItemOutcome, SyncConflict, SyncItem, SyncItemHeader, SyncKind, WriteItemOutcome,
};
use crate::MeshError;

/// 本地持久化轻量目录文件名（位于数据目录内，Unix 权限 `0600`）。
pub const HUB_SYNC_CATALOG_FILE: &str = "hub_sync_catalog.json";

/// 正文 LRU 缓存默认最大条目数。
pub const DEFAULT_BODY_CACHE_MAX_ENTRIES: usize = 200;

/// 正文 LRU 缓存默认最大总字节数（50 MiB）。
pub const DEFAULT_BODY_CACHE_MAX_BYTES: usize = 50 * 1024 * 1024;

/// 同步引擎事件广播通道容量。
const ENGINE_EVENT_CAPACITY: usize = 256;

/// 后台重连最小退避时长。
const RECONNECT_MIN_DELAY: Duration = Duration::from_secs(1);

/// 后台重连最大退避时长。
const RECONNECT_MAX_DELAY: Duration = Duration::from_secs(15);

/// 未配置 Hub 或已被撤权时的低频轮询间隔（外部可通过 `notify_refresh` 立刻唤醒）。
const UNCONFIGURED_POLL_INTERVAL: Duration = Duration::from_secs(30);

/// 客户端正文有界 LRU 缓存配置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HubSyncCacheConfig {
    /// 最多缓存的正文条目数。
    pub max_entries: usize,
    /// 正文缓存总字节数硬上限。
    pub max_bytes: usize,
}

impl Default for HubSyncCacheConfig {
    fn default() -> Self {
        Self {
            max_entries: DEFAULT_BODY_CACHE_MAX_ENTRIES,
            max_bytes: DEFAULT_BODY_CACHE_MAX_BYTES,
        }
    }
}

/// 客户端本地同步引擎状态快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSyncStatus {
    /// 是否已加入 Hub（单机未配置时为 `false`）。
    pub configured: bool,
    /// 当前是否在线连通 Hub。
    pub online: bool,
    /// 是否处于只读态（未配置、离线或已撤权均为 `true`）。
    pub readonly: bool,
    /// 当前设备凭据是否已失效或被 Hub 吊销（区别于普通网络中断）。
    #[serde(default)]
    pub unauthorized: bool,
    /// 已持久化的最新全局同步游标 `last_seq`。
    pub last_seq: u64,
    /// 本地轻量目录条目数。
    pub catalog_count: usize,
    /// 本地正文 LRU 缓存条目数。
    pub cached_body_count: usize,
    /// 本地正文 LRU 缓存占用字节数。
    pub cached_body_bytes: usize,
    /// 当前 Hub 地址（未配置时为 `None`）。
    pub hub_url: Option<String>,
    /// 本机节点 `NodeId`（未配置时为 `None`）。
    pub node_id: Option<String>,
    /// 最近一次连接或同步错误信息（正常时为 `None`）。
    pub last_error: Option<String>,
    /// 不透明单调递增会话代次：任何退网、切换 Hub 或同地址同节点更换凭据均递增（R17），绝不暴露凭据摘要。
    #[serde(default)]
    pub session_generation: u64,
}

/// 按需读取单条资源的结果。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSyncReadResult {
    /// 读取到的完整条目（资源不存在时为 `None`）。
    pub item: Option<SyncItem>,
    /// 是否来自本地有界缓存（命中 304 或离线只读回退均为 `true`）。
    pub from_cache: bool,
    /// 是否命中服务端 `304 Not Modified`（0 正文传输）。
    pub not_modified: bool,
}

/// 乐观锁写入或删除的结果（前端/调用方统一消费结构）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum HubSyncWriteResult {
    /// 写入或软删除已提交到 Hub。
    Applied {
        /// Hub 返回的最新轻量资源头。
        header: SyncItemHeader,
    },
    /// 乐观锁版本冲突，绝不静默覆盖。
    Conflict {
        /// Hub 当前最新版本与轻量元数据。
        conflict: SyncConflict,
    },
}

/// 同步引擎对外推送的轻量事件（绝不含 `body`）。
#[derive(Debug, Clone, PartialEq)]
pub enum HubSyncEngineEvent {
    /// 单条资源变更通知（来自 SSE 或本机写入/删除）。
    Change(SyncItemHeader),
    /// 增量追平或快照同步完成。
    CatalogSynced {
        /// 同步完成后的最新全局 `seq`。
        latest_seq: u64,
        /// 当前本地轻量目录总条数。
        count: usize,
    },
    /// 同步连接状态变化（在线/离线/只读态/撤权/切域切换）。
    Status(HubSyncStatus),
}

/// 客户端同步操作错误类型。
#[derive(Debug, thiserror::Error)]
pub enum HubSyncClientError {
    /// 本机未加入任何 Hub（单机模式）。
    #[error("当前未配置 Hub，处于单机模式")]
    NotConfigured,
    /// 本机设备凭据已失效或被 Hub 吊销（HTTP 401/403），禁止继续读写或回显受限缓存。
    #[error("Hub 鉴权失效: {0}")]
    Unauthorized(String),
    /// 当前处于离线只读状态，禁止写入或删除。
    #[error("Hub 离线，当前处于只读模式，禁止写操作")]
    OfflineReadOnly,
    /// 当前处于离线只读状态，且本地缓存未命中目标正文。
    #[error("Hub 离线且本地无该条目缓存")]
    OfflineCacheMiss,
    /// 会话在请求期间发生切域、换身份或退网，在途响应已安全丢弃。
    #[error("Hub 会话已切换，旧请求结果已丢弃")]
    SessionChanged,
    /// 底层组网或 Hub 协议错误。
    #[error("{0}")]
    Mesh(#[from] MeshError),
}

impl HubSyncClientError {
    /// 返回稳定的机器可读错误码（供前端 transport 精确识别离线/未配置/撤权态）。
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "not_configured",
            Self::Unauthorized(_) => "unauthorized",
            Self::OfflineReadOnly => "offline_readonly",
            Self::OfflineCacheMiss => "offline_cache_miss",
            Self::SessionChanged => "hub_error",
            Self::Mesh(_) => "hub_error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ItemKey {
    kind: SyncKind,
    id: String,
}

impl ItemKey {
    fn new(kind: SyncKind, id: impl Into<String>) -> Self {
        Self {
            kind,
            id: id.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SessionIdentity {
    hub_url: String,
    node_id: String,
    credential_digest: String,
}

impl SessionIdentity {
    fn from_membership(membership: &MeshMembership) -> Self {
        Self {
            hub_url: membership.hub_url.clone(),
            node_id: membership.node_id.clone(),
            credential_digest: credential_fingerprint(&membership.device_credential),
        }
    }
}

/// 计算设备凭据的不可逆稳定摘要（纯内存/持久化比对用，绝不落盘明文凭据）。
fn credential_fingerprint(credential: &str) -> String {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
    for (i, &b) in credential.as_bytes().iter().enumerate() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 ^= (b as u64).wrapping_add((i as u64).wrapping_mul(31));
        h2 = h2.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h1:016x}{h2:016x}")
}

#[derive(Debug, Clone)]
struct CachedBodyEntry {
    item: SyncItem,
    size_bytes: usize,
    last_access: u64,
}

/// 有界 LRU 正文缓存（按条目数上限与总字节数上限双重约束，超出按最久未读淘汰）。
#[derive(Debug)]
pub struct BoundedBodyLru {
    config: HubSyncCacheConfig,
    entries: HashMap<ItemKey, CachedBodyEntry>,
    total_bytes: usize,
    access_tick: u64,
}

impl BoundedBodyLru {
    /// 按指定上限构造空的正文 LRU 缓存。
    pub fn new(config: HubSyncCacheConfig) -> Self {
        Self {
            config,
            entries: HashMap::new(),
            total_bytes: 0,
            access_tick: 0,
        }
    }

    /// 返回当前缓存条目数。
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// 判断缓存是否为空。
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// 返回当前缓存占用的估算总字节数。
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    /// 仅查看已缓存条目的 `revision`（不刷新 LRU 访问顺序，供 `if_none_match_rev` 使用）。
    pub fn peek_revision(&self, kind: SyncKind, id: &str) -> Option<u64> {
        let key = ItemKey::new(kind, id);
        self.entries.get(&key).map(|e| e.item.revision)
    }

    /// 读取已缓存条目并刷新其最近访问时间。
    pub fn get(&mut self, kind: SyncKind, id: &str) -> Option<SyncItem> {
        let key = ItemKey::new(kind, id);
        self.access_tick = self.access_tick.saturating_add(1);
        let tick = self.access_tick;
        let entry = self.entries.get_mut(&key)?;
        entry.last_access = tick;
        Some(entry.item.clone())
    }

    /// 写入或更新缓存条目，并在超出条数或字节上限时按最久未读自动淘汰。
    ///
    /// 若单条估算体积本身超过 `max_bytes` 或 `max_entries == 0`，则不缓存并移除旧项。
    pub fn put(&mut self, item: SyncItem) {
        let key = ItemKey::new(item.kind.clone(), item.id.clone());
        let size_bytes = estimate_item_bytes(&item);

        if let Some(old) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.size_bytes);
        }

        if self.config.max_entries == 0 || size_bytes > self.config.max_bytes {
            return;
        }

        self.access_tick = self.access_tick.saturating_add(1);
        let tick = self.access_tick;
        self.entries.insert(
            key,
            CachedBodyEntry {
                item,
                size_bytes,
                last_access: tick,
            },
        );
        self.total_bytes = self.total_bytes.saturating_add(size_bytes);
        self.evict_if_needed();
    }

    /// 使指定条目的正文缓存失效；原本存在返回 `true`。
    pub fn invalidate(&mut self, kind: SyncKind, id: &str) -> bool {
        let key = ItemKey::new(kind, id);
        if let Some(removed) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.size_bytes);
            true
        } else {
            false
        }
    }

    /// 清空全部缓存。
    pub fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }

    fn evict_if_needed(&mut self) {
        while self.entries.len() > self.config.max_entries || self.total_bytes > self.config.max_bytes
        {
            let oldest_key = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_access)
                .map(|(k, _)| k.clone());
            let Some(key) = oldest_key else {
                break;
            };
            if let Some(removed) = self.entries.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.size_bytes);
            }
        }
    }
}

fn estimate_item_bytes(item: &SyncItem) -> usize {
    let meta_len = serde_json::to_vec(&item.meta).map(|v| v.len()).unwrap_or(0);
    let body_len = serde_json::to_vec(&item.body).map(|v| v.len()).unwrap_or(0);
    meta_len
        .saturating_add(body_len)
        .saturating_add(item.id.len())
        .saturating_add(item.updated_by.len())
        .saturating_add(64)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedCatalog {
    #[serde(default)]
    hub_url: String,
    #[serde(default)]
    node_id: String,
    #[serde(default)]
    credential_digest: String,
    #[serde(default)]
    last_seq: u64,
    #[serde(default)]
    items: Vec<SyncItemHeader>,
}

struct EngineState {
    catalog_path: PathBuf,
    /// 是否处于纯内存降级模式（当目标数据目录不可写时启用，绝不切去共享 `/tmp`）。
    memory_only: bool,
    /// 单调递增会话代次：任何退网、切换 Hub 或同地址换身份均递增，用于隔离旧流与在途响应。
    generation: u64,
    session: Option<SessionIdentity>,
    online: bool,
    unauthorized: bool,
    last_seq: u64,
    last_error: Option<String>,
    /// 内存轻量目录（含已删除条目的最小墓碑版本依据，防止迟到旧事件复活已删记录）。
    catalog: HashMap<ItemKey, SyncItemHeader>,
    /// 有界 LRU 正文缓存（按需读取填充，变更事件到达时失效）。
    body_cache: BoundedBodyLru,
}

/// 版本单调性判断（R06）：仅当新事件的 `(revision, seq)` 严格高于现有记录时才允许合入。
fn should_apply_header(existing: Option<&SyncItemHeader>, incoming: &SyncItemHeader) -> bool {
    match existing {
        None => true,
        Some(prev) => (incoming.revision, incoming.seq) > (prev.revision, prev.seq),
    }
}

impl EngineState {
    fn active_catalog_count(&self) -> usize {
        self.catalog.values().filter(|h| !h.deleted).count()
    }

    fn status_snapshot(&self) -> HubSyncStatus {
        let configured = self.session.is_some();
        HubSyncStatus {
            configured,
            online: self.online && !self.unauthorized && configured,
            readonly: !configured || !self.online || self.unauthorized,
            unauthorized: self.unauthorized,
            last_seq: self.last_seq,
            catalog_count: self.active_catalog_count(),
            cached_body_count: self.body_cache.len(),
            cached_body_bytes: self.body_cache.total_bytes(),
            hub_url: self.session.as_ref().map(|s| s.hub_url.clone()),
            node_id: self.session.as_ref().map(|s| s.node_id.clone()),
            last_error: self.last_error.clone(),
            session_generation: self.generation,
        }
    }

    fn matches(&self, expected_gen: u64, expected_session: &SessionIdentity) -> bool {
        self.generation == expected_gen && self.session.as_ref() == Some(expected_session)
    }

    /// 核对最新身份指纹；若发生退网、切换 Hub 或同地址换身份，递增代次、彻底清空目录与缓存并落盘。
    fn reconcile_session(&mut self, next: Option<SessionIdentity>) -> bool {
        if self.session == next {
            return false;
        }
        self.generation = self.generation.saturating_add(1);
        self.session = next;
        self.online = false;
        self.unauthorized = false;
        self.last_seq = 0;
        self.last_error = None;
        self.catalog.clear();
        self.body_cache.clear();
        let _ = self.persist_catalog();
        true
    }

    /// 按单调版本规则合入单条轻量头；旧版本或重复事件直接忽略，返回是否实际生效。
    fn apply_header(&mut self, header: SyncItemHeader) -> bool {
        let key = ItemKey::new(header.kind.clone(), header.id.clone());
        if !should_apply_header(self.catalog.get(&key), &header) {
            return false;
        }
        // 只要目录版本前进或被删除，就使对应正文缓存失效（避免读到过期正文）。
        if header.deleted
            || self
                .body_cache
                .peek_revision(header.kind.clone(), &header.id)
                .is_some_and(|cached_rev| cached_rev != header.revision)
        {
            self.body_cache.invalidate(header.kind.clone(), &header.id);
        }

        // 保留墓碑版本依据（deleted=true + revision + seq），防止迟到的旧更新复活已删记录。
        self.catalog.insert(key, header);
        true
    }

    fn persist_catalog(&self) -> Result<(), MeshError> {
        if self.memory_only {
            return Ok(());
        }
        let mut items: Vec<SyncItemHeader> = self.catalog.values().cloned().collect();
        items.sort_by_key(|h| h.seq);
        let (hub_url, node_id, credential_digest) = match &self.session {
            Some(s) => (
                s.hub_url.clone(),
                s.node_id.clone(),
                s.credential_digest.clone(),
            ),
            None => (String::new(), String::new(), String::new()),
        };
        let persisted = PersistedCatalog {
            hub_url,
            node_id,
            credential_digest,
            last_seq: self.last_seq,
            items,
        };
        save_catalog_file(&self.catalog_path, &persisted)
    }
}

/// 后台同步循环句柄；调用 [`Self::shutdown`] 或丢弃时停止后台任务。
pub struct HubSyncLoopHandle {
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl std::fmt::Debug for HubSyncLoopHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HubSyncLoopHandle").finish_non_exhaustive()
    }
}

impl HubSyncLoopHandle {
    /// 优雅停止后台同步与 SSE 订阅任务。
    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.task.await;
    }
}

/// 客户端 Hub 轻量同步引擎（线程安全、支持会话代次隔离、撤权清缓存、离线只读与有界 LRU 正文缓存）。
#[derive(Clone)]
pub struct HubSyncEngine {
    data_dir: PathBuf,
    state: Arc<Mutex<EngineState>>,
    events: broadcast::Sender<HubSyncEngineEvent>,
    generation_tx: watch::Sender<u64>,
    wake_loop: Arc<Notify>,
}

impl std::fmt::Debug for HubSyncEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HubSyncEngine")
            .field("data_dir", &self.data_dir)
            .finish()
    }
}

impl HubSyncEngine {
    /// 打开或初始化位于 `data_dir` 的本地同步引擎。
    ///
    /// - 若本机未加入 Hub（无 `mesh_membership.json`），静默保持未启用态，不影响单机功能；
    /// - 若纯缓存文件 `hub_sync_catalog.json` 损坏，自动隔离重命名并重建空目录，绝不破坏 `mesh_membership.json`；
    /// - 若目标数据目录不可写，自动降级为纯内存目录模式（不切去共享 `/tmp`，不阻塞单机启动）。
    pub fn open(
        data_dir: impl AsRef<Path>,
        cache_config: HubSyncCacheConfig,
    ) -> Result<Self, MeshError> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let dir_writable = fs::create_dir_all(&data_dir).is_ok() && is_dir_writable(&data_dir);
        let catalog_path = data_dir.join(HUB_SYNC_CATALOG_FILE);

        let membership = MeshMembership::load(&data_dir).unwrap_or_else(|err| {
            tracing::warn!("[hub_sync] 读取 mesh_membership.json 失败，按未配置处理: {err}");
            None
        });
        let persisted = load_catalog_file_resilient(&catalog_path);

        let mut catalog = HashMap::new();
        let (session, last_seq) = match membership {
            Some(m) => {
                let id = SessionIdentity::from_membership(&m);
                let matches_persisted = persisted.hub_url == id.hub_url
                    && (persisted.node_id.is_empty() || persisted.node_id == id.node_id)
                    && (persisted.credential_digest.is_empty()
                        || persisted.credential_digest == id.credential_digest);
                if matches_persisted {
                    for item in persisted.items {
                        // 同时恢复有效项与墓碑版本依据，防止重启后迟到旧事件复活已删记录。
                        catalog.insert(ItemKey::new(item.kind.clone(), item.id.clone()), item);
                    }
                    (Some(id), persisted.last_seq)
                } else {
                    (Some(id), 0)
                }
            }
            None => (None, 0),
        };

        let (events, _) = broadcast::channel(ENGINE_EVENT_CAPACITY);
        let (generation_tx, _) = watch::channel(1u64);
        Ok(Self {
            data_dir,
            state: Arc::new(Mutex::new(EngineState {
                catalog_path,
                memory_only: !dir_writable,
                generation: 1,
                session,
                online: false,
                unauthorized: false,
                last_seq,
                last_error: None,
                catalog,
                body_cache: BoundedBodyLru::new(cache_config),
            })),
            events,
            generation_tx,
            wake_loop: Arc::new(Notify::new()),
        })
    }

    /// 弹性打开入口（永不 panic，绝不回退到共享 `/tmp`）：供宿主 `Core::new` 直接调用。
    pub fn open_resilient(data_dir: impl AsRef<Path>, cache_config: HubSyncCacheConfig) -> Self {
        let data_dir = data_dir.as_ref().to_path_buf();
        match Self::open(&data_dir, cache_config) {
            Ok(engine) => engine,
            Err(err) => {
                tracing::warn!("[hub_sync] 打开同步引擎失败，已降级为纯内存只读模式: {err}");
                let (events, _) = broadcast::channel(ENGINE_EVENT_CAPACITY);
                let (generation_tx, _) = watch::channel(1u64);
                Self {
                    data_dir,
                    state: Arc::new(Mutex::new(EngineState {
                        catalog_path: PathBuf::new(),
                        memory_only: true,
                        generation: 1,
                        session: None,
                        online: false,
                        unauthorized: false,
                        last_seq: 0,
                        last_error: Some(err.to_string()),
                        catalog: HashMap::new(),
                        body_cache: BoundedBodyLru::new(cache_config),
                    })),
                    events,
                    generation_tx,
                    wake_loop: Arc::new(Notify::new()),
                }
            }
        }
    }

    /// 返回当前是否运行在纯内存降级模式（用于测试验证 R10）。
    pub fn is_memory_only(&self) -> bool {
        self.state.lock().expect("sync engine lock").memory_only
    }

    /// 订阅本地同步引擎状态与轻量变更事件。
    pub fn subscribe(&self) -> broadcast::Receiver<HubSyncEngineEvent> {
        self.events.subscribe()
    }

    /// 返回当前会话代次（切域/换身份/退网时严格递增）。
    pub fn generation(&self) -> u64 {
        self.state.lock().expect("sync engine lock").generation
    }

    /// 唤醒后台同步循环（例如刚完成入网或网络恢复时立即尝试追平）。
    pub fn notify_refresh(&self) {
        self.wake_loop.notify_one();
    }

    /// 立即重读 `mesh_membership.json` 并校验身份指纹：
    /// 若发生退网、切换 Hub 或同地址换身份，立即递增 `generation`、清空旧域目录与缓存并取消旧 SSE 流。
    pub fn reload_membership(&self) -> Result<HubSyncStatus, MeshError> {
        let membership = MeshMembership::load(&self.data_dir)?;
        let next = membership.as_ref().map(SessionIdentity::from_membership);
        let (changed, new_gen, status) = {
            let mut state = self.state.lock().expect("sync engine lock");
            let changed = state.reconcile_session(next);
            (changed, state.generation, state.status_snapshot())
        };
        if changed {
            let _ = self.generation_tx.send(new_gen);
            let _ = self.events.send(HubSyncEngineEvent::Status(status.clone()));
            self.wake_loop.notify_one();
        }
        Ok(status)
    }

    /// 获取当前同步状态快照（含 `online`、`readonly`、`unauthorized`、`last_seq` 与缓存统计）。
    pub fn status(&self) -> HubSyncStatus {
        self.state.lock().expect("sync engine lock").status_snapshot()
    }

    /// 列出本地已同步的轻量目录条目（不含 `body`，离线可用；撤权后为空）。
    pub fn list_catalog(&self, kind: Option<SyncKind>) -> Vec<SyncItemHeader> {
        let state = self.state.lock().expect("sync engine lock");
        if state.unauthorized {
            return Vec::new();
        }
        let mut list: Vec<SyncItemHeader> = state
            .catalog
            .values()
            .filter(|h| !h.deleted && kind.as_ref().is_none_or(|k| &h.kind == k))
            .cloned()
            .collect();
        list.sort_by(|a, b| a.seq.cmp(&b.seq).then_with(|| a.id.cmp(&b.id)));
        list
    }

    /// 读取本地目录中单条记录的当前头信息（包含已软删除的墓碑，用于显式重新注册时携带准确 `base_rev`；撤权后返回 `None`）。
    pub fn catalog_header(&self, kind: SyncKind, id: &str) -> Option<SyncItemHeader> {
        let state = self.state.lock().expect("sync engine lock");
        if state.unauthorized {
            return None;
        }
        state.catalog.get(&ItemKey::new(kind, id)).cloned()
    }

    /// 执行一次增量追平（按 `last_seq` 循环拉取直至 `has_more == false`）。
    ///
    /// - 单机未配置 Hub 时静默返回 `configured = false` 状态，不报错；
    /// - 收到网络响应后严格校验会话代次与身份指纹，若期间发生切域/退网则丢弃旧响应。
    pub async fn sync_once(&self) -> Result<HubSyncStatus, HubSyncClientError> {
        let membership = MeshMembership::load(&self.data_dir)?;
        let next_session = membership.as_ref().map(SessionIdentity::from_membership);

        let (changed, expected_gen, start_seq, status_if_none) = {
            let mut state = self.state.lock().expect("sync engine lock");
            let changed = state.reconcile_session(next_session.clone());
            let gen = state.generation;
            let start_seq = state.last_seq;
            let snap = if next_session.is_none() {
                Some(state.status_snapshot())
            } else {
                None
            };
            (changed, gen, start_seq, snap)
        };
        if changed {
            let _ = self.generation_tx.send(expected_gen);
        }

        let Some(membership) = membership else {
            let status = status_if_none.unwrap_or_else(|| self.status());
            let _ = self.events.send(HubSyncEngineEvent::Status(status.clone()));
            return Ok(status);
        };
        let expected_session = next_session.expect("membership exists");

        let client = HubClient::new(&membership.hub_url)?;
        let mut cursor = start_seq;
        let is_full_snapshot = start_seq == 0;
        let mut snapshot_items: Vec<SyncItemHeader> = Vec::new();
        let mut delta_items: Vec<SyncItemHeader> = Vec::new();
        let final_latest_seq: u64;

        loop {
            let page = match client
                .sync_changes(&membership.device_credential, cursor, None, None)
                .await
            {
                Ok(resp) => resp,
                Err(MeshError::Unauthorized(msg)) => {
                    self.mark_unauthorized(expected_gen, &expected_session, msg.clone());
                    return Err(HubSyncClientError::Unauthorized(msg));
                }
                Err(err) => {
                    self.mark_offline(expected_gen, &expected_session, err.to_string());
                    return Err(HubSyncClientError::Mesh(err));
                }
            };

            let last_page_seq = page.items.last().map(|h| h.seq);
            let latest_seq = page.latest_seq;
            if is_full_snapshot {
                snapshot_items.extend(page.items);
            } else {
                delta_items.extend(page.items);
            }

            if !page.has_more {
                final_latest_seq = latest_seq;
                break;
            }
            match last_page_seq {
                Some(next_cursor) if next_cursor > cursor => cursor = next_cursor,
                _ => {
                    final_latest_seq = latest_seq;
                    break;
                }
            }
        }

        let committed = {
            let mut state = self.state.lock().expect("sync engine lock");
            // 提交前严格校验会话代次与完整身份指纹，切域/换身份/退网的在途响应直接丢弃。
            if !state.matches(expected_gen, &expected_session) {
                return Err(HubSyncClientError::SessionChanged);
            }
            if is_full_snapshot {
                // 全量快照单调合入（R06）：若本地已有更新版本（如刚提交的写回执或更高墓碑），绝不回滚。
                let mut seen_keys = std::collections::HashSet::with_capacity(snapshot_items.len());
                for header in snapshot_items {
                    seen_keys.insert(ItemKey::new(header.kind.clone(), header.id.clone()));
                    state.apply_header(header);
                }
                let stale_keys: Vec<ItemKey> = state
                    .catalog
                    .iter()
                    .filter(|(k, v)| !v.deleted && !seen_keys.contains(*k) && v.seq <= final_latest_seq)
                    .map(|(k, _)| k.clone())
                    .collect();
                for key in stale_keys {
                    state.body_cache.invalidate(key.kind.clone(), &key.id);
                    state.catalog.remove(&key);
                }
            } else {
                for header in delta_items {
                    state.apply_header(header);
                }
            }
            state.last_seq = state.last_seq.max(final_latest_seq);
            state.online = true;
            state.unauthorized = false;
            state.last_error = None;
            state.persist_catalog()?;
            (state.status_snapshot(), state.active_catalog_count())
        };

        let (status, count) = committed;
        let _ = self.events.send(HubSyncEngineEvent::CatalogSynced {
            latest_seq: status.last_seq,
            count,
        });
        let _ = self.events.send(HubSyncEngineEvent::Status(status.clone()));
        Ok(status)
    }

    /// 按需读取单条资源完整正文（携带本地缓存 `revision` 触发 `304 Not Modified`；
    /// 真正断网时回退本地缓存，鉴权失效/撤权时直接拒绝且绝不回显旧缓存）。
    pub async fn get_item(
        &self,
        kind: SyncKind,
        id: &str,
    ) -> Result<HubSyncReadResult, HubSyncClientError> {
        let membership = MeshMembership::load(&self.data_dir)?;
        let next_session = membership.as_ref().map(SessionIdentity::from_membership);

        let (changed, expected_gen, initial_cached_rev, pre_catalog_rev, is_unauthorized) = {
            let mut state = self.state.lock().expect("sync engine lock");
            let changed = state.reconcile_session(next_session.clone());
            let key = ItemKey::new(kind.clone(), id.to_owned());
            (
                changed,
                state.generation,
                state.body_cache.peek_revision(kind.clone(), id),
                state.catalog.get(&key).map(|h| h.revision),
                state.unauthorized,
            )
        };
        if changed {
            let _ = self.generation_tx.send(expected_gen);
        }

        let Some(membership) = membership else {
            return Err(HubSyncClientError::NotConfigured);
        };
        if is_unauthorized {
            return Err(HubSyncClientError::Unauthorized(
                "设备凭据已失效或已被吊销".into(),
            ));
        }
        let expected_session = next_session.expect("membership exists");

        let client = HubClient::new(&membership.hub_url)?;
        // R16：有界至多 1 次降级重拉（304 期间本地缓存被逐出，或迟到旧正文落后于目录最新版本）。
        let mut if_none_match = initial_cached_rev;
        for attempt in 0..2u8 {
            match client
                .get_item(&membership.device_credential, kind.clone(), id, if_none_match)
                .await
            {
                Ok(GetItemOutcome::NotModified) => {
                    let cached = {
                        let mut state = self.state.lock().expect("sync engine lock");
                        if !state.matches(expected_gen, &expected_session) {
                            return Err(HubSyncClientError::SessionChanged);
                        }
                        state.online = true;
                        state.unauthorized = false;
                        state.last_error = None;
                        state.body_cache.get(kind.clone(), id)
                    };
                    if cached.is_none() && attempt == 0 {
                        // 304 返回期间本地缓存被 LRU 淘汰或 SSE 失效：降级执行 1 次完整拉取，避免误返“不存在”。
                        if_none_match = None;
                        continue;
                    }
                    return Ok(HubSyncReadResult {
                        item: cached,
                        from_cache: true,
                        not_modified: true,
                    });
                }
                Ok(GetItemOutcome::Item(item)) => {
                    let should_refetch = {
                        let mut state = self.state.lock().expect("sync engine lock");
                        if !state.matches(expected_gen, &expected_session) {
                            return Err(HubSyncClientError::SessionChanged);
                        }
                        state.online = true;
                        state.unauthorized = false;
                        state.last_error = None;
                        let key = ItemKey::new(item.kind.clone(), item.id.clone());
                        if let Some(existing) = state.catalog.get(&key).cloned() {
                            if existing.revision > item.revision {
                                // R16：收到迟到旧正文（如 V2 晚于 V3 通知或删除 V4 到达），绝不倒退给调用方。
                                if existing.deleted {
                                    return Ok(HubSyncReadResult {
                                        item: None,
                                        from_cache: false,
                                        not_modified: false,
                                    });
                                }
                                if let Some(newer_cached) =
                                    state.body_cache.get(item.kind.clone(), &item.id)
                                {
                                    if newer_cached.revision >= existing.revision {
                                        return Ok(HubSyncReadResult {
                                            item: Some(newer_cached),
                                            from_cache: true,
                                            not_modified: false,
                                        });
                                    }
                                }
                                true
                            } else {
                                let header = SyncItemHeader {
                                    kind: item.kind.clone(),
                                    id: item.id.clone(),
                                    revision: item.revision,
                                    seq: item.seq,
                                    meta: item.meta.clone(),
                                    updated_at: item.updated_at,
                                    updated_by: item.updated_by.clone(),
                                    deleted: item.deleted,
                                };
                                if state.apply_header(header) && !item.deleted {
                                    state.body_cache.put(item.clone());
                                } else if !item.deleted
                                    && state
                                        .catalog
                                        .get(&key)
                                        .is_some_and(|h| !h.deleted && h.revision == item.revision)
                                {
                                    state.body_cache.put(item.clone());
                                }
                                false
                            }
                        } else {
                            let header = SyncItemHeader {
                                kind: item.kind.clone(),
                                id: item.id.clone(),
                                revision: item.revision,
                                seq: item.seq,
                                meta: item.meta.clone(),
                                updated_at: item.updated_at,
                                updated_by: item.updated_by.clone(),
                                deleted: item.deleted,
                            };
                            if state.apply_header(header) && !item.deleted {
                                state.body_cache.put(item.clone());
                            }
                            false
                        }
                    };
                    if should_refetch && attempt == 0 {
                        if_none_match = None;
                        continue;
                    }
                    if should_refetch {
                        return Ok(HubSyncReadResult {
                            item: None,
                            from_cache: false,
                            not_modified: false,
                        });
                    }
                    return Ok(HubSyncReadResult {
                        item: Some(item),
                        from_cache: false,
                        not_modified: false,
                    });
                }
                Ok(GetItemOutcome::NotFound) => {
                    let mut state = self.state.lock().expect("sync engine lock");
                    if !state.matches(expected_gen, &expected_session) {
                        return Err(HubSyncClientError::SessionChanged);
                    }
                    state.online = true;
                    state.unauthorized = false;
                    state.last_error = None;
                    let key = ItemKey::new(kind.clone(), id.to_owned());
                    let newer_created = state
                        .catalog
                        .get(&key)
                        .is_some_and(|h| h.revision > pre_catalog_rev.unwrap_or(0));
                    if !newer_created {
                        // 仅当未发生更新版本的新建时才移除记录，防止迟到 404 抹掉新建成功条目（R16）。
                        state.catalog.remove(&key);
                        state.body_cache.invalidate(kind.clone(), id);
                    }
                    return Ok(HubSyncReadResult {
                        item: None,
                        from_cache: false,
                        not_modified: false,
                    });
                }
                Err(MeshError::Unauthorized(msg)) => {
                    self.mark_unauthorized(expected_gen, &expected_session, msg.clone());
                    return Err(HubSyncClientError::Unauthorized(msg));
                }
                Err(err) => {
                    self.mark_offline(expected_gen, &expected_session, err.to_string());
                    let cached = {
                        let mut state = self.state.lock().expect("sync engine lock");
                        if !state.matches(expected_gen, &expected_session) || state.unauthorized {
                            return Err(HubSyncClientError::SessionChanged);
                        }
                        state.body_cache.get(kind, id)
                    };
                    if let Some(item) = cached {
                        return Ok(HubSyncReadResult {
                            item: Some(item),
                            from_cache: true,
                            not_modified: false,
                        });
                    }
                    return Err(HubSyncClientError::OfflineCacheMiss);
                }
            }
        }
        Ok(HubSyncReadResult {
            item: None,
            from_cache: false,
            not_modified: false,
        })
    }

    /// 乐观锁直写 Hub；离线、未配置或撤权时直接拒绝，绝不做离线写队列。
    pub async fn put_item(
        &self,
        kind: SyncKind,
        id: &str,
        base_rev: u64,
        meta: Value,
        body: Value,
    ) -> Result<HubSyncWriteResult, HubSyncClientError> {
        let (membership, expected_gen, expected_session) = self.require_online_session()?;
        let client = HubClient::new(&membership.hub_url)?;

        match client
            .put_item(
                &membership.device_credential,
                kind,
                id,
                base_rev,
                meta,
                body.clone(),
            )
            .await
        {
            Ok(WriteItemOutcome::Applied(header)) => {
                let item = SyncItem {
                    kind: header.kind.clone(),
                    id: header.id.clone(),
                    revision: header.revision,
                    seq: header.seq,
                    meta: header.meta.clone(),
                    body,
                    updated_at: header.updated_at,
                    updated_by: header.updated_by.clone(),
                    deleted: header.deleted,
                };
                {
                    let mut state = self.state.lock().expect("sync engine lock");
                    if !state.matches(expected_gen, &expected_session) {
                        return Err(HubSyncClientError::SessionChanged);
                    }
                    if state.apply_header(header.clone()) {
                        state.body_cache.put(item);
                    }
                    if header.seq == state.last_seq.saturating_add(1) {
                        state.last_seq = header.seq;
                    }
                    let _ = state.persist_catalog();
                }
                let _ = self.events.send(HubSyncEngineEvent::Change(header.clone()));
                Ok(HubSyncWriteResult::Applied { header })
            }
            Ok(WriteItemOutcome::Conflict(conflict)) => {
                Ok(HubSyncWriteResult::Conflict { conflict })
            }
            Err(MeshError::Unauthorized(msg)) => {
                self.mark_unauthorized(expected_gen, &expected_session, msg.clone());
                Err(HubSyncClientError::Unauthorized(msg))
            }
            Err(err) => {
                self.mark_offline(expected_gen, &expected_session, err.to_string());
                Err(HubSyncClientError::OfflineReadOnly)
            }
        }
    }

    /// 乐观锁软删除 Hub 条目；离线、未配置或撤权时直接拒绝。
    pub async fn delete_item(
        &self,
        kind: SyncKind,
        id: &str,
        base_rev: u64,
    ) -> Result<HubSyncWriteResult, HubSyncClientError> {
        let (membership, expected_gen, expected_session) = self.require_online_session()?;
        let client = HubClient::new(&membership.hub_url)?;

        match client
            .delete_item(&membership.device_credential, kind, id, base_rev)
            .await
        {
            Ok(WriteItemOutcome::Applied(header)) => {
                {
                    let mut state = self.state.lock().expect("sync engine lock");
                    if !state.matches(expected_gen, &expected_session) {
                        return Err(HubSyncClientError::SessionChanged);
                    }
                    state.apply_header(header.clone());
                    if header.seq == state.last_seq.saturating_add(1) {
                        state.last_seq = header.seq;
                    }
                    let _ = state.persist_catalog();
                }
                let _ = self.events.send(HubSyncEngineEvent::Change(header.clone()));
                Ok(HubSyncWriteResult::Applied { header })
            }
            Ok(WriteItemOutcome::Conflict(conflict)) => {
                Ok(HubSyncWriteResult::Conflict { conflict })
            }
            Err(MeshError::Unauthorized(msg)) => {
                self.mark_unauthorized(expected_gen, &expected_session, msg.clone());
                Err(HubSyncClientError::Unauthorized(msg))
            }
            Err(err) => {
                self.mark_offline(expected_gen, &expected_session, err.to_string());
                Err(HubSyncClientError::OfflineReadOnly)
            }
        }
    }

    /// 启动后台自动追平与 SSE 实时推送订阅循环（切域立即取消旧流、断线指数退避重连、撤权停止刷缓存）。
    pub fn spawn_background_loop(&self) -> HubSyncLoopHandle {
        let engine = self.clone();
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let mut gen_rx = self.generation_tx.subscribe();

        let task = tokio::spawn(async move {
            let mut backoff = RECONNECT_MIN_DELAY;
            loop {
                if *shutdown_rx.borrow() {
                    break;
                }

                // 每次循环入口先核对磁盘身份，保证切域/换身份/退网立即生效。
                let _ = engine.reload_membership();

                let membership = match MeshMembership::load(&engine.data_dir) {
                    Ok(Some(m)) => m,
                    Ok(None) => {
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = gen_rx.changed() => continue,
                            _ = engine.wake_loop.notified() => continue,
                            _ = tokio::time::sleep(UNCONFIGURED_POLL_INTERVAL) => continue,
                        }
                    }
                    Err(err) => {
                        let (cur_gen, cur_sess) = {
                            let s = engine.state.lock().expect("sync engine lock");
                            (s.generation, s.session.clone())
                        };
                        if let Some(sess) = cur_sess {
                            engine.mark_offline(cur_gen, &sess, err.to_string());
                        }
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = gen_rx.changed() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = engine.wake_loop.notified() => continue,
                            _ = tokio::time::sleep(backoff) => {
                                backoff = (backoff * 2).min(RECONNECT_MAX_DELAY);
                                continue;
                            }
                        }
                    }
                };

                let expected_session = SessionIdentity::from_membership(&membership);
                let expected_gen = engine.generation();

                let client = match HubClient::new(&membership.hub_url) {
                    Ok(c) => c,
                    Err(err) => {
                        engine.mark_offline(expected_gen, &expected_session, err.to_string());
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = gen_rx.changed() => continue,
                            _ = tokio::time::sleep(backoff) => {
                                backoff = (backoff * 2).min(RECONNECT_MAX_DELAY);
                                continue;
                            }
                        }
                    }
                };

                // R05：先建立 SSE 订阅，再按游标补差，消除“追平完成到订阅建立之间”的空窗漏事件。
                let mut stream = match client
                    .subscribe_sync_events(&membership.device_credential)
                    .await
                {
                    Ok(s) => {
                        backoff = RECONNECT_MIN_DELAY;
                        s
                    }
                    Err(MeshError::Unauthorized(msg)) => {
                        engine.mark_unauthorized(expected_gen, &expected_session, msg);
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = gen_rx.changed() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = engine.wake_loop.notified() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = tokio::time::sleep(UNCONFIGURED_POLL_INTERVAL) => continue,
                        }
                    }
                    Err(err) => {
                        engine.mark_offline(expected_gen, &expected_session, err.to_string());
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = gen_rx.changed() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = engine.wake_loop.notified() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = tokio::time::sleep(backoff) => {
                                backoff = (backoff * 2).min(RECONNECT_MAX_DELAY);
                                continue;
                            }
                        }
                    }
                };

                // 订阅建立后再执行一次增量补齐（与 R06 单调版本去重配合，确保零漏事件）。
                match engine.sync_once().await {
                    Ok(_) => {}
                    Err(HubSyncClientError::Unauthorized(_)) => {
                        drop(stream);
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = gen_rx.changed() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = engine.wake_loop.notified() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = tokio::time::sleep(UNCONFIGURED_POLL_INTERVAL) => continue,
                        }
                    }
                    Err(_) => {
                        drop(stream);
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = gen_rx.changed() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = engine.wake_loop.notified() => {
                                backoff = RECONNECT_MIN_DELAY;
                                continue;
                            }
                            _ = tokio::time::sleep(backoff) => {
                                backoff = (backoff * 2).min(RECONNECT_MAX_DELAY);
                                continue;
                            }
                        }
                    }
                }

                // 补差期间若已切域，立即丢弃旧流。
                if engine.generation() != expected_gen {
                    drop(stream);
                    backoff = RECONNECT_MIN_DELAY;
                    continue;
                }

                loop {
                    tokio::select! {
                        _ = shutdown_rx.changed() => {
                            if *shutdown_rx.borrow() {
                                return;
                            }
                        }
                        _ = gen_rx.changed() => {
                            // 会话代次变更（退网/切换 Hub/同 URL 换身份）：立即丢弃旧 SSE 流！
                            break;
                        }
                        _ = engine.wake_loop.notified() => {
                            let _ = engine.reload_membership();
                            if engine.generation() != expected_gen {
                                break;
                            }
                            let _ = engine.sync_once().await;
                        }
                        next_ev = stream.next() => {
                            match next_ev {
                                Ok(Some(SyncStreamEvent::Change(header))) => {
                                    engine.handle_pushed_change(expected_gen, &expected_session, header);
                                }
                                Ok(Some(SyncStreamEvent::Lagged { .. })) => {
                                    let _ = engine.sync_once().await;
                                }
                                Ok(None) => {
                                    // 流被服务端主动关闭（可能是撤权踢断或服务端重启）：
                                    // 立刻探测一次 sync_once 以准确区分 401 撤权与普通断网。
                                    if matches!(
                                        engine.sync_once().await,
                                        Err(HubSyncClientError::Unauthorized(_))
                                    ) {
                                        break;
                                    }
                                    engine.mark_offline(
                                        expected_gen,
                                        &expected_session,
                                        "Hub 推送流已关闭".into(),
                                    );
                                    break;
                                }
                                Err(err) => {
                                    engine.mark_offline(
                                        expected_gen,
                                        &expected_session,
                                        err.to_string(),
                                    );
                                    break;
                                }
                            }
                        }
                    }
                }

                // 若因切域退出内层循环，立即进入下一轮重连（零退避）。
                if engine.generation() != expected_gen {
                    backoff = RECONNECT_MIN_DELAY;
                    continue;
                }

                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    _ = gen_rx.changed() => {
                        backoff = RECONNECT_MIN_DELAY;
                    }
                    _ = engine.wake_loop.notified() => {
                        backoff = RECONNECT_MIN_DELAY;
                    }
                    _ = tokio::time::sleep(backoff) => {
                        backoff = (backoff * 2).min(RECONNECT_MAX_DELAY);
                    }
                }
            }
        });

        HubSyncLoopHandle { shutdown_tx, task }
    }

    fn require_online_session(
        &self,
    ) -> Result<(MeshMembership, u64, SessionIdentity), HubSyncClientError> {
        let membership = MeshMembership::load(&self.data_dir)?;
        let next_session = membership.as_ref().map(SessionIdentity::from_membership);

        let (changed, gen, online, unauthorized) = {
            let mut state = self.state.lock().expect("sync engine lock");
            let changed = state.reconcile_session(next_session.clone());
            (changed, state.generation, state.online, state.unauthorized)
        };
        if changed {
            let _ = self.generation_tx.send(gen);
        }

        let Some(membership) = membership else {
            return Err(HubSyncClientError::NotConfigured);
        };
        if unauthorized {
            return Err(HubSyncClientError::Unauthorized(
                "设备凭据已失效或已被吊销".into(),
            ));
        }
        if !online {
            return Err(HubSyncClientError::OfflineReadOnly);
        }
        Ok((membership, gen, next_session.expect("membership exists")))
    }

    fn handle_pushed_change(
        &self,
        expected_gen: u64,
        expected_session: &SessionIdentity,
        header: SyncItemHeader,
    ) {
        let seq = header.seq;
        let (applied, need_catchup) = {
            let mut state = self.state.lock().expect("sync engine lock");
            if !state.matches(expected_gen, expected_session) {
                return;
            }
            let gap = seq > state.last_seq.saturating_add(1);
            let applied = state.apply_header(header.clone());
            // 仅在无缺口时推进游标，有缺口时保留旧游标交由 sync_once 补齐中间全部记录。
            if !gap && seq > state.last_seq {
                state.last_seq = seq;
            }
            if applied || (!gap && seq == state.last_seq) {
                let _ = state.persist_catalog();
            }
            (applied, gap)
        };
        if applied {
            let _ = self.events.send(HubSyncEngineEvent::Change(header));
        }
        if need_catchup {
            self.wake_loop.notify_one();
        }
    }

    fn mark_offline(&self, expected_gen: u64, expected_session: &SessionIdentity, reason: String) {
        let status = {
            let mut state = self.state.lock().expect("sync engine lock");
            if !state.matches(expected_gen, expected_session) {
                return;
            }
            state.online = false;
            state.last_error = Some(reason);
            state.status_snapshot()
        };
        let _ = self.events.send(HubSyncEngineEvent::Status(status));
    }

    fn mark_unauthorized(
        &self,
        expected_gen: u64,
        expected_session: &SessionIdentity,
        reason: String,
    ) {
        let status = {
            let mut state = self.state.lock().expect("sync engine lock");
            if !state.matches(expected_gen, expected_session) {
                return;
            }
            state.online = false;
            state.unauthorized = true;
            state.last_seq = 0;
            state.last_error = Some(reason);
            state.catalog.clear();
            state.body_cache.clear();
            let _ = state.persist_catalog();
            state.status_snapshot()
        };
        let _ = self.events.send(HubSyncEngineEvent::Status(status));
    }
}

fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".hub_sync_write_probe.{}", std::process::id()));
    match OpenOptions::new().write(true).create(true).truncate(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 弹性加载本地纯缓存目录文件（R10）：
/// 遇到损坏 JSON 时隔离备份为 `.corrupt` 并重建空目录，绝不触碰或丢失 `mesh_membership.json`。
fn load_catalog_file_resilient(path: &Path) -> PersistedCatalog {
    if !path.exists() {
        return PersistedCatalog::default();
    }
    let _ = enforce_owner_only_permissions(path);
    match fs::read_to_string(path).and_then(|raw| {
        serde_json::from_str::<PersistedCatalog>(&raw)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))
    }) {
        Ok(parsed) => parsed,
        Err(err) => {
            tracing::warn!("[hub_sync] {HUB_SYNC_CATALOG_FILE} 已损坏，隔离后重建空目录: {err}");
            let corrupt_path = path.with_file_name(format!("{HUB_SYNC_CATALOG_FILE}.corrupt"));
            let _ = fs::rename(path, &corrupt_path);
            PersistedCatalog::default()
        }
    }
}

fn save_catalog_file(path: &Path, catalog: &PersistedCatalog) -> Result<(), MeshError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let payload = serde_json::to_vec(catalog)
        .map_err(|err| MeshError::Hub(format!("序列化 {HUB_SYNC_CATALOG_FILE} 失败: {err}")))?;

    let tmp_path = path.with_file_name(format!(
        ".{HUB_SYNC_CATALOG_FILE}.tmp.{}",
        std::process::id()
    ));
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;
    file.write_all(&payload)?;
    file.sync_all()?;
    enforce_owner_only_permissions(&tmp_path)?;
    fs::rename(&tmp_path, path)?;
    enforce_owner_only_permissions(path)?;
    Ok(())
}

fn enforce_owner_only_permissions(path: &Path) -> Result<(), MeshError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn sample_item(id: &str, rev: u64, body_size: usize) -> SyncItem {
        SyncItem {
            kind: SyncKind::Knowledge,
            id: id.to_owned(),
            revision: rev,
            seq: rev,
            meta: json!({"title": id}),
            body: json!({"text": "x".repeat(body_size)}),
            updated_at: 1_700_000_000_000,
            updated_by: "node-a".into(),
            deleted: false,
        }
    }

    #[test]
    fn bounded_lru_evicts_by_entry_count_and_byte_limit() {
        let mut lru = BoundedBodyLru::new(HubSyncCacheConfig {
            max_entries: 2,
            max_bytes: 1024 * 1024,
        });
        lru.put(sample_item("a", 1, 16));
        lru.put(sample_item("b", 1, 16));
        assert!(lru.get(SyncKind::Knowledge, "a").is_some());
        lru.put(sample_item("c", 1, 16));

        assert_eq!(lru.len(), 2);
        assert_eq!(lru.peek_revision(SyncKind::Knowledge, "a"), Some(1));
        assert_eq!(lru.peek_revision(SyncKind::Knowledge, "b"), None);
        assert_eq!(lru.peek_revision(SyncKind::Knowledge, "c"), Some(1));

        let mut byte_lru = BoundedBodyLru::new(HubSyncCacheConfig {
            max_entries: 100,
            max_bytes: 500,
        });
        byte_lru.put(sample_item("k1", 1, 150));
        byte_lru.put(sample_item("k2", 1, 150));
        assert!(byte_lru.total_bytes() <= 500);
        byte_lru.put(sample_item("k3", 1, 150));
        assert!(byte_lru.total_bytes() <= 500);
        assert_eq!(byte_lru.peek_revision(SyncKind::Knowledge, "k1"), None);
        assert_eq!(byte_lru.peek_revision(SyncKind::Knowledge, "k3"), Some(1));
    }

    #[tokio::test]
    async fn unconfigured_engine_stays_silent_readonly_without_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let engine = HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).expect("open");

        let status = engine.sync_once().await.expect("silent unconfigured sync");
        assert!(!status.configured);
        assert!(!status.online);
        assert!(status.readonly);
        assert!(!status.unauthorized);
        assert!(engine.list_catalog(None).is_empty());

        let write_err = engine
            .put_item(SyncKind::Task, "t1", 0, json!({}), json!({}))
            .await
            .unwrap_err();
        assert_eq!(write_err.code(), "not_configured");
    }

    #[test]
    fn session_generation_isolates_same_url_identity_switch_and_drops_stale_push() {
        let dir = tempfile::tempdir().expect("tempdir");
        let m1 = MeshMembership {
            hub_url: "http://127.0.0.1:7443".into(),
            relay_url: "http://127.0.0.1:3340".into(),
            device_credential: "bhc_cred_identity_1".into(),
            node_id: "node-1".into(),
            device_name: "dev-1".into(),
            hub_node_id: None,
        };
        m1.save(dir.path()).expect("save m1");

        let engine = HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).expect("open");
        let gen1 = engine.generation();
        let sess1 = SessionIdentity::from_membership(&m1);

        // 模拟 identity 1 收到一条推送。
        engine.handle_pushed_change(
            gen1,
            &sess1,
            SyncItemHeader {
                kind: SyncKind::Task,
                id: "shared-id".into(),
                revision: 1,
                seq: 1,
                meta: json!({"title": "from-identity-1"}),
                updated_at: 1000,
                updated_by: "node-1".into(),
                deleted: false,
            },
        );
        assert_eq!(engine.list_catalog(Some(SyncKind::Task)).len(), 1);
        assert_eq!(engine.status().last_seq, 1);

        // 同 URL 更换身份（新 node_id / 新凭据）：代次递增、目录与游标立即重置。
        let m2 = MeshMembership {
            hub_url: "http://127.0.0.1:7443".into(),
            relay_url: "http://127.0.0.1:3340".into(),
            device_credential: "bhc_cred_identity_2".into(),
            node_id: "node-2".into(),
            device_name: "dev-2".into(),
            hub_node_id: None,
        };
        m2.save(dir.path()).expect("save m2");
        let status = engine.reload_membership().expect("reload m2");
        assert_ne!(engine.generation(), gen1);
        assert_eq!(status.last_seq, 0);
        assert!(engine.list_catalog(None).is_empty());

        // 注入迟到的 identity 1 SSE 推送：因 generation 不匹配必须被彻底丢弃！
        engine.handle_pushed_change(
            gen1,
            &sess1,
            SyncItemHeader {
                kind: SyncKind::Task,
                id: "shared-id".into(),
                revision: 2,
                seq: 2,
                meta: json!({"title": "stale-leak-from-1"}),
                updated_at: 2000,
                updated_by: "node-1".into(),
                deleted: false,
            },
        );
        assert!(engine.list_catalog(None).is_empty());
        assert_eq!(engine.status().last_seq, 0);

        // 退网后目录、游标与磁盘持久化文件均清空。
        MeshMembership::remove(dir.path()).expect("remove");
        let left_status = engine.reload_membership().expect("reload after leave");
        assert!(!left_status.configured);
        assert_eq!(left_status.last_seq, 0);
        assert!(engine.list_catalog(None).is_empty());
    }

    #[test]
    fn r06_out_of_order_and_stale_events_never_rollback_or_resurrect_even_after_restart() {
        let dir = tempfile::tempdir().expect("tempdir");
        let m = MeshMembership {
            hub_url: "http://127.0.0.1:7443".into(),
            relay_url: "http://127.0.0.1:3340".into(),
            device_credential: "bhc_r06".into(),
            node_id: "node-a".into(),
            device_name: "dev-a".into(),
            hub_node_id: None,
        };
        m.save(dir.path()).expect("save m");
        let sess = SessionIdentity::from_membership(&m);

        let engine = HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).expect("open");
        let gen = engine.generation();

        // 1. 先收到 v3，再收到迟到的 v2 -> 绝不回滚到 v2。
        engine.handle_pushed_change(
            gen,
            &sess,
            SyncItemHeader {
                kind: SyncKind::Task,
                id: "t1".into(),
                revision: 3,
                seq: 3,
                meta: json!({"title": "v3"}),
                updated_at: 3000,
                updated_by: "node-a".into(),
                deleted: false,
            },
        );
        engine.handle_pushed_change(
            gen,
            &sess,
            SyncItemHeader {
                kind: SyncKind::Task,
                id: "t1".into(),
                revision: 2,
                seq: 2,
                meta: json!({"title": "v2-stale"}),
                updated_at: 2000,
                updated_by: "node-a".into(),
                deleted: false,
            },
        );
        let items = engine.list_catalog(Some(SyncKind::Task));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].revision, 3);
        assert_eq!(items[0].meta["title"], json!("v3"));

        // 2. 收到删除 v4，再收到迟到的更新 v3 与重复 v4 -> 绝不复活！
        engine.handle_pushed_change(
            gen,
            &sess,
            SyncItemHeader {
                kind: SyncKind::Task,
                id: "t1".into(),
                revision: 4,
                seq: 4,
                meta: json!({"title": "v3"}),
                updated_at: 4000,
                updated_by: "node-a".into(),
                deleted: true,
            },
        );
        assert!(engine.list_catalog(Some(SyncKind::Task)).is_empty());

        engine.handle_pushed_change(
            gen,
            &sess,
            SyncItemHeader {
                kind: SyncKind::Task,
                id: "t1".into(),
                revision: 3,
                seq: 3,
                meta: json!({"title": "resurrect-attempt"}),
                updated_at: 3000,
                updated_by: "node-a".into(),
                deleted: false,
            },
        );
        assert!(engine.list_catalog(Some(SyncKind::Task)).is_empty());

        // 3. 重启重新打开引擎：墓碑版本依据已持久化，迟到 v3 仍不能复活！
        drop(engine);
        let reopened = HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).expect("reopen");
        let gen2 = reopened.generation();
        assert!(reopened.list_catalog(Some(SyncKind::Task)).is_empty());
        reopened.handle_pushed_change(
            gen2,
            &sess,
            SyncItemHeader {
                kind: SyncKind::Task,
                id: "t1".into(),
                revision: 3,
                seq: 3,
                meta: json!({"title": "resurrect-after-restart"}),
                updated_at: 3000,
                updated_by: "node-a".into(),
                deleted: false,
            },
        );
        assert!(reopened.list_catalog(Some(SyncKind::Task)).is_empty());
    }

    #[test]
    fn r10_corrupt_catalog_is_isolated_without_losing_membership_and_readonly_dir_uses_memory_mode() {
        let dir = tempfile::tempdir().expect("tempdir");
        let m = MeshMembership {
            hub_url: "http://127.0.0.1:7443".into(),
            relay_url: "http://127.0.0.1:3340".into(),
            device_credential: "bhc_r10_keep".into(),
            node_id: "node-r10".into(),
            device_name: "dev-r10".into(),
            hub_node_id: None,
        };
        m.save(dir.path()).expect("save membership");

        // 1. 写入损坏的纯缓存目录文件：必须自动隔离重建，且绝不丢失有效 mesh_membership.json。
        fs::write(dir.path().join(HUB_SYNC_CATALOG_FILE), "{corrupted json!!!").expect("write bad");
        let engine = HubSyncEngine::open_resilient(dir.path(), HubSyncCacheConfig::default());
        assert!(!engine.is_memory_only());
        assert!(engine.status().configured);
        assert_eq!(engine.status().node_id.as_deref(), Some("node-r10"));
        assert!(dir
            .path()
            .join(format!("{HUB_SYNC_CATALOG_FILE}.corrupt"))
            .exists());
        assert_eq!(
            MeshMembership::load(dir.path()).expect("load membership"),
            Some(m)
        );

        // 2. 不可写数据目录：自动降级纯内存模式，不 panic，也不写入共享 /tmp。
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let ro_dir = tempfile::tempdir().expect("ro dir");
            fs::set_permissions(ro_dir.path(), fs::Permissions::from_mode(0o555)).expect("chmod ro");
            let ro_engine = HubSyncEngine::open_resilient(ro_dir.path(), HubSyncCacheConfig::default());
            assert!(ro_engine.is_memory_only());
            assert!(!ro_engine.status().configured);
            // 恢复权限以便 tempdir 正常清理。
            let _ = fs::set_permissions(ro_dir.path(), fs::Permissions::from_mode(0o755));
        }
    }
}
