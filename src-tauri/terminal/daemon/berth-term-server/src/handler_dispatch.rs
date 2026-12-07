use berth_term_proto::request::Request;
use berth_term_proto::{
    daemon_instance_capability, ErrorResponse, HandshakeResponse, Response, TerminalError,
    SUPPORTED_CAPABILITIES,
};
#[cfg(test)]
use tokio::sync::broadcast;
#[cfg(test)]
use tracing::warn;

use crate::hook_runtime::{capture_inline_hooks, PendingInlineHook};
use crate::pane_io::HandleOutcome;

use super::RequestHandler;

impl RequestHandler {
    #[cfg(test)]
    pub(crate) async fn handle(&self, request: Request) -> Response {
        let mut lifecycle_events = self.subscribe_lifecycle_events();
        let outcome = self.dispatch(std::process::id(), request).await;

        loop {
            match lifecycle_events.try_recv() {
                Ok(event) => self.dispatch_lifecycle_hook(event).await,
                Err(
                    broadcast::error::TryRecvError::Empty | broadcast::error::TryRecvError::Closed,
                ) => {
                    break;
                }
                Err(broadcast::error::TryRecvError::Lagged(skipped)) => {
                    warn!(
                        skipped,
                        "test lifecycle hook receiver lagged; dropping events"
                    );
                }
            }
        }

        outcome.response
    }

    #[cfg(test)]
    pub(crate) async fn dispatch(&self, requester_pid: u32, request: Request) -> HandleOutcome {
        self.dispatch_for_connection(requester_pid, u64::from(requester_pid), request)
            .await
    }

    pub(crate) async fn dispatch_for_connection(
        &self,
        requester_pid: u32,
        connection_id: u64,
        request: Request,
    ) -> HandleOutcome {
        let request_for_hooks = request.clone();
        let (outcome, inline_hooks) = self
            .dispatch_captured(requester_pid, connection_id, request)
            .await;
        let inline_hook_names = inline_hooks
            .iter()
            .map(|pending| pending.hook)
            .collect::<Vec<_>>();
        self.run_inline_hooks(requester_pid, inline_hooks, None)
            .await;
        self.run_request_hooks(
            requester_pid,
            &request_for_hooks,
            &outcome.response,
            None,
            &inline_hook_names,
        )
        .await;
        outcome
    }

    #[async_recursion::async_recursion]
    pub(crate) async fn dispatch_captured(
        &self,
        requester_pid: u32,
        connection_id: u64,
        request: Request,
    ) -> (HandleOutcome, Vec<PendingInlineHook>) {
        capture_inline_hooks(Box::pin(self.dispatch_request(
            requester_pid,
            connection_id,
            request,
        )))
        .await
    }

