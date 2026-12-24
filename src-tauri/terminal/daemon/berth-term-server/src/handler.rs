use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex as StdMutex;
use std::sync::{Arc, Weak};

use berth_term_engine::events::{PaneSnapshotCoalescerRegistry, SubscriptionLimits};
use berth_term_ipc::PeerIdentity;
use berth_term_proto::{TerminalError, TerminalSize, WindowTarget, DAEMON_INSTANCE_TOKEN_HEX_LEN};
use tokio::sync::{broadcast, watch, Mutex};

use crate::daemon::ShutdownHandle;
#[path = "handler_alerts.rs"]
mod alert_support;
#[path = "handler_attach.rs"]
pub(crate) mod attach_support;
#[path = "handler_buffer.rs"]
mod buffer_support;
#[path = "handler_client_environment.rs"]
mod client_environment_support;
#[path = "handler_client_runtime.rs"]
mod client_runtime_support;
#[path = "handler_client.rs"]
mod client_support;
#[path = "handler_config.rs"]
mod config_support;
#[path = "handler_copy_mode.rs"]
mod copy_mode_support;
#[path = "handler_daemon.rs"]
mod daemon_support;
#[path = "handler_dispatch.rs"]
mod dispatch_support;
#[path = "handler_exited_outputs.rs"]
mod exited_output_support;
#[path = "handler_lifecycle.rs"]
mod lifecycle_support;
#[path = "handler_mode_tree.rs"]
mod mode_tree_support;
#[path = "handler_options.rs"]
mod option_support;
#[path = "handler_overlay.rs"]
mod overlay_support;
#[path = "handler_pane.rs"]
mod pane_support;
#[path = "handler_prompt.rs"]
mod prompt_support;
#[path = "handler_scripting.rs"]
mod scripting_support;
#[path = "handler_server_access.rs"]
mod server_access_support;
#[path = "handler_session/leases.rs"]
mod session_lease_support;
#[path = "handler_session.rs"]
mod session_support;
#[path = "handler_shutdown.rs"]
mod shutdown_support;
#[path = "handler_subscriptions.rs"]
mod subscription_support;
#[path = "handler_target_actions.rs"]
mod target_action_support;
#[path = "handler_targets.rs"]
mod target_support;
#[path = "handler_waits.rs"]
mod wait_support;
#[path = "handler_window.rs"]
mod window_support;
use crate::pane_terminals::HandlerState;
use crate::server_access::{current_owner_uid, AccessMode, ServerAccessStore};
use crate::wait_for::WaitForStore;
use attach_support::ActiveAttachState;
pub(in crate::handler) use client_environment_support::{
    client_spawn_environment, initial_session_spawn_environment,
};
pub(in crate::handler) use client_runtime_support::{
    attached_client_matches_target, client_environment_snapshot, command_output_from_lines,
    effective_client_terminal_context, format_client_uid, format_client_user,
    normalize_target_client, parse_client_flags, parse_session_sort_order,
    session_selection_prefers_live_process, update_environment_from_client, ListClientSnapshot,
    SessionSortOrder, without_session,
};
use client_runtime_support::{
    current_process_environment_display_snapshot, current_process_environment_snapshot,
    seed_global_display_environment, seed_global_environment,
};
use exited_output_support::RetainedExitedPaneOutputs;
#[cfg(test)]
pub(in crate::handler) use lifecycle_support::after_hook_format_values;
pub(in crate::handler) use lifecycle_support::prepare_lifecycle_event;
pub(crate) use lifecycle_support::QueuedLifecycleEvent;
use option_support::option_value_u32;
use pane_support::PaneSnapshotRevisionRegistry;
use session_lease_support::SessionLeaseStore;
use subscription_support::OutputSubscriptionState;
pub(in crate::handler) use target_support::{
    active_session_target, active_window_target, fallback_current_target,
    resolve_existing_session_target, resolve_session_lookup, target_for_request_response,
    target_to_scope, with_visible_pane_bases, SessionLookup,
};
use wait_support::SdkWaitState;

/// Default detached session size used when `new-session` omits `-x` and `-y`.
///
/// Berth terminal currently chooses the conventional 80x24 baseline until client-side
/// terminal discovery is wired in later steps.
pub const DEFAULT_SESSION_SIZE: TerminalSize = TerminalSize { cols: 80, rows: 24 };
const HOOK_EVENT_BUFFER: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::handler) enum PendingShutdownReason {
    ExitEmpty,
    KillServer,
}

