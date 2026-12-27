//! 模型服务商 Hub 透明同步：已加入组网时 Hub 作为唯一权威源，本机仅做自动投影缓存。
//!
//! 职责边界：
//! - 未配置 Hub（单机模式）：不介入，维持纯本机数据库读写。
//! - 已配置 Hub（组网模式）：
//!   - 共享的服务商只有管理端能改；普通设备只读，自己没上云的存量条目仍可在本机改。
//!   - 写路径（增/改/删）：必须在 Hub 在线时直写 Hub（`SyncKind::Provider`，明文 JSON，无口令），
//!     以本机看到的那一版为基准；别的设备先改过就报错并换成最新内容，不覆盖。
//!   - 读/推路径（`reconcile`）：目录追平、上线或 `Change(Provider)` 时把 Hub 内容整份投影到本机，
//!     管理端没上云的存量自动迁移一次；投影变更后发 `model-providers:changed` 通知前端。
//!
//! 哪一行对应 Hub 上哪条、投影到哪一版，记在该行自己的 `hub_id` / `hub_revision` 里。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, OnceLock};

use berth_mesh::protocol::{SyncItemHeader, SyncKind};
use berth_mesh::{HubSyncEngine, HubSyncWriteResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::app_error::AppCommandError;
use crate::commands::model_provider::{
    create_model_provider_core, delete_model_provider_core, list_model_providers_core,
    update_model_provider_and_refresh, update_model_provider_core,
};
use crate::db::service::model_provider_service;
use crate::db::AppDatabase;
use crate::event_bridge::{emit_event, EventEmitter};
use crate::model_provider::secrets;
use crate::models::model_provider::{ModelProviderInfo, ProviderOverlayInfo};
use berth_project_core::entities::model_provider;

/// 服务商列表变更事件名（本机投影因 Hub 同步发生变化时通知前端刷新）。
pub const EVENT_MODEL_PROVIDERS_CHANGED: &str = "model-providers:changed";

const PAYLOAD_VERSION: u32 = 2;

/// 序列化 Hub 同步写/拉操作，避免写路径与后台 `Change` 推送并发竞态。
fn sync_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 存放在 Hub 上的完整模型服务商配置（明文，信任私人组网 Hub）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct HubProviderPayload {
    version: u32,
    name: String,
    api_url: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    agent_type: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    website: Option<String>,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    discovery_json: Option<String>,
    #[serde(default)]
    agent_allowlist: Vec<String>,
    #[serde(default)]
    overlays: Vec<ProviderOverlayInfo>,
}

impl HubProviderPayload {
    fn from_info(info: &ModelProviderInfo) -> Self {
        Self {
            version: PAYLOAD_VERSION,
            name: info.name.clone(),
            api_url: info.api_url.clone(),
            api_key: info.api_key.clone(),
            agent_type: info.agent_type.clone(),
            model: info.model.clone(),
            website: info.website.clone(),
            kind: info.kind.clone(),
            discovery_json: info.discovery_json.clone(),
            agent_allowlist: info.agent_allowlist.clone(),
            overlays: info.overlays.clone(),
        }
    }
}

fn build_meta(info: &ModelProviderInfo) -> Value {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let base_url = info.api_url.trim();
    json!({
        "name": info.name,
        "providerType": if info.kind.trim().is_empty() { "custom" } else { info.kind.as_str() },
        "baseUrl": if base_url.is_empty() { Value::Null } else { Value::String(base_url.to_string()) },
        "enabled": true,
        "updatedAt": now_ms,
    })
}

async fn put(
    engine: &HubSyncEngine,
    hub_id: &str,
    base_rev: u64,
    info: &ModelProviderInfo,
) -> Result<HubSyncWriteResult, AppCommandError> {
    let body = serde_json::to_value(HubProviderPayload::from_info(info))
        .map_err(|err| AppCommandError::task_execution_failed(format!("序列化服务商失败: {err}")))?;
    engine
        .put_item(SyncKind::Provider, hub_id, base_rev, build_meta(info), body)
        .await
        .map_err(|err| AppCommandError::network(format!("写入 Hub 服务商失败: {err}")))
}

fn conflict_error() -> AppCommandError {
    AppCommandError::network("这个服务商刚被其他设备改过，已换成最新内容，请核对后重试")
}

/// 用 Hub 的内容整份覆盖本机一行（没有就新建）：Hub 上清空的字段本机也要清空。
/// `hub_id` / `hub_revision` 最后才写，中途失败时下次还会重来。
async fn project(
    db: &AppDatabase,
    local_id: Option<i32>,
    payload: HubProviderPayload,
    hub: Option<(&str, u64)>,
    emitter: &EventEmitter,
) -> Result<i32, AppCommandError> {
    let id = match local_id {
        Some(id) => id,
        None => {
            create_model_provider_core(
                db,
                payload.name.clone(),
                payload.api_url.clone(),
                String::new(),
                payload.agent_type.clone(),
                None,
                None,
                None,
                Some(payload.kind.clone()),
                None,
                None,
            )
            .await?
            .id
        }
    };
    update_model_provider_core(
        db,
        id,
        Some(payload.name),
        Some(payload.api_url),
        Some(payload.api_key.clone()),
        None,
        Some(payload.model.clone().unwrap_or_default()),
        None,
        Some(payload.agent_allowlist),
        Some(payload.overlays),
        Some(payload.kind),
        payload.discovery_json.clone(),
        emitter,
    )
    .await?;
    if payload.api_key.trim().is_empty() {
        secrets::delete_api_key(id).await.map_err(AppCommandError::invalid_input)?;
    }
    if payload.discovery_json.is_none() {
        secrets::delete_discovery_secrets(id).await.map_err(AppCommandError::invalid_input)?;
    }
    model_provider_service::finish_projection(
        &db.conn,
        id,
        payload.agent_type,
        payload.website,
        payload.discovery_json.is_none(),
        hub.map(|(hub_id, revision)| (hub_id.to_owned(), revision as i64)),
    )
    .await
    .map_err(AppCommandError::from)?;
    crate::model_provider::usage::cache_invalidate(&format!("provider:{id}"));
    Ok(id)
}

/// 本机不是管理端：共享的服务商只能用、不能改。
fn is_member_only(engine: &HubSyncEngine) -> bool {
    let status = engine.status();
    status.configured && !status.can_configure
}

/// 新建（含导入）服务商前的检查：普通设备不能往共享配置里加东西。
pub fn require_can_configure(engine: &HubSyncEngine) -> Result<(), AppCommandError> {
    if is_member_only(engine) {
        return Err(AppCommandError::permission_denied(
            "只有管理设备能修改共享的模型服务商配置",
        ));
    }
    Ok(())
}

/// 这次写入要不要经过 Hub。`existing` 为 `None` 表示新建，否则是被改那行的 `hub_id`。
/// 普通设备上没关联 Hub 的存量条目仍归本机，改和删只动本机。
fn writes_to_hub(
    engine: &HubSyncEngine,
    existing: Option<Option<&str>>,
) -> Result<bool, AppCommandError> {
    if is_member_only(engine) {
        if existing == Some(None) {
            return Ok(false);
        }
        require_can_configure(engine)?;
    }
    let status = engine.status();
    if !status.configured {
        return Ok(false);
    }
    if !status.online {
        return Err(AppCommandError::network(
            "Hub 当前离线，无法修改共享模型服务商配置",
        ));
    }
    Ok(true)
}

/// 标出本机不能改的共享条目，界面据此只读。
pub fn mark_read_only(engine: &HubSyncEngine, rows: &mut [ModelProviderInfo]) {
    let member_only = is_member_only(engine);
    for row in rows {
        row.read_only = member_only && row.hub_id.is_some();
    }
}

async fn load(db: &AppDatabase, id: i32) -> Result<ModelProviderInfo, AppCommandError> {
    list_model_providers_core(db, true)
        .await?
        .into_iter()
        .find(|row| row.id == id)
        .ok_or_else(|| AppCommandError::not_found(format!("model provider not found: {id}")))
}

/// 新建服务商：已连 Hub 时直写 Hub 并维护本机投影；未配置 Hub 时纯本机写入。
#[allow(clippy::too_many_arguments)]
pub async fn create_provider(
    core: &crate::Core,
    name: String,
    api_url: String,
    api_key: String,
    agent_type: String,
    model: Option<String>,
    website: Option<String>,
    agent_allowlist: Option<Vec<String>>,
    kind: Option<String>,
    overlays: Option<Vec<ProviderOverlayInfo>>,
    discovery_json: Option<String>,
) -> Result<ModelProviderInfo, AppCommandError> {
    let _guard = sync_lock().lock().await;
    let hub_active = writes_to_hub(&core.hub_sync, None)?;

    let created = create_model_provider_core(
        &core.db,
        name,
        api_url,
        api_key,
        agent_type,
        model,
        website,
        agent_allowlist,
        kind,
        overlays,
        discovery_json,
    )
    .await?;

    if hub_active {
        let hub_id = format!("provider_{}", uuid::Uuid::new_v4());
        let written = match put(&core.hub_sync, &hub_id, 0, &created).await {
            Ok(HubSyncWriteResult::Applied { header }) => Ok(header.revision),
            Ok(HubSyncWriteResult::Conflict { .. }) => Err(conflict_error()),
            Err(err) => Err(err),
        };
        match written {
            Ok(revision) => {
                model_provider_service::set_hub_link(
                    &core.db.conn,
                    created.id,
                    Some((hub_id, revision as i64)),
                )
                .await
                .map_err(AppCommandError::from)?;
            }
            Err(err) => {
                // Hub 写入失败时回滚本机投影，保持单权威源一致。
                let _ = delete_model_provider_core(&core.db, created.id).await;
                return Err(err);
            }
        }
    }

    emit_event(&core.emitter, "provider-usage:changed", created.id);
    Ok(created)
}

/// 更新服务商：已连 Hub 时直写 Hub 并同步本机投影；未配置 Hub 时纯本机写入。
#[allow(clippy::too_many_arguments)]
pub async fn update_provider(
    core: &crate::Core,
    id: i32,
    name: Option<String>,
    api_url: Option<String>,
    api_key: Option<String>,
    agent_type: Option<String>,
    model: Option<String>,
    website: Option<String>,
    agent_allowlist: Option<Vec<String>>,
    overlays: Option<Vec<ProviderOverlayInfo>>,
    kind: Option<String>,
    discovery_json: Option<String>,
) -> Result<ModelProviderInfo, AppCommandError> {
    let guard = sync_lock().lock().await;
    let before = load(&core.db, id).await?;
    let hub_active = writes_to_hub(&core.hub_sync, Some(before.hub_id.as_deref()))?;

    let updated = update_model_provider_and_refresh(
        &core.db,
        id,
        name,
        api_url,
        api_key,
        agent_type,
        model,
        website,
        agent_allowlist,
        overlays,
        kind,
        discovery_json,
        &core.emitter,
    )
    .await?;

    if !hub_active {
        return Ok(updated);
    }
    let (hub_id, base_rev) = match before.hub_id.clone() {
        // 以界面上看到的那一版为基准：别的设备改过而本机还没收到时，要冲突而不是覆盖。
        Some(hub_id) => (hub_id, before.hub_revision.unwrap_or(0) as u64),
        None => (format!("provider_{}", uuid::Uuid::new_v4()), 0),
    };
    let error = match put(&core.hub_sync, &hub_id, base_rev, &updated).await {
        Ok(HubSyncWriteResult::Applied { header }) => {
            model_provider_service::set_hub_link(
                &core.db.conn,
                id,
                Some((hub_id, header.revision as i64)),
            )
            .await
            .map_err(AppCommandError::from)?;
            return Ok(updated);
        }
        Ok(HubSyncWriteResult::Conflict { .. }) => conflict_error(),
        Err(err) => err,
    };
    // Hub 没收下：本机退回更新前的内容，再取一次最新的。
    let link = before.hub_id.as_deref().map(|hub| (hub, base_rev));
    project(&core.db, Some(id), HubProviderPayload::from_info(&before), link, &core.emitter).await?;
    drop(guard);
    refresh(core).await;
    Err(error)
}

/// 写入被拒后追平目录并重新投影，让界面看到最新内容。
async fn refresh(core: &crate::Core) {
    let _ = core.hub_sync.sync_once().await;
    if let Err(err) =
        reconcile(&core.db.conn, &core.data_dir, &core.hub_sync, &core.emitter).await
    {
        tracing::warn!("[hub_sync] 重新读取共享服务商失败: {err}");
    }
}

/// 删除服务商：已连 Hub 时先删 Hub 条目再删本机投影；未配置 Hub 时纯本机删除。
pub async fn delete_provider(core: &crate::Core, id: i32) -> Result<(), AppCommandError> {
    let guard = sync_lock().lock().await;
    let row = load(&core.db, id).await?;
    let hub_active = writes_to_hub(&core.hub_sync, Some(row.hub_id.as_deref()))?;

    if let (true, Some(hub_id)) = (hub_active, row.hub_id.as_deref()) {
        let base_rev = row.hub_revision.unwrap_or(0) as u64;
        let result = core
            .hub_sync
            .delete_item(SyncKind::Provider, hub_id, base_rev)
            .await
            .map_err(|err| AppCommandError::network(format!("删除 Hub 服务商失败: {err}")))?;
        // 别的设备已经删掉的，本机跟着删即可。
        if matches!(&result, HubSyncWriteResult::Conflict { conflict } if !conflict.deleted) {
            drop(guard);
            refresh(core).await;
            return Err(conflict_error());
        }
        crate::hub_settings::forget_provider(&core.hub_sync, hub_id).await;
    }

    delete_model_provider_core(&core.db, id).await?;
    emit_event(&core.emitter, "provider-usage:changed", id);
    Ok(())
}

/// 0.46 之前的对应关系存在单独的文件里，会和数据库错位。逐条核对后并进数据库，然后删掉文件。
///
/// 对得上的沿用；版本相同而名称、地址对不上的是错位的旧缓存，Hub 上有同名同址的就删掉（随后按 Hub 重建）。
/// 文件没记是哪个 Hub 的：现在这个 Hub 从没有过的（删掉的会留墓碑）是换网前的，留在本机自管。
async fn adopt_legacy_links(
    db: &AppDatabase,
    data_dir: &Path,
    engine: &HubSyncEngine,
    catalog: &[SyncItemHeader],
) -> Result<(), AppCommandError> {
    #[derive(Deserialize)]
    struct Link {
        local_id: i32,
        revision: u64,
    }
    let path = data_dir.join("hub-sync").join("provider-links.json");
    let Ok(raw) = std::fs::read(&path) else {
        return Ok(());
    };
    let links: HashMap<String, Link> = serde_json::from_slice(&raw).unwrap_or_default();
    let mut rows: HashMap<i32, _> = model_provider_service::list_all(&db.conn)
        .await
        .map_err(AppCommandError::from)?
        .into_iter()
        .filter(|row| row.hub_id.is_none())
        .map(|row| (row.id, row))
        .collect();
    let mut misplaced = Vec::new();
    for (hub_id, link) in links {
        let Some(row) = rows.remove(&link.local_id) else {
            continue;
        };
        let header = catalog.iter().find(|header| header.id == hub_id);
        if header.is_some_and(|h| h.revision == link.revision && !same_entry(h, &row)) {
            misplaced.push(row);
            continue;
        }
        if header.is_none() {
            // 核实不了就报错，文件留着下次再来。
            let read = engine
                .get_item(SyncKind::Provider, &hub_id)
                .await
                .map_err(|err| AppCommandError::network(format!("核实旧的服务商对应关系失败: {err}")))?;
            if read.item.is_none() && engine.catalog_header(SyncKind::Provider, &hub_id).is_none() {
                continue;
            }
        }
        // 版本记 0：旧版投影会漏掉被清空的字段，重新投影一次。
        model_provider_service::set_hub_link(&db.conn, row.id, Some((hub_id, 0)))
            .await
            .map_err(AppCommandError::from)?;
    }
    for row in misplaced {
        if catalog.iter().any(|header| same_entry(header, &row)) {
            tracing::warn!("[hub_sync] 服务商 `{}`({}) 对应错了，按 Hub 重建", row.name, row.id);
            delete_model_provider_core(db, row.id).await?;
        }
    }
    std::fs::remove_file(&path).map_err(AppCommandError::io)
}

/// 目录头与本机这行是不是同一个服务商（名称、地址都一样）。
fn same_entry(header: &SyncItemHeader, row: &model_provider::Model) -> bool {
    header.meta["name"].as_str().unwrap_or_default().trim() == row.name.trim()
        && header.meta["baseUrl"].as_str().unwrap_or_default().trim() == row.api_url.trim()
}

/// 把本机服务商对齐到 Hub：Hub 上的整份投影到本机，Hub 上没有的缓存删掉，
/// 管理端没上云的存量迁移到 Hub。返回本机有没有变化。
pub async fn reconcile(
    conn: &sea_orm::DatabaseConnection,
    data_dir: &Path,
    engine: &Arc<HubSyncEngine>,
    emitter: &EventEmitter,
) -> Result<bool, String> {
    let _guard = sync_lock().lock().await;
    let db = AppDatabase { conn: conn.clone() };
    let changed = reconcile_locked(&db, data_dir, engine, emitter)
        .await
        .map_err(|err| err.to_string())?;
    if changed {
        emit_event(emitter, EVENT_MODEL_PROVIDERS_CHANGED, ());
        emit_event(emitter, "provider-usage:changed", 0i32);
    }
    Ok(changed)
}

async fn reconcile_locked(
    db: &AppDatabase,
    data_dir: &Path,
    engine: &HubSyncEngine,
    emitter: &EventEmitter,
) -> Result<bool, AppCommandError> {
    crate::hub_cache::follow_hub(&db.conn, engine)
        .await
        .map_err(AppCommandError::from)?;
    let status = engine.status();
    // 离线或凭据失效时目录可能不全（失效时是空的），不能据此删本机的。
    if !status.configured || !status.online {
        return Ok(false);
    }
    let catalog = engine.list_catalog(Some(SyncKind::Provider));
    adopt_legacy_links(db, data_dir, engine, &catalog).await?;

    let mut rows = model_provider_service::list_all(&db.conn)
        .await
        .map_err(AppCommandError::from)?;
    rows.retain(|row| row.kind != model_provider::KIND_OFFICIAL);
    let mut changed = false;
    let mut complete = true;

    for header in &catalog {
        let cached = rows.iter().find(|row| row.hub_id.as_deref() == Some(&header.id));
        if cached.is_some_and(|row| {
            row.hub_revision == Some(header.revision as i64) && same_entry(header, row)
        }) {
            continue;
        }
        let item = match engine.get_item(SyncKind::Provider, &header.id).await {
            Ok(read) => read.item.filter(|item| !item.deleted),
            Err(err) => {
                tracing::warn!("[hub_sync] 读取共享服务商 `{}` 失败，下次再试: {err}", header.id);
                complete = false;
                continue;
            }
        };
        let Some(item) = item else {
            continue;
        };
        // 旧版口令加密的条目读不了，跳过。
        let Ok(mut payload) = serde_json::from_value::<HubProviderPayload>(item.body) else {
            tracing::debug!("[hub_sync] 共享服务商 `{}` 不是明文格式，跳过", header.id);
            continue;
        };
        let target = match cached {
            Some(row) => Some(row.id),
            // 入网前就有的同一个服务商（密钥也相同）直接归 Hub 管，不重复建。
            None => find_same_local(db, &rows, header, &payload).await?,
        };
        let mut revision = item.revision;
        // 0.45 有的条目上传时没带密钥。第一次接管时本机有就补上去，不能拿空的清掉本机的；
        // 普通设备写不了，保持原样，等管理端补齐。
        let first = cached.is_none_or(|row| row.hub_revision == Some(0));
        if let Some(id) = target.filter(|_| first) {
            let local = load(db, id).await?;
            let mut filled = payload.clone();
            if filled.api_key.trim().is_empty() {
                filled.api_key = local.api_key;
            }
            if let (Some(hub), Some(local)) = (&payload.discovery_json, &local.discovery_json) {
                filled.discovery_json =
                    secrets::fill_blank_keys(hub, local).or(filled.discovery_json);
            }
            if filled != payload {
                if !status.can_configure {
                    continue;
                }
                let body = serde_json::to_value(&filled).map_err(|err| {
                    AppCommandError::task_execution_failed(format!("序列化服务商失败: {err}"))
                })?;
                match engine
                    .put_item(SyncKind::Provider, &header.id, revision, header.meta.clone(), body)
                    .await
                {
                    Ok(HubSyncWriteResult::Applied { header }) => revision = header.revision,
                    _ => {
                        tracing::warn!("[hub_sync] 补上共享服务商 `{}` 的密钥失败，下次再试", header.id);
                        complete = false;
                        continue;
                    }
                }
                payload = filled;
            }
        }
        match project(db, target, payload, Some((&header.id, revision)), emitter).await {
            Ok(id) => {
                rows.retain(|row| row.id != id);
                changed = true;
            }
            Err(err) => {
                tracing::warn!("[hub_sync] 投影服务商 `{}` 到本机失败: {err}", header.id);
                complete = false;
            }
        }
    }

    // 目录里没有的缓存多半是在 Hub 上被删了；会话刚切换时目录也是空的，逐条核实过才删本机的。
    let live: HashSet<&str> = catalog.iter().map(|header| header.id.as_str()).collect();
    for row in &rows {
        let Some(hub_id) = row.hub_id.as_deref().filter(|hub_id| !live.contains(hub_id)) else {
            continue;
        };
        let gone = engine
            .get_item(SyncKind::Provider, hub_id)
            .await
            .is_ok_and(|read| read.item.is_none_or(|item| item.deleted));
        if gone {
            delete_model_provider_core(db, row.id).await?;
            changed = true;
        }
    }

    // 管理端把没上云的存量迁移上去；Hub 的内容没读全时先不传，免得把已有的再传一份。
    if complete && status.can_configure {
        for row in rows.iter().filter(|row| row.hub_id.is_none()) {
            let info = load(db, row.id).await?;
            let hub_id = format!("provider_{}", uuid::Uuid::new_v4());
            match put(engine, &hub_id, 0, &info).await {
                Ok(HubSyncWriteResult::Applied { header }) => {
                    let link = Some((hub_id, header.revision as i64));
                    model_provider_service::set_hub_link(&db.conn, row.id, link)
                        .await
                        .map_err(AppCommandError::from)?;
                    changed = true;
                }
                Ok(HubSyncWriteResult::Conflict { .. }) => {}
                Err(err) => {
                    tracing::warn!("[hub_sync] 上传本机服务商 `{}` 失败: {err}", row.name);
                }
            }
        }
    }
    Ok(changed)
}

/// 没关联 Hub 的本机行里，与这条内容是同一个的：名称、地址、密钥都相同，或有一边没填密钥。
async fn find_same_local(
    db: &AppDatabase,
    rows: &[model_provider::Model],
    header: &SyncItemHeader,
    payload: &HubProviderPayload,
) -> Result<Option<i32>, AppCommandError> {
    for row in rows.iter().filter(|row| row.hub_id.is_none() && same_entry(header, row)) {
        let key = secrets::load_api_key(&db.conn, row).await.map_err(AppCommandError::from)?;
        if key.trim().is_empty() || payload.api_key.trim().is_empty() || key == payload.api_key {
            return Ok(Some(row.id));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_rejects_legacy_encrypted_envelope() {
        let legacy = json!({
            "scheme": "argon2id-xchacha20poly1305-v1",
            "saltB64": "abc",
            "nonceB64": "def",
            "ciphertextB64": "ghi"
        });
        assert!(serde_json::from_value::<HubProviderPayload>(legacy).is_err());

        let modern = json!({
            "version": PAYLOAD_VERSION,
            "name": "OpenAI",
            "api_url": "https://api.openai.com/v1",
            "api_key": "sk-test",
            "kind": "custom"
        });
        let parsed: HubProviderPayload = serde_json::from_value(modern).unwrap();
        assert_eq!(parsed.name, "OpenAI");
        assert_eq!(parsed.api_key, "sk-test");
    }

    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::{join_hub, HubSyncCacheConfig};

    /// 临时守望节点上的一台设备；凭据写进隔离的 `BERTH_DATA_DIR`。
    struct Device {
        _guard: std::sync::MutexGuard<'static, ()>,
        hub: HubServer,
        dir: tempfile::TempDir,
        _hub_dir: tempfile::TempDir,
        node_id: String,
        engine: Arc<HubSyncEngine>,
        db: AppDatabase,
    }

    impl Device {
        async fn join(controller: bool) -> Self {
            let guard = crate::tool::path::TEST_ENV_LOCK
                .get_or_init(|| std::sync::Mutex::new(()))
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let local = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
            let hub_dir = tempfile::tempdir().unwrap();
            let hub = HubServer::start(HubConfig::new(local, local, hub_dir.path().to_path_buf()))
                .await
                .unwrap();
            let token = hub.store().create_token(None, Some(600)).unwrap().token;
            let url = format!("http://{}", hub.api_addr());
            let dir = tempfile::tempdir().unwrap();
            std::env::set_var("BERTH_DATA_DIR", dir.path());
            let (identity, _) =
                join_hub(dir.path(), &url, &token, "device", "0.46.0").await.unwrap();
            let node_id = identity.node_id().to_string();
            hub.store().set_controller(&node_id, controller).unwrap();
            let engine =
                Arc::new(HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).unwrap());
            engine.sync_once().await.unwrap();
            let db = crate::db::test_helpers::fresh_in_memory_db().await;
            Self { _guard: guard, hub, dir, _hub_dir: hub_dir, node_id, engine, db }
        }

        async fn local(&self, name: &str, key: &str) -> i32 {
            create_model_provider_core(
                &self.db, name.into(), format!("https://{name}.example/v1"), key.into(),
                String::new(), None, None, None, None, None, None,
            )
            .await
            .unwrap()
            .id
        }

        async fn sync(&self) {
            self.engine.sync_once().await.unwrap();
            reconcile(&self.db.conn, self.dir.path(), &self.engine, &EventEmitter::Noop)
                .await
                .unwrap();
        }

        async fn rows(&self) -> Vec<ModelProviderInfo> {
            list_model_providers_core(&self.db, true).await.unwrap()
        }

        /// 另一台设备直接改 Hub。
        async fn write(&self, hub_id: &str, base_rev: u64, payload: &HubProviderPayload) {
            let meta = json!({ "name": payload.name, "baseUrl": payload.api_url });
            let body = serde_json::to_value(payload).unwrap();
            let result =
                self.engine.put_item(SyncKind::Provider, hub_id, base_rev, meta, body).await.unwrap();
            assert!(matches!(result, HubSyncWriteResult::Applied { .. }));
        }
    }

    impl Drop for Device {
        fn drop(&mut self) {
            std::env::remove_var("BERTH_DATA_DIR");
        }
    }

    fn payload(name: &str, key: &str) -> HubProviderPayload {
        serde_json::from_value(json!({
            "version": PAYLOAD_VERSION, "name": name, "kind": "custom", "api_key": key,
            "api_url": format!("https://{name}.example/v1"),
        }))
        .unwrap()
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn member_device_uses_shared_providers_but_cannot_change_them() {
        let device = Device::join(false).await;
        let mine = device.local("mine", "").await;
        let writes = |existing| writes_to_hub(&device.engine, existing);

        // 普通设备：共享的改不了、不能新建；自己没上云的只改本机。
        assert!(writes(None).is_err());
        assert!(writes(Some(Some("provider_x"))).is_err());
        assert!(!writes(Some(None)).unwrap());
        assert!(require_can_configure(&device.engine).is_err());

        // 存量服务商不自动上传；成为管理端后才进共享配置。
        device.sync().await;
        assert!(device.engine.list_catalog(Some(SyncKind::Provider)).is_empty());
        device.hub.store().set_controller(&device.node_id, true).unwrap();
        device.sync().await;
        assert!(writes(None).unwrap());
        assert_eq!(device.engine.list_catalog(Some(SyncKind::Provider)).len(), 1);

        device.hub.store().set_controller(&device.node_id, false).unwrap();
        device.sync().await;
        let own = device.local("own", "").await;
        let mut rows = device.rows().await;
        mark_read_only(&device.engine, &mut rows);
        let read_only = |id| rows.iter().find(|row| row.id == id).unwrap().read_only;
        assert!(read_only(mine) && !read_only(own));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn the_cache_mirrors_the_hub_exactly() {
        let device = Device::join(true).await;
        let mut shared = payload("relay", "sk-1");
        shared.website = Some("https://relay.example".into());
        shared.model = Some("m1".into());
        shared.discovery_json = Some("{\"models\":[]}".into());
        device.write("provider_a", 0, &shared).await;
        device.sync().await;
        let row = &device.rows().await[0];
        assert_eq!(HubProviderPayload::from_info(row), shared);

        // Hub 上清空的字段，本机也清空（旧逻辑把空值当「不改」）。
        let cleared = payload("relay", "");
        device.write("provider_a", 1, &cleared).await;
        device.sync().await;
        let rows = device.rows().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(HubProviderPayload::from_info(&rows[0]), cleared);

        // 凭据被吊销后目录是空的，但本机的不能跟着删（旧逻辑会全部删掉）。
        device.hub.store().revoke_device(&device.node_id).unwrap();
        let _ = device.engine.sync_once().await;
        assert!(device.engine.list_catalog(None).is_empty());
        reconcile(&device.db.conn, device.dir.path(), &device.engine, &EventEmitter::Noop)
            .await
            .unwrap();
        assert_eq!(device.rows().await.len(), 1);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn misplaced_links_from_the_old_file_are_rebuilt_from_the_hub() {
        let device = Device::join(true).await;
        device.write("provider_a", 0, &payload("alpha", "key-a")).await;
        device.write("provider_b", 0, &payload("beta", "key-b")).await;
        // 旧文件说第一行是 alpha，实际那行是 beta；第二行改名前后对得上，照常沿用。
        let wrong = device.local("beta", "key-a").await;
        let kept = device.local("beta", "key-b").await;
        let dir = device.dir.path().join("hub-sync");
        std::fs::create_dir_all(&dir).unwrap();
        let links = json!({
            "provider_a": { "local_id": wrong, "revision": 1 },
            "provider_b": { "local_id": kept, "revision": 1 },
        });
        std::fs::write(dir.join("provider-links.json"), links.to_string()).unwrap();

        device.sync().await;
        let rows = device.rows().await;
        let mut seen: Vec<_> = rows
            .iter()
            .map(|row| (row.hub_id.clone().unwrap(), row.name.clone(), row.api_key.clone()))
            .collect();
        seen.sort();
        let expected = [("provider_a", "alpha", "key-a"), ("provider_b", "beta", "key-b")]
            .map(|(a, b, c)| (a.to_owned(), b.to_owned(), c.to_owned()));
        assert_eq!(seen, expected);
        assert!(rows.iter().any(|row| row.id == kept));
        assert_eq!(device.engine.list_catalog(Some(SyncKind::Provider)).len(), 2);
        assert!(!dir.join("provider-links.json").exists());
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn old_links_from_another_hub_do_not_delete_local_providers() {
        let device = Device::join(false).await;
        device.hub.store().set_controller(&device.node_id, true).unwrap();
        device.write("provider_deleted", 0, &payload("removed", "key-1")).await;
        device.engine.delete_item(SyncKind::Provider, "provider_deleted", 1).await.unwrap();
        device.hub.store().set_controller(&device.node_id, false).unwrap();
        let removed = device.local("removed", "key-1").await;
        let mine = device.local("mine", "key-2").await;
        let dir = device.dir.path().join("hub-sync");
        std::fs::create_dir_all(&dir).unwrap();
        let links = json!({
            "provider_deleted": { "local_id": removed, "revision": 1 },
            "provider_other_hub": { "local_id": mine, "revision": 1 },
        });
        std::fs::write(dir.join("provider-links.json"), links.to_string()).unwrap();

        // 这个 Hub 上删掉的跟着删；它从没有过的是上一个 Hub 的，内容和密钥都留在本机。
        for _ in 0..2 {
            device.sync().await;
            let rows = device.rows().await;
            assert_eq!(rows.len(), 1);
            assert_eq!((rows[0].id, rows[0].api_key.as_str()), (mine, "key-2"));
            assert!(rows[0].hub_id.is_none());
        }
        assert!(!dir.join("provider-links.json").exists());
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_key_missing_on_the_hub_is_filled_in_instead_of_wiped() {
        let device = Device::join(true).await;
        let groups = |key: &str| Some(json!({ "keyGroups": [{ "id": "1", "name": "g", "key": key, "models": [] }] }).to_string());
        let mut shared = payload("relay", "");
        shared.discovery_json = groups("");
        device.write("provider_a", 0, &shared).await;
        device.write("provider_b", 0, &payload("other", "")).await;
        let linked = device.local("relay", "key-1").await;
        let mut mine = payload("relay", "key-1");
        mine.discovery_json = groups("group-key");
        project(&device.db, Some(linked), mine, None, &EventEmitter::Noop).await.unwrap();
        device.local("other", "key-2").await;
        let dir = device.dir.path().join("hub-sync");
        std::fs::create_dir_all(&dir).unwrap();
        let links = json!({ "provider_a": { "local_id": linked, "revision": 1 } });
        std::fs::write(dir.join("provider-links.json"), links.to_string()).unwrap();
        let keys = || async {
            let mut keys: Vec<_> = device.rows().await.into_iter().map(|row| row.api_key).collect();
            keys.sort();
            keys
        };

        // 普通设备写不了 Hub：本机的照常能用，也不重复建。
        device.hub.store().set_controller(&device.node_id, false).unwrap();
        device.sync().await;
        assert_eq!(keys().await, ["key-1", "key-2"]);

        device.hub.store().set_controller(&device.node_id, true).unwrap();
        device.sync().await;
        assert_eq!(keys().await, ["key-1", "key-2"]);
        for (id, key) in [("provider_a", "key-1"), ("provider_b", "key-2")] {
            let read = device.engine.get_item(SyncKind::Provider, id).await.unwrap();
            assert_eq!(read.item.unwrap().body["api_key"], key);
        }
        let read = device.engine.get_item(SyncKind::Provider, "provider_a").await.unwrap();
        assert!(read.item.unwrap().body["discovery_json"].as_str().unwrap().contains("group-key"));
        assert_eq!(device.engine.list_catalog(Some(SyncKind::Provider)).len(), 2);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn joining_adopts_the_same_provider_and_keeps_a_different_account() {
        let device = Device::join(true).await;
        device.write("provider_a", 0, &payload("relay", "key-1")).await;
        let same = device.local("relay", "key-1").await;
        let other = device.local("relay", "key-2").await;
        device.sync().await;
        let rows = device.rows().await;
        assert_eq!(rows.len(), 2);
        let find = |id| rows.iter().find(|row| row.id == id).unwrap();
        assert_eq!(find(same).hub_id.as_deref(), Some("provider_a"));
        assert!(find(other).hub_id.as_deref().is_some_and(|id| id != "provider_a"));
        assert_eq!(find(other).api_key, "key-2");

        // 在 Hub 上删掉的，本机跟着删；换了守望节点的留下改归本机。
        device.engine.delete_item(SyncKind::Provider, "provider_a", 1).await.unwrap();
        device.sync().await;
        assert_eq!(device.rows().await.len(), 1);
        berth_mesh::MeshMembership::remove(device.dir.path()).unwrap();
        reconcile(&device.db.conn, device.dir.path(), &device.engine, &EventEmitter::Noop)
            .await
            .unwrap();
        let rows = device.rows().await;
        assert!(rows.len() == 1 && rows[0].hub_id.is_none());
    }
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_stale_edit_is_rejected_and_shows_the_newer_content() {
        let device = Device::join(true).await;
        device.write("provider_a", 0, &payload("relay", "key-1")).await;
        device.sync().await;
        let id = device.rows().await[0].id;
        // 别的设备先改了，本机还没收到就保存：旧逻辑会直接覆盖别人的修改。
        device.write("provider_a", 1, &payload("renamed", "key-2")).await;
        let core = crate::Core::new(
            AppDatabase { conn: device.db.conn.clone() },
            device.dir.path().to_path_buf(),
            EventEmitter::Noop,
            crate::terminal::manager::TerminalManager::new(),
        );
        core.hub_sync.sync_once().await.unwrap();
        let edit = |name: &str| {
            update_provider(
                &core, id, Some(name.into()), None, None, None, None, None, None, None, None, None,
            )
        };
        assert!(edit("mine").await.is_err());
        let row = &device.rows().await[0];
        assert_eq!((row.id, row.name.as_str(), row.api_key.as_str()), (id, "renamed", "key-2"));
        // 看到最新内容后再改就能成功，删除也同步到 Hub。
        edit("mine").await.unwrap();
        let read = core.hub_sync.get_item(SyncKind::Provider, "provider_a").await.unwrap();
        assert_eq!(read.item.unwrap().body["name"], "mine");
        delete_provider(&core, id).await.unwrap();
        assert!(core.hub_sync.list_catalog(Some(SyncKind::Provider)).is_empty());
        assert!(device.rows().await.is_empty());
    }
}
