//! 知识库原件（ADR-003）：`$BERTH_HOME/knowledge-files/` 里的文件自动传到 Hub 一份，原设备离线也能打开。
//!
//! - 每个文件只有所在的设备能写（条目 id 以它的 `node_id` 开头，由 Hub 把关），所以没有冲突。
//! - 其他设备不提前下载：[`fetch`] 在打开时取，放进 `<数据目录>/knowledge-cache/`，总量超限先清最久没看的。
//! - 原设备上删了的，还有文章引用就在 Hub 上留着，没人引用了才删。
//! - 只用分块传输；Hub 是旧版、或文件太大时留在原设备，照旧到那台设备上取。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berth_mesh::protocol::{SyncKind, MAX_CHUNKED_BYTES};
use berth_mesh::{HubSyncClientError, HubSyncEngine, HubSyncWriteResult, MeshError};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::hub_assets::{list_files, write_file};

const KIND: &str = "device_file";
/// 刚写完的文件可能还在拷贝，先不传。
const SETTLED: Duration = Duration::from_secs(5);
const CACHE_DIR: &str = "knowledge-cache";
const MAX_CACHE_BYTES: u64 = 1024 * 1024 * 1024;
/// 缓存的是 Hub 上的哪一版；它的修改时间就是最近一次打开的时间。
const REVISION: &str = ".revision";

fn kind() -> SyncKind {
    SyncKind::Custom(KIND.into())
}

/// 路径可能很长、带任意文字，用摘要当 id，原文放 `meta.path`。
fn item_id(node: &str, path: &str) -> String {
    format!("{node}:{}", &format!("{:x}", Sha256::digest(path))[..32])
}

/// `(大小, 修改时间毫秒)`：和 Hub 上记的一样就是没变。
fn look(path: &Path) -> Option<(u64, u64)> {
    let meta = path.metadata().ok()?;
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some((meta.len(), modified.as_millis() as u64))
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    crate::rt::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

/// 正文里的原件链接 `berth://file/<node_id>/<路径>` → `(node_id, 路径)`。
fn links(markdown: &str) -> impl Iterator<Item = (&str, String)> {
    markdown.split("berth://file/").skip(1).filter_map(|rest| {
        let end = rest.find(|c: char| c.is_whitespace() || ")>]\"#".contains(c)).unwrap_or(rest.len());
        let (node, path) = rest[..end].split_once('/')?;
        Some((node, urlencoding::decode(path).ok()?.into_owned()))
    })
}

/// 引用了 `node` 上原件的文章：`(文章 id, 引用的路径)`。
fn references(engine: &HubSyncEngine, node: &str) -> Vec<(String, String)> {
    let mut found = Vec::new();
    for note in engine.cached_items(SyncKind::Knowledge) {
        for (owner, path) in links(note.body["markdown"].as_str().unwrap_or_default()) {
            if owner == node {
                found.push((note.id.clone(), path));
            }
        }
    }
    found
}

/// 链接里的括号可能没编码、被截断，拿不准的都算引用了。
fn refers(link: &str, path: &str) -> bool {
    !link.is_empty() && path.starts_with(link)
}

/// 一轮 [`publish`] 的结果。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Outcome {
    /// 传到 Hub 几个。
    pub published: usize,
    /// 从 Hub 上删掉几个。
    pub removed: usize,
    /// 没在 Hub 上的原件与原因。
    pub problems: BTreeMap<String, String>,
}

/// 本机没传到 Hub 的原件与原因；[`problems`] 用。
static PROBLEMS: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

/// 记下这一轮的结果，返回和上一轮比有没有变化。
pub fn remember(problems: BTreeMap<String, String>) -> bool {
    let mut known = PROBLEMS.lock().unwrap_or_else(PoisonError::into_inner);
    let changed = *known != problems;
    *known = problems;
    changed
}

