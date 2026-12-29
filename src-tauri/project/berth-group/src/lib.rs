//! 全局专家对话：消息收发与 ACP 成员。
//!
//! 账本在 `berth_project_core::tasks::group`（`<数据目录>/global/threads/`），一个对话在账本里叫一个群，
//! 有自己的目录，成员的 Agent 在群目录里运行。定时待办发给专家的消息在 `routine-<待办 id>` 群里，不列进对话。
//! 群成员是 ACP 成员：由后台进程 `berth group watch`（[`watch`]、[`acp`]）起适配器收发；
//! 终端里的 Agent 不进群，`berth group hook` 只把它的状态写回终端（[`hook`]）。

pub mod acp;
mod deliver;
mod hook;
mod watch;

#[cfg(test)]
mod tests;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use berth_project_core::tasks::{global_experts, group, TaskError, TaskResult};
use serde_json::{json, Value};

pub use hook::{signal as hook_signal, Hook};

/// 一次调用的上下文。
pub struct Ctx {
    /// 全局线程目录：账本与运行态都在这里。
    pub main: PathBuf,
    /// termd 端点：后台进程按它定实例（锁、叫醒 socket），拉起时也传给它。
    pub socket: Option<PathBuf>,
    pub gui: Option<OsString>,
    /// berth CLI 可执行文件：拉起后台进程、运行插件的 `acp(ctx)` 都用它。
    pub cli: PathBuf,
}

impl Ctx {
    pub fn new(root: &Path, socket: Option<PathBuf>, gui: Option<OsString>, cli: PathBuf) -> TaskResult<Self> {
        // 叫醒 socket 按这个路径取名：宿主与后台进程要得到同一个。
        Ok(Self { main: root.canonicalize()?, socket, gui, cli })
    }
}

/// 本进程的可执行文件（CLI 用来填 [`Ctx::cli`]）。升级时文件被替换，Linux 上 `current_exe` 会带
/// ` (deleted)` 后缀，去掉后就是新文件。
pub fn current_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let text = exe.to_string_lossy();
    Some(match text.strip_suffix(" (deleted)") {
        Some(path) => PathBuf::from(path),
        None => exe,
    })
}

pub(crate) fn text<'a>(event: &'a Value, key: &str) -> Option<&'a str> {
    event
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn required(value: &str, flag: &str) -> TaskResult<String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(TaskError::new(
            "invalid_input",
            format!("{flag} is required"),
        ));
    }
    Ok(value.to_owned())
}

/// 现有的群与它的全部事件。
fn existing(ctx: &Ctx, name: &str) -> TaskResult<(String, Vec<Value>)> {
    let name = chat_group(ctx, name)?;
    let events = group::events(&ctx.main, &name)?;
    Ok((name, events))
}

fn chat_group(ctx: &Ctx, name: &str) -> TaskResult<String> {
    let name = group::validate_name(name)?;
    if !group::is_chat_group(&ctx.main, &name)? {
        return Err(TaskError::new("not_found", format!("Group not found: {name}")));
    }
    Ok(name)
}

/// 群目录校验：已存在的本机目录。
fn group_dir(cwd: &Path) -> TaskResult<PathBuf> {
    if !cwd.is_dir() {
        return Err(TaskError::new("invalid_input", format!("Directory does not exist: {}", cwd.display())));
    }
    Ok(cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf()))
}

/// 定时待办专用对话的名字前缀，后面是待办 id。
const ROUTINE_PREFIX: &str = "routine-";

