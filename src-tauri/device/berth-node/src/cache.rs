//! 每设备磁盘缓存：打开设备 / 项目 / 文件时先显示上次的结果（0 次往返），后台再校验。
//!
//! 键 → 一个文件（文件名是键的 sha256），内容原样存。总大小超过上限时按最久未用（mtime，读取时刷新）淘汰。
//! 缓存可以随时丢：写失败、读到半截都只是少一次「先显示」。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};

/// 默认热数据时间窗：30 天。
pub const DEFAULT_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// 一台设备的缓存目录。
///
/// 派生来源：远端设备权威响应（设备快照与结构化元数据）；
/// 失效方：远端新数据覆盖写（原地 UPSERT）、超过 `max_age` 时间窗自动过期、超过 `cap` 按 LRU 淘汰或调用 `remove`。
pub struct Cache {
    dir: PathBuf,
    cap: u64,
    max_age: Option<Duration>,
}

impl Cache {
    /// `dir` 不存在时在第一次写入时创建；`cap` 是总字节上限。
    pub fn new(dir: impl Into<PathBuf>, cap: u64) -> Self {
        Self {
            dir: dir.into(),
            cap,
            max_age: None,
        }
    }

    /// 附加条目最大存活时间窗（如 30 天），读/写淘汰时自动清理超期冷数据。
    pub fn with_max_age(mut self, max_age: Duration) -> Self {
        self.max_age = Some(max_age);
        self
    }

    fn is_expired(&self, modified: SystemTime, now: SystemTime) -> bool {
        let Some(max_age) = self.max_age else {
            return false;
        };
        now.duration_since(modified)
            .map(|age| age > max_age)
            .unwrap_or(false)
    }

    fn path(&self, key: &str) -> PathBuf {
        let digest = Sha256::digest(key.as_bytes());
        let name: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        self.dir.join(name)
    }

    /// 读一项并刷新它的使用时间；若已超过 `max_age` 时间窗则顺带清理并返回 `None`。
    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        let path = self.path(key);
        let meta = fs::metadata(&path).ok()?;
        let now = SystemTime::now();
        if let Ok(modified) = meta.modified() {
            if self.is_expired(modified, now) {
                let _ = fs::remove_file(&path);
                return None;
            }
        }
        let bytes = fs::read(&path).ok()?;
        if let Ok(file) = fs::File::options().write(true).open(&path) {
            let _ = file.set_modified(now);
        }
        Some(bytes)
    }

    /// 写一项（先写临时文件再改名，读的一方不会看到半截），然后按时间窗与上限淘汰。
    /// 单条载荷超过总上限 `cap` 时拒绝写入，保证单设备总占用永不超限。
    pub fn put(&self, key: &str, bytes: &[u8]) -> io::Result<()> {
        if bytes.len() as u64 > self.cap {
            return Ok(());
        }
        fs::create_dir_all(&self.dir)?;
        let path = self.path(key);
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, bytes)?;
        fs::rename(&tmp, &path)?;
        self.evict(&path)
    }

    /// 删一项。
    pub fn remove(&self, key: &str) {
        let _ = fs::remove_file(self.path(key));
    }

    fn evict(&self, keep: &Path) -> io::Result<()> {
        let now = SystemTime::now();
        let mut files: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
        for entry in fs::read_dir(&self.dir)?.filter_map(Result::ok) {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let path = entry.path();
            if path != keep && self.is_expired(modified, now) {
                let _ = fs::remove_file(&path);
                continue;
            }
            files.push((modified, meta.len(), path));
        }
        let mut total: u64 = files.iter().map(|(_, len, _)| len).sum();
        files.sort();
        for (_, len, path) in files {
            if total <= self.cap {
                break;
            }
            if path != keep {
                let _ = fs::remove_file(&path);
                total -= len;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evicts_least_recently_used_past_the_cap() {
        let dir = std::env::temp_dir().join(format!("berth-cache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cache = Cache::new(&dir, 250);
        let old = SystemTime::now() - std::time::Duration::from_secs(60);
        for key in ["a", "b"] {
            cache.put(key, &[0; 100]).unwrap();
            fs::File::options()
                .write(true)
                .open(cache.path(key))
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        // 读过的 a 变成最近使用；写入 c 超出上限时淘汰 b。
        assert_eq!(cache.get("a").unwrap().len(), 100);
        cache.put("c", &[1; 100]).unwrap();
        assert!(cache.get("b").is_none());
        assert!(cache.get("a").is_some());
        assert_eq!(cache.get("c").unwrap(), [1; 100]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn enforces_max_age_and_rejects_oversized_entries() {
        let dir = std::env::temp_dir().join(format!("berth-cache-age-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cache = Cache::new(&dir, 128).with_max_age(Duration::from_secs(60));

        // 超过单设备总上限的条目直接拒绝写入，保证永不超限
        cache.put("huge", &[9; 256]).unwrap();
        assert!(cache.get("huge").is_none());

        // 超过时间窗的条目在读取时自动过期失效
        cache.put("stale", &[2; 32]).unwrap();
        let expired = SystemTime::now() - Duration::from_secs(120);
        fs::File::options()
            .write(true)
            .open(cache.path("stale"))
            .unwrap()
            .set_modified(expired)
            .unwrap();
        assert!(cache.get("stale").is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
