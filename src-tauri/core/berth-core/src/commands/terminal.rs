use std::collections::{BTreeMap, HashMap};

use crate::app_error::AppCommandError;
use crate::commands::primary_tabs::emit_primary_tabs_changed;
use crate::db::service::primary_tab_service;
use crate::event_bridge::EventEmitter;
use crate::git::credential;
use crate::terminal::manager::{CreateTerminalRequest, TerminalDescriptor, TerminalSessionManager};
use crate::terminal::protocol::{TerminalSnapshot, TerminalStatus};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[path = "terminal_types.rs"]
mod terminal_types;
pub use terminal_types::{
    CreatePersonalTerminalRequest, RemoteEnvTarget, ResizeAttachedTerminalRequest,
    TerminalClientRequest, TerminalIdRequest,
};

pub const MAX_TERMINAL_INPUT_BYTES: usize = 1024 * 1024;

/// 桌面 Agent 启动只执行 `tools/<id>/launch.js`，由同版本 berth-cli 的内嵌引擎运行
/// （`berth-cli tools launch <脚本>`）。
/// 选项来自 launchbar.json，argv 由脚本拼接；Berth 不读 tool.json emit。
/// 启动失败应查该脚本或 `tools/<id>/`，不要改宿主。
///
/// 同一份 typed JSON 同时作为 `--berth-launch-inputs` 参数和
/// `BERTH_LAUNCH_INPUTS` 环境变量，脚本可打印对照，宿主不拼目标 CLI。
/// 启动脚本解析结果：可执行文件、参数、额外环境变量。
type AgentLaunch = (Option<String>, Vec<String>, HashMap<String, String>);

fn resolve_agent_launch(
    agent_id: &str,
    request: &CreatePersonalTerminalRequest,
) -> Result<AgentLaunch, AppCommandError> {
    berth_tool_core::plugins::ensure_enabled(agent_id)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    // 与 CLI `terminal create --agent` 同一份启动契约（berth-tool-core）。
    let Some((script, payload)) = berth_tool_core::paths::launch_script(
        &crate::tool::path::cli_tools_directory(),
        agent_id,
        request.agent_launch_inputs.clone().unwrap_or_default(),
    )
    .map_err(AppCommandError::configuration_invalid)?
    else {
        return Err(AppCommandError::not_found(format!(
            "no launch.js for agent '{agent_id}' under tools/{agent_id}/; \
             add a launch script — Berth does not splice Agent CLI arguments"
        )));
    };
    let cli = crate::terminal::manager::runtime::resolve_cli_binary().ok_or_else(|| {
        AppCommandError::not_found("berth-cli is missing next to Berth; reinstall Berth")
    })?;
    let executable = cli.to_string_lossy().into_owned();
    let mut argv = vec!["tools".to_string(), "launch".to_string()];
    argv.extend([
        script.to_string_lossy().into_owned(),
        "--berth-launch-inputs".to_string(),
        payload.clone(),
    ]);
    // 服务商覆盖与远程工作环境上下文均走宿主独立参数通道，不混入 launchbar 选项。
    crate::tool::profile::append_extra_args(&mut argv, &request.provider_injection_args)?;
    crate::tool::profile::append_extra_args(&mut argv, &request.remote_env_injection_args)?;
    // 定时任务 / 自动化传入的首条提示词等额外参数透传给 `berth tools launch` → 目标 Agent。
    crate::tool::profile::append_extra_args(&mut argv, &request.agent_extra_args)?;
    let mut env = HashMap::new();
    env.insert("BERTH_LAUNCH_INPUTS".to_string(), payload);
    Ok((Some(executable), argv, env))
}