/// 哪些文章引用的本机原件没在 Hub 上，以及原因；没入网时为空。
pub fn problems(engine: &HubSyncEngine) -> BTreeMap<String, String> {
    let known = PROBLEMS.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let Some(node) = engine.status().node_id.filter(|_| !known.is_empty()) else {
        return BTreeMap::new();
    };
    let reason = |(note, link): (String, String)| Some((note, known.get(&link)?.clone()));
    references(engine, &node).into_iter().filter_map(reason).collect()
}

/// 把资料目录 `root` 里新的、改过的文件传到 Hub，小的先传、一次一个；删掉的见 [`remove_unused`]。
/// 出错就停在那里，传过的块还在，下一轮接着来。没连上 Hub 时返回 `None`。
pub async fn publish(root: &Path, engine: &HubSyncEngine) -> Result<Option<Outcome>, String> {
    let status = engine.status();
    let Some(node) = status.node_id.filter(|_| status.online) else {
        return Ok(None);
    };
    let dir = root.to_owned();
    if !dir.is_dir() {
        return Ok(Some(Outcome::default()));
    }
    let mut files = blocking(move || {
        let seen = |(path, file): (String, PathBuf)| look(&file).map(|seen| (seen, path, file));
        Ok(list_files(&dir, false)?.into_iter().filter_map(seen).collect::<Vec<_>>())
    })
    .await?;
    files.sort();

    let mut outcome = Outcome::default();
    if !status.chunks {
        let reason = "the Hub needs a newer Berth to store originals";
        outcome.problems = files.into_iter().map(|(_, path, _)| (path, reason.to_owned())).collect();
        return Ok(Some(outcome));
    }
    for ((size, modified), path, file) in &files {
        match publish_one(engine, &node, (*size, *modified), path, file).await {
            Ok(done) => outcome.published += usize::from(done),
            Err((reason, stop)) => {
                outcome.problems.insert(path.clone(), reason);
                if stop {
                    break;
                }
            }
        }
    }
    let here: BTreeSet<&str> = files.iter().map(|(_, path, _)| path.as_str()).collect();
    outcome.removed = remove_unused(engine, &node, &here).await?;
    Ok(Some(outcome))
}

/// 返回传了没有；出错时给出原因，以及要不要先停下（线路、Hub 的问题，换一个文件也一样）。
async fn publish_one(
    engine: &HubSyncEngine,
    node: &str,
    (size, modified): (u64, u64),
    path: &str,
    file: &Path,
) -> Result<bool, (String, bool)> {
    if size > MAX_CHUNKED_BYTES as u64 {
        return Err((format!("too large to share: {} MB", size / 1024 / 1024), false));
    }
    let quiet = SystemTime::now().duration_since(UNIX_EPOCH + Duration::from_millis(modified));
    if quiet.is_ok_and(|quiet| quiet < SETTLED) {
        return Ok(false);
    }
    let id = item_id(node, path);
    let header = engine.catalog_header(kind(), &id);
    let same = |meta: &serde_json::Value| meta["size"] == json!(size) && meta["modifiedAt"] == json!(modified);
    if header.as_ref().is_some_and(|header| !header.deleted && same(&header.meta)) {
        return Ok(false);
    }
    let bytes = {
        let (file, before) = (file.to_owned(), Some((size, modified)));
        blocking(move || {
            let bytes = fs::read(&file).map_err(|error| error.to_string())?;
            // 读的过程中又改了：下一轮再传。
            Ok((look(&file) == before && bytes.len() as u64 == size).then_some(bytes))
        })
        .await
        .map_err(|error| (error, false))?
    };
    let Some(bytes) = bytes else { return Ok(false) };
    let fail = |error: HubSyncClientError| (error.to_string(), true);
    let Some(body) = engine.upload_chunks(bytes).await.map_err(fail)? else { return Ok(false) };
    let meta = json!({ "path": path, "size": size, "modifiedAt": modified });
    let put = |base| engine.put_item(kind(), &id, base, meta.clone(), body.clone());
    let mut result = put(header.map_or(0, |header| header.revision)).await.map_err(fail)?;
    // 只有本机写它，对不上只会是首次追平的目录里没有删除记录。
    if let HubSyncWriteResult::Conflict { conflict } = &result {
        result = put(conflict.current_rev).await.map_err(fail)?;
    }
    match result {
        HubSyncWriteResult::Applied { .. } => Ok(true),
        HubSyncWriteResult::Conflict { .. } => Err(("changed at the same time".into(), false)),
    }
}

