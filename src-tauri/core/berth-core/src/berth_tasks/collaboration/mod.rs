pub mod group;

use std::path::{Path, PathBuf};

use serde_json::Value;

pub use group::CliLaunch;

/// 全局专家对话的方法，进程内处理（`berth_group`）；`root` 是全局线程目录。
pub async fn call(
    method: &str,
    root: &Path,
    params: &Value,
    launch: Option<CliLaunch>,
) -> Result<Value, String> {
    let root = root.to_path_buf();
    let method = method.to_owned();
    let params = params.clone();
    crate::rt::spawn_blocking(move || match method.as_str() {
        "group.read" => group::read(&root, &params),
        // 还在等用户应答的审批（全局提醒用；只读）。
        "group.list" => berth_group::asks(&root).map_err(|error| error.message),
        "group.threads" => ctx(&root, launch.as_ref())
            .and_then(|ctx| berth_group::global_threads(&ctx).map_err(|error| error.message)),
        "group.create" | "group.rename" | "group.delete" | "group.settings" => {
            manage(&root, &method, &params, launch.as_ref())
        }
        "group.watch" => {
            let launch = launch.ok_or("Berth terminal is unavailable")?;
            group::ensure_watch(&root, &cli()?, &launch)
        }
        "group.post" => post(&root, &params, launch.as_ref()),
        "group.approve" => approve(&root, &params, launch.as_ref()),
        "group.member.control" => control(&root, &params, launch.as_ref()),
        "group.member.settings" => member_settings(&root, &params, launch.as_ref()),
        _ => Err(format!("unsupported method: {method}")),
    })
    .await
    .map_err(|error| format!("task worker failed: {error}"))?
}

/// berth CLI：写给 Agent 粘贴的命令、拉起后台进程都用它；开发态优先取当前可执行文件同级 `berth`。
fn cli() -> Result<PathBuf, String> {
    #[cfg(windows)]
    const BIN_NAME: &str = "berth.exe";
    #[cfg(not(windows))]
    const BIN_NAME: &str = "berth";

    if let Some(sibling) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join(BIN_NAME)))
        .filter(|p| p.is_file())
    {
        return Ok(sibling);
    }
    crate::terminal::manager::runtime::resolve_cli_binary()
        .ok_or_else(|| "Berth CLI (berth group) is unavailable".to_owned())
}

/// 以群主身份发消息（`replyTo` 为引用回复）：发给 ACP 成员的消息由后台进程送达（发后确保它在跑）。
fn post(root: &Path, params: &Value, launch: Option<&CliLaunch>) -> Result<Value, String> {
    let ctx = ctx(root, launch)?;
    let written = berth_group::post(
        &ctx,
        required(params, "name")?,
        required(params, "author")?,
        required(params, "text")?,
        recipients(params),
        params.get("replyTo").and_then(Value::as_u64),
        text(params, "idempotencyKey").map(str::to_owned),
    )
    .map_err(|error| error.message)?;
    if let Some(launch) = launch {
        group::ensure_watch(root, &ctx.cli, launch)?;
    }
    Ok(written)
}

/// 收件人 `to`：一个名字，或发给多人时的名字数组。
fn recipients(params: &Value) -> Vec<String> {
    match params.get("to") {
        Some(Value::Array(names)) => names.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
        Some(Value::String(name)) => vec![name.clone()],
        _ => Vec::new(),
    }
}

/// 定时待办发给专家：在独立的 `routine-<todo_id>` 群里派发，不混入日常对话列表；成员正忙返回 `None`。
pub async fn routine_in(
    space_root: PathBuf,
    group_name: String,
    cwd: Option<PathBuf>,
    member: String,
    text: String,
    key: String,
    launch: CliLaunch,
) -> Result<Option<u64>, String> {
    crate::rt::spawn_blocking(move || {
        let ctx = ctx(&space_root, Some(&launch))?;
        let seq = berth_group::routine_in(
            &ctx,
            &group_name,
            cwd.as_deref(),
            &member,
            &text,
            &key,
        )
        .map_err(|error| error.message)?;
        if seq.is_some() {
            group::ensure_watch(&space_root, &ctx.cli, &launch)?;
        }
        Ok(seq)
    })
    .await
    .map_err(|error| format!("task worker failed: {error}"))?
}