#[derive(Debug, Default)]
pub(in crate::handler) struct DetachedRequesterAccess {
    write_scopes: usize,
    read_only_scopes: usize,
}

impl DetachedRequesterAccess {
    pub(in crate::handler) fn can_write(&self) -> bool {
        self.write_scopes > 0
    }

    pub(in crate::handler) fn is_empty(&self) -> bool {
        self.write_scopes == 0 && self.read_only_scopes == 0
    }
}

#[derive(Debug)]
pub(crate) struct RequestHandler {
    state: Arc<Mutex<HandlerState>>,
    active_attach: Arc<Mutex<ActiveAttachState>>,
    silence_timers: Arc<StdMutex<HashMap<WindowTarget, alert_support::SilenceTimerState>>>,
    pane_alert_coalescer: Arc<StdMutex<alert_support::PaneAlertCoalescer>>,
    prompt_history: Arc<Mutex<prompt_support::PromptHistoryStore>>,
    wait_for: Arc<StdMutex<WaitForStore>>,
    hook_events: broadcast::Sender<QueuedLifecycleEvent>,
    /// 单调递增的生命周期版本号：session/window/pane 创建、关闭、退出或状态变化时递增。
    lifecycle_version: Arc<watch::Sender<u64>>,
    startup_config_errors: Arc<Mutex<Vec<TerminalError>>>,
    server_socket_path: Arc<StdMutex<PathBuf>>,
    server_access: Arc<StdMutex<ServerAccessStore>>,
    shutdown_requested: Arc<AtomicBool>,
    shutdown_reason: Arc<StdMutex<Option<PendingShutdownReason>>>,
    shutdown_retry_scheduled: Arc<AtomicBool>,
    active_detached_connections: Arc<StdMutex<HashSet<u64>>>,
    active_detached_requester_access: Arc<StdMutex<HashMap<u32, DetachedRequesterAccess>>>,
    active_detached_requests: Arc<AtomicUsize>,
    shutdown_handle: Arc<StdMutex<Option<ShutdownHandle>>>,
    next_connection_id: Arc<AtomicU64>,
    subscriptions: Arc<StdMutex<OutputSubscriptionState>>,
    retained_exited_outputs: Arc<StdMutex<RetainedExitedPaneOutputs>>,
    sdk_waits: Arc<StdMutex<SdkWaitState>>,
    session_leases: Arc<StdMutex<SessionLeaseStore>>,
    session_lease_janitor_started: Arc<AtomicBool>,
    pane_snapshot_coalescers: Arc<StdMutex<PaneSnapshotCoalescerRegistry>>,
    pane_snapshot_revisions: Arc<StdMutex<PaneSnapshotRevisionRegistry>>,
    /// Daemon instance identity (epoch) generated at startup.
    ///
    /// Advertised through the capability handshake so clients can tell a
    /// restarted daemon apart from the previous one even when the endpoint
    /// path, session name, pane id and pane generation are all reused.
    daemon_instance: Arc<str>,
    task_runtime: Option<tokio::runtime::Handle>,
    #[cfg(test)]
    cleanup_on_drop: bool,
    #[cfg(test)]
    paste_buffer_delete_pause: Arc<StdMutex<Option<Arc<PasteBufferDeletePause>>>>,
}

impl Clone for RequestHandler {
    fn clone(&self) -> Self {
        Self {
            state: self.state.clone(),
            active_attach: self.active_attach.clone(),
            silence_timers: self.silence_timers.clone(),
            pane_alert_coalescer: self.pane_alert_coalescer.clone(),
            prompt_history: self.prompt_history.clone(),
            wait_for: self.wait_for.clone(),
            hook_events: self.hook_events.clone(),
            lifecycle_version: self.lifecycle_version.clone(),
            startup_config_errors: self.startup_config_errors.clone(),
            server_socket_path: self.server_socket_path.clone(),
            server_access: self.server_access.clone(),
            shutdown_requested: self.shutdown_requested.clone(),
            shutdown_reason: self.shutdown_reason.clone(),
            shutdown_retry_scheduled: self.shutdown_retry_scheduled.clone(),
            active_detached_connections: self.active_detached_connections.clone(),
            active_detached_requester_access: self.active_detached_requester_access.clone(),
            active_detached_requests: self.active_detached_requests.clone(),
            shutdown_handle: self.shutdown_handle.clone(),
            next_connection_id: self.next_connection_id.clone(),
            subscriptions: self.subscriptions.clone(),
            retained_exited_outputs: self.retained_exited_outputs.clone(),
            sdk_waits: self.sdk_waits.clone(),
            session_leases: self.session_leases.clone(),
            session_lease_janitor_started: self.session_lease_janitor_started.clone(),
            pane_snapshot_coalescers: self.pane_snapshot_coalescers.clone(),
            pane_snapshot_revisions: self.pane_snapshot_revisions.clone(),
            daemon_instance: Arc::clone(&self.daemon_instance),
            task_runtime: self.task_runtime.clone(),
            #[cfg(test)]
            cleanup_on_drop: false,
            #[cfg(test)]
            paste_buffer_delete_pause: self.paste_buffer_delete_pause.clone(),
        }
    }
}

