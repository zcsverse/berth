//! 组网共用的小配置：服务商与登录账号的订阅记录、提醒设置、全局快捷指令、界面语言。
//! Hub 是唯一正本，数据库里带版本号的行是它的缓存；换守望节点时由 `hub_cache` 清掉版本号。
//!
//! - [`edit`]：用户改动。共享的先写 Hub，没写成就把本机退回去；别处先改过时不覆盖，换成新内容并报错。
//! - [`reconcile`]：把 Hub 的内容整份拿到本机，Hub 上删了的跟着删；管理端把只在本机的传上去。

use std::future::Future;

use berth_mesh::protocol::SyncKind;
use berth_mesh::{HubSyncEngine, HubSyncWriteResult};
use berth_project_core::entities::{provider_subscription, quick_message};
use berth_project_core::error::DbError;
use berth_project_core::service::app_metadata_service as metadata;
use sea_orm::{ActiveModelTrait, ActiveValue::NotSet, DatabaseConnection, EntityTrait, IntoActiveModel, Set};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::app_error::AppCommandError;
use crate::commands::system_settings;
use crate::db::service::provider_subscription_service::ALERT_PREFS_METADATA_KEY as PREFS_KEY;
use crate::db::service::{model_provider_service, provider_subscription_service, quick_message_service};
use crate::event_bridge::{emit_event, EventEmitter};

/// 只有一条的配置：整条 JSON 存在 `app_metadata` 的一个键里。
struct Single {
    /// Hub 上的 id。
    id: &'static str,
    value: &'static str,
    /// 对应 Hub 上哪一版，也存在 `app_metadata`。
    revision: &'static str,
}

const ALERT_PREFS: Single =
    Single { id: "provider_alert_prefs", value: PREFS_KEY, revision: "provider_alert_prefs_hub_revision" };
const LANGUAGE: Single = Single {
    id: "language",
    value: system_settings::SYSTEM_LANGUAGE_SETTINGS_KEY,
    revision: "system_language_settings_hub_revision",
};

/// 换守望节点时要清掉的版本号。
pub(crate) const REVISION_KEYS: [&str; 2] = [ALERT_PREFS.revision, LANGUAGE.revision];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Setting {
    /// 键是 `target_key`：`provider:<本机编号>` 或 `login:<agent>`。Hub 上的 id 是服务商的 Hub id 或 `login:<agent>`。
    Subscription,
    /// 只有一条，键不用。
    AlertPrefs,
    /// 只有一条，键不用。
    Language,
    /// 键是本机编号。
    QuickMessage,
}

const SETTINGS: [Setting; 4] =
    [Setting::Subscription, Setting::AlertPrefs, Setting::Language, Setting::QuickMessage];

/// 本机的一条。
#[derive(Debug, Clone)]
struct Row {
    key: String,
    /// Hub 上的 id；订阅所属的服务商还没上 Hub、快捷指令只在本机时为 `None`。
    hub_id: Option<String>,
    /// 来自 Hub 上的哪一版；`None` 表示只在本机。
    revision: Option<u64>,
    body: Value,
}

/// 这类同步条目是否归这里管。
pub fn handles(kind: &SyncKind) -> bool {
    SETTINGS.iter().any(|setting| setting.sync_kind() == *kind)
}

