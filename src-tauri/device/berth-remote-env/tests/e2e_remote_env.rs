//! Berth Remote Env 端到端全链路模拟测试。
//!
//! 串联 Slice 1（`berth-node` 真实 `Hub` / `Client` 双端会话）、
//! Slice 2（`NodeVfsBackend` / `VfsEngine` / `PathMapper` / `RemoteExecClient` / `LocalExecServer`）
//! 与 Slice 3（`MountLeaseManager` + Linux 真实 FUSE 挂载 / Mock 挂载），验证完整开发闭环。

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use berth_node::api::{
    ApiError, Push, RemoteExecExit, RemoteExecSpec, Request, VfsDirEntry, VfsEntryKind,
    VfsMutateOp, VfsStatInfo,
};
use berth_node::client::{Client, Connector, Link};
use berth_node::exec_frame::{self, ExecFrame};
use berth_node::server::{Answer, BoxFuture, Duplex, Handler, Hub};
use berth_remote_env::exec::local_ipc::{connect_local_exec, LocalExecHandshake};
use berth_remote_env::exec::{
    LocalExecLeaseContext, LocalExecLeaseResolver, LocalExecServer, ManagedLeaseResolver,
    RemoteExecClient, RemoteExecLauncher, RemoteExecStream,
};
use berth_remote_env::mount::{
    MountFactory, MountLeaseManager, MountSpec, VirtualMount,
};
use berth_remote_env::path_map::{OsKind, PathMapper};
use berth_remote_env::vfs::client::NodeVfsBackend;
use berth_remote_env::vfs::{InvalidationHook, VfsEngine, VfsTreeEntry, VfsTreeSnapshot};
use berth_remote_env::RemoteEnvError;
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;

// ---------------------------------------------------------------------------
// 节点 B 真实磁盘 Handler（实现 VFS RPC + 真实子进程执行与变更路径追踪）
// ---------------------------------------------------------------------------

struct RealDiskNodeHandler {
    root: PathBuf,
    captured_exec_specs: Arc<Mutex<Vec<RemoteExecSpec>>>,
}

impl RealDiskNodeHandler {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            captured_exec_specs: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn captured_specs(&self) -> Arc<Mutex<Vec<RemoteExecSpec>>> {
        self.captured_exec_specs.clone()
    }

    fn resolve_within_root(&self, raw: &str) -> Result<PathBuf, ApiError> {
        let p = PathBuf::from(raw);
        if !p.starts_with(&self.root) {
            return Err(ApiError::new(
                "forbidden",
                format!("path outside root: {raw}"),
            ));
        }
        Ok(p)
    }
}

fn io_err_to_api(err: std::io::Error) -> ApiError {
    match err.kind() {
        std::io::ErrorKind::NotFound => ApiError::new("not_found", err.to_string()),
        std::io::ErrorKind::AlreadyExists => ApiError::new("conflict", err.to_string()),
        std::io::ErrorKind::PermissionDenied => ApiError::new("forbidden", err.to_string()),
        _ => ApiError::new("io", err.to_string()),
    }
}

fn stat_from_path(path: &Path) -> Result<VfsStatInfo, ApiError> {
    let meta = fs::symlink_metadata(path).map_err(io_err_to_api)?;
    let ft = meta.file_type();
    let kind = if ft.is_dir() {
        VfsEntryKind::Dir
    } else if ft.is_symlink() {
        VfsEntryKind::Symlink
    } else {
        VfsEntryKind::File
    };
    let size = meta.len();

    #[cfg(unix)]
    let (mode, mtime_ns, inode) = (
        meta.permissions().mode() & 0o7777,
        meta.mtime()
            .saturating_mul(1_000_000_000)
            .saturating_add(meta.mtime_nsec()),
        meta.ino(),
    );
    #[cfg(not(unix))]
    let (mode, mtime_ns, inode) = {
        let mode = if kind == VfsEntryKind::Dir {
            0o755
        } else {
            0o644
        };
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i64)
            .unwrap_or(0);
        (mode, mtime_ns, 0u64)
    };

    let symlink_target = if kind == VfsEntryKind::Symlink {
        fs::read_link(path)
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
    } else {
        None
    };

    Ok(VfsStatInfo {
        kind,
        size,
        mode,
        mtime_ns,
        inode,
        etag: format!("{size}:{mtime_ns}"),
        symlink_target,
    })
}

