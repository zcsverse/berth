//! 群成员的 ACP 进程：群组运行时（`berth group watch`）用官方 crate
//! `agent-client-protocol` 起插件给的适配器，发消息、收流式回答，答完写回群账本。
//!
//! - ACP 成员在账本里是 `joined`，`target_ref` 为 `acp:<成员>`，不占终端；
//! - 每个群各自的成员：每个 (群, 成员) 一个线程 + 一个适配器进程（独立进程组，crate 负责整组回收），
//!   一条会话（规则 4：会话 = 专家 × 群），Agent 在群目录运行；群目录改了，下一条消息起新进程、开新会话；
//! - 会话 id 在第一次发出 prompt 时才记下：从没发过 prompt 的会话不恢复；
//! - 恢复优先 `session/resume`，否则 `session/load`（重放的 update 丢弃，不入账）；只有 -32002 才新建并在群里写明；
//! - 审批：`session/request_permission` 写成账本里的 `permission` 事件，等 `permission_reply`（不超时，规则 Q-3）。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    CancelNotification, ContentBlock, InitializeRequest, LoadSessionRequest, NewSessionRequest,
    PromptRequest, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    ResumeSessionRequest, SelectedPermissionOutcome, SessionConfigKind, SessionConfigOption,
    SessionConfigOptionCategory, SessionConfigSelectOptions, SetSessionConfigOptionRequest, SessionId,
    SessionNotification, SessionUpdate, StopReason, TextContent, ToolCall, ToolCallContent, ToolCallStatus, ToolKind,
};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::{AcpAgent, AcpAgentConfig, Agent, Client, ErrorCode};
use berth_project_core::tasks::group::{self, Member};
use futures::channel::mpsc::{unbounded, UnboundedReceiver, UnboundedSender};
use futures::{FutureExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::watch::{member_state, save_state, MemberState};
use crate::{deliver, text, Ctx};

/// ACP 成员的 `target_ref` 前缀。
pub(crate) const PREFIX: &str = "acp:";

pub fn is_acp(target_ref: &str) -> bool {
    target_ref.starts_with(PREFIX)
}

/// 插件 `acp(ctx)` 返回的启动规格（`berth tools launch <launch.js> --acp`）。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub argv: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub session_meta: Option<Map<String, Value>>,
    /// 插件的临时目录：适配器退出后删除。
    #[serde(default)]
    pub tmp: Option<PathBuf>,
    /// `ctx.provider` + `ctx.model` 在适配器会话的 model 配置项（category `model`）里对应的值；
    /// 运行中的会话列着它时，换服务商 / 模型直接 `session/set_config_option`，不重启。
    #[serde(default)]
    pub model_option: Option<String>,
    /// 这次启动的清单 id：会话 id 记在它旁边。
    #[serde(default)]
    pub launch: Option<String>,
}

/// 一个 ACP 成员：名字、所用插件、工作目录（群目录），在启动栏选的值（含专家）与服务商（入群时的，或之后改的）。
#[derive(Debug, Clone, PartialEq)]
pub struct Joined {
    pub name: String,
    /// 所在的群。
    pub group: String,
    pub agent: String,
    pub cwd: PathBuf,
    /// 原样交给插件 `acp(ctx)` 的 `ctx.inputs`。
    pub inputs: Value,
    /// 服务商档案 id 与模型：群记录只存 id，Key 由 CLI 在每次启动时写成一次性启动档案。
    pub provider: Option<(i64, Option<String>)>,
}

fn tool_file(agent: &str, file: &str) -> Option<Value> {
    let path = berth_tool_core::paths::tools_root().join(agent).join(file);
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// 启动输入去掉选服务商 / 模型的项（`optionsFrom` 为 `providerVendor` / `providerModels`，GUI 把所选值同时放进去）：
/// 剩下的变了才须重启 Agent，服务商与模型由运行时按会话的 model 配置项决定能否不重启切换。
fn launch_inputs(agent: &str, inputs: &Value) -> Value {
    let mut inputs = inputs.clone();
    let items = tool_file(agent, "launchbar.json").and_then(|launchbar| launchbar["items"].as_array().cloned());
    if let (Some(map), Some(items)) = (inputs.as_object_mut(), items) {
        for item in items.iter().filter(|item| matches!(item["optionsFrom"].as_str(), Some("providerVendor" | "providerModels"))) {
            if let Some(id) = item["id"].as_str() {
                map.remove(id);
            }
        }
    }
    inputs
}

/// `berth tools launch` 的参数（脚本之后）。
fn launch_args(member: &Joined) -> Vec<String> {
    let inputs = if member.inputs.is_object() { member.inputs.clone() } else { json!({}) };
    let mut args = vec!["--acp".to_owned(), "--berth-launch-inputs".to_owned(), inputs.to_string()];
    if let Some((id, model)) = &member.provider {
        args.extend(["--berth-provider-id".to_owned(), id.to_string()]);
        if let Some(model) = model {
            args.extend(["--berth-provider-model".to_owned(), model.clone()]);
        }
    }
    args
}

/// 求成员的启动规格；测试注入假 Agent。
pub type Launcher = Box<dyn Fn(&Ctx, &Joined) -> Result<Spec, String>>;

/// 经 berth CLI 运行插件的 `acp(ctx)`。
pub fn cli_launcher() -> Launcher {
    Box::new(|ctx, member| {
        let script = berth_tool_core::paths::tools_root().join(&member.agent).join("launch.js");
        let mut command = Command::new(&ctx.cli);
        // 定时待办的对话没人在旁边：插件据此取无人值守的启动项。
        if let Some(todo) = member.group.strip_prefix(crate::ROUTINE_PREFIX) {
            command.env("BERTH_TODO_ID", todo);
        }
        let output = command
            .args(["tools", "launch"])
            .arg(&script)
            .args(launch_args(member))
            .current_dir(&member.cwd)
            .stdin(Stdio::null())
            .output()
            .map_err(|error| format!("{}: {error}", ctx.cli.display()))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(stderr.trim().to_owned());
        }
        let last = stdout.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or_default();
        serde_json::from_str(last).map_err(|error| format!("acp spec: {error}"))
    })
}

