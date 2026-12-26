//! `berth_list`：Agent 在 Berth 里找东西的入口。查找与排版都在宿主（`berth-core` 的
//! `control/find.rs`），这里只转发：宿主更新后，早就开着的 Agent 也立刻用上。

use berth_control_proto::{FindParams, FindResult};
use serde_json::{json, Value};

use super::{opt_str, terminal};

/// 宿主不在时能查的只有本机终端；写明其余没查，免得被当成不存在。
fn without_host(error: &str, terminals: Result<Vec<Value>, String>, find: &str) -> String {
    let mut out = format!("Berth could not be asked ({error}), so only terminals on this machine were searched.");
    let entries = match terminals {
        Ok(entries) => entries,
        Err(error) => return format!("{out}\nTerminals are unavailable too: {error}"),
    };
    let running: Vec<&Value> = entries.iter().filter(|entry| entry["status"] == "running").collect();
    for (entry, handle) in running.iter().zip(terminal::handles(&running)) {
        let title = entry["title"].as_str().unwrap_or_default();
        let line = format!("- terminal {handle} {title} {}", entry["cwd"].as_str().unwrap_or_default());
        let lower = line.to_lowercase();
        if find.split_whitespace().all(|word| lower.contains(&word.to_lowercase())) {
            out += &format!("\n{line}");
        }
    }
    out
}

/// 问宿主。
pub(super) async fn ask(params: FindParams) -> Result<FindResult, String> {
    super::blocking(move || crate::gui_client::find(None, &params).map_err(|error| error.message)).await
}

pub(super) async fn call(args: &Value) -> Result<String, String> {
    let include = args["include"].as_array().into_iter().flatten();
    let params = FindParams {
        find: opt_str(args, "find").unwrap_or_default(),
        include: include.filter_map(Value::as_str).map(str::to_owned).collect(),
        own_ref: std::env::var("BERTH_TARGET_REF").ok(),
    };
    let find = params.find.clone();
    match ask(params).await {
        Ok(found) => Ok(found.text),
        Err(error) => Ok(without_host(&error, terminal::local_entries().await, &find)),
    }
}

pub(super) fn definition() -> Value {
    json!({
        "name": "berth_list",
        // 有的客户端不把 `instructions` 交给模型（实测 pi-mcp-adapter），同一句指路在这里再给一次。
        // 不逐个列参数取值与来源：以后能找的变多，客户端缓存着的这份说明也还对。
        "description": format!(
            "Start here for anything in Berth. Without arguments: what the user is looking at now (\"this file\", \"this page\", \"what I selected\") with the path of a plain-text file to read, and how many terminals, devices and tabs there are. With `find`: locates a space, project, terminal, tab, device or todo by name or state, on this and the user's other devices, and says what to use next.{}",
            super::skills::pointer()
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "find": {
                    "type": "string",
                    "description": "Keywords separated by spaces; all must match a name, place, kind or state, e.g. `macmini claude` or `terminal working`."
                },
                "include": {
                    "type": "array",
                    "items": { "type": "string", "enum": ["all", "projects", "devices"] },
                    "description": "Without `find`: also list every tab and terminal, every space and project, or every device."
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_a_host_local_terminals_are_still_found_and_the_gap_is_said() {
        let terminals: Vec<Value> = serde_json::from_value(json!([
            { "project_name": "demo", "project_id": 1, "session": "s", "pane_id": 7, "title": "pnpm dev", "cwd": "/demo", "status": "running" },
            { "project_name": "demo", "project_id": 1, "session": "s", "pane_id": 8, "title": "dev old", "cwd": "/demo", "status": "exited" },
            { "session": "berth-terminal-x", "pane_id": 3, "title": "sh", "cwd": "/home", "status": "running" },
        ]))
        .unwrap();
        assert_eq!(
            without_host("not running", Ok(terminals), "DEV demo"),
            "Berth could not be asked (not running), so only terminals on this machine were searched.\n- terminal demo:7 pnpm dev /demo"
        );
        assert!(without_host("x", Err("down".into()), "").contains("unavailable too: down"));
    }
}
