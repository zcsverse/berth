//! macOS 平台本地 NFSv3 虚拟挂载适配器（基于纯 Rust `nfsserve` + 系统自带 `mount_nfs`）。
//!
//! 职责：
//! - 零内核扩展、零 SIP 修改：在 `127.0.0.1:0` 上启动纯 Rust 本地 NFSv3 服务端，
//!   再通过 `mount_nfs -o nolocks,vers=3,tcp,soft,noac,port=<p>,mountport=<p>` 挂载；
//! - 将 NFSv3 读写与目录操作异步桥接到 [`VfsEngine`]；
//! - `noac` 选项禁用 macOS 内核属性/页缓存，结合 `VfsEngine` 内存缓存与精准失效保证强一致；
//! - 卸载时执行 `umount -f <mount_point>` 并终止后台 NFS 服务任务。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use berth_node::api::{VfsEntryKind, VfsMutateOp, VfsStatInfo};
use nfsserve::nfs::{
    fattr3, fileid3, filename3, ftype3, nfspath3, nfsstat3, nfstime3, sattr3, set_mode3,
    set_size3, specdata3,
};
use nfsserve::tcp::{NFSTcp, NFSTcpListener};
use nfsserve::vfs::{DirEntry, NFSFileSystem, ReadDirResult, VFSCapabilities};
use tokio::task::JoinHandle;

use crate::mount::{MountSpec, VirtualMount};
use crate::vfs::VfsEngine;
use crate::RemoteEnvError;

/// NFSv3 根目录固定 fileid（0 为保留值，根目录使用 1）。
const ROOT_FILEID: fileid3 = 1;

/// 纯内存 `fileid3 <-> rel_path` 双向映射表。
///
/// - **派生来源**：按需从节点 B 目录树结构（`lookup` / `readdir` / `create` / `mkdir`）分配；
/// - **失效方**：`remove` / `rename`、`invalidate` 与卸载时整体释放。
struct NfsInodeTable {
    next_id: AtomicU64,
    inner: RwLock<NfsInodeTableInner>,
}

struct NfsInodeTableInner {
    id_to_path: HashMap<fileid3, String>,
    path_to_id: HashMap<String, fileid3>,
}

impl NfsInodeTable {
    fn new() -> Self {
        let mut id_to_path = HashMap::new();
        let mut path_to_id = HashMap::new();
        id_to_path.insert(ROOT_FILEID, String::new());
        path_to_id.insert(String::new(), ROOT_FILEID);
        Self {
            next_id: AtomicU64::new(ROOT_FILEID + 1),
            inner: RwLock::new(NfsInodeTableInner {
                id_to_path,
                path_to_id,
            }),
        }
    }

