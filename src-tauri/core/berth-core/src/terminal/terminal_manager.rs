//! Berth's terminal manager.
//!
//! This module is the only Berth terminal runtime authority.  It keeps the
//! existing Berth terminal wire contract at the edges, while session/window/
//! pane state and PTY ownership live in the bundled `berth-termd` process.
//! The manager deliberately keeps only an in-process index of live handles;
//! it never persists runtime state and never marks a daemon epoch as lost.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use berth_project_core::instance::DataInstance;
use berth_term_sdk::berth::{default_endpoint_path, WindowRef};
use chrono::Utc;
use sea_orm::DatabaseConnection;

use super::binding::pane_for_binding;
use super::lifecycle::{
    clear_runtime_index_inner, insert_record, invalidate_inventory_cache, sync_runtime_index,
    update_record_sequence, InventoryCache, LiveTerminal, ResolvedTerminal, TerminalRecord,
    TerminalSessionManagerInner,
};
use super::model::{
    CreateTerminalRequest, TerminalDescriptor, TerminalLimits, TerminalOperationError,
    TerminalOwnership,
};
use super::remote::{create_remote_terminal, folder_session_name, scan_live_terminals_remote};
use super::runtime::{resolve_cli_command, resolve_terminald_binary};
use super::snapshot::snapshot_for_pane;
use super::validation::{
    clamp_grid, normalize_terminal_id, resolve_direct_executable, validate_cwd,
    validate_direct_command, validate_shell, TerminalLaunchEnvironment,
};
use crate::event_bridge::EventEmitter;
use crate::terminal::error::{TerminalError, TerminalErrorCode};
use crate::terminal::protocol::{TerminalSnapshot, TerminalStatus};

/// 默认 termd 端点；它的路径同时是 `backend_instance_id`（见 `with_endpoint`）。
/// 设备概览据此给出与对方 GUI `terminal_list_sessions` 相同的值，两处必须同源。
///
/// 解析不出来时仍留在 `BERTH_TMPDIR` 指定的目录里（连接会失败并报错），不退到各实例共用的临时目录。
pub(super) fn default_endpoint() -> PathBuf {
    default_endpoint_path().unwrap_or_else(|error| {
        tracing::error!("[terminal] 终端服务地址不可用：{error}");
        std::env::var_os("BERTH_TMPDIR")
            .filter(|value| !value.is_empty())
            .map_or_else(std::env::temp_dir, PathBuf::from)
            .join("berth-termd-default.sock")
    })
}

/// Shared Berth terminal manager backed by the bundled Berth terminal daemon.
#[derive(Clone)]
pub struct TerminalSessionManager {
    pub(super) inner: Arc<TerminalSessionManagerInner>,
}

/// Short alias used by Tauri state and command modules.
pub type TerminalManager = TerminalSessionManager;

impl TerminalSessionManager {
    /// Creates a Berth-backed manager using the Berth-owned default endpoint.
    #[must_use]
    pub fn new() -> Self {
        Self::with_limits(TerminalLimits::default())
    }

    /// Creates a Berth-backed manager with adapter limits.
    #[must_use]
    pub fn with_limits(limits: TerminalLimits) -> Self {
        Self::with_endpoint(limits, default_endpoint())
    }

    #[cfg(all(test, unix))]
    pub fn with_test_endpoint(endpoint: PathBuf) -> Self {
        Self::with_endpoint(TerminalLimits::default(), endpoint)
    }

    fn with_endpoint(limits: TerminalLimits, endpoint: PathBuf) -> Self {
        let daemon_binary = resolve_terminald_binary();
        let backend_instance_id = endpoint.to_string_lossy().into_owned();
        Self {
            inner: Arc::new(TerminalSessionManagerInner {
                backend_instance_id,
                endpoint,
                daemon_binary,
                project_database: OnceLock::new(),
                sessions: Mutex::new(HashMap::new()),
                inventory_cache: Mutex::new(InventoryCache::default()),
                lifecycle_watcher_started: AtomicBool::new(false),
                limits,
            }),
        }
    }

