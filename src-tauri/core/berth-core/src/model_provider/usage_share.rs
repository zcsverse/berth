//! 组网共用的账号额度：同一账号在 Hub 上只有一条，哪台设备查到更新的就写上去，其他设备直接用。
//!
//! 条目 id 是 `<agent>:<账号标识>` 或 `provider:<服务商的 Hub id>`。账号标识是不可还原的摘要，
//! 只传套餐、窗口、时间与上报设备名，不传凭证、邮箱。内容全在 `meta` 里，随目录推送，不用另外读取。
//! 数据属于哪个账号说不准的（见 `usage::attribute_local`）不上报。

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use berth_mesh::protocol::{SyncItemHeader, SyncKind};
use berth_mesh::{HubSyncEngine, MeshMembership};
use berth_project_core::entities::model_provider;
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::usage::{self, UsageState, UsageStatus, UsageWindow};
use crate::db::service::model_provider_service;
use crate::event_bridge::{emit_event, EventEmitter};

pub const KIND: &str = "account_usage";
/// 数字变了也至少隔这么久再写，会话进行中额度一直在变。
const CHANGED_INTERVAL_MS: i64 = 60 * 1000;
/// 数字没变时多久续一次时间：比缓存有效期略短，别的设备才不用自己再查。
const UNCHANGED_INTERVAL_MS: i64 = 4 * 60 * 1000;
/// 这么久没人更新的账号从 Hub 清掉。
const EXPIRE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    #[serde(default)]
    plan_type: Option<String>,
    windows: Vec<UsageWindow>,
    updated_at: i64,
    /// 上报的设备。
    device: String,
    /// 查的是服务商的哪一版配置；换过密钥后旧余额就不算数。
    #[serde(default)]
    provider_revision: Option<i64>,
}

/// 一条共享额度对应 Hub 上哪条。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ShareKey {
    id: String,
    provider_revision: Option<i64>,
}

impl ShareKey {
    pub(super) fn login(subject: &str, account: Option<&str>) -> Option<Self> {
        Some(Self { id: format!("{subject}:{}", account?), provider_revision: None })
    }

    pub(super) fn provider(row: &model_provider::Model) -> Option<Self> {
        Some(Self {
            id: format!("provider:{}", row.hub_id.as_deref()?),
            provider_revision: Some(row.hub_revision?),
        })
    }
}

/// 界面用：组网里每个账号的额度。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedUsage {
    #[serde(flatten)]
    pub state: UsageState,
    pub device: String,
    /// 本机正登录着这个账号，或是本机也有的服务商。
    pub own: bool,
}

#[derive(Clone)]
pub struct Share {
    engine: Arc<HubSyncEngine>,
    conn: DatabaseConnection,
    data_dir: PathBuf,
}

static SHARE: OnceLock<Share> = OnceLock::new();

/// 宿主启动时接上；没接上的进程（CLI）只查自己的。
pub fn attach(engine: Arc<HubSyncEngine>, conn: DatabaseConnection, data_dir: PathBuf) -> Share {
    SHARE.get_or_init(|| Share { engine, conn, data_dir }).clone()
}

pub(super) fn lookup(key: Option<&ShareKey>) -> Option<UsageState> {
    SHARE.get()?.lookup(key?)
}

/// 后台上报，不拖住查询。
pub(super) fn publish(key: Option<ShareKey>, state: &UsageState) {
    if let (Some(share), Some(key)) = (SHARE.get().cloned(), key) {
        let state = state.clone();
        crate::rt::spawn(async move { share.publish(&key, &state).await });
    }
}

fn kind() -> SyncKind {
    SyncKind::Custom(KIND.into())
}

pub fn handles(kind: &SyncKind) -> bool {
    kind.as_str() == KIND
}

/// 设备时钟快了会写出未来的时间，不能让它一直压着别人的，按守望节点收到的时刻封顶。
fn parse(header: &SyncItemHeader) -> Option<Meta> {
    let mut meta: Meta = serde_json::from_value(header.meta.clone()).ok()?;
    meta.updated_at = meta.updated_at.min(header.updated_at);
    Some(meta)
}

