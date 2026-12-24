//! `berth doctor` 与 MCP `berth_doctor`：一次看全安装、运行、配置、设备、日志和用户眼前的窗口。
//!
//! 只读：不修改文件、不拉起桌面端或终端服务。各块并行且各有时限，一块卡住或出错不影响其他块。

use std::ffi::OsString;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::CliError;

mod agents;
mod logs;
mod redact;
mod remote;
mod state;
mod trace;
pub(crate) use logs::parse_at;
pub(crate) use state::state;
pub(crate) use trace::{trace, Filter};
pub(crate) mod report;
mod ui;

/// 单块时限；各块并行，所以也就是总时长。
const SECTION_TIMEOUT: Duration = Duration::from_secs(10);
/// 块内单个探测的时限，留出余量让这一块把其余结果说完。
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const REMOTE_TIMEOUT_SECS: u64 = 30;
/// 文字输出里每块最多几行，多的只报个数。
const MAX_LINES: usize = 8;

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Section {
    name: String,
    /// 需要处理的。
    problems: Vec<String>,
    /// 没到出错，但也不能算正常：有它就不说 ok。
    #[serde(default)]
    warnings: Vec<String>,
    /// 供参考的现状。
    notes: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Report {
    version: String,
    os: String,
    arch: String,
    sections: Vec<Section>,
}

/// `berth doctor` 的全部结果。窗口、在跑的 Agent 和插件目录带着用户的操作、会话与路径，单独放：
/// 上报只拿得到 [`Report`]，不会带出去。
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Check {
    #[serde(flatten)]
    report: Report,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ui: Option<ui::Screen>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agents: Option<Section>,
    /// 插件从哪个目录读。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plugins_dir: Option<PathBuf>,
}

#[derive(Debug, Default)]
pub(crate) struct Options {
    /// 另一台组网设备。
    pub(crate) device: Option<String>,
    /// 只看这个时刻前后的日志。
    pub(crate) at: Option<String>,
    /// 本机另一个 Berth 的控制 socket。
    pub(crate) gui: Option<OsString>,
    pub(crate) no_ui: bool,
}

impl Check {
    pub(crate) fn render(&self) -> String {
        let mut out = self.report.render();
        if let Some(agents) = self.agents.as_ref().filter(|section| !section.is_empty()) {
            out += &agents.render();
        }
        if let Some(dir) = &self.plugins_dir {
            out += &format!("\n\nplugins are read from: {}", dir.display());
            if self.ui.as_ref().is_some_and(|ui| ui.has_other_plugins(dir)) {
                out += "\n  ~ not the ones in this Berth's source code: changes there have no effect";
            }
        }
        if let Some(ui) = &self.ui {
            out += &format!("\n\n{}", ui.render());
        }
        out
    }
}

impl Section {
    fn is_empty(&self) -> bool {
        self.problems.is_empty() && self.warnings.is_empty() && self.notes.is_empty()
    }

    fn render(&self) -> String {
        let state = match self.problems.len() {
            0 if !self.warnings.is_empty() => "no errors, but warnings".to_owned(),
            0 => "ok".to_owned(),
            1 => "1 problem".to_owned(),
            n => format!("{n} problems"),
        };
        let mut out = format!("\n\n{}: {state}", self.name);
        let lines = self
            .problems
            .iter()
            .map(|line| format!("! {line}"))
            .chain(self.warnings.iter().map(|line| format!("~ {line}")))
            .chain(self.notes.iter().map(|line| format!("- {line}")));
        let total = self.problems.len() + self.warnings.len() + self.notes.len();
        lines.take(MAX_LINES).for_each(|line| out += &format!("\n  {line}"));
        if total > MAX_LINES {
            out += &format!("\n  … {} more in `berth doctor --json`", total - MAX_LINES);
        }
        out
    }

    fn problem(&mut self, text: impl Into<String>) {
        self.problems.push(text.into());
    }

    fn note(&mut self, text: impl Into<String>) {
        self.notes.push(text.into());
    }
}

impl Report {
    fn new(sections: Vec<Section>) -> Self {
        Self {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            sections,
        }
    }

    pub(crate) fn render(&self) -> String {
        let mut out = format!("Berth {} on {} {}", self.version, self.os, self.arch);
        self.sections.iter().for_each(|section| out += &section.render());
        out
    }
}

/// `berth doctor` 查什么。
pub(crate) enum Look {
    Check { json: bool },
    Trace(Filter),
    State { find: Option<String> },
}

pub(crate) fn run(options: Options, look: Look) -> Result<(), CliError> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(CliError::from_runtime)?;
    let text = runtime.block_on(async {
        match look {
            Look::Trace(filter) => trace(options, filter).await,
            Look::State { find } => state(options, find).await,
            Look::Check { json } => {
                let report = check(options).await?;
                if json { serde_json::to_string(&report).map_err(CliError::from_runtime) } else { Ok(report.render()) }
            }
        }
    });
    // 超时的块可能还占着阻塞线程，不等它。
    runtime.shutdown_background();
    println!("{}", text?);
    Ok(())
}

