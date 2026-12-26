//! Remote daemon operations and terminal descriptor discovery.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, Utc};
use futures::future::join_all;
use berth_project_core::runtime::{classify_session, project_session_key, SessionOwnership};
use berth_project_core::service::catalog::{list_catalog, CatalogEntry, CatalogScope};
use berth_term_sdk::berth::{
    CreateTerminal, PaneAgentSignal, PaneId, PaneProcessState, ProcessSpec, ProtocolError,
    RuntimeBinding, SessionName, Terminal, TerminalSizeSpec,
};

use super::lifecycle::{LiveTerminal, TerminalSessionManagerInner, TerminalTarget};
use super::model::{TerminalAgentSignal, TerminalDescriptor, TerminalOwnership};
use super::snapshot::pane_for_target;
use super::validation::{environment_to_vec, resolve_shell, TerminalLaunchEnvironment};
use crate::terminal::protocol::TerminalStatus;

/// Generation recorded when the live detail probe found no pane.
///
/// A live daemon reports pane process generations starting at 1, so this
/// sentinel can never collide with an observed generation. It means "the pane
/// was listed but not observed by the detail probe": operations still address
/// the captured pane id, and the daemon decides on the operation whether that
/// pane still exists, which reports a vanished pane instead of guessing.
const UNOBSERVED_PANE_GENERATION: u64 = 0;

#[cfg(all(test, unix))]
#[path = "launch_environment_tests.rs"]
mod launch_environment_tests;

#[derive(Debug, Clone)]
pub(super) struct RemoteDescriptor {
    pub(super) title: String,
    /// 终端里的程序自己写的标题（OSC 0/2）；只有 Agent 在跑时才用作 [`Self::title`]。
    pub(super) pane_title: Option<String>,
    pub(super) initial_cwd: String,
    pub(super) shell: String,
    pub(super) status: TerminalStatus,
    pub(super) process_id: Option<u32>,
    pub(super) exited_at: Option<DateTime<Utc>>,
    pub(super) sequence: u64,
    /// Stable pane id of the addressed pane.
    ///
    /// Taken from the pane's own info snapshot when the daemon listed it, and
    /// from the caller's pane listing otherwise.
    pub(super) pane_id: PaneId,
    /// Pane process generation observed together with [`Self::pane_id`].
    pub(super) generation: u64,
    pub(super) agent_id: Option<String>,
    pub(super) session_id: Option<String>,
    /// 只含 Agent 自己上报的会话，不含启动命令里的。
    pub(super) reported_session: Option<String>,
    pub(super) launch_inputs: Option<serde_json::Value>,
    pub(super) agent_signal: Option<TerminalAgentSignal>,
    /// 前台进程名（termd `pane_current_command`）。
    pub(super) foreground_command: Option<String>,
    /// 前台进程当前目录（termd `pane_current_path`）。
    pub(super) cwd: Option<String>,
}