fn collect_tree_snapshot(
    root: &Path,
    dir: &Path,
    ignores: &[String],
    max_entries: Option<usize>,
    out: &mut Vec<VfsTreeEntry>,
    truncated: &mut bool,
) -> Result<(), ApiError> {
    let rd = fs::read_dir(dir).map_err(io_err_to_api)?;
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        if ignores.iter().any(|ig| ig == &name) {
            continue;
        }
        let path = entry.path();
        let stat = stat_from_path(&path)?;
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if let Some(limit) = max_entries {
            if out.len() >= limit {
                *truncated = true;
                return Ok(());
            }
        }
        let is_dir = stat.kind == VfsEntryKind::Dir;
        out.push(VfsTreeEntry { path: rel, stat });
        if is_dir {
            collect_tree_snapshot(root, &path, ignores, max_entries, out, truncated)?;
            if *truncated {
                return Ok(());
            }
        }
    }
    Ok(())
}

/// 采集目录树指纹（相对路径 -> `(类型, 长度, 内容哈希)`），用于在测试中精确计算 `changed_paths`。
fn fingerprint_tree(root: &Path) -> BTreeMap<String, (u8, u64, u64)> {
    let mut map = BTreeMap::new();
    fn walk(root: &Path, dir: &Path, map: &mut BTreeMap<String, (u8, u64, u64)>) {
        let Ok(rd) = fs::read_dir(dir) else {
            return;
        };
        for entry in rd.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            if meta.is_dir() {
                map.insert(rel, (1, 0, 0));
                walk(root, &path, map);
            } else {
                let bytes = fs::read(&path).unwrap_or_default();
                let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
                for b in &bytes {
                    hash ^= u64::from(*b);
                    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
                }
                map.insert(rel, (0, bytes.len() as u64, hash));
            }
        }
    }
    walk(root, root, &mut map);
    map
}

fn diff_fingerprints(
    before: &BTreeMap<String, (u8, u64, u64)>,
    after: &BTreeMap<String, (u8, u64, u64)>,
) -> Vec<String> {
    let mut changed = Vec::new();
    for (k, v) in after {
        if before.get(k) != Some(v) {
            changed.push(k.clone());
        }
    }
    for k in before.keys() {
        if !after.contains_key(k) {
            changed.push(k.clone());
        }
    }
    changed.sort();
    changed
}