enum Cmd {
    Prompt { seq: u64, from: String, text: String },
    Cancel,
    Answer { request: u64, option: Option<String> },
    /// 切到 model 配置项的这个值（换服务商 / 模型）。
    Model { value: String },
}

/// 会话的 model 配置项：id 与可选的值（`session/new` / `load` / 切换后的回应里取）。
#[derive(Debug, Clone)]
struct Models {
    id: String,
    values: Vec<String>,
}

struct Worker {
    tx: UnboundedSender<Cmd>,
    busy: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    /// 进程按什么起的（目录、Agent、启动栏值、服务商）：目录改了就停掉，下一条消息按新目录起；
    /// 其余改了见 [`Acp::switch`]。
    member: Joined,
    models: Arc<std::sync::Mutex<Option<Models>>>,
}

/// (群, 成员)。
type Key = (String, String);

/// 运行时里全部 ACP 成员（空间里各个群的）。
pub struct Acp {
    launcher: Launcher,
    workers: HashMap<Key, Worker>,
    /// 已转交的审批应答、已执行的停止 / 新会话（群, 账本 seq）。
    answered: HashSet<(String, u64)>,
    /// 各群在运行时第一次看到时账本已到哪条：之前的停止 / 新会话已经过时，不再执行。
    since: HashMap<String, u64>,
    recovered: bool,
}

impl Acp {
    pub fn new(launcher: Launcher) -> Self {
        Self { launcher, workers: HashMap::new(), answered: HashSet::new(), since: HashMap::new(), recovered: false }
    }

    /// 有成员正在一轮里（或刚收到还没处理完的消息）。
    pub fn busy(&self) -> bool {
        self.workers.values().any(|worker| worker.busy.load(Ordering::SeqCst))
    }

    /// 取消成员当前这一轮。
    fn cancel(&self, key: &Key) {
        if let Some(worker) = self.workers.get(key) {
            let _ = worker.tx.unbounded_send(Cmd::Cancel);
        }
    }

    /// 一轮：结束了的线程收掉；逐个群给 ACP 成员发它还没收到的消息、转交审批应答。返回是否有成员在忙。
    pub fn tick(&mut self, ctx: &Ctx) -> bool {
        self.workers.retain(|_, worker| !worker.handle.as_ref().is_some_and(JoinHandle::is_finished));
        if !self.recovered {
            self.recovered = true;
            recover_interrupted(&ctx.main);
        }
        let groups = group::chat_groups(&ctx.main).unwrap_or_default();
        // 删掉的群：停掉它的成员。
        self.workers.retain(|(name, _), _| groups.contains(name));
        for name in groups {
            // ponytail: 每轮读一遍所有群的账本（增量缓存只留最近几份）；群多到读不过来再按叫醒的群读。
            if let Ok(events) = group::events_shared(&ctx.main, &name) {
                self.tick_group(ctx, &name, &events);
            }
        }
        self.busy()
    }

    /// 成员设置改了：只换了服务商 / 模型、且新设置对应的 model 值在运行中的会话里列着 → 让会话切过去，返回 true；
    /// 否则（换了 Agent 或启动栏值、Agent 没有 model 配置项、值不在列表里）返回 false，由调用方停掉进程，
    /// 下一条消息按新设置起进程并恢复会话（换 Agent 时会话已在改设置时清掉，开新会话）。
    fn switch(&mut self, ctx: &Ctx, joined: &Joined) -> bool {
        let Some(worker) = self.workers.get_mut(&(joined.group.clone(), joined.name.clone())) else {
            return false;
        };
        if worker.member.agent != joined.agent
            || launch_inputs(&joined.agent, &worker.member.inputs)
                != launch_inputs(&joined.agent, &joined.inputs)
        {
            return false;
        }
        let Ok(spec) = (self.launcher)(ctx, joined) else {
            return false;
        };
        if let Some(tmp) = &spec.tmp {
            let _ = std::fs::remove_dir_all(tmp);
        }
        let listed = worker.models.lock().ok().and_then(|models| models.clone());
        let Some(value) = spec.model_option.filter(|value| listed.is_some_and(|models| models.values.contains(value))) else {
            return false;
        };
        let _ = worker.tx.unbounded_send(Cmd::Model { value });
        worker.member = joined.clone();
        true
    }