#[derive(Clone)]
pub(crate) struct WeakRequestHandler {
    state: Weak<Mutex<HandlerState>>,
    active_attach: Weak<Mutex<ActiveAttachState>>,
    silence_timers: Weak<StdMutex<HashMap<WindowTarget, alert_support::SilenceTimerState>>>,
    pane_alert_coalescer: Weak<StdMutex<alert_support::PaneAlertCoalescer>>,
    prompt_history: Weak<Mutex<prompt_support::PromptHistoryStore>>,
    wait_for: Weak<StdMutex<WaitForStore>>,
    hook_events: broadcast::Sender<QueuedLifecycleEvent>,
    lifecycle_version: Weak<watch::Sender<u64>>,
    startup_config_errors: Weak<Mutex<Vec<TerminalError>>>,
    server_socket_path: Weak<StdMutex<PathBuf>>,
    server_access: Weak<StdMutex<ServerAccessStore>>,
    shutdown_requested: Weak<AtomicBool>,
    shutdown_reason: Weak<StdMutex<Option<PendingShutdownReason>>>,
    shutdown_retry_scheduled: Weak<AtomicBool>,
    active_detached_connections: Weak<StdMutex<HashSet<u64>>>,
    active_detached_requester_access: Weak<StdMutex<HashMap<u32, DetachedRequesterAccess>>>,
    active_detached_requests: Weak<AtomicUsize>,
    shutdown_handle: Weak<StdMutex<Option<ShutdownHandle>>>,
    next_connection_id: Weak<AtomicU64>,
    subscriptions: Weak<StdMutex<OutputSubscriptionState>>,
    retained_exited_outputs: Weak<StdMutex<RetainedExitedPaneOutputs>>,
    sdk_waits: Weak<StdMutex<SdkWaitState>>,
    session_leases: Weak<StdMutex<SessionLeaseStore>>,
    session_lease_janitor_started: Weak<AtomicBool>,
    pane_snapshot_coalescers: Weak<StdMutex<PaneSnapshotCoalescerRegistry>>,
    pane_snapshot_revisions: Weak<StdMutex<PaneSnapshotRevisionRegistry>>,
    /// Daemon instance identity, kept so `upgrade()` reproduces the same epoch.
    daemon_instance: Arc<str>,
    task_runtime: Option<tokio::runtime::Handle>,
    #[cfg(test)]
    paste_buffer_delete_pause: Weak<StdMutex<Option<Arc<PasteBufferDeletePause>>>>,
}

impl WeakRequestHandler {
    pub(crate) fn upgrade(&self) -> Option<RequestHandler> {
        Some(RequestHandler {
            state: self.state.upgrade()?,
            active_attach: self.active_attach.upgrade()?,
            silence_timers: self.silence_timers.upgrade()?,
            pane_alert_coalescer: self.pane_alert_coalescer.upgrade()?,
            prompt_history: self.prompt_history.upgrade()?,
            wait_for: self.wait_for.upgrade()?,
            hook_events: self.hook_events.clone(),
            lifecycle_version: self.lifecycle_version.upgrade()?,
            startup_config_errors: self.startup_config_errors.upgrade()?,
            server_socket_path: self.server_socket_path.upgrade()?,
            server_access: self.server_access.upgrade()?,
            shutdown_requested: self.shutdown_requested.upgrade()?,
            shutdown_reason: self.shutdown_reason.upgrade()?,
            shutdown_retry_scheduled: self.shutdown_retry_scheduled.upgrade()?,
            active_detached_connections: self.active_detached_connections.upgrade()?,
            active_detached_requester_access: self.active_detached_requester_access.upgrade()?,
            active_detached_requests: self.active_detached_requests.upgrade()?,
            shutdown_handle: self.shutdown_handle.upgrade()?,
            next_connection_id: self.next_connection_id.upgrade()?,
            subscriptions: self.subscriptions.upgrade()?,
            retained_exited_outputs: self.retained_exited_outputs.upgrade()?,
            sdk_waits: self.sdk_waits.upgrade()?,
            session_leases: self.session_leases.upgrade()?,
            session_lease_janitor_started: self.session_lease_janitor_started.upgrade()?,
            pane_snapshot_coalescers: self.pane_snapshot_coalescers.upgrade()?,
            pane_snapshot_revisions: self.pane_snapshot_revisions.upgrade()?,
            daemon_instance: Arc::clone(&self.daemon_instance),
            task_runtime: self.task_runtime.clone(),
            #[cfg(test)]
            cleanup_on_drop: false,
            #[cfg(test)]
            paste_buffer_delete_pause: self.paste_buffer_delete_pause.upgrade()?,
        })
    }
}