impl Handler for RealDiskNodeHandler {
    fn handle(&self, request: Request, body: Vec<u8>) -> BoxFuture<Answer> {
        let root = self.root.clone();
        Box::pin(async move {
            let helper = RealDiskNodeHandler {
                root,
                captured_exec_specs: Arc::new(Mutex::new(Vec::new())),
            };
            match request {
                Request::VfsStat { path } => {
                    let p = helper.resolve_within_root(&path)?;
                    let stat = stat_from_path(&p)?;
                    let val = serde_json::to_value(stat)
                        .map_err(|e| ApiError::new("internal", e.to_string()))?;
                    Ok((val, Vec::new()))
                }
                Request::VfsReaddir { path } => {
                    let p = helper.resolve_within_root(&path)?;
                    let rd = fs::read_dir(&p).map_err(io_err_to_api)?;
                    let mut out = Vec::new();
                    for entry in rd.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        let stat = stat_from_path(&entry.path())?;
                        out.push(VfsDirEntry { name, stat });
                    }
                    out.sort_by(|a, b| a.name.cmp(&b.name));
                    let val = serde_json::to_value(out)
                        .map_err(|e| ApiError::new("internal", e.to_string()))?;
                    Ok((val, Vec::new()))
                }
                Request::VfsTreeSnapshot {
                    root: req_root,
                    ignores,
                    max_entries,
                } => {
                    let p = helper.resolve_within_root(&req_root)?;
                    let mut entries = Vec::new();
                    let mut truncated = false;
                    collect_tree_snapshot(
                        &p,
                        &p,
                        &ignores,
                        max_entries,
                        &mut entries,
                        &mut truncated,
                    )?;
                    let snap = VfsTreeSnapshot {
                        root: req_root,
                        entries,
                        truncated,
                    };
                    let val = serde_json::to_value(snap)
                        .map_err(|e| ApiError::new("internal", e.to_string()))?;
                    Ok((val, Vec::new()))
                }
                Request::VfsRead { path, offset, len } => {
                    let p = helper.resolve_within_root(&path)?;
                    let mut f = fs::File::open(&p).map_err(io_err_to_api)?;
                    f.seek(SeekFrom::Start(offset)).map_err(io_err_to_api)?;
                    let mut buf = vec![0u8; len as usize];
                    let n = f.read(&mut buf).map_err(io_err_to_api)?;
                    buf.truncate(n);
                    Ok((json!({}), buf))
                }
                Request::VfsWrite {
                    path,
                    offset,
                    truncate,
                } => {
                    let p = helper.resolve_within_root(&path)?;
                    let mut f = OpenOptions::new()
                        .create(true)
                        .write(true)
                        .truncate(truncate)
                        .open(&p)
                        .map_err(io_err_to_api)?;
                    f.seek(SeekFrom::Start(offset)).map_err(io_err_to_api)?;
                    f.write_all(&body).map_err(io_err_to_api)?;
                    f.flush().map_err(io_err_to_api)?;
                    let stat = stat_from_path(&p)?;
                    let val = serde_json::to_value(stat)
                        .map_err(|e| ApiError::new("internal", e.to_string()))?;
                    Ok((val, Vec::new()))
                }
                Request::VfsMutate { op } => match op {
                    VfsMutateOp::Create {
                        path,
                        mode,
                        exclusive,
                    } => {
                        let p = helper.resolve_within_root(&path)?;
                        let mut opts = OpenOptions::new();
                        opts.write(true);
                        if exclusive {
                            opts.create_new(true);
                        } else {
                            opts.create(true);
                        }
                        let _ = opts.open(&p).map_err(io_err_to_api)?;
                        #[cfg(unix)]
                        {
                            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(mode));
                        }
                        #[cfg(not(unix))]
                        let _ = mode;
                        let stat = stat_from_path(&p)?;
                        let val = serde_json::to_value(stat)
                            .map_err(|e| ApiError::new("internal", e.to_string()))?;
                        Ok((val, Vec::new()))
                    }
                    VfsMutateOp::Mkdir { path, mode } => {
                        let p = helper.resolve_within_root(&path)?;
                        fs::create_dir(&p).map_err(io_err_to_api)?;
                        #[cfg(unix)]
                        {
                            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(mode));
                        }
                        #[cfg(not(unix))]
                        let _ = mode;
                        let stat = stat_from_path(&p)?;
                        let val = serde_json::to_value(stat)
                            .map_err(|e| ApiError::new("internal", e.to_string()))?;
                        Ok((val, Vec::new()))
                    }
                    VfsMutateOp::Unlink { path } => {
                        let p = helper.resolve_within_root(&path)?;
                        fs::remove_file(&p).map_err(io_err_to_api)?;
                        Ok((json!({"ok": true}), Vec::new()))
                    }
                    VfsMutateOp::Rmdir { path } => {
                        let p = helper.resolve_within_root(&path)?;
                        fs::remove_dir(&p).map_err(io_err_to_api)?;
                        Ok((json!({"ok": true}), Vec::new()))
                    }
                    VfsMutateOp::Rename { from, to, replace } => {
                        let src = helper.resolve_within_root(&from)?;
                        let dst = helper.resolve_within_root(&to)?;
                        if !replace && dst.exists() {
                            return Err(ApiError::new("conflict", "destination exists"));
                        }
                        fs::rename(&src, &dst).map_err(io_err_to_api)?;
                        Ok((json!({"ok": true}), Vec::new()))
                    }
                    VfsMutateOp::Chmod { path, mode } => {
                        let p = helper.resolve_within_root(&path)?;
                        #[cfg(unix)]
                        {
                            fs::set_permissions(&p, fs::Permissions::from_mode(mode))
                                .map_err(io_err_to_api)?;
                        }
                        #[cfg(not(unix))]
                        let _ = mode;
                        let stat = stat_from_path(&p)?;
                        let val = serde_json::to_value(stat)
                            .map_err(|e| ApiError::new("internal", e.to_string()))?;
                        Ok((val, Vec::new()))
                    }
                    VfsMutateOp::Truncate { path, size } => {
                        let p = helper.resolve_within_root(&path)?;
                        let f = OpenOptions::new()
                            .write(true)
                            .open(&p)
                            .map_err(io_err_to_api)?;
                        f.set_len(size).map_err(io_err_to_api)?;
                        let stat = stat_from_path(&p)?;
                        let val = serde_json::to_value(stat)
                            .map_err(|e| ApiError::new("internal", e.to_string()))?;
                        Ok((val, Vec::new()))
                    }
                },
                _ => Err(ApiError::new("unsupported", "unsupported request in e2e")),
            }
        })
    }

    fn connect_host(&self) -> BoxFuture<Option<Box<dyn Duplex>>> {
        Box::pin(async { None })
    }

    fn open_exec(&self, spec: RemoteExecSpec) -> BoxFuture<Result<Box<dyn Duplex>, ApiError>> {
        self.captured_exec_specs.lock().unwrap().push(spec.clone());
        Box::pin(async move {
            if spec.argv.is_empty() {
                return Err(ApiError::new("bad_request", "empty argv"));
            }
            let (tunnel_end, mut worker_end) = tokio::io::duplex(64 * 1024);

            tokio::spawn(async move {
                let watch_root = PathBuf::from(&spec.watch_root);
                let before = fingerprint_tree(&watch_root);

                let spec_for_cmd = spec.clone();
                let output = tokio::task::spawn_blocking(move || {
                    let mut cmd = Command::new(&spec_for_cmd.argv[0]);
                    cmd.args(&spec_for_cmd.argv[1..])
                        .current_dir(&spec_for_cmd.cwd)
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .env_clear()
                        .env("PATH", "/usr/local/bin:/usr/bin:/bin");
                    for (k, v) in &spec_for_cmd.env {
                        cmd.env(k, v);
                    }
                    cmd.output()
                })
                .await;

                match output {
                    Ok(Ok(out)) => {
                        if !out.stdout.is_empty() {
                            let _ = exec_frame::write_frame(
                                &mut worker_end,
                                &ExecFrame::Stdout(out.stdout),
                            )
                            .await;
                        }
                        if !out.stderr.is_empty() {
                            let _ = exec_frame::write_frame(
                                &mut worker_end,
                                &ExecFrame::Stderr(out.stderr),
                            )
                            .await;
                        }
                        let after = fingerprint_tree(&watch_root);
                        let changed_paths = diff_fingerprints(&before, &after);
                        let exit_code = out.status.code().unwrap_or(1);
                        #[cfg(unix)]
                        let signal = out.status.signal();
                        #[cfg(not(unix))]
                        let signal = None;
                        let _ = exec_frame::write_frame(
                            &mut worker_end,
                            &ExecFrame::Exit(RemoteExecExit {
                                exit_code,
                                signal,
                                changed_paths,
                                truncated_changes: false,
                            }),
                        )
                        .await;
                    }
                    Ok(Err(err)) => {
                        let _ = exec_frame::write_frame(
                            &mut worker_end,
                            &ExecFrame::Stderr(format!("spawn failed: {err}\n").into_bytes()),
                        )
                        .await;
                        let _ = exec_frame::write_frame(
                            &mut worker_end,
                            &ExecFrame::Exit(RemoteExecExit {
                                exit_code: 127,
                                signal: None,
                                changed_paths: Vec::new(),
                                truncated_changes: false,
                            }),
                        )
                        .await;
                    }
                    Err(err) => {
                        let _ = exec_frame::write_frame(
                            &mut worker_end,
                            &ExecFrame::Stderr(format!("worker panicked: {err}\n").into_bytes()),
                        )
                        .await;
                        let _ = exec_frame::write_frame(
                            &mut worker_end,
                            &ExecFrame::Exit(RemoteExecExit {
                                exit_code: 127,
                                signal: None,
                                changed_paths: Vec::new(),
                                truncated_changes: false,
                            }),
                        )
                        .await;
                    }
                }
                let _ = worker_end.shutdown().await;
            });

            Ok(Box::new(tunnel_end) as Box<dyn Duplex>)
        })
    }
}