/// Hub 上已有 `shown` 时还要不要写；`since_write` 是距上次写入多久。
/// 数字变了按写入时间限频，不能只看两份数据隔多久：上次写入后很快又变、随后不再用的，要在下次读时补上。
fn worth_writing(shown: &Meta, state: &UsageState, updated_at: i64, since_write: i64) -> bool {
    let newer_by = updated_at - shown.updated_at;
    if shown.windows == state.windows && shown.plan_type == state.plan_type {
        return newer_by >= UNCHANGED_INTERVAL_MS;
    }
    newer_by > 0 && newer_by.max(since_write) >= CHANGED_INTERVAL_MS
}

fn to_state(subject: &str, meta: Meta) -> UsageState {
    let mut state = UsageState::new(subject, UsageStatus::Ready);
    state.plan_type = meta.plan_type;
    state.windows = meta.windows;
    state.windows.iter_mut().for_each(usage::zero_after_reset);
    state.updated_at = Some(meta.updated_at);
    state
}

impl Share {
    fn lookup(&self, key: &ShareKey) -> Option<UsageState> {
        let header = self.engine.catalog_header(kind(), &key.id).filter(|header| !header.deleted)?;
        let meta = parse(&header).filter(|meta| meta.provider_revision == key.provider_revision)?;
        Some(to_state("", meta))
    }

    async fn publish(&self, key: &ShareKey, state: &UsageState) {
        let status = self.engine.status();
        if !status.configured || !status.online || !usage::has_data(state) {
            return;
        }
        let Some(updated_at) = state.updated_at else { return };
        let header = self.engine.catalog_header(kind(), &key.id);
        let base_rev = header.as_ref().map_or(0, |header| header.revision);
        if let Some(header) = header.filter(|header| !header.deleted) {
            let shown = parse(&header).filter(|shown| shown.provider_revision == key.provider_revision);
            if shown.is_some_and(|shown| !worth_writing(&shown, state, updated_at, usage::now_ms() - header.updated_at)) {
                return;
            }
        }
        let Ok(Some(membership)) = MeshMembership::load(&self.data_dir) else { return };
        let meta = json!(Meta {
            plan_type: state.plan_type.clone(),
            windows: state.windows.clone(),
            updated_at,
            device: membership.device_name,
            provider_revision: key.provider_revision,
        });
        // 同时有别的设备写了就算了，两边都是刚查到的。
        if let Err(error) = self.engine.put_item(kind(), &key.id, base_rev, meta, Value::Null).await {
            tracing::warn!("[usage_share] 上报额度失败: {error}");
        }
    }

    fn headers(&self) -> Vec<SyncItemHeader> {
        self.engine.list_catalog(Some(kind()))
    }

    async fn providers(&self) -> Vec<model_provider::Model> {
        model_provider_service::list_all(&self.conn).await.unwrap_or_default()
    }

    /// 这条在本机叫什么；本机没登录这个账号、没有这个服务商时为 `None`。
    fn local(&self, header: &SyncItemHeader, meta: Meta, providers: &[model_provider::Model]) -> Option<UsageState> {
        let (subject, account) = header.id.split_once(':')?;
        if subject == "provider" {
            let row = providers.iter().find(|row| row.hub_id.as_deref() == Some(account))?;
            if row.hub_revision != meta.provider_revision {
                return None;
            }
            let mut state = to_state(&format!("provider:{}", row.id), meta);
            state.label = Some(row.name.clone());
            state.provider_id = Some(row.id);
            return Some(state);
        }
        (usage::current_account(subject)? == account).then(|| {
            let mut state = to_state(subject, meta);
            state.account = Some(account.to_owned());
            state
        })
    }

