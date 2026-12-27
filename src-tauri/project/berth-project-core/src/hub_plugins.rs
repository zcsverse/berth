//! 组网共用的插件：权威副本在守望节点（`SyncKind::Plugin`），CLI 与界面共用这里的写操作；
//! 各设备的 `tools/<id>/` 是缓存，由 [`sync`] 对齐。
//!
//! 只有管理端能写（守望节点把关）；覆盖或删除时守望节点自动留下上一版（`SyncKind::PluginPrevious`）。

use std::path::PathBuf;

use berth_mesh::protocol::{SyncItem, SyncItemHeader, SyncKind, CHUNKED_KEY, MAX_CHUNK_BYTES, MAX_SYNC_BODY_BYTES};
use berth_mesh::{
    HubClient, HubSyncClientError, HubSyncEngine, HubSyncStatus, HubSyncWriteResult,
};
use berth_tool_core::archive::{self, PluginArchive};
use berth_tool_core::error::ToolCoreError;
use berth_tool_core::{manifest, plugins, shared};
use semver::Version;
use serde::Serialize;
use serde_json::{json, Value};

/// 后台同步与界面改完后的立即对齐会撞在一起，同一个插件目录不能两边一起换、一边换一边打包。
static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 写插件失败的原因。
#[derive(Debug, thiserror::Error)]
pub enum HubPluginError {
    #[error("this device has not joined a Hub")]
    NotJoined,
    #[error("the Hub is too old to store plugins; update Berth on it first")]
    HubTooOld,
    #[error("plugin '{id}' is {actual} KB packed; the limit is {limit} KB")]
    TooLarge {
        id: String,
        actual: usize,
        limit: usize,
    },
    #[error("plugin '{0}' was changed by another device; try again")]
    Conflict(String),
    #[error("the Hub has no plugin '{0}'")]
    NotOnHub(String),
    #[error("{0}")]
    Package(String),
    #[error("the Hub keeps no previous version of plugin '{0}'")]
    NoPrevious(String),
    #[error(transparent)]
    Hub(#[from] HubSyncClientError),
}

/// 一次写入的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubPluginChange {
    pub id: String,
    pub version: Option<String>,
    pub sha256: String,
    pub revision: u64,
    /// 中心已经是这份内容，没有写入。
    pub unchanged: bool,
}

impl HubPluginChange {
    fn new(header: &SyncItemHeader, unchanged: bool) -> Self {
        Self {
            id: header.id.clone(),
            version: header.meta["version"].as_str().map(str::to_owned),
            sha256: header.meta["sha256"].as_str().unwrap_or_default().to_owned(),
            revision: header.revision,
            unchanged,
        }
    }
}

/// 其他设备也能取到的来源才写进组网：本机路径换台设备就失效，带账号的地址会把口令发给所有设备。
fn shareable(source: &str) -> bool {
    match source.split_once("://") {
        Some(("https" | "http", rest)) => {
            !rest.split(['/', '#']).next().unwrap_or_default().contains('@')
        }
        Some((scheme, _)) => scheme == "ssh",
        None => source.starts_with("git@"),
    }
}

/// 守望节点上有过的最高版本：自动上传只传比它新的，退回上一版后才不会被哪台设备上的新版顶回去。
const NEWEST_KEY: &str = "newest";

fn newest(meta: &Value) -> Option<Version> {
    let version = |key: &str| Version::parse(meta[key].as_str()?).ok();
    version(NEWEST_KEY).max(version("version"))
}

fn remember_newest(meta: &mut Value, current: Option<&SyncItemHeader>) {
    let before = current.and_then(|header| newest(&header.meta));
    if let Some(version) = newest(meta).max(before) {
        meta[NEWEST_KEY] = json!(version.to_string());
    }
}

