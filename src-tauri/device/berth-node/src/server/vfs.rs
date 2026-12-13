//! 节点 B 侧虚拟文件系统（VFS）服务端实现。
//!
//! 严格复用 [`Scope`] 做项目白名单边界校验：
//! 任何试图越界读取、写入或经符号链接逃逸项目目录的请求均拒绝返回 `forbidden`。

use std::collections::{HashSet, VecDeque};
use std::fs::{self, Metadata, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::api::{self, ApiError, VfsDirEntry, VfsEntryKind, VfsMutateOp, VfsStatInfo};
use super::files::{io_error, Scope};
use serde_json::{json, Value};

/// `VfsTreeSnapshot` 默认跳过的重型目录名。
pub(crate) const DEFAULT_IGNORES: &[&str] = &[".git", "node_modules", "target", ".venv", "dist"];
/// `VfsTreeSnapshot` 默认条目上限，防止超大仓库撑爆节点 A 内存缓存。
const DEFAULT_MAX_ENTRIES: usize = 50_000;

/// 校验路径位于 `scope` 内，但不跟随最后一级符号链接（用于 `VfsStat`、`Unlink`、`Rename` 源路径）。
fn resolve_no_follow(scope: &Scope, raw: &str) -> Result<PathBuf, ApiError> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(ApiError::new("invalid", "path must be absolute"));
    }
    // 若规范化后本身已在 scope 内（包含项目根自身），检查是否最后一级为符号链接。
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(resolved_parent) = scope.resolve(&parent.to_string_lossy(), false) {
            return Ok(resolved_parent.join(name));
        }
    }
    // 处理路径本身就是已注册项目根（父目录不在 scope 内）的情况。
    scope.resolve(raw, false)
}

/// 计算确定性 64 位 FNV-1a 哈希，用作跨进程稳定的虚拟 inode。
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn stable_inode(path: &Path, meta: &Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        let mut buf = [0u8; 16];
        buf[..8].copy_from_slice(&meta.dev().to_le_bytes());
        buf[8..].copy_from_slice(&meta.ino().to_le_bytes());
        fnv1a64(&buf)
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        fnv1a64(path.to_string_lossy().as_bytes())
    }
}

pub(super) fn mtime_ns(meta: &Metadata) -> i64 {
    let Ok(modified) = meta.modified() else {
        return 0;
    };
    match modified.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_nanos()).unwrap_or(i64::MAX),
        Err(err) => -(i64::try_from(err.duration().as_nanos()).unwrap_or(i64::MAX)),
    }
}

fn posix_mode(meta: &Metadata, kind: VfsEntryKind) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = kind;
        meta.mode() & 0o7777
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        match kind {
            VfsEntryKind::Dir => 0o755,
            VfsEntryKind::File | VfsEntryKind::Symlink => 0o644,
        }
    }
}

/// 构造 `VfsStatInfo`；若为符号链接且目标超出 `scope` 范围，将 `symlink_target` 置为 `None`。
fn build_stat_info(scope: &Scope, path: &Path, meta: &Metadata) -> VfsStatInfo {
    let ft = meta.file_type();
    let kind = if ft.is_symlink() {
        VfsEntryKind::Symlink
    } else if ft.is_dir() {
        VfsEntryKind::Dir
    } else {
        VfsEntryKind::File
    };
    let size = meta.len();
    let mtime = mtime_ns(meta);
    let mode = posix_mode(meta, kind);
    let inode = stable_inode(path, meta);
    let etag = format!("{size}:{mtime}");
    let symlink_target = if kind == VfsEntryKind::Symlink {
        fs::read_link(path).ok().and_then(|target| {
            let candidate = if target.is_absolute() {
                target.clone()
            } else {
                path.parent()
                    .map(|p| p.join(&target))
                    .unwrap_or_else(|| target.clone())
            };
            let candidate_str = candidate.to_string_lossy();
            if scope.resolve(&candidate_str, false).is_ok() {
                Some(target.to_string_lossy().into_owned())
            } else {
                None
            }
        })
    } else {
        None
    };

    VfsStatInfo {
        kind,
        size,
        mode,
        mtime_ns: mtime,
        inode,
        etag,
        symlink_target,
    }
}

