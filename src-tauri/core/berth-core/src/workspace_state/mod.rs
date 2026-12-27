pub(crate) mod extract;
use crate::call_steps::TimedOutput;
pub use extract::private_dir;
mod patch;
pub mod resource;
pub mod transfer;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use notify::{event::ModifyKind, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;

use crate::app_error::AppCommandError;
use crate::commands::git;
use crate::commands::workspace_files::{self, FileTreeNode, WORKSPACE_IGNORED_DIRS};
use crate::event_bridge::{emit_event, EventEmitter};
use crate::git::repo::is_git_repo;

/// 2：事件可带 `tree_patch` / `git_patch`。旧版前端见版本不符会重拉快照，
/// 重拉时没声明 2 的客户端只拿整份（见 `get_workspace_snapshot_core`）。
pub const WORKSPACE_STATE_PROTOCOL_VERSION: u16 = 2;

const WATCH_DEBOUNCE_MS: u64 = 300;
const WATCH_MAX_BATCH_WINDOW_MS: u64 = 1_500;
const WATCH_MAX_CHANGED_PATHS: usize = 2_000;
const WATCH_EVENT_CHANNEL_CAPACITY: usize = 2_048;
const RECENT_EVENT_CAPACITY: usize = 24;
const WORKSPACE_TREE_MAX_DEPTH: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkspaceGitEntry {
    pub path: String,
    pub status: String,
    pub additions: i32,
    pub deletions: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkspaceDelta {
    TreeReplace {
        nodes: Vec<FileTreeNode>,
    },
    TreePatch {
        upserts: Vec<patch::TreeUpsert>,
        removals: Vec<String>,
    },
    GitReplace {
        entries: Vec<WorkspaceGitEntry>,
    },
    GitPatch {
        upserts: Vec<patch::GitUpsert>,
        removals: Vec<String>,
    },
    Meta {
        reason: String,
    },
}

impl WorkspaceDelta {
    /// 能发补丁就发补丁；`full` 为真（首次快照、溢出、resync）或变化太大时发整树。
    fn tree(old: &[FileTreeNode], new: Vec<FileTreeNode>, full: bool) -> Self {
        match (!full).then(|| patch::diff_tree(old, &new)).flatten() {
            Some((upserts, removals)) => Self::TreePatch { upserts, removals },
            None => Self::TreeReplace { nodes: new },
        }
    }

    fn git(old: &[WorkspaceGitEntry], new: Vec<WorkspaceGitEntry>, full: bool) -> Self {
        match (!full).then(|| patch::diff_git(old, &new)).flatten() {
            Some((upserts, removals)) => Self::GitPatch { upserts, removals },
            None => Self::GitReplace { entries: new },
        }
    }

    fn is_tree(&self) -> bool {
        matches!(self, Self::TreeReplace { .. } | Self::TreePatch { .. })
    }

    fn is_git(&self) -> bool {
        matches!(self, Self::GitReplace { .. } | Self::GitPatch { .. })
    }

    fn is_patch(&self) -> bool {
        matches!(self, Self::TreePatch { .. } | Self::GitPatch { .. })
    }
}

fn envelope_kind(payload: &[WorkspaceDelta]) -> String {
    if payload.iter().any(WorkspaceDelta::is_tree) {
        "fs_delta"
    } else if payload.iter().any(WorkspaceDelta::is_git) {
        "git_delta"
    } else {
        "meta"
    }
    .to_string()
}

fn replays_patch(snapshot: &WorkspaceSnapshotResponse) -> bool {
    snapshot
        .deltas
        .iter()
        .flat_map(|event| &event.payload)
        .any(WorkspaceDelta::is_patch)
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceDeltaEnvelope {
    pub seq: u64,
    pub kind: String,
    pub payload: Vec<WorkspaceDelta>,
    pub requires_resync: bool,
    #[serde(default)]
    pub changed_paths: Vec<String>,
    /// 本批次中经防抖后确认已从磁盘消失的相对路径（用于精准关闭/标记已删文件 Tab，避免原子写误判）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceStateEvent {
    pub root_path: String,
    pub seq: u64,
    pub version: u16,
    pub kind: String,
    pub payload: Vec<WorkspaceDelta>,
    pub requires_resync: bool,
    #[serde(default)]
    pub changed_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_paths: Vec<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// 计算目录树快照的确定性摘要（SHA-256 前 16 字节十六进制）。
fn compute_tree_hash(nodes: &[FileTreeNode]) -> String {
    let bytes = serde_json::to_vec(nodes).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// 计算 Git 状态快照的确定性摘要（SHA-256 前 16 字节十六进制）。
fn compute_git_hash(entries: &[WorkspaceGitEntry]) -> String {
    let bytes = serde_json::to_vec(entries).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceSnapshotResponse {
    pub root_path: String,
    /// 这条状态流的标识，见 [`WorkspaceStateCore::stream_id`]。
    pub stream_id: String,
    pub seq: u64,
    pub version: u16,
    pub full: bool,
    pub tree_snapshot: Option<Vec<FileTreeNode>>,
    pub git_snapshot: Option<Vec<WorkspaceGitEntry>>,
    pub deltas: Vec<WorkspaceDeltaEnvelope>,
    pub degraded: bool,
    pub is_git_repo: bool,
    /// 当前目录树快照的确定性内容摘要（派生自 `tree_snapshot`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree_hash: Option<String>,
    /// 当前 Git 状态快照的确定性内容摘要（派生自 `git_snapshot`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_hash: Option<String>,
    /// 冷启动摘要握手命中：客户端已持有相同 `tree_hash`，响应省略 `tree_snapshot`。
    #[serde(default, skip_serializing_if = "is_false")]
    pub tree_unchanged: bool,
    /// 冷启动摘要握手命中：客户端已持有相同 `git_hash`，响应省略 `git_snapshot`。
    #[serde(default, skip_serializing_if = "is_false")]
    pub git_unchanged: bool,
}

struct WorkspaceStateCore {
    root_path: String,
    /// 每次新建流随机生成：客户端拿到的与登记时不同，说明原来的流（连同它的登记）已经没了，
    /// 而 `seq` 重新编号后可能恰好相同，看不出来。
    stream_id: String,
    seq: u64,
    tree_snapshot: Vec<FileTreeNode>,
    git_snapshot: Vec<WorkspaceGitEntry>,
    /// 缓存自 `tree_snapshot` 派生；每次 `apply_payload` 变更 `tree_snapshot` 时同步失效重算。
    tree_hash: String,
    /// 缓存自 `git_snapshot` 派生；每次 `apply_payload` 变更 `git_snapshot` 时同步失效重算。
    git_hash: String,
    recent_events: VecDeque<Arc<WorkspaceDeltaEnvelope>>,
    recent_capacity: usize,
    degraded: bool,
    is_git_repo: bool,
}

impl WorkspaceStateCore {
    fn new(
        root_path: String,
        tree_snapshot: Vec<FileTreeNode>,
        git_snapshot: Vec<WorkspaceGitEntry>,
        is_git_repo: bool,
    ) -> Self {
        let tree_hash = compute_tree_hash(&tree_snapshot);
        let git_hash = compute_git_hash(&git_snapshot);
        Self {
            root_path,
            stream_id: uuid::Uuid::new_v4().to_string(),
            seq: 0,
            tree_snapshot,
            git_snapshot,
            tree_hash,
            git_hash,
            recent_events: VecDeque::new(),
            recent_capacity: RECENT_EVENT_CAPACITY,
            degraded: false,
            is_git_repo,
        }
    }

    fn append_event(
        &mut self,
        kind: String,
        payload: Vec<WorkspaceDelta>,
        requires_resync: bool,
        changed_paths: Vec<String>,
    ) -> WorkspaceStateEvent {
        self.append_event_with_removed(kind, payload, requires_resync, changed_paths, Vec::new())
    }

    fn append_event_with_removed(
        &mut self,
        kind: String,
        payload: Vec<WorkspaceDelta>,
        requires_resync: bool,
        changed_paths: Vec<String>,
        removed_paths: Vec<String>,
    ) -> WorkspaceStateEvent {
        self.seq += 1;

        if !requires_resync {
            self.apply_payload(&payload);
        }

        let envelope = Arc::new(WorkspaceDeltaEnvelope {
            seq: self.seq,
            kind: kind.clone(),
            payload: payload.clone(),
            requires_resync,
            changed_paths: changed_paths.clone(),
            removed_paths: removed_paths.clone(),
        });
        self.push_recent_event(envelope);

        WorkspaceStateEvent {
            root_path: self.root_path.clone(),
            seq: self.seq,
            version: WORKSPACE_STATE_PROTOCOL_VERSION,
            kind,
            payload,
            requires_resync,
            changed_paths,
            removed_paths,
        }
    }

    fn snapshot(&self, since_seq: Option<u64>) -> WorkspaceSnapshotResponse {
        if let Some(since) = since_seq {
            if self.can_replay_from(since) {
                let deltas = self
                    .recent_events
                    .iter()
                    .filter(|event| event.seq > since)
                    .map(|event| (**event).clone())
                    .collect::<Vec<_>>();

                return WorkspaceSnapshotResponse {
                    root_path: self.root_path.clone(),
                    stream_id: self.stream_id.clone(),
                    seq: self.seq,
                    version: WORKSPACE_STATE_PROTOCOL_VERSION,
                    full: false,
                    tree_snapshot: None,
                    git_snapshot: None,
                    deltas,
                    degraded: self.degraded,
                    is_git_repo: self.is_git_repo,
                    tree_hash: Some(self.tree_hash.clone()),
                    git_hash: Some(self.git_hash.clone()),
                    tree_unchanged: false,
                    git_unchanged: false,
                };
            }
        }

        WorkspaceSnapshotResponse {
            root_path: self.root_path.clone(),
            stream_id: self.stream_id.clone(),
            seq: self.seq,
            version: WORKSPACE_STATE_PROTOCOL_VERSION,
            full: true,
            tree_snapshot: Some(self.tree_snapshot.clone()),
            git_snapshot: Some(self.git_snapshot.clone()),
            deltas: Vec::new(),
            degraded: self.degraded,
            is_git_repo: self.is_git_repo,
            tree_hash: Some(self.tree_hash.clone()),
            git_hash: Some(self.git_hash.clone()),
            tree_unchanged: false,
            git_unchanged: false,
        }
    }

    fn apply_payload(&mut self, payload: &[WorkspaceDelta]) {
        let mut tree_dirty = false;
        let mut git_dirty = false;
        for delta in payload {
            match delta {
                WorkspaceDelta::TreeReplace { nodes } => {
                    self.tree_snapshot = nodes.clone();
                    tree_dirty = true;
                }
                WorkspaceDelta::GitReplace { entries } => {
                    self.git_snapshot = entries.clone();
                    git_dirty = true;
                }
                WorkspaceDelta::TreePatch { upserts, removals } => {
                    if !patch::apply_tree_patch(&mut self.tree_snapshot, upserts, removals) {
                        tracing::warn!(
                            "[workspace-state] tree patch did not fit the snapshot of {}",
                            self.root_path
                        );
                    }
                    tree_dirty = true;
                }
                WorkspaceDelta::GitPatch { upserts, removals } => {
                    if !patch::apply_git_patch(&mut self.git_snapshot, upserts, removals) {
                        tracing::warn!(
                            "[workspace-state] git patch did not fit the snapshot of {}",
                            self.root_path
                        );
                    }
                    git_dirty = true;
                }
                WorkspaceDelta::Meta { .. } => {}
            }
        }
        if tree_dirty {
            self.tree_hash = compute_tree_hash(&self.tree_snapshot);
        }
        if git_dirty {
            self.git_hash = compute_git_hash(&self.git_snapshot);
        }
    }

    fn push_recent_event(&mut self, event: Arc<WorkspaceDeltaEnvelope>) {
        // Tree/Git replace deltas are idempotent full snapshots — keeping older
        // copies (and the patches before them) wastes memory and doesn't change
        // replay outcomes. Strip the same-kind deltas from earlier envelopes but
        // preserve their seq slot and `changed_paths` so strict seq continuity
        // and lazy-load invalidation still work. 补丁要按序重放，只在其后来了整份时才丢。
        let has_tree_replace = event
            .payload
            .iter()
            .any(|delta| matches!(delta, WorkspaceDelta::TreeReplace { .. }));
        let has_git_replace = event
            .payload
            .iter()
            .any(|delta| matches!(delta, WorkspaceDelta::GitReplace { .. }));

        if has_tree_replace || has_git_replace {
            for slot in self.recent_events.iter_mut() {
                let superseded = |delta: &WorkspaceDelta| {
                    (delta.is_tree() && has_tree_replace) || (delta.is_git() && has_git_replace)
                };
                let needs_rewrite = slot.payload.iter().any(superseded);
                if !needs_rewrite {
                    continue;
                }
                let remaining: Vec<WorkspaceDelta> = slot
                    .payload
                    .iter()
                    .filter(|delta| !superseded(delta))
                    .cloned()
                    .collect();
                *slot = Arc::new(WorkspaceDeltaEnvelope {
                    seq: slot.seq,
                    kind: slot.kind.clone(),
                    payload: remaining,
                    requires_resync: slot.requires_resync,
                    changed_paths: slot.changed_paths.clone(),
                    removed_paths: slot.removed_paths.clone(),
                });
            }
        }

        self.recent_events.push_back(event);
        while self.recent_events.len() > self.recent_capacity {
            let _ = self.recent_events.pop_front();
        }
    }

    fn can_replay_from(&self, since_seq: u64) -> bool {
        if since_seq == self.seq {
            return true;
        }

        if since_seq > self.seq {
            return false;
        }

        let Some(first) = self.recent_events.front() else {
            return false;
        };

        let min_since = first.seq.saturating_sub(1);
        since_seq >= min_since
    }
}

struct WorkspaceWatchHandle {
    pool: Arc<WatchPool>,
    route_id: Option<u64>,
    /// 本 stream 持有引用的 canonical 路径账本，与 pool 全局引用计数一一配对：
    /// register 时 acquire + 记账，Drop 时按账本逐路径 release。
    held_paths: HashMap<PathBuf, RecursiveMode>,
    /// 「登记不全」已告警过：到上限后每新建一个目录都会再撞一次，只记第一次。
    incomplete_reported: bool,
}
impl WorkspaceWatchHandle {
    #[cfg(test)]
    fn new_for_tests(pool: Arc<WatchPool>) -> Self {
        Self {
            pool,
            route_id: None,
            held_paths: HashMap::new(),
            incomplete_reported: false,
        }
    }

    /// 首次登记不全时返回已登记总数；之后返回 `None`。
    fn first_incomplete(&mut self) -> Option<usize> {
        (!std::mem::replace(&mut self.incomplete_reported, true)).then_some(self.held_paths.len())
    }
}

impl Drop for WorkspaceWatchHandle {
    fn drop(&mut self) {
        // 先摘路由再释放路径：路由摘除后到达的事件最多触发一次限流 warn，
        // 不会投递给已死的 stream。
        if let Some(id) = self.route_id.take() {
            self.pool.remove_route(id);
        }
        for path in self.held_paths.keys() {
            self.pool.release(path);
        }
    }
}

type SharedWorkspaceWatchHandle = Arc<Mutex<WorkspaceWatchHandle>>;

/// 单个 stream 在共享池中的事件投递目标。前缀匹配 + per-sink 背压，
/// 保证一个 stream 的 channel 满或关闭不影响其他 stream。
struct RouteSink {
    root_canonical: PathBuf,
    /// linked worktree 的外部 Git 元数据目录前缀（canonical 形态）。
    extra_prefixes: Vec<PathBuf>,
    event_tx: mpsc::Sender<notify::Event>,
    dropped_events: Arc<AtomicBool>,
    /// 预留给后续诊断日志（identify which stream dropped events）。
    #[allow(dead_code)]
    root_display: String,
}

impl RouteSink {
    fn matches(&self, path: &Path) -> bool {
        path.starts_with(&self.root_canonical)
            || self.extra_prefixes.iter().any(|p| path.starts_with(p))
    }

    /// 这条路径的变动要不要投递：`node_modules` / `target` / `.git` 对象库等在这里丢掉。
    /// 内核递归时它们是事件的大头，丢在分发处不克隆事件、不占通道（通道满会退化成整树刷新）。
    fn accepts(&self, path: &Path) -> bool {
        self.extra_prefixes.iter().any(|p| path.starts_with(p))
            || (path.starts_with(&self.root_canonical)
                && !is_ignored_watch_path(path, &self.root_canonical))
    }

    fn try_send(&self, event: notify::Event) {
        match self.event_tx.try_send(event) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => {
                self.dropped_events.store(true, Ordering::Release);
            }
            Err(TrySendError::Closed(_)) => {}
        }
    }
}

/// 单个 canonical 路径的全局注册状态。模式只升不降：inotify 的 add_watch
/// 对已 watch 路径会合并 mask，因此 NonRecursive → Recursive 的升级总是安全
/// 的，反向收缩则没有等价原语（也不需要：多付一点 watch 数换正确性简单）。
struct PathRegistration {
    ref_count: usize,
    mode: RecursiveMode,
}

struct WatchPoolControl {
    watcher: RecommendedWatcher,
    registrations: HashMap<PathBuf, PathRegistration>,
}

/// 进程级共享 watcher 池：唯一一个 RecommendedWatcher 承载所有 stream 的
/// watch 路径（Linux 上 = 1 个 inotify 实例 + 1 个线程，替代每个 root 各
/// 一个实例，绕开 fs.inotify.max_user_instances 每用户上限）。
///
/// ## 锁纪律（死锁红线，改动前必读）
///
/// notify 的 `watch()/unwatch()` 是向唯一 backend 线程发消息并**同步阻塞**
/// 等待回复；用户回调就在该 backend 线程上同步执行。因此：
///
/// - `control` 会在 watch/unwatch 等待回复期间被持有——**事件回调绝不能拿
///   这把锁**，否则 backend 线程死锁在回调里，所有 watch() 永远等不到回复。
/// - `routes` 是回调唯一触碰的锁：持锁仅做 Arc 快照，锁内不做任何阻塞
///   操作，try_send 在锁外执行。
/// - 锁序恒为 `WORKSPACE_STREAMS → handle Mutex → control`；`routes` 恒为
///   叶子锁。不得在持有 `routes` 时调用 watch/unwatch。
struct WatchPool {
    control: Mutex<WatchPoolControl>,
    routes: Mutex<HashMap<u64, Arc<RouteSink>>>,
    next_route_id: AtomicUsize,
}

impl WatchPool {
    fn new_shared() -> Result<Arc<Self>, notify::Error> {
        // 回调需要拿到池自身做路由，但池又持有 watcher——用 OnceLock<Weak>
        // 槽位打破循环：闭包捕获槽位，池构造完成后回填 downgrade。
        let slot: Arc<OnceLock<Weak<WatchPool>>> = Arc::new(OnceLock::new());
        let slot_for_callback = Arc::clone(&slot);
        let watcher =
            notify::recommended_watcher(move |result: Result<notify::Event, notify::Error>| {
                let Some(pool) = slot_for_callback.get().and_then(Weak::upgrade) else {
                    return;
                };
                pool.dispatch(result);
            })?;
        let pool = Arc::new(WatchPool {
            control: Mutex::new(WatchPoolControl {
                watcher,
                registrations: HashMap::new(),
            }),
            routes: Mutex::new(HashMap::new()),
            next_route_id: AtomicUsize::new(1),
        });
        let _ = slot.set(Arc::downgrade(&pool));
        Ok(pool)
    }

    /// 真实回调与测试共用的分发入口。事件按 canonical 前缀路由到匹配的
    /// sink；全部不中时打限流 warn（stop 与 unwatch 之间的窗口或路径形态
    /// 异常），事件丢弃是安全方向——stream 侧本就有 overflow → 全量刷新兜底。
    fn dispatch(&self, result: Result<notify::Event, notify::Error>) {
        let sinks: Vec<Arc<RouteSink>> = {
            let guard = self.routes.lock().unwrap_or_else(|e| e.into_inner());
            guard.values().cloned().collect()
        };
        match result {
            Ok(event) => {
                if event.paths.is_empty() {
                    // 无路径事件（溢出/Rescan 类）：广播全部 sink，各 stream
                    // 自行置 overflowed 触发保守全量刷新。
                    for sink in &sinks {
                        sink.try_send(event.clone());
                    }
                    return;
                }
                let mut routed = false;
                for sink in &sinks {
                    if event.paths.iter().any(|p| sink.matches(p)) {
                        routed = true;
                        if event.paths.iter().any(|p| sink.accepts(p)) {
                            sink.try_send(event.clone());
                        }
                    }
                }
                if !routed {
                    route_miss_warn(&event, sinks.len());
                }
            }
            Err(err) => {
                // watcher 级错误：与旧 per-stream 回调一致——置 dropped 并发
                // 空事件唤醒循环做全量刷新。共享 watcher 的错误影响所有
                // stream，属可接受的一致性保守。
                tracing::warn!("[workspace-state-watch] shared watcher error: {}", err);
                for sink in &sinks {
                    sink.dropped_events.store(true, Ordering::Release);
                    let _ = sink.event_tx.try_send(notify::Event::new(EventKind::Any));
                }
            }
        }
    }

    fn add_route(&self, sink: RouteSink) -> u64 {
        let id = self.next_route_id.fetch_add(1, Ordering::Relaxed) as u64;
        self.routes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, Arc::new(sink));
        id
    }

    fn remove_route(&self, id: u64) {
        self.routes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    /// 注册（或引用计数递增）一个 canonical 路径。调用方必须在 handle 的
    /// 账本中配对记账，最终由 `release` 归还。
    fn acquire(&self, path: &Path, mode: RecursiveMode) -> Result<(), notify::Error> {
        let mut control = self.control.lock().unwrap_or_else(|e| e.into_inner());
        // 先取出现有条目的模式判断是否需要升级，避免 get_mut 借用与
        // watcher.watch 的可变借用重叠。
        let existing_mode = control
            .registrations
            .get(path)
            .map(|r| (r.ref_count, r.mode));
        match existing_mode {
            Some((ref_count, mode_at_entry)) => {
                if mode == RecursiveMode::Recursive && mode_at_entry == RecursiveMode::NonRecursive
                {
                    // 模式升级：inotify add_watch 对已 watch 路径合并 mask，
                    // notify 的递归注册会补齐子树 watch。
                    control.watcher.watch(path, RecursiveMode::Recursive)?;
                }
                let registration = control
                    .registrations
                    .get_mut(path)
                    .expect("registration entry checked above");
                registration.ref_count = ref_count + 1;
                if mode == RecursiveMode::Recursive {
                    registration.mode = RecursiveMode::Recursive;
                }
                Ok(())
            }
            None => {
                control.watcher.watch(path, mode)?;
                control
                    .registrations
                    .insert(path.to_path_buf(), PathRegistration { ref_count: 1, mode });
                Ok(())
            }
        }
    }

    fn release(&self, path: &Path) {
        let mut control = self.control.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(registration) = control.registrations.get_mut(path) {
            registration.ref_count = registration.ref_count.saturating_sub(1);
            if registration.ref_count == 0 {
                // inotify 对已删除目录会自发 IN_IGNORED，unwatch 失败可忽略。
                let _ = control.watcher.unwatch(path);
                control.registrations.remove(path);
            }
        }
    }

    #[cfg(test)]
    fn registration_count(&self) -> usize {
        self.control
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .registrations
            .len()
    }

    #[cfg(test)]
    fn registration_mode(&self, path: &Path) -> Option<RecursiveMode> {
        self.control
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .registrations
            .get(path)
            .map(|r| r.mode)
    }

    #[cfg(test)]
    fn route_count(&self) -> usize {
        self.routes.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

enum SharedWatchPoolState {
    Uninitialized,
    Ready(Arc<WatchPool>),
    /// 缓存创建错误；下次冷启动重试（资源上限可能已被其他进程释放）。
    Failed(String),
}

static SHARED_WATCH_POOL: LazyLock<Mutex<SharedWatchPoolState>> =
    LazyLock::new(|| Mutex::new(SharedWatchPoolState::Uninitialized));

fn shared_watch_pool() -> Result<Arc<WatchPool>, String> {
    let mut state = SHARED_WATCH_POOL.lock().unwrap_or_else(|e| e.into_inner());
    match &*state {
        SharedWatchPoolState::Ready(pool) => Ok(Arc::clone(pool)),
        SharedWatchPoolState::Failed(_) | SharedWatchPoolState::Uninitialized => {
            match WatchPool::new_shared() {
                Ok(pool) => {
                    *state = SharedWatchPoolState::Ready(Arc::clone(&pool));
                    Ok(pool)
                }
                Err(err) => {
                    let message = err.to_string();
                    *state = SharedWatchPoolState::Failed(message.clone());
                    Err(message)
                }
            }
        }
    }
}

/// 路由不中告警的限流：至少间隔 10s 打一条，避免事件风暴刷屏。
static ROUTE_MISS_LAST_LOG_MS: AtomicI64 = AtomicI64::new(0);
#[cfg(test)]
static ROUTE_MISS_COUNT: AtomicU64 = AtomicU64::new(0);

fn route_miss_warn(event: &notify::Event, sink_count: usize) {
    #[cfg(test)]
    ROUTE_MISS_COUNT.fetch_add(1, Ordering::Relaxed);
    let now_ms = current_unix_millis();
    let last = ROUTE_MISS_LAST_LOG_MS.load(Ordering::Relaxed);
    if now_ms.saturating_sub(last) < 10_000 {
        return;
    }
    if ROUTE_MISS_LAST_LOG_MS
        .compare_exchange(last, now_ms, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    tracing::warn!(
        "[workspace-state-watch] event matched no workspace route ({} sinks): {:?}",
        sink_count,
        event.paths
    );
}

fn current_unix_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct WorkspaceStreamEntry {
    root_canonical: PathBuf,
    root_display: String,
    watcher: Option<SharedWorkspaceWatchHandle>,
    task: Option<tokio::task::JoinHandle<()>>,
    ref_count: usize,
    // Number of subscribers that consume tree/git snapshots (aux file tree,
    // git panels). File-tab watchers subscribe paths-only: while this count
    // is zero the watch loop skips the per-batch tree walk and git status
    // scan entirely and emits `changed_paths`-only meta envelopes, so the
    // cost of watching N folders for open tabs scales with FS events, not
    // with repository size. Shared with the flush task via Arc.
    full_subscribers: Arc<AtomicUsize>,
    state: Arc<Mutex<WorkspaceStateCore>>,
}

static WORKSPACE_STREAMS: LazyLock<Mutex<HashMap<String, WorkspaceStreamEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 每个根一把起流锁：几个页面同时打开同一个根时只有第一个扫描、登记监听，其余等它建好后直接加入。
/// 没人持有的条目在下次取锁时清掉。
static STREAM_STARTS: LazyLock<Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 正在监听的项目：各登记了多少目录、几处在用；正在扫描的也列出来。
pub(crate) fn watched() -> Result<serde_json::Value, String> {
    use crate::rt::peek;
    let streams: Vec<_> = peek(&WORKSPACE_STREAMS, |streams| {
        streams
            .values()
            .map(|entry| {
                (
                    entry.root_display.clone(),
                    entry.ref_count,
                    entry.full_subscribers.load(Ordering::Relaxed),
                    entry.watcher.clone(),
                    entry.task.as_ref().is_some_and(|task| !task.is_finished()),
                )
            })
            .collect()
    })?;
    let mut projects = Vec::new();
    for (root, users, full_users, watcher, following) in streams {
        let held = watcher
            .as_ref()
            .map(|handle| peek(handle, |handle| (handle.held_paths.len(), handle.incomplete_reported)));
        projects.push(serde_json::json!({
            "root": root,
            "users": users,
            "fullUsers": full_users,
            "directories": held.as_ref().and_then(|held| held.as_ref().ok()).map(|(count, _)| count),
            "incomplete": matches!(held, Some(Ok((_, true)))),
            "stuck": held.and_then(Result::err),
            // 收变更的循环不在了：界面不会再刷新
            "following": following,
        }));
    }
    projects.sort_by_key(|project| project["root"].to_string());
    let starting: Vec<String> = peek(&STREAM_STARTS, |starts| {
        let busy = |lock: &Weak<tokio::sync::Mutex<()>>| lock.upgrade().is_some_and(|lock| lock.try_lock().is_err());
        starts.iter().filter(|(_, lock)| busy(lock)).map(|(root, _)| root.clone()).collect()
    })?;
    let pool = peek(&SHARED_WATCH_POOL, |pool| match pool {
        SharedWatchPoolState::Ready(pool) => Ok(Some(pool.clone())),
        SharedWatchPoolState::Failed(error) => Err(error.clone()),
        SharedWatchPoolState::Uninitialized => Ok(None),
    })??;
    let directories = pool.map_or(Ok(0), |pool| peek(&pool.control, |control| control.registrations.len()))?;
    Ok(serde_json::json!({
        "projects": projects,
        "starting": starting,
        "directories": directories,
        "limitPerProject": MAX_WATCH_DIRS_PER_ROOT,
    }))
}

fn stream_start_lock(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut starts = STREAM_STARTS.lock().unwrap_or_else(|e| e.into_inner());
    starts.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = starts.get(key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    starts.insert(key.to_owned(), Arc::downgrade(&lock));
    lock
}

/// 冷启动过的根，测试用来数同一个根扫了几遍。
#[cfg(test)]
static COLD_STARTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

#[derive(Default)]
struct WatchEventBatch {
    changed_paths: HashSet<String>,
    has_create: bool,
    has_remove: bool,
    overflowed: bool,
}

impl WatchEventBatch {
    fn clear(&mut self) {
        self.changed_paths.clear();
        self.has_create = false;
        self.has_remove = false;
        self.overflowed = false;
    }

    fn is_empty(&self) -> bool {
        !self.overflowed && self.changed_paths.is_empty()
    }

    fn ingest_event(
        &mut self,
        root_canonical: &Path,
        git_watch_dirs: &[GitWatchDir],
        event: notify::Event,
    ) {
        if event.need_rescan() {
            self.overflowed = true;
            self.changed_paths.clear();
            return;
        }

        if !should_emit_watch_event(&event.kind) {
            return;
        }

        if self.overflowed {
            return;
        }

        let mut has_relevant_path = false;
        for path in event.paths {
            let Some(relative) = classify_watch_path(&path, root_canonical, git_watch_dirs) else {
                continue;
            };

            self.changed_paths.insert(relative);
            has_relevant_path = true;
            if self.changed_paths.len() > WATCH_MAX_CHANGED_PATHS {
                self.overflowed = true;
                self.changed_paths.clear();
                break;
            }
        }

        if !has_relevant_path {
            return;
        }

        match event.kind {
            EventKind::Create(_) => self.has_create = true,
            EventKind::Remove(_) => self.has_remove = true,
            _ => {}
        }
    }

    fn kind(&self, root_canonical: &Path) -> String {
        let has_missing_path = !self.has_remove
            && !self.overflowed
            && self.changed_paths.iter().any(|p| {
                // Synthetic `.git/*` entries (a linked worktree's external
                // metadata, mapped in via `classify_watch_path`) resolve to
                // nothing under the working dir, so probing `root/join` would
                // always report "missing" and misclassify a metadata modify as
                // a remove → a spurious tree scan. They never denote a
                // working-tree structural change, so exclude them.
                !p.starts_with(".git/") && p.as_str() != ".git" && !root_canonical.join(p).exists()
            });

        if self.has_remove || has_missing_path {
            "remove".to_string()
        } else if self.has_create {
            "create".to_string()
        } else {
            "modify".to_string()
        }
    }
}

fn normalize_slash_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn is_git_metadata_rel_path(path: &str) -> bool {
    path == ".git" || path.starts_with(".git/")
}

fn is_gitignore_rel_path(path: &str) -> bool {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy() == ".gitignore")
        .unwrap_or(false)
}

fn canonicalize_watch_root(root: &Path) -> Result<(PathBuf, String), AppCommandError> {
    let canonical = std::fs::canonicalize(root).map_err(|e| {
        AppCommandError::not_found("Unable to resolve workspace root").with_detail(e.to_string())
    })?;
    let key = normalize_slash_path(&canonical);
    Ok((canonical, key))
}

fn is_berth_edit_temp_path(path: &Path) -> bool {
    path.file_name()
        .map(|name| {
            let name = name.to_string_lossy();
            name.starts_with(".berth-edit-") && name.ends_with(".tmp")
        })
        .unwrap_or(false)
}

async fn should_refresh_git_status_for_paths(root_display: &str, changed_paths: &[String]) -> bool {
    if changed_paths.is_empty() {
        return true;
    }

    // `.gitignore` 或 `.git/*` 变了，忽略规则本身可能变了：直接刷新。
    if changed_paths
        .iter()
        .any(|path| is_git_metadata_rel_path(path) || is_gitignore_rel_path(path))
    {
        return true;
    }

    // 全是被忽略的路径时 `git status` 不会变，跳过刷新。
    let root = PathBuf::from(root_display);
    let paths = changed_paths.to_vec();
    crate::rt::spawn_blocking(move || {
        workspace_files::gitignored(&root, &paths)
            .into_iter()
            .any(|ignored| !ignored)
    })
    .await
    // 判断失败时宁可多刷新一次。
    .unwrap_or(true)
}

fn is_allowed_git_watch_path(relative: &Path) -> bool {
    let mut components = relative.components();

    let Some(Component::Normal(first)) = components.next() else {
        return false;
    };
    if first.to_string_lossy() != ".git" {
        return false;
    }

    let Some(Component::Normal(second)) = components.next() else {
        return true;
    };

    let second_name = second.to_string_lossy();
    match second_name.as_ref() {
        "HEAD" | "index" | "packed-refs" | "FETCH_HEAD" | "ORIG_HEAD" | "MERGE_HEAD"
        | "CHERRY_PICK_HEAD" | "REVERT_HEAD" => true,
        "refs" => {
            let Some(Component::Normal(scope)) = components.next() else {
                return true;
            };
            matches!(
                scope.to_string_lossy().as_ref(),
                "heads" | "remotes" | "stash"
            )
        }
        "rebase-merge" | "rebase-apply" => true,
        _ => false,
    }
}

fn is_ignored_watch_path(path: &Path, root: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };

    if is_berth_edit_temp_path(relative) {
        return true;
    }
    if relative
        .file_name()
        .is_some_and(|name| workspace_files::is_ignored_workspace_file_name(&name.to_string_lossy()))
    {
        return true;
    }

    let mut components = relative.components();
    if let Some(Component::Normal(first)) = components.next() {
        if first.to_string_lossy() == ".git" {
            return !is_allowed_git_watch_path(relative);
        }
    }

    relative.components().any(|component| {
        let Component::Normal(name) = component else {
            return false;
        };
        let component_name = name.to_string_lossy();
        WORKSPACE_IGNORED_DIRS
            .iter()
            .any(|ignored| *ignored == component_name.as_ref())
    })
}

/// 判断一个目录是否不应注册到工作区 watcher。
fn should_skip_workspace_watch_directory(path: &Path, root: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return true;
    };
    if relative.as_os_str().is_empty() {
        return false;
    }

    let mut components = relative.components();
    if let Some(Component::Normal(first)) = components.next() {
        // `.git` 不能整棵递归监听；只保留会影响工作区状态的元数据子树。
        if first.to_string_lossy() == ".git" {
            return !is_allowed_git_watch_path(relative);
        }
    }

    relative.components().any(|component| {
        let Component::Normal(name) = component else {
            return false;
        };
        let component_name = name.to_string_lossy();
        WORKSPACE_IGNORED_DIRS
            .iter()
            .any(|ignored| *ignored == component_name.as_ref())
    })
}

fn is_real_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_dir())
        .unwrap_or(false)
}

/// FSEvents（macOS）与 ReadDirectoryChangesW（Windows）由内核递归：每个根只登记一次，没有逐目录
/// 登记的开销，也没有「新目录登记前子目录已建好」的竞态。inotify（Linux）只能逐目录登记。
const NATIVE_RECURSIVE: bool = cfg!(any(target_os = "macos", target_os = "windows"));
/// inotify 每个根最多登记这么多目录：给其他项目与其他程序留出配额（默认每用户 65536）。
/// ponytail: 超出后其余目录（先是嵌套仓库里较深的）收不到事件，只能等整树刷新；名额占满后新建的
/// 目录也登记不上。真遇到再腾出嵌套仓库占的名额。
const MAX_WATCH_DIRS_PER_ROOT: usize = 16_384;

/// `start`（含）以下要监听的目录，任意深度，跳过 `node_modules` / `target` / `.git` 对象库等：
/// 监听范围与文件树显示几层无关。由浅到深，最多 `limit` 个，够数就停：登记不下的不必遍历
/// （家目录有十几万个目录），名额也先给浅层目录。里面自带 `.git` 的目录（子模块、克隆来的第三方
/// 仓库）等项目自己的登记完再往下走，免得它们的运行记录之类把名额占满。`entries` 给出时顺带收集 `start` 以下的
/// 全部条目（不含 `start`），最多比批次上限多一条（再多批次本就溢出成整树刷新）。不跟随软链接。
fn walk_watch_directories(
    root: &Path,
    start: &Path,
    limit: usize,
    mut entries: Option<&mut Vec<PathBuf>>,
) -> Vec<PathBuf> {
    let mut directories = vec![start.to_path_buf()];
    // 嵌套仓库本身照常登记，它的下级先记在这里；`None` 表示已轮到它们，不再分先后。
    let mut nested = Some(Vec::new());
    let mut next = 0;
    while next < directories.len() {
        let children = std::fs::read_dir(&directories[next])
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect::<Vec<_>>();
        let is_nested_repo =
            next > 0 && children.iter().any(|entry| entry.file_name() == ".git");
        next += 1;
        for entry in children {
            let path = entry.path();
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if is_dir && should_skip_workspace_watch_directory(&path, root) {
                continue;
            }
            if let Some(found) = entries.as_deref_mut() {
                if found.len() <= WATCH_MAX_CHANGED_PATHS {
                    found.push(path.clone());
                }
            }
            if is_dir {
                if let Some(nested) = nested.as_mut().filter(|_| is_nested_repo) {
                    nested.push(path);
                    continue;
                }
                if directories.len() >= limit {
                    return directories;
                }
                directories.push(path);
            }
        }
        if next == directories.len() {
            directories.extend(nested.take().unwrap_or_default());
            directories.truncate(limit);
        }
    }
    directories
}

/// 遍历时多取一个，用来分辨「刚好等于上限」与「还有登记不下的」。
const WATCH_WALK_LIMIT: usize = MAX_WATCH_DIRS_PER_ROOT + 1;

/// 登记一个根的工作树监听：内核递归的平台登记一次根目录，inotify 逐个登记全部目录。
fn register_workspace_tree_watches(
    handle: &SharedWorkspaceWatchHandle,
    root: &Path,
) -> Result<(), notify::Error> {
    if NATIVE_RECURSIVE {
        register_workspace_watch_path(handle, root, root, RecursiveMode::Recursive)?;
        return Ok(());
    }
    let directories = walk_watch_directories(root, root, WATCH_WALK_LIMIT, None);
    register_workspace_watch_paths(handle, root, &directories)?;
    Ok(())
}

fn canonical_workspace_watch_directory(root: &Path, path: &Path) -> Option<PathBuf> {
    if !is_real_directory(path) {
        return None;
    }
    let canonical = std::fs::canonicalize(path).ok()?;
    if !canonical.starts_with(root) || should_skip_workspace_watch_directory(&canonical, root) {
        return None;
    }
    Some(canonical)
}

fn register_workspace_watch_path(
    handle: &SharedWorkspaceWatchHandle,
    root: &Path,
    path: &Path,
    mode: RecursiveMode,
) -> Result<bool, notify::Error> {
    let Some(path) = canonical_workspace_watch_directory(root, path) else {
        return Ok(false);
    };

    let mut guard = handle
        .lock()
        .map_err(|_| notify::Error::generic("Workspace watcher lock is poisoned"))?;
    if guard.held_paths.contains_key(&path) {
        return Ok(false);
    }
    if mode == RecursiveMode::NonRecursive && guard.held_paths.len() >= MAX_WATCH_DIRS_PER_ROOT {
        return Err(watch_limit_error());
    }

    // 锁序：handle Mutex → pool.control（单向，见 WatchPool 的锁纪律）。
    guard.pool.acquire(&path, mode)?;
    guard.held_paths.insert(path, mode);
    Ok(true)
}

/// 逐个登记目录。第一个失败上抛（根目录都登记不上，这条流只能降级）；之后某个目录自身登记不上
/// （没有读权限、刚被删）只跳过它；配额满才停下并记一条，已登记的照常工作。
fn register_workspace_watch_paths(
    handle: &SharedWorkspaceWatchHandle,
    root: &Path,
    paths: &[PathBuf],
) -> Result<usize, notify::Error> {
    let mut registered = 0;
    // 遍历已截断：即使中途跳过了几个、没撞上登记上限，也要告警
    let mut incomplete = (paths.len() > MAX_WATCH_DIRS_PER_ROOT).then(watch_limit_error);
    for (index, path) in paths.iter().enumerate() {
        match register_workspace_watch_path(handle, root, path, RecursiveMode::NonRecursive) {
            Ok(true) => registered += 1,
            Ok(false) => {}
            Err(error) if index == 0 => return Err(error),
            Err(error)
                if matches!(
                    error.kind,
                    notify::ErrorKind::Io(_) | notify::ErrorKind::PathNotFound
                ) =>
            {
                tracing::debug!("[workspace-state-watch] 跳过 {}：{error}", path.display());
            }
            Err(error) => {
                incomplete = Some(error);
                break;
            }
        }
    }
    if let Some(error) = incomplete {
        let held = handle.lock().ok().and_then(|mut guard| guard.first_incomplete());
        if let Some(held) = held {
            tracing::warn!(
                "[workspace-state-watch] {} 共监听 {held} 个目录后不再增加，其余收不到变更：{error}（只记一次）",
                root.display()
            );
        }
    }
    Ok(registered)
}

fn watch_limit_error() -> notify::Error {
    notify::Error::generic("workspace watch directory limit reached")
}

/// 注册 Git 状态所需的少量元数据，不递归监听 `.git/objects` 或 reflog。
fn register_normal_git_watch_paths(
    handle: &SharedWorkspaceWatchHandle,
    root: &Path,
) -> Result<(), notify::Error> {
    // 内核递归的平台：根目录的监听已覆盖 `.git`，不要的部分在分发时丢掉
    if NATIVE_RECURSIVE {
        return Ok(());
    }
    let dot_git = root.join(".git");
    if !is_real_directory(&dot_git) {
        return Ok(());
    }

    let _ = register_workspace_watch_path(handle, root, &dot_git, RecursiveMode::NonRecursive)?;
    for relative in ["refs", "rebase-merge", "rebase-apply"] {
        let path = dot_git.join(relative);
        let _ = register_workspace_watch_path(handle, root, &path, RecursiveMode::Recursive)?;
    }
    Ok(())
}

fn register_external_git_watch_dir(
    handle: &SharedWorkspaceWatchHandle,
    path: &Path,
) -> Result<(), notify::Error> {
    // 统一 canonical 形态再入池去重；目录已消失（canonicalize 失败）时
    // 静默跳过——比把不存在的路径交给 inotify 报错更合理。
    let Ok(path) = std::fs::canonicalize(path) else {
        return Ok(());
    };
    let mut guard = handle
        .lock()
        .map_err(|_| notify::Error::generic("Workspace watcher lock is poisoned"))?;
    if guard.held_paths.contains_key(&path) {
        return Ok(());
    }
    guard.pool.acquire(&path, RecursiveMode::Recursive)?;
    guard.held_paths.insert(path, RecursiveMode::Recursive);
    Ok(())
}

/// 注销本 stream 对 `path` 子树的持有：账本中等于或前缀匹配的条目逐个
/// release。全局引用计数归零才真正 unwatch——嵌套 root 场景下 A stream 的
/// 删除事件不会物理拆掉 B stream 仍引用的 watch。
fn unregister_workspace_watch_subtree(handle: &SharedWorkspaceWatchHandle, path: &Path) {
    let Ok(mut guard) = handle.lock() else {
        return;
    };

    let held = guard
        .held_paths
        .keys()
        .filter(|candidate| *candidate == path || candidate.starts_with(path))
        .cloned()
        .collect::<Vec<_>>();

    for candidate in held {
        guard.pool.release(&candidate);
        guard.held_paths.remove(&candidate);
    }
}

/// 目录删除或移出时释放旧注册；inotify 下目录创建或移入时把它整棵子树登记上，返回子树里已有
/// 条目的补发事件——`mkdir -p`、解压、checkout 在新目录登记前就建好了子目录、写进了文件，
/// 这些变动 inotify 不会再报。内核递归的平台不用登记，也没有这个竞态。
fn update_workspace_watch_tree_for_event(
    handle: &SharedWorkspaceWatchHandle,
    root: &Path,
    dropped_events: &AtomicBool,
    event: &notify::Event,
) -> Option<notify::Event> {
    let should_update_directories = matches!(
        event.kind,
        EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_))
    );
    let should_remove_directories = matches!(
        event.kind,
        EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
    );

    if should_remove_directories {
        for path in &event.paths {
            if path.starts_with(root) {
                unregister_workspace_watch_subtree(handle, path);
            }
        }
    }

    let mut discovered = Vec::new();
    if should_update_directories && !NATIVE_RECURSIVE {
        for path in &event.paths {
            if !path.starts_with(root)
                || !is_real_directory(path)
                || should_skip_workspace_watch_directory(path, root)
            {
                continue;
            }
            let directories =
                walk_watch_directories(root, path, WATCH_WALK_LIMIT, Some(&mut discovered));
            if let Err(error) = register_workspace_watch_paths(handle, root, &directories) {
                tracing::info!(
                    "[workspace-state-watch] directory watch extension failed for {} ({}): {}",
                    root.display(),
                    path.display(),
                    error
                );
                // 新目录没有监听时，下一批事件必须触发保守的全量刷新。
                dropped_events.store(true, Ordering::Release);
            }
        }
    }
    (!discovered.is_empty()).then(|| {
        discovered.into_iter().fold(
            notify::Event::new(EventKind::Create(notify::event::CreateKind::Any)),
            notify::Event::add_path,
        )
    })
}

/// A directory outside the working tree that holds git metadata for a linked
/// worktree, paired with the logical `.git`-relative prefix its contents map
/// onto. An event under `path` becomes `<logical_base>/<rel>` and then flows
/// through [`is_allowed_git_watch_path`] exactly like a normal repo's in-tree
/// `.git`, so the same subset of metadata files drives a git-status refresh.
#[derive(Clone, Debug, PartialEq, Eq)]
struct GitWatchDir {
    path: PathBuf,
    logical_base: &'static str,
}

/// Resolve a raw watched path to the root-relative form recorded in a batch, or
/// `None` when the path should be dropped.
///
/// - Paths under the working directory map to their real relative path, minus
///   ignored dirs and disallowed `.git` entries (unchanged behavior).
/// - Paths under one of a linked worktree's external git-metadata dirs
///   (`git_watch_dirs`, which live OUTSIDE the working directory — see
///   [`resolve_worktree_git_watch_dirs`]) map to a synthetic
///   `<logical_base>/<rel>` and are kept only when [`is_allowed_git_watch_path`]
///   accepts them. This routes a worktree's external `index`/`HEAD`/`ORIG_HEAD`
///   (private dir) and branch-ref moves (shared `refs`) through the exact same
///   metadata filter and git-status refresh path as a normal repo's in-tree
///   `.git`, so stage/commit/checkout/reset/ref-move all refresh status just
///   like they do in a plain checkout.
/// - Anything else (not under any watched root) is dropped.
fn classify_watch_path(
    path: &Path,
    root_canonical: &Path,
    git_watch_dirs: &[GitWatchDir],
) -> Option<String> {
    if let Ok(relative) = path.strip_prefix(root_canonical) {
        if is_ignored_watch_path(path, root_canonical) {
            return None;
        }
        let normalized = normalize_slash_path(relative);
        if normalized.is_empty() {
            return None;
        }
        return Some(normalized);
    }

    // Watched dirs are disjoint, so at most one strips; that match settles the
    // classification (an allowed metadata file → synthetic path, otherwise drop).
    for dir in git_watch_dirs {
        let Ok(relative) = path.strip_prefix(&dir.path) else {
            continue;
        };
        let normalized = normalize_slash_path(relative);
        if normalized.is_empty() {
            return None;
        }
        let synthetic = format!("{}/{normalized}", dir.logical_base);
        if !is_allowed_git_watch_path(Path::new(&synthetic)) {
            return None;
        }
        return Some(synthetic);
    }
    None
}

/// External git-metadata dirs to watch for a linked worktree so its git status
/// refreshes on stage/commit/checkout/reset/ref-move — none of which touch the
/// working directory's explicitly registered watch paths cover.
///
/// A linked worktree keeps its mutable per-checkout metadata (`index`, `HEAD`,
/// `ORIG_HEAD`) in a PRIVATE dir at `<main>/.git/worktrees/<name>`, and its
/// branch refs in the SHARED `<main>/.git/refs` (a bare `update-ref` /
/// `reset --soft` moves the current branch there without touching the private
/// dir). Both are bounded — neither contains `objects/` — so recursively
/// watching them is cheap and safe across platforms.
///
/// Returns empty for a normal repo (`.git` is inside the working tree and its
/// allowed metadata subtrees are registered separately), when `.git` is
/// absent/unreadable, and for submodules / other gitlinks: their `.git` file
/// points at a FULL repository containing `objects/`, which is costly to
/// recursively watch and out of scope here. The linked-worktree signature is
/// the `commondir` file git writes into the private dir; a submodule's git dir
/// has none. Returned paths are canonicalized to match the symlink-resolved
/// paths `notify` reports, so `strip_prefix` in [`classify_watch_path`] lines
/// up.
fn resolve_worktree_git_watch_dirs(root_canonical: &Path) -> Vec<GitWatchDir> {
    let dot_git = root_canonical.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&dot_git) else {
        return Vec::new();
    };
    // 普通仓库的 `.git` 在工作树内部，由剪枝后的 workspace 注册逻辑处理，
    // 不需要额外的外部 Git 根目录。
    if !meta.file_type().is_file() {
        return Vec::new();
    }

    // Linked worktrees (and submodules) store `.git` as a text file
    // `gitdir: <path>` pointing at the real metadata directory.
    let Ok(contents) = std::fs::read_to_string(&dot_git) else {
        return Vec::new();
    };
    let Some(raw) = contents
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let private = PathBuf::from(raw);
    let private = if private.is_absolute() {
        private
    } else {
        root_canonical.join(private)
    };
    let Ok(private) = std::fs::canonicalize(&private) else {
        return Vec::new();
    };
    // A git dir nested inside the working tree is already watched by the root.
    if private.starts_with(root_canonical) {
        return Vec::new();
    }

    // `commondir` is git's linked-worktree signature; its absence means a
    // submodule / plain gitlink (a full repo with `objects/`) — out of scope.
    let Ok(commondir_raw) = std::fs::read_to_string(private.join("commondir")) else {
        return Vec::new();
    };
    let commondir_raw = commondir_raw.trim();
    if commondir_raw.is_empty() {
        return Vec::new();
    }

    let mut dirs = vec![GitWatchDir {
        path: private.clone(),
        logical_base: ".git",
    }];

    // Shared refs move on commit/reset/update-ref without touching the private
    // dir; watch `<common>/refs` (bounded — no `objects/`) so those refresh too.
    let common = PathBuf::from(commondir_raw);
    let common = if common.is_absolute() {
        common
    } else {
        private.join(common)
    };
    if let Ok(common_refs) = std::fs::canonicalize(common.join("refs")) {
        // Skip if it somehow lands inside an already-watched root.
        if !common_refs.starts_with(root_canonical) && !common_refs.starts_with(&private) {
            dirs.push(GitWatchDir {
                path: common_refs,
                logical_base: ".git/refs",
            });
        }
    }

    dirs
}

fn should_emit_watch_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
    )
}

