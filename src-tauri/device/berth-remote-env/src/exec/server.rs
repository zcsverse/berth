//! 节点 A 本机回环执行代理服务端（`LocalExecServer`）。
//!
//! 职责：
//! 1. 绑定 `127.0.0.1:0` 并持有一次性随机鉴权令牌（[`local_ipc::generate_auth_token`]）；
//! 2. 接收 `berth remote-exec` 的 [`LocalExecHandshake`]，常量时间校验 `token` 并按 `lease_id`
//!    取出对应的 [`PathMapper`]、[`VfsEngine`] 与远端执行器；
//! 3. 用 [`PathMapper`] 重写 `cwd` 与 `argv`，用 [`filter_env`] 过滤环境变量后发起远端 `ExecOpen`；
//! 4. 全双工转发 `Stdin` / `StdinEof` / `Signal` / `Resize` 与 `Stdout` / `Stderr`（经
//!    [`OutputLineRewriter`] 实时还原远端路径为本机挂载路径）；
//! 5. 收到 `ExecFrame::Exit` 后先冲刷输出缓冲并触发 [`VfsEngine::invalidate_after_exec`]，
//!    再将 `Exit` 帧回传给 `berth remote-exec`，确保命令返回前完成强一致缓存失效闭环。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use berth_node::api::RemoteExecSpec;
use berth_node::exec_frame::{self, ExecFrame};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::exec::local_ipc::{
    constant_time_eq, generate_auth_token, read_local_exec_handshake, send_handshake_reply,
    LocalExecHandshakeReply,
};
use crate::exec::ExecSession;
use crate::mount::MountLeaseManager;
use crate::path_map::{filter_env, OutputLineRewriter, PathMapper};
use crate::vfs::VfsEngine;
use crate::RemoteEnvError;

/// 一条已打开的远端命令流抽象（生产环境由 [`ExecSession`] 实现，测试可用内存模拟流）。
#[async_trait]
pub trait RemoteExecStream: Send {
    /// 发送上行执行帧（`Stdin` / `StdinEof` / `Signal` / `Resize`）。
    async fn send_frame(&mut self, frame: &ExecFrame) -> Result<(), RemoteEnvError>;

    /// 接收下一条下行执行帧（`Stdout` / `Stderr` / `Exit`）；远端关闭时返回 `Ok(None)`。
    async fn next_frame(&mut self) -> Result<Option<ExecFrame>, RemoteEnvError>;

    /// 关闭远端执行流（幂等）。
    async fn close(&mut self) -> Result<(), RemoteEnvError>;
}

#[async_trait]
impl RemoteExecStream for ExecSession {
    async fn send_frame(&mut self, frame: &ExecFrame) -> Result<(), RemoteEnvError> {
        ExecSession::send_frame(self, frame).await
    }

    async fn next_frame(&mut self) -> Result<Option<ExecFrame>, RemoteEnvError> {
        ExecSession::next_frame(self).await
    }

    async fn close(&mut self) -> Result<(), RemoteEnvError> {
        ExecSession::close(self).await
    }
}

/// 远端命令启动器抽象：负责根据 [`RemoteExecSpec`] 打开一条 [`RemoteExecStream`]。
#[async_trait]
pub trait RemoteExecLauncher: Send + Sync {
    /// 发起远端 `ExecOpen` 并返回流式执行句柄。
    async fn launch(&self, spec: RemoteExecSpec) -> Result<Box<dyn RemoteExecStream>, RemoteEnvError>;
}

/// 单条租约在 `LocalExecServer` 中执行命令所需的上下文。
#[derive(Clone)]
pub struct LocalExecLeaseContext {
    /// 双向路径翻译器。
    pub path_mapper: PathMapper,
    /// 绑定的 VFS 引擎（命令退出时触发 `invalidate_after_exec`）。
    pub vfs: Arc<VfsEngine>,
    /// 远端执行启动器。
    pub launcher: Arc<dyn RemoteExecLauncher>,
}