    fn tick_group(&mut self, ctx: &Ctx, name: &str, events: &[Value]) {
        let since = *self.since.entry(name.to_owned()).or_insert_with(|| events.last().map_or(0, group::seq));
        let present = group::members(events);
        let settings = group::settings(&ctx.main, name).ok();
        let dir = settings.as_ref().map_or_else(|| ctx.main.clone(), group::Settings::dir);
        // 移出群的：断开连接即停掉进程（crate 杀整个进程组），正在答的那轮标为中断。
        // 群目录改了：同样停掉，下一条消息在新目录起进程、开新会话（旧会话不再恢复）。
        self.workers.retain(|(group, member), worker| {
            group != name || (present.iter().any(|present| &present.name == member) && worker.member.cwd == dir)
        });
        let key = |member: &str| (name.to_owned(), member.to_owned());
        for event in events.iter().filter(|event| group::seq(event) > since) {
            let action = text(event, "event");
            if !matches!(action, Some("acp_stop" | "acp_new" | "acp_handoff"))
                || !self.answered.insert((name.to_owned(), group::seq(event)))
            {
                continue;
            }
            let Some(member) = text(event, "to") else { continue };
            if action == Some("acp_stop") {
                self.cancel(&key(member));
            } else {
                // 新会话：停掉进程，下一条消息起新进程时没有可恢复的会话（`control` 已清掉）。
                // 交给终端：停掉进程，会话由终端打开；交回后下一条消息起新进程 load 同一会话。
                self.workers.remove(&key(member));
            }
        }
        for member in present {
            let Some(body) = member.bodies.iter().find(|body| is_acp(&body.target_ref)) else {
                continue;
            };
            // 会话在终端里：消息留着，交回后再投。
            if handed(events, &member.name).is_some() {
                continue;
            }
            let (mut since, pending) = deliver::pending(&ctx.main, name, events, &member);
            let Some(last) = pending.last().map(|event| group::seq(event)) else {
                continue;
            };
            let Some(mut joined) = joined(events, name, &member) else {
                continue;
            };
            joined.cwd = dir.clone();
            if self.workers.get(&key(&member.name)).is_some_and(|worker| worker.member != joined) && !self.switch(ctx, &joined) {
                self.workers.remove(&key(&member.name));
            }
            if !self.workers.contains_key(&key(&member.name)) {
                match (self.launcher)(ctx, &joined) {
                    Ok(mut spec) => {
                        own_cli_first(&mut spec.env, &ctx.cli);
                        self.workers.insert(key(&member.name), spawn(ctx.main.clone(), joined, spec));
                    }
                    Err(error) => {
                        // 起不来：这些消息记一条「不可用」，不反复重试。
                        let _ = group::set_delivered(&ctx.main, name, &member.name, &body.target_ref, last);
                        let _ = group::append(
                            &ctx.main,
                            name,
                            notice(&member.name, "acp_unavailable", Some(last), &format!("起不来：{error}")),
                        );
                        continue;
                    }
                }
            }
            let worker = &self.workers[&key(&member.name)];
            for event in &pending {
                worker.busy.store(true, Ordering::SeqCst);
                let seq = group::seq(event);
                // 群上下文：上次投递之后群里其他人的话，只补增量，不因群事件重开会话。
                let room = settings
                    .as_ref()
                    .and_then(|settings| {
                        deliver::room_window(events, &member.name, since, seq, settings.context_items, settings.context_chars)
                    })
                    .unwrap_or_default();
                since = seq;
                let _ = worker.tx.unbounded_send(Cmd::Prompt {
                    seq,
                    from: text(event, "author").unwrap_or(group::USER).to_owned(),
                    text: format!("{room}{}", text(event, "text").unwrap_or_default()),
                });
            }
            let _ = group::set_delivered(&ctx.main, name, &member.name, &body.target_ref, last);
        }
        for event in events {
            if text(event, "event") != Some("permission_reply") || !self.answered.insert((name.to_owned(), group::seq(event))) {
                continue;
            }
            let Some(request) = event.get("reply_to").and_then(Value::as_u64) else {
                continue;
            };
            let owner = events
                .iter()
                .find(|other| group::seq(other) == request)
                .and_then(|other| text(other, "author"));
            if let Some(worker) = owner.and_then(|owner| self.workers.get(&key(owner))) {
                let option = text(event, "option").map(str::to_owned);
                let _ = worker.tx.unbounded_send(Cmd::Answer { request, option });
            }
        }
    }
}

impl Drop for Acp {
    /// 运行时退出：关掉命令通道，各线程结束会话，crate 关 stdin、等退出、必要时杀整个进程组。
    fn drop(&mut self) {
        let workers: Vec<Worker> = self.workers.drain().map(|(_, worker)| worker).collect();
        let handles: Vec<JoinHandle<()>> = workers.into_iter().filter_map(|mut worker| worker.handle.take()).collect();
        let deadline = Instant::now() + Duration::from_secs(5);
        for handle in handles {
            while !handle.is_finished() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }
}

/// 成员最近一次入群事件里的插件、目录与专家（`group` 是这份账本所在的群）。
pub fn joined(events: &[Value], group: &str, member: &Member) -> Option<Joined> {
    let at = events.iter().rposition(|event| {
        text(event, "kind") == Some("joined")
            && text(event, "author") == Some(member.name.as_str())
            && text(event, "target_ref").is_some_and(is_acp)
    })?;
    let event = &events[at];
    // 入群之后改过设置（`acp_settings`）：Agent、启动栏值、服务商取最近一次改的。
    let settings = events[at..]
        .iter()
        .rev()
        .find(|event| text(event, "event") == Some("acp_settings") && text(event, "to") == Some(member.name.as_str()))
        .unwrap_or(event);
    Some(Joined {
        name: member.name.clone(),
        group: group.to_owned(),
        agent: text(settings, "agent")?.to_owned(),
        cwd: PathBuf::from(text(event, "cwd")?),
        // 旧记录只有 `expert`。
        inputs: settings.get("inputs").cloned().unwrap_or_else(|| match text(event, "expert") {
            Some(expert) => json!({ "expert": expert }),
            None => json!({}),
        }),
        provider: settings.get("provider").and_then(Value::as_i64).map(|id| (id, text(settings, "model").map(str::to_owned))),
    })
}

/// Agent 里的 `berth` 要是拉起它的这一份，与终端里一致；PATH 上的可能是旧版，也可能没有。
/// 后台进程有几条拉起路径，环境不一样，所以在起 Agent 的这一处统一加。
fn own_cli_first(env: &mut BTreeMap<String, String>, cli: &Path) {
    let Some(dir) = cli.parent().filter(|dir| dir.is_absolute()) else {
        return;
    };
    let current = env.get("PATH").map(std::ffi::OsString::from).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
    let path = std::env::join_paths(std::iter::once(dir.to_path_buf()).chain(std::env::split_paths(&current)));
    if let Some(path) = path.ok().and_then(|path| path.into_string().ok()) {
        env.insert("PATH".into(), path);
    }
}

fn spawn(main: PathBuf, member: Joined, spec: Spec) -> Worker {
    let (tx, rx) = unbounded();
    let busy = Arc::new(AtomicBool::new(false));
    let flag = busy.clone();
    let launched = member.clone();
    let models: Arc<std::sync::Mutex<Option<Models>>> = Arc::default();
    let listed = models.clone();
    let handle = std::thread::spawn(move || {
        let tmp = spec.tmp.clone();
        let session = Session {
            main,
            member,
            meta: spec.session_meta.clone(),
            launch: spec.launch.clone(),
            busy: flag.clone(),
            turn: Default::default(),
            models: listed,
        };
        let result = futures::executor::block_on(run(&session, spec, rx));
        // 适配器崩溃时 crate 直接结束连接：进行中的一轮在这里标为中断，下一条消息再按会话恢复。
        if let Some(seq) = session.turn.lock().ok().and_then(|mut turn| turn.take()) {
            let reason = result.as_ref().err().map_or("适配器已退出", String::as_str);
            session.system("turn_interrupted", Some(seq), &format!("这一轮中断：{reason}"));
        }
        session.live(None);
        if let Err(error) = result {
            eprintln!("berth group acp {}: {error}", session.member.name);
        }
        flag.store(false, Ordering::SeqCst);
        if let Some(tmp) = tmp {
            let _ = std::fs::remove_dir_all(tmp);
        }
    });
    Worker { tx, busy, handle: Some(handle), member: launched, models }
}

struct Session {
    main: PathBuf,
    member: Joined,
    meta: Option<Map<String, Value>>,
    launch: Option<String>,
    busy: Arc<AtomicBool>,
    /// 进行中的一轮回答的是哪条消息。
    turn: std::sync::Mutex<Option<u64>>,
    /// 会话的 model 配置项（运行时据此判断能否不重启换模型）。
    models: Arc<std::sync::Mutex<Option<Models>>>,
}

impl Session {
    fn target_ref(&self) -> String {
        format!("{PREFIX}{}", self.member.name)
    }