fn normalize_git_status_path(path: &str) -> String {
    let normalized = path.trim().replace('\\', "/");
    if let Some(index) = normalized.rfind(" -> ") {
        return normalized[index + 4..]
            .trim()
            .trim_end_matches('/')
            .to_string();
    }
    normalized.trim_end_matches('/').to_string()
}

fn normalize_numstat_path(path: &str) -> String {
    let trimmed = path.trim().replace('\\', "/");

    if let (Some(open), Some(close)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if open < close {
            let prefix = &trimmed[..open];
            let suffix = &trimmed[close + 1..];
            let inner = &trimmed[open + 1..close];
            if let Some(idx) = inner.find(" => ") {
                let right = &inner[idx + 4..];
                return format!("{prefix}{right}{suffix}");
            }
        }
    }

    if let Some(index) = trimmed.rfind(" => ") {
        return trimmed[index + 4..].to_string();
    }

    trimmed
}

fn parse_numstat_value(raw: &str) -> i32 {
    raw.trim().parse::<i32>().unwrap_or(0)
}

async fn git_numstat_map(path: &str) -> HashMap<String, (i32, i32)> {
    async fn run_numstat(path: &str, args: &[&str]) -> Option<HashMap<String, (i32, i32)>> {
        let output = crate::platform::process::tokio_command("git")
            .arg("--no-optional-locks")
            .args(args)
            .current_dir(path)
            .timed_output()
            .await
            .ok()?;

        if !output.status.success() {
            return None;
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut map = HashMap::new();
        for line in stdout.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let mut parts = line.splitn(3, '\t');
            let Some(add_raw) = parts.next() else {
                continue;
            };
            let Some(del_raw) = parts.next() else {
                continue;
            };
            let Some(path_raw) = parts.next() else {
                continue;
            };
            let parsed_path = normalize_numstat_path(path_raw);
            if parsed_path.is_empty() {
                continue;
            }
            map.insert(
                parsed_path,
                (parse_numstat_value(add_raw), parse_numstat_value(del_raw)),
            );
        }

        Some(map)
    }

    if let Some(map) = run_numstat(path, &["diff", "--numstat", "HEAD"]).await {
        return map;
    }

    run_numstat(path, &["diff", "--numstat", "--cached"])
        .await
        .unwrap_or_default()
}

