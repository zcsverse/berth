//! 宿主此刻的内部状态：在执行的命令、监听的目录、连着的页面与设备。数据由 `host.state` 给出，这里只排版。

use std::ffi::OsString;

use serde_json::Value;

use super::{ui, Options};
use crate::CliError;

/// 每块最多列几行；要全部的用 `find`。
const MAX_ROWS: usize = 30;
/// 数据目录很多又很少是原因，没点名时只列几个。
const MAX_DATA_ROWS: usize = 3;

/// `berth doctor --state` 与 MCP 的 state。
pub(crate) async fn state(options: Options, find: Option<String>) -> Result<String, CliError> {
    if let Some(device) = &options.device {
        let args = ["--state".to_owned()].into_iter().chain(find.map(|find| format!("--find={find}")));
        return super::text_from_device(device, args.collect()).await;
    }
    let ask = move |gui: Option<OsString>| crate::gui_client::host_state(gui.as_ref());
    let answer = tokio::task::spawn_blocking(move || ask(options.gui)).await.map_err(CliError::from_runtime)?;
    match answer {
        Ok(state) => Ok(render(&state, find.as_deref())),
        Err(error) if error.exit_code == crate::EXIT_INCOMPATIBLE => {
            Err(CliError::user("the running Berth is too old to show its state; update or restart it"))
        }
        Err(error) => Err(CliError::user(format!(
            "Berth did not answer, so it may be stuck or not running: {}",
            error.message
        ))),
    }
}

fn text(value: &Value) -> String {
    ui::one_line(value.as_str().unwrap_or_default())
}

fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn render(state: &Value, find: Option<&str>) -> String {
    let find = find.map(str::to_lowercase);
    let mut out = format!(
        "Berth {} (pid {}) at {}",
        text(&state["version"]),
        state["pid"],
        chrono::Utc::now().format("%H:%M:%SZ")
    );
    let data_rows = if find.is_some() { MAX_ROWS } else { MAX_DATA_ROWS };
    let mut block = |title: String, part: &Value, max: usize, lines: Vec<String>| {
        out += &format!("\n\n{title}");
        if let Some(error) = part["error"].as_str() {
            out += &format!("\n  ! not available: {error}");
        }
        let lines: Vec<&String> =
            lines.iter().filter(|line| find.as_ref().is_none_or(|find| line.to_lowercase().contains(find))).collect();
        lines.iter().take(max).for_each(|line| out += &format!("\n  {line}"));
        if lines.len() > max {
            out += &format!("\n  … {} more, narrow with find", lines.len() - max);
        }
    };

    let commands: Vec<String> = rows(&state["commands"]).map(command).collect();
    block(format!("commands running: {}", commands.len()), &state["commands"], MAX_ROWS, commands);

    let watches = &state["watches"];
    let projects: Vec<String> = rows(&watches["projects"])
        .map(|project| watched(project, &watches["limitPerProject"]))
        .chain(rows(&watches["starting"]).map(|root| format!("{} is being scanned right now", text(root))))
        .collect();
    let limit = state["watchLimit"].as_u64().map(|limit| format!(" (this user may watch {limit})")).unwrap_or_default();
    let directories = watches["directories"].as_u64().unwrap_or_default();
    block(format!("watching projects: {directories} directories{limit}"), watches, MAX_ROWS, projects);
    let data: Vec<String> = rows(&state["dataWatches"]).map(text).collect();
    block(format!("watching Berth data: {}", data.len()), &state["dataWatches"], data_rows, data);

    let pages = pages(&state["pages"]);
    block(format!("pages: {}", pages.len()), &state["pages"], MAX_ROWS, pages);
    let devices: Vec<String> = rows(&state["devices"]).map(device).collect();
    block(format!("other devices: {}", devices.len()), &state["devices"], MAX_ROWS, devices);

    let database = &state["database"];
    block(
        "inside".to_owned(),
        &Value::Null,
        MAX_ROWS,
        vec![
            format!("database connections: {} open, {} idle, at most {}", database["open"], database["idle"], database["max"]),
            text(&state["threads"]),
        ],
    );
    out
}

fn command(call: &Value) -> String {
    let mut out = format!("{} {}ms", text(&call["command"]), call["ms"]);
    let who = [call["id"].as_str().map(str::to_owned), call["from"].as_str().map(|from| format!("from {from}"))];
    let who: Vec<String> = who.into_iter().flatten().collect();
    if !who.is_empty() {
        out += &format!(" [{}]", who.join(" "));
    }
    if call["returned"] == true {
        out += " already answered, but work it started is still going";
    }
    let doing: Vec<String> = rows(&call["doing"]).map(text).collect();
    out += &match doing.is_empty() {
        true => "; now: waiting (locks, database) or computing".to_owned(),
        false => format!("; now: {}", doing.join(", ")),
    };
    let done = text(&call["done"]);
    if !done.is_empty() {
        out += &format!("; done: {done}");
    }
    out
}

