//! 个人待办：统一 Markdown + YAML frontmatter 模型，存储在本机库或 Hub（见 [`hub`]），
//! 不分项目，GUI、调度器与 Agent MCP 共用同一份数据。日期一律是本地日期 `YYYY-MM-DD`。

pub mod document;
#[cfg(feature = "mesh")]
pub mod hub;

pub use document::{
    append_execution_log, parse_todo_document, render_todo_document, schedule_matches_day,
    validate_date, validate_schedule, RunStatus, ScheduleKind, TodoDocument, TodoFrontmatter,
    TodoLastRun, TodoSchedule, TodoStatus,
};

pub const KINDS: [&str; 2] = ["打卡", "提醒"];

/// 本机今天的日期字符串 `YYYY-MM-DD`。
pub fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// 当前 UTC 时间的 ISO-8601 字符串（`YYYY-MM-DDTHH:MM:SSZ`）。
pub fn now_utc_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}
