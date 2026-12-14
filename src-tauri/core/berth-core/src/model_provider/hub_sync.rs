//! 模型服务商 Hub 透明同步：已加入组网时 Hub 作为唯一权威源，本机仅做自动投影缓存。
//!
//! 职责边界：
//! - 未配置 Hub（单机模式）：不介入，维持纯本机数据库读写。
//! - 已配置 Hub（组网模式）：
//!   - 写路径（增/改/删）：必须在 Hub 在线时直写 Hub（`SyncKind::Provider`，明文 JSON，无口令），
//!     写成功后同步更新本机投影与 `hub-sync/provider-links.json` 映射。
//!   - 读/推路径（`reconcile`）：收到 `CatalogSynced`、上线、或 `Change(Provider)` 时自动拉取
//!     Hub 最新配置并投影到本机 SQLite + 凭据存储，同时对旧设备存量未上云服务商做一次自动迁移；
//!     本机投影变更后发送 `model-providers:changed` 事件通知前端刷新。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use berth_mesh::protocol::SyncKind;
use berth_mesh::{HubSyncEngine, HubSyncWriteResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::app_error::AppCommandError;
use crate::commands::model_provider::{
    create_model_provider_core, delete_model_provider_core, list_model_providers_core,
    update_model_provider_and_refresh, update_model_provider_core,
};
use crate::db::AppDatabase;
use crate::event_bridge::{emit_event, EventEmitter};
use crate::models::model_provider::{ModelProviderInfo, ProviderOverlayInfo};

/// 服务商列表变更事件名（本机投影因 Hub 同步发生变化时通知前端刷新）。
pub const EVENT_MODEL_PROVIDERS_CHANGED: &str = "model-providers:changed";

const PAYLOAD_VERSION: u32 = 2;

/// 序列化 Hub 同步写/拉操作，避免写路径与后台 `Change` 推送并发竞态。
fn sync_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct ProviderLink {
    local_id: i32,
    revision: u64,
}

/// 存放在 Hub 上的完整模型服务商配置（明文，信任私人组网 Hub）。
#[derive(Debug, Clone, Serialize, Deserialize)]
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

fn links_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("hub-sync").join("provider-links.json")
}