pub async fn create_terminal_core(
    manager: &TerminalSessionManager,
    emitter: EventEmitter,
    request: CreatePersonalTerminalRequest,
    extra_env: Option<HashMap<String, String>>,
) -> Result<TerminalDescriptor, AppCommandError> {
    let cwd = request.cwd.clone();
    let keep_on_failed_exit = request.agent_id.is_some();
    let (executable, args, request_env) = if let Some(agent_id) = request.agent_id.as_deref() {
        // 文件驱动：agent 启动只执行 tools/<id>/launch.js。
        resolve_agent_launch(agent_id, &request)?
    } else {
        (request.executable, request.args, request.env)
    };

    let result = manager
        .create_with_emitter(
            CreateTerminalRequest {
                terminal_id: request.terminal_id,
                cwd,
                shell: request.shell,
                initial_command: request.initial_command,
                executable,
                args,
                folder_id: request.folder_id,
                rows: request.rows,
                cols: request.cols,
                client_id: request.client_id,
                extra_env: if request_env.is_empty() {
                    extra_env
                } else {
                    let mut env = extra_env.unwrap_or_default();
                    for (key, value) in request_env {
                        if key.is_empty()
                            || key.contains('=')
                            || key.contains('\0')
                            || value.contains('\0')
                        {
                            return Err(AppCommandError::new(
                                crate::app_error::AppErrorCode::InvalidInput,
                                "managed command environment is invalid",
                            ));
                        }
                        env.insert(key, value);
                    }
                    Some(env)
                },
                temp_files: Vec::new(),
                keep_on_failed_exit,
            },
            emitter,
        )
        .await;
    result.map_err(AppCommandError::from)
}

pub async fn list_terminals_core(
    manager: &TerminalSessionManager,
) -> Result<Vec<TerminalDescriptor>, AppCommandError> {
    manager.try_list().await.map_err(AppCommandError::from)
}

/// `tail_lines` 存在时同时读取 pane 末尾若干行纯文本（协作页「查看尾部输出」）。
pub async fn get_terminal_core(
    manager: &TerminalSessionManager,
    request: TerminalIdRequest,
    tail_lines: Option<u32>,
) -> Result<TerminalDescriptor, AppCommandError> {
    let mut descriptor = manager
        .describe(&request.terminal_id)
        .await
        .map_err(AppCommandError::from)?;
    if let Some(lines) = tail_lines {
        let (lines, _) = berth_control_proto::WorkspaceExcerptParams { lines: Some(lines) }
            .limits()
            .map_err(AppCommandError::invalid_input)?;
        descriptor.tail = Some(
            manager
                .capture_tail(&request.terminal_id, lines)
                .await
                .map_err(AppCommandError::from)?,
        );
    }
    Ok(descriptor)
}

/// 不经 attach 向终端 pane 发送一个按键名（协作页「打断」）；上限同 CLI `--key`。
/// 不经 attach 向终端输入一行文本并回车（群组视图里「运行命令」），语义同 `berth terminal send --text` 加 `--key Enter`。
pub async fn send_terminal_line_core(
    manager: &TerminalSessionManager,
    request: TerminalIdRequest,
    text: &str,
) -> Result<(), AppCommandError> {
    if text.trim().is_empty() || text.len() > 4096 || text.chars().any(char::is_control) {
        return Err(AppCommandError::invalid_input(
            "text must be one non-empty line of at most 4096 bytes",
        ));
    }
    manager
        .send_text_then_key(&request.terminal_id, text, "Enter")
        .await
        .map_err(AppCommandError::from)
}

pub async fn send_terminal_key_core(
    manager: &TerminalSessionManager,
    request: TerminalIdRequest,
    key: &str,
) -> Result<(), AppCommandError> {
    if key.is_empty() || key.len() > 64 {
        return Err(AppCommandError::invalid_input("key must be 1-64 bytes"));
    }
    manager
        .send_key(&request.terminal_id, key)
        .await
        .map_err(AppCommandError::from)
}

/// Capture a sequence-consistent VT snapshot without registering a stream
/// subscriber. Live bytes go through the Tauri attach channel instead.
pub async fn get_terminal_snapshot_core(
    manager: &TerminalSessionManager,
    request: TerminalIdRequest,
) -> Result<crate::terminal::protocol::TerminalSnapshot, AppCommandError> {
    manager
        .snapshot(&request.terminal_id)
        .await
        .map_err(AppCommandError::from)
}

pub fn detach_terminal_core(
    manager: &TerminalSessionManager,
    request: TerminalClientRequest,
) -> Result<(), AppCommandError> {
    manager
        .detach(&request.terminal_id, &request.client_id)
        .map_err(AppCommandError::from)
}

pub async fn resize_terminal_core(
    manager: &TerminalSessionManager,
    request: ResizeAttachedTerminalRequest,
) -> Result<TerminalSnapshot, AppCommandError> {
    manager
        .resize_attached(
            &request.terminal_id,
            &request.client_id,
            request.input_sequence,
            request.cols,
            request.rows,
        )
        .await
        .map_err(AppCommandError::from)
}