pub(super) async fn create_remote_terminal(
    terminal: &Terminal,
    terminal_id: String,
    project_session: Option<SessionName>,
    cwd: String,
    shell: String,
    initial_command: Option<String>,
    executable: Option<String>,
    args: Vec<String>,
    environment: Option<HashMap<String, String>>,
    host_environment: Option<&TerminalLaunchEnvironment>,
    rows: u16,
    cols: u16,
    keep_on_failed_exit: bool,
) -> Result<(TerminalTarget, RemoteDescriptor, RuntimeBinding), berth_term_sdk::berth::TerminalError>
{
    let session_name = match project_session {
        Some(session) => session,
        None => terminal_session_name(&terminal_id).map_err(|error| {
            berth_term_sdk::berth::TerminalError::protocol(ProtocolError::invalid_target(
                terminal_id.clone(),
                error,
            ))
        })?,
    };
    let size = TerminalSizeSpec::new(cols, rows);
    // 两条创建路径使用同一份显式实例环境，不依赖 daemon 的旧 session 或进程快照。
    let environment = match host_environment {
        Some(host) => Some(host.merge(environment).map_err(|error| {
            berth_term_sdk::berth::TerminalError::protocol(ProtocolError::invalid_target(
                "terminal environment",
                error.to_string(),
            ))
        })?),
        None => environment,
    };
    let mut process = if let Some(executable) = executable {
        ProcessSpec::argv(std::iter::once(executable).chain(args))
    } else if let Some(command) = initial_command {
        ProcessSpec::shell(command)
    } else {
        ProcessSpec::argv([shell])
    };
    process.environment = environment_to_vec(environment);
    let created = terminal
        .create_terminal(CreateTerminal {
            session: session_name.clone(),
            window_name: terminal_id.clone(),
            cwd,
            process,
            size,
            detached: false,
            keep_on_failed_exit,
        })
        .await?;
    let target = TerminalTarget {
        session: session_name,
        window_index: created.pane.target().window_index,
        pane_index: created.pane.target().pane_index,
    };
    // 详情只补展示字段，守卫句柄会拒绝换代；不能用 respawn 后的代际覆盖出生绑定。
    let descriptor =
        describe_remote_pane(&created.pane, &terminal_id, created.binding.pane_id).await?;
    created.pane.set_title(descriptor.title.clone()).await?;
    Ok((target, descriptor, created.binding))
}

/// 一个 Berth 终端窗口的扫描结果：身份、归属与 pane 详情。GUI 列表与设备概览共用。
pub(super) struct ScannedTerminal {
    pub(super) terminal_id: String,
    pub(super) folder_id: Option<i32>,
    pub(super) ownership: TerminalOwnership,
    pub(super) target: TerminalTarget,
    pub(super) remote: RemoteDescriptor,
}

/// 扫描中途 session / pane 已退出时返回 true，调用方跳过该条目而非拖垮整次扫描。
fn is_vanished_target_error(error: &berth_term_sdk::berth::TerminalError) -> bool {
    matches!(
        error,
        berth_term_sdk::berth::TerminalError::PaneNotFound { .. }
            | berth_term_sdk::berth::TerminalError::Protocol {
                source: ProtocolError::SessionNotFound(_) | ProtocolError::PaneNotFound { .. },
                ..
            }
    )
}

