//! Linux 平台 FUSE 虚拟挂载适配器（基于纯 Rust `fuser`，无 `libfuse` C 库依赖）。
//!
//! 职责：
//! - 将内核态 FUSE 读写与目录操作桥接到 [`VfsEngine`]（经 `tokio::runtime::Handle::block_on` 同步执行，
//!   受 `VfsEngine` 6 秒硬超时保护，绝不阻塞内核至 `D` 状态）；
//! - 维护纯内存 `inode <-> rel_path` 双向映射表（根 inode = 1）；
//! - 支持通过 [`fuser::Notifier`] 主动失效内核 dentry / inode 缓存（在独立线程里发，见 [`spawn_invalidator`]）；
//! - 卸载失败时兜底调用 `fusermount3 -uz` / `fusermount -uz` / `umount -l`。

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berth_node::api::{VfsEntryKind, VfsMutateOp, VfsStatInfo};
use fuser::{
    BackgroundSession, BsdFileFlags, Config, Errno, FileAttr, FileHandle, FileType, Filesystem,
    FopenFlags, Generation, INodeNo, MountOption, Notifier, OpenFlags, Owner, RenameFlags,
    ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen,
    ReplyStatfs, ReplyWrite, Request, SessionACL, TimeOrNow, WriteFlags,
};

use crate::mount::{MountSpec, VirtualMount};
use crate::vfs::VfsEngine;
use crate::RemoteEnvError;

/// FUSE 根目录固定 inode 编号。
pub const ROOT_INODE: u64 = 1;

/// 默认内核属性/目录项缓存 TTL（1 秒，远端变更由 `Notifier` 主动失效）。
const DEFAULT_ATTR_TTL: Duration = Duration::from_secs(1);

/// 纯内存 `inode <-> rel_path` 双向映射表。
///
/// - **派生来源**：按需从节点 B 目录树结构（`lookup` / `readdir` / `create` / `mkdir`）分配；
/// - **失效方**：本机 `unlink` / `rmdir` / `rename`、`VirtualMount::invalidate`、以及卸载时整体释放。
/// - 根目录使用空字符串 `""` 表示，恒定映射到 `INodeNo(1)`。
#[derive(Debug)]
pub struct InodeTable {
    next_ino: AtomicU64,
    inner: RwLock<InodeTableInner>,
}

#[derive(Debug)]
struct InodeTableInner {
    ino_to_path: HashMap<u64, String>,
    path_to_ino: HashMap<String, u64>,
}

impl Default for InodeTable {
    fn default() -> Self {
        Self::new()
    }
}

impl InodeTable {
    /// 初始化包含根目录（`"" <-> 1`）的映射表。
    pub fn new() -> Self {
        let mut ino_to_path = HashMap::new();
        let mut path_to_ino = HashMap::new();
        ino_to_path.insert(ROOT_INODE, String::new());
        path_to_ino.insert(String::new(), ROOT_INODE);
        Self {
            next_ino: AtomicU64::new(ROOT_INODE + 1),
            inner: RwLock::new(InodeTableInner {
                ino_to_path,
                path_to_ino,
            }),
        }
    }

    /// 获取或为相对路径分配一个稳定的内存 inode 编号。
    pub fn get_or_alloc(&self, rel_path: &str) -> INodeNo {
        let norm = normalize_rel_path(rel_path);
        if norm.is_empty() {
            return INodeNo(ROOT_INODE);
        }
        if let Some(&ino) = self
            .inner
            .read()
            .expect("inode table read lock")
            .path_to_ino
            .get(&norm)
        {
            return INodeNo(ino);
        }
        let mut guard = self.inner.write().expect("inode table write lock");
        if let Some(&ino) = guard.path_to_ino.get(&norm) {
            return INodeNo(ino);
        }
        let ino = self.next_ino.fetch_add(1, Ordering::Relaxed);
        guard.path_to_ino.insert(norm.clone(), ino);
        guard.ino_to_path.insert(ino, norm);
        INodeNo(ino)
    }

    /// 根据 inode 反查相对路径（根目录返回 `Some("")`）。
    pub fn path_of(&self, ino: INodeNo) -> Option<String> {
        self.inner
            .read()
            .expect("inode table read lock")
            .ino_to_path
            .get(&ino.0)
            .cloned()
    }

    /// 根据相对路径查询已分配的 inode（不会新建）。
    pub fn ino_of(&self, rel_path: &str) -> Option<INodeNo> {
        let norm = normalize_rel_path(rel_path);
        self.inner
            .read()
            .expect("inode table read lock")
            .path_to_ino
            .get(&norm)
            .copied()
            .map(INodeNo)
    }

    /// 移除指定路径（及其直接/间接子路径）的映射关系，根目录不可移除。
    pub fn remove_path(&self, rel_path: &str) -> Option<INodeNo> {
        let norm = normalize_rel_path(rel_path);
        if norm.is_empty() {
            return None;
        }
        let mut guard = self.inner.write().expect("inode table write lock");
        let removed_ino = guard.path_to_ino.remove(&norm);
        if let Some(ino) = removed_ino {
            guard.ino_to_path.remove(&ino);
        }
        let prefix = format!("{norm}/");
        let children: Vec<(String, u64)> = guard
            .path_to_ino
            .iter()
            .filter(|(p, _)| p.starts_with(&prefix))
            .map(|(p, &ino)| (p.clone(), ino))
            .collect();
        for (child_path, child_ino) in children {
            guard.path_to_ino.remove(&child_path);
            guard.ino_to_path.remove(&child_ino);
        }
        removed_ino.map(INodeNo)
    }

