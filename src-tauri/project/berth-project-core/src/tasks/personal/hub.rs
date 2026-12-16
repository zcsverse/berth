//! 个人待办只存知识库（未入网是本机库，入网后是 Hub）。列表取自动同步的正文缓存，写入走版本检查。
//!
//! 统一支持：
//! - `list`（支持 `view: today | scheduled | all`、`status`、`project` 过滤）
//! - `get` / `read`（按 `id` 读取完整待办元数据、正文与渲染后的 Markdown 文档）
//! - `add` / `create`（创建新待办，支持标准字段或完整 `document`）
//! - `update`（部分更新 `title`/`status`/`due`/`schedule`/`last_run`/`project`/`markdown`/`append_log`，保留未知字段）
//! - `toggle` / `edit` / `remove` / `delete`（兼容既有调用方）

use std::collections::BTreeMap;

use berth_mesh::{
    protocol::{SyncItem, SyncKind},
    HubSyncEngine, HubSyncWriteResult,
};
use chrono::{NaiveDate, Utc};
use serde_json::{json, Map, Value};

use super::document::{
    append_execution_log, parse_todo_document, render_todo_document, schedule_matches_day,
    validate_date, validate_schedule, RunStatus, TodoDocument, TodoFrontmatter, TodoLastRun,
    TodoSchedule, TodoStatus,
};
use super::{today, KINDS};
use crate::tasks::workspace_target::WorkspaceTarget;
use crate::tasks::{TaskError, TaskResult};

const DAILY: &str = "打卡";
const REMINDER: &str = "提醒";
const CONFLICT: &str = "Todo changed remotely. Reload before saving.";

/// 列表视角：`today` | `scheduled` | `all`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ListView {
    Today,
    Scheduled,
    All,
}

impl ListView {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("all") => Ok(Self::All),
            Some("today") => Ok(Self::Today),
            Some("scheduled") => Ok(Self::Scheduled),
            Some(other) => Err(format!(
                "Invalid view `{other}`: expected one of today, scheduled, all"
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Today => "today",
            Self::Scheduled => "scheduled",
            Self::All => "all",
        }
    }
}

/// 从 `SyncItem.meta` 推断统一状态，兼容无 `status` 字段的历史待办。
pub fn item_status(meta: &Value) -> TodoStatus {
    if let Some(status) = meta.get("status").and_then(Value::as_str).and_then(TodoStatus::parse) {
        return status;
    }
    if meta.get("kind").and_then(Value::as_str) == Some(DAILY) {
        return TodoStatus::Open;
    }
    if meta
        .get("done")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        TodoStatus::Done
    } else {
        TodoStatus::Open
    }
}

/// 从 `SyncItem.meta` 解析可选 `TodoSchedule`。
pub fn item_schedule(meta: &Value) -> Option<TodoSchedule> {
    meta.get("schedule")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<TodoSchedule>(v.clone()).ok())
}

/// 从 `SyncItem.meta` 解析可选 `TodoLastRun`。
pub fn item_last_run(meta: &Value) -> Option<TodoLastRun> {
    meta.get("last_run")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<TodoLastRun>(v.clone()).ok())
}

/// 从 `SyncItem.meta` 解析可选逻辑运行目录 `WorkspaceTarget`。
pub fn item_target(meta: &Value) -> Option<WorkspaceTarget> {
    meta.get("target")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<WorkspaceTarget>(v.clone()).ok())
}

/// 将 `SyncItem` 转换为标准 `TodoDocument`（保留未识别元数据字段到 `extra`）。
pub fn sync_item_to_document(item: &SyncItem) -> TodoDocument {
    let mut extra = BTreeMap::new();
    if let Some(obj) = item.meta.as_object() {
        for (k, v) in obj {
            if matches!(
                k.as_str(),
                "v" | "title" | "status" | "due" | "schedule" | "last_run" | "project" | "target"
            ) {
                continue;
            }
            if v.is_null() {
                continue;
            }
            if let Ok(yaml_val) = serde_yaml::to_value(v) {
                extra.insert(k.clone(), yaml_val);
            }
        }
    }
    TodoDocument {
        frontmatter: TodoFrontmatter {
            title: item
                .meta
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            status: item_status(&item.meta),
            due: text_of(&item.meta, "due"),
            schedule: item_schedule(&item.meta),
            last_run: item_last_run(&item.meta),
            project: text_of(&item.meta, "project"),
            target: item_target(&item.meta),
            extra,
        },
        body: item
            .body
            .get("markdown")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
    }
}

