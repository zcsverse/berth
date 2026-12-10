//! 虚拟文件系统核心引擎（`VfsBackend` + `VfsCache` + 6 秒硬超时 + 失效通知钩子）。

pub mod cache;
pub mod client;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use berth_node::api::{VfsDirEntry, VfsEntryKind, VfsMutateOp, VfsStatInfo};
use serde::{Deserialize, Serialize};

use crate::vfs::cache::{normalize_cache_key, VfsCache, VfsCacheConfig, VfsCacheStats};
use crate::RemoteEnvError;

/// 所有跨网 VFS RPC 的默认硬超时（6 秒），防止断网时阻塞 OS 内核线程。
pub const DEFAULT_VFS_RPC_TIMEOUT: Duration = Duration::from_secs(6);

/// 目录树元数据快照中的单个条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VfsTreeEntry {
    /// 相对于 `root` 的正斜杠相对路径。
    pub path: String,
    /// 条目元数据。
    pub stat: VfsStatInfo,
}

/// 节点 B `VfsTreeSnapshot` 响应体。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VfsTreeSnapshot {
    /// 节点 B 规范化后的根目录绝对路径。
    pub root: String,
    /// 扫描到的条目列表。
    #[serde(default)]
    pub entries: Vec<VfsTreeEntry>,
    /// 是否达到条目上限而截断。
    #[serde(default)]
    pub truncated: bool,
}

/// 远端虚拟文件系统后端抽象（生产环境由 [`client::NodeVfsBackend`] 实现，测试可用内存 Mock）。
#[async_trait]
pub trait VfsBackend: Send + Sync {
    /// 查询远端路径元数据。
    async fn stat(&self, path: &str) -> Result<VfsStatInfo, RemoteEnvError>;

    /// 列出远端目录的直接子条目。
    async fn readdir(&self, path: &str) -> Result<Vec<VfsDirEntry>, RemoteEnvError>;

    /// 采集远端目录树元数据快照（挂载预热用）。
    async fn tree_snapshot(
        &self,
        root: &str,
        ignores: &[String],
        max_entries: Option<usize>,
    ) -> Result<VfsTreeSnapshot, RemoteEnvError>;

    /// 按偏移读取远端文件原始字节。
    async fn read(&self, path: &str, offset: u64, len: u32) -> Result<Vec<u8>, RemoteEnvError>;

    /// 写入远端文件原始字节，返回写入后最新元数据。
    async fn write(
        &self,
        path: &str,
        offset: u64,
        truncate: bool,
        data: &[u8],
    ) -> Result<VfsStatInfo, RemoteEnvError>;

    /// 执行创建、建目录、删除、重命名、改权限、截断等变更操作。
    async fn mutate(&self, op: VfsMutateOp) -> Result<Option<VfsStatInfo>, RemoteEnvError>;
}

/// 缓存失效下游回调接口：供平台虚拟挂载驱动（如 Linux FUSE `notify_inval`）接入。
pub trait InvalidationHook: Send + Sync {
    /// 通知指定相对路径（相对于 `remote_root`）发生变更。
    fn on_invalidate_paths(&self, rel_paths: &[String]);

    /// 通知整个挂载根目录下的缓存全部失效。
    fn on_invalidate_all(&self);
}

/// 透明远程 VFS 引擎：组合 [`VfsBackend`]、纯内存 [`VfsCache`]、统一硬超时与内核失效回调。
pub struct VfsEngine {
    remote_root: String,
    backend: Arc<dyn VfsBackend>,
    cache: Mutex<VfsCache>,
    rpc_timeout: Duration,
    hook: RwLock<Option<Arc<dyn InvalidationHook>>>,
}

impl VfsEngine {
    /// 使用默认缓存配置与 6 秒硬超时创建引擎。
    pub fn new(remote_root: impl Into<String>, backend: Arc<dyn VfsBackend>) -> Self {
        Self::with_options(
            remote_root,
            backend,
            VfsCacheConfig::default(),
            DEFAULT_VFS_RPC_TIMEOUT,
        )
    }

    /// 使用自定义缓存配置与 RPC 硬超时创建引擎。
    pub fn with_options(
        remote_root: impl Into<String>,
        backend: Arc<dyn VfsBackend>,
        cache_config: VfsCacheConfig,
        rpc_timeout: Duration,
    ) -> Self {
        Self {
            remote_root: normalize_cache_key(&remote_root.into()),
            backend,
            cache: Mutex::new(VfsCache::with_config(cache_config)),
            rpc_timeout,
            hook: RwLock::new(None),
        }
    }