pub async fn terminate_terminal_core(
    manager: &TerminalSessionManager,
    request: TerminalIdRequest,
) -> Result<(), AppCommandError> {
    let result = manager
        .terminate(&request.terminal_id)
        .await
        .map_err(AppCommandError::from);
    crate::devices::remote_env::release_for_terminal(&request.terminal_id);
    result
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssociatedTerminalSummary {
    pub terminals: Vec<TerminalDescriptor>,
    pub running_count: usize,
    pub exited_count: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeTerminalDecision {
    Cancel,
    Terminate,
    ForceKeep,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDeletePreflightRequest {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDeleteDecisionRequest {
    pub path: String,
    pub decision: WorktreeTerminalDecision,
}

fn summarize_terminals(terminals: Vec<TerminalDescriptor>) -> AssociatedTerminalSummary {
    let running_count = terminals
        .iter()
        .filter(|t| t.status == TerminalStatus::Running)
        .count();
    let exited_count = terminals.len().saturating_sub(running_count);
    AssociatedTerminalSummary {
        terminals,
        running_count,
        exited_count,
    }
}

/// Preflight seam for physical worktree deletion. Does not delete files.
pub async fn preflight_worktree_delete_core(
    manager: &TerminalSessionManager,
    path: &str,
) -> AssociatedTerminalSummary {
    let canonical = std::path::Path::new(path);
    summarize_terminals(manager.sessions_started_under(canonical).await)
}

/// Execute a worktree-terminal decision. Cancel is a no-op. Terminate kills
/// associated running PTYs. ForceKeep leaves processes running (caller may warn
/// about missing cwd later). Never invents a delete-UI — files are untouched.
pub async fn apply_worktree_terminal_decision_core(
    manager: &TerminalSessionManager,
    path: &str,
    decision: WorktreeTerminalDecision,
) -> Result<AssociatedTerminalSummary, AppCommandError> {
    let summary = preflight_worktree_delete_core(manager, path).await;
    match decision {
        WorktreeTerminalDecision::Cancel => Ok(summary),
        WorktreeTerminalDecision::ForceKeep => Ok(summary),
        WorktreeTerminalDecision::Terminate => {
            for terminal in &summary.terminals {
                if terminal.status == TerminalStatus::Running {
                    manager
                        .terminate(&terminal.terminal_id)
                        .await
                        .map_err(AppCommandError::from)?;
                    crate::devices::remote_env::release_for_terminal(&terminal.terminal_id);
                }
            }
            Ok(preflight_worktree_delete_core(manager, path).await)
        }
    }
}

pub async fn preflight_folder_terminal_removal_core(
    manager: &TerminalSessionManager,
    folder_id: i32,
) -> AssociatedTerminalSummary {
    summarize_terminals(manager.sessions_for_folder(folder_id).await)
}

pub async fn remove_terminal_record_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    manager: &TerminalSessionManager,
    request: TerminalIdRequest,
) -> Result<(), AppCommandError> {
    let descriptor = manager
        .describe(&request.terminal_id)
        .await
        .map_err(AppCommandError::from)?;
    if descriptor.status == TerminalStatus::Running {
        return Err(
            crate::terminal::error::TerminalError::StillRunning(request.terminal_id).into(),
        );
    }
    let invalidation = primary_tab_service::delete_terminal_tabs_and_bump(
        conn,
        &descriptor.terminal_id,
        &descriptor.backend_instance_id,
    )
    .await?;
    if let Some(tabs) = invalidation.emit {
        emit_primary_tabs_changed(
            emitter,
            invalidation.version,
            tabs,
            "terminal-record-remove".to_string(),
        );
    }
    crate::devices::remote_env::release_for_terminal(&request.terminal_id);
    manager
        .remove_record(&request.terminal_id)
        .map_err(AppCommandError::from)
}

/// Build extra env vars for the terminal session.
///
/// Uses `credential.helper` with a script that calls the app binary with
/// `--credential-helper`. The binary opens the DB, looks up the matching
/// account, and outputs credentials. No credentials are written to disk.
pub fn prepare_credential_env(
    app_data_dir: &std::path::Path,
) -> Option<HashMap<String, String>> {
    // Get the path to the current running binary
    let app_binary = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            tracing::error!("[TERM] failed to get current exe path: {}", e);
            return None;
        }
    };

    let helper_script =
        match credential::create_credential_helper_script(app_data_dir, &app_binary) {
            Ok(p) => p,
            Err(e) => {
                tracing::error!("[TERM] failed to create credential helper script: {}", e);
                return None;
            }
        };

    let helper_path_str = helper_script.to_string_lossy().to_string();

    // GIT_CONFIG_COUNT adds config entries that are tried BEFORE file-based config.
    // For multi-valued keys like credential.helper, this means our helper runs first;
    // if it exits 0 with no output, git falls through to the user's existing helpers.
    let mut env = HashMap::new();
    env.insert("GIT_CONFIG_COUNT".to_string(), "1".to_string());
    env.insert(
        "GIT_CONFIG_KEY_0".to_string(),
        "credential.helper".to_string(),
    );
    // The '!' prefix tells git to run the rest as `sh -c <value>`. Single-quote
    // the path so spaces, `$`, backticks, etc. don't get re-interpreted by sh.
    env.insert(
        "GIT_CONFIG_VALUE_0".to_string(),
        format!("!{}", credential::sh_single_quote(&helper_path_str)),
    );

    Some(env)
}

/// 终端核心命令路由：桌面专属 `terminal_attach_channel` 留在桌面外壳。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        terminal_create(
            core | caller,
            cwd: String,
            shell: Option<String>,
            initial_command: Option<String>,
            executable: Option<String>,
            args: Option<Vec<String>>,
            env: Option<HashMap<String, String>>,
            agent_id: Option<String>,
            agent_mode_id: Option<String>,
            agent_extra_args: Option<Vec<String>>,
            agent_capability_values: Option<BTreeMap<String, Value>>,
            agent_launch_inputs: Option<BTreeMap<String, Value>>,
            provider_id: Option<i32>,
            model_id: Option<String>,
            provider_group: Option<String>,
            remote_env: Option<RemoteEnvTarget>,
            terminal_id: Option<String>,
            folder_id: Option<i32>,
            rows: u16,
            cols: u16,
            client_id: Option<String>,
        ) => async move {
            let mut request = CreatePersonalTerminalRequest {
                terminal_id,
                cwd,
                shell,
                initial_command,
                executable,
                args: args.unwrap_or_default(),
                env: env.unwrap_or_default(),
                agent_id,
                agent_mode_id,
                agent_extra_args: agent_extra_args.unwrap_or_default(),
                agent_capability_values: agent_capability_values.unwrap_or_default(),
                agent_launch_inputs,
                provider_injection_args: Vec::new(),
                remote_env,
                remote_env_injection_args: Vec::new(),
                folder_id,
                rows,
                cols,
                client_id: client_id.or(Some(caller.window)),
            };
            let mut extra_env = prepare_credential_env(&core.data_dir).unwrap_or_default();
            let mut acquired_terminal_id: Option<String> = None;

            if let Some(target) = request.remote_env.clone() {
                let bound_terminal_id = request
                    .terminal_id
                    .clone()
                    .filter(|id| !id.trim().is_empty())
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                request.terminal_id = Some(bound_terminal_id.clone());
                let mount_root = core.data_dir.join("remote");
                let acquired = crate::devices::remote_env::acquire_for_terminal(
                    &core.db,
                    &core.emitter,
                    &mount_root,
                    &bound_terminal_id,
                    &target,
                )
                .await
                .map_err(AppCommandError::invalid_input)?;
                acquired_terminal_id = Some(bound_terminal_id.clone());

                request.cwd = acquired.mount_path.to_string_lossy().into_owned();
                let custom_path = request.env.remove("PATH");
                request.env.remove("SHELL");
                extra_env.insert(
                    "BERTH_REMOTE_ENV_ADDR".to_owned(),
                    acquired.ipc_addr.clone(),
                );
                extra_env.insert(
                    "BERTH_REMOTE_ENV_TOKEN".to_owned(),
                    acquired.ipc_token.clone(),
                );
                extra_env.insert(
                    "BERTH_REMOTE_ENV_LEASE".to_owned(),
                    acquired.lease_id.clone(),
                );
                extra_env.insert(
                    "SHELL".to_owned(),
                    acquired.remote_shell_bin.to_string_lossy().into_owned(),
                );
                extra_env.insert(
                    "PATH".to_owned(),
                    crate::devices::remote_env::prepend_shim_to_path(
                        &acquired.exec_shim_dir,
                        custom_path.as_deref(),
                    ),
                );
                if request.agent_id.is_some() {
                    match crate::devices::remote_env::write_launch_context_file(&acquired) {
                        Ok(args) => request.remote_env_injection_args = args,
                        Err(err) => {
                            crate::devices::remote_env::release_for_terminal(&bound_terminal_id);
                            return Err(AppCommandError::configuration_invalid(err));
                        }
                    }
                }
            }

            // Agent 启动：选中档案写成一次性启动档案，`--berth-provider <文件>` 走独立 argv
            // 通道（不混入 agent_extra_args，有 typed inputs 时那条会被丢掉）。不经 pane 环境：
            // termd 会把会话首个 pane 的环境当后续窗口的基底。任一环缺失则不注入。
            if let Some(agent_id) = request.agent_id.as_deref() {
                match crate::model_provider::injection::resolve_for_launch(
                    &core.db.conn,
                    agent_id,
                    provider_id,
                    model_id.as_deref(),
                    provider_group.as_deref(),
                )
                .await
                {
                    Ok(args) => request.provider_injection_args = args,
                    Err(err) => {
                        if let Some(tid) = acquired_terminal_id.as_deref() {
                            crate::devices::remote_env::release_for_terminal(tid);
                        }
                        return Err(err);
                    }
                }
            }
            let extra_env = if extra_env.is_empty() {
                None
            } else {
                Some(extra_env)
            };
            match create_terminal_core(&core.terminals, core.emitter.clone(), request, extra_env).await {
                Ok(descriptor) => {
                    if let Some(tid) = acquired_terminal_id.as_deref() {
                        if descriptor.terminal_id != tid {
                            crate::devices::remote_env::release_for_terminal(tid);
                        }
                    }
                    Ok(descriptor)
                }
                Err(err) => {
                    if let Some(tid) = acquired_terminal_id.as_deref() {
                        crate::devices::remote_env::release_for_terminal(tid);
                    }
                    Err(err)
                }
            }
        };
        terminal_list_sessions(core) => async move {
            list_terminals_core(&core.terminals).await
        };
        terminal_get_session(core, terminal_id: String, tail_lines: Option<u32>) => async move {
            get_terminal_core(&core.terminals, TerminalIdRequest { terminal_id }, tail_lines).await
        };
        // 本版页面不用；v0.40.3 及更早的页面连到新版宿主时仍会调。
        terminal_send_key(core, terminal_id: String, key: String) => async move {
            send_terminal_key_core(&core.terminals, TerminalIdRequest { terminal_id }, &key).await
        };
        terminal_send_line(core, terminal_id: String, text: String) => async move {
            send_terminal_line_core(&core.terminals, TerminalIdRequest { terminal_id }, &text).await
        };
        terminal_detach(core, terminal_id: String, client_id: String) => async move {
            detach_terminal_core(&core.terminals, TerminalClientRequest { terminal_id, client_id })
        };
        terminal_resize_attached(
            core,
            terminal_id: String,
            client_id: String,
            input_sequence: u64,
            cols: u16,
            rows: u16,
        ) => async move {
            resize_terminal_core(
                &core.terminals,
                ResizeAttachedTerminalRequest {
                    terminal_id,
                    client_id,
                    input_sequence,
                    cols,
                    rows,
                },
            )
            .await
        };
        terminal_set_attached_visible(core, terminal_id: String, client_id: String, visible: bool) => async move {
            core.terminals
                .set_attached_visible(&terminal_id, &client_id, visible)
                .map_err(AppCommandError::from)
        };
        terminal_terminate(core, terminal_id: String) => async move {
            terminate_terminal_core(&core.terminals, TerminalIdRequest { terminal_id }).await
        };
        terminal_remove_record(core, terminal_id: String) => async move {
            remove_terminal_record_core(
                &core.db.conn,
                &core.emitter,
                &core.terminals,
                TerminalIdRequest { terminal_id },
            )
            .await
        };
        terminal_capture_history(
            core,
            terminal_id: String,
            before_offset: u64,
            limit: Option<u32>,
        ) => async move {
            core.terminals
                .capture_history_page(&terminal_id, before_offset, limit)
                .await
                .map_err(AppCommandError::from)
        };
    }
    // `terminal_write_attached_raw` 入参是原始字节 + 请求头。
    crate::router::register(table, "terminal_write_attached_raw", |core, _caller, body, headers| {
        Box::pin(async move {
            let result: Result<(), AppCommandError> = async {
                let header = |name: &'static str| {
                    headers
                        .get(name)
                        .and_then(|value| value.to_str().ok())
                        .ok_or_else(|| {
                            AppCommandError::invalid_input(format!("Missing {name} header"))
                        })
                };
                let terminal_id = urlencoding::decode(header("x-berth-terminal-id")?)
                    .map_err(|_| AppCommandError::invalid_input("Invalid terminal id header"))?
                    .into_owned();
                let client_id = urlencoding::decode(header("x-berth-client-id")?)
                    .map_err(|_| {
                        AppCommandError::invalid_input("Invalid terminal client id header")
                    })?
                    .into_owned();
                let input_sequence = header("x-berth-input-sequence")?
                    .parse::<u64>()
                    .map_err(|_| AppCommandError::invalid_input("Invalid terminal input sequence"))?;
                let data = match body {
                    crate::router::InvokeBody::Raw(data) => data,
                    crate::router::InvokeBody::Json(_) => {
                        return Err(AppCommandError::invalid_input(
                            "Terminal input must use a raw IPC body",
                        ));
                    }
                };
                if data.len() > MAX_TERMINAL_INPUT_BYTES {
                    return Err(AppCommandError::invalid_input(
                        "Terminal input exceeds the 1 MiB limit",
                    ));
                }
                core.terminals
                    .write_attached(&terminal_id, &client_id, input_sequence, &data)
                    .await
                    .map(|_| ())
                    .map_err(AppCommandError::from)
            }
            .await;
            crate::router::reply(result)
        })
    });
}

