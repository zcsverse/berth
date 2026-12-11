//! Windows 平台 WinFsp 虚拟挂载适配器（运行时动态加载 WinFsp DLL）。
//!
//! 职责：
//! - 挂载前通过 `winfsp::winfsp_init()` 检测 WinFsp 运行时，缺失时返回 [`RemoteEnvError::WinFspMissing`]；
//! - 实现 `winfsp::filesystem::FileSystemContext` 桥接 [`VfsEngine`] 的读写、目录遍历、创建、重命名与延迟删除；
//! - `unmount` 停止 dispatcher 并卸载挂载点。

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use berth_node::api::{VfsEntryKind, VfsMutateOp, VfsStatInfo};
use winfsp::filesystem::{
    DirBuffer, DirInfo, DirMarker, FileInfo, FileSystemContext, FileSecurity, OpenFileInfo,
    WideNameInfo,
};
use winfsp::host::{FileSystemHost, VolumeParams};
use winfsp::{FspError, U16CStr};

use crate::mount::{MountSpec, VirtualMount};
use crate::vfs::VfsEngine;
use crate::RemoteEnvError;

/// Windows FILE_ATTRIBUTE_DIRECTORY 标志位。
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
/// Windows FILE_ATTRIBUTE_NORMAL 标志位。
const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
/// Windows FILE_DIRECTORY_FILE 创建选项标志位。
const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
/// WinFsp `cleanup` 删除标志（`FspCleanupDelete`）。
const FSP_CLEANUP_DELETE: u32 = 0x01;

/// Windows NTSTATUS 常用错误码。
const STATUS_OBJECT_NAME_NOT_FOUND: i32 = 0xC000_0034_u32 as i32;
const STATUS_ACCESS_DENIED: i32 = 0xC000_0022_u32 as i32;
const STATUS_OBJECT_NAME_COLLISION: i32 = 0xC000_0035_u32 as i32;
const STATUS_INVALID_PARAMETER: i32 = 0xC000_000D_u32 as i32;
const STATUS_IO_TIMEOUT: i32 = 0xC000_00B5_u32 as i32;
const STATUS_UNEXPECTED_IO_ERROR: i32 = 0xC000_00E9_u32 as i32;
const STATUS_END_OF_FILE: i32 = 0xC000_0011_u32 as i32;

/// Unix 时间戳（纳秒）转 Windows FILETIME（100ns 为单位，自 1601-01-01 起）。
fn unix_ns_to_filetime(mtime_ns: i64) -> u64 {
    const EPOCH_DIFF_SECS: i64 = 11_644_473_600;
    if mtime_ns <= 0 {
        return (EPOCH_DIFF_SECS as u64) * 10_000_000;
    }
    let secs = mtime_ns / 1_000_000_000;
    let rem_ns = mtime_ns % 1_000_000_000;
    let win_secs = secs.saturating_add(EPOCH_DIFF_SECS).max(0) as u64;
    win_secs * 10_000_000 + (rem_ns.max(0) as u64) / 100
}

fn fill_file_info(stat: &VfsStatInfo, info: &mut FileInfo) {
    let ft = unix_ns_to_filetime(stat.mtime_ns);
    info.file_attributes = match stat.kind {
        VfsEntryKind::Dir => FILE_ATTRIBUTE_DIRECTORY,
        VfsEntryKind::File | VfsEntryKind::Symlink => FILE_ATTRIBUTE_NORMAL,
    };
    info.file_size = stat.size;
    info.allocation_size = (stat.size + 4095) & !4095;
    info.creation_time = ft;
    info.last_access_time = ft;
    info.last_write_time = ft;
    info.change_time = ft;
    info.index_number = stat.inode;
}

fn vfs_error_to_fsp(err: &RemoteEnvError) -> FspError {
    let code = if err.is_not_found() {
        STATUS_OBJECT_NAME_NOT_FOUND
    } else if err.is_forbidden() {
        STATUS_ACCESS_DENIED
    } else if err.is_conflict() {
        STATUS_OBJECT_NAME_COLLISION
    } else if err.is_timeout() {
        STATUS_IO_TIMEOUT
    } else if matches!(err, RemoteEnvError::InvalidPath(_)) {
        STATUS_INVALID_PARAMETER
    } else {
        STATUS_UNEXPECTED_IO_ERROR
    };
    FspError::NTSTATUS(code)
}

