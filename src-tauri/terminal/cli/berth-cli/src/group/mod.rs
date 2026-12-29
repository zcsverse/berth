//! `berth group`：专家对话的内部命令，不给人用。
//!
//! - `watch`：专家对话的后台进程，由宿主与 `berth_group` 按需拉起；
//! - `hook <事件>`：Agent 的 hook 调用，插件的 hook 配置已指向它，命令名不改。

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;

use berth_group::{Ctx, Hook};
use berth_project_core::tasks::global_experts::is_global_threads_dir;
use clap::{Parser, Subcommand};
use serde_json::{json, Value};

/// 本 CLI 的可执行文件；拿不到时退回 PATH 上的 `berth`。
fn cli_path() -> PathBuf {
    berth_group::current_exe().unwrap_or_else(|| PathBuf::from("berth"))
}

#[derive(Debug, Parser)]
#[command(name = "berth group")]
struct GroupArgs {
    /// 专家对话的数据目录。
    #[arg(long, value_name = "PATH")]
    workspace: Option<PathBuf>,
    #[command(subcommand)]
    command: GroupCommand,
}

#[derive(Debug, Subcommand)]
enum GroupCommand {
    /// 后台进程：成员的进程与送达。
    Watch {
        /// 旧版拉起时带的参数，现在只有全局对话。
        #[arg(long, hide = true)]
        global: bool,
    },
    /// Agent 的 hook 调用：`session-start` / `turn-start` / `turn-end` / `attention` / `idle`，stdin 为 hook JSON。
    /// 不输出、总是成功退出（hook 的输出会进 Agent 上下文，失败可能拦住 Agent）。
    Hook { event: String },
}

/// 返回进程退出码。
pub(crate) fn run(args: &[OsString], socket: Option<PathBuf>, gui: Option<&OsString>) -> i32 {
    let argv = std::iter::once(OsString::from("berth group")).chain(args.iter().cloned());
    let parsed = GroupArgs::try_parse_from(argv).unwrap_or_else(|error| error.exit());
    match parsed.command {
        GroupCommand::Hook { event } => {
            hook(&event, gui);
            0
        }
        GroupCommand::Watch { .. } => {
            // 升级前拉起的项目群组进程会换成新程序接着跑：项目群组已删，直接退出。
            let Some(root) = parsed.workspace.filter(|root| is_global_threads_dir(root)) else {
                return 0;
            };
            match Ctx::new(&root, socket, gui.cloned(), cli_path()) {
                Ok(ctx) => {
                    berth_group::watch(&ctx);
                    0
                }
                Err(error) => {
                    eprintln!("berth: {}", error.message);
                    1
                }
            }
        }
    }
}

/// hook JSON 的上限：最终回答可能很长，但不该无界读。
const HOOK_INPUT_MAX: u64 = 4 << 20;

/// `berth group hook <事件>`：把状态写回 Agent 所在终端（`BERTH_AGENT_TTY`，launch.js 导出），
/// 再唤醒 GUI 立即重读（终端状态点）。任何失败都静默。
fn hook(event: &str, gui: Option<&OsString>) {
    let Some(event) = Hook::parse(event) else {
        return;
    };
    let mut raw = String::new();
    let _ = std::io::stdin()
        .take(HOOK_INPUT_MAX)
        .read_to_string(&mut raw);
    let payload: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    if let (Some(signal), Some(tty)) = (
        berth_group::hook_signal(event, &payload),
        std::env::var_os("BERTH_AGENT_TTY").filter(|tty| !tty.is_empty()),
    ) {
        if let Ok(mut tty) = std::fs::OpenOptions::new().write(true).open(tty) {
            let _ = tty.write_all(signal.as_bytes());
        }
    }
    if matches!(event, Hook::SessionStart | Hook::TurnStart) {
        remember_session(&payload);
    }
    if event == Hook::TurnEnd {
        settle_todo_on_turn_end(&payload);
    }
    let _ = crate::gui_client::agent_changed(gui);
}

/// 把会话 id 记到所在终端，「这个终端里的 Agent 在做什么」才查得到会话。专家对话的成员没有终端，不记。
fn remember_session(payload: &Value) {
    let in_terminal = std::env::var_os("BERTH_AGENT_TTY").is_some_and(|tty| !tty.is_empty());
    if !in_terminal {
        return;
    }
    let id = payload["session_id"].as_str().unwrap_or_default();
    if let Some(manifest) = std::env::var_os(berth_plugin_api::agent::LAUNCH_MANIFEST_ENV) {
        let _ = berth_tool_core::experts::record_session(std::path::Path::new(&manifest), id);
    }
    let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
        return;
    };
    // hook 会拦着 Agent，记不上就算了。
    let _ = rt.block_on(async {
        let record = crate::workspace_terminal::record_agent_session(id);
        tokio::time::timeout(std::time::Duration::from_secs(2), record).await
    });
}

/// 定时待办拉起的 Agent 触发统一 `turn-end` hook 时，静默回写纯净 Markdown 回复并结束 `running`。
fn settle_todo_on_turn_end(payload: &Value) {
    let Some(todo_id) = std::env::var("BERTH_TODO_ID")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let Ok(data_dir) = crate::hub::resolve_client_data_dir(None) else {
        return;
    };
    let Ok(engine) = berth_mesh::HubSyncEngine::open(&data_dir, Default::default()) else {
        return;
    };
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    rt.block_on(async {
        let _ = settle_todo_from_turn_end(&engine, &todo_id, payload).await;
    });
}