pub(crate) async fn check(options: Options) -> Result<Check, CliError> {
    let at = options.at.as_deref().map(|at| logs::parse_at(at, chrono::Local::now())).transpose()?;
    if let Some(device) = options.device {
        return Ok(Check { report: check_device(&device, options.at).await?, ui: None, agents: None, plugins_dir: None });
    }
    if let Some(gui) = options.gui {
        return Ok(other(gui, at, options.no_ui).await);
    }
    let screen = async {
        if options.no_ui { None } else { Some(ui::look(None, true).await) }
    };
    let (report, ui, agents) = tokio::join!(local(None, at), screen, capped("running Agents", agents::section()));
    Ok(Check { report, ui, agents: Some(agents), plugins_dir: Some(berth_tool_core::paths::tools_root()) })
}

/// 本机的另一个 Berth：安装、配置、设备是按这条命令自己的环境查的，对它不作数，只看它的运行、日志和窗口。
async fn other(gui: OsString, at: Option<logs::Moment>, no_ui: bool) -> Check {
    let screen = ui::look(Some(gui.clone()), true).await;
    let dir = screen.logs_dir();
    let (run, logs) = tokio::join!(
        capped("run", async move {
            let mut section = Section::default();
            host(host_status(Some(gui)).await, &mut section);
            section
        }),
        capped("logs", blocking(move || match dir {
            Some(dir) => logs::section(&dir, at),
            None => Section { problems: vec!["that Berth did not say where its logs are, so they were not checked".into()], ..Section::default() },
        })),
    );
    Check { report: Report::new(vec![run, logs]), ui: (!no_ui).then_some(screen), agents: None, plugins_dir: None }
}

async fn local(gui: Option<OsString>, at: Option<logs::Moment>) -> Report {
    let (install, run, config, devices, logs) = tokio::join!(
        capped("install", install(gui.clone())),
        capped("run", running(gui)),
        capped("config", blocking(config)),
        capped("devices", devices()),
        capped("logs", blocking(move || match crate::hub::resolve_client_data_dir(None) {
            Ok(dir) => logs::section(&dir.join("logs"), at),
            Err(error) => Section { problems: vec![error.message], ..Section::default() },
        })),
    );
    Report::new(vec![install, run, config, devices, logs])
}

/// 单独的任务加时限：这一块超时或崩溃只算它自己的问题。
async fn capped(name: &str, work: impl Future<Output = Section> + Send + 'static) -> Section {
    capped_at(SECTION_TIMEOUT, name, work).await
}