    /// 绑定已打开的宿主项目库；namespace 由共享 DataInstance 规则生成。
    pub fn configure_project_database(
        &self,
        instance: &DataInstance,
        conn: DatabaseConnection,
        gui_endpoint: Result<PathBuf, String>,
    ) -> Result<(), TerminalError> {
        let namespace = instance
            .namespace_key()
            .map_err(|state| TerminalError::SpawnFailed(state.message()))?;
        // control listener 仍尽力启动；配置错误只拒绝后续终端创建，不升级为 GUI 启动失败。
        let environment = gui_endpoint.and_then(|gui_endpoint| {
            // 默认 endpoint 已由 IPC 解析为 <tmpdir>/berth-<uid>/default，取其实际根。
            #[cfg(unix)]
            let terminal_tmpdir = self
                .inner
                .endpoint
                .parent()
                .and_then(std::path::Path::parent)
                .ok_or_else(|| "terminal endpoint has no socket root".to_owned())?
                .to_path_buf();
            #[cfg(not(unix))]
            let terminal_tmpdir = std::env::var_os("BERTH_TMPDIR")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir);
            let home = crate::git::credential::absolutize(&crate::platform::paths::berth_home_dir());
            TerminalLaunchEnvironment::from_resolved_paths(
                instance.data_dir(),
                instance.db_file_name(),
                &gui_endpoint,
                &terminal_tmpdir,
                &home,
                resolve_cli_command().as_deref(),
                std::env::var("PATH").ok(),
            )
            .map_err(|error| error.to_string())
        });
        self.inner
            .project_database
            .set((namespace, conn, environment))
            .map_err(|_| {
                TerminalError::SpawnFailed("project database is already configured".into())
            })
    }

    /// Returns another handle to the same live manager index.
    #[must_use]
    pub fn clone_ref(&self) -> Self {
        Self {
            inner: self.inner.clone(),
        }
    }

    /// Returns the Berth daemon endpoint identity.
    #[must_use]
    pub fn backend_instance_id(&self) -> &str {
        &self.inner.backend_instance_id
    }

    /// 以 pane 同款身份运行 berth-cli：termd 端点 + 启动环境（实例库、GUI 端点、PATH）。
    /// 宿主还没配置项目库或环境投影失败时为 `None`。
    #[must_use]
    pub fn cli_launch(&self) -> Option<(PathBuf, HashMap<String, String>)> {
        let (_, _, environment) = self.inner.project_database.get()?;
        let environment = environment.as_ref().ok()?.merge(None).ok()?;
        Some((self.inner.endpoint.clone(), environment))
    }

    /// Creates a terminal window and lazily ensures its project session.
    pub async fn create(
        &self,
        request: CreateTerminalRequest,
    ) -> Result<TerminalDescriptor, TerminalError> {
        self.create_internal(request, EventEmitter::Noop).await
    }

    /// Creates a terminal window and emits lifecycle notifications through the
    /// supplied Berth event emitter.
    pub async fn create_with_emitter(
        &self,
        request: CreateTerminalRequest,
        emitter: EventEmitter,
    ) -> Result<TerminalDescriptor, TerminalError> {
        self.create_internal(request, emitter).await
    }

    async fn create_internal(
        &self,
        request: CreateTerminalRequest,
        emitter: EventEmitter,
    ) -> Result<TerminalDescriptor, TerminalError> {
        let cwd = validate_cwd(&request.cwd)?;
        let shell = validate_shell(request.shell.as_deref())?;
        let terminal_id = normalize_terminal_id(request.terminal_id)?;
        let (rows, cols) = clamp_grid(request.rows, request.cols);
        let (executable, extra_env) =
            resolve_direct_executable(request.executable, request.extra_env);
        validate_direct_command(executable.as_deref(), &request.args)?;
        if let Some((_, _, Err(message))) = self.inner.project_database.get() {
            return Err(TerminalError::SpawnFailed(message.clone()));
        }

        let command: Vec<String> = executable
            .iter()
            .cloned()
            .chain(request.args.iter().cloned())
            .collect();
        let session_id = berth_tool_core::paths::launch_session_id(&command);
        let agent_id = berth_tool_core::paths::launch_tool_id(&command);
        match self.scan_live_entries().await {
            Ok(live) => {
                // 同项目、同工具、同一明确会话正在运行：返回原终端，前端沿原路径打开 tab。
                if let Some(session_id) = session_id {
                    if let Some(entry) = live.iter().find(|entry| {
                        if entry.descriptor.status != TerminalStatus::Running
                            || entry.descriptor.folder_id != request.folder_id
                            || entry.descriptor.initial_cwd != cwd
                            || entry.descriptor.agent_id != agent_id
                        {
                            return false;
                        }
                        entry.session_id.as_deref() == Some(session_id.as_str())
                    }) {
                        return Ok(entry.descriptor.clone());
                    }
                }
                if live
                    .iter()
                    .any(|entry| entry.descriptor.terminal_id == terminal_id)
                {
                    return Err(TerminalError::SpawnFailed(format!(
                        "terminal id '{terminal_id}' already exists"
                    )));
                }
            }
            Err(TerminalError::RuntimeUnavailable(_)) => {}
            Err(error) => return Err(error),
        }

        let inner = self.inner.clone();
        let terminal = self.connect_terminal(true, None).await?;
        let target_and_descriptor = async {
            let project_session = match request.folder_id {
                Some(folder_id) => Some(folder_session_name(&inner, folder_id).await?),
                None => None,
            };
            create_remote_terminal(
                &terminal,
                terminal_id.clone(),
                project_session,
                cwd,
                shell,
                request.initial_command,
                executable,
                request.args,
                extra_env,
                inner
                    .project_database
                    .get()
                    .and_then(|(_, _, environment)| environment.as_ref().ok()),
                rows,
                cols,
                request.keep_on_failed_exit,
            )
            .await
        }
        .await
        .map_err(create_error_from_sdk)?;

        let (target, descriptor, binding) = target_and_descriptor;
        let sequence = descriptor.sequence;
        let descriptor = TerminalDescriptor {
            terminal_id: terminal_id.clone(),
            backend_instance_id: inner.backend_instance_id.clone(),
            folder_id: request.folder_id,
            ownership: if request.folder_id.is_some() {
                TerminalOwnership::Project
            } else {
                TerminalOwnership::Independent
            },
            title: descriptor.title,
            initial_cwd: descriptor.initial_cwd,
            shell: descriptor.shell,
            status: descriptor.status,
            process_id: descriptor.process_id,
            created_at: Utc::now(),
            exited_at: descriptor.exited_at,
            agent_id: descriptor.agent_id,
            agent_signal: descriptor.agent_signal,
            foreground_command: descriptor.foreground_command,
            launch_inputs: descriptor.launch_inputs,
            session_id: descriptor.reported_session,
            cwd: descriptor.cwd,
            tail: None,
            target_ref: super::model::encode_target_ref(&binding),
        };
        let record = TerminalRecord {
            descriptor: descriptor.clone(),
            target: target.clone(),
            binding,
            sequence,
            owner_window_label: request.client_id,
            input_sequences: HashMap::new(),
            subscribers: HashMap::new(),
            temp_files: request.temp_files,
            emitter,
        };
        if let Err(error) = insert_record(&inner, terminal_id.clone(), record) {
            let window_target = WindowRef::new(target.session, target.window_index);
            if let Ok(window) = terminal.window(window_target).await {
                let _ = window.close().await;
            }
            return Err(error);
        }
        invalidate_inventory_cache(&inner);
        Ok(descriptor)
    }

    /// 启动后台本机清单监视，前端不轮询，全靠这里通知：终端增删退出由 termd 的 `WaitLifecycleEvent`
    /// 即时唤醒，推 `terminal://inventory-changed`；termd 不通知的变化（当前目录、前台命令、OSC 报的
    /// Agent 状态）每 `INVENTORY_CHECK` 在本机比对一次，变了才推 `agent://changed`。旧 termd 两样都靠比对。
    pub fn start_lifecycle_watcher(&self, emitter: EventEmitter) {
        if self
            .inner
            .lifecycle_watcher_started
            .swap(true, Ordering::AcqRel)
        {
            return;
        }
        let manager = self.clone_ref();
        let fut = async move {
            const RECONNECT_DELAY: std::time::Duration = std::time::Duration::from_secs(3);
            // 上次通知过的清单
            let mut known: Vec<TerminalDescriptor> = Vec::new();
            let announce = |known: &mut Vec<TerminalDescriptor>, next: Vec<TerminalDescriptor>, lifecycle| {
                if let Some(event) = inventory_event(known, &next, lifecycle) {
                    crate::event_bridge::emit_event(&emitter, event, ());
                }
                *known = next;
            };

            loop {
                let terminal = match manager.connect_terminal(false, None).await {
                    Ok(terminal) => terminal,
                    Err(_) => {
                        manager.set_inventory_push_inactive();
                        tokio::time::sleep(RECONNECT_DELAY).await;
                        continue;
                    }
                };
                match terminal.supports_lifecycle_wait().await {
                    Ok(true) => {}
                    Ok(false) => {
                        manager.set_inventory_push_inactive();
                        if let Ok(next) = manager.try_list().await {
                            announce(&mut known, next, false);
                        }
                        tokio::time::sleep(INVENTORY_CHECK).await;
                        continue;
                    }
                    Err(_) => {
                        manager.set_inventory_push_inactive();
                        tokio::time::sleep(RECONNECT_DELAY).await;
                        continue;
                    }
                }

                // 首次建立推送时填充内存清单，让后续 `try_list` 直接读内存。
                if let Ok(next) = manager.refresh_inventory_cache().await {
                    announce(&mut known, next, true);
                }

                let mut version = 0u64;
                loop {
                    match terminal
                        .wait_lifecycle_event(version, INVENTORY_CHECK.as_millis() as u32)
                        .await
                    {
                        Ok((next_version, changed)) => {
                            version = next_version;
                            // 一个终端都没有时没什么可比，等 termd 唤醒
                            if !changed && known.is_empty() {
                                continue;
                            }
                            if let Ok(next) = manager.refresh_inventory_cache().await {
                                announce(&mut known, next, changed);
                            }
                        }
                        Err(_) => {
                            manager.set_inventory_push_inactive();
                            crate::event_bridge::emit_event(&emitter, INVENTORY_CHANGED_EVENT, ());
                            tokio::time::sleep(RECONNECT_DELAY).await;
                            break;
                        }
                    }
                }
            }
        };
        crate::rt::spawn(fut);
    }

    /// 主动失效本机清单内存缓存（例如收到 Agent hook `agent.changed` 时）。
    pub fn invalidate_inventory_cache(&self) {
        invalidate_inventory_cache(&self.inner);
    }

    fn inventory_cache_generation(&self) -> u64 {
        self.inner
            .inventory_cache
            .lock()
            .map(|cache| cache.generation)
            .unwrap_or_default()
    }

    fn set_inventory_push_inactive(&self) {
        if let Ok(mut cache) = self.inner.inventory_cache.lock() {
            cache.push_active = false;
            cache.invalidate();
        }
    }

    async fn refresh_inventory_cache(&self) -> Result<Vec<TerminalDescriptor>, TerminalError> {
        let generation = self.inventory_cache_generation();
        let mut descriptors = self.scan_live_terminals().await?;
        descriptors.sort_by_key(|descriptor| descriptor.created_at);
        if let Ok(mut cache) = self.inner.inventory_cache.lock() {
            cache.push_active = true;
            cache.store(generation, &descriptors);
        }
        Ok(descriptors)
    }

    /// Lists live Berth project windows from the daemon.
    ///
    /// Unlike [`Self::list`], this preserves runtime-unavailable failures so
    /// inventory clients can distinguish a failed probe from an authoritative
    /// successful empty snapshot.
    pub async fn try_list(&self) -> Result<Vec<TerminalDescriptor>, TerminalError> {
        const INVENTORY_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);
        if let Ok(cache) = self.inner.inventory_cache.lock() {
            if cache.push_active {
                if let (Some(descriptors), Some(updated_at)) =
                    (&cache.descriptors, cache.updated_at)
                {
                    if updated_at.elapsed() < INVENTORY_CACHE_TTL {
                        return Ok(descriptors.clone());
                    }
                }
            }
        }
        let generation = self.inventory_cache_generation();
        let mut descriptors = self.scan_live_terminals().await?;
        descriptors.sort_by_key(|descriptor| descriptor.created_at);
        if let Ok(mut cache) = self.inner.inventory_cache.lock() {
            if cache.push_active {
                cache.store(generation, &descriptors);
            }
        }
        Ok(descriptors)
    }

    /// Best-effort list used by internal cleanup/preflight projections where an
    /// unavailable daemon is equivalent to having no actionable terminals.
    pub async fn list(&self) -> Vec<TerminalDescriptor> {
        match self.try_list().await {
            Ok(descriptors) => descriptors,
            Err(error) => {
                tracing::debug!(error = %error, "berth terminal list skipped because daemon is absent");
                Vec::new()
            }
        }
    }

    /// Looks up one live terminal descriptor.
    pub async fn describe(&self, terminal_id: &str) -> Result<TerminalDescriptor, TerminalError> {
        let descriptor = self
            .scan_live_terminals()
            .await
            .map_err(|error| match error {
                TerminalError::RuntimeUnavailable(_) => {
                    TerminalError::NotFound(terminal_id.to_string())
                }
                error => error,
            })?
            .into_iter()
            .find(|descriptor| descriptor.terminal_id == terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.to_string()))?;
        Ok(descriptor)
    }

    /// Captures a sequence-consistent Berth snapshot from Berth terminal's pane.
    pub async fn snapshot(&self, terminal_id: &str) -> Result<TerminalSnapshot, TerminalError> {
        let resolved = self.resolve_terminal(terminal_id).await?;
        let backend = self.inner.backend_instance_id.clone();
        let terminal = self.connect_terminal(false, Some(terminal_id)).await?;
        let snapshot = async {
            let pane = pane_for_binding(&terminal, &resolved).await?;
            snapshot_for_pane(&pane, terminal_id.to_string(), backend, true).await
        }
        .await
        .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        update_record_sequence(&self.inner, snapshot.sequence, &snapshot.terminal_id);
        Ok(snapshot)
    }

    /// 读取终端 pane 末尾最多 `lines` 行纯文本，走与 `berth terminal capture` 相同的 SDK 路径。
    pub async fn capture_tail(
        &self,
        terminal_id: &str,
        lines: u32,
    ) -> Result<String, TerminalError> {
        let resolved = self.resolve_terminal(terminal_id).await?;
        let terminal = self.connect_terminal(false, Some(terminal_id)).await?;
        let captured = async {
            let pane = pane_for_binding(&terminal, &resolved).await?;
            pane.capture_pane().start(-i64::from(lines)).await
        }
        .await
        .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        let text = String::from_utf8_lossy(&captured.stdout);
        // 屏幕底部空白行不算输出。
        let (tail, _) = berth_control_proto::excerpt_tail(
            text.trim_end(),
            lines,
            berth_control_proto::MAX_EXCERPT_BYTES,
        );
        Ok(tail)
    }

    /// 返回终端的实时绑定身份，供测试核对（用到它的测试只在 Unix 跑）。
    #[cfg(all(test, unix))]
    pub(crate) async fn current_binding(
        &self,
        terminal_id: &str,
    ) -> Result<berth_term_sdk::berth::RuntimeBinding, TerminalError> {
        let resolved = self.resolve_terminal(terminal_id).await?;
        let terminal = self.connect_terminal(false, Some(terminal_id)).await?;
        pane_for_binding(&terminal, &resolved)
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        Ok(resolved.binding)
    }

    /// Resolves the captured inner identity of one live terminal.
    ///
    /// The in-process index is the fast path; a terminal the index does not know
    /// yet is resolved from a fresh scan, which also refreshes the index. The
    /// returned binding is only a captured identity: the operation re-checks it
    /// against the daemon it runs on before addressing the pane.
    ///
    /// daemon 不可达时原样返回 `RuntimeUnavailable`，不当成「终端不存在」：
    /// 调用方（GUI 标签、CLI）据此区分「终端服务没起来」与「终端确实没了」。
    pub(super) async fn resolve_terminal(
        &self,
        terminal_id: &str,
    ) -> Result<ResolvedTerminal, TerminalError> {
        if let Some(resolved) = self
            .inner
            .sessions
            .lock()
            .expect("terminal index lock")
            .get(terminal_id)
            .map(|record| ResolvedTerminal {
                target: record.target.clone(),
                binding: record.binding.clone(),
            })
        {
            return Ok(resolved);
        }

        let live = self
            .scan_live_entries()
            .await?
            .into_iter()
            .find(|entry| entry.descriptor.terminal_id == terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.to_string()))?;
        Ok(ResolvedTerminal {
            target: live.target,
            binding: live.binding,
        })
    }

    pub(crate) async fn scan_live_terminals(&self) -> Result<Vec<TerminalDescriptor>, TerminalError> {
        Ok(self
            .scan_live_entries()
            .await?
            .into_iter()
            .map(|entry| entry.descriptor)
            .collect())
    }

    async fn scan_live_entries(&self) -> Result<Vec<LiveTerminal>, TerminalError> {
        let terminal = match self.connect_terminal(false, None).await {
            Ok(terminal) => terminal,
            Err(error) => {
                self.clear_runtime_index();
                return Err(error);
            }
        };
        let scanned = match scan_live_terminals_remote(&terminal, &self.inner)
            .await
            .map_err(|error| terminal_error_from_sdk(error, None))
        {
            Ok(scanned) => scanned,
            Err(error) => {
                self.clear_runtime_index();
                return Err(error);
            }
        };
        Ok(sync_runtime_index(&self.inner, &scanned))
    }

    fn clear_runtime_index(&self) {
        clear_runtime_index_inner(&self.inner);
    }
}