// ---------------------------------------------------------------------------
// 节点 A 隧道与执行流复用桥接（连接 Hub <-> Client 与 RemoteExecLauncher）
// ---------------------------------------------------------------------------

struct NodeExecLauncher {
    exec_client: Arc<RemoteExecClient>,
    routes: Arc<Mutex<HashMap<u64, UnboundedSender<(Push, Vec<u8>)>>>>,
}

impl NodeExecLauncher {
    fn new(
        client: Arc<Client>,
        vfs: Option<Arc<VfsEngine>>,
        mut pushes_rx: UnboundedReceiver<(Push, Vec<u8>)>,
    ) -> Arc<Self> {
        let routes: Arc<Mutex<HashMap<u64, UnboundedSender<(Push, Vec<u8>)>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let routes_bg = routes.clone();
        tokio::spawn(async move {
            while let Some((push, body)) = pushes_rx.recv().await {
                let stream_id = match &push {
                    Push::Data { stream, .. } | Push::Closed { stream, .. } => *stream,
                };
                let closed = matches!(push, Push::Closed { .. });
                let tx = routes_bg.lock().unwrap().get(&stream_id).cloned();
                if let Some(tx) = tx {
                    let _ = tx.send((push, body));
                }
                if closed {
                    routes_bg.lock().unwrap().remove(&stream_id);
                }
            }
        });
        Arc::new(Self {
            exec_client: Arc::new(RemoteExecClient::new(client, vfs)),
            routes,
        })
    }
}