/// 扫描 daemon 上属于本实例的终端：项目 session 按 catalog 归属，独立终端只收
/// `berth-terminal-` 前缀，Foreign 跳过。终端 id = 窗口名（空则 `window-<id>`）。
pub(super) async fn scan_terminals(
    terminal: &Terminal,
    namespace: &str,
    projects: &[CatalogEntry],
) -> Result<Vec<ScannedTerminal>, berth_term_sdk::berth::TerminalError> {
    let owned_sessions: Vec<(SessionName, Option<i32>, TerminalOwnership)> = terminal
        .list_sessions()
        .await?
        .into_iter()
        .filter_map(|session_name| {
            let (folder_id, ownership) =
                match classify_session(session_name.as_str(), namespace, projects) {
                    SessionOwnership::Project(project) => {
                        (Some(project.id), TerminalOwnership::Project)
                    }
                    SessionOwnership::Foreign => return None,
                    SessionOwnership::LegacyUnresolved => {
                        (None, TerminalOwnership::LegacyUnresolved)
                    }
                    SessionOwnership::Independent => {
                        if !session_name.as_str().starts_with("berth-terminal-") {
                            return None;
                        }
                        (None, TerminalOwnership::Independent)
                    }
                };
            Some((session_name, folder_id, ownership))
        })
        .collect();

    // 并发拉取各 session 的 window 列表，`join_all` 保持原有 session 顺序；
    // 扫描中途消失的 session 静默跳过，不拖垮整次扫描。
    let session_windows = join_all(owned_sessions.into_iter().map(
        |(session_name, folder_id, ownership)| async move {
            let session = match terminal.session(session_name.clone()).await {
                Ok(session) => Arc::new(session),
                Err(error) if is_vanished_target_error(&error) => return Ok(Vec::new()),
                Err(error) => return Err(error),
            };
            let windows = match session.windows().await {
                Ok(windows) => windows,
                Err(error) if is_vanished_target_error(&error) => return Ok(Vec::new()),
                Err(error) => return Err(error),
            };
            Ok(windows
                .into_iter()
                .map(|entry| {
                    (
                        Arc::clone(&session),
                        session_name.clone(),
                        folder_id,
                        ownership,
                        entry,
                    )
                })
                .collect::<Vec<_>>())
        },
    ))
    .await;

    let mut window_tasks = Vec::new();
    for windows in session_windows {
        window_tasks.extend(windows?);
    }

    // 并发拉取各 window 的 panes 与 pane 详情，`join_all` 保持原 `(session, window)` 顺序。
    let scanned_entries = join_all(window_tasks.into_iter().map(
        |(session, session_name, folder_id, ownership, entry)| async move {
            let window_index = entry.index;
            let window = session.window(window_index);
            let panes = match window.panes().await {
                Ok(panes) => panes,
                Err(error) if is_vanished_target_error(&error) => return Ok(None),
                Err(error) => return Err(error),
            };
            let Some(window_pane) = panes
                .iter()
                .find(|pane| pane.active)
                .or_else(|| panes.first())
            else {
                return Ok(None);
            };
            let target = TerminalTarget {
                session: session_name,
                window_index,
                pane_index: window_pane.target.pane_index,
            };
            let terminal_id = entry
                .name
                .clone()
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| format!("window-{}", entry.id.as_u32()));
            let remote =
                match describe_remote_target(terminal, &target, &terminal_id, window_pane.id).await
                {
                    Ok(remote) => remote,
                    // 列出后、读详情前 pane/session 已退出：跳过它，不让一个消失的 pane 拖垮整次扫描。
                    Err(error) if is_vanished_target_error(&error) => return Ok(None),
                    Err(error) => return Err(error),
                };
            Ok(Some(ScannedTerminal {
                terminal_id,
                folder_id,
                ownership,
                target,
                remote,
            }))
        },
    ))
    .await;

    let mut result = Vec::with_capacity(scanned_entries.len());
    // Agent 工具 id（= 命令名）；按目录与 tool.json 的 mtime 缓存，只在需要按前台进程识别时按需读取。
    let mut agent_ids: Option<HashSet<String>> = None;
    for scanned in scanned_entries {
        let Some(mut scanned) = scanned? else {
            continue;
        };
        if scanned.remote.agent_id.is_none() {
            if let Some(command) = scanned.remote.foreground_command.as_deref() {
                scanned.remote.agent_id = agent_ids
                    .get_or_insert_with(list_agent_ids)
                    .contains(command)
                    .then(|| command.to_owned());
            }
        }
        // 普通终端的标题是 shell 提示符写的，用处不如「程序 · 目录」；Agent 写的是任务名。
        if scanned.remote.agent_id.is_some() {
            if let Some(title) = agent_title(scanned.remote.pane_title.as_deref()) {
                scanned.remote.title = title.to_owned();
            }
        }
        result.push(scanned);
    }
    Ok(result)
}