/// 日常对话列表（不含 `routine-*` 后台定时），最近活跃在前。
pub fn global_threads(ctx: &Ctx) -> TaskResult<Value> {
    let mut rows: Vec<(Option<u64>, Value)> = Vec::new();
    for name in group::chat_groups(&ctx.main)? {
        if name.starts_with(ROUTINE_PREFIX) {
            continue;
        }
        let settings = group::settings(&ctx.main, &name)?;
        let events = group::events(&ctx.main, &name)?;
        let members: Vec<String> = group::members(&events)
            .into_iter()
            .map(|member| member.name)
            .collect();
        let expert = members.first().cloned();
        let has_live = members
            .iter()
            .any(|m| acp::live(&ctx.main, &name, m).is_some());
        let has_permission = !pending_permissions(&events).is_empty();
        let last_event = events.last();
        let last_is_error = last_event
            .and_then(|e| text(e, "event"))
            .is_some_and(|ev| {
                matches!(
                    ev,
                    "turn_failed" | "turn_interrupted" | "acp_unavailable" | "context_lost"
                )
            });
        let status = if has_permission {
            "permission"
        } else if has_live {
            "running"
        } else if last_is_error {
            "error"
        } else {
            "idle"
        };
        let updated_at = last_event.and_then(|e| e["timestamp_ms"].as_u64());
        let last_text = events
            .iter()
            .rev()
            .find(|e| text(e, "kind") == Some("message") && text(e, "event").is_none())
            .and_then(|e| text(e, "text"))
            .unwrap_or("")
            .to_owned();

        rows.push((
            updated_at,
            json!({
                "name": name,
                "title": settings.title,
                "cwd": settings.dir(),
                "members": members,
                "expert": expert,
                "status": status,
                "updatedAt": updated_at,
                "lastText": last_text,
            }),
        ));
    }
    rows.sort_by_key(|b| std::cmp::Reverse(b.0));
    let threads: Vec<Value> = rows.into_iter().map(|(_, row)| row).collect();
    Ok(json!({ "threads": threads }))
}

/// 新建群：`name` 是群键，`cwd` 缺省 `$HOME`。
pub fn create_group(ctx: &Ctx, name: &str, title: Option<&str>, cwd: Option<&Path>) -> TaskResult<Value> {
    let name = group::validate_name(name)?;
    let cwd = cwd.map(group_dir).transpose()?;
    group::create(&ctx.main, &name)?;
    group::set_cwd(&ctx.main, &name, cwd.as_deref())?;
    group::set_title(&ctx.main, &name, title.map(str::trim).filter(|title| !title.is_empty()))?;
    Ok(json!({ "name": name }))
}

/// 改群的显示名（群键不变：账本、投递标记、会话都按键存）；空为改回群键。
pub fn rename_group(ctx: &Ctx, name: &str, title: Option<&str>) -> TaskResult<Value> {
    let name = chat_group(ctx, name)?;
    let title = title.map(str::trim).filter(|title| !title.is_empty());
    group::set_title(&ctx.main, &name, title)?;
    Ok(json!({ "name": name, "title": title }))
}

/// 删除群：成员进程停掉，账本与运行态删掉。
pub fn delete_group(ctx: &Ctx, name: &str) -> TaskResult<Value> {
    let name = chat_group(ctx, name)?;
    group::remove(&ctx.main, &name)?;
    let _ = std::fs::remove_dir_all(group::runtime_dir(&ctx.main).join("acp").join(&name));
    watch::kick_now(ctx);
    Ok(json!({ "name": name, "deleted": true }))
}

/// 改群目录（`Some(None)` 改回缺省目录）。改了在群里记一条，成员下一条消息在新目录开新会话。
pub fn configure_group(ctx: &Ctx, name: &str, cwd: Option<Option<&Path>>) -> TaskResult<Value> {
    let name = chat_group(ctx, name)?;
    let cwd = cwd.map(|cwd| cwd.map(group_dir).transpose()).transpose()?;
    if let Some(cwd) = cwd {
        let before = group::settings(&ctx.main, &name)?.dir();
        group::set_cwd(&ctx.main, &name, cwd.as_deref())?;
        let after = group::settings(&ctx.main, &name)?.dir();
        if before != after {
            group::append(
                &ctx.main,
                &name,
                json!({"kind": "system", "event": "group_cwd", "author": group::USER, "cwd": after, "from": before}),
            )?;
            watch::kick_now(ctx);
        }
    }
    Ok(json!({ "name": name, "cwd": group::settings(&ctx.main, &name)?.dir() }))
}