    #[async_recursion::async_recursion]
    async fn dispatch_request(
        &self,
        requester_pid: u32,
        connection_id: u64,
        request: Request,
    ) -> HandleOutcome {
        if let Request::Handshake(request) = request {
            let supported_capabilities = supported_capabilities();
            let response = if let Err(error) = request.validate_against(&supported_capabilities) {
                Response::Error(ErrorResponse { error })
            } else {
                // The daemon instance identity is a runtime value appended to the
                // advertised list: validation stays against the static baseline,
                // and old clients simply ignore the extra entry.
                let mut capabilities: Vec<String> = supported_capabilities
                    .iter()
                    .map(|value| value.to_string())
                    .collect();
                capabilities.push(daemon_instance_capability(self.daemon_instance()));
                Response::Handshake(HandshakeResponse {
                    wire_version: berth_term_proto::BERTH_TERM_WIRE_VERSION,
                    capabilities,
                })
            };
            return HandleOutcome::response(response);
        }

        #[cfg(windows)]
        self.wait_for_windows_deferred_request(&request).await;

        let command_name = request.command_name().to_owned();
        #[allow(unreachable_patterns)]
        match request {
            Request::NewSession(request) => {
                HandleOutcome::response(self.handle_new_session(requester_pid, request).await)
            }
            Request::HasSession(request) => {
                HandleOutcome::response(self.handle_has_session(request).await)
            }
            Request::KillSession(request) => {
                HandleOutcome::response(self.handle_kill_session(request).await)
            }
            Request::CreateSessionLease(request) => {
                HandleOutcome::response(self.handle_create_session_lease(request).await)
            }
            Request::RenewSessionLease(request) => {
                HandleOutcome::response(self.handle_renew_session_lease(request).await)
            }
            Request::ReleaseSessionLease(request) => {
                HandleOutcome::response(self.handle_release_session_lease(request).await)
            }
            Request::RenameSession(request) => {
                HandleOutcome::response(self.handle_rename_session(request).await)
            }
            Request::NewWindow(request) => {
                HandleOutcome::response(self.handle_new_window(requester_pid, *request).await)
            }
            Request::KillWindow(request) => {
                HandleOutcome::response(self.handle_kill_window(request).await)
            }
            Request::SelectWindow(request) => {
                HandleOutcome::response(self.handle_select_window(request).await)
            }
            Request::RenameWindow(request) => {
                HandleOutcome::response(self.handle_rename_window(request).await)
            }
            Request::NextWindow(request) => {
                HandleOutcome::response(self.handle_next_window(request).await)
            }
            Request::PreviousWindow(request) => {
                HandleOutcome::response(self.handle_previous_window(request).await)
            }
            Request::ListWindows(request) => {
                HandleOutcome::response(self.handle_list_windows(request).await)
            }
            Request::ResizeWindow(request) => {
                HandleOutcome::response(self.handle_resize_window(request).await)
            }
            Request::RespawnWindow(request) => {
                HandleOutcome::response(self.handle_respawn_window(requester_pid, *request).await)
            }
            Request::SplitWindow(request) => {
                HandleOutcome::response(self.handle_split_window(requester_pid, request).await)
            }
            Request::SplitWindowExt(request) => {
                HandleOutcome::response(self.handle_split_window_ext(requester_pid, *request).await)
            }
            Request::SplitWindowTargetAction(request) => HandleOutcome::response(
                self.handle_split_window_target_action(requester_pid, *request)
                    .await,
            ),
            Request::RespawnPane(request) => {
                HandleOutcome::response(self.handle_respawn_pane(requester_pid, *request).await)
            }
            Request::KillPane(request) => {
                HandleOutcome::response(self.handle_kill_pane(request).await)
            }
            Request::SelectLayout(request) => {
                HandleOutcome::response(self.handle_select_layout(request).await)
            }
            Request::SpreadLayout(request) => {
                HandleOutcome::response(self.handle_spread_layout(request).await)
            }
            Request::KillServer(_request) => {
                HandleOutcome::response(self.handle_kill_server().await)
            }
            Request::ResizePane(request) => {
                HandleOutcome::response(self.handle_resize_pane(request).await)
            }
            Request::ResizePaneTargetAction(request) => HandleOutcome::response(
                self.handle_resize_pane_target_action(requester_pid, request)
                    .await,
            ),
            Request::ListPanes(request) => {
                HandleOutcome::response(self.handle_list_panes(request).await)
            }
            Request::SelectPane(request) => {
                HandleOutcome::response(self.handle_select_pane(*request).await)
            }
            Request::SelectPaneAdjacent(request) => {
                HandleOutcome::response(self.handle_select_pane_adjacent(request).await)
            }
            Request::SelectPaneMark(request) => {
                HandleOutcome::response(self.handle_select_pane_mark(request).await)
            }
            Request::CopyMode(request) => {
                HandleOutcome::response(self.handle_copy_mode(requester_pid, request).await)
            }
            Request::SendKeys(request) => {
                HandleOutcome::response(self.handle_send_keys(request).await)
            }
            Request::SendKeysExt(request) => HandleOutcome::response(
                Box::pin(self.handle_send_keys_ext(requester_pid, request)).await,
            ),
            Request::SendKeysExt2(request) => HandleOutcome::response(
                Box::pin(self.handle_send_keys_ext2(requester_pid, *request)).await,
            ),
            Request::PaneBroadcastInput(request) => {
                HandleOutcome::response(self.handle_pane_broadcast_input(request).await)
            }
            Request::AttachSession(request) => {
                self.handle_attach_session(requester_pid, request).await
            }
            Request::DetachClient(_request) => {
                HandleOutcome::response(self.handle_detach_client(requester_pid).await)
            }
            Request::SetOption(request) => {
                HandleOutcome::response(self.handle_set_option(request).await)
            }
            Request::SetOptionByName(request) => {
                HandleOutcome::response(self.handle_set_option_by_name(*request).await)
            }
            Request::ShowOptions(request) => {
                HandleOutcome::response(self.handle_show_options(request).await)
            }
            Request::ListSessions(request) => {
                HandleOutcome::response(self.handle_list_sessions(request).await)
            }
            Request::SetBuffer(request) => {
                HandleOutcome::response(self.handle_set_buffer(requester_pid, request).await)
            }
            Request::ShowBuffer(request) => {
                HandleOutcome::response(self.handle_show_buffer(request).await)
            }
            Request::PasteBuffer(request) => {
                HandleOutcome::response(self.handle_paste_buffer(*request).await)
            }
            Request::CapturePane(request) => {
                HandleOutcome::response(self.handle_capture_pane(*request).await)
            }
            Request::CapturePaneTargetAction(request) => HandleOutcome::response(
                self.handle_capture_pane_target_action(requester_pid, *request)
                    .await,
            ),
            Request::PaneSnapshot(request) => {
                HandleOutcome::response(self.handle_pane_snapshot(request).await)
            }
            Request::SubscribePaneOutput(request) => HandleOutcome::response(
                self.handle_subscribe_pane_output(connection_id, request)
                    .await,
            ),
            Request::SubscribePaneOutputRef(request) => HandleOutcome::response(
                self.handle_subscribe_pane_output_ref(connection_id, request)
                    .await,
            ),
            Request::UnsubscribePaneOutput(request) => HandleOutcome::response(
                self.handle_unsubscribe_pane_output(connection_id, request)
                    .await,
            ),
            Request::PaneOutputCursor(request) => HandleOutcome::response(
                self.handle_pane_output_cursor(connection_id, request).await,
            ),
            Request::PaneOutputCursorWait(request) => HandleOutcome::response(
                self.handle_pane_output_cursor_wait(connection_id, request)
                    .await,
            ),
            Request::WaitLifecycleEvent(request) => {
                HandleOutcome::response(self.handle_wait_lifecycle_event(request).await)
            }
            Request::SdkWaitForOutput(request) => HandleOutcome::response(
                self.handle_sdk_wait_for_output(connection_id, request)
                    .await,
            ),
            Request::SdkWaitForOutputRef(request) => HandleOutcome::response(
                self.handle_sdk_wait_for_output_ref(connection_id, request)
                    .await,
            ),
            Request::CancelSdkWait(request) => {
                HandleOutcome::response(self.handle_cancel_sdk_wait(request).await)
            }
            Request::ClearHistory(request) => {
                HandleOutcome::response(self.handle_clear_history(request).await)
            }
            Request::DisplayMessage(request) => {
                HandleOutcome::response(self.handle_display_message(requester_pid, request).await)
            }
            Request::DisplayMessageExt(request) => HandleOutcome::response(
                self.handle_display_message_ext(requester_pid, *request)
                    .await,
            ),
            Request::ResolveTarget(request) => {
                HandleOutcome::response(self.handle_resolve_target(requester_pid, request).await)
            }
            Request::NewSessionExt(request) => {
                HandleOutcome::response(self.handle_new_session_ext(requester_pid, *request).await)
            }
            Request::AttachSessionExt(request) => {
                self.handle_attach_session_ext(requester_pid, request).await
            }
            Request::AttachSessionExt2(request) => {
                self.handle_attach_session_ext2(requester_pid, *request)
                    .await
            }
            Request::AttachSessionExt3(request) => {
                self.handle_attach_session_ext3(requester_pid, *request)
                    .await
            }
            Request::DetachClientExt(request) => {
                HandleOutcome::response(self.handle_detach_client_ext(requester_pid, request).await)
            }
            Request::RunShell(request) => {
                HandleOutcome::response(self.handle_run_shell(requester_pid, *request).await)
            }
            Request::IfShell(request) => {
                HandleOutcome::response(self.handle_if_shell(requester_pid, *request).await)
            }
            Request::WaitFor(request) => {
                HandleOutcome::response(self.handle_wait_for(true, request).await)
            }
            Request::PaneInput(request) => {
                HandleOutcome::response(self.handle_pane_input_ref(request).await)
            }
            Request::PaneResize(request) => {
                HandleOutcome::response(self.handle_pane_resize_ref(request).await)
            }
            Request::PaneKill(request) => {
                HandleOutcome::response(self.handle_pane_kill_ref(request).await)
            }
            Request::PaneRespawn(request) => {
                HandleOutcome::response(self.handle_pane_respawn_ref(*request).await)
            }
            Request::PaneSnapshotRef(request) => {
                HandleOutcome::response(self.handle_pane_snapshot_ref(request).await)
            }
            Request::PaneSelect(request) => {
                HandleOutcome::response(self.handle_pane_select_ref(request).await)
            }
            Request::CapturePaneRef(request) => {
                HandleOutcome::response(self.handle_capture_pane_ref(*request).await)
            }
            Request::PaneWindow(request) => {
                HandleOutcome::response(self.handle_pane_window(request).await)
            }
            request if request.is_reserved() => {
                HandleOutcome::response(Response::Error(ErrorResponse {
                    error: TerminalError::Server("该命令已从 Berth 终端移除".to_owned()),
                }))
            }
            _ => HandleOutcome::response(Response::Error(ErrorResponse {
                error: TerminalError::Server(format!(
                    "{command_name} is only available through queued command dispatch"
                )),
            })),
        }
    }
}