#[cfg(all(test, unix))]
mod worktree_preflight_tests {
    use super::*;
    use crate::terminal::error::TerminalError;
    use crate::terminal::manager::{CreateTerminalRequest, TerminalManager};
    use berth_term_sdk::berth::Terminal;

    async fn shutdown_test_daemon(endpoint: &std::path::Path) {
        if let Ok(client) = Terminal::builder().unix_socket(endpoint).connect().await {
            // daemon 关闭时可能先断开连接再回包，收尾不把这当失败。
            let _ = client.shutdown().await;
        }
    }

    fn shell_request(command: &str, cwd: &str) -> CreateTerminalRequest {
        CreateTerminalRequest {
            terminal_id: None,
            cwd: cwd.to_string(),
            shell: Some("/bin/sh".to_string()),
            initial_command: Some(command.to_string()),
            executable: None,
            args: Vec::new(),
            folder_id: None,
            rows: 24,
            cols: 80,
            client_id: Some("client-a".to_string()),
            extra_env: None,
            temp_files: Vec::new(),
            keep_on_failed_exit: false,
        }
    }

    #[tokio::test]
    async fn worktree_terminal_decision_cancel_leaves_processes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().to_string_lossy().into_owned();
        let endpoint = dir.path().join("termd.sock");
        let manager = TerminalManager::with_test_endpoint(endpoint.clone());
        let terminal = manager
            .create(shell_request("sleep 30", &path))
            .await
            .expect("create");
        let summary = apply_worktree_terminal_decision_core(
            &manager,
            &path,
            WorktreeTerminalDecision::Cancel,
        )
        .await
        .expect("cancel");
        assert_eq!(summary.running_count, 1);
        assert_eq!(
            manager.describe(&terminal.terminal_id).await.unwrap().status,
            TerminalStatus::Running
        );
        manager
            .terminate(&terminal.terminal_id)
            .await
            .expect("cleanup terminal");
        shutdown_test_daemon(&endpoint).await;
    }

    #[tokio::test]
    async fn worktree_terminal_decision_terminate_kills_associated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().to_string_lossy().into_owned();
        let endpoint = dir.path().join("termd.sock");
        let manager = TerminalManager::with_test_endpoint(endpoint.clone());
        let terminal = manager
            .create(shell_request("sleep 30", &path))
            .await
            .expect("create");
        let summary = apply_worktree_terminal_decision_core(
            &manager,
            &path,
            WorktreeTerminalDecision::Terminate,
        )
        .await
        .expect("terminate");
        assert!(matches!(
            manager.describe(&terminal.terminal_id).await,
            Err(TerminalError::NotFound(id)) if id == terminal.terminal_id
        ));
        assert_eq!(summary.running_count, 0);
        shutdown_test_daemon(&endpoint).await;
    }

    #[tokio::test]
    async fn worktree_terminal_decision_force_keep_leaves_processes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().to_string_lossy().into_owned();
        let endpoint = dir.path().join("termd.sock");
        let manager = TerminalManager::with_test_endpoint(endpoint.clone());
        let terminal = manager
            .create(shell_request("sleep 30", &path))
            .await
            .expect("create");
        let summary = apply_worktree_terminal_decision_core(
            &manager,
            &path,
            WorktreeTerminalDecision::ForceKeep,
        )
        .await
        .expect("force keep");
        assert_eq!(summary.running_count, 1);
        assert_eq!(
            manager.describe(&terminal.terminal_id).await.unwrap().status,
            TerminalStatus::Running
        );
        manager
            .terminate(&terminal.terminal_id)
            .await
            .expect("cleanup terminal");
        shutdown_test_daemon(&endpoint).await;
    }
}

