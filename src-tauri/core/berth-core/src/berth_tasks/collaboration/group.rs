//! 全局专家对话的读取：时间线 + 成员 + 送达状态。
//! 发消息见 [`super::call`]（`berth_group::post`）：发给 ACP 成员的消息由后台进程 `berth group watch`
//! 送达，这里负责拉起它。

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use berth_project_core::tasks::group;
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

/// 一个对话：`after` 之后（或 `before` 之前一页）的事件、来过的全部成员、发给成员的消息的送达状态。
pub fn read(root: &Path, params: &Value) -> Result<Value, String> {
    let after = params.get("after").and_then(Value::as_u64).unwrap_or(0);
    let main = root.to_path_buf();
    let name = text(params, "name").ok_or("name is required")?.to_owned();
    if !group::is_chat_group(&main, &name).map_err(|error| error.message)? {
        return Err(format!("Group not found: {name}"));
    }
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
                    row["bodies"][last]["model"] = joined
                        .provider
                        .and_then(|(_, model)| model)
                        .map(Value::from)
                        .or_else(|| joined.inputs.get("model").filter(|model| model.is_string()).cloned())
                        .unwrap_or(Value::Null);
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
    Ok(read)
}

/// 后台进程没在跑就拉起（与 CLI 的 `ensure_running` 同一把锁、同一日志）。
pub fn ensure_watch(root: &Path, cli: &Path, launch: &CliLaunch) -> Result<Value, String> {
    let main = root.to_path_buf();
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
