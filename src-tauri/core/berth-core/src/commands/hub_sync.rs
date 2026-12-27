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
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berth_mesh::protocol::{SyncItemHeader, SyncKind};
use berth_mesh::{
    HubSyncClientError, HubSyncEngine, HubSyncEngineEvent,
    HubSyncReadResult, HubSyncStatus, HubSyncWriteResult, MeshMembership,
};
use berth_project_core::local_import::{import_local_light_assets, LocalImportReport};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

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
        let usage = crate::model_provider::usage_share::attach(engine.clone(), conn.clone(), data_dir.clone());
        // 停机期间退过网：不会再有状态变化的通知，启动时对齐一次。
        spawn_plugin_sync(engine.clone());
        spawn_file_watch(conn.clone(), engine.clone());
        spawn_periodic_sync(conn.clone(), data_dir.clone(), engine.clone(), emitter.clone());
        loop {
            match rx.recv().await {
                Ok(HubSyncEngineEvent::Change(header)) => {
                    let is_provider = header.kind == SyncKind::Provider;
                    let is_plugin = header.kind == SyncKind::Plugin;
                    let is_setting = crate::hub_settings::handles(&header.kind);
                    if crate::hub_assets::handles(&header.kind) {
                        spawn_asset_sync(conn.clone(), engine.clone());
                    }
                    if crate::hub_plugin_data::handles(&header.kind) {
                        spawn_plugin_data_sync(engine.clone());
                    }
                    emit_event(&emitter, EVENT_HUB_SYNC_CHANGE, &header);
                    if is_plugin {
                        spawn_plugin_sync(engine.clone());
                    }
                    if crate::model_provider::usage_share::handles(&header.kind) {
                        let (usage, emitter, header) = (usage.clone(), emitter.clone(), header.clone());
                        crate::rt::spawn(async move { usage.apply(&[header], &emitter).await });
                    }
                    if is_setting {
                        let (conn, engine, emitter) = (conn.clone(), engine.clone(), emitter.clone());
                        crate::rt::spawn(async move {
                            if let Err(err) = crate::hub_settings::reconcile(&conn, &engine, &emitter).await {
                                tracing::warn!("[hub_settings] 与 Hub 对齐失败，稍后重试: {err}");
                            }
                        });
                    }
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
                    {
                        let (usage, emitter) = (usage.clone(), emitter.clone());
                        crate::rt::spawn(async move { usage.apply_all(&emitter).await });
                    }
                    spawn_plugin_sync(engine.clone());
                    spawn_asset_sync(conn.clone(), engine.clone());
                    spawn_plugin_data_sync(engine.clone());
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
                    // 退网后插件改归本机自管。
                    if !status.configured {
                        spawn_plugin_sync(engine.clone());
                    }
                    emit_event(&emitter, EVENT_HUB_SYNC_STATUS, &status);
                    // 上线、退网、角色变化。
                    spawn_asset_sync(conn.clone(), engine.clone());
                    spawn_plugin_data_sync(engine.clone());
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
                    spawn_plugin_sync(engine.clone());
                    spawn_asset_sync(conn.clone(), engine.clone());
                    spawn_plugin_data_sync(engine.clone());
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// 插件变更的推送主题（`data_watch`）：界面据此重读 Agent 列表与插件视图。
pub(crate) const PLUGINS_TOPIC: &str = "plugins";
/// 插件下载失败后的重试间隔：从 1 分钟起翻倍，最长 1 小时；重新连上或目录有变化时立即重试。
const PLUGIN_RETRY_MIN: Duration = Duration::from_secs(60);
const PLUGIN_RETRY_MAX: Duration = Duration::from_secs(3600);

static PLUGIN_GATE: LazyLock<Arc<SingleFlightGate<Arc<HubSyncEngine>>>> =
    LazyLock::new(|| Arc::new(SingleFlightGate::new()));
static PLUGIN_RETRY: Mutex<Option<Duration>> = Mutex::new(None);

/// 本机与 Hub 还没对上的插件和原因：改了还没传上去的，没下载成的。
static PLUGIN_PROBLEMS: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

pub(crate) fn plugin_problem(id: &str) -> Option<String> {
    PLUGIN_PROBLEMS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(id).cloned()
}

/// 管理设备上改好的插件传到 Hub，再把本机插件对齐到 Hub，有变化就通知界面；返回是否全部下载成功。
pub(crate) async fn sync_plugins(engine: &HubSyncEngine) -> bool {
    let (published, waiting) = berth_project_core::hub_plugins::publish_updates(engine).await;
    for change in &published {
        let version = change.version.as_deref().unwrap_or("-");
        tracing::info!("[plugins] 已更新到 Hub: {} {version}", change.id);
    }
    let mut outcome = berth_project_core::hub_plugins::sync(engine).await;
    let problems: BTreeMap<_, _> = waiting.into_iter().chain(outcome.failed.iter().cloned()).collect();
    {
        let mut known = PLUGIN_PROBLEMS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if *known != problems {
            outcome.changed = true;
            *known = problems;
        }
    }
    for backup in &outcome.backups {
        tracing::info!("[plugins] 本机插件已由 Hub 版本替换，原目录备份在 {}", backup.display());
    }
    for (id, error) in &outcome.failed {
        tracing::warn!("[plugins] 从 Hub 同步插件 `{id}` 失败，稍后重试: {error}");
    }
    if outcome.changed {
        crate::data_watch::changed(PLUGINS_TOPIC);
    }
    outcome.failed.is_empty()
}

/// 后台把本机插件对齐到 Hub（`hub_plugins::sync`）；与项目、服务商的对齐分开，下载慢不拖住它们。
fn spawn_plugin_sync(engine: Arc<HubSyncEngine>) {
    PLUGIN_GATE.trigger(engine, |engine| async move {
        let complete = sync_plugins(&engine).await;
        let delay = {
            let mut retry = PLUGIN_RETRY.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            *retry = (!complete)
                .then(|| retry.map_or(PLUGIN_RETRY_MIN, |last| (last * 2).min(PLUGIN_RETRY_MAX)));
            *retry
        };
        if let Some(delay) = delay {
            crate::rt::spawn(async move {
                tokio::time::sleep(delay).await;
                // 这期间已经成功过，或另一次失败排了更晚的重试，就不用再跑。
                let due = *PLUGIN_RETRY.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if due == Some(delay) {
                    spawn_plugin_sync(engine);
                }
            });
        }
    });
}

/// 专家、提示词、Skill、MCP 变更的推送主题（`data_watch`）。
const EXPERTS_TOPIC: &str = "experts";
/// 本机文件一改就对齐（[`spawn_file_watch`]），这里只补监视漏掉的；没变时只比对文件大小与时间。
const ASSET_SCAN_INTERVAL: Duration = Duration::from_secs(60);
/// 共享资产目录的监视主题。
const ASSET_FILES_TOPIC: &str = "hub:assets";
/// 停笔这么久才对齐，一直在写时最多等 [`FILES_MAX_WAIT`]：存一个 Skill 常是连着写好几个文件。
const FILES_QUIET: Duration = Duration::from_secs(2);
const FILES_MAX_WAIT: Duration = Duration::from_secs(10);

type AssetRequest = (sea_orm::DatabaseConnection, Arc<HubSyncEngine>);
static ASSET_GATE: LazyLock<Arc<SingleFlightGate<AssetRequest>>> =
    LazyLock::new(|| Arc::new(SingleFlightGate::new()));

/// 后台把本机的专家、提示词、Skill、MCP 与 Hub 对齐（[`crate::hub_assets::sync`]），有变化就通知界面。
pub(crate) fn spawn_asset_sync(conn: sea_orm::DatabaseConnection, engine: Arc<HubSyncEngine>) {
    /// 上次告诉界面的共享状态。
    static SHOWN: Mutex<Option<crate::hub_assets::AssetState>> = Mutex::new(None);
    ASSET_GATE.trigger((conn, engine), |(conn, engine)| async move {
        // 权威目录是 BERTH_HOME，不是应用数据目录。
        let home = crate::platform::paths::berth_home_dir();
        let synced = match crate::db::service::model_provider_service::hub_links(&conn).await {
            Ok(providers) => crate::hub_assets::sync(&home, &engine, &providers).await,
            Err(error) => Err(error.to_string()),
        };
        let outcome = synced.unwrap_or_else(|error| {
            tracing::warn!("[hub_assets] 与 Hub 对齐失败，稍后重试: {error}");
            Default::default()
        });
        if !outcome.published.is_empty() {
            tracing::info!("[hub_assets] 已更新到 Hub: {}", outcome.published.join(", "));
        }
        for backup in &outcome.backups {
            tracing::info!("[hub_assets] 换掉或删掉的内容备份在 {}", backup.display());
        }
        if outcome.more {
            spawn_asset_sync(conn.clone(), engine.clone());
        }
        let state = Some(crate::hub_assets::state(&home, &engine));
        let mut shown = SHOWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if outcome.changed || *shown != state {
            *shown = state;
            crate::data_watch::changed(EXPERTS_TOPIC);
        }
    });
}

static PLUGIN_DATA_GATE: LazyLock<Arc<SingleFlightGate<Arc<HubSyncEngine>>>> =
    LazyLock::new(|| Arc::new(SingleFlightGate::new()));

/// 后台把插件声明共享的数据与 Hub 对齐（[`crate::hub_plugin_data::sync`]）。界面里跑过插件脚本后也来一次；
/// Agent 从终端里写的由定时对齐发现。
pub(crate) fn spawn_plugin_data_sync(engine: Arc<HubSyncEngine>) {
    PLUGIN_DATA_GATE.trigger(engine, |engine| async move {
        let home = crate::platform::paths::berth_home_dir();
        let plugins = match crate::rt::spawn_blocking(crate::hub_plugin_data::plugins).await {
            Ok(plugins) if !plugins.is_empty() => plugins,
            _ => return,
        };
        let outcome = crate::hub_plugin_data::sync(&home, &engine, &plugins).await.unwrap_or_else(|error| {
            tracing::warn!("[hub_plugin_data] 与 Hub 对齐失败，稍后重试: {error}");
            Default::default()
        });
        if outcome.published > 0 {
            tracing::info!("[hub_plugin_data] 已更新到 Hub: {} 条", outcome.published);
        }
        for backup in &outcome.backups {
            tracing::info!("[hub_plugin_data] 换掉或删掉的内容备份在 {}", backup.display());
        }
        if let Some(first) = outcome.failed.first() {
            tracing::warn!("[hub_plugin_data] {} 条没有同步，稍后重试；第一条 {first}", outcome.failed.len());
        }
        for plugin in outcome.changed {
            crate::data_watch::changed(&plugin_topic(&plugin));
        }
    });
}

/// 哪些原件没传到 Hub 有变化（`knowledge_file_problems`）。
const KNOWLEDGE_FILES_TOPIC: &str = "knowledge-files";

static FILE_GATE: LazyLock<Arc<SingleFlightGate<Arc<HubSyncEngine>>>> =
    LazyLock::new(|| Arc::new(SingleFlightGate::new()));

/// 后台把资料目录里的原件传到 Hub（[`crate::hub_files::publish`]）。
fn spawn_file_publish(engine: Arc<HubSyncEngine>) {
    FILE_GATE.trigger(engine, |engine| async move {
        match crate::hub_files::publish(&crate::platform::paths::knowledge_files_dir(), &engine).await {
            Ok(None) => {}
            Ok(Some(outcome)) => {
                if outcome.published + outcome.removed > 0 {
                    tracing::info!("[hub_files] 原件传到 Hub {} 个，删掉 {} 个", outcome.published, outcome.removed);
                }
                let first = outcome.problems.iter().next().map(|(path, reason)| format!("{path}: {reason}"));
                if crate::hub_files::remember(outcome.problems) {
                    if let Some(first) = first {
                        tracing::warn!("[hub_files] 有原件没传到 Hub，如 {first}");
                    }
                    crate::data_watch::changed(KNOWLEDGE_FILES_TOPIC);
                }
            }
            Err(error) => tracing::warn!("[hub_files] 原件没有对齐，稍后继续: {error}"),
        }
    });
}

async fn knowledge_file_problems_core(
    engine: &HubSyncEngine,
) -> Result<std::collections::BTreeMap<String, String>, HubSyncCommandError> {
    Ok(crate::hub_files::problems(engine))
}

async fn fetch_knowledge_file(core: &crate::Core, node_id: &str, path: &str) -> Result<Option<PathBuf>, HubSyncCommandError> {
    crate::hub_files::fetch(&core.data_dir, &core.hub_sync, node_id, path)
        .await
        .map_err(|message| HubSyncCommandError { code: "transfer_failed", message })
}

/// 登记要监视的目录；重复登记无副作用，目录被整个换掉后靠定时对齐重新登记。
async fn watch_files() {
    let _ = crate::rt::spawn_blocking(|| {
        let home = crate::platform::paths::berth_home_dir();
        for dir in crate::hub_assets::dirs(&home) {
            crate::data_watch::watch(&dir, ASSET_FILES_TOPIC);
        }
        for plugin in crate::hub_plugin_data::plugins() {
            // 与插件页面读数据时登记的是同一个目录、同一个主题。
            crate::data_watch::watch(&home.join("state").join(&plugin.id), &plugin_topic(&plugin.id));
        }
    })
    .await;
}

fn plugin_topic(plugin: &str) -> String {
    format!("plugin:{plugin}")
}

/// 等到有共享的文件改动并停笔，返回 `(资产, 插件数据)` 各有没有动过；通道关了返回 `None`。
async fn next_file_changes(
    changes: &mut tokio::sync::broadcast::Receiver<BTreeSet<String>>,
) -> Option<(bool, bool)> {
    use tokio::sync::broadcast::error::RecvError;
    let (mut assets, mut plugin_data) = (false, false);
    let mut deadline = None;
    loop {
        let received = match deadline {
            None => changes.recv().await,
            Some(end) => {
                let until = (tokio::time::Instant::now() + FILES_QUIET).min(end);
                match tokio::time::timeout_at(until, changes.recv()).await {
                    Ok(received) => received,
                    Err(_) => return Some((assets, plugin_data)),
                }
            }
        };
        let (asset, data) = match received {
            Ok(topics) => (
                topics.contains(ASSET_FILES_TOPIC),
                topics.iter().any(|topic| topic.starts_with("plugin:")),
            ),
            Err(RecvError::Lagged(_)) => (true, true),
            Err(RecvError::Closed) => return None,
        };
        if asset || data {
            assets |= asset;
            plugin_data |= data;
            deadline.get_or_insert_with(|| tokio::time::Instant::now() + FILES_MAX_WAIT);
        }
    }
}

/// 编辑器、Agent、命令行直接改了共享的文件：停笔后马上对齐，不等定时那一轮。
/// 对齐自己写的文件也会触发一轮，那一轮没有差别，到此为止。
fn spawn_file_watch(conn: sea_orm::DatabaseConnection, engine: Arc<HubSyncEngine>) {
    let mut changes = crate::data_watch::subscribe();
    crate::rt::spawn(async move {
        while let Some((assets, plugin_data)) = next_file_changes(&mut changes).await {
            if assets {
                spawn_asset_sync(conn.clone(), engine.clone());
            }
            if plugin_data {
                spawn_plugin_data_sync(engine.clone());
            }
        }
    });
}

/// 定时对齐：补上文件监视漏掉的和前面没成功的；插件提交后没有文件变动，靠这里发现。
fn spawn_periodic_sync(
    conn: sea_orm::DatabaseConnection,
    data_dir: PathBuf,
    engine: Arc<HubSyncEngine>,
    emitter: EventEmitter,
) {
    crate::rt::spawn(async move {
        for round in 0u64.. {
            watch_files().await;
            if round > 0 {
                spawn_plugin_sync(engine.clone());
            }
            spawn_asset_sync(conn.clone(), engine.clone());
            spawn_plugin_data_sync(engine.clone());
            spawn_file_publish(engine.clone());
            // 服务商与设置改动时已直接写 Hub，这里只管重试，不用那么勤。
            if round % 5 == 4 {
                spawn_reconcile_task(
                    conn.clone(),
                    data_dir.clone(),
                    engine.clone(),
                    Some(emitter.clone()),
                );
            }
            tokio::time::sleep(ASSET_SCAN_INTERVAL).await;
        }
    });
}

async fn assets_state_core(
    engine: &HubSyncEngine,
) -> Result<crate::hub_assets::AssetState, HubSyncCommandError> {
    Ok(crate::hub_assets::state(&crate::platform::paths::berth_home_dir(), engine))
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
    if let Some(emitter) = emitter {
        if let Err(err) =
            crate::model_provider::hub_sync::reconcile(&conn, &data_dir, &engine, &emitter).await
        {
            tracing::debug!("[hub_sync] 共享模型服务商自动对齐跳过或失败: {err}");
        }
        // 订阅按服务商对应，排在服务商后面。
        if let Err(err) = crate::hub_settings::reconcile(&conn, &engine, &emitter).await {
            tracing::warn!("[hub_settings] 与 Hub 对齐失败，稍后重试: {err}");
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
    let (desired, temporarily_unavailable) = crate::rt::spawn_blocking(move || {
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
        hub_assets_state(core) => assets_state_core(&core.hub_sync);
        knowledge_file_fetch(core, node_id: String, path: String) => fetch_knowledge_file(&core, &node_id, &path);
        knowledge_file_problems(core) => knowledge_file_problems_core(&core.hub_sync);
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

    #[tokio::test]
    async fn file_edits_are_handled_together_once_they_settle() {
        let (send, mut changes) = tokio::sync::broadcast::channel(8);
        let topics = |topic: &str| BTreeSet::from([topic.to_owned()]);
        send.send(topics("terminals")).unwrap();
        send.send(topics(ASSET_FILES_TOPIC)).unwrap();
        let writer = tokio::spawn({
            let (send, more) = (send.clone(), topics("plugin:translate"));
            async move {
                tokio::time::sleep(FILES_QUIET / 2).await;
                send.send(more).unwrap();
            }
        });
        let started = std::time::Instant::now();
        // 还没停笔时又写了一批：并成一次，从最后一次写入重新算。
        assert_eq!(next_file_changes(&mut changes).await, Some((true, true)));
        assert!(started.elapsed() >= FILES_QUIET * 3 / 2 && started.elapsed() < FILES_MAX_WAIT);
        writer.await.unwrap();
        drop(send);
        assert_eq!(next_file_changes(&mut changes).await, None);
    }
}
