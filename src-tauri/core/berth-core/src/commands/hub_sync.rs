//! Hub 轻量同步核心命令桥：将 `berth_mesh::HubSyncEngine` 暴露给桌面 IPC 与远程访问。
//!
//! 所有命令均经 `berth-core` 核心路由表派发：
//! - `hub_sync_status`：查询同步状态（`configured` / `online` / `readonly` / `lastSeq` / 缓存统计）；
//! - `hub_sync_list`：列出本地已同步的轻量目录（不含正文，离线可用）；
//! - `hub_sync_get_item`：按需读取单条完整资源（知识与待办正文优先命中本地版本缓存）；
//! - `hub_sync_put_item` / `hub_sync_delete_item`：乐观锁直写 Hub，透传 `Conflict`，离线返回只读错误；
//! - `hub_sync_refresh`：立即重读入网凭据并执行一次增量追平。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::Argon2;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use berth_mesh::protocol::{SyncItemHeader, SyncKind};
use berth_mesh::{
    HubSyncClientError, HubSyncEngine, HubSyncEngineEvent,
    HubSyncReadResult, HubSyncStatus, HubSyncWriteResult, MeshMembership,
};
use berth_project_core::local_import::{import_local_light_assets, LocalImportReport};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::commands::model_provider::{create_model_provider_core, update_model_provider_core};
use crate::db::service::model_provider_service;
use crate::db::AppDatabase;
use crate::event_bridge::{emit_event, EventEmitter};

/// 单条轻量变更事件名（payload: [`SyncItemHeader`]，绝不含 `body`）。
pub const EVENT_HUB_SYNC_CHANGE: &str = "hub-sync://change";

/// 增量追平或快照同步完成事件名（payload: `{ latestSeq, count }`）。
pub const EVENT_HUB_SYNC_CATALOG_SYNCED: &str = "hub-sync://catalog-synced";

/// 同步连接状态变化事件名（payload: [`HubSyncStatus`]）。
pub const EVENT_HUB_SYNC_STATUS: &str = "hub-sync://status";

/// 本机显式勾选共享到 Hub 的目录 ID 白名单文件名（位于 `data_dir` 下）。
const HUB_SHARED_FOLDERS_FILE: &str = "hub_shared_folders.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SharedFoldersConfig {
    #[serde(default)]
    folder_ids: Vec<i32>,
}

/// 读取本机显式勾选共享到 Hub 的 `folder_id` 集合；文件不存在或损坏时安全回退为空集。
pub fn load_shared_folder_ids(data_dir: &Path) -> BTreeSet<i32> {
    let path = data_dir.join(HUB_SHARED_FOLDERS_FILE);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return BTreeSet::new();
    };
    let Ok(parsed) = serde_json::from_str::<SharedFoldersConfig>(&raw) else {
        return BTreeSet::new();
    };
    parsed.folder_ids.into_iter().filter(|id| *id > 0).collect()
}

/// 原子持久化本机显式勾选共享到 Hub 的 `folder_id` 集合。
pub fn save_shared_folder_ids(data_dir: &Path, ids: &BTreeSet<i32>) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|err| format!("创建数据目录失败: {err}"))?;
    let target = data_dir.join(HUB_SHARED_FOLDERS_FILE);
    let tmp = data_dir.join(format!("{HUB_SHARED_FOLDERS_FILE}.tmp"));
    let cfg = SharedFoldersConfig {
        folder_ids: ids.iter().copied().filter(|id| *id > 0).collect(),
    };
    let bytes = serde_json::to_vec_pretty(&cfg).map_err(|err| format!("序列化共享项目列表失败: {err}"))?;
    std::fs::write(&tmp, bytes).map_err(|err| format!("写入共享项目临时文件失败: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &target).map_err(|err| format!("替换共享项目配置文件失败: {err}"))?;
    Ok(())
}

/// 返回给前端的结构化错误载荷（含机器可读 `code` 与可读 `message`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSyncCommandError {
    pub code: &'static str,
    pub message: String,
}

impl From<HubSyncClientError> for HubSyncCommandError {
    fn from(err: HubSyncClientError) -> Self {
        Self {
            code: err.code(),
            message: err.to_string(),
        }
    }
}

