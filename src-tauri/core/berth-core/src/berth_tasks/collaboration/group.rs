//! 任务监控视图（群组）的进程内读写：单任务派生视图、开工、群时间线 + 成员 + 送达状态。
//! 发消息见 [`super::call`]（`berth_group::post`）：发给 ACP 成员的消息由后台进程 `berth group watch`
//! 送达，这里负责拉起它。

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use berth_project_core::tasks::{self, group, FinishOptions};
use serde_json::{json, Value};

/// 以 pane 同款身份运行 berth-cli 所需：termd 端点与启动环境。
pub struct CliLaunch {
    pub socket: PathBuf,
    pub env: HashMap<String, String>,
}

fn text<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn required<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    text(params, key).ok_or_else(|| format!("{key} is required"))
}

/// 任务摘要列表（含归档；读不了的进 `diagnostics`），与 `berth task list --archived` 同一实现。
pub fn task_list(root: &Path) -> Result<Value, String> {
    tasks::list(root, true, 500).map_err(|error| error.message)
}

/// 单个任务的派生视图（不跑全量 `task views`）。
pub fn task_view(root: &Path, params: &Value) -> Result<Value, String> {
    let view = tasks::show(root, Some(required(params, "task")?)).map_err(|error| error.message)?;
    serde_json::to_value(view).map_err(|error| error.to_string())
}

/// 开工：只改任务状态（`begin`）；环境属于群，新建 worktree 即新建群。
pub fn start(root: &Path, params: &Value) -> Result<Value, String> {
    tasks::begin(root, required(params, "task")?).map_err(|error| error.message)
}

/// 任务页保存：`steps` 改步骤；`body` + `baseBody` 改正文、`idea` + `baseIdea` 改「我的想法」
/// （磁盘上的内容与 base 不同则冲突）；`type` 改类型。
pub fn save(root: &Path, params: &Value) -> Result<Value, String> {
    let steps = params
        .get("steps")
        .filter(|steps| !steps.is_null())
        .map(|steps| serde_json::from_value(steps.clone()))
        .transpose()
        .map_err(|error| format!("Invalid steps: {error}"))?;
    let raw = |key: &str| params.get(key).and_then(Value::as_str);
    let edit = |key: &str, base: &str| {
        raw(key).map(|next| (raw(base).unwrap_or_default().to_owned(), next.to_owned()))
    };
    tasks::save(
        root,
        required(params, "task")?,
        tasks::SaveOptions {
            steps,
            body: edit("body", "baseBody"),
            idea: edit("idea", "baseIdea"),
            kind: raw("type").map(str::to_owned),
        },
    )
    .map_err(|error| error.message)
}

/// 新建事项：标题必填，`idea` 是用户原话，`type` 是猜想 / 任务。
pub fn create(root: &Path, params: &Value) -> Result<Value, String> {
    tasks::create(
        root,
        tasks::CreateOptions {
            title: required(params, "title")?.to_owned(),
            slug: None,
            description: String::new(),
            branch: None,
            base: None,
            idea: text(params, "idea").map(str::to_owned),
            kind: text(params, "type").map(str::to_owned),
        },
    )
    .map_err(|error| error.message)
}