async fn collect_git_snapshot(path: &str) -> Result<Vec<WorkspaceGitEntry>, AppCommandError> {
    // status + numstat don't depend on each other; run concurrently to cut
    // per-flush latency roughly in half on large repos.
    let (status_entries, stats) = tokio::join!(
        git::git_status(path.to_string(), Some(true)),
        git_numstat_map(path),
    );
    let status_entries = status_entries?;

    let mut result = status_entries
        .into_iter()
        .filter_map(|entry| {
            let normalized_path = normalize_git_status_path(&entry.file);
            if normalized_path.is_empty() {
                return None;
            }
            let (additions, deletions) = stats.get(&normalized_path).cloned().unwrap_or((0, 0));
            Some(WorkspaceGitEntry {
                path: normalized_path,
                status: entry.status,
                additions,
                deletions,
            })
        })
        .collect::<Vec<_>>();

    result.sort_by(|a, b| {
        a.path
            .to_lowercase()
            .cmp(&b.path.to_lowercase())
            .then(a.path.cmp(&b.path))
    });

    Ok(result)
}

async fn flush_watch_batch(
    state: &Arc<Mutex<WorkspaceStateCore>>,
    emitter: &EventEmitter,
    root_display: &str,
    root_canonical: &Path,
    full_subscribers: &AtomicUsize,
    batch: &WatchEventBatch,
) {
    if batch.is_empty() {
        return;
    }

    let event_kind_hint = batch.kind(root_canonical);
    let changed_paths = if batch.overflowed {
        Vec::new()
    } else {
        let mut paths = batch.changed_paths.iter().cloned().collect::<Vec<_>>();
        paths.sort();
        paths
    };

    // Paths-only lite mode: with no tree/git subscriber on this root, the
    // batch costs nothing beyond the (already-debounced) FS events — no
    // tree walk, no `git status`, no check-ignore subprocess. Subscribers
    // that only track open file tabs still receive the `changed_paths`
    // meta envelope below. Read per batch so a full subscriber joining
    // mid-stream upgrades the very next batch.
    let wants_tree_git = full_subscribers.load(Ordering::Acquire) > 0;

    let should_refresh_tree = wants_tree_git && (batch.overflowed || event_kind_hint != "modify");
    let is_git = wants_tree_git && is_git_repo(root_canonical);
    let should_refresh_git = is_git
        && (batch.overflowed
            || should_refresh_git_status_for_paths(root_display, &changed_paths).await);

    let mut payload = Vec::new();
    let mut refreshed_tree: Option<Vec<FileTreeNode>> = None;
    let mut refreshed_git: Option<Vec<WorkspaceGitEntry>> = None;

    // Refresh failures are logged and silently skipped. Emitting a
    // `resync_hint` on every failure creates a feedback loop when the
    // failure is persistent (e.g. tree enum hits a permission-denied
    // subdir, git is unreachable), because the frontend would re-fetch
    // the same stored resync_hint event on every watch tick.
    if should_refresh_tree {
        match workspace_files::get_file_tree(
            root_display.to_string(),
            Some(WORKSPACE_TREE_MAX_DEPTH),
        )
        .await
        {
            Ok(tree) => refreshed_tree = Some(tree),
            Err(err) => tracing::error!(
                "[workspace-state-watch] tree refresh failed for {}: {}",
                root_display,
                err
            ),
        }
    }

    if should_refresh_git {
        match collect_git_snapshot(root_display).await {
            Ok(git_snapshot) => refreshed_git = Some(git_snapshot),
            Err(err) => tracing::error!(
                "[workspace-state-watch] git refresh failed for {}: {}",
                root_display,
                err
            ),
        }
    }

    // 仅在防抖批次完成、准备发事件前用 symlink_metadata 确认哪些路径确实已从磁盘消失；
    // 原子覆盖写（先删/改名再落新文件）在此时目标已存在，不会被误判进 removed_paths。
    let removed_paths: Vec<String> = if batch.overflowed {
        Vec::new()
    } else {
        changed_paths
            .iter()
            .filter(|path| {
                !is_git_metadata_rel_path(path)
                    && std::fs::symlink_metadata(root_canonical.join(path))
                        .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
            })
            .cloned()
            .collect()
    };

    let event = {
        let mut guard = match state.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };

        // Keep the cached git-presence flag in sync with the filesystem.
        // When it flips, the snapshot response carries the new value, and the
        // emitted event carries `requires_resync=true` so the frontend re-fetches
        // to align its isGitRepo view. Skipped entirely in paths-only mode:
        // `is_git` was not computed there, and no subscriber consumes the flag.
        let git_presence_changed = wants_tree_git && guard.is_git_repo != is_git;
        if git_presence_changed {
            guard.is_git_repo = is_git;
        }

        // 溢出批次无法枚举变化、resync 事件不进快照：两种都发整份。
        let full = batch.overflowed || git_presence_changed;
        if let Some(tree) = refreshed_tree {
            if tree != guard.tree_snapshot {
                payload.push(WorkspaceDelta::tree(&guard.tree_snapshot, tree, full));
            }
        }
        if let Some(git_snapshot) = refreshed_git {
            if git_snapshot != guard.git_snapshot {
                payload.push(WorkspaceDelta::git(&guard.git_snapshot, git_snapshot, full));
            }
        } else if wants_tree_git && !is_git && !guard.git_snapshot.is_empty() {
            // .git vanished (or was never there) and we still hold stale git
            // data — emit an empty GitReplace so the UI stops showing tracked
            // files that no longer exist from git's perspective.
            payload.push(WorkspaceDelta::GitReplace {
                entries: Vec::new(),
            });
        }

        // Presence flip with no data delta (e.g. `git init` in a clean folder)
        // still needs to wake the frontend, otherwise the snapshot flag never
        // propagates until an unrelated change happens.
        if git_presence_changed && payload.is_empty() {
            payload.push(WorkspaceDelta::Meta {
                reason: format!("is_git_repo_changed:{is_git}"),
            });
        }

        // Surface FS activity that doesn't otherwise change tree/git snapshots
        // (e.g. files added/removed in a directory beyond WORKSPACE_TREE_MAX_DEPTH,
        // gitignored / non-git-repo changes, or ANY activity in paths-only
        // mode). The envelope's `changed_paths` lets the frontend invalidate
        // lazy-loaded overrides and reconcile open file tabs. An overflowed
        // batch must also get through with EMPTY changed_paths — consumers
        // treat that as "cannot enumerate, sweep everything".
        if payload.is_empty() && (!changed_paths.is_empty() || batch.overflowed) {
            payload.push(WorkspaceDelta::Meta {
                reason: "fs_events".to_string(),
            });
        }

        if payload.is_empty() {
            return;
        }

        let kind = envelope_kind(&payload);
        guard.append_event_with_removed(
            kind,
            payload,
            git_presence_changed,
            changed_paths,
            removed_paths,
        )
    };

    emit_event(emitter, "folder://workspace-state-event", event);
}