/// 启动后台 Hub 同步循环并将轻量事件桥接到 [`EventEmitter`]；
/// 目录追平或重连上线时自动在后台对齐本机项目到 Hub 地址簿。
///
/// 未加入 Hub 的单机实例会静默保持未配置态，不产生错误或网络请求。
pub fn start_background_bridge(
    conn: sea_orm::DatabaseConnection,
    data_dir: PathBuf,
    engine: Arc<HubSyncEngine>,
    emitter: EventEmitter,
) {
    let mut rx = engine.subscribe();
    crate::rt::spawn(async move {
        // 在 Tokio runtime 上下文内启动后台同步循环，并随进程生命周期常驻持有句柄。
        let _keep_loop_alive = engine.spawn_background_loop();
        let mut was_online = engine.status().online;
        loop {
            match rx.recv().await {
                Ok(HubSyncEngineEvent::Change(header)) => {
                    let is_provider = header.kind == SyncKind::Provider;
                    emit_event(&emitter, EVENT_HUB_SYNC_CHANGE, &header);
                    if is_provider {
                        let conn = conn.clone();
                        let data_dir = data_dir.clone();
                        let engine = engine.clone();
                        let emitter = emitter.clone();
                        crate::rt::spawn(async move {
                            if let Err(err) = crate::model_provider::hub_sync::reconcile(
                                &conn, &data_dir, &engine, &emitter,
                            )
                            .await
                            {
                                tracing::debug!("[hub_sync] 服务商变更同步失败: {err}");
                            }
                        });
                    }
                }
                Ok(HubSyncEngineEvent::CatalogSynced { latest_seq, count }) => {
                    emit_event(
                        &emitter,
                        EVENT_HUB_SYNC_CATALOG_SYNCED,
                        json!({ "latestSeq": latest_seq, "count": count }),
                    );
                    spawn_reconcile_task(
                        conn.clone(),
                        data_dir.clone(),
                        engine.clone(),
                        Some(emitter.clone()),
                    );
                }
                Ok(HubSyncEngineEvent::Status(status)) => {
                    let became_online = !was_online && status.configured && status.online;
                    was_online = status.online;
                    emit_event(&emitter, EVENT_HUB_SYNC_STATUS, &status);
                    if became_online {
                        spawn_reconcile_task(
                            conn.clone(),
                            data_dir.clone(),
                            engine.clone(),
                            Some(emitter.clone()),
                        );
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    let status = engine.status();
                    emit_event(
                        &emitter,
                        EVENT_HUB_SYNC_CATALOG_SYNCED,
                        json!({ "latestSeq": status.last_seq, "count": status.catalog_count }),
                    );
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// 异步触发一次本机项目自动对齐到 Hub（不阻塞调用方，离线或未配置时静默跳过）。
pub fn schedule_local_device_projects_reconcile(core: &crate::Core) {
    let status = core.hub_sync.status();
    if !status.configured || !status.online {
        return;
    }
    spawn_reconcile_task(
        core.db.conn.clone(),
        core.data_dir.clone(),
        core.hub_sync.clone(),
        Some(core.emitter.clone()),
    );
}

/// single-flight + dirty 合并门控：
/// 同一时刻最多运行一个任务；运行期间收到新触发仅记录最新待补跑请求（`dirty`），
/// 当前轮结束后自动补跑一轮，避免并发双跑引发乐观锁 409 冲突。
struct SingleFlightGate<T> {
    state: Mutex<SingleFlightState<T>>,
}

struct SingleFlightState<T> {
    running: bool,
    pending: Option<T>,
}

impl<T: Send + 'static> SingleFlightGate<T> {
    fn new() -> Self {
        Self {
            state: Mutex::new(SingleFlightState {
                running: false,
                pending: None,
            }),
        }
    }

    #[cfg(test)]
    fn is_running(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .running
    }

    /// 触发一次执行：若已有任务在跑则合并为 `pending` 立即返回 `false`；
    /// 否则抢占运行权并异步循环消化直到无待补跑请求，返回 `true`。
    fn trigger<F, Fut>(self: &Arc<Self>, req: T, mut run: F) -> bool
    where
        F: FnMut(T) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.running {
                guard.pending = Some(req);
                return false;
            }
            guard.running = true;
        }

        let gate = Arc::clone(self);
        crate::rt::spawn(async move {
            /// 防止单轮执行 panic 或被取消时永久卡死 `running = true`。
            struct RunningGuard<T> {
                gate: Arc<SingleFlightGate<T>>,
                armed: bool,
            }
            impl<T> Drop for RunningGuard<T> {
                fn drop(&mut self) {
                    if self.armed {
                        let mut guard = self
                            .gate
                            .state
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        guard.running = false;
                        guard.pending = None;
                    }
                }
            }

            let mut running_guard = RunningGuard {
                gate: Arc::clone(&gate),
                armed: true,
            };
            let mut current = req;
            loop {
                run(current).await;
                let next = {
                    let mut guard = gate
                        .state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(pending) = guard.pending.take() {
                        Some(pending)
                    } else {
                        guard.running = false;
                        running_guard.armed = false;
                        None
                    }
                };
                match next {
                    Some(pending) => current = pending,
                    None => break,
                }
            }
        });
        true
    }
}

struct ReconcileRequest {
    conn: sea_orm::DatabaseConnection,
    data_dir: PathBuf,
    engine: Arc<HubSyncEngine>,
    emitter: Option<EventEmitter>,
}

static RECONCILE_GATE: LazyLock<Arc<SingleFlightGate<ReconcileRequest>>> =
    LazyLock::new(|| Arc::new(SingleFlightGate::new()));

async fn run_reconcile_once(req: ReconcileRequest) {
    let ReconcileRequest {
        conn,
        data_dir,
        engine,
        emitter,
    } = req;
    if let Err(err) = reconcile_local_device_projects(&conn, &data_dir, &engine).await {
        tracing::debug!("[hub_sync] 本机项目自动对齐跳过或失败: {err}");
    }
    // 专家、提示词、Skills 的权威目录是 BERTH_HOME，不是应用数据目录
    reconcile_local_hub_assets(&crate::platform::paths::berth_home_dir(), &engine).await;
    if let Some(emitter) = emitter {
        if let Err(err) =
            crate::model_provider::hub_sync::reconcile(&conn, &data_dir, &engine, &emitter).await
        {
            tracing::debug!("[hub_sync] 共享模型服务商自动对齐跳过或失败: {err}");
        }
    }
}

fn spawn_reconcile_task(
    conn: sea_orm::DatabaseConnection,
    data_dir: PathBuf,
    engine: Arc<HubSyncEngine>,
    emitter: Option<EventEmitter>,
) {
    let _ = RECONCILE_GATE.trigger(
        ReconcileRequest {
            conn,
            data_dir,
            engine,
            emitter,
        },
        run_reconcile_once,
    );
}

/// 本机项目自动对齐结果统计（用于诊断与幂等性验证）。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReconcileSummary {
    /// 新增或元数据变化且实际 `Applied` 写入 Hub 的条目数。
    pub upserted: usize,
    /// 本机取消共享或移除且实际 `Applied` 软删除的条目数。
    pub deleted: usize,
    /// 元数据无变化而跳过（0 网络请求）的条目数。
    pub skipped: usize,
    /// 写入或删除返回乐观锁 `Conflict` 的条目数（绝不计入成功）。
    pub conflicts: usize,
}

/// 将本机全部已注册项目（`folder.id > 0` 且非 Chat）幂等对齐到 Hub `device_project` 目录：
/// - 仅在已配置且在线时运行；
/// - 通过 Hub 注册的设备自动同步全部已注册项目，组网内所有设备开箱可见；
/// - 仅对新增或 `name` / `deviceName` / `gitRemote` / 空间元数据发生变化的条目调用 `put_item`（未变化 0 带宽）；
/// - 本机已移除但 Hub 仍存在的本节点条目自动调用 `delete_item` 清理墓碑（绝不删除本机目录文件）。
pub async fn reconcile_local_device_projects(
    conn: &sea_orm::DatabaseConnection,
    data_dir: &Path,
    engine: &HubSyncEngine,
) -> Result<ReconcileSummary, HubSyncClientError> {
    let status = engine.status();
    if !status.configured || !status.online {
        return Ok(ReconcileSummary::default());
    }

    let Some(membership) = MeshMembership::load(data_dir)? else {
        return Ok(ReconcileSummary::default());
    };

    let folders = berth_project_core::service::folder_service::list_all_folder_details(conn)
        .await
        .map_err(|err| HubSyncClientError::Mesh(berth_mesh::MeshError::Hub(err.to_string())))?;

    // 遍历项目目录的 is_dir / canonicalize / 读取 .git/config 均为同步 I/O，迁入阻塞线程池。
    let node_id = membership.node_id.clone();
    let device_name = membership.device_name.clone();
    let (desired, temporarily_unavailable) = tokio::task::spawn_blocking(move || {
        let mut desired: HashMap<String, (DeviceProjectMeta, DeviceProjectBody)> = HashMap::new();
        // O01：本机已注册但当前磁盘暂不可访问（如外接盘卸载）的目录，跳过上传但绝不误判为移除而发删除。
        let mut temporarily_unavailable: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        for folder in folders {
            if folder.id <= 0
                || folder.kind == berth_project_core::entities::folder::FolderKind::Chat
            {
                continue;
            }
            let project_path = Path::new(&folder.path);
            if !project_path.is_dir() {
                temporarily_unavailable.insert(device_project_item_id(&node_id, &folder.path));
                continue;
            }
            let canonical_path = project_path
                .canonicalize()
                .unwrap_or_else(|_| project_path.to_path_buf())
                .to_string_lossy()
                .into_owned();
            let item_id = device_project_item_id(&node_id, &canonical_path);
            let display_name = folder
                .project
                .as_ref()
                .map(|p| p.name.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(&folder.name)
                .to_owned();
            let space_name = folder
                .project
                .as_ref()
                .map(|p| p.name.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let is_main = Some(folder.is_main());
            let pinned = Some(
                folder
                    .project
                    .as_ref()
                    .is_some_and(|p| p.pinned_at.is_some()),
            );
            let meta = DeviceProjectMeta {
                name: display_name,
                node_id: node_id.clone(),
                device_name: device_name.clone(),
                git_remote: read_sanitized_git_remote(project_path),
                space_name,
                is_main,
                pinned,
                updated_at: unix_now_millis(),
            };
            let body = DeviceProjectBody {
                path: canonical_path,
                folder_id: Some(folder.id),
                project_id: folder.project_id,
                branch: folder.git_branch,
            };
            desired.insert(item_id, (meta, body));
        }
        (desired, temporarily_unavailable)
    })
    .await
    .map_err(|err| {
        HubSyncClientError::Mesh(berth_mesh::MeshError::Hub(format!(
            "扫描本机项目目录失败: {err}"
        )))
    })?;

    let own_prefix = format!("{}:", membership.node_id);
    let existing: HashMap<String, SyncItemHeader> = engine
        .list_catalog(Some(SyncKind::DeviceProject))
        .into_iter()
        .filter(|h| {
            !h.deleted
                && (h.id.starts_with(&own_prefix)
                    || h.meta
                        .get("nodeId")
                        .and_then(Value::as_str)
                        .is_some_and(|n| n == membership.node_id))
        })
        .map(|h| (h.id.clone(), h))
        .collect();

    let mut summary = ReconcileSummary::default();

    for (item_id, (meta, body)) in &desired {
        if let Some(prev) = existing.get(item_id) {
            if let Ok(prev_meta) = serde_json::from_value::<DeviceProjectMeta>(prev.meta.clone()) {
                if prev_meta.name == meta.name
                    && prev_meta.device_name == meta.device_name
                    && prev_meta.git_remote == meta.git_remote
                    && prev_meta.space_name == meta.space_name
                    && prev_meta.is_main == meta.is_main
                    && prev_meta.pinned == meta.pinned
                {
                    summary.skipped += 1;
                    continue;
                }
            }
            let meta_val = serde_json::to_value(meta).unwrap_or(Value::Null);
            let body_val = serde_json::to_value(body).unwrap_or(Value::Null);
            match engine
                .put_item(
                    SyncKind::DeviceProject,
                    item_id,
                    prev.revision,
                    meta_val,
                    body_val,
                )
                .await?
            {
                HubSyncWriteResult::Applied { .. } => summary.upserted += 1,
                HubSyncWriteResult::Conflict { conflict } => {
                    tracing::warn!(
                        item_id,
                        expected_rev = prev.revision,
                        current_rev = conflict.current_rev,
                        "[hub_sync] 更新共享项目元数据发生版本冲突"
                    );
                    summary.conflicts += 1;
                }
            }
        } else {
            // R14：本地目录中若保留了之前软删除的墓碑，显式重新注册时携带其准确 revision，避免传 0 持续 409。
            let base_rev = engine
                .catalog_header(SyncKind::DeviceProject, item_id)
                .map(|h| h.revision)
                .unwrap_or(0);
            let meta_val = serde_json::to_value(meta).unwrap_or(Value::Null);
            let body_val = serde_json::to_value(body).unwrap_or(Value::Null);
            match engine
                .put_item(
                    SyncKind::DeviceProject,
                    item_id,
                    base_rev,
                    meta_val,
                    body_val,
                )
                .await?
            {
                HubSyncWriteResult::Applied { .. } => summary.upserted += 1,
                HubSyncWriteResult::Conflict { conflict } => {
                    tracing::warn!(
                        item_id,
                        expected_rev = base_rev,
                        current_rev = conflict.current_rev,
                        "[hub_sync] 注册共享项目发生版本冲突"
                    );
                    summary.conflicts += 1;
                }
            }
        }
    }

    for (item_id, prev) in &existing {
        if !desired.contains_key(item_id) && !temporarily_unavailable.contains(item_id) {
            match engine
                .delete_item(SyncKind::DeviceProject, item_id, prev.revision)
                .await?
            {
                HubSyncWriteResult::Applied { .. } => summary.deleted += 1,
                HubSyncWriteResult::Conflict { conflict } => {
                    tracing::warn!(
                        item_id,
                        expected_rev = prev.revision,
                        current_rev = conflict.current_rev,
                        "[hub_sync] 软删除共享项目发生版本冲突"
                    );
                    summary.conflicts += 1;
                }
            }
        }
    }

    Ok(summary)
}

async fn status_core(engine: &HubSyncEngine) -> Result<HubSyncStatus, HubSyncCommandError> {
    Ok(engine.status())
}

async fn list_core(
    engine: &HubSyncEngine,
    kind: Option<SyncKind>,
    query: Option<String>,
) -> Result<Vec<SyncItemHeader>, HubSyncCommandError> {
    if kind == Some(SyncKind::Knowledge) {
        if let Some(query) = query.filter(|s| !s.trim().is_empty()) {
            return Ok(engine.search_knowledge(&query));
        }
    }
    Ok(engine.list_catalog(kind))
}

async fn get_item_core(
    engine: &HubSyncEngine,
    kind: SyncKind,
    id: String,
) -> Result<HubSyncReadResult, HubSyncCommandError> {
    engine.get_item(kind, &id).await.map_err(Into::into)
}

async fn put_item_core(
    engine: &HubSyncEngine,
    kind: SyncKind,
    id: String,
    base_rev: u64,
    meta: Value,
    body: Value,
) -> Result<HubSyncWriteResult, HubSyncCommandError> {
    engine
        .put_item(kind, &id, base_rev, meta, body)
        .await
        .map_err(Into::into)
}

async fn delete_item_core(
    engine: &HubSyncEngine,
    kind: SyncKind,
    id: String,
    base_rev: u64,
) -> Result<HubSyncWriteResult, HubSyncCommandError> {
    engine
        .delete_item(kind, &id, base_rev)
        .await
        .map_err(Into::into)
}

async fn refresh_core(engine: &HubSyncEngine) -> Result<HubSyncStatus, HubSyncCommandError> {
    let status = engine.sync_once().await?;
    engine.notify_refresh();
    Ok(status)
}

/// `device_project` 轻量目录元数据（随增量流推送，绝不含源码、文件树或终端内容）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProjectMeta {
    /// 项目展示名。
    pub name: String,
    /// 所属设备 `NodeId`。
    pub node_id: String,
    /// 所属设备显示名。
    pub device_name: String,
    /// 可选脱敏后的 Git remote 标识（仅作同名 checkout 区分提示，不用于自动合并）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_remote: Option<String>,
    /// 可选所属空间/项目组名。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_name: Option<String>,
    /// 可选是否所属空间主目录。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_main: Option<bool>,
    /// 可选所属空间是否置顶。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    /// 发布/更新时间戳（Unix 毫秒）。
    pub updated_at: i64,
}

/// `device_project` 按需读取的正文载荷（仅打开时拉取，不随目录流下发）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProjectBody {
    /// 节点内稳定绝对目录路径引用。
    pub path: String,
    /// 所属节点本地 `folder.id`（仅作辅助元信息，不作跨端主键）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<i32>,
    /// 所属节点本地 `project.id`（可选工作区元信息）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<i32>,
    /// 可选当前分支名提示。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

/// 为 `device_project` 生成稳定且不碰撞的跨端唯一 ID：`<node_id>:<sha256(canonical_path)[..16]>`。
///
/// 同一节点同一目录重复发布始终映射到相同 ID，实现幂等更新；不同节点或不同路径的同名 checkout 永不碰撞。
pub fn device_project_item_id(node_id: &str, canonical_path: &str) -> String {
    let digest = Sha256::digest(canonical_path.as_bytes());
    let hex = format!("{digest:x}");
    format!("{node_id}:{}", &hex[..32])
}

/// 对 Git remote URL 做脱敏归一化（剥离凭据、协议头与 `.git` 后缀），仅保留 `host/org/repo` 形式。
pub fn sanitize_git_remote(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 兼容 SCP 风格 `git@github.com:org/repo.git` 与标准 URL `https://token@github.com/org/repo.git`。
    let normalized = if let Some((_, rest)) = trimmed.split_once("://") {
        let without_auth = rest.rsplit_once('@').map_or(rest, |(_, host_path)| host_path);
        without_auth.to_owned()
    } else {
        let without_user = trimmed.rsplit_once('@').map_or(trimmed, |(_, host_path)| host_path);
        without_user.replacen(':', "/", 1)
    };
    let cleaned = normalized
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .trim();
    (!cleaned.is_empty()).then(|| cleaned.to_owned())
}

/// 从项目目录只读解析 `origin` remote（纯文本读 `.git/config`，不启动子进程，避免额外开销）。
fn read_sanitized_git_remote(project_dir: &Path) -> Option<String> {
    let git_entry = project_dir.join(".git");
    let config_path = if git_entry.is_dir() {
        git_entry.join("config")
    } else if git_entry.is_file() {
        // worktree 的 `.git` 是指向主仓库 gitdir 的文本文件。
        let content = std::fs::read_to_string(&git_entry).ok()?;
        let gitdir = content
            .lines()
            .find_map(|line| line.trim().strip_prefix("gitdir:"))?
            .trim();
        let resolved = if Path::new(gitdir).is_absolute() {
            Path::new(gitdir).to_path_buf()
        } else {
            project_dir.join(gitdir)
        };
        let common_cfg = resolved.join("commondir");
        if let Ok(rel_common) = std::fs::read_to_string(common_cfg) {
            resolved.join(rel_common.trim()).join("config")
        } else {
            resolved.join("config")
        }
    } else {
        return None;
    };

    let raw = std::fs::read_to_string(config_path).ok()?;
    let mut in_origin = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_origin = trimmed == "[remote \"origin\"]";
            continue;
        }
        if in_origin {
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == "url" {
                    return sanitize_git_remote(v);
                }
            }
        }
    }
    None
}

fn unix_now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ─── provider 加密同步契约（信任设备端到端加密，各设备直连模型厂商） ────

const PROVIDER_ENVELOPE_VERSION: u8 = 1;
const PROVIDER_ENVELOPE_ALG: &str = "aes-256-gcm";
const PROVIDER_ENVELOPE_KDF: &str = "argon2id";

/// `provider` 轻量目录元数据（随增量流推送，严禁包含任何密钥、token 或认证头）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedProviderMeta {
    /// 服务商显示名。
    pub name: String,
    /// 服务商类型（如 `openai` / `anthropic` / `custom`）。
    pub provider_type: String,
    /// 仅公开端点 URL（已剥离任何内嵌凭据与 query 参数）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// 可用模型列表。
    #[serde(default)]
    pub models: Vec<String>,
    /// 是否启用。
    pub enabled: bool,
    /// 更新时间戳（Unix 毫秒）。
    pub updated_at: i64,
}

