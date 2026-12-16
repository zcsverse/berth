//! 统一待办 Markdown + YAML frontmatter 解析与序列化契约。
//!
//! - 支持标准字段：`title`、`status`、`due`、`schedule`、`last_run`、`project`。
//! - 解析时保留所有未识别的 frontmatter 字段（`extra`），往返序列化不丢失任何信息。
//! - 纯 Markdown 正文零格式要求，允许空正文、自然语言、报错堆栈、代码块及 `---` 分隔线。
//! - `append_execution_log` 仅在正文末尾追加简洁执行记录，不覆盖或改写用户原始正文。
//! - 兼容历史旧待办文件（`type: 提醒|打卡`、`done`、`log` 等字段）无损读取。

use std::collections::BTreeMap;

use chrono::{Datelike, NaiveDate, Weekday};
use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value as YamlValue};

use crate::tasks::workspace_target::WorkspaceTarget;

const EXECUTION_LOG_HEADING: &str = "## Execution Log";

/// 待办状态：`open` 或 `done`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum TodoStatus {
    #[default]
    Open,
    Done,
}

impl TodoStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Done => "done",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Some(Self::Open),
            "done" => Some(Self::Done),
            _ => None,
        }
    }
}

/// 定时调度类型：`once` | `daily` | `weekly` | `cron`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleKind {
    Once,
    Daily,
    Weekly,
    Cron,
}

/// 定时自动执行配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoSchedule {
    pub kind: ScheduleKind,
    /// 单次执行时间（如 `"2026-12-16 09:00"`），或周期对应的时刻/表达式。
    pub at: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// 可选：用户在定时中选定的启动栏 Agent id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// 可选：用户在定时中选定的专家 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expert: Option<String>,
    /// 可选：用户在定时中选定的启动模式 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// 可选：优先使用的群组 ACP 专家成员 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    /// 可选：定时执行归属设备稳定 id（`NodeId`）；多设备同步时仅归属设备触发。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    /// 可选：定时执行归属设备展示名称（兜底显示）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
}

fn default_enabled() -> bool {
    true
}

/// 最近一次自动执行的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Running,
    Success,
    Failed,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Success => "success",
            Self::Failed => "failed",
        }
    }
}

/// 最近一次执行记录（由调度器或 Agent 回写）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoLastRun {
    pub at: String,
    pub status: RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// 本次实际执行的 Agent id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// 本次实际使用的专家 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expert: Option<String>,
    /// 本次执行对应的工作区终端 id（便于透明打开与查看）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_id: Option<String>,
    /// 本次实际执行的群组 ACP 成员 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    /// 本次执行对应的群组消息序号。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_seq: Option<u64>,
}

/// 统一待办 frontmatter 结构。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TodoFrontmatter {
    pub title: String,
    pub status: TodoStatus,
    pub due: Option<String>,
    pub schedule: Option<TodoSchedule>,
    pub last_run: Option<TodoLastRun>,
    pub project: Option<String>,
    /// 可选：跨设备逻辑运行目录目标（优先于历史 `project` 字符串）。
    pub target: Option<WorkspaceTarget>,
    /// 保留所有未识别及历史字段，确保往返不丢失。
    pub extra: BTreeMap<String, YamlValue>,
}

/// 完整待办 Markdown 文档（frontmatter + 纯 Markdown 正文）。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TodoDocument {
    pub frontmatter: TodoFrontmatter,
    pub body: String,
}

impl TodoDocument {
    /// 序列化为标准 Markdown + YAML frontmatter 文本。
    pub fn render(&self) -> String {
        render_todo_document(self)
    }

    /// 在正文末尾追加一条执行记录，不修改用户原始正文。
    pub fn append_log(&mut self, at: &str, status: Option<RunStatus>, summary: &str) {
        self.body = append_execution_log(&self.body, at, status, summary);
    }
}

/// 已知标准 frontmatter 字段名集合。
const KNOWN_KEYS: [&str; 7] = [
    "title", "status", "due", "schedule", "last_run", "project", "target",
];

