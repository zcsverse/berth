//! 统一待办定时调度与 Agent 自动执行模块。
//!
//! 调度循环在 `services::start_todo_scheduler`：
//! - 扫描 `HubSyncEngine` 中 `SyncKind::Todo` 的 `status == open` 且 `schedule.enabled == true` 条目；
//! - 支持 `once`、`daily`、`weekly`、`cron` 到点计算与防重入/防重复触发保护；
//! - 遵循 Q-001：使用全局默认 Agent（不按 Agent id 硬编码分支），工作目录优先 `todo.project` → 当前活跃项目 → 用户主目录；
//! - 触发前写回 `last_run: { status: running }`，执行完成后写回 `last_run` 并通过 `append_log` 追加日志（绝不覆写原文），
//!   单次任务（`once`）成功自动关闭调度并标 `done`，失败保留 `open` 便于排查。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use berth_mesh::protocol::{SyncItem, SyncKind};
use berth_mesh::HubSyncEngine;
use berth_project_core::service::folder_service;
use berth_project_core::tasks::global_experts;
use berth_project_core::tasks::personal::document::{
    RunStatus, ScheduleKind, TodoLastRun, TodoSchedule, TodoStatus,
};
use berth_project_core::tasks::personal::hub::{
    self as personal_hub, item_last_run, item_schedule, item_status, item_target,
};
use berth_project_core::tasks::workspace_target::{
    resolve_effective_target, RegisteredProject, WorkspaceTarget,
};
use chrono::{
    DateTime, Datelike, Duration as ChronoDuration, Local, NaiveDate, NaiveDateTime, NaiveTime,
    TimeZone, Timelike, Utc, Weekday,
};
use serde_json::json;

use crate::commands::terminal::{create_terminal_core, CreatePersonalTerminalRequest};
use crate::db::service::agent_setting_service;
use crate::db::AppDatabase;
use crate::event_bridge::{emit_event, EventEmitter};
use crate::models::agent::AgentType;
use crate::terminal::manager::TerminalSessionManager;
use crate::terminal::protocol::TerminalStatus;

/// 待办变更时唤醒 deadline 驱动的调度器。`Notify::notify_one` 在无等待者时会保留一个 permit，
/// 调度器 tick 期间的变更不会丢失。
pub static SCHEDULER_WAKE: std::sync::LazyLock<tokio::sync::Notify> =
    std::sync::LazyLock::new(tokio::sync::Notify::new);

/// 周期定时任务（daily/weekly/cron）允许的到点捕获窗口，避免刚新建历史时刻任务时误触。
const PERIODIC_CATCHUP_SECS: i64 = 15 * 60;
/// 单次运行中任务最长等待时间（2 小时），超时自动结算为失败。
const TODO_RUN_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
/// 终端观测短暂失败的宽限时间（2 分钟）。
const OBSERVATION_GRACE: Duration = Duration::from_secs(120);
/// 有运行中待办任务时的对账间隔（2 秒快速感知 agent_signal 的 working -> idle 跃迁）。
const SETTLE_INTERVAL: Duration = Duration::from_secs(2);
/// 无活跃待办、HubSync 未配置/只读或下一次到期较远时的兜底休眠上限。
/// 待办变更由 `HubSyncEngineEvent::Change(Todo)` 与 `SCHEDULER_WAKE` 立即唤醒，不依赖短间隔轮询。
const IDLE_RECONCILE: Duration = Duration::from_secs(600);
/// 观测到 working 后，持续 idle 满 4 秒即判定执行完成。
const IDLE_AFTER_WORKING: Duration = Duration::from_secs(12);
/// 未观测到 working 时，距启动满 20 秒且持续 idle 满 5 秒即判定执行完成。
const IDLE_WITHOUT_WORKING_MIN_AGE: Duration = Duration::from_secs(20);
const IDLE_WITHOUT_WORKING_HOLD: Duration = Duration::from_secs(5);
/// 未开始 working 就卡在 attention（启动前等待人工确认）持续满 15 秒即结束转圈并提示人工处理。
const ATTENTION_BEFORE_WORKING_HOLD: Duration = Duration::from_secs(15);

/// 调度检查结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleCheck {
    /// 当前窗口已到点，应触发执行。
    Due {
        window_key: String,
        scheduled_at: DateTime<Utc>,
    },
    /// 尚未到点，返回下一次预计触发的 UTC 时间。
    Next(DateTime<Utc>),
    /// 无需再次触发（已执行过的单次任务或配置无效）。
    None,
}

/// 活跃待办执行后端：优先群组 ACP 成员（支持项目空间或全局 `routine-<id>` 静默空间），终端 Agent 兜底。
#[derive(Debug, Clone)]
pub enum TodoRunBackend {
    GroupMember {
        space_root: PathBuf,
        group_name: String,
        member: String,
        seq: u64,
    },
    Terminal {
        terminal_id: String,
        unavailable_since: Option<Instant>,
        /// 是否已观测到 Agent 进入 `working` 状态。
        saw_working: bool,
        /// 最近一次连续进入 `idle` 状态的起始时间。
        idle_since: Option<Instant>,
        /// 最近一次连续进入 `attention` 状态的起始时间。
        attention_since: Option<Instant>,
    },
}

/// 内存态活跃待办执行记录。
#[derive(Debug, Clone)]
pub struct ActiveTodoRun {
    pub backend: TodoRunBackend,
    pub window_key: String,
    pub started_at: DateTime<Utc>,
    pub schedule_kind: ScheduleKind,
    pub original_schedule: TodoSchedule,
}

/// 待办调度器进程内状态（防重入 + 活跃运行追踪）。
#[derive(Default)]
pub struct TodoSchedulerState {
    pub active: HashMap<String, ActiveTodoRun>,
    /// 记录每条待办最近一次已触发的窗口 key，防止同一窗口内重复拉起。
    pub fired_windows: HashMap<String, String>,
}

/// 解析出的执行目标（Agent 与工作目录）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionTarget {
    pub agent_id: String,
    pub cwd: PathBuf,
    pub folder_id: Option<i32>,
}

/// 执行结算结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TodoRunOutcome {
    /// 成功：`summary` 写入 `last_run.summary`；若 `log_body` 为 `Some` 则将完整 Markdown 写入 `append_log`，
    /// 否则写入 `summary`。
    Success {
        summary: String,
        log_body: Option<String>,
    },
    Failed(String),
}

/// 计算待办调度器下一次休眠时长（deadline 驱动 + 外部变更兜底）。
pub fn scheduler_sleep(engine: &HubSyncEngine, state: &TodoSchedulerState) -> Duration {
    if !state.active.is_empty() {
        return SETTLE_INTERVAL;
    }
    let status = engine.status();
    if (!status.configured && !status.local) || status.unauthorized || status.readonly {
        return IDLE_RECONCILE;
    }

    let now_local = Local::now();
    let now_utc = now_local.with_timezone(&Utc);
    let mut earliest: Option<DateTime<Utc>> = None;

    for item in engine.cached_items(SyncKind::Todo) {
        if item.deleted || item_status(&item.meta) != TodoStatus::Open {
            continue;
        }
        let Some(schedule) = item_schedule(&item.meta).filter(|s| s.enabled) else {
            continue;
        };
        let last_run = item_last_run(&item.meta);
        match evaluate_schedule(&schedule, last_run.as_ref(), now_local) {
            ScheduleCheck::Due { .. } => return Duration::from_secs(1),
            ScheduleCheck::Next(next) => {
                earliest = Some(match earliest {
                    Some(cur) if cur <= next => cur,
                    _ => next,
                });
            }
            ScheduleCheck::None => {}
        }
    }

    match earliest {
        Some(next) => (next - now_utc)
            .to_std()
            .unwrap_or(Duration::ZERO)
            .clamp(Duration::from_secs(1), IDLE_RECONCILE),
        None => IDLE_RECONCILE,
    }
}

/// 待办调度单拍：先结算正在运行的待办，再扫描并派发归属本机且已到点的定时待办。
pub async fn scheduler_tick(
    db: &AppDatabase,
    app_data_dir: &std::path::Path,
    engine: &HubSyncEngine,
    manager: &TerminalSessionManager,
    emitter: EventEmitter,
    state: &mut TodoSchedulerState,
) {
    let status = engine.status();
    if (!status.configured && !status.local) || status.unauthorized || status.readonly {
        return;
    }

    // 1. 结算所有运行中的待办任务
    settle_active_runs(engine, manager, state).await;

    // 2. 扫描待触发的定时待办
    let now_local = Local::now();
    let now_utc = now_local.with_timezone(&Utc);
    let local_device_id = resolve_local_device_id(engine, app_data_dir);
    let items = engine.cached_items(SyncKind::Todo);

    for item in items {
        if item.deleted || item_status(&item.meta) != TodoStatus::Open {
            continue;
        }
        let Some(schedule) = item_schedule(&item.meta).filter(|s| s.enabled) else {
            continue;
        };
        // 多设备防重：若指定了归属设备且非本机，严格跳过绝不重复触发。
        if !should_run_on_this_device(schedule.device_id.as_deref(), local_device_id.as_deref()) {
            continue;
        }
        if state.active.contains_key(&item.id) {
            continue;
        }

        let last_run = item_last_run(&item.meta);
        // 若持久化状态仍在 running 且未超时，禁止并发重入
        if let Some(lr) = &last_run {
            if lr.status == RunStatus::Running {
                if let Some(started) = parse_rfc3339(&lr.at) {
                    let elapsed = (now_utc - started).to_std().unwrap_or_default();
                    if elapsed < TODO_RUN_TIMEOUT {
                        continue;
                    }
                }
            }
        }

        let ScheduleCheck::Due {
            window_key,
            scheduled_at: _,
        } = evaluate_schedule(&schedule, last_run.as_ref(), now_local)
        else {
            continue;
        };

        // 进程内防重入：同一触发窗口不重复拉起
        if state
            .fired_windows
            .get(&item.id)
            .is_some_and(|prev| prev == &window_key)
        {
            continue;
        }

        dispatch_todo_run(
            db,
            app_data_dir,
            engine,
            manager,
            emitter.clone(),
            &item,
            schedule,
            window_key,
            now_utc,
            state,
        )
        .await;
    }
}