/// 按 `lease_id` 查询执行上下文的解析接口。
pub trait LocalExecLeaseResolver: Send + Sync {
    /// 解析 `lease_id` 对应的执行上下文；租约不存在或已过期时返回 `None`。
    fn resolve(&self, lease_id: &str) -> Option<LocalExecLeaseContext>;
}

/// 结合 [`MountLeaseManager`] 与各设备远端执行器的默认租约解析注册表。
///
/// - **派生来源**：宿主在 `MountLeaseManager::acquire` 成功后调用 [`Self::register_launcher`] 登记；
/// - **失效方**：[`Self::unregister_launcher`] 显式移除，或底层 [`MountLeaseManager`] 租约卸载后
///   `leases.get(lease_id)` 返回 `None` 自动失效。
pub struct ManagedLeaseResolver {
    leases: Arc<MountLeaseManager>,
    launchers: RwLock<HashMap<String, Arc<dyn RemoteExecLauncher>>>,
}

impl ManagedLeaseResolver {
    /// 绑定一个 [`MountLeaseManager`] 构造解析器。
    pub fn new(leases: Arc<MountLeaseManager>) -> Self {
        Self {
            leases,
            launchers: RwLock::new(HashMap::new()),
        }
    }

    /// 为指定 `lease_id` 绑定远端执行启动器。
    pub fn register_launcher(&self, lease_id: impl Into<String>, launcher: Arc<dyn RemoteExecLauncher>) {
        self.launchers
            .write()
            .expect("launchers write lock")
            .insert(lease_id.into(), launcher);
    }

    /// 移除指定 `lease_id` 的执行启动器绑定。
    pub fn unregister_launcher(&self, lease_id: &str) {
        self.launchers
            .write()
            .expect("launchers write lock")
            .remove(lease_id);
    }
}

impl LocalExecLeaseResolver for ManagedLeaseResolver {
    fn resolve(&self, lease_id: &str) -> Option<LocalExecLeaseContext> {
        let lease = self.leases.get(lease_id)?;
        let launcher = self
            .launchers
            .read()
            .expect("launchers read lock")
            .get(lease_id)?
            .clone();
        Some(LocalExecLeaseContext {
            path_mapper: lease.path_mapper,
            vfs: lease.vfs,
            launcher,
        })
    }
}

/// 节点 A 本机回环执行代理服务端。
pub struct LocalExecServer {
    addr: SocketAddr,
    token: String,
    shutdown_tx: watch::Sender<bool>,
    accept_task: Option<JoinHandle<()>>,
}

impl LocalExecServer {
    /// 在 `127.0.0.1:0` 上启动本机回环执行代理服务端，自动生成一次性随机鉴权令牌。
    pub async fn bind(resolver: Arc<dyn LocalExecLeaseResolver>) -> Result<Self, RemoteEnvError> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let token = generate_auth_token();
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let expected_token = Arc::new(token.clone());
        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((socket, _peer)) => {
                                let _ = socket.set_nodelay(true);
                                let token_clone = expected_token.clone();
                                let resolver_clone = resolver.clone();
                                tokio::spawn(async move {
                                    if let Err(err) = handle_connection(socket, &token_clone, resolver_clone).await {
                                        tracing::debug!(error = %err, "本机执行代理连接结束");
                                    }
                                });
                            }
                            Err(err) => {
                                tracing::warn!(error = %err, "本机执行代理 accept 失败");
                                break;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            addr,
            token,
            shutdown_tx,
            accept_task: Some(accept_task),
        })
    }

    /// 返回监听地址。
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// 返回格式化后的监听地址字符串（供 `BERTH_REMOTE_ENV_ADDR` 使用）。
    pub fn addr_string(&self) -> String {
        self.addr.to_string()
    }

    /// 返回一次性随机鉴权令牌（供 `BERTH_REMOTE_ENV_TOKEN` 使用）。
    pub fn token(&self) -> &str {
        &self.token
    }

    /// 停止监听并等待后台 accept 循环退出。
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.accept_task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for LocalExecServer {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.accept_task.take() {
            task.abort();
        }
    }
}

