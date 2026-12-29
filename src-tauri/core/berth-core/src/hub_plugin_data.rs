//! 组网共用的插件数据（tool.json `sharedData` 声明的条目，如翻译收藏、搜索记录）与专家记忆：Hub 是正本，
//! `$BERTH_HOME/state/<插件>/`、`$BERTH_HOME/memory/` 下的文件是缓存。每台设备都能改，逐条对齐：
//! - 一边改了就换到另一边；两边都改过，后改的留下，另一份进 `backups/hub/<时间>/`。
//! - 删除也会传开；一边删了、另一边改过的，保留改过的。
//! - 离线时照常读写本机，连上后补上。
//!
//! 对应到哪一版记在数据目录里的 [`RECORD`]：目录整个丢了，记录也没了，会从 Hub 补回来，
//! 不会当成用户把数据全删了。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::UNIX_EPOCH;

use berth_mesh::protocol::{SyncItemHeader, SyncKind, MAX_SYNC_BODY_BYTES};
use berth_mesh::{HubSyncEngine, HubSyncWriteResult};
use berth_tool_core::placement::SharedData;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::hub_assets::{
    decode_files, encode_files, hash_files, list_files, read_files, write_file, write_files, Files, Problem, TEMPORARY,
};

pub const KIND: &str = "plugin_data";
const RECORD: &str = ".hub-shared.json";
/// 同时上传或下载几条。
const CONCURRENCY: usize = 8;

/// 专家记忆在 Hub 上的来源名，与插件 id 同级。
pub const MEMORY: &str = "berth-memory";

/// 一处共享数据：一个插件的，或全部专家的记忆。
pub struct Plugin {
    pub id: String,
    /// 条目所在的目录，相对 `$BERTH_HOME`。
    pub base: PathBuf,
    /// 记录与监视的目录，相对 `$BERTH_HOME`。
    pub folder: PathBuf,
    pub shared: Vec<SharedData>,
    /// 只认这种结尾的文件；空为不限。
    pub suffix: &'static str,
}

impl Plugin {
    fn new(id: String, shared: Vec<SharedData>) -> Self {
        let folder = Path::new("state").join(&id);
        Self { id, base: folder.clone(), folder, shared, suffix: "" }
    }

    /// `memory/<专家>/{seed,learned}/<名字>.md`；索引 `MEMORY.md` 由各设备自己生成，写到一半的临时文件不算。
    fn memory() -> Self {
        Self {
            id: MEMORY.into(),
            base: PathBuf::new(),
            folder: "memory".into(),
            shared: vec![SharedData { dir: "memory".into(), depth: 3 }],
            suffix: ".md",
        }
    }

    fn contains(&self, entry: &str) -> bool {
        entry.ends_with(self.suffix) && self.shared.iter().any(|shared| shared.contains(entry))
    }
}

/// 本机启用的、声明了共享数据的插件，和专家记忆。
pub fn plugins() -> Vec<Plugin> {
    crate::tool::asset_repository::list_tool_asset_ids()
        .into_iter()
        .filter_map(|id| {
            let raw = crate::tool::plugin_page::manifest(&id).ok()?;
            let shared = berth_tool_core::placement::shared_data(&raw).0;
            (!shared.is_empty()).then(|| Plugin::new(id, shared))
        })
        .chain([Plugin::memory()])
        .collect()
}

fn kind() -> SyncKind {
    SyncKind::Custom(KIND.into())
}

pub fn handles(kind: &SyncKind) -> bool {
    kind.as_str() == KIND
}