async fn capped_at(limit: Duration, name: &str, work: impl Future<Output = Section> + Send + 'static) -> Section {
    let mut section = match tokio::time::timeout(limit, tokio::spawn(work)).await {
        Ok(Ok(section)) => section,
        Ok(Err(error)) => Section { problems: vec![format!("this check failed: {error}")], ..Section::default() },
        Err(_) => Section { problems: vec![format!("this check took over {} s", limit.as_secs())], ..Section::default() },
    };
    section.name = name.to_owned();
    section
}

async fn blocking(work: impl FnOnce() -> Section + Send + 'static) -> Section {
    match tokio::task::spawn_blocking(work).await {
        Ok(section) => section,
        Err(error) => std::panic::resume_unwind(error.into_panic()),
    }
}

/// 在另一台设备上跑同一条命令，走现有的 `mesh exec` 通道。
async fn check_device(device: &str, at: Option<String>) -> Result<Report, CliError> {
    let run = |extra: Vec<String>| {
        let command = ["berth", "doctor", "--json"].map(str::to_owned).into_iter().chain(extra).collect();
        crate::mesh_ops::run_remote_exec(device, command, REMOTE_TIMEOUT_SECS, None)
    };
    let filtered = at.is_some();
    let extra = ["--no-ui".to_owned()].into_iter().chain(at.map(|at| format!("--at={at}"))).collect();
    let mut out = run(extra).await?;
    // 还没有这个参数的版本本来就不看窗口；要按时刻筛日志时不能悄悄给没筛过的。
    if !filtered && format!("{}{}", out.stdout, out.stderr).contains("--no-ui") {
        out = run(vec![]).await?;
    }
    parse_remote(device, out.exit_code, &out.stdout, &out.stderr)
}

/// 在那台设备上跑 `berth doctor --trace` / `--state`，原样取回文字；它窗口里的操作不离开那台机器。
async fn text_from_device(device: &str, args: Vec<String>) -> Result<String, CliError> {
    let command = ["berth", "doctor", "--no-ui"].map(str::to_owned).into_iter().chain(args).collect();
    let out = crate::mesh_ops::run_remote_exec(device, command, REMOTE_TIMEOUT_SECS, None).await?;
    if out.exit_code == 0 {
        return Ok(out.stdout);
    }
    let output = format!("{}\n{}", out.stdout, out.stderr);
    if output.contains("unexpected argument") {
        return Err(CliError::user(format!(
            "Berth on {device} is too old for this; update it with `berth mesh update --device {device}`"
        )));
    }
    let detail: String = ui::one_line(&output).chars().take(300).collect();
    Err(CliError::user(format!("the command on {device} exited with {}: {detail}", out.exit_code)))
}

fn parse_remote(device: &str, exit_code: i32, stdout: &str, stderr: &str) -> Result<Report, CliError> {
    if let Ok(report) = serde_json::from_str(stdout.trim()) {
        return Ok(report);
    }
    let output = format!("{stdout}\n{stderr}");
    // 参数错误时旧版会以 `--json` 的错误信封打到标准输出，两边都看。
    if exit_code == 0 || output.contains("unexpected argument") {
        return Err(CliError::user(format!(
            "Berth on {device} is too old for a remote check; update it with `berth mesh update --device {device}`"
        )));
    }
    let detail = output.split_whitespace().collect::<Vec<_>>().join(" ");
    Err(CliError::user(format!(
        "the check on {device} exited with {exit_code}: {}",
        detail.chars().take(300).collect::<String>()
    )))
}