impl Setting {
    fn single(self) -> Option<&'static Single> {
        match self {
            Self::AlertPrefs => Some(&ALERT_PREFS),
            Self::Language => Some(&LANGUAGE),
            Self::Subscription | Self::QuickMessage => None,
        }
    }

    fn sync_kind(self) -> SyncKind {
        SyncKind::Custom(
            match self {
                Self::Subscription => "provider_subscription",
                Self::AlertPrefs | Self::Language => "setting",
                Self::QuickMessage => "quick_message",
            }
            .into(),
        )
    }

    async fn rows(self, conn: &DatabaseConnection) -> Result<Vec<Row>, DbError> {
        let revision = |revision: Option<i64>| revision.map(|revision| revision as u64);
        Ok(match self {
            Self::Subscription => {
                let providers = model_provider_service::hub_links(conn).await?;
                let hub_id = |key: &str| match key.strip_prefix("provider:") {
                    Some(id) => providers.get(&id.parse().ok()?)?.clone(),
                    None => Some(key.to_owned()),
                };
                provider_subscription::Entity::find()
                    .all(conn)
                    .await?
                    .into_iter()
                    .filter_map(|row| {
                        Some(Row {
                            hub_id: hub_id(&row.target_key),
                            revision: revision(row.hub_revision),
                            body: serde_json::from_str(&row.payload_json).ok()?,
                            key: row.target_key,
                        })
                    })
                    .collect()
            }
            Self::AlertPrefs | Self::Language => {
                let Some(single) = self.single() else { return Ok(Vec::new()) };
                let body = metadata::get_value(conn, single.value).await?;
                let revision = metadata::get_value(conn, single.revision).await?;
                body.and_then(|body| serde_json::from_str(&body).ok())
                    .map(|body| Row {
                        key: String::new(),
                        hub_id: Some(single.id.into()),
                        revision: revision.and_then(|revision| revision.parse().ok()),
                        body,
                    })
                    .into_iter()
                    .collect()
            }
            Self::QuickMessage => quick_message::Entity::find()
                .all(conn)
                .await?
                .into_iter()
                .map(|row| Row {
                    key: row.id.to_string(),
                    hub_id: row.hub_id,
                    revision: revision(row.hub_revision),
                    body: json!({ "title": row.title, "content": row.content, "sortOrder": row.sort_order }),
                })
                .collect(),
        })
    }

    async fn row(self, conn: &DatabaseConnection, key: &str) -> Result<Option<Row>, DbError> {
        Ok(self.rows(conn).await?.into_iter().find(|row| row.key == key))
    }

    /// 写一条到本机；`key` 为 `None` 时新建（只有快捷指令会）。
    async fn write(self, conn: &DatabaseConnection, key: Option<&str>, row: &Row) -> Result<(), DbError> {
        let revision = row.revision.map(|revision| revision as i64);
        match self {
            Self::Subscription => {
                let Some(key) = key else { return Ok(()) };
                provider_subscription_service::delete(conn, key).await?;
                provider_subscription::ActiveModel {
                    target_key: Set(key.to_owned()),
                    payload_json: Set(row.body.to_string()),
                    hub_revision: Set(revision),
                    updated_at: Set(chrono::Utc::now()),
                }
                .insert(conn)
                .await?;
            }
            Self::AlertPrefs | Self::Language => {
                let Some(single) = self.single() else { return Ok(()) };
                metadata::upsert_value(conn, single.value, &row.body.to_string()).await?;
                match revision {
                    Some(revision) => {
                        metadata::upsert_value(conn, single.revision, &revision.to_string()).await?
                    }
                    None => metadata::remove_value(conn, single.revision).await?,
                }
            }
            Self::QuickMessage => {
                let now = chrono::Utc::now();
                let existing = match key.and_then(|key| key.parse::<i32>().ok()) {
                    Some(id) => quick_message::Entity::find_by_id(id).one(conn).await?,
                    None => None,
                };
                let found = existing.is_some();
                let mut active = match existing {
                    Some(model) => model.into_active_model(),
                    None => quick_message::ActiveModel {
                        // 删除没写成时按原来的编号放回去。
                        id: key.and_then(|key| key.parse().ok()).map_or(NotSet, Set),
                        created_at: Set(now),
                        ..Default::default()
                    },
                };
                active.title = Set(row.body["title"].as_str().unwrap_or_default().into());
                active.content = Set(row.body["content"].as_str().unwrap_or_default().into());
                active.sort_order = Set(row.body["sortOrder"].as_i64().unwrap_or(0) as i32);
                active.hub_id = Set(row.revision.and(row.hub_id.clone()));
                active.hub_revision = Set(revision);
                active.updated_at = Set(now);
                if found {
                    active.update(conn).await?;
                } else {
                    active.insert(conn).await?;
                }
            }
        }
        Ok(())
    }

    async fn remove(self, conn: &DatabaseConnection, key: &str) -> Result<(), DbError> {
        match self {
            Self::Subscription => provider_subscription_service::delete(conn, key).await,
            Self::AlertPrefs | Self::Language => {
                let Some(single) = self.single() else { return Ok(()) };
                metadata::remove_value(conn, single.value).await?;
                metadata::remove_value(conn, single.revision).await
            }
            Self::QuickMessage => match key.parse() {
                Ok(id) => quick_message_service::delete(conn, id).await,
                Err(_) => Ok(()),
            },
        }
    }

    /// 没对应过的 Hub 条目该写到本机哪个键；`Err` 表示它的服务商还没到，先不写。
    async fn local_key(
        self,
        conn: &DatabaseConnection,
        hub_id: &str,
        body: &Value,
        rows: &[Row],
    ) -> Result<Result<Option<String>, ()>, DbError> {
        Ok(match self {
            Self::AlertPrefs | Self::Language => Ok(Some(String::new())),
            // 各设备原来各有一份的同一条快捷指令，合并成一条。
            Self::QuickMessage => Ok(rows
                .iter()
                .find(|row| {
                    row.revision.is_none()
                        && row.body["title"] == body["title"]
                        && row.body["content"] == body["content"]
                })
                .map(|row| row.key.clone())),
            Self::Subscription if hub_id.starts_with("login:") => Ok(Some(hub_id.to_owned())),
            Self::Subscription => model_provider_service::hub_links(conn)
                .await?
                .into_iter()
                .find(|(_, link)| link.as_deref() == Some(hub_id))
                .map(|(id, _)| Some(format!("provider:{id}")))
                .ok_or(()),
        })
    }
}