async fn handle_connection(
    mut socket: TcpStream,
    expected_token: &str,
    resolver: Arc<dyn LocalExecLeaseResolver>,
) -> Result<(), RemoteEnvError> {
    let handshake = read_local_exec_handshake(&mut socket).await?;
    if !constant_time_eq(handshake.token.as_bytes(), expected_token.as_bytes()) {
        let _ = send_handshake_reply(
            &mut socket,
            &LocalExecHandshakeReply::err("invalid auth token"),
        )
        .await;
        return Err(RemoteEnvError::AuthFailed("invalid auth token".to_owned()));
    }

    let Some(ctx) = resolver.resolve(&handshake.lease_id) else {
        let _ = send_handshake_reply(
            &mut socket,
            &LocalExecHandshakeReply::err("unknown or expired lease"),
        )
        .await;
        return Err(RemoteEnvError::AuthFailed(format!(
            "unknown or expired lease: {}",
            handshake.lease_id
        )));
    };

    // 使用 PathMapper 翻译 cwd、argv 并过滤本地私密环境变量。
    let remote_cwd = ctx
        .path_mapper
        .to_remote_path(&handshake.cwd)
        .unwrap_or_else(|| ctx.path_mapper.remote_root.clone());
    let remote_argv = ctx.path_mapper.rewrite_argv(&handshake.argv);
    let remote_env = filter_env(handshake.env);

    let spec = RemoteExecSpec {
        cwd: remote_cwd,
        argv: remote_argv,
        env: remote_env,
        pty_size: handshake.pty_size,
        watch_root: ctx.path_mapper.remote_root.clone(),
    };

    let mut remote = match ctx.launcher.launch(spec).await {
        Ok(stream) => stream,
        Err(err) => {
            let _ = send_handshake_reply(
                &mut socket,
                &LocalExecHandshakeReply::err(err.to_string()),
            )
            .await;
            return Err(err);
        }
    };

    send_handshake_reply(&mut socket, &LocalExecHandshakeReply::ok()).await?;

    let (mut local_rx, mut local_tx) = socket.into_split();
    let mut stdout_rewriter = OutputLineRewriter::new(ctx.path_mapper.clone());
    let mut stderr_rewriter = OutputLineRewriter::new(ctx.path_mapper.clone());
    let mut local_eof = false;

    loop {
        tokio::select! {
            local_res = exec_frame::read_frame(&mut local_rx), if !local_eof => {
                match local_res {
                    Ok(Some(frame)) => {
                        if let Err(err) = remote.send_frame(&frame).await {
                            tracing::debug!(error = %err, "向远端执行流转发帧失败");
                            break;
                        }
                        if matches!(frame, ExecFrame::StdinEof) {
                            local_eof = true;
                        }
                    }
                    Ok(None) => {
                        local_eof = true;
                        let _ = remote.send_frame(&ExecFrame::StdinEof).await;
                    }
                    Err(err) => {
                        tracing::debug!(error = %err, "读取本机执行帧失败");
                        break;
                    }
                }
            }
            remote_res = remote.next_frame() => {
                match remote_res {
                    Ok(Some(ExecFrame::Stdout(bytes))) => {
                        let rewritten = stdout_rewriter.push(&bytes);
                        if !rewritten.is_empty() {
                            exec_frame::write_frame(&mut local_tx, &ExecFrame::Stdout(rewritten)).await?;
                        }
                    }
                    Ok(Some(ExecFrame::Stderr(bytes))) => {
                        let rewritten = stderr_rewriter.push(&bytes);
                        if !rewritten.is_empty() {
                            exec_frame::write_frame(&mut local_tx, &ExecFrame::Stderr(rewritten)).await?;
                        }
                    }
                    Ok(Some(ExecFrame::Exit(exit))) => {
                        let tail_out = stdout_rewriter.finish();
                        if !tail_out.is_empty() {
                            exec_frame::write_frame(&mut local_tx, &ExecFrame::Stdout(tail_out)).await?;
                        }
                        let tail_err = stderr_rewriter.finish();
                        if !tail_err.is_empty() {
                            exec_frame::write_frame(&mut local_tx, &ExecFrame::Stderr(tail_err)).await?;
                        }
                        // 在向本机回传 Exit 之前同步失效 VFS 内存与内核缓存，保证强一致闭环。
                        ctx.vfs.invalidate_after_exec(&exit.changed_paths, exit.truncated_changes);
                        exec_frame::write_frame(&mut local_tx, &ExecFrame::Exit(exit)).await?;
                        break;
                    }
                    Ok(Some(other)) => {
                        // 防御性透传其余帧类型。
                        exec_frame::write_frame(&mut local_tx, &other).await?;
                    }
                    Ok(None) => {
                        let tail_out = stdout_rewriter.finish();
                        if !tail_out.is_empty() {
                            let _ = exec_frame::write_frame(&mut local_tx, &ExecFrame::Stdout(tail_out)).await;
                        }
                        let tail_err = stderr_rewriter.finish();
                        if !tail_err.is_empty() {
                            let _ = exec_frame::write_frame(&mut local_tx, &ExecFrame::Stderr(tail_err)).await;
                        }
                        break;
                    }
                    Err(err) => {
                        tracing::debug!(error = %err, "读取远端执行帧失败");
                        break;
                    }
                }
            }
        }
    }

    let _ = remote.close().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use berth_node::api::{ApiError, RemoteExecExit, VfsDirEntry, VfsEntryKind, VfsMutateOp, VfsStatInfo};

    use super::*;
    use crate::exec::local_ipc::{connect_local_exec, LocalExecHandshake};
    use crate::path_map::OsKind;
    use crate::vfs::{InvalidationHook, VfsBackend, VfsTreeSnapshot};

    struct MockVfsBackend {
        stat_calls: AtomicUsize,
        content: Mutex<Vec<u8>>,
        etag: Mutex<String>,
    }

    impl MockVfsBackend {
        fn new(initial: &[u8]) -> Self {
            Self {
                stat_calls: AtomicUsize::new(0),
                content: Mutex::new(initial.to_vec()),
                etag: Mutex::new("v1".to_owned()),
            }
        }

        fn update(&self, data: &[u8], etag: &str) {
            *self.content.lock().unwrap() = data.to_vec();
            *self.etag.lock().unwrap() = etag.to_owned();
        }
    }

    #[async_trait]
    impl VfsBackend for MockVfsBackend {
        async fn stat(&self, path: &str) -> Result<VfsStatInfo, RemoteEnvError> {
            self.stat_calls.fetch_add(1, Ordering::SeqCst);
            if path.ends_with("out.txt") {
                let len = self.content.lock().unwrap().len() as u64;
                let etag = self.etag.lock().unwrap().clone();
                return Ok(VfsStatInfo {
                    kind: VfsEntryKind::File,
                    size: len,
                    mode: 0o644,
                    mtime_ns: 100,
                    inode: 10,
                    etag,
                    symlink_target: None,
                });
            }
            Err(RemoteEnvError::Api(ApiError::new("not_found", path)))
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
            Ok(VfsTreeSnapshot {
                root: root.to_owned(),
                entries: vec![],
                truncated: false,
            })
        }

        async fn read(&self, _path: &str, _offset: u64, _len: u32) -> Result<Vec<u8>, RemoteEnvError> {
            Ok(self.content.lock().unwrap().clone())
        }

        async fn write(
            &self,
            path: &str,
            _offset: u64,
            _truncate: bool,
            _data: &[u8],
        ) -> Result<VfsStatInfo, RemoteEnvError> {
            self.stat(path).await
        }

        async fn mutate(&self, _op: VfsMutateOp) -> Result<Option<VfsStatInfo>, RemoteEnvError> {
            Ok(None)
        }
    }

    struct MockExecStream {
        received_from_local: Arc<Mutex<Vec<ExecFrame>>>,
        outbound: VecDeque<ExecFrame>,
    }

    #[async_trait]
    impl RemoteExecStream for MockExecStream {
        async fn send_frame(&mut self, frame: &ExecFrame) -> Result<(), RemoteEnvError> {
            self.received_from_local.lock().unwrap().push(frame.clone());
            Ok(())
        }

        async fn next_frame(&mut self) -> Result<Option<ExecFrame>, RemoteEnvError> {
            Ok(self.outbound.pop_front())
        }

        async fn close(&mut self) -> Result<(), RemoteEnvError> {
            Ok(())
        }
    }

    struct MockLauncher {
        captured_spec: Arc<Mutex<Option<RemoteExecSpec>>>,
        received_from_local: Arc<Mutex<Vec<ExecFrame>>>,
        backend: Arc<MockVfsBackend>,
    }

    #[async_trait]
    impl RemoteExecLauncher for MockLauncher {
        async fn launch(
            &self,
            spec: RemoteExecSpec,
        ) -> Result<Box<dyn RemoteExecStream>, RemoteEnvError> {
            *self.captured_spec.lock().unwrap() = Some(spec);
            // 模拟远端命令修改了 out.txt。
            self.backend.update(b"new remote content", "v2");
            let outbound = VecDeque::from(vec![
                ExecFrame::Stdout(b"hit: /srv/app/src/main.rs:12\n".to_vec()),
                ExecFrame::Stderr(b"warn in /srv/app/out.txt\n".to_vec()),
                ExecFrame::Exit(RemoteExecExit {
                    exit_code: 0,
                    signal: None,
                    changed_paths: vec!["out.txt".to_owned()],
                    truncated_changes: false,
                }),
            ]);
            Ok(Box::new(MockExecStream {
                received_from_local: self.received_from_local.clone(),
                outbound,
            }))
        }
    }

    struct RecordingHook {
        paths: Mutex<Vec<Vec<String>>>,
    }

    impl InvalidationHook for RecordingHook {
        fn on_invalidate_paths(&self, rel_paths: &[String]) {
            self.paths.lock().unwrap().push(rel_paths.to_vec());
        }

        fn on_invalidate_all(&self) {}
    }

    struct StaticResolver {
        lease_id: String,
        ctx: LocalExecLeaseContext,
    }

    impl LocalExecLeaseResolver for StaticResolver {
        fn resolve(&self, lease_id: &str) -> Option<LocalExecLeaseContext> {
            if lease_id == self.lease_id {
                Some(self.ctx.clone())
            } else {
                None
            }
        }
    }

    #[tokio::test]
    async fn local_exec_server_end_to_end_auth_path_rewrite_and_vfs_invalidation() {
        let backend = Arc::new(MockVfsBackend::new(b"old cached content"));
        let vfs = Arc::new(VfsEngine::new("/srv/app", backend.clone()));
        let hook = Arc::new(RecordingHook {
            paths: Mutex::new(Vec::new()),
        });
        vfs.set_invalidation_hook(Some(hook.clone()));

        // 先读取一次，让 out.txt 进入 VfsCache。
        assert_eq!(
            vfs.read("/srv/app/out.txt", 0, 64).await.unwrap(),
            b"old cached content"
        );
        assert_eq!(backend.stat_calls.load(Ordering::SeqCst), 1);

        let captured_spec = Arc::new(Mutex::new(None));
        let received_from_local = Arc::new(Mutex::new(Vec::new()));
        let launcher = Arc::new(MockLauncher {
            captured_spec: captured_spec.clone(),
            received_from_local: received_from_local.clone(),
            backend: backend.clone(),
        });

        let mapper = PathMapper::new(
            "/home/alice/.berth/mounts/3/abc",
            OsKind::Linux,
            "/srv/app",
            OsKind::Linux,
        );
        let resolver = Arc::new(StaticResolver {
            lease_id: "lease-xyz".to_owned(),
            ctx: LocalExecLeaseContext {
                path_mapper: mapper,
                vfs: vfs.clone(),
                launcher,
            },
        });

        let server = LocalExecServer::bind(resolver).await.unwrap();
        let addr = server.addr_string();
        let valid_token = server.token().to_owned();

        // 1. 错误 token 应被拒绝。
        let bad_hs = LocalExecHandshake {
            token: "wrong-token".into(),
            lease_id: "lease-xyz".into(),
            cwd: "/home/alice/.berth/mounts/3/abc".into(),
            argv: vec!["rg".into(), "foo".into()],
            env: vec![],
            pty_size: None,
        };
        assert!(matches!(
            connect_local_exec(&addr, &bad_hs).await,
            Err(RemoteEnvError::AuthFailed(_))
        ));

        // 2. 未知 lease_id 应被拒绝。
        let bad_lease_hs = LocalExecHandshake {
            token: valid_token.clone(),
            lease_id: "non-existent".into(),
            cwd: "/home/alice/.berth/mounts/3/abc".into(),
            argv: vec!["rg".into(), "foo".into()],
            env: vec![],
            pty_size: None,
        };
        assert!(matches!(
            connect_local_exec(&addr, &bad_lease_hs).await,
            Err(RemoteEnvError::AuthFailed(_))
        ));

        // 3. 合法握手：验证 cwd/argv/env 重写、stdout/stderr 路径还原、Exit 自动失效 VfsCache。
        let good_hs = LocalExecHandshake {
            token: valid_token,
            lease_id: "lease-xyz".into(),
            cwd: "/home/alice/.berth/mounts/3/abc/src".into(),
            argv: vec![
                "rg".into(),
                "--path=/home/alice/.berth/mounts/3/abc/Cargo.toml".into(),
                "/home/alice/.berth/mounts/3/abc/src/main.rs".into(),
            ],
            env: vec![
                ("RUST_LOG".into(), "debug".into()),
                ("ANTHROPIC_API_KEY".into(), "sk-secret".into()),
                ("PATH".into(), "/usr/bin".into()),
            ],
            pty_size: Some((120, 40)),
        };
        let mut sock = connect_local_exec(&addr, &good_hs).await.unwrap();

        let f1 = exec_frame::read_frame(&mut sock).await.unwrap().unwrap();
        assert_eq!(
            f1,
            ExecFrame::Stdout(b"hit: /home/alice/.berth/mounts/3/abc/src/main.rs:12\n".to_vec())
        );

        let f2 = exec_frame::read_frame(&mut sock).await.unwrap().unwrap();
        assert_eq!(
            f2,
            ExecFrame::Stderr(b"warn in /home/alice/.berth/mounts/3/abc/out.txt\n".to_vec())
        );

        let f3 = exec_frame::read_frame(&mut sock).await.unwrap().unwrap();
        assert_eq!(
            f3,
            ExecFrame::Exit(RemoteExecExit {
                exit_code: 0,
                signal: None,
                changed_paths: vec!["out.txt".to_owned()],
                truncated_changes: false,
            })
        );

        // 验证上行 RemoteExecSpec 重写与环境变量过滤。
        let spec = captured_spec.lock().unwrap().clone().unwrap();
        assert_eq!(spec.cwd, "/srv/app/src");
        assert_eq!(
            spec.argv,
            vec!["rg", "--path=/srv/app/Cargo.toml", "/srv/app/src/main.rs"]
        );
        assert_eq!(spec.env, vec![("RUST_LOG".to_owned(), "debug".to_owned())]);
        assert_eq!(spec.pty_size, Some((120, 40)));
        assert_eq!(spec.watch_root, "/srv/app");

        // 验证 Exit 帧已触发 VfsCache 失效与内核失效回调，再读立即拿到新内容。
        assert_eq!(
            hook.paths.lock().unwrap().as_slice(),
            &[vec!["out.txt".to_owned()]]
        );
        assert_eq!(
            vfs.read("/srv/app/out.txt", 0, 64).await.unwrap(),
            b"new remote content"
        );
        assert_eq!(backend.stat_calls.load(Ordering::SeqCst), 2);

        server.shutdown().await;
    }
}
