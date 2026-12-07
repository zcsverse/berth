use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use berth_term_ipc::{
    wait_for_peer_activity, wait_for_peer_close, LocalListener, LocalStream, PeerActivity,
    PeerIdentity,
};
use berth_term_proto::{encode_frame, ErrorResponse, FrameDecoder, Request, Response, WaitForMode};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{oneshot, watch};
use tokio::task::{JoinError, JoinSet};
use tracing::{debug, warn};

use crate::daemon::ShutdownHandle;
use crate::handler::{attach_support::AttachRegistration, RequestHandler};
use crate::listener_options::ServeOptions;
use crate::listener_signals::handle_server_signal;
use crate::listener_signals::poll_server_signal;
use crate::listener_signals::wait_server_signal;
use crate::pane_io;
use crate::server_access::apply_access_policy;
use crate::socket_cleanup::SocketCleanup;

/// Accept loop: spawns a per-connection task for each incoming client.
pub(crate) async fn serve(
    mut listener: LocalListener,
    socket_path: PathBuf,
    shutdown_handle: ShutdownHandle,
    mut shutdown: oneshot::Receiver<()>,
    options: ServeOptions,
) -> io::Result<()> {
    #[cfg(unix)]
    let mut cleanup_on_drop = SocketCleanup::new(socket_path.clone(), options.socket_identity);
    #[cfg(windows)]
    let mut cleanup_on_drop = SocketCleanup::new(socket_path.clone());
    let server_signals = options.server_signals;
    let handler = Arc::new(RequestHandler::with_owner_uid_and_subscription_limits(
        options.owner_uid,
        options.subscription_limits,
    ));
    handler.install_shutdown_handle(shutdown_handle.clone());
    handler.set_socket_path(&socket_path);
    let (connection_shutdown, connection_shutdown_rx) = watch::channel(());
    let mut connection_tasks = JoinSet::new();
    let hook_handler = Arc::clone(&handler);
    let hook_events = handler.subscribe_lifecycle_events();
    let hook_shutdown = connection_shutdown_rx.clone();
    let hook_task = tokio::spawn(async move {
        hook_handler
            .consume_lifecycle_hooks(hook_events, hook_shutdown)
            .await;
    });

    loop {
        drain_finished_connection_tasks(&mut connection_tasks);

        tokio::select! {
            result = listener.accept() => {
                let (stream, requester) = match result {
                    Ok(accepted) => accepted,
                    Err(error) => {
                        warn!("client accept failed; keeping server accept loop alive: {error}");
                        tokio::time::sleep(Duration::from_millis(25)).await;
                        continue;
                    }
                };
                let handler = Arc::clone(&handler);
                let connection_shutdown = connection_shutdown_rx.clone();
                let shutdown_handle = shutdown_handle.clone();

                connection_tasks.spawn(async move {
                    let connection_id = handler.allocate_connection_id();
                    run_connection_with_cleanup(
                        stream,
                        requester,
                        handler,
                        connection_id,
                        connection_shutdown,
                        shutdown_handle,
                    )
                    .await
                });
            }
            _ = &mut shutdown => {
                debug!("shutdown requested");
                cleanup_on_drop.cleanup_now();
                break;
            }
            result = wait_server_signal(&server_signals), if server_signals.is_some() => {
                if let Err(error) = result {
                    warn!("server signal wake failed; keeping server accept loop alive: {error}");
                }
                while let Some(signal) = poll_server_signal(&server_signals) {
                    handle_server_signal(
                        Some(signal),
                        &shutdown_handle,
                        &handler,
                        &socket_path,
                        &mut listener,
                        &mut cleanup_on_drop,
                    ).await;
                }
            }
        }
    }

    drop(connection_shutdown);

    while let Some(result) = connection_tasks.join_next().await {
        log_connection_task_result(result);
    }
    if let Err(error) = hook_task.await {
        warn!("lifecycle hook task failed: {error}");
    }

    Ok(())
}