#[allow(clippy::too_many_arguments)]
async fn run_workspace_watch_event_loop(
    mut event_rx: mpsc::Receiver<notify::Event>,
    dropped_events: Arc<AtomicBool>,
    watcher: SharedWorkspaceWatchHandle,
    state: Arc<Mutex<WorkspaceStateCore>>,
    emitter: EventEmitter,
    root_display: String,
    root_canonical: PathBuf,
    git_watch_dirs: Vec<GitWatchDir>,
    full_subscribers: Arc<AtomicUsize>,
) {
    let git_watch_dirs = git_watch_dirs.as_slice();
    let debounce = Duration::from_millis(WATCH_DEBOUNCE_MS);
    let max_batch_window = Duration::from_millis(WATCH_MAX_BATCH_WINDOW_MS);
    let mut batch = WatchEventBatch::default();
    let mut batch_started_at: Option<Instant> = None;

    loop {
        if dropped_events.swap(false, Ordering::AcqRel) {
            batch.overflowed = true;
            if batch_started_at.is_none() {
                batch_started_at = Some(Instant::now());
            }
        }

        if batch.is_empty() {
            match event_rx.recv().await {
                Some(event) => {
                    let discovered = update_workspace_watch_tree_for_event(
                        &watcher,
                        &root_canonical,
                        &dropped_events,
                        &event,
                    );
                    batch.ingest_event(&root_canonical, git_watch_dirs, event);
                    if let Some(discovered) = discovered {
                        batch.ingest_event(&root_canonical, git_watch_dirs, discovered);
                    }
                    if !batch.is_empty() {
                        batch_started_at = Some(Instant::now());
                    }
                }
                None => break,
            }
        } else {
            match tokio::time::timeout(debounce, event_rx.recv()).await {
                Ok(Some(event)) => {
                    let discovered = update_workspace_watch_tree_for_event(
                        &watcher,
                        &root_canonical,
                        &dropped_events,
                        &event,
                    );
                    batch.ingest_event(&root_canonical, git_watch_dirs, event);
                    if let Some(discovered) = discovered {
                        batch.ingest_event(&root_canonical, git_watch_dirs, discovered);
                    }
                }
                Ok(None) => {
                    flush_watch_batch(
                        &state,
                        &emitter,
                        &root_display,
                        &root_canonical,
                        &full_subscribers,
                        &batch,
                    )
                    .await;
                    break;
                }
                Err(_) => {
                    flush_watch_batch(
                        &state,
                        &emitter,
                        &root_display,
                        &root_canonical,
                        &full_subscribers,
                        &batch,
                    )
                    .await;
                    batch.clear();
                    batch_started_at = None;
                    continue;
                }
            }
        }

        while let Ok(next_event) = event_rx.try_recv() {
            let discovered = update_workspace_watch_tree_for_event(
                &watcher,
                &root_canonical,
                &dropped_events,
                &next_event,
            );
            batch.ingest_event(&root_canonical, git_watch_dirs, next_event);
            if let Some(discovered) = discovered {
                batch.ingest_event(&root_canonical, git_watch_dirs, discovered);
            }
        }

        if dropped_events.swap(false, Ordering::AcqRel) {
            batch.overflowed = true;
            if batch_started_at.is_none() {
                batch_started_at = Some(Instant::now());
            }
        }

        let should_flush = batch_started_at
            .map(|started| started.elapsed() >= max_batch_window)
            .unwrap_or(false);

        if should_flush {
            flush_watch_batch(
                &state,
                &emitter,
                &root_display,
                &root_canonical,
                &full_subscribers,
                &batch,
            )
            .await;
            batch.clear();
            batch_started_at = None;
        }
    }

    if !batch.is_empty() {
        flush_watch_batch(
            &state,
            &emitter,
            &root_display,
            &root_canonical,
            &full_subscribers,
            &batch,
        )
        .await;
    }
}