    fn state(&self) -> MemberState {
        member_state(&self.main, &self.member.group, &self.member.name, &self.target_ref()).unwrap_or_default()
    }

    /// 可恢复的会话：按当前群目录查 `sessionsByCwd`（兼容旧记录单 `sessionId`）。
    fn resumable(&self) -> Option<String> {
        let state = self.state();
        let cwd = self.member.cwd.to_string_lossy();
        state.session_for_cwd(&cwd)
    }

    fn save(&self, session: &SessionId) {
        let mut state = self.state();
        let cwd = self.member.cwd.to_string_lossy().into_owned();
        state.set_session_for_cwd(&cwd, session.0.to_string());
        save_state(&self.main, &self.member.group, &self.member.name, &self.target_ref(), &state);
    }

    /// 记下会话回应里的 model 配置项（没有回应里的配置项时不动）。
    fn models(&self, options: Option<Vec<SessionConfigOption>>) {
        let Some(options) = options else { return };
        let found = options.into_iter().find_map(|option| {
            let SessionConfigKind::Select(select) = option.kind else { return None };
            if option.category != Some(SessionConfigOptionCategory::Model) {
                return None;
            }
            let values = match select.options {
                SessionConfigSelectOptions::Ungrouped(options) => options,
                SessionConfigSelectOptions::Grouped(groups) => groups.into_iter().flat_map(|group| group.options).collect(),
                _ => Vec::new(),
            };
            Some(Models { id: option.id.0.to_string(), values: values.into_iter().map(|value| value.value.0.to_string()).collect() })
        });
        if let Ok(mut models) = self.models.lock() {
            *models = found;
        }
    }

    fn append(&self, event: Value) -> Option<u64> {
        group::append(&self.main, &self.member.group, event).ok().map(|written| group::seq(&written))
    }

    /// 进行中这一轮到目前的过程（群页流式显示）；`None` 时删掉。
    fn live(&self, turn: Option<&Turn>) {
        let path = live_path(&self.main, &self.member.group, &self.member.name);
        let Some(turn) = turn else {
            let _ = std::fs::remove_file(path);
            return;
        };
        let _ = std::fs::create_dir_all(path.parent().unwrap_or(&self.main));
        // 写好再换上去：流式时读得很勤，读到写了一半的文件会当成「没在回答」。
        let next = path.with_extension("tmp");
        let live = json!({ "ask": turn.seq, "lines": turn.steps(&self.member.cwd, true), "text": turn.text.trim() });
        if std::fs::write(&next, live.to_string()).is_ok() {
            let _ = std::fs::rename(next, path);
        }
    }

    /// 运行时代成员说明一件事（中断、失败、上下文丢失）：记成它发给用户的回答，`event` 标明是哪种，
    /// 群页按回答挂在那条提问下。
    fn system(&self, event: &str, reply_to: Option<u64>, text: &str) {
        self.append(notice(&self.member.name, event, reply_to, text));
    }
}

fn notice(member: &str, event: &str, reply_to: Option<u64>, text: &str) -> Value {
    json!({
        "kind": "message", "source": "transcript", "event": event, "author": member, "to": group::USER,
        "reply_to": reply_to, "text": text,
    })
}

/// 运行时刚起来：上一个运行时没正常退出（被杀、崩溃）时留下的 live 文件说明那一轮没答完，
/// 补记中断并清掉，群页不会一直显示「正在回答」。`acp/<群>/<成员>.live.json`。
fn recover_interrupted(main: &Path) {
    let root = group::runtime_dir(main).join("acp");
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        files.extend(std::fs::read_dir(entry.path()).into_iter().flatten().flatten().map(|file| (name.clone(), file.path())));
    }
    for (name, path) in files {
        let Some(member) = path.file_name().and_then(|name| name.to_str()).and_then(|name| name.strip_suffix(".live.json"))
        else {
            continue;
        };
        let ask = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|live| live["ask"].as_u64());
        let _ = group::append(main, &name, notice(member, "turn_interrupted", ask, "这一轮中断：群组运行时意外退出"));
        let _ = std::fs::remove_file(&path);
    }
}

/// 会话交给了终端（最近一次 `acp_handoff` 之后没有交回、也没有重新入群）：交接事件；否则 None。
pub fn handed<'a>(events: &'a [Value], member: &str) -> Option<&'a Value> {
    events
        .iter()
        .rev()
        .find(|event| match (text(event, "kind"), text(event, "event")) {
            (Some("joined"), _) => text(event, "author") == Some(member),
            (Some("system"), Some("acp_handoff" | "acp_return")) => text(event, "to") == Some(member),
            _ => false,
        })
        .filter(|event| text(event, "event") == Some("acp_handoff"))
}

/// 忘掉成员在这个群记下的会话：下次起进程时开新会话。
pub(crate) fn forget_session(main: &Path, name: &str, member: &str) {
    let target_ref = format!("{PREFIX}{member}");
    if let Some(mut state) = member_state(main, name, member, &target_ref) {
        state.clear_all();
        save_state(main, name, member, &target_ref, &state);
    }
}

