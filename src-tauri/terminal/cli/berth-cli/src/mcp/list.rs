//! `berth_list`：告诉 Agent 用户在看什么、打开了什么，以及每份内容能直接读的文件路径。
//! 只指路，正文由 Agent 用自己的工具去读；所以这里的输出要短。

use berth_control_proto::ProjectEntry;
use serde_json::{json, Value};

use super::terminal;

const MAX_TITLE_CHARS: usize = 60;
const MAX_SELECTION_CHARS: usize = 400;
const MAX_OTHERS: usize = 10;

/// 压成一行再截断：标题、选中文字都来自外部内容，不能撑大或打乱输出。
fn short(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let total = line.chars().count();
    if total <= max {
        return line;
    }
    format!("{}… (+{} chars)", line.chars().take(max).collect::<String>(), total - max)
}

fn field<'a>(entry: &'a Value, key: &str) -> &'a str {
    entry[key].as_str().unwrap_or_default()
}

/// 标题后面括号里的说明。文件的类型看扩展名就知道，不重复写。
fn facts(item: &Value) -> String {
    let mut facts = Vec::new();
    if field(item, "kind") != "file" {
        facts.push(field(item, "kind").to_owned());
    }
    if item["unsaved"] == true {
        facts.push("unsaved edits".into());
    }
    if item["truncated"] == true {
        facts.push("text cut at the size limit".into());
    }
    if !field(item, "note").is_empty() {
        facts.push(field(item, "note").to_owned());
    }
    if facts.is_empty() { String::new() } else { format!(" ({})", facts.join(", ")) }
}

/// 有专门工具可操作的，带上那边认的 id。
fn handle(item: &Value) -> Option<&str> {
    matches!(field(item, "kind"), "browser" | "todo" | "hub-note").then(|| field(item, "id"))
}

fn viewing(item: &Value) -> String {
    let mut out = format!("Viewing: {}{}", short(field(item, "title"), MAX_TITLE_CHARS), facts(item));
    if let Some(page) = item["page"].as_u64() {
        out += &format!("\n  page: {page}");
        if let Some(pages) = item["pages"].as_u64() {
            out += &format!(" of {pages}");
        }
        if let Some(line) = item["pageLine"].as_u64() {
            out += &format!(" (starts at line {line})");
        }
    }
    if !field(item, "read").is_empty() {
        out += &format!("\n  text file: {}", field(item, "read"));
        if let Some(lines) = item["lines"].as_u64() {
            out += &format!(" ({lines} lines)");
        }
    }
    if !field(item, "source").is_empty() {
        // 图片 Agent 自己能看；其余原文件不是文本，写明免得去读。
        let label = match field(item, "note") {
            "image" => "image file",
            _ if item["unsaved"] == true => "saved version",
            _ => "original (not text)",
        };
        out += &format!("\n  {label}: {}", field(item, "source"));
    }
    if !field(item, "url").is_empty() {
        out += &format!("\n  url: {}", short(field(item, "url"), 300));
    }
    if let Some(id) = handle(item) {
        out += &format!("\n  id: {id}");
    }
    let selection = &item["selection"];
    if !field(selection, "text").is_empty() {
        let at = match (selection["lines"][0].as_u64(), selection["lines"][1].as_u64()) {
            (Some(from), Some(to)) if from == to => format!(" line {from}"),
            (Some(from), Some(to)) => format!(" lines {from}-{to}"),
            _ if field(selection, "location").is_empty() => String::new(),
            _ => format!(" {}", short(field(selection, "location"), 120)),
        };
        out += &format!("\n  selected{at}: \"{}\"", short(field(selection, "text"), MAX_SELECTION_CHARS));
    }
    out
}

fn other(item: &Value) -> String {
    let mut out = format!("- {}{}", short(field(item, "title"), MAX_TITLE_CHARS), facts(item));
    let place = ["read", "source"].map(|key| field(item, key)).into_iter().find(|text| !text.is_empty());
    for part in [place.map(str::to_owned), handle(item).map(str::to_owned)].into_iter().flatten() {
        out += &format!(" {part}");
    }
    if place.is_none() && !field(item, "url").is_empty() {
        out += &format!(" {}", short(field(item, "url"), 120));
    }
    out
}