/// ACP 成员入群，成员名是专家 id：不占终端，由群组运行时按插件的 `acp(ctx)` 起适配器收发
/// （docs/agent-contracts.md「群组 ACP 模式」）。插件须在 `tool.json` 声明 `contributes.agent.acp: true`；
/// Agent 在群目录运行。`inputs` 是启动栏的选择（含 `expert`），`provider` 是服务商档案 id 与模型，每次起适配器都按它们启动。
fn join_acp(
    ctx: &Ctx,
    name: &str,
    author: &str,
    agent: &str,
    inputs: serde_json::Map<String, Value>,
    provider: Option<(i64, Option<String>)>,
) -> TaskResult<()> {
    acp_agent(agent)?;
    // 记下入群时的群目录（显示、交给终端用）；运行时总按群当前的目录起进程。
    let cwd = group::settings(&ctx.main, name)?.dir();
    group::append(
        &ctx.main,
        name,
        json!({
            "kind": "joined", "author": author, "target_ref": format!("{}{author}", acp::PREFIX),
            "agent": agent, "cwd": cwd.canonicalize().unwrap_or(cwd), "expert": inputs.get("expert"),
            "inputs": inputs, "provider": provider.as_ref().map(|(id, _)| id),
            "model": provider.as_ref().and_then(|(_, model)| model.as_ref()), "collect": true,
        }),
    )?;
    watch::ensure_running(ctx);
    Ok(())
}