    /// 返回该引擎绑定的远端项目根目录。
    pub fn remote_root(&self) -> &str {
        &self.remote_root
    }

    /// 挂载或替换下游内核失效回调。
    pub fn set_invalidation_hook(&self, hook: Option<Arc<dyn InvalidationHook>>) {
        *self.hook.write().expect("invalidation hook lock") = hook;
    }

    /// 返回当前纯内存缓存统计快照。
    pub fn cache_stats(&self) -> VfsCacheStats {
        self.cache.lock().expect("vfs cache lock").stats()
    }

    /// 查询元数据（优先命中 2 秒 TTL 内存缓存，未命中则经 6 秒硬超时访问远端）。
    pub async fn stat(&self, path: &str) -> Result<VfsStatInfo, RemoteEnvError> {
        if let Some(hit) = self.cache.lock().expect("vfs cache lock").get_stat(path) {
            return Ok(hit);
        }
        let info = self.with_timeout("vfs_stat", self.backend.stat(path)).await?;
        self.cache
            .lock()
            .expect("vfs cache lock")
            .put_stat(path, info.clone());
        Ok(info)
    }

    /// 读取目录列表（优先命中 2 秒 TTL 内存缓存，并顺带回填各子条目 `stat` 缓存）。
    pub async fn readdir(&self, path: &str) -> Result<Vec<VfsDirEntry>, RemoteEnvError> {
        if let Some(hit) = self.cache.lock().expect("vfs cache lock").get_readdir(path) {
            return Ok(hit);
        }
        let entries = self
            .with_timeout("vfs_readdir", self.backend.readdir(path))
            .await?;
        let mut cache = self.cache.lock().expect("vfs cache lock");
        cache.put_readdir(path, entries.clone());
        for entry in &entries {
            let child_path = join_remote_path(path, &entry.name);
            cache.put_stat(&child_path, entry.stat.clone());
        }
        Ok(entries)
    }

    /// 读取文件内容：
    /// - 常规文件且总大小 ≤ 单文件缓存上限（默认 1 MiB）：按最新 `etag` 查/写纯内存内容缓存后切片返回；
    /// - 大文件（> 1 MiB）或非常规文件：直接流式透传 `backend.read`，绝不进入内存缓存。
    pub async fn read(
        &self,
        path: &str,
        offset: u64,
        len: u32,
    ) -> Result<Vec<u8>, RemoteEnvError> {
        if len == 0 {
            return Ok(Vec::new());
        }
        let stat = self.stat(path).await?;
        let max_cached = self
            .cache
            .lock()
            .expect("vfs cache lock")
            .config()
            .max_cached_file_bytes as u64;

        if stat.kind == VfsEntryKind::File && stat.size <= max_cached {
            if let Some(cached) = self
                .cache
                .lock()
                .expect("vfs cache lock")
                .get_content(path, &stat.etag)
            {
                return Ok(slice_bytes(&cached, offset, len));
            }
            let full = if stat.size == 0 {
                Vec::new()
            } else {
                self.with_timeout("vfs_read", self.backend.read(path, 0, stat.size as u32))
                    .await?
            };
            self.cache.lock().expect("vfs cache lock").put_content(
                path,
                stat.etag.clone(),
                full.clone(),
            );
            return Ok(slice_bytes(&full, offset, len));
        }

        // 大文件直通远端，不入内存缓存。
        self.with_timeout("vfs_read", self.backend.read(path, offset, len))
            .await
    }

    /// 写入文件：成功后立即更新目标路径 `stat`、淘汰旧内容与父目录 `readdir` 缓存，并通知挂载钩子。
    pub async fn write(
        &self,
        path: &str,
        offset: u64,
        truncate: bool,
        data: &[u8],
    ) -> Result<VfsStatInfo, RemoteEnvError> {
        let stat = self
            .with_timeout(
                "vfs_write",
                self.backend.write(path, offset, truncate, data),
            )
            .await?;
        {
            let mut cache = self.cache.lock().expect("vfs cache lock");
            cache.invalidate_content(path);
            cache.put_stat(path, stat.clone());
            cache.invalidate_parent_readdir(path);
        }
        self.notify_abs_paths(&[path]);
        Ok(stat)
    }