/// `provider` 加密信封内部明文载荷（仅存在 AEAD 密文中，绝不以明文进入目录流、Hub 正文或日志）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedProviderSecretPayload {
    /// 服务商显示名。
    pub name: String,
    /// 服务商类型。
    pub provider_type: String,
    /// 完整直连端点 URL（各设备直连模型厂商，Hub 不转发模型请求流量）。
    pub base_url: String,
    /// 服务商 API Key（同步到本地后经 `keyring_store` 存储）。
    pub api_key: String,
    /// 可用模型列表。
    #[serde(default)]
    pub models: Vec<String>,
    /// 可选自定义认证头（仅存在密文中）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_headers: Option<BTreeMap<String, String>>,
    /// 可选官网地址。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    /// 可选 Agent 类型归属（空串表示全局档案）。
    #[serde(default)]
    pub agent_type: String,
    /// 是否启用。
    pub enabled: bool,
}

/// 存入 Hub `provider` `body` 的 AEAD 加密信封。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedProviderEnvelope {
    /// 信封协议版本（当前为 `1`）。
    pub v: u8,
    /// 对称认证加密算法（`aes-256-gcm`）。
    pub alg: String,
    /// 密钥派生算法（`argon2id`）。
    pub kdf: String,
    /// 每条独立的 16 字节随机盐（Base64）。
    pub salt: String,
    /// 每条独立的 12 字节随机 Nonce（Base64）。
    pub nonce: String,
    /// AES-256-GCM 密文与认证标签（Base64）。
    pub ciphertext: String,
}

/// 同步并解密应用到本机后的脱敏回执（绝不返回明文 `apiKey`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedSharedProvider {
    /// 本机落库的服务商档案 ID。
    pub local_provider_id: i32,
    /// Hub 共享服务商 ID。
    pub shared_id: String,
    /// 服务商显示名。
    pub name: String,
    /// 脱敏公开端点 URL。
    pub base_url: Option<String>,
    /// 是否命中本地有界缓存。
    pub from_cache: bool,
    /// 是否命中服务端 `304 Not Modified`。
    pub not_modified: bool,
}

/// 清洗服务商公开端点 URL：剥离内嵌 `user:pass@` 凭据与 `?query` 参数，仅保留公开基址。
pub fn sanitize_provider_base_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, rest) = trimmed.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let without_query = rest.split(['?', '#']).next().unwrap_or(rest);
    let (authority, path) = match without_query.find('/') {
        Some(idx) => (&without_query[..idx], &without_query[idx..]),
        None => (without_query, ""),
    };
    let clean_host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host)
        .trim();
    if clean_host.is_empty() {
        return None;
    }
    let clean_path = path.trim_end_matches('/');
    Some(format!(
        "{}://{}{}",
        scheme.to_ascii_lowercase(),
        clean_host,
        clean_path
    ))
}

fn provider_aad(shared_id: &str) -> Vec<u8> {
    format!("berth:hub-sync:provider:{shared_id}").into_bytes()
}

fn derive_provider_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    if passphrase.trim().is_empty() {
        return Err("共享同步口令不能为空".into());
    }
    let mut key = [0u8; 32];
    Argon2::default()
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|err| format!("派生服务商加密密钥失败: {err}"))?;
    Ok(key)
}

/// 使用共享口令将服务商敏感载荷加密为 AEAD 信封（绑定 `shared_id` 作为 AAD 防跨条重放与篡改）。
pub fn encrypt_provider_payload(
    shared_id: &str,
    passphrase: &str,
    payload: &SharedProviderSecretPayload,
) -> Result<EncryptedProviderEnvelope, String> {
    let plaintext = serde_json::to_vec(payload).map_err(|err| format!("序列化服务商载荷失败: {err}"))?;
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    let mut rng = rand::thread_rng();
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce_bytes);

    let key = derive_provider_key(passphrase, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|err| format!("初始化 AES-256-GCM 失败: {err}"))?;
    let aad = provider_aad(shared_id);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| "加密服务商载荷失败".to_string())?;

    Ok(EncryptedProviderEnvelope {
        v: PROVIDER_ENVELOPE_VERSION,
        alg: PROVIDER_ENVELOPE_ALG.to_owned(),
        kdf: PROVIDER_ENVELOPE_KDF.to_owned(),
        salt: BASE64_STANDARD.encode(salt),
        nonce: BASE64_STANDARD.encode(nonce_bytes),
        ciphertext: BASE64_STANDARD.encode(ciphertext),
    })
}

/// 校验并解密服务商 AEAD 信封；错误口令、密文篡改或 `shared_id` 不匹配均立即拒绝。
pub fn decrypt_provider_payload(
    shared_id: &str,
    passphrase: &str,
    envelope: &EncryptedProviderEnvelope,
) -> Result<SharedProviderSecretPayload, String> {
    if envelope.v != PROVIDER_ENVELOPE_VERSION
        || envelope.alg != PROVIDER_ENVELOPE_ALG
        || envelope.kdf != PROVIDER_ENVELOPE_KDF
    {
        return Err("不支持的服务商加密信封版本或算法".into());
    }
    let salt = BASE64_STANDARD
        .decode(&envelope.salt)
        .map_err(|_| "服务商加密信封 salt 解码失败".to_string())?;
    let nonce_bytes = BASE64_STANDARD
        .decode(&envelope.nonce)
        .map_err(|_| "服务商加密信封 nonce 解码失败".to_string())?;
    if nonce_bytes.len() != 12 {
        return Err("服务商加密信封 nonce 长度非法".into());
    }
    let ciphertext = BASE64_STANDARD
        .decode(&envelope.ciphertext)
        .map_err(|_| "服务商加密信封 ciphertext 解码失败".to_string())?;

    let key = derive_provider_key(passphrase, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|err| format!("初始化 AES-256-GCM 失败: {err}"))?;
    let aad = provider_aad(shared_id);
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "服务商配置解密失败（口令错误或密文已损坏）".to_string())?;

    serde_json::from_slice(&plaintext).map_err(|err| format!("解析解密后的服务商配置失败: {err}"))
}

#[allow(clippy::too_many_arguments)]
async fn publish_provider_core(
    db: &AppDatabase,
    engine: &HubSyncEngine,
    provider_id: i32,
    passphrase: String,
    shared_id: Option<String>,
    base_rev: Option<u64>,
    provider_type: Option<String>,
    models: Option<Vec<String>>,
    enabled: Option<bool>,
) -> Result<HubSyncWriteResult, HubSyncCommandError> {
    let row = model_provider_service::get_by_id(&db.conn, provider_id)
        .await
        .map_err(|err| HubSyncCommandError {
            code: "hub_error",
            message: format!("读取本机服务商失败: {err}"),
        })?
        .ok_or_else(|| HubSyncCommandError {
            code: "hub_error",
            message: format!("未找到本机服务商 ID={provider_id}"),
        })?;

    let api_key = crate::model_provider::secrets::load_api_key(&db.conn, &row)
        .await
        .map_err(|err| HubSyncCommandError {
            code: "hub_error",
            message: format!("读取本机服务商凭据失败: {err}"),
        })?;

    // 首次发布生成全局唯一 UUID 共享 ID 且固定 base_rev=0，绝不用本机自增行号避免跨设备覆盖；
    // 显式更新已有共享条目时必须传入调用方看到的 base_rev，绝不偷偷读取目录最新版本覆盖。
    let explicit_shared_id = shared_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let (item_id, resolved_base_rev) = match explicit_shared_id {
        Some(id) => {
            let rev = base_rev.ok_or_else(|| HubSyncCommandError {
                code: "hub_error",
                message: "更新已有共享服务商时必须显式提供 baseRev".into(),
            })?;
            (id, rev)
        }
        None => (format!("provider_{}", uuid::Uuid::new_v4()), 0),
    };
    let resolved_type = provider_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| row.kind.clone());
    let resolved_models = models.unwrap_or_else(|| {
        row.model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|m| vec![m.to_owned()])
            .unwrap_or_default()
    });
    let resolved_enabled = enabled.unwrap_or(true);

    let meta = SharedProviderMeta {
        name: row.name.clone(),
        provider_type: resolved_type.clone(),
        base_url: sanitize_provider_base_url(&row.api_url),
        models: resolved_models.clone(),
        enabled: resolved_enabled,
        updated_at: unix_now_millis(),
    };
    let secret_payload = SharedProviderSecretPayload {
        name: row.name,
        provider_type: resolved_type,
        base_url: row.api_url,
        api_key,
        models: resolved_models,
        custom_headers: None,
        website: row.website,
        agent_type: row.agent_type,
        enabled: resolved_enabled,
    };

    // Argon2id 密钥派生属 CPU 密集型计算，迁入阻塞线程池避免卡住 Tokio worker。
    let item_id_for_enc = item_id.clone();
    let envelope = tokio::task::spawn_blocking(move || {
        encrypt_provider_payload(&item_id_for_enc, &passphrase, &secret_payload)
    })
    .await
    .map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("加密服务商载荷任务失败: {err}"),
    })?
    .map_err(|message| HubSyncCommandError {
        code: "hub_error",
        message,
    })?;

    let meta_val = serde_json::to_value(&meta).map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("序列化 provider meta 失败: {err}"),
    })?;
    let body_val = serde_json::to_value(&envelope).map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("序列化 provider 加密信封失败: {err}"),
    })?;

    engine
        .put_item(
            SyncKind::Provider,
            &item_id,
            resolved_base_rev,
            meta_val,
            body_val,
        )
        .await
        .map_err(Into::into)
}

async fn apply_provider_core(
    db: &AppDatabase,
    emitter: &EventEmitter,
    engine: &HubSyncEngine,
    id: String,
    passphrase: String,
    local_provider_id: Option<i32>,
) -> Result<AppliedSharedProvider, HubSyncCommandError> {
    let read = engine.get_item(SyncKind::Provider, &id).await?;
    let Some(item) = read.item.filter(|i| !i.deleted) else {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("Hub 上不存在服务商配置 `{id}`"),
        });
    };

    let envelope: EncryptedProviderEnvelope =
        serde_json::from_value(item.body).map_err(|err| HubSyncCommandError {
            code: "hub_error",
            message: format!("解析服务商加密信封失败: {err}"),
        })?;
    // Argon2id 密钥派生属 CPU 密集型计算，迁入阻塞线程池避免卡住 Tokio worker。
    let id_for_dec = id.clone();
    let payload = tokio::task::spawn_blocking(move || {
        decrypt_provider_payload(&id_for_dec, &passphrase, &envelope)
    })
    .await
    .map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("解密服务商载荷任务失败: {err}"),
    })?
    .map_err(|message| HubSyncCommandError {
        code: "hub_error",
        message,
    })?;

    let primary_model = payload.models.first().cloned();
    let saved = if let Some(existing_id) = local_provider_id {
        update_model_provider_core(
            db,
            existing_id,
            Some(payload.name.clone()),
            Some(payload.base_url.clone()),
            Some(payload.api_key),
            Some(payload.agent_type),
            primary_model,
            payload.website,
            None,
            None,
            Some("custom".to_owned()),
            None,
            emitter,
        )
        .await
    } else {
        create_model_provider_core(
            db,
            payload.name.clone(),
            payload.base_url.clone(),
            payload.api_key,
            payload.agent_type,
            primary_model,
            payload.website,
            None,
            Some("custom".to_owned()),
            None,
            None,
        )
        .await
    }
    .map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("写入本机服务商配置失败: {}", err.message),
    })?;

    Ok(AppliedSharedProvider {
        local_provider_id: saved.id,
        shared_id: id,
        name: saved.name,
        base_url: sanitize_provider_base_url(&saved.api_url),
        from_cache: read.from_cache,
        not_modified: read.not_modified,
    })
}

async fn delete_provider_core(
    engine: &HubSyncEngine,
    id: String,
    base_rev: Option<u64>,
) -> Result<HubSyncWriteResult, HubSyncCommandError> {
    let resolved_rev = base_rev.unwrap_or_else(|| {
        engine
            .list_catalog(Some(SyncKind::Provider))
            .into_iter()
            .find(|h| h.id == id)
            .map(|h| h.revision)
            .unwrap_or(0)
    });
    // 仅软删除 Hub 共享记录，绝不删除本机已导入的服务商档案或密钥。
    engine
        .delete_item(SyncKind::Provider, &id, resolved_rev)
        .await
        .map_err(Into::into)
}

/// 盘点或幂等导入空间知识和个人待办到 Hub。
/// 绝不修改或删除任何本地原文件，`dry_run = true` 时零写入。
pub async fn import_local_assets_core(
    data_dir: &Path,
    engine: &HubSyncEngine,
    dry_run: bool,
    preview: Option<String>,
) -> Result<LocalImportReport, HubSyncCommandError> {
    if !dry_run && preview.is_none() {
        return Err(HubSyncClientError::SessionChanged.into());
    }
    import_local_light_assets(data_dir, engine, dry_run, preview.as_deref())
        .await
        .map_err(Into::into)
}

