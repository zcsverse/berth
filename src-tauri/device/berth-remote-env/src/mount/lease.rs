//! 虚拟挂载租约生命周期管理器（`MountLeaseManager`）与崩溃残留孤儿挂载点清理。
//!
//! 状态机（按 `(device_id, remote_root)` 共享）：
//! - `Mounting`：首个终端请求触发挂载与目录树快照预热；并发到达的同 key 请求等待完成后复用；
//! - `Active`：已挂载，维护引用计数 `ref_count >= 1`；
//! - `Draining`：`ref_count == 0` 后进入延迟回收期（默认 30 秒），期间新请求可取消定时器无缝复用；
//! - `Unmounting`：回收期到期或宿主 `shutdown_all()`，执行 `VirtualMount::unmount` 并释放全部缓存。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::mount::{mount_platform, MountSpec, VirtualMount};
use crate::path_map::{OsKind, PathMapper};
use crate::vfs::{InvalidationHook, VfsEngine};
use crate::RemoteEnvError;

/// 默认 `Draining` 延迟回收时长（30 秒）。
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_secs(30);

/// 默认树快照预热忽略目录。
const DEFAULT_WARM_IGNORES: &[&str] = &[".git", "node_modules", "target", ".venv", "dist"];

/// 默认树快照预热条目上限。
const DEFAULT_WARM_MAX_ENTRIES: usize = 50_000;

/// 租约共享键：同设备同远端项目根共享一个虚拟挂载实例。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct MountLeaseKey {
    /// 目标节点 ID。
    pub device_id: i32,
    /// 规范化后的远端项目根目录。
    pub remote_root: String,
}

impl MountLeaseKey {
    /// 构造并规范化共享键。
    pub fn new(device_id: i32, remote_root: impl Into<String>) -> Self {
        let raw = remote_root.into();
        let trimmed = if raw.len() > 1 {
            raw.trim_end_matches(['/', '\\']).to_owned()
        } else {
            raw
        };
        Self {
            device_id,
            remote_root: trimmed,
        }
    }
}

/// 租约生命周期状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseState {
    /// 正在挂载并预热目录树快照。
    Mounting,
    /// 已挂载且有活跃引用（`ref_count >= 1`）。
    Active,
    /// 无活跃引用，等待 30 秒延迟回收。
    Draining,
    /// 正在卸载并释放资源。
    Unmounting,
}

/// 虚拟挂载工厂抽象：默认走当前平台实现，单元测试可注入内存 MockMount。
pub trait MountFactory: Send + Sync {
    /// 创建并挂载一个 [`VirtualMount`] 实例。
    fn mount(
        &self,
        spec: &MountSpec,
        vfs: Arc<VfsEngine>,
        rt: tokio::runtime::Handle,
    ) -> Result<Box<dyn VirtualMount>, RemoteEnvError>;
}

/// 默认跨平台挂载工厂（委托给 [`mount_platform`]）。
#[derive(Debug, Default, Clone, Copy)]
pub struct PlatformMountFactory;

impl MountFactory for PlatformMountFactory {
    fn mount(
        &self,
        spec: &MountSpec,
        vfs: Arc<VfsEngine>,
        rt: tokio::runtime::Handle,
    ) -> Result<Box<dyn VirtualMount>, RemoteEnvError> {
        mount_platform(spec, vfs, rt)
    }
}

/// 返回给调用方的活跃租约句柄（只读快照，供终端启动与 `LocalExecServer` 查询）。
#[derive(Clone)]
pub struct MountLeaseHandle {
    /// 全局唯一租约 ID（传给 `BERTH_REMOTE_ENV_LEASE`）。
    pub lease_id: String,
    /// 挂载规格（包含确定的本地挂载目录）。
    pub spec: MountSpec,
    /// 远端节点操作系统类型。
    pub remote_os: OsKind,
    /// 双向路径翻译器。
    pub path_mapper: PathMapper,
    /// 绑定的 VFS 引擎。
    pub vfs: Arc<VfsEngine>,
}

/// 将 [`VfsEngine`] 的缓存失效回调转发给 [`VirtualMount::invalidate`] 的桥接钩子。
struct MountInvalidationHook {
    mount: Arc<RwLock<Option<Box<dyn VirtualMount>>>>,
}