const INVENTORY_CHANGED_EVENT: &str = "terminal://inventory-changed";
/// termd 不通知的变化多久在本机比对一次。
const INVENTORY_CHECK: std::time::Duration = std::time::Duration::from_secs(10);

/// 清单从 `known` 变成 `next` 该发哪个事件：`lifecycle` 是 termd 说有增删退出；没变为 `None`。
fn inventory_event(
    known: &[TerminalDescriptor],
    next: &[TerminalDescriptor],
    lifecycle: bool,
) -> Option<&'static str> {
    let membership = |list: &[TerminalDescriptor]| -> Vec<_> {
        list.iter().map(|item| (item.terminal_id.clone(), item.status)).collect()
    };
    if lifecycle || membership(known) != membership(next) {
        return Some(INVENTORY_CHANGED_EVENT);
    }
    (known != next).then_some(crate::control::handlers::AGENT_CHANGED_EVENT)
}

impl Default for TerminalSessionManager {
    fn default() -> Self {
        Self::new()
    }
}

pub(super) fn short_id(value: &str) -> String {
    value.chars().take(8).collect()
}

pub(super) fn operation_error_for_terminal(error: TerminalError) -> TerminalOperationError {
    match error {
        TerminalError::NotFound(_) => TerminalErrorCode::TerminalNotFound.into(),
        TerminalError::Exited(_) => TerminalErrorCode::TerminalExited.into(),
        TerminalError::InputBackpressure => TerminalErrorCode::InputBackpressure.into(),
        TerminalError::InstanceExpired(_) => TerminalErrorCode::TerminalInstanceExpired.into(),
        other => TerminalOperationError::Runtime(other),
    }
}