/// 写 Hub 与后台对齐不能同时跑。
static LOCK: Mutex<()> = Mutex::const_new(());

fn conflict() -> AppCommandError {
    AppCommandError::network("这条配置刚被其他设备改过，已换成最新内容，请核对后重试")
}

fn hub_error(error: impl ToString) -> AppCommandError {
    AppCommandError::network(format!("写入 Hub 失败: {}", error.to_string()))
}

/// 只有管理设备能改共享的；普通设备自己另加的快捷指令、只在本机的服务商的订阅仍归本机。
/// 返回这次要不要写 Hub。
async fn writes_to_hub(
    conn: &DatabaseConnection,
    engine: &HubSyncEngine,
    setting: Setting,
    key: Option<&str>,
    before: Option<&Row>,
) -> Result<bool, AppCommandError> {
    let status = engine.status();
    if !status.configured {
        return Ok(false);
    }
    let shared = before.is_some_and(|row| row.revision.is_some())
        || match setting {
            Setting::AlertPrefs | Setting::Language => true,
            Setting::QuickMessage => false,
            Setting::Subscription => match key.and_then(|key| key.strip_prefix("provider:")) {
                Some(id) => model_provider_service::hub_links(conn)
                    .await
                    .map_err(AppCommandError::from)?
                    .get(&id.parse().unwrap_or_default())
                    .is_some_and(Option::is_some),
                None => true,
            },
        };
    if !status.can_configure {
        return if shared {
            Err(AppCommandError::permission_denied("只有管理设备能修改共享的配置"))
        } else {
            Ok(false)
        };
    }
    if !status.online {
        return Err(AppCommandError::network("Hub 当前离线，无法修改共享的配置"));
    }
    Ok(true)
}

/// 执行一次用户改动。`change` 只改本机，返回改的是哪条与结果；`key` 是改之前就有的那条（新建时为 `None`）。
pub async fn edit<T>(
    core: &crate::Core,
    setting: Setting,
    key: Option<&str>,
    change: impl Future<Output = Result<(String, T), AppCommandError>>,
) -> Result<T, AppCommandError> {
    let guard = LOCK.lock().await;
    let (conn, engine) = (&core.db.conn, &core.hub_sync);
    let before = match key {
        Some(key) => setting.row(conn, key).await.map_err(AppCommandError::from)?,
        None => None,
    };
    let to_hub = writes_to_hub(conn, engine, setting, key, before.as_ref()).await?;
    let (key, value) = change.await?;
    if !to_hub {
        return Ok(value);
    }
    let error = match push(conn, engine, setting, &key, before.as_ref(), true).await {
        Ok(()) => return Ok(value),
        Err(error) => error,
    };
    // Hub 没收下：本机退回去，再取一次最新的。
    match &before {
        Some(row) => setting.write(conn, Some(&key), row).await,
        None => setting.remove(conn, &key).await,
    }
    .map_err(AppCommandError::from)?;
    drop(guard);
    let _ = engine.sync_once().await;
    if let Err(error) = reconcile(conn, engine, &core.emitter).await {
        tracing::warn!("[hub_settings] 重新读取共享配置失败: {error}");
    }
    Err(error)
}

