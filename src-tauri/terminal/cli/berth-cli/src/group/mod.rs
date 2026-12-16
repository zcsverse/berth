//! `berth group`：参数解析与输出；逻辑全在 `berth_group`（与 GUI 群组视图共用）。
//! 这里只提供调用方身份（CLI 自身路径）。

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use berth_group::{Ctx, Hook, SpawnRequest};
use berth_project_core::tasks::TaskResult;
use clap::{Parser, Subcommand};
use serde_json::{json, Value};

/// 启动提示的群组段落（`berth guide --brief`）。
pub(crate) fn brief_lines(cwd: &Path) -> Option<String> {
    berth_group::brief_lines(cwd)
}

/// 本 CLI 的可执行文件；拿不到时退回 PATH 上的 `berth`。
fn cli_path() -> PathBuf {
    berth_group::current_exe().unwrap_or_else(|| PathBuf::from("berth"))
}

#[derive(Debug, Parser)]
#[command(name = "berth group")]
pub(crate) struct GroupArgs {
    /// 失败时在 stderr 输出机器可读的 JSON 错误。
    #[arg(long, global = true)]
    json: bool,
    /// 在这个目录（项目或其 worktree）上执行；缺省为当前目录。
    #[arg(long, global = true, value_name = "PATH")]
    workspace: Option<PathBuf>,
    #[command(subcommand)]
    command: GroupCommand,
}

#[derive(Debug, Subcommand)]
enum GroupCommand {
    /// 项目启动预设（`.berth/presets.json`）摘要，配合 `spawn --preset`。
    #[command(hide = true)]
    Presets,
    /// 读 `--after` 之后的事件；`--to` 只看发给自己和发给所有人的。
    Read {
        name: String,
        #[arg(long, default_value_t = 0)]
        after: u64,
        #[arg(long)]
        to: Option<String>,
    },
    /// 在群的 ACP 成员：Agent、目录、专家、会话 id、是否在答、是否交给了终端。
    Who { name: String },
    /// 群列表：各群的键、显示名、目录与成员。
    Ls,
    /// 新建群：成员的 Agent 在 `--cwd`（本空间的主项目或 worktree，缺省主项目）运行。
    Create {
        name: String,
        /// 显示名。
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        cwd: Option<PathBuf>,
    },
    /// 改群的显示名（群键不变）；不给 `--title` 改回群键。
    Rename {
        name: String,
        #[arg(long)]
        title: Option<String>,
    },
    /// 删除群（`main` 不能删）：成员进程停掉，账本删掉。
    Delete { name: String },
    /// 改群设置：`--cwd` 群目录（`--main-dir` 改回主项目）。
    Settings {
        name: String,
        #[arg(long, conflicts_with = "main_dir")]
        cwd: Option<PathBuf>,
        #[arg(long)]
        main_dir: bool,
    },
    /// 以 ACP 方式入群（不占终端）：`--acp` 为插件 id，须声明 `agent.acp`；`--as` 为成员名，缺省为 `--expert`。
    /// Agent 在群目录运行；给了 `--cwd` 须与群目录一致（换目录用 `settings --cwd` 或另建群）。
    Join {
        name: String,
        #[arg(long = "as", default_value = "")]
        as_name: String,
        #[arg(long, value_name = "AGENT")]
        acp: String,
        /// 成员的专家。
        #[arg(long)]
        expert: Option<String>,
        /// 核对群目录（不一致时报错）。
        #[arg(long)]
        cwd: Option<PathBuf>,
    },
    /// 应答 ACP 成员的审批请求：`<请求 seq> <选项 id>`，不给选项即取消。
    Approve {
        name: String,
        request: u64,
        option: Option<String>,
    },
    /// 管理 ACP 成员：`stop` 停下这一轮，`new` 下一条消息开新会话，`leave` 移出群（会话保留），
    /// `handoff` 把会话交给终端（输出里有会话 id，在终端里用它打开），`return` 交回群里。
    Member {
        name: String,
        member: String,
        #[arg(value_parser = ["stop", "new", "leave", "handoff", "return"])]
        action: String,
        /// `handoff`：打开会话的终端。
        #[arg(long)]
        terminal: Option<String>,
    },
    /// 派发 worker：以 ACP 成员在主目录或指定 worktree（`<群>` 写目录名）入群，任务作为第一条消息；消息都在项目群。
    Spawn {
        name: String,
        /// 派发者（缺省 lead）。
        #[arg(long = "as")]
        as_name: Option<String>,
        /// worker 的显示名（成员名是它的专家）。
        #[arg(long = "name", default_value = "")]
        worker: String,
        #[arg(long)]
        agent: Option<String>,
        /// worker 的专家（群成员都是专家）；预设或 `--input` 已选专家时可省。
        #[arg(long)]
        expert: Option<String>,
        #[arg(long)]
        preset: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        task: Option<String>,
        /// 额外启动输入 `键=值`，可重复。
        #[arg(long)]
        input: Vec<String>,
        #[arg(long)]
        text: String,
    },
    /// 发消息；`--to` 是 ACP 成员时由后台进程发给它（忙时排队）。
    Post {
        name: String,
        #[arg(long = "as", default_value = "")]
        as_name: String,
        #[arg(long)]
        text: String,
        #[arg(long)]
        to: Option<String>,
        #[arg(long)]
        idempotency_key: Option<String>,
    },
    /// 任务契约升版并通知在岗成员。
    #[command(hide = true)]
    Spec {
        name: String,
        #[arg(long = "as", default_value = "")]
        as_name: String,
        #[arg(long)]
        note: String,
        /// 契约所属任务（slug 或任务目录名）。
        #[arg(long)]
        task: String,
    },
    /// 向主管申请变更契约。
    #[command(hide = true)]
    Change {
        name: String,
        #[arg(long = "as", default_value = "")]
        as_name: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        text: String,
    },
    /// 后台进程：ACP 成员的进程与送达、git 记录（由其他命令按需拉起）。
    #[command(hide = true)]
    Watch {
        /// 监听全局对话线程空间（`core.data_dir/global/threads/`）。
        #[arg(long)]
        global: bool,
    },
    /// Agent 的 hook 调用：`session-start` / `turn-start` / `turn-end` / `attention` / `idle`，stdin 为 hook JSON。
    /// 不输出、总是成功退出（hook 的输出会进 Agent 上下文，失败可能拦住 Agent）。
    #[command(hide = true)]
    Hook { event: String },
    /// 专家与它们在项目群里的成员数（`berth project . expert`）。
    #[command(hide = true)]
    Expert {
        #[command(subcommand)]
        command: ExpertCommand,
    },
}