    fn get_or_alloc(&self, rel_path: &str) -> fileid3 {
        let norm = normalize_rel_path(rel_path);
        if norm.is_empty() {
            return ROOT_FILEID;
        }
        if let Some(&id) = self
            .inner
            .read()
            .expect("nfs inode read lock")
            .path_to_id
            .get(&norm)
        {
            return id;
        }
        let mut guard = self.inner.write().expect("nfs inode write lock");
        if let Some(&id) = guard.path_to_id.get(&norm) {
            return id;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        guard.path_to_id.insert(norm.clone(), id);
        guard.id_to_path.insert(id, norm);
        id
    }

    fn path_of(&self, id: fileid3) -> Option<String> {
        self.inner
            .read()
            .expect("nfs inode read lock")
            .id_to_path
            .get(&id)
            .cloned()
    }

    fn remove_path(&self, rel_path: &str) {
        let norm = normalize_rel_path(rel_path);
        if norm.is_empty() {
            return;
        }
        let mut guard = self.inner.write().expect("nfs inode write lock");
        if let Some(id) = guard.path_to_id.remove(&norm) {
            guard.id_to_path.remove(&id);
        }
        let prefix = format!("{norm}/");
        let children: Vec<(String, fileid3)> = guard
            .path_to_id
            .iter()
            .filter(|(p, _)| p.starts_with(&prefix))
            .map(|(p, &id)| (p.clone(), id))
            .collect();
        for (p, id) in children {
            guard.path_to_id.remove(&p);
            guard.id_to_path.remove(&id);
        }
    }

    fn rename_path(&self, from_rel: &str, to_rel: &str) {
        let from = normalize_rel_path(from_rel);
        let to = normalize_rel_path(to_rel);
        if from.is_empty() || to.is_empty() || from == to {
            return;
        }
        let mut guard = self.inner.write().expect("nfs inode write lock");
        if let Some(old_id) = guard.path_to_id.remove(&to) {
            guard.id_to_path.remove(&old_id);
        }
        let from_prefix = format!("{from}/");
        let affected: Vec<(String, fileid3)> = guard
            .path_to_id
            .iter()
            .filter(|(p, _)| *p == &from || p.starts_with(&from_prefix))
            .map(|(p, &id)| (p.clone(), id))
            .collect();
        for (old_path, id) in affected {
            guard.path_to_id.remove(&old_path);
            let new_path = if old_path == from {
                to.clone()
            } else {
                format!("{to}{}", &old_path[from.len()..])
            };
            guard.path_to_id.insert(new_path.clone(), id);
            guard.id_to_path.insert(id, new_path);
        }
    }
}

fn normalize_rel_path(rel: &str) -> String {
    rel.replace('\\', "/")
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/")
}

fn join_rel_path(parent: &str, name: &str) -> String {
    let p = normalize_rel_path(parent);
    if p.is_empty() {
        name.to_owned()
    } else {
        format!("{p}/{name}")
    }
}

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

fn vfs_error_to_nfsstat(err: &RemoteEnvError) -> nfsstat3 {
    if err.is_not_found() {
        return nfsstat3::NFS3ERR_NOENT;
    }
    if err.is_forbidden() {
        return nfsstat3::NFS3ERR_ACCES;
    }
    if err.is_conflict() {
        return nfsstat3::NFS3ERR_EXIST;
    }
    if err.is_timeout() {
        return nfsstat3::NFS3ERR_IO;
    }
    match err {
        RemoteEnvError::InvalidPath(_) => nfsstat3::NFS3ERR_INVAL,
        RemoteEnvError::Unsupported(_) => nfsstat3::NFS3ERR_NOTSUPP,
        RemoteEnvError::Api(api_err) => {
            let kind = api_err.kind.as_str();
            let lower = api_err.message.to_ascii_lowercase();
            if kind == "not_empty" || lower.contains("directory not empty") {
                nfsstat3::NFS3ERR_NOTEMPTY
            } else if kind == "is_dir" || lower.contains("is a directory") {
                nfsstat3::NFS3ERR_ISDIR
            } else if kind == "not_dir" || lower.contains("not a directory") {
                nfsstat3::NFS3ERR_NOTDIR
            } else {
                nfsstat3::NFS3ERR_IO
            }
        }
        _ => nfsstat3::NFS3ERR_IO,
    }
}

fn stat_to_fattr3(fileid: fileid3, stat: &VfsStatInfo, uid: u32, gid: u32) -> fattr3 {
    let ftype = match stat.kind {
        VfsEntryKind::File => ftype3::NF3REG,
        VfsEntryKind::Dir => ftype3::NF3DIR,
        VfsEntryKind::Symlink => ftype3::NF3LNK,
    };
    let nlink = match stat.kind {
        VfsEntryKind::Dir => 2,
        VfsEntryKind::File | VfsEntryKind::Symlink => 1,
    };
    let mode = if stat.mode & 0o7777 != 0 {
        stat.mode & 0o7777
    } else {
        match stat.kind {
            VfsEntryKind::Dir => 0o755,
            VfsEntryKind::File => 0o644,
            VfsEntryKind::Symlink => 0o777,
        }
    };
    let mtime = if stat.mtime_ns >= 0 {
        let secs = (stat.mtime_ns / 1_000_000_000) as u32;
        let nsecs = (stat.mtime_ns % 1_000_000_000) as u32;
        nfstime3 {
            seconds: secs,
            nseconds: nsecs,
        }
    } else {
        nfstime3::default()
    };
    fattr3 {
        ftype,
        mode,
        nlink,
        uid,
        gid,
        size: stat.size,
        used: stat.size,
        rdev: specdata3::default(),
        fsid: 1,
        fileid,
        atime: mtime,
        mtime,
        ctime: mtime,
    }
}

/// 基于 `nfsserve` 的 macOS NFSv3 文件系统桥接实现。
pub struct MacosNfsFs {
    vfs: Arc<VfsEngine>,
    inodes: Arc<NfsInodeTable>,
    uid: u32,
    gid: u32,
}

impl MacosNfsFs {
    fn new(vfs: Arc<VfsEngine>) -> Self {
        Self {
            vfs,
            inodes: Arc::new(NfsInodeTable::new()),
            uid: 501,
            gid: 20,
        }
    }