#[cfg(windows)]
impl RequestHandler {
    async fn wait_for_windows_deferred_request(&self, request: &Request) {
        if request_waits_for_windows_deferred_panes(request) {
            self.wait_for_windows_deferred_all_pane_pids().await;
        }
    }
}

#[cfg(windows)]
fn request_waits_for_windows_deferred_panes(request: &Request) -> bool {
    match request {
        Request::NewWindow(request) if request.detached => return false,
        Request::PaneWindow(request)
            if matches!(
                request.operation,
                berth_term_proto::PaneWindowOperation::Close
            ) =>
        {
            return false;
        }
        _ => {}
    }

    !matches!(
        request,
        Request::NewSession(_)
            | Request::NewSessionExt(_)
            | Request::HasSession(_)
            | Request::CreateSessionLease(_)
            | Request::RenewSessionLease(_)
            | Request::ReleaseSessionLease(_)
            | Request::KillServer(_)
            | Request::KillPane(_)
            | Request::RespawnPane(_)
            | Request::ListWindows(_)
            | Request::SendKeys(_)
            | Request::SendKeysExt(_)
            | Request::SendKeysExt2(_)
            | Request::PaneBroadcastInput(_)
            | Request::ShowOptions(_)
            | Request::ListSessions(_)
            | Request::ListPanes(_)
            | Request::SetBuffer(_)
            | Request::ShowBuffer(_)
            | Request::CapturePane(_)
            | Request::CapturePaneRef(_)
            | Request::CapturePaneTargetAction(_)
            | Request::PaneSnapshot(_)
            | Request::SubscribePaneOutput(_)
            | Request::SubscribePaneOutputRef(_)
            | Request::UnsubscribePaneOutput(_)
            | Request::PaneOutputCursor(_)
            | Request::PaneOutputCursorWait(_)
            | Request::WaitLifecycleEvent(_)
            | Request::SdkWaitForOutput(_)
            | Request::SdkWaitForOutputRef(_)
            | Request::CancelSdkWait(_)
            | Request::ClearHistory(_)
            | Request::DisplayMessage(_)
            | Request::DisplayMessageExt(_)
            | Request::ResolveTarget(_)
            | Request::DetachClient(_)
            | Request::DetachClientExt(_)
            | Request::RunShell(_)
            | Request::IfShell(_)
            | Request::WaitFor(_)
            | Request::PaneInput(_)
            | Request::PaneSnapshotRef(_)
    ) && !request.is_reserved()
}