#[derive(Debug, Subcommand)]
enum ExpertCommand {
    /// 全部专家：id、名字、在群里的成员数。
    Ls,
    /// 一个专家：它在群里的各个成员。
    Show { id: String },
}

fn execute(ctx: &Ctx, command: GroupCommand) -> TaskResult<Value> {
    match command {
        GroupCommand::Presets => berth_group::presets(ctx),
        GroupCommand::Read { name, after, to } => {
            berth_group::read(ctx, &name, after, to.as_deref())
        }
        GroupCommand::Who { name } => berth_group::who(ctx, &name),
        GroupCommand::Ls => berth_group::groups(ctx),
        GroupCommand::Create { name, title, cwd } => {
            berth_group::create_group(ctx, &name, title.as_deref(), cwd.as_deref())
        }
        GroupCommand::Rename { name, title } => {
            berth_group::rename_group(ctx, &name, title.as_deref())
        }
        GroupCommand::Delete { name } => berth_group::delete_group(ctx, &name),
        GroupCommand::Settings {
            name,
            cwd,
            main_dir,
        } => {
            let cwd = if main_dir {
                Some(None)
            } else {
                cwd.as_deref().map(Some)
            };
            berth_group::configure_group(ctx, &name, cwd)
        }
        GroupCommand::Join {
            name,
            as_name,
            acp,
            expert,
            cwd,
        } => {
            if let Some(cwd) = cwd {
                berth_group::check_dir(ctx, &name, &cwd)?;
            }
            let inputs = expert
                .map(|expert| ("expert".to_owned(), json!(expert)))
                .into_iter()
                .collect();
            berth_group::join_acp(ctx, &name, Some(&as_name), &acp, inputs, None)
        }
        GroupCommand::Approve {
            name,
            request,
            option,
        } => berth_group::approve(ctx, &name, request, option),
        GroupCommand::Member {
            name,
            member,
            action,
            terminal,
        } => berth_group::control(ctx, &name, &member, &action, terminal),
        GroupCommand::Spawn {
            name,
            as_name,
            worker,
            agent,
            expert,
            preset,
            branch,
            task,
            input,
            text,
        } => berth_group::spawn(
            ctx,
            SpawnRequest {
                group: name,
                lead: as_name.unwrap_or_default(),
                worker,
                agent,
                expert,
                preset,
                branch,
                task,
                inputs: input,
                text,
            },
        ),
        GroupCommand::Post {
            name,
            as_name,
            text,
            to,
            idempotency_key,
        } => berth_group::post(ctx, &name, &as_name, &text, to, None, idempotency_key),
        GroupCommand::Spec {
            name,
            as_name,
            note,
            task,
        } => berth_group::spec(ctx, &name, &as_name, &note, &task),
        GroupCommand::Change {
            name,
            as_name,
            to,
            text,
        } => berth_group::change(ctx, &name, &as_name, &to, &text),
        GroupCommand::Expert { command } => match command {
            ExpertCommand::Ls => berth_group::experts(ctx, None),
            ExpertCommand::Show { id } => berth_group::experts(ctx, Some(&id)),
        },
        GroupCommand::Watch { .. } => {
            berth_group::watch(ctx);
            Ok(json!({"stopped": true}))
        }
        GroupCommand::Hook { .. } => unreachable!("hook runs before execute"),
    }
}