/// 桌面 Agent 启动只认 launch.js，不走 tool.json emit。
#[cfg(test)]
mod tool_asset_launch_tests {
    use super::*;

    fn agent_request(
        agent_id: &str,
        launch_inputs: Option<std::collections::BTreeMap<String, serde_json::Value>>,
    ) -> CreatePersonalTerminalRequest {
        CreatePersonalTerminalRequest {
            terminal_id: None,
            cwd: "/tmp".into(),
            shell: None,
            initial_command: None,
            executable: None,
            args: Vec::new(),
            env: HashMap::new(),
            agent_id: Some(agent_id.into()),
            agent_mode_id: None,
            agent_extra_args: Vec::new(),
            agent_capability_values: Default::default(),
            agent_launch_inputs: launch_inputs,
            provider_injection_args: Vec::new(),
            remote_env: None,
            remote_env_injection_args: Vec::new(),
            folder_id: None,
            rows: 24,
            cols: 80,
            client_id: None,
        }
    }

    fn with_temp_berth_home(test: impl FnOnce(std::path::PathBuf)) {
        use crate::tool::path::TEST_ENV_LOCK;
        let lock = TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        let dir = std::env::temp_dir().join(format!("terminal-launch-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("tools")).unwrap();
        std::env::set_var("BERTH_HOME", &dir);
        test(dir.clone());
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_launch_execs_launch_js_with_typed_inputs() {
        // 测试进程旁边没有 berth-cli 时无法解析可执行文件，跳过。
        if crate::terminal::manager::runtime::resolve_cli_binary().is_none() {
            return;
        }
        with_temp_berth_home(|dir| {
            let package = dir.join("tools/scripted");
            std::fs::create_dir_all(&package).unwrap();
            std::fs::write(package.join("launch.js"), b"export default { launch: () => 0 }").unwrap();
            let mut inputs = std::collections::BTreeMap::new();
            inputs.insert("expert".to_string(), serde_json::json!("backend"));
            inputs.insert("sandbox".to_string(), serde_json::json!("read-only"));
            let mut request = agent_request("scripted", Some(inputs));
            request.provider_injection_args =
                vec!["-c".to_string(), "model_provider=berth".to_string()];
            let (executable, args, env) = resolve_agent_launch("scripted", &request).unwrap();
            assert!(executable.is_some());
            assert_eq!(&args[..2], ["tools", "launch"]);
            let args = &args[2..];
            assert_eq!(
                std::path::Path::new(&args[0]).canonicalize().unwrap(),
                package.join("launch.js").canonicalize().unwrap()
            );
            assert_eq!(args[1], "--berth-launch-inputs");
            let payload: serde_json::Value = serde_json::from_str(&args[2]).unwrap();
            assert_eq!(
                payload,
                serde_json::json!({ "expert": "backend", "sandbox": "read-only" })
            );
            assert_eq!(&args[3..], ["-c", "model_provider=berth"]);
            assert_eq!(env.get("BERTH_LAUNCH_INPUTS").map(String::as_str), Some(args[2].as_str()));
        });
    }

    #[test]
    fn desktop_launch_requires_launch_js_even_if_tool_json_exists() {
        with_temp_berth_home(|dir| {
            let package = dir.join("tools/echo-agent");
            std::fs::create_dir_all(&package).unwrap();
            std::fs::write(
                package.join("tool.json"),
                r#"{ "protocol": "berth.tool/1", "id": "echo-agent", "identity": { "name": "Echo" } }"#,
            )
            .unwrap();
            let error =
                resolve_agent_launch("echo-agent", &agent_request("echo-agent", None)).unwrap_err();
            assert!(error.to_string().contains("no launch.js"));
            assert!(error.to_string().contains("tools/echo-agent"));
        });
    }
}