impl InvalidationHook for MountInvalidationHook {
    fn on_invalidate_paths(&self, rel_paths: &[String]) {
        if let Some(mount) = self.mount.read().expect("mount hook lock").as_ref() {
            mount.invalidate(rel_paths);
        }
    }

    fn on_invalidate_all(&self) {
        if let Some(mount) = self.mount.read().expect("mount hook lock").as_ref() {
            mount.invalidate_all();
        }
    }
}

/// 内部租约表条目。
///
/// - **派生来源**：终端调用 `MountLeaseManager::acquire` 时按 `(device_id, remote_root)` 创建；
/// - **失效方**：`release` 延迟回收到期或宿主调用 `shutdown_all` 时卸载并移除。
enum LeaseRecord {
    Mounting {
        notify: Arc<Notify>,
    },
    Mounted(MountedLease),
}

struct MountedLease {
    lease_id: String,
    state: LeaseState,
    ref_count: usize,
    generation: u64,
    spec: MountSpec,
    remote_os: OsKind,
    path_mapper: PathMapper,
    vfs: Arc<VfsEngine>,
    mount: Arc<RwLock<Option<Box<dyn VirtualMount>>>>,
    drain_task: Option<JoinHandle<()>>,
}

impl MountedLease {
    fn to_handle(&self) -> MountLeaseHandle {
        MountLeaseHandle {
            lease_id: self.lease_id.clone(),
            spec: self.spec.clone(),
            remote_os: self.remote_os,
            path_mapper: self.path_mapper.clone(),
            vfs: self.vfs.clone(),
        }
    }
}

struct LeaseTable {
    by_key: HashMap<MountLeaseKey, LeaseRecord>,
    by_id: HashMap<String, MountLeaseKey>,
}

/// 跨终端共享虚拟挂载租约的生命周期管理器。
pub struct MountLeaseManager {
    mounts_root: PathBuf,
    drain_timeout: Duration,
    factory: Arc<dyn MountFactory>,
    table: Arc<Mutex<LeaseTable>>,
}

impl MountLeaseManager {
    /// 使用默认平台挂载工厂与 30 秒 `Draining` 回收超时构造管理器。
    pub fn new(mounts_root: impl Into<PathBuf>) -> Self {
        Self::with_options(
            mounts_root,
            DEFAULT_DRAIN_TIMEOUT,
            Arc::new(PlatformMountFactory),
        )
    }

    /// 使用自定义回收时长与 [`MountFactory`] 构造管理器（便于单元测试注入 MockMount）。
    pub fn with_options(
        mounts_root: impl Into<PathBuf>,
        drain_timeout: Duration,
        factory: Arc<dyn MountFactory>,
    ) -> Self {
        Self {
            mounts_root: mounts_root.into(),
            drain_timeout,
            factory,
            table: Arc::new(Mutex::new(LeaseTable {
                by_key: HashMap::new(),
                by_id: HashMap::new(),
            })),
        }
    }

    /// 返回挂载根目录。
    pub fn mounts_root(&self) -> &Path {
        &self.mounts_root
    }

    /// 计算 `(device_id, remote_root)` 对应的确定性本地挂载路径，保证原生会话可恢复。
    pub fn deterministic_mount_path(&self, device_id: i32, remote_root: &str) -> PathBuf {
        let key = MountLeaseKey::new(device_id, remote_root);
        let hash = fnv1a_64_hex(&key.remote_root);
        self.mounts_root
            .join(device_id.to_string())
            .join(hash)
    }

