//! 按时间把用户的操作、命令、宿主里的步骤和日志对到一起，供 Agent 查一次具体的慢或失败。
//!
//! 页面时间线、页面上报的慢命令、宿主日志三处用同一个调用编号对上；没有编号的（旧版本）只能各列各的。

use std::collections::HashMap;
use std::path::Path;

use chrono::{DateTime, Local, TimeDelta, Utc};

use super::logs::{self, Entry, Moment};
use super::ui::{self, Action};
use super::{remote, Options};
use crate::CliError;

/// 没说要找什么时，这么久才算慢。
const SLOW_MS: u64 = 1000;
/// 最多列几条，取最近的。
const MAX_ITEMS: usize = 40;
/// 每次调用最多列几行期间的日志。
const MAX_LOGS: usize = 6;
const MAX_CHARS: usize = 300;

/// 只看哪些。
#[derive(Debug, Default)]
pub(crate) struct Filter {
    /// 命令名、控件名、日志内容、来源设备或调用编号里含有的文字，不分大小写。
    pub(crate) find: Option<String>,
    pub(crate) min_ms: Option<u64>,
}

/// 宿主记下的慢命令步骤（berth-core `remote::execute`）。
pub(super) fn is_slow_record(message: &str) -> bool {
    message == "[remote] slow command"
}

#[derive(Default)]
struct Call {
    id: Option<String>,
    page: Option<String>,
    command: String,
    from: Option<String>,
    start: Moment,
    total: Option<u64>,
    /// 合并过的轮询次数；耗时是最慢那次的。
    count: Option<u32>,
    failed: Option<String>,
    pending: bool,
    host: Option<u64>,
    reconnecting: u64,
    page_busy: u64,
    /// 宿主有步骤记录才有，可能是空的。
    steps: Option<String>,
    logs: Vec<(Moment, String)>,
    /// 之前最近的一次操作，`Trace::events` 的下标。只有出自用户眼前那个页面的才有。
    action: Option<usize>,
}

/// 不属于某次调用的一条：用户的操作、页面报错、日志。
struct Event {
    at: Moment,
    text: String,
    /// 线路记录是哪个页面的：别的设备断线与这次调用无关。
    page: Option<String>,
    kind: Kind,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Action,
    Trouble,
    /// 线路状况、提示级日志：只在点名要找、或正好与列出的慢命令同时发生时才列。
    Background,
}

#[derive(Default)]
struct Trace {
    calls: Vec<Call>,
    events: Vec<Event>,
    by_id: HashMap<String, usize>,
}

/// `berth doctor --trace` 与 MCP 的 trace。
pub(crate) async fn trace(options: Options, filter: Filter) -> Result<String, CliError> {
    let at = options.at.as_deref().map(|at| logs::parse_at(at, Local::now())).transpose()?;
    if let Some(device) = &options.device {
        let mut args = vec!["--trace".to_owned()];
        args.extend(options.at.iter().map(|at| format!("--at={at}")));
        args.extend(filter.find.iter().map(|find| format!("--find={find}")));
        args.extend(filter.min_ms.map(|ms| format!("--min-ms={ms}")));
        return super::text_from_device(device, args).await;
    }
    let other = options.gui.is_some();
    // 另一个 Berth 的日志目录要问它自己。
    let screen = if options.no_ui && !other { None } else { Some(ui::look(options.gui, false).await) };
    let dir = match screen.as_ref().and_then(ui::Screen::logs_dir) {
        Some(dir) => dir,
        None if other => {
            let error = screen.and_then(|screen| screen.into_timeline().err()).unwrap_or_default();
            return Err(CliError::user(format!("that Berth did not say where its logs are: {error}")));
        }
        None => crate::hub::resolve_client_data_dir(None)?.join("logs"),
    };
    let timeline = match screen {
        Some(screen) if !options.no_ui => screen.into_timeline(),
        _ => Err("not asked for".to_owned()),
    };
    tokio::task::spawn_blocking(move || render(&dir, at, timeline, &filter)).await.map_err(CliError::from_runtime)
}