/// 把管理设备上改好的插件传到守望节点（[`shared::update_to_publish`]）。只管守望节点上已经有的：
/// 新插件放不放进组网由人决定。返回传成的，以及还没传的 `(插件 id, 原因)`。
pub async fn publish_updates(engine: &HubSyncEngine) -> (Vec<HubPluginChange>, Vec<(String, String)>) {
    let _running = RUNNING.lock().await;
    let status = engine.status();
    let (mut published, mut waiting) = (Vec::new(), Vec::new());
    if !(status.configured && status.online && status.enforces_access && status.can_configure) {
        return (published, waiting);
    }
    for header in engine.list_catalog(Some(SyncKind::Plugin)) {
        let previous = engine.catalog_header(SyncKind::PluginPrevious, &header.id);
        // 旧版 Berth 写的条目没有 `newest`，上一版也算有过的。
        let Some(floor) = newest(&header.meta).max(previous.and_then(|header| newest(&header.meta))) else {
            continue;
        };
        let (id, meta) = (header.id.clone(), header.meta);
        let package = blocking(move || {
            let sha256 = meta["sha256"].as_str().unwrap_or_default();
            shared::update_to_publish(&id, &floor, (meta["version"].as_str(), sha256))
        });
        let result = match package.await {
            // 手头这份不是哪个来源的版本。
            Ok(Some(archive)) => publish(engine, &archive, None).await.map(Some).map_err(|error| error.to_string()),
            Ok(None) => Ok(None),
            Err(reason) => Err(reason),
        };
        match result {
            Ok(change) => published.extend(change),
            Err(reason) => waiting.push((header.id, reason)),
        }
    }
    (published, waiting)
}

/// 把打好的包传到守望节点，成为组网里的当前版本。内容没变就不写；停用状态保持不变。
/// `origin` 是包的 `(来源, rev)`：有它，任一管理设备都能更新这个插件。
pub async fn publish(
    engine: &HubSyncEngine,
    archive: &PluginArchive,
    origin: Option<(String, String)>,
) -> Result<HubPluginChange, HubPluginError> {
    prepare(engine).await?;
    let current = engine.catalog_header(SyncKind::Plugin, &archive.id);
    if let Some(header) = current.as_ref().filter(|header| !header.deleted) {
        if header.meta["sha256"] == json!(archive.sha256) {
            return Ok(HubPluginChange::new(header, true));
        }
    }
    let enabled = current
        .as_ref()
        .filter(|header| !header.deleted)
        .and_then(|header| header.meta["enabled"].as_bool())
        .unwrap_or(true);
    let mut meta = json!({
        "version": archive.version,
        "berth": archive.berth,
        "sha256": archive.sha256,
        "size": archive.bytes.len(),
        "enabled": enabled,
    });
    remember_newest(&mut meta, current.as_ref());
    if let Some((source, rev)) = origin.filter(|(source, _)| shareable(source)) {
        meta["source"] = json!(source);
        meta["rev"] = json!(rev);
    }
    let packed = archive.bytes.clone();
    // 大的分块传，只传守望节点上没有的块；守望节点是旧版时整包放在正文里。
    if packed.len() > MAX_CHUNK_BYTES && engine.status().chunks {
        let tar = blocking(move || archive::tar(&packed)).await.map_err(HubPluginError::Package)?;
        if let Some(body) = engine.upload_chunks(tar).await? {
            return write(engine, &archive.id, current, meta, body).await;
        }
    }
    let body = archive.body();
    // 请求里还有 meta 与外层字段，留 64 KB。
    let limit = MAX_SYNC_BODY_BYTES - 64 * 1024;
    let encoded = body["archive"].as_str().map_or(0, str::len);
    if encoded > limit {
        return Err(HubPluginError::TooLarge {
            id: archive.id.clone(),
            actual: archive.bytes.len() / 1024,
            limit: limit / 4 * 3 / 1024,
        });
    }
    write(engine, &archive.id, current, meta, body).await
}

/// 退回守望节点留着的上一版；退回前的那版成为新的上一版，再退一次就回来。删掉的插件也这样找回。
pub async fn rollback(engine: &HubSyncEngine, id: &str) -> Result<HubPluginChange, HubPluginError> {
    prepare(engine).await?;
    let current = engine.catalog_header(SyncKind::Plugin, id);
    let mut previous: SyncItem = engine
        .get_item(SyncKind::PluginPrevious, id)
        .await?
        .item
        .ok_or_else(|| HubPluginError::NoPrevious(id.to_owned()))?;
    // 退的是内容；停用状态是现在的选择，不跟着退。
    if let Some(header) = current.as_ref().filter(|header| !header.deleted) {
        previous.meta["enabled"] = header.meta["enabled"].clone();
    }
    remember_newest(&mut previous.meta, current.as_ref());
    write(engine, id, current, previous.meta, previous.body).await
}