fn view(item: &SyncItem, date: NaiveDate, include_document: bool) -> Value {
    let log = days(&item.body);
    let status = item_status(&item.meta);
    let kind = item
        .meta
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or(REMINDER);
    let due = text_of(&item.meta, "due");
    let project = text_of(&item.meta, "project");
    let target = item.meta.get("target").cloned().unwrap_or(Value::Null);
    let schedule = item.meta.get("schedule").cloned().unwrap_or(Value::Null);
    let last_run = item.meta.get("last_run").cloned().unwrap_or(Value::Null);
    let done = match status {
        TodoStatus::Done => item
            .meta
            .get("done")
            .and_then(Value::as_str)
            .map(|s| Value::String(s.to_owned()))
            .unwrap_or_else(|| Value::String(date.format("%Y-%m-%d").to_string())),
        TodoStatus::Open => Value::Null,
    };
    let mut out = json!({
        "id": item.id,
        "revision": item.revision,
        "path": "",
        "title": item.meta["title"],
        "status": status.as_str(),
        "due": due,
        "schedule": schedule,
        "last_run": last_run,
        "project": project,
        "target": target,
        "markdown": item.body["markdown"].as_str().unwrap_or_default(),
        // 向后兼容旧版前端与既有集成测试字段
        "kind": kind,
        "done": done,
        "log": log,
        "streak": streak(&log, date),
    });
    if include_document {
        let doc = sync_item_to_document(item);
        out["document"] = Value::String(render_todo_document(&doc));
    }
    out
}

fn days(body: &Value) -> Vec<String> {
    body["log"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| d.as_str().map(str::to_owned))
        .collect()
}

fn checked(item: &SyncItem, date: &str) -> bool {
    if item.meta["kind"] == DAILY {
        days(&item.body).iter().any(|d| d == date)
    } else {
        item_status(&item.meta) == TodoStatus::Done
    }
}

/// 只改目标日，不合并整个日期集合，以免旧副本复活已取消的打卡。
fn set_checked(item: &mut SyncItem, date: &str, desired: bool) {
    if checked(item, date) == desired {
        return;
    }
    if item.meta["kind"] == DAILY {
        let mut log = days(&item.body);
        if desired {
            log.push(date.to_owned());
            log.sort();
        } else {
            log.retain(|d| d != date);
        }
        item.body["log"] = json!(log);
    } else {
        item.meta["done"] = if desired { json!(date) } else { Value::Null };
        item.meta["status"] = json!(if desired { "done" } else { "open" });
    }
}

/// 判断条目是否匹配指定列表视角。
fn matches_view(item: &SyncItem, view_mode: ListView, date: NaiveDate) -> bool {
    let status = item_status(&item.meta);
    let due_date = text_of(&item.meta, "due").and_then(|d| NaiveDate::parse_from_str(&d, "%Y-%m-%d").ok());
    let schedule = item_schedule(&item.meta);
    let has_enabled_schedule = schedule.as_ref().is_some_and(|s| s.enabled);

    match view_mode {
        ListView::Today => {
            if status != TodoStatus::Open {
                return false;
            }
            let due_hit = due_date.is_some_and(|d| d <= date);
            let sched_hit = schedule
                .as_ref()
                .is_some_and(|s| schedule_matches_day(s, date));
            due_hit || sched_hit
        }
        ListView::Scheduled => {
            if status != TodoStatus::Open {
                return false;
            }
            due_date.is_some() || has_enabled_schedule
        }
        ListView::All => true,
    }
}

