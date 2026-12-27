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

/// 宿主不在，或太旧不认识 `path`。
fn not_read(path: &str, error: &str) -> String {
    format!("{path} was not read: {error}. Berth has to be running and up to date (restart it after an update); until then read the file with your own tools.")
}

/// Agent 给的路径按它的当前目录补全：宿主不知道它在哪个目录。
fn absolute(path: &str) -> Result<String, String> {
    let path = std::path::absolute(berth_tool_core::paths::expand_tilde(path)).map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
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
        path: opt_str(args, "path").map(|path| absolute(&path)).transpose()?,
    };
    if let Some(path) = params.path.clone() {
        return ask(params).await.map(|found| found.text).map_err(|error| not_read(&path, &error));
    }
    let find = params.find.clone();
    match ask(params).await {
        Ok(found) => Ok(found.text),
        Err(error) => Ok(without_host(&error, terminal::local_entries().await, &find)),
    }
}

pub(super) fn definition() -> Value {
    json!({
        "name": "berth_list",
        "inputSchema": {
            "type": "object",
            "properties": {
                "find": {
                    "type": "string",
                    "description": "Keywords that must all match, e.g. `macmini claude` or `terminal working`."
                },
                "path": {
                    "type": "string",
                    "description": "A PDF, Office file or drawing to read as text."
                },
                "include": {
                    "type": "array",
                    "items": { "type": "string", "enum": ["all", "projects", "devices"] },
                    "description": "Also list all tabs and terminals, all projects, or all devices."
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_completed_from_the_agents_directory() {
        let here = std::env::current_dir().unwrap();
        assert_eq!(absolute("docs/a.pdf").unwrap(), here.join("docs/a.pdf").to_string_lossy());
        let home = berth_tool_core::paths::expand_tilde("~");
        assert_eq!(absolute("~/a.pdf").unwrap(), home.join("a.pdf").to_string_lossy());
        assert_eq!(absolute("/p/a.pdf").unwrap(), "/p/a.pdf");
    }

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