    /// 执行文件系统元数据变更：成功后淘汰受影响路径及其父目录缓存，并通知挂载钩子。
    pub async fn mutate(&self, op: VfsMutateOp) -> Result<Option<VfsStatInfo>, RemoteEnvError> {
        let affected = mutate_affected_paths(&op);
        let result = self
            .with_timeout("vfs_mutate", self.backend.mutate(op))
            .await?;
        {
            let mut cache = self.cache.lock().expect("vfs cache lock");
            for path in &affected {
                cache.invalidate_path(path);
            }
            if let (Some(stat), Some(primary)) = (&result, affected.last()) {
                cache.put_stat(primary, stat.clone());
            }
        }
        let refs: Vec<&str> = affected.iter().map(String::as_str).collect();
        self.notify_abs_paths(&refs);
        Ok(result)
    }

    /// 挂载后预热目录树元数据快照：将全部 `stat` 写入缓存；未截断时同时填充各目录 `readdir` 缓存。
    pub async fn warm_tree_snapshot(
        &self,
        ignores: &[String],
        max_entries: Option<usize>,
    ) -> Result<VfsTreeSnapshot, RemoteEnvError> {
        let snap = self
            .with_timeout(
                "vfs_tree_snapshot",
                self.backend
                    .tree_snapshot(&self.remote_root, ignores, max_entries),
            )
            .await?;

        let mut by_parent: BTreeMap<String, Vec<VfsDirEntry>> = BTreeMap::new();
        {
            let mut cache = self.cache.lock().expect("vfs cache lock");
            for entry in &snap.entries {
                let abs = join_remote_path(&self.remote_root, &entry.path);
                cache.put_stat(&abs, entry.stat.clone());
                if !snap.truncated {
                    let (parent_abs, name) = match entry.path.rsplit_once('/') {
                        Some((dir, name)) => (join_remote_path(&self.remote_root, dir), name),
                        None => (self.remote_root.clone(), entry.path.as_str()),
                    };
                    by_parent
                        .entry(parent_abs)
                        .or_default()
                        .push(VfsDirEntry {
                            name: name.to_owned(),
                            stat: entry.stat.clone(),
                        });
                }
            }
            if !snap.truncated {
                for (dir_abs, mut entries) in by_parent {
                    entries.sort_by(|a, b| a.name.cmp(&b.name));
                    cache.put_readdir(&dir_abs, entries);
                }
            }
        }
        Ok(snap)
    }

    /// 远端命令结束后的强一致缓存失效闭环：
    /// - `truncated == true`：直接清空全部缓存并触发 `on_invalidate_all`；
    /// - 否则：批量淘汰 `changed_paths` 及其父目录缓存并触发 `on_invalidate_paths`。
    pub fn invalidate_after_exec(&self, changed_paths: &[String], truncated: bool) {
        if truncated {
            self.cache.lock().expect("vfs cache lock").clear_all();
            if let Some(hook) = self.hook.read().expect("invalidation hook lock").clone() {
                hook.on_invalidate_all();
            }
            return;
        }
        if changed_paths.is_empty() {
            return;
        }
        let abs_paths: Vec<String> = changed_paths
            .iter()
            .map(|rel| join_remote_path(&self.remote_root, rel))
            .collect();
        self.cache
            .lock()
            .expect("vfs cache lock")
            .invalidate_paths(&abs_paths);
        if let Some(hook) = self.hook.read().expect("invalidation hook lock").clone() {
            hook.on_invalidate_paths(changed_paths);
        }
    }

    /// 全量清空缓存并通知下游挂载驱动。
    pub fn clear_cache(&self) {
        self.cache.lock().expect("vfs cache lock").clear_all();
        if let Some(hook) = self.hook.read().expect("invalidation hook lock").clone() {
            hook.on_invalidate_all();
        }
    }

    async fn with_timeout<F, T>(&self, op_name: &str, fut: F) -> Result<T, RemoteEnvError>
    where
        F: std::future::Future<Output = Result<T, RemoteEnvError>>,
    {
        tokio::time::timeout(self.rpc_timeout, fut)
            .await
            .map_err(|_| {
                RemoteEnvError::Timeout(format!(
                    "{op_name} exceeded {}ms",
                    self.rpc_timeout.as_millis()
                ))
            })?
    }

    fn notify_abs_paths(&self, abs_paths: &[&str]) {
        let Some(hook) = self.hook.read().expect("invalidation hook lock").clone() else {
            return;
        };
        let rels: Vec<String> = abs_paths
            .iter()
            .map(|abs| to_relative_key(&self.remote_root, abs))
            .collect();
        if !rels.is_empty() {
            hook.on_invalidate_paths(&rels);
        }
    }
}