/// Read-dispatch-write loop for a single client connection.
async fn serve_connection(
    stream: LocalStream,
    requester: PeerIdentity,
    handler: Arc<RequestHandler>,
    connection_id: u64,
    mut shutdown: watch::Receiver<()>,
    _shutdown_handle: ShutdownHandle,
) -> io::Result<()> {
    let Some(_) = handler.access_mode_for_peer(&requester) else {
        let mut conn = Connection::new(stream);
        conn.write_response(&Response::Error(ErrorResponse {
            error: berth_term_proto::TerminalError::Server("access not allowed".to_owned()),
        }))
        .await?;
        return Ok(());
    };
    let mut conn = Connection::new(stream);
    let detached_connection_guard = handler.begin_detached_connection(connection_id);

    loop {
        tokio::select! {
            request = conn.read_request() => {
                let Some(request) = request? else {
                    return Ok(());
                };
                let Some(access_mode) = handler.access_mode_for_peer(&requester) else {
                    conn.write_response(&Response::Error(ErrorResponse {
                        error: berth_term_proto::TerminalError::Server("access not allowed".to_owned()),
                    }))
                    .await?;
                    continue;
                };
                let can_write = access_mode.can_write();
                let request = match apply_access_policy(request, can_write) {
                    Ok(request) => request,
                    Err(error) => {
                        conn.write_response(&Response::Error(ErrorResponse { error })).await?;
                        continue;
                    }
                };
                let _requester_access_guard =
                    handler.begin_detached_requester_access(requester.pid, can_write);
                let mut detached_request_guard = request_counts_as_detached_activity(&request)
                    .then(|| handler.begin_detached_request());

                let cancel_on_peer_disconnect = request_cancels_on_peer_disconnect(&request);
                // 等输出的 cursor 只在连接空闲时挂起：对端再发请求（含已缓冲未解析的）
                // 就改答非阻塞 cursor，同连接上的其他请求不会被它拖住。
                let (request, wait_fallback) = match request {
                    Request::PaneOutputCursorWait(wait) => {
                        let fallback = Request::PaneOutputCursor(wait.cursor);
                        if conn.decoder.remaining_bytes().is_empty() {
                            (Request::PaneOutputCursorWait(wait), Some(fallback))
                        } else {
                            (fallback, None)
                        }
                    }
                    request => (request, None),
                };
                debug!("dispatching {}", request.command_name());
                let outcome = tokio::select! {
                    outcome = handler.dispatch_for_connection(requester.pid, connection_id, request) => Some(outcome),
                    result = shutdown.changed() => {
                        if result.is_ok() {
                            debug!("closing client connection during shutdown");
                        }
                        return Ok(());
                    }
                    result = wait_for_peer_close(&conn.stream), if cancel_on_peer_disconnect => {
                        result?;
                        debug!("closing client connection after peer disconnect");
                        return Ok(());
                    }
                    activity = wait_for_peer_activity(&conn.stream), if wait_fallback.is_some() => {
                        if activity? == PeerActivity::Closed {
                            debug!("closing client connection after peer disconnect");
                            return Ok(());
                        }
                        None
                    }
                };
                let outcome = match (outcome, wait_fallback) {
                    (Some(outcome), _) => outcome,
                    (None, Some(fallback)) => {
                        handler
                            .dispatch_for_connection(requester.pid, connection_id, fallback)
                            .await
                    }
                    (None, None) => unreachable!("peer activity is only awaited for cursor waits"),
                };
                if let Err(error) = conn.write_response(&outcome.response).await {
                    drop(detached_request_guard.take());
                    #[cfg(windows)]
                    let _ = handler
                        .request_shutdown_if_pending_excluding_detached_connection(Some(connection_id));
                    return Err(error);
                }

                if let Some(attach) = outcome.attach {
                    let Response::AttachSession(response) = &outcome.response else {
                        return Err(io::Error::other(
                            "attach upgrade requires an attach-session response",
                        ));
                    };
                    let session_name = response.session_name.clone();
                    let terminal_context = attach.target.outer_terminal.context().clone();
                    let attach_id = handler
                        .register_attach_with_access(
                            requester.pid,
                            session_name.clone(),
                            AttachRegistration {
                                control_tx: attach.control_tx,
                                control_backlog: attach.control_backlog.clone(),
                                closing: attach.closing.clone(),
                                persistent_overlay_epoch: attach.persistent_overlay_epoch.clone(),
                                terminal_context,
                                flags: attach.flags,
                                render_stream: attach.render_stream,
                                uid: requester.uid,
                                user: requester.user.clone(),
                                can_write,
                                client_size: attach.client_size,
                            },
                        )
                        .await;
                    drop(detached_connection_guard);
                    drop(detached_request_guard.take());
                    handler.emit_client_attached(requester.pid, session_name).await;
                    let (stream, buffered_bytes) = conn.into_raw_parts();
                    if !buffered_bytes.is_empty() {
                        warn!(
                            buffered = buffered_bytes.len(),
                            "preserving buffered bytes at attach upgrade boundary"
                        );
                    }
                    let result = pane_io::forward_attach(
                        stream,
                        attach.target,
                        buffered_bytes,
                        shutdown,
                        attach.control_rx,
                        attach.control_backlog,
                        attach.closing,
                        attach.persistent_overlay_epoch,
                        pane_io::LiveAttachInputContext {
                            handler: Arc::clone(&handler),
                            attach_pid: requester.pid,
                        },
                        attach.render_stream,
                    )
                    .await;
                    handler.finish_attach(requester.pid, attach_id).await;
                    return result;
                }

                drop(detached_request_guard.take());
                if handler
                    .request_shutdown_if_pending_excluding_detached_connection(Some(connection_id))
                {
                    return Ok(());
                }
            }
            result = shutdown.changed() => {
                if result.is_ok() {
                    debug!("closing client connection during shutdown");
                }
                return Ok(());
            }
        }
    }
}