/// 能以 ACP 成员入群的插件：已启用且 `tool.json` 声明 `agent.acp`。
fn acp_agent(agent: &str) -> TaskResult<()> {
    berth_tool_core::plugins::ensure_enabled(agent).map_err(|error| TaskError::new("invalid_input", error.to_string()))?;
    let manifest: Value = std::fs::read(berth_tool_core::paths::tools_root().join(agent).join("tool.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let declared = manifest["contributes"]["agent"]["acp"] == json!(true)
        || manifest["extensions"]["org.berth.agent"]["acp"] == json!(true);
    if !declared {
        return Err(TaskError::new("invalid_input", format!("{agent} does not support groups (tool.json agent.acp)")));
    }
    Ok(())
}

/// 改 ACP 成员的 Agent、启动栏输入、服务商与模型：记一条 `acp_settings`，下一条消息生效（运行时比对后切换，见 `acp`）。
/// 专家不变（成员就是它）；换了 Agent 旧会话不能续，清掉、下次开新会话。
/// 专家还没入群（新对话还没发消息）：直接按这份设置入群。
pub fn member_settings(
    ctx: &Ctx,
    name: &str,
    member: &str,
    agent: &str,
    mut inputs: serde_json::Map<String, Value>,
    provider: Option<(i64, Option<String>)>,
) -> TaskResult<Value> {
    let (name, events) = existing(ctx, name)?;
    let members = group::members(&events);
    if !members.iter().any(|m| m.name == member) && all_experts()?.iter().any(|(id, _)| id == member) {
        join_expert(ctx, &name, member, agent, inputs, provider)?;
        return Ok(json!({ "name": name, "member": member }));
    }
    let present = members
        .into_iter()
        .find(|m| m.name == member)
        .and_then(|present| acp::joined(&events, &name, &present))
        .ok_or_else(|| TaskError::new("not_found", format!("{member} is not an ACP member")))?;
    if acp::handed(&events, member).is_some() {
        return Err(TaskError::new("conflict", format!("{member} is open in a terminal; return it first")));
    }
    acp_agent(agent)?;
    if let Some(expert) = present.inputs.get("expert") {
        inputs.insert("expert".to_owned(), expert.clone());
    }
    if present.agent != agent {
        acp::forget_session(&ctx.main, &name, member);
    }
    let written = group::append(
        &ctx.main,
        &name,
        json!({
            "kind": "system", "event": "acp_settings", "author": group::USER, "to": member,
            "agent": agent, "inputs": inputs, "provider": provider.as_ref().map(|(id, _)| id),
            "model": provider.as_ref().and_then(|(_, model)| model.as_ref()),
        }),
    )?;
    watch::kick_now(ctx);
    Ok(written)
}

/// 管理 ACP 成员：`join` 让专家按它的配置入群（已在群里不变），`stop` 停下这一轮，`new` 之后从新会话开始（正在答就中断），`leave` 移出群
/// （进程停掉、会话保留，同名再加回来接着用）。由后台进程执行。
/// `handoff` 把会话交给终端：进程停掉，群里的消息留着；返回的事件带启动终端要的 Agent、目录、启动栏值、
/// 服务商与会话 id。`terminal` 是打开它的终端，可先交接、开好终端后再带上（再交接一次）。
/// `return` 交回群里，下一条消息起新进程接着同一会话（含终端里聊的）。同一会话同一时刻只在一处打开。
pub fn control(ctx: &Ctx, name: &str, member: &str, action: &str, terminal: Option<String>) -> TaskResult<Value> {
    let (name, events) = existing(ctx, name)?;
    if action == "join" {
        if !all_experts()?.iter().any(|(id, _)| id == member) {
            return Err(TaskError::new("not_found", format!("Expert not found: {member}")));
        }
        admit(ctx, &name, &events, &[Some(member.to_owned())])?;
        return Ok(json!({ "name": name, "member": member }));
    }
    let target_ref = format!("{}{member}", acp::PREFIX);
    let Some(present) = group::members(&events).into_iter().find(|m| m.name == member && m.body(&target_ref).is_some())
    else {
        return Err(TaskError::new("not_found", format!("{member} is not an ACP member")));
    };
    let handed = acp::handed(&events, member).is_some();
    let event = match action {
        "handoff" => {
            if acp::live(&ctx.main, &name, member).is_some() {
                return Err(TaskError::new("conflict", format!("{member} is answering; stop it first")));
            }
            let session = group::bound_session_in(&ctx.main, &name, &events, &target_ref)
                .ok_or_else(|| TaskError::new("invalid_input", format!("{member} has no session yet")))?;
            let joined = acp::joined(&events, &name, &present)
                .ok_or_else(|| TaskError::new("not_found", format!("{member} is not an ACP member")))?;
            json!({
                "kind": "system", "event": "acp_handoff", "author": group::USER, "to": member,
                "session": session, "terminal": terminal, "agent": joined.agent, "cwd": joined.cwd,
                "inputs": joined.inputs, "provider": joined.provider.as_ref().map(|(id, _)| id),
                "model": joined.provider.as_ref().and_then(|(_, model)| model.as_ref()),
            })
        }
        "return" if !handed => return Err(TaskError::new("invalid_input", format!("{member} is not in a terminal"))),
        "return" => json!({"kind": "system", "event": "acp_return", "author": group::USER, "to": member}),
        "stop" | "new" if handed => {
            return Err(TaskError::new("conflict", format!("{member} is open in a terminal; return it first")))
        }
        "stop" => json!({"kind": "system", "event": "acp_stop", "author": group::USER, "to": member}),
        "new" => {
            let current_dir = group::settings(&ctx.main, &name)?.dir();
            acp::forget_session_for_cwd(&ctx.main, &name, member, &current_dir);
            json!({"kind": "system", "event": "acp_new", "author": group::USER, "to": member})
        }
        "leave" => json!({"kind": "left", "author": member, "target_ref": target_ref, "reason": "removed"}),
        _ => {
            return Err(TaskError::new(
                "invalid_input",
                format!("Unknown action {action}: join | stop | new | leave | handoff | return"),
            ))
        }
    };
    let written = group::append(&ctx.main, &name, event)?;
    watch::kick_now(ctx);
    Ok(written)
}

/// 例行消息：到点以用户身份发给 `member`（没有这个群就建，专家不在群里先入群），带 `source: routine`
/// （不进别人的群上下文）；`key` 幂等。成员正在回答时不发，返回 `None`。
pub fn routine_in(
    ctx: &Ctx,
    group_name: &str,
    cwd: Option<&Path>,
    member: &str,
    text: &str,
    key: &str,
) -> TaskResult<Option<u64>> {
    let name = group::validate_name(group_name)?;
    if group::info(&ctx.main, &name)?.is_none() {
        let validated_cwd = cwd.map(group_dir).transpose()?;
        group::create(&ctx.main, &name)?;
        if let Some(dir) = validated_cwd {
            group::set_cwd(&ctx.main, &name, Some(&dir))?;
        }
    } else if let Some(target_cwd) = cwd {
        let validated = group_dir(target_cwd)?;
        let before = group::settings(&ctx.main, &name)?.dir();
        if before != validated {
            group::set_cwd(&ctx.main, &name, Some(&validated))?;
            group::append(
                &ctx.main,
                &name,
                json!({"kind": "system", "event": "group_cwd", "author": group::USER, "cwd": validated, "from": before}),
            )?;
        }
    }
    let events = group::events(&ctx.main, &name)?;
    // 专家还不在群里就按专家配置入群（与发消息同一规则）。
    admit(ctx, &name, &events, &[Some(member.to_owned())])?;
    let events = group::events(&ctx.main, &name)?;
    if !group::members(&events).iter().any(|present| present.name == member) {
        return Err(TaskError::new("not_found", format!("{member} is not a member")));
    }
    if acp::live(&ctx.main, &name, member).is_some() {
        return Ok(None);
    }
    let event = json!({
        "kind": "message", "author": group::USER, "to": member, "text": required(text, "text")?,
        "source": "routine", "idempotency_key": key,
    });
    let (written, fresh) = group::append_new(&ctx.main, &name, event)?;
    if fresh {
        deliver::doorbell(ctx, &name, member);
    }
    Ok(Some(group::seq(&written)))
}

/// 例行那条消息（`seq`）这一轮的结局；还没结束为 `None`。
pub fn routine_outcome_in(
    main: &Path,
    group_name: &str,
    member: &str,
    seq: u64,
) -> TaskResult<Option<Result<String, String>>> {
    let events = group::events(main, group_name)?;
    Ok(events
        .iter()
        .filter(|event| group::seq(event) > seq)
        .filter(|event| text(event, "author") == Some(member) && text(event, "kind") == Some("message"))
        .find_map(|event| {
            let said = text(event, "text").unwrap_or_default().to_owned();
            let answers = event.get("reply_to").and_then(Value::as_u64) == Some(seq);
            match text(event, "event") {
                Some("context_lost") => Some(Err(said)),
                // 没说完就失败的那半句不算回答，结局看后面的失败
                None if answers && event["partial"] != true => Some(Ok(said)),
                Some("turn_interrupted" | "turn_failed" | "acp_unavailable" | "turn_empty") if answers => Some(Err(said)),
                _ => None,
            }
        }))
}

/// 还没应答、那一轮也还没结束的审批请求（与群页 `pendingPermissions` 同一规则）。
pub fn pending_permissions(events: &[Value]) -> Vec<&Value> {
    let mut answered = std::collections::HashSet::new();
    let mut ended = std::collections::HashSet::new();
    for event in events {
        let Some(reply_to) = event.get("reply_to").and_then(Value::as_u64) else { continue };
        if text(event, "event") == Some("permission_reply") {
            answered.insert(reply_to);
        }
        if let (Some(author), false) = (text(event, "author"), text(event, "event") == Some("permission")) {
            ended.insert((author, reply_to));
        }
    }
    events
        .iter()
        .filter(|event| text(event, "event") == Some("permission"))
        .filter(|event| !answered.contains(&group::seq(event)))
        .filter(|event| {
            let turn = event.get("reply_to").and_then(Value::as_u64).unwrap_or_default();
            !text(event, "author").is_some_and(|author| ended.contains(&(author, turn)))
        })
        .collect()
}

/// 各群还在等用户应答的审批：`[{group, seq, member, text}]`，供全局提醒。只读：
/// 只看有成员正在一轮里（`acp/<群>/<成员>.live.json`）的群，空闲时不读账本。
pub fn asks(main: &Path) -> TaskResult<Value> {
    let mut rows = Vec::new();
    let root = group::runtime_dir(main).join("acp");
    for entry in std::fs::read_dir(&root).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let answering = std::fs::read_dir(entry.path())
            .into_iter()
            .flatten()
            .flatten()
            .any(|file| file.file_name().to_string_lossy().ends_with(".live.json"));
        if !answering || !group::is_chat_group(main, &name)? {
            continue;
        }
        let events = group::events_shared(main, &name)?;
        for ask in pending_permissions(&events) {
            rows.push(json!({
                "group": name, "seq": group::seq(ask), "member": ask["author"], "text": ask["text"],
            }));
        }
    }
    Ok(json!({ "asks": rows }))
}

/// 例行超时：成员这一轮（回答 `seq`）卡在等审批时停下这一轮（同 `control stop`），成员回到空闲、
/// 之后的例行照常发；返回是否停了。正在输出的不动（不是卡在审批，可能只是任务长）。
pub fn stop_stuck_routine_in(ctx: &Ctx, group_name: &str, member: &str, seq: u64) -> TaskResult<bool> {
    let events = group::events(&ctx.main, group_name)?;
    let stuck = pending_permissions(&events).iter().any(|ask| {
        text(ask, "author") == Some(member) && ask.get("reply_to").and_then(Value::as_u64) == Some(seq)
    });
    if stuck {
        control(ctx, group_name, member, "stop", None)?;
    }
    Ok(stuck)
}

/// 应答 ACP 成员的审批请求（`permission` 事件的 seq）；`option` 为 None 即取消。
pub fn approve(ctx: &Ctx, name: &str, request: u64, option: Option<String>) -> TaskResult<Value> {
    let (name, events) = existing(ctx, name)?;
    let asked = events
        .iter()
        .find(|event| group::seq(event) == request && text(event, "event") == Some("permission"))
        .ok_or_else(|| TaskError::new("not_found", format!("No permission request #{request}")))?;
    if let Some(option) = &option {
        let known = asked["options"].as_array().into_iter().flatten().any(|item| item["id"] == json!(option));
        if !known {
            return Err(TaskError::new("invalid_input", format!("Unknown option {option}")));
        }
    }
    let written = group::append(
        &ctx.main,
        &name,
        json!({"kind": "system", "event": "permission_reply", "author": group::USER, "reply_to": request, "option": option}),
    )?;
    watch::kick_now(ctx);
    Ok(written)
}

/// 后台进程主循环：ACP 成员收发。
pub fn watch(ctx: &Ctx) {
    watch::run(ctx);
}

#[allow(clippy::too_many_arguments)]
pub fn post(
    ctx: &Ctx,
    name: &str,
    author: &str,
    text: &str,
    to: Vec<String>,
    reply_to: Option<u64>,
    idempotency_key: Option<String>,
) -> TaskResult<Value> {
    let (name, events) = existing(ctx, name)?;
    let author = required(author, "author")?;
    let text = required(text, "text")?;
    let mut unique: Vec<Option<String>> = Vec::new();
    for name in to.into_iter().filter(|to| !to.trim().is_empty()).map(Some) {
        if !unique.contains(&name) {
            unique.push(name);
        }
    }
    let recipients = match unique.is_empty() {
        true if author == group::USER => recipients(&events, &text, reply_to),
        true => vec![None],
        false => unique,
    };
    admit(ctx, &name, &events, &recipients)?;
    // 发给多人：每人一条，幂等键按人区分（同一批次，时间线合成一条）。
    let several = recipients.len() > 1;
    let mut first: Option<Value> = None;
    for to in recipients {
        let key = idempotency_key
            .as_ref()
            .map(|key| if several { format!("{key}:{}", to.as_deref().unwrap_or_default()) } else { key.clone() });
        let mut event = json!({
            "kind": "message", "author": author, "to": to, "text": text,
            "idempotency_key": key,
        });
        if let Some(reply_to) = reply_to {
            event["reply_to"] = json!(reply_to);
        }
        let (mut written, fresh) = group::append_new(&ctx.main, &name, event)?;
        // 幂等重放返回旧事件，不再送达。
        if let (Some(to), true) = (to, fresh) {
            written["doorbell"] = deliver::doorbell(ctx, &name, &to);
        }
        first.get_or_insert(written);
    }
    Ok(first.unwrap_or_default())
}

/// 专家的运行配置（本机覆盖 > 全局默认 > 这台设备的默认 Agent）。本机覆盖在数据目录里，线程目录是它下面的 `global/threads`。
fn expert_config(main: &Path, expert_id: &str) -> global_experts::ExpertRuntimeConfig {
    let data_dir = main.parent().and_then(Path::parent).unwrap_or(main);
    global_experts::effective_expert_runtime(&berth_tool_core::paths::berth_home_dir(), data_dir, expert_id)
}

/// 专家入群；启动栏里「专家」那一项的键由插件声明，不写死键名。
fn join_expert(
    ctx: &Ctx,
    name: &str,
    expert: &str,
    agent: &str,
    mut inputs: serde_json::Map<String, Value>,
    provider: Option<(i64, Option<String>)>,
) -> TaskResult<()> {
    if let Some(key) = berth_tool_core::paths::expert_input(&berth_tool_core::paths::tools_root().join(agent)) {
        inputs.insert(key, json!(expert));
    }
    join_acp(ctx, name, expert, agent, inputs, provider)
}

/// 收件人是专家、还不在群：按专家配置自动入群，再投递。
fn admit(ctx: &Ctx, name: &str, events: &[Value], recipients: &[Option<String>]) -> TaskResult<()> {
    let present: Vec<String> = group::members(events).into_iter().map(|member| member.name).collect();
    let experts = all_experts()?;
    let mut joins = Vec::new();
    for to in recipients.iter().flatten() {
        if present.contains(to) || !experts.iter().any(|(id, _)| id == to) {
            continue;
        }
        let config = expert_config(&ctx.main, to);
        // 先逐个查 Agent 能不能用，再入群：发给多人时不会只进来一半。
        acp_agent(config.agent.as_deref().unwrap_or_default())?;
        joins.push((to, config));
    }
    for (to, config) in joins {
        let provider = config.provider.map(|id| (id, config.model));
        join_expert(ctx, name, to, config.agent.as_deref().unwrap_or_default(), config.inputs, provider)?;
    }
    Ok(())
}

/// 用户没指定收件人时发给谁（规则 5）；不从正文解析 @，只认 `@everyone`：
/// `@everyone` → 所有在群成员；回复某成员的话 → 它；否则只记进群（`[None]`）。
fn recipients(events: &[Value], text: &str, reply_to: Option<u64>) -> Vec<Option<String>> {
    let members: Vec<String> = group::members(events).into_iter().map(|member| member.name).collect();
    if text.split_whitespace().any(|word| word == "@everyone") && !members.is_empty() {
        return members.into_iter().map(Some).collect();
    }
    let replied = reply_to
        .and_then(|seq| events.iter().find(|event| group::seq(event) == seq))
        .and_then(|event| crate::text(event, "author"))
        .filter(|author| members.iter().any(|member| member == author))
        .map(str::to_owned);
    vec![replied]
}

fn all_experts() -> TaskResult<Vec<(String, String)>> {
    berth_tool_core::paths::experts(&berth_tool_core::paths::berth_home_dir())
        .map_err(|message| TaskError::new("invalid_input", message))
}