async fn list_shared_folders_core(data_dir: &Path) -> Result<Vec<i32>, HubSyncCommandError> {
    Ok(load_shared_folder_ids(data_dir).into_iter().collect())
}

async fn set_folder_shared_core(
    db: &AppDatabase,
    data_dir: &Path,
    engine: &HubSyncEngine,
    folder_id: i32,
    shared: bool,
) -> Result<Vec<i32>, HubSyncCommandError> {
    if folder_id <= 0 {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: "无效的本机项目 ID".into(),
        });
    }
    let mut ids = load_shared_folder_ids(data_dir);
    if shared {
        ids.insert(folder_id);
    } else {
        ids.remove(&folder_id);
    }
    save_shared_folder_ids(data_dir, &ids).map_err(|message| HubSyncCommandError {
        code: "hub_error",
        message,
    })?;
    // 在线时立即对齐 Hub 目录（勾选即注册、取消即远端软删除，绝不删除本地目录）。
    if let Err(err) = reconcile_local_device_projects(&db.conn, data_dir, engine).await {
        tracing::warn!(error = %err, folder_id, shared, "切换本机项目共享状态后对齐 Hub 失败");
    }
    Ok(ids.into_iter().collect())
}

// ── 专家 / 提示词 / Skills 轻量共享资产 ──────────────────────────────────────

/// 单个 Skill 文件大小上限（256 KiB）与整个 Skill 文本包上限（1 MiB）。
const MAX_SKILL_FILE_BYTES: usize = 256 * 1024;
const MAX_SKILL_TOTAL_BYTES: usize = 1024 * 1024;
const MAX_SKILL_FILES: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalExpertAsset {
    pub id: String,
    pub name: String,
    pub prompt: Option<String>,
    pub skills: Vec<String>,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPromptAsset {
    pub id: String,
    pub size_bytes: u64,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSkillAsset {
    pub id: String,
    pub description: Option<String>,
    pub file_count: usize,
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHubAssetsSnapshot {
    pub experts: Vec<LocalExpertAsset>,
    pub prompts: Vec<LocalPromptAsset>,
    pub skills: Vec<LocalSkillAsset>,
    pub mcp: Vec<LocalMcpAsset>,
}

/// 本机 MCP：`mcp/<id>.json` 加可选的同名脚本目录 `mcp/<id>/`。`content_hash` 为空表示目录不能轻量同步（含二进制或超限）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpAsset {
    pub id: String,
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishHubAssetResult {
    pub write_result: HubSyncWriteResult,
    pub bundled_skills_published: Vec<String>,
    pub bundled_skills_skipped: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyHubAssetResult {
    pub asset_kind: String,
    pub id: String,
    pub written_files: Vec<String>,
    pub applied_skills: Vec<String>,
    pub skipped_skills: Vec<String>,
}

fn validate_asset_id(id: &str) -> Result<&str, HubSyncCommandError> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("..")
    {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("无效的资产 ID: {id}"),
        });
    }
    Ok(trimmed)
}

fn validate_relative_skill_path(rel: &str) -> Result<PathBuf, HubSyncCommandError> {
    if rel.is_empty() || rel.contains('\0') || rel.contains('\\') || rel.starts_with('/') {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("非法的 Skill 相对路径: {rel}"),
        });
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            std::path::Component::Normal(part) => clean.push(part),
            _ => {
                return Err(HubSyncCommandError {
                    code: "hub_error",
                    message: format!("非法的 Skill 相对路径: {rel}"),
                });
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: "Skill 文件路径不能为空".into(),
        });
    }
    Ok(clean)
}

fn extract_skill_description(skill_md: &str) -> Option<String> {
    let trimmed = skill_md.trim_start();
    if !trimmed.starts_with("---") {
        return None;
    }
    let rest = trimmed.strip_prefix("---")?.trim_start_matches(['\r', '\n']);
    let end = rest.find("\n---")?;
    let front = &rest[..end];
    for line in front.lines() {
        if let Some(val) = line.trim().strip_prefix("description:") {
            let desc = val.trim().trim_matches('"').trim_matches('\'').trim();
            if !desc.is_empty() {
                return Some(desc.chars().take(160).collect());
            }
        }
    }
    None
}

fn collect_skill_text_files(
    skill_dir: &Path,
) -> Result<(BTreeMap<String, String>, usize), String> {
    let collected = collect_text_files(skill_dir, |_| false)?;
    if collected.0.is_empty() {
        return Err("Skill 目录为空或无有效文本文件".into());
    }
    Ok(collected)
}

/// 递归收集目录里的纯文本文件（相对路径 → 内容）；`skip` 为 true 的文件名不收录。
fn collect_text_files(
    skill_dir: &Path,
    skip: impl Fn(&str) -> bool,
) -> Result<(BTreeMap<String, String>, usize), String> {
    let mut files = BTreeMap::new();
    let mut total_bytes = 0usize;
    let mut stack = vec![skill_dir.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir)
            .map_err(|err| format!("读取 Skill 目录失败: {err}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            // 跳过软链接，防止越界读取宿主机任意文件。
            if meta.file_type().is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str == ".git"
                || name_str == "node_modules"
                || name_str == ".DS_Store"
                || name_str == "__pycache__"
            {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !meta.is_file() || skip(&name_str) {
                continue;
            }
            let size = meta.len() as usize;
            if size > MAX_SKILL_FILE_BYTES {
                return Err(format!("文件过大（超过 256 KiB）: {name_str}"));
            }
            if files.len() >= MAX_SKILL_FILES {
                return Err(format!("Skill 文件数量超过上限（{MAX_SKILL_FILES}）"));
            }
            let raw = std::fs::read(&path)
                .map_err(|err| format!("读取 Skill 文件失败: {err}"))?;
            // 仅收录纯 UTF-8 文本文件，拒绝二进制。
            if raw.contains(&0) {
                return Err(format!("包含二进制文件，跳过轻量同步: {name_str}"));
            }
            let Ok(text) = String::from_utf8(raw) else {
                return Err(format!("包含非 UTF-8 文件，跳过轻量同步: {name_str}"));
            };
            total_bytes = total_bytes.saturating_add(text.len());
            if total_bytes > MAX_SKILL_TOTAL_BYTES {
                return Err("Skill 总大小超过 1 MiB 上限".into());
            }
            let Ok(rel) = path.strip_prefix(skill_dir) else {
                continue;
            };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            files.insert(rel_str, text);
        }
    }

    Ok((files, total_bytes))
}

fn short_sha256_hex(hasher: Sha256) -> String {
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn hash_prompt_asset(markdown: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(markdown.as_bytes());
    short_sha256_hex(hasher)
}

fn hash_expert_asset(config: &Value, prompt_markdown: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    let canonical = serde_json::to_string(config).unwrap_or_default();
    hasher.update(canonical.as_bytes());
    hasher.update([0]);
    if let Some(md) = prompt_markdown {
        hasher.update(md.as_bytes());
    }
    short_sha256_hex(hasher)
}

fn hash_skill_files(files: &BTreeMap<String, String>) -> String {
    let mut hasher = Sha256::new();
    for (rel, text) in files {
        hasher.update(rel.as_bytes());
        hasher.update([0]);
        hasher.update(text.as_bytes());
        hasher.update([0]);
    }
    short_sha256_hex(hasher)
}

/// MCP 脚本目录里的运行产物（调用日志等）一直在变，不随配置同步。
// ponytail: 按扩展名排除运行日志；MCP 有别的运行数据再加，或改成目录里声明同步清单。
fn is_mcp_runtime_file(name: &str) -> bool {
    name.ends_with(".jsonl") || name.ends_with(".log") || name.ends_with(".pyc")
}

/// 读本机 MCP：配置 JSON 与同名目录的文本文件（目录可没有）。
fn collect_mcp(home: &Path, id: &str) -> Result<(Value, BTreeMap<String, String>), String> {
    let raw = std::fs::read_to_string(home.join("mcp").join(format!("{id}.json")))
        .map_err(|err| format!("读取本机 MCP 失败: {err}"))?;
    let config: Value =
        serde_json::from_str(&raw).map_err(|err| format!("解析本机 MCP 失败: {err}"))?;
    let dir = home.join("mcp").join(id);
    let files = if dir.is_dir() {
        collect_text_files(&dir, is_mcp_runtime_file)?.0
    } else {
        BTreeMap::new()
    };
    Ok((config, files))
}

fn hash_mcp_asset(config: &Value, files: &BTreeMap<String, String>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(serde_json::to_string(config).unwrap_or_default().as_bytes());
    hasher.update([0]);
    for (rel, text) in files {
        hasher.update(rel.as_bytes());
        hasher.update([0]);
        hasher.update(text.as_bytes());
        hasher.update([0]);
    }
    short_sha256_hex(hasher)
}

async fn publish_single_mcp_to_hub(
    home: &Path,
    engine: &HubSyncEngine,
    mcp_id: &str,
    explicit_base_rev: Option<u64>,
) -> Result<HubSyncWriteResult, HubSyncCommandError> {
    let id = validate_asset_id(mcp_id)?;
    let (config, files) = collect_mcp(home, id).map_err(|message| HubSyncCommandError {
        code: "hub_error",
        message,
    })?;
    let kind = SyncKind::Custom("mcp".into());
    let base_rev = resolve_base_rev(engine, &kind, id, explicit_base_rev);
    let meta = json!({
        "name": id,
        "fileCount": files.len(),
        "contentHash": hash_mcp_asset(&config, &files),
    });
    // 私人组网 Hub 可信：配置原样上传（含密钥），与模型服务商同一信任模型。
    let body = json!({ "config": config, "files": files });
    engine
        .put_item(kind, id, base_rev, meta, body)
        .await
        .map_err(Into::into)
}

async fn apply_single_mcp_from_hub(
    home: &Path,
    engine: &HubSyncEngine,
    mcp_id: &str,
) -> Result<Vec<String>, HubSyncCommandError> {
    let clean_id = validate_asset_id(mcp_id)?;
    let read = engine.get_item(SyncKind::Custom("mcp".into()), clean_id).await?;
    let Some(item) = read.item else {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("Hub 上未找到 MCP: {clean_id}"),
        });
    };
    let Some(config) = item.body.get("config").filter(|value| value.is_object()) else {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("Hub MCP 数据格式无效: {clean_id}"),
        });
    };
    let mut written = Vec::new();
    let dir = home.join("mcp").join(clean_id);
    if let Some(files) = item.body.get("files").and_then(Value::as_object) {
        for (rel_path, content) in files {
            let safe_rel = validate_relative_skill_path(rel_path)?;
            let Some(text) = content.as_str() else {
                continue;
            };
            write_file_atomic(&dir.join(&safe_rel), text.as_bytes())?;
            written.push(format!("mcp/{clean_id}/{rel_path}"));
        }
    }
    // 脚本先落盘、配置最后写：配置出现时它引用的脚本已经在了。
    let json = serde_json::to_vec_pretty(config).map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("序列化 MCP 配置失败: {err}"),
    })?;
    write_file_atomic(&home.join("mcp").join(format!("{clean_id}.json")), &json)?;
    written.push(format!("mcp/{clean_id}.json"));
    Ok(written)
}

fn sync_kind_for_asset(asset_kind: &str) -> Result<SyncKind, HubSyncCommandError> {
    match asset_kind {
        "expert" => Ok(SyncKind::Expert),
        "prompt" => Ok(SyncKind::Custom("prompt".into())),
        "skill" => Ok(SyncKind::Custom("skill".into())),
        "mcp" => Ok(SyncKind::Custom("mcp".into())),
        other => Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("不支持的资产类型: {other}"),
        }),
    }
}

fn resolve_base_rev(engine: &HubSyncEngine, kind: &SyncKind, id: &str, explicit: Option<u64>) -> u64 {
    if let Some(rev) = explicit {
        return rev;
    }
    engine
        .list_catalog(Some(kind.clone()))
        .into_iter()
        .find(|item| item.id == id)
        .map(|item| item.revision)
        .unwrap_or(0)
}

fn write_file_atomic(path: &Path, content: &[u8]) -> Result<(), HubSyncCommandError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| HubSyncCommandError {
            code: "hub_error",
            message: format!("创建目录失败: {err}"),
        })?;
    }
    let tmp = path.with_extension("berth-hub-tmp");
    std::fs::write(&tmp, content).map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("写入临时文件失败: {err}"),
    })?;
    std::fs::rename(&tmp, path).map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("替换目标文件失败: {err}"),
    })?;
    Ok(())
}