/// 交给成员进程：它的运行态文件。成员没有终端，在它里面跑的 `berth` 靠这个知道自己是哪个会话。
const MEMBER_STATE_ENV: &str = "BERTH_MEMBER_STATE";

/// 当前进程所在的群成员正在用的会话；不在成员里为 `None`。
pub fn own_session() -> Option<String> {
    let path = std::env::var_os(MEMBER_STATE_ENV).filter(|path| !path.is_empty())?;
    serde_json::from_slice::<super::watch::MemberState>(&std::fs::read(path).ok()?).ok()?.session_id
}

/// 仅清除目标目录的记忆会话，保留其余目录的 `sessionsByCwd`。
pub(crate) fn forget_session_for_cwd(main: &Path, name: &str, member: &str, cwd: &Path) {
    let target_ref = format!("{PREFIX}{member}");
    if let Some(mut state) = member_state(main, name, member, &target_ref) {
        let cwd_str = cwd.to_string_lossy();
        state.clear_session_for_cwd(&cwd_str);
        save_state(main, name, member, &target_ref, &state);
    }
}

fn live_path(main: &Path, name: &str, member: &str) -> PathBuf {
    group::runtime_dir(main).join("acp").join(name).join(format!("{member}.live.json"))
}

/// 成员在这个群正在回答的提问与到目前的过程；没在答为 `None`。
pub fn live(main: &Path, name: &str, member: &str) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(live_path(main, name, member)).ok()?).ok()
}

/// 正在回答的成员各自的会话。
pub fn live_sessions(main: &Path) -> Vec<String> {
    let entries = |dir: PathBuf| std::fs::read_dir(dir).into_iter().flatten().flatten();
    entries(group::runtime_dir(main).join("acp"))
        .flat_map(|group| entries(group.path()).map(move |file| (group.file_name(), file.file_name())))
        .filter_map(|(name, file)| {
            let member = file.to_str()?.strip_suffix(".live.json")?;
            member_state(main, name.to_str()?, member, &format!("{PREFIX}{member}"))?.session_id
        })
        .collect()
}

/// 适配器推来的东西：会话更新，或一个审批请求（附上应答它的函数）。
enum Incoming {
    Update(SessionNotification),
    Permission(RequestPermissionRequest, Box<dyn FnOnce(RequestPermissionResponse) + Send>),
}