// Refresh the tree/git snapshots of an already-running stream and broadcast
// the resulting deltas. Used when the first full (tree/git) subscriber joins
// a stream that was seeded paths-only: its cached snapshots are empty/stale
// because every batch so far skipped scanning.
async fn refresh_tree_git_snapshots(
    state: &Arc<Mutex<WorkspaceStateCore>>,
    emitter: &EventEmitter,
    root_display: &str,
    root_canonical: &Path,
    watcher: Option<SharedWorkspaceWatchHandle>,
) {
    let is_git = is_git_repo(root_canonical);
    let tree_fut = workspace_files::get_file_tree(
        root_display.to_string(),
        Some(WORKSPACE_TREE_MAX_DEPTH),
    );
    let git_fut = async {
        if is_git {
            collect_git_snapshot(root_display).await.ok()
        } else {
            Some(Vec::new())
        }
    };
    let (tree_result, refreshed_git) = tokio::join!(tree_fut, git_fut);
    let refreshed_tree = match tree_result {
        Ok(tree) => Some(tree),
        Err(err) => {
            tracing::error!(
                "[workspace-state-watch] upgrade tree refresh failed for {}: {}",
                root_display,
                err
            );
            None
        }
    };
    // 工作树目录起流时已全部登记；这里只补 Git 元数据（起流时可能还不是仓库）。
    if let Some(watcher) = watcher {
        let root_canonical_owned = root_canonical.to_path_buf();
        let root_display_owned = root_display.to_owned();
        let _ = crate::rt::spawn_blocking(move || {
            if let Err(error) = register_normal_git_watch_paths(&watcher, &root_canonical_owned) {
                tracing::info!(
                    "[workspace-state-watch] upgrade Git metadata watches failed for {}: {}",
                    root_display_owned,
                    error
                );
            }
            if is_git {
                for dir in resolve_worktree_git_watch_dirs(&root_canonical_owned) {
                    if let Err(error) = register_external_git_watch_dir(&watcher, &dir.path) {
                        tracing::info!(
                            "[workspace-state-watch] upgrade worktree Git watch failed for {} ({}): {}",
                            root_display_owned,
                            dir.path.display(),
                            error
                        );
                    }
                }
            }
        })
        .await;
    }

    let event = {
        let mut guard = match state.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };

        let mut payload = Vec::new();
        if guard.is_git_repo != is_git {
            guard.is_git_repo = is_git;
        }
        if let Some(tree) = refreshed_tree {
            if tree != guard.tree_snapshot {
                payload.push(WorkspaceDelta::TreeReplace { nodes: tree });
            }
        }
        if let Some(git_snapshot) = refreshed_git {
            if git_snapshot != guard.git_snapshot {
                payload.push(WorkspaceDelta::GitReplace {
                    entries: git_snapshot,
                });
            }
        }
        if payload.is_empty() {
            return;
        }
        let kind = envelope_kind(&payload);
        guard.append_event(kind, payload, false, Vec::new())
    };

    emit_event(emitter, "folder://workspace-state-event", event);
}

/// 按客户端携带的 `tree_hash` / `git_hash` 做冷启动摘要握手：
/// 若远端快照摘要与客户端一致，省略整树 / Git 列表正文，仅返回标记与最新 `seq`。
pub(crate) fn apply_cold_start_digest_handshake(
    snapshot: &mut WorkspaceSnapshotResponse,
    wants_tree_git: bool,
    known_tree_hash: Option<&str>,
    known_git_hash: Option<&str>,
) {
    if !wants_tree_git || !snapshot.full {
        return;
    }
    if known_tree_hash.is_some_and(|h| snapshot.tree_hash.as_deref() == Some(h)) {
        snapshot.tree_snapshot = None;
        snapshot.tree_unchanged = true;
    }
    if known_git_hash.is_some_and(|h| snapshot.git_hash.as_deref() == Some(h)) {
        snapshot.git_snapshot = None;
        snapshot.git_unchanged = true;
    }
}

pub async fn start_workspace_state_stream_with_hashes_core(
    emitter: EventEmitter,
    root_path: String,
    wants_tree_git: bool,
    tree_hash: Option<String>,
    git_hash: Option<String>,
) -> Result<WorkspaceSnapshotResponse, AppCommandError> {
    let mut snapshot = start_workspace_state_stream_core(emitter, root_path, wants_tree_git).await?;
    apply_cold_start_digest_handshake(
        &mut snapshot,
        wants_tree_git,
        tree_hash.as_deref(),
        git_hash.as_deref(),
    );
    Ok(snapshot)
}

pub async fn start_workspace_state_stream_core(
    emitter: EventEmitter,
    root_path: String,
    wants_tree_git: bool,
) -> Result<WorkspaceSnapshotResponse, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }

    let (root_canonical, key) = canonicalize_watch_root(&root)?;
    let start_lock = stream_start_lock(&key);
    let _starting = start_lock.lock().await;

    // Existing stream: bump refcounts; the FIRST full subscriber on a
    // paths-seeded stream triggers a one-time tree/git snapshot refresh
    // (outside the registry lock) so its returned snapshot is fresh.
    let existing_upgrade = {
        let mut streams = WORKSPACE_STREAMS.lock().map_err(|_| {
            AppCommandError::task_execution_failed("Failed to lock workspace stream registry")
        })?;
        if let Some(entry) = streams.get_mut(&key) {
            entry.ref_count += 1;
            let became_full =
                wants_tree_git && entry.full_subscribers.fetch_add(1, Ordering::AcqRel) == 0;
            if !became_full {
                let snapshot = entry.state.lock().map_err(|_| {
                    AppCommandError::task_execution_failed(
                        "Failed to lock workspace state snapshot",
                    )
                })?;
                return Ok(snapshot.snapshot(None));
            }
            Some((
                Arc::clone(&entry.state),
                entry.root_display.clone(),
                entry.watcher.as_ref().map(Arc::clone),
            ))
        } else {
            None
        }
    };

    if let Some((existing_state, root_display, watcher)) = existing_upgrade {
        refresh_tree_git_snapshots(
            &existing_state,
            &emitter,
            &root_display,
            &root_canonical,
            watcher,
        )
        .await;
        let snapshot = existing_state.lock().map_err(|_| {
            AppCommandError::task_execution_failed("Failed to lock workspace state snapshot")
        })?;
        return Ok(snapshot.snapshot(None));
    }

    #[cfg(test)]
    COLD_STARTS.lock().unwrap().push(root_canonical.clone());

    // Seeding scans are what make cold start expensive on big repos — a
    // paths-only stream (file-tab watching) skips them entirely and holds
    // empty tree/git snapshots until a full subscriber upgrades it.
    let initial_is_git_repo = is_git_repo(&root_canonical);
    // A linked worktree's mutable git metadata (index/HEAD in a private dir,
    // branch refs in the shared refs dir) lives OUTSIDE the working dir, so the
    // pruned working-tree watches below never see a commit / stage / checkout /
    // ref-move there. Resolve those external dirs now so we can add extra
    // watches and map their events back onto this root (see
    // `classify_watch_path`). Empty for a normal repo (its allowed `.git`
    // metadata subtrees are registered separately below).
    let git_watch_dirs = if initial_is_git_repo {
        resolve_worktree_git_watch_dirs(&root_canonical)
    } else {
        Vec::new()
    };
    let (initial_tree, initial_git) = if wants_tree_git {
        let tree_fut = async {
            workspace_files::get_file_tree(root_path.clone(), Some(WORKSPACE_TREE_MAX_DEPTH))
                .await
                .unwrap_or_default()
        };
        let git_fut = async {
            if initial_is_git_repo {
                collect_git_snapshot(&root_path).await.unwrap_or_default()
            } else {
                Vec::new()
            }
        };
        tokio::join!(tree_fut, git_fut)
    } else {
        (Vec::new(), Vec::new())
    };

    let state = Arc::new(Mutex::new(WorkspaceStateCore::new(
        root_path.clone(),
        initial_tree,
        initial_git,
        initial_is_git_repo,
    )));

    let (event_tx, event_rx) = mpsc::channel::<notify::Event>(WATCH_EVENT_CHANNEL_CAPACITY);
    let dropped_events = Arc::new(AtomicBool::new(false));
    let full_subscribers = Arc::new(AtomicUsize::new(usize::from(wants_tree_git)));

    let pool = shared_watch_pool().map_err(|detail| {
        AppCommandError::io_error("Failed to create workspace state watcher").with_detail(detail)
    })?;
    // 先注册路由再 watch：路由先生效，初始 watch 期间的事件不会漏投。
    let route_id = pool.add_route(RouteSink {
        root_canonical: root_canonical.clone(),
        extra_prefixes: git_watch_dirs.iter().map(|dir| dir.path.clone()).collect(),
        event_tx: event_tx.clone(),
        dropped_events: Arc::clone(&dropped_events),
        root_display: root_path.clone(),
    });
    let watch_handle = Arc::new(Mutex::new(WorkspaceWatchHandle {
        pool,
        route_id: Some(route_id),
        held_paths: HashMap::new(),
        incomplete_reported: false,
    }));
    let mut watcher = Some(watch_handle);
    let watch_result = {
        let active_watcher = Arc::clone(
            watcher
                .as_ref()
                .ok_or_else(|| AppCommandError::task_execution_failed("Failed to create watcher"))?,
        );
        let root_canonical_owned = root_canonical.clone();
        let git_watch_dirs_owned = git_watch_dirs.clone();
        let root_path_owned = root_path.clone();
        let dropped_events_owned = Arc::clone(&dropped_events);
        crate::rt::spawn_blocking(move || {
            register_workspace_tree_watches(&active_watcher, &root_canonical_owned)?;
            if let Err(err) =
                register_normal_git_watch_paths(&active_watcher, &root_canonical_owned)
            {
                tracing::info!(
                    "[workspace-state-watch] git metadata watch failed for {}: {}",
                    root_path_owned,
                    err
                );
                dropped_events_owned.store(true, Ordering::Release);
            }
            for dir in &git_watch_dirs_owned {
                if let Err(err) = register_external_git_watch_dir(&active_watcher, &dir.path) {
                    tracing::info!(
                        "[workspace-state-watch] worktree git-dir watch failed for {} ({}): {}",
                        root_path_owned,
                        dir.path.display(),
                        err
                    );
                    // 外部 Git 元数据未能注册时，先做一次保守刷新，避免沿用过期状态。
                    dropped_events_owned.store(true, Ordering::Release);
                }
            }
            Ok::<(), notify::Error>(())
        })
        .await
        .map_err(|err| AppCommandError::task_execution_failed(err.to_string()))?
    };

    let mut task = None;
    if let Err(err) = watch_result {
        tracing::info!(
            "[workspace-state-watch] degraded (no realtime updates) for {}: {}",
            root_path,
            err
        );
        drop(watcher.take());
        if let Ok(mut guard) = state.lock() {
            guard.degraded = true;
        }
    } else {
        // 工作树任意深度都在监听（见 `register_workspace_tree_watches`），与文件树显示几层无关。
        // linked worktree 的外部 Git 元数据目录不含 object store，继续使用
        // 递归 watch，并通过同一 handle 管理生命周期。
        let state_for_task = Arc::clone(&state);
        let emitter_for_task = emitter.clone();
        let root_display_for_task = root_path.clone();
        let root_canonical_for_task = root_canonical.clone();
        let git_watch_dirs_for_task = git_watch_dirs.clone();
        let dropped_events_for_task = Arc::clone(&dropped_events);
        let watcher_for_task = watcher
            .as_ref()
            .map(Arc::clone)
            .ok_or_else(|| AppCommandError::task_execution_failed("Failed to create watcher"))?;
        let full_subscribers_for_task = Arc::clone(&full_subscribers);
        task = Some(tokio::spawn(async move {
            run_workspace_watch_event_loop(
                event_rx,
                dropped_events_for_task,
                watcher_for_task,
                state_for_task,
                emitter_for_task,
                root_display_for_task,
                root_canonical_for_task,
                git_watch_dirs_for_task,
                full_subscribers_for_task,
            )
            .await;
        }));
    }

    let start_snapshot = state
        .lock()
        .map_err(|_| {
            AppCommandError::task_execution_failed("Failed to lock workspace state snapshot")
        })?
        .snapshot(None);
    // 起流锁保证此时没有别人登记过同一个根。
    WORKSPACE_STREAMS
        .lock()
        .map_err(|_| {
            AppCommandError::task_execution_failed("Failed to lock workspace stream registry")
        })?
        .insert(
            key,
            WorkspaceStreamEntry {
                root_canonical,
                root_display: root_path,
                watcher,
                task,
                ref_count: 1,
                full_subscribers,
                state,
            },
        );

    Ok(start_snapshot)
}

pub async fn stop_workspace_state_stream_core(
    root_path: String,
    wants_tree_git: bool,
) -> Result<(), AppCommandError> {
    let root = PathBuf::from(&root_path);
    let key = canonicalize_watch_root(&root)
        .map(|(_, key)| key)
        .unwrap_or_else(|_| normalize_slash_path(&root));

    let mut streams = WORKSPACE_STREAMS.lock().map_err(|_| {
        AppCommandError::task_execution_failed("Failed to lock workspace stream registry")
    })?;

    let target_key = if streams.contains_key(&key) {
        Some(key)
    } else {
        streams.iter().find_map(|(candidate_key, entry)| {
            if entry.root_display == root_path {
                Some(candidate_key.clone())
            } else {
                None
            }
        })
    };

    let Some(target_key) = target_key else {
        return Ok(());
    };

    if let Some(entry) = streams.get_mut(&target_key) {
        // Floor at zero: a mismatched stop (e.g. a client that crashed
        // between start and stop bookkeeping) must not underflow and wedge
        // the stream in permanent full-scan mode.
        if wants_tree_git {
            let _ =
                entry
                    .full_subscribers
                    .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                        count.checked_sub(1)
                    });
        }
        if entry.ref_count > 1 {
            entry.ref_count -= 1;
            return Ok(());
        }
    }

    let mut removed_entry = streams.remove(&target_key);
    drop(streams);

    if let Some(mut entry) = removed_entry.take() {
        // 事件循环持有同一个 handle；先终止任务，再释放最后一个 watcher 引用。
        if let Some(task) = entry.task.take() {
            task.abort();
        }
        drop(entry.watcher.take());
    }

    Ok(())
}