/// berth group 子命令入口：返回进程退出码（0 成功、2 工作流错误、1 I/O 错误）。
pub(crate) fn run(args: &[OsString], socket: Option<PathBuf>, gui: Option<&OsString>) -> i32 {
    let mut argv = vec![OsString::from("berth group")];
    argv.extend(args.iter().cloned());
    let parsed = match GroupArgs::try_parse_from(argv) {
        Ok(parsed) => parsed,
        Err(error) => error.exit(),
    };
    // 优先使用显式传入的 `--workspace`（避免 dev 实例的 `~/.berth-dev/global/threads` 被 `--global` 覆写成 `~/.berth`）。
    let workspace = if let Some(explicit) = parsed.workspace.clone() {
        explicit
    } else if matches!(parsed.command, GroupCommand::Watch { global: true }) {
        let data_dir = crate::hub::resolve_client_data_dir(None)
            .unwrap_or_else(|_| berth_tool_core::paths::berth_home_dir());
        berth_project_core::tasks::global_experts::ensure_global_threads_dir(&data_dir)
            .unwrap_or_else(|_| {
                berth_project_core::tasks::global_experts::global_threads_dir(&data_dir)
            })
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    };
    if let GroupCommand::Hook { event } = &parsed.command {
        hook(event, gui);
        return 0;
    }
    let result = Ctx::new(
        &workspace,
        socket,
        gui.cloned(),
        cli_path(),
        std::env::var("BERTH_TARGET_REF").ok(),
    )
    .and_then(|ctx| execute(&ctx, parsed.command));
    match result {
        Ok(value) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string())
            );
            0
        }
        Err(error) => {
            if parsed.json {
                eprintln!(
                    "{}",
                    json!({"ok": false, "error": {"code": error.code, "message": error.message}})
                );
            } else {
                eprintln!("berth: {}", error.message);
            }
            if error.code == "io_error" {
                1
            } else {
                2
            }
        }
    }
}

/// hook JSON 的上限：最终回答可能很长，但不该无界读。
const HOOK_INPUT_MAX: u64 = 4 << 20;

/// `berth group hook <事件>`：把状态写回 Agent 所在终端（`BERTH_AGENT_TTY`，launch.js 导出），
/// 再唤醒 GUI 立即重读（终端状态点）。与群组无关，留在这里是因为插件的 hook 配置已指向它。任何失败都静默。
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
    if event == Hook::TurnEnd {
        settle_todo_on_turn_end(&payload);
    }
    let _ = crate::gui_client::agent_changed(gui);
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
        .trim_start_matches(|c: char| matches!(c, '#' | '-' | '*' | '>' | ' '))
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
