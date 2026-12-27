//! 本机数据目录的变动推送：全局专家对话、插件存储（插件 state 目录）由成员进程、CLI、Agent、GUI
//! 多方写，界面收到 [`DATA_CHANGED_EVENT`] 再重读，不轮询。
//!
//! 目录在第一次被读时登记（[`watch`]），之后进程内一直监视；一个 notify 实例承载全部目录。
//! 事件回调只往通道里送路径，不碰任何锁（notify 的 `watch()` 会阻塞等它的线程回复）；
//! 合并、映射到主题、发事件都在单独的线程里做。

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, LazyLock, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use notify::{event::ModifyKind, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::json;
use tokio::sync::broadcast;

use crate::event_bridge::{emit_event, EventEmitter};

/// 载荷 `{ topics: string[] }`：哪些主题的数据变了（如 `global:threads`、`plugin:todos`）。
pub const DATA_CHANGED_EVENT: &str = "data://changed";
/// 连续写入停下这么久才推送一次。
const QUIET: Duration = Duration::from_millis(150);
/// 一直在写（群成员流式回答）时最多攒这么久也推一次。
const MAX_WAIT: Duration = Duration::from_millis(500);

static EMITTER: OnceLock<EventEmitter> = OnceLock::new();
/// 目录（canonical）→ 登记。
static TOPICS: Mutex<Option<HashMap<PathBuf, Watched>>> = Mutex::new(None);
static WATCHER: Mutex<Option<RecommendedWatcher>> = Mutex::new(None);

/// 同一批主题，给宿主里要跟着动的后台任务（[`subscribe`]）。
static CHANGES: LazyLock<broadcast::Sender<BTreeSet<String>>> = LazyLock::new(|| broadcast::channel(64).0);

struct Watched {
    /// 登记时目录的创建时间，用来认出同一路径上换了个目录；文件系统不提供时为空。
    created: Option<SystemTime>,
    topics: BTreeSet<String>,
}

fn created(dir: &Path) -> Option<SystemTime> {
    dir.metadata().ok()?.created().ok()
}

/// 启动时注入发事件的通道；没注入（CLI、测试）时 [`watch`] 什么都不做。
pub fn init(emitter: EventEmitter) {
    let _ = EMITTER.set(emitter);
}

/// 递归监视 `dir`，其下有写入时推送 `topic`。重复登记无副作用；失败只记日志，界面退回切回窗口时重读。
///
/// 读数据的命令不等登记完成，所以新登记后推送一次：读完到登记好之间的写入没有事件，靠这次重读补上。
///
/// 要扫目录、等锁，会阻塞：在 `rt::spawn_blocking` 里调。
pub fn watch(dir: &Path, topic: &str) {
    if register(dir, topic) {
        push(&BTreeSet::from([topic.to_owned()]));
    }
}

/// 宿主自己的后台任务也按主题跟着数据变动走。
pub(crate) fn subscribe() -> broadcast::Receiver<BTreeSet<String>> {
    CHANGES.subscribe()
}

/// 由写入方直接推送：目录整个换掉（插件同步）而没有登记监视时用。
pub(crate) fn changed(topic: &str) {
    push(&BTreeSet::from([topic.to_owned()]));
}

/// 返回是不是刚登记上。
fn register(dir: &Path, topic: &str) -> bool {
    if EMITTER.get().is_none() {
        return false;
    }
    let Ok(dir) = dir.canonicalize() else {
        return false;
    };
    let mut topics = TOPICS.lock().unwrap_or_else(PoisonError::into_inner);
    let topics = topics.get_or_insert_with(HashMap::new);
    if let Some(known) = topics.get_mut(&dir) {
        return known.topics.insert(topic.to_owned());
    }
    let mut watcher = WATCHER.lock().unwrap_or_else(PoisonError::into_inner);
    if watcher.is_none() {
        match start() {
            Ok(created) => *watcher = Some(created),
            Err(error) => {
                tracing::warn!("[data-watch] watcher unavailable: {error}");
                return false;
            }
        }
    }
    // 在开始监视之前取：之后才被换掉的，创建时间对不上，会被忘掉重来。
    let created = created(&dir);
    if let Some(watcher) = watcher.as_mut() {
        if let Err(error) = watcher.watch(&dir, RecursiveMode::Recursive) {
            tracing::warn!("[data-watch] cannot watch {}: {error}", dir.display());
            return false;
        }
    }
    topics.insert(dir, Watched { created, topics: BTreeSet::from([topic.to_owned()]) });
    true
}

fn push(topics: &BTreeSet<String>) {
    if !topics.is_empty() {
        let _ = CHANGES.send(topics.clone());
    }
    if let (Some(emitter), false) = (EMITTER.get(), topics.is_empty()) {
        emit_event(emitter, DATA_CHANGED_EVENT, json!({ "topics": topics }));
    }
}

/// 在监视的目录与各自的主题。
pub(crate) fn watched() -> Result<Vec<String>, String> {
    crate::rt::peek(&TOPICS, |topics| {
        let mut dirs: Vec<String> = topics
            .iter()
            .flatten()
            .map(|(dir, watched)| {
                let topics: Vec<&str> = watched.topics.iter().map(String::as_str).collect();
                format!("{} ({})", dir.display(), topics.join(", "))
            })
            .collect();
        dirs.sort();
        dirs
    })
}

fn start() -> notify::Result<RecommendedWatcher> {
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else { return };
        for path in event.paths {
            if !read_noise(&path, &event.kind) {
                let _ = tx.send(path);
            }
        }
    })?;
    std::thread::Builder::new()
        .name("data-watch".into())
        .spawn(move || pump(rx))
        .map_err(|error| notify::Error::generic(&error.to_string()))?;
    Ok(watcher)
}