/// 把本机这条现在的样子写到 Hub（本机已删的就删），以改之前看到的那一版为基准。
/// Hub 上有删除记录时：`revive` 为真（用户刚填的）接着写，否则本机这份是删除前留下的，跟着删。
async fn push(
    conn: &DatabaseConnection,
    engine: &HubSyncEngine,
    setting: Setting,
    key: &str,
    before: Option<&Row>,
    revive: bool,
) -> Result<(), AppCommandError> {
    let base = before.and_then(|row| row.revision);
    let after = setting.row(conn, key).await.map_err(AppCommandError::from)?;
    let Some(mut row) = after else {
        let Some((base, hub_id)) = base.zip(before.and_then(|row| row.hub_id.as_deref())) else {
            return Ok(());
        };
        let result = engine.delete_item(setting.sync_kind(), hub_id, base).await.map_err(hub_error)?;
        return match result {
            HubSyncWriteResult::Conflict { conflict: found } if !found.deleted => Err(conflict()),
            _ => Ok(()),
        };
    };
    if row.hub_id.is_none() {
        // 服务商还没上 Hub：等它上去后由后台一起带上去。
        if setting == Setting::Subscription {
            return Ok(());
        }
        row.hub_id = Some(format!("message_{}", uuid::Uuid::new_v4()));
    }
    let hub_id = row.hub_id.clone().unwrap_or_default();
    let put = |base| engine.put_item(setting.sync_kind(), &hub_id, base, json!({}), row.body.clone());
    let mut result = put(base.unwrap_or(0)).await.map_err(hub_error)?;
    // 以前删过又重新填的：接着删除记录往下写。
    if let (HubSyncWriteResult::Conflict { conflict }, None) = (&result, base) {
        if conflict.deleted && !revive {
            tracing::info!("[hub_settings] {setting:?} {key} 已在 Hub 上删除，本机原来是 {}", row.body);
            return setting.remove(conn, key).await.map_err(AppCommandError::from);
        }
        if conflict.deleted {
            result = put(conflict.current_rev).await.map_err(hub_error)?;
        }
    }
    let HubSyncWriteResult::Applied { header } = result else {
        return Err(conflict());
    };
    row.revision = Some(header.revision);
    setting.write(conn, Some(key), &row).await.map_err(AppCommandError::from)
}

/// 与 Hub 对齐一次。离线、撤权时不动，继续用缓存。要在服务商对齐之后跑：订阅按服务商的 Hub id 对应。
pub async fn reconcile(
    conn: &DatabaseConnection,
    engine: &HubSyncEngine,
    emitter: &EventEmitter,
) -> Result<(), String> {
    let _guard = LOCK.lock().await;
    crate::hub_cache::follow_hub(conn, engine).await.map_err(|error| error.to_string())?;
    let status = engine.status();
    if !status.configured || !status.online {
        return Ok(());
    }
    for setting in SETTINGS {
        match reconcile_one(conn, engine, setting, status.can_configure).await {
            Ok(true) => match setting {
                Setting::Subscription | Setting::AlertPrefs => {
                    emit_event(emitter, "provider-subscription:changed", "hub");
                }
                Setting::Language => match system_settings::load_system_language_settings(conn).await {
                    Ok(language) => emit_event(emitter, system_settings::LANGUAGE_SETTINGS_UPDATED_EVENT, language),
                    Err(error) => tracing::warn!("[hub_settings] Hub 上的界面语言读不懂: {}", error.message),
                },
                Setting::QuickMessage => {}
            },
            Ok(false) => {}
            Err(error) => tracing::warn!("[hub_settings] {setting:?} 与 Hub 对齐失败，稍后重试: {error}"),
        }
    }
    Ok(())
}