fn slice_bytes(data: &[u8], offset: u64, len: u32) -> Vec<u8> {
    let start = usize::try_from(offset).unwrap_or(usize::MAX);
    if start >= data.len() {
        return Vec::new();
    }
    let end = start.saturating_add(len as usize).min(data.len());
    data[start..end].to_vec()
}

fn mutate_affected_paths(op: &VfsMutateOp) -> Vec<String> {
    match op {
        VfsMutateOp::Create { path, .. }
        | VfsMutateOp::Mkdir { path, .. }
        | VfsMutateOp::Unlink { path }
        | VfsMutateOp::Rmdir { path }
        | VfsMutateOp::Chmod { path, .. }
        | VfsMutateOp::Truncate { path, .. } => vec![path.clone()],
        VfsMutateOp::Rename { from, to, .. } => vec![from.clone(), to.clone()],
    }
}

fn join_remote_path(base: &str, rel: &str) -> String {
    let rel_clean = rel.trim_start_matches(['/', '\\']);
    if rel_clean.is_empty() {
        return base.to_owned();
    }
    let sep = if base.contains('\\') { '\\' } else { '/' };
    let converted: String = rel_clean
        .chars()
        .map(|c| if c == '/' || c == '\\' { sep } else { c })
        .collect();
    if base.ends_with('/') || base.ends_with('\\') {
        format!("{base}{converted}")
    } else {
        format!("{base}{sep}{converted}")
    }
}