/// 解析待办 Markdown 文本（兼容无 frontmatter、CRLF、历史字段与未知字段）。
pub fn parse_todo_document(raw: &str) -> TodoDocument {
    let normalized = raw.replace("\r\n", "\n");
    let Some((yaml_block, body)) = split_frontmatter(&normalized) else {
        return TodoDocument {
            frontmatter: TodoFrontmatter::default(),
            body: normalized,
        };
    };

    let Ok(YamlValue::Mapping(mapping)) = serde_yaml::from_str::<YamlValue>(yaml_block) else {
        // YAML 无法解析为对象时不崩溃，保留原文作为正文，避免丢数据。
        return TodoDocument {
            frontmatter: TodoFrontmatter::default(),
            body: normalized,
        };
    };

    let mut fm = TodoFrontmatter::default();
    let mut has_explicit_status = false;

    for (key, value) in mapping {
        let Some(key_str) = key.as_str() else {
            continue;
        };
        match key_str {
            "title" => {
                if let Some(s) = value.as_str() {
                    fm.title = s.to_owned();
                } else if !value.is_null() {
                    fm.title = yaml_scalar_to_string(&value);
                }
            }
            "status" => {
                if let Some(status) = value.as_str().and_then(TodoStatus::parse) {
                    fm.status = status;
                    has_explicit_status = true;
                } else {
                    // 无法识别的 status 值也保留在 extra 中不丢失。
                    fm.extra.insert(key_str.to_owned(), value);
                }
            }
            "due" => {
                if let Some(s) = value.as_str().filter(|s| !s.trim().is_empty()) {
                    fm.due = Some(s.trim().to_owned());
                } else if !value.is_null() {
                    let s = yaml_scalar_to_string(&value);
                    if !s.is_empty() {
                        fm.due = Some(s);
                    }
                }
            }
            "schedule" => {
                if !value.is_null() {
                    match serde_yaml::from_value::<TodoSchedule>(value.clone()) {
                        Ok(schedule) => fm.schedule = Some(schedule),
                        Err(_) => {
                            fm.extra.insert(key_str.to_owned(), value);
                        }
                    }
                }
            }
            "last_run" => {
                if !value.is_null() {
                    match serde_yaml::from_value::<TodoLastRun>(value.clone()) {
                        Ok(last_run) => fm.last_run = Some(last_run),
                        Err(_) => {
                            fm.extra.insert(key_str.to_owned(), value);
                        }
                    }
                }
            }
            "project" => {
                if let Some(s) = value.as_str().filter(|s| !s.trim().is_empty()) {
                    fm.project = Some(s.trim().to_owned());
                } else if !value.is_null() {
                    let s = yaml_scalar_to_string(&value);
                    if !s.is_empty() {
                        fm.project = Some(s);
                    }
                }
            }
            "target" => {
                if !value.is_null() {
                    match serde_yaml::from_value::<WorkspaceTarget>(value.clone()) {
                        Ok(target) => fm.target = Some(target),
                        Err(_) => {
                            fm.extra.insert(key_str.to_owned(), value);
                        }
                    }
                }
            }
            other => {
                fm.extra.insert(other.to_owned(), value);
            }
        }
    }

    // 历史兼容：旧待办无显式 `status` 字段，若 `done` 为非空字符串则视作已完成。
    if !has_explicit_status {
        if let Some(done_val) = fm.extra.get("done") {
            let is_done = done_val
                .as_str()
                .is_some_and(|s| !s.trim().is_empty());
            if is_done {
                fm.status = TodoStatus::Done;
            }
        }
    }

    TodoDocument {
        frontmatter: fm,
        body: body.to_owned(),
    }
}