    /// Hub 上有更新：换进本机缓存，状态栏上有的跟着更新。
    pub async fn apply(&self, headers: &[SyncItemHeader], emitter: &EventEmitter) {
        let providers = self.providers().await;
        for header in headers.iter().filter(|header| !header.deleted) {
            let Some(state) = parse(header).and_then(|meta| self.local(header, meta, &providers)) else {
                continue;
            };
            let shown = match state.provider_id {
                Some(id) => providers.iter().any(|row| {
                    row.id == id && usage::show_in_status_bar(row.discovery_json.as_deref())
                }),
                None => usage::is_subject_visible(&state.subject),
            };
            if usage::cache_adopt(&state) && shown {
                emit_event(emitter, usage::EVENT_PROVIDER_USAGE_UPDATED, &state);
            }
        }
    }

    /// 目录追平后整份对一次：换上较新的、补报本机的，并清掉早就没人用的账号。
    pub async fn apply_all(&self, emitter: &EventEmitter) {
        let headers = self.headers();
        self.apply(&headers, emitter).await;
        // 连上之前本机已经查到的（启动时先读额度、后连上）补报。
        let providers = self.providers().await;
        for (subject, state) in usage::cache_snapshot() {
            let key = match state.provider_id {
                Some(id) => providers.iter().find(|row| row.id == id).and_then(ShareKey::provider),
                None => ShareKey::login(&subject, state.account.as_deref()),
            };
            if let Some(key) = key {
                self.publish(&key, &state).await;
            }
        }
        for header in &headers {
            let stale = parse(header).is_none_or(|meta| usage::now_ms() - meta.updated_at > EXPIRE_MS);
            if stale && self.engine.status().online {
                let _ = self.engine.delete_item(kind(), &header.id, header.revision).await;
            }
        }
    }

    pub async fn list(&self) -> Vec<SharedUsage> {
        let providers = self.providers().await;
        self.headers()
            .iter()
            .filter_map(|header| {
                let meta = parse(header)?;
                let device = meta.device.clone();
                if let Some(state) = self.local(header, meta.clone(), &providers) {
                    return Some(SharedUsage { state, device, own: true });
                }
                let subject = header.id.split_once(':')?.0;
                (subject != "provider").then(|| SharedUsage {
                    state: to_state(subject, meta),
                    device,
                    own: false,
                })
            })
            .collect()
    }
}

pub async fn list() -> Vec<SharedUsage> {
    match SHARE.get() {
        Some(share) => share.list().await,
        None => Vec::new(),
    }
}

