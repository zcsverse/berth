//! `berth_terminal_*`：找终端、读输出、发输入。
//!
//! 只有真正写入失败才算 `send` 失败；写入之后读不到输出（比如命令让终端退出了）
//! 仍是「已送达」，否则 Agent 会把同一条命令再发一遍。

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use berth_control_proto::{FindParams, FoundTerminal};
use serde_json::{json, Value};
use tokio::time::{sleep, Instant};

use super::{current_dir, opt_bool, opt_str, opt_u64, machine_error, text};
use crate::workspace_terminal;

const DEFAULT_LINES: u64 = 40;
const DEFAULT_CHARS: usize = 8_000;
/// 明确要了行数就给得宽些。
const REQUESTED_CHARS: usize = 32_000;
const MAX_WAIT_MS: u64 = 15_000;
const MAX_PREVIEWS: usize = 8;

/// 每个终端上次给出的内容（`output_sequence` 与文本），供 `sinceSeq` 只取新增。
/// 每次读取都会覆盖；键带代际，终端重建后自然失效。
static LAST_READ: LazyLock<Mutex<HashMap<String, (u64, String)>>> = LazyLock::new(Default::default);

fn remember(target_ref: &str, seq: u64, content: &str) -> Option<(u64, String)> {
    LAST_READ
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(target_ref.to_owned(), (seq, content.to_owned()))
}

fn field<'a>(entry: &'a Value, key: &str) -> &'a str {
    entry[key].as_str().unwrap_or_default()
}

/// 给 Agent 看的短名：`项目:编号`；不属于任何项目的用会话名（其窗格编号可能与别的重复）。
pub(super) fn handle_of(entry: &Value) -> String {
    match entry["project_name"].as_str() {
        Some(project) => format!("{project}:{}", entry["pane_id"]),
        None => field(entry, "session").to_owned(),
    }
}

/// 调用者所在位置，用来认出自己和当前工作区；操作别的设备时两者都没有意义。
#[derive(Default)]
struct Here {
    /// 操作别的设备时的设备名，写进短名里，回传时直接认得。
    device: Option<String>,
    own_ref: Option<String>,
    cwd: Option<String>,
}

impl Here {
    fn new(device: &Option<String>) -> Self {
        if device.is_some() {
            return Self { device: device.clone(), ..Self::default() };
        }
        Self {
            device: None,
            own_ref: std::env::var("BERTH_TARGET_REF").ok(),
            cwd: current_dir().ok(),
        }
    }

    /// 别的设备上的写成 `设备/项目:编号`。
    fn name(&self, handle: &str) -> String {
        self.device.as_ref().map_or_else(|| handle.to_owned(), |device| format!("{device}/{handle}"))
    }

    fn is_self(&self, entry: &Value) -> bool {
        self.own_ref.is_some() && entry["target_ref"].as_str() == self.own_ref.as_deref()
    }

    /// 当前工作区里正在运行的终端；一个都没有就退回全部运行中的。
    fn workspace<'a>(&self, entries: &'a [Value]) -> Vec<&'a Value> {
        let own = entries.iter().find(|entry| self.is_self(entry));
        let running = || entries.iter().filter(|entry| entry["status"] == "running");
        let inside = |dir: &str, parent: &str| {
            !parent.is_empty() && std::path::Path::new(dir).starts_with(parent)
        };
        let near: Vec<&Value> = running()
            .filter(|entry| {
                if own.is_some_and(|own| own["session"] == entry["session"]) {
                    return true;
                }
                let Some(cwd) = self.cwd.as_deref() else {
                    return false;
                };
                let theirs = field(entry, "cwd");
                inside(theirs, cwd) || (own.is_none() && inside(cwd, theirs))
            })
            .collect();
        if near.is_empty() {
            running().collect()
        } else {
            near
        }
    }
}

/// 终端此刻的样子，列表和按名字查找用。
#[derive(Default)]
struct Preview {
    agent: String,
    state: String,
    last_line: String,
}

type Previews = HashMap<String, Preview>;

#[derive(Debug)]
enum Miss<'a> {
    None,
    Many(Vec<&'a Value>),
}

fn only<'a>(hits: Vec<&'a Value>) -> Option<Result<&'a Value, Miss<'a>>> {
    match hits.as_slice() {
        [] => None,
        [hit] => Some(Ok(hit)),
        _ => Some(Err(Miss::Many(hits))),
    }
}