async fn run_connection_with_cleanup(
    stream: LocalStream,
    requester: PeerIdentity,
    handler: Arc<RequestHandler>,
    connection_id: u64,
    shutdown: watch::Receiver<()>,
    shutdown_handle: ShutdownHandle,
) -> io::Result<()> {
    let mut cleanup_guard = ConnectionCleanupGuard::new(Arc::clone(&handler), connection_id);
    let result = serve_connection(
        stream,
        requester,
        handler,
        connection_id,
        shutdown,
        shutdown_handle,
    )
    .await;
    cleanup_guard.cleanup_now();
    result
}

struct ConnectionCleanupGuard {
    handler: Arc<RequestHandler>,
    connection_id: u64,
    active: bool,
}

impl ConnectionCleanupGuard {
    fn new(handler: Arc<RequestHandler>, connection_id: u64) -> Self {
        Self {
            handler,
            connection_id,
            active: true,
        }
    }

    fn cleanup_now(&mut self) {
        if !self.active {
            return;
        }
        self.handler
            .cleanup_connection_subscriptions_sync(self.connection_id);
        self.handler
            .cleanup_connection_sdk_waits_sync(self.connection_id);
        self.active = false;
    }
}

impl Drop for ConnectionCleanupGuard {
    fn drop(&mut self) {
        self.cleanup_now();
    }
}

fn request_cancels_on_peer_disconnect(request: &Request) -> bool {
    matches!(
        request,
        Request::WaitFor(wait)
            if matches!(wait.mode, WaitForMode::Wait | WaitForMode::Lock)
    ) || matches!(
        request,
        Request::SdkWaitForOutput(_)
            | Request::SdkWaitForOutputRef(_)
            | Request::WaitLifecycleEvent(_)
    )
}

fn request_counts_as_detached_activity(request: &Request) -> bool {
    !matches!(request, Request::Handshake(_) | Request::WaitLifecycleEvent(_))
}

fn drain_finished_connection_tasks(tasks: &mut JoinSet<io::Result<()>>) {
    while let Some(result) = tasks.try_join_next() {
        log_connection_task_result(result);
    }
}

fn log_connection_task_result(result: Result<io::Result<()>, JoinError>) {
    match result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => warn!("connection error: {error}"),
        Err(error) => warn!("connection task failed: {error}"),
    }
}

struct Connection {
    stream: LocalStream,
    decoder: FrameDecoder,
    read_buffer: [u8; 8192],
}