/// 扫描本机 `<home>`（BERTH_HOME）下的专家、提示词与 Skills 轻量摘要（不读大正文）。
pub async fn list_local_assets_core(
    home: &Path,
) -> Result<LocalHubAssetsSnapshot, HubSyncCommandError> {
    let base = home.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let mut snapshot = LocalHubAssetsSnapshot::default();

        // 1. 专家：experts/*.json
        let experts_dir = base.join("experts");
        if let Ok(entries) = std::fs::read_dir(&experts_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let Ok(raw) = std::fs::read_to_string(&path) else {
                    continue;
                };
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                let name = val
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(stem)
                    .to_string();
                let prompt = val
                    .get("prompt")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let skills = val
                    .get("skills")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let prompt_md = prompt
                    .as_deref()
                    .filter(|pname| validate_asset_id(pname).is_ok())
                    .and_then(|pname| {
                        std::fs::read_to_string(base.join("prompts").join(format!("{pname}.md")))
                            .ok()
                    });
                let content_hash = hash_expert_asset(&val, prompt_md.as_deref());
                snapshot.experts.push(LocalExpertAsset {
                    id: stem.to_string(),
                    name,
                    prompt,
                    skills,
                    content_hash,
                });
            }
            snapshot.experts.sort_by(|a, b| a.id.cmp(&b.id));
        }

        // 2. 提示词：prompts/*.md
        let prompts_dir = base.join("prompts");
        if let Ok(entries) = std::fs::read_dir(&prompts_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("md") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let markdown = std::fs::read_to_string(&path).unwrap_or_default();
                let size_bytes = markdown.len() as u64;
                let content_hash = hash_prompt_asset(&markdown);
                snapshot.prompts.push(LocalPromptAsset {
                    id: stem.to_string(),
                    size_bytes,
                    content_hash,
                });
            }
            snapshot.prompts.sort_by(|a, b| a.id.cmp(&b.id));
        }

        // 3. Skills：skills/*/
        let skills_dir = base.join("skills");
        if let Ok(entries) = std::fs::read_dir(&skills_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = std::fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    continue;
                }
                let id = entry.file_name().to_string_lossy().to_string();
                if id.starts_with('.') {
                    continue;
                }
                let (description, file_count, content_hash) =
                    match collect_skill_text_files(&path) {
                        Ok((files, _)) => (
                            files
                                .get("SKILL.md")
                                .and_then(|content| extract_skill_description(content)),
                            files.len(),
                            Some(hash_skill_files(&files)),
                        ),
                        Err(_) => {
                            let desc = std::fs::read_to_string(path.join("SKILL.md"))
                                .ok()
                                .and_then(|content| extract_skill_description(&content));
                            let count = std::fs::read_dir(&path)
                                .map(|iter| iter.flatten().count())
                                .unwrap_or(0);
                            (desc, count, None)
                        }
                    };
                snapshot.skills.push(LocalSkillAsset {
                    id,
                    description,
                    file_count,
                    content_hash,
                });
            }
            snapshot.skills.sort_by(|a, b| a.id.cmp(&b.id));
        }

        // 4. MCP：mcp/*.json（同名目录随配置一起算）
        if let Ok(entries) = std::fs::read_dir(base.join("mcp")) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if validate_asset_id(id).is_err() {
                    continue;
                }
                let content_hash = collect_mcp(&base, id)
                    .ok()
                    .map(|(config, files)| hash_mcp_asset(&config, &files));
                snapshot.mcp.push(LocalMcpAsset {
                    id: id.to_string(),
                    content_hash,
                });
            }
            snapshot.mcp.sort_by(|a, b| a.id.cmp(&b.id));
        }

        snapshot
    })
    .await
    .map_err(|err| HubSyncCommandError {
        code: "hub_error",
        message: format!("扫描本机轻资产失败: {err}"),
    })
}

async fn publish_single_skill_to_hub(
    home: &Path,
    engine: &HubSyncEngine,
    skill_id: &str,
    explicit_base_rev: Option<u64>,
) -> Result<HubSyncWriteResult, HubSyncCommandError> {
    let id = validate_asset_id(skill_id)?;
    let skill_dir = home.join("skills").join(id);
    if !skill_dir.is_dir() {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("本机未找到 Skill: {id}"),
        });
    }
    let (files, total_bytes) = collect_skill_text_files(&skill_dir).map_err(|message| {
        HubSyncCommandError {
            code: "hub_error",
            message,
        }
    })?;
    let description = files
        .get("SKILL.md")
        .and_then(|content| extract_skill_description(content));
    let content_hash = hash_skill_files(&files);
    let kind = SyncKind::Custom("skill".into());
    let base_rev = resolve_base_rev(engine, &kind, id, explicit_base_rev);
    let meta = json!({
        "name": id,
        "description": description,
        "fileCount": files.len(),
        "totalBytes": total_bytes,
        "contentHash": content_hash,
    });
    let body = json!({
        "files": files,
    });
    engine
        .put_item(kind, id, base_rev, meta, body)
        .await
        .map_err(Into::into)
}

/// 将本机专家（含其提示词及可选关联 Skills）、独立提示词或指定 Skill 发布到 Hub。
pub async fn publish_asset_core(
    home: &Path,
    engine: &HubSyncEngine,
    asset_kind: String,
    id: String,
    base_rev: Option<u64>,
    include_skills: bool,
) -> Result<PublishHubAssetResult, HubSyncCommandError> {
    let clean_id = validate_asset_id(&id)?.to_string();
    let kind = sync_kind_for_asset(&asset_kind)?;

    match asset_kind.as_str() {
        "expert" => {
            let expert_path = home.join("experts").join(format!("{clean_id}.json"));
            let raw = std::fs::read_to_string(&expert_path).map_err(|err| HubSyncCommandError {
                code: "hub_error",
                message: format!("读取本机专家配置失败: {err}"),
            })?;
            let config: Value = serde_json::from_str(&raw).map_err(|err| HubSyncCommandError {
                code: "hub_error",
                message: format!("解析本机专家配置失败: {err}"),
            })?;
            let name = config
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&clean_id)
                .to_string();
            let prompt_name = config
                .get("prompt")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let prompt_markdown = match prompt_name.as_deref() {
                Some(pname) if validate_asset_id(pname).is_ok() => {
                    let ppath = home.join("prompts").join(format!("{pname}.md"));
                    std::fs::read_to_string(&ppath).ok()
                }
                _ => None,
            };
            let skills: Vec<String> = config
                .get("skills")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();

            let mut bundled_published = Vec::new();
            let mut bundled_skipped = Vec::new();
            if include_skills {
                for skill_id in &skills {
                    match publish_single_skill_to_hub(home, engine, skill_id, None).await {
                        Ok(HubSyncWriteResult::Applied { .. }) => {
                            bundled_published.push(skill_id.clone());
                        }
                        Ok(HubSyncWriteResult::Conflict { .. }) | Err(_) => {
                            bundled_skipped.push(skill_id.clone());
                        }
                    }
                }
            }

            let content_hash = hash_expert_asset(&config, prompt_markdown.as_deref());
            let resolved_rev = resolve_base_rev(engine, &kind, &clean_id, base_rev);
            let meta = json!({
                "name": name,
                "prompt": prompt_name,
                "hasPrompt": prompt_markdown.is_some(),
                "skills": skills,
                "contentHash": content_hash,
            });
            let body = json!({
                "config": config,
                "promptName": prompt_name,
                "promptMarkdown": prompt_markdown,
            });
            let write_result = engine
                .put_item(kind, &clean_id, resolved_rev, meta, body)
                .await?;
            Ok(PublishHubAssetResult {
                write_result,
                bundled_skills_published: bundled_published,
                bundled_skills_skipped: bundled_skipped,
            })
        }
        "prompt" => {
            let prompt_path = home.join("prompts").join(format!("{clean_id}.md"));
            let markdown =
                std::fs::read_to_string(&prompt_path).map_err(|err| HubSyncCommandError {
                    code: "hub_error",
                    message: format!("读取本机提示词失败: {err}"),
                })?;
            let content_hash = hash_prompt_asset(&markdown);
            let resolved_rev = resolve_base_rev(engine, &kind, &clean_id, base_rev);
            let meta = json!({
                "name": clean_id,
                "sizeBytes": markdown.len(),
                "contentHash": content_hash,
            });
            let body = json!({
                "markdown": markdown,
            });
            let write_result = engine
                .put_item(kind, &clean_id, resolved_rev, meta, body)
                .await?;
            Ok(PublishHubAssetResult {
                write_result,
                bundled_skills_published: Vec::new(),
                bundled_skills_skipped: Vec::new(),
            })
        }
        "skill" | "mcp" => {
            let write_result = if asset_kind == "mcp" {
                publish_single_mcp_to_hub(home, engine, &clean_id, base_rev).await?
            } else {
                publish_single_skill_to_hub(home, engine, &clean_id, base_rev).await?
            };
            Ok(PublishHubAssetResult {
                write_result,
                bundled_skills_published: Vec::new(),
                bundled_skills_skipped: Vec::new(),
            })
        }
        _ => Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("不支持的资产类型: {asset_kind}"),
        }),
    }
}

/// 接入 Hub 并在线时，自动将本机独有（Hub 上尚不存在）的专家、提示词、轻量 Skills 与 MCP 登记到 Hub。
/// - Hub 已有同名条目时绝不静默覆盖（哪怕内容 hash 不同），留给前端通过 `contentHash` 提示差异由用户决定。
pub async fn reconcile_local_hub_assets(home: &Path, engine: &HubSyncEngine) {
    let status = engine.status();
    if !status.configured || !status.online {
        return;
    }
    let Ok(local) = list_local_assets_core(home).await else {
        return;
    };

    let existing_prompts: std::collections::HashSet<String> = engine
        .list_catalog(Some(SyncKind::Custom("prompt".into())))
        .into_iter()
        .filter(|h| !h.deleted)
        .map(|h| h.id)
        .collect();
    for item in &local.prompts {
        if existing_prompts.contains(&item.id) {
            continue;
        }
        let _ = publish_asset_core(
            home,
            engine,
            "prompt".into(),
            item.id.clone(),
            None,
            false,
        )
        .await;
    }

    let existing_skills: std::collections::HashSet<String> = engine
        .list_catalog(Some(SyncKind::Custom("skill".into())))
        .into_iter()
        .filter(|h| !h.deleted)
        .map(|h| h.id)
        .collect();
    for item in &local.skills {
        if item.content_hash.is_none() || existing_skills.contains(&item.id) {
            continue;
        }
        let _ = publish_asset_core(
            home,
            engine,
            "skill".into(),
            item.id.clone(),
            None,
            false,
        )
        .await;
    }

    let existing_mcp: std::collections::HashSet<String> = engine
        .list_catalog(Some(SyncKind::Custom("mcp".into())))
        .into_iter()
        .filter(|h| !h.deleted)
        .map(|h| h.id)
        .collect();
    for item in &local.mcp {
        if item.content_hash.is_none() || existing_mcp.contains(&item.id) {
            continue;
        }
        let _ = publish_single_mcp_to_hub(home, engine, &item.id, None).await;
    }

    let existing_experts: std::collections::HashSet<String> = engine
        .list_catalog(Some(SyncKind::Expert))
        .into_iter()
        .filter(|h| !h.deleted)
        .map(|h| h.id)
        .collect();
    for item in &local.experts {
        if existing_experts.contains(&item.id) {
            continue;
        }
        let _ = publish_asset_core(
            home,
            engine,
            "expert".into(),
            item.id.clone(),
            None,
            false,
        )
        .await;
    }
}

async fn apply_single_skill_from_hub(
    home: &Path,
    engine: &HubSyncEngine,
    skill_id: &str,
) -> Result<Vec<String>, HubSyncCommandError> {
    let clean_id = validate_asset_id(skill_id)?;
    let kind = SyncKind::Custom("skill".into());
    let read = engine.get_item(kind, clean_id).await?;
    let Some(item) = read.item else {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("Hub 上未找到 Skill: {clean_id}"),
        });
    };
    let Some(files) = item.body.get("files").and_then(Value::as_object) else {
        return Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("Hub Skill 数据格式无效: {clean_id}"),
        });
    };
    let skill_dir = home.join("skills").join(clean_id);
    let mut written = Vec::new();
    for (rel_path, content_val) in files {
        let safe_rel = validate_relative_skill_path(rel_path)?;
        let Some(text) = content_val.as_str() else {
            continue;
        };
        let target = skill_dir.join(&safe_rel);
        write_file_atomic(&target, text.as_bytes())?;
        written.push(format!("skills/{clean_id}/{rel_path}"));
    }
    Ok(written)
}