pub(super) async fn scan_live_terminals_remote(
    terminal: &Terminal,
    inner: &Arc<TerminalSessionManagerInner>,
) -> Result<Vec<LiveTerminal>, berth_term_sdk::berth::TerminalError> {
    let (namespace, projects) = match inner.project_database.get() {
        Some((namespace, conn, _)) => (
            namespace.as_str(),
            list_catalog(conn, CatalogScope::All)
                .await
                .map_err(|error| project_catalog_error(error.to_string()))?,
        ),
        None => ("", Vec::new()),
    };
    // 实例身份（epoch）来自已缓存的握手能力协商：整个扫描只读一次，零额外往返。
    let daemon_instance = terminal.daemon_instance().await?;
    let scanned = scan_terminals(terminal, namespace, &projects).await?;
    let mut result = Vec::with_capacity(scanned.len());
    for ScannedTerminal {
        terminal_id,
        folder_id,
        ownership,
        target,
        remote,
    } in scanned
    {
        let created_at = inner
            .sessions
            .lock()
            .expect("terminal index lock")
            .get(&terminal_id)
            .map(|record| record.descriptor.created_at)
            .unwrap_or_else(Utc::now);
        let binding = RuntimeBinding::new(
            daemon_instance.clone(),
            target.session.clone(),
            remote.pane_id,
            remote.generation,
        );
        result.push(LiveTerminal {
            descriptor: TerminalDescriptor {
                terminal_id,
                backend_instance_id: inner.backend_instance_id.clone(),
                folder_id,
                ownership,
                title: remote.title,
                initial_cwd: remote.initial_cwd,
                shell: remote.shell,
                status: remote.status,
                process_id: remote.process_id,
                created_at,
                exited_at: remote.exited_at,
                agent_id: remote.agent_id,
                agent_signal: remote.agent_signal,
                foreground_command: remote.foreground_command,
                launch_inputs: remote.launch_inputs,
                session_id: remote.reported_session,
                cwd: remote.cwd,
                tail: None,
                target_ref: super::model::encode_target_ref(&binding),
            },
            target,
            binding,
            sequence: remote.sequence,
            session_id: remote.session_id,
        });
    }
    Ok(result)
}

/// 设备概览里的一条终端；`terminalId` 与本机 `terminal_list_sessions` 相同，
/// `folderId` 是本机项目 id。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewTerminal {
    pub terminal_id: String,
    pub folder_id: Option<i32>,
    pub ownership: TerminalOwnership,
    pub title: String,
    pub initial_cwd: Option<String>,
    pub cwd: Option<String>,
    pub agent_id: Option<String>,
    pub status: TerminalStatus,
    /// 与对方 GUI `terminal_list_sessions` 的 `backendInstanceId` 同值（默认 termd 端点路径）。
    /// 新增字段：旧节点不带，消费方按未知处理。
    pub backend_instance_id: String,
    /// pane 的 shell；termd 没报时为 `None`（不编空串）。
    pub shell: Option<String>,
    /// 终端短名 `项目:编号` 里的编号。新增字段：旧节点不带。
    pub pane_id: u32,
    /// `attention` / `working` / `idle`；没跑 Agent 或 termd 没报为 `None`。
    pub agent_state: Option<String>,
}

impl OverviewTerminal {
    fn new(scanned: ScannedTerminal, backend_instance_id: &str) -> Self {
        let remote = scanned.remote;
        Self {
            terminal_id: scanned.terminal_id,
            folder_id: scanned.folder_id,
            ownership: scanned.ownership,
            title: remote.title,
            initial_cwd: Some(remote.initial_cwd).filter(|cwd| !cwd.is_empty()),
            cwd: remote.cwd,
            agent_id: remote.agent_id,
            status: remote.status,
            backend_instance_id: backend_instance_id.to_owned(),
            shell: Some(remote.shell).filter(|shell| !shell.is_empty()),
            pane_id: remote.pane_id.as_u32(),
            agent_state: remote.agent_signal.map(|signal| signal.state),
        }
    }
}

/// 设备概览用：连默认 daemon（不拉起）扫描终端，连接与扫描各限 `timeout`。
/// daemon 没在跑、超时或出错给 `None`（清单不权威，前端不能据此删 tab）；
/// 扫描成功才给 `Some`，空列表即确实没有终端。
pub async fn overview_terminals(
    namespace: &str,
    projects: &[CatalogEntry],
    timeout: Duration,
) -> Option<Vec<OverviewTerminal>> {
    let connect = Terminal::connect(berth_term_sdk::TerminalEndpoint::Default);
    let terminal = tokio::time::timeout(timeout, connect).await.ok()?.ok()?;
    let scanned = tokio::time::timeout(timeout, scan_terminals(&terminal, namespace, projects))
        .await
        .ok()?
        .ok()?;
    let backend_instance_id = super::terminal_manager::default_endpoint()
        .to_string_lossy()
        .into_owned();
    Some(
        scanned
            .into_iter()
            .map(|scanned| OverviewTerminal::new(scanned, &backend_instance_id))
            .collect(),
    )
}