/// 按数据目录缓存本机稳定设备 ID，避免每次调度 tick 同步读盘。
/// 仅缓存成功读到的非空值；文件尚不存在或为空时不缓存，允许后续重试。
static LOCAL_DEVICE_ID_CACHE: std::sync::LazyLock<std::sync::Mutex<HashMap<PathBuf, String>>> =
    std::sync::LazyLock::new(Default::default);

fn read_cached_local_device_id(app_data_dir: &std::path::Path) -> Option<String> {
    if let Some(cached) = LOCAL_DEVICE_ID_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(app_data_dir)
        .cloned()
    {
        return Some(cached);
    }
    let path = app_data_dir.join("local-device-id");
    let loaded = std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())?;
    LOCAL_DEVICE_ID_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(app_data_dir.to_path_buf(), loaded.clone());
    Some(loaded)
}

/// 读取当前本机稳定设备 ID（与 `runtime_bridge::local_device_identity` 同一来源）。
fn resolve_local_device_id(engine: &HubSyncEngine, app_data_dir: &std::path::Path) -> Option<String> {
    if let Some(node_id) = engine.status().node_id {
        if !node_id.trim().is_empty() {
            return Some(node_id);
        }
    }
    read_cached_local_device_id(app_data_dir)
}

/// 纯函数：判断定时待办是否应在本机执行（`schedule.device_id` 存在且不等于本机时跳过）。
pub fn should_run_on_this_device(
    schedule_device_id: Option<&str>,
    local_device_id: Option<&str>,
) -> bool {
    let Some(target) = schedule_device_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    local_device_id
        .map(str::trim)
        .is_some_and(|local| local == target)
}

async fn settle_active_runs(
    engine: &HubSyncEngine,
    manager: &TerminalSessionManager,
    state: &mut TodoSchedulerState,
) {
    if state.active.is_empty() {
        return;
    }

    let now_utc = Utc::now();
    let now_inst = Instant::now();
    let todo_ids: Vec<String> = state.active.keys().cloned().collect();

    // 1. 先核对持久化状态：若 Agent 已通过 `berth todo update` 回写终态，或用户已手动清除/标 done，
    //    立刻结算收尾并移出活跃集，绝不傻等交互式终端进程退出。
    let mut remaining_ids = Vec::with_capacity(todo_ids.len());
    for todo_id in todo_ids {
        let Some(active) = state.active.get(&todo_id).cloned() else {
            continue;
        };
        match reconcile_active_from_store(engine, &todo_id, &active, now_utc).await {
            Ok(true) => {
                state.active.remove(&todo_id);
            }
            Ok(false) => {
                remaining_ids.push(todo_id);
            }
            Err(error) => {
                tracing::warn!(todo_id, %error, "failed to reconcile active todo from store");
                remaining_ids.push(todo_id);
            }
        }
    }

    if remaining_ids.is_empty() {
        return;
    }

    // 2. 仍处于 running 的任务，按群组 ACP 成员 / 终端 Agent 分别观测结算
    let has_terminal_runs = remaining_ids.iter().any(|id| {
        state
            .active
            .get(id)
            .is_some_and(|run| matches!(run.backend, TodoRunBackend::Terminal { .. }))
    });
    let terminals = if has_terminal_runs {
        manager.try_list().await
    } else {
        Ok(Vec::new())
    };

    for todo_id in remaining_ids {
        let Some(active) = state.active.get_mut(&todo_id) else {
            continue;
        };

        let elapsed = (now_utc - active.started_at).to_std().unwrap_or_default();
        let outcome = match &mut active.backend {
            TodoRunBackend::GroupMember {
                space_root,
                group_name,
                member,
                seq,
            } => match berth_group::routine_outcome_in(space_root, group_name, member, *seq) {
                Ok(Some(Ok(answer))) => {
                    let summary = first_line_summary(&answer);
                    let summary = if summary.is_empty() {
                        "execution finished".to_owned()
                    } else {
                        summary
                    };
                    let trimmed_answer = answer.trim().to_owned();
                    Some(TodoRunOutcome::Success {
                        summary,
                        log_body: (!trimmed_answer.is_empty()).then_some(trimmed_answer),
                    })
                }
                Ok(Some(Err(reason))) => Some(TodoRunOutcome::Failed(reason)),
                _ if elapsed >= TODO_RUN_TIMEOUT => {
                    if let Some((socket, env)) = manager.cli_launch() {
                        let launch = crate::berth_tasks::collaboration::CliLaunch { socket, env };
                        let _ = crate::berth_tasks::collaboration::stop_stuck_routine_in(
                            space_root.clone(),
                            group_name.clone(),
                            member.clone(),
                            *seq,
                            launch,
                        )
                        .await;
                    }
                    Some(TodoRunOutcome::Failed("scheduled todo timed out".into()))
                }
                _ => None,
            },
            TodoRunBackend::Terminal {
                terminal_id,
                unavailable_since,
                saw_working,
                idle_since,
                attention_since,
            } => {
                if elapsed >= TODO_RUN_TIMEOUT {
                    Some(TodoRunOutcome::Failed("scheduled todo timed out".into()))
                } else {
                    match &terminals {
                        Err(error) => {
                            let since = unavailable_since.get_or_insert(now_inst);
                            if now_inst.duration_since(*since) >= OBSERVATION_GRACE {
                                Some(TodoRunOutcome::Failed(format!(
                                    "terminal observation timed out: {error}"
                                )))
                            } else {
                                None
                            }
                        }
                        Ok(list) => {
                            *unavailable_since = None;
                            match list.iter().find(|t| t.terminal_id == *terminal_id) {
                                Some(item) if item.status == TerminalStatus::Running => {
                                    let sig = item.agent_signal.as_ref().map(|s| s.state.as_str());
                                    match evaluate_running_signal(
                                        sig,
                                        elapsed,
                                        saw_working,
                                        idle_since,
                                        attention_since,
                                        now_inst,
                                    ) {
                                        Some(SignalOutcome::Completed) => {
                                            Some(TodoRunOutcome::Success {
                                                summary: "execution finished".into(),
                                                log_body: None,
                                            })
                                        }
                                        Some(SignalOutcome::NeedsAttention) => {
                                            Some(TodoRunOutcome::Failed(
                                                "waiting for user input in terminal".into(),
                                            ))
                                        }
                                        None => None,
                                    }
                                }
                                Some(item) if item.status == TerminalStatus::Failed => {
                                    Some(TodoRunOutcome::Failed("agent terminal failed".into()))
                                }
                                Some(item) if item.status == TerminalStatus::Exited => {
                                    match manager.snapshot(terminal_id).await {
                                        Ok(snap) => match snap.exit_code {
                                            Some(0) => Some(TodoRunOutcome::Success {
                                                summary: "execution finished".into(),
                                                log_body: None,
                                            }),
                                            Some(code) => Some(TodoRunOutcome::Failed(format!(
                                                "agent exited with code {code}"
                                            ))),
                                            None => Some(TodoRunOutcome::Failed(
                                                "agent exited without exit code".into(),
                                            )),
                                        },
                                        Err(error) => Some(TodoRunOutcome::Failed(format!(
                                            "failed to inspect exited terminal: {error}"
                                        ))),
                                    }
                                }
                                Some(_) => None,
                                None => Some(TodoRunOutcome::Failed(
                                    "agent terminal exited unexpectedly".into(),
                                )),
                            }
                        }
                    }
                }
            }
        };

        let Some(outcome) = outcome else {
            continue;
        };

        let Some(finished) = state.active.remove(&todo_id) else {
            continue;
        };

        if let Err(error) = settle_todo_run(
            engine,
            &todo_id,
            &finished.original_schedule,
            finished.started_at,
            outcome,
            now_utc,
        )
        .await
        {
            tracing::warn!(todo_id, %error, "failed to settle scheduled todo run");
        }
    }
}

/// 基于 `descriptor.agent_signal` 的执行终态判定结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalOutcome {
    Completed,
    NeedsAttention,
}