#[cfg(test)]
#[derive(Debug, Default)]
struct PasteBufferDeletePause {
    reached: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

impl Default for RequestHandler {
    fn default() -> Self {
        Self::with_owner_uid(current_owner_uid())
    }
}

#[cfg(test)]
impl Drop for RequestHandler {
    fn drop(&mut self) {
        if !self.cleanup_on_drop {
            return;
        }
        if let Ok(mut state) = self.state.try_lock() {
            state.shutdown_terminals_for_test();
        }
    }
}

/// Hash domain separator keeping the two token halves independent.
const DAEMON_INSTANCE_HASH_DOMAIN: u64 = 0x9E37_79B9_7F4A_7C15;

/// Generates the daemon instance identity advertised in the capability handshake.
///
/// 128 bits are drawn from the std entropy source behind `RandomState` (the same
/// dependency-free source the SDK uses for its process seed), so the daemon needs
/// no new crate, feature gate or platform branch. The value lives only in this
/// process: a restarted daemon always advertises a different identity.
fn generate_daemon_instance() -> Arc<str> {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let mut token = String::with_capacity(DAEMON_INSTANCE_TOKEN_HEX_LEN);
    for half in 0..2u64 {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u64(DAEMON_INSTANCE_HASH_DOMAIN ^ half);
        token.push_str(&format!("{:016x}", hasher.finish()));
    }
    Arc::from(token)
}

impl RequestHandler {
    #[cfg(test)]
    pub(crate) fn new() -> Self {
        Self::with_owner_uid_and_environment(
            current_owner_uid(),
            None,
            SubscriptionLimits::default(),
        )
    }

    pub(crate) fn with_owner_uid(owner_uid: u32) -> Self {
        Self::with_owner_uid_and_environment_and_display(
            owner_uid,
            Some(current_process_environment_snapshot()),
            Some(current_process_environment_display_snapshot()),
            SubscriptionLimits::default(),
        )
    }

    pub(crate) fn with_owner_uid_and_subscription_limits(
        owner_uid: u32,
        subscription_limits: SubscriptionLimits,
    ) -> Self {
        Self::with_owner_uid_and_environment_and_display(
            owner_uid,
            Some(current_process_environment_snapshot()),
            Some(current_process_environment_display_snapshot()),
            subscription_limits,
        )
    }

    #[cfg(test)]
    fn with_owner_uid_and_environment(
        owner_uid: u32,
        environment: Option<HashMap<String, String>>,
        subscription_limits: SubscriptionLimits,
    ) -> Self {
        Self::with_owner_uid_and_environment_and_display(
            owner_uid,
            environment,
            None,
            subscription_limits,
        )
    }

