//! `berth knowledge`：知识正文读写在 [`network`]（未入网是本机库，入网后是 Hub，ADR-003）；
//! 会话摘要经控制面请求 GUI 的项目会话浏览器生成（`knowledge.digest`）。

pub(crate) mod network;

use std::ffi::OsString;

use berth_control_proto::KnowledgeDigestParams;
use berth_project_core::tasks;

use crate::{gui_client, CliError};

/// 检索文本输出的上限。
const SEARCH_BUDGET: usize = 2048;

fn print_json(value: &impl serde::Serialize) -> Result<(), String> {
    println!(
        "{}",
        serde_json::to_string(value).map_err(|error| error.to_string())?
    );
    Ok(())
}

fn clip(text: &str, max: usize) -> String {
    let mut chars = text.chars();
    let head = chars.by_ref().take(max).collect::<String>();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// `berth knowledge digest`：`since` 之后的会话摘要，不给就读全部历史。
pub(crate) fn digest(
    gui: Option<&OsString>,
    since: Option<String>,
    json: bool,
) -> Result<(), CliError> {
    // 摘要范围是当前目录所在项目（含 worktree）。
    let cwd = std::env::current_dir().map_err(CliError::from_runtime)?;
    let root = tasks::resolve(&cwd)
        .map_err(|error| CliError::from_runtime(error.message))?
        .main;
    let result = gui_client::knowledge_digest(
        gui,
        &KnowledgeDigestParams {
            path: root.display().to_string(),
            since,
        },
    )
    .map_err(|error| CliError::from_gui(error, json))?;
    if json {
        let encoded = serde_json::to_string(&result).map_err(CliError::from_runtime)?;
        println!("{encoded}");
        return Ok(());
    }
    for session in &result.sessions {
        println!(
            "## {}:{}  ({}, {})\n",
            session.agent, session.id, session.started_at, session.cwd
        );
        if let Some(title) = &session.title {
            println!("标题：{title}\n");
        }
        for message in &session.messages {
            let role = if message.role == "user" { "U" } else { "A" };
            println!("{role}: {}", message.text);
        }
        println!();
    }
    println!(
        "---\nsessions: {}\nnext_since: {}",
        result.sessions.len(),
        result.next_since
    );
    if result.truncated {
        println!(
            "truncated: true（超出单次预算；处理完后用 --since {} 继续）",
            result.next_since
        );
    }
    for item in &result.skipped {
        println!("skipped: {item}");
    }
    Ok(())
}