fn render(dir: &Path, at: Option<Moment>, timeline: Result<Vec<Action>, String>, filter: &Filter) -> String {
    let mut trace = Trace::default();
    let near = |time: Moment| at.is_none_or(|at| (time - at).abs() <= logs::NEAR);
    let no_actions = match timeline {
        Ok(timeline) => {
            timeline.into_iter().for_each(|action| trace.add_action(action, near));
            None
        }
        Err(error) => Some(error),
    };
    logs::recent(dir, at).for_each(|entry| trace.add_entry(entry));
    trace.fill_origins();
    let now = Local::now();
    let window = at.map_or("the last day".to_owned(), |at| {
        format!("{} minutes around {}", logs::NEAR.num_minutes(), clock(at))
    });
    let mut out = format!(
        "{window}; times are UTC, now {} = {} here; logs: {}",
        clock(now.to_utc()),
        now.format("%H:%M:%S %:z"),
        dir.display()
    );
    if let Some(error) = no_actions {
        out += &format!("\nwhat the user did is not included: {error}");
    }
    out + &trace.render(filter)
}

fn clock(at: Moment) -> String {
    at.format("%m-%d %H:%M:%SZ").to_string()
}

fn millis(ms: u64) -> TimeDelta {
    TimeDelta::try_milliseconds(ms.try_into().unwrap_or(i64::MAX)).unwrap_or_default()
}

fn short_name(command: &str) -> &str {
    command.strip_prefix("runtime_bridge_operation:").unwrap_or(command)
}

impl Trace {
    fn add_action(&mut self, action: Action, near: impl Fn(Moment) -> bool) {
        let Some(at) = DateTime::<Utc>::from_timestamp_millis(action.at).filter(|at| near(*at)) else {
            return;
        };
        if action.kind != "command" {
            let kind = if action.kind == "error" { Kind::Trouble } else { Kind::Action };
            let text = format!("{} {}", action.kind, ui::one_line(&action.text));
            self.events.push(Event { at, text, page: None, kind });
            return;
        }
        let last = self.events.iter().rposition(|event| event.kind == Kind::Action);
        if let Some(id) = &action.call {
            self.by_id.insert(id.clone(), self.calls.len());
        }
        self.calls.push(Call {
            id: action.call,
            command: short_name(&action.text).to_owned(),
            start: at,
            total: action.ms.map(|ms| ms as u64),
            count: action.count,
            failed: action.failed,
            pending: action.pending,
            action: last,
            ..Call::default()
        });
    }

    fn call(&mut self, id: Option<String>, start: Moment, command: &str) -> &mut Call {
        let index = id.as_ref().and_then(|id| self.by_id.get(id).copied()).unwrap_or_else(|| {
            let index = self.calls.len();
            if let Some(id) = &id {
                self.by_id.insert(id.clone(), index);
            }
            self.calls.push(Call { id, command: short_name(command).to_owned(), start, ..Call::default() });
            index
        });
        &mut self.calls[index]
    }

    fn add_entry(&mut self, entry: Entry) {
        let Some(time) = logs::moment(&entry.time) else { return };
        if let Some(slow) = remote::slow(&entry.message) {
            let call = self.call(slow.id, time - millis(slow.total), &slow.command);
            call.total = Some(call.total.unwrap_or_default().max(slow.total));
            call.host = call.host.or(slow.host);
            call.page = Some(slow.page);
            call.from = call.from.take().or(slow.from);
            (call.reconnecting, call.page_busy) = (slow.reconnecting, slow.page_busy);
            return;
        }
        // 页面报上来的，写日志的位置都是同一处，没有用。
        let place = entry.json["filename"].as_str().filter(|_| !entry.message.starts_with("[remote] page ")).map(|file| format!(" ({file}:{})", entry.json["line_number"]));
        let message: String = ui::one_line(&entry.message.replace("\\n", " ")).chars().take(MAX_CHARS).collect();
        let fields: String = entry.json["fields"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(name, _)| *name != "message" && !name.starts_with("log."))
            .map(|(name, value)| format!(" {name}={value}"))
            .collect();
        let fields: String = ui::one_line(&fields).chars().take(MAX_CHARS).collect();
        let fields = if fields.is_empty() { fields } else { format!(" {fields}") };
        let text = format!("{} {message}{fields}{}", entry.level, place.unwrap_or_default());
        let span = entry.json["spans"].as_array().and_then(|spans| spans.iter().find(|span| span["name"] == "call"));
        let Some(span) = span else {
            let page = remote::line_page(&entry.message);
            let trouble = page.is_none() && matches!(entry.level.as_str(), "ERROR" | "WARN" | "WARNING");
            let kind = if trouble { Kind::Trouble } else { Kind::Background };
            self.events.push(Event { at: time, text, page, kind });
            return;
        };
        let field = |name: &str| span[name].as_str().map(str::to_owned);
        let slow = is_slow_record(&entry.message).then(|| entry.json["fields"]["ms"].as_u64().unwrap_or_default());
        let command = field("method").or_else(|| field("command")).unwrap_or_default();
        let call = self.call(field("id"), time - millis(slow.unwrap_or_default()), &command);
        call.from = call.from.take().or_else(|| field("from"));
        match slow {
            Some(ms) => {
                call.host = Some(ms);
                call.steps = Some(entry.json["fields"]["steps"].as_str().unwrap_or_default().to_owned());
            }
            None => call.logs.push((time, text)),
        }
    }