/// 组网里的当前版本；没有或已删除时报错。
fn current(engine: &HubSyncEngine, id: &str) -> Result<SyncItemHeader, HubPluginError> {
    engine
        .catalog_header(SyncKind::Plugin, id)
        .filter(|header| !header.deleted)
        .ok_or_else(|| HubPluginError::NotOnHub(id.to_owned()))
}

/// 在整个组网里启用 / 停用。
pub async fn set_enabled(
    engine: &HubSyncEngine,
    id: &str,
    enabled: bool,
) -> Result<HubPluginChange, HubPluginError> {
    prepare(engine).await?;
    let header = current(engine, id)?;
    let mut item = engine
        .get_item(SyncKind::Plugin, id)
        .await?
        .item
        .filter(|item| item.revision == header.revision)
        .ok_or_else(|| HubPluginError::Conflict(id.to_owned()))?;
    item.meta["enabled"] = json!(enabled);
    write(engine, id, Some(header), item.meta, item.body).await
}

/// 从插件的来源取最新版传到守望节点，各设备随后自动换上。
pub async fn update(engine: &HubSyncEngine, id: &str) -> Result<HubPluginChange, HubPluginError> {
    prepare(engine).await?;
    let source = current(engine, id)?.meta["source"].as_str().map(str::to_owned);
    let target = id.to_owned();
    let (archive, origin) = blocking(move || plugins::pack_latest(&target, source))
        .await
        .map_err(HubPluginError::Package)?;
    publish(engine, &archive, Some((origin.source, origin.rev))).await
}

/// 从组网里删除，各设备的缓存跟着删；守望节点留着最后一版，可用 [`rollback`] 找回。
pub async fn remove(engine: &HubSyncEngine, id: &str) -> Result<(), HubPluginError> {
    prepare(engine).await?;
    let revision = current(engine, id)?.revision;
    match engine.delete_item(SyncKind::Plugin, id, revision).await? {
        HubSyncWriteResult::Applied { .. } => Ok(()),
        HubSyncWriteResult::Conflict { .. } => Err(HubPluginError::Conflict(id.to_owned())),
    }
}

/// 把本机的插件缓存对齐到守望节点（宿主在目录有变化时调用）：下载新的、换掉旧的、删掉已删的。
///
/// - 离线、撤权时什么都不做，继续用缓存；退网后全部改归本机自管。
/// - 守望节点上没有的本机插件不动；插件目录是源码仓库时整个跳过。
/// - 要求更高 Berth 版本的那版不下载，保留现有的，升级 Berth 后自然补上。
pub async fn sync(engine: &HubSyncEngine) -> HubPluginSync {
    let _running = RUNNING.lock().await;
    let status = engine.status();
    let mut outcome = HubPluginSync::default();
    if status.configured && !status.online {
        return outcome;
    }
    let mut managed = shared::shared_ids();
    let headers = if status.configured {
        engine.list_catalog(Some(SyncKind::Plugin))
    } else {
        Vec::new()
    };
    if headers.is_empty() && managed.is_empty() {
        return outcome;
    }
    if status.configured {
        if blocking(|| Ok(shared::loads_from_source())).await.unwrap_or(true) {
            return outcome;
        }
        // 旧版守望节点不拦普通设备写入，那里的插件不可信，不装。
        if let Err(error) = require_plugin_store(engine.status()).await {
            outcome.failed.push(("*".into(), error.to_string()));
            return outcome;
        }
    }
    for header in headers {
        managed.retain(|id| *id != header.id);
        let id = header.id.clone();
        match fetch(engine, header).await {
            Ok((changed, backup)) => {
                outcome.changed |= changed;
                outcome.backups.extend(backup);
            }
            Err(error) => outcome.failed.push((id, error)),
        }
    }
    // 剩下的是本机归守望节点管、目录里却没有的：有墓碑是被删了；没有就是换了守望节点，改归本机。
    for id in managed {
        let deleted = status.configured
            && engine
                .catalog_header(SyncKind::Plugin, &id)
                .is_some_and(|header| header.deleted);
        let target = id.clone();
        let result = blocking(move || {
            if deleted {
                shared::remove(&target)
            } else {
                shared::detach(&target)
            }
        });
        match result.await {
            Ok(()) => outcome.changed = true,
            Err(error) => outcome.failed.push((id, error)),
        }
    }
    outcome
}