/// 依次按：完整引用 / 短名 / 会话名 → 工作区内的窗格编号 → `other` → 标题、目录、项目名 → Agent。
/// 最后一行输出只在读取时参与匹配：输出内容不可信，不能决定把按键发给谁。
fn find<'a>(
    entries: &'a [Value],
    target: &str,
    here: &Here,
    previews: &Previews,
    for_input: bool,
) -> Result<&'a Value, Miss<'a>> {
    let exact = |entry: &&Value| {
        field(entry, "target_ref") == target
            || handle_of(entry) == target
            || (entry["project_name"].is_null() && field(entry, "session") == target)
    };
    // 项目部分与 `berth terminal -t` 一样可以写 ID、路径或名称前缀。
    let (project, pane) = target
        .rsplit_once(':')
        .and_then(|(project, pane)| Some((project, pane.parse::<u64>().ok()?)))
        .unzip();
    let in_project = |entry: &&Value| {
        project.is_some_and(|project| {
            !project.is_empty()
                && entry["pane_id"].as_u64() == pane
                && (project.parse::<i64>().is_ok_and(|id| entry["project_id"] == id)
                    || field(entry, "project_name").starts_with(project))
        })
    };
    // 同名里优先还在运行的。
    let pick = |hits: Vec<&'a Value>| {
        let running: Vec<_> = hits.iter().copied().filter(|e| e["status"] == "running").collect();
        only(if running.is_empty() { hits } else { running })
    };
    if let Some(found) = pick(entries.iter().filter(exact).collect())
        .or_else(|| pick(entries.iter().filter(in_project).collect()))
    {
        return found;
    }

    let nearby = here.workspace(entries);
    if let Ok(pane) = target.parse::<u64>() {
        let hits = nearby.iter().copied().filter(|e| e["pane_id"].as_u64() == Some(pane)).collect();
        if let Some(found) = only(hits) {
            return found;
        }
    }
    let others: Vec<&Value> = nearby.into_iter().filter(|entry| !here.is_self(entry)).collect();
    if matches!(target, "other" | "auto") {
        return only(others).unwrap_or(Err(Miss::None));
    }
    let query = target.to_lowercase();
    // 每个词都要对上，各词可以落在不同的地方。
    let all_words = |entry: &Value, agent: &str| {
        let texts = ["title", "cwd", "project_name"].map(|key| field(entry, key).to_lowercase());
        let agent = agent.to_lowercase();
        let mut words = query.split_whitespace().peekable();
        words.peek().is_some() && words.all(|word| agent.contains(word) || texts.iter().any(|text| text.contains(word)))
    };
    let by_name = others
        .iter()
        .copied()
        .filter(|entry| all_words(entry, ""))
        .collect();
    if let Some(found) = only(by_name) {
        return found;
    }
    let by_preview = others
        .iter()
        .copied()
        .filter(|entry| {
            previews.get(field(entry, "target_ref")).is_some_and(|preview| {
                all_words(entry, &preview.agent)
                    || (!for_input && preview.last_line.to_lowercase().contains(&query))
            })
        })
        .collect();
    only(by_preview).unwrap_or(Err(Miss::None))
}

/// 一批终端的短名；两个项目重名时短名分不清，改用项目 ID。
pub(super) fn handles(entries: &[&Value]) -> Vec<String> {
    let names: Vec<String> = entries.iter().map(|entry| handle_of(entry)).collect();
    entries
        .iter()
        .zip(&names)
        .map(|(entry, name)| {
            let duplicated = names.iter().filter(|other| *other == name).count() > 1;
            if duplicated && !entry["project_id"].is_null() {
                format!("{}:{}", entry["project_id"], entry["pane_id"])
            } else {
                name.clone()
            }
        })
        .collect()
}

