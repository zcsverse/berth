//! 个人待办只存知识库（未入网是本机库，入网后是 Hub）。列表取自动同步的正文缓存，写入走版本检查。
use berth_mesh::{
    protocol::{SyncItem, SyncKind},
    HubSyncEngine, HubSyncWriteResult,
};
use chrono::NaiveDate;
use serde_json::{json, Value};

use super::{today, KINDS};
use crate::tasks::{TaskError, TaskResult};

const DAILY: &str = "打卡";

fn view(item: &SyncItem, date: NaiveDate) -> Value {
    let log = days(&item.body);
    json!({
        "id": item.id, "revision": item.revision, "path": "",
        "title": item.meta["title"], "kind": item.meta["kind"],
        "due": item.meta["due"], "done": item.meta["done"],
        "log": log, "streak": streak(&log, date),
        "markdown": item.body["markdown"].as_str().unwrap_or_default(),
    })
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
    if item.meta["kind"] == "打卡" {
        days(&item.body).iter().any(|d| d == date)
    } else {
        item.meta["done"].is_string()
    }
}

/// 只改目标日，不合并整个日期集合，以免旧副本复活已取消的打卡。
fn set_checked(item: &mut SyncItem, date: &str, desired: bool) {
    if checked(item, date) == desired {
        return;
    }
    if item.meta["kind"] == "打卡" {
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
    }
}

const CONFLICT: &str = "Todo changed remotely. Reload before saving.";

/// GUI 与 MCP 共用同一套校验、读写和冲突处理。
pub async fn run(engine: &HubSyncEngine, action: &str, params: &Value) -> Result<Value, String> {
    let current = text_of(params, "today").unwrap_or_else(today);
    let date = day(&current).map_err(|e| e.message)?;
    let status = engine.status();
    if !status.configured || status.unauthorized {
        return Err("Hub unavailable".into());
    }
    if action == "list" {
        let mut items = engine.cached_items(SyncKind::Todo);
        items.retain(|i| !i.deleted && i.meta["title"].is_string());
        items.sort_by_key(|i| {
            (
                i.meta["kind"] != "打卡",
                i.meta["due"].is_null(),
                text_of(&i.meta, "due"),
                i.id.clone(),
            )
        });
        let rows: Vec<_> = items.iter().map(|i| view(i, date)).collect();
        return Ok(
            json!({"today": current, "dir": "", "readonly": status.readonly, "generation": status.session_generation, "items": rows}),
        );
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
    if action == "add" {
        let (title, kind, due, _) = validate(
            params["title"].as_str().unwrap_or_default(),
            params["kind"]
                .as_str()
                .or_else(|| params["repeat"].as_str())
                .unwrap_or("提醒"),
            params["due"].as_str(),
            &current,
        )
        .map_err(|e| e.message)?;
        let id = uuid::Uuid::new_v4().to_string();
        let markdown = params["markdown"].as_str().unwrap_or_default();
        let meta = json!({"v":1,"title":title,"kind":kind,"due":due,"done":null});
        let body = json!({"markdown":markdown,"log":[]});
        return match engine
            .put_item(SyncKind::Todo, &id, 0, meta, body)
            .await
            .map_err(|e| e.to_string())?
        {
            HubSyncWriteResult::Applied { header } => Ok(json!({
                "id":id,"revision":header.revision,"title":title,"kind":kind,"due":due,
                "done":null,"log":[],"streak":0,"path":"","markdown":markdown,
            })),
            HubSyncWriteResult::Conflict { .. } => Err(CONFLICT.into()),
        };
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
        if action == "remove" {
            let result = engine
                .delete_item(SyncKind::Todo, id, revision.unwrap_or(item.revision))
                .await
                .map_err(|e| e.to_string())?;
            return match result {
                HubSyncWriteResult::Applied { .. } => Ok(json!({"removed":id})),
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
                return Ok(view(&item, date));
            }
            HubSyncWriteResult::Conflict { .. } if action == "toggle" => continue,
            HubSyncWriteResult::Conflict { .. } => return Err(CONFLICT.into()),
        }
    }
    Err(CONFLICT.into())
}

fn day(value: &str) -> TaskResult<NaiveDate> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map_err(|_| TaskError::new("invalid_input", format!("Not a YYYY-MM-DD date: {value}")))
}

fn text_of(record: &Value, key: &str) -> Option<String> {
    record.get(key).and_then(Value::as_str).filter(|text| !text.is_empty()).map(str::to_owned)
}

fn streak(log: &[String], today: NaiveDate) -> usize {
    let has = |date: NaiveDate| log.iter().any(|item| item == &date.format("%Y-%m-%d").to_string());
    let mut date = if has(today) { today } else { today.pred_opt().unwrap_or(today) };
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

fn validate<'a>(title: &'a str, kind: &'a str, due: Option<&'a str>, today: &str)
    -> TaskResult<(&'a str, &'a str, Option<&'a str>, NaiveDate)>
{
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 200 {
        return Err(TaskError::new("invalid_input", "Title must contain 1 to 200 characters"));
    }
    // MCP 用英文别名
    let kind = match kind {
        "daily" => DAILY,
        "none" => "提醒",
        other => other,
    };
    if !KINDS.contains(&kind) {
        return Err(TaskError::new("invalid_input", format!("Type must be one of: {}", KINDS.join(", "))));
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
}