#[async_trait]
impl RemoteExecLauncher for NodeExecLauncher {
    async fn launch(
        &self,
        spec: RemoteExecSpec,
    ) -> Result<Box<dyn RemoteExecStream>, RemoteEnvError> {
        let stream_id = self.exec_client.allocate_stream_id();
        let (tx, rx) = unbounded_channel();
        self.routes.lock().unwrap().insert(stream_id, tx);
        match self.exec_client.open_with_stream(stream_id, spec, rx).await {
            Ok(session) => Ok(Box::new(session)),
            Err(err) => {
                self.routes.lock().unwrap().remove(&stream_id);
                Err(err)
            }
        }
    }
}

fn connect_duplex_node(
    handler: Arc<dyn Handler>,
) -> (Arc<Client>, UnboundedReceiver<(Push, Vec<u8>)>) {
    let hub = Hub::new(handler, Duration::from_secs(30));
    let connector: Connector = Box::new(move || {
        let hub = hub.clone();
        Box::pin(async move {
            let (client_io, server_io) = tokio::io::duplex(256 * 1024);
            let (srv_r, srv_w) = tokio::io::split(server_io);
            tokio::spawn(async move {
                hub.serve(srv_r, Box::new(srv_w)).await;
            });
            let (cli_r, cli_w) = tokio::io::split(client_io);
            Ok(Link {
                reader: Box::new(cli_r),
                writer: Box::new(cli_w),
                reason: None,
                guard: None,
                mesh_path: None,
            })
        })
    });
    let (client, pushes_rx) = Client::start(connector);
    (Arc::new(client), pushes_rx)
}

// ---------------------------------------------------------------------------
// 辅助：Mock 挂载（FUSE 不可用兜底 & 跨平台 Windows->Linux 模拟）与帧收集
// ---------------------------------------------------------------------------

struct MockMountState {
    unmount_calls: AtomicUsize,
    invalidated_paths: Mutex<Vec<Vec<String>>>,
}