/// 序列化为标准 Markdown + YAML frontmatter 文本，原样保留 `extra` 中的未识别字段。
pub fn render_todo_document(doc: &TodoDocument) -> String {
    let mut map = Mapping::new();
    let fm = &doc.frontmatter;

    map.insert(
        YamlValue::String("title".into()),
        YamlValue::String(fm.title.clone()),
    );
    map.insert(
        YamlValue::String("status".into()),
        YamlValue::String(fm.status.as_str().into()),
    );
    if let Some(due) = fm.due.as_deref().filter(|s| !s.trim().is_empty()) {
        map.insert(
            YamlValue::String("due".into()),
            YamlValue::String(due.to_owned()),
        );
    }
    if let Some(schedule) = &fm.schedule {
        if let Ok(val) = serde_yaml::to_value(schedule) {
            map.insert(YamlValue::String("schedule".into()), val);
        }
    }
    if let Some(last_run) = &fm.last_run {
        if let Ok(val) = serde_yaml::to_value(last_run) {
            map.insert(YamlValue::String("last_run".into()), val);
        }
    }
    if let Some(project) = fm.project.as_deref().filter(|s| !s.trim().is_empty()) {
        map.insert(
            YamlValue::String("project".into()),
            YamlValue::String(project.to_owned()),
        );
    }
    if let Some(target) = &fm.target {
        if let Ok(val) = serde_yaml::to_value(target) {
            map.insert(YamlValue::String("target".into()), val);
        }
    }

    // 保留所有未识别字段（跳过与已写入标准键同名的键）。
    for (k, v) in &fm.extra {
        if KNOWN_KEYS.contains(&k.as_str()) {
            continue;
        }
        map.insert(YamlValue::String(k.clone()), v.clone());
    }

    let yaml = serde_yaml::to_string(&YamlValue::Mapping(map)).unwrap_or_default();
    let yaml_trimmed = yaml.trim_end_matches('\n');
    let mut out = String::with_capacity(yaml_trimmed.len() + doc.body.len() + 16);
    out.push_str("---\n");
    out.push_str(yaml_trimmed);
    out.push_str("\n---\n");
    if !doc.body.is_empty() {
        out.push('\n');
        out.push_str(&doc.body);
    }
    out
}

/// 在正文末尾追加简洁的执行记录或多行纯净 Markdown 回复，绝不覆盖或改写用户原始正文。
pub fn append_execution_log(
    body: &str,
    at: &str,
    status: Option<RunStatus>,
    summary: &str,
) -> String {
    let normalized_summary = summary.replace("\r\n", "\n");
    let trimmed = normalized_summary.trim();
    let is_multiline = trimmed.contains('\n');

    let entry = if is_multiline {
        let heading = match status {
            Some(st) => format!("### [{at}] {}", st.as_str()),
            None => format!("### [{at}]"),
        };
        format!("{heading}\n\n{trimmed}")
    } else {
        match status {
            Some(st) => format!("- [{at}] {}: {trimmed}", st.as_str()),
            None => format!("- [{at}] {trimmed}"),
        }
    };

    if body.is_empty() {
        return format!("{EXECUTION_LOG_HEADING}\n{entry}");
    }

    let normalized = body.replace("\r\n", "\n");
    if ends_with_execution_log_section(&normalized) {
        let mut out = normalized;
        if is_multiline {
            if out.ends_with("\n\n") {
                // 已有空行分隔
            } else if out.ends_with('\n') {
                out.push('\n');
            } else {
                out.push_str("\n\n");
            }
        } else if !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&entry);
        return out;
    }

    let mut out = normalized;
    if out.ends_with("\n\n") {
        // 已有空行分隔，直接追加标题。
    } else if out.ends_with('\n') {
        out.push('\n');
    } else {
        out.push_str("\n\n");
    }
    out.push_str(EXECUTION_LOG_HEADING);
    out.push('\n');
    out.push_str(&entry);
    out
}

/// 判断正文末尾是否已经处于 `## Execution Log` 区块（后续未再出现其他 `## ` 级标题）。
fn ends_with_execution_log_section(body: &str) -> bool {
    let lines: Vec<&str> = body.lines().collect();
    let Some(pos) = lines
        .iter()
        .rposition(|line| line.trim() == EXECUTION_LOG_HEADING)
    else {
        return false;
    };
    lines[pos + 1..].iter().all(|line| {
        let t = line.trim();
        !t.starts_with("## ") || t == EXECUTION_LOG_HEADING
    })
}

/// 拆分开头 YAML frontmatter 与正文。正文开头若紧跟单个空行（由 `render` 插入），去掉该分隔空行以保证往返一致。
fn split_frontmatter(text: &str) -> Option<(&str, &str)> {
    let rest = text.strip_prefix("---\n")?;
    let mut offset = 0usize;
    for line in rest.split_inclusive('\n') {
        let stripped = line.trim_end_matches('\n');
        if stripped.trim_end() == "---" {
            let yaml = &rest[..offset];
            let after = &rest[offset + line.len()..];
            let body = after.strip_prefix('\n').unwrap_or(after);
            return Some((yaml, body));
        }
        offset += line.len();
    }
    // 文件以 `---` 结尾且没有尾随换行
    if rest[offset..].trim_end() == "---" {
        return Some((&rest[..offset], ""));
    }
    None
}