/// 一行一个，最多 `MAX_OTHERS` 行，多的写明还有几个。
fn section(out: &mut String, title: &str, lines: Vec<String>, all: bool) {
    if lines.is_empty() {
        return;
    }
    *out += &format!("\n\n{title}:");
    let limit = if all { lines.len() } else { MAX_OTHERS };
    for line in lines.iter().take(limit) {
        *out += &format!("\n{line}");
    }
    if lines.len() > limit {
        *out += &format!("\n- {} more; pass include=[\"all\"]", lines.len() - limit);
    }
}

/// 终端里的 Agent 正在用的会话，可直接交给 `berth_sessions`。
fn session(terminal: &Value) -> String {
    let session = &terminal["agent_session"];
    match field(session, "session_id") {
        "" => String::new(),
        id => format!(", {} session {id}", field(session, "agent")),
    }
}

fn render(content: &Value, terminals: &Result<Vec<Value>, String>, own_ref: Option<&str>, all: bool) -> String {
    let running: Vec<&Value> =
        terminals.iter().flatten().filter(|entry| entry["status"] == "running").collect();
    let handles = terminal::handles(&running);
    let own = running
        .iter()
        .position(|entry| own_ref.is_some() && entry["target_ref"].as_str() == own_ref);
    let mut out = String::new();
    if let Some(own) = own {
        out += &format!("You: terminal {}, cwd {}{}\n", handles[own], field(running[own], "cwd"), session(running[own]));
    }
    let open = content["open"].as_array().map(Vec::as_slice).unwrap_or_default();
    out += &match open.iter().find(|item| item["active"] == true) {
        Some(item) => viewing(item),
        None if field(content, "note").is_empty() => "Viewing: nothing in the reading area".into(),
        None => format!("Viewing: unknown ({})", field(content, "note")),
    };
    let others = open.iter().filter(|item| item["active"] != true).map(other).collect();
    section(&mut out, "Also open", others, all);
    match terminals {
        Err(error) => out += &format!("\n\nTerminals: unavailable ({})", short(error, 200)),
        Ok(_) => {
            // 自己项目的排前面。
            let mut rest: Vec<usize> = (0..running.len()).filter(|index| Some(*index) != own).collect();
            rest.sort_by_key(|index| own.is_some_and(|own| running[own]["session"] != running[*index]["session"]));
            let lines = rest
                .into_iter()
                .map(|index| format!("- {} {}{}", handles[index], short(field(running[index], "title"), MAX_TITLE_CHARS), session(running[index])))
                .collect();
            section(&mut out, "Other terminals", lines, all);
        }
    }
    out
}

fn project_line(project: &ProjectEntry) -> String {
    format!("- {} (id {}) {}", project.name, project.id, project.path)
}

pub(super) async fn call(args: &Value) -> Result<String, String> {
    let include: Vec<&str> =
        args["include"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let wants = |name: &str| include.contains(&name);
    let content = async {
        let request = berth_control_proto::RpcRequest::content_list(2);
        tokio::task::spawn_blocking(move || crate::gui_client::content(request))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.message)
    };
    let (content, terminals) = tokio::join!(content, terminal::local_entries());
    // 两边互不依赖：一边不可用时仍给出另一边，并说明原因。
    let content = content.unwrap_or_else(|error| json!({ "note": error }));
    let own_ref = std::env::var("BERTH_TARGET_REF").ok();
    let mut out = render(&content, &terminals, own_ref.as_deref(), wants("all"));
    if wants("projects") {
        let projects = super::projects().await?;
        section(&mut out, "Projects", projects.iter().map(project_line).collect(), true);
    }
    if wants("devices") {
        let snapshot =
            crate::mesh_ops::fetch_mesh_devices(None, false).await.map_err(|error| error.message)?;
        out += &format!("\n\nDevices: {}", json!(snapshot));
    }
    Ok(out)
}

