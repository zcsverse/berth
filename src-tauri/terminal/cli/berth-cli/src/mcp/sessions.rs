//! `berth_sessions`：找 Agent 的会话，整理成可读的全文。实现在 `crate::session_log`。

use serde_json::{json, Value};

use super::{blocking, opt_str, opt_u64, req_str};
use crate::session_log::{self, FIND_LIMIT, Query};
use crate::CliError;

/// 每个参数归哪些动作、写成什么样；schema 说明与传错参数时的报错都从这里来。
fn params() -> [(&'static str, &'static [&'static str], Value); 9] {
    let text = |about: &str| json!({ "type": "string", "description": about });
    [
        ("query", &["find"], text("words that appear in the same message or call; omit to list the newest sessions.")),
        ("tool", &["find"], text("only sessions that called this tool (part of its name).")),
        ("project", &["find"], text("project name, ID or path; default all.")),
        ("since", &["find"], text("last active at or after `14:32`, `2026-12-23` or RFC 3339.")),
        ("until", &["find"], text("last active before this; also continues an unfinished search.")),
        ("limit", &["find"], json!({ "type": "integer", "minimum": 1, "maximum": 50, "description": format!("default {FIND_LIMIT}.") })),
        ("agent", &["find", "open", "usage"], text("agent id, e.g. `claude`, `codex`.")),
        ("session", &["open", "usage"], text("session id from find; usage defaults to your own session.")),
        ("action", ACTIONS, json!({ "type": "string", "enum": ACTIONS })),
    ]
}

const ACTIONS: &[&str] = &["find", "open", "usage"];

pub(super) fn definition() -> Value {
    let properties: serde_json::Map<_, _> = params()
        .into_iter()
        .map(|(name, actions, mut schema)| {
            if let Some(about) = schema["description"].as_str() {
                schema["description"] = json!(format!("{}: {about}", actions.join(", ")));
            }
            (name.to_owned(), schema)
        })
        .collect();
    json!({
        "name": "berth_sessions",
        "description": "Use when the user asks what an agent did or why it did something badly, or wants past sessions found, reviewed or summarized. Covers every agent and project on this machine, running sessions included; do not trust an agent's own summary or parse session files yourself. {\"action\":\"find\"} lists the newest sessions, {\"action\":\"find\",\"query\":\"words\"} searches them; {\"action\":\"open\",\"session\":\"<id>\"} returns one session organized for reading in full: a short one whole, a long one as an index of turns plus dialogue files that carry each call's change, command, result and errors. {\"action\":\"usage\"} reports your own running session, or the given one: account or API it runs on, context used, tokens so far and which tools fill the context.",
        "inputSchema": { "type": "object", "properties": properties, "required": ["action"] }
    })
}

/// 参数不归这个动作就报错并给出正确写法；悄悄忽略的话，Agent 以为做了别的事，会一直重试。
fn check(args: &Value, action: &str) -> Result<(), CliError> {
    let params = params();
    let accepts = |name: &str, action: &str| params.iter().any(|(known, actions, _)| *known == name && actions.contains(&action));
    // 有的客户端把没用到的参数也填成空。
    let given = args.as_object().into_iter().flatten().filter(|(_, value)| !value.is_null() && *value != "");
    for (name, _) in given.clone() {
        if accepts(name, action) {
            continue;
        }
        let Some((_, owners, _)) = params.iter().find(|(known, ..)| known == name) else {
            let known: Vec<_> = params.iter().filter(|(_, actions, _)| actions.contains(&action)).map(|(name, ..)| *name).collect();
            return Err(CliError::user(format!("unknown parameter `{name}`; {action} takes {}", known.join(", "))));
        };
        let mut right: serde_json::Map<_, _> =
            given.filter(|(name, _)| accepts(name, owners[0])).map(|(name, value)| (name.clone(), value.clone())).collect();
        right.insert("action".into(), json!(owners[0]));
        if accepts("session", owners[0]) {
            right.entry("session").or_insert(json!("<id>"));
        }
        return Err(CliError::user(format!(
            "`{name}` belongs to {}, not {action}. Use {}",
            owners.join(" / "),
            Value::Object(right)
        )));
    }
    Ok(())
}

pub(super) async fn call(args: &Value) -> Result<String, String> {
    let args = args.clone();
    let own = if args["action"] == "open" { None } else { crate::workspace_terminal::own_session().await };
    if args["action"] == "usage" {
        check(&args, "usage").map_err(|error| error.message)?;
        let id = opt_str(&args, "session").or(own).ok_or("cannot tell which session is yours; pass `session` (see find)")?;
        return crate::session_log::usage(id, opt_str(&args, "agent")).await.map_err(|error| error.message);
    }
    blocking(move || run(&args, own).map_err(|error| error.message)).await
}

fn run(args: &Value, own: Option<String>) -> Result<String, CliError> {
    let agent = opt_str(args, "agent");
    let action = req_str(args, "action").map_err(CliError::user)?;
    if !ACTIONS.contains(&action.as_str()) {
        return Err(CliError::user(format!("unknown action `{action}`; use {}", ACTIONS.join(", "))));
    }
    check(args, &action)?;
    match action.as_str() {
        "find" => {
            let time = |key| opt_str(args, key).map(|text| session_log::parse_time(&text)).transpose();
            let query = Query {
                words: opt_str(args, "query"),
                agent,
                project: opt_str(args, "project").map(|name| crate::project::project_dir(&name)).transpose()?,
                since: time("since")?,
                until: time("until")?,
                tool: opt_str(args, "tool"),
                limit: opt_u64(args, "limit").map(|value| value as usize),
                own,
            };
            Ok(session_log::find(&query)?.render())
        }
        _ => session_log::open(&req_str(args, "session").map_err(CliError::user)?, agent.as_deref(), false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_parameter_of_another_action_is_refused_with_the_right_call() {
        let refused = |args: Value| run(&args, None).unwrap_err().message;
        let message = refused(json!({ "action": "open", "session": "s1", "query": "x" }));
        assert!(message.starts_with("`query` belongs to find, not open. Use "), "{message}");
        let right: Value = serde_json::from_str(message.split("Use ").nth(1).unwrap()).unwrap();
        assert_eq!(right, json!({ "action": "find", "query": "x" }));

        let message = refused(json!({ "action": "find", "session": "s1" }));
        assert!(message.contains(r#"{"action":"open","session":"s1"}"#), "{message}");
        assert!(refused(json!({ "action": "open", "id": "s1" })).contains("unknown parameter `id`; open takes agent, session"));
        assert!(refused(json!({ "action": "list" })).contains("use find, open, usage"));
        // 没用到的参数填成空的不算。
        assert!(check(&json!({ "action": "find", "session": "", "query": null }), "find").is_ok());
    }
}