    fn remote_abs_for_id(&self, id: fileid3) -> Result<(String, String), nfsstat3> {
        let rel = self.inodes.path_of(id).ok_or(nfsstat3::NFS3ERR_STALE)?;
        let abs = rel_to_remote_abs(self.vfs.remote_root(), &rel);
        Ok((rel, abs))
    }

    fn child_rel_and_abs(
        &self,
        dirid: fileid3,
        filename: &filename3,
    ) -> Result<(String, String), nfsstat3> {
        let name = std::str::from_utf8(filename.as_ref()).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        if name.is_empty() || name.contains('/') || name == "." || name == ".." {
            return Err(nfsstat3::NFS3ERR_INVAL);
        }
        let parent_rel = self.inodes.path_of(dirid).ok_or(nfsstat3::NFS3ERR_STALE)?;
        let child_rel = join_rel_path(&parent_rel, name);
        let child_abs = rel_to_remote_abs(self.vfs.remote_root(), &child_rel);
        Ok((child_rel, child_abs))
    }
}

#[async_trait]
impl NFSFileSystem for MacosNfsFs {
    fn capabilities(&self) -> VFSCapabilities {
        VFSCapabilities::ReadWrite
    }

    fn root_dir(&self) -> fileid3 {
        ROOT_FILEID
    }

    async fn lookup(&self, dirid: fileid3, filename: &filename3) -> Result<fileid3, nfsstat3> {
        let (child_rel, child_abs) = self.child_rel_and_abs(dirid, filename)?;
        self.vfs
            .stat(&child_abs)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        Ok(self.inodes.get_or_alloc(&child_rel))
    }

    async fn getattr(&self, id: fileid3) -> Result<fattr3, nfsstat3> {
        let (_rel, abs) = self.remote_abs_for_id(id)?;
        let stat = self
            .vfs
            .stat(&abs)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        Ok(stat_to_fattr3(id, &stat, self.uid, self.gid))
    }

    async fn setattr(&self, id: fileid3, setattr: sattr3) -> Result<fattr3, nfsstat3> {
        let (_rel, abs) = self.remote_abs_for_id(id)?;
        let mut latest_stat: Option<VfsStatInfo> = None;

        if let set_size3::size(new_size) = setattr.size {
            latest_stat = self
                .vfs
                .mutate(VfsMutateOp::Truncate {
                    path: abs.clone(),
                    size: new_size,
                })
                .await
                .map_err(|e| vfs_error_to_nfsstat(&e))?;
        }
        if let set_mode3::mode(new_mode) = setattr.mode {
            let res = self
                .vfs
                .mutate(VfsMutateOp::Chmod {
                    path: abs.clone(),
                    mode: new_mode & 0o7777,
                })
                .await
                .map_err(|e| vfs_error_to_nfsstat(&e))?;
            if res.is_some() {
                latest_stat = res;
            }
        }

        let stat = match latest_stat {
            Some(s) => s,
            None => self
                .vfs
                .stat(&abs)
                .await
                .map_err(|e| vfs_error_to_nfsstat(&e))?,
        };
        Ok(stat_to_fattr3(id, &stat, self.uid, self.gid))
    }

    async fn read(&self, id: fileid3, offset: u64, count: u32) -> Result<(Vec<u8>, bool), nfsstat3> {
        let (_rel, abs) = self.remote_abs_for_id(id)?;
        let stat = self
            .vfs
            .stat(&abs)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        let data = self
            .vfs
            .read(&abs, offset, count)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        let eof = offset.saturating_add(data.len() as u64) >= stat.size || data.is_empty();
        Ok((data, eof))
    }