/// 纯函数：根据终端 `agent_signal.state` 判定交互式 Agent 是否已完成或需人工介入。
///
/// 注意：部分 Agent（如 `pi` 等发 OSC 9 `Ready for input` 的工具）回答完毕后会发出 `"attention"` 信号，
/// 因此只要已经历过 `"working"`，进入 `"idle"` 或 `"attention"` 持续满 4 秒均判定为本轮完成。
pub fn evaluate_running_signal(
    signal_state: Option<&str>,
    age: Duration,
    saw_working: &mut bool,
    idle_since: &mut Option<Instant>,
    attention_since: &mut Option<Instant>,
    now: Instant,
) -> Option<SignalOutcome> {
    match signal_state {
        Some("working") => {
            *saw_working = true;
            *idle_since = None;
            *attention_since = None;
            None
        }
        Some("idle") => {
            *attention_since = None;
            let since = *idle_since.get_or_insert(now);
            let idle_for = now.duration_since(since);
            if (*saw_working && idle_for >= IDLE_AFTER_WORKING)
                || (!*saw_working
                    && age >= IDLE_WITHOUT_WORKING_MIN_AGE
                    && idle_for >= IDLE_WITHOUT_WORKING_HOLD)
            {
                Some(SignalOutcome::Completed)
            } else {
                None
            }
        }
        Some("attention") => {
            if *saw_working {
                // 已经历 working 后进入 attention（如 OSC 9 Ready for input），稳定 4 秒即判定回答完成
                *attention_since = None;
                let since = *idle_since.get_or_insert(now);
                if now.duration_since(since) >= IDLE_AFTER_WORKING {
                    Some(SignalOutcome::Completed)
                } else {
                    None
                }
            } else {
                // 尚未开始 working 就卡在 attention（如启动前权限/确认），持续 15 秒提示人工介入
                *idle_since = None;
                let since = *attention_since.get_or_insert(now);
                if now.duration_since(since) >= ATTENTION_BEFORE_WORKING_HOLD {
                    Some(SignalOutcome::NeedsAttention)
                } else {
                    None
                }
            }
        }
        _ => {
            *idle_since = None;
            *attention_since = None;
            None
        }
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let cut = text
        .char_indices()
        .nth(max_chars)
        .map(|(idx, _)| idx)
        .unwrap_or(text.len());
    text[..cut].to_owned()
}

/// 检查持久化存储中的最新待办状态：若已由 Agent MCP 回写终态、或用户已手动清除/标 done，
/// 则立刻完成收尾并返回 `Ok(true)`，使交互式终端无需退出即可结束 running。
pub async fn reconcile_active_from_store(
    engine: &HubSyncEngine,
    todo_id: &str,
    active: &ActiveTodoRun,
    now_utc: DateTime<Utc>,
) -> Result<bool, String> {
    let latest = engine
        .get_item(SyncKind::Todo, todo_id)
        .await
        .map_err(|e| e.to_string())?
        .item
        .filter(|i| !i.deleted);

    let Some(item) = latest else {
        // 待办已删除
        return Ok(true);
    };

    let current_status = item_status(&item.meta);
    let current_last_run = item_last_run(&item.meta);

    // 用户已手动清空 last_run，或手动标为 done -> 立刻停止追踪
    if current_last_run.is_none() || current_status == TodoStatus::Done {
        return Ok(true);
    }

    if let Some(lr) = current_last_run {
        if lr.status != RunStatus::Running {
            // Agent 通过 `berth todo update` 或用户手动将 last_run 改为 success/failed
            let outcome = match lr.status {
                RunStatus::Success => TodoRunOutcome::Success {
                    summary: lr
                        .summary
                        .unwrap_or_else(|| "execution finished".into()),
                    log_body: None,
                },
                RunStatus::Failed => TodoRunOutcome::Failed(
                    lr.summary
                        .unwrap_or_else(|| "scheduled execution failed".into()),
                ),
                RunStatus::Running => unreachable!(),
            };
            settle_todo_run(
                engine,
                todo_id,
                &active.original_schedule,
                active.started_at,
                outcome,
                now_utc,
            )
            .await?;
            return Ok(true);
        }
    }

    Ok(false)
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_todo_run(
    db: &AppDatabase,
    app_data_dir: &std::path::Path,
    engine: &HubSyncEngine,
    manager: &TerminalSessionManager,
    emitter: EventEmitter,
    item: &SyncItem,
    schedule: TodoSchedule,
    window_key: String,
    now_utc: DateTime<Utc>,
    state: &mut TodoSchedulerState,
) {
    let started_iso = now_utc.format("%Y-%m-%dT%H:%M:%SZ").to_string();
    // 先登记本窗口，防并发重入
    state.fired_windows.insert(item.id.clone(), window_key.clone());

    // 触发前先将 last_run 更新为 running（持久化防重入锁）
    let running_payload = json!({
        "id": item.id,
        "last_run": {
            "at": started_iso,
            "status": "running",
            "summary": ""
        }
    });
    if let Err(error) = personal_hub::run(engine, "update", &running_payload).await {
        tracing::warn!(todo_id = %item.id, %error, "failed to mark scheduled todo as running");
        return;
    }

    let project_hint = item
        .meta
        .get("project")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // 构造三级优先级解析所需的 todo.target（兼容旧 project 字符串）、expert.defaultTarget 与 globalDefaultDir
    let todo_target = item_target(&item.meta)
        .or_else(|| project_hint.and_then(WorkspaceTarget::from_legacy_project_str));

    let berth_home = crate::platform::paths::berth_home_dir();
    let candidate_expert_id = schedule
        .member
        .as_deref()
        .or(schedule.expert.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let expert_runtime = candidate_expert_id.and_then(|eid| {
        global_experts::resolve_expert_runtime(&berth_home, app_data_dir, eid).effective
    });
    let expert_default_target = expert_runtime
        .as_ref()
        .and_then(|rt| rt.default_target.clone());

    let (_, global_default_dir) =
        crate::commands::system_settings::load_global_default_dir(&db.conn).await;
    let registered_projects = load_registered_projects(db).await;

    let (cwd, matched_folder_id) = match resolve_effective_target(
        todo_target.as_ref(),
        expert_default_target.as_ref(),
        &global_default_dir,
        &registered_projects,
    ) {
        Ok(resolved) => resolved,
        Err(reason) => {
            // 逻辑项目本机缺失或目录不存在时明确报错，绝不在错误目录误跑
            let _ = settle_todo_run(
                engine,
                &item.id,
                &schedule,
                now_utc,
                TodoRunOutcome::Failed(reason),
                Utc::now(),
            )
            .await;
            return;
        }
    };

    let title = item
        .meta
        .get("title")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("Untitled todo");
    // 优先从引擎拉取最新完整正文（避免目录缓存未含 body），回退使用 cached item 的正文。
    let latest_body = engine
        .get_item(SyncKind::Todo, &item.id)
        .await
        .ok()
        .and_then(|res| res.item)
        .and_then(|full| {
            full.body
                .get("markdown")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        });
    let markdown = latest_body
        .as_deref()
        .or_else(|| item.body.get("markdown").and_then(serde_json::Value::as_str))
        .unwrap_or_default();
    let prompt = build_todo_prompt(title, markdown);

    // 路径 A（优先）：指定了 `schedule.member`，或指定了全局已配置 ACP Agent 的 `schedule.expert` -> 走静默 ACP routine，零弹窗终端。
    let acp_member = schedule
        .member
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            let eid = schedule
                .expert
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let has_agent = expert_runtime
                .as_ref()
                .and_then(|rt| rt.agent.as_deref())
                .is_some_and(|a| !a.is_empty());
            has_agent.then(|| eid.to_owned())
        });

    if let Some(member) = acp_member {
        let Some((socket, env)) = manager.cli_launch() else {
            let _ = settle_todo_run(
                engine,
                &item.id,
                &schedule,
                now_utc,
                TodoRunOutcome::Failed("Berth terminal is unavailable".into()),
                Utc::now(),
            )
            .await;
            return;
        };

        // 个人/无项目待办（以及统一全局 ACP 专家）使用全局空间下的独立 `routine-<todo_id>` 通道，不刷入日常线程列表。
        let space_root = match global_experts::ensure_global_threads_dir(app_data_dir) {
            Ok(dir) => dir,
            Err(err) => {
                let _ = settle_todo_run(
                    engine,
                    &item.id,
                    &schedule,
                    now_utc,
                    TodoRunOutcome::Failed(err.message),
                    Utc::now(),
                )
                .await;
                return;
            }
        };
        let group_name = routine_group_name(&item.id);
        let key = format!("todo:{}:{window_key}", item.id);
        match crate::berth_tasks::collaboration::routine_in(
            space_root.clone(),
            group_name.clone(),
            Some(cwd),
            member.clone(),
            prompt,
            key,
            crate::berth_tasks::collaboration::CliLaunch { socket, env },
        )
        .await
        {
            Ok(Some(seq)) => {
                let _ = personal_hub::run(
                    engine,
                    "update",
                    &json!({
                        "id": item.id,
                        "last_run": {
                            "at": started_iso,
                            "status": "running",
                            "summary": "",
                            "member": member,
                            "group_seq": seq
                        }
                    }),
                )
                .await;
                state.active.insert(
                    item.id.clone(),
                    ActiveTodoRun {
                        backend: TodoRunBackend::GroupMember {
                            space_root,
                            group_name,
                            member,
                            seq,
                        },
                        window_key,
                        started_at: now_utc,
                        schedule_kind: schedule.kind,
                        original_schedule: schedule,
                    },
                );
            }
            Ok(None) => {
                let _ = settle_todo_run(
                    engine,
                    &item.id,
                    &schedule,
                    now_utc,
                    TodoRunOutcome::Failed("group member is busy".into()),
                    Utc::now(),
                )
                .await;
            }
            Err(error) => {
                let _ = settle_todo_run(
                    engine,
                    &item.id,
                    &schedule,
                    now_utc,
                    TodoRunOutcome::Failed(error),
                    Utc::now(),
                )
                .await;
            }
        }
        return;
    }

    // 路径 B（兜底）：终端 Agent 启动
    let target = match resolve_execution_agent(
        db,
        matched_folder_id,
        cwd,
        schedule.agent_id.as_deref(),
    )
    .await
    {
        Ok(target) => target,
        Err(reason) => {
            let _ = settle_todo_run(
                engine,
                &item.id,
                &schedule,
                now_utc,
                TodoRunOutcome::Failed(reason),
                Utc::now(),
            )
            .await;
            return;
        }
    };

    // 复用启动栏契约传入专家配置（通过 launchbar.json 的 optionsFrom: "experts" 动态定位输入键，不硬编码 Agent id）
    let agent_launch_inputs = build_expert_launch_inputs(&target.agent_id, schedule.expert.as_deref());

    let mut extra_env = HashMap::new();
    extra_env.insert("BERTH_TODO_ID".into(), item.id.clone());
    // 将包含同版本 `berth` 可执行文件的目录前置到 PATH（优先 current_exe 同级目录，回退 resolve_cli_binary 所在目录），
    // 避免开发态终端内插件 `spawn("berth", ...)` 掉回旧版全局 `berth`。
    let current_exe = std::env::current_exe().ok();
    let cli_binary = crate::terminal::manager::runtime::resolve_cli_binary();
    if let Some(updated_path) = prepend_cli_dir_to_path(
        current_exe.as_deref(),
        cli_binary.as_deref(),
        std::env::var_os("PATH").as_deref(),
    ) {
        extra_env.insert("PATH".into(), updated_path);
    }

    let launch_result = create_terminal_core(
        manager,
        emitter.clone(),
        CreatePersonalTerminalRequest {
            terminal_id: None,
            cwd: target.cwd.to_string_lossy().into_owned(),
            shell: None,
            initial_command: None,
            executable: None,
            args: Vec::new(),
            env: HashMap::new(),
            agent_id: Some(target.agent_id.clone()),
            agent_mode_id: schedule.mode.clone(),
            agent_extra_args: prompt_launch_args(&prompt),
            agent_capability_values: BTreeMap::new(),
            agent_launch_inputs,
            provider_injection_args: Vec::new(),
            remote_env: None,
            remote_env_injection_args: Vec::new(),
            folder_id: target.folder_id,
            rows: 30,
            cols: 120,
            client_id: None,
        },
        Some(extra_env),
    )
    .await;

    match launch_result {
        Ok(descriptor) => {
            let terminal_id = descriptor.terminal_id;
            // 立即将实际执行的 agent_id / expert / terminal_id 写入 last_run，便于透明追踪与打开终端
            let mut running_lr = serde_json::Map::new();
            running_lr.insert("at".into(), json!(started_iso));
            running_lr.insert("status".into(), json!("running"));
            running_lr.insert("summary".into(), json!(""));
            running_lr.insert("agent_id".into(), json!(target.agent_id));
            if let Some(ref expert) = schedule.expert {
                running_lr.insert("expert".into(), json!(expert));
            }
            running_lr.insert("terminal_id".into(), json!(terminal_id));
            let _ = personal_hub::run(
                engine,
                "update",
                &json!({
                    "id": item.id,
                    "last_run": serde_json::Value::Object(running_lr)
                }),
            )
            .await;

            // 广播事件通知前端在工作区直接打开该终端 Tab，让用户实时看到执行过程
            emit_event(
                &emitter,
                "todo://run-launched",
                json!({
                    "todoId": item.id,
                    "title": title,
                    "terminalId": terminal_id,
                    "agentId": target.agent_id,
                    "expert": schedule.expert,
                    "folderId": target.folder_id
                }),
            );

            state.active.insert(
                item.id.clone(),
                ActiveTodoRun {
                    backend: TodoRunBackend::Terminal {
                        terminal_id,
                        unavailable_since: None,
                        saw_working: false,
                        idle_since: None,
                        attention_since: None,
                    },
                    window_key,
                    started_at: now_utc,
                    schedule_kind: schedule.kind,
                    original_schedule: schedule,
                },
            );
        }
        Err(error) => {
            let _ = settle_todo_run(
                engine,
                &item.id,
                &schedule,
                now_utc,
                TodoRunOutcome::Failed(format!("failed to launch agent: {error}")),
                Utc::now(),
            )
            .await;
        }
    }
}

/// 优先寻找 `current_exe` 父目录（其次 `cli_binary` 父目录）中真正包含 `berth` 可执行文件的目录，
/// 并将其前置到 `PATH`，确保终端内插件 `spawn("berth", ...)` 命中同版本二进制。
fn prepend_cli_dir_to_path(
    current_exe: Option<&std::path::Path>,
    cli_binary: Option<&std::path::Path>,
    current_path: Option<&std::ffi::OsStr>,
) -> Option<String> {
    #[cfg(windows)]
    const BIN_NAME: &str = "berth.exe";
    #[cfg(not(windows))]
    const BIN_NAME: &str = "berth";

    let dir = [current_exe, cli_binary]
        .into_iter()
        .flatten()
        .filter_map(|p| p.parent())
        .find(|d| d.join(BIN_NAME).is_file())?
        .to_path_buf();

    let mut dirs = vec![dir.clone()];
    if let Some(existing) = current_path {
        for p in std::env::split_paths(existing) {
            if p != dir {
                dirs.push(p);
            }
        }
    }
    std::env::join_paths(dirs)
        .ok()
        .and_then(|os| os.into_string().ok())
}

fn first_line_summary(markdown: &str) -> String {
    let first = markdown
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    let cleaned = first
        .trim_start_matches(['#', '-', '*', '>', ' '])
        .trim();
    truncate_chars(cleaned, 120)
}

/// 按 Berth 启动栏契约构造专家启动输入：读取 `tools/<agent_id>/launchbar.json` 中
/// `optionsFrom == "experts"` 声明的输入键，绝不按 Agent id 硬编码分支。
fn build_expert_launch_inputs(
    agent_id: &str,
    expert: Option<&str>,
) -> Option<BTreeMap<String, serde_json::Value>> {
    let expert_id = expert.map(str::trim).filter(|s| !s.is_empty())?;
    let tool_dir = crate::tool::path::cli_tools_directory().join(agent_id);
    let key = berth_tool_core::paths::expert_input(&tool_dir)?;
    let mut map = BTreeMap::new();
    map.insert(key, json!(expert_id));
    Some(map)
}

/// 定时提示词内联用户正文的最大字符数（超出时按字符边界截断）。
const MAX_PROMPT_BODY_CHARS: usize = 8000;

/// 剥离正文末尾的 `## Execution Log` 历史执行记录，仅保留用户自己编写的正文内容。
fn strip_trailing_execution_log(markdown: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let Some(pos) = lines
        .iter()
        .rposition(|line| line.trim() == "## Execution Log")
    else {
        return normalized.trim().to_owned();
    };
    let is_trailing_log = lines[pos + 1..].iter().all(|line| {
        let t = line.trim();
        !t.starts_with("## ") || t == "## Execution Log"
    });
    if is_trailing_log {
        lines[..pos].join("\n").trim().to_owned()
    } else {
        normalized.trim().to_owned()
    }
}

/// 构造发给 Agent 的干净提示词（零多余系统废话）：
/// - 剔除正文末尾的 `## Execution Log` 历史记录；
/// - 若正文非空：首行已包含标题时直接发送正文，否则发送 `{title}\n\n{body}`；
/// - 若正文为空：直接发送 `{title}`；
/// - 超出 8000 字符按 char 边界安全截断。
pub fn build_todo_prompt(title: &str, markdown: &str) -> String {
    let clean_title = title.trim();
    let user_body = strip_trailing_execution_log(markdown);
    let combined = if user_body.is_empty() {
        clean_title.to_owned()
    } else {
        let first_line = user_body.lines().next().unwrap_or_default().trim();
        if clean_title.is_empty() || first_line.contains(clean_title) {
            user_body
        } else {
            format!("{clean_title}\n\n{user_body}")
        }
    };
    truncate_chars(&combined, MAX_PROMPT_BODY_CHARS)
}

/// 结算定时待办执行结果：
/// - 尊重 Agent 通过 `berth todo update` 自行回写的终态与日志（避免重复追加）；
/// - 否则由调度器补写 `last_run` 并通过 `append_log` 追加简洁记录（绝不覆写原文）；
/// - 单次任务（`once`）执行成功后自动关闭调度（`schedule.enabled = false`）并标记 `status = done`；
/// - 单次任务失败则标记 `last_run.status = failed`，保留 `status = open` 方便排查。
pub async fn settle_todo_run(
    engine: &HubSyncEngine,
    todo_id: &str,
    original_schedule: &TodoSchedule,
    started_at: DateTime<Utc>,
    outcome: TodoRunOutcome,
    finished_at: DateTime<Utc>,
) -> Result<(), String> {
    let latest = engine
        .get_item(SyncKind::Todo, todo_id)
        .await
        .map_err(|e| e.to_string())?
        .item
        .filter(|i| !i.deleted);

    let Some(latest_item) = latest else {
        return Ok(());
    };

    let current_last_run = item_last_run(&latest_item.meta);
    let agent_already_reported = current_last_run.as_ref().is_some_and(|lr| {
        lr.status != RunStatus::Running
            && parse_rfc3339(&lr.at).is_some_and(|ts| ts >= started_at)
    });

    let effective_success = match (&outcome, &current_last_run) {
        (_, Some(lr)) if agent_already_reported => lr.status == RunStatus::Success,
        (TodoRunOutcome::Success { .. }, _) => true,
        (TodoRunOutcome::Failed(_), _) => false,
    };

    let mut patch = serde_json::Map::new();
    patch.insert("id".into(), json!(todo_id));

    if !agent_already_reported {
        let finished_iso = finished_at.format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let (run_status, summary, log_entry) = match outcome {
            TodoRunOutcome::Success { summary, log_body } => {
                let entry = log_body.unwrap_or_else(|| summary.clone());
                (RunStatus::Success, summary, entry)
            }
            TodoRunOutcome::Failed(msg) => (RunStatus::Failed, msg.clone(), msg),
        };
        patch.insert(
            "last_run".into(),
            json!({
                "at": finished_iso,
                "status": run_status.as_str(),
                "summary": summary
            }),
        );
        patch.insert("append_log".into(), json!(log_entry));
    }

    // 单次定时任务收尾：执行成功时仅关闭 schedule.enabled（防止重复触发），
    // 绝不擅自把待办 status 标为 done——验收与勾选完成永远留给用户自己。
    if original_schedule.kind == ScheduleKind::Once && effective_success {
        let mut disabled = item_schedule(&latest_item.meta).unwrap_or_else(|| original_schedule.clone());
        if disabled.enabled {
            disabled.enabled = false;
            patch.insert(
                "schedule".into(),
                serde_json::to_value(disabled).unwrap_or(serde_json::Value::Null),
            );
        }
    }

    // 仅在有实际变更字段时写入，避免无谓递增 revision
    if patch.len() > 1 {
        personal_hub::run(engine, "update", &serde_json::Value::Object(patch)).await?;
    }
    Ok(())
}

/// 生成全局空间中独立的待办 routine 群键（`routine-<sanitized_id>`，不超过 64 字符），不混入日常对话线程列表。
pub fn routine_group_name(todo_id: &str) -> String {
    let clean: String = todo_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .take(54)
        .collect();
    let suffix = clean.trim_matches('-');
    if suffix.is_empty() {
        "routine-todo".to_owned()
    } else {
        format!("routine-{suffix}")
    }
}

/// 读取本机已登记项目表并附带 git origin remote（用于 `WorkspaceTarget::Project` 跨设备匹配）。
async fn load_registered_projects(db: &AppDatabase) -> Vec<RegisteredProject> {
    let folders = folder_service::list_folders(&db.conn)
        .await
        .unwrap_or_default();
    folders
        .into_iter()
        .map(|f| {
            let git_remote = read_git_origin_remote(std::path::Path::new(&f.path));
            RegisteredProject {
                id: f.id,
                name: f.name,
                path: f.path,
                git_remote,
            }
        })
        .collect()
}

/// 轻量读取项目 `.git/config` 中的 `origin` URL（不拉起子进程）。
fn read_git_origin_remote(dir: &std::path::Path) -> Option<String> {
    let config_path = dir.join(".git").join("config");
    let text = std::fs::read_to_string(config_path).ok()?;
    let mut in_origin = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_origin = trimmed.eq_ignore_ascii_case("[remote \"origin\"]");
            continue;
        }
        if in_origin {
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim().eq_ignore_ascii_case("url") {
                    let url = v.trim();
                    if !url.is_empty() {
                        return Some(url.to_owned());
                    }
                }
            }
        }
    }
    None
}

