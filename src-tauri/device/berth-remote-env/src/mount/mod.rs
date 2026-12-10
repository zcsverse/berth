//! 跨平台虚拟文件系统挂载适配层与租约生命周期管理器。
//!
//! 平台驱动按 `cfg(target_os = ...)` 条件编译：
//! - Linux：[`linux_fuse`]（纯 Rust `fuser`，无 `libfuse` C 库依赖）；
//! - macOS：[`macos_nfs`]（纯 Rust `nfsserve` 本地 NFSv3 + `mount_nfs`）；
//! - Windows：[`win_winfsp`]（WinFsp 动态加载适配器）。

pub mod lease;

#[cfg(target_os = "linux")]
pub mod linux_fuse;
#[cfg(target_os = "macos")]
pub mod macos_nfs;
#[cfg(target_os = "windows")]
pub mod win_winfsp;

use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use lease::{
    cleanup_orphan_mounts, LeaseState, MountFactory, MountLeaseHandle, MountLeaseKey,
    MountLeaseManager, PlatformMountFactory, DEFAULT_DRAIN_TIMEOUT,
};

use crate::vfs::VfsEngine;
use crate::RemoteEnvError;

/// 挂载实例的只读描述信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountSpec {
    /// 目标节点 ID。
    pub device_id: i32,
    /// 节点 B 上的真实项目根目录。
    pub remote_root: String,
    /// 节点 A 上的本地挂载根目录。
    pub local_mount_path: PathBuf,
}

/// 跨平台虚拟文件系统挂载句柄。
///
/// 负责将内核态文件访问桥接到 [`crate::vfs::VfsEngine`]，并接收来自
/// [`crate::vfs::InvalidationHook`] 的内核缓存失效通知。
pub trait VirtualMount: Send + Sync {
    /// 返回本地挂载根目录路径。
    fn mount_path(&self) -> &Path;

    /// 通知操作系统内核失效指定相对路径（相对于项目根）的 dentry / inode / page 缓存。
    fn invalidate(&self, rel_paths: &[String]);

    /// 通知操作系统内核失效整个挂载根下的缓存（用于变更条目超限截断场景）。
    fn invalidate_all(&self);

    /// 卸载虚拟文件系统并释放平台资源。
    fn unmount(self: Box<Self>) -> Result<(), RemoteEnvError>;
}

/// 按当前操作系统平台挂载虚拟文件系统。
pub fn mount_platform(
    spec: &MountSpec,
    vfs: Arc<VfsEngine>,
    rt: tokio::runtime::Handle,
) -> Result<Box<dyn VirtualMount>, RemoteEnvError> {
    #[cfg(target_os = "linux")]
    {
        Ok(Box::new(linux_fuse::LinuxFuseMount::mount(spec, vfs, rt)?))
    }
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(macos_nfs::MacosNfsMount::mount(spec, vfs, rt)?))
    }
    #[cfg(target_os = "windows")]
    {
        Ok(Box::new(win_winfsp::WinFspMount::mount(spec, vfs, rt)?))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (spec, vfs, rt);
        Err(RemoteEnvError::Unsupported(
            "virtual mount is not supported on this platform".to_owned(),
        ))
    }
}
