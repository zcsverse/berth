//! 纯内存 LRU 虚拟文件系统缓存。
//!
//! ## 派生来源与失效契约
//! - **权威来源**：节点 B 磁盘（经 [`crate::vfs::VfsBackend`] 拉取的 `VfsStatInfo`、`VfsDirEntry` 与文件字节）。
//! - **失效方（共 3 条）**：
//!   1. 本地经 [`crate::vfs::VfsEngine::write`] / [`crate::vfs::VfsEngine::mutate`] 成功后，立即更新或淘汰目标路径与父目录 `readdir` 缓存；
//!   2. 远端命令结束 `RemoteExecExit` 返回 `changed_paths`（逐条淘汰目标及父目录）或 `truncated_changes == true`（全量清空）；
//!   3. 元数据 TTL（默认 2 秒）自然过期后下次访问懒刷新，文件读缓存命中时若 `etag` 变化则立即失效重拉。

use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, Instant};

use berth_node::api::{VfsDirEntry, VfsStatInfo};

/// 默认元数据缓存上限（`stat` 与 `readdir` 条目合计）。
pub const DEFAULT_MAX_META_ENTRIES: usize = 50_000;
/// 默认文件内容缓存总字节上限（32 MiB）。
pub const DEFAULT_MAX_CONTENT_BYTES: usize = 32 * 1024 * 1024;
/// 默认单个允许进入缓存的常规文件大小上限（1 MiB）；超过该大小直接流式透传不入缓存。
pub const DEFAULT_MAX_CACHED_FILE_BYTES: usize = 1024 * 1024;
/// 默认元数据 TTL（2 秒）。
pub const DEFAULT_META_TTL: Duration = Duration::from_secs(2);

/// 缓存配置参数。
#[derive(Debug, Clone, Copy)]
pub struct VfsCacheConfig {
    /// 元数据条目上限（默认 50,000）。
    pub max_meta_entries: usize,
    /// 文件内容缓存总字节数上限（默认 32 MiB）。
    pub max_content_bytes: usize,
    /// 单个允许缓存的文件最大字节数（默认 1 MiB）。
    pub max_cached_file_bytes: usize,
    /// 元数据 TTL（默认 2 秒）。
    pub meta_ttl: Duration,
}

impl Default for VfsCacheConfig {
    fn default() -> Self {
        Self {
            max_meta_entries: DEFAULT_MAX_META_ENTRIES,
            max_content_bytes: DEFAULT_MAX_CONTENT_BYTES,
            max_cached_file_bytes: DEFAULT_MAX_CACHED_FILE_BYTES,
            meta_ttl: DEFAULT_META_TTL,
        }
    }
}

/// 缓存统计快照（用于诊断与测试断言）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VfsCacheStats {
    /// 当前缓存的 `stat` 条目数。
    pub stat_entries: usize,
    /// 当前缓存的 `readdir` 条目数。
    pub readdir_entries: usize,
    /// 当前缓存的文件内容条目数。
    pub content_entries: usize,
    /// 当前缓存的文件内容总字节数。
    pub content_bytes: usize,
}

#[derive(Debug, Clone)]
struct TimedEntry<V> {
    value: V,
    inserted_at: Instant,
    seq: u64,
}

#[derive(Debug, Clone)]
struct ContentEntry {
    etag: String,
    bytes: Vec<u8>,
    seq: u64,
}

/// 轻量级有序 LRU 映射（基于访问序号，无 `unsafe`、零外部依赖）。
#[derive(Debug)]
struct LruTable<V> {
    map: HashMap<String, TimedEntry<V>>,
    order: BTreeMap<u64, String>,
}

impl<V> Default for LruTable<V> {
    fn default() -> Self {
        Self {
            map: HashMap::new(),
            order: BTreeMap::new(),
        }
    }
}

impl<V: Clone> LruTable<V> {
    fn len(&self) -> usize {
        self.map.len()
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
    }

    fn remove(&mut self, key: &str) -> bool {
        if let Some(old) = self.map.remove(key) {
            self.order.remove(&old.seq);
            true
        } else {
            false
        }
    }

    fn get(&mut self, key: &str, now: Instant, ttl: Duration, seq_gen: &mut u64) -> Option<V> {
        let entry = self.map.get_mut(key)?;
        if now.saturating_duration_since(entry.inserted_at) >= ttl {
            let old_seq = entry.seq;
            self.map.remove(key);
            self.order.remove(&old_seq);
            return None;
        }
        let old_seq = entry.seq;
        *seq_gen += 1;
        let new_seq = *seq_gen;
        entry.seq = new_seq;
        let value = entry.value.clone();
        self.order.remove(&old_seq);
        self.order.insert(new_seq, key.to_owned());
        Some(value)
    }