fn watched(project: &Value, limit: &Value) -> String {
    let mut out = text(&project["root"]);
    match project["directories"].as_u64() {
        Some(count) => out += &format!(": {count} directories"),
        None => out += ": no watcher",
    }
    out += &format!(", used by {} ({} showing files or Git)", project["users"], project["fullUsers"]);
    if let Some(error) = project["stuck"].as_str() {
        out += &format!(" ! stuck: {error}");
    }
    if project["incomplete"] == true {
        out += &format!(" ! incomplete, changes in the rest are missed (at most {limit} per project)");
    }
    if project["following"] == false {
        out += " ! nothing is reading its changes any more";
    }
    out
}

/// 一个页面有命令线和终端专线两条，合成一行。
fn pages(part: &Value) -> Vec<String> {
    let line = |page: &Value| match page["disconnectedMs"].as_u64() {
        Some(ms) => format!("disconnected for {ms}ms"),
        None => "connected".to_owned(),
    };
    let queued = |page: &Value| match page["queued"].as_u64() {
        Some(count) if count > 0 => format!(", {count} messages not taken yet"),
        _ => String::new(),
    };
    rows(part)
        .filter(|page| !text(&page["page"]).ends_with("/term"))
        .map(|page| {
            let id = text(&page["page"]);
            let mut out = format!(
                "{id} {}: {}{}",
                page["from"].as_str().unwrap_or("unknown origin"),
                line(page),
                queued(page)
            );
            let terminal = rows(part).find(|other| text(&other["page"]) == format!("{id}/term"));
            if let Some(terminal) = terminal {
                out += &format!("; {} terminals, their line {}{}", terminal["terminals"], line(terminal), queued(terminal));
            }
            out
        })
        .collect()
}

fn device(device: &Value) -> String {
    let status = &device["status"];
    let name = device["name"].as_str().map_or_else(|| format!("device {}", device["deviceId"]), str::to_owned);
    let mut out = format!("{name}: {}", text(&device["line"]["state"]));
    if let Some(reason) = device["line"]["reason"].as_str() {
        out += &format!(" ({reason})");
    }
    let details = status.as_object().into_iter().flatten().filter(|(_, value)| !value.is_null());
    let details: Vec<String> = details
        .map(|(key, value)| format!("{key}={}", value.as_str().map_or_else(|| value.to_string(), ui::one_line)))
        .collect();
    format!("{out}; link {}; {} open streams", details.join(" "), device["streams"])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Value {
        json!({
            "version": "1.0.0", "pid": 7, "watchLimit": 65536, "threads": "threads [3×tokio S]",
            "commands": [
                { "id": "8118d3a5:42", "command": "git_log", "from": "100.64.0.10 iOS Safari", "ms": 9000, "returned": false, "doing": ["git log for 8900ms"], "done": "" },
                { "command": "task.list", "ms": 700, "returned": false, "doing": [], "done": "" },
            ],
            "watches": {
                "directories": 1200, "limitPerProject": 16384, "starting": ["/home/kim"],
                "projects": [{ "root": "/src/app", "users": 2, "fullUsers": 1, "directories": 1200, "incomplete": true, "following": false, "stuck": null }],
            },
            "dataWatches": { "error": "its lock was held for over 500ms" },
            "pages": [
                { "page": "8118d3a5", "from": "100.64.0.10 iOS Safari", "disconnectedMs": 4000, "terminals": 0, "queued": 3 },
                { "page": "8118d3a5/term", "from": null, "disconnectedMs": null, "terminals": 2, "queued": 0 },
            ],
            "devices": [{ "deviceId": 3, "name": "mini", "line": { "state": "unavailable", "reason": "device.windowUnavailable" }, "status": { "state": "online", "rtt_ms": 40 }, "streams": 1 }],
            "database": { "open": 10, "idle": 0, "max": 10 },
        })
    }

    #[test]
    fn what_is_running_watched_and_connected_is_listed_and_a_stuck_part_says_so() {
        let text = render(&sample(), None);
        for expected in [
            "git_log 9000ms [8118d3a5:42 from 100.64.0.10 iOS Safari]; now: git log for 8900ms",
            "task.list 700ms; now: waiting",
            "/src/app: 1200 directories, used by 2 (1 showing files or Git) ! incomplete",
            "! nothing is reading its changes any more",
            "/home/kim is being scanned right now",
            "! not available: its lock was held",
            "8118d3a5 100.64.0.10 iOS Safari: disconnected for 4000ms, 3 messages not taken yet; 2 terminals, their line connected",
            "mini: unavailable (device.windowUnavailable); link state=online rtt_ms=40; 1 open streams",
            "10 open, 0 idle, at most 10",
        ] {
            assert!(text.contains(expected), "{expected} in\n{text}");
        }
        let found = render(&sample(), Some("GIT_LOG"));
        assert!(found.contains("git_log 9000ms") && !found.contains("task.list") && !found.contains("mini"), "{found}");
    }
}