    /// 页面刚连上时的头几条命令还不知道来源，按同一页面的其他命令补。
    fn fill_origins(&mut self) {
        let known: HashMap<String, String> =
            self.calls.iter().filter_map(|call| Some((call.page()?.to_owned(), call.from.clone()?))).collect();
        for call in self.calls.iter_mut().filter(|call| call.from.is_none()) {
            call.from = call.page().and_then(|page| known.get(page).cloned());
        }
    }

    fn render(&self, filter: &Filter) -> String {
        let find = filter.find.as_ref().map(|find| find.to_lowercase());
        let has = |text: &str| find.as_ref().is_some_and(|find| text.to_lowercase().contains(find));
        let wanted = |call: &&Call| {
            let slow = |ms| call.took() >= ms;
            let found = find.is_none() || call.texts().any(has);
            let worth = match filter.min_ms {
                Some(ms) => slow(ms),
                None => find.is_some() || call.failed.is_some() || !call.logs.is_empty() || slow(SLOW_MS),
            };
            found && worth
        };
        let mut calls: Vec<&Call> = self.calls.iter().filter(wanted).collect();
        calls.sort_by_key(|call| call.start);
        let hidden = calls.len().saturating_sub(MAX_ITEMS);
        let (hidden, calls) = calls.split_at(hidden);

        let mut lines: Vec<(Moment, String)> = calls.iter().map(|call| (call.start, call.render())).collect();
        // 命令执行期间发生的、没有编号的事；每条命令只带几件。
        let mut during = std::collections::HashSet::new();
        for call in calls.iter().filter(|call| call.took() >= SLOW_MS) {
            let inside = self.events.iter().enumerate().filter(|(_, event)| {
                event.kind != Kind::Action
                    && (call.start..=call.end()).contains(&event.at)
                    && (event.page.is_none() || event.page.as_deref() == call.page())
            });
            during.extend(inside.map(|(index, _)| index).take(MAX_LOGS));
        }
        let mut omitted = 0;
        let mut events: Vec<(Moment, String)> = Vec::new();
        for (index, event) in self.events.iter().enumerate().rev() {
            let listed = match event.kind {
                Kind::Action => calls.iter().any(|call| call.action == Some(index)),
                // 只要慢命令时，别的报错只在同时发生时才列。
                Kind::Trouble => find.is_none() && filter.min_ms.is_none(),
                Kind::Background => false,
            };
            // 操作不占名额：它是下面那条命令的由来。
            if listed || has(&event.text) || during.contains(&index) {
                if events.len() < MAX_ITEMS || event.kind == Kind::Action { events.push((event.at, event.text.clone())) } else { omitted += 1 }
            }
        }
        lines.extend(events);
        lines.sort_by_key(|(at, _)| *at);
        if lines.is_empty() {
            return format!(
                "\n\nnothing matched ({} commands and {} other lines looked at). Commands under {SLOW_MS}ms are only known for the last 10 minutes, from the user's current page.",
                self.calls.len(),
                self.events.len()
            );
        }
        let mut out = String::from("\n");
        lines.iter().for_each(|(at, text)| out += &format!("\n{} {text}", clock(*at)));
        if !hidden.is_empty() || omitted > 0 {
            out += &format!("\n\nolder, not shown: {} commands{}; {omitted} other lines", hidden.len(), by_command(hidden));
        }
        if calls.iter().any(|call| call.action.is_some()) {
            out += "\n\nA command listed after a click started after it; polling can fall there too.";
        }
        out
    }
}