    fn put(&mut self, key: String, value: V, now: Instant, seq_gen: &mut u64) {
        if let Some(old) = self.map.remove(&key) {
            self.order.remove(&old.seq);
        }
        *seq_gen += 1;
        let seq = *seq_gen;
        self.order.insert(seq, key.clone());
        self.map.insert(
            key,
            TimedEntry {
                value,
                inserted_at: now,
                seq,
            },
        );
    }

    fn evict_oldest(&mut self) -> bool {
        let Some((_, oldest_key)) = self.order.pop_first() else {
            return false;
        };
        self.map.remove(&oldest_key);
        true
    }
}

/// 纯内存 VFS 缓存：统一管理元数据（`stat` + `readdir`）与小文件内容 LRU。
#[derive(Debug)]
pub struct VfsCache {
    config: VfsCacheConfig,
    seq: u64,
    stats: LruTable<VfsStatInfo>,
    readdirs: LruTable<Vec<VfsDirEntry>>,
    contents: HashMap<String, ContentEntry>,
    content_order: BTreeMap<u64, String>,
    content_bytes: usize,
}

impl VfsCache {
    /// 使用默认配置（50,000 元数据条 + 32 MiB 内容 + 1 MiB 单文件上限 + 2s TTL）新建缓存。
    pub fn new() -> Self {
        Self::with_config(VfsCacheConfig::default())
    }

    /// 使用指定配置新建缓存。
    pub fn with_config(config: VfsCacheConfig) -> Self {
        Self {
            config,
            seq: 0,
            stats: LruTable::default(),
            readdirs: LruTable::default(),
            contents: HashMap::new(),
            content_order: BTreeMap::new(),
            content_bytes: 0,
        }
    }

    /// 返回当前缓存配置。
    pub fn config(&self) -> VfsCacheConfig {
        self.config
    }

    /// 返回当前缓存占用统计。
    pub fn stats(&self) -> VfsCacheStats {
        VfsCacheStats {
            stat_entries: self.stats.len(),
            readdir_entries: self.readdirs.len(),
            content_entries: self.contents.len(),
            content_bytes: self.content_bytes,
        }
    }

    /// 查询未过期的 `stat` 缓存。
    pub fn get_stat(&mut self, path: &str) -> Option<VfsStatInfo> {
        self.get_stat_at(path, Instant::now())
    }

    /// 按指定时间戳查询 `stat` 缓存（便于确定性单元测试）。
    pub fn get_stat_at(&mut self, path: &str, now: Instant) -> Option<VfsStatInfo> {
        let key = normalize_cache_key(path);
        self.stats
            .get(&key, now, self.config.meta_ttl, &mut self.seq)
    }

    /// 写入 `stat` 缓存；若超出元数据条目上限则按 LRU 淘汰最久未用条目。
    pub fn put_stat(&mut self, path: &str, info: VfsStatInfo) {
        self.put_stat_at(path, info, Instant::now());
    }

    /// 按指定时间戳写入 `stat` 缓存。
    pub fn put_stat_at(&mut self, path: &str, info: VfsStatInfo, now: Instant) {
        if self.config.max_meta_entries == 0 {
            return;
        }
        let key = normalize_cache_key(path);
        self.stats.put(key, info, now, &mut self.seq);
        self.enforce_meta_limit();
    }

    /// 查询未过期的 `readdir` 缓存。
    pub fn get_readdir(&mut self, dir: &str) -> Option<Vec<VfsDirEntry>> {
        self.get_readdir_at(dir, Instant::now())
    }

    /// 按指定时间戳查询 `readdir` 缓存。
    pub fn get_readdir_at(&mut self, dir: &str, now: Instant) -> Option<Vec<VfsDirEntry>> {
        let key = normalize_cache_key(dir);
        self.readdirs
            .get(&key, now, self.config.meta_ttl, &mut self.seq)
    }

    /// 写入 `readdir` 缓存；若超出元数据条目上限则按 LRU 淘汰。
    pub fn put_readdir(&mut self, dir: &str, entries: Vec<VfsDirEntry>) {
        self.put_readdir_at(dir, entries, Instant::now());
    }

    /// 按指定时间戳写入 `readdir` 缓存。
    pub fn put_readdir_at(&mut self, dir: &str, entries: Vec<VfsDirEntry>, now: Instant) {
        if self.config.max_meta_entries == 0 {
            return;
        }
        let key = normalize_cache_key(dir);
        self.readdirs.put(key, entries, now, &mut self.seq);
        self.enforce_meta_limit();
    }

    /// 查询文件内容缓存并校验 `etag`；若 `etag` 不一致则立即淘汰旧条目并返回 `None`。
    pub fn get_content(&mut self, path: &str, expected_etag: &str) -> Option<Vec<u8>> {
        let key = normalize_cache_key(path);
        let etag_matches = self
            .contents
            .get(&key)
            .map(|entry| entry.etag == expected_etag)?;
        if !etag_matches {
            self.remove_content_key(&key);
            return None;
        }
        let entry = self.contents.get_mut(&key)?;
        let old_seq = entry.seq;
        self.seq += 1;
        let new_seq = self.seq;
        entry.seq = new_seq;
        let bytes = entry.bytes.clone();
        self.content_order.remove(&old_seq);
        self.content_order.insert(new_seq, key);
        Some(bytes)
    }