    /// 获取或创建 `(device_id, remote_root)` 对应的共享虚拟挂载租约。
    ///
    /// - `Active`：直接增加引用计数并复用；
    /// - `Draining`：取消延迟回收定时器，恢复 `Active` 无缝复用；
    /// - `Mounting`：等待并发中的首次挂载完成后复用；
    /// - 未挂载：执行首次挂载、注册内核失效钩子并预热目录树快照。
    pub async fn acquire(
        &self,
        device_id: i32,
        remote_root: impl Into<String>,
        remote_os: OsKind,
        vfs: Arc<VfsEngine>,
    ) -> Result<MountLeaseHandle, RemoteEnvError> {
        let key = MountLeaseKey::new(device_id, remote_root);

        loop {
            let wait_notify = {
                let mut table = self.table.lock().expect("lease table lock");
                match table.by_key.get_mut(&key) {
                    Some(LeaseRecord::Mounted(entry)) => match entry.state {
                        LeaseState::Active => {
                            entry.ref_count += 1;
                            return Ok(entry.to_handle());
                        }
                        LeaseState::Draining => {
                            if let Some(task) = entry.drain_task.take() {
                                task.abort();
                            }
                            entry.generation = entry.generation.wrapping_add(1);
                            entry.state = LeaseState::Active;
                            entry.ref_count = 1;
                            return Ok(entry.to_handle());
                        }
                        LeaseState::Mounting | LeaseState::Unmounting => {
                            let notify = Arc::new(Notify::new());
                            Some(notify)
                        }
                    },
                    Some(LeaseRecord::Mounting { notify }) => Some(notify.clone()),
                    None => {
                        let notify = Arc::new(Notify::new());
                        table
                            .by_key
                            .insert(key.clone(), LeaseRecord::Mounting { notify });
                        None
                    }
                }
            };

            if let Some(notify) = wait_notify {
                // 等待正在进行的挂载或卸载结束，然后重新尝试获取。
                tokio::select! {
                    _ = notify.notified() => {}
                    _ = tokio::time::sleep(Duration::from_millis(20)) => {}
                }
                continue;
            }

            // 本协程获得首次挂载权。
            let local_mount_path = self.deterministic_mount_path(key.device_id, &key.remote_root);
            let spec = MountSpec {
                device_id: key.device_id,
                remote_root: key.remote_root.clone(),
                local_mount_path: local_mount_path.clone(),
            };

            let factory = self.factory.clone();
            let spec_for_mount = spec.clone();
            let vfs_for_mount = vfs.clone();
            let rt_handle = tokio::runtime::Handle::current();

            let mount_result = tokio::task::spawn_blocking(move || {
                factory.mount(&spec_for_mount, vfs_for_mount, rt_handle)
            })
            .await
            .map_err(|err| {
                RemoteEnvError::Io(std::io::Error::other(format!(
                    "mount worker panicked: {err}"
                )))
            })?;

            let mount = match mount_result {
                Ok(m) => m,
                Err(err) => {
                    // 挂载失败：清理空目录并移除 Mounting 占位，唤醒等待者。
                    let _ = std::fs::remove_dir(&local_mount_path);
                    self.remove_mounting_placeholder(&key);
                    return Err(err);
                }
            };

            let mount_slot = Arc::new(RwLock::new(Some(mount)));
            vfs.set_invalidation_hook(Some(Arc::new(MountInvalidationHook {
                mount: mount_slot.clone(),
            })));

            // 预热目录树元数据快照（失败仅记录日志，不阻断已成功建立的挂载）。
            let ignores: Vec<String> = DEFAULT_WARM_IGNORES.iter().map(|s| (*s).to_owned()).collect();
            if let Err(err) = vfs
                .warm_tree_snapshot(&ignores, Some(DEFAULT_WARM_MAX_ENTRIES))
                .await
            {
                tracing::warn!(
                    device_id = key.device_id,
                    remote_root = %key.remote_root,
                    error = %err,
                    "目录树快照预热失败，将按需懒加载元数据"
                );
            }

            let lease_id = Uuid::new_v4().to_string();
            let path_mapper = PathMapper::new(
                &local_mount_path,
                OsKind::current(),
                &key.remote_root,
                remote_os,
            );
            let entry = MountedLease {
                lease_id: lease_id.clone(),
                state: LeaseState::Active,
                ref_count: 1,
                generation: 1,
                spec,
                remote_os,
                path_mapper,
                vfs,
                mount: mount_slot,
                drain_task: None,
            };
            let handle = entry.to_handle();

            let notify = {
                let mut table = self.table.lock().expect("lease table lock");
                let prev = table.by_key.insert(key.clone(), LeaseRecord::Mounted(entry));
                table.by_id.insert(lease_id, key);
                match prev {
                    Some(LeaseRecord::Mounting { notify }) => Some(notify),
                    _ => None,
                }
            };
            if let Some(n) = notify {
                n.notify_waiters();
            }
            return Ok(handle);
        }
    }