/// GUI、调度器与 MCP 共用同一套校验、读写和冲突处理。
pub async fn run(engine: &HubSyncEngine, action: &str, params: &Value) -> Result<Value, String> {
    let current = text_of(params, "today").unwrap_or_else(today);
    let date = day(&current).map_err(|e| e.message)?;
    let status = engine.status();
    if (!status.configured && !status.local) || status.unauthorized {
        return Err("Hub unavailable".into());
    }

    if action == "list" {
        let view_mode = ListView::parse(params.get("view").and_then(Value::as_str))?;
        let status_filter = match params
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all")
        {
            None => None,
            Some(raw) => Some(
                TodoStatus::parse(raw)
                    .ok_or_else(|| format!("Invalid status filter `{raw}`: expected open, done, all"))?,
            ),
        };
        let project_filter = text_of(params, "project");

        let mut items = engine.cached_items(SyncKind::Todo);
        items.retain(|i| !i.deleted && i.meta["title"].is_string());
        items.retain(|i| matches_view(i, view_mode, date));
        if let Some(expected_status) = status_filter {
            items.retain(|i| item_status(&i.meta) == expected_status);
        }
        if let Some(ref project) = project_filter {
            items.retain(|i| text_of(&i.meta, "project").as_deref() == Some(project.as_str()));
        }

        items.sort_by_key(|i| {
            let is_done = item_status(&i.meta) == TodoStatus::Done;
            let due = text_of(&i.meta, "due");
            let has_schedule = item_schedule(&i.meta).is_some_and(|s| s.enabled);
            match view_mode {
                ListView::Today | ListView::Scheduled => (
                    false,
                    due.is_none(),
                    due.unwrap_or_default(),
                    !has_schedule,
                    i.id.clone(),
                ),
                ListView::All => (
                    is_done,
                    due.is_none(),
                    due.unwrap_or_default(),
                    !has_schedule,
                    i.id.clone(),
                ),
            }
        });

        let rows: Vec<_> = items.iter().map(|i| view(i, date, false)).collect();
        return Ok(json!({
            "today": current,
            "view": view_mode.as_str(),
            "dir": "",
            "readonly": status.readonly,
            "generation": status.session_generation,
            "items": rows
        }));
    }

    if matches!(action, "get" | "read") {
        let id = params["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing todo id")?;
        let item = engine
            .get_item(SyncKind::Todo, id)
            .await
            .map_err(|e| e.to_string())?
            .item
            .filter(|i| !i.deleted)
            .ok_or("Todo not found")?;
        if !item.body.is_object() || !item.meta.is_object() {
            return Err("Invalid todo".into());
        }
        return Ok(view(&item, date, true));
    }

    if params["generation"]
        .as_u64()
        .is_some_and(|g| g != status.session_generation)
    {
        return Err("Hub changed".into());
    }
    if status.readonly {
        return Err("Hub is read-only".into());
    }

    if matches!(action, "add" | "create") {
        return handle_add(engine, params, &current, date).await;
    }

    let id = params["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("Missing todo id")?;
    let target = text_of(params, "day").unwrap_or_else(|| current.clone());
    day(&target).map_err(|e| e.message)?;
    let mut desired = params["checked"].as_bool();
    let revision = params["revision"].as_u64();

    for _ in 0..3 {
        let mut item = engine
            .get_item(SyncKind::Todo, id)
            .await
            .map_err(|e| e.to_string())?
            .item
            .filter(|i| !i.deleted)
            .ok_or("Todo not found")?;
        if !item.body.is_object() || !item.meta.is_object() {
            return Err("Invalid todo".into());
        }
        if engine.generation() != status.session_generation {
            return Err("Hub changed".into());
        }
        if matches!(action, "remove" | "delete") {
            let result = engine
                .delete_item(SyncKind::Todo, id, revision.unwrap_or(item.revision))
                .await
                .map_err(|e| e.to_string())?;
            return match result {
                HubSyncWriteResult::Applied { .. } => Ok(json!({"removed": id})),
                HubSyncWriteResult::Conflict { .. } => Err(CONFLICT.into()),
            };
        }
        match action {
            "toggle" => {
                let value = *desired.get_or_insert_with(|| !checked(&item, &target));
                set_checked(&mut item, &target, value);
            }
            "edit" => {
                if revision != Some(item.revision) {
                    return Err(CONFLICT.into());
                }
                item.body["markdown"] =
                    json!(params["markdown"].as_str().ok_or("Missing markdown")?);
            }
            "update" => {
                if let Some(expected_rev) = revision {
                    if expected_rev != item.revision {
                        return Err(CONFLICT.into());
                    }
                }
                apply_update(&mut item, params, &current)?;
            }
            _ => return Err(format!("Unsupported personal operation: {action}")),
        }
        match engine
            .put_item(
                SyncKind::Todo,
                id,
                item.revision,
                item.meta.clone(),
                item.body.clone(),
            )
            .await
            .map_err(|e| e.to_string())?
        {
            HubSyncWriteResult::Applied { header } => {
                item.revision = header.revision;
                return Ok(view(&item, date, action == "update"));
            }
            HubSyncWriteResult::Conflict { .. }
                if action == "toggle" || (action == "update" && revision.is_none()) =>
            {
                continue;
            }
            HubSyncWriteResult::Conflict { .. } => return Err(CONFLICT.into()),
        }
    }
    Err(CONFLICT.into())
}

async fn handle_add(
    engine: &HubSyncEngine,
    params: &Value,
    current: &str,
    date: NaiveDate,
) -> Result<Value, String> {
    // 若传入完整 Markdown + frontmatter 文档，先解析作为基础值，再叠加显式参数。
    let parsed_doc = params
        .get("document")
        .and_then(Value::as_str)
        .map(parse_todo_document);

    let raw_title = params
        .get("title")
        .and_then(Value::as_str)
        .or_else(|| parsed_doc.as_ref().map(|d| d.frontmatter.title.as_str()))
        .unwrap_or_default();
    let raw_kind = params
        .get("kind")
        .and_then(Value::as_str)
        .or_else(|| params.get("repeat").and_then(Value::as_str))
        .unwrap_or(REMINDER);
    let raw_due = params
        .get("due")
        .and_then(Value::as_str)
        .or_else(|| parsed_doc.as_ref().and_then(|d| d.frontmatter.due.as_deref()));

    let (title, kind, due, _) = validate(raw_title, raw_kind, raw_due, current).map_err(|e| e.message)?;

    let todo_status = match params.get("status").and_then(Value::as_str) {
        Some(raw) => TodoStatus::parse(raw)
            .ok_or_else(|| format!("Invalid status `{raw}`: expected open or done"))?,
        None => parsed_doc
            .as_ref()
            .map(|d| d.frontmatter.status)
            .unwrap_or(TodoStatus::Open),
    };

    let schedule = match params.get("schedule") {
        Some(v) if !v.is_null() => {
            let sched: TodoSchedule =
                serde_json::from_value(v.clone()).map_err(|e| format!("Invalid schedule: {e}"))?;
            validate_schedule(&sched)?;
            Some(sched)
        }
        _ => {
            if let Some(sched) = parsed_doc.as_ref().and_then(|d| d.frontmatter.schedule.clone()) {
                validate_schedule(&sched)?;
                Some(sched)
            } else {
                None
            }
        }
    };

    let last_run = match params.get("last_run") {
        Some(v) if !v.is_null() => {
            let lr: TodoLastRun =
                serde_json::from_value(v.clone()).map_err(|e| format!("Invalid last_run: {e}"))?;
            Some(lr)
        }
        _ => parsed_doc.as_ref().and_then(|d| d.frontmatter.last_run.clone()),
    };

    let project = text_of(params, "project")
        .or_else(|| parsed_doc.as_ref().and_then(|d| d.frontmatter.project.clone()));

    let target = match params.get("target") {
        Some(v) if !v.is_null() => {
            let t: WorkspaceTarget =
                serde_json::from_value(v.clone()).map_err(|e| format!("Invalid target: {e}"))?;
            Some(t)
        }
        _ => parsed_doc.as_ref().and_then(|d| d.frontmatter.target.clone()),
    };

    let markdown = params
        .get("markdown")
        .and_then(Value::as_str)
        .or_else(|| parsed_doc.as_ref().map(|d| d.body.as_str()))
        .unwrap_or_default();

    let mut meta_map = Map::new();
    meta_map.insert("v".into(), json!(1));
    meta_map.insert("title".into(), json!(title));
    meta_map.insert("status".into(), json!(todo_status.as_str()));
    meta_map.insert("kind".into(), json!(kind));
    meta_map.insert("due".into(), due.map(|d| json!(d)).unwrap_or(Value::Null));
    meta_map.insert(
        "done".into(),
        if todo_status == TodoStatus::Done {
            json!(current)
        } else {
            Value::Null
        },
    );
    if let Some(sched) = &schedule {
        meta_map.insert("schedule".into(), serde_json::to_value(sched).unwrap_or(Value::Null));
    }
    if let Some(lr) = &last_run {
        meta_map.insert("last_run".into(), serde_json::to_value(lr).unwrap_or(Value::Null));
    }
    if let Some(proj) = &project {
        meta_map.insert("project".into(), json!(proj));
    }
    if let Some(tgt) = &target {
        meta_map.insert("target".into(), serde_json::to_value(tgt).unwrap_or(Value::Null));
    }
    // 保留通过 `document` 传入的未知字段
    if let Some(doc) = &parsed_doc {
        for (k, v) in &doc.frontmatter.extra {
            if !meta_map.contains_key(k) {
                if let Ok(json_v) = serde_json::to_value(v) {
                    meta_map.insert(k.clone(), json_v);
                }
            }
        }
    }

    let id = uuid::Uuid::new_v4().to_string();
    let meta = Value::Object(meta_map);
    let body = json!({"markdown": markdown, "log": []});

    match engine
        .put_item(SyncKind::Todo, &id, 0, meta.clone(), body.clone())
        .await
        .map_err(|e| e.to_string())?
    {
        HubSyncWriteResult::Applied { header } => {
            let created = SyncItem {
                kind: SyncKind::Todo,
                id,
                revision: header.revision,
                seq: header.seq,
                meta,
                body,
                updated_at: header.updated_at,
                updated_by: header.updated_by,
                deleted: false,
            };
            Ok(view(&created, date, false))
        }
        HubSyncWriteResult::Conflict { .. } => Err(CONFLICT.into()),
    }
}

/// 将 `update` 参数局部合并到 `SyncItem`，保留未修改字段与未知字段。
fn apply_update(item: &mut SyncItem, params: &Value, current: &str) -> Result<(), String> {
    let meta = item
        .meta
        .as_object_mut()
        .ok_or_else(|| "Invalid todo meta".to_owned())?;
    let body = item
        .body
        .as_object_mut()
        .ok_or_else(|| "Invalid todo body".to_owned())?;

    // 如果传了完整 `document`，先应用文档内容（保留未识别字段）。
    if let Some(raw_doc) = params.get("document").and_then(Value::as_str) {
        let doc = parse_todo_document(raw_doc);
        let trimmed_title = doc.frontmatter.title.trim();
        if !trimmed_title.is_empty() {
            if trimmed_title.chars().count() > 200 {
                return Err("Title must contain 1 to 200 characters".into());
            }
            meta.insert("title".into(), json!(trimmed_title));
        }
        meta.insert("status".into(), json!(doc.frontmatter.status.as_str()));
        meta.insert(
            "done".into(),
            if doc.frontmatter.status == TodoStatus::Done {
                json!(current)
            } else {
                Value::Null
            },
        );
        if let Some(due) = &doc.frontmatter.due {
            validate_date(due)?;
            meta.insert("due".into(), json!(due));
        } else {
            meta.insert("due".into(), Value::Null);
        }
        if let Some(sched) = &doc.frontmatter.schedule {
            validate_schedule(sched)?;
            meta.insert("schedule".into(), serde_json::to_value(sched).unwrap_or(Value::Null));
        } else {
            meta.remove("schedule");
        }
        if let Some(lr) = &doc.frontmatter.last_run {
            meta.insert("last_run".into(), serde_json::to_value(lr).unwrap_or(Value::Null));
        } else {
            meta.remove("last_run");
        }
        if let Some(proj) = &doc.frontmatter.project {
            meta.insert("project".into(), json!(proj));
        } else {
            meta.remove("project");
        }
        if let Some(tgt) = &doc.frontmatter.target {
            meta.insert("target".into(), serde_json::to_value(tgt).unwrap_or(Value::Null));
        } else {
            meta.remove("target");
        }
        for (k, v) in &doc.frontmatter.extra {
            if let Ok(json_v) = serde_json::to_value(v) {
                meta.insert(k.clone(), json_v);
            }
        }
        body.insert("markdown".into(), json!(doc.body));
    }

    if let Some(title_val) = params.get("title") {
        let title = title_val
            .as_str()
            .map(str::trim)
            .ok_or("Title must be a string")?;
        if title.is_empty() || title.chars().count() > 200 {
            return Err("Title must contain 1 to 200 characters".into());
        }
        meta.insert("title".into(), json!(title));
    }

    if let Some(status_val) = params.get("status") {
        let raw = status_val.as_str().ok_or("Status must be a string")?;
        let parsed = TodoStatus::parse(raw)
            .ok_or_else(|| format!("Invalid status `{raw}`: expected open or done"))?;
        meta.insert("status".into(), json!(parsed.as_str()));
        meta.insert(
            "done".into(),
            if parsed == TodoStatus::Done {
                json!(current)
            } else {
                Value::Null
            },
        );
    }

    if let Some(due_val) = params.get("due") {
        if due_val.is_null() || due_val.as_str().is_some_and(|s| s.trim().is_empty()) {
            meta.insert("due".into(), Value::Null);
        } else {
            let due = due_val
                .as_str()
                .map(str::trim)
                .ok_or("Due must be a YYYY-MM-DD string or null")?;
            validate_date(due)?;
            meta.insert("due".into(), json!(due));
        }
    }

    if let Some(sched_val) = params.get("schedule") {
        if sched_val.is_null() {
            meta.remove("schedule");
        } else {
            let sched: TodoSchedule = serde_json::from_value(sched_val.clone())
                .map_err(|e| format!("Invalid schedule: {e}"))?;
            validate_schedule(&sched)?;
            meta.insert("schedule".into(), serde_json::to_value(&sched).unwrap_or(Value::Null));
        }
    }

    let mut updated_last_run: Option<TodoLastRun> = None;
    if let Some(lr_val) = params.get("last_run") {
        if lr_val.is_null() {
            meta.remove("last_run");
        } else {
            let mut lr: TodoLastRun = serde_json::from_value(lr_val.clone())
                .map_err(|e| format!("Invalid last_run: {e}"))?;
            // 若调用方（如 MCP）回写新状态时省略了运行来源信息，则保留上次记录的 agent_id/expert/terminal_id。
            if let Some(prev) = meta
                .get("last_run")
                .and_then(|v| serde_json::from_value::<TodoLastRun>(v.clone()).ok())
            {
                if lr.agent_id.is_none() {
                    lr.agent_id = prev.agent_id;
                }
                if lr.expert.is_none() {
                    lr.expert = prev.expert;
                }
                if lr.terminal_id.is_none() {
                    lr.terminal_id = prev.terminal_id;
                }
                if lr.member.is_none() {
                    lr.member = prev.member;
                }
                if lr.group_seq.is_none() {
                    lr.group_seq = prev.group_seq;
                }
            }
            meta.insert("last_run".into(), serde_json::to_value(&lr).unwrap_or(Value::Null));
            updated_last_run = Some(lr);
        }
    }

    if let Some(proj_val) = params.get("project") {
        if proj_val.is_null() || proj_val.as_str().is_some_and(|s| s.trim().is_empty()) {
            meta.remove("project");
        } else {
            let proj = proj_val
                .as_str()
                .map(str::trim)
                .ok_or("Project must be a string or null")?;
            meta.insert("project".into(), json!(proj));
        }
    }

    if let Some(target_val) = params.get("target") {
        if target_val.is_null() {
            meta.remove("target");
        } else {
            let target: WorkspaceTarget = serde_json::from_value(target_val.clone())
                .map_err(|e| format!("Invalid target: {e}"))?;
            meta.insert(
                "target".into(),
                serde_json::to_value(&target).unwrap_or(Value::Null),
            );
        }
    }

    if let Some(md_val) = params.get("markdown") {
        let md = md_val.as_str().ok_or("Markdown must be a string")?;
        body.insert("markdown".into(), json!(md));
    }

    if let Some(log_val) = params.get("append_log").filter(|v| !v.is_null()) {
        let (log_at, log_status, summary) = parse_append_log_arg(log_val, updated_last_run.as_ref())?;
        if !summary.trim().is_empty() {
            let existing = body
                .get("markdown")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let updated = append_execution_log(existing, &log_at, log_status, &summary);
            body.insert("markdown".into(), json!(updated));
        }
    }

    Ok(())
}

fn parse_append_log_arg(
    val: &Value,
    last_run: Option<&TodoLastRun>,
) -> Result<(String, Option<RunStatus>, String), String> {
    let default_at = || {
        last_run
            .map(|lr| lr.at.clone())
            .unwrap_or_else(|| Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string())
    };
    let default_status = last_run.map(|lr| lr.status);

    if let Some(text) = val.as_str() {
        return Ok((default_at(), default_status, text.to_owned()));
    }
    if let Some(obj) = val.as_object() {
        let summary = obj
            .get("summary")
            .or_else(|| obj.get("text"))
            .and_then(Value::as_str)
            .ok_or("append_log object requires `summary` string")?
            .to_owned();
        let at = obj
            .get("at")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(default_at);
        let status = match obj.get("status").and_then(Value::as_str) {
            Some(raw) => Some(
                serde_json::from_value::<RunStatus>(json!(raw))
                    .map_err(|_| format!("Invalid append_log status: {raw}"))?,
            ),
            None => default_status,
        };
        return Ok((at, status, summary));
    }
    Err("append_log must be a string or object".into())
}

fn day(value: &str) -> TaskResult<NaiveDate> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map_err(|_| TaskError::new("invalid_input", format!("Not a YYYY-MM-DD date: {value}")))
}