/// 服务商删掉后，它的余额也从 Hub 删掉。
pub(crate) async fn forget_provider(engine: &HubSyncEngine, provider_hub_id: &str) {
    let id = format!("provider:{provider_hub_id}");
    if let Some(header) = engine.catalog_header(kind(), &id).filter(|header| !header.deleted) {
        if let Err(error) = engine.delete_item(kind(), &id, header.revision).await {
            tracing::warn!("[usage_share] 删除共享余额失败: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::model_provider::create_model_provider_core;
    use crate::model_provider::usage::{cache_snapshot, now_ms, tests::window};
    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::{join_hub, HubSyncCacheConfig};

    async fn device(hub: &HubServer, name: &str) -> (Share, i32, tempfile::TempDir) {
        let token = hub.store().create_token(None, Some(600)).unwrap().token;
        let dir = tempfile::tempdir().unwrap();
        let url = format!("http://{}", hub.api_addr());
        join_hub(dir.path(), &url, &token, name, "0.46.0").await.unwrap();
        let engine = Arc::new(HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).unwrap());
        engine.sync_once().await.unwrap();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        // 先占掉几个编号：两台设备上同一个服务商的本机编号不同。
        for _ in 0..name.len() {
            create_model_provider_core(
                &db, "x".into(), "https://x.example".into(), String::new(), String::new(),
                None, None, None, None, None, None,
            )
            .await
            .unwrap();
        }
        let id = model_provider_service::list_all(&db.conn).await.unwrap().last().unwrap().id;
        let link = Some(("provider_p".to_owned(), 1));
        model_provider_service::set_hub_link(&db.conn, id, link).await.unwrap();
        (Share { engine, conn: db.conn.clone(), data_dir: dir.path().into() }, id, dir)
    }

    fn ready(percent: i32, updated_at: i64) -> UsageState {
        UsageState {
            windows: vec![window(percent, None)],
            updated_at: Some(updated_at),
            ..UsageState::new("x", UsageStatus::Ready)
        }
    }

    #[test]
    fn a_last_change_soon_after_a_write_is_still_reported_later() {
        let shown = Meta {
            plan_type: None,
            windows: vec![window(64, None)],
            updated_at: 1_000_000,
            device: "a".into(),
            provider_revision: None,
        };
        // 上次写入后 40 秒又变了，之后再没用过。
        let last = 1_040_000;
        assert!(!worth_writing(&shown, &ready(71, last), last, 50_000));
        assert!(worth_writing(&shown, &ready(71, last), last, 300_000));
        // 没变的、比 Hub 上旧的，过多久都不写。
        assert!(!worth_writing(&shown, &ready(64, last), last, 300_000));
        assert!(!worth_writing(&shown, &ready(71, 999_000), 999_000, 300_000));
    }

    #[tokio::test]
    async fn one_device_reports_and_the_others_use_it() {
        let local = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
        let hub_dir = tempfile::tempdir().unwrap();
        let config = HubConfig::new(local, local, hub_dir.path().to_path_buf());
        let hub = HubServer::start(config).await.unwrap();
        // 两台都是普通设备：额度谁都能上报。
        let (a, _, _a) = device(&hub, "a").await;
        let (b, id, _b) = device(&hub, "device-b").await;
        let key = ShareKey { id: "provider:provider_p".into(), provider_revision: Some(1) };
        let login = ShareKey::login("some-agent", Some("0123")).unwrap();
        let now = now_ms();
        let revision = || a.engine.catalog_header(kind(), &key.id).map(|header| header.revision);

        a.publish(&key, &UsageState::new("x", UsageStatus::Error)).await;
        assert_eq!(revision(), None);
        a.publish(&key, &ready(10, now - 300_000)).await;
        assert_eq!(revision(), Some(1));
        // 变了但离上次太近、没变且还不用续、比 Hub 上的旧：都不写。
        a.publish(&key, &ready(11, now - 299_000)).await;
        a.publish(&key, &ready(10, now - 200_000)).await;
        a.publish(&key, &ready(9, now - 400_000)).await;
        assert_eq!(revision(), Some(1));
        a.publish(&key, &ready(42, now - 100_000)).await;
        assert_eq!(revision(), Some(2));
        a.publish(&login, &ready(70, now)).await;

        b.engine.sync_once().await.unwrap();
        b.apply_all(&EventEmitter::Noop).await;
        let subject = format!("provider:{id}");
        assert_eq!(cache_snapshot()[&subject].windows[0].used_percent, Some(42));
        // 本机没登录的账号也列出来，标明哪台设备报的。
        let listed: Vec<_> =
            b.list().await.into_iter().map(|row| (row.state.subject, row.device, row.own)).collect();
        assert!(listed.contains(&(subject, "a".into(), true)));
        assert!(listed.contains(&("some-agent".into(), "a".into(), false)));

        // 服务商换过配置（密钥）后，旧余额不再当成它的。
        assert!(b.lookup(&key).is_some());
        let changed = ShareKey { provider_revision: Some(2), ..key.clone() };
        assert!(b.lookup(&changed).is_none());
        forget_provider(&b.engine, "provider_p").await;
        assert!(b.lookup(&key).is_none());

        // 连上 Hub 之前查到的，追平目录时补报。
        let early = UsageState { account: Some("early".into()), ..ready(5, now) };
        usage::cache_adopt(&UsageState { subject: "early-agent".into(), ..early });
        a.apply_all(&EventEmitter::Noop).await;
        assert!(a.engine.catalog_header(kind(), "early-agent:early").is_some());

        // 设备时钟快了：时间按守望节点收到的封顶，别的设备之后仍能更新。
        let ahead = ShareKey::login("some-agent", Some("ahead")).unwrap();
        a.publish(&ahead, &ready(1, now + 86_400_000)).await;
        assert!(a.lookup(&ahead).unwrap().updated_at.unwrap() < now + 60_000);
    }
}