/// 例行超时：成员这一轮卡在等审批就停下（[`berth_group::stop_stuck_routine_in`]），返回是否停了。
pub async fn stop_stuck_routine_in(
    space_root: PathBuf,
    group_name: String,
    member: String,
    seq: u64,
    launch: CliLaunch,
) -> Result<bool, String> {
    crate::rt::spawn_blocking(move || {
        let ctx = ctx(&space_root, Some(&launch))?;
        berth_group::stop_stuck_routine_in(&ctx, &group_name, &member, seq)
            .map_err(|error| error.message)
    })
    .await
    .map_err(|error| format!("task worker failed: {error}"))?
}

fn ctx(root: &Path, launch: Option<&CliLaunch>) -> Result<berth_group::Ctx, String> {
    berth_group::Ctx::new(root, launch.map(|launch| launch.socket.clone()), None, cli()?)
        .map_err(|error| error.message)
}

/// 对话的新建、改名、删除与目录。`group.settings` 的 `cwd` 为 null 时改回默认目录，不给则不改。
fn manage(root: &Path, method: &str, params: &Value, launch: Option<&CliLaunch>) -> Result<Value, String> {
    let ctx = ctx(root, launch)?;
    let name = required(params, "name")?;
    let result = match method {
        "group.create" => berth_group::create_group(&ctx, name, text(params, "title"), text(params, "cwd").map(Path::new)),
        "group.rename" => berth_group::rename_group(&ctx, name, text(params, "title")),
        "group.delete" => berth_group::delete_group(&ctx, name),
        _ => {
            let cwd = params.get("cwd").map(|cwd| cwd.as_str().filter(|cwd| !cwd.trim().is_empty()).map(Path::new));
            berth_group::configure_group(&ctx, name, cwd)
        }
    }
    .map_err(|error| error.message)?;
    if let Some(launch) = launch {
        group::ensure_watch(root, &ctx.cli, launch)?;
    }
    Ok(result)
}

/// 审批卡片的应答；不给 `option` 即取消。
fn approve(root: &Path, params: &Value, launch: Option<&CliLaunch>) -> Result<Value, String> {
    let ctx = ctx(root, launch)?;
    let request = params.get("request").and_then(Value::as_u64).ok_or("request is required")?;
    let written = berth_group::approve(&ctx, required(params, "name")?, request, text(params, "option").map(str::to_owned))
        .map_err(|error| error.message)?;
    if let Some(launch) = launch {
        group::ensure_watch(root, &ctx.cli, launch)?;
    }
    Ok(written)
}

/// 在线切换单个成员的模型 / Agent / 服务商（支持 `session/set_config_option` 不重启切模型）。
fn member_settings(root: &Path, params: &Value, launch: Option<&CliLaunch>) -> Result<Value, String> {
    let ctx = ctx(root, launch)?;
    let inputs = params
        .get("inputs")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let provider = params
        .get("provider")
        .and_then(Value::as_i64)
        .map(|id| (id, text(params, "model").map(str::to_owned)));
    let written = berth_group::member_settings(
        &ctx,
        required(params, "name")?,
        required(params, "member")?,
        required(params, "agent")?,
        inputs,
        provider,
    )
    .map_err(|error| error.message)?;
    if let Some(launch) = launch {
        group::ensure_watch(root, &ctx.cli, launch)?;
    }
    Ok(written)
}

/// 专家入群，以及成员的「停止 / 新会话 / 移出」。
fn control(root: &Path, params: &Value, launch: Option<&CliLaunch>) -> Result<Value, String> {
    let ctx = ctx(root, launch)?;
    let written = berth_group::control(
        &ctx,
        required(params, "name")?,
        required(params, "member")?,
        required(params, "action")?,
        text(params, "terminal").map(str::to_owned),
    )
    .map_err(|error| error.message)?;
    if let Some(launch) = launch {
        group::ensure_watch(root, &ctx.cli, launch)?;
    }
    Ok(written)
}

fn text<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
}

fn required<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    text(params, key).ok_or_else(|| format!("{key} is required"))
}