fn yaml_scalar_to_string(value: &YamlValue) -> String {
    match value {
        YamlValue::String(s) => s.clone(),
        YamlValue::Number(n) => n.to_string(),
        YamlValue::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

/// 校验 `YYYY-MM-DD` 日期格式。
pub fn validate_date(value: &str) -> Result<NaiveDate, String> {
    NaiveDate::parse_from_str(value.trim(), "%Y-%m-%d")
        .map_err(|_| format!("Not a YYYY-MM-DD date: {value}"))
}

/// 校验 `TodoSchedule` 合法性。
pub fn validate_schedule(schedule: &TodoSchedule) -> Result<(), String> {
    let at = schedule.at.trim();
    if at.is_empty() {
        return Err("schedule.at must not be empty".into());
    }
    match schedule.kind {
        ScheduleKind::Once => {
            // 至少能提取前 10 位 YYYY-MM-DD
            if at.len() < 10 {
                return Err(format!("Invalid once schedule time: {at}"));
            }
            validate_date(&at[..10])?;
        }
        ScheduleKind::Daily | ScheduleKind::Weekly => {}
        ScheduleKind::Cron => {
            let parts: Vec<&str> = at.split_whitespace().collect();
            if parts.len() != 5 {
                return Err(format!("Cron expression must have 5 fields: {at}"));
            }
        }
    }
    Ok(())
}

/// 判断已启用的定时任务是否应在 `day` 当天触发（用于「今天」视角过滤）。
pub fn schedule_matches_day(schedule: &TodoSchedule, day: NaiveDate) -> bool {
    if !schedule.enabled {
        return false;
    }
    let at = schedule.at.trim();
    match schedule.kind {
        ScheduleKind::Once => {
            if at.len() >= 10 {
                if let Ok(target) = NaiveDate::parse_from_str(&at[..10], "%Y-%m-%d") {
                    return target <= day;
                }
            }
            false
        }
        ScheduleKind::Daily => true,
        ScheduleKind::Weekly => weekly_matches_day(at, day.weekday()),
        ScheduleKind::Cron => cron_matches_day(at, day),
    }
}

fn weekly_matches_day(at: &str, weekday: Weekday) -> bool {
    let lower = at.to_ascii_lowercase();
    let token = lower.split_whitespace().next().unwrap_or("");
    let parsed = match token {
        "mon" | "monday" | "1" | "周一" => Some(Weekday::Mon),
        "tue" | "tues" | "tuesday" | "2" | "周二" => Some(Weekday::Tue),
        "wed" | "wednesday" | "3" | "周三" => Some(Weekday::Wed),
        "thu" | "thur" | "thursday" | "4" | "周四" => Some(Weekday::Thu),
        "fri" | "friday" | "5" | "周五" => Some(Weekday::Fri),
        "sat" | "saturday" | "6" | "周六" => Some(Weekday::Sat),
        "sun" | "sunday" | "0" | "7" | "周日" => Some(Weekday::Sun),
        _ => None,
    };
    parsed.is_none_or(|target| target == weekday)
}

fn cron_matches_day(expr: &str, day: NaiveDate) -> bool {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return true;
    }
    let dom_ok = cron_field_matches(parts[2], day.day(), 1, 31);
    let month_ok = cron_field_matches(parts[3], day.month(), 1, 12);
    let dow_num = day.weekday().num_days_from_sunday(); // 0=Sun..6=Sat
    let dow_ok = cron_field_matches_dow(parts[4], dow_num);
    dom_ok && month_ok && dow_ok
}

fn cron_field_matches_dow(field: &str, dow_sun0: u32) -> bool {
    if field == "*" {
        return true;
    }
    // Cron 中 0 和 7 都表示周日
    if dow_sun0 == 0 {
        cron_field_matches(field, 0, 0, 7) || cron_field_matches(field, 7, 0, 7)
    } else {
        cron_field_matches(field, dow_sun0, 0, 7)
    }
}

fn cron_field_matches(field: &str, value: u32, min: u32, max: u32) -> bool {
    if field == "*" {
        return true;
    }
    for part in field.split(',') {
        let (range_part, step) = match part.split_once('/') {
            Some((r, s)) => {
                let Ok(step) = s.parse::<u32>() else {
                    continue;
                };
                if step == 0 {
                    continue;
                }
                (r, step)
            }
            None => (part, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let (Ok(a), Ok(b)) = (a.parse::<u32>(), b.parse::<u32>()) else {
                continue;
            };
            (a, b)
        } else {
            let Ok(single) = range_part.parse::<u32>() else {
                continue;
            };
            (single, single)
        };
        if value >= start && value <= end && (value - start).is_multiple_of(step) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_preserves_standard_and_unknown_fields() {
        let raw = r#"---
title: 修复侧栏切换卡顿
status: open
due: 2026-12-16
schedule:
  kind: once
  at: "2026-12-16 09:00"
  enabled: true
  agent_id: claude_code
  expert: berth-dev
  mode: bypass
  member: reviewer
  device_id: node-mac-1
  device_name: MacBook Pro
last_run:
  at: "2026-12-16T09:00:05Z"
  status: success
  summary: "已定位并提交修复"
  agent_id: claude_code
  expert: berth-dev
  terminal_id: term-123
  member: reviewer
  group_seq: 42
project: /home/demo/Project/berth-dev
target:
  kind: project
  name: berth-dev
  gitRemote: https://github.com/org/berth-dev.git
custom_priority: P0
tags:
  - ui
  - perf
---

点击左侧栏切 Tab 时偶发卡顿 1 秒。
---
```rust
fn main() {}
```"#;

        let parsed = parse_todo_document(raw);
        assert_eq!(parsed.frontmatter.title, "修复侧栏切换卡顿");
        assert_eq!(parsed.frontmatter.status, TodoStatus::Open);
        assert_eq!(parsed.frontmatter.due.as_deref(), Some("2026-12-16"));
        assert_eq!(
            parsed.frontmatter.schedule,
            Some(TodoSchedule {
                kind: ScheduleKind::Once,
                at: "2026-12-16 09:00".into(),
                enabled: true,
                agent_id: Some("claude_code".into()),
                expert: Some("berth-dev".into()),
                mode: Some("bypass".into()),
                member: Some("reviewer".into()),
                device_id: Some("node-mac-1".into()),
                device_name: Some("MacBook Pro".into()),
            })
        );
        assert_eq!(
            parsed.frontmatter.last_run,
            Some(TodoLastRun {
                at: "2026-12-16T09:00:05Z".into(),
                status: RunStatus::Success,
                summary: Some("已定位并提交修复".into()),
                agent_id: Some("claude_code".into()),
                expert: Some("berth-dev".into()),
                terminal_id: Some("term-123".into()),
                member: Some("reviewer".into()),
                group_seq: Some(42),
            })
        );
        assert_eq!(
            parsed.frontmatter.project.as_deref(),
            Some("/home/demo/Project/berth-dev")
        );
        assert_eq!(
            parsed.frontmatter.target,
            Some(WorkspaceTarget::Project {
                name: "berth-dev".into(),
                git_remote: Some("https://github.com/org/berth-dev.git".into()),
            })
        );
        assert_eq!(
            parsed.frontmatter.extra.get("custom_priority"),
            Some(&YamlValue::String("P0".into()))
        );
        assert!(parsed.frontmatter.extra.contains_key("tags"));
        assert!(parsed.body.contains("偶发卡顿 1 秒"));
        assert!(parsed.body.contains("\n---\n"));

        // 往返序列化后再次解析必须完全一致
        let rendered = parsed.render();
        let reparsed = parse_todo_document(&rendered);
        assert_eq!(reparsed, parsed);
    }

    #[test]
    fn legacy_todo_file_reads_losslessly() {
        let legacy = "---\ntitle: 旧提醒\ntype: 提醒\ndue: 2026-12-10\ndone: 2026-12-11\nlog:\n  - 2026-12-11\n---\n旧正文内容";
        let doc = parse_todo_document(legacy);
        assert_eq!(doc.frontmatter.title, "旧提醒");
        assert_eq!(doc.frontmatter.status, TodoStatus::Done);
        assert_eq!(doc.frontmatter.due.as_deref(), Some("2026-12-10"));
        assert_eq!(
            doc.frontmatter.extra.get("type"),
            Some(&YamlValue::String("提醒".into()))
        );
        assert!(doc.frontmatter.extra.contains_key("log"));
        assert_eq!(doc.body, "旧正文内容");

        let rendered = doc.render();
        let reparsed = parse_todo_document(&rendered);
        assert_eq!(reparsed.frontmatter.extra.get("type"), doc.frontmatter.extra.get("type"));
        assert_eq!(reparsed.body, "旧正文内容");
    }

    #[test]
    fn plain_markdown_without_frontmatter_does_not_fail() {
        let raw = "随便记一段报错\nError: ECONNREFUSED\n";
        let doc = parse_todo_document(raw);
        assert_eq!(doc.frontmatter.title, "");
        assert_eq!(doc.frontmatter.status, TodoStatus::Open);
        assert_eq!(doc.body, raw);
    }

    #[test]
    fn append_log_preserves_original_body_verbatim() {
        let original = "用户原始正文\n\n```bash\ncargo test\n```";
        let mut doc = TodoDocument {
            frontmatter: TodoFrontmatter {
                title: "测试".into(),
                ..Default::default()
            },
            body: original.into(),
        };
        doc.append_log("2026-12-16T09:00:05Z", Some(RunStatus::Success), "第一次完成");
        assert!(doc.body.starts_with(original));
        assert!(doc.body.contains("## Execution Log\n- [2026-12-16T09:00:05Z] success: 第一次完成"));

        // 二次追加应归拢到同一个 Execution Log 小节
        doc.append_log("2026-12-17T09:00:05Z", Some(RunStatus::Failed), "第二次超时");
        assert_eq!(doc.body.matches("## Execution Log").count(), 1);
        assert!(doc.body.starts_with(original));
        assert!(doc.body.ends_with("- [2026-12-17T09:00:05Z] failed: 第二次超时"));
    }

    #[test]
    fn append_log_preserves_multiline_markdown_reply() {
        let original = "请整理今日 3 个英语词汇";
        let reply = "1. **resilient** — 有韧性的\n2. **pragmatic** — 务实的\n\n```txt\nStay pragmatic.\n```";
        let updated = append_execution_log(original, "2026-12-16T09:00:05Z", Some(RunStatus::Success), reply);
        assert!(updated.starts_with(original));
        assert!(updated.contains("## Execution Log\n### [2026-12-16T09:00:05Z] success\n\n1. **resilient** — 有韧性的\n2. **pragmatic** — 务实的"));
        assert!(updated.contains("```txt\nStay pragmatic.\n```"));

        // 再次追加多行回复仍归拢到同一个 Execution Log 小节
        let second = append_execution_log(&updated, "2026-12-17T09:00:05Z", Some(RunStatus::Success), "第一行\n第二行");
        assert_eq!(second.matches("## Execution Log").count(), 1);
        assert!(second.contains("### [2026-12-17T09:00:05Z] success\n\n第一行\n第二行"));
    }

    #[test]
    fn schedule_day_matching_works_for_all_kinds() {
        let wed = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap(); // 2026-12-16 is Wednesday

        let once_today = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-16 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(schedule_matches_day(&once_today, wed));

        let once_future = TodoSchedule {
            kind: ScheduleKind::Once,
            at: "2026-12-17 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(!schedule_matches_day(&once_future, wed));

        let once_disabled = TodoSchedule {
            enabled: false,
            ..once_today.clone()
        };
        assert!(!schedule_matches_day(&once_disabled, wed));

        let weekly_wed = TodoSchedule {
            kind: ScheduleKind::Weekly,
            at: "wed 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(schedule_matches_day(&weekly_wed, wed));

        let weekly_fri = TodoSchedule {
            kind: ScheduleKind::Weekly,
            at: "fri 09:00".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(!schedule_matches_day(&weekly_fri, wed));

        let cron_wed = TodoSchedule {
            kind: ScheduleKind::Cron,
            at: "0 9 * * 3".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(schedule_matches_day(&cron_wed, wed));

        let cron_mon = TodoSchedule {
            kind: ScheduleKind::Cron,
            at: "0 9 * * 1".into(),
            enabled: true,
            agent_id: None,
            expert: None,
            mode: None,
            member: None,
            device_id: None,
            device_name: None,
        };
        assert!(!schedule_matches_day(&cron_mon, wed));
    }
}