async fn install(gui: Option<OsString>) -> Section {
    let mut section = Section::default();
    let own = env!("CARGO_PKG_VERSION");
    match std::env::current_exe() {
        Ok(exe) => section.note(format!("this command: {own} ({})", exe.display())),
        Err(error) => section.problem(format!("cannot locate this command: {error}")),
    }
    let on_path = tokio::task::spawn_blocking(|| which::which("berth"));
    match on_path.await {
        Ok(Ok(path)) if is_desktop_app(&path) => {
            section.problem(format!("`berth` on PATH starts the desktop app, not this command ({})", path.display()));
        }
        Ok(Ok(path)) => match version_of(&path).await {
            Ok(version) if version == own => section.note(format!("`berth` on PATH: {version} ({})", path.display())),
            Ok(version) => section.problem(format!("`berth` on PATH is {version}, this command is {own} ({})", path.display())),
            Err(error) => section.problem(format!("`berth` on PATH does not run: {error} ({})", path.display())),
        },
        _ => section.problem("`berth` is not on PATH (`berth install-shim` adds it)"),
    }
    // 连不上由「运行」那块说。
    if let Ok(status) = host_status(gui).await {
        if status.version != own {
            section.problem(format!("the running Berth is {}, this command is {own}", status.version));
        }
    }
    let deployment = tokio::task::spawn_blocking(crate::service::deployment_check);
    section.problems.extend(deployment.await.unwrap_or_default());
    section
}

/// 桌面程序在 Linux 上也叫 `berth`（`/usr/bin/berth`），运行它会打开窗口，所以先按 Electron 的目录布局认出来。
fn is_desktop_app(path: &Path) -> bool {
    path.canonicalize().is_ok_and(|path| path.with_file_name("resources").is_dir())
}

async fn version_of(berth: &Path) -> Result<String, String> {
    let output = tokio::process::Command::new(berth)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(PROBE_TIMEOUT, output)
        .await
        .map_err(|_| "no answer".to_owned())?
        .map_err(|error| error.to_string())?;
    let text = String::from_utf8_lossy(&output.stdout);
    text.split_whitespace().nth(1).map(str::to_owned).ok_or_else(|| format!("exit {}", output.status))
}

async fn host_status(gui: Option<OsString>) -> Result<berth_control_proto::GuiStatus, String> {
    tokio::task::spawn_blocking(move || crate::gui_client::probe_status(gui.as_ref()))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.message)
}

async fn running(gui: Option<OsString>) -> Section {
    let (host, terminals, mcp) = tokio::join!(host_status(gui), terminal_service(), mcp_server());
    let mut section = Section::default();
    self::host(host, &mut section);
    for (name, state) in [("terminal service", terminals), ("Berth MCP", mcp)] {
        match state {
            Ok(note) => section.note(format!("{name}: {note}")),
            Err(error) => section.problem(format!("{name}: {error}")),
        }
    }
    section
}

fn host(status: Result<berth_control_proto::GuiStatus, String>, section: &mut Section) {
    match status {
        Ok(status) => section.note(format!("Berth {} is running (pid {})", status.version, status.pid)),
        Err(error) => section.problem(format!("Berth is not reachable: {error}")),
    }
}

/// 只连接，不拉起；握手通过即协议版本相容。
async fn terminal_service() -> Result<String, String> {
    let socket = berth_term_ipc::resolve_endpoint(None, None).map_err(|error| error.to_string())?.into_path();
    #[cfg(unix)]
    if !socket.exists() {
        return Ok("not running (starts with the first terminal)".to_owned());
    }
    let listed = async {
        let terminal = berth_term_sdk::TerminalClientBuilder::new().unix_socket(socket).connect().await?;
        terminal.list_sessions().await
    };
    match tokio::time::timeout(PROBE_TIMEOUT, listed).await {
        Ok(Ok(sessions)) => Ok(format!("answers, {} sessions", sessions.len())),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("no answer".to_owned()),
    }
}