impl Connection {
    fn new(stream: LocalStream) -> Self {
        Self {
            stream,
            decoder: FrameDecoder::new(),
            read_buffer: [0; 8192],
        }
    }

    async fn read_request(&mut self) -> io::Result<Option<Request>> {
        loop {
            match self.decoder.next_frame::<Request>() {
                Ok(Some(request)) => return Ok(Some(request)),
                Ok(None) => {}
                Err(error) => {
                    let response = Response::Error(ErrorResponse { error });
                    self.write_response(&response).await?;
                    return Ok(None);
                }
            }

            let bytes_read = self.stream.read(&mut self.read_buffer).await?;
            if bytes_read == 0 {
                return Ok(None);
            }

            self.decoder.push_bytes(&self.read_buffer[..bytes_read]);
        }
    }

    async fn write_response(&mut self, response: &Response) -> io::Result<()> {
        let frame = encode_frame(response).map_err(io::Error::other)?;
        self.stream.write_all(&frame).await
    }

    fn into_raw_parts(self) -> (LocalStream, Vec<u8>) {
        let buffered_bytes = self.decoder.remaining_bytes().to_vec();
        (self.stream, buffered_bytes)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    use berth_term_proto::{
        ErrorResponse, HandshakeRequest, SessionName, TerminalError, WaitForMode, WaitForRequest,
        WaitForResponse, BERTH_TERM_WIRE_VERSION,
    };

    #[tokio::test]
    async fn client_disconnect_cancels_plain_waiter() -> io::Result<()> {
        let handler = Arc::new(RequestHandler::new());
        let (mut client, _shutdown_tx, connection_task) = spawn_test_connection(&handler)?;

        write_test_request(&mut client, wait_for("disconnect-plain", WaitForMode::Wait)).await?;
        yield_until_counts(&handler, "disconnect-plain", (1, 0, false)).await;

        drop(client);

        yield_until_counts(&handler, "disconnect-plain", (0, 0, false)).await;
        connection_task.await.expect("connection task")?;
        Ok(())
    }

    #[tokio::test]
    async fn client_disconnect_cancels_queued_lock_waiter() -> io::Result<()> {
        let handler = Arc::new(RequestHandler::new());
        assert_eq!(
            handler
                .handle(wait_for("disconnect-lock", WaitForMode::Lock))
                .await,
            Response::WaitFor(WaitForResponse)
        );
        let (mut client, _shutdown_tx, connection_task) = spawn_test_connection(&handler)?;

        write_test_request(&mut client, wait_for("disconnect-lock", WaitForMode::Lock)).await?;
        yield_until_counts(&handler, "disconnect-lock", (0, 1, true)).await;

        drop(client);

        yield_until_counts(&handler, "disconnect-lock", (0, 0, true)).await;
        connection_task.await.expect("connection task")?;
        assert_eq!(
            handler
                .handle(wait_for("disconnect-lock", WaitForMode::Unlock))
                .await,
            Response::WaitFor(WaitForResponse)
        );
        assert!(matches!(
            handler
                .handle(wait_for("disconnect-lock", WaitForMode::Unlock))
                .await,
            Response::Error(ErrorResponse {
                error: TerminalError::Message(_),
            })
        ));
        Ok(())
    }

    #[tokio::test]
    async fn read_request_sends_framed_error_for_unsupported_wire_version() -> io::Result<()> {
        let (server, mut client) = LocalStream::pair()?;
        let mut connection = Connection::new(server);
        let read_task = tokio::spawn(async move { connection.read_request().await });

        let mut frame = encode_frame(&wait_for("bad-wire-version", WaitForMode::Signal))
            .map_err(io::Error::other)?;
        assert_eq!(frame.get(1).copied(), Some(BERTH_TERM_WIRE_VERSION as u8));
        frame[1] = BERTH_TERM_WIRE_VERSION.saturating_add(1) as u8;
        client.write_all(&frame).await?;

        let response = read_test_response(&mut client).await?;
        assert!(matches!(
            response,
            Response::Error(ErrorResponse {
                error: TerminalError::UnsupportedWireVersion { .. },
            })
        ));
        assert!(read_task.await.expect("read task")?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn read_request_sends_framed_error_for_decode_mismatch() -> io::Result<()> {
        let (server, mut client) = LocalStream::pair()?;
        let mut connection = Connection::new(server);
        let read_task = tokio::spawn(async move { connection.read_request().await });

        let payload = 255_u32.to_le_bytes();
        let mut frame = vec![
            berth_term_proto::BERTH_TERM_FRAME_MAGIC,
            BERTH_TERM_WIRE_VERSION as u8,
        ];
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&payload);
        client.write_all(&frame).await?;

        let response = read_test_response(&mut client).await?;
        assert!(matches!(
            response,
            Response::Error(ErrorResponse {
                error: TerminalError::Decode(_),
            })
        ));
        assert!(read_task.await.expect("read task")?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn handshake_rejects_unsupported_wire_version_range() -> io::Result<()> {
        let handler = Arc::new(RequestHandler::new());
        let (mut client, _shutdown_tx, connection_task) = spawn_test_connection(&handler)?;

        write_test_request(
            &mut client,
            Request::Handshake(HandshakeRequest {
                minimum_wire_version: BERTH_TERM_WIRE_VERSION + 1,
                maximum_wire_version: BERTH_TERM_WIRE_VERSION + 1,
                required_capabilities: Vec::new(),
            }),
        )
        .await?;

        let response = read_test_response(&mut client).await?;
        assert!(matches!(
            response,
            Response::Error(ErrorResponse {
                error: TerminalError::UnsupportedWireVersion { .. },
            })
        ));

        drop(client);
        connection_task.await.expect("connection task")?;
        Ok(())
    }

    #[tokio::test]
    async fn handshake_rejects_unsupported_required_capability() -> io::Result<()> {
        let handler = Arc::new(RequestHandler::new());
        let (mut client, _shutdown_tx, connection_task) = spawn_test_connection(&handler)?;

        write_test_request(
            &mut client,
            Request::Handshake(HandshakeRequest::requiring(["capability.future"])),
        )
        .await?;

        let response = read_test_response(&mut client).await?;
        match response {
            Response::Error(ErrorResponse {
                error: TerminalError::UnsupportedCapability { feature, supported },
            }) => {
                assert_eq!(feature, "capability.future");
                assert!(supported
                    .iter()
                    .any(|capability| capability == "rpc.detached"));
            }
            response => panic!("expected unsupported capability error, got {response:?}"),
        }

        drop(client);
        connection_task.await.expect("connection task")?;
        Ok(())
    }
    #[tokio::test]
    async fn handshake_advertises_daemon_instance_epoch_over_the_wire() -> io::Result<()> {
        let handler = Arc::new(RequestHandler::new());
        let (mut client, _shutdown_tx, connection_task) = spawn_test_connection(&handler)?;

        write_test_request(&mut client, Request::Handshake(HandshakeRequest::current())).await?;

        let response = read_test_response(&mut client).await?;

        match response {
            Response::Handshake(response) => {
                let instance =
                    berth_term_proto::daemon_instance_from_capabilities(&response.capabilities)
                        .expect("daemon must advertise an instance epoch");
                assert_eq!(instance, handler.daemon_instance());
                assert_eq!(
                    instance.len(),
                    berth_term_proto::DAEMON_INSTANCE_TOKEN_HEX_LEN
                );
                // 旧客户端只要求基线能力：多广播的条目必须被忽略。
                assert!(response
                    .capabilities
                    .iter()
                    .any(|capability| capability == berth_term_proto::CAPABILITY_DETACHED_RPC));
            }
            response => panic!("expected handshake response, got {response:?}"),
        }

        drop(client);
        connection_task.await.expect("connection task")?;
        Ok(())
    }

    fn spawn_test_connection(
        handler: &Arc<RequestHandler>,
    ) -> io::Result<(
        LocalStream,
        watch::Sender<()>,
        tokio::task::JoinHandle<io::Result<()>>,
    )> {
        spawn_test_connection_with_peer(
            handler,
            PeerIdentity {
                pid: std::process::id(),
                uid: berth_term_os::identity::real_user_id(),
                user: berth_term_os::identity::UserIdentity::Uid(
                    berth_term_os::identity::real_user_id(),
                ),
            },
        )
    }

    fn spawn_test_connection_with_peer(
        handler: &Arc<RequestHandler>,
        peer: PeerIdentity,
    ) -> io::Result<(
        LocalStream,
        watch::Sender<()>,
        tokio::task::JoinHandle<io::Result<()>>,
    )> {
        let connection_id = handler.allocate_connection_id();
        spawn_test_connection_with_id(handler, peer, connection_id)
    }

    fn spawn_test_connection_with_id(
        handler: &Arc<RequestHandler>,
        peer: PeerIdentity,
        connection_id: u64,
    ) -> io::Result<(
        LocalStream,
        watch::Sender<()>,
        tokio::task::JoinHandle<io::Result<()>>,
    )> {
        let (server, client) = LocalStream::pair()?;
        let handler = Arc::clone(handler);
        let (shutdown_tx, shutdown_rx) = watch::channel(());
        let (shutdown_handle, _shutdown_request_rx) = ShutdownHandle::new();
        let task = tokio::spawn(async move {
            run_connection_with_cleanup(
                server,
                peer,
                handler,
                connection_id,
                shutdown_rx,
                shutdown_handle,
            )
            .await
        });
        Ok((client, shutdown_tx, task))
    }

    fn test_peer() -> PeerIdentity {
        PeerIdentity {
            pid: std::process::id(),
            uid: berth_term_os::identity::real_user_id(),
            user: berth_term_os::identity::UserIdentity::Uid(
                berth_term_os::identity::real_user_id(),
            ),
        }
    }

    /// 在新连接上挂起一个 cursor 等待（订阅空闲、超时 10s），返回客户端端。
    async fn spawn_parked_cursor_wait(
        handler: &Arc<RequestHandler>,
    ) -> io::Result<(
        LocalStream,
        watch::Sender<()>,
        tokio::task::JoinHandle<io::Result<()>>,
        crate::pane_io::PaneOutputSender,
    )> {
        let connection_id = handler.allocate_connection_id();
        let sender = crate::pane_io::pane_output_channel_with_limits(8, 1024);
        let subscription_id = handler.insert_test_output_subscription(
            connection_id,
            berth_term_engine::events::PaneOutputSubscriptionKey::new(
                SessionName::new("runtime").expect("valid session name"),
                berth_term_proto::PaneId::new(1),
            ),
            sender.subscribe(),
        );
        let (mut client, shutdown_tx, task) =
            spawn_test_connection_with_id(handler, test_peer(), connection_id)?;
        write_test_request(
            &mut client,
            Request::PaneOutputCursorWait(berth_term_proto::PaneOutputCursorWaitRequest {
                cursor: berth_term_proto::PaneOutputCursorRequest {
                    subscription_id,
                    max_events: Some(8),
                },
                timeout_ms: 10_000,
            }),
        )
        .await?;
        tokio::time::sleep(Duration::from_millis(50)).await;
        Ok((client, shutdown_tx, task, sender))
    }

    #[tokio::test]
    async fn parked_cursor_wait_yields_to_the_next_request_on_its_connection() -> io::Result<()> {
        let handler = Arc::new(RequestHandler::new());
        let (mut client, _shutdown_tx, _task, _sender) = spawn_parked_cursor_wait(&handler).await?;

        let started = std::time::Instant::now();
        write_test_request(
            &mut client,
            Request::ListSessions(berth_term_proto::ListSessionsRequest {
                format: None,
                filter: None,
                sort_order: None,
                reversed: false,
            }),
        )
        .await?;
        // 两个响应常在同一次 read 里到达，必须用同一个解码器读。
        let mut decoder = FrameDecoder::new();
        let mut buffer = [0_u8; 4096];
        let mut responses = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), async {
            while responses.len() < 2 {
                if let Some(response) =
                    decoder.next_frame::<Response>().map_err(io::Error::other)?
                {
                    responses.push(response);
                    continue;
                }
                let read = client.read(&mut buffer).await?;
                if read == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "server closed",
                    ));
                }
                decoder.push_bytes(&buffer[..read]);
            }
            Ok::<_, io::Error>(())
        })
        .await
        .map_err(|_| io::Error::other("parked cursor wait blocked the connection"))??;
        let Response::PaneOutputCursor(cursor) = &responses[0] else {
            panic!("the parked wait must be answered first, as a plain cursor: {responses:?}");
        };
        assert!(cursor.events.is_empty());
        assert!(
            matches!(responses[1], Response::ListSessions(_)),
            "{responses:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        Ok(())
    }