/// 条目名可能很长、带任意文字，Hub 上用摘要当 id，名字放在 `meta.entry`。
fn item_id(plugin: &str, entry: &str) -> String {
    format!("{plugin}:{}", &format!("{:x}", Sha256::digest(entry))[..32])
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Mark {
    /// 本机这份来自 Hub 上的哪一版。
    revision: u64,
    /// 当时的内容；现在的对不上就是本机改过。
    hash: String,
    /// 当时文件的大小与时间，没变就不用重读。
    stamp: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    /// 来自哪个守望节点（`HubSyncEngine::hub_identity`）。
    hub: String,
    items: BTreeMap<String, Mark>,
}

fn load_record(root: &Path) -> Option<Record> {
    serde_json::from_slice(&fs::read(root.join(RECORD)).ok()?).ok()
}

/// 一条数据：一个文件或一个目录。
#[derive(Debug, Clone)]
enum Content {
    File(String),
    Dir(Files),
}

impl Content {
    fn read(path: &Path) -> Result<Self, String> {
        if path.is_dir() {
            return read_files(path, false).map(Self::Dir);
        }
        fs::read_to_string(path).map(Self::File).map_err(|error| error.to_string())
    }

    /// `local`：本机这一条的位置，大目录里已有的内容不用下载。
    async fn from_body(engine: &HubSyncEngine, body: &Value, local: &Path) -> Result<Self, String> {
        match body["text"].as_str() {
            Some(text) => Ok(Self::File(text.to_owned())),
            None => decode_files(engine, body, local).await.map(Self::Dir).map_err(|problem| problem.reason),
        }
    }

    async fn body(self, engine: &HubSyncEngine) -> Result<Value, Problem> {
        let body = match self {
            Self::File(text) => json!({ "text": text }),
            Self::Dir(files) => Value::Object(encode_files(engine, files).await?),
        };
        // 请求里还有 meta 与外层字段，留 64 KB。
        if body.to_string().len() > MAX_SYNC_BODY_BYTES - 64 * 1024 {
            return Err(Problem::settled("too large to share"));
        }
        Ok(body)
    }

    fn hash(&self) -> String {
        let mut hasher = Sha256::new();
        match self {
            Self::File(text) => hasher.update(text),
            Self::Dir(files) => hash_files(&mut hasher, files),
        }
        format!("{:x}", hasher.finalize())[..16].to_owned()
    }

    fn write(&self, path: &Path) -> Result<(), String> {
        match self {
            Self::File(text) => write_file(path, text.as_bytes()),
            Self::Dir(files) => write_files(path, false, files),
        }
    }
}

/// 本机一条数据当前的样子。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Local {
    stamp: String,
    /// 最后一次改动，Unix 毫秒。
    modified: i64,
}

impl Local {
    fn of(path: &Path) -> Result<Self, String> {
        let files = match path.is_dir() {
            true => list_files(path, false)?.into_values().collect(),
            false => vec![path.to_owned()],
        };
        let (mut hasher, mut latest) = (Sha256::new(), 0);
        for file in files {
            let meta = file.metadata().map_err(|error| error.to_string())?;
            let modified = meta.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok());
            hasher.update(format!("{}\0{}\0{:?}\0", file.display(), meta.len(), modified));
            latest = latest.max(modified.map_or(0, |time| time.as_millis() as i64));
        }
        Ok(Self { stamp: format!("{:x}", hasher.finalize())[..16].to_owned(), modified: latest })
    }
}

/// 本机现有的条目；不跟软链接。
fn scan(root: &Path, shared: &[SharedData]) -> BTreeMap<String, Local> {
    fn visit(root: &Path, shared: &SharedData, dir: &str, depth: usize, found: &mut BTreeMap<String, Local>) {
        for child in fs::read_dir(root.join(dir)).into_iter().flatten().flatten() {
            let (Ok(name), Ok(file_type)) = (child.file_name().into_string(), child.file_type()) else {
                continue;
            };
            let entry = format!("{dir}/{name}");
            if file_type.is_symlink() || name.ends_with(TEMPORARY) {
                continue;
            }
            if depth > 1 {
                if file_type.is_dir() {
                    visit(root, shared, &entry, depth - 1, found);
                }
            } else if shared.contains(&entry) {
                // 刚被删掉、读不到的，当作不在。空目录没有内容可同步。
                if let Ok(local) = Local::of(&child.path()).map(|local| (local.modified > 0).then_some(local)) {
                    found.extend(local.map(|local| (entry, local)));
                }
            }
        }
    }
    let mut found = BTreeMap::new();
    for item in shared {
        visit(root, item, &item.dir, item.depth, &mut found);
    }
    found
}

/// 太大等重试也没用的条目：文件变了，或守望节点换成能存大条目的版本（`chunks`）才再试。
static SKIPPED: Mutex<Option<HashMap<PathBuf, (Local, bool)>>> = Mutex::new(None);

fn skipped(path: &Path, local: &Local, chunks: bool) -> bool {
    let skipped = SKIPPED.lock().unwrap_or_else(PoisonError::into_inner);
    skipped.as_ref().is_some_and(|known| known.get(path) == Some(&(local.clone(), chunks)))
}