async fn describe_remote_target(
    terminal: &Terminal,
    target: &TerminalTarget,
    terminal_id: &str,
    listed_pane_id: PaneId,
) -> Result<RemoteDescriptor, berth_term_sdk::berth::TerminalError> {
    let pane = pane_for_target(terminal, target).await?;
    describe_remote_pane(&pane, terminal_id, listed_pane_id).await
}

async fn describe_remote_pane(
    pane: &berth_term_sdk::berth::Pane,
    terminal_id: &str,
    listed_pane_id: PaneId,
) -> Result<RemoteDescriptor, berth_term_sdk::berth::TerminalError> {
    let info = pane.info().await?;
    let pane_info = info.panes.first();
    let pane_id = pane_info.map_or(listed_pane_id, |pane| pane.id);
    let generation = pane_info.map_or(UNOBSERVED_PANE_GENERATION, |pane| pane.generation);
    let process_id = pane_info.and_then(|pane| match pane.process {
        PaneProcessState::Running { pid } => pid,
        _ => None,
    });
    let (status, exited_at) = match pane_info.map(|pane| &pane.process) {
        Some(PaneProcessState::Exited) => (TerminalStatus::Exited, Some(Utc::now())),
        _ => (TerminalStatus::Running, None),
    };
    let initial_cwd = pane_info
        .and_then(|pane| pane.working_directory.clone())
        .or_else(|| {
            info.sessions
                .first()
                .and_then(|session| session.working_directory.clone())
        })
        .unwrap_or_default();
    let command = pane_info.and_then(|pane| pane.command.as_ref());
    let command0 = command.and_then(|cmd| cmd.first()).map(String::as_str);
    let shell = command0.map(str::to_owned).unwrap_or_else(resolve_shell);
    let process_name = resolve_process_name(command.map(Vec::as_slice), &shell);
    let window_name = info
        .windows
        .first()
        .and_then(|window| window.name.clone())
        .filter(|name| !name.is_empty());
    let title = readable_terminal_title(
        terminal_id,
        window_name.as_deref(),
        &shell,
        &initial_cwd,
        Some(&process_name),
    );
    // `插件 会话 进程号`
    let reported_session = pane_info.and_then(|pane| pane.agent.session.split(' ').nth(1).map(str::to_owned));
    Ok(RemoteDescriptor {
        title,
        pane_title: pane_info.and_then(|pane| pane.title.clone()),
        initial_cwd,
        shell,
        status,
        process_id,
        exited_at,
        sequence: pane_info
            .map(|pane| pane.output_sequence)
            .unwrap_or_default(),
        pane_id,
        generation,
        agent_id: command.and_then(|cmd| berth_tool_core::paths::launch_tool_id(cmd)),
        // Agent 自己上报的在前：新开的、中途换过的会话，启动命令里都没有。
        session_id: reported_session
            .clone()
            .or_else(|| command.and_then(|cmd| berth_tool_core::paths::launch_session_id(cmd))),
        reported_session,
        launch_inputs: command.and_then(|cmd| berth_tool_core::paths::launch_inputs(cmd)),
        agent_signal: pane_info.and_then(|pane| agent_signal(&pane.agent)),
        foreground_command: pane_info.and_then(|pane| pane.foreground_command.clone()),
        cwd: pane_info.and_then(|pane| pane.foreground_path.clone()),
    })
}

/// 文件/目录元数据指纹（mtime + 字节长度），用于判断 `tools/` 与 `tool.json` 是否变更。
type FileStamp = Option<(SystemTime, u64)>;