/// 一轮 [`sync`] 的结果。
#[derive(Debug, Default)]
pub struct HubPluginSync {
    /// 本机的插件文件、启用状态或归属有变化。
    pub changed: bool,
    /// 接管自管的旧插件时，原目录移到了这些位置。
    pub backups: Vec<PathBuf>,
    /// 没成功的 `(插件 id, 原因)`；旧的那份仍在用。
    pub failed: Vec<(String, String)>,
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, ToolCoreError> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

/// 这一版要求比本机更高的 Berth 时，返回它要求的版本范围。
pub fn required_berth(meta: &Value) -> Option<&str> {
    let range = meta["berth"].as_str()?;
    manifest::incompatibility(&json!({ "engines": { "berth": range } })).map(|_| range)
}

/// 按目录头对齐一个插件；返回本机有没有变化，与旧插件的备份位置。
async fn fetch(
    engine: &HubSyncEngine,
    header: SyncItemHeader,
) -> Result<(bool, Option<PathBuf>), String> {
    let too_new = |meta: &Value| required_berth(meta).is_some();
    if too_new(&header.meta) {
        return Ok((false, None));
    }
    let id = header.id;
    let sha256 = |meta: &Value| meta["sha256"].as_str().unwrap_or_default().to_owned();
    let enabled = |meta: &Value| meta["enabled"].as_bool().unwrap_or(true);
    let (target, sha, on) = (id.clone(), sha256(&header.meta), enabled(&header.meta));
    if let Some(changed) = blocking(move || shared::keep_current(&target, &sha, on)).await? {
        return Ok((changed, None));
    }
    let item = engine
        .get_item(SyncKind::Plugin, &id)
        .await
        .map_err(|error| error.to_string())?
        .item;
    // 刚被删掉、或刚换成要更高版本 Berth 的那版：随后的变更通知会再对齐一次。
    let Some(item) = item.filter(|item| !too_new(&item.meta)) else {
        return Ok((false, None));
    };
    let seed = match item.body.get(CHUNKED_KEY) {
        Some(_) => {
            let id = id.clone();
            blocking(move || shared::packed(&id)).await.unwrap_or_default()
        }
        None => Vec::new(),
    };
    let chunked = engine.download_chunks(&item.body, seed).await.map_err(|error| error.to_string())?;
    let backup = blocking(move || {
        let sha = sha256(&item.meta);
        let bytes = match chunked {
            Some(tar) => tar,
            None => archive::decode(&item.body, &sha)?,
        };
        shared::install(&id, &sha, enabled(&item.meta), &bytes)
    })
    .await?;
    Ok((true, backup))
}

/// 写之前追平目录，并确认守望节点会校验权限、保留上一版（旧版来者不拒，写上去等于没有防护）。
async fn prepare(engine: &HubSyncEngine) -> Result<(), HubPluginError> {
    require_plugin_store(engine.sync_once().await?).await
}

async fn require_plugin_store(status: HubSyncStatus) -> Result<(), HubPluginError> {
    let hub_url = status.hub_url.ok_or(HubPluginError::NotJoined)?;
    let hub = HubClient::new(&hub_url)
        .map_err(HubSyncClientError::from)?
        .status()
        .await
        .map_err(HubSyncClientError::from)?;
    if hub.plugin_store {
        Ok(())
    } else {
        Err(HubPluginError::HubTooOld)
    }
}

async fn write(
    engine: &HubSyncEngine,
    id: &str,
    current: Option<SyncItemHeader>,
    meta: Value,
    body: Value,
) -> Result<HubPluginChange, HubPluginError> {
    let base_rev = current.map_or(0, |header| header.revision);
    let mut result = engine
        .put_item(SyncKind::Plugin, id, base_rev, meta.clone(), body.clone())
        .await?;
    // 首次追平的目录快照不含墓碑：重装删掉的插件时版本号要从冲突里取。
    if let HubSyncWriteResult::Conflict { conflict } = &result {
        if conflict.deleted && base_rev == 0 {
            result = engine
                .put_item(SyncKind::Plugin, id, conflict.current_rev, meta, body)
                .await?;
        }
    }
    match result {
        HubSyncWriteResult::Applied { header } => Ok(HubPluginChange::new(&header, false)),
        HubSyncWriteResult::Conflict { .. } => Err(HubPluginError::Conflict(id.to_owned())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::{join_hub, HubSyncCacheConfig};
    use std::path::Path;

    fn package(dir: &Path, version: &str) -> PluginArchive {
        std::fs::write(
            dir.join("tool.json"),
            json!({"id": "demo", "version": version, "engines": {"berth": ">=0.40"}}).to_string(),
        )
        .unwrap();
        berth_tool_core::archive::pack(dir).unwrap()
    }

    async fn device(hub: &HubServer, name: &str) -> (tempfile::TempDir, HubSyncEngine, String) {
        let dir = tempfile::tempdir().unwrap();
        let token = hub.store().create_token(None, Some(600)).unwrap().token;
        let url = format!("http://{}", hub.api_addr());
        let (identity, _) = join_hub(dir.path(), &url, &token, name, "0.45.0").await.unwrap();
        let engine = HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).unwrap();
        (dir, engine, identity.node_id().to_string())
    }

    #[tokio::test]
    async fn publish_and_rollback_round_trip() {
        let hub_dir = tempfile::tempdir().unwrap();
        let local = "127.0.0.1:0".parse().unwrap();
        let hub = HubServer::start(HubConfig::new(local, local, hub_dir.path().to_path_buf()))
            .await
            .unwrap();
        let (_admin_dir, admin, admin_id) = device(&hub, "admin").await;
        let (_member_dir, member, _) = device(&hub, "member").await;
        hub.store().set_controller(&admin_id, true).unwrap();
        let package_dir = tempfile::tempdir().unwrap();
        let v1 = package(package_dir.path(), "1.0.0");
        let v2 = package(package_dir.path(), "2.0.0");

        // 普通设备写不了；原因说得清，且仍然在线、没被当成退网。
        let error = publish(&member, &v1, None).await.unwrap_err().to_string();
        assert!(error.contains("managing device"), "{error}");
        assert!(member.status().online && !member.status().unauthorized);

        let first = publish(&admin, &v1, None).await.unwrap();
        assert!(!first.unchanged);
        assert!(publish(&admin, &v1, None).await.unwrap().unchanged);
        assert!(matches!(rollback(&admin, "demo").await, Err(HubPluginError::NoPrevious(_))));

        publish(&admin, &v2, None).await.unwrap();
        assert_eq!(rollback(&admin, "demo").await.unwrap().sha256, v1.sha256);
        assert_eq!(rollback(&admin, "demo").await.unwrap().sha256, v2.sha256);

        // 停用、更新、退回互不影响：停用不挤掉上一版，换内容不改停用状态。
        assert!(set_enabled(&member, "demo", false).await.is_err());
        set_enabled(&admin, "demo", false).await.unwrap();
        assert_eq!(rollback(&admin, "demo").await.unwrap().sha256, v1.sha256);
        assert_eq!(current(&admin, "demo").unwrap().meta["enabled"], json!(false));
        set_enabled(&admin, "demo", true).await.unwrap();
        assert_eq!(rollback(&admin, "demo").await.unwrap().sha256, v2.sha256);
        assert_eq!(current(&admin, "demo").unwrap().meta["enabled"], json!(true));

        // 其他设备拿到的就是那份字节。
        member.sync_once().await.unwrap();
        let item = member.get_item(SyncKind::Plugin, "demo").await.unwrap().item.unwrap();
        assert_eq!(item.body, v2.body());
        assert_eq!(item.meta["sha256"], json!(v2.sha256));
        assert_eq!(item.meta["berth"], json!(">=0.40"));

        // 删掉的能找回；换一台没见过墓碑的管理设备也能重新上传。
        assert!(remove(&member, "demo").await.is_err());
        remove(&admin, "demo").await.unwrap();
        assert!(matches!(remove(&admin, "demo").await, Err(HubPluginError::NotOnHub(_))));
        let (_other_dir, other, other_id) = device(&hub, "other").await;
        hub.store().set_controller(&other_id, true).unwrap();
        assert_eq!(rollback(&other, "demo").await.unwrap().sha256, v2.sha256);
        hub.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn any_managing_device_updates_from_the_recorded_source() {
        let hub_dir = tempfile::tempdir().unwrap();
        let local = "127.0.0.1:0".parse().unwrap();
        let hub = HubServer::start(HubConfig::new(local, local, hub_dir.path().to_path_buf()))
            .await
            .unwrap();
        let (_admin_dir, admin, admin_id) = device(&hub, "admin").await;
        hub.store().set_controller(&admin_id, true).unwrap();
        let package_dir = tempfile::tempdir().unwrap();
        let origin = |source: &str| Some((source.to_owned(), "abc".to_owned()));
        let meta = |engine: &HubSyncEngine| current(engine, "demo").unwrap().meta;

        // 本机路径、带口令的地址不发给其他设备。
        let v1 = package(package_dir.path(), "1.0.0");
        publish(&admin, &v1, origin("https://user:secret@example.com/repo#demo")).await.unwrap();
        assert!(meta(&admin).get("source").is_none());
        for (source, shared) in [
            ("https://example.com/repo#demo", true),
            ("git@example.com:me/repo", true),
            ("ssh://git@example.com/repo", true),
            ("https://token@example.com/repo", false),
            ("/home/me/repo", false),
            ("file:///home/me/repo", false),
        ] {
            assert_eq!(shareable(source), shared, "{source}");
        }

        let v2 = package(package_dir.path(), "2.0.0");
        publish(&admin, &v2, origin("https://example.com/repo#demo")).await.unwrap();
        assert_eq!(meta(&admin)["source"], json!("https://example.com/repo#demo"));
        assert_eq!(meta(&admin)["rev"], json!("abc"));
        hub.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn a_device_follows_the_hub_and_keeps_its_cache_offline() {
        let home = tempfile::tempdir().unwrap();
        // 本 crate 里只有这个测试读写插件目录。
        std::env::set_var("BERTH_HOME", home.path());
        let tool = home.path().join("tools/demo/tool.json");
        let version = || {
            let raw: Value = serde_json::from_slice(&std::fs::read(&tool).unwrap()).unwrap();
            raw["version"].as_str().unwrap().to_owned()
        };
        let hub_dir = tempfile::tempdir().unwrap();
        let local = "127.0.0.1:0".parse().unwrap();
        let hub = HubServer::start(HubConfig::new(local, local, hub_dir.path().to_path_buf()))
            .await
            .unwrap();
        let (_admin_dir, admin, admin_id) = device(&hub, "admin").await;
        let (member_dir, member, _) = device(&hub, "member").await;
        hub.store().set_controller(&admin_id, true).unwrap();
        let package_dir = tempfile::tempdir().unwrap();
        let mine = home.path().join("tools/mine");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::write(mine.join("tool.json"), r#"{"id":"mine"}"#).unwrap();

        let v1 = package(package_dir.path(), "1.0.0");
        publish(&admin, &v1, None).await.unwrap();
        member.sync_once().await.unwrap();
        let first = sync(&member).await;
        assert!(first.changed && first.failed.is_empty(), "{first:?}");
        assert_eq!(version(), "1.0.0");
        assert!(!sync(&member).await.changed);

        // 要求更高版本 Berth 的那版不装，继续用现有的。
        let manifest = json!({"id": "demo", "version": "9", "engines": {"berth": ">=99"}});
        std::fs::write(package_dir.path().join("tool.json"), manifest.to_string()).unwrap();
        let too_new = berth_tool_core::archive::pack(package_dir.path()).unwrap();
        publish(&admin, &too_new, None).await.unwrap();
        member.sync_once().await.unwrap();
        let skipped = sync(&member).await;
        assert!(!skipped.changed && skipped.failed.is_empty(), "{skipped:?}");
        assert_eq!(version(), "1.0.0");

        // 大插件分块传，装出来的一样；后面的更新、退回也都带着它。
        let mut state = 1u32;
        let noise = (0..2 * MAX_CHUNK_BYTES).map(|_| {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            (state >> 24) as u8
        });
        let noise: Vec<u8> = noise.collect();
        std::fs::write(package_dir.path().join("icon.png"), &noise).unwrap();
        publish(&admin, &package(package_dir.path(), "2.0.0"), None).await.unwrap();
        let on_hub = admin.get_item(SyncKind::Plugin, "demo").await.unwrap().item.unwrap();
        assert!(on_hub.body.get(CHUNKED_KEY).is_some());
        member.sync_once().await.unwrap();
        let updated = sync(&member).await;
        assert!(updated.changed && updated.failed.is_empty(), "{updated:?}");
        assert_eq!(version(), "2.0.0");
        assert_eq!(std::fs::read(tool.with_file_name("icon.png")).unwrap(), noise);
        assert!(!sync(&member).await.changed);

        // 管理设备上改好、升了版本的自动传上去；退回之后不会又被顶上来。
        let age = |path: &Path| {
            let old = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
            std::fs::File::options().write(true).open(path).unwrap().set_modified(old).unwrap();
        };
        let bump = |version: &str| {
            let manifest = json!({"protocol": "berth.tool/1", "id": "demo", "version": version});
            std::fs::write(&tool, manifest.to_string()).unwrap();
            age(&tool);
            age(&tool.with_file_name("icon.png"));
        };
        admin.sync_once().await.unwrap();
        bump("2.1.0");
        assert!(publish_updates(&member).await.0.is_empty(), "普通设备不传");
        let (published, waiting) = publish_updates(&admin).await;
        assert_eq!(published.first().and_then(|new| new.version.as_deref()), Some("2.1.0"), "{waiting:?}");
        assert!(publish_updates(&admin).await.0.is_empty());
        rollback(&admin, "demo").await.unwrap();
        assert!(publish_updates(&admin).await.0.is_empty(), "退回后又被顶上来");
        bump("2.2.0");
        assert_eq!(publish_updates(&admin).await.0.len(), 1);

        // 守望节点上删掉的跟着删；本机自己的插件不动。
        let revision = admin.catalog_header(SyncKind::Plugin, "demo").unwrap().revision;
        admin.delete_item(SyncKind::Plugin, "demo", revision).await.unwrap();
        member.sync_once().await.unwrap();
        assert!(sync(&member).await.changed);
        assert!(!tool.exists() && mine.join("tool.json").exists());

        // 断线继续用缓存；退网后留着，改归本机自管。
        rollback(&admin, "demo").await.unwrap();
        member.sync_once().await.unwrap();
        sync(&member).await;
        hub.shutdown().await.unwrap();
        assert!(member.sync_once().await.is_err());
        assert!(!sync(&member).await.changed);
        assert_eq!(shared::shared_ids(), ["demo"]);
        std::fs::remove_file(member_dir.path().join("mesh_membership.json")).unwrap();
        member.reload_membership().unwrap();
        assert!(sync(&member).await.changed);
        assert!(tool.exists() && shared::shared_ids().is_empty());
        std::env::remove_var("BERTH_HOME");
    }

    #[tokio::test]
    async fn needs_a_hub() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), HubSyncCacheConfig::default()).unwrap();
        let package_dir = tempfile::tempdir().unwrap();
        let archive = package(package_dir.path(), "1.0.0");
        assert!(matches!(publish(&engine, &archive, None).await, Err(HubPluginError::NotJoined)));
    }
}