fn skip(path: &Path, local: &Local, chunks: bool) {
    let mut skipped = SKIPPED.lock().unwrap_or_else(PoisonError::into_inner);
    skipped.get_or_insert_default().insert(path.to_owned(), (local.clone(), chunks));
}

/// 一轮 [`sync`] 的结果。
#[derive(Debug, Default)]
pub struct Outcome {
    /// 本机数据有变化的插件。
    pub changed: Vec<String>,
    /// 传到 Hub 几条（含删除）。
    pub published: usize,
    pub backups: Vec<PathBuf>,
    /// 没成的条目与原因，下一轮再试。
    pub failed: Vec<String>,
}

#[derive(Default)]
struct Step {
    /// `None`：本机不再有这一条。
    mark: Option<Mark>,
    changed: bool,
    published: bool,
    backup: Option<PathBuf>,
}

struct Pass<'a> {
    engine: &'a HubSyncEngine,
    plugin: &'a str,
    shared: &'a [SharedData],
    root: &'a Path,
    backups: PathBuf,
}

/// 对齐一次。离线、撤权时什么都不做；退网后数据留在本机自管。
pub async fn sync(home: &Path, engine: &HubSyncEngine, plugins: &[Plugin]) -> Result<Outcome, String> {
    static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _running = RUNNING.lock().await;

    let hub = engine.hub_identity().map_err(|error| error.to_string())?;
    let status = engine.status();
    if hub.is_some() && !(status.configured && status.online) {
        return Ok(Outcome::default());
    }
    let mut entries: HashMap<String, BTreeSet<String>> = HashMap::new();
    for header in engine.list_catalog(Some(kind())) {
        let (Some(plugin), Some(entry)) = (header.meta["plugin"].as_str(), header.meta["entry"].as_str()) else {
            continue;
        };
        if header.id == item_id(plugin, entry) {
            entries.entry(plugin.to_owned()).or_default().insert(entry.to_owned());
        }
    }

    let mut outcome = Outcome::default();
    for plugin in plugins {
        let (root, folder) = (home.join(&plugin.base), home.join(&plugin.folder));
        let previous = load_record(&folder);
        let Some(hub) = &hub else {
            if previous.is_some() {
                fs::remove_file(folder.join(RECORD)).map_err(|error| error.to_string())?;
            }
            continue;
        };
        let mut record = previous.clone().filter(|record| record.hub == *hub).unwrap_or_default();
        record.hub.clone_from(hub);
        let (target, shared) = (root.clone(), plugin.shared.clone());
        let mut local = blocking(move || Ok(scan(&target, &shared))).await?;
        local.retain(|entry, _| plugin.contains(entry));

        let mut keys = entries.remove(&plugin.id).unwrap_or_default();
        keys.extend(record.items.keys().chain(local.keys()).cloned());
        keys.retain(|entry| plugin.contains(entry));
        let pass = Pass {
            engine,
            plugin: &plugin.id,
            shared: &plugin.shared,
            root: &root,
            backups: home
                .join("backups/hub")
                .join(chrono::Local::now().format("%Y%m%d-%H%M%S%.3f").to_string())
                .join(&plugin.base),
        };
        let keys: Vec<String> = keys.into_iter().collect();
        let mut changed = false;
        for chunk in keys.chunks(CONCURRENCY) {
            let steps = chunk.iter().map(|entry| pass.align(entry, local.get(entry), record.items.get(entry)));
            let results = futures::future::join_all(steps).await;
            for (entry, result) in chunk.iter().zip(results) {
                match result {
                    Ok(step) => {
                        changed |= step.changed;
                        outcome.published += usize::from(step.published);
                        outcome.backups.extend(step.backup);
                        match step.mark {
                            Some(mark) => record.items.insert(entry.clone(), mark),
                            None => record.items.remove(entry),
                        };
                    }
                    Err(reason) => outcome.failed.push(format!("{}/{entry}: {reason}", plugin.id)),
                }
            }
        }
        if previous.as_ref() != Some(&record) && (previous.is_some() || !record.items.is_empty()) {
            let bytes = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
            write_file(&folder.join(RECORD), &bytes)?;
        }
        if changed {
            outcome.changed.push(plugin.id.clone());
        }
    }
    Ok(outcome)
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    crate::rt::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

impl Pass<'_> {
    async fn align(&self, entry: &str, local: Option<&Local>, mark: Option<&Mark>) -> Result<Step, String> {
        let path = self.root.join(entry);
        let header = self.engine.catalog_header(kind(), &item_id(self.plugin, entry));
        let live = header.as_ref().filter(|header| !header.deleted);
        let current = live.zip(mark).is_some_and(|(header, mark)| header.revision == mark.revision);
        let unchanged = local.zip(mark).is_some_and(|(local, mark)| local.stamp == mark.stamp);
        if current && unchanged {
            return Ok(Step { mark: mark.cloned(), ..Step::default() });
        }

        let Some(local) = local else {
            return match live {
                // 用户在这台设备上删的：数据目录还在，且 Hub 上没有别人后来的改动。
                Some(header) if current && self.has_folder(entry) => self.delete(header).await,
                Some(_) => self.download(entry, None).await,
                None => Ok(Step::default()),
            };
        };
        if (live.is_none() || current) && skipped(&path, local, self.engine.status().chunks) {
            return Ok(Step { mark: mark.cloned(), ..Step::default() });
        }
        let content = blocking(move || Content::read(&path)).await?;
        let hash = content.hash();
        let edited = mark.is_some_and(|mark| mark.hash != hash);
        let Some(header) = live else {
            // 目录里没有：删掉了，或同步途中凭据失效、目录是空的——交给 Hub 判断。
            let tombstone = header.as_ref().map(|header| header.revision);
            return self.without_copy(entry, local, content, mark.is_some(), edited, tombstone).await;
        };
        if header.meta["contentHash"] == json!(hash) {
            let mark = Mark { revision: header.revision, hash, stamp: local.stamp.clone() };
            return Ok(Step { mark: Some(mark), ..Step::default() });
        }
        if current {
            return self.publish(entry, local, content, header.revision).await?.ok_or_else(raced);
        }
        if mark.is_some() && !edited {
            return self.download(entry, Some(local)).await;
        }
        // 两边都改过（或第一次对应就不一样）：后改的留下。
        if local.modified > header.meta["modifiedAt"].as_i64().unwrap_or(0) {
            let backup = match self.fetch(entry).await? {
                Some((other, _)) => Some(self.back_up(entry, other).await?),
                None => None,
            };
            let step = self.publish(entry, local, content, header.revision).await?.ok_or_else(raced)?;
            return Ok(Step { backup, ..step });
        }
        let backup = self.back_up(entry, content).await?;
        Ok(Step { backup: Some(backup), ..self.download(entry, Some(local)).await? })
    }

    /// 本机有、Hub 目录里没有的一条。
    async fn without_copy(
        &self,
        entry: &str,
        local: &Local,
        content: Content,
        known: bool,
        edited: bool,
        tombstone: Option<u64>,
    ) -> Result<Step, String> {
        let deleted = match tombstone {
            Some(revision) => revision,
            None => match self.put(entry, local, &content, 0).await? {
                Ok(step) => return Ok(step),
                Err((revision, true)) => revision,
                Err(_) => return Err(raced()),
            },
        };
        if edited {
            return self.publish(entry, local, content, deleted).await?.ok_or_else(raced);
        }
        // 别的设备删了它。没有对应记录的说不清是不是同一份，留个备份。
        let backup = match known {
            true => None,
            false => Some(self.back_up(entry, content).await?),
        };
        self.remove(entry, local).await?;
        Ok(Step { changed: true, backup, ..Step::default() })
    }

    /// 声明的目录还在，条目不在了，才算是用户删的。
    fn has_folder(&self, entry: &str) -> bool {
        self.shared.iter().any(|shared| shared.contains(entry) && self.root.join(&shared.dir).is_dir())
    }

    /// 写到 Hub；`base` 对不上时返回 Hub 上的 `(版本, 是否已删)`。
    async fn put(
        &self,
        entry: &str,
        local: &Local,
        content: &Content,
        base: u64,
    ) -> Result<Result<Step, (u64, bool)>, String> {
        let hash = content.hash();
        let body = match content.clone().body(self.engine).await {
            Ok(body) => body,
            Err(problem) => {
                if problem.settled {
                    skip(&self.root.join(entry), local, self.engine.status().chunks);
                }
                return Err(problem.reason);
            }
        };
        let meta = json!({
            "plugin": self.plugin,
            "entry": entry,
            "contentHash": hash,
            "modifiedAt": local.modified,
        });
        let id = item_id(self.plugin, entry);
        let written = self.engine.put_item(kind(), &id, base, meta, body).await;
        Ok(match written.map_err(|error| error.to_string())? {
            // 记的是读内容之前的样子：传的过程中又改了，下一轮能看出来。
            HubSyncWriteResult::Applied { header } => Ok(Step {
                mark: Some(Mark { revision: header.revision, hash, stamp: local.stamp.clone() }),
                published: true,
                ..Step::default()
            }),
            HubSyncWriteResult::Conflict { conflict } => Err((conflict.current_rev, conflict.deleted)),
        })
    }

    async fn publish(&self, entry: &str, local: &Local, content: Content, base: u64) -> Result<Option<Step>, String> {
        Ok(self.put(entry, local, &content, base).await?.ok())
    }

    async fn delete(&self, header: &SyncItemHeader) -> Result<Step, String> {
        let deleted = self.engine.delete_item(kind(), &header.id, header.revision).await;
        match deleted.map_err(|error| error.to_string())? {
            HubSyncWriteResult::Applied { .. } => Ok(Step { published: true, ..Step::default() }),
            HubSyncWriteResult::Conflict { .. } => Err(raced()),
        }
    }

    async fn fetch(&self, entry: &str) -> Result<Option<(Content, u64)>, String> {
        let read = self.engine.get_item(kind(), &item_id(self.plugin, entry)).await;
        let item = read.map_err(|error| error.to_string())?.item.filter(|item| !item.deleted);
        let Some(item) = item else { return Ok(None) };
        let content = Content::from_body(self.engine, &item.body, &self.root.join(entry)).await?;
        Ok(Some((content, item.revision)))
    }

    /// 换成 Hub 的内容；`local` 是决定这么做时本机的样子，期间又改了就不动它。
    async fn download(&self, entry: &str, local: Option<&Local>) -> Result<Step, String> {
        let Some((content, revision)) = self.fetch(entry).await? else {
            return Err(raced());
        };
        let (path, seen) = (self.root.join(entry), local.cloned());
        let mark = blocking(move || {
            still(&path, seen.as_ref())?;
            if path.exists() && path.is_dir() != matches!(content, Content::Dir(_)) {
                return Err("is a file on one device and a folder on another".into());
            }
            content.write(&path)?;
            let stamp = Local::of(&path)?.stamp;
            Ok(Mark { revision, hash: content.hash(), stamp })
        })
        .await?;
        Ok(Step { mark: Some(mark), changed: true, ..Step::default() })
    }

    async fn remove(&self, entry: &str, local: &Local) -> Result<(), String> {
        let (path, seen) = (self.root.join(entry), local.clone());
        let keep: Vec<PathBuf> = self.shared.iter().map(|shared| self.root.join(&shared.dir)).collect();
        blocking(move || {
            still(&path, Some(&seen))?;
            let removed = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
            removed.map_err(|error| error.to_string())?;
            // 空出来的上级（如按日期分的目录）顺手删掉；不空时删不掉，正好留下。
            for parent in path.ancestors().skip(1).take_while(|parent| !keep.iter().any(|dir| dir == parent)) {
                if fs::remove_dir(parent).is_err() {
                    break;
                }
            }
            Ok(())
        })
        .await
    }

    async fn back_up(&self, entry: &str, content: Content) -> Result<PathBuf, String> {
        let path = self.backups.join(entry);
        let target = path.clone();
        blocking(move || content.write(&target)).await?;
        Ok(path)
    }
}