/// 从 `turn-end` hook JSON 中读取 `last_assistant_message` 并结算处于 `running` 态的定时待办：
/// - 仅在当前 `last_run.status == running` 时结算（后续人工在同一终端多轮对话不再重复刷屏）；
/// - 完整纯净 Markdown 回复经 `append_log` 追加到 `## Execution Log`，绝不覆盖用户原文；
/// - 单次定时（`once`）仅关闭 `schedule.enabled = false`，绝不擅自把待办 `status` 标为 `done`。
pub(crate) async fn settle_todo_from_turn_end(
    engine: &berth_mesh::HubSyncEngine,
    todo_id: &str,
    payload: &Value,
) -> Result<bool, String> {
    use berth_mesh::protocol::SyncKind;
    use berth_project_core::tasks::personal::document::{RunStatus, ScheduleKind};
    use berth_project_core::tasks::personal::hub::{self as personal_hub, item_last_run, item_schedule};

    let item = engine
        .get_item(SyncKind::Todo, todo_id)
        .await
        .map_err(|e| e.to_string())?
        .item
        .filter(|i| !i.deleted);
    let Some(item) = item else {
        return Ok(false);
    };

    // 仅在首次定时执行仍处于 running 状态时结算，避免用户后续追问反复改写待办
    let is_running = item_last_run(&item.meta)
        .is_some_and(|lr| lr.status == RunStatus::Running);
    if !is_running {
        return Ok(false);
    }

    let reply = payload
        .get("last_assistant_message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let summary = reply
        .map(first_line_summary)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "execution finished".to_owned());

    let now_iso = berth_project_core::tasks::personal::now_utc_iso();
    let mut patch = serde_json::Map::new();
    patch.insert("id".into(), json!(todo_id));
    patch.insert(
        "last_run".into(),
        json!({
            "at": now_iso,
            "status": "success",
            "summary": summary
        }),
    );
    if let Some(full_reply) = reply {
        patch.insert("append_log".into(), json!(full_reply));
    }
    // 单次任务执行成功后只关定时，不改 status（保持 open 由用户自己勾选完成）
    if let Some(mut sched) = item_schedule(&item.meta) {
        if sched.kind == ScheduleKind::Once && sched.enabled {
            sched.enabled = false;
            patch.insert(
                "schedule".into(),
                serde_json::to_value(sched).unwrap_or(Value::Null),
            );
        }
    }

    personal_hub::run(engine, "update", &Value::Object(patch)).await?;
    Ok(true)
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
    if cleaned.chars().count() <= 120 {
        return cleaned.to_owned();
    }
    let cut = cleaned
        .char_indices()
        .nth(120)
        .map(|(idx, _)| idx)
        .unwrap_or(cleaned.len());
    cleaned[..cut].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn turn_end_settles_running_todo_with_full_markdown_and_ignores_followup_chat() {
        let dir = tempfile::tempdir().unwrap();
        let engine = berth_mesh::HubSyncEngine::open(dir.path(), Default::default()).unwrap();

        let created = berth_project_core::tasks::personal::hub::run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "每日英语词汇",
                "schedule": {
                    "kind": "once",
                    "at": "2026-12-16 09:00",
                    "enabled": true,
                    "agent_id": "pi"
                },
                "markdown": "请整理 2 个核心词汇"
            }),
        )
        .await
        .unwrap();
        let todo_id = created["id"].as_str().unwrap().to_owned();

        // 模拟调度器触发时写入 running + agent_id + terminal_id
        berth_project_core::tasks::personal::hub::run(
            &engine,
            "update",
            &json!({
                "id": todo_id,
                "last_run": {
                    "at": "2026-12-16T09:00:00Z",
                    "status": "running",
                    "summary": "",
                    "agent_id": "pi",
                    "terminal_id": "term-pi-1"
                }
            }),
        )
        .await
        .unwrap();

        // 1. 首次 turn-end 携带纯净多行 Markdown 回复
        let reply = "# 今日词汇\n\n1. **resilient** — 有韧性的\n2. **pragmatic** — 务实的";
        let settled = settle_todo_from_turn_end(
            &engine,
            &todo_id,
            &json!({ "last_assistant_message": reply }),
        )
        .await
        .unwrap();
        assert!(settled);

        let after = berth_project_core::tasks::personal::hub::run(
            &engine,
            "read",
            &json!({ "id": todo_id }),
        )
        .await
        .unwrap();
        // 单次关定时，但绝不擅自改 status 为 done
        assert_eq!(after["status"], "open");
        assert_eq!(after["schedule"]["enabled"], false);
        assert_eq!(after["last_run"]["status"], "success");
        assert_eq!(after["last_run"]["summary"], "今日词汇");
        assert_eq!(after["last_run"]["agent_id"], "pi");
        assert_eq!(after["last_run"]["terminal_id"], "term-pi-1");
        let md = after["markdown"].as_str().unwrap();
        assert!(md.starts_with("请整理 2 个核心词汇"));
        assert!(md.contains("1. **resilient** — 有韧性的\n2. **pragmatic** — 务实的"));

        // 2. 后续用户在同一终端继续聊天触发 turn-end：不再重复覆写/刷屏
        let second = settle_todo_from_turn_end(
            &engine,
            &todo_id,
            &json!({ "last_assistant_message": "这是后续追问的回复" }),
        )
        .await
        .unwrap();
        assert!(!second);

        let after2 = berth_project_core::tasks::personal::hub::run(
            &engine,
            "read",
            &json!({ "id": todo_id }),
        )
        .await
        .unwrap();
        assert_eq!(after2["markdown"], after["markdown"]);
        assert_eq!(after2["last_run"]["summary"], "今日词汇");
    }
}