    fn with_owner_uid_and_environment_and_display(
        owner_uid: u32,
        environment: Option<HashMap<String, String>>,
        display_environment: Option<HashMap<String, String>>,
        subscription_limits: SubscriptionLimits,
    ) -> Self {
        let (hook_events, _receiver) = broadcast::channel(HOOK_EVENT_BUFFER);
        let mut state = HandlerState::default();
        let daemon_instance = generate_daemon_instance();
        state.daemon_instance = Arc::clone(&daemon_instance);
        let task_runtime = tokio::runtime::Handle::try_current().ok();
        #[cfg(unix)]
        if let Some(runtime) = crate::pane_reader_runtime::PaneReaderRuntime::current() {
            state.set_pane_reader_runtime(runtime);
        }
        if let Some(environment) = environment {
            seed_global_environment(&mut state, environment);
        }
        if let Some(environment) = display_environment {
            seed_global_display_environment(&mut state, environment);
        }
        Self {
            state: Arc::new(Mutex::new(state)),
            active_attach: Arc::new(Mutex::new(ActiveAttachState::default())),
            silence_timers: Arc::new(StdMutex::new(HashMap::new())),
            pane_alert_coalescer: Arc::new(StdMutex::new(
                alert_support::PaneAlertCoalescer::default(),
            )),
            prompt_history: Arc::new(Mutex::new(prompt_support::PromptHistoryStore::default())),
            wait_for: Arc::new(StdMutex::new(WaitForStore::default())),
            hook_events,
            lifecycle_version: Arc::new(watch::channel(0).0),
            startup_config_errors: Arc::new(Mutex::new(Vec::new())),
            server_socket_path: Arc::new(StdMutex::new(PathBuf::from("/tmp/rmux-test.sock"))),
            server_access: Arc::new(StdMutex::new(ServerAccessStore::new(owner_uid))),
            shutdown_requested: Arc::new(AtomicBool::new(false)),
            shutdown_reason: Arc::new(StdMutex::new(None)),
            shutdown_retry_scheduled: Arc::new(AtomicBool::new(false)),
            active_detached_connections: Arc::new(StdMutex::new(HashSet::new())),
            active_detached_requester_access: Arc::new(StdMutex::new(HashMap::new())),
            active_detached_requests: Arc::new(AtomicUsize::new(0)),
            shutdown_handle: Arc::new(StdMutex::new(None)),
            next_connection_id: Arc::new(AtomicU64::new(1)),
            subscriptions: Arc::new(StdMutex::new(OutputSubscriptionState::new(
                subscription_limits,
            ))),
            retained_exited_outputs: Arc::new(StdMutex::new(RetainedExitedPaneOutputs::default())),
            sdk_waits: Arc::new(StdMutex::new(SdkWaitState::default())),
            session_leases: Arc::new(StdMutex::new(SessionLeaseStore::default())),
            session_lease_janitor_started: Arc::new(AtomicBool::new(false)),
            pane_snapshot_coalescers: Arc::new(StdMutex::new(
                PaneSnapshotCoalescerRegistry::with_default_rate(),
            )),
            pane_snapshot_revisions: Arc::new(StdMutex::new(
                PaneSnapshotRevisionRegistry::default(),
            )),
            daemon_instance,
            task_runtime,
            #[cfg(test)]
            cleanup_on_drop: true,
            #[cfg(test)]
            paste_buffer_delete_pause: Arc::new(StdMutex::new(None)),
        }
    }
    pub(crate) fn downgrade(&self) -> WeakRequestHandler {
        WeakRequestHandler {
            state: Arc::downgrade(&self.state),
            active_attach: Arc::downgrade(&self.active_attach),
            silence_timers: Arc::downgrade(&self.silence_timers),
            pane_alert_coalescer: Arc::downgrade(&self.pane_alert_coalescer),
            prompt_history: Arc::downgrade(&self.prompt_history),
            wait_for: Arc::downgrade(&self.wait_for),
            hook_events: self.hook_events.clone(),
            lifecycle_version: Arc::downgrade(&self.lifecycle_version),
            startup_config_errors: Arc::downgrade(&self.startup_config_errors),
            server_socket_path: Arc::downgrade(&self.server_socket_path),
            server_access: Arc::downgrade(&self.server_access),
            shutdown_requested: Arc::downgrade(&self.shutdown_requested),
            shutdown_reason: Arc::downgrade(&self.shutdown_reason),
            shutdown_retry_scheduled: Arc::downgrade(&self.shutdown_retry_scheduled),
            active_detached_connections: Arc::downgrade(&self.active_detached_connections),
            active_detached_requester_access: Arc::downgrade(
                &self.active_detached_requester_access,
            ),
            active_detached_requests: Arc::downgrade(&self.active_detached_requests),
            shutdown_handle: Arc::downgrade(&self.shutdown_handle),
            next_connection_id: Arc::downgrade(&self.next_connection_id),
            subscriptions: Arc::downgrade(&self.subscriptions),
            retained_exited_outputs: Arc::downgrade(&self.retained_exited_outputs),
            sdk_waits: Arc::downgrade(&self.sdk_waits),
            session_leases: Arc::downgrade(&self.session_leases),
            session_lease_janitor_started: Arc::downgrade(&self.session_lease_janitor_started),
            pane_snapshot_coalescers: Arc::downgrade(&self.pane_snapshot_coalescers),
            pane_snapshot_revisions: Arc::downgrade(&self.pane_snapshot_revisions),
            daemon_instance: Arc::clone(&self.daemon_instance),
            task_runtime: self.task_runtime.clone(),
            #[cfg(test)]
            paste_buffer_delete_pause: Arc::downgrade(&self.paste_buffer_delete_pause),
        }
    }