fn describe(entries: &[&Value], previews: &Previews, here: &Here) -> String {
    entries
        .iter()
        .zip(handles(entries))
        .map(|(entry, handle)| {
            let mut line = format!("- {}", here.name(&handle));
            let preview = previews.get(field(entry, "target_ref"));
            let state = preview.map_or(field(entry, "status"), |preview| preview.state.as_str());
            let own = if here.is_self(entry) { "SELF, " } else { "" };
            line += &match preview.map(|preview| preview.agent.as_str()) {
                Some(agent) if !agent.is_empty() => format!(" [{own}agent={agent}, {state}]"),
                _ => format!(" [{own}{state}]"),
            };
            line += &format!(" {} cwd={}", field(entry, "title"), field(entry, "cwd"));
            if let Some(preview) = preview.filter(|preview| !preview.last_line.is_empty()) {
                line += &format!(" | last: {}", preview.last_line);
            }
            line
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 在另一台设备上执行 `berth terminal …`；远端只认命令行。
async fn remote(device: &str, args: &[&str]) -> Result<Value, String> {
    let mut args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    args.push("--json".to_owned());
    let out = crate::mesh_ops::run_remote_terminal_reusing(device, args)
        .await
        .map_err(|error| error.message)?;
    let (stdout, stderr) = (out.stdout.trim(), out.stderr.trim());
    if out.exit_code == 0 {
        return Ok(serde_json::from_str(stdout).unwrap_or_else(|_| stdout.into()));
    }
    Err(match (stdout, stderr) {
        ("", "") => format!("remote terminal command exited with {}", out.exit_code),
        ("", stderr) => stderr.to_owned(),
        (stdout, _) => stdout.to_owned(),
    })
}

fn local_socket() -> Result<std::path::PathBuf, String> {
    berth_term_ipc::resolve_endpoint(None, None)
        .map(berth_term_ipc::LocalEndpoint::into_path)
        .map_err(|error| error.to_string())
}

/// 本机终端清单，字段与 `berth terminal ls --json` 相同。
pub(super) async fn local_entries() -> Result<Vec<Value>, String> {
    let listed = async {
        let instance = crate::project::resolve_instance(false)?;
        let socket = berth_term_ipc::resolve_endpoint(None, None)
            .map_err(crate::CliError::from_runtime)?
            .into_path();
        workspace_terminal::list_entries(&instance, &socket, None, false).await
    };
    let entries = listed.await.map_err(|error: crate::CliError| error.message)?;
    entries.iter().map(|entry| serde_json::to_value(entry).map_err(|error| error.to_string())).collect()
}

async fn fetch(device: &Option<String>) -> Result<Vec<Value>, String> {
    let Some(device) = device else {
        return local_entries().await;
    };
    match remote(device, &["ls"]).await?["terminals"].take() {
        Value::Array(entries) => Ok(entries),
        _ => Err("unexpected terminal listing".to_owned()),
    }
}

struct Screen {
    content: String,
    seq: u64,
    more_above: bool,
    state: String,
    agent: String,
}

async fn read(device: &Option<String>, target_ref: &str, lines: u64) -> Result<Screen, String> {
    let captured = match device {
        Some(device) => remote(device, &["capture", "-t", target_ref, "--lines", &lines.to_string()]).await?,
        None => {
            let lines = u32::try_from(lines).unwrap_or(u32::MAX);
            workspace_terminal::capture(&local_socket()?, target_ref, Some(lines), true)
                .await
                .map_err(machine_error)?
        }
    };
    Ok(Screen {
        content: field(&captured, "content").to_owned(),
        seq: captured["output_sequence"].as_u64().unwrap_or(0),
        more_above: captured["truncated"] == true,
        state: captured["agent_state"].as_str().unwrap_or("running").to_owned(),
        agent: field(&captured, "agent").to_owned(),
    })
}

/// 最后一行有内容的输出；末行只是 shell 提示符时取它上面那行。
fn last_line(content: &str) -> String {
    let content = text::clean(content);
    let mut lines = content.lines().rev().map(str::trim).filter(|line| !line.is_empty());
    let last = lines.next().unwrap_or_default();
    let is_prompt = !last.contains(' ') && last.ends_with(['$', '#', '>', '%', '❯', '➜']);
    let line = if is_prompt { lines.next().unwrap_or(last) } else { last };
    line.chars().take(100).collect()
}

async fn load_previews(device: &Option<String>, entries: &[&Value], here: &Here) -> Previews {
    let mut tasks = tokio::task::JoinSet::new();
    for entry in entries
        .iter()
        .filter(|entry| entry["status"] == "running" && !here.is_self(entry))
        .take(MAX_PREVIEWS)
    {
        let (device, target_ref) = (device.clone(), field(entry, "target_ref").to_owned());
        tasks.spawn(async move {
            let screen = read(&device, &target_ref, 12).await.ok()?;
            let last_line = last_line(&screen.content);
            Some((target_ref, Preview { agent: screen.agent, state: screen.state, last_line }))
        });
    }
    tasks.join_all().await.into_iter().flatten().collect()
}

struct Target {
    device: Option<String>,
    /// 带代际的引用：终端换代后操作会失败，不会落到新进程上。
    target_ref: String,
    handle: String,
}

fn is_handle(target: &str) -> bool {
    target.rsplit_once(':').is_some_and(|(project, pane)| !project.is_empty() && pane.parse::<u32>().is_ok())
}

/// `设备/项目:编号` → 设备与短名；`/` 开头的是项目路径。
fn split_device(target: &str) -> Option<(&str, &str)> {
    target.split_once('/').filter(|(device, handle)| !device.is_empty() && is_handle(handle))
}

/// 能不能拿去全部设备上找。编号、短名、引用说的是确切的一个，找不到就是没有，不能退成模糊匹配。
fn is_keyword(target: &str) -> bool {
    !(is_handle(target)
        || target.starts_with("v1.")
        || target.parse::<u64>().is_ok()
        || matches!(target, "other" | "auto"))
}

/// 宿主找到的终端该去哪台设备、用什么写法找；定不下来为 `None`。
fn locate(hits: &[FoundTerminal], query: &str) -> Option<(Option<String>, String)> {
    let first = hits.first()?;
    if let ([_], Some(handle)) = (hits, &first.handle) {
        return Some((first.device.clone(), handle.clone()));
    }
    // 旧版节点不报编号：都在同一台上，就去那台用剩下的词找。
    let device = first.device.as_ref()?;
    if !hits.iter().all(|hit| hit.handle.is_none() && hit.device.as_ref() == Some(device)) {
        return None;
    }
    let name = device.to_lowercase();
    let rest: Vec<&str> = query.split_whitespace().filter(|word| !name.contains(&word.to_lowercase())).collect();
    Some((Some(device.clone()), if rest.is_empty() { "other".to_owned() } else { rest.join(" ") }))
}

/// 本工作区里没有：让宿主在本机其他项目和其他设备上找。`miss` 是本机没找到的说法。
async fn resolve_elsewhere(args: &Value, query: &str, miss: String, for_input: bool) -> Result<Target, String> {
    let params = FindParams {
        find: query.to_owned(),
        own_ref: std::env::var("BERTH_TARGET_REF").ok(),
        ..Default::default()
    };
    let found = match super::list::ask(params).await {
        Ok(found) => found,
        Err(error) => return Err(format!("{miss}\nOther devices were not searched: {error}")),
    };
    if let Some((device, target)) = locate(&found.terminals, query) {
        return resolve_on(args, device, &target, for_input).await.map_err(|(error, _)| error);
    }
    if found.terminals.is_empty() {
        // 没找到的来源（离线的设备等）写在宿主的最后一行。
        let missed = found.text.lines().find(|line| line.starts_with("Not searched: ")).unwrap_or_default();
        return Err(format!("{miss}\n{missed}").trim_end().to_owned());
    }
    let lines: Vec<&str> = found.terminals.iter().take(MAX_PREVIEWS).map(|hit| hit.line.as_str()).collect();
    Err(format!("`{query}` matches {} terminals; add a word or use one of these:\n{}", found.terminals.len(), lines.join("\n")))
}

async fn resolve(args: &Value, for_input: bool) -> Result<Target, String> {
    let target = opt_str(args, "target").ok_or("`target` is required")?;
    let target = target.strip_prefix("terminal:").unwrap_or(&target);
    let (device, target) = match (opt_str(args, "device"), split_device(target)) {
        (None, Some((device, handle))) => (Some(device.to_owned()), handle),
        (Some(device), Some((named, handle))) if named == device => (Some(device), handle),
        (device, _) => (device, target),
    };
    let anywhere = device.is_none() && is_keyword(target);
    match resolve_on(args, device, target, for_input).await {
        Err((miss, true)) if anywhere => resolve_elsewhere(args, target, miss, for_input).await,
        found => found.map_err(|(error, _)| error),
    }
}

/// 在一台设备上找。错误里的标记表示一个都没有对上。
async fn resolve_on(
    args: &Value,
    device: Option<String>,
    target: &str,
    for_input: bool,
) -> Result<Target, (String, bool)> {
    let here = Here::new(&device);
    let entries = fetch(&device).await.map_err(|error| (error, false))?;
    let mut previews = Previews::new();
    let mut found = find(&entries, target, &here, &previews, for_input);
    if let Err(miss) = &found {
        let candidates = match miss {
            Miss::None => here.workspace(&entries),
            Miss::Many(hits) => hits.clone(),
        };
        previews = load_previews(&device, &candidates, &here).await;
        found = find(&entries, target, &here, &previews, for_input);
    }
    let entry = found.map_err(|miss| match miss {
        Miss::None => (
            format!(
                "no running terminal matches `{target}`. Available:\n{}",
                describe(&here.workspace(&entries), &previews, &here)
            ),
            true,
        ),
        Miss::Many(hits) => (
            format!(
                "`{target}` matches {} terminals; retry with one of these handles:\n{}",
                hits.len(),
                describe(&hits, &previews, &here)
            ),
            false,
        ),
    })?;
    let handle = here.name(&handle_of(entry));
    if for_input && here.is_self(entry) && opt_bool(args, "allowSelf") != Some(true) {
        let error = format!("{handle} is your own terminal; pass allowSelf=true if you really mean it");
        return Err((error, false));
    }
    if field(entry, "target_ref").is_empty() {
        let reason = match &device {
            Some(device) => format!("{device} runs an older Berth that cannot operate it; update it with `berth mesh update {device}`"),
            None => "it is a leftover whose owner is unknown".to_owned(),
        };
        return Err((format!("{handle} was found but cannot be used: {reason}"), false));
    }
    Ok(Target { device, target_ref: field(entry, "target_ref").to_owned(), handle })
}

pub(super) async fn capture(args: &Value) -> Result<String, String> {
    let target = resolve(args, false).await?;
    let lines = opt_u64(args, "lines");
    let screen = read(&target.device, &target.target_ref, lines.unwrap_or(DEFAULT_LINES).max(1)).await?;
    let content = if opt_bool(args, "raw") == Some(true) {
        screen.content
    } else {
        text::clean(&screen.content)
    };
    let previous = remember(&target.target_ref, screen.seq, &content);
    let max_chars = if lines.is_some() { REQUESTED_CHARS } else { DEFAULT_CHARS };
    let mut head = format!("{} | seq={} | state={}", target.handle, screen.seq, screen.state);
    if screen.more_above {
        head += " | more above";
    }
    let mut body = content;
    if let Some(since) = opt_u64(args, "sinceSeq") {
        body = match previous {
            _ if since == screen.seq => String::new(),
            Some((seq, old)) if seq == since => text::added_lines(&old, &body),
            _ => {
                head += &format!(" | seq {since} is no longer known, showing the latest lines");
                body
            }
        };
        if body.trim().is_empty() {
            return Ok(format!("[{head}] (no new output)"));
        }
    }
    let (body, note) = filtered(args, body);
    Ok(format!("[{head}{note}]\n{}", text::keep_tail(body, max_chars)))
}

/// 应用可选的 `grep`，返回内容与写进标题的命中说明。
fn filtered(args: &Value, body: String) -> (String, String) {
    let Some(pattern) = opt_str(args, "grep") else {
        return (body, String::new());
    };
    let context = opt_u64(args, "contextLines").unwrap_or(2).min(20) as usize;
    let (matched, count) = text::grep(&body, &pattern, context);
    (matched, format!(" | grep={pattern:?}, {count} matches"))
}

/// 写入失败时说清楚有没有可能已经送达。远程设备上解析不出原因的，也按「不确定」处理。
fn delivery_error(what: &str, handle: &str, remote: bool, error: &str) -> String {
    let detail = serde_json::from_str::<Value>(error).unwrap_or(Value::Null);
    let message = detail["error"]["message"].as_str().unwrap_or(error);
    let uncertain = detail["error"]["outcome"] == "unknown" || (remote && detail.is_null());
    if uncertain {
        format!("{what} may or may not have reached {handle}: {message}. Check with berth_terminal_capture before sending again.")
    } else {
        format!("{what} was not sent to {handle}: {message}")
    }
}

/// 一次写入：文本或按键。本机的错误带机器信封，由 [`delivery_error`] 判断有没有可能已送达。
async fn write(target: &Target, text: Option<&str>, key: Option<&str>, paste: bool) -> Result<(), String> {
    let Some(device) = &target.device else {
        let (text, key) = (text.map(str::to_owned), key.map(str::to_owned));
        return workspace_terminal::send(&local_socket()?, &target.target_ref, text, key, paste, true)
            .await
            .map_err(machine_error);
    };
    let mut command = vec!["send", "-t", &target.target_ref];
    for (flag, value) in [("--text", text), ("--key", key)] {
        command.extend(value.into_iter().flat_map(|value| [flag, value]));
    }
    if paste {
        command.push("--paste");
    }
    remote(device, &command).await.map(drop)
}

/// 写入文本与按键。文本已写入而按键失败时，错误里说明只差按键。
async fn deliver(target: &Target, args: &Value) -> Result<(), String> {
    let body = args.get("text").and_then(Value::as_str);
    let key = opt_str(args, "key");
    if body.is_none() && key.is_none() {
        return Err("provide `text`, `key`, or both".to_owned());
    }
    let enter = opt_bool(args, "enter").unwrap_or(true);
    let key = key.or_else(|| enter.then(|| "Enter".to_owned()));
    let remote = target.device.is_some();
    let failed = |what: &str, error: String| delivery_error(what, &target.handle, remote, &error);
    let typed = body.filter(|body| !body.is_empty());
    if let Some(body) = typed {
        // 多行直接写入会逐行执行，默认按粘贴处理。
        let paste = opt_bool(args, "paste").unwrap_or(body.contains('\n'));
        write(target, Some(body), None, paste).await.map_err(|error| failed("The text", error))?;
    }
    if let Some(key) = key {
        write(target, None, Some(&key), false)
            .await
            .map_err(|error| {
                let error = failed(&format!("Key {key}"), error);
                match typed {
                    Some(_) => format!("The text has been typed into {}; do not send it again. {error}", target.handle),
                    None => error,
                }
            })?;
    }
    Ok(())
}

/// 等输出稳定或到时间。
async fn observe(
    target: &Target,
    lines: u64,
    before: Option<u64>,
    wait_ms: u64,
) -> Result<Screen, String> {
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    let (mut seq, mut changed) = (before, Instant::now());
    loop {
        sleep(Duration::from_millis(200)).await;
        let screen = read(&target.device, &target.target_ref, lines).await?;
        if seq != Some(screen.seq) {
            (seq, changed) = (Some(screen.seq), Instant::now());
        }
        let quiet = changed.elapsed().as_millis();
        let settled = before != Some(screen.seq)
            && match screen.state.as_str() {
                "working" => false,
                "idle" | "attention" => quiet >= 350,
                _ => quiet >= 800,
            };
        if settled || screen.state == "exited" || Instant::now() >= deadline {
            return Ok(screen);
        }
    }
}

fn wait_ms(args: &Value) -> Option<u64> {
    opt_u64(args, "waitMs")
        .or_else(|| opt_u64(args, "captureLines").map(|_| 1200))
        .map(|wait| wait.min(MAX_WAIT_MS))
}

/// 观察不到输出的说法。走到这里输入一定已经写入，所以永远不是错误。
fn delivered_but_unseen(handle: &str, closed: bool, error: &str) -> String {
    if closed {
        format!("Sent to {handle}. The terminal has closed since; do not send again.")
    } else {
        format!("Sent to {handle}, but its output could not be read: {error}. The input was delivered; do not send it again, use berth_terminal_capture to look.")
    }
}

/// 引用已不在运行中的终端里。
async fn closed(target: &Target) -> bool {
    fetch(&target.device).await.is_ok_and(|entries| {
        !entries
            .iter()
            .any(|entry| field(entry, "target_ref") == target.target_ref && entry["status"] == "running")
    })
}

pub(super) async fn send(args: &Value) -> Result<String, String> {
    let target = resolve(args, true).await?;
    let handle = &target.handle;
    let Some(wait) = wait_ms(args) else {
        deliver(&target, args).await?;
        return Ok(format!("Sent to {handle}."));
    };
    let lines = opt_u64(args, "captureLines").unwrap_or(30).clamp(1, 200);
    let before = read(&target.device, &target.target_ref, lines).await.ok();
    deliver(&target, args).await?;
    let screen = match observe(&target, lines, before.as_ref().map(|b| b.seq), wait).await {
        Ok(screen) => screen,
        Err(error) => return Ok(delivered_but_unseen(handle, closed(&target).await, &error)),
    };
    let content = text::clean(&screen.content);
    remember(&target.target_ref, screen.seq, &content);
    let added = match &before {
        Some(before) => text::added_lines(&text::clean(&before.content), &content),
        None => content,
    };
    let head = format!("Sent to {handle} [seq={} | state={}", screen.seq, screen.state);
    if added.trim().is_empty() {
        return Ok(format!(
            "{head}] (delivered; no new output within {wait} ms, read later with sinceSeq={})",
            screen.seq
        ));
    }
    let (body, note) = filtered(args, added);
    Ok(format!("{head}{note}]\n{}", text::keep_tail(body, DEFAULT_CHARS)))
}

pub(super) fn definitions() -> Vec<Value> {
    let target = json!({ "type": "string", "description": "Handle (`proj:3`, or `device/proj:3` on another device), pane number in this workspace (`3`), keywords (`dev`, `macmini claude`), or `other` when only one other terminal is running. Keywords are tried in this workspace first, then in all projects and devices. No match or several matches return the candidates." });
    let device = json!({ "type": "string", "description": "Look only on this mesh device (name or node_id). Requires controller role." });
    let grep = json!({ "type": "string", "description": "Case-insensitive regex; return only matching lines with context." });
    let context = json!({ "type": "integer", "minimum": 0, "maximum": 20, "description": "Lines around each `grep` match (default 2)." });
    vec![
        json!({
            "name": "berth_terminal_capture",
            "description": "Read recent output from a terminal. Use `grep` to hunt for errors, and `sinceSeq` with the `seq` of your previous read to get only what is new.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": target,
                    "lines": { "type": "integer", "minimum": 1, "description": "Trailing lines to read (default 40)." },
                    "grep": grep,
                    "contextLines": context,
                    "sinceSeq": { "type": "integer", "minimum": 0, "description": "`seq` from your previous read of this terminal; return only newer output." },
                    "raw": { "type": "boolean", "description": "Keep blank lines and spinner frames (default false)." },
                    "device": device,
                },
                "required": ["target"]
            }
        }),
        json!({
            "name": "berth_terminal_send",
            "description": "Send text and/or a key to another terminal. `text` is followed by Enter unless `enter` is false or `key` is given; multi-line text is pasted. Pass `waitMs` to wait for and return the new output. A result starting with \"Sent\" means the input was delivered, even if no output came back: do not send it again.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": target,
                    "text": { "type": "string", "description": "Text or command to type." },
                    "enter": { "type": "boolean", "description": "Press Enter after `text` (default true)." },
                    "key": { "type": "string", "description": "Named key to send after `text`, instead of Enter (e.g. C-c, Escape, Tab)." },
                    "paste": { "type": "boolean", "description": "Use bracketed paste (default: only for multi-line text)." },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 15000, "description": "Wait up to this long for output to settle and return what is new." },
                    "captureLines": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Trailing lines to look at when waiting (default 30)." },
                    "grep": grep,
                    "contextLines": context,
                    "allowSelf": { "type": "boolean", "description": "Allow sending to your own terminal (default false)." },
                    "device": device,
                },
                "required": ["target"]
            }
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entries() -> Vec<Value> {
        let entry = |id: u64, project: &str, pane: u64, title: &str, cwd: &str, status: &str| {
            json!({ "project_id": id, "project_name": project, "session": format!("s{id}"), "pane_id": pane,
                    "title": title, "cwd": cwd, "status": status, "target_ref": format!("v1.{id}.{pane}") })
        };
        vec![
            entry(1, "demo", 1, "me", "/demo", "running"),
            entry(1, "demo", 2, "pnpm dev", "/demo/web", "running"),
            entry(1, "demo", 3, "sh", "/demo", "running"),
            entry(1, "demo", 4, "old dev", "/demo", "exited"),
            entry(2, "other-app", 2, "pnpm dev", "/other", "running"),
            json!({ "session": "berth-terminal-x", "pane_id": 3, "title": "loose", "cwd": "/tmp", "status": "running", "target_ref": "v1.x" }),
        ]
    }

    fn here() -> Here {
        Here { device: None, own_ref: Some("v1.1.1".into()), cwd: Some("/demo".into()) }
    }

    fn preview(target_ref: &str, agent: &str, last_line: &str) -> Previews {
        HashMap::from([(
            target_ref.to_owned(),
            Preview { agent: agent.into(), state: "idle".into(), last_line: last_line.into() },
        )])
    }

    fn found(target: &str, previews: &Previews, for_input: bool) -> Option<String> {
        find(&entries(), target, &here(), previews, for_input)
            .ok()
            .map(|entry| field(entry, "target_ref").to_owned())
    }

    #[test]
    fn terminals_are_found_by_handle_number_or_keyword() {
        let none = Previews::new();
        for (target, expected) in [
            ("demo:2", "v1.1.2"),
            ("v1.2.2", "v1.2.2"),
            ("2:2", "v1.2.2"),
            ("other:2", "v1.2.2"),
            ("berth-terminal-x", "v1.x"),
            // 编号与关键词只在当前工作区里找，别的项目的同名终端不算。
            ("2", "v1.1.2"),
            ("DEV", "v1.1.2"),
            // 几个词可以分别落在标题和目录上。
            ("web pnpm", "v1.1.2"),
        ] {
            assert_eq!(found(target, &none, true).as_deref(), Some(expected), "{target}");
        }
        assert_eq!(found("nope", &none, false), None);
        assert_eq!(found("other", &none, false), None, "两个候选时不能猜");
    }

    #[test]
    fn only_keywords_are_searched_on_all_devices() {
        for exact in ["3", "demo:3", "/p/demo:3", "v1.abc", "other", "auto"] {
            assert!(!is_keyword(exact), "{exact}");
        }
        assert!(is_keyword("macmini claude") && is_keyword("dev"));
        assert_eq!(split_device("macmini/小工具:9"), Some(("macmini", "小工具:9")));
        for local in ["demo:3", "/p/demo:3", "src/web", "/p/demo"] {
            assert_eq!(split_device(local), None, "{local}");
        }
    }

    #[test]
    fn a_search_hit_is_used_only_when_it_is_the_one() {
        let hit = |device: Option<&str>, handle: Option<&str>| FoundTerminal {
            device: device.map(str::to_owned),
            handle: handle.map(str::to_owned),
            line: String::new(),
        };
        let at = |device: Option<&str>, target: &str| Some((device.map(str::to_owned), target.to_owned()));
        assert_eq!(locate(&[], "x"), None);
        assert_eq!(locate(&[hit(None, Some("a:1"))], "x"), at(None, "a:1"));
        assert_eq!(locate(&[hit(Some("mac"), Some("a:1"))], "mac x"), at(Some("mac"), "a:1"));
        assert_eq!(locate(&[hit(None, Some("a:1")), hit(Some("mac"), Some("a:1"))], "x"), None);
        // 旧版节点：去那台用设备名以外的词找。
        let old = || hit(Some("mac"), None);
        assert_eq!(locate(&[old(), old()], "Mac 小工具 pi"), at(Some("mac"), "小工具 pi"));
        assert_eq!(locate(&[old()], "mac"), at(Some("mac"), "other"));
        assert_eq!(locate(&[old(), hit(Some("vps"), None)], "x"), None);
    }

    #[test]
    fn handles_on_another_device_carry_its_name() {
        let entries = entries();
        let there = Here::new(&Some("macmini".into()));
        assert!(describe(&[&entries[1]], &Previews::new(), &there).starts_with("- macmini/demo:2 "));
    }

    #[test]
    fn output_text_never_decides_where_input_goes() {
        let previews = preview("v1.1.3", "codex", "listening on 3000");
        assert_eq!(found("codex", &previews, true).as_deref(), Some("v1.1.3"));
        assert_eq!(found("3000", &previews, false).as_deref(), Some("v1.1.3"));
        assert_eq!(found("listening", &previews, true), None);
        assert_eq!(found("demo codex", &previews, true).as_deref(), Some("v1.1.3"));
    }

    #[test]
    fn candidates_are_described_well_enough_to_pick_one() {
        let entries = entries();
        let Err(Miss::Many(hits)) = find(&entries, "other", &here(), &Previews::new(), true) else {
            panic!("expected several candidates");
        };
        let listed = describe(&hits, &preview("v1.1.3", "codex", "done"), &here());
        assert_eq!(
            listed,
            "- demo:2 [running] pnpm dev cwd=/demo/web\n- demo:3 [agent=codex, idle] sh cwd=/demo | last: done"
        );
        // 项目重名时给出能用的写法。
        let mut twins = [entries[1].clone(), entries[4].clone()];
        twins[1]["project_name"] = "demo".into();
        let listed = describe(&twins.iter().collect::<Vec<_>>(), &Previews::new(), &here());
        assert!(listed.contains("- 1:2 ") && listed.contains("- 2:2 "), "{listed}");
    }

    #[test]
    fn preview_skips_a_bare_prompt() {
        assert_eq!(last_line("boom\nme@host:~$\n"), "boom");
        assert_eq!(last_line("$"), "$");
        assert_eq!(last_line(""), "");
    }

    #[test]
    fn delivery_results_never_invite_a_resend() {
        for text in [
            delivered_but_unseen("demo:2", true, "gone"),
            delivered_but_unseen("demo:2", false, "timeout"),
        ] {
            assert!(text.starts_with("Sent to demo:2") && text.contains("do not send"), "{text}");
        }
        let unknown = r#"{"error":{"kind":"timeout","message":"slow","outcome":"unknown"}}"#;
        assert!(delivery_error("The text", "demo:2", false, unknown).contains("may or may not"));
        let rejected = r#"{"error":{"kind":"stale_target","message":"gone"}}"#;
        assert_eq!(
            delivery_error("The text", "demo:2", false, rejected),
            "The text was not sent to demo:2: gone"
        );
        assert!(delivery_error("The text", "demo:2", true, "link lost").contains("may or may not"));
    }

    /// 本机读写直接调内部函数（以前另起 `berth` 子进程）；错误仍带机器信封，否则「有没有送达」就判断不了。
    #[tokio::test]
    async fn local_calls_keep_the_machine_error() {
        let target = Target { device: None, target_ref: "v1.bad".into(), handle: "demo:2".into() };
        for error in [
            write(&target, Some("ls"), None, false).await.unwrap_err(),
            read(&None, "v1.bad", 5).await.err().unwrap(),
        ] {
            let detail: Value = serde_json::from_str(&error).unwrap_or_else(|_| panic!("{error}"));
            assert_eq!(detail["error"]["kind"], "invalid_params");
        }
        let sent = deliver(&target, &json!({ "text": "ls" })).await.unwrap_err();
        assert!(sent.starts_with("The text was not sent to demo:2: "), "{sent}");
        assert!(!sent.contains('{'), "{sent}");
    }
}