fn file_stamp(path: &Path) -> FileStamp {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// `list_agent_ids` 缓存：派生自 `tools/` 目录、`$BERTH_HOME/plugins.json` 与各工具 `tool.json`；
/// 任一路径或元数据指纹变化即重建，保证工具增删改与启停即时生效。
struct AgentIdsCache {
    tools_root: PathBuf,
    tools_root_stamp: FileStamp,
    plugins_state_path: PathBuf,
    plugins_state_stamp: FileStamp,
    manifest_stamps: Vec<(PathBuf, FileStamp)>,
    ids: HashSet<String>,
}

static AGENT_IDS_CACHE: LazyLock<Mutex<Option<AgentIdsCache>>> = LazyLock::new(|| Mutex::new(None));

/// `tool_display_name` 缓存：派生自对应 `tools/<id>/tool.json`；按 `(tool_id, path)` 与 mtime/len 校验。
type ToolDisplayNameCache = HashMap<(String, PathBuf), (FileStamp, String)>;
static TOOL_DISPLAY_NAME_CACHE: LazyLock<Mutex<ToolDisplayNameCache>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 前台进程名按 Agent 工具 id 匹配：契约约定工具目录名即命令名；launch `program`
/// 统一是 `berth-cli`（经 launch.js），不能用来匹配。
fn list_agent_ids() -> HashSet<String> {
    let tools_root = berth_tool_core::paths::tools_root();
    let tools_root_stamp = file_stamp(&tools_root);
    let plugins_state_path = crate::platform::paths::berth_home_dir().join("plugins.json");
    let plugins_state_stamp = file_stamp(&plugins_state_path);

    {
        let guard = AGENT_IDS_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cache) = guard.as_ref() {
            if cache.tools_root == tools_root
                && cache.tools_root_stamp == tools_root_stamp
                && cache.plugins_state_path == plugins_state_path
                && cache.plugins_state_stamp == plugins_state_stamp
                && cache
                    .manifest_stamps
                    .iter()
                    .all(|(path, stamp)| file_stamp(path) == *stamp)
            {
                return cache.ids.clone();
            }
        }
    }

    let manifest_stamps = berth_tool_core::repository::list_installed_tool_asset_ids()
        .into_iter()
        .filter_map(|id| berth_tool_core::repository::tool_asset_file_path(&id).ok())
        .map(|path| {
            let stamp = file_stamp(&path);
            (path, stamp)
        })
        .collect();
    let ids: HashSet<String> = crate::tool::profile::list_agent_profiles()
        .into_iter()
        .map(|profile| profile.id)
        .collect();

    let mut guard = AGENT_IDS_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = Some(AgentIdsCache {
        tools_root,
        tools_root_stamp,
        plugins_state_path,
        plugins_state_stamp,
        manifest_stamps,
        ids: ids.clone(),
    });
    ids
}

/// 旧 daemon 不认识 `pane_agent_state`，展开为空串，此时不报告状态。
fn agent_signal(signal: &PaneAgentSignal) -> Option<TerminalAgentSignal> {
    (!signal.state.is_empty()).then(|| TerminalAgentSignal {
        state: signal.state.clone(),
        notification: Some(signal.notification.clone()).filter(|text| !text.is_empty()),
        state_changed_at: signal.changed_at,
        progress_state: signal.progress_state.clone(),
        progress: signal.progress,
    })
}

pub(super) async fn folder_session_name(
    inner: &TerminalSessionManagerInner,
    folder_id: i32,
) -> Result<SessionName, berth_term_sdk::berth::TerminalError> {
    let (namespace, conn, _) = inner
        .project_database
        .get()
        .ok_or_else(|| project_catalog_error("project database is not configured"))?;
    let projects = list_catalog(conn, CatalogScope::All)
        .await
        .map_err(|error| project_catalog_error(error.to_string()))?;
    let project = projects
        .iter()
        .find(|project| project.id == folder_id)
        .ok_or_else(|| project_catalog_error(format!("project {folder_id} is not registered")))?;
    let key = project_session_key(namespace, &project.project_runtime_id)
        .map_err(|error| project_catalog_error(error.to_string()))?;
    SessionName::new(key).map_err(|error| project_catalog_error(error.to_string()))
}

fn project_catalog_error(message: impl Into<String>) -> berth_term_sdk::berth::TerminalError {
    berth_term_sdk::berth::TerminalError::protocol(ProtocolError::invalid_target(
        "project catalog",
        message,
    ))
}