fn supported_capabilities() -> Vec<&'static str> {
    SUPPORTED_CAPABILITIES.to_vec()
}

#[cfg(all(test, windows))]
mod windows_deferred_wait_tests {
    use berth_term_proto::request::{
        KillPaneRequest, NewWindowRequest, Request, RespawnPaneRequest, SplitWindowExtRequest,
        SplitWindowTargetActionRequest,
    };
    use berth_term_proto::{
        PaneTarget, ProcessCommand, SessionName, SplitDirection, SplitWindowTarget,
    };

    use super::request_waits_for_windows_deferred_panes;

    fn session_name(value: &str) -> SessionName {
        SessionName::new(value).expect("valid session name")
    }

    fn new_window(detached: bool) -> Request {
        Request::NewWindow(Box::new(NewWindowRequest {
            target: session_name("bench"),
            name: None,
            detached,
            environment: None,
            command: None,
            start_directory: None,
            target_window_index: None,
            insert_at_target: false,
            process_command: None,
        }))
    }

    fn split_window_target_action(detached: bool) -> Request {
        Request::SplitWindowTargetAction(Box::new(SplitWindowTargetActionRequest {
            target: Some("bench".to_owned()),
            direction: SplitDirection::Horizontal,
            before: false,
            environment: None,
            command: None,
            process_command: None,
            start_directory: None,
            keep_alive_on_exit: None,
            detached,
            size: None,
            preserve_zoom: false,
            full_size: false,
            stdin_payload: None,
        }))
    }