/// 解析终端兜底通道所用的默认 Agent（不按 Agent id 硬编码分支）。
async fn resolve_execution_agent(
    db: &AppDatabase,
    matched_folder_id: Option<i32>,
    cwd: PathBuf,
    schedule_agent_id: Option<&str>,
) -> Result<ExecutionTarget, String> {
    let available_tools = crate::tool::asset_repository::list_tool_asset_ids();
    let folder_default = match matched_folder_id {
        Some(fid) => folder_service::get_folder_by_id(&db.conn, fid)
            .await
            .ok()
            .flatten()
            .and_then(|detail| detail.default_agent_type)
            .map(|a| a.as_str().to_owned()),
        None => None,
    };

    let db_enabled_agents: Vec<String> = agent_setting_service::list(&db.conn)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|row| row.enabled)
        .filter_map(|row| serde_json::from_str::<AgentType>(&row.agent_type).ok())
        .map(|a| a.as_str().to_owned())
        .collect();

    let agent_id = select_default_agent(
        schedule_agent_id,
        folder_default.as_deref(),
        &db_enabled_agents,
        &available_tools,
    )
    .ok_or_else(|| "No enabled agent available for scheduled todo".to_owned())?;

    Ok(ExecutionTarget {
        agent_id,
        cwd,
        folder_id: matched_folder_id,
    })
}