/// 照 Agent 的方式起一个 `berth mcp serve`，握手后就关掉。
async fn mcp_server() -> Result<String, String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let handshake = async {
        let mut child = tokio::process::Command::new(std::env::current_exe()?)
            .args(["mcp", "serve"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "berth-doctor", "version": "1" }
        }});
        let mut stdin = child.stdin.take().expect("stdin is piped");
        stdin.write_all(format!("{request}\n").as_bytes()).await?;
        let mut line = String::new();
        BufReader::new(child.stdout.take().expect("stdout is piped")).read_line(&mut line).await?;
        Ok::<_, std::io::Error>(line)
    };
    let line = tokio::time::timeout(PROBE_TIMEOUT, handshake)
        .await
        .map_err(|_| "no answer".to_owned())?
        .map_err(|error| error.to_string())?;
    let reply: Value = serde_json::from_str(&line).unwrap_or_default();
    match reply["result"]["serverInfo"]["name"].as_str() {
        Some(_) => Ok("answers".to_owned()),
        None => Err("started but gave no valid answer".to_owned()),
    }
}

fn config() -> Section {
    let mut section = config_in(&berth_tool_core::paths::berth_home_dir());
    section.problems.extend(plugin_problems());
    section.problems.extend(crate::guide::check().iter().map(|line| {
        // 每条是「文件: 命令\n    原因」。
        format!("guide {}", line.split_whitespace().collect::<Vec<_>>().join(" "))
    }));
    section
}

/// 插件的问题，与 `berth tools check` 同一套检查。
fn plugin_problems() -> Vec<String> {
    use berth_tool_core::{package, repository};
    let mut problems: Vec<String> = package::check_root(&berth_tool_core::paths::tools_root())
        .iter()
        .map(|finding| format!("plugins {}: {}", finding.location, finding.message))
        .collect();
    for id in repository::list_installed_tool_asset_ids() {
        let findings = repository::load_tool_asset(&id).and_then(|asset| {
            let dir = repository::tool_package_dir(&id)?;
            Ok(asset.map(|asset| package::check_package(&dir, asset.raw())).unwrap_or_default())
        });
        match findings {
            Ok(findings) => problems
                .extend(findings.iter().map(|finding| format!("plugin {id}/{}: {}", finding.location, finding.message))),
            Err(error) => problems.push(format!("plugin {id}: {error}")),
        }
    }
    problems
}

/// 专家、它们引用的 skill 与 MCP、Berth 自己的 MCP 与 skill。
fn config_in(home: &Path) -> Section {
    use berth_tool_core::{builtin, experts};
    let mut section = Section::default();
    let dir = home.join("skills").join(builtin::SKILL);
    let missing: Vec<_> =
        builtin::skill_files().map(|(name, _)| name).filter(|name| !dir.join(name).is_file()).collect();
    if !missing.is_empty() {
        let missing = missing.join(", ");
        section.problem(format!("built-in skill files missing in {}: {missing} (written when Berth starts)", dir.display()));
    }
    let mut servers = std::collections::BTreeSet::from(["berth".to_owned()]);
    let mut paths: Vec<PathBuf> = std::fs::read_dir(home.join("experts"))
        .into_iter()
        .flatten()
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    section.note(format!("{} experts", paths.len()));
    for path in paths {
        let id = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let expert = match experts::read_expert(&path) {
            Ok(expert) => expert,
            Err(error) => {
                section.problem(format!("expert {id} cannot be read: {error}"));
                continue;
            }
        };
        for issue in experts::issues(home, &expert) {
            section.problem(format!("expert {id}: {issue}"));
        }
        // `issues` 放过各设备自己装的那几类缺失（不挡启动），这里要说出来。
        for (kind, items) in expert.asset_refs() {
            for item in items {
                match experts::resolve_asset(home, kind, item) {
                    Err("missing") if experts::is_device_local(kind) => {
                        section.problem(format!("expert {id} uses {kind}/{item}, which is not on this device"));
                    }
                    Ok(path) if kind == "skills" && !path.join("SKILL.md").is_file() => {
                        section.problem(format!("expert {id} uses skills/{item}, which has no SKILL.md"));
                    }
                    Ok(_) if kind == "mcp" => drop(servers.insert(item.to_owned())),
                    _ => {}
                }
            }
        }
    }
    for id in servers {
        if let Some(problem) = server_problem(&home.join("mcp").join(format!("{id}.json"))) {
            section.problem(format!("MCP {id}: {problem}"));
        }
    }
    section
}