    /// 重命名路径：保持原 inode 不变并同步更新其所有子孙路径前缀。
    pub fn rename_path(&self, from_rel: &str, to_rel: &str) {
        let from = normalize_rel_path(from_rel);
        let to = normalize_rel_path(to_rel);
        if from.is_empty() || to.is_empty() || from == to {
            return;
        }
        let mut guard = self.inner.write().expect("inode table write lock");

        // 若目标路径已存在旧映射，先清除旧条目避免冲突。
        if let Some(old_ino) = guard.path_to_ino.remove(&to) {
            guard.ino_to_path.remove(&old_ino);
        }

        let from_prefix = format!("{from}/");
        let affected: Vec<(String, u64)> = guard
            .path_to_ino
            .iter()
            .filter(|(p, _)| *p == &from || p.starts_with(&from_prefix))
            .map(|(p, &ino)| (p.clone(), ino))
            .collect();

        for (old_path, ino) in affected {
            guard.path_to_ino.remove(&old_path);
            let new_path = if old_path == from {
                to.clone()
            } else {
                format!("{to}{}", &old_path[from.len()..])
            };
            guard.path_to_ino.insert(new_path.clone(), ino);
            guard.ino_to_path.insert(ino, new_path);
        }
    }

    /// 返回当前已分配的所有非根 inode 列表（用于全量失效兜底）。
    pub fn all_inodes(&self) -> Vec<INodeNo> {
        self.inner
            .read()
            .expect("inode table read lock")
            .ino_to_path
            .keys()
            .copied()
            .map(INodeNo)
            .collect()
    }
}

/// 规范化相对路径：统一正斜杠并去除首尾斜杠。
pub(crate) fn normalize_rel_path(rel: &str) -> String {
    let trimmed = rel.replace('\\', "/");
    let parts: Vec<&str> = trimmed
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    parts.join("/")
}