    /// 释放一个终端对租约的引用。
    ///
    /// 当 `ref_count` 降至 0 时转入 `Draining` 并启动延迟回收定时器；
    /// 定时器到期前若有新终端 `acquire` 同 key，将取消回收并无缝复用。
    pub fn release(&self, lease_id: &str) {
        let mut table = self.table.lock().expect("lease table lock");
        let Some(key) = table.by_id.get(lease_id).cloned() else {
            return;
        };
        let Some(LeaseRecord::Mounted(entry)) = table.by_key.get_mut(&key) else {
            return;
        };
        if entry.state != LeaseState::Active {
            return;
        }
        if entry.ref_count > 1 {
            entry.ref_count -= 1;
            return;
        }

        entry.ref_count = 0;
        entry.state = LeaseState::Draining;
        entry.generation = entry.generation.wrapping_add(1);
        let expected_gen = entry.generation;
        let lease_id_owned = entry.lease_id.clone();

        let table_arc = self.table.clone();
        let drain_timeout = self.drain_timeout;
        let key_owned = key.clone();

        let task = tokio::spawn(async move {
            tokio::time::sleep(drain_timeout).await;
            unmount_if_draining(table_arc, key_owned, lease_id_owned, expected_gen).await;
        });
        entry.drain_task = Some(task);
    }

    /// 按 `lease_id` 查询租约句柄（`Active` 或 `Draining` 期间均有效）。
    pub fn get(&self, lease_id: &str) -> Option<MountLeaseHandle> {
        let table = self.table.lock().expect("lease table lock");
        let key = table.by_id.get(lease_id)?;
        match table.by_key.get(key) {
            Some(LeaseRecord::Mounted(entry))
                if matches!(entry.state, LeaseState::Active | LeaseState::Draining) =>
            {
                Some(entry.to_handle())
            }
            _ => None,
        }
    }

    /// 查询指定 `lease_id` 当前的生命周期状态。
    pub fn state_of(&self, lease_id: &str) -> Option<LeaseState> {
        let table = self.table.lock().expect("lease table lock");
        let key = table.by_id.get(lease_id)?;
        match table.by_key.get(key) {
            Some(LeaseRecord::Mounted(entry)) => Some(entry.state),
            Some(LeaseRecord::Mounting { .. }) => Some(LeaseState::Mounting),
            None => None,
        }
    }

    /// 查询指定 `lease_id` 当前的引用计数。
    pub fn ref_count(&self, lease_id: &str) -> Option<usize> {
        let table = self.table.lock().expect("lease table lock");
        let key = table.by_id.get(lease_id)?;
        match table.by_key.get(key) {
            Some(LeaseRecord::Mounted(entry)) => Some(entry.ref_count),
            _ => None,
        }
    }

    /// 宿主退出时立即卸载全部虚拟挂载并清空全部内存缓存。
    pub async fn shutdown_all(&self) {
        let entries: Vec<MountedLease> = {
            let mut table = self.table.lock().expect("lease table lock");
            table.by_id.clear();
            let mut out = Vec::new();
            for (_, rec) in table.by_key.drain() {
                match rec {
                    LeaseRecord::Mounted(mut entry) => {
                        if let Some(task) = entry.drain_task.take() {
                            task.abort();
                        }
                        entry.state = LeaseState::Unmounting;
                        out.push(entry);
                    }
                    LeaseRecord::Mounting { notify } => {
                        notify.notify_waiters();
                    }
                }
            }
            out
        };

        for entry in entries {
            teardown_mounted_lease(entry.vfs, entry.mount, entry.spec.local_mount_path).await;
        }
    }

    fn remove_mounting_placeholder(&self, key: &MountLeaseKey) {
        let notify = {
            let mut table = self.table.lock().expect("lease table lock");
            match table.by_key.remove(key) {
                Some(LeaseRecord::Mounting { notify }) => Some(notify),
                Some(other) => {
                    table.by_key.insert(key.clone(), other);
                    None
                }
                None => None,
            }
        };
        if let Some(n) = notify {
            n.notify_waiters();
        }
    }
}