/// 本机已经没有（删了、改了名）、也没有文章引用的，从 Hub 上删掉。
/// 正文没补齐时说不准有没有人引用，先不删。
async fn remove_unused(engine: &HubSyncEngine, node: &str, here: &BTreeSet<&str>) -> Result<usize, String> {
    let own = format!("{node}:");
    let gone = |header: &berth_mesh::protocol::SyncItemHeader| {
        header.id.starts_with(&own) && !header.meta["path"].as_str().is_none_or(|path| here.contains(path))
    };
    let gone: Vec<_> = engine.list_catalog(Some(kind())).into_iter().filter(gone).collect();
    if gone.is_empty() {
        return Ok(0);
    }
    let notes = engine.list_catalog(Some(SyncKind::Knowledge)).len();
    if engine.cached_items(SyncKind::Knowledge).len() < notes {
        return Ok(0);
    }
    let used = references(engine, node);
    let mut removed = 0;
    for header in gone {
        let path = header.meta["path"].as_str().unwrap_or_default();
        if used.iter().any(|(_, link)| refers(link, path)) {
            continue;
        }
        let deleted = engine.delete_item(kind(), &header.id, header.revision).await;
        deleted.map_err(|error| error.to_string())?;
        removed += 1;
    }
    Ok(removed)
}

/// 取一个原件在本机的路径：缓存里有这一版就直接用，否则从 Hub 下载。Hub 上没有返回 `None`。
pub async fn fetch(data_dir: &Path, engine: &HubSyncEngine, node: &str, path: &str) -> Result<Option<PathBuf>, String> {
    let id = item_id(node, path);
    let Some(name) = Path::new(path).file_name() else { return Ok(None) };
    // 换了新版，路径不变：阅读位置、批注按路径记。
    let root = data_dir.join(CACHE_DIR);
    // 版本号各 Hub 自己数，换了 Hub 不能用上一个的缓存。
    let hub = engine.hub_identity().map_err(|error| error.to_string())?.unwrap_or_default();
    let dir = root.join(&format!("{:x}", Sha256::digest(format!("{hub}\n{id}")))[..32]);
    let (file, revision_file) = (dir.join(name), dir.join(REVISION));
    let cached = fs::read_to_string(&revision_file).ok().filter(|_| file.is_file());
    let Some(header) = engine.catalog_header(kind(), &id).filter(|header| !header.deleted) else {
        return Ok(None);
    };
    if cached.as_deref() == Some(&header.revision.to_string()) {
        touch(&revision_file);
        return Ok(Some(file));
    }
    match download(engine, &id, &file, &revision_file).await {
        Ok(true) => {}
        Ok(false) => return Ok(None),
        // 断线时看手头的旧版，好过打不开。
        Err(error) if cached.is_some() => tracing::warn!("[hub_files] {path} 没有更新，先用旧版: {error}"),
        Err(error) => return Err(error),
    }
    let keep = dir.clone();
    let _ = blocking(move || {
        prune(&root, &keep, MAX_CACHE_BYTES);
        Ok(())
    })
    .await;
    Ok(Some(file))
}

async fn download(engine: &HubSyncEngine, id: &str, file: &Path, revision_file: &Path) -> Result<bool, String> {
    let read = engine.get_item(kind(), id).await.map_err(|error| error.to_string())?;
    let Some(item) = read.item.filter(|item| !item.deleted) else { return Ok(false) };
    let seed = fs::read(file).unwrap_or_default();
    let bytes = engine.download_chunks(&item.body, seed).await.map_err(|error| match error {
        HubSyncClientError::Mesh(MeshError::Rejected(reason)) => reason,
        other => other.to_string(),
    })?;
    let bytes = bytes.ok_or("the Hub copy has no content")?;
    let (file, revision_file) = (file.to_owned(), revision_file.to_owned());
    blocking(move || {
        // 先去掉版本记录：中途断电也不会把旧内容当成新版。
        let _ = fs::remove_file(&revision_file);
        write_file(&file, &bytes)?;
        write_file(&revision_file, item.revision.to_string().as_bytes())
    })
    .await?;
    Ok(true)
}