    async fn write(&self, id: fileid3, offset: u64, data: &[u8]) -> Result<fattr3, nfsstat3> {
        let (_rel, abs) = self.remote_abs_for_id(id)?;
        let stat = self
            .vfs
            .write(&abs, offset, false, data)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        Ok(stat_to_fattr3(id, &stat, self.uid, self.gid))
    }

    async fn create(
        &self,
        dirid: fileid3,
        filename: &filename3,
        attr: sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let (child_rel, child_abs) = self.child_rel_and_abs(dirid, filename)?;
        let mode = match attr.mode {
            set_mode3::mode(m) if m & 0o7777 != 0 => m & 0o7777,
            _ => 0o644,
        };
        let stat = match self
            .vfs
            .mutate(VfsMutateOp::Create {
                path: child_abs.clone(),
                mode,
                exclusive: false,
            })
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?
        {
            Some(s) => s,
            None => self
                .vfs
                .stat(&child_abs)
                .await
                .map_err(|e| vfs_error_to_nfsstat(&e))?,
        };
        let id = self.inodes.get_or_alloc(&child_rel);
        Ok((id, stat_to_fattr3(id, &stat, self.uid, self.gid)))
    }

    async fn create_exclusive(
        &self,
        dirid: fileid3,
        filename: &filename3,
    ) -> Result<fileid3, nfsstat3> {
        let (child_rel, child_abs) = self.child_rel_and_abs(dirid, filename)?;
        self.vfs
            .mutate(VfsMutateOp::Create {
                path: child_abs,
                mode: 0o644,
                exclusive: true,
            })
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        Ok(self.inodes.get_or_alloc(&child_rel))
    }

    async fn mkdir(
        &self,
        dirid: fileid3,
        dirname: &filename3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let (child_rel, child_abs) = self.child_rel_and_abs(dirid, dirname)?;
        let stat = match self
            .vfs
            .mutate(VfsMutateOp::Mkdir {
                path: child_abs.clone(),
                mode: 0o755,
            })
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?
        {
            Some(s) => s,
            None => self
                .vfs
                .stat(&child_abs)
                .await
                .map_err(|e| vfs_error_to_nfsstat(&e))?,
        };
        let id = self.inodes.get_or_alloc(&child_rel);
        Ok((id, stat_to_fattr3(id, &stat, self.uid, self.gid)))
    }

    async fn remove(&self, dirid: fileid3, filename: &filename3) -> Result<(), nfsstat3> {
        let (child_rel, child_abs) = self.child_rel_and_abs(dirid, filename)?;
        let stat = self
            .vfs
            .stat(&child_abs)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        let op = match stat.kind {
            VfsEntryKind::Dir => VfsMutateOp::Rmdir { path: child_abs },
            VfsEntryKind::File | VfsEntryKind::Symlink => VfsMutateOp::Unlink { path: child_abs },
        };
        self.vfs
            .mutate(op)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        self.inodes.remove_path(&child_rel);
        Ok(())
    }

    async fn rename(
        &self,
        from_dirid: fileid3,
        from_filename: &filename3,
        to_dirid: fileid3,
        to_filename: &filename3,
    ) -> Result<(), nfsstat3> {
        let (from_rel, from_abs) = self.child_rel_and_abs(from_dirid, from_filename)?;
        let (to_rel, to_abs) = self.child_rel_and_abs(to_dirid, to_filename)?;
        self.vfs
            .mutate(VfsMutateOp::Rename {
                from: from_abs,
                to: to_abs,
                replace: true,
            })
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        self.inodes.rename_path(&from_rel, &to_rel);
        Ok(())
    }