/// 读数据时也会出现的文件事件；放进来会让「读 → 推送 → 再读」打转。
/// - 读文件、给锁文件加锁只产生 Access；锁文件本身不是数据。
/// - SQLite（群组 `group.db`）每次打开都建、关时删 `-wal` / `-shm`，读也会改 `-shm`；
///   只有往 `-wal` 追加数据才是写入（主库文件被改也算）。
fn read_noise(path: &Path, kind: &EventKind) -> bool {
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
    matches!(kind, EventKind::Access(_))
        || name.ends_with(".lock")
        || name.ends_with("-shm")
        || (name.ends_with("-wal") && !matches!(kind, EventKind::Modify(ModifyKind::Data(_))))
}

fn pump(rx: mpsc::Receiver<PathBuf>) {
    while let Ok(first) = rx.recv() {
        let started = Instant::now();
        let mut paths = vec![first];
        while started.elapsed() < MAX_WAIT {
            match rx.recv_timeout(QUIET) {
                Ok(path) => paths.push(path),
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }
        let changed = topics_of(&paths);
        forget_replaced(&paths);
        push(&changed);
    }
}

/// 登记的目录自己被删、被换掉时，系统的监视跟着没了：忘掉它，界面随推送重读时重新登记。
/// 只凭收到目录自己的事件不够：改权限也有，macOS 还会在登记之后才送来登记之前的创建事件。
fn forget_replaced(paths: &[PathBuf]) {
    let mut topics = TOPICS.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(topics) = topics.as_mut() {
        for path in paths {
            let same = |watched: &Watched| watched.created.is_some() && watched.created == created(path);
            if topics.get(path).is_some_and(|watched| !same(watched)) {
                topics.remove(path);
            }
        }
    }
}

fn topics_of(paths: &[PathBuf]) -> BTreeSet<String> {
    let topics = TOPICS.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(topics) = topics.as_ref() else {
        return BTreeSet::new();
    };
    paths
        .iter()
        .flat_map(|path| {
            topics
                .iter()
                .filter(|(dir, _)| path.starts_with(dir))
                .flat_map(|(_, watched)| watched.topics.iter().cloned())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, CreateKind, DataChange, RemoveKind};

    #[test]
    fn registering_pushes_once_and_a_replaced_folder_is_watched_again() {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        init(EventEmitter::host(move |_, payload| {
            let _ = tx.lock().unwrap().send(payload.to_string());
        }));
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("threads");
        std::fs::create_dir_all(root.join("local")).unwrap();
        // 等到推送，再等到安静下来：后面的断言不被前一步的余波满足。
        let pushed = || {
            let mut seen = false;
            while let Ok(payload) = rx.recv_timeout(if seen { MAX_WAIT * 2 } else { Duration::from_secs(5) }) {
                seen |= payload.contains("test:watch");
            }
            seen
        };

        watch(&root, "test:watch");
        assert!(pushed(), "登记前的写入靠这次重读补上");
        watch(&root, "test:watch");
        assert!(rx.recv_timeout(MAX_WAIT).is_err(), "已登记的不再推，否则重读会打转");
        std::fs::write(root.join("local/x"), "x").unwrap();
        assert!(pushed());

        std::fs::remove_dir_all(&root).unwrap();
        assert!(pushed());
        std::fs::create_dir_all(&root).unwrap();
        watch(&root, "test:watch");
        assert!(pushed());
        // macOS 的事件会迟到：重新登记之后才收到目录自己的创建事件，目录没换就不能忘掉它。
        forget_replaced(std::slice::from_ref(&root));
        std::fs::write(root.join("group.db"), "x").unwrap();
        assert!(pushed(), "重建后的目录要重新监视");
    }

    #[test]
    fn reads_do_not_count_as_writes() {
        let modify = EventKind::Modify(ModifyKind::Data(DataChange::Any));
        let create = EventKind::Create(CreateKind::File);
        let remove = EventKind::Remove(RemoveKind::File);
        let db = Path::new("/s/group.db");
        // SQLite 读：建删 -wal / -shm、改 -shm
        assert!(read_noise(&db.with_file_name("group.db-wal"), &create));
        assert!(read_noise(&db.with_file_name("group.db-wal"), &remove));
        assert!(read_noise(&db.with_file_name("group.db-shm"), &modify));
        assert!(read_noise(db, &EventKind::Access(AccessKind::Any)));
        assert!(read_noise(Path::new("/s/.lock"), &create));
        // 写入：往 -wal 追加、改主库、改别的文件
        assert!(!read_noise(&db.with_file_name("group.db-wal"), &modify));
        assert!(!read_noise(db, &modify));
        assert!(!read_noise(Path::new("/s/groups.json"), &create));
    }
}