async fn run(session: &Session, spec: Spec, rx: UnboundedReceiver<Cmd>) -> Result<(), String> {
    let program = spec.argv.first().ok_or("acp spec: empty argv")?;
    // 运行时可能继承了拉起它的终端的身份：适配器（及其 Agent 的 hook）不能冒充那个终端。
    let config = AcpAgentConfig::new(program)
        .args(spec.argv.iter().skip(1).cloned())
        .envs(spec.env)
        .env("BERTH_TARGET_REF", "")
        .env("BERTH_AGENT_TTY", "")
        .env(MEMBER_STATE_ENV, group::member_state_path(&session.main, &session.member.group, &session.member.name, &session.target_ref()).to_string_lossy());
    let (in_tx, in_rx) = unbounded::<Incoming>();
    let updates = in_tx.clone();
    let permissions = in_tx;
    Client
        .v1()
        .on_receive_notification(
            async move |notification: SessionNotification, _cx| {
                let _ = updates.unbounded_send(Incoming::Update(notification));
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| {
                let reply = Box::new(move |response| {
                    let _ = responder.respond(response);
                });
                let _ = permissions.unbounded_send(Incoming::Permission(request, reply));
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(AcpAgent::new(config), async |cx: ConnectionTo<Agent>| {
            converse(session, &cx, rx, in_rx).await.map_err(|error| agent_client_protocol::Error::internal_error().data(error))
        })
        .await
        .map_err(|error| error.to_string())
}

/// 正在进行的一轮。
struct Turn {
    seq: u64,
    from: String,
    text: String,
    calls: Vec<Step>,
    /// 适配器说这一轮出错了（`_meta.berth.error`），如模型请求失败。
    error: Option<String>,
    /// 上一段文字之后调用过工具：接着说的另起一段。
    split: bool,
    started: Instant,
    /// 审批事件 seq → 应答函数。
    asks: HashMap<u64, Box<dyn FnOnce(RequestPermissionResponse) + Send>>,
}

/// 一次工具调用。
struct Step {
    call: ToolCall,
    /// 调用时回答已经说到哪（UTF-16 位置，界面按它把步骤插回文字里）。
    at: usize,
    started: Instant,
    ms: Option<u64>,
    /// 输出的末尾一段；读文件的不留（内容就是文件）。
    output: String,
    /// 改动片段（每行以 ` ` / `+` / `-` 开头，不相邻的段落之间是 `@@`）与增删行数。
    diff: Option<(String, usize, usize)>,
}

/// 一步的输出、改动片段各留多少：过程随回答存进账本，不能无界。
const OUTPUT_MAX: usize = 4000;
const DIFF_LINES_MAX: usize = 120;

impl Step {
    fn new(call: ToolCall, at: usize) -> Self {
        let mut step = Self { call, at, started: Instant::now(), ms: None, output: String::new(), diff: None };
        step.refresh();
        step
    }

    fn done(&self) -> bool {
        matches!(self.call.status, ToolCallStatus::Completed | ToolCallStatus::Failed)
    }

    /// 适配器经 `_meta` 逐段推的终端输出（ACP 客户端通行的约定，协议本身没有）。
    fn terminal(&mut self, meta: Option<&Map<String, Value>>) {
        let data = ["terminal_output", "terminal_output_delta"].iter().find_map(|key| meta?.get(*key)?["data"].as_str());
        if let Some(data) = data {
            self.output.push_str(data);
            keep_tail(&mut self.output);
        }
    }

    /// 按最新的状态与内容更新用时、输出、改动；整份文件不留在内存里。
    fn refresh(&mut self) {
        if self.done() && self.ms.is_none() {
            self.ms = Some(self.started.elapsed().as_millis() as u64);
        }
        let content = std::mem::take(&mut self.call.content);
        self.call.raw_input = None;
        self.call.raw_output = None;
        let mut output = String::new();
        let mut diffs: Vec<(String, usize, usize)> = Vec::new();
        for item in content {
            match item {
                ToolCallContent::Content(content) => {
                    if let ContentBlock::Text(text) = content.content {
                        output.push_str(&text.text);
                    }
                }
                ToolCallContent::Diff(diff) => {
                    diffs.push(line_diff(diff.old_text.as_deref().unwrap_or_default(), &diff.new_text));
                }
                _ => {}
            }
        }
        if !output.trim().is_empty() {
            keep_tail(&mut output);
            self.output = output;
        }
        if !diffs.is_empty() {
            let (added, removed) = diffs.iter().fold((0, 0), |sum, diff| (sum.0 + diff.1, sum.1 + diff.2));
            let text: Vec<&str> = diffs.iter().map(|diff| diff.0.as_str()).filter(|text| !text.is_empty()).collect();
            self.diff = Some((text.join("\n@@\n"), added, removed));
        }
    }

    fn json(&self, cwd: &Path, live: bool) -> Value {
        let call = &self.call;
        let failed = call.status == ToolCallStatus::Failed;
        let mut step = json!({ "text": call.title, "at": self.at });
        if call.kind != ToolKind::Other {
            step["kind"] = json!(call.kind);
        }
        if let Some(location) = call.locations.first().filter(|location| location.path != cwd) {
            step["path"] = json!(relative(cwd, &location.path));
        }
        if let Some(ms) = self.ms {
            step["ms"] = json!(ms);
        }
        if failed {
            step["error"] = json!(true);
        } else if live && !self.done() {
            step["running"] = json!(true);
        }
        let output = plain(&self.output);
        let shown = failed || !matches!(call.kind, ToolKind::Read | ToolKind::Edit);
        if shown && !output.is_empty() {
            step["output"] = json!(output);
        }
        // 没改成的不算改动
        if let (Some((diff, added, removed)), ToolCallStatus::Completed) = (&self.diff, call.status) {
            step["diff"] = json!(diff);
            step["added"] = json!(added);
            step["removed"] = json!(removed);
        }
        step
    }
}

impl Turn {
    fn steps(&self, cwd: &Path, live: bool) -> Vec<Value> {
        self.calls.iter().map(|step| step.json(cwd, live)).collect()
    }
}

/// 工作目录里的给相对路径，外面的原样。
fn relative(cwd: &Path, path: &Path) -> String {
    path.strip_prefix(cwd).unwrap_or(path).to_string_lossy().into_owned()
}

/// 只留末尾 [`OUTPUT_MAX`] 字节左右，截断处写 `…`。
fn keep_tail(text: &mut String) {
    if text.len() <= OUTPUT_MAX {
        return;
    }
    let mut cut = text.len() - OUTPUT_MAX;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    text.replace_range(..cut, "…");
}

/// 去掉颜色控制符，以及有的适配器包在输出外面的一层围栏。
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.next_if_eq(&'[').is_some() {
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    let out = out.trim_end();
    let fenced = out.strip_prefix("```").and_then(|rest| rest.strip_suffix("```")).and_then(|rest| rest.split_once('\n'));
    match fenced {
        Some((_, body)) => body.trim_end().to_owned(),
        None => out.trim_start_matches('\n').to_owned(),
    }
}

/// 两份文本的改动片段（前后各带两行）与增、删行数，按最长公共子序列。
fn line_diff(old: &str, new: &str) -> (String, usize, usize) {
    const CONTEXT: usize = 2;
    let (old, new): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let head = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let tail = old[head..].iter().rev().zip(new[head..].iter().rev()).take_while(|(a, b)| a == b).count();
    let (a, b) = (&old[head..old.len() - tail], &new[head..new.len() - tail]);
    // common[i][j]：a[i..] 与 b[j..] 的公共行数。
    // ponytail: O(n·m)；改动跨度太大时按整段替换显示，要准再换 diff 库。
    let width = b.len() + 1;
    let small = a.len().saturating_mul(b.len()) <= 4_000_000;
    let mut common = vec![0u32; if small { (a.len() + 1) * width } else { 0 }];
    if small {
        for i in (0..a.len()).rev() {
            for j in (0..b.len()).rev() {
                common[i * width + j] = if a[i] == b[j] {
                    common[(i + 1) * width + j + 1] + 1
                } else {
                    common[(i + 1) * width + j].max(common[i * width + j + 1])
                };
            }
        }
    }
    let mut lines: Vec<(char, &str)> = old[..head].iter().map(|line| (' ', *line)).collect();
    let (mut i, mut j) = (0, 0);
    while i < a.len() || j < b.len() {
        if small && i < a.len() && j < b.len() && a[i] == b[j] {
            lines.push((' ', a[i]));
            i += 1;
            j += 1;
        } else if i < a.len() && (j == b.len() || !small || common[(i + 1) * width + j] >= common[i * width + j + 1]) {
            lines.push(('-', a[i]));
            i += 1;
        } else {
            lines.push(('+', b[j]));
            j += 1;
        }
    }
    lines.extend(old[old.len() - tail..].iter().map(|line| (' ', *line)));

    let count = |sign| lines.iter().filter(|line| line.0 == sign).count();
    let changed: Vec<usize> = (0..lines.len()).filter(|index| lines[*index].0 != ' ').collect();
    let mut out: Vec<String> = Vec::new();
    let mut last: Option<usize> = None;
    for (index, (sign, line)) in lines.iter().enumerate() {
        let next = changed.partition_point(|at| at + CONTEXT < index);
        if changed.get(next).is_none_or(|at| *at > index + CONTEXT) {
            continue;
        }
        if out.len() >= DIFF_LINES_MAX {
            out.push("…".to_owned());
            break;
        }
        if last.is_some_and(|last| last + 1 < index) {
            out.push("@@".to_owned());
        }
        last = Some(index);
        // 压缩过的文件一行可能极长
        out.push(format!("{sign}{}", line.chars().take(400).collect::<String>()));
    }
    (out.join("\n"), count('+'), count('-'))
}

async fn converse(
    session: &Session,
    cx: &ConnectionTo<Agent>,
    mut rx: UnboundedReceiver<Cmd>,
    mut incoming: UnboundedReceiver<Incoming>,
) -> Result<(), String> {
    let init = cx
        .send_request(InitializeRequest::new(ProtocolVersion::V1))
        .block_task()
        .await
        .map_err(|error| format!("initialize: {error}"))?;
    let meta = session.meta.clone();
    let cwd = session.member.cwd.clone();
    let mut fresh = true;
    let id = match session.resumable() {
        Some(id) => {
            let id = SessionId::new(id);
            let restored = if init.agent_capabilities.session_capabilities.resume.is_some() {
                cx.send_request(ResumeSessionRequest::new(id.clone(), cwd.clone()).meta(meta.clone()))
                    .block_task()
                    .await
                    .map(|response| session.models(response.config_options))
            } else if init.agent_capabilities.load_session {
                cx.send_request(LoadSessionRequest::new(id.clone(), cwd.clone()).meta(meta.clone()))
                    .block_task()
                    .await
                    .map(|response| session.models(response.config_options))
            } else {
                Err(agent_client_protocol::Error::from(ErrorCode::RESOURCE_NOT_FOUND))
            };
            match restored {
                Ok(()) => {
                    // load 期间重放的是旧对话，不入账（下一轮开始前清掉）。
                    fresh = false;
                    id
                }
                Err(error) if error.code == ErrorCode::RESOURCE_NOT_FOUND => {
                    session.system("context_lost", None, "上一次的会话已不存在，已开新会话：之前的上下文丢失了");
                    new_session(session, cx, &cwd, &meta).await?
                }
                Err(error) => {
                    // 其他错误原样报给用户，不悄悄开新会话（规则 4）；未处理的消息照样收下并标为失败。
                    let message = format!("恢复会话失败：{error}");
                    session.busy.store(false, Ordering::SeqCst);
                    while let Some(Cmd::Prompt { seq, .. }) = rx.next().await {
                        session.system("turn_failed", Some(seq), &message);
                    }
                    return Err(message);
                }
            }
        }
        None => new_session(session, cx, &cwd, &meta).await?,
    };
    // 一轮中又到的消息排在这里，本轮结束后按顺序发。
    let mut queue: VecDeque<Cmd> = VecDeque::new();
    let mut traced = false;
    loop {
        // 一轮之外：等下一条消息；这期间适配器推来的更新丢弃（不属于任何一轮），审批一律拒绝。
        let cmd = if let Some(cmd) = queue.pop_front() { cmd } else { futures::select! {
            cmd = rx.next() => match cmd {
                Some(cmd) => cmd,
                None => return Ok(()),
            },
            item = incoming.next() => {
                match item {
                    Some(Incoming::Permission(_, reply)) => reply(RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)),
                    Some(Incoming::Update(_)) => {}
                    None => return Err("adapter closed".into()),
                }
                continue;
            }
        } };
        let (seq, from, text) = match cmd {
            Cmd::Prompt { seq, from, text } => (seq, from, text),
            Cmd::Model { value } => {
                let config = session.models.lock().ok().and_then(|models| models.as_ref().map(|models| models.id.clone()));
                let result = match config {
                    Some(config) => cx
                        .send_request(SetSessionConfigOptionRequest::new(id.clone(), config, value.as_str()))
                        .block_task()
                        .await
                        .map(|response| session.models(Some(response.config_options)))
                        .map_err(|error| error.to_string()),
                    None => Err("no model option".to_owned()),
                };
                // 切不过去：照旧用原来的模型回答，群里说一声。
                if let Err(error) = result {
                    session.system("model_switch_failed", None, &format!("换模型失败（仍用原来的）：{error}"));
                }
                continue;
            }
            Cmd::Cancel | Cmd::Answer { .. } => continue,
        };
        session.busy.store(true, Ordering::SeqCst);
        // 这一轮之前推来的（load 重放、启动横幅等）不属于这一轮。
        while let Some(Some(item)) = incoming.next().now_or_never() {
            if let Incoming::Permission(_, reply) = item {
                reply(RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled));
            }
        }
        if let Some(launch) = session.launch.as_ref().filter(|_| !traced) {
            let dir = berth_tool_core::experts::launches_dir(&berth_tool_core::paths::berth_home_dir());
            let _ = berth_tool_core::experts::record_session(&dir.join(format!("{launch}.json")), &id.0);
            traced = true;
        }
        if fresh {
            session.save(&id);
            fresh = false;
        }
        *session.turn.lock().map_err(|error| error.to_string())? = Some(seq);
        let mut turn = Turn {
            seq,
            from,
            text: String::new(),
            calls: Vec::new(),
            error: None,
            split: false,
            started: Instant::now(),
            asks: HashMap::new(),
        };
        session.live(Some(&turn));
        let request = PromptRequest::new(id.clone(), vec![ContentBlock::Text(TextContent::new(text))]).meta(meta.clone());
        // 与账本里这条消息的 timestamp_ms 相减即运行时自身开销。
        eprintln!("berth group acp {}: prompt #{seq} at {}", session.member.name, crate::watch::now_ms());
        let mut reply = std::pin::pin!(cx.send_request(request).block_task().fuse());
        let outcome = loop {
            futures::select! {
                result = reply => break result,
                item = incoming.next() => {
                    let Some(item) = item else { break Err(agent_client_protocol::Error::internal_error()) };
                    // 写 live 文件要重写整份：已经到了的先一起收完，只写一次。
                    let mut next = Some(item);
                    while let Some(item) = next {
                        match item {
                            Incoming::Update(notification) => absorb(&mut turn, notification.update),
                            Incoming::Permission(request, answer) => ask(session, &mut turn, request, answer),
                        }
                        next = incoming.next().now_or_never().flatten();
                    }
                    session.live(Some(&turn));
                },
                cmd = rx.next() => match cmd {
                    Some(Cmd::Cancel) => {
                        let _ = cx.send_notification(CancelNotification::new(id.clone()));
                        // 取消后挂着的审批要回 cancelled（协议要求）。
                        for (_, answer) in turn.asks.drain() {
                            answer(RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled));
                        }
                    }
                    Some(Cmd::Answer { request, option }) => {
                        if let Some(answer) = turn.asks.remove(&request) {
                            answer(RequestPermissionResponse::new(match option {
                                Some(option) => RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option)),
                                None => RequestPermissionOutcome::Cancelled,
                            }));
                        }
                    }
                    Some(later @ (Cmd::Prompt { .. } | Cmd::Model { .. })) => queue.push_back(later),
                    None => return Ok(()),
                },
            }
        };
        // 一轮结束后才到的流式片段（同一批次里先于响应发出的）一并收下。
        while let Some(Some(Incoming::Update(notification))) = incoming.next().now_or_never() {
            absorb(&mut turn, notification.update);
        }
        if outcome.is_ok() {
            *session.turn.lock().map_err(|error| error.to_string())? = None;
        }
        session.live(None);
        match outcome {
            Ok(response) => {
                let cwd = &session.member.cwd;
                let steps = turn.steps(cwd, false);
                let mut answer = turn.text.trim().to_owned();
                if let Some(error) = turn.error.take() {
                    // 已经说了的照样留下，再说明没答完
                    if !answer.is_empty() || !steps.is_empty() {
                        session.append(json!({
                            "kind": "message", "source": "transcript", "author": session.member.name, "to": turn.from,
                            "reply_to": turn.seq, "text": answer, "steps": steps, "root": cwd, "partial": true,
                        }));
                    }
                    session.system("turn_failed", Some(turn.seq), &error);
                    session.busy.store(!queue.is_empty(), Ordering::SeqCst);
                    continue;
                }
                if response.stop_reason == StopReason::Cancelled {
                    answer = if answer.is_empty() { "（已取消）".to_owned() } else { format!("{answer}\n\n（已取消）") };
                } else if answer.is_empty() {
                    // 一轮正常结束却一个字没说：不沉默，与中断 / 起不来同形的通知，带最后几步。
                    let mut event = notice(&session.member.name, "turn_empty", Some(turn.seq), "这一轮没有回答");
                    event["to"] = json!(turn.from);
                    event["steps"] = json!(steps[steps.len().saturating_sub(5)..]);
                    session.append(event);
                    session.busy.store(!queue.is_empty(), Ordering::SeqCst);
                    continue;
                }
                session.append(json!({
                    "kind": "message", "source": "transcript", "author": session.member.name, "to": turn.from,
                    "reply_to": turn.seq, "text": answer, "steps": steps, "root": cwd,
                    "ms": turn.started.elapsed().as_millis() as u64,
                }));
            }
            Err(error) => {
                session.busy.store(false, Ordering::SeqCst);
                return Err(error.to_string());
            }
        }
        session.busy.store(!queue.is_empty(), Ordering::SeqCst);
    }
}