/// 从 Hub 拉取共享专家（含提示词及可选关联 Skills）、提示词或 Skill 并安全落盘到本机。
pub async fn apply_asset_core(
    home: &Path,
    engine: &HubSyncEngine,
    asset_kind: String,
    id: String,
    include_skills: bool,
) -> Result<ApplyHubAssetResult, HubSyncCommandError> {
    let clean_id = validate_asset_id(&id)?.to_string();
    let kind = sync_kind_for_asset(&asset_kind)?;

    match asset_kind.as_str() {
        "expert" => {
            let read = engine.get_item(kind, &clean_id).await?;
            let Some(item) = read.item else {
                return Err(HubSyncCommandError {
                    code: "hub_error",
                    message: format!("Hub 上未找到专家: {clean_id}"),
                });
            };
            let Some(config) = item.body.get("config") else {
                return Err(HubSyncCommandError {
                    code: "hub_error",
                    message: format!("Hub 专家数据缺少 config 字段: {clean_id}"),
                });
            };
            let expert_json =
                serde_json::to_vec_pretty(config).map_err(|err| HubSyncCommandError {
                    code: "hub_error",
                    message: format!("序列化专家配置失败: {err}"),
                })?;
            let expert_path = home.join("experts").join(format!("{clean_id}.json"));
            write_file_atomic(&expert_path, &expert_json)?;
            let mut written_files = vec![format!("experts/{clean_id}.json")];

            if let (Some(pname), Some(markdown)) = (
                item.body.get("promptName").and_then(Value::as_str),
                item.body.get("promptMarkdown").and_then(Value::as_str),
            ) {
                if let Ok(safe_prompt) = validate_asset_id(pname) {
                    let prompt_path = home.join("prompts").join(format!("{safe_prompt}.md"));
                    write_file_atomic(&prompt_path, markdown.as_bytes())?;
                    written_files.push(format!("prompts/{safe_prompt}.md"));
                }
            }

            let mut applied_skills = Vec::new();
            let mut skipped_skills = Vec::new();
            if include_skills {
                let skill_ids: Vec<String> = config
                    .get("skills")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                for skill_id in skill_ids {
                    match apply_single_skill_from_hub(home, engine, &skill_id).await {
                        Ok(mut paths) => {
                            written_files.append(&mut paths);
                            applied_skills.push(skill_id);
                        }
                        Err(_) => {
                            skipped_skills.push(skill_id);
                        }
                    }
                }
            }

            // 引用的 MCP 本机没有就一起拉下来；本机已有的不动（可能按这台设备调过路径）。
            for mcp_id in config
                .get("mcp")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if validate_asset_id(mcp_id).is_err()
                    || home.join("mcp").join(format!("{mcp_id}.json")).exists()
                {
                    continue;
                }
                if let Ok(mut paths) = apply_single_mcp_from_hub(home, engine, mcp_id).await {
                    written_files.append(&mut paths);
                }
            }

            Ok(ApplyHubAssetResult {
                asset_kind,
                id: clean_id,
                written_files,
                applied_skills,
                skipped_skills,
            })
        }
        "prompt" => {
            let read = engine.get_item(kind, &clean_id).await?;
            let Some(item) = read.item else {
                return Err(HubSyncCommandError {
                    code: "hub_error",
                    message: format!("Hub 上未找到提示词: {clean_id}"),
                });
            };
            let Some(markdown) = item.body.get("markdown").and_then(Value::as_str) else {
                return Err(HubSyncCommandError {
                    code: "hub_error",
                    message: format!("Hub 提示词数据格式无效: {clean_id}"),
                });
            };
            let prompt_path = home.join("prompts").join(format!("{clean_id}.md"));
            write_file_atomic(&prompt_path, markdown.as_bytes())?;
            Ok(ApplyHubAssetResult {
                asset_kind,
                id: clean_id.clone(),
                written_files: vec![format!("prompts/{clean_id}.md")],
                applied_skills: Vec::new(),
                skipped_skills: Vec::new(),
            })
        }
        "skill" | "mcp" => {
            let written_files = if asset_kind == "mcp" {
                apply_single_mcp_from_hub(home, engine, &clean_id).await?
            } else {
                apply_single_skill_from_hub(home, engine, &clean_id).await?
            };
            Ok(ApplyHubAssetResult {
                asset_kind,
                id: clean_id,
                written_files,
                applied_skills: Vec::new(),
                skipped_skills: Vec::new(),
            })
        }
        _ => Err(HubSyncCommandError {
            code: "hub_error",
            message: format!("不支持的资产类型: {asset_kind}"),
        }),
    }
}

pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes!(table;
        hub_sync_status(core) => status_core(&core.hub_sync);
        hub_sync_list(core, kind: Option<SyncKind>, query: Option<String>) => list_core(&core.hub_sync, kind, query);
        hub_sync_get_item(core, kind: SyncKind, id: String) => get_item_core(&core.hub_sync, kind, id);
        hub_sync_put_item(
            core,
            kind: SyncKind,
            id: String,
            base_rev: u64,
            meta: Value,
            body: Value,
        ) => put_item_core(&core.hub_sync, kind, id, base_rev, meta, body);
        hub_sync_delete_item(
            core,
            kind: SyncKind,
            id: String,
            base_rev: u64,
        ) => delete_item_core(&core.hub_sync, kind, id, base_rev);
        hub_sync_refresh(core) => refresh_core(&core.hub_sync);
        hub_sync_list_shared_folders(core) => list_shared_folders_core(&core.data_dir);
        hub_sync_set_folder_shared(core, folder_id: i32, shared: bool) =>
            set_folder_shared_core(&core.db, &core.data_dir, &core.hub_sync, folder_id, shared);
        hub_sync_publish_provider(
            core,
            provider_id: i32,
            passphrase: String,
            shared_id: Option<String>,
            base_rev: Option<u64>,
            provider_type: Option<String>,
            models: Option<Vec<String>>,
            enabled: Option<bool>,
        ) => publish_provider_core(
            &core.db,
            &core.hub_sync,
            provider_id,
            passphrase,
            shared_id,
            base_rev,
            provider_type,
            models,
            enabled,
        );
        hub_sync_apply_provider(
            core,
            id: String,
            passphrase: String,
            local_provider_id: Option<i32>,
        ) => apply_provider_core(
            &core.db,
            &core.emitter,
            &core.hub_sync,
            id,
            passphrase,
            local_provider_id,
        );
        hub_sync_delete_provider(core, id: String, base_rev: Option<u64>) =>
            delete_provider_core(&core.hub_sync, id, base_rev);
        hub_sync_import_local_assets(
            core,
            dry_run: Option<bool>,
            preview: Option<String>,
        ) => import_local_assets_core(
            &core.data_dir,
            &core.hub_sync,
            dry_run.unwrap_or(true),
            preview,
        );
        hub_sync_list_local_assets(core) => list_local_assets_core(&crate::platform::paths::berth_home_dir());
        hub_sync_publish_asset(
            core,
            asset_kind: String,
            id: String,
            base_rev: Option<u64>,
            include_skills: Option<bool>,
        ) => publish_asset_core(
            &crate::platform::paths::berth_home_dir(),
            &core.hub_sync,
            asset_kind,
            id,
            base_rev,
            include_skills.unwrap_or(true),
        );
        hub_sync_apply_asset(
            core,
            asset_kind: String,
            id: String,
            include_skills: Option<bool>,
        ) => apply_asset_core(
            &crate::platform::paths::berth_home_dir(),
            &core.hub_sync,
            asset_kind,
            id,
            include_skills.unwrap_or(true),
        );
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_project_id_is_deterministic_and_collision_free() {
        let id1 = device_project_item_id("node-a", "/work/berth");
        let id1_again = device_project_item_id("node-a", "/work/berth");
        let id_other_node = device_project_item_id("node-b", "/work/berth");
        let id_other_checkout = device_project_item_id("node-a", "/work/berth-wt2");

        assert_eq!(id1, id1_again);
        assert_ne!(id1, id_other_node);
        assert_ne!(id1, id_other_checkout);
        assert!(id1.starts_with("node-a:"));
        assert!(!id1.contains('/'));
    }

    #[test]
    fn sanitize_git_remote_strips_credentials_and_suffix() {
        assert_eq!(
            sanitize_git_remote("https://ghp_secret_token@github.com/zcsverse/berth.git"),
            Some("github.com/zcsverse/berth".into())
        );
        assert_eq!(
            sanitize_git_remote("git@github.com:zcsverse/berth.git"),
            Some("github.com/zcsverse/berth".into())
        );
        assert_eq!(sanitize_git_remote("   "), None);
    }

    #[test]
    fn read_sanitized_git_remote_parses_origin_from_git_config() {
        let dir = tempfile::tempdir().expect("tempdir");
        let git_dir = dir.path().join(".git");
        std::fs::create_dir_all(&git_dir).expect("mkdir .git");
        std::fs::write(
            git_dir.join("config"),
            "[core]\n\trepositoryformatversion = 0\n[remote \"origin\"]\n\turl = https://user:pass@gitlab.example.com/team/repo.git\n",
        )
        .expect("write config");

        assert_eq!(
            read_sanitized_git_remote(dir.path()),
            Some("gitlab.example.com/team/repo".into())
        );
    }

    #[test]
    fn provider_envelope_encrypts_decrypts_rejects_wrong_key_and_tampering_without_plaintext_leak() {
        let secret_api_key = "sk-live-SUPER_SECRET_PROVIDER_KEY_999888777";
        let secret_header_val = "Bearer CUSTOM_HEADER_SECRET_112233";
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".to_owned(), secret_header_val.to_owned());

        let meta = SharedProviderMeta {
            name: "OpenAI Prod".into(),
            provider_type: "openai".into(),
            base_url: sanitize_provider_base_url(
                "https://user:secret_pass@api.openai.com/v1?api_key=leak",
            ),
            models: vec!["gpt-4.1".into()],
            enabled: true,
            updated_at: 1_700_000_000_000,
        };
        assert_eq!(meta.base_url.as_deref(), Some("https://api.openai.com/v1"));

        let payload = SharedProviderSecretPayload {
            name: "OpenAI Prod".into(),
            provider_type: "openai".into(),
            base_url: "https://api.openai.com/v1".into(),
            api_key: secret_api_key.into(),
            models: vec!["gpt-4.1".into()],
            custom_headers: Some(headers),
            website: Some("https://platform.openai.com".into()),
            agent_type: String::new(),
            enabled: true,
        };

        let envelope =
            encrypt_provider_payload("provider_1", "shared-mesh-passphrase", &payload)
                .expect("encrypt provider");

        // 1. 序列化后的 meta 与 body 信封中绝不能出现任何明文密钥或认证头。
        let meta_json = serde_json::to_string(&meta).expect("serialize meta");
        let body_json = serde_json::to_string(&envelope).expect("serialize body");
        for serialized in [&meta_json, &body_json] {
            assert!(!serialized.contains(secret_api_key));
            assert!(!serialized.contains(secret_header_val));
            assert!(!serialized.contains("secret_pass"));
            assert!(!serialized.contains("api_key=leak"));
        }

        // 2. 正确口令与匹配 shared_id 可完整还原。
        let decrypted =
            decrypt_provider_payload("provider_1", "shared-mesh-passphrase", &envelope)
                .expect("decrypt provider");
        assert_eq!(decrypted, payload);

        // 3. 错误口令解密必须失败。
        assert!(decrypt_provider_payload("provider_1", "wrong-passphrase", &envelope).is_err());

        // 4. 跨条目重放（AAD shared_id 不一致）必须失败。
        assert!(
            decrypt_provider_payload("provider_other", "shared-mesh-passphrase", &envelope)
                .is_err()
        );

        // 5. 篡改密文任意字节必须失败。
        let mut tampered_bytes = BASE64_STANDARD
            .decode(&envelope.ciphertext)
            .expect("decode ciphertext");
        tampered_bytes[0] ^= 0xff;
        let mut tampered = envelope.clone();
        tampered.ciphertext = BASE64_STANDARD.encode(tampered_bytes);
        assert!(decrypt_provider_payload("provider_1", "shared-mesh-passphrase", &tampered).is_err());
    }

    #[tokio::test]
    async fn reconcile_local_device_projects_is_idempotent_and_cleans_removed_entries() {
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        use berth_mesh::hub::{HubConfig, HubServer};
        use berth_mesh::{join_hub, HubSyncCacheConfig};
        use berth_project_core::service::folder_service;

        let hub_dir = tempfile::tempdir().expect("hub dir");
        let dev_dir = tempfile::tempdir().expect("dev dir");
        let proj_a = tempfile::tempdir().expect("proj a");
        let proj_b = tempfile::tempdir().expect("proj b");

        let hub = HubServer::start(HubConfig::new(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            hub_dir.path().to_path_buf(),
        ))
        .await
        .expect("start hub");
        let token = hub
            .store()
            .create_token(Some("reconcile-test".into()), Some(3600))
            .expect("create token")
            .token;
        let hub_url = format!("http://{}", hub.api_addr());
        join_hub(dev_dir.path(), &hub_url, &token, "dev-local", "0.42.0")
            .await
            .expect("join hub");

        let engine = HubSyncEngine::open(dev_dir.path(), HubSyncCacheConfig::default())
            .expect("open engine");
        engine.sync_once().await.expect("initial sync");

        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let path_a = proj_a.path().to_string_lossy().into_owned();
        let path_b = proj_b.path().to_string_lossy().into_owned();
        let row_a = folder_service::add_folder(&db.conn, &path_a)
            .await
            .expect("add a");
        let row_b = folder_service::add_folder(&db.conn, &path_b)
            .await
            .expect("add b");

        // 1. 接入 Hub 后自动全量同步本机已注册项目，无需手动勾选共享。
        let first = reconcile_local_device_projects(&db.conn, dev_dir.path(), &engine)
            .await
            .expect("first reconcile");
        assert_eq!(
            first,
            ReconcileSummary {
                upserted: 2,
                deleted: 0,
                skipped: 0,
                conflicts: 0,
            }
        );
        let seq_after_first = engine.status().last_seq;
        assert_eq!(seq_after_first, 2);

        // 2. 二次对齐（无任何变化）：全部跳过，0 网络请求，Hub seq 不增长。
        let second = reconcile_local_device_projects(&db.conn, dev_dir.path(), &engine)
            .await
            .expect("second reconcile");
        assert_eq!(
            second,
            ReconcileSummary {
                upserted: 0,
                deleted: 0,
                skipped: 2,
                conflicts: 0,
            }
        );
        assert_eq!(engine.status().last_seq, seq_after_first);

        // 3. 修改项目别名与置顶状态后对齐：仅更新变更的 1 条，另一条跳过，且元数据字段完整同步。
        folder_service::update_folder_alias(
            &db.conn,
            row_a.id,
            Some("Renamed A".into()),
            true,
            Some(true),
        )
        .await
        .expect("rename and pin a");
        let after_rename = reconcile_local_device_projects(&db.conn, dev_dir.path(), &engine)
            .await
            .expect("reconcile after rename");
        assert_eq!(
            after_rename,
            ReconcileSummary {
                upserted: 1,
                deleted: 0,
                skipped: 1,
                conflicts: 0,
            }
        );
        let synced_a = engine
            .list_catalog(Some(SyncKind::DeviceProject))
            .into_iter()
            .find(|h| h.meta["name"] == json!("Renamed A"))
            .expect("find renamed a");
        assert_eq!(synced_a.meta["spaceName"], json!("Renamed A"));
        assert_eq!(synced_a.meta["isMain"], json!(true));
        assert_eq!(synced_a.meta["pinned"], json!(true));

        // 3b. 再次无变更对齐：仍为 0 写回。
        let after_rename_idle = reconcile_local_device_projects(&db.conn, dev_dir.path(), &engine)
            .await
            .expect("idle after rename");
        assert_eq!(
            after_rename_idle,
            ReconcileSummary {
                upserted: 0,
                deleted: 0,
                skipped: 2,
                conflicts: 0,
            }
        );

        // 4. 删除本地项目记录后对齐：自动软删除 Hub 墓碑，且本地磁盘目录完好保留。
        folder_service::remove_folder(&db.conn, &row_b.path)
            .await
            .expect("remove b");
        let after_remove = reconcile_local_device_projects(&db.conn, dev_dir.path(), &engine)
            .await
            .expect("reconcile after remove");
        assert_eq!(
            after_remove,
            ReconcileSummary {
                upserted: 0,
                deleted: 1,
                skipped: 1,
                conflicts: 0,
            }
        );
        assert!(proj_b.path().is_dir(), "软删除 Hub 条目绝不能删除本机目录");
        assert_eq!(engine.list_catalog(Some(SyncKind::DeviceProject)).len(), 1);

        // 5. R14：重启引擎后，同路径重新添加：携带墓碑 revision 成功重新注册，不冲突。
        let restarted_engine =
            HubSyncEngine::open(dev_dir.path(), HubSyncCacheConfig::default()).expect("reopen");
        restarted_engine.sync_once().await.expect("resync");
        let _row_b_readded = folder_service::add_folder(&db.conn, &path_b)
            .await
            .expect("readd b");
        let after_readd =
            reconcile_local_device_projects(&db.conn, dev_dir.path(), &restarted_engine)
                .await
                .expect("reconcile after readd");
        assert_eq!(
            after_readd,
            ReconcileSummary {
                upserted: 1,
                deleted: 0,
                skipped: 1,
                conflicts: 0,
            }
        );
        assert_eq!(
            restarted_engine
                .list_catalog(Some(SyncKind::DeviceProject))
                .len(),
            2
        );

        // 6. O01：模拟已共享目录暂时不可访问（如外接盘卸载）：绝不误删 Hub 记录，恢复后原 ID 不变。
        let backup_b = proj_b.path().with_extension("unmounted");
        std::fs::rename(proj_b.path(), &backup_b).expect("simulate unmount");
        let during_unmount =
            reconcile_local_device_projects(&db.conn, dev_dir.path(), &restarted_engine)
                .await
                .expect("reconcile during unmount");
        assert_eq!(
            during_unmount,
            ReconcileSummary {
                upserted: 0,
                deleted: 0,
                skipped: 1,
                conflicts: 0,
            }
        );
        assert_eq!(
            restarted_engine
                .list_catalog(Some(SyncKind::DeviceProject))
                .len(),
            2
        );
        std::fs::rename(&backup_b, proj_b.path()).expect("simulate remount");
        let after_remount =
            reconcile_local_device_projects(&db.conn, dev_dir.path(), &restarted_engine)
                .await
                .expect("reconcile after remount");
        assert_eq!(
            after_remount,
            ReconcileSummary {
                upserted: 0,
                deleted: 0,
                skipped: 2,
                conflicts: 0,
            }
        );

        hub.shutdown().await.expect("shutdown hub");
    }

    #[tokio::test]
    async fn mcp_syncs_with_its_scripts_and_comes_along_with_a_pulled_expert() {
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        use berth_mesh::hub::{HubConfig, HubServer};
        use berth_mesh::{join_hub, HubSyncCacheConfig};

        let hub_dir = tempfile::tempdir().expect("hub dir");
        let dev_a_dir = tempfile::tempdir().expect("dev a dir");
        let dev_b_dir = tempfile::tempdir().expect("dev b dir");
        let home_a = tempfile::tempdir().expect("home a");
        let home_b = tempfile::tempdir().expect("home b");
        let hub = HubServer::start(HubConfig::new(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            hub_dir.path().to_path_buf(),
        ))
        .await
        .expect("start hub");
        let token = hub
            .store()
            .create_token(Some("mcp-test".into()), Some(3600))
            .expect("create token")
            .token;
        let hub_url = format!("http://{}", hub.api_addr());
        join_hub(dev_a_dir.path(), &hub_url, &token, "dev-a", "0.42.0")
            .await
            .expect("join a");
        join_hub(dev_b_dir.path(), &hub_url, &token, "dev-b", "0.42.0")
            .await
            .expect("join b");
        let engine_a = HubSyncEngine::open(dev_a_dir.path(), HubSyncCacheConfig::default())
            .expect("open a");
        let engine_b = HubSyncEngine::open(dev_b_dir.path(), HubSyncCacheConfig::default())
            .expect("open b");
        engine_a.sync_once().await.expect("sync a");

        // 设备 A：带密钥的 MCP 和它的脚本目录（含运行日志与字节码），以及引用它的专家。
        let a = home_a.path();
        std::fs::create_dir_all(a.join("mcp/tool/__pycache__")).unwrap();
        std::fs::create_dir_all(a.join("experts")).unwrap();
        std::fs::write(
            a.join("mcp/tool.json"),
            r#"{"command":"python3","args":["${BERTH_HOME}/mcp/tool/server.py"],"env":{"KEY":"secret"}}"#,
        )
        .unwrap();
        std::fs::write(a.join("mcp/tool/server.py"), "print('hi')\n").unwrap();
        std::fs::write(a.join("mcp/tool/calls.jsonl"), "{}\n").unwrap();
        std::fs::write(a.join("mcp/tool/__pycache__/server.pyc"), [0u8, 1, 2]).unwrap();
        std::fs::write(a.join("mcp/keep.json"), r#"{"command":"a-version"}"#).unwrap();
        std::fs::write(
            a.join("experts/dev.json"),
            r#"{"name":"Dev","mcp":["tool","keep"]}"#,
        )
        .unwrap();
        let local_a = list_local_assets_core(a).await.unwrap();
        let hash_a = local_a.mcp.iter().find(|m| m.id == "tool").unwrap().content_hash.clone();
        assert!(hash_a.is_some(), "运行日志和字节码不应让 MCP 无法同步");
        reconcile_local_hub_assets(a, &engine_a).await;

        // 设备 B：已有按本机调过的 keep，拉专家时只补缺的 tool。
        let b = home_b.path();
        std::fs::create_dir_all(b.join("mcp")).unwrap();
        std::fs::write(b.join("mcp/keep.json"), r#"{"command":"b-version"}"#).unwrap();
        engine_b.sync_once().await.expect("sync b");
        let applied = apply_asset_core(b, &engine_b, "expert".into(), "dev".into(), false)
            .await
            .unwrap();
        assert!(applied.written_files.contains(&"mcp/tool.json".to_string()));
        assert!(std::fs::read_to_string(b.join("mcp/tool.json")).unwrap().contains("secret"));
        assert_eq!(std::fs::read_to_string(b.join("mcp/tool/server.py")).unwrap(), "print('hi')\n");
        assert!(!b.join("mcp/tool/calls.jsonl").exists());
        assert_eq!(
            std::fs::read_to_string(b.join("mcp/keep.json")).unwrap(),
            r#"{"command":"b-version"}"#
        );
        // 两台设备内容一致：hash 相同，界面显示已同步而不是「与 Hub 不同」。
        let local_b = list_local_assets_core(b).await.unwrap();
        assert_eq!(local_b.mcp.iter().find(|m| m.id == "tool").unwrap().content_hash, hash_a);
    }

    #[tokio::test]
    async fn publish_provider_generates_unique_id_and_rejects_stale_base_rev() {
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        use berth_mesh::hub::{HubConfig, HubServer};
        use berth_mesh::{join_hub, HubSyncCacheConfig};

        let hub_dir = tempfile::tempdir().expect("hub dir");
        let dev_a_dir = tempfile::tempdir().expect("dev a dir");
        let dev_b_dir = tempfile::tempdir().expect("dev b dir");

        let hub = HubServer::start(HubConfig::new(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            hub_dir.path().to_path_buf(),
        ))
        .await
        .expect("start hub");
        let token = hub
            .store()
            .create_token(Some("r02-test".into()), Some(3600))
            .expect("create token")
            .token;
        let hub_url = format!("http://{}", hub.api_addr());
        join_hub(dev_a_dir.path(), &hub_url, &token, "dev-a", "0.42.0")
            .await
            .expect("join a");
        join_hub(dev_b_dir.path(), &hub_url, &token, "dev-b", "0.42.0")
            .await
            .expect("join b");

        let engine_a = HubSyncEngine::open(dev_a_dir.path(), HubSyncCacheConfig::default())
            .expect("open a");
        let engine_b = HubSyncEngine::open(dev_b_dir.path(), HubSyncCacheConfig::default())
            .expect("open b");
        engine_a.sync_once().await.expect("sync a");
        engine_b.sync_once().await.expect("sync b");

        // 两台设备的本地数据库均只有行号为 1 的不同服务商。
        let db_a = crate::db::test_helpers::fresh_in_memory_db().await;
        let db_b = crate::db::test_helpers::fresh_in_memory_db().await;
        let row_a = model_provider_service::create_with_kind(
            &db_a.conn,
            "Provider A".into(),
            "https://api-a.example.com/v1".into(),
            String::new(),
            String::new(),
            Some("model-a".into()),
            None,
            "custom".into(),
        )
        .await
        .expect("create provider a");
        let row_b = model_provider_service::create_with_kind(
            &db_b.conn,
            "Provider B".into(),
            "https://api-b.example.com/v1".into(),
            String::new(),
            String::new(),
            Some("model-b".into()),
            None,
            "custom".into(),
        )
        .await
        .expect("create provider b");
        assert_eq!(row_a.id, 1);
        assert_eq!(row_b.id, 1);

        // 1. 设备 A 首次发布：生成全局唯一 ID（不是 provider_1）。
        let pub_a = match publish_provider_core(
            &db_a,
            &engine_a,
            row_a.id,
            "shared-pass".into(),
            None,
            None,
            Some("openai".into()),
            None,
            Some(true),
        )
        .await
        .expect("publish a")
        {
            HubSyncWriteResult::Applied { header } => header,
            other => panic!("expected Applied, got {other:?}"),
        };
        assert_ne!(pub_a.id, "provider_1");
        assert_eq!(pub_a.revision, 1);

        // 2. 设备 B 先同步目录再发布本地 id=1 的服务商：绝不覆盖 A，两者并存。
        engine_b.sync_once().await.expect("b sync after a");
        let pub_b = match publish_provider_core(
            &db_b,
            &engine_b,
            row_b.id,
            "shared-pass".into(),
            None,
            None,
            Some("anthropic".into()),
            None,
            Some(true),
        )
        .await
        .expect("publish b")
        {
            HubSyncWriteResult::Applied { header } => header,
            other => panic!("expected Applied, got {other:?}"),
        };
        assert_ne!(pub_b.id, pub_a.id);
        assert_eq!(engine_b.list_catalog(Some(SyncKind::Provider)).len(), 2);

        // 3. 显式更新已有共享条目时：缺省 base_rev 被拒；旧 base_rev=0 返回 Conflict；正确 base_rev=1 成功升至 2。
        assert!(publish_provider_core(
            &db_a,
            &engine_a,
            row_a.id,
            "shared-pass".into(),
            Some(pub_a.id.clone()),
            None,
            None,
            None,
            None,
        )
        .await
        .is_err());

        let conflict = publish_provider_core(
            &db_a,
            &engine_a,
            row_a.id,
            "shared-pass".into(),
            Some(pub_a.id.clone()),
            Some(0),
            None,
            None,
            None,
        )
        .await
        .expect("stale update");
        assert!(matches!(
            conflict,
            HubSyncWriteResult::Conflict { conflict } if conflict.current_rev == 1
        ));

        let updated = publish_provider_core(
            &db_a,
            &engine_a,
            row_a.id,
            "shared-pass".into(),
            Some(pub_a.id.clone()),
            Some(1),
            None,
            None,
            None,
        )
        .await
        .expect("valid update");
        assert!(matches!(
            updated,
            HubSyncWriteResult::Applied { header } if header.revision == 2
        ));

        hub.shutdown().await.expect("shutdown hub");
    }

    #[tokio::test]
    async fn import_local_assets_supports_dry_run_idempotency_exclusions_and_preserves_files() {
        use berth_mesh::hub::{HubConfig, HubServer};
        use berth_mesh::{join_hub, HubSyncCacheConfig};
        use berth_project_core::local_import::LocalImportAction;

        let hub_dir = tempfile::tempdir().expect("hub dir");
        let dev_dir = tempfile::tempdir().expect("dev dir");
        let source_dir = tempfile::tempdir().expect("source dir");

        for dir in ["knowledge/architecture", "spaces/7/knowledge", "personal", "memory"] {
            std::fs::create_dir_all(source_dir.path().join(dir)).unwrap();
        }
        let k_path = source_dir.path().join("knowledge/architecture/sync.md");
        let m_path = source_dir.path().join("spaces/7/knowledge/sync.md");
        let e_path = source_dir.path().join("personal/example.md");
        std::fs::write(&k_path, "# Sync Architecture\nThree-layer light sync.").unwrap();
        std::fs::write(&m_path, "# Memory\nPrefer concise Chinese comments.").unwrap();
        std::fs::write(&e_path, "---\ntitle: Todo\ntype: 提醒\n---\nDetails").unwrap();
        std::fs::write(source_dir.path().join("memory/private.md"), "ignore").unwrap();

        // 构造应被严格排除的目录、隐藏/密钥/二进制/超大文件。
        for excluded_dir in [
            "spaces/repo",
            "skills/demo",
            "plugins/foo",
            "state",
            "backups",
            "logs",
            "run",
            "credentials",
        ] {
            let p = source_dir.path().join(excluded_dir);
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join("note.md"), "should never be imported").unwrap();
        }
        std::fs::write(source_dir.path().join("knowledge/.env"), "API_KEY=secret").unwrap();
        std::fs::write(
            source_dir.path().join("knowledge/api_secret_token.txt"),
            "sk-live-secret",
        )
        .unwrap();
        std::fs::write(
            source_dir.path().join("knowledge/binary.md"),
            [0_u8, 1, 2, 3, 255],
        )
        .unwrap();
        std::fs::write(
            source_dir.path().join("knowledge/huge.md"),
            "x".repeat((berth_project_core::local_import::MAX_LOCAL_IMPORT_FILE_BYTES + 16) as usize),
        )
        .unwrap();

        let api_bind: std::net::SocketAddr = "127.0.0.1:0".parse().unwrap();
        let relay_bind: std::net::SocketAddr = "127.0.0.1:0".parse().unwrap();
        let hub = HubServer::start(HubConfig::new(
            api_bind,
            relay_bind,
            hub_dir.path().to_path_buf(),
        ))
        .await
        .expect("start hub");
        let token = hub
            .store()
            .create_token(Some("import-test".into()), None)
            .unwrap()
            .token;
        let hub_url = format!("http://{}", hub.api_addr());

        join_hub(dev_dir.path(), &hub_url, &token, "dev-import", "0.42.0")
            .await
            .expect("join hub");
        let engine = HubSyncEngine::open(dev_dir.path(), HubSyncCacheConfig::default()).unwrap();
        engine.sync_once().await.expect("initial sync");

        // 1. dry-run：准确盘点 3 条待新建轻资产、排除非法文件，且对 Hub 零写入。
        let dry = import_local_assets_core(
            source_dir.path(),
            &engine,
            true,
            None,
        )
        .await
        .expect("dry run");
        assert!(dry.dry_run);
        assert_eq!(dry.total_files, 3);
        assert_eq!(dry.created, 3);
        assert_eq!(dry.updated, 0);
        assert_eq!(dry.skipped, 0);
        assert!(dry.excluded >= 4);
        assert!(engine.list_catalog(None).is_empty(), "dry-run 绝不能写入 Hub");

        // 2. 正式导入：写入 3 条记录（知识和待办）。
        let first = import_local_assets_core(
            source_dir.path(),
            &engine,
            false,
            Some(dry.preview.clone()),
        )
        .await
        .expect("first import");
        assert!(!first.dry_run);
        assert_eq!(first.created, 3);
        assert_eq!(first.updated, 0);
        assert_eq!(first.skipped, 0);
        assert_eq!(engine.list_catalog(Some(SyncKind::Knowledge)).len(), 2);
        assert_eq!(engine.list_catalog(Some(SyncKind::Memory)).len(), 0);
        assert_eq!(engine.list_catalog(Some(SyncKind::Todo)).len(), 1);

        // 3. 再次执行导入：完全幂等，全部 skipped，0 重复条目。
        let second = import_local_assets_core(
            source_dir.path(),
            &engine,
            false,
            Some(dry.preview.clone()),
        )
        .await
        .expect("second import");
        assert_eq!(second.created, 0);
        assert_eq!(second.updated, 0);
        assert_eq!(second.skipped, 3);
        assert!(second
            .entries
            .iter()
            .all(|e| e.action == LocalImportAction::Skip));
        assert_eq!(engine.list_catalog(None).len(), 3);

        // 4. 修改其中一个本地文件后重跑：也不覆盖 Hub 已有内容。
        std::fs::write(&m_path, "# Memory\nUpdated preference v2.").unwrap();
        let refreshed = import_local_assets_core(source_dir.path(), &engine, true, None).await.unwrap();
        let third = import_local_assets_core(
            source_dir.path(),
            &engine,
            false,
            Some(refreshed.preview),
        )
        .await
        .expect("third import");
        assert_eq!(third.created, 0);
        assert_eq!(third.updated, 0);
        assert_eq!(third.skipped, 3);

        // 5. 校验所有本地原文件完好无损。
        assert_eq!(
            std::fs::read_to_string(&k_path).unwrap(),
            "# Sync Architecture\nThree-layer light sync."
        );
        assert_eq!(
            std::fs::read_to_string(&m_path).unwrap(),
            "# Memory\nUpdated preference v2."
        );
        assert_eq!(
            std::fs::read_to_string(&e_path).unwrap(),
            "---\ntitle: Todo\ntype: 提醒\n---\nDetails"
        );

        hub.shutdown().await.expect("shutdown hub");
    }

    #[test]
    fn r12_shared_folder_ids_default_empty_and_persist_explicit_selection() {
        let dir = tempfile::tempdir().expect("tempdir");

        // 默认空集：不会自动共享任何历史或未勾选项目。
        assert!(load_shared_folder_ids(dir.path()).is_empty());

        // 仅显式加入的项目 A（ID=10）持久化，私有项目 B（ID=20）与非法 ID 不在其中。
        let mut set = BTreeSet::new();
        set.insert(10);
        set.insert(0);
        set.insert(-3);
        save_shared_folder_ids(dir.path(), &set).expect("save shared folders");

        let loaded = load_shared_folder_ids(dir.path());
        assert_eq!(loaded, BTreeSet::from([10]));
        assert!(!loaded.contains(&20));

        // 取消勾选后恢复空集。
        save_shared_folder_ids(dir.path(), &BTreeSet::new()).expect("clear shared folders");
        assert!(load_shared_folder_ids(dir.path()).is_empty());

        // 配置文件损坏时安全回退为空集，不阻塞启动。
        std::fs::write(dir.path().join(HUB_SHARED_FOLDERS_FILE), "{broken json").unwrap();
        assert!(load_shared_folder_ids(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn single_flight_gate_coalesces_concurrent_triggers_and_reruns_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::sync::Notify;

        let gate = Arc::new(SingleFlightGate::<usize>::new());
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let run_count = Arc::new(AtomicUsize::new(0));
        let observed = Arc::new(Mutex::new(Vec::<usize>::new()));
        let first_started = Arc::new(Notify::new());
        let release_first = Arc::new(Notify::new());
        let second_done = Arc::new(Notify::new());

        let make_runner = || {
            let active = Arc::clone(&active);
            let max_active = Arc::clone(&max_active);
            let run_count = Arc::clone(&run_count);
            let observed = Arc::clone(&observed);
            let first_started = Arc::clone(&first_started);
            let release_first = Arc::clone(&release_first);
            let second_done = Arc::clone(&second_done);
            move |req: usize| {
                let active = Arc::clone(&active);
                let max_active = Arc::clone(&max_active);
                let run_count = Arc::clone(&run_count);
                let observed = Arc::clone(&observed);
                let first_started = Arc::clone(&first_started);
                let release_first = Arc::clone(&release_first);
                let second_done = Arc::clone(&second_done);
                async move {
                    let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_active.fetch_max(cur, Ordering::SeqCst);
                    observed.lock().unwrap().push(req);
                    let nth = run_count.fetch_add(1, Ordering::SeqCst) + 1;
                    if nth == 1 {
                        first_started.notify_one();
                        release_first.notified().await;
                    }
                    active.fetch_sub(1, Ordering::SeqCst);
                    if nth == 2 {
                        second_done.notify_one();
                    }
                }
            }
        };

        assert!(gate.trigger(1, make_runner()));
        first_started.notified().await;

        // 运行期间连续触发 3 次：全部合并为 dirty，只保留最新一次，不并发双跑。
        assert!(!gate.trigger(2, make_runner()));
        assert!(!gate.trigger(3, make_runner()));
        assert!(!gate.trigger(4, make_runner()));

        release_first.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(2), second_done.notified())
            .await
            .expect("dirty rerun should complete");

        // 等待门控循环退出并清空 running 标志，避免多线程运行时下的竞态。
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while gate.is_running() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("gate should become idle");

        assert_eq!(max_active.load(Ordering::SeqCst), 1);
        assert_eq!(run_count.load(Ordering::SeqCst), 2);
        assert_eq!(*observed.lock().unwrap(), vec![1, 4]);

        // 空闲后再次触发应能正常启动新一轮。
        let third_done = Arc::new(Notify::new());
        let third_done_clone = Arc::clone(&third_done);
        let run_count_clone = Arc::clone(&run_count);
        assert!(gate.trigger(5, move |_| {
            let third_done = Arc::clone(&third_done_clone);
            let run_count = Arc::clone(&run_count_clone);
            async move {
                run_count.fetch_add(1, Ordering::SeqCst);
                third_done.notify_one();
            }
        }));
        tokio::time::timeout(std::time::Duration::from_secs(2), third_done.notified())
            .await
            .expect("third run should complete");
        assert_eq!(run_count.load(Ordering::SeqCst), 3);
    }
}