fn to_relative_key(root: &str, abs: &str) -> String {
    let norm_root = normalize_cache_key(root).replace('\\', "/");
    let norm_abs = normalize_cache_key(abs).replace('\\', "/");
    if let Some(rest) = norm_abs.strip_prefix(&norm_root) {
        return rest.trim_start_matches('/').to_owned();
    }
    norm_abs
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;

    use super::*;

    struct MockBackend {
        files: Mutex<HashMap<String, (VfsStatInfo, Vec<u8>)>>,
        dirs: Mutex<HashMap<String, Vec<VfsDirEntry>>>,
        stat_calls: AtomicUsize,
        read_calls: AtomicUsize,
        readdir_calls: AtomicUsize,
        delay: Duration,
    }

    impl MockBackend {
        fn new() -> Self {
            Self {
                files: Mutex::new(HashMap::new()),
                dirs: Mutex::new(HashMap::new()),
                stat_calls: AtomicUsize::new(0),
                read_calls: AtomicUsize::new(0),
                readdir_calls: AtomicUsize::new(0),
                delay: Duration::ZERO,
            }
        }

        fn with_delay(delay: Duration) -> Self {
            Self {
                delay,
                ..Self::new()
            }
        }

        fn insert_file(&self, path: &str, content: Vec<u8>, etag: &str) {
            let stat = VfsStatInfo {
                kind: VfsEntryKind::File,
                size: content.len() as u64,
                mode: 0o644,
                mtime_ns: 1_000,
                inode: 42,
                etag: etag.to_owned(),
                symlink_target: None,
            };
            self.files
                .lock()
                .unwrap()
                .insert(path.to_owned(), (stat, content));
        }

        fn insert_dir(&self, path: &str, entries: Vec<VfsDirEntry>) {
            self.dirs.lock().unwrap().insert(path.to_owned(), entries);
        }
    }

    #[async_trait]
    impl VfsBackend for MockBackend {
        async fn stat(&self, path: &str) -> Result<VfsStatInfo, RemoteEnvError> {
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            self.stat_calls.fetch_add(1, Ordering::SeqCst);
            let files = self.files.lock().unwrap();
            if let Some((stat, _)) = files.get(path) {
                return Ok(stat.clone());
            }
            Err(RemoteEnvError::Api(berth_node::api::ApiError::new(
                "not_found",
                format!("missing: {path}"),
            )))
        }

        async fn readdir(&self, path: &str) -> Result<Vec<VfsDirEntry>, RemoteEnvError> {
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            self.readdir_calls.fetch_add(1, Ordering::SeqCst);
            let dirs = self.dirs.lock().unwrap();
            Ok(dirs.get(path).cloned().unwrap_or_default())
        }

        async fn tree_snapshot(
            &self,
            root: &str,
            _ignores: &[String],
            _max_entries: Option<usize>,
        ) -> Result<VfsTreeSnapshot, RemoteEnvError> {
            let files = self.files.lock().unwrap();
            let mut entries = Vec::new();
            for (path, (stat, _)) in files.iter() {
                if let Some(rel) = path.strip_prefix(root) {
                    entries.push(VfsTreeEntry {
                        path: rel.trim_start_matches('/').to_owned(),
                        stat: stat.clone(),
                    });
                }
            }
            Ok(VfsTreeSnapshot {
                root: root.to_owned(),
                entries,
                truncated: false,
            })
        }

        async fn read(&self, path: &str, offset: u64, len: u32) -> Result<Vec<u8>, RemoteEnvError> {
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            self.read_calls.fetch_add(1, Ordering::SeqCst);
            let files = self.files.lock().unwrap();
            let (_, data) = files.get(path).ok_or_else(|| {
                RemoteEnvError::Api(berth_node::api::ApiError::new("not_found", "missing"))
            })?;
            Ok(slice_bytes(data, offset, len))
        }

        async fn write(
            &self,
            path: &str,
            offset: u64,
            truncate: bool,
            data: &[u8],
        ) -> Result<VfsStatInfo, RemoteEnvError> {
            let mut files = self.files.lock().unwrap();
            let entry = files.entry(path.to_owned()).or_insert_with(|| {
                (
                    VfsStatInfo {
                        kind: VfsEntryKind::File,
                        size: 0,
                        mode: 0o644,
                        mtime_ns: 1_000,
                        inode: 42,
                        etag: "0:1000".to_owned(),
                        symlink_target: None,
                    },
                    Vec::new(),
                )
            });
            if truncate {
                entry.1.clear();
            }
            let start = offset as usize;
            if entry.1.len() < start + data.len() {
                entry.1.resize(start + data.len(), 0);
            }
            entry.1[start..start + data.len()].copy_from_slice(data);
            entry.0.size = entry.1.len() as u64;
            entry.0.mtime_ns += 1;
            entry.0.etag = format!("{}:{}", entry.0.size, entry.0.mtime_ns);
            Ok(entry.0.clone())
        }

        async fn mutate(&self, op: VfsMutateOp) -> Result<Option<VfsStatInfo>, RemoteEnvError> {
            match op {
                VfsMutateOp::Unlink { path } => {
                    self.files.lock().unwrap().remove(&path);
                    Ok(None)
                }
                _ => Ok(None),
            }
        }
    }

    struct RecordingHook {
        paths: Mutex<Vec<Vec<String>>>,
        all_count: AtomicUsize,
    }

    impl RecordingHook {
        fn new() -> Self {
            Self {
                paths: Mutex::new(Vec::new()),
                all_count: AtomicUsize::new(0),
            }
        }
    }

    impl InvalidationHook for RecordingHook {
        fn on_invalidate_paths(&self, rel_paths: &[String]) {
            self.paths.lock().unwrap().push(rel_paths.to_vec());
        }

        fn on_invalidate_all(&self) {
            self.all_count.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn cache_ttl_etag_and_lru_eviction() {
        let mut cache = VfsCache::with_config(VfsCacheConfig {
            max_meta_entries: 2,
            max_content_bytes: 10,
            max_cached_file_bytes: 8,
            meta_ttl: Duration::from_secs(2),
        });

        let t0 = Instant::now();
        let make_stat = |etag: &str| VfsStatInfo {
            kind: VfsEntryKind::File,
            size: 4,
            mode: 0o644,
            mtime_ns: 1,
            inode: 1,
            etag: etag.to_owned(),
            symlink_target: None,
        };

        cache.put_stat_at("/a", make_stat("e1"), t0);
        cache.put_stat_at("/b", make_stat("e2"), t0);
        // 命中 /a 使其变为最新，再插入 /c 应淘汰 /b
        assert!(cache.get_stat_at("/a", t0).is_some());
        cache.put_stat_at("/c", make_stat("e3"), t0);
        assert!(cache.get_stat_at("/b", t0).is_none());
        assert!(cache.get_stat_at("/a", t0).is_some());

        // 超过 2 秒 TTL 失效
        assert!(cache.get_stat_at("/a", t0 + Duration::from_secs(3)).is_none());

        // 内容缓存：etag 匹配命中，不匹配淘汰
        cache.put_content("/a", "v1".into(), b"123456".to_vec());
        assert_eq!(cache.get_content("/a", "v1"), Some(b"123456".to_vec()));
        assert_eq!(cache.get_content("/a", "v2"), None);
        assert_eq!(cache.stats().content_bytes, 0);

        // 超过单文件上限（8 字节）不入缓存
        cache.put_content("/big", "v1".into(), vec![0u8; 9]);
        assert_eq!(cache.stats().content_entries, 0);

        // 内容总容量 LRU 淘汰（上限 10 字节）
        cache.put_content("/x", "v1".into(), vec![1u8; 6]);
        cache.put_content("/y", "v1".into(), vec![2u8; 6]);
        assert!(cache.get_content("/x", "v1").is_none());
        assert_eq!(cache.get_content("/y", "v1"), Some(vec![2u8; 6]));
    }

    #[tokio::test]
    async fn engine_cache_hit_write_invalidation_and_exec_invalidation() {
        let backend = Arc::new(MockBackend::new());
        backend.insert_file("/srv/app/a.txt", b"hello world".to_vec(), "11:1000");
        backend.insert_dir("/srv/app", vec![]);

        let engine = VfsEngine::new("/srv/app", backend.clone());
        let hook = Arc::new(RecordingHook::new());
        engine.set_invalidation_hook(Some(hook.clone()));

        // 首次读取触发 1 次 stat + 1 次 read，二次读取完全命中缓存
        assert_eq!(engine.read("/srv/app/a.txt", 0, 5).await.unwrap(), b"hello");
        assert_eq!(engine.read("/srv/app/a.txt", 6, 5).await.unwrap(), b"world");
        assert_eq!(backend.stat_calls.load(Ordering::SeqCst), 1);
        assert_eq!(backend.read_calls.load(Ordering::SeqCst), 1);

        // 读取父目录进缓存
        let _ = engine.readdir("/srv/app").await.unwrap();
        assert_eq!(backend.readdir_calls.load(Ordering::SeqCst), 1);

        // 写后立即淘汰内容缓存与父目录 readdir，并通知 hook
        engine
            .write("/srv/app/a.txt", 0, true, b"updated")
            .await
            .unwrap();
        assert_eq!(engine.read("/srv/app/a.txt", 0, 16).await.unwrap(), b"updated");
        assert_eq!(backend.read_calls.load(Ordering::SeqCst), 2);
        let _ = engine.readdir("/srv/app").await.unwrap();
        assert_eq!(backend.readdir_calls.load(Ordering::SeqCst), 2);

        // 远端命令 changed_paths 精准失效
        backend.insert_file("/srv/app/a.txt", b"from remote cmd".to_vec(), "15:2000");
        engine.invalidate_after_exec(&["a.txt".to_owned()], false);
        assert_eq!(
            engine.read("/srv/app/a.txt", 0, 32).await.unwrap(),
            b"from remote cmd"
        );
        assert_eq!(backend.stat_calls.load(Ordering::SeqCst), 2);
        assert_eq!(backend.read_calls.load(Ordering::SeqCst), 3);

        // truncated_changes == true 清空全量缓存并回调 on_invalidate_all
        engine.invalidate_after_exec(&[], true);
        assert_eq!(engine.cache_stats().stat_entries, 0);
        assert_eq!(engine.cache_stats().content_entries, 0);
        assert_eq!(hook.all_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn engine_large_file_bypasses_content_cache() {
        let backend = Arc::new(MockBackend::new());
        let big = vec![0xAB; 1024 * 1024 + 64]; // > 1 MiB
        backend.insert_file("/srv/app/big.bin", big, "big:1");

        let engine = VfsEngine::new("/srv/app", backend.clone());
        let chunk = engine.read("/srv/app/big.bin", 0, 1024).await.unwrap();
        assert_eq!(chunk.len(), 1024);
        assert_eq!(engine.cache_stats().content_entries, 0);
        assert_eq!(engine.cache_stats().content_bytes, 0);

        // 再次读取仍直通后端
        let _ = engine.read("/srv/app/big.bin", 1024, 1024).await.unwrap();
        assert_eq!(backend.read_calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn engine_enforces_hard_timeout() {
        let backend = Arc::new(MockBackend::with_delay(Duration::from_millis(200)));
        backend.insert_file("/srv/app/slow.txt", b"slow".to_vec(), "4:1");

        let engine = VfsEngine::with_options(
            "/srv/app",
            backend,
            VfsCacheConfig::default(),
            Duration::from_millis(30),
        );
        let err = engine.stat("/srv/app/slow.txt").await.unwrap_err();
        assert!(err.is_timeout(), "expected timeout error, got {err:?}");
    }
}