async fn new_session(
    session: &Session,
    cx: &ConnectionTo<Agent>,
    cwd: &Path,
    meta: &Option<Map<String, Value>>,
) -> Result<SessionId, String> {
    let response = cx
        .send_request(NewSessionRequest::new(cwd.to_path_buf()).meta(meta.clone()))
        .block_task()
        .await
        .map_err(|error| format!("session/new: {error}"))?;
    session.models(response.config_options);
    Ok(response.session_id)
}

/// 一轮里的更新：回答文字拼起来，工具调用按 id 记成步骤；其余（思考、计划、用量、命令列表）不显示。
fn absorb(turn: &mut Turn, update: SessionUpdate) {
    match update {
        SessionUpdate::AgentMessageChunk(chunk) => {
            let failed = chunk.meta.as_ref().is_some_and(|meta| meta.get("berth").is_some_and(|berth| berth["error"] == true));
            if let ContentBlock::Text(text) = chunk.content {
                if failed {
                    turn.error = Some(text.text);
                    return;
                }
                if std::mem::take(&mut turn.split) && !turn.text.is_empty() {
                    turn.text.push_str("\n\n");
                }
                // 开头的空白不收：步骤的 `at` 按最后写进账本的文字算
                turn.text.push_str(if turn.text.is_empty() { text.text.trim_start() } else { &text.text });
            }
        }
        SessionUpdate::ToolCall(call) => {
            let at = turn.text.encode_utf16().count();
            turn.split = true;
            match turn.calls.iter_mut().find(|step| step.call.tool_call_id == call.tool_call_id) {
                Some(step) => {
                    step.call = call;
                    step.refresh();
                }
                None => turn.calls.push(Step::new(call, at)),
            }
        }
        SessionUpdate::ToolCallUpdate(update) => {
            let meta = update.meta.clone();
            let index = match turn.calls.iter().position(|step| step.call.tool_call_id == update.tool_call_id) {
                Some(index) => index,
                None => {
                    let Ok(call) = ToolCall::try_from(update.clone()) else { return };
                    let at = turn.text.encode_utf16().count();
                    turn.split = true;
                    turn.calls.push(Step::new(call, at));
                    turn.calls.len() - 1
                }
            };
            let step = &mut turn.calls[index];
            step.call.update(update.fields);
            step.terminal(meta.as_ref());
            step.refresh();
        }
        _ => {}
    }
}

/// 审批请求写进账本，等用户应答（`berth group approve`）。
fn ask(
    session: &Session,
    turn: &mut Turn,
    request: RequestPermissionRequest,
    answer: Box<dyn FnOnce(RequestPermissionResponse) + Send>,
) {
    let options: Vec<Value> = request
        .options
        .iter()
        .map(|option| json!({ "id": option.option_id.0.to_string(), "name": option.name, "kind": option.kind }))
        .collect();
    let title = request.tool_call.fields.title.clone().unwrap_or_default();
    let detail = request.tool_call.fields.raw_input.clone();
    match session.append(json!({
        "kind": "system", "event": "permission", "author": session.member.name, "to": group::USER,
        "reply_to": turn.seq, "text": title, "input": detail, "options": options,
    })) {
        Some(seq) => {
            turn.asks.insert(seq, answer);
        }
        None => answer(RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)),
    }
}

#[cfg(test)]
#[path = "acp_tests.rs"]
mod tests;