    /// 写入完整文件内容缓存；超过单文件上限（默认 1 MiB）或总容量上限时自动跳过不入缓存。
    pub fn put_content(&mut self, path: &str, etag: String, bytes: Vec<u8>) {
        let size = bytes.len();
        if size > self.config.max_cached_file_bytes || size > self.config.max_content_bytes {
            return;
        }
        let key = normalize_cache_key(path);
        self.remove_content_key(&key);

        while self.content_bytes + size > self.config.max_content_bytes {
            let Some((_, oldest_key)) = self.content_order.pop_first() else {
                break;
            };
            if let Some(removed) = self.contents.remove(&oldest_key) {
                self.content_bytes = self.content_bytes.saturating_sub(removed.bytes.len());
            }
        }

        self.seq += 1;
        let seq = self.seq;
        self.content_bytes += size;
        self.content_order.insert(seq, key.clone());
        self.contents.insert(
            key,
            ContentEntry {
                etag,
                bytes,
                seq,
            },
        );
    }

    /// 仅淘汰指定路径的文件内容缓存（常用于写入后更新元数据但淘汰旧内容）。
    pub fn invalidate_content(&mut self, path: &str) {
        let key = normalize_cache_key(path);
        self.remove_content_key(&key);
    }

    /// 精准淘汰单个路径的 `stat`、`readdir`、`content` 以及其父目录的 `readdir` 缓存。
    pub fn invalidate_path(&mut self, path: &str) {
        let key = normalize_cache_key(path);
        self.stats.remove(&key);
        self.readdirs.remove(&key);
        self.remove_content_key(&key);
        if let Some(parent) = parent_cache_key(&key) {
            self.readdirs.remove(&parent);
        }
    }

    /// 仅淘汰指定路径的父目录 `readdir` 缓存。
    pub fn invalidate_parent_readdir(&mut self, path: &str) {
        let key = normalize_cache_key(path);
        if let Some(parent) = parent_cache_key(&key) {
            self.readdirs.remove(&parent);
        }
    }

    /// 批量淘汰多条路径及其父目录 `readdir` 缓存。
    pub fn invalidate_paths<S: AsRef<str>>(&mut self, paths: &[S]) {
        for path in paths {
            self.invalidate_path(path.as_ref());
        }
    }

    /// 全量清空所有元数据与文件内容缓存（用于 `truncated_changes == true` 或卸载清理）。
    pub fn clear_all(&mut self) {
        self.stats.clear();
        self.readdirs.clear();
        self.contents.clear();
        self.content_order.clear();
        self.content_bytes = 0;
    }

    fn remove_content_key(&mut self, key: &str) {
        if let Some(old) = self.contents.remove(key) {
            self.content_order.remove(&old.seq);
            self.content_bytes = self.content_bytes.saturating_sub(old.bytes.len());
        }
    }

    fn enforce_meta_limit(&mut self) {
        while self.stats.len() + self.readdirs.len() > self.config.max_meta_entries {
            let oldest_stat = self.stats.order.keys().next().copied();
            let oldest_dir = self.readdirs.order.keys().next().copied();
            match (oldest_stat, oldest_dir) {
                (Some(s), Some(d)) if s <= d => {
                    self.stats.evict_oldest();
                }
                (Some(_), Some(_)) => {
                    self.readdirs.evict_oldest();
                }
                (Some(_), None) => {
                    self.stats.evict_oldest();
                }
                (None, Some(_)) => {
                    self.readdirs.evict_oldest();
                }
                (None, None) => break,
            }
        }
    }
}

impl Default for VfsCache {
    fn default() -> Self {
        Self::new()
    }
}

/// 规范化缓存键：去掉非根目录的尾随分隔符，统一匹配精度。
pub(crate) fn normalize_cache_key(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() && path.starts_with('/') {
        return "/".to_owned();
    }
    // Windows 盘符根如 `C:\` 保留尾随反斜杠。
    let bytes = trimmed.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return format!("{trimmed}\\");
    }
    trimmed.to_owned()
}

/// 计算缓存键的父目录键（兼容 `/` 与 `\`）。
pub(crate) fn parent_cache_key(norm_key: &str) -> Option<String> {
    if norm_key == "/" {
        return None;
    }
    let bytes = norm_key.as_bytes();
    if bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return None;
    }
    let pos = norm_key.rfind(['/', '\\'])?;
    if pos == 0 {
        return Some("/".to_owned());
    }
    let prefix = &norm_key[..pos];
    let pbytes = prefix.as_bytes();
    if pbytes.len() == 2 && pbytes[0].is_ascii_alphabetic() && pbytes[1] == b':' {
        return Some(format!("{prefix}\\"));
    }
    Some(prefix.to_owned())
}