    pub(crate) fn allocate_connection_id(&self) -> u64 {
        self.next_connection_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Returns the daemon instance identity advertised in the capability handshake.
    pub(crate) fn daemon_instance(&self) -> &str {
        &self.daemon_instance
    }

    pub(crate) fn server_task_runtime(&self) -> Option<tokio::runtime::Handle> {
        self.task_runtime.clone()
    }

    pub(crate) fn set_socket_path(&self, socket_path: impl AsRef<Path>) {
        *self
            .server_socket_path
            .lock()
            .expect("server socket path mutex must not be poisoned") =
            socket_path.as_ref().to_path_buf();
    }

    pub(crate) fn socket_path(&self) -> PathBuf {
        self.server_socket_path
            .lock()
            .expect("server socket path mutex must not be poisoned")
            .clone()
    }

    pub(crate) async fn continue_stopped_panes(&self) {
        #[cfg(unix)]
        {
            self.state.lock().await.continue_stopped_panes();
        }
    }

    pub(crate) fn install_shutdown_handle(&self, shutdown_handle: ShutdownHandle) {
        *self
            .shutdown_handle
            .lock()
            .expect("shutdown handle mutex must not be poisoned") = Some(shutdown_handle);
    }

    pub(crate) fn access_mode_for_peer(&self, peer: &PeerIdentity) -> Option<AccessMode> {
        self.server_access
            .lock()
            .ok()
            .and_then(|server_access| server_access.mode_for_identity(&peer.user))
    }

    #[cfg(test)]
    fn install_paste_buffer_delete_pause(&self) -> Arc<PasteBufferDeletePause> {
        let pause = Arc::new(PasteBufferDeletePause::default());
        *self
            .paste_buffer_delete_pause
            .lock()
            .expect("paste-buffer delete pause") = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn pause_before_paste_buffer_delete(&self) {
        let pause = self
            .paste_buffer_delete_pause
            .lock()
            .expect("paste-buffer delete pause")
            .take();
        if let Some(pause) = pause {
            pause.reached.notify_one();
            pause.release.notified().await;
        }
    }

    #[cfg(not(test))]
    async fn pause_before_paste_buffer_delete(&self) {}
}

#[cfg(test)]
#[path = "handler_send_keys_tests/input_capture.rs"]
mod input_capture;

#[cfg(test)]
#[path = "handler_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "handler_attach_tests.rs"]
mod attach_tests;

#[cfg(test)]
#[path = "handler_window_tests.rs"]
mod window_tests;

#[cfg(test)]
#[path = "handler_set_mutation_tests.rs"]
mod set_mutation_tests;

#[cfg(test)]
#[path = "handler_environment_hook_tests.rs"]
mod environment_hook_tests;

#[cfg(test)]
#[path = "handler_zoom_tests.rs"]
mod zoom_tests;

#[cfg(test)]
#[path = "handler_layout_tests.rs"]
mod layout_tests;

#[cfg(test)]
#[path = "handler_show_tests.rs"]
mod show_tests;

#[cfg(test)]
#[path = "handler_buffer_tests.rs"]
mod buffer_tests;

#[cfg(test)]
#[path = "handler_capture_tests.rs"]
mod capture_tests;

#[cfg(test)]
#[path = "handler_display_message_tests.rs"]
mod display_message_tests;

#[cfg(test)]
#[path = "handler_alert_tests.rs"]
mod alert_tests;

#[cfg(test)]
#[path = "handler_scripting_tests.rs"]
mod scripting_tests;

#[cfg(test)]
#[path = "handler_prompt_tests.rs"]
mod prompt_tests;

#[cfg(test)]
#[path = "handler_pane_command_tests.rs"]
mod pane_command_tests;

#[cfg(test)]
#[path = "handler_pane_exit_format_tests.rs"]
mod pane_exit_format_tests;