fn text_of(record: &Value, key: &str) -> Option<String> {
    record
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn streak(log: &[String], today: NaiveDate) -> usize {
    let has = |date: NaiveDate| log.iter().any(|item| item == &date.format("%Y-%m-%d").to_string());
    let mut date = if has(today) {
        today
    } else {
        today.pred_opt().unwrap_or(today)
    };
    let mut count = 0;
    while has(date) {
        count += 1;
        date = match date.pred_opt() {
            Some(previous) => previous,
            None => break,
        };
    }
    count
}

fn validate<'a>(
    title: &'a str,
    kind: &'a str,
    due: Option<&'a str>,
    today: &str,
) -> TaskResult<(&'a str, &'a str, Option<&'a str>, NaiveDate)> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 200 {
        return Err(TaskError::new(
            "invalid_input",
            "Title must contain 1 to 200 characters",
        ));
    }
    // MCP 用英文别名
    let kind = match kind {
        "daily" => DAILY,
        "none" => REMINDER,
        other => other,
    };
    if !KINDS.contains(&kind) {
        return Err(TaskError::new(
            "invalid_input",
            format!("Type must be one of: {}", KINDS.join(", ")),
        ));
    }
    let date = day(today)?;
    let due = due.filter(|due| !due.is_empty() && kind != DAILY);
    if let Some(due) = due {
        day(due)?;
    }
    Ok((title, kind, due, date))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_is_idempotent_and_retains_other_dates_and_fields() {
        let mut item = SyncItem {
            kind: SyncKind::Todo,
            id: "t".into(),
            revision: 1,
            seq: 1,
            meta: json!({"kind":"打卡","future":1}),
            body: json!({"log":["2026-01-01","2026-01-02"],"markdown":"note","future":true}),
            updated_at: 0,
            updated_by: String::new(),
            deleted: false,
        };
        for _ in 0..2 {
            set_checked(&mut item, "2026-01-01", false);
            set_checked(&mut item, "2026-01-03", true);
        }
        assert_eq!(
            item.body,
            json!({"log":["2026-01-02","2026-01-03"],"markdown":"note","future":true})
        );
        assert_eq!(item.meta["future"], 1);
    }

    #[tokio::test]
    async fn unified_crud_views_and_append_log_preserve_body_and_unknown_fields() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let today_str = "2026-12-16";

        // 1. 创建多条不同排期的待办
        let overdue = run(
            &engine,
            "add",
            &json!({
                "today": today_str,
                "title": "已过期修复",
                "due": "2026-12-15",
                "project": "/repo/berth",
                "markdown": "报错堆栈：\npanic at line 42"
            }),
        )
        .await
        .unwrap();
        let overdue_id = overdue["id"].as_str().unwrap().to_owned();

        let future_due = run(
            &engine,
            "add",
            &json!({
                "today": today_str,
                "title": "下周重构",
                "due": "2026-12-22"
            }),
        )
        .await
        .unwrap();
        let future_id = future_due["id"].as_str().unwrap().to_owned();

        let daily_sched = run(
            &engine,
            "add",
            &json!({
                "today": today_str,
                "title": "每日巡检",
                "schedule": { "kind": "daily", "at": "09:00", "enabled": true }
            }),
        )
        .await
        .unwrap();
        let daily_id = daily_sched["id"].as_str().unwrap().to_owned();

        let inbox_note = run(
            &engine,
            "add",
            &json!({
                "today": today_str,
                "title": "随手记想法"
            }),
        )
        .await
        .unwrap();
        let inbox_id = inbox_note["id"].as_str().unwrap().to_owned();

        // 2. 验证三视角过滤：today / scheduled / all
        let list_today = run(&engine, "list", &json!({ "today": today_str, "view": "today" }))
            .await
            .unwrap();
        let today_ids: Vec<&str> = list_today["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_str().unwrap())
            .collect();
        assert_eq!(today_ids, vec![overdue_id.as_str(), daily_id.as_str()]);

        let list_sched = run(&engine, "list", &json!({ "today": today_str, "view": "scheduled" }))
            .await
            .unwrap();
        let sched_ids: Vec<&str> = list_sched["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            sched_ids,
            vec![overdue_id.as_str(), future_id.as_str(), daily_id.as_str()]
        );

        let list_all = run(&engine, "list", &json!({ "today": today_str, "view": "all" }))
            .await
            .unwrap();
        assert_eq!(list_all["items"].as_array().unwrap().len(), 4);
        assert!(list_all["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == inbox_id));

        // 3. 读取完整正文与 document
        let read = run(&engine, "read", &json!({ "today": today_str, "id": overdue_id }))
            .await
            .unwrap();
        assert_eq!(read["markdown"], "报错堆栈：\npanic at line 42");
        assert!(read["document"].as_str().unwrap().contains("title: 已过期修复"));

        // 4. 更新 last_run、status 并 append_log（不修改用户原文）
        let updated = run(
            &engine,
            "update",
            &json!({
                "today": today_str,
                "id": overdue_id,
                "status": "done",
                "last_run": {
                    "at": "2026-12-16T09:05:00Z",
                    "status": "success",
                    "summary": "已修复空指针并补充单测"
                },
                "append_log": "已修复空指针并补充单测"
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated["status"], "done");
        assert_eq!(updated["last_run"]["status"], "success");
        let md = updated["markdown"].as_str().unwrap();
        assert!(md.starts_with("报错堆栈：\npanic at line 42"));
        assert!(md.contains("## Execution Log\n- [2026-12-16T09:05:00Z] success: 已修复空指针并补充单测"));

        // 标为 done 后不应再出现在 today / scheduled 视角
        let list_today_after = run(&engine, "list", &json!({ "today": today_str, "view": "today" }))
            .await
            .unwrap();
        let after_ids: Vec<&str> = list_today_after["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_str().unwrap())
            .collect();
        assert_eq!(after_ids, vec![daily_id.as_str()]);
    }

    #[tokio::test]
    async fn legacy_sync_item_reads_and_updates_without_losing_extra_fields() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();

        // 写入一条历史旧格式 SyncItem（无 status，仅有 kind/done 及未知自定义字段）
        let legacy_meta = json!({
            "v": 1,
            "title": "旧待办",
            "kind": "提醒",
            "due": "2026-12-14",
            "done": "2026-12-15",
            "custom_tag": "legacy-keep"
        });
        let legacy_body = json!({
            "markdown": "旧正文",
            "log": [],
            "custom_body_key": 42
        });
        engine
            .put_item(SyncKind::Todo, "legacy-1", 0, legacy_meta, legacy_body)
            .await
            .unwrap();

        let read = run(&engine, "read", &json!({ "today": "2026-12-16", "id": "legacy-1" }))
            .await
            .unwrap();
        assert_eq!(read["status"], "done");
        assert_eq!(read["markdown"], "旧正文");

        // 更新后底层 SyncItem 的未知字段必须原样保留
        run(
            &engine,
            "update",
            &json!({
                "today": "2026-12-16",
                "id": "legacy-1",
                "status": "open"
            }),
        )
        .await
        .unwrap();

        let raw_item = engine
            .get_item(SyncKind::Todo, "legacy-1")
            .await
            .unwrap()
            .item
            .unwrap();
        assert_eq!(raw_item.meta["custom_tag"], "legacy-keep");
        assert_eq!(raw_item.body["custom_body_key"], 42);
        assert_eq!(raw_item.meta["status"], "open");
    }

    #[tokio::test]
    async fn last_run_persists_terminal_context_and_supports_manual_clear() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();

        let created = run(
            &engine,
            "add",
            &json!({
                "today": "2026-12-16",
                "title": "带启动配置的任务",
                "schedule": {
                    "kind": "once",
                    "at": "2026-12-16 10:00",
                    "enabled": true,
                    "agent_id": "claude_code",
                    "expert": "dev-expert",
                    "mode": "bypass"
                }
            }),
        )
        .await
        .unwrap();
        let id = created["id"].as_str().unwrap().to_owned();
        assert_eq!(created["schedule"]["agent_id"], "claude_code");
        assert_eq!(created["schedule"]["expert"], "dev-expert");
        assert_eq!(created["schedule"]["mode"], "bypass");

        // 调度器写入 running + terminal_id/agent_id/expert
        run(
            &engine,
            "update",
            &json!({
                "id": id,
                "last_run": {
                    "at": "2026-12-16T10:00:00Z",
                    "status": "running",
                    "summary": "",
                    "agent_id": "claude_code",
                    "expert": "dev-expert",
                    "terminal_id": "term-99"
                }
            }),
        )
        .await
        .unwrap();

        // MCP 回写 success 时省略 terminal_id，自动保留原 terminal_id/agent_id/expert
        let finished = run(
            &engine,
            "update",
            &json!({
                "id": id,
                "last_run": {
                    "at": "2026-12-16T10:01:00Z",
                    "status": "success",
                    "summary": "已完成"
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(finished["last_run"]["status"], "success");
        assert_eq!(finished["last_run"]["terminal_id"], "term-99");
        assert_eq!(finished["last_run"]["agent_id"], "claude_code");
        assert_eq!(finished["last_run"]["expert"], "dev-expert");

        // 用户手动传 last_run: null 可清空
        let cleared = run(
            &engine,
            "update",
            &json!({
                "id": id,
                "last_run": null
            }),
        )
        .await
        .unwrap();
        assert!(cleared["last_run"].is_null());
    }
}