/// 纯函数：按优先级选出可用 Agent（`schedule.agent_id` → 项目默认 → 全局启用排序 → 已启用工具首位），不硬编码任何具体 Agent id。
fn select_default_agent(
    schedule_agent_id: Option<&str>,
    folder_default: Option<&str>,
    enabled_agents_in_order: &[String],
    available_tools: &[String],
) -> Option<String> {
    let is_available = |id: &str| available_tools.is_empty() || available_tools.iter().any(|t| t == id);

    if let Some(id) = schedule_agent_id
        .map(str::trim)
        .filter(|id| !id.is_empty() && is_available(id))
    {
        return Some(id.to_owned());
    }
    if let Some(id) = folder_default.filter(|id| !id.is_empty() && is_available(id)) {
        return Some(id.to_owned());
    }
    if let Some(id) = enabled_agents_in_order
        .iter()
        .find(|id| !id.is_empty() && is_available(id))
    {
        return Some(id.clone());
    }
    available_tools.first().cloned()
}

fn prompt_launch_args(prompt: &str) -> Vec<String> {
    if prompt.starts_with('-') {
        vec!["--".to_owned(), prompt.to_owned()]
    } else {
        vec![prompt.to_owned()]
    }
}

/// 核心到点计算：根据 `schedule`、`last_run` 与当前本地时间判断是否到点或计算下一次触发时间。
pub fn evaluate_schedule(
    schedule: &TodoSchedule,
    last_run: Option<&TodoLastRun>,
    now_local: DateTime<Local>,
) -> ScheduleCheck {
    if !schedule.enabled {
        return ScheduleCheck::None;
    }
    let at = schedule.at.trim();
    if at.is_empty() {
        return ScheduleCheck::None;
    }
    let now_utc = now_local.with_timezone(&Utc);
    let last_run_at = last_run.and_then(|lr| parse_rfc3339(&lr.at));

    match schedule.kind {
        ScheduleKind::Once => eval_once(at, last_run_at, now_utc),
        ScheduleKind::Daily => eval_daily(at, last_run_at, now_local),
        ScheduleKind::Weekly => eval_weekly(at, last_run_at, now_local),
        ScheduleKind::Cron => eval_cron(at, last_run_at, now_local),
    }
}

fn eval_once(
    at: &str,
    last_run_at: Option<DateTime<Utc>>,
    now_utc: DateTime<Utc>,
) -> ScheduleCheck {
    let Some(target_utc) = parse_once_datetime(at) else {
        return ScheduleCheck::None;
    };
    if now_utc < target_utc {
        return ScheduleCheck::Next(target_utc);
    }
    // 该单次窗口已经触发过（无论成功、失败或运行中）均不再重复触发
    if last_run_at.is_some_and(|lr| lr >= target_utc) {
        return ScheduleCheck::None;
    }
    ScheduleCheck::Due {
        window_key: format!("once:{}", target_utc.timestamp()),
        scheduled_at: target_utc,
    }
}

fn eval_daily(
    at: &str,
    last_run_at: Option<DateTime<Utc>>,
    now_local: DateTime<Local>,
) -> ScheduleCheck {
    let Some(time) = parse_clock_time(at) else {
        return ScheduleCheck::None;
    };
    let today = now_local.date_naive();
    let Some(today_dt) = resolve_local_datetime(today, time) else {
        return ScheduleCheck::None;
    };
    let today_utc = today_dt.with_timezone(&Utc);
    let now_utc = now_local.with_timezone(&Utc);

    if now_utc < today_utc {
        return ScheduleCheck::Next(today_utc);
    }

    let elapsed_secs = (now_utc - today_utc).num_seconds();
    let already_ran = last_run_at.is_some_and(|lr| lr >= today_utc);
    if !already_ran && elapsed_secs <= PERIODIC_CATCHUP_SECS {
        return ScheduleCheck::Due {
            window_key: format!("daily:{}", today_dt.format("%Y-%m-%dT%H:%M")),
            scheduled_at: today_utc,
        };
    }

    // 否则等待明天同一时刻
    let tomorrow = today.succ_opt().unwrap_or(today);
    resolve_local_datetime(tomorrow, time)
        .map(|dt| ScheduleCheck::Next(dt.with_timezone(&Utc)))
        .unwrap_or(ScheduleCheck::None)
}

fn eval_weekly(
    at: &str,
    last_run_at: Option<DateTime<Utc>>,
    now_local: DateTime<Local>,
) -> ScheduleCheck {
    let Some((target_weekday, time)) = parse_weekly_spec(at) else {
        return ScheduleCheck::None;
    };
    let today = now_local.date_naive();
    let now_utc = now_local.with_timezone(&Utc);

    if today.weekday() == target_weekday {
        if let Some(today_dt) = resolve_local_datetime(today, time) {
            let today_utc = today_dt.with_timezone(&Utc);
            if now_utc < today_utc {
                return ScheduleCheck::Next(today_utc);
            }
            let elapsed_secs = (now_utc - today_utc).num_seconds();
            let already_ran = last_run_at.is_some_and(|lr| lr >= today_utc);
            if !already_ran && elapsed_secs <= PERIODIC_CATCHUP_SECS {
                return ScheduleCheck::Due {
                    window_key: format!("weekly:{}", today_dt.format("%Y-%m-%dT%H:%M")),
                    scheduled_at: today_utc,
                };
            }
        }
    }

    // 计算下一个匹配星期几的日期
    let cur_num = today.weekday().num_days_from_monday() as i64;
    let dst_num = target_weekday.num_days_from_monday() as i64;
    let mut delta = (dst_num - cur_num).rem_euclid(7);
    if delta == 0 {
        delta = 7;
    }
    let next_date = today + ChronoDuration::days(delta);
    resolve_local_datetime(next_date, time)
        .map(|dt| ScheduleCheck::Next(dt.with_timezone(&Utc)))
        .unwrap_or(ScheduleCheck::None)
}

fn eval_cron(
    expr: &str,
    last_run_at: Option<DateTime<Utc>>,
    now_local: DateTime<Local>,
) -> ScheduleCheck {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return ScheduleCheck::None;
    }

    let current_minute_naive = now_local
        .date_naive()
        .and_hms_opt(now_local.hour(), now_local.minute(), 0)
        .unwrap_or_else(|| now_local.naive_local());

    // 1. 向回检查宽限窗口内（含当前分钟）最近的匹配槽位
    let lookback_mins = PERIODIC_CATCHUP_SECS / 60;
    for offset in 0..=lookback_mins {
        let candidate = current_minute_naive - ChronoDuration::minutes(offset);
        if cron_matches_naive(&parts, candidate) {
            if let Some(slot_local) = resolve_local_naive(candidate) {
                let slot_utc = slot_local.with_timezone(&Utc);
                if last_run_at.is_none_or(|lr| lr < slot_utc) {
                    return ScheduleCheck::Due {
                        window_key: format!("cron:{}", slot_utc.timestamp()),
                        scheduled_at: slot_utc,
                    };
                }
            }
            break;
        }
    }

    // 2. 向后搜索下一次触发时间（最多扫描 366 天，跳过不匹配的日期和小时以保持极速）
    let mut cursor = current_minute_naive + ChronoDuration::minutes(1);
    let limit = current_minute_naive + ChronoDuration::days(366);
    while cursor <= limit {
        if !cron_field_matches(parts[3], cursor.month(), 1, 12)
            || !cron_field_matches(parts[2], cursor.day(), 1, 31)
            || !cron_dow_matches(parts[4], cursor.weekday().num_days_from_sunday())
        {
            let next_day = cursor.date().succ_opt();
            match next_day.and_then(|d| d.and_hms_opt(0, 0, 0)) {
                Some(dt) => cursor = dt,
                None => break,
            }
            continue;
        }
        if !cron_field_matches(parts[1], cursor.hour(), 0, 23) {
            cursor += ChronoDuration::hours(1);
            if let Some(dt) = cursor.date().and_hms_opt(cursor.hour(), 0, 0) {
                cursor = dt;
            }
            continue;
        }
        if cron_field_matches(parts[0], cursor.minute(), 0, 59) {
            if let Some(next_local) = resolve_local_naive(cursor) {
                return ScheduleCheck::Next(next_local.with_timezone(&Utc));
            }
        }
        cursor += ChronoDuration::minutes(1);
    }

    ScheduleCheck::None
}