pub(super) fn resolve_process_name(command: Option<&[String]>, shell: &str) -> String {
    let Some(cmd) = command.filter(|c| !c.is_empty()) else {
        return short_process_name(shell);
    };
    // Agent 启动（`berth-cli tools launch <tools>/<id>/launch.js`）显示插件声明的名字。
    if let Some(id) = berth_tool_core::paths::launch_tool_id(cmd) {
        return tool_display_name(&id);
    }
    let first = &cmd[0];
    let short_first = short_process_name(first);

    let is_interpreter = matches!(
        short_first.as_str(),
        "python" | "python3" | "node" | "bun" | "deno" | "ruby" | "perl" | "bash" | "sh" | "zsh"
    ) || short_first.starts_with("python3.");

    if is_interpreter && cmd.len() > 1 {
        for arg in &cmd[1..] {
            if arg.starts_with('-') {
                continue;
            }
            let script_base = short_process_name(arg);
            if !script_base.is_empty()
                && (script_base.ends_with(".py")
                    || script_base.ends_with(".js")
                    || script_base.ends_with(".ts")
                    || script_base.ends_with(".sh"))
            {
                return script_base;
            }
        }
    }

    short_first
}

/// 标签名取插件 `tool.json` 的 `identity.name`；读不到时用工具 id。不按 Agent 名分支。
fn tool_display_name(tool_id: &str) -> String {
    let Ok(manifest_path) = berth_tool_core::repository::tool_asset_file_path(tool_id) else {
        return tool_id.to_owned();
    };
    let stamp = file_stamp(&manifest_path);
    let key = (tool_id.to_owned(), manifest_path);

    {
        let guard = TOOL_DISPLAY_NAME_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((cached_stamp, cached_name)) = guard.get(&key) {
            if *cached_stamp == stamp {
                return cached_name.clone();
            }
        }
    }

    let resolved = crate::tool::profile::load_agent_profile(tool_id)
        .ok()
        .flatten()
        .map(|profile| profile.name)
        .unwrap_or_else(|| tool_id.to_owned());

    let mut guard = TOOL_DISPLAY_NAME_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(key, (stamp, resolved.clone()));
    resolved
}

/// Agent 写进终端标题的任务名。手动启动又不写标题的 Agent，留着的是 shell 提示符写的
/// `用户@主机: 目录`，不算。
pub(super) fn agent_title(pane_title: Option<&str>) -> Option<&str> {
    let title = pane_title?.trim();
    let from_prompt = title
        .split_once(':')
        .is_some_and(|(head, _)| head.contains('@') && !head.contains(char::is_whitespace));
    (!title.is_empty() && !from_prompt && !looks_like_terminal_id(title)).then_some(title)
}

/// Build a human label for GUI tabs / descriptors without changing the wire
/// window name (which remains `terminal_id` for stable attach targets).
pub(super) fn readable_terminal_title(
    terminal_id: &str,
    window_name: Option<&str>,
    shell: &str,
    cwd: &str,
    command0: Option<&str>,
) -> String {
    let window_name = window_name.map(str::trim).filter(|value| !value.is_empty());
    // Explicit human rename of the Berth terminal window wins.
    if let Some(name) = window_name {
        if !looks_like_terminal_id(name) && name != terminal_id {
            return name.to_owned();
        }
    }
    let process = command0
        .or(Some(shell))
        .map(short_process_name)
        .filter(|value| !value.is_empty());
    let dir = path_basename(cwd);
    match (process, dir) {
        (Some(process), Some(dir)) if process != dir => format!("{process} · {dir}"),
        (Some(process), _) => process,
        (None, Some(dir)) => dir,
        (None, None) => "Terminal".to_owned(),
    }
}

fn short_process_name(value: &str) -> String {
    let trimmed = value.trim().trim_matches('"').trim_matches('\'');
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or(trimmed)
        .to_owned()
}

fn path_basename(path: &str) -> Option<String> {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return None;
    }
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