/// 一份 MCP 定义能不能起得来：能读、写了 command 或 url、程序找得到。
fn server_problem(path: &Path) -> Option<String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) => return Some(format!("{}: {error}", path.display())),
    };
    let server: Value = match serde_json::from_str(&text) {
        Ok(server) => server,
        Err(error) => return Some(format!("not valid JSON: {error}")),
    };
    match (server["command"].as_str(), server["url"].as_str()) {
        // `${BERTH_BIN}` 这类占位由宿主在启动时填。
        (Some(command), _) if command.contains("${") || which::which(command).is_ok() => None,
        (Some(command), _) => Some(format!("program not found: {command}")),
        (None, Some(_)) => None,
        (None, None) => Some("has neither `command` nor `url`".to_owned()),
    }
}

async fn devices() -> Section {
    let mut section = Section::default();
    let snapshot = match crate::mesh_ops::fetch_mesh_devices(None, false).await {
        Ok(snapshot) => snapshot,
        Err(error) => {
            section.problem(error.message);
            return section;
        }
    };
    if !snapshot.joined {
        section.note("this device has not joined a network");
    }
    if let Some(error) = snapshot.hub_error {
        section.problem(format!("the Hub is not reachable: {error}"));
    }
    let devices = snapshot.devices.iter().filter(|device| !device.is_self);
    section.notes.extend(device_notes(devices.map(|device| (&*device.name, device.online, &*device.os, &*device.version))));
    section
}