fn win_name_to_remote_abs(remote_root: &str, file_name: &U16CStr) -> String {
    let raw = file_name.to_string_lossy();
    let rel = raw
        .replace('\\', "/")
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/");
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

/// WinFsp 打开的文件/目录句柄上下文。
pub struct WinFspFileContext {
    remote_abs: String,
    is_dir: bool,
    delete_on_close: AtomicBool,
    dir_buffer: DirBuffer,
}

/// Windows WinFsp 文件系统实现，桥接 [`VfsEngine`]。
pub struct WinFspFs {
    vfs: Arc<VfsEngine>,
    rt: tokio::runtime::Handle,
}

impl WinFspFs {
    fn new(vfs: Arc<VfsEngine>, rt: tokio::runtime::Handle) -> Self {
        Self { vfs, rt }
    }
}

impl FileSystemContext for WinFspFs {
    type FileContext = WinFspFileContext;

    fn get_security_by_name(
        &self,
        file_name: &U16CStr,
        _security_descriptor: Option<&mut [c_void]>,
        _reparse_point_resolver: impl FnOnce(&U16CStr) -> Option<FileSecurity>,
    ) -> winfsp::Result<FileSecurity> {
        let abs = win_name_to_remote_abs(self.vfs.remote_root(), file_name);
        let stat = self
            .rt
            .block_on(self.vfs.stat(&abs))
            .map_err(|e| vfs_error_to_fsp(&e))?;
        let attributes = match stat.kind {
            VfsEntryKind::Dir => FILE_ATTRIBUTE_DIRECTORY,
            VfsEntryKind::File | VfsEntryKind::Symlink => FILE_ATTRIBUTE_NORMAL,
        };
        Ok(FileSecurity {
            reparse: false,
            sz_security_descriptor: 0,
            attributes,
        })
    }

    fn open(
        &self,
        file_name: &U16CStr,
        _create_options: u32,
        _granted_access: u32,
        file_info: &mut OpenFileInfo,
    ) -> winfsp::Result<Self::FileContext> {
        let abs = win_name_to_remote_abs(self.vfs.remote_root(), file_name);
        let stat = self
            .rt
            .block_on(self.vfs.stat(&abs))
            .map_err(|e| vfs_error_to_fsp(&e))?;
        fill_file_info(&stat, file_info.as_mut());
        Ok(WinFspFileContext {
            remote_abs: abs,
            is_dir: stat.kind == VfsEntryKind::Dir,
            delete_on_close: AtomicBool::new(false),
            dir_buffer: DirBuffer::new(),
        })
    }

    fn close(&self, _context: Self::FileContext) {}

    fn create(
        &self,
        file_name: &U16CStr,
        create_options: u32,
        _granted_access: u32,
        _file_attributes: u32,
        _security_descriptor: Option<&[c_void]>,
        _allocation_size: u64,
        _extra_buffer: Option<&[u8]>,
        _extra_buffer_is_reparse_point: bool,
        file_info: &mut OpenFileInfo,
    ) -> winfsp::Result<Self::FileContext> {
        let abs = win_name_to_remote_abs(self.vfs.remote_root(), file_name);
        let is_dir = (create_options & FILE_DIRECTORY_FILE) != 0;
        let op = if is_dir {
            VfsMutateOp::Mkdir {
                path: abs.clone(),
                mode: 0o755,
            }
        } else {
            VfsMutateOp::Create {
                path: abs.clone(),
                mode: 0o644,
                exclusive: true,
            }
        };
        let stat = match self
            .rt
            .block_on(self.vfs.mutate(op))
            .map_err(|e| vfs_error_to_fsp(&e))?
        {
            Some(s) => s,
            None => self
                .rt
                .block_on(self.vfs.stat(&abs))
                .map_err(|e| vfs_error_to_fsp(&e))?,
        };
        fill_file_info(&stat, file_info.as_mut());
        Ok(WinFspFileContext {
            remote_abs: abs,
            is_dir,
            delete_on_close: AtomicBool::new(false),
            dir_buffer: DirBuffer::new(),
        })
    }

    fn cleanup(&self, context: &Self::FileContext, _file_name: Option<&U16CStr>, flags: u32) {
        if (flags & FSP_CLEANUP_DELETE) != 0 || context.delete_on_close.load(Ordering::Relaxed) {
            let op = if context.is_dir {
                VfsMutateOp::Rmdir {
                    path: context.remote_abs.clone(),
                }
            } else {
                VfsMutateOp::Unlink {
                    path: context.remote_abs.clone(),
                }
            };
            let _ = self.rt.block_on(self.vfs.mutate(op));
        }
    }

    fn flush(
        &self,
        context: Option<&Self::FileContext>,
        file_info: &mut FileInfo,
    ) -> winfsp::Result<()> {
        if let Some(ctx) = context {
            if let Ok(stat) = self.rt.block_on(self.vfs.stat(&ctx.remote_abs)) {
                fill_file_info(&stat, file_info);
            }
        }
        Ok(())
    }

    fn get_file_info(
        &self,
        context: &Self::FileContext,
        file_info: &mut FileInfo,
    ) -> winfsp::Result<()> {
        let stat = self
            .rt
            .block_on(self.vfs.stat(&context.remote_abs))
            .map_err(|e| vfs_error_to_fsp(&e))?;
        fill_file_info(&stat, file_info);
        Ok(())
    }

    fn overwrite(
        &self,
        context: &Self::FileContext,
        _file_attributes: u32,
        _replace_file_attributes: bool,
        _allocation_size: u64,
        _extra_buffer: Option<&[u8]>,
        file_info: &mut FileInfo,
    ) -> winfsp::Result<()> {
        let stat = match self
            .rt
            .block_on(self.vfs.mutate(VfsMutateOp::Truncate {
                path: context.remote_abs.clone(),
                size: 0,
            }))
            .map_err(|e| vfs_error_to_fsp(&e))?
        {
            Some(s) => s,
            None => self
                .rt
                .block_on(self.vfs.stat(&context.remote_abs))
                .map_err(|e| vfs_error_to_fsp(&e))?,
        };
        fill_file_info(&stat, file_info);
        Ok(())
    }

    fn read(
        &self,
        context: &Self::FileContext,
        buffer: &mut [u8],
        offset: u64,
    ) -> winfsp::Result<u32> {
        let bytes = self
            .rt
            .block_on(
                self.vfs
                    .read(&context.remote_abs, offset, buffer.len() as u32),
            )
            .map_err(|e| vfs_error_to_fsp(&e))?;
        if bytes.is_empty() {
            return Err(FspError::NTSTATUS(STATUS_END_OF_FILE));
        }
        let n = bytes.len().min(buffer.len());
        buffer[..n].copy_from_slice(&bytes[..n]);
        Ok(n as u32)
    }

    fn write(
        &self,
        context: &Self::FileContext,
        buffer: &[u8],
        offset: u64,
        write_to_eof: bool,
        _constrained_io: bool,
        file_info: &mut FileInfo,
    ) -> winfsp::Result<u32> {
        let actual_offset = if write_to_eof {
            self.rt
                .block_on(self.vfs.stat(&context.remote_abs))
                .map_err(|e| vfs_error_to_fsp(&e))?
                .size
        } else {
            offset
        };
        let stat = self
            .rt
            .block_on(self.vfs.write(&context.remote_abs, actual_offset, false, buffer))
            .map_err(|e| vfs_error_to_fsp(&e))?;
        fill_file_info(&stat, file_info);
        Ok(buffer.len() as u32)
    }

    fn set_file_size(
        &self,
        context: &Self::FileContext,
        new_size: u64,
        _set_allocation_size: bool,
        file_info: &mut FileInfo,
    ) -> winfsp::Result<()> {
        let stat = match self
            .rt
            .block_on(self.vfs.mutate(VfsMutateOp::Truncate {
                path: context.remote_abs.clone(),
                size: new_size,
            }))
            .map_err(|e| vfs_error_to_fsp(&e))?
        {
            Some(s) => s,
            None => self
                .rt
                .block_on(self.vfs.stat(&context.remote_abs))
                .map_err(|e| vfs_error_to_fsp(&e))?,
        };
        fill_file_info(&stat, file_info);
        Ok(())
    }

    fn rename(
        &self,
        _context: &Self::FileContext,
        file_name: &U16CStr,
        new_file_name: &U16CStr,
        replace_if_exists: bool,
    ) -> winfsp::Result<()> {
        let from = win_name_to_remote_abs(self.vfs.remote_root(), file_name);
        let to = win_name_to_remote_abs(self.vfs.remote_root(), new_file_name);
        self.rt
            .block_on(self.vfs.mutate(VfsMutateOp::Rename {
                from,
                to,
                replace: replace_if_exists,
            }))
            .map_err(|e| vfs_error_to_fsp(&e))?;
        Ok(())
    }

    fn set_delete(
        &self,
        context: &Self::FileContext,
        _file_name: &U16CStr,
        delete_file: bool,
    ) -> winfsp::Result<()> {
        context.delete_on_close.store(delete_file, Ordering::Relaxed);
        Ok(())
    }

    fn read_directory(
        &self,
        context: &Self::FileContext,
        _pattern: Option<&U16CStr>,
        marker: DirMarker,
        buffer: &mut [u8],
    ) -> winfsp::Result<u32> {
        if let Ok(lock) = context.dir_buffer.acquire(marker.is_none(), None) {
            let entries = self
                .rt
                .block_on(self.vfs.readdir(&context.remote_abs))
                .map_err(|e| vfs_error_to_fsp(&e))?;
            let mut dir_info = DirInfo::<255>::new();
            for entry in entries {
                dir_info.reset();
                fill_file_info(&entry.stat, dir_info.file_info_mut());
                if dir_info.set_name(&entry.name).is_ok() {
                    let _ = lock.write(&mut dir_info);
                }
            }
        }
        Ok(context.dir_buffer.read(marker, buffer))
    }
}

/// 进程级 WinFsp 运行时初始化守卫：仅初始化一次并常驻进程生命周期，
/// 避免每次 `mount` 返回后提前 drop `FspInit`。
static WINFSP_INIT: OnceLock<Result<winfsp::FspInit, ()>> = OnceLock::new();

fn ensure_winfsp_init() -> Result<(), RemoteEnvError> {
    match WINFSP_INIT.get_or_init(|| winfsp::winfsp_init().map_err(|_| ())) {
        Ok(_) => Ok(()),
        Err(()) => Err(RemoteEnvError::WinFspMissing),
    }
}

/// Windows WinFsp 虚拟挂载句柄实现。
pub struct WinFspMount {
    mount_path: PathBuf,
    host: Mutex<Option<FileSystemHost<WinFspFs>>>,
}

// SAFETY: `FileSystemHost` 仅在挂载/卸载阶段经 `Mutex` 独占访问，WinFsp 驱动自身负责并发调度。
unsafe impl Send for WinFspMount {}
unsafe impl Sync for WinFspMount {}

impl WinFspMount {
    /// 检测 WinFsp 运行时并挂载到 `spec.local_mount_path`。
    pub fn mount(
        spec: &MountSpec,
        vfs: Arc<VfsEngine>,
        rt: tokio::runtime::Handle,
    ) -> Result<Self, RemoteEnvError> {
        // 动态加载 WinFsp DLL；仅初始化一次并常驻进程生命周期，未安装时返回明确结构化错误码。
        ensure_winfsp_init()?;

        // WinFsp 挂载到目录路径时要求父目录存在且目标路径尚不存在；
        // 若目标路径已被提前创建为空目录，先移除再由 WinFsp 挂载。
        if let Some(parent) = spec.local_mount_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        if spec.local_mount_path.is_dir() {
            let is_empty = std::fs::read_dir(&spec.local_mount_path)
                .map(|mut entries| entries.next().is_none())
                .unwrap_or(false);
            if is_empty {
                std::fs::remove_dir(&spec.local_mount_path)?;
            }
        }

        let mut volume_params = VolumeParams::new();
        volume_params
            .filesystem_name("BerthRemoteEnv")
            .case_sensitive_search(true)
            .case_preserved_names(true)
            .unicode_on_disk(true)
            .file_info_timeout(1000);

        let fs = WinFspFs::new(vfs, rt);
        // 与 `host` 字段同为默认的 FineGuard：表达式里默认类型参数不参与推断，不标注时 `start()` 有歧义。
        let mut host: FileSystemHost<WinFspFs> = FileSystemHost::new(volume_params, fs)
            .map_err(|err| RemoteEnvError::Io(std::io::Error::other(format!("WinFsp create failed: {err}"))))?;
        host.mount(&spec.local_mount_path)
            .map_err(|err| RemoteEnvError::Io(std::io::Error::other(format!("WinFsp mount failed: {err}"))))?;
        host.start()
            .map_err(|err| RemoteEnvError::Io(std::io::Error::other(format!("WinFsp start failed: {err}"))))?;

        Ok(Self {
            mount_path: spec.local_mount_path.clone(),
            host: Mutex::new(Some(host)),
        })
    }
}

impl VirtualMount for WinFspMount {
    fn mount_path(&self) -> &Path {
        &self.mount_path
    }

    fn invalidate(&self, _rel_paths: &[String]) {
        // WinFsp 使用较短 `file_info_timeout`（1s），远端写入由 VfsEngine 内存缓存立即生效。
    }

    fn invalidate_all(&self) {}

    fn unmount(self: Box<Self>) -> Result<(), RemoteEnvError> {
        if let Some(mut host) = self.host.lock().expect("winfsp host lock").take() {
            host.stop();
            host.unmount();
        }
        Ok(())
    }
}