    fn split_window_ext(detached: bool) -> Request {
        Request::SplitWindowExt(Box::new(SplitWindowExtRequest {
            target: SplitWindowTarget::Pane(PaneTarget::with_window(session_name("bench"), 0, 0)),
            direction: SplitDirection::Horizontal,
            before: false,
            environment: None,
            command: None,
            process_command: None,
            start_directory: None,
            keep_alive_on_exit: None,
            detached,
            size: None,
            preserve_zoom: false,
            full_size: false,
            stdin_payload: None,
        }))
    }

    fn kill_pane() -> Request {
        Request::KillPane(KillPaneRequest {
            target: PaneTarget::with_window(session_name("bench"), 0, 0),
            kill_all_except: false,
        })
    }

    fn respawn_pane() -> Request {
        Request::RespawnPane(Box::new(RespawnPaneRequest {
            target: PaneTarget::with_window(session_name("bench"), 0, 0),
            kill: true,
            start_directory: None,
            environment: None,
            command: None,
            process_command: Some(ProcessCommand::Shell("exit 0".to_owned())),
        }))
    }

    #[test]
    fn detached_new_window_does_not_wait_for_windows_deferred_panes() {
        assert!(!request_waits_for_windows_deferred_panes(&new_window(true)));
    }

    #[test]
    fn final_pane_lifecycle_mutations_do_not_wait_for_deferred_initial_spawn() {
        assert!(!request_waits_for_windows_deferred_panes(&kill_pane()));
        assert!(!request_waits_for_windows_deferred_panes(&respawn_pane()));
    }

    #[test]
    fn split_window_mutations_wait_for_windows_deferred_panes_even_when_detached() {
        assert!(request_waits_for_windows_deferred_panes(&split_window_ext(
            true
        )));
        assert!(request_waits_for_windows_deferred_panes(
            &split_window_target_action(true)
        ));
    }

    #[test]
    fn attached_window_mutations_wait_for_windows_deferred_panes() {
        assert!(request_waits_for_windows_deferred_panes(&new_window(false)));
        assert!(request_waits_for_windows_deferred_panes(&split_window_ext(
            false
        )));
        assert!(request_waits_for_windows_deferred_panes(
            &split_window_target_action(false)
        ));
    }
}