/// 创建路径的错误映射：pane 建好后读详情时绑定已失效（pane 没了或进程换代），
/// 是进程一启动就退出，不是 daemon 实例过期。
fn create_error_from_sdk(error: berth_term_sdk::berth::TerminalError) -> TerminalError {
    use berth_term_sdk::berth::{PaneBindingFailure, ProtocolError};
    match error {
        berth_term_sdk::berth::TerminalError::Protocol {
            source:
                ProtocolError::PaneBindingInvalid {
                    reason: PaneBindingFailure::StalePane | PaneBindingFailure::StaleGeneration,
                },
            ..
        } => TerminalError::Exited("terminal process exited right after start".to_string()),
        error => terminal_error_from_sdk(error, None),
    }
}

pub(super) fn terminal_error_from_sdk(
    error: berth_term_sdk::berth::TerminalError,
    terminal_id: Option<&str>,
) -> TerminalError {
    match error {
        berth_term_sdk::berth::TerminalError::Transport { .. } => {
            TerminalError::RuntimeUnavailable("berth-termd runtime is not reachable".to_string())
        }
        error @ berth_term_sdk::berth::TerminalError::Unsupported { .. } => {
            TerminalError::Incompatible(error.to_string())
        }
        berth_term_sdk::berth::TerminalError::PaneNotFound { .. } => match terminal_id {
            Some(terminal_id) => TerminalError::NotFound(terminal_id.to_string()),
            // 没有 id 的调用点（创建、扫描）里 pane 找不到说明进程已退出、pane 已回收，
            // daemon 本身是通的，不能报成「运行时不可达」。
            None => TerminalError::Exited("terminal pane is gone (process exited)".to_string()),
        },
        berth_term_sdk::berth::TerminalError::Protocol {
            source: berth_term_sdk::berth::ProtocolError::SessionNotFound(session),
            ..
        } => TerminalError::NotFound(terminal_id.unwrap_or(&session).to_string()),
        // 绑定被判定失效：这是确定性过期，不是可重试的运行时故障，携带稳定原因。
        berth_term_sdk::berth::TerminalError::Protocol {
            source: berth_term_sdk::berth::ProtocolError::PaneBindingInvalid { reason },
            ..
        } => TerminalError::InstanceExpired(reason.to_string()),
        error => TerminalError::SpawnFailed(error.to_string()),
    }
}

#[cfg(test)]
#[path = "terminal_manager_tests.rs"]
mod tests;