/// 已解析路径的元数据（不跟随符号链接）。
fn stat_at(scope: &Scope, path: &Path) -> Result<VfsStatInfo, ApiError> {
    let meta = fs::symlink_metadata(path).map_err(|e| io_error(path, e))?;
    Ok(build_stat_info(scope, path, &meta))
}

fn stat_json(scope: &Scope, path: &Path) -> Result<Value, ApiError> {
    serde_json::to_value(stat_at(scope, path)?).map_err(|e| ApiError::new("internal", e.to_string()))
}

/// `VfsStat`：获取路径元数据（不跟随最后一级符号链接）。
pub(crate) fn vfs_stat(scope: &Scope, path: &str) -> Result<VfsStatInfo, ApiError> {
    let resolved = resolve_no_follow(scope, path)?;
    stat_at(scope, &resolved)
}

/// `VfsReaddir`：列出目录直接子条目并按名称排序。
pub(crate) fn vfs_readdir(scope: &Scope, path: &str) -> Result<Vec<VfsDirEntry>, ApiError> {
    let dir = scope.resolve(path, false)?;
    let mut entries = Vec::new();
    for item in fs::read_dir(&dir).map_err(|e| io_error(&dir, e))? {
        let Ok(entry) = item else { continue };
        let entry_path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let stat = build_stat_info(scope, &entry_path, &meta);
        entries.push(VfsDirEntry { name, stat });
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

/// 广度优先遍历 `root`（同层按名排序），跳过 `ignores` 里的目录；`visit` 收到相对路径，返回 `false` 时停止。
pub(super) fn walk(
    root: &Path,
    ignores: &HashSet<&str>,
    mut visit: impl FnMut(&str, &Path, &Metadata) -> bool,
) {
    let mut queue = VecDeque::from([(root.to_path_buf(), String::new())]);
    while let Some((dir, prefix)) = queue.pop_front() {
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<_> = read_dir.filter_map(Result::ok).collect();
        children.sort_by_key(|e| e.file_name());
        for child in children {
            let name = child.file_name().to_string_lossy().into_owned();
            let path = child.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let is_dir = meta.file_type().is_dir();
            if is_dir && ignores.contains(name.as_str()) {
                continue;
            }
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if !visit(&rel, &path, &meta) {
                return;
            }
            if is_dir {
                queue.push_back((path, rel));
            }
        }
    }
}

/// `VfsTreeSnapshot`：广度优先扫描项目目录树，跳过忽略目录并在达到 `max_entries` 时截断。
pub(crate) fn vfs_tree_snapshot(
    scope: &Scope,
    root: &str,
    ignores: &[String],
    max_entries: Option<usize>,
) -> Result<Value, ApiError> {
    let root_path = scope.resolve(root, false)?;
    let limit = max_entries.unwrap_or(DEFAULT_MAX_ENTRIES);
    let ignore_set: HashSet<&str> = if ignores.is_empty() {
        DEFAULT_IGNORES.iter().copied().collect()
    } else {
        ignores.iter().map(String::as_str).collect()
    };

    let mut entries = Vec::new();
    let mut truncated = false;
    walk(&root_path, &ignore_set, |rel, path, meta| {
        if entries.len() >= limit {
            truncated = true;
            return false;
        }
        entries.push(json!({ "path": rel, "stat": build_stat_info(scope, path, meta) }));
        true
    });

    Ok(json!({
        "root": root_path.to_string_lossy(),
        "entries": entries,
        "truncated": truncated,
    }))
}

/// `VfsRead`：按偏移分块读取文件原始字节，单次上限 `MAX_PUT_CHUNK`（1 MiB）。
pub(crate) fn vfs_read(
    scope: &Scope,
    path: &str,
    offset: u64,
    len: u32,
) -> Result<Vec<u8>, ApiError> {
    let file_path = scope.resolve(path, false)?;
    let capped = (len as usize).min(api::MAX_PUT_CHUNK);
    let mut file = fs::File::open(&file_path).map_err(|e| io_error(&file_path, e))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| io_error(&file_path, e))?;
    let mut buf = Vec::with_capacity(capped.min(64 * 1024));
    file.take(capped as u64)
        .read_to_end(&mut buf)
        .map_err(|e| io_error(&file_path, e))?;
    Ok(buf)
}

/// `VfsWrite`：写入原始字节并返回最新 `VfsStatInfo`（含最新 `etag` / `mtime_ns`）。
pub(crate) fn vfs_write(
    scope: &Scope,
    path: &str,
    offset: u64,
    truncate: bool,
    body: &[u8],
) -> Result<VfsStatInfo, ApiError> {
    let file_path = scope.resolve(path, true)?;
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(truncate)
        .open(&file_path)
        .map_err(|e| io_error(&file_path, e))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| io_error(&file_path, e))?;
    file.write_all(body).map_err(|e| io_error(&file_path, e))?;
    file.flush().map_err(|e| io_error(&file_path, e))?;
    stat_at(scope, &file_path)
}