async fn unmount_if_draining(
    table_arc: Arc<Mutex<LeaseTable>>,
    key: MountLeaseKey,
    lease_id: String,
    expected_gen: u64,
) {
    let teardown = {
        let mut table = table_arc.lock().expect("lease table lock");
        let should_unmount = matches!(
            table.by_key.get(&key),
            Some(LeaseRecord::Mounted(entry))
                if entry.state == LeaseState::Draining && entry.generation == expected_gen
        );
        if !should_unmount {
            return;
        }
        table.by_id.remove(&lease_id);
        match table.by_key.remove(&key) {
            Some(LeaseRecord::Mounted(entry)) => Some(entry),
            _ => None,
        }
    };

    if let Some(entry) = teardown {
        teardown_mounted_lease(entry.vfs, entry.mount, entry.spec.local_mount_path).await;
    }
}

async fn teardown_mounted_lease(
    vfs: Arc<VfsEngine>,
    mount_slot: Arc<RwLock<Option<Box<dyn VirtualMount>>>>,
    mount_path: PathBuf,
) {
    // 先解除失效回调并清空纯内存缓存，再卸载内核挂载点。
    vfs.set_invalidation_hook(None);
    vfs.clear_cache();

    let maybe_mount = mount_slot.write().expect("mount slot write lock").take();
    if let Some(mount) = maybe_mount {
        let res = tokio::task::spawn_blocking(move || mount.unmount()).await;
        match res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                tracing::warn!(
                    path = %mount_path.display(),
                    error = %err,
                    "卸载虚拟挂载点失败"
                );
            }
            Err(err) => {
                tracing::warn!(
                    path = %mount_path.display(),
                    error = %err,
                    "卸载虚拟挂载点任务异常中止"
                );
            }
        }
    }
}

/// 宿主启动时清理上次异常崩溃遗留的孤儿挂载点。
///
/// 扫描 `<mounts_root>/<device_id>/<hash>`，执行平台级强制/延迟卸载并移除空目录；
/// 返回本次尝试清理过的孤儿目录列表。
pub fn cleanup_orphan_mounts(mounts_root: &Path) -> Vec<PathBuf> {
    let mut cleaned = Vec::new();
    let Ok(device_dirs) = std::fs::read_dir(mounts_root) else {
        return cleaned;
    };

    for dev_entry in device_dirs.flatten() {
        let dev_path = dev_entry.path();
        if !dev_path.is_dir() {
            continue;
        }
        if let Ok(mount_dirs) = std::fs::read_dir(&dev_path) {
            for mnt_entry in mount_dirs.flatten() {
                let mnt_path = mnt_entry.path();
                if !mnt_path.is_dir() {
                    continue;
                }
                platform_cleanup_orphan(&mnt_path);
                let _ = std::fs::remove_dir(&mnt_path);
                cleaned.push(mnt_path);
            }
        }
        // 若设备目录已为空则顺手清理。
        let _ = std::fs::remove_dir(&dev_path);
    }

    cleaned
}

fn platform_cleanup_orphan(mount_path: &Path) {
    #[cfg(target_os = "linux")]
    {
        let _ = crate::mount::linux_fuse::fallback_unmount_linux(mount_path);
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("umount")
            .args(["-f"])
            .arg(mount_path)
            .status();
    }
    #[cfg(target_os = "windows")]
    {
        // WinFsp 挂载随进程退出自动释放，无需外部卸载命令。
        let _ = mount_path;
    }
}