impl MockMountState {
    fn new() -> Self {
        Self {
            unmount_calls: AtomicUsize::new(0),
            invalidated_paths: Mutex::new(Vec::new()),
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
            .invalidated_paths
            .lock()
            .unwrap()
            .push(rel_paths.to_vec());
    }

    fn invalidate_all(&self) {}

    fn unmount(self: Box<Self>) -> Result<(), RemoteEnvError> {
        self.state.unmount_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

struct MockMountFactory {
    state: Arc<MockMountState>,
}

impl MountFactory for MockMountFactory {
    fn mount(
        &self,
        spec: &MountSpec,
        _vfs: Arc<VfsEngine>,
        _rt: tokio::runtime::Handle,
    ) -> Result<Box<dyn VirtualMount>, RemoteEnvError> {
        fs::create_dir_all(&spec.local_mount_path)?;
        Ok(Box::new(MockMount {
            path: spec.local_mount_path.clone(),
            state: self.state.clone(),
        }))
    }
}

struct RecordingHook {
    invalidated_paths: Mutex<Vec<Vec<String>>>,
}

impl InvalidationHook for RecordingHook {
    fn on_invalidate_paths(&self, rel_paths: &[String]) {
        self.invalidated_paths
            .lock()
            .unwrap()
            .push(rel_paths.to_vec());
    }

    fn on_invalidate_all(&self) {}
}

struct StaticLeaseResolver {
    lease_id: String,
    ctx: LocalExecLeaseContext,
}

impl LocalExecLeaseResolver for StaticLeaseResolver {
    fn resolve(&self, lease_id: &str) -> Option<LocalExecLeaseContext> {
        if lease_id == self.lease_id {
            Some(self.ctx.clone())
        } else {
            None
        }
    }
}

async fn run_local_exec_and_collect(
    addr: &str,
    handshake: &LocalExecHandshake,
) -> (String, String, RemoteExecExit) {
    let mut sock = connect_local_exec(addr, handshake)
        .await
        .expect("local exec handshake should succeed");
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_info = None;

    while let Some(frame) = exec_frame::read_frame(&mut sock)
        .await
        .expect("read exec frame")
    {
        match frame {
            ExecFrame::Stdout(bytes) => stdout.extend_from_slice(&bytes),
            ExecFrame::Stderr(bytes) => stderr.extend_from_slice(&bytes),
            ExecFrame::Exit(exit) => {
                exit_info = Some(exit);
                break;
            }
            _ => {}
        }
    }

    (
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
        exit_info.expect("expected ExecFrame::Exit"),
    )
}

#[cfg(target_os = "linux")]
fn fuse_environment_available() -> bool {
    if !Path::new("/dev/fuse").exists() {
        return false;
    }
    Command::new("fusermount3")
        .arg("--version")
        .output()
        .is_ok()
        || Command::new("fusermount")
            .arg("--version")
            .output()
            .is_ok()
}

// ---------------------------------------------------------------------------
// 测试 1：全链路 Node 隧道 + 真实 FUSE 挂载 + 远端执行与缓存失效闭环
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_node_tunnel_fuse_mount_and_remote_exec_cache_invalidation() {
    // 1. 准备节点 B 真实磁盘项目目录与初始文件。
    let node_b_tmp = tempfile::tempdir().unwrap();
    let remote_root_path = node_b_tmp.path().to_path_buf();
    let remote_root = remote_root_path.to_string_lossy().into_owned();
    fs::write(remote_root_path.join("hello.txt"), b"initial from node B\n").unwrap();

    // 2. 通过 tokio::io::duplex 启动真实 berth-node Hub <-> Client。
    let handler = Arc::new(RealDiskNodeHandler::new(remote_root_path.clone()));
    let (client, pushes_rx) = connect_duplex_node(handler);

    // 3. 构造 NodeVfsBackend + VfsEngine。
    let backend = Arc::new(NodeVfsBackend::new(client.clone()));
    let vfs = Arc::new(VfsEngine::new(&remote_root, backend));

    // 4. 通过 MountLeaseManager 挂载：Linux 且 /dev/fuse 可用时走真实 FUSE，否则优雅退化为 Mock 挂载。
    let mounts_tmp = tempfile::tempdir().unwrap();
    let mut using_real_fuse = false;
    let mock_state = Arc::new(MockMountState::new());

    let (lease_manager, lease) = {
        #[cfg(target_os = "linux")]
        let real_attempt = if fuse_environment_available() {
            let mgr = Arc::new(MountLeaseManager::new(mounts_tmp.path()));
            match mgr
                .acquire(42, &remote_root, OsKind::Linux, vfs.clone())
                .await
            {
                Ok(h) => {
                    using_real_fuse = true;
                    Some((mgr, h))
                }
                Err(err) => {
                    eprintln!("FUSE mount unavailable in current sandbox ({err}), falling back to MockMount");
                    None
                }
            }
        } else {
            eprintln!("/dev/fuse or fusermount unavailable, falling back to MockMount");
            None
        };
        #[cfg(not(target_os = "linux"))]
        let real_attempt: Option<(Arc<MountLeaseManager>, _)> = None;

        if let Some(pair) = real_attempt {
            pair
        } else {
            let mgr = Arc::new(MountLeaseManager::with_options(
                mounts_tmp.path(),
                Duration::from_secs(30),
                Arc::new(MockMountFactory {
                    state: mock_state.clone(),
                }),
            ));
            let h = mgr
                .acquire(42, &remote_root, OsKind::Linux, vfs.clone())
                .await
                .unwrap();
            (mgr, h)
        }
    };

    let mount_path = lease.spec.local_mount_path.clone();

    // 5. 验证文件读、写新文件、覆盖文件与节点 B 真实磁盘一致。
    if using_real_fuse {
        let mp = mount_path.clone();
        let rb = remote_root_path.clone();
        tokio::task::spawn_blocking(move || {
            // 读初始文件（进入 VfsCache + 内核缓存）
            assert_eq!(
                fs::read_to_string(mp.join("hello.txt")).unwrap(),
                "initial from node B\n"
            );

            // 写新文件
            fs::write(mp.join("created.txt"), b"written via fuse\n").unwrap();
            assert_eq!(
                fs::read_to_string(rb.join("created.txt")).unwrap(),
                "written via fuse\n"
            );

            // 覆盖已有文件并再次读取，确保新内容进入缓存
            fs::write(mp.join("hello.txt"), b"v1 overwritten via fuse\n").unwrap();
            assert_eq!(
                fs::read_to_string(rb.join("hello.txt")).unwrap(),
                "v1 overwritten via fuse\n"
            );
            assert_eq!(
                fs::read_to_string(mp.join("hello.txt")).unwrap(),
                "v1 overwritten via fuse\n"
            );
        })
        .await
        .unwrap();
    } else {
        let hello_remote = format!("{remote_root}/hello.txt");
        let created_remote = format!("{remote_root}/created.txt");
        assert_eq!(
            vfs.read(&hello_remote, 0, 128).await.unwrap(),
            b"initial from node B\n"
        );
        vfs.write(&created_remote, 0, true, b"written via vfs\n")
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(remote_root_path.join("created.txt")).unwrap(),
            "written via vfs\n"
        );
        vfs.write(&hello_remote, 0, true, b"v1 overwritten via vfs\n")
            .await
            .unwrap();
        assert_eq!(
            vfs.read(&hello_remote, 0, 128).await.unwrap(),
            b"v1 overwritten via vfs\n"
        );
    }

    // 6. 启动 LocalExecServer 并注册 NodeExecLauncher。
    let launcher = NodeExecLauncher::new(client.clone(), Some(vfs.clone()), pushes_rx);
    let resolver = Arc::new(ManagedLeaseResolver::new(lease_manager.clone()));
    resolver.register_launcher(lease.lease_id.clone(), launcher);

    let exec_server = LocalExecServer::bind(resolver).await.unwrap();
    let addr = exec_server.addr_string();
    let token = exec_server.token().to_owned();

    // 7. 通过 connect_local_exec 模拟 `berth remote-exec` 在节点 B 执行真实 shell 命令：
    //    - 修改刚读过已进缓存的 hello.txt
    //    - 创建新文件 remote_new.txt
    //    - 向 stderr 输出包含节点 B 真实路径的报错信息
    //    - 以退出码 7 退出
    let shell_script = "\
        printf 'v2 modified by remote exec\\n' > hello.txt && \
        printf 'born on node B\\n' > remote_new.txt && \
        printf 'error: build failed at %s/hello.txt:42\\n' \"$PWD\" >&2; \
        exit 7";
    let handshake = LocalExecHandshake {
        token,
        lease_id: lease.lease_id.clone(),
        cwd: mount_path.to_string_lossy().into_owned(),
        argv: vec!["/bin/sh".into(), "-c".into(), shell_script.into()],
        env: vec![("RUST_LOG".into(), "info".into())],
        pty_size: None,
    };

    let (_stdout, stderr, exit) = run_local_exec_and_collect(&addr, &handshake).await;

    // 8. 断言退出码、stderr 路径自动还原以及 changed_paths 列表。
    assert_eq!(exit.exit_code, 7, "expected exit code 7");
    assert!(
        exit.changed_paths.contains(&"hello.txt".to_owned()),
        "changed_paths should include hello.txt, got {:?}",
        exit.changed_paths
    );
    assert!(
        exit.changed_paths.contains(&"remote_new.txt".to_owned()),
        "changed_paths should include remote_new.txt, got {:?}",
        exit.changed_paths
    );

    let expected_local_err = format!("{}/hello.txt:42", mount_path.display());
    assert!(
        stderr.contains(&expected_local_err),
        "stderr should translate remote path to local mount path.\nexpected fragment: {expected_local_err}\nactual stderr: {stderr}"
    );
    assert!(
        !stderr.contains(&remote_root),
        "stderr should not leak node B raw path ({remote_root}): {stderr}"
    );

    // 9. 下一毫秒立即读取（不 sleep）：验证 changed_paths 缓存失效闭环立刻生效！
    if using_real_fuse {
        let mp = mount_path.clone();
        tokio::task::spawn_blocking(move || {
            let latest = fs::read_to_string(mp.join("hello.txt")).unwrap();
            assert_eq!(latest, "v2 modified by remote exec\n");

            let created = fs::read_to_string(mp.join("remote_new.txt")).unwrap();
            assert_eq!(created, "born on node B\n");
        })
        .await
        .unwrap();
    } else {
        let latest = vfs
            .read(&format!("{remote_root}/hello.txt"), 0, 128)
            .await
            .unwrap();
        assert_eq!(latest, b"v2 modified by remote exec\n");
        let created = vfs
            .read(&format!("{remote_root}/remote_new.txt"), 0, 128)
            .await
            .unwrap();
        assert_eq!(created, b"born on node B\n");
    }

    // 10. 关闭服务并卸载租约，断言挂载点干净卸载。
    exec_server.shutdown().await;
    lease_manager.shutdown_all().await;

    assert!(
        lease_manager.get(&lease.lease_id).is_none(),
        "lease should be removed after shutdown_all"
    );
    if using_real_fuse {
        // 卸载后挂载点不再暴露远端文件。
        assert!(
            !mount_path.join("hello.txt").exists(),
            "mount point should be cleanly unmounted"
        );
    } else {
        assert_eq!(mock_state.unmount_calls.load(Ordering::SeqCst), 1);
    }
}

// ---------------------------------------------------------------------------
// 测试 2：模拟 Windows 节点 A（Z:\berth\app）控制 Linux 节点 B 跨系统翻译
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_simulated_windows_to_linux_cross_os_exec_and_path_translation() {
    // 1. 节点 B 真实 Linux 临时目录，准备 src/main.rs。
    let node_b_tmp = tempfile::tempdir().unwrap();
    let remote_root_path = node_b_tmp.path().to_path_buf();
    let remote_root = remote_root_path.to_string_lossy().into_owned();
    fs::create_dir_all(remote_root_path.join("src")).unwrap();
    fs::write(
        remote_root_path.join("src/main.rs"),
        b"fn main() {\n    println!(\"hello\");\n}\n",
    )
    .unwrap();

    // 2. 启动真实 berth-node Hub <-> Client。
    let handler = Arc::new(RealDiskNodeHandler::new(remote_root_path.clone()));
    let captured_specs = handler.captured_specs();
    let (client, pushes_rx) = connect_duplex_node(handler);

    // 3. 构造 NodeVfsBackend + VfsEngine，并挂载 Mock 失效钩子模拟 Windows 节点 A。
    let backend = Arc::new(NodeVfsBackend::new(client.clone()));
    let vfs = Arc::new(VfsEngine::new(&remote_root, backend));
    let hook = Arc::new(RecordingHook {
        invalidated_paths: Mutex::new(Vec::new()),
    });
    vfs.set_invalidation_hook(Some(hook));

    let win_local_root = r"Z:\berth\app";
    let path_mapper = PathMapper::new(win_local_root, OsKind::Windows, &remote_root, OsKind::Linux);
    let launcher = NodeExecLauncher::new(client.clone(), Some(vfs.clone()), pushes_rx);

    let resolver = Arc::new(StaticLeaseResolver {
        lease_id: "win-to-linux-lease".to_owned(),
        ctx: LocalExecLeaseContext {
            path_mapper,
            vfs,
            launcher,
        },
    });

    let exec_server = LocalExecServer::bind(resolver).await.unwrap();
    let addr = exec_server.addr_string();
    let token = exec_server.token().to_owned();

    // 4. 从模拟 Windows 节点 A 传入 Windows 风格路径参数与敏感/任务环境变量。
    let handshake = LocalExecHandshake {
        token,
        lease_id: "win-to-linux-lease".to_owned(),
        cwd: r"Z:\berth\app".to_owned(),
        argv: vec![
            "/bin/sh".into(),
            "-c".into(),
            "printf 'arg1=%s\\narg2=%s\\nrust_log=%s\\nanthropic=%s\\n' \"$1\" \"$2\" \"$RUST_LOG\" \"$ANTHROPIC_API_KEY\"; printf 'error[E0308]: at %s:12\\n' \"$1\" >&2".into(),
            "sh".into(),
            r"Z:\berth\app\src\main.rs".into(),
            r"--file=Z:\berth\app\src\main.rs".into(),
        ],
        env: vec![
            ("ANTHROPIC_API_KEY".into(), "sk-ant-secret-key".into()),
            ("PATH".into(), r"C:\Windows\System32".into()),
            ("RUST_LOG".into(), "debug".into()),
        ],
        pty_size: None,
    };

    let (stdout, stderr, exit) = run_local_exec_and_collect(&addr, &handshake).await;
    assert_eq!(exit.exit_code, 0);

    // 5. 断言节点 B 实际收到的 RemoteExecSpec：路径已转为 Linux 真实路径，敏感变量已过滤，RUST_LOG 保留。
    let specs = captured_specs.lock().unwrap();
    assert_eq!(specs.len(), 1);
    let spec = &specs[0];
    let expected_remote_main = format!("{remote_root}/src/main.rs");
    assert_eq!(spec.cwd, remote_root);
    assert_eq!(spec.argv[4], expected_remote_main);
    assert_eq!(spec.argv[5], format!("--file={expected_remote_main}"));
    assert_eq!(spec.env, vec![("RUST_LOG".to_owned(), "debug".to_owned())]);
    assert!(
        !spec.env.iter().any(|(k, _)| k == "ANTHROPIC_API_KEY" || k == "PATH"),
        "sensitive/local env vars must be filtered: {:?}",
        spec.env
    );

    // 6. 断言子进程实际看到的环境变量与输出路径翻译。
    assert!(
        stdout.contains("rust_log=debug\n"),
        "RUST_LOG should reach node B process: {stdout}"
    );
    assert!(
        stdout.contains("anthropic=\n"),
        "ANTHROPIC_API_KEY must not reach node B process: {stdout}"
    );
    assert!(
        stderr.contains(r"error[E0308]: at Z:\berth\app\src\main.rs:12"),
        "stderr remote path should be restored to Windows mount path.\nactual stderr: {stderr}"
    );
    assert!(
        !stderr.contains(&remote_root),
        "stderr should not contain raw Linux remote root ({remote_root}): {stderr}"
    );

    exec_server.shutdown().await;
}