fn flag(params: &Value, key: &str) -> bool {
    params.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// 收尾（`abandon` 时为放弃，`keepBranch` 保留分支）：`dryRun` 时只返回检查结果（`ready`、`dirty`）
/// 给确认框；成员 pane 由前端先关，worktree 子项目由前端随后对账移除。
pub fn finish(root: &Path, params: &Value) -> Result<Value, String> {
    let options = FinishOptions {
        dry_run: flag(params, "dryRun"),
        abandon: flag(params, "abandon"),
        keep_branch: flag(params, "keepBranch"),
    };
    let result = if let Some(group) = text(params, "group") {
        tasks::finish_group(root, group, options)
    } else {
        let task = required(params, "task")?;
        match text(params, "operation") {
            Some("reopen") => tasks::reopen(root, task),
            Some("cancel") => tasks::archive(root, task, text(params, "reason").or(Some(""))),
            None | Some("complete") => tasks::finish(root, task, options),
            Some(operation) => return Err(format!("Unknown task operation: {operation}")),
        }
    };
    result.map_err(|error| error.message)
}

/// 当前 checkout 的唯一群组；`all` 时列出项目全部群组（主目录 + 各 worktree，分配任务用）。
/// 历史频道不进入项目群导航。
pub fn list(root: &Path, params: &Value) -> Result<Value, String> {
    let groups = if flag(params, "all") {
        let main = tasks::resolve(root).map_err(|error| error.message)?.main;
        group::checkout_groups(&main).map_err(|error| error.message)?
    } else {
        vec![group::checkout_group(root).map_err(|error| error.message)?]
    };
    let names: Vec<&String> = groups.iter().map(|(name, _)| name).collect();
    let worktrees: serde_json::Map<String, Value> = groups
        .iter()
        .map(|(name, env)| (name.clone(), Value::from(env.worktree.clone())))
        .collect();
    Ok(json!({ "groups": names, "worktrees": worktrees }))
}

/// 把任务分配给群组（`group` 为 `main` 或已有群组）。
pub fn assign(root: &Path, params: &Value) -> Result<Value, String> {
    tasks::assign(root, required(params, "task")?, required(params, "group")?)
        .map_err(|error| error.message)
}

/// 任务群组：`after` 之后（或 `before` 之前一页）的事件、来过群的全部成员、发给成员的消息的送达状态。还没有群组时 `channel` 为 null。
pub fn read(root: &Path, params: &Value) -> Result<Value, String> {
    let after = params.get("after").and_then(Value::as_u64).unwrap_or(0);
    let main = tasks::resolve(root).map_err(|error| error.message)?.main;
    // 读 `name` 这个聊天群（缺省 `main`）；不是聊天群的名字（旧 tab 记的 checkout 键等）回到 `main`。
    let name = text(params, "name")
        .filter(|name| group::is_chat_group(&main, name).unwrap_or(false))
        .unwrap_or(group::MAIN_GROUP)
        .to_owned();
    // 群组页常开、每 2 秒读一次：成员与送达状态由缓存的事件派生，只增量补读新事件。
    let events = group::events_shared(&main, &name).map_err(|error| error.message)?;
    // 成员名是专家 id：附上专家的显示名（`experts/<id>.json` 的 `name`）。
    let experts: std::collections::HashMap<String, String> =
        berth_tool_core::paths::experts(&crate::platform::paths::berth_home_dir())
            .unwrap_or_default()
            .into_iter()
            .collect();
    // 成员只有 ACP 成员；旧版的终端成员不再列出，它们的消息留在时间线上。
    let members: Vec<Value> = group::roster(&events)
        .into_iter()
        .filter(|(member, _)| {
            member
                .bodies
                .iter()
                .any(|body| berth_group::acp::is_acp(&body.target_ref))
        })
        .map(|(member, left_at)| {
            let mut row = serde_json::to_value(&member).unwrap_or_default();
            row["leftAt"] = json!(left_at);
            row["expertName"] = json!(experts.get(&member.name));
            // 在群时附上：正在回答的过程（`busy` / `log`）、交接状态、绑定的会话。
            if left_at.is_none() {
                let log = berth_group::acp::live(&main, &name, &member.name);
                row["busy"] = json!(log.is_some());
                row["log"] = log.unwrap_or(Value::Null);
                // 会话交给了终端：那个终端的 id（交接了还没开好终端时为 ""）。
                row["handedTo"] = json!(berth_group::acp::handed(&events, &member.name)
                    .map(|event| event["terminal"].as_str().unwrap_or_default()));
                // 成员菜单换过 Agent（`acp_settings`）：显示现在用的。
                if let (Some(joined), Some(last)) = (
                    berth_group::acp::joined(&events, &name, &member),
                    member.bodies.len().checked_sub(1),
                ) {
                    row["bodies"][last]["agent"] = json!(joined.agent);
                }
                for (index, body) in member.bodies.iter().enumerate() {
                    row["bodies"][index]["sessionId"] = json!(group::bound_session_in(
                        &main,
                        &name,
                        &events,
                        &body.target_ref
                    ));
                }
            }
            row
        })
        .collect();
    let delivery: serde_json::Map<String, Value> =
        group::delivery_states(&main, &name, &events)
            .into_iter()
            .map(|(seq, state)| (seq.to_string(), json!(state)))
            .collect();
    // 时间线分页：`before` 往上翻更早的，`limit` 每页条数。
    let before = params.get("before").and_then(Value::as_u64);
    let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(500) as usize;
    let mut read =
        group::read(&main, &name, after, before, limit, None).map_err(|error| error.message)?;
    read["name"] = json!(name);
    read["members"] = json!(members);
    read["delivery"] = Value::Object(delivery);
    read["env"] = group::env(&main, &name)
        .map_err(|error| error.message)?
        .map(|env| json!({"branch": env.branch, "baseBranch": env.base_branch, "worktree": env.worktree}))
        .unwrap_or(Value::Null);
    Ok(read)
}

/// 后台进程没在跑就拉起（与 CLI 的 `ensure_running` 同一把锁、同一日志）。
pub fn ensure_watch(root: &Path, cli: &Path, launch: &CliLaunch) -> Result<Value, String> {
    let main = tasks::resolve(root).map_err(|error| error.message)?.main;
    group::prepare(&main).map_err(|error| error.message)?;
    if group::watch_running(&main, &launch.socket) {
        return Ok(json!({ "running": true, "started": false }));
    }
    let runtime = group::runtime_dir(&main);
    std::fs::create_dir_all(&runtime).map_err(|error| error.to_string())?;
    let log = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(runtime.join("watch.log"))
        .map_err(|error| error.to_string())?;
    let err = log.try_clone().map_err(|error| error.to_string())?;
    let mut command = Command::new(cli);
    command
        .arg("-S")
        .arg(&launch.socket)
        .args(["group", "--workspace"])
        .arg(&main)
        .arg("watch");
    if berth_project_core::tasks::global_experts::is_global_threads_dir(&main) {
        command.arg("--global");
    }
    command
        .envs(&launch.env)
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(err);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    // 不等它退出（常驻）；回收放到后台线程，免得留下僵尸进程。
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(json!({ "running": true, "started": true }))
}