/// 确定性 64 位 FNV-1a 十六进制哈希，用于将 `remote_root` 映射为稳定目录名。
fn fnv1a_64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use berth_node::api::{VfsDirEntry, VfsEntryKind, VfsMutateOp, VfsStatInfo};

    use super::*;
    use crate::vfs::{VfsBackend, VfsTreeEntry, VfsTreeSnapshot};

    struct DummyBackend {
        warm_calls: AtomicUsize,
    }

    impl DummyBackend {
        fn new() -> Self {
            Self {
                warm_calls: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait]
    impl VfsBackend for DummyBackend {
        async fn stat(&self, _path: &str) -> Result<VfsStatInfo, RemoteEnvError> {
            Ok(VfsStatInfo {
                kind: VfsEntryKind::File,
                size: 4,
                mode: 0o644,
                mtime_ns: 1,
                inode: 1,
                etag: "4:1".into(),
                symlink_target: None,
            })
        }

        async fn readdir(&self, _path: &str) -> Result<Vec<VfsDirEntry>, RemoteEnvError> {
            Ok(vec![])
        }

        async fn tree_snapshot(
            &self,
            root: &str,
            _ignores: &[String],
            _max_entries: Option<usize>,
        ) -> Result<VfsTreeSnapshot, RemoteEnvError> {
            self.warm_calls.fetch_add(1, Ordering::SeqCst);
            Ok(VfsTreeSnapshot {
                root: root.to_owned(),
                entries: vec![VfsTreeEntry {
                    path: "README.md".to_owned(),
                    stat: VfsStatInfo {
                        kind: VfsEntryKind::File,
                        size: 5,
                        mode: 0o644,
                        mtime_ns: 1,
                        inode: 2,
                        etag: "5:1".into(),
                        symlink_target: None,
                    },
                }],
                truncated: false,
            })
        }

        async fn read(&self, _path: &str, _offset: u64, _len: u32) -> Result<Vec<u8>, RemoteEnvError> {
            Ok(b"hello".to_vec())
        }

        async fn write(
            &self,
            _path: &str,
            _offset: u64,
            _truncate: bool,
            _data: &[u8],
        ) -> Result<VfsStatInfo, RemoteEnvError> {
            self.stat("").await
        }

        async fn mutate(&self, _op: VfsMutateOp) -> Result<Option<VfsStatInfo>, RemoteEnvError> {
            Ok(None)
        }
    }

    struct MockMountState {
        mount_calls: AtomicUsize,
        unmount_calls: AtomicUsize,
        invalidated: Mutex<Vec<Vec<String>>>,
        invalidate_all_calls: AtomicUsize,
    }

    impl MockMountState {
        fn new() -> Self {
            Self {
                mount_calls: AtomicUsize::new(0),
                unmount_calls: AtomicUsize::new(0),
                invalidated: Mutex::new(Vec::new()),
                invalidate_all_calls: AtomicUsize::new(0),
            }
        }
    }

    struct MockMount {
        path: PathBuf,
        state: Arc<MockMountState>,
    }

    impl VirtualMount for MockMount {
        fn mount_path(&self) -> &Path {
            &self.path
        }

        fn invalidate(&self, rel_paths: &[String]) {
            self.state
                .invalidated
                .lock()
                .unwrap()
                .push(rel_paths.to_vec());
        }

        fn invalidate_all(&self) {
            self.state
                .invalidate_all_calls
                .fetch_add(1, Ordering::SeqCst);
        }

        fn unmount(self: Box<Self>) -> Result<(), RemoteEnvError> {
            self.state.unmount_calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    struct MockFactory {
        state: Arc<MockMountState>,
    }

    impl MountFactory for MockFactory {
        fn mount(
            &self,
            spec: &MountSpec,
            _vfs: Arc<VfsEngine>,
            _rt: tokio::runtime::Handle,
        ) -> Result<Box<dyn VirtualMount>, RemoteEnvError> {
            std::fs::create_dir_all(&spec.local_mount_path)?;
            self.state.mount_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(MockMount {
                path: spec.local_mount_path.clone(),
                state: self.state.clone(),
            }))
        }
    }

    #[tokio::test]
    async fn lease_manager_reuse_draining_reacquire_and_expire() {
        let tmp = tempfile::tempdir().unwrap();
        let mount_state = Arc::new(MockMountState::new());
        let manager = MountLeaseManager::with_options(
            tmp.path(),
            Duration::from_millis(80),
            Arc::new(MockFactory {
                state: mount_state.clone(),
            }),
        );

        let backend = Arc::new(DummyBackend::new());
        let vfs = Arc::new(VfsEngine::new("/srv/app", backend.clone()));

        // 1. 首次 acquire：触发挂载、预热快照、注册失效钩子。
        let h1 = manager
            .acquire(1, "/srv/app", OsKind::Linux, vfs.clone())
            .await
            .unwrap();
        assert_eq!(mount_state.mount_calls.load(Ordering::SeqCst), 1);
        assert_eq!(backend.warm_calls.load(Ordering::SeqCst), 1);
        assert_eq!(manager.state_of(&h1.lease_id), Some(LeaseState::Active));
        assert_eq!(manager.ref_count(&h1.lease_id), Some(1));

        // 确认 VfsEngine 的 InvalidationHook 已绑定到 VirtualMount::invalidate。
        h1.vfs
            .invalidate_after_exec(&["README.md".to_owned()], false);
        assert_eq!(
            mount_state.invalidated.lock().unwrap().as_slice(),
            &[vec!["README.md".to_owned()]]
        );

        // 2. 同 key 二次 acquire：复用租约，ref_count = 2，不重复挂载。
        let h2 = manager
            .acquire(1, "/srv/app/", OsKind::Linux, vfs.clone())
            .await
            .unwrap();
        assert_eq!(h1.lease_id, h2.lease_id);
        assert_eq!(mount_state.mount_calls.load(Ordering::SeqCst), 1);
        assert_eq!(manager.ref_count(&h1.lease_id), Some(2));

        // 3. 释放 1 次仍保持 Active (ref_count = 1)。
        manager.release(&h1.lease_id);
        assert_eq!(manager.state_of(&h1.lease_id), Some(LeaseState::Active));
        assert_eq!(manager.ref_count(&h1.lease_id), Some(1));

        // 4. 再释放 1 次进入 Draining (ref_count = 0)，尚未卸载。
        manager.release(&h2.lease_id);
        assert_eq!(manager.state_of(&h1.lease_id), Some(LeaseState::Draining));
        assert_eq!(mount_state.unmount_calls.load(Ordering::SeqCst), 0);

        // 5. Draining 窗口内重新 acquire：取消回收定时器，无缝复用原租约。
        tokio::time::sleep(Duration::from_millis(25)).await;
        let h3 = manager
            .acquire(1, "/srv/app", OsKind::Linux, vfs.clone())
            .await
            .unwrap();
        assert_eq!(h3.lease_id, h1.lease_id);
        assert_eq!(manager.state_of(&h3.lease_id), Some(LeaseState::Active));
        assert_eq!(manager.ref_count(&h3.lease_id), Some(1));

        // 超过原 80ms 仍保持 Active，说明旧定时器已被正确取消。
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert_eq!(manager.state_of(&h3.lease_id), Some(LeaseState::Active));
        assert_eq!(mount_state.unmount_calls.load(Ordering::SeqCst), 0);

        // 6. 再次 release 并等待到期，自动卸载并从表中移除。
        manager.release(&h3.lease_id);
        assert_eq!(manager.state_of(&h3.lease_id), Some(LeaseState::Draining));
        tokio::time::sleep(Duration::from_millis(140)).await;
        assert_eq!(mount_state.unmount_calls.load(Ordering::SeqCst), 1);
        assert_eq!(manager.state_of(&h3.lease_id), None);
        assert!(manager.get(&h3.lease_id).is_none());
    }

    #[tokio::test]
    async fn lease_manager_shutdown_all_unmounts_immediately() {
        let tmp = tempfile::tempdir().unwrap();
        let mount_state = Arc::new(MockMountState::new());
        let manager = MountLeaseManager::with_options(
            tmp.path(),
            Duration::from_secs(30),
            Arc::new(MockFactory {
                state: mount_state.clone(),
            }),
        );

        let vfs_a = Arc::new(VfsEngine::new("/srv/a", Arc::new(DummyBackend::new())));
        let vfs_b = Arc::new(VfsEngine::new("/srv/b", Arc::new(DummyBackend::new())));

        let ha = manager
            .acquire(1, "/srv/a", OsKind::Linux, vfs_a)
            .await
            .unwrap();
        let hb = manager
            .acquire(2, "/srv/b", OsKind::Macos, vfs_b)
            .await
            .unwrap();
        // 让 hb 进入 Draining，ha 保持 Active。
        manager.release(&hb.lease_id);
        assert_eq!(manager.state_of(&ha.lease_id), Some(LeaseState::Active));
        assert_eq!(manager.state_of(&hb.lease_id), Some(LeaseState::Draining));

        manager.shutdown_all().await;
        assert_eq!(mount_state.unmount_calls.load(Ordering::SeqCst), 2);
        assert_eq!(manager.state_of(&ha.lease_id), None);
        assert_eq!(manager.state_of(&hb.lease_id), None);
    }

    #[test]
    fn cleanup_orphan_mounts_removes_stale_empty_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let orphan = tmp.path().join("42").join("deadbeef01234567");
        std::fs::create_dir_all(&orphan).unwrap();

        let cleaned = cleanup_orphan_mounts(tmp.path());
        assert_eq!(cleaned, vec![orphan.clone()]);
        assert!(!orphan.exists());
        assert!(!tmp.path().join("42").exists());
    }
}