fn touch(path: &Path) {
    if let Ok(file) = fs::File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// 总量超过 `limit` 时从最久没打开的删起；`keep` 是正要打开的。
fn prune(root: &Path, keep: &Path, limit: u64) {
    let size = |dir: &Path| -> u64 {
        let files = fs::read_dir(dir).into_iter().flatten().flatten();
        files.filter_map(|file| Some(file.metadata().ok()?.len())).sum()
    };
    let used = |dir: &Path| dir.join(REVISION).metadata().and_then(|meta| meta.modified()).unwrap_or(UNIX_EPOCH);
    let dirs = fs::read_dir(root).into_iter().flatten().flatten().map(|entry| entry.path());
    let mut dirs: Vec<_> = dirs.map(|dir| (used(&dir), size(&dir), dir)).collect();
    dirs.sort();
    let mut total: u64 = dirs.iter().map(|(_, size, _)| size).sum();
    for (_, size, dir) in dirs {
        if total <= limit {
            break;
        }
        if dir != keep && fs::remove_dir_all(&dir).is_ok() {
            total -= size;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::join_hub;

    async fn join(hub: &HubServer, name: &str) -> (tempfile::TempDir, HubSyncEngine, String) {
        let dir = tempfile::tempdir().unwrap();
        let token = hub.store().create_token(None, Some(600)).unwrap().token;
        let url = format!("http://{}", hub.api_addr());
        let (identity, _) = join_hub(dir.path(), &url, &token, name, "0.46.0").await.unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        engine.sync_once().await.unwrap();
        (dir, engine, identity.node_id().to_string())
    }

    fn put(root: &Path, name: &str, bytes: &[u8], age: u64) {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        let time = SystemTime::now() - Duration::from_secs(age);
        fs::File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
    }

    #[tokio::test]
    async fn an_original_opens_elsewhere_even_when_its_device_is_gone() {
        let hub_dir = tempfile::tempdir().unwrap();
        let local = "127.0.0.1:0".parse().unwrap();
        let hub = HubServer::start(HubConfig::new(local, local, hub_dir.path().to_path_buf())).await.unwrap();
        let (a_dir, a, node) = join(&hub, "a").await;
        let (b_dir, b, _) = join(&hub, "b").await;
        let files = a_dir.path().join("files");
        let path = "来源/论文 (1).pdf";
        let publish = || async {
            let outcome = publish(&files, &a).await.unwrap().unwrap();
            assert!(outcome.problems.is_empty(), "{outcome:?}");
            (outcome.published, outcome.removed)
        };
        assert_eq!(publish().await, (0, 0), "没有资料目录");
        put(&files, path, b"v1", 100);
        put(&files, "copying.pdf", b"x", 0);
        // 普通设备也能传自己的；没变的不再传，正在拷贝的先不传。
        assert_eq!(publish().await, (1, 0));
        assert_eq!(publish().await, (0, 0));

        b.sync_once().await.unwrap();
        let open = |engine: HubSyncEngine| {
            let (dir, node) = (b_dir.path().to_owned(), node.clone());
            async move { fetch(&dir, &engine, &node, path).await.unwrap() }
        };
        let first = open(b.clone()).await.unwrap();
        assert_eq!(first.file_name().unwrap(), "论文 (1).pdf");
        assert_eq!(fs::read(&first).unwrap(), b"v1");
        assert_eq!(fetch(b_dir.path(), &b, &node, "copying.pdf").await, Ok(None));

        put(&files, path, b"v2 is longer", 50);
        assert_eq!(publish().await, (1, 0));
        b.sync_once().await.unwrap();
        assert_eq!(open(b.clone()).await.as_ref(), Some(&first), "换了新版路径不变");
        assert_eq!(fs::read(&first).unwrap(), b"v2 is longer");

        // 原设备上删了：有文章引用就留着，正文没补齐时不下结论；没人引用了才删。
        let link = format!("[x](berth://file/{node}/%E6%9D%A5%E6%BA%90/%E8%AE%BA%E6%96%87%20(1).pdf#page=2)");
        b.put_item(SyncKind::Knowledge, "note", 0, json!({"title": "n"}), json!({"markdown": link})).await.unwrap();
        a.sync_once().await.unwrap();
        fs::remove_file(files.join(path)).unwrap();
        assert_eq!(publish().await, (0, 0), "正文还没补齐");
        a.sync_texts().await.unwrap();
        assert_eq!(publish().await, (0, 0), "还有文章引用");
        assert_eq!(references(&a, &node).len(), 1);
        b.delete_item(SyncKind::Knowledge, "note", 1).await.unwrap();
        a.sync_once().await.unwrap();
        assert_eq!(publish().await, (0, 1));

        // 太大的说明原因，不挡别的。
        put(&files, "small.pdf", b"x", 100);
        put(&files, "big.pdf", b"", 0);
        fs::File::options().write(true).open(files.join("big.pdf")).unwrap().set_len(MAX_CHUNKED_BYTES as u64 + 1).unwrap();
        let outcome = super::publish(&files, &a).await.unwrap().unwrap();
        assert_eq!(outcome.published, 1);
        assert!(outcome.problems["big.pdf"].contains("too large"), "{outcome:?}");
        let note = format!("见 <berth://file/{node}/big.pdf>");
        a.put_item(SyncKind::Knowledge, "big", 0, json!({"title": "n"}), json!({"markdown": note})).await.unwrap();
        a.sync_texts().await.unwrap();
        assert!(remember(outcome.problems.clone()) && !remember(outcome.problems));
        assert!(problems(&a)["big"].contains("too large") && problems(&b).is_empty());

        // 看过的断线也能打开。
        hub.shutdown().await.unwrap();
        assert!(b.sync_once().await.is_err());
        assert_eq!(open(b.clone()).await, Some(first));
    }

    #[tokio::test]
    async fn another_hub_never_serves_the_previous_hubs_original() {
        // 同一台设备先后加入两个 Hub：节点、路径、版本号都一样，内容不同。
        let dir = tempfile::tempdir().unwrap();
        let files = dir.path().join("files");
        for body in ["A-only", "B-only"] {
            let hub_dir = tempfile::tempdir().unwrap();
            let local = "127.0.0.1:0".parse().unwrap();
            let hub = HubServer::start(HubConfig::new(local, local, hub_dir.path().to_path_buf())).await.unwrap();
            let token = hub.store().create_token(None, Some(600)).unwrap().token;
            let url = format!("http://{}", hub.api_addr());
            let (identity, _) = join_hub(dir.path(), &url, &token, "a", "0.46.0").await.unwrap();
            let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
            engine.sync_once().await.unwrap();
            put(&files, "a.pdf", body.as_bytes(), 100);
            assert_eq!(publish(&files, &engine).await.unwrap().unwrap().published, 1);
            let node = identity.node_id().to_string();
            let file = fetch(dir.path(), &engine, &node, "a.pdf").await.unwrap().unwrap();
            assert_eq!(fs::read_to_string(file).unwrap(), body);
        }
    }

    #[test]
    fn the_least_recently_opened_go_first() {
        let root = tempfile::tempdir().unwrap();
        for (name, age) in [("old", 300), ("open", 400), ("new", 10)] {
            put(root.path(), &format!("{name}/a.pdf"), &[0; 100], 0);
            put(root.path(), &format!("{name}/{REVISION}"), b"1", age);
        }
        prune(root.path(), &root.path().join("open"), 250);
        let left = |name: &str| root.path().join(name).exists();
        assert!(!left("old") && left("open") && left("new"));
    }
}