/// 决定之后本机又变了：这一轮不动，下一轮按新的样子来。
fn still(path: &Path, seen: Option<&Local>) -> Result<(), String> {
    let now = path.symlink_metadata().is_ok().then(|| Local::of(path)).transpose()?;
    if now.as_ref() == seen { Ok(()) } else { Err(raced()) }
}

fn raced() -> String {
    "changed at the same time".into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::{join_hub, HubSyncCacheConfig, MeshMembership};
    use std::time::{Duration, SystemTime};

    struct Device {
        data: tempfile::TempDir,
        home: tempfile::TempDir,
        engine: HubSyncEngine,
        plugins: Vec<Plugin>,
    }

    async fn hub() -> (HubServer, tempfile::TempDir) {
        let local = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
        let dir = tempfile::tempdir().unwrap();
        let config = HubConfig::new(local, local, dir.path().to_path_buf());
        (HubServer::start(config).await.unwrap(), dir)
    }

    impl Device {
        /// 普通设备：共享内容谁都能改，不需要管理权限。
        async fn join(hub: &HubServer) -> Self {
            let token = hub.store().create_token(None, Some(600)).unwrap().token;
            let url = format!("http://{}", hub.api_addr());
            let data = tempfile::tempdir().unwrap();
            join_hub(data.path(), &url, &token, "d", "0.46.0").await.unwrap();
            let engine = HubSyncEngine::open(data.path(), HubSyncCacheConfig::default()).unwrap();
            let raw = json!({ "sharedData": ["notes/*", "records/*/*"] });
            let shared = berth_tool_core::placement::shared_data(&raw).0;
            let plugins = vec![Plugin::new("demo".into(), shared), Plugin::memory()];
            Self { data, home: tempfile::tempdir().unwrap(), engine, plugins }
        }

        fn path(&self, entry: &str) -> PathBuf {
            self.home.path().join("state/demo").join(entry)
        }

        /// 写一个文件，时间定在 `seconds`（越大越晚）。
        fn put(&self, entry: &str, text: &str, seconds: u64) {
            let path = self.path(entry);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, text).unwrap();
            let time = SystemTime::now() + Duration::from_secs(seconds);
            fs::File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
        }

        fn get(&self, entry: &str) -> Option<String> {
            fs::read_to_string(self.path(entry)).ok()
        }

        async fn sync(&self) -> Outcome {
            self.engine.sync_once().await.unwrap();
            let outcome = sync(self.home.path(), &self.engine, &self.plugins).await.unwrap();
            assert_eq!(outcome.failed, Vec::<String>::new());
            outcome
        }
    }

    #[tokio::test]
    async fn every_device_can_add_edit_and_delete() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub).await, Device::join(&hub).await);
        a.put("notes/a.json", "1", 0);
        a.put("records/2026-01-01/中文-x/query.json", "q", 0);
        a.put("records/2026-01-01/中文-x/pages/1.md", "page", 0);
        a.put("storage.json", "private", 0);
        b.put("notes/b.json", "2", 0);
        a.sync().await;
        assert_eq!(b.sync().await.changed, ["demo"]);
        a.sync().await;
        assert_eq!(a.get("notes/b.json").as_deref(), Some("2"));
        assert_eq!(b.get("notes/a.json").as_deref(), Some("1"));
        assert_eq!(b.get("records/2026-01-01/中文-x/pages/1.md").as_deref(), Some("page"));
        assert_eq!(b.get("storage.json"), None, "没声明的不出本机");

        // 没有变化时什么都不做。
        let idle = a.sync().await;
        assert!(idle.changed.is_empty() && idle.published == 0);

        // 两边同时改不同的条目，都留下；删除传开，空出来的日期目录跟着没。
        a.put("notes/a.json", "1a", 5);
        b.put("notes/b.json", "2b", 5);
        fs::remove_dir_all(b.path("records/2026-01-01")).unwrap();
        a.sync().await;
        b.sync().await;
        assert!(a.sync().await.backups.is_empty());
        assert_eq!((a.get("notes/a.json"), a.get("notes/b.json")), (Some("1a".into()), Some("2b".into())));
        assert_eq!(b.get("notes/a.json").as_deref(), Some("1a"));
        assert!(!a.path("records/2026-01-01").exists());
        assert!(a.path("records").is_dir());

        // 最后几条一次删光也算删除。
        fs::remove_file(a.path("notes/a.json")).unwrap();
        fs::remove_file(a.path("notes/b.json")).unwrap();
        a.sync().await;
        b.sync().await;
        assert_eq!((b.get("notes/a.json"), b.get("notes/b.json")), (None, None));
    }

    #[tokio::test]
    async fn expert_memories_follow_the_user_to_every_device() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub).await, Device::join(&hub).await);
        let put = |device: &Device, path: &str, text: &str| {
            let path = device.home.path().join("memory").join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        };
        let get = |device: &Device, path: &str| fs::read_to_string(device.home.path().join("memory").join(path)).ok();
        put(&a, "dev/learned/x.md", "ax");
        put(&a, "dev/learned/tmp123.tmp", "half");
        put(&a, "dev/MEMORY.md", "index of a");
        put(&a, "notes.md", "not a memory");
        put(&b, "dev/learned/y.md", "by");
        a.sync().await;
        assert_eq!(b.sync().await.changed, [MEMORY]);
        a.sync().await;
        assert_eq!((get(&a, "dev/learned/y.md"), get(&b, "dev/learned/x.md")), (Some("by".into()), Some("ax".into())));
        for own in ["dev/MEMORY.md", "dev/learned/tmp123.tmp", "notes.md"] {
            assert_eq!(get(&b, own), None, "{own}");
        }
        // 删最后一条也传开，目录留着；整个记忆目录丢了是补回来，不当成删除。
        fs::remove_file(a.home.path().join("memory/dev/learned/x.md")).unwrap();
        a.sync().await;
        b.sync().await;
        assert_eq!(get(&b, "dev/learned/x.md"), None);
        fs::remove_dir_all(b.home.path().join("memory")).unwrap();
        b.sync().await;
        a.sync().await;
        assert_eq!((get(&a, "dev/learned/y.md"), get(&b, "dev/learned/y.md")), (Some("by".into()), Some("by".into())));
    }

    #[tokio::test]
    async fn the_later_edit_wins_and_the_other_is_backed_up() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub).await, Device::join(&hub).await);
        for entry in ["notes/x.json", "notes/y.json", "notes/z.json"] {
            a.put(entry, "0", 0);
        }
        a.sync().await;
        b.sync().await;
        // b 离线时改的，比 a 先传上去的更晚（x）或更早（y）；z 一边删一边改。
        b.put("notes/x.json", "b", 90);
        a.put("notes/x.json", "a", 60);
        b.put("notes/y.json", "b", 60);
        a.put("notes/y.json", "a", 90);
        fs::remove_file(a.path("notes/z.json")).unwrap();
        b.put("notes/z.json", "b", 60);
        a.sync().await;
        let outcome = b.sync().await;
        a.sync().await;
        for device in [&a, &b] {
            assert_eq!(device.get("notes/x.json").as_deref(), Some("b"));
            assert_eq!(device.get("notes/y.json").as_deref(), Some("a"));
            assert_eq!(device.get("notes/z.json").as_deref(), Some("b"), "改过的不因别处删除而丢");
        }
        let mut kept: Vec<String> =
            outcome.backups.iter().map(|path| fs::read_to_string(path).unwrap()).collect();
        kept.sort();
        assert_eq!(kept, ["a", "b"]);

        // 反过来：本机删了、别处改了，也保留改过的。
        fs::remove_file(b.path("notes/x.json")).unwrap();
        a.put("notes/x.json", "a2", 120);
        a.sync().await;
        b.sync().await;
        assert_eq!(b.get("notes/x.json").as_deref(), Some("a2"));
    }

    #[tokio::test]
    async fn a_lost_folder_comes_back_and_leaving_keeps_the_data() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub).await, Device::join(&hub).await);
        a.put("notes/a.json", "1", 0);
        a.put("notes/b.json", "2", 0);
        a.sync().await;
        b.sync().await;
        fs::remove_dir_all(b.path("notes")).unwrap();
        b.sync().await;
        assert_eq!(b.get("notes/a.json").as_deref(), Some("1"), "只丢了数据，记录还在");
        fs::remove_dir_all(b.path("")).unwrap();
        b.sync().await;
        assert_eq!(b.get("notes/b.json").as_deref(), Some("2"), "整个目录都丢了");

        // 退网期间别处删掉的，重新加入后不会又冒出来，本机那份进备份。
        MeshMembership::remove(b.data.path()).unwrap();
        b.engine.reload_membership().unwrap();
        sync(b.home.path(), &b.engine, &b.plugins).await.unwrap();
        assert_eq!(b.get("notes/a.json").as_deref(), Some("1"));
        assert_eq!(b.get(RECORD), None);
        fs::remove_file(a.path("notes/a.json")).unwrap();
        a.sync().await;
        let token = hub.store().create_token(None, Some(600)).unwrap().token;
        let url = format!("http://{}", hub.api_addr());
        join_hub(b.data.path(), &url, &token, "d", "0.46.0").await.unwrap();
        b.engine.reload_membership().unwrap();
        assert_eq!(b.sync().await.backups.len(), 1);
        assert_eq!((b.get("notes/a.json"), b.get("notes/b.json")), (None, Some("2".into())));
    }
}