    #[tokio::test]
    async fn client_disconnect_cancels_parked_cursor_wait() -> io::Result<()> {
        let handler = Arc::new(RequestHandler::new());
        let (client, _shutdown_tx, task, _sender) = spawn_parked_cursor_wait(&handler).await?;

        drop(client);
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .map_err(|_| io::Error::other("disconnect must end the parked wait"))?
            .expect("connection task")?;
        Ok(())
    }

    fn wait_for(channel: &str, mode: WaitForMode) -> Request {
        Request::WaitFor(WaitForRequest {
            channel: channel.to_owned(),
            mode,
        })
    }

    async fn write_test_request(stream: &mut LocalStream, request: Request) -> io::Result<()> {
        let frame = encode_frame(&request).map_err(io::Error::other)?;
        stream.write_all(&frame).await
    }

    async fn read_test_response(stream: &mut LocalStream) -> io::Result<Response> {
        let mut decoder = FrameDecoder::new();
        let mut buffer = [0_u8; 512];

        loop {
            if let Some(response) = decoder.next_frame::<Response>().map_err(io::Error::other)? {
                return Ok(response);
            }

            let bytes_read = stream.read(&mut buffer).await?;
            if bytes_read == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "server closed before response frame",
                ));
            }
            decoder.push_bytes(&buffer[..bytes_read]);
        }
    }

    async fn yield_until_counts(
        handler: &RequestHandler,
        channel: &str,
        expected: (usize, usize, bool),
    ) {
        for _ in 0..200 {
            if handler.wait_for_counts(channel) == expected {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }

        assert_eq!(handler.wait_for_counts(channel), expected);
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::io::Write as _;

    use berth_term_proto::KillServerRequest;

    #[tokio::test]
    async fn kill_server_peer_disconnect_still_requests_shutdown() -> io::Result<()> {
        let endpoint = berth_term_ipc::endpoint_for_label(format!(
            "listener-kill-disconnect-{}",
            std::process::id()
        ))?;
        let listener = berth_term_ipc::LocalListener::bind(&endpoint)?;
        let handler = Arc::new(RequestHandler::new());
        let (connection_shutdown_tx, connection_shutdown_rx) = watch::channel(());
        let (shutdown_handle, shutdown_request_rx) = ShutdownHandle::new();
        handler.install_shutdown_handle(shutdown_handle.clone());

        let connection_handler = Arc::clone(&handler);
        let connection_task = tokio::spawn(async move {
            let (server, requester) = listener.accept().await?;
            let connection_id = connection_handler.allocate_connection_id();
            run_connection_with_cleanup(
                server,
                requester,
                connection_handler,
                connection_id,
                connection_shutdown_rx,
                shutdown_handle,
            )
            .await
        });

        let frame =
            encode_frame(&Request::KillServer(KillServerRequest)).map_err(io::Error::other)?;
        let endpoint_for_client = endpoint.clone();
        tokio::task::spawn_blocking(move || -> io::Result<()> {
            let mut client =
                berth_term_ipc::connect_blocking(&endpoint_for_client, Duration::from_secs(2))?;
            client.write_all(&frame)?;
            Ok(())
        })
        .await
        .expect("client task should not panic")?;

        tokio::time::timeout(Duration::from_secs(2), shutdown_request_rx)
            .await
            .expect("kill-server should request daemon shutdown")
            .expect("shutdown receiver should complete cleanly");
        let _ = connection_shutdown_tx.send(());

        match connection_task.await.expect("connection task") {
            Ok(()) => Ok(()),
            Err(error) if berth_term_ipc::is_peer_disconnect(&error) => Ok(()),
            Err(error) => Err(error),
        }
    }
}