fn load_links(data_dir: &Path) -> HashMap<String, ProviderLink> {
    let path = links_file_path(data_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return HashMap::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_links(data_dir: &Path, links: &HashMap<String, ProviderLink>) {
    let path = links_file_path(data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(content) = serde_json::to_string_pretty(links) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, content).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

fn find_hub_id_by_local(links: &HashMap<String, ProviderLink>, local_id: i32) -> Option<String> {
    links
        .iter()
        .find(|(_, link)| link.local_id == local_id)
        .map(|(hub_id, _)| hub_id.clone())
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

fn current_catalog_rev(engine: &HubSyncEngine, hub_id: &str) -> Option<u64> {
    engine
        .list_catalog(Some(SyncKind::Provider))
        .into_iter()
        .find(|h| h.id == hub_id)
        .map(|h| h.revision)
}

async fn put_with_retry(
    engine: &HubSyncEngine,
    hub_id: &str,
    base_rev: u64,
    info: &ModelProviderInfo,
) -> Result<u64, AppCommandError> {
    let meta = build_meta(info);
    let body = serde_json::to_value(HubProviderPayload::from_info(info))
        .map_err(|err| AppCommandError::task_execution_failed(format!("序列化服务商失败: {err}")))?;

    let first = engine
        .put_item(SyncKind::Provider, hub_id, base_rev, meta.clone(), body.clone())
        .await
        .map_err(|err| AppCommandError::network(format!("写入 Hub 服务商失败: {err}")))?;

    match first {
        HubSyncWriteResult::Applied { header } => Ok(header.revision),
        HubSyncWriteResult::Conflict { conflict } => {
            let retry = engine
                .put_item(
                    SyncKind::Provider,
                    hub_id,
                    conflict.current_rev,
                    meta,
                    body,
                )
                .await
                .map_err(|err| AppCommandError::network(format!("重试写入 Hub 服务商失败: {err}")))?;
            match retry {
                HubSyncWriteResult::Applied { header } => Ok(header.revision),
                HubSyncWriteResult::Conflict { conflict } => Err(AppCommandError::network(
                    format!("Hub 服务商版本冲突（v{}），请稍后重试", conflict.current_rev),
                )),
            }
        }
    }
}

async fn delete_with_retry(
    engine: &HubSyncEngine,
    hub_id: &str,
    base_rev: u64,
) -> Result<(), AppCommandError> {
    let first = engine
        .delete_item(SyncKind::Provider, hub_id, base_rev)
        .await
        .map_err(|err| AppCommandError::network(format!("删除 Hub 服务商失败: {err}")))?;
    match first {
        HubSyncWriteResult::Applied { .. } => Ok(()),
        HubSyncWriteResult::Conflict { conflict } => {
            let retry = engine
                .delete_item(SyncKind::Provider, hub_id, conflict.current_rev)
                .await
                .map_err(|err| AppCommandError::network(format!("重试删除 Hub 服务商失败: {err}")))?;
            match retry {
                HubSyncWriteResult::Applied { .. } => Ok(()),
                HubSyncWriteResult::Conflict { conflict } => Err(AppCommandError::network(
                    format!("Hub 服务商删除冲突（v{}），请稍后重试", conflict.current_rev),
                )),
            }
        }
    }
}

fn require_hub_online_if_configured(engine: &HubSyncEngine) -> Result<bool, AppCommandError> {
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
    let hub_active = require_hub_online_if_configured(&core.hub_sync)?;
    let _guard = sync_lock().lock().await;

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
        match put_with_retry(&core.hub_sync, &hub_id, 0, &created).await {
            Ok(revision) => {
                let mut links = load_links(&core.data_dir);
                links.insert(
                    hub_id,
                    ProviderLink {
                        local_id: created.id,
                        revision,
                    },
                );
                save_links(&core.data_dir, &links);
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
    let hub_active = require_hub_online_if_configured(&core.hub_sync)?;
    let _guard = sync_lock().lock().await;

    let before = if hub_active {
        list_model_providers_core(&core.db, true)
            .await
            .ok()
            .and_then(|rows| rows.into_iter().find(|r| r.id == id))
    } else {
        None
    };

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

    if hub_active {
        let mut links = load_links(&core.data_dir);
        let (hub_id, base_rev) = match find_hub_id_by_local(&links, id) {
            Some(existing_hub_id) => {
                let rev = current_catalog_rev(&core.hub_sync, &existing_hub_id)
                    .or_else(|| links.get(&existing_hub_id).map(|l| l.revision))
                    .unwrap_or(0);
                (existing_hub_id, rev)
            }
            None => (format!("provider_{}", uuid::Uuid::new_v4()), 0),
        };

        match put_with_retry(&core.hub_sync, &hub_id, base_rev, &updated).await {
            Ok(revision) => {
                links.insert(
                    hub_id,
                    ProviderLink {
                        local_id: updated.id,
                        revision,
                    },
                );
                save_links(&core.data_dir, &links);
            }
            Err(err) => {
                // Hub 写入失败时回滚本机投影到更新前快照。
                if let Some(prev) = before {
                    let _ = update_model_provider_core(
                        &core.db,
                        prev.id,
                        Some(prev.name),
                        Some(prev.api_url),
                        Some(prev.api_key),
                        Some(prev.agent_type),
                        prev.model,
                        prev.website,
                        Some(prev.agent_allowlist),
                        Some(prev.overlays),
                        Some(prev.kind),
                        prev.discovery_json,
                        &core.emitter,
                    )
                    .await;
                }
                return Err(err);
            }
        }
    }

    Ok(updated)
}

/// 删除服务商：已连 Hub 时先删 Hub 条目再删本机投影；未配置 Hub 时纯本机删除。
pub async fn delete_provider(core: &crate::Core, id: i32) -> Result<(), AppCommandError> {
    let hub_active = require_hub_online_if_configured(&core.hub_sync)?;
    let _guard = sync_lock().lock().await;

    if hub_active {
        let mut links = load_links(&core.data_dir);
        if let Some(hub_id) = find_hub_id_by_local(&links, id) {
            let base_rev = current_catalog_rev(&core.hub_sync, &hub_id)
                .or_else(|| links.get(&hub_id).map(|l| l.revision))
                .unwrap_or(0);
            if base_rev > 0 {
                delete_with_retry(&core.hub_sync, &hub_id, base_rev).await?;
            }
            links.remove(&hub_id);
            save_links(&core.data_dir, &links);
        }
    }

    delete_model_provider_core(&core.db, id).await?;
    emit_event(&core.emitter, "provider-usage:changed", id);
    Ok(())
}

/// 将 Hub 中的 `SyncKind::Provider` 自动对齐到本机投影，并把旧设备尚未上云的存量条目迁移到 Hub。
///
/// 返回 `Ok(true)` 表示本机投影发生了增删改。
pub async fn reconcile(
    conn: &sea_orm::DatabaseConnection,
    data_dir: &Path,
    engine: &Arc<HubSyncEngine>,
    emitter: &EventEmitter,
) -> Result<bool, String> {
    let status = engine.status();
    if !status.configured {
        return Ok(false);
    }

    let _guard = sync_lock().lock().await;
    let db = AppDatabase { conn: conn.clone() };
    let mut links = load_links(data_dir);
    let initial_links = links.clone();
    let mut local_rows = list_model_providers_core(&db, true)
        .await
        .map_err(|err| format!("读取本机服务商投影失败: {err}"))?;
    let mut local_ids: HashSet<i32> = local_rows.iter().map(|r| r.id).collect();
    let catalog = engine.list_catalog(Some(SyncKind::Provider));
    let catalog_ids: HashSet<String> = catalog.iter().map(|h| h.id.clone()).collect();

    let mut changed = false;

    // 1. 拉取 Hub 目录变更并更新本机投影。
    for header in &catalog {
        if header.deleted {
            if let Some(link) = links.remove(&header.id) {
                if local_ids.remove(&link.local_id) {
                    let _ = delete_model_provider_core(&db, link.local_id).await;
                    local_rows.retain(|r| r.id != link.local_id);
                    changed = true;
                }
            }
            continue;
        }

        if let Some(existing) = links.get(&header.id) {
            if existing.revision >= header.revision && local_ids.contains(&existing.local_id) {
                continue;
            }
        }

        let read = match engine.get_item(SyncKind::Provider, &header.id).await {
            Ok(read) => read,
            Err(err) => {
                tracing::debug!("[hub_sync] 拉取服务商 `{}` 失败，跳过本轮: {err}", header.id);
                continue;
            }
        };
        let Some(item) = read.item.filter(|i| !i.deleted) else {
            continue;
        };

        // 跳过旧版口令加密信封，不报错也不破坏本机数据。
        let payload: HubProviderPayload = match serde_json::from_value(item.body) {
            Ok(p) => p,
            Err(_) => {
                tracing::debug!(
                    "[hub_sync] 跳过非明文格式的服务商条目 `{}`（可能为旧版加密信封）",
                    header.id
                );
                continue;
            }
        };

        let linked_local_ids: HashSet<i32> = links.values().map(|l| l.local_id).collect();
        let target_local_id = links
            .get(&header.id)
            .map(|l| l.local_id)
            .filter(|id| local_ids.contains(id))
            .or_else(|| {
                // 首次接入时按名称 + 类型兜底匹配尚未关联的本机条目，避免重复建行。
                local_rows
                    .iter()
                    .find(|r| {
                        !linked_local_ids.contains(&r.id)
                            && r.name.trim() == payload.name.trim()
                            && r.kind == payload.kind
                    })
                    .map(|r| r.id)
            });

        let applied_result = match target_local_id {
            Some(local_id) => {
                update_model_provider_core(
                    &db,
                    local_id,
                    Some(payload.name),
                    Some(payload.api_url),
                    Some(payload.api_key),
                    Some(payload.agent_type),
                    payload.model,
                    payload.website,
                    Some(payload.agent_allowlist),
                    Some(payload.overlays),
                    Some(payload.kind),
                    payload.discovery_json,
                    emitter,
                )
                .await
            }
            None => {
                create_model_provider_core(
                    &db,
                    payload.name,
                    payload.api_url,
                    payload.api_key,
                    payload.agent_type,
                    payload.model,
                    payload.website,
                    Some(payload.agent_allowlist),
                    Some(payload.kind),
                    Some(payload.overlays),
                    payload.discovery_json,
                )
                .await
            }
        };

        match applied_result {
            Ok(info) => {
                local_ids.insert(info.id);
                if let Some(slot) = local_rows.iter_mut().find(|r| r.id == info.id) {
                    *slot = info.clone();
                } else {
                    local_rows.push(info.clone());
                }
                links.insert(
                    header.id.clone(),
                    ProviderLink {
                        local_id: info.id,
                        revision: item.revision.max(header.revision),
                    },
                );
                changed = true;
            }
            Err(err) => {
                tracing::warn!("[hub_sync] 投影服务商 `{}` 到本机失败: {err}", header.id);
            }
        }
    }

    // 2. 清理已从 Hub 目录中彻底消失的旧关联投影。
    let orphan_hub_ids: Vec<String> = links
        .keys()
        .filter(|hub_id| !catalog_ids.contains(*hub_id))
        .cloned()
        .collect();
    for hub_id in orphan_hub_ids {
        if let Some(link) = links.remove(&hub_id) {
            if local_ids.remove(&link.local_id) {
                let _ = delete_model_provider_core(&db, link.local_id).await;
                local_rows.retain(|r| r.id != link.local_id);
                changed = true;
            }
        }
    }

    // 3. 在线时将本机尚未关联到 Hub 的存量服务商自动上云（兼容老设备首次入网）。
    if status.online {
        let linked_local_ids: HashSet<i32> = links.values().map(|l| l.local_id).collect();
        for row in &local_rows {
            if linked_local_ids.contains(&row.id) {
                continue;
            }
            let hub_id = format!("provider_{}", uuid::Uuid::new_v4());
            match put_with_retry(engine, &hub_id, 0, row).await {
                Ok(revision) => {
                    links.insert(
                        hub_id,
                        ProviderLink {
                            local_id: row.id,
                            revision,
                        },
                    );
                }
                Err(err) => {
                    tracing::debug!("[hub_sync] 迁移本机存量服务商 `{}` 到 Hub 失败: {err}", row.name);
                }
            }
        }
    }

    if links != initial_links {
        save_links(data_dir, &links);
    }

    if changed {
        emit_event(emitter, EVENT_MODEL_PROVIDERS_CHANGED, ());
        emit_event(emitter, "provider-usage:changed", 0i32);
    }

    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_roundtrip_and_reverse_lookup() {
        let dir = tempfile::tempdir().unwrap();
        let mut links = HashMap::new();
        links.insert(
            "provider_abc".to_string(),
            ProviderLink {
                local_id: 42,
                revision: 3,
            },
        );
        save_links(dir.path(), &links);
        let loaded = load_links(dir.path());
        assert_eq!(loaded, links);
        assert_eq!(
            find_hub_id_by_local(&loaded, 42).as_deref(),
            Some("provider_abc")
        );
        assert_eq!(find_hub_id_by_local(&loaded, 99), None);
    }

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
}