    async fn readdir(
        &self,
        dirid: fileid3,
        start_after: fileid3,
        max_entries: usize,
    ) -> Result<ReadDirResult, nfsstat3> {
        let (dir_rel, dir_abs) = self.remote_abs_for_id(dirid)?;
        let entries = self
            .vfs
            .readdir(&dir_abs)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;

        let mut all_entries: Vec<DirEntry> = Vec::with_capacity(entries.len());
        for entry in entries {
            let child_rel = join_rel_path(&dir_rel, &entry.name);
            let fileid = self.inodes.get_or_alloc(&child_rel);
            let attr = stat_to_fattr3(fileid, &entry.stat, self.uid, self.gid);
            all_entries.push(DirEntry {
                fileid,
                name: entry.name.into_bytes().into(),
                attr,
            });
        }

        let start_idx = if start_after == 0 {
            0
        } else {
            match all_entries.iter().position(|e| e.fileid == start_after) {
                Some(idx) => idx + 1,
                None => all_entries.len(),
            }
        };

        let slice = &all_entries[start_idx..];
        let take_n = slice.len().min(max_entries);
        let end = start_idx + take_n >= all_entries.len();
        let page = all_entries.into_iter().skip(start_idx).take(take_n).collect();
        Ok(ReadDirResult { entries: page, end })
    }

    async fn symlink(
        &self,
        _dirid: fileid3,
        _linkname: &filename3,
        _symlink: &nfspath3,
        _attr: &sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        Err(nfsstat3::NFS3ERR_NOTSUPP)
    }

    async fn readlink(&self, id: fileid3) -> Result<nfspath3, nfsstat3> {
        let (_rel, abs) = self.remote_abs_for_id(id)?;
        let stat = self
            .vfs
            .stat(&abs)
            .await
            .map_err(|e| vfs_error_to_nfsstat(&e))?;
        match stat.symlink_target {
            Some(target) => Ok(target.into_bytes().into()),
            None => Err(nfsstat3::NFS3ERR_INVAL),
        }
    }
}

/// macOS 本地 NFSv3 虚拟挂载句柄实现。
pub struct MacosNfsMount {
    mount_path: PathBuf,
    server_task: Option<JoinHandle<()>>,
}

impl MacosNfsMount {
    /// 启动本地 NFSv3 服务端并挂载到 `spec.local_mount_path`。
    pub fn mount(
        spec: &MountSpec,
        vfs: Arc<VfsEngine>,
        rt: tokio::runtime::Handle,
    ) -> Result<Self, RemoteEnvError> {
        std::fs::create_dir_all(&spec.local_mount_path)?;
        let fs = MacosNfsFs::new(vfs);
        let listener = rt.block_on(NFSTcpListener::bind("127.0.0.1:0", fs))?;
        let port = listener.get_listen_port();

        let server_task = rt.spawn(async move {
            if let Err(err) = listener.handle_forever().await {
                tracing::debug!(error = %err, "macOS 本地 NFSv3 服务退出");
            }
        });

        let opts = format!(
            "nolocks,vers=3,tcp,soft,noac,port={port},mountport={port}"
        );
        let output = Command::new("mount_nfs")
            .args(["-o", &opts, "127.0.0.1:/"])
            .arg(&spec.local_mount_path)
            .output()?;

        if !output.status.success() {
            server_task.abort();
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(RemoteEnvError::Io(std::io::Error::other(format!(
                "mount_nfs failed ({}): {}",
                output.status,
                stderr.trim()
            ))));
        }

        Ok(Self {
            mount_path: spec.local_mount_path.clone(),
            server_task: Some(server_task),
        })
    }
}

impl VirtualMount for MacosNfsMount {
    fn mount_path(&self) -> &Path {
        &self.mount_path
    }

    fn invalidate(&self, _rel_paths: &[String]) {
        // 挂载选项已启用 `noac`，内核不缓存属性与数据，所有查询直达 VfsEngine。
    }

    fn invalidate_all(&self) {
        // 同上，`noac` 下无需额外内核通知。
    }

    fn unmount(mut self: Box<Self>) -> Result<(), RemoteEnvError> {
        let status = Command::new("umount")
            .args(["-f"])
            .arg(&self.mount_path)
            .status()?;
        if let Some(task) = self.server_task.take() {
            task.abort();
        }
        if !status.success() {
            return Err(RemoteEnvError::Io(std::io::Error::other(format!(
                "umount -f {} exited with {status}",
                self.mount_path.display()
            ))));
        }
        Ok(())
    }
}