pub(super) fn definition() -> Value {
    json!({
        "name": "berth_list",
        // 有的客户端不把 `instructions` 交给模型（实测 pi-mcp-adapter），同一句指路在这里再给一次。
        "description": format!(
            "Start here for anything in Berth. What the user is looking at in Berth now (\"this file\", \"this page\", \"what I selected\") and what else is open, each with the path of a plain-text file to read or search.{}",
            super::skills::pointer()
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "include": {
                    "type": "array",
                    "items": { "type": "string", "enum": ["all", "projects", "devices"] },
                    "description": "Extra: every open item and terminal instead of the first few, registered projects, or mesh devices."
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terminals() -> Vec<Value> {
        serde_json::from_value(json!([
            { "session": "berth-terminal-x", "pane_id": 14, "title": "sh", "cwd": "/home", "status": "running" },
            { "project_name": "demo", "session": "s", "pane_id": 7, "title": "dev", "cwd": "/demo", "status": "running", "target_ref": "a",
              "agent_session": { "agent": "pi", "session_id": "01a2" } },
            { "project_name": "demo", "session": "s", "pane_id": 8, "title": "me", "cwd": "/demo", "status": "running", "target_ref": "b" },
            { "project_name": "demo", "session": "s", "pane_id": 9, "title": "old", "cwd": "/demo", "status": "exited", "target_ref": "c" },
        ]))
        .unwrap()
    }

    #[test]
    fn one_answer_says_what_is_viewed_where_to_read_it_and_what_is_selected() {
        let content = json!({ "open": [
            { "id": "file:/p/n.md", "kind": "file", "title": "n.md", "read": "/p/n.md" },
            { "id": "file:/p/a.pdf", "kind": "file", "title": "a.pdf", "active": true, "page": 5, "pages": 12, "pageLine": 210, "lines": 900,
              "read": "/run/reading/a-pdf-1a2b3c4d.txt", "source": "/p/a.pdf",
              "selection": { "text": "two\nlines", "location": "page 5", "lines": [215, 216] } },
            { "id": "browser:agent-1", "kind": "browser", "title": "Docs", "url": "https://example.com/", "note": "page not loaded" },
            { "id": "file:/p/x.png", "kind": "file", "title": "x.png", "source": "/p/x.png", "note": "image" },
        ]});
        assert_eq!(
            render(&content, &Ok(terminals()), Some("b"), false),
            "You: terminal demo:8, cwd /demo\n\
             Viewing: a.pdf\n  page: 5 of 12 (starts at line 210)\n  text file: /run/reading/a-pdf-1a2b3c4d.txt (900 lines)\n  \
             original (not text): /p/a.pdf\n  selected lines 215-216: \"two lines\"\n\n\
             Also open:\n- n.md /p/n.md\n- Docs (browser, page not loaded) browser:agent-1 https://example.com/\n- x.png (image) /p/x.png\n\n\
             Other terminals:\n- demo:7 dev, pi session 01a2\n- berth-terminal-x sh"
        );
        // 项目重名时短名分不清，换成能直接交给 capture / send 的写法。
        let mut twins = terminals();
        for (entry, id) in twins.iter_mut().skip(1).zip([1, 2, 2]) {
            entry["project_id"] = id.into();
        }
        twins[1]["pane_id"] = 8.into();
        let out = render(&content, &Ok(twins), Some("b"), false);
        assert!(out.starts_with("You: terminal 2:8,") && out.contains("\n- 1:8 dev"), "{out}");
        // 不在 Berth 终端里运行时没有「自己」，独立终端也不会被误认。
        assert!(!render(&content, &Ok(terminals()), None, false).contains("You:"));
    }

    #[test]
    fn output_stays_short_and_says_what_was_left_out() {
        let item = |n: usize| {
            json!({ "id": "x", "kind": "file", "title": "t".repeat(500), "read": format!("/p/{n}"), "active": n == 0,
                    "selection": { "text": "s".repeat(5_000) } })
        };
        let content = json!({ "open": (0..50).map(item).collect::<Vec<_>>() });
        let out = render(&content, &Err("down".into()), None, false);
        assert!(out.chars().count() < 2_000, "{}", out.chars().count());
        assert!(out.contains("(+4600 chars)") && out.contains("- 39 more; pass include"), "{out}");
        assert!(out.contains("Terminals: unavailable (down)"));
        assert!(render(&content, &Ok(vec![]), None, true).contains("/p/49"));
    }
}