/// `VfsMutate`：执行创建、建目录、删除、重命名、改权限、截断等变更。
pub(crate) fn vfs_mutate(scope: &Scope, op: VfsMutateOp) -> Result<Value, ApiError> {
    match op {
        VfsMutateOp::Create {
            path,
            mode,
            exclusive,
        } => {
            let target = scope.resolve(&path, true)?;
            let mut opts = OpenOptions::new();
            opts.write(true);
            if exclusive {
                opts.create_new(true);
            } else {
                opts.create(true);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(mode & 0o7777);
            }
            #[cfg(not(unix))]
            let _ = mode;
            opts.open(&target).map_err(|e| io_error(&target, e))?;
            stat_json(scope, &target)
        }
        VfsMutateOp::Mkdir { path, mode } => {
            let target = scope.resolve(&path, true)?;
            fs::create_dir(&target).map_err(|e| io_error(&target, e))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&target, fs::Permissions::from_mode(mode & 0o7777));
            }
            #[cfg(not(unix))]
            let _ = mode;
            stat_json(scope, &target)
        }
        VfsMutateOp::Unlink { path } => {
            let target = resolve_no_follow(scope, &path)?;
            fs::remove_file(&target).map_err(|e| io_error(&target, e))?;
            Ok(json!({ "ok": true }))
        }
        VfsMutateOp::Rmdir { path } => {
            let target = scope.resolve(&path, false)?;
            fs::remove_dir(&target).map_err(|e| io_error(&target, e))?;
            Ok(json!({ "ok": true }))
        }
        VfsMutateOp::Rename { from, to, replace } => {
            let from_path = resolve_no_follow(scope, &from)?;
            let to_path = scope.resolve(&to, true)?;
            if !replace && fs::symlink_metadata(&to_path).is_ok() {
                return Err(ApiError::new(
                    "conflict",
                    format!("{} already exists", to_path.display()),
                ));
            }
            fs::rename(&from_path, &to_path).map_err(|e| io_error(&to_path, e))?;
            Ok(json!({ "ok": true }))
        }
        VfsMutateOp::Chmod { path, mode } => {
            let target = scope.resolve(&path, false)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&target, fs::Permissions::from_mode(mode & 0o7777))
                    .map_err(|e| io_error(&target, e))?;
            }
            #[cfg(not(unix))]
            let _ = mode;
            stat_json(scope, &target)
        }
        VfsMutateOp::Truncate { path, size } => {
            let target = scope.resolve(&path, false)?;
            let file = OpenOptions::new()
                .write(true)
                .open(&target)
                .map_err(|e| io_error(&target, e))?;
            file.set_len(size).map_err(|e| io_error(&target, e))?;
            stat_json(scope, &target)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_scope() -> (tempfile::TempDir, Scope, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("proj");
        fs::create_dir(&proj).unwrap();
        let scope = Scope::new([proj.clone()]);
        let proj = fs::canonicalize(proj).unwrap();
        (dir, scope, proj)
    }

    #[test]
    fn vfs_crud_and_scope_boundary() {
        let (dir, scope, proj) = test_scope();
        let file = proj.join("hello.txt");
        let file_s = file.to_string_lossy().to_string();

        // Create & Write & Read
        vfs_mutate(
            &scope,
            VfsMutateOp::Create {
                path: file_s.clone(),
                mode: 0o644,
                exclusive: true,
            },
        )
        .unwrap();
        assert_eq!(
            vfs_mutate(
                &scope,
                VfsMutateOp::Create {
                    path: file_s.clone(),
                    mode: 0o644,
                    exclusive: true,
                },
            )
            .unwrap_err()
            .kind,
            "conflict"
        );

        let stat = vfs_write(&scope, &file_s, 0, true, b"hello world").unwrap();
        assert_eq!(stat.kind, VfsEntryKind::File);
        assert_eq!(stat.size, 11);
        assert_eq!(vfs_read(&scope, &file_s, 6, 100).unwrap(), b"world");

        // Truncate & Readdir
        let stat2 = vfs_mutate(
            &scope,
            VfsMutateOp::Truncate {
                path: file_s.clone(),
                size: 5,
            },
        )
        .unwrap();
        assert_eq!(stat2["size"], 5);

        let entries = vfs_readdir(&scope, &proj.to_string_lossy()).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "hello.txt");

        // Rename & Unlink
        let moved = proj.join("moved.txt").to_string_lossy().to_string();
        vfs_mutate(
            &scope,
            VfsMutateOp::Rename {
                from: file_s,
                to: moved.clone(),
                replace: false,
            },
        )
        .unwrap();
        vfs_mutate(&scope, VfsMutateOp::Unlink { path: moved }).unwrap();

        // 越界访问被拒绝
        let secret = dir.path().join("secret.txt");
        fs::write(&secret, b"top-secret").unwrap();
        assert_eq!(
            vfs_stat(&scope, &secret.to_string_lossy()).unwrap_err().kind,
            "forbidden"
        );
    }

    #[test]
    fn vfs_stat_hides_symlink_target_outside_scope() {
        let (dir, scope, proj) = test_scope();
        let outside = dir.path().join("outside.txt");
        fs::write(&outside, b"x").unwrap();
        let inside = proj.join("inside.txt");
        fs::write(&inside, b"y").unwrap();

        #[cfg(unix)]
        {
            let bad_link = proj.join("bad_link");
            std::os::unix::fs::symlink(&outside, &bad_link).unwrap();
            let stat = vfs_stat(&scope, &bad_link.to_string_lossy()).unwrap();
            assert_eq!(stat.kind, VfsEntryKind::Symlink);
            assert_eq!(stat.symlink_target, None);

            let good_link = proj.join("good_link");
            std::os::unix::fs::symlink(&inside, &good_link).unwrap();
            let stat = vfs_stat(&scope, &good_link.to_string_lossy()).unwrap();
            assert_eq!(stat.kind, VfsEntryKind::Symlink);
            assert!(stat.symlink_target.is_some());
        }
    }

    #[test]
    fn vfs_tree_snapshot_ignores_heavy_dirs_and_respects_limit() {
        let (_dir, scope, proj) = test_scope();
        fs::create_dir(proj.join(".git")).unwrap();
        fs::write(proj.join(".git/HEAD"), b"ref").unwrap();
        fs::create_dir(proj.join("src")).unwrap();
        fs::write(proj.join("src/a.rs"), b"fn a(){}").unwrap();
        fs::write(proj.join("src/b.rs"), b"fn b(){}").unwrap();

        let snap = vfs_tree_snapshot(&scope, &proj.to_string_lossy(), &[], None).unwrap();
        let paths: Vec<&str> = snap["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["path"].as_str().unwrap())
            .collect();
        assert!(!paths.iter().any(|p| p.starts_with(".git")));
        assert!(paths.contains(&"src/a.rs"));
        assert_eq!(snap["truncated"], false);

        let limited = vfs_tree_snapshot(&scope, &proj.to_string_lossy(), &[], Some(2)).unwrap();
        assert_eq!(limited["entries"].as_array().unwrap().len(), 2);
        assert_eq!(limited["truncated"], true);
    }
}