/// `accepts_patches`：客户端声明了协议 2。没声明的（旧版、另一台旧 Berth）回放里有补丁时
/// 改给整份，旧版前端不认识补丁。
pub async fn get_workspace_snapshot_core(
    root_path: String,
    since_seq: Option<u64>,
    accepts_patches: bool,
) -> Result<WorkspaceSnapshotResponse, AppCommandError> {
    let root = PathBuf::from(&root_path);
    let key = canonicalize_watch_root(&root)
        .map(|(_, key)| key)
        .unwrap_or_else(|_| normalize_slash_path(&root));

    let (state, root_display, root_canonical, full_subscribers) = {
        let streams = WORKSPACE_STREAMS.lock().map_err(|_| {
            AppCommandError::task_execution_failed("Failed to lock workspace stream registry")
        })?;

        let by_key = streams.get(&key).map(|entry| {
            (
                Arc::clone(&entry.state),
                entry.root_display.clone(),
                entry.root_canonical.clone(),
                Arc::clone(&entry.full_subscribers),
            )
        });
        if let Some(found) = by_key {
            found
        } else if let Some(found) = streams
            .values()
            .find(|entry| entry.root_display == root_path)
            .map(|entry| {
                (
                    Arc::clone(&entry.state),
                    entry.root_display.clone(),
                    entry.root_canonical.clone(),
                    Arc::clone(&entry.full_subscribers),
                )
            })
        {
            found
        } else {
            return Err(AppCommandError::not_found(
                "Workspace stream is not running for this root",
            ));
        }
    };

    // `start` 后会立即进行一次启动补齐；此时 stream 已经产生新快照，
    // 直接重放内存结果，避免再次扫描同一仓库。收到 resync hint 时才走下面
    // 的磁盘兜底，因为 watcher 可能丢失了事件。
    if since_seq.is_some() {
        let cached = state
            .lock()
            .map_err(|_| {
                AppCommandError::task_execution_failed("Failed to lock workspace state snapshot")
            })?
            .snapshot(since_seq);
        if !cached.full
            && cached.deltas.iter().all(|event| !event.requires_resync)
            && (accepts_patches || !replays_patch(&cached))
        {
            return Ok(cached);
        }
    }

    // The frontend calls this endpoint after every write (delete / upload /
    // create / rename) via `fetchTree`. The FS watcher debounces events, so a
    // missed event still gets corrected by this disk fallback. Paths-only
    // streams skip it entirely: nobody consumes tree/git there.
    let wants_tree_git = full_subscribers.load(Ordering::Acquire) > 0;
    let is_git = wants_tree_git && is_git_repo(&root_canonical);
    let (refreshed_tree, refreshed_git) = if wants_tree_git {
        let tree_fut =
            workspace_files::get_file_tree(root_display.clone(), Some(WORKSPACE_TREE_MAX_DEPTH));
        let git_fut = async {
            if is_git {
                collect_git_snapshot(&root_display).await.ok()
            } else {
                None
            }
        };
        let (tree_result, git_result) = tokio::join!(tree_fut, git_fut);
        (tree_result.ok(), git_result)
    } else {
        (None, None)
    };

    let guard_snapshot = {
        let mut guard = state.lock().map_err(|_| {
            AppCommandError::task_execution_failed("Failed to lock workspace state snapshot")
        })?;

        let mut payload: Vec<WorkspaceDelta> = Vec::new();
        if let Some(tree) = refreshed_tree {
            if tree != guard.tree_snapshot {
                payload.push(WorkspaceDelta::tree(&guard.tree_snapshot, tree, false));
            }
        }
        if let Some(git) = refreshed_git {
            if git != guard.git_snapshot {
                payload.push(WorkspaceDelta::git(&guard.git_snapshot, git, false));
            }
        } else if wants_tree_git && !is_git && !guard.git_snapshot.is_empty() {
            // .git vanished while we weren't watching — clear the stale entries
            // so the UI stops showing tracked files that no longer exist from
            // git's perspective.
            payload.push(WorkspaceDelta::GitReplace {
                entries: Vec::new(),
            });
        }

        let git_presence_changed = wants_tree_git && guard.is_git_repo != is_git;
        if git_presence_changed {
            guard.is_git_repo = is_git;
            if payload.is_empty() {
                payload.push(WorkspaceDelta::Meta {
                    reason: format!("is_git_repo_changed:{is_git}"),
                });
            }
        }

        if !payload.is_empty() {
            let kind = envelope_kind(&payload);
            guard.append_event(kind, payload, false, Vec::new());
        }

        let snapshot = guard.snapshot(since_seq);
        if accepts_patches || !replays_patch(&snapshot) {
            snapshot
        } else {
            guard.snapshot(None)
        }
    };

    Ok(guard_snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    // These tests assert against the state core (seq / recent events /
    // snapshots), not the transport, so the silent emitter suffices.
    fn test_emitter() -> EventEmitter {
        EventEmitter::Noop
    }

    fn batch_with_paths(paths: &[&str]) -> WatchEventBatch {
        let mut batch = WatchEventBatch::default();
        for path in paths {
            batch.changed_paths.insert((*path).to_string());
        }
        batch
    }

    #[tokio::test]
    async fn flush_watch_batch_paths_only_skips_scans_but_emits_changed_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("a.txt"), b"hello").expect("write file");
        let root_display = dir.path().to_string_lossy().to_string();

        let state = Arc::new(Mutex::new(WorkspaceStateCore::new(
            root_display.clone(),
            Vec::new(),
            Vec::new(),
            false,
        )));
        let full_subscribers = AtomicUsize::new(0);
        let batch = batch_with_paths(&["a.txt"]);

        flush_watch_batch(
            &state,
            &test_emitter(),
            &root_display,
            dir.path(),
            &full_subscribers,
            &batch,
        )
        .await;

        let guard = state.lock().expect("state lock");
        assert_eq!(guard.seq, 1, "changed_paths envelope must still be issued");
        let event = guard.recent_events.back().expect("recent event");
        assert_eq!(event.kind, "meta");
        assert_eq!(event.changed_paths, vec!["a.txt".to_string()]);
        assert!(matches!(
            event.payload.as_slice(),
            [WorkspaceDelta::Meta { .. }]
        ));
        // The load-bearing assertion: the on-disk file exists, but with no
        // full subscriber the tree walk never ran, so the snapshot stays
        // empty instead of picking it up.
        assert!(
            guard.tree_snapshot.is_empty(),
            "paths-only flush must not run the tree scan"
        );
        assert!(
            event.removed_paths.is_empty(),
            "existing file must not be reported in removed_paths"
        );
    }

    #[tokio::test]
    async fn flush_watch_batch_reports_only_actually_missing_paths_in_removed_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("kept.txt"), b"still here").expect("write kept");
        let root_display = dir.path().to_string_lossy().to_string();

        let state = Arc::new(Mutex::new(WorkspaceStateCore::new(
            root_display.clone(),
            Vec::new(),
            Vec::new(),
            false,
        )));
        let full_subscribers = AtomicUsize::new(0);
        // 模拟同一防抖批次里既有被删路径（gone.pdf），也有原子替换后仍存在的路径（kept.txt）
        let mut batch = batch_with_paths(&["kept.txt", "gone.pdf", ".git/index"]);
        batch.has_remove = true;

        flush_watch_batch(
            &state,
            &test_emitter(),
            &root_display,
            dir.path(),
            &full_subscribers,
            &batch,
        )
        .await;

        let guard = state.lock().expect("state lock");
        let event = guard.recent_events.back().expect("recent event");
        assert_eq!(event.removed_paths, vec!["gone.pdf".to_string()]);
    }

    #[tokio::test]
    async fn flush_watch_batch_with_full_subscriber_refreshes_tree() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("a.txt"), b"hello").expect("write file");
        let root_display = dir.path().to_string_lossy().to_string();

        let state = Arc::new(Mutex::new(WorkspaceStateCore::new(
            root_display.clone(),
            Vec::new(),
            Vec::new(),
            false,
        )));
        let full_subscribers = AtomicUsize::new(1);
        // A create event forces the tree-refresh path (kind != "modify").
        let mut batch = batch_with_paths(&["a.txt"]);
        batch.has_create = true;

        flush_watch_batch(
            &state,
            &test_emitter(),
            &root_display,
            dir.path(),
            &full_subscribers,
            &batch,
        )
        .await;

        let guard = state.lock().expect("state lock");
        assert!(
            !guard.tree_snapshot.is_empty(),
            "full mode must refresh the tree snapshot"
        );
        let event = guard.recent_events.back().expect("recent event");
        assert_eq!(event.changed_paths, vec!["a.txt".to_string()]);
        // 旧快照为空、新树只一个文件：发补丁，应用后快照即新树。
        assert!(event
            .payload
            .iter()
            .any(|delta| matches!(delta, WorkspaceDelta::TreePatch { .. })));
    }

    #[test]
    fn workspace_state_core_patches_replay_until_a_replace_supersedes_them() {
        let mut core = WorkspaceStateCore::new("/repo".to_string(), Vec::new(), Vec::new(), true);
        let entry = WorkspaceGitEntry {
            path: "a.rs".to_string(),
            status: "M".to_string(),
            additions: 1,
            deletions: 0,
        };
        let patch = WorkspaceDelta::git(&[], vec![entry.clone()], false);
        assert!(patch.is_patch());
        core.append_event("git_delta".to_string(), vec![patch], false, Vec::new());
        assert_eq!(core.git_snapshot, vec![entry]);
        assert!(replays_patch(&core.snapshot(Some(0))));

        core.append_event(
            "git_delta".to_string(),
            vec![WorkspaceDelta::GitReplace {
                entries: Vec::new(),
            }],
            false,
            Vec::new(),
        );
        let replay = core.snapshot(Some(0));
        assert_eq!(replay.deltas.len(), 2, "seq slots are kept");
        assert!(
            !replays_patch(&replay),
            "a later replace drops earlier patches"
        );
    }

    #[test]
    fn workspace_delta_full_or_unpatchable_changes_send_the_whole_tree() {
        let node = FileTreeNode::File {
            name: "a".to_string(),
            path: "a".to_string(),
            link_target: None,
            ignored: false,
        };
        assert!(WorkspaceDelta::tree(&[], vec![node.clone()], false).is_patch());
        assert!(matches!(
            WorkspaceDelta::tree(&[], vec![node], true),
            WorkspaceDelta::TreeReplace { .. }
        ));
    }

    #[tokio::test]
    async fn flush_watch_batch_paths_only_overflow_still_emits_sweep_envelope() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root_display = dir.path().to_string_lossy().to_string();

        let state = Arc::new(Mutex::new(WorkspaceStateCore::new(
            root_display.clone(),
            Vec::new(),
            Vec::new(),
            false,
        )));
        let full_subscribers = AtomicUsize::new(0);
        let batch = WatchEventBatch {
            overflowed: true,
            ..Default::default()
        };

        flush_watch_batch(
            &state,
            &test_emitter(),
            &root_display,
            dir.path(),
            &full_subscribers,
            &batch,
        )
        .await;

        let guard = state.lock().expect("state lock");
        assert_eq!(guard.seq, 1);
        let event = guard.recent_events.back().expect("recent event");
        // Empty changed_paths = "cannot enumerate, sweep everything" for
        // tab-watching consumers; the envelope must not be swallowed.
        assert!(event.changed_paths.is_empty());
        assert!(matches!(
            event.payload.as_slice(),
            [WorkspaceDelta::Meta { .. }]
        ));
    }

    #[tokio::test]
    async fn start_stream_paths_then_full_returns_freshly_scanned_tree() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("a.txt"), b"hello").expect("write file");
        let root = dir.path().to_string_lossy().to_string();

        // Paths-only cold start: seeding scans are skipped entirely.
        let paths_snapshot = start_workspace_state_stream_core(test_emitter(), root.clone(), false)
            .await
            .expect("paths start");
        assert!(
            paths_snapshot.tree_snapshot.unwrap_or_default().is_empty(),
            "paths-only seed must not scan the tree"
        );

        // First full subscriber: the upgrade contract guarantees a freshly
        // scanned tree in the start response (not the empty paths seed).
        let full_snapshot = start_workspace_state_stream_core(test_emitter(), root.clone(), true)
            .await
            .expect("full start");
        assert!(
            !full_snapshot.tree_snapshot.unwrap_or_default().is_empty(),
            "first full subscriber must receive a refreshed tree snapshot"
        );

        stop_workspace_state_stream_core(root.clone(), true)
            .await
            .expect("stop full");
        stop_workspace_state_stream_core(root, false)
            .await
            .expect("stop paths");
    }

    #[tokio::test]
    async fn concurrent_starts_of_one_root_scan_it_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("a.txt"), b"hello").expect("write file");
        let root = dir.path().to_string_lossy().to_string();
        let (canonical, key) = canonicalize_watch_root(dir.path()).expect("canonicalize");

        let (paths, full) = tokio::join!(
            start_workspace_state_stream_core(test_emitter(), root.clone(), false),
            start_workspace_state_stream_core(test_emitter(), root.clone(), true),
        );
        paths.expect("paths start");
        let full = full.expect("full start");
        assert!(!full.tree_snapshot.unwrap_or_default().is_empty());

        let scans = COLD_STARTS
            .lock()
            .unwrap()
            .iter()
            .filter(|started| **started == canonical)
            .count();
        assert_eq!(scans, 1);
        assert_eq!(WORKSPACE_STREAMS.lock().unwrap()[&key].ref_count, 2);

        stop_workspace_state_stream_core(root.clone(), true).await.expect("stop full");
        assert!(WORKSPACE_STREAMS.lock().unwrap().contains_key(&key));
        stop_workspace_state_stream_core(root, false).await.expect("stop paths");
        assert!(!WORKSPACE_STREAMS.lock().unwrap().contains_key(&key));
    }

    #[test]
    fn workspace_state_core_recreated_at_the_same_seq_is_distinguishable() {
        let core = || WorkspaceStateCore::new("/tmp/demo".into(), vec![], vec![], false);
        let (before, after) = (core(), core());
        let replayed = after.snapshot(Some(before.seq));
        assert!(!replayed.full && replayed.deltas.is_empty());
        assert_ne!(replayed.stream_id, before.stream_id);
        assert_eq!(after.snapshot(None).stream_id, replayed.stream_id);
    }

    #[test]
    fn workspace_state_core_seq_is_monotonic() {
        let mut core =
            WorkspaceStateCore::new("/tmp/repo".to_string(), Vec::new(), Vec::new(), false);

        let e1 = core.append_event(
            "meta".to_string(),
            vec![WorkspaceDelta::Meta {
                reason: "boot".to_string(),
            }],
            false,
            Vec::new(),
        );

        let e2 = core.append_event(
            "meta".to_string(),
            vec![WorkspaceDelta::Meta {
                reason: "tick".to_string(),
            }],
            false,
            Vec::new(),
        );

        assert!(e2.seq > e1.seq);
    }

    #[test]
    fn workspace_state_core_snapshot_incremental_when_since_available() {
        let mut core =
            WorkspaceStateCore::new("/tmp/repo".to_string(), Vec::new(), Vec::new(), false);

        let e1 = core.append_event(
            "meta".to_string(),
            vec![WorkspaceDelta::Meta {
                reason: "a".to_string(),
            }],
            false,
            Vec::new(),
        );

        core.append_event(
            "meta".to_string(),
            vec![WorkspaceDelta::Meta {
                reason: "b".to_string(),
            }],
            false,
            Vec::new(),
        );

        let snapshot = core.snapshot(Some(e1.seq));
        assert!(!snapshot.full);
        assert_eq!(snapshot.deltas.len(), 1);
        assert!(snapshot.tree_snapshot.is_none());
        assert!(snapshot.git_snapshot.is_none());
    }

    #[test]
    fn workspace_state_core_snapshot_full_when_since_too_old() {
        let mut core =
            WorkspaceStateCore::new("/tmp/repo".to_string(), Vec::new(), Vec::new(), false);
        core.recent_capacity = 1;

        core.append_event(
            "meta".to_string(),
            vec![WorkspaceDelta::Meta {
                reason: "a".to_string(),
            }],
            false,
            Vec::new(),
        );
        core.append_event(
            "meta".to_string(),
            vec![WorkspaceDelta::Meta {
                reason: "b".to_string(),
            }],
            false,
            Vec::new(),
        );

        let snapshot = core.snapshot(Some(0));
        assert!(snapshot.full);
        assert!(snapshot.tree_snapshot.is_some());
        assert!(snapshot.git_snapshot.is_some());
    }

    #[test]
    fn workspace_state_core_same_kind_replace_is_compressed() {
        let mut core =
            WorkspaceStateCore::new("/tmp/repo".to_string(), Vec::new(), Vec::new(), false);

        let e1 = core.append_event(
            "git_delta".to_string(),
            vec![WorkspaceDelta::GitReplace {
                entries: vec![WorkspaceGitEntry {
                    path: "a.txt".to_string(),
                    status: "M".to_string(),
                    additions: 1,
                    deletions: 0,
                }],
            }],
            false,
            vec!["a.txt".to_string()],
        );

        let e2 = core.append_event(
            "meta".to_string(),
            vec![WorkspaceDelta::Meta {
                reason: "tick".to_string(),
            }],
            false,
            Vec::new(),
        );

        core.append_event(
            "git_delta".to_string(),
            vec![WorkspaceDelta::GitReplace { entries: vec![] }],
            false,
            vec!["a.txt".to_string()],
        );

        let snapshot = core.snapshot(Some(0));
        assert!(!snapshot.full);
        assert_eq!(snapshot.deltas.len(), 3);

        let first = snapshot
            .deltas
            .iter()
            .find(|d| d.seq == e1.seq)
            .expect("e1 still present");
        assert!(
            first.payload.is_empty(),
            "older GitReplace payload should be dropped after compression"
        );
        assert_eq!(first.changed_paths, vec!["a.txt".to_string()]);

        let meta = snapshot
            .deltas
            .iter()
            .find(|d| d.seq == e2.seq)
            .expect("meta still present");
        assert_eq!(meta.payload.len(), 1);
    }

    #[test]
    fn workspace_state_core_tree_replace_compresses_older_tree_but_keeps_git() {
        let mut core =
            WorkspaceStateCore::new("/tmp/repo".to_string(), Vec::new(), Vec::new(), false);

        core.append_event(
            "fs_delta".to_string(),
            vec![WorkspaceDelta::TreeReplace { nodes: Vec::new() }],
            false,
            Vec::new(),
        );
        let git_event = core.append_event(
            "git_delta".to_string(),
            vec![WorkspaceDelta::GitReplace {
                entries: vec![WorkspaceGitEntry {
                    path: "b.txt".to_string(),
                    status: "??".to_string(),
                    additions: 0,
                    deletions: 0,
                }],
            }],
            false,
            Vec::new(),
        );
        core.append_event(
            "fs_delta".to_string(),
            vec![WorkspaceDelta::TreeReplace { nodes: Vec::new() }],
            false,
            Vec::new(),
        );

        let snapshot = core.snapshot(Some(0));
        assert!(!snapshot.full);
        assert_eq!(snapshot.deltas.len(), 3);

        let git_slot = snapshot
            .deltas
            .iter()
            .find(|d| d.seq == git_event.seq)
            .expect("git delta still present");
        assert!(matches!(
            git_slot.payload.as_slice(),
            [WorkspaceDelta::GitReplace { .. }]
        ));
    }

    // ── Linked-worktree git-status watch coverage ───────────────────────────

    fn modify_event(path: PathBuf) -> notify::Event {
        notify::Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path)
    }

    fn private_dir(path: &str) -> GitWatchDir {
        GitWatchDir {
            path: PathBuf::from(path),
            logical_base: ".git",
        }
    }

    fn common_refs_dir(path: &str) -> GitWatchDir {
        GitWatchDir {
            path: PathBuf::from(path),
            logical_base: ".git/refs",
        }
    }

    /// Build a fake linked-worktree layout under `root`, returning
    /// `(worktree_working_dir, private_git_dir, common_refs_dir)` (all
    /// canonicalized). Mirrors real git: `<wt>/.git` is a FILE pointing at the
    /// private dir, which carries a `commondir` file pointing at the shared
    /// `.git`.
    fn make_worktree_layout(root: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let common = root.join("main/.git");
        std::fs::create_dir_all(common.join("refs/heads")).expect("common refs");
        let private = common.join("worktrees/wt");
        std::fs::create_dir_all(&private).expect("private dir");
        // `../..` from `<common>/worktrees/wt` resolves back to `<common>`.
        std::fs::write(private.join("commondir"), "../..\n").expect("commondir");

        let worktree = root.join("wt");
        std::fs::create_dir_all(&worktree).expect("worktree dir");
        let private_canon = std::fs::canonicalize(&private).expect("canon private");
        std::fs::write(
            worktree.join(".git"),
            format!("gitdir: {}\n", private_canon.display()),
        )
        .expect("gitdir pointer");

        (
            std::fs::canonicalize(&worktree).expect("canon worktree"),
            private_canon,
            std::fs::canonicalize(common.join("refs")).expect("canon common refs"),
        )
    }

    #[test]
    fn resolve_worktree_git_watch_dirs_returns_private_and_common_refs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        let (worktree, private, common_refs) = make_worktree_layout(&root);

        let dirs = resolve_worktree_git_watch_dirs(&worktree);
        assert_eq!(
            dirs,
            vec![
                GitWatchDir {
                    path: private,
                    logical_base: ".git",
                },
                GitWatchDir {
                    path: common_refs,
                    logical_base: ".git/refs",
                },
            ]
        );
    }

    #[test]
    fn resolve_worktree_git_watch_dirs_is_empty_for_normal_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        // A normal repo: `.git` is a directory, already covered by the root watch.
        std::fs::create_dir_all(root.join(".git")).expect("create .git dir");
        assert!(resolve_worktree_git_watch_dirs(&root).is_empty());
    }

    #[test]
    fn resolve_worktree_git_watch_dirs_is_empty_without_dot_git() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        assert!(resolve_worktree_git_watch_dirs(&root).is_empty());
    }

    #[test]
    fn resolve_worktree_git_watch_dirs_excludes_submodule() {
        // A submodule's `.git` file points at a full repo dir with NO
        // `commondir` marker (and its own `objects/`), so it must be excluded to
        // avoid recursively watching an object store.
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");

        let module_git = root.join("super/.git/modules/sub");
        std::fs::create_dir_all(module_git.join("objects")).expect("module objects");
        let module_git = std::fs::canonicalize(&module_git).expect("canon module git");

        let submodule = root.join("sub");
        std::fs::create_dir_all(&submodule).expect("submodule dir");
        std::fs::write(
            submodule.join(".git"),
            format!("gitdir: {}\n", module_git.display()),
        )
        .expect("gitdir pointer");
        let submodule = std::fs::canonicalize(&submodule).expect("canon submodule");

        assert!(resolve_worktree_git_watch_dirs(&submodule).is_empty());
    }

    #[test]
    fn classify_watch_path_maps_private_metadata_to_synthetic_dot_git() {
        let root = Path::new("/ws/wt");
        let dirs = [private_dir("/ws/main/.git/worktrees/wt")];
        let git_dir = &dirs[0].path;

        // Metadata that changes on commit/stage/reset → refresh-worthy.
        for name in ["index", "HEAD", "ORIG_HEAD"] {
            assert_eq!(
                classify_watch_path(&git_dir.join(name), root, &dirs),
                Some(format!(".git/{name}")),
                "{name} should map to a synthetic .git path"
            );
        }
    }

    #[test]
    fn classify_watch_path_maps_common_ref_move_to_synthetic_refs() {
        // A bare `update-ref` / `reset --soft` moves the current branch ref in
        // the SHARED refs dir without touching the private dir — must refresh.
        let root = Path::new("/ws/wt");
        let dirs = [
            private_dir("/ws/main/.git/worktrees/wt"),
            common_refs_dir("/ws/main/.git/refs"),
        ];
        assert_eq!(
            classify_watch_path(Path::new("/ws/main/.git/refs/heads/feature"), root, &dirs),
            Some(".git/refs/heads/feature".to_string())
        );
        // Tags don't affect working-tree status → filtered (same as normal repo).
        assert_eq!(
            classify_watch_path(Path::new("/ws/main/.git/refs/tags/v1"), root, &dirs),
            None
        );
    }

    #[test]
    fn classify_watch_path_drops_irrelevant_worktree_git_dir_events() {
        let root = Path::new("/ws/wt");
        let dirs = [private_dir("/ws/main/.git/worktrees/wt")];
        let git_dir = &dirs[0].path;

        // Lock churn and reflog are noise — must not trigger a refresh.
        for rel in ["index.lock", "logs/HEAD", "COMMIT_EDITMSG"] {
            assert_eq!(
                classify_watch_path(&git_dir.join(rel), root, &dirs),
                None,
                "{rel} should be filtered out"
            );
        }
    }

    #[test]
    fn classify_watch_path_working_tree_edit_stays_relative() {
        let root = Path::new("/ws/wt");
        let dirs = [private_dir("/ws/main/.git/worktrees/wt")];
        assert_eq!(
            classify_watch_path(&root.join("src/app.rs"), root, &dirs),
            Some("src/app.rs".to_string())
        );
    }

    #[test]
    fn classify_watch_path_ignores_paths_outside_all_roots() {
        let root = Path::new("/ws/wt");
        let dirs = [private_dir("/ws/main/.git/worktrees/wt")];
        let git_dir = &dirs[0].path;
        assert_eq!(
            classify_watch_path(Path::new("/somewhere/else/x.rs"), root, &dirs),
            None
        );
        // With no watch dirs, an external `.git` metadata path is not mapped.
        assert_eq!(classify_watch_path(&git_dir.join("index"), root, &[]), None);
    }

    #[test]
    fn ingest_worktree_git_event_records_synthetic_index_path() {
        let root = Path::new("/ws/wt");
        let dirs = [private_dir("/ws/main/.git/worktrees/wt")];
        let git_dir = &dirs[0].path;
        let mut batch = WatchEventBatch::default();
        batch.ingest_event(root, &dirs, modify_event(git_dir.join("index")));
        assert!(batch.changed_paths.contains(".git/index"));
        // `.git/index` is git-metadata → drives a git-status refresh, exactly
        // like a normal repo's in-tree `.git/index`.
        assert!(is_git_metadata_rel_path(".git/index"));
    }

    #[test]
    fn watch_directories_cover_every_depth_but_skip_generated_dirs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        for relative in [
            "src/nested/deeper/deepest",
            "node_modules/.pnpm/package",
            "target/debug",
            ".git/objects/pack",
            ".git/refs/heads",
        ] {
            std::fs::create_dir_all(root.join(relative)).expect("create test directory");
        }
        std::fs::write(root.join("src/nested/a.txt"), b"a").expect("write file");

        let mut directories = walk_watch_directories(&root, &root, WATCH_WALK_LIMIT, None);
        directories.sort();
        // 监听范围与文件树显示几层无关：第 4 层也要在
        assert!(directories.contains(&root.join("src/nested/deeper/deepest")));
        assert!(directories.contains(&root.join(".git/refs/heads")));
        for skipped in ["node_modules", "target", ".git/objects"] {
            assert!(
                !directories
                    .iter()
                    .any(|path| path.starts_with(root.join(skipped))),
                "{skipped} must not be watched"
            );
        }
        assert!(!directories.contains(&root.join("src/nested/a.txt")));

        // 顺带收集条目：不含起点本身
        let mut entries = Vec::new();
        walk_watch_directories(
            &root,
            &root.join("src/nested"),
            WATCH_WALK_LIMIT,
            Some(&mut entries),
        );
        entries.sort();
        assert_eq!(
            entries,
            vec![
                root.join("src/nested/a.txt"),
                root.join("src/nested/deeper"),
                root.join("src/nested/deeper/deepest"),
            ]
        );
    }

    #[test]
    fn watch_directories_stop_at_the_limit_and_prefer_shallow_ones() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        for top in ["a", "b", "c"] {
            std::fs::create_dir_all(root.join(top).join("1/2/3")).expect("create directories");
        }

        let mut directories = walk_watch_directories(&root, &root, 4, None);
        directories.sort();
        assert_eq!(
            directories,
            vec![root.clone(), root.join("a"), root.join("b"), root.join("c")]
        );
    }

    #[test]
    fn nested_repositories_only_get_what_the_project_leaves() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        std::fs::create_dir_all(root.join(".git/refs")).expect("create project repo");
        std::fs::create_dir_all(root.join("src/a/b/c/d")).expect("create own directories");
        for run in 0..20 {
            std::fs::create_dir_all(root.join(format!("vendor/lib/runs/{run}"))).expect("run");
        }
        // 子模块的 `.git` 是文件
        std::fs::write(root.join("vendor/lib/.git"), b"gitdir: x").expect("write .git");

        let limited = walk_watch_directories(&root, &root, 12, None);
        assert_eq!(limited.len(), 12);
        assert!(limited.contains(&root.join("src/a/b/c/d")));
        assert!(limited.contains(&root.join("vendor/lib/runs")));

        // 名额够时一个不少
        let all = walk_watch_directories(&root, &root, WATCH_WALK_LIMIT, None);
        assert!((0..20).all(|run| all.contains(&root.join(format!("vendor/lib/runs/{run}")))));
    }

    #[test]
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    fn normal_git_watch_paths_skip_object_store() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        std::fs::create_dir_all(root.join(".git/refs/heads")).expect("create refs");
        std::fs::create_dir_all(root.join(".git/objects/pack")).expect("create objects");

        let pool = WatchPool::new_shared().expect("create shared pool");
        let handle = Arc::new(Mutex::new(WorkspaceWatchHandle::new_for_tests(Arc::clone(
            &pool,
        ))));
        register_normal_git_watch_paths(&handle, &root).expect("register git paths");

        let paths = &handle.lock().expect("watcher lock").held_paths;
        assert!(paths.contains_key(&root.join(".git")));
        assert!(paths.contains_key(&root.join(".git/refs")));
        assert!(!paths.contains_key(&root.join(".git/objects")));
    }

    #[test]
    fn watch_event_rescan_flag_forces_conservative_refresh() {
        let root = Path::new("/ws");
        let event = notify::Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan);

        let mut batch = WatchEventBatch::default();
        batch.ingest_event(root, &[], event);
        assert!(batch.overflowed);
        assert!(batch.changed_paths.is_empty());
    }

    #[test]
    fn incomplete_watch_is_reported_once_with_the_total() {
        let pool = WatchPool::new_shared().expect("create shared pool");
        let mut handle = WorkspaceWatchHandle::new_for_tests(pool);
        handle.held_paths.insert("/ws".into(), RecursiveMode::NonRecursive);
        assert_eq!(handle.first_incomplete(), Some(1));
        assert_eq!(handle.first_incomplete(), None);
        handle.held_paths.clear();
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn an_unreadable_directory_does_not_stop_the_rest_from_registering() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        let locked = root.join("locked");
        let open = root.join("open");
        std::fs::create_dir(&locked).expect("create locked");
        std::fs::create_dir(&open).expect("create open");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000))
            .expect("lock directory");

        let pool = WatchPool::new_shared().expect("create shared pool");
        let handle = Arc::new(Mutex::new(WorkspaceWatchHandle::new_for_tests(pool)));
        register_workspace_watch_paths(&handle, &root, &[root.clone(), locked, open.clone()])
            .expect("register");

        assert!(handle.lock().unwrap().held_paths.contains_key(&open));
    }

    #[test]
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    fn a_created_directory_registers_its_whole_subtree_and_replays_what_is_already_inside() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");

        let pool = WatchPool::new_shared().expect("create shared pool");
        let handle = Arc::new(Mutex::new(WorkspaceWatchHandle::new_for_tests(Arc::clone(
            &pool,
        ))));
        register_workspace_watch_paths(&handle, &root, std::slice::from_ref(&root))
            .expect("register root");

        // `mkdir -p src/new/deep && echo > src/new/deep/f.txt`：事件到时子树早已建好
        let created = root.join("src");
        std::fs::create_dir_all(created.join("new/deep")).expect("create directories");
        std::fs::create_dir_all(created.join("node_modules/pkg")).expect("create ignored");
        std::fs::write(created.join("new/deep/f.txt"), b"x").expect("write file");
        let dropped_events = AtomicBool::new(false);
        let create_event = notify::Event::new(EventKind::Create(notify::event::CreateKind::Folder))
            .add_path(created.clone());
        let replay =
            update_workspace_watch_tree_for_event(&handle, &root, &dropped_events, &create_event)
                .expect("subtree entries are replayed");

        {
            let guard = handle.lock().expect("watcher lock");
            for watched in [
                &root,
                &created,
                &created.join("new"),
                &created.join("new/deep"),
            ] {
                assert!(
                    guard.held_paths.contains_key(watched),
                    "{watched:?} must be watched"
                );
            }
            assert!(!guard.held_paths.contains_key(&created.join("node_modules")));
            assert!(!dropped_events.load(Ordering::Acquire));
        }
        assert!(matches!(replay.kind, EventKind::Create(_)));
        assert!(replay.paths.contains(&created.join("new/deep/f.txt")));

        // 已登记的目录再收到事件：不重复登记，没有新条目可补
        let again = update_workspace_watch_tree_for_event(
            &handle,
            &root,
            &dropped_events,
            &notify::Event::new(EventKind::Create(notify::event::CreateKind::Folder))
                .add_path(created.join("new/deep")),
        );
        assert!(again.is_some_and(|event| event.paths == [created.join("new/deep/f.txt")]));

        let nested = created.join("new/deep");
        std::fs::remove_dir_all(&nested).expect("remove nested directory");
        let remove_event = notify::Event::new(EventKind::Remove(notify::event::RemoveKind::Folder))
            .add_path(nested.clone());
        update_workspace_watch_tree_for_event(&handle, &root, &dropped_events, &remove_event);
        assert!(!handle
            .lock()
            .expect("watcher lock")
            .held_paths
            .contains_key(&nested));
    }

    /// 真实 watcher 端到端：此前深于文件树两层的变动、`mkdir -p` 建出的目录都收不到事件。
    #[tokio::test]
    async fn deep_changes_and_directories_created_in_one_go_reach_the_stream() {
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
        std::fs::create_dir_all(root.join("a/b/c/d")).expect("create directories");
        std::fs::write(root.join("a/b/c/d/deep.txt"), b"0").expect("write file");
        std::fs::write(root.join("top.txt"), b"0").expect("write file");

        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = Arc::clone(&seen);
        let emitter = EventEmitter::host(move |name, payload| {
            if name != "folder://workspace-state-event" {
                return;
            }
            let paths = payload
                .get("changed_paths")
                .and_then(|paths| paths.as_array())
                .into_iter()
                .flatten()
                .filter_map(|path| path.as_str().map(str::to_owned));
            sink.lock().expect("seen lock").extend(paths);
        });
        let root_display = root.to_string_lossy().to_string();
        start_workspace_state_stream_core(emitter, root_display.clone(), true)
            .await
            .expect("start stream");

        let expect_event = |path: &'static str| {
            let seen = Arc::clone(&seen);
            async move {
                let deadline = Instant::now() + Duration::from_secs(5);
                while Instant::now() < deadline {
                    if seen
                        .lock()
                        .expect("seen lock")
                        .iter()
                        .any(|seen| seen == path)
                    {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                panic!("no event for {path}: {:?}", seen.lock().expect("seen lock"));
            }
        };

        std::fs::write(root.join("a/b/c/d/deep.txt"), b"1").expect("modify deep file");
        expect_event("a/b/c/d/deep.txt").await;

        // 原子写：写临时文件再改名覆盖
        std::fs::write(root.join(".top.tmp"), b"1").expect("write temp");
        std::fs::rename(root.join(".top.tmp"), root.join("top.txt")).expect("rename");
        expect_event("top.txt").await;

        std::fs::create_dir_all(root.join("n1/n2")).expect("mkdir -p");
        std::fs::write(root.join("n1/n2/fresh.txt"), b"x").expect("write in new directory");
        expect_event("n1/n2/fresh.txt").await;
        // 之后写进新目录的也收得到（新目录已在监听）
        tokio::time::sleep(Duration::from_millis(400)).await;
        std::fs::write(root.join("n1/n2/later.txt"), b"x").expect("write later");
        expect_event("n1/n2/later.txt").await;

        std::fs::remove_file(root.join("a/b/c/d/deep.txt")).expect("remove deep file");
        seen.lock().expect("seen lock").clear();
        expect_event("a/b/c/d/deep.txt").await;

        stop_workspace_state_stream_core(root_display, true)
            .await
            .expect("stop stream");
    }

    #[tokio::test]
    async fn real_watcher_emits_removed_paths_on_delete_and_skips_atomic_overwrite() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        std::fs::create_dir_all(root.join("docs")).expect("mkdir docs");
        std::fs::write(root.join("kept.txt"), b"v1").expect("write kept");
        std::fs::write(root.join("gone.pdf"), b"%PDF-1.4").expect("write pdf");
        std::fs::write(root.join("docs/note.md"), b"hi").expect("write note");

        let changed_seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let removed_seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let changed_sink = Arc::clone(&changed_seen);
        let removed_sink = Arc::clone(&removed_seen);
        let emitter = EventEmitter::host(move |event, payload| {
            if event != "folder://workspace-state-event" {
                return;
            }
            if let Some(arr) = payload.get("changed_paths").and_then(|v| v.as_array()) {
                changed_sink
                    .lock()
                    .expect("changed lock")
                    .extend(arr.iter().filter_map(|v| v.as_str().map(str::to_owned)));
            }
            if let Some(arr) = payload.get("removed_paths").and_then(|v| v.as_array()) {
                removed_sink
                    .lock()
                    .expect("removed lock")
                    .extend(arr.iter().filter_map(|v| v.as_str().map(str::to_owned)));
            }
        });

        let root_display = root.to_string_lossy().to_string();
        start_workspace_state_stream_core(emitter, root_display.clone(), false)
            .await
            .expect("start paths-only stream");

        let wait_for = |bucket: Arc<Mutex<Vec<String>>>, target: &'static str| async move {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if bucket.lock().expect("lock").iter().any(|p| p == target) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("timed out waiting for {target}: {:?}", bucket.lock().expect("lock"));
        };

        // 原子覆盖写：目标仍存在，绝不能进 removed_paths
        std::fs::write(root.join(".kept.tmp"), b"v2").expect("write tmp");
        std::fs::rename(root.join(".kept.tmp"), root.join("kept.txt")).expect("atomic rename");
        wait_for(Arc::clone(&changed_seen), "kept.txt").await;
        assert!(
            !removed_seen.lock().expect("lock").iter().any(|p| p == "kept.txt"),
            "atomic overwrite must not report kept.txt in removed_paths: {:?}",
            removed_seen.lock().expect("lock")
        );

        // 真正删除单个文件与整个目录：必须上报 removed_paths
        std::fs::remove_file(root.join("gone.pdf")).expect("remove pdf");
        wait_for(Arc::clone(&removed_seen), "gone.pdf").await;

        std::fs::remove_dir_all(root.join("docs")).expect("remove docs");
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if removed_seen
                .lock()
                .expect("lock")
                .iter()
                .any(|p| p == "docs" || p == "docs/note.md")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            removed_seen
                .lock()
                .expect("lock")
                .iter()
                .any(|p| p == "docs" || p == "docs/note.md"),
            "directory delete must report docs or docs/note.md in removed_paths: {:?}",
            removed_seen.lock().expect("lock")
        );

        stop_workspace_state_stream_core(root_display, false)
            .await
            .expect("stop stream");
    }

    mod watch_pool {
        use super::*;
        use tokio::sync::mpsc;

        struct TestRoute {
            pool: Arc<WatchPool>,
            route_id: u64,
            rx: mpsc::Receiver<notify::Event>,
            dropped: Arc<AtomicBool>,
        }

        fn add_test_route(
            pool: &Arc<WatchPool>,
            root: &Path,
            extra_prefixes: Vec<PathBuf>,
        ) -> TestRoute {
            let (tx, rx) = mpsc::channel(WATCH_EVENT_CHANNEL_CAPACITY);
            let dropped = Arc::new(AtomicBool::new(false));
            let route_id = pool.add_route(RouteSink {
                root_canonical: root.to_path_buf(),
                extra_prefixes,
                event_tx: tx,
                dropped_events: Arc::clone(&dropped),
                root_display: root.display().to_string(),
            });
            TestRoute {
                pool: Arc::clone(pool),
                route_id,
                rx,
                dropped,
            }
        }

        impl Drop for TestRoute {
            fn drop(&mut self) {
                self.pool.remove_route(self.route_id);
            }
        }

        fn file_event(path: &Path) -> notify::Event {
            notify::Event::new(EventKind::Modify(ModifyKind::Any)).add_path(path.to_path_buf())
        }

        #[tokio::test]
        async fn ignored_paths_are_dropped_at_dispatch() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = std::fs::canonicalize(dir.path()).expect("canonicalize");
            let pool = WatchPool::new_shared().expect("pool");
            let mut route = add_test_route(&pool, &root, vec![]);

            for ignored in [
                "node_modules/pkg/index.js",
                "target/debug/app",
                ".git/objects/ab/cd",
            ] {
                pool.dispatch(Ok(file_event(&root.join(ignored))));
                assert!(
                    route.rx.try_recv().is_err(),
                    "{ignored} must not reach the stream"
                );
            }

            for kept in ["src/main.rs", ".git/index", ".git/refs/heads/main"] {
                pool.dispatch(Ok(file_event(&root.join(kept))));
                assert!(route.rx.try_recv().is_ok(), "{kept} must reach the stream");
            }
        }

        #[tokio::test]
        async fn nested_root_routes_to_both_streams() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = std::fs::canonicalize(dir.path()).expect("canonicalize");
            let sub = root.join("sub");
            std::fs::create_dir_all(&sub).expect("create sub");

            let pool = WatchPool::new_shared().expect("pool");
            let mut route_a = add_test_route(&pool, &root, vec![]);
            let mut route_b = add_test_route(&pool, &sub, vec![]);

            pool.dispatch(Ok(file_event(&sub.join("f.txt"))));
            assert!(route_a.rx.try_recv().is_ok(), "outer root must receive");
            assert!(route_b.rx.try_recv().is_ok(), "nested root must receive");

            let unrelated = std::fs::canonicalize(std::env::temp_dir())
                .expect("canonicalize temp")
                .join("unrelated-watch-pool-test.txt");
            pool.dispatch(Ok(file_event(&unrelated)));
            assert!(route_a.rx.try_recv().is_err());
            assert!(route_b.rx.try_recv().is_err());
        }

        #[tokio::test]
        async fn refcount_keeps_watch_until_last_release() {
            let dir = tempfile::tempdir().expect("tempdir");
            let path = std::fs::canonicalize(dir.path()).expect("canonicalize");

            let pool = WatchPool::new_shared().expect("pool");
            let handle_a = Arc::new(Mutex::new(WorkspaceWatchHandle::new_for_tests(Arc::clone(
                &pool,
            ))));
            let handle_b = Arc::new(Mutex::new(WorkspaceWatchHandle::new_for_tests(Arc::clone(
                &pool,
            ))));

            register_workspace_watch_path(&handle_a, &path, &path, RecursiveMode::NonRecursive)
                .expect("register A");
            register_workspace_watch_path(&handle_b, &path, &path, RecursiveMode::NonRecursive)
                .expect("register B");
            assert_eq!(pool.registration_count(), 1, "shared path is one entry");

            drop(handle_a);
            assert_eq!(
                pool.registration_count(),
                1,
                "B still holds the path after A drops"
            );

            drop(handle_b);
            assert_eq!(
                pool.registration_count(),
                0,
                "last release must remove the registration"
            );
        }

        #[tokio::test]
        async fn backpressure_isolated_per_sink() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = std::fs::canonicalize(dir.path()).expect("canonicalize");
            let other = std::fs::canonicalize(std::env::temp_dir()).expect("temp");
            // 用另一个真实存在的根保证路由互不重叠。
            let root_b = root.join("b");
            std::fs::create_dir_all(&root_b).expect("create b");

            let pool = WatchPool::new_shared().expect("pool");
            let route_a = add_test_route(&pool, &root, vec![]);
            let _route_b = add_test_route(&pool, &other, vec![]);
            let _ = root_b;

            // 灌满 A 的 channel（容量 WATCH_EVENT_CHANNEL_CAPACITY）。
            let _filler = notify::Event::new(EventKind::Other);
            for _ in 0..WATCH_EVENT_CHANNEL_CAPACITY {
                let (tx, _guard_rx) = mpsc::channel::<notify::Event>(1);
                let _ = tx;
            }
            // 直接用池外发送灌满：RouteSink 的 event_tx 已被 pool 持有，改用
            // dispatch 灌满后再验证隔离性。
            for _ in 0..WATCH_EVENT_CHANNEL_CAPACITY {
                pool.dispatch(Ok(file_event(&root.join("fill.txt"))));
            }
            // 此时 A 的 channel 已满。
            pool.dispatch(Ok(file_event(&root.join("overflow.txt"))));
            assert!(
                route_a.dropped.load(Ordering::Acquire),
                "full channel must flag its own dropped_events"
            );

            // B 的根与 A 不重叠，发送与 B 匹配的事件不受 A 满影响。
            let mut route_b = add_test_route(&pool, &other, vec![]);
            pool.dispatch(Ok(file_event(&other.join("b.txt"))));
            assert!(
                route_b.rx.try_recv().is_ok(),
                "B must still receive while A is full"
            );
        }

        #[tokio::test]
        async fn route_miss_is_counted_and_survives() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = std::fs::canonicalize(dir.path()).expect("canonicalize");

            let pool = WatchPool::new_shared().expect("pool");
            let mut route = add_test_route(&pool, &root, vec![]);

            let before = ROUTE_MISS_COUNT.load(Ordering::Relaxed);
            let unrelated = std::fs::canonicalize(std::env::temp_dir())
                .expect("temp")
                .join("no-route-here.txt");
            pool.dispatch(Ok(file_event(&unrelated)));
            assert!(route.rx.try_recv().is_err());
            assert!(
                ROUTE_MISS_COUNT.load(Ordering::Relaxed) > before,
                "route miss must be observable via the counter"
            );
        }

        #[tokio::test]
        async fn watcher_error_fans_out_conservative_refresh() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root_a = std::fs::canonicalize(dir.path()).expect("canonicalize a");
            let dir_b = tempfile::tempdir().expect("tempdir b");
            let root_b = std::fs::canonicalize(dir_b.path()).expect("canonicalize b");

            let pool = WatchPool::new_shared().expect("pool");
            let mut route_a = add_test_route(&pool, &root_a, vec![]);
            let mut route_b = add_test_route(&pool, &root_b, vec![]);

            pool.dispatch(Err(notify::Error::generic("simulated watcher failure")));

            assert!(route_a.dropped.load(Ordering::Acquire));
            assert!(route_b.dropped.load(Ordering::Acquire));
            assert!(
                route_a.rx.try_recv().is_ok(),
                "A must be woken by Any event"
            );
            assert!(
                route_b.rx.try_recv().is_ok(),
                "B must be woken by Any event"
            );
        }

        #[test]
        fn mode_upgrade_on_conflicting_acquire() {
            let dir = tempfile::tempdir().expect("tempdir");
            let path = std::fs::canonicalize(dir.path()).expect("canonicalize");

            let pool = WatchPool::new_shared().expect("pool");
            pool.acquire(&path, RecursiveMode::NonRecursive)
                .expect("first acquire");
            pool.acquire(&path, RecursiveMode::Recursive)
                .expect("upgrade acquire");

            assert_eq!(
                pool.registration_mode(&path),
                Some(RecursiveMode::Recursive),
                "mode must upgrade to Recursive and stay there"
            );
            pool.release(&path);
            pool.release(&path);
            assert_eq!(pool.registration_count(), 0);
        }

        #[cfg(unix)]
        #[test]
        fn external_git_dir_canonicalized_in_ledger() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = std::fs::canonicalize(dir.path()).expect("canonicalize root");
            let git_dir = root.join("real-git");
            std::fs::create_dir_all(&git_dir).expect("create git dir");
            let symlink = root.join("link-git");
            std::os::unix::fs::symlink(&git_dir, &symlink).expect("create symlink");

            let pool = WatchPool::new_shared().expect("pool");
            let handle = Arc::new(Mutex::new(WorkspaceWatchHandle::new_for_tests(Arc::clone(
                &pool,
            ))));
            register_external_git_watch_dir(&handle, &symlink).expect("register via symlink");

            let paths = &handle.lock().expect("watcher lock").held_paths;
            assert!(
                paths.contains_key(&git_dir),
                "ledger must hold the canonical form, not the symlink"
            );
            assert!(!paths.contains_key(&symlink));
        }

        #[tokio::test]
        async fn removed_route_receives_nothing() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = std::fs::canonicalize(dir.path()).expect("canonicalize");

            let pool = WatchPool::new_shared().expect("pool");
            let mut route = add_test_route(&pool, &root, vec![]);
            pool.remove_route(route.route_id);

            pool.dispatch(Ok(file_event(&root.join("after-remove.txt"))));
            assert!(
                route.rx.try_recv().is_err(),
                "events after route removal must not deliver"
            );
        }

        #[test]
        fn drop_handle_releases_paths_and_route() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = std::fs::canonicalize(dir.path()).expect("canonicalize");

            let pool = WatchPool::new_shared().expect("pool");
            {
                let (tx, _rx) = mpsc::channel(WATCH_EVENT_CHANNEL_CAPACITY);
                let dropped = Arc::new(AtomicBool::new(false));
                let route_id = pool.add_route(RouteSink {
                    root_canonical: root.clone(),
                    extra_prefixes: vec![],
                    event_tx: tx,
                    dropped_events: dropped,
                    root_display: root.display().to_string(),
                });
                let handle = Arc::new(Mutex::new(WorkspaceWatchHandle {
                    pool: Arc::clone(&pool),
                    route_id: Some(route_id),
                    held_paths: HashMap::new(),
                    incomplete_reported: false,
                }));
                register_workspace_watch_path(&handle, &root, &root, RecursiveMode::NonRecursive)
                    .expect("register root");
                // 断言时 handle 必须仍存活（Drop 会释放路径与路由），
                // 所以先绑定变量再传引用，而不是传临时值。
                assert_eq!(pool.registration_count(), 1);
                assert_eq!(pool.route_count(), 1);
            }
            assert_eq!(
                pool.registration_count(),
                0,
                "Drop must release the held path"
            );
            assert_eq!(pool.route_count(), 0, "Drop must remove the route");
        }
    }

    #[tokio::test]
    async fn cold_start_digest_handshake_skips_unchanged_tree_payload() {
        let dir = tempfile::tempdir().expect("tempdir");
        for i in 0..80 {
            let sub = dir.path().join(format!("pkg_{i:02}"));
            std::fs::create_dir_all(&sub).expect("mkdir");
            std::fs::write(sub.join("index.ts"), format!("export const v = {i}\n")).expect("write");
        }
        let root = dir.path().to_string_lossy().to_string();

        // 首次冷启动（不带哈希）：拿到完整目录树与摘要
        let first = start_workspace_state_stream_with_hashes_core(
            test_emitter(),
            root.clone(),
            true,
            None,
            None,
        )
        .await
        .expect("first cold start");
        assert!(first.full);
        assert!(!first.tree_unchanged);
        assert!(first.tree_snapshot.as_ref().is_some_and(|n| !n.is_empty()));
        let tree_hash = first.tree_hash.clone().expect("tree_hash");
        let git_hash = first.git_hash.clone().expect("git_hash");
        let full_bytes = serde_json::to_vec(&first).unwrap().len();
        assert!(full_bytes > 4_000, "full tree should be large enough to test savings");

        // 停止流模拟 Warm 池淘汰 / 客户端重启
        stop_workspace_state_stream_core(root.clone(), true)
            .await
            .expect("stop");

        // 再次冷启动携带相同摘要：跳过整棵文件树正文，响应体积 < 2 KB（AC-B10）
        let handshake = start_workspace_state_stream_with_hashes_core(
            test_emitter(),
            root.clone(),
            true,
            Some(tree_hash.clone()),
            Some(git_hash.clone()),
        )
        .await
        .expect("second cold start with matching hashes");
        assert!(handshake.full);
        assert!(handshake.tree_unchanged);
        assert!(handshake.git_unchanged);
        assert!(handshake.tree_snapshot.is_none());
        assert!(handshake.git_snapshot.is_none());
        assert_eq!(handshake.tree_hash.as_deref(), Some(tree_hash.as_str()));
        let handshake_bytes = serde_json::to_vec(&handshake).unwrap().len();
        assert!(
            handshake_bytes < 2 * 1024,
            "AC-B10: cold-start handshake response should be < 2 KB, got {handshake_bytes} bytes"
        );

        stop_workspace_state_stream_core(root.clone(), true)
            .await
            .expect("stop 2");

        // 目录变更后，旧摘要失效并自动下发新整树
        std::fs::write(dir.path().join("newly_added.rs"), "fn main() {}\n").expect("add file");
        let changed = start_workspace_state_stream_with_hashes_core(
            test_emitter(),
            root.clone(),
            true,
            Some(tree_hash),
            Some(git_hash),
        )
        .await
        .expect("cold start after change");
        assert!(!changed.tree_unchanged);
        assert!(changed.tree_snapshot.is_some());

        stop_workspace_state_stream_core(root, true)
            .await
            .expect("stop 3");
    }
}