/// 离线或版本不同的各占一行（名称, 在线, 系统, 版本），其余只报个数。
fn device_notes<'a>(devices: impl Iterator<Item = (&'a str, bool, &'a str, &'a str)>) -> Vec<String> {
    let own = env!("CARGO_PKG_VERSION");
    let mut fine = 0;
    let mut notes = Vec::new();
    for (name, online, os, version) in devices {
        if online && version == own {
            fine += 1;
            continue;
        }
        let state = if online { "online" } else { "offline" };
        let differs = if version == own { String::new() } else { format!(", differs from {own} here") };
        notes.push(format!("{name}: {state}, {os} {version}{differs}"));
    }
    if fine > 0 {
        notes.push(format!("{fine} others online with the same version"));
    }
    notes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_stuck_or_crashing_check_only_affects_its_own_section() {
        let limit = Duration::from_millis(50);
        let stuck = capped_at(limit, "stuck", std::future::pending());
        let crashed = capped_at(limit, "crashed", blocking(|| panic!("boom")));
        let fine = capped_at(limit, "fine", async { Section { notes: vec!["yes".into()], ..Section::default() } });
        let (stuck, crashed, fine) = tokio::join!(stuck, crashed, fine);
        assert!(stuck.problems[0].contains("took over"), "{stuck:?}");
        assert!(crashed.problems[0].contains("failed"), "{crashed:?}");
        assert_eq!(fine, Section { name: "fine".into(), notes: vec!["yes".into()], ..Section::default() });
    }

    #[cfg(unix)]
    #[test]
    fn the_desktop_app_is_recognised_without_running_it() {
        let dir = tempfile::tempdir().unwrap();
        for path in ["app/resources", "cli", "bin"] {
            std::fs::create_dir_all(dir.path().join(path)).unwrap();
        }
        for (target, link, expected) in [("app/berth", "bin/a", true), ("cli/berth", "bin/b", false)] {
            std::fs::write(dir.path().join(target), "").unwrap();
            std::os::unix::fs::symlink(dir.path().join(target), dir.path().join(link)).unwrap();
            assert_eq!(is_desktop_app(&dir.path().join(link)), expected, "{target}");
        }
    }

    #[test]
    fn missing_and_broken_assets_are_named() {
        let home = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let path = home.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        for (name, text) in berth_tool_core::builtin::skill_files().filter(|(name, _)| *name != "office.md") {
            write(&format!("skills/berth/{name}"), text);
        }
        write("skills/empty/notes.md", "");
        write("prompts/p.md", "x");
        write("mcp/berth.json", r#"{"command":"${BERTH_BIN}","args":["mcp","serve"]}"#);
        write("mcp/web.json", r#"{"url":"https://example.com"}"#);
        write("mcp/lost.json", r#"{"command":"no-such-program-xyz"}"#);
        // 没有专家用它：写坏了也不影响谁，不报。
        write("mcp/unused.json", "{");
        write("experts/a.json", r#"{"name":"A","prompt":"p","skills":["berth","empty","gone"],"mcp":["web","lost"]}"#);
        write("experts/b.json", "{");
        let section = config_in(home.path());
        let expected = ["office.md", "skills/empty, which has no SKILL.md", "skills/gone, which is not", "expert b cannot be read", "MCP lost: program not found"];
        assert_eq!(section.problems.len(), expected.len(), "{:#?}", section.problems);
        for (problem, expected) in section.problems.iter().zip(expected) {
            assert!(problem.contains(expected), "{problem}");
        }
    }

    #[test]
    fn remote_answers_are_parsed_and_old_versions_named() {
        let report = Report { version: "1.0.0".into(), os: "macos".into(), arch: "aarch64".into(), sections: vec![] };
        let text = serde_json::to_string(&report).unwrap();
        assert_eq!(parse_remote("mac", 0, &format!("{text}\n"), "").unwrap().os, "macos");
        // 旧版 `berth doctor --json`：clap 报参数错误；更旧的忽略参数打出文字。
        let error = "{\"error\":{\"message\":\"error: unexpected argument '--json' found\"}}";
        for (code, out) in [(2, error), (0, "cli: /usr/bin/berth")] {
            let message = parse_remote("mac", code, out, "").unwrap_err().message;
            assert!(message.contains("too old"), "{message}");
        }
        let message = parse_remote("mac", 127, "", "berth: command not found").unwrap_err().message;
        assert!(message.contains("127") && message.contains("not found"), "{message}");
    }

    #[test]
    fn only_devices_worth_a_look_are_listed() {
        let own = env!("CARGO_PKG_VERSION");
        let devices = [("a", true, "linux", own), ("b", false, "macos", own), ("c", true, "linux", "0.0.1"), ("d", true, "linux", own)];
        let notes = device_notes(devices.into_iter());
        assert_eq!(notes[0], format!("b: offline, macos {own}"));
        assert_eq!(notes[1], format!("c: online, linux 0.0.1, differs from {own} here"));
        assert_eq!(notes[2..], ["2 others online with the same version"]);
    }

    #[test]
    fn text_output_stays_short() {
        let section = Section { name: "config".into(), problems: vec!["p".into(); 30], notes: vec!["n".into()], ..Section::default() };
        let report = Report { version: "1".into(), os: "linux".into(), arch: "x86_64".into(), sections: vec![section] };
        let text = report.render();
        assert!(text.contains("config: 30 problems") && text.contains("… 23 more"), "{text}");
        assert_eq!(text.lines().count(), 12);
    }

    #[test]
    fn agents_and_the_plugin_folder_are_shown_but_never_reported() {
        let agents = Section { name: "running Agents".into(), notes: vec!["demo:7: pi, session 01a2".into()], ..Section::default() };
        let check = Check { report: Report::new(vec![]), ui: None, agents: Some(agents), plugins_dir: Some("/repo/plugins".into()) };
        let text = check.render();
        assert!(text.contains("session 01a2") && text.contains("plugins are read from: /repo/plugins"), "{text}");
        let reported = check.report.render() + &serde_json::to_string(&check.report).unwrap();
        assert!(!reported.contains("01a2") && !reported.contains("/repo"), "{reported}");
    }
}