fn cron_matches_naive(parts: &[&str], dt: NaiveDateTime) -> bool {
    cron_field_matches(parts[0], dt.minute(), 0, 59)
        && cron_field_matches(parts[1], dt.hour(), 0, 23)
        && cron_field_matches(parts[2], dt.day(), 1, 31)
        && cron_field_matches(parts[3], dt.month(), 1, 12)
        && cron_dow_matches(parts[4], dt.weekday().num_days_from_sunday())
}

fn cron_dow_matches(field: &str, dow_sun0: u32) -> bool {
    if field == "*" {
        return true;
    }
    if dow_sun0 == 0 {
        cron_field_matches(field, 0, 0, 7) || cron_field_matches(field, 7, 0, 7)
    } else {
        cron_field_matches(field, dow_sun0, 0, 7)
    }
}

fn cron_field_matches(field: &str, value: u32, min: u32, max: u32) -> bool {
    if field == "*" {
        return true;
    }
    for part in field.split(',') {
        let (range_part, step) = match part.split_once('/') {
            Some((r, s)) => {
                let Ok(step) = s.parse::<u32>() else {
                    continue;
                };
                if step == 0 {
                    continue;
                }
                (r, step)
            }
            None => (part, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let (Ok(a), Ok(b)) = (a.parse::<u32>(), b.parse::<u32>()) else {
                continue;
            };
            (a, b)
        } else {
            let Ok(single) = range_part.parse::<u32>() else {
                continue;
            };
            (single, single)
        };
        if value >= start && value <= end && (value - start).is_multiple_of(step) {
            return true;
        }
    }
    false
}

fn parse_rfc3339(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn parse_once_datetime(at: &str) -> Option<DateTime<Utc>> {
    let trimmed = at.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
    ] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return resolve_local_naive(naive).map(|dt| dt.with_timezone(&Utc));
        }
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        let time = NaiveTime::from_hms_opt(9, 0, 0)?;
        return resolve_local_datetime(date, time).map(|dt| dt.with_timezone(&Utc));
    }
    None
}

fn parse_clock_time(raw: &str) -> Option<NaiveTime> {
    let trimmed = raw.trim();
    for fmt in ["%H:%M:%S", "%H:%M"] {
        if let Ok(t) = NaiveTime::parse_from_str(trimmed, fmt) {
            return Some(t);
        }
    }
    None
}

fn parse_weekly_spec(raw: &str) -> Option<(Weekday, NaiveTime)> {
    let mut tokens = raw.split_whitespace();
    let day_token = tokens.next()?.to_ascii_lowercase();
    let weekday = match day_token.as_str() {
        "mon" | "monday" | "1" | "周一" => Weekday::Mon,
        "tue" | "tues" | "tuesday" | "2" | "周二" => Weekday::Tue,
        "wed" | "wednesday" | "3" | "周三" => Weekday::Wed,
        "thu" | "thur" | "thursday" | "4" | "周四" => Weekday::Thu,
        "fri" | "friday" | "5" | "周五" => Weekday::Fri,
        "sat" | "saturday" | "6" | "周六" => Weekday::Sat,
        "sun" | "sunday" | "0" | "7" | "周日" => Weekday::Sun,
        _ => return None,
    };
    let time = match tokens.next() {
        Some(t) => parse_clock_time(t)?,
        None => NaiveTime::from_hms_opt(9, 0, 0)?,
    };
    Some((weekday, time))
}

fn resolve_local_datetime(date: NaiveDate, time: NaiveTime) -> Option<DateTime<Local>> {
    resolve_local_naive(date.and_time(time))
}

