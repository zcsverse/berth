//! 本机数据目录的变动推送：任务 / 群组（空间目录）、插件存储（插件 state 目录）由 CLI、Agent、GUI
//! 多方写，界面收到 [`DATA_CHANGED_EVENT`] 再重读，不轮询。
//!
//! 目录在第一次被读时登记（[`watch`]），之后进程内一直监视；一个 notify 实例承载全部目录。
//! 事件回调只往通道里送路径，不碰任何锁（notify 的 `watch()` 会阻塞等它的线程回复）；
//! 合并、映射到主题、发事件都在单独的线程里做。

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use notify::{event::ModifyKind, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::json;

use crate::event_bridge::{emit_event, EventEmitter};

/// 载荷 `{ topics: string[] }`：哪些主题的数据变了（如 `space:12`、`plugin:todos`）。
pub const DATA_CHANGED_EVENT: &str = "data://changed";
/// 连续写入停下这么久才推送一次。
const QUIET: Duration = Duration::from_millis(150);
/// 一直在写（群成员流式回答）时最多攒这么久也推一次。
const MAX_WAIT: Duration = Duration::from_millis(500);

static EMITTER: OnceLock<EventEmitter> = OnceLock::new();
/// 目录（canonical）→ 主题；同一空间可被多个项目引用。
static TOPICS: Mutex<Option<HashMap<PathBuf, BTreeSet<String>>>> = Mutex::new(None);
static WATCHER: Mutex<Option<RecommendedWatcher>> = Mutex::new(None);

/// 启动时注入发事件的通道；没注入（CLI、测试）时 [`watch`] 什么都不做。
pub fn init(emitter: EventEmitter) {
    let _ = EMITTER.set(emitter);
}

/// 递归监视 `dir`，其下有写入时推送 `topic`。重复登记无副作用；失败只记日志，界面退回切回窗口时重读。
pub fn watch(dir: &Path, topic: &str) {
    if EMITTER.get().is_none() {
        return;
    }
    let Ok(dir) = dir.canonicalize() else {
        return;
    };
    let mut topics = TOPICS.lock().unwrap_or_else(PoisonError::into_inner);
    let topics = topics.get_or_insert_with(HashMap::new);
    if let Some(known) = topics.get_mut(&dir) {
        known.insert(topic.to_owned());
        return;
    }
    let mut watcher = WATCHER.lock().unwrap_or_else(PoisonError::into_inner);
    if watcher.is_none() {
        match start() {
            Ok(created) => *watcher = Some(created),
            Err(error) => {
                tracing::warn!("[data-watch] watcher unavailable: {error}");
                return;
            }
        }
    }
    if let Some(watcher) = watcher.as_mut() {
        if let Err(error) = watcher.watch(&dir, RecursiveMode::Recursive) {
            tracing::warn!("[data-watch] cannot watch {}: {error}", dir.display());
            return;
        }
    }
    topics.insert(dir, BTreeSet::from([topic.to_owned()]));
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
        if let (Some(emitter), false) = (EMITTER.get(), changed.is_empty()) {
            emit_event(emitter, DATA_CHANGED_EVENT, json!({ "topics": changed }));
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
                .flat_map(|(_, names)| names.iter().cloned())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, CreateKind, DataChange, RemoveKind};

    #[test]
    fn reads_do_not_count_as_writes() {
        let modify = EventKind::Modify(ModifyKind::Data(DataChange::Any));
        let create = EventKind::Create(CreateKind::File);
        let remove = EventKind::Remove(RemoveKind::File);
        let db = Path::new("/s/local/groups/group.db");
        // SQLite 读：建删 -wal / -shm、改 -shm
        assert!(read_noise(&db.with_file_name("group.db-wal"), &create));
        assert!(read_noise(&db.with_file_name("group.db-wal"), &remove));
        assert!(read_noise(&db.with_file_name("group.db-shm"), &modify));
        assert!(read_noise(db, &EventKind::Access(AccessKind::Any)));
        assert!(read_noise(Path::new("/s/local/tasks.json.lock"), &create));
        // 写入：往 -wal 追加、改主库、改任务文件
        assert!(!read_noise(&db.with_file_name("group.db-wal"), &modify));
        assert!(!read_noise(db, &modify));
        assert!(!read_noise(Path::new("/s/tasks/10-01-demo/task.md"), &create));
    }
}