async fn reconcile_one(
    conn: &DatabaseConnection,
    engine: &HubSyncEngine,
    setting: Setting,
    can_configure: bool,
) -> Result<bool, String> {
    let db = |error: DbError| error.to_string();
    let kind = setting.sync_kind();
    let mut changed = false;
    let mut rows = setting.rows(conn).await.map_err(db)?;
    let catalog = engine.list_catalog(Some(kind.clone()));
    for header in &catalog {
        if setting.single().is_some_and(|single| header.id != single.id) {
            continue;
        }
        let known = rows
            .iter()
            .find(|row| row.revision.is_some() && row.hub_id.as_deref() == Some(&header.id));
        if known.is_some_and(|row| row.revision == Some(header.revision)) {
            continue;
        }
        let read = engine.get_item(kind.clone(), &header.id).await.map_err(|error| error.to_string())?;
        let Some(item) = read.item.filter(|item| !item.deleted) else { continue };
        let key = match known {
            Some(row) => Some(row.key.clone()),
            None => match setting.local_key(conn, &header.id, &item.body, &rows).await.map_err(db)? {
                Ok(key) => key,
                Err(()) => continue,
            },
        };
        let row = Row {
            key: key.clone().unwrap_or_default(),
            hub_id: Some(header.id.clone()),
            revision: Some(item.revision),
            body: item.body,
        };
        if let Some(local) = rows.iter().find(|local| Some(&local.key) == key.as_ref()) {
            if local.revision.is_none() && local.body != row.body {
                tracing::info!("[hub_settings] {setting:?} {} 换成 Hub 的，本机原来是 {}", local.key, local.body);
            }
        }
        setting.write(conn, key.as_deref(), &row).await.map_err(db)?;
        rows.retain(|local| Some(&local.key) != key.as_ref());
        rows.push(row);
        changed = true;
    }
    for row in rows {
        let live = row.hub_id.as_deref().is_some_and(|id| catalog.iter().any(|header| header.id == id));
        if live {
            continue;
        }
        if let (Some(_), Some(hub_id)) = (row.revision, row.hub_id.as_deref()) {
            // 会话刚切换时目录是空的，向 Hub 核实过才算删了。
            let read = engine.get_item(kind.clone(), hub_id).await.map_err(|error| error.to_string())?;
            if read.item.is_none_or(|item| item.deleted) {
                setting.remove(conn, &row.key).await.map_err(db)?;
                changed = true;
            }
        } else if can_configure {
            push(conn, engine, setting, &row.key, Some(&row), false).await.map_err(|error| error.to_string())?;
        }
    }
    Ok(changed)
}