/// 拼接父相对路径与子条目名。
pub(crate) fn join_rel_path(parent_rel: &str, name: &str) -> String {
    let parent = normalize_rel_path(parent_rel);
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

/// 将相对路径拆分出 `(父相对路径, 文件名)`；空路径返回 `None`。
pub(crate) fn split_parent_and_name(rel_path: &str) -> Option<(String, String)> {
    let norm = normalize_rel_path(rel_path);
    if norm.is_empty() {
        return None;
    }
    match norm.rsplit_once('/') {
        Some((parent, name)) => Some((parent.to_owned(), name.to_owned())),
        None => Some((String::new(), norm)),
    }
}

/// 将相对路径拼回节点 B 远端绝对路径。
fn rel_to_remote_abs(remote_root: &str, rel_path: &str) -> String {
    let rel = normalize_rel_path(rel_path);
    if rel.is_empty() {
        return remote_root.to_owned();
    }
    let sep = if remote_root.contains('\\') { '\\' } else { '/' };
    let converted: String = rel
        .chars()
        .map(|c| if c == '/' { sep } else { c })
        .collect();
    if remote_root.ends_with('/') || remote_root.ends_with('\\') {
        format!("{remote_root}{converted}")
    } else {
        format!("{remote_root}{sep}{converted}")
    }
}

/// 将 [`RemoteEnvError`] 统一映射为 POSIX [`Errno`]。
pub fn vfs_error_to_errno(err: &RemoteEnvError) -> Errno {
    if err.is_timeout() {
        return Errno::from_i32(libc::ETIMEDOUT);
    }
    if err.is_not_found() {
        return Errno::ENOENT;
    }
    if err.is_forbidden() {
        return Errno::EACCES;
    }
    if err.is_conflict() {
        return Errno::EEXIST;
    }
    match err {
        RemoteEnvError::InvalidPath(_) => Errno::EINVAL,
        RemoteEnvError::Unsupported(_) => Errno::ENOSYS,
        RemoteEnvError::AuthFailed(_) => Errno::EACCES,
        RemoteEnvError::Io(io_err) => io_err
            .raw_os_error()
            .map(Errno::from_i32)
            .unwrap_or(Errno::EIO),
        RemoteEnvError::Api(api_err) => {
            let kind = api_err.kind.as_str();
            let lower = api_err.message.to_ascii_lowercase();
            if kind == "not_empty" || lower.contains("directory not empty") {
                Errno::ENOTEMPTY
            } else if kind == "is_dir" || lower.contains("is a directory") {
                Errno::EISDIR
            } else if kind == "not_dir" || lower.contains("not a directory") {
                Errno::ENOTDIR
            } else if kind == "invalid_argument" || kind == "bad_request" {
                Errno::EINVAL
            } else if kind == "exists" || lower.contains("already exists") {
                Errno::EEXIST
            } else {
                Errno::EIO
            }
        }
        _ => Errno::EIO,
    }
}

/// 将 [`VfsStatInfo`] 转换为 FUSE [`FileAttr`]。
pub fn vfs_stat_to_file_attr(ino: INodeNo, stat: &VfsStatInfo, uid: u32, gid: u32) -> FileAttr {
    let kind = match stat.kind {
        VfsEntryKind::File => FileType::RegularFile,
        VfsEntryKind::Dir => FileType::Directory,
        VfsEntryKind::Symlink => FileType::Symlink,
    };
    let nlink = match stat.kind {
        VfsEntryKind::Dir => 2,
        VfsEntryKind::File | VfsEntryKind::Symlink => 1,
    };
    let mtime = if stat.mtime_ns >= 0 {
        UNIX_EPOCH + Duration::from_nanos(stat.mtime_ns as u64)
    } else {
        UNIX_EPOCH
    };
    let perm = if stat.mode & 0o7777 != 0 {
        (stat.mode & 0o7777) as u16
    } else {
        match stat.kind {
            VfsEntryKind::Dir => 0o755,
            VfsEntryKind::File => 0o644,
            VfsEntryKind::Symlink => 0o777,
        }
    };
    let blocks = stat.size.div_ceil(512);
    FileAttr {
        ino,
        size: stat.size,
        blocks,
        atime: mtime,
        mtime,
        ctime: mtime,
        crtime: mtime,
        kind,
        perm,
        nlink,
        uid,
        gid,
        rdev: 0,
        blksize: 4096,
        flags: 0,
    }
}

/// Linux FUSE 文件系统实现，桥接 [`VfsEngine`]。
pub struct LinuxFuseFs {
    vfs: Arc<VfsEngine>,
    rt: tokio::runtime::Handle,
    inodes: Arc<InodeTable>,
    uid: u32,
    gid: u32,
    attr_ttl: Duration,
}

impl LinuxFuseFs {
    /// 构造 Linux FUSE 文件系统实例。
    pub fn new(vfs: Arc<VfsEngine>, rt: tokio::runtime::Handle, inodes: Arc<InodeTable>) -> Self {
        // SAFETY: `geteuid` / `getegid` 为纯只读系统调用，无内存安全前提。
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        Self {
            vfs,
            rt,
            inodes,
            uid,
            gid,
            attr_ttl: DEFAULT_ATTR_TTL,
        }
    }

    fn remote_path_for_rel(&self, rel: &str) -> String {
        rel_to_remote_abs(self.vfs.remote_root(), rel)
    }

    fn remote_path_for_ino(&self, ino: INodeNo) -> Result<(String, String), Errno> {
        let rel = self.inodes.path_of(ino).ok_or(Errno::ENOENT)?;
        let abs = self.remote_path_for_rel(&rel);
        Ok((rel, abs))
    }

    fn child_rel_and_abs(&self, parent: INodeNo, name: &OsStr) -> Result<(String, String), Errno> {
        let name_str = name.to_str().ok_or(Errno::EINVAL)?;
        if name_str.is_empty() || name_str.contains('/') || name_str == "." || name_str == ".." {
            return Err(Errno::EINVAL);
        }
        let parent_rel = self.inodes.path_of(parent).ok_or(Errno::ENOENT)?;
        let child_rel = join_rel_path(&parent_rel, name_str);
        let child_abs = self.remote_path_for_rel(&child_rel);
        Ok((child_rel, child_abs))
    }
}

impl Filesystem for LinuxFuseFs {
    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let (child_rel, child_abs) = match self.child_rel_and_abs(parent, name) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        match self.rt.block_on(self.vfs.stat(&child_abs)) {
            Ok(stat) => {
                let ino = self.inodes.get_or_alloc(&child_rel);
                let attr = vfs_stat_to_file_attr(ino, &stat, self.uid, self.gid);
                reply.entry(&self.attr_ttl, &attr, Generation(0));
            }
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        let (_rel, abs) = match self.remote_path_for_ino(ino) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        match self.rt.block_on(self.vfs.stat(&abs)) {
            Ok(stat) => {
                let attr = vfs_stat_to_file_attr(ino, &stat, self.uid, self.gid);
                reply.attr(&self.attr_ttl, &attr);
            }
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<TimeOrNow>,
        _mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        _fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        let (_rel, abs) = match self.remote_path_for_ino(ino) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        let mut latest_stat: Option<VfsStatInfo> = None;

        if let Some(new_size) = size {
            match self.rt.block_on(self.vfs.mutate(VfsMutateOp::Truncate {
                path: abs.clone(),
                size: new_size,
            })) {
                Ok(stat) => latest_stat = stat,
                Err(err) => {
                    reply.error(vfs_error_to_errno(&err));
                    return;
                }
            }
        }

        if let Some(new_mode) = mode {
            match self.rt.block_on(self.vfs.mutate(VfsMutateOp::Chmod {
                path: abs.clone(),
                mode: new_mode & 0o7777,
            })) {
                Ok(stat) => {
                    if stat.is_some() {
                        latest_stat = stat;
                    }
                }
                Err(err) => {
                    reply.error(vfs_error_to_errno(&err));
                    return;
                }
            }
        }

        let stat = match latest_stat {
            Some(s) => s,
            None => match self.rt.block_on(self.vfs.stat(&abs)) {
                Ok(s) => s,
                Err(err) => {
                    reply.error(vfs_error_to_errno(&err));
                    return;
                }
            },
        };
        let attr = vfs_stat_to_file_attr(ino, &stat, self.uid, self.gid);
        reply.attr(&self.attr_ttl, &attr);
    }

    fn readlink(&self, _req: &Request, ino: INodeNo, reply: ReplyData) {
        let (_rel, abs) = match self.remote_path_for_ino(ino) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        match self.rt.block_on(self.vfs.stat(&abs)) {
            Ok(stat) => match stat.symlink_target {
                Some(target) => reply.data(target.as_bytes()),
                None => reply.error(Errno::EINVAL),
            },
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn readdir(
        &self,
        _req: &Request,
        ino: INodeNo,
        _fh: FileHandle,
        offset: u64,
        mut reply: ReplyDirectory,
    ) {
        let (dir_rel, dir_abs) = match self.remote_path_for_ino(ino) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        let entries = match self.rt.block_on(self.vfs.readdir(&dir_abs)) {
            Ok(v) => v,
            Err(err) => {
                reply.error(vfs_error_to_errno(&err));
                return;
            }
        };

        let parent_ino = split_parent_and_name(&dir_rel)
            .and_then(|(p, _)| self.inodes.ino_of(&p))
            .unwrap_or(INodeNo(ROOT_INODE));

        // 构造固定顺序列表：`.`、`..` + 远端目录条目（按 offset 分页）。
        let mut items: Vec<(INodeNo, FileType, String)> = Vec::with_capacity(entries.len() + 2);
        items.push((ino, FileType::Directory, ".".to_owned()));
        items.push((parent_ino, FileType::Directory, "..".to_owned()));
        for entry in entries {
            let child_rel = join_rel_path(&dir_rel, &entry.name);
            let child_ino = self.inodes.get_or_alloc(&child_rel);
            let kind = match entry.stat.kind {
                VfsEntryKind::File => FileType::RegularFile,
                VfsEntryKind::Dir => FileType::Directory,
                VfsEntryKind::Symlink => FileType::Symlink,
            };
            items.push((child_ino, kind, entry.name));
        }

        for (idx, (entry_ino, kind, name)) in items.into_iter().enumerate().skip(offset as usize) {
            let next_offset = (idx + 1) as u64;
            if reply.add(entry_ino, next_offset, kind, name) {
                break;
            }
        }
        reply.ok();
    }

    fn open(
        &self,
        _req: &Request,
        ino: INodeNo,
        _flags: OpenFlags,
        _kill_suid_gid: bool,
        reply: ReplyOpen,
    ) {
        if self.inodes.path_of(ino).is_none() {
            reply.error(Errno::ENOENT);
            return;
        }
        reply.opened(FileHandle(ino.0), FopenFlags::empty());
    }

    fn read(
        &self,
        _req: &Request,
        ino: INodeNo,
        _fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<fuser::LockOwner>,
        reply: ReplyData,
    ) {
        let (_rel, abs) = match self.remote_path_for_ino(ino) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        match self.rt.block_on(self.vfs.read(&abs, offset, size)) {
            Ok(bytes) => reply.data(&bytes),
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn write(
        &self,
        _req: &Request,
        ino: INodeNo,
        _fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<fuser::LockOwner>,
        reply: ReplyWrite,
    ) {
        let (_rel, abs) = match self.remote_path_for_ino(ino) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        match self.rt.block_on(self.vfs.write(&abs, offset, false, data)) {
            Ok(_) => reply.written(data.len() as u32),
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn create(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        umask: u32,
        flags: i32,
        _kill_suid_gid: bool,
        _owner: Owner,
        reply: ReplyCreate,
    ) {
        let (child_rel, child_abs) = match self.child_rel_and_abs(parent, name) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        let exclusive = (flags & libc::O_EXCL) != 0;
        let effective_mode = (mode & !umask) & 0o7777;
        let op = VfsMutateOp::Create {
            path: child_abs.clone(),
            mode: if effective_mode == 0 {
                0o644
            } else {
                effective_mode
            },
            exclusive,
        };
        match self.rt.block_on(self.vfs.mutate(op)) {
            Ok(maybe_stat) => {
                let stat = match maybe_stat {
                    Some(s) => s,
                    None => match self.rt.block_on(self.vfs.stat(&child_abs)) {
                        Ok(s) => s,
                        Err(err) => {
                            reply.error(vfs_error_to_errno(&err));
                            return;
                        }
                    },
                };
                let ino = self.inodes.get_or_alloc(&child_rel);
                let attr = vfs_stat_to_file_attr(ino, &stat, self.uid, self.gid);
                reply.created(
                    &self.attr_ttl,
                    &attr,
                    Generation(0),
                    FileHandle(ino.0),
                    FopenFlags::empty(),
                );
            }
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn mkdir(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        umask: u32,
        _owner: Owner,
        reply: ReplyEntry,
    ) {
        let (child_rel, child_abs) = match self.child_rel_and_abs(parent, name) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        let effective_mode = (mode & !umask) & 0o7777;
        let op = VfsMutateOp::Mkdir {
            path: child_abs.clone(),
            mode: if effective_mode == 0 {
                0o755
            } else {
                effective_mode
            },
        };
        match self.rt.block_on(self.vfs.mutate(op)) {
            Ok(maybe_stat) => {
                let stat = match maybe_stat {
                    Some(s) => s,
                    None => match self.rt.block_on(self.vfs.stat(&child_abs)) {
                        Ok(s) => s,
                        Err(err) => {
                            reply.error(vfs_error_to_errno(&err));
                            return;
                        }
                    },
                };
                let ino = self.inodes.get_or_alloc(&child_rel);
                let attr = vfs_stat_to_file_attr(ino, &stat, self.uid, self.gid);
                reply.entry(&self.attr_ttl, &attr, Generation(0));
            }
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let (child_rel, child_abs) = match self.child_rel_and_abs(parent, name) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        match self
            .rt
            .block_on(self.vfs.mutate(VfsMutateOp::Unlink { path: child_abs }))
        {
            Ok(_) => {
                self.inodes.remove_path(&child_rel);
                reply.ok();
            }
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let (child_rel, child_abs) = match self.child_rel_and_abs(parent, name) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        match self
            .rt
            .block_on(self.vfs.mutate(VfsMutateOp::Rmdir { path: child_abs }))
        {
            Ok(_) => {
                self.inodes.remove_path(&child_rel);
                reply.ok();
            }
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn rename(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: RenameFlags,
        _owner: Option<Owner>,
        reply: ReplyEmpty,
    ) {
        let (from_rel, from_abs) = match self.child_rel_and_abs(parent, name) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        let (to_rel, to_abs) = match self.child_rel_and_abs(newparent, newname) {
            Ok(v) => v,
            Err(errno) => {
                reply.error(errno);
                return;
            }
        };
        // 不支持 RENAME_EXCHANGE / RENAME_WHITEOUT，按 FUSE 规范返回 EINVAL。
        let unsupported = flags.bits() & !(libc::RENAME_NOREPLACE);
        if unsupported != 0 {
            reply.error(Errno::EINVAL);
            return;
        }
        let replace = (flags.bits() & libc::RENAME_NOREPLACE) == 0;
        let op = VfsMutateOp::Rename {
            from: from_abs,
            to: to_abs,
            replace,
        };
        match self.rt.block_on(self.vfs.mutate(op)) {
            Ok(_) => {
                self.inodes.rename_path(&from_rel, &to_rel);
                reply.ok();
            }
            Err(err) => reply.error(vfs_error_to_errno(&err)),
        }
    }

    fn flush(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _lock_owner: fuser::LockOwner,
        reply: ReplyEmpty,
    ) {
        reply.ok();
    }

    fn fsync(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        reply.ok();
    }

    fn statfs(&self, _req: &Request, _ino: INodeNo, reply: ReplyStatfs) {
        // 报告充足的虚拟块与 inode 配额，避免编辑器/工具误判磁盘已满。
        const VIRTUAL_BLOCKS: u64 = 1024 * 1024 * 16; // 64 GiB (4 KiB blocks)
        const VIRTUAL_FILES: u64 = 1024 * 1024;
        reply.statfs(
            VIRTUAL_BLOCKS,
            VIRTUAL_BLOCKS,
            VIRTUAL_BLOCKS,
            VIRTUAL_FILES,
            VIRTUAL_FILES,
            4096,
            255,
            4096,
        );
    }
}

/// Linux FUSE 虚拟挂载句柄实现。
pub struct LinuxFuseMount {
    mount_path: PathBuf,
    session: Option<BackgroundSession>,
    /// 内核失效通知队列，由 [`spawn_invalidator`] 的线程执行。
    invalidations: std::sync::mpsc::Sender<Invalidation>,
}

impl LinuxFuseMount {
    /// 将 [`VfsEngine`] 挂载到 `spec.local_mount_path`。
    pub fn mount(
        spec: &MountSpec,
        vfs: Arc<VfsEngine>,
        rt: tokio::runtime::Handle,
    ) -> Result<Self, RemoteEnvError> {
        std::fs::create_dir_all(&spec.local_mount_path)?;
        let inodes = Arc::new(InodeTable::new());
        let fs = LinuxFuseFs::new(vfs, rt, inodes.clone());

        let mut config = Config::default();
        config.acl = SessionACL::Owner;
        config.mount_options = vec![
            MountOption::FSName(format!("berth-remote-{}", spec.device_id)),
            MountOption::Subtype("berth".to_owned()),
            MountOption::RW,
            MountOption::DefaultPermissions,
        ];

        let session = fuser::spawn_mount(fs, &spec.local_mount_path, &config)?;
        let invalidations = spawn_invalidator(session.notifier(), inodes);

        Ok(Self {
            mount_path: spec.local_mount_path.clone(),
            session: Some(session),
            invalidations,
        })
    }
}

impl VirtualMount for LinuxFuseMount {
    fn mount_path(&self) -> &Path {
        &self.mount_path
    }

    fn invalidate(&self, rel_paths: &[String]) {
        let _ = self
            .invalidations
            .send(Invalidation::Paths(rel_paths.to_vec()));
    }

    fn invalidate_all(&self) {
        let _ = self.invalidations.send(Invalidation::All);
    }

    fn unmount(mut self: Box<Self>) -> Result<(), RemoteEnvError> {
        if let Some(session) = self.session.take() {
            if let Err(err) = session.umount_and_join() {
                tracing::warn!(
                    path = %self.mount_path.display(),
                    error = %err,
                    "fuser 常规卸载失败，尝试 fusermount/umount -l 兜底"
                );
                if !fallback_unmount_linux(&self.mount_path) {
                    return Err(RemoteEnvError::Io(err));
                }
            }
        }
        Ok(())
    }
}

/// 一次内核缓存失效。
enum Invalidation {
    Paths(Vec<String>),
    All,
}

/// 在独立线程里发内核失效通知；挂载句柄释放（发送端关闭）时线程退出。
///
/// `inval_entry` 要拿父目录的 inode 锁，而内核在等 FUSE 回复期间一直持有它：在会话线程或任何
/// 回调路径上同步调用，会和那个等回复的请求互相等待，整个挂载永久挂死，碰到它的进程（包括对
/// 挂载点 `statvfs` 的资源采集）全部卡在 `D` 状态。放到独立线程后，会话线程照常回复、释放锁，
/// 失效稍后完成。
fn spawn_invalidator(
    notifier: Notifier,
    inodes: Arc<InodeTable>,
) -> std::sync::mpsc::Sender<Invalidation> {
    let (sender, receiver) = std::sync::mpsc::channel::<Invalidation>();
    let spawned = std::thread::Builder::new()
        .name("berth-fuse-inval".into())
        .spawn(move || {
            for invalidation in receiver {
                match invalidation {
                    Invalidation::Paths(rel_paths) => {
                        for rel in &rel_paths {
                            let norm = normalize_rel_path(rel);
                            if let Some(ino) = inodes.ino_of(&norm) {
                                let _ = notifier.inval_inode(ino, 0, 0);
                            }
                            if let Some((parent_rel, name)) = split_parent_and_name(&norm) {
                                if let Some(parent_ino) = inodes.ino_of(&parent_rel) {
                                    let _ = notifier.inval_entry(parent_ino, OsStr::new(&name));
                                }
                            }
                        }
                    }
                    Invalidation::All => {
                        if notifier.inc_epoch().is_ok() {
                            continue;
                        }
                        // 老内核不支持 FUSE_NOTIFY_INC_EPOCH 时逐个失效已追踪的 inode。
                        for ino in inodes.all_inodes() {
                            let _ = notifier.inval_inode(ino, 0, 0);
                        }
                    }
                }
            }
        });
    if let Err(error) = spawned {
        // 起不了线程就不发失效：内核缓存按 TTL（1 秒）自然过期。
        tracing::warn!(%error, "FUSE 失效通知线程启动失败");
    }
    sender
}

/// Linux 兜底卸载命令：依次尝试 `fusermount3 -uz`、`fusermount -uz`、`umount -l`。
pub(crate) fn fallback_unmount_linux(mount_path: &Path) -> bool {
    let candidates: &[(&str, &[&str])] = &[
        ("fusermount3", &["-uz"]),
        ("fusermount", &["-uz"]),
        ("umount", &["-l"]),
    ];
    for (bin, args) in candidates {
        if let Ok(output) = Command::new(bin).args(*args).arg(mount_path).output() {
            if output.status.success() {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex;

    use async_trait::async_trait;
    use berth_node::api::{ApiError, VfsDirEntry};

    use super::*;
    use crate::vfs::{VfsBackend, VfsTreeEntry, VfsTreeSnapshot};

    #[test]
    fn inode_table_alloc_lookup_rename_and_remove() {
        let table = InodeTable::new();
        assert_eq!(table.path_of(INodeNo(ROOT_INODE)), Some(String::new()));
        assert_eq!(table.ino_of(""), Some(INodeNo(ROOT_INODE)));

        let dir_ino = table.get_or_alloc("src");
        let file_ino = table.get_or_alloc("src/main.rs");
        assert_ne!(dir_ino, INodeNo(ROOT_INODE));
        assert_ne!(dir_ino, file_ino);
        // 幂等获取返回相同 inode
        assert_eq!(table.get_or_alloc("/src/main.rs"), file_ino);
        assert_eq!(table.path_of(file_ino), Some("src/main.rs".to_owned()));

        // 目录重命名保持子文件 inode 不变并更新路径前缀
        table.rename_path("src", "lib");
        assert_eq!(table.ino_of("src"), None);
        assert_eq!(table.ino_of("src/main.rs"), None);
        assert_eq!(table.ino_of("lib"), Some(dir_ino));
        assert_eq!(table.ino_of("lib/main.rs"), Some(file_ino));
        assert_eq!(table.path_of(file_ino), Some("lib/main.rs".to_owned()));

        // 删除目录连带清理子条目
        assert_eq!(table.remove_path("lib"), Some(dir_ino));
        assert_eq!(table.ino_of("lib/main.rs"), None);
        // 根目录不可被移除
        assert_eq!(table.remove_path(""), None);
        assert_eq!(table.path_of(INodeNo(ROOT_INODE)), Some(String::new()));
    }

    #[test]
    fn error_mapping_covers_core_posix_errnos() {
        assert_eq!(
            vfs_error_to_errno(&RemoteEnvError::Timeout("6s".into())),
            Errno::from_i32(libc::ETIMEDOUT)
        );
        assert_eq!(
            vfs_error_to_errno(&RemoteEnvError::Api(ApiError::new("not_found", "missing"))),
            Errno::ENOENT
        );
        assert_eq!(
            vfs_error_to_errno(&RemoteEnvError::Api(ApiError::new("forbidden", "denied"))),
            Errno::EACCES
        );
        assert_eq!(
            vfs_error_to_errno(&RemoteEnvError::Api(ApiError::new("conflict", "exists"))),
            Errno::EEXIST
        );
        assert_eq!(
            vfs_error_to_errno(&RemoteEnvError::Api(ApiError::new(
                "not_empty",
                "directory not empty"
            ))),
            Errno::ENOTEMPTY
        );
        assert_eq!(
            vfs_error_to_errno(&RemoteEnvError::InvalidPath("bad".into())),
            Errno::EINVAL
        );
        assert_eq!(
            vfs_error_to_errno(&RemoteEnvError::Unsupported("old".into())),
            Errno::ENOSYS
        );
    }

    #[test]
    fn stat_to_file_attr_maps_kind_mode_and_size() {
        let stat = VfsStatInfo {
            kind: VfsEntryKind::File,
            size: 1234,
            mode: 0o100755,
            mtime_ns: 1_700_000_000_000_000_000,
            inode: 99,
            etag: "1234:1700".into(),
            symlink_target: None,
        };
        let attr = vfs_stat_to_file_attr(INodeNo(7), &stat, 1000, 1000);
        assert_eq!(attr.ino, INodeNo(7));
        assert_eq!(attr.kind, FileType::RegularFile);
        assert_eq!(attr.size, 1234);
        assert_eq!(attr.perm, 0o755);
        assert_eq!(attr.nlink, 1);
        assert_eq!(attr.blocks, 3);
    }

    /// 内存模拟远端文件系统，用于真实 FUSE 挂载端到端测试。
    struct InMemoryRemoteFs {
        nodes: Mutex<HashMap<String, MemNode>>,
        next_ino: AtomicU64,
    }

    #[derive(Clone)]
    struct MemNode {
        stat: VfsStatInfo,
        content: Vec<u8>,
    }

    impl InMemoryRemoteFs {
        fn new(root: &str) -> Self {
            let mut nodes = HashMap::new();
            nodes.insert(
                root.to_owned(),
                MemNode {
                    stat: VfsStatInfo {
                        kind: VfsEntryKind::Dir,
                        size: 0,
                        mode: 0o755,
                        mtime_ns: 1_700_000_000_000_000_000,
                        inode: 1,
                        etag: "0:1".into(),
                        symlink_target: None,
                    },
                    content: Vec::new(),
                },
            );
            Self {
                nodes: Mutex::new(nodes),
                next_ino: AtomicU64::new(2),
            }
        }

        fn put_file(&self, path: &str, data: &[u8]) {
            let ino = self.next_ino.fetch_add(1, Ordering::Relaxed);
            self.nodes.lock().unwrap().insert(
                path.to_owned(),
                MemNode {
                    stat: VfsStatInfo {
                        kind: VfsEntryKind::File,
                        size: data.len() as u64,
                        mode: 0o644,
                        mtime_ns: 1_700_000_000_000_000_000 + ino as i64,
                        inode: ino,
                        etag: format!("{}:{ino}", data.len()),
                        symlink_target: None,
                    },
                    content: data.to_vec(),
                },
            );
        }
    }

    #[async_trait]
    impl VfsBackend for InMemoryRemoteFs {
        async fn stat(&self, path: &str) -> Result<VfsStatInfo, RemoteEnvError> {
            self.nodes
                .lock()
                .unwrap()
                .get(path)
                .map(|n| n.stat.clone())
                .ok_or_else(|| RemoteEnvError::Api(ApiError::new("not_found", path)))
        }

        async fn readdir(&self, path: &str) -> Result<Vec<VfsDirEntry>, RemoteEnvError> {
            let nodes = self.nodes.lock().unwrap();
            if !nodes.contains_key(path) {
                return Err(RemoteEnvError::Api(ApiError::new("not_found", path)));
            }
            let prefix = if path.ends_with('/') {
                path.to_owned()
            } else {
                format!("{path}/")
            };
            let mut out = Vec::new();
            for (p, node) in nodes.iter() {
                if let Some(rest) = p.strip_prefix(&prefix) {
                    if !rest.is_empty() && !rest.contains('/') {
                        out.push(VfsDirEntry {
                            name: rest.to_owned(),
                            stat: node.stat.clone(),
                        });
                    }
                }
            }
            out.sort_by(|a, b| a.name.cmp(&b.name));
            Ok(out)
        }

        async fn tree_snapshot(
            &self,
            root: &str,
            _ignores: &[String],
            _max_entries: Option<usize>,
        ) -> Result<VfsTreeSnapshot, RemoteEnvError> {
            let nodes = self.nodes.lock().unwrap();
            let prefix = format!("{root}/");
            let mut entries = Vec::new();
            for (p, node) in nodes.iter() {
                if let Some(rel) = p.strip_prefix(&prefix) {
                    entries.push(VfsTreeEntry {
                        path: rel.to_owned(),
                        stat: node.stat.clone(),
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
            let nodes = self.nodes.lock().unwrap();
            let node = nodes
                .get(path)
                .ok_or_else(|| RemoteEnvError::Api(ApiError::new("not_found", path)))?;
            let start = (offset as usize).min(node.content.len());
            let end = start.saturating_add(len as usize).min(node.content.len());
            Ok(node.content[start..end].to_vec())
        }

        async fn write(
            &self,
            path: &str,
            offset: u64,
            truncate: bool,
            data: &[u8],
        ) -> Result<VfsStatInfo, RemoteEnvError> {
            let mut nodes = self.nodes.lock().unwrap();
            let node = nodes
                .get_mut(path)
                .ok_or_else(|| RemoteEnvError::Api(ApiError::new("not_found", path)))?;
            if truncate {
                node.content.clear();
            }
            let start = offset as usize;
            if node.content.len() < start + data.len() {
                node.content.resize(start + data.len(), 0);
            }
            node.content[start..start + data.len()].copy_from_slice(data);
            node.stat.size = node.content.len() as u64;
            node.stat.mtime_ns += 1;
            node.stat.etag = format!("{}:{}", node.stat.size, node.stat.mtime_ns);
            Ok(node.stat.clone())
        }

        async fn mutate(&self, op: VfsMutateOp) -> Result<Option<VfsStatInfo>, RemoteEnvError> {
            let mut nodes = self.nodes.lock().unwrap();
            match op {
                VfsMutateOp::Create {
                    path,
                    mode,
                    exclusive,
                } => {
                    if exclusive && nodes.contains_key(&path) {
                        return Err(RemoteEnvError::Api(ApiError::new("conflict", "exists")));
                    }
                    let ino = self.next_ino.fetch_add(1, Ordering::Relaxed);
                    let stat = VfsStatInfo {
                        kind: VfsEntryKind::File,
                        size: 0,
                        mode,
                        mtime_ns: 1_700_000_000_000_000_000 + ino as i64,
                        inode: ino,
                        etag: format!("0:{ino}"),
                        symlink_target: None,
                    };
                    nodes.insert(
                        path,
                        MemNode {
                            stat: stat.clone(),
                            content: Vec::new(),
                        },
                    );
                    Ok(Some(stat))
                }
                VfsMutateOp::Mkdir { path, mode } => {
                    if nodes.contains_key(&path) {
                        return Err(RemoteEnvError::Api(ApiError::new("conflict", "exists")));
                    }
                    let ino = self.next_ino.fetch_add(1, Ordering::Relaxed);
                    let stat = VfsStatInfo {
                        kind: VfsEntryKind::Dir,
                        size: 0,
                        mode,
                        mtime_ns: 1_700_000_000_000_000_000 + ino as i64,
                        inode: ino,
                        etag: format!("0:{ino}"),
                        symlink_target: None,
                    };
                    nodes.insert(
                        path,
                        MemNode {
                            stat: stat.clone(),
                            content: Vec::new(),
                        },
                    );
                    Ok(Some(stat))
                }
                VfsMutateOp::Unlink { path } | VfsMutateOp::Rmdir { path } => {
                    if nodes.remove(&path).is_none() {
                        return Err(RemoteEnvError::Api(ApiError::new("not_found", path)));
                    }
                    Ok(None)
                }
                VfsMutateOp::Rename { from, to, replace } => {
                    if !replace && nodes.contains_key(&to) {
                        return Err(RemoteEnvError::Api(ApiError::new("conflict", "exists")));
                    }
                    let node = nodes
                        .remove(&from)
                        .ok_or_else(|| RemoteEnvError::Api(ApiError::new("not_found", from)))?;
                    nodes.insert(to, node);
                    Ok(None)
                }
                VfsMutateOp::Chmod { path, mode } => {
                    let node = nodes
                        .get_mut(&path)
                        .ok_or_else(|| RemoteEnvError::Api(ApiError::new("not_found", path)))?;
                    node.stat.mode = mode;
                    node.stat.mtime_ns += 1;
                    Ok(Some(node.stat.clone()))
                }
                VfsMutateOp::Truncate { path, size } => {
                    let node = nodes
                        .get_mut(&path)
                        .ok_or_else(|| RemoteEnvError::Api(ApiError::new("not_found", path)))?;
                    node.content.resize(size as usize, 0);
                    node.stat.size = size;
                    node.stat.mtime_ns += 1;
                    node.stat.etag = format!("{}:{}", node.stat.size, node.stat.mtime_ns);
                    Ok(Some(node.stat.clone()))
                }
            }
        }
    }

    fn fuse_environment_available() -> bool {
        if !Path::new("/dev/fuse").exists() {
            return false;
        }
        let has_fusermount = Command::new("fusermount3")
            .arg("--version")
            .output()
            .is_ok()
            || Command::new("fusermount").arg("--version").output().is_ok();
        has_fusermount
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn linux_fuse_real_mount_read_write_rename_chmod_and_unmount() {
        if !fuse_environment_available() {
            eprintln!("skipping real FUSE mount test: /dev/fuse or fusermount unavailable");
            return;
        }

        let tmp = tempfile::tempdir().unwrap();
        let mount_dir = tmp.path().join("mnt");
        let backend = Arc::new(InMemoryRemoteFs::new("/srv/app"));
        backend.put_file("/srv/app/hello.txt", b"hello fuse");

        let vfs = Arc::new(VfsEngine::new("/srv/app", backend.clone()));
        let spec = MountSpec {
            device_id: 7,
            remote_root: "/srv/app".to_owned(),
            local_mount_path: mount_dir.clone(),
        };

        let mount = match LinuxFuseMount::mount(&spec, vfs.clone(), tokio::runtime::Handle::current()) {
            Ok(m) => Box::new(m),
            Err(err) => {
                eprintln!("skipping real FUSE mount test: mount failed in current sandbox ({err})");
                return;
            }
        };

        let mount_path = mount.mount_path().to_path_buf();
        let io_result = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            // 1. 读取已有文件
            let content = std::fs::read_to_string(mount_path.join("hello.txt"))?;
            assert_eq!(content, "hello fuse");

            // 2. 创建目录与新文件写入
            std::fs::create_dir(mount_path.join("sub"))?;
            let sub_file = mount_path.join("sub/note.txt");
            std::fs::write(&sub_file, b"berth remote env")?;
            assert_eq!(std::fs::read_to_string(&sub_file)?, "berth remote env");

            // 3. truncate + chmod
            let f = std::fs::OpenOptions::new().write(true).open(&sub_file)?;
            f.set_len(5)?;
            drop(f);
            assert_eq!(std::fs::read_to_string(&sub_file)?, "berth");
            std::fs::set_permissions(&sub_file, std::fs::Permissions::from_mode(0o755))?;
            let meta = std::fs::metadata(&sub_file)?;
            assert_eq!(meta.permissions().mode() & 0o777, 0o755);

            // 4. rename + readdir
            let renamed = mount_path.join("sub/renamed.txt");
            std::fs::rename(&sub_file, &renamed)?;
            let names: Vec<String> = std::fs::read_dir(mount_path.join("sub"))?
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(names, vec!["renamed.txt"]);

            // 5. unlink + rmdir
            std::fs::remove_file(&renamed)?;
            std::fs::remove_dir(mount_path.join("sub"))?;
            assert!(!mount_path.join("sub").exists());
            Ok(())
        })
        .await
        .unwrap();

        // 无论测试断言如何，确保卸载干净。
        let unmount_res = tokio::task::spawn_blocking(move || mount.unmount())
            .await
            .unwrap();
        io_result.expect("FUSE filesystem operations failed");
        unmount_res.expect("FUSE unmount failed");
    }
}