fn looks_like_terminal_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (bytes.len() == 36
        && [8usize, 13, 18, 23]
            .into_iter()
            .all(|index| bytes.get(index) == Some(&b'-'))
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| [8usize, 13, 18, 23].contains(&index) || byte.is_ascii_hexdigit()))
        || (bytes.len() == 32 && bytes.iter().all(u8::is_ascii_hexdigit))
}

fn terminal_session_name(terminal_id: &str) -> Result<SessionName, String> {
    let component = terminal_id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    SessionName::new(format!("berth-terminal-{component}")).map_err(|error| error.to_string())
}

#[cfg(test)]
mod overview_tests {
    use super::*;

    #[test]
    fn overview_terminal_matches_device_contract() {
        let scanned = ScannedTerminal {
            terminal_id: "berth-terminal-a".into(),
            folder_id: Some(3),
            ownership: TerminalOwnership::Project,
            target: TerminalTarget {
                session: SessionName::new("berth-terminal-a").expect("session"),
                window_index: 0,
                pane_index: 0,
            },
            remote: RemoteDescriptor {
                title: "zsh".into(),
                pane_title: None,
                initial_cwd: String::new(),
                shell: "zsh".into(),
                status: TerminalStatus::Exited,
                process_id: None,
                exited_at: None,
                sequence: 0,
                pane_id: PaneId::new(1),
                generation: 1,
                agent_id: Some("codex".into()),
                session_id: None,
                reported_session: None,
                launch_inputs: None,
                agent_signal: None,
                foreground_command: None,
                cwd: Some("/tmp".into()),
            },
        };
        let json =
            serde_json::to_value(OverviewTerminal::new(scanned, "/run/berth-termd.sock")).expect("json");
        assert_eq!(
            json,
            serde_json::json!({
                "terminalId": "berth-terminal-a",
                "folderId": 3,
                "ownership": "project",
                "title": "zsh",
                "initialCwd": null,
                "cwd": "/tmp",
                "agentId": "codex",
                "status": "exited",
                "backendInstanceId": "/run/berth-termd.sock",
                "shell": "zsh",
                "paneId": 1,
                "agentState": null,
            })
        );
    }

    #[test]
    fn tool_display_name_and_agent_ids_cache_invalidate_on_change() {
        let lock = crate::tool::path::TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let home = tempfile::tempdir().expect("tempdir");
        let tools_dir = home.path().join("tools");
        let demo_dir = tools_dir.join("demo-agent");
        std::fs::create_dir_all(&demo_dir).expect("mkdir");
        let manifest_path = demo_dir.join("tool.json");

        let write_manifest = |name: &str| {
            let content = serde_json::json!({
                "protocol": crate::tool::asset::TOOL_ASSET_PROTOCOL,
                "id": "demo-agent",
                "identity": { "name": name },
                "extensions": {
                    "org.berth.agent": {}
                }
            });
            std::fs::write(&manifest_path, serde_json::to_vec_pretty(&content).unwrap())
                .expect("write manifest");
        };

        temp_env::with_var("BERTH_HOME", Some(home.path()), || {
            write_manifest("Demo Alpha");
            assert_eq!(tool_display_name("demo-agent"), "Demo Alpha");
            assert!(list_agent_ids().contains("demo-agent"));

            // 修改显示名（长度变化确保同秒内也能触发指纹变更）
            write_manifest("Demo Beta Renamed");
            assert_eq!(tool_display_name("demo-agent"), "Demo Beta Renamed");

            // 停用插件：plugins.json 变更应使 list_agent_ids 立即失效
            std::fs::write(
                home.path().join("plugins.json"),
                r#"{"version":1,"plugins":{"demo-agent":{"enabled":false}}}"#,
            )
            .expect("write plugins.json");
            assert!(!list_agent_ids().contains("demo-agent"));

            // 删除工具目录：tool_display_name 回退为工具 id
            std::fs::remove_dir_all(&demo_dir).expect("rm tool dir");
            assert_eq!(tool_display_name("demo-agent"), "demo-agent");
        });
    }
}