/// 服务商删掉后，它在 Hub 上的订阅记录与余额也删掉。
pub(crate) async fn forget_provider(engine: &HubSyncEngine, provider_hub_id: &str) {
    crate::model_provider::usage_share::forget_provider(engine, provider_hub_id).await;
    let kind = Setting::Subscription.sync_kind();
    if let Some(header) = engine.catalog_header(kind.clone(), provider_hub_id).filter(|h| !h.deleted) {
        if let Err(error) = engine.delete_item(kind, provider_hub_id, header.revision).await {
            tracing::warn!("[hub_settings] 删除订阅记录失败: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::model_provider::{
        consume_provider_reset_card, create_model_provider_core, list_provider_subscriptions,
        save_provider_subscription, set_provider_alert_prefs,
    };
    use crate::commands::quick_messages::*;
    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::{join_hub, MeshMembership};

    struct Device {
        dir: tempfile::TempDir,
        node_id: String,
        core: crate::Core,
    }

    async fn hub() -> (HubServer, tempfile::TempDir) {
        let local = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
        let dir = tempfile::tempdir().unwrap();
        let config = HubConfig::new(local, local, dir.path().to_path_buf());
        (HubServer::start(config).await.unwrap(), dir)
    }

    impl Device {
        async fn join(hub: &HubServer, controller: bool) -> Self {
            let token = hub.store().create_token(None, Some(600)).unwrap().token;
            let url = format!("http://{}", hub.api_addr());
            let dir = tempfile::tempdir().unwrap();
            let (identity, _) = join_hub(dir.path(), &url, &token, "d", "0.46.0").await.unwrap();
            let node_id = identity.node_id().to_string();
            hub.store().set_controller(&node_id, controller).unwrap();
            let db = crate::db::test_helpers::fresh_in_memory_db().await;
            let terminals = crate::terminal::manager::TerminalManager::new();
            let core = crate::Core::new(db, dir.path().to_path_buf(), EventEmitter::Noop, terminals);
            core.hub_sync.sync_once().await.unwrap();
            Self { dir, node_id, core }
        }

        async fn sync(&self) {
            self.core.hub_sync.sync_once().await.unwrap();
            reconcile(&self.core.db.conn, &self.core.hub_sync, &EventEmitter::Noop).await.unwrap();
        }

        async fn messages(&self) -> Vec<(String, String, bool)> {
            let rows = quick_messages_list(&self.core).await.unwrap();
            rows.into_iter().map(|row| (row.title, row.content, row.read_only)).collect()
        }

        async fn message(&self, title: &str) -> i32 {
            let rows = quick_messages_list(&self.core).await.unwrap();
            rows.iter().find(|row| row.title == title).unwrap().id
        }

        /// 本机的一个服务商，对应 Hub 上的 `provider_p`。
        async fn provider(&self) -> String {
            let info = create_model_provider_core(
                &self.core.db, "P".into(), "https://p.example".into(), String::new(), String::new(),
                None, None, None, None, None, None,
            )
            .await
            .unwrap();
            let link = Some(("provider_p".into(), 1));
            model_provider_service::set_hub_link(&self.core.db.conn, info.id, link).await.unwrap();
            format!("provider:{}", info.id)
        }
    }

    fn message(title: &str, content: &str, read_only: bool) -> (String, String, bool) {
        (title.into(), content.into(), read_only)
    }

    #[tokio::test]
    async fn quick_messages_are_one_list_on_every_device() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub, true).await, Device::join(&hub, true).await);
        // 入网前各有一份：相同的合并，不同的都留下。
        for (device, own) in [(&a, "only a"), (&b, "only b")] {
            for title in ["same", own] {
                quick_message_service::create(&device.core.db.conn, title, "x").await.unwrap();
            }
        }
        a.sync().await;
        b.sync().await;
        a.sync().await;
        for device in [&a, &b] {
            let mut titles: Vec<_> = device.messages().await.into_iter().map(|row| row.0).collect();
            titles.sort();
            assert_eq!(titles, ["only a", "only b", "same"]);
        }

        // 改、加、删都到另一台；没收到新内容就去改的，不覆盖。
        let id = a.message("same").await;
        quick_messages_update(&a.core, id, None, Some("from a".into())).await.unwrap();
        quick_messages_create(&a.core, "new".into(), "n".into()).await.unwrap();
        quick_messages_delete(&a.core, a.message("only a").await).await.unwrap();
        let id = b.message("same").await;
        let error = quick_messages_update(&b.core, id, None, Some("from b".into())).await.unwrap_err();
        assert!(error.to_string().contains("其他设备"), "{error}");
        let mut rows = b.messages().await;
        rows.sort();
        assert_eq!(
            rows,
            [message("new", "n", false), message("only b", "x", false), message("same", "from a", false)]
        );

        // 普通设备：共享的只读，自己加的留在本机。
        hub.store().set_controller(&b.node_id, false).unwrap();
        b.sync().await;
        let id = b.message("same").await;
        assert!(quick_messages_delete(&b.core, id).await.is_err());
        quick_messages_create(&b.core, "mine".into(), "m".into()).await.unwrap();
        b.sync().await;
        assert!(b.messages().await.contains(&message("mine", "m", false)));
        assert!(b.messages().await.contains(&message("same", "from a", true)));
        a.sync().await;
        assert!(!a.messages().await.iter().any(|row| row.0 == "mine"));

        // 凭据失效时目录是空的，不能当成被删；退网后内容留着、归本机。
        hub.store().revoke_device(&b.node_id).unwrap();
        let _ = b.core.hub_sync.sync_once().await;
        let settle = || reconcile(&b.core.db.conn, &b.core.hub_sync, &EventEmitter::Noop);
        settle().await.unwrap();
        assert_eq!(b.messages().await.len(), 4);
        MeshMembership::remove(b.dir.path()).unwrap();
        b.core.hub_sync.reload_membership().unwrap();
        settle().await.unwrap();
        quick_messages_delete(&b.core, id).await.unwrap();
        assert_eq!(b.messages().await.len(), 3);
        hub.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn interface_language_is_shared() {
        use system_settings::{get_system_language_settings, update_system_language_settings};
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub, true).await, Device::join(&hub, false).await);
        let language = |language: &str| serde_json::from_value(json!({ "mode": "manual", "language": language })).unwrap();
        let current = async |device: &Device| {
            let settings = get_system_language_settings(&device.core).await.unwrap();
            serde_json::to_value(settings).unwrap()["language"].as_str().unwrap().to_owned()
        };
        update_system_language_settings(&a.core, language("zh_cn")).await.unwrap();
        b.sync().await;
        assert_eq!(current(&b).await, "zh_cn");
        // 普通设备改不了共享的；提醒设置与它同一类条目，互不混淆。
        assert!(update_system_language_settings(&b.core, language("en")).await.is_err());
        set_provider_alert_prefs(&a.core, Default::default()).await.unwrap();
        b.sync().await;
        assert_eq!(current(&b).await, "zh_cn");
        // 退网后归本机，能自己改。
        MeshMembership::remove(b.dir.path()).unwrap();
        b.core.hub_sync.reload_membership().unwrap();
        reconcile(&b.core.db.conn, &b.core.hub_sync, &EventEmitter::Noop).await.unwrap();
        update_system_language_settings(&b.core, language("en")).await.unwrap();
        assert_eq!((current(&a).await, current(&b).await), ("zh_cn".into(), "en".into()));
        hub.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn subscriptions_follow_the_provider_and_prefs_are_shared() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub, true).await, Device::join(&hub, false).await);
        let payload = |remaining: u32| {
            serde_json::from_value(json!({
                "resetCards": [{ "id": "c", "label": "c", "remaining": remaining, "remindDaysBefore": 3 }]
            }))
            .unwrap()
        };
        // 两台设备上同一个服务商的编号不同。
        create_model_provider_core(
            &b.core.db, "own".into(), "https://own.example".into(), String::new(), String::new(),
            None, None, None, None, None, None,
        )
        .await
        .unwrap();
        let on_a = a.provider().await;
        save_provider_subscription(&a.core, on_a.clone(), payload(2)).await.unwrap();
        save_provider_subscription(&a.core, "login:codex".into(), payload(5)).await.unwrap();
        consume_provider_reset_card(&a.core, on_a.clone(), "c".into(), -1).await.unwrap();
        let mut prefs = crate::model_provider::subscription::ProviderAlertPrefs::default();
        prefs.dnd_enabled = !prefs.dnd_enabled;
        set_provider_alert_prefs(&a.core, prefs.clone()).await.unwrap();

        // 服务商还没到时先不写，到了再对上。
        b.sync().await;
        assert_eq!(list_provider_subscriptions(&b.core).await.unwrap().len(), 1);
        let on_b = b.provider().await;
        assert_ne!(on_a, on_b);
        b.sync().await;
        let subscriptions = list_provider_subscriptions(&b.core).await.unwrap();
        assert_eq!(subscriptions[&on_b].reset_cards[0].remaining, 1);
        assert_eq!(subscriptions["login:codex"].reset_cards[0].remaining, 5);
        let shared = provider_subscription_service::get_alert_prefs(&b.core.db.conn).await.unwrap();
        assert_eq!(shared, prefs);

        // 普通设备不能改共享的，本机内容不变；只在本机的服务商照旧。
        assert!(save_provider_subscription(&b.core, on_b.clone(), payload(9)).await.is_err());
        assert!(set_provider_alert_prefs(&b.core, Default::default()).await.is_err());
        assert_eq!(list_provider_subscriptions(&b.core).await.unwrap(), subscriptions);
        save_provider_subscription(&b.core, "provider:1".into(), payload(1)).await.unwrap();

        // 清空等于删除；其他设备留着的旧记录不会让它复活，用户重新填的可以。
        save_provider_subscription(&a.core, "login:codex".into(), Default::default()).await.unwrap();
        let c = Device::join(&hub, true).await;
        provider_subscription_service::upsert(&c.core.db.conn, "login:codex", &payload(7)).await.unwrap();
        c.sync().await;
        assert!(list_provider_subscriptions(&c.core).await.unwrap().is_empty());
        save_provider_subscription(&a.core, "login:codex".into(), payload(3)).await.unwrap();
        b.sync().await;
        let subscriptions = list_provider_subscriptions(&b.core).await.unwrap();
        assert_eq!(subscriptions["login:codex"].reset_cards[0].remaining, 3);

        // 离线：管理设备也不能改，免得各改各的。
        hub.shutdown().await.unwrap();
        let _ = a.core.hub_sync.sync_once().await;
        assert!(save_provider_subscription(&a.core, on_a.clone(), payload(0)).await.is_err());
        assert_eq!(list_provider_subscriptions(&a.core).await.unwrap()[&on_a].reset_cards[0].remaining, 1);
    }
}