fn resolve_local_naive(naive: NaiveDateTime) -> Option<DateTime<Local>> {
    Local
        .from_local_datetime(&naive)
        .earliest()
        .or_else(|| Local.from_local_datetime(&naive).latest())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local_at(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> DateTime<Local> {
        let naive = NaiveDate::from_ymd_opt(y, m, d)
            .unwrap()
            .and_hms_opt(hh, mm, 0)
            .unwrap();
        resolve_local_naive(naive).unwrap()
    }

    #[test]
    fn once_schedule_fires_once_and_blocks_duplicate_after_last_run() {
        let schedule = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-16 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };

        // 08:59 尚未到点 -> Next
        let before = local_at(2026, 12, 16, 8, 59);
        assert!(matches!(
            evaluate_schedule(&schedule, None, before),
            ScheduleCheck::Next(_)
        ));

        // 09:00 到点 -> Due
        let on_time = local_at(2026, 12, 16, 9, 0);
        let due = evaluate_schedule(&schedule, None, on_time);
        assert!(matches!(due, ScheduleCheck::Due { .. }));

        // 进程重启后已有 last_run >= target -> 不再重复触发
        let already_ran = TodoLastRun {
            at: on_time.with_timezone(&Utc).to_rfc3339(),
            status: RunStatus::Failed,
            summary: Some("failed".into()),
            agent_id: None,
            expert: None,
            terminal_id: None,
            member: None,
            group_seq: None,
        };
        assert_eq!(
            evaluate_schedule(&schedule, Some(&already_ran), local_at(2026, 12, 16, 9, 5)),
            ScheduleCheck::None
        );
    }

    #[test]
    fn daily_weekly_and_cron_schedules_evaluate_accurately() {
        // Daily: 09:00
        let daily = TodoSchedule {
            kind: ScheduleKind::Daily,
            at: "09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        let now_due = local_at(2026, 12, 16, 9, 5);
        assert!(matches!(
            evaluate_schedule(&daily, None, now_due),
            ScheduleCheck::Due { .. }
        ));
        // 已运行过今天窗口 -> 等明天
        let ran_today = TodoLastRun {
            at: local_at(2026, 12, 16, 9, 1).with_timezone(&Utc).to_rfc3339(),
            status: RunStatus::Success,
            summary: None,
            agent_id: None,
            expert: None,
            terminal_id: None,
            member: None,
            group_seq: None,
        };
        assert!(matches!(
            evaluate_schedule(&daily, Some(&ran_today), now_due),
            ScheduleCheck::Next(_)
        ));
        // 超过宽限窗口（例如下午 15:00 新建每日 09:00）-> 不误触，等明天
        assert!(matches!(
            evaluate_schedule(&daily, None, local_at(2026, 12, 16, 15, 0)),
            ScheduleCheck::Next(_)
        ));

        // Weekly: 2026-12-16 是周三
        let weekly = TodoSchedule {
            kind: ScheduleKind::Weekly,
            at: "wed 10:30".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(matches!(
            evaluate_schedule(&weekly, None, local_at(2026, 12, 16, 10, 32)),
            ScheduleCheck::Due { .. }
        ));
        assert!(matches!(
            evaluate_schedule(&weekly, None, local_at(2026, 12, 17, 10, 32)),
            ScheduleCheck::Next(_)
        ));

        // Cron: 每天 09:15
        let cron = TodoSchedule {
            kind: ScheduleKind::Cron,
            at: "15 9 * * *".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(matches!(
            evaluate_schedule(&cron, None, local_at(2026, 12, 16, 9, 15)),
            ScheduleCheck::Due { .. }
        ));
        assert!(matches!(
            evaluate_schedule(&cron, None, local_at(2026, 12, 16, 9, 14)),
            ScheduleCheck::Next(_)
        ));
    }

    #[test]
    fn default_agent_selection_prefers_schedule_agent_and_has_no_hardcoded_ids() {
        let available = vec![
            "agent_alpha".to_owned(),
            "agent_beta".to_owned(),
            "agent_gamma".to_owned(),
        ];
        let enabled = vec!["agent_beta".to_owned(), "agent_alpha".to_owned()];

        // schedule.agent_id 最高优先
        assert_eq!(
            select_default_agent(Some("agent_gamma"), Some("agent_alpha"), &enabled, &available),
            Some("agent_gamma".to_owned())
        );
        // schedule.agent_id 不可用时降级到项目默认
        assert_eq!(
            select_default_agent(Some("disabled_agent"), Some("agent_alpha"), &enabled, &available),
            Some("agent_alpha".to_owned())
        );
        assert_eq!(
            select_default_agent(None, Some("agent_alpha"), &enabled, &available),
            Some("agent_alpha".to_owned())
        );
        assert_eq!(
            select_default_agent(None, None, &enabled, &available),
            Some("agent_beta".to_owned())
        );
        assert_eq!(
            select_default_agent(None, None, &[], &available),
            Some("agent_alpha".to_owned())
        );
        assert_eq!(select_default_agent(None, None, &[], &[]), None);
    }

    #[tokio::test]
    async fn settle_once_success_disables_schedule_keeps_open_and_appends_log() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let schedule = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-16 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        let created = personal_hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "自动巡检日志",
                "schedule": schedule,
                "markdown": "请检查错误日志，保留这段原文。"
            }),
        )
        .await
        .unwrap();
        let todo_id = created["id"].as_str().unwrap().to_owned();
        let started = Utc::now();

        // 模拟触发前写入 running
        personal_hub::run(
            &engine,
            "update",
            &json!({
                "id": todo_id,
                "last_run": {
                    "at": started.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                    "status": "running",
                    "summary": ""
                }
            }),
        )
        .await
        .unwrap();

        settle_todo_run(
            &engine,
            &todo_id,
            &schedule,
            started,
            TodoRunOutcome::Success {
                summary: "巡检通过，无异常".into(),
                log_body: None,
            },
            started + ChronoDuration::seconds(30),
        )
        .await
        .unwrap();

        let after = personal_hub::run(&engine, "read", &json!({ "id": todo_id }))
            .await
            .unwrap();
        // 单次定时成功只关调度，绝不擅自标 done
        assert_eq!(after["status"], "open");
        assert_eq!(after["schedule"]["enabled"], false);
        assert_eq!(after["last_run"]["status"], "success");
        assert_eq!(after["last_run"]["summary"], "巡检通过，无异常");
        let md = after["markdown"].as_str().unwrap();
        assert!(md.starts_with("请检查错误日志，保留这段原文。"));
        assert!(md.contains("巡检通过，无异常"));
    }

    #[tokio::test]
    async fn settle_once_failure_keeps_open_and_records_failed_log() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let schedule = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-16 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        let created = personal_hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "失败排查测试",
                "schedule": schedule,
                "markdown": "原始正文不可改写"
            }),
        )
        .await
        .unwrap();
        let todo_id = created["id"].as_str().unwrap().to_owned();
        let started = Utc::now();

        settle_todo_run(
            &engine,
            &todo_id,
            &schedule,
            started,
            TodoRunOutcome::Failed("agent exited with code 1".into()),
            started + ChronoDuration::seconds(10),
        )
        .await
        .unwrap();

        let after = personal_hub::run(&engine, "read", &json!({ "id": todo_id }))
            .await
            .unwrap();
        // 失败必须保留 open 方便排查
        assert_eq!(after["status"], "open");
        assert_eq!(after["last_run"]["status"], "failed");
        let md = after["markdown"].as_str().unwrap();
        assert!(md.starts_with("原始正文不可改写"));
        assert!(md.contains("failed: agent exited with code 1"));
    }

    #[tokio::test]
    async fn settle_respects_agent_self_report_without_duplicating_log() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let schedule = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-16 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        let created = personal_hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "Agent自主回写",
                "schedule": schedule,
                "markdown": "原文内容"
            }),
        )
        .await
        .unwrap();
        let todo_id = created["id"].as_str().unwrap().to_owned();
        let started = Utc::now();

        // 模拟 Agent 执行期间自己运行 `berth todo update` 回写了 success 和 append_log
        let reported_at = started + ChronoDuration::seconds(20);
        personal_hub::run(
            &engine,
            "update",
            &json!({
                "id": todo_id,
                "last_run": {
                    "at": reported_at.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                    "status": "success",
                    "summary": "Agent已完成修复"
                },
                "append_log": "Agent已完成修复"
            }),
        )
        .await
        .unwrap();

        // 调度器在终端退出时结算：不得重复追加第二条日志，且自动完成单次收尾
        settle_todo_run(
            &engine,
            &todo_id,
            &schedule,
            started,
            TodoRunOutcome::Success {
                summary: "scheduled execution completed".into(),
                log_body: None,
            },
            started + ChronoDuration::seconds(25),
        )
        .await
        .unwrap();

        let after = personal_hub::run(&engine, "read", &json!({ "id": todo_id }))
            .await
            .unwrap();
        assert_eq!(after["status"], "open");
        assert_eq!(after["schedule"]["enabled"], false);
        assert_eq!(after["last_run"]["summary"], "Agent已完成修复");
        let md = after["markdown"].as_str().unwrap();
        assert_eq!(md.matches("## Execution Log").count(), 1);
        assert!(!md.contains("scheduled execution completed"));
    }

    #[tokio::test]
    async fn reconcile_active_from_store_settles_immediately_when_mcp_reports_success() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let schedule = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-16 09:00".into(),
            enabled: true,
            agent_id: Some("claude_code".into()),
            expert: Some("berth-dev".into()),
            mode: Some("bypass".into()),
            member: None,
            device_id: None,
            device_name: None,
        };
        let created = personal_hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "交互终端防假死测试",
                "schedule": schedule,
                "markdown": "原文不动"
            }),
        )
        .await
        .unwrap();
        let todo_id = created["id"].as_str().unwrap().to_owned();
        let started = Utc::now();

        // 1. 调度器写入 running + terminal_id/agent_id/expert
        personal_hub::run(
            &engine,
            "update",
            &json!({
                "id": todo_id,
                "last_run": {
                    "at": started.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                    "status": "running",
                    "summary": "",
                    "agent_id": "claude_code",
                    "expert": "berth-dev",
                    "terminal_id": "term-live-1"
                }
            }),
        )
        .await
        .unwrap();

        let active = ActiveTodoRun {
            backend: TodoRunBackend::Terminal {
                terminal_id: "term-live-1".into(),
                unavailable_since: None,
                saw_working: false,
                idle_since: None,
                attention_since: None,
            },
            window_key: "once:1".into(),
            started_at: started,
            schedule_kind: ScheduleKind::Once,
            original_schedule: schedule.clone(),
        };

        // 仍在 running 时，不提前结算
        assert!(
            !reconcile_active_from_store(&engine, &todo_id, &active, started + ChronoDuration::seconds(5))
                .await
                .unwrap()
        );

        // 2. 交互式终端仍存活，但 Agent 调用 `berth todo update` 回写了 success
        let reported_at = started + ChronoDuration::seconds(15);
        personal_hub::run(
            &engine,
            "update",
            &json!({
                "id": todo_id,
                "last_run": {
                    "at": reported_at.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                    "status": "success",
                    "summary": "已修复并验证通过"
                },
                "append_log": "已修复并验证通过"
            }),
        )
        .await
        .unwrap();

        // 3. 下一拍对账立刻返回 true（移出 active），自动收尾单次任务并保留 terminal_id
        assert!(
            reconcile_active_from_store(&engine, &todo_id, &active, started + ChronoDuration::seconds(16))
                .await
                .unwrap()
        );

        let after = personal_hub::run(&engine, "read", &json!({ "id": todo_id }))
            .await
            .unwrap();
        assert_eq!(after["status"], "open");
        assert_eq!(after["schedule"]["enabled"], false);
        assert_eq!(after["last_run"]["status"], "success");
        assert_eq!(after["last_run"]["terminal_id"], "term-live-1");
        assert_eq!(after["last_run"]["agent_id"], "claude_code");
        assert_eq!(after["last_run"]["expert"], "berth-dev");
    }

    #[tokio::test]
    async fn reconcile_active_from_store_clears_when_user_manually_resets_last_run() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let schedule = TodoSchedule {
            kind: ScheduleKind::Daily,
            at: "09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        let created = personal_hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "手动停止测试",
                "schedule": schedule
            }),
        )
        .await
        .unwrap();
        let todo_id = created["id"].as_str().unwrap().to_owned();
        let started = Utc::now();

        personal_hub::run(
            &engine,
            "update",
            &json!({
                "id": todo_id,
                "last_run": {
                    "at": started.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                    "status": "running",
                    "summary": ""
                }
            }),
        )
        .await
        .unwrap();

        // 用户在界面手动清空 last_run
        personal_hub::run(&engine, "update", &json!({ "id": todo_id, "last_run": null }))
            .await
            .unwrap();

        let active = ActiveTodoRun {
            backend: TodoRunBackend::Terminal {
                terminal_id: "term-live-2".into(),
                unavailable_since: None,
                saw_working: false,
                idle_since: None,
                attention_since: None,
            },
            window_key: "daily:1".into(),
            started_at: started,
            schedule_kind: ScheduleKind::Daily,
            original_schedule: schedule,
        };

        assert!(
            reconcile_active_from_store(&engine, &todo_id, &active, started + ChronoDuration::seconds(5))
                .await
                .unwrap()
        );
    }

    #[test]
    fn build_todo_prompt_is_clean_with_zero_boilerplate() {
        // 1. 常规标题 + 正文（剥离尾部 Execution Log，零系统废话）
        let body = "请帮我排查登录接口 500 报错：\n- 检查 auth.rs\n- 补一条单测\n\n## Execution Log\n- [2026-12-15T09:00:00Z] failed: 上次网络超时";
        let prompt = build_todo_prompt("修复登录报错", body);
        assert_eq!(
            prompt,
            "修复登录报错\n\n请帮我排查登录接口 500 报错：\n- 检查 auth.rs\n- 补一条单测"
        );
        assert!(!prompt.contains("todo_read"));
        assert!(!prompt.contains("todo_update"));
        assert!(!prompt.contains("Scheduled Berth todo"));

        // 2. 正文首行已含标题时直接发正文不重复
        let dup = build_todo_prompt("每日英语单词", "# 每日英语单词\n整理 10 个核心词汇");
        assert_eq!(dup, "# 每日英语单词\n整理 10 个核心词汇");

        // 3. 正文为空时直接发标题
        assert_eq!(build_todo_prompt("总结今日新闻", ""), "总结今日新闻");

        // 4. 超 8000 字符按 char 边界安全截断
        let long_body = "中".repeat(MAX_PROMPT_BODY_CHARS + 50);
        let truncated = build_todo_prompt("", &long_body);
        assert_eq!(truncated.chars().count(), MAX_PROMPT_BODY_CHARS);
    }

    #[test]
    fn agent_signal_working_to_idle_and_attention_transitions() {
        let t0 = Instant::now();
        let mut saw_working = false;
        let mut idle_since = None;
        let mut attention_since = None;

        // working -> 标记 saw_working
        assert_eq!(
            evaluate_running_signal(
                Some("working"),
                Duration::from_secs(2),
                &mut saw_working,
                &mut idle_since,
                &mut attention_since,
                t0,
            ),
            None
        );
        assert!(saw_working);

        // idle 第 0 秒未满 4 秒
        assert_eq!(
            evaluate_running_signal(
                Some("idle"),
                Duration::from_secs(5),
                &mut saw_working,
                &mut idle_since,
                &mut attention_since,
                t0 + Duration::from_secs(3),
            ),
            None
        );
        // idle 持续满 4 秒 -> Completed
        assert_eq!(
            evaluate_running_signal(
                Some("idle"),
                Duration::from_secs(9),
                &mut saw_working,
                &mut idle_since,
                &mut attention_since,
                t0 + Duration::from_secs(16),
            ),
            Some(SignalOutcome::Completed)
        );

        // 未观测到 working 时，距启动满 20 秒且持续 idle 满 5 秒 -> Completed
        let mut saw2 = false;
        let mut idle2 = None;
        let mut attn2 = None;
        assert_eq!(
            evaluate_running_signal(
                Some("idle"),
                Duration::from_secs(20),
                &mut saw2,
                &mut idle2,
                &mut attn2,
                t0,
            ),
            None
        );
        assert_eq!(
            evaluate_running_signal(
                Some("idle"),
                Duration::from_secs(25),
                &mut saw2,
                &mut idle2,
                &mut attn2,
                t0 + Duration::from_secs(5),
            ),
            Some(SignalOutcome::Completed)
        );

        // 已经历 working 后进入 attention（如 pi 发 OSC 9 Ready for input），持续 4 秒 -> Completed
        let mut saw3 = true;
        let mut idle3 = None;
        let mut attn3 = None;
        assert_eq!(
            evaluate_running_signal(
                Some("attention"),
                Duration::from_secs(10),
                &mut saw3,
                &mut idle3,
                &mut attn3,
                t0,
            ),
            None
        );
        assert_eq!(
            evaluate_running_signal(
                Some("attention"),
                Duration::from_secs(22),
                &mut saw3,
                &mut idle3,
                &mut attn3,
                t0 + Duration::from_secs(12),
            ),
            Some(SignalOutcome::Completed)
        );

        // 未经历 working 就卡在 attention（启动前等待确认），持续 15 秒 -> NeedsAttention
        let mut saw4 = false;
        let mut idle4 = None;
        let mut attn4 = None;
        assert_eq!(
            evaluate_running_signal(
                Some("attention"),
                Duration::from_secs(5),
                &mut saw4,
                &mut idle4,
                &mut attn4,
                t0,
            ),
            None
        );
        assert_eq!(
            evaluate_running_signal(
                Some("attention"),
                Duration::from_secs(20),
                &mut saw4,
                &mut idle4,
                &mut attn4,
                t0 + Duration::from_secs(15),
            ),
            Some(SignalOutcome::NeedsAttention)
        );
    }

    #[test]
    fn resolve_cwd_follows_three_tier_priority_and_rejects_missing_project() {
        let home_dir = tempfile::tempdir().unwrap();
        let repo_dir = tempfile::tempdir().unwrap();
        let projects = vec![RegisteredProject {
            id: 7,
            name: "berth-dev".into(),
            path: repo_dir.path().to_string_lossy().into_owned(),
            git_remote: Some("https://github.com/org/berth-dev.git".into()),
        }];

        // 1. 均未指定 -> 落到 globalDefaultDir（不落到代码仓）
        let (cwd_none, fid_none) =
            resolve_effective_target(None, None, home_dir.path(), &projects).unwrap();
        assert_eq!(cwd_none, home_dir.path());
        assert_eq!(fid_none, None);

        // 2. todo 未指定、专家有 defaultTarget -> 继承专家目标
        let expert_target = WorkspaceTarget::Project {
            name: "berth-dev".into(),
            git_remote: None,
        };
        let (cwd_exp, fid_exp) =
            resolve_effective_target(None, Some(&expert_target), home_dir.path(), &projects)
                .unwrap();
        assert_eq!(cwd_exp, repo_dir.path());
        assert_eq!(fid_exp, Some(7));

        // 3. 逻辑项目本机缺失 -> 明确报错，不在错误目录误跑
        let missing = WorkspaceTarget::Project {
            name: "mac-only-repo".into(),
            git_remote: None,
        };
        assert!(resolve_effective_target(Some(&missing), None, home_dir.path(), &projects).is_err());
    }

    #[test]
    fn multi_device_guard_skips_other_devices_and_formats_routine_group() {
        assert!(should_run_on_this_device(None, Some("node-a")));
        assert!(should_run_on_this_device(Some("node-a"), Some("node-a")));
        assert!(!should_run_on_this_device(Some("node-b"), Some("node-a")));
        assert!(!should_run_on_this_device(Some("node-b"), None));

        assert_eq!(routine_group_name("abc-123"), "routine-abc-123");
        assert!(routine_group_name("todo/with spaces!").starts_with("routine-"));
    }

    #[tokio::test]
    async fn settle_group_member_writes_full_markdown_keeps_open_and_preserves_member_meta() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let schedule = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-16 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: Some("reviewer".into()),
            device_id: None,
            device_name: None,
        };
        let created = personal_hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "群组专家巡检",
                "schedule": schedule,
                "markdown": "请检查最近提交的潜在风险"
            }),
        )
        .await
        .unwrap();
        let todo_id = created["id"].as_str().unwrap().to_owned();
        let started = Utc::now();

        // 模拟群组 ACP 派发后写入 running + member + group_seq
        personal_hub::run(
            &engine,
            "update",
            &json!({
                "id": todo_id,
                "last_run": {
                    "at": started.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                    "status": "running",
                    "summary": "",
                    "member": "reviewer",
                    "group_seq": 88
                }
            }),
        )
        .await
        .unwrap();

        let answer = "# 巡检结论\n\n- 未发现严重风险\n- 建议补充 1 条边界测试";
        settle_todo_run(
            &engine,
            &todo_id,
            &schedule,
            started,
            TodoRunOutcome::Success {
                summary: first_line_summary(answer),
                log_body: Some(answer.to_owned()),
            },
            started + ChronoDuration::seconds(12),
        )
        .await
        .unwrap();

        let after = personal_hub::run(&engine, "read", &json!({ "id": todo_id }))
            .await
            .unwrap();
        assert_eq!(after["status"], "open");
        assert_eq!(after["schedule"]["enabled"], false);
        assert_eq!(after["last_run"]["status"], "success");
        assert_eq!(after["last_run"]["summary"], "巡检结论");
        assert_eq!(after["last_run"]["member"], "reviewer");
        assert_eq!(after["last_run"]["group_seq"], 88);
        let md = after["markdown"].as_str().unwrap();
        assert!(md.starts_with("请检查最近提交的潜在风险"));
        assert!(md.contains("- 未发现严重风险\n- 建议补充 1 条边界测试"));
    }

    #[test]
    fn prepend_cli_dir_to_path_puts_current_cli_first_without_duplicates() {
        let debug_dir = tempfile::tempdir().unwrap();
        let binaries_dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let bin_name = "berth.exe";
        #[cfg(not(windows))]
        let bin_name = "berth";

        // 模拟开发态：current_exe 同级目录有 `berth`，binaries 目录只有 `berth-cli-x86_64-...`
        std::fs::write(debug_dir.path().join(bin_name), b"").unwrap();
        let current_exe = debug_dir.path().join("berth-desktop-host");
        let sidecar = binaries_dir.path().join("berth-cli-x86_64-unknown-linux-gnu");
        std::fs::write(&sidecar, b"").unwrap();

        let existing = std::env::join_paths([
            PathBuf::from("/home/demo/.local/bin"),
            debug_dir.path().to_path_buf(),
            PathBuf::from("/usr/bin"),
        ])
        .unwrap();
        let updated =
            prepend_cli_dir_to_path(Some(&current_exe), Some(&sidecar), Some(&existing)).unwrap();
        let parts: Vec<PathBuf> = std::env::split_paths(&updated).collect();
        assert_eq!(
            parts,
            vec![
                debug_dir.path().to_path_buf(),
                PathBuf::from("/home/demo/.local/bin"),
                PathBuf::from("/usr/bin"),
            ]
        );
    }

    #[tokio::test]
    async fn scheduler_sleep_uses_long_idle_reconcile_and_short_settle_when_active() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let mut state = TodoSchedulerState::default();

        // 无任何定时待办时返回 600s 长休眠
        assert_eq!(scheduler_sleep(&engine, &state), IDLE_RECONCILE);

        // 添加一条遥远未来的定时待办，休眠上限仍为 600s
        let far_future = (Local::now() + ChronoDuration::hours(5))
            .format("%Y-%m-%d %H:%M")
            .to_string();
        let schedule = TodoSchedule {
            kind: ScheduleKind::Once,
            at: far_future,
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        personal_hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "远期定时待办",
                "schedule": schedule.clone(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(scheduler_sleep(&engine, &state), IDLE_RECONCILE);

        // 存在活跃运行中的待办时，切换到 2s 结算间隔
        state.active.insert(
            "todo-1".into(),
            ActiveTodoRun {
                backend: TodoRunBackend::Terminal {
                    terminal_id: "term-1".into(),
                    unavailable_since: None,
                    saw_working: false,
                    idle_since: None,
                    attention_since: None,
                },
                window_key: "once:2026-12-16".into(),
                started_at: Utc::now(),
                schedule_kind: ScheduleKind::Once,
                original_schedule: schedule,
            },
        );
        assert_eq!(scheduler_sleep(&engine, &state), SETTLE_INTERVAL);
    }

    #[test]
    fn resolve_local_device_id_retries_until_present_then_caches() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();

        // 文件尚不存在时返回 None，且不写入负缓存
        assert_eq!(resolve_local_device_id(&engine, dir.path()), None);

        // 写入空内容仍允许继续重试
        let id_path = dir.path().join("local-device-id");
        std::fs::write(&id_path, "   \n").unwrap();
        assert_eq!(resolve_local_device_id(&engine, dir.path()), None);

        // 写入有效设备 ID 后读取成功并进入缓存
        std::fs::write(&id_path, "dev-node-42\n").unwrap();
        assert_eq!(
            resolve_local_device_id(&engine, dir.path()).as_deref(),
            Some("dev-node-42")
        );

        // 删除底层文件后仍直接命中缓存，证明后续 tick 不再同步读盘
        std::fs::remove_file(&id_path).unwrap();
        assert_eq!(
            resolve_local_device_id(&engine, dir.path()).as_deref(),
            Some("dev-node-42")
        );
    }
}