/// `: group.list ×31, git_log ×4`。
fn by_command(calls: &[&Call]) -> String {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    calls.iter().for_each(|call| *counts.entry(&call.command).or_default() += 1);
    let mut counts: Vec<_> = counts.into_iter().collect();
    counts.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    let names: Vec<String> = counts.iter().take(MAX_LOGS).map(|(name, count)| format!("{name} ×{count}")).collect();
    if names.is_empty() { String::new() } else { format!(" ({})", names.join(", ")) }
}

impl Call {
    fn page(&self) -> Option<&str> {
        self.page.as_deref().or_else(|| Some(self.id.as_deref()?.split_once(':')?.0))
    }

    fn took(&self) -> u64 {
        self.total.or(self.host).unwrap_or_default()
    }

    fn end(&self) -> Moment {
        self.start + millis(self.took())
    }

    fn texts(&self) -> impl Iterator<Item = &str> {
        [Some(&self.command), self.id.as_ref(), self.from.as_ref(), self.failed.as_ref(), self.steps.as_ref()]
            .into_iter()
            .flatten()
            .chain(self.logs.iter().map(|(_, text)| text))
            .map(String::as_str)
    }

    fn render(&self) -> String {
        let mut out = self.command.clone();
        if let Some(count) = self.count {
            out += &format!(" ×{count}, slowest");
        }
        if self.pending {
            out += " STILL RUNNING after";
        } else if let Some(code) = &self.failed {
            out += &format!(" FAILED {}", ui::one_line(code));
        }
        if self.total.or(self.host).is_some() {
            out += &format!(" {}ms", self.took());
        }
        let who = [self.id.clone(), self.from.as_ref().map(|from| format!("from {from}"))];
        let who: Vec<String> = who.into_iter().flatten().collect();
        if !who.is_empty() {
            out += &format!(" [{}]", who.join(" "));
        }
        if let (Some(total), Some(host)) = (self.total, self.host) {
            let rest = total.saturating_sub(host + self.reconnecting);
            let mut parts = vec![format!("host {host}ms")];
            for (name, ms) in [("waiting to reconnect", self.reconnecting), ("on the way or queued", rest)] {
                if ms > 0 {
                    parts.push(format!("{name} {ms}ms"));
                }
            }
            // 与上面几段重叠，不参与相加。
            if self.page_busy > 0 {
                parts.push(format!("page frozen for up to {}ms meanwhile", self.page_busy));
            }
            out += &format!("\n    time: {}", parts.join(", "));
        }
        match self.steps.as_deref() {
            Some("") => out += "\n    host steps: none recorded, so it was waiting (locks, database) or computing in the command itself",
            Some(steps) => out += &format!("\n    host steps: {steps}"),
            None => {}
        }
        for (at, text) in self.logs.iter().take(MAX_LOGS) {
            out += &format!("\n    +{}ms {text}", (*at - self.start).num_milliseconds().max(0));
        }
        if self.logs.len() > MAX_LOGS {
            out += &format!("\n    … {} more log lines", self.logs.len() - MAX_LOGS);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn host(time: &str, level: &str, message: &str, more: Value) -> String {
        let mut line = json!({
            "timestamp": format!("2026-12-23T{time}Z"), "level": level, "fields": { "message": message },
            "filename": "core/git.rs", "line_number": 12,
        });
        let call = &more["call"];
        if !call.is_null() {
            line["spans"] = json!([{ "name": "call", "id": call, "command": "get_git_head", "from": "127.0.0.1 Linux Electron" }]);
        }
        for key in ["ms", "steps"] {
            if !more[key].is_null() {
                line["fields"][key] = more[key].clone();
            }
        }
        line.to_string()
    }

    fn look(filter: Filter) -> String {
        let dir = tempfile::tempdir().unwrap();
        let none = json!({});
        let log = [
            host("04:00:20.500", "WARN", "git is locked", json!({ "call": "8118d3a5:42" })),
            host("04:00:21.400", "WARN", "[remote] slow command", json!({ "call": "8118d3a5:42", "ms": 20400, "steps": "git rev-parse 1× 20300ms" })),
            host("04:00:21.600", "WARN", "[remote] page 8118d3a5 127.0.0.1 Linux Electron: slow get_git_head total=20600ms wait=0ms host=20400ms up=2B down=9B lag=12ms reconnects=0 call=42", none.clone()),
            host("04:00:10.000", "WARN", "[runtime] stalled for 2000ms", none.clone()),
            host("04:00:11.000", "WARN", "[remote] page 8118d3a5 127.0.0.1 Linux Electron: commands reconnected gen=2 after 900ms", none.clone()),
            host("04:00:12.000", "WARN", "[remote] page 99999999 100.64.0.10 iOS Safari: commands reconnected gen=7 after 900ms", none.clone()),
            host("04:02:00.000", "WARN", "certificate broken", none.clone()),
            // 旧页面：不带编号，照样列
            host("04:03:00.000", "WARN", "[remote] page 99999999 100.64.0.10 iOS Safari: slow git_log total=4000ms wait=0ms host=50ms up=2B down=9B lag=0ms reconnects=0", none),
        ];
        std::fs::write(dir.path().join("berth.2026-12-23.log"), log.join("\n")).unwrap();
        let at = DateTime::parse_from_rfc3339("2026-12-23T04:00:00Z").unwrap().to_utc();
        let ms = at.timestamp_millis();
        let timeline = json!([
            { "at": ms, "kind": "click", "text": "button \"Save\"" },
            { "at": ms + 500, "kind": "click", "text": "tab Git" },
            { "at": ms + 1000, "kind": "command", "text": "get_git_head", "ms": 20610, "call": "8118d3a5:42" },
            { "at": ms + 1000, "kind": "command", "text": "read_file", "ms": 5, "call": "8118d3a5:43" },
        ]);
        render(dir.path(), Some(at), Ok(serde_json::from_value(timeline).unwrap()), &filter)
    }

    #[test]
    fn a_click_its_command_the_host_steps_and_logs_are_one_story() {
        let text = look(Filter { find: Some("GIT_HEAD".into()), min_ms: None });
        let order = [
            "04:00:00Z click tab Git",
            "04:00:01Z get_git_head 20610ms [8118d3a5:42 from 127.0.0.1 Linux Electron]",
            "time: host 20400ms, on the way or queued 210ms, page frozen for up to 12ms",
            "host steps: git rev-parse 1× 20300ms",
            "+19500ms WARN git is locked (core/git.rs:12)",
            // 没有编号，但正好在它执行期间
            "04:00:10Z WARN [runtime] stalled",
            "commands reconnected gen=2",
        ];
        let mut from = 0;
        for expected in order {
            from += text[from..].find(expected).unwrap_or_else(|| panic!("{expected} missing or out of order in\n{text}"));
        }
        for other in ["Save", "certificate", "read_file", "git_log", "gen=7"] {
            assert!(!text.contains(other), "{other} in\n{text}");
        }
        assert_eq!(text.matches("get_git_head").count(), 1, "{text}");
    }

    #[test]
    fn without_a_filter_everything_slow_or_wrong_is_listed_and_fast_calls_can_be_found_by_name() {
        let text = look(Filter::default());
        for expected in ["certificate broken", "git_log 4000ms [from 100.64.0.10 iOS Safari]", "get_git_head"] {
            assert!(text.contains(expected), "{expected} in\n{text}");
        }
        assert!(!text.contains("read_file"), "{text}");
        assert!(look(Filter { find: Some("read_file".into()), min_ms: None }).contains("read_file 5ms [8118d3a5:43 from 127.0.0.1 Linux Electron]"));
        let slowest = look(Filter { find: None, min_ms: Some(10_000) });
        assert!(slowest.contains("get_git_head") && !slowest.contains("git_log") && !slowest.contains("certificate"), "{slowest}");
        assert!(look(Filter { find: Some("no such".into()), min_ms: None }).contains("nothing matched"));
    }
}
