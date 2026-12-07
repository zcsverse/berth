//! 个人的打卡与提醒：`<数据目录>/personal/<名字>.md`，不分项目，每个项目的「待办 · 今天」显示同一份。
//! 和项目里的事项同一种文件：frontmatter title / type（打卡 / 提醒）/ due（提醒的日子）/
//! done（提醒完成那天）/ log（打卡打过的日子）；正文「我的想法」+「Agent」，用户和 Agent 都直接打开改。
//! 日期一律是本地日期 `YYYY-MM-DD`，可以直接比较大小。

use std::fs;
use std::path::{Path, PathBuf};

use chrono::NaiveDate;
use serde::Serialize;
use serde_json::{json, Value};

use super::file;
use super::fsutil;
use super::{TaskError, TaskResult};

pub const KINDS: [&str; 2] = ["打卡", "提醒"];
const DAILY: &str = "打卡";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Todo {
    /// 文件名（不含 `.md`），操作都按它找。
    pub id: String,
    pub title: String,
    pub kind: String,
    pub due: Option<String>,
    pub done: Option<String>,
    pub log: Vec<String>,
    /// 打卡：连续天数（今天还没打就从昨天往回数）。
    pub streak: usize,
    pub path: String,
}

/// 本机今天的日期字符串 `YYYY-MM-DD`。
pub fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// 个人目录；调用方取一次，传给下面各函数（单测传临时目录）。
pub fn dir() -> TaskResult<PathBuf> {
    crate::space::personal_dir()
        .ok_or_else(|| TaskError::new("not_initialized", "Berth 数据目录还没就绪，请先打开一次新版 Berth"))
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

fn load(path: &Path, today: NaiveDate) -> TaskResult<Todo> {
    let record = file::record(path)?;
    let id = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let log: Vec<String> = record
        .get("log")
        .and_then(Value::as_array)
        .map(|days| days.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    Ok(Todo {
        title: text_of(&record, "title").unwrap_or_else(|| id.clone()),
        kind: text_of(&record, "type").filter(|kind| KINDS.contains(&kind.as_str())).unwrap_or_else(|| "提醒".into()),
        due: text_of(&record, "due"),
        done: text_of(&record, "done"),
        streak: streak(&log, today),
        log,
        path: path.to_string_lossy().into_owned(),
        id,
    })
}

/// id 是文件名（可以是中文），只挡路径穿越与隐藏文件。
fn path_of(root: &Path, id: &str) -> TaskResult<PathBuf> {
    if id.is_empty()
        || id.chars().count() > 120
        || id.starts_with('.')
        || id.chars().any(|ch| matches!(ch, '/' | '\\') || ch.is_control())
    {
        return Err(TaskError::new("invalid_input", format!("Invalid todo id: {id:?}")));
    }
    let path = root.join(format!("{id}.md"));
    if !path.is_file() {
        return Err(TaskError::new("not_found", format!("No such todo: {id}")));
    }
    Ok(path)
}

/// 全部打卡与提醒，打卡在前，提醒按日子排（没日子的在最后）。
pub fn list(root: &Path, today: &str) -> TaskResult<Value> {
    let date = day(today)?;
    let mut items: Vec<Todo> = fs::read_dir(root)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| file::is_file_task(path))
                .filter_map(|path| load(&path, date).ok())
                .collect()
        })
        .unwrap_or_default();
    items.sort_by(|a, b| {
        (a.kind != DAILY, a.due.is_none(), &a.due, &a.id).cmp(&(b.kind != DAILY, b.due.is_none(), &b.due, &b.id))
    });
    Ok(json!({"today": today, "dir": root.to_string_lossy(), "items": items}))
}

/// 文件名用标题本身（换掉不能进文件名的字符），重名加序号。
fn unique_path(root: &Path, title: &str) -> PathBuf {
    let mut stem = String::new();
    for ch in title.trim().chars().take(40) {
        if ch.is_alphanumeric() || ch == '-' || ch == '_' {
            stem.push(ch);
        } else if !stem.ends_with('-') && !stem.is_empty() {
            stem.push('-');
        }
    }
    let stem = match stem.trim_matches('-') {
        "" => "todo".to_owned(),
        stem => stem.to_owned(),
    };
    let mut path = root.join(format!("{stem}.md"));
    let mut index = 2;
    while path.exists() {
        path = root.join(format!("{stem}-{index}.md"));
        index += 1;
    }
    path
}

fn write(path: &Path, title: &str, kind: &str, due: Option<&str>, done: Option<&str>, log: &[String], idea: &str) -> TaskResult<()> {
    let mut map = serde_yaml::Mapping::new();
    map.insert("title".into(), title.into());
    map.insert("type".into(), kind.into());
    if let Some(due) = due {
        map.insert("due".into(), due.into());
    }
    if let Some(done) = done {
        map.insert("done".into(), done.into());
    }
    if !log.is_empty() {
        map.insert("log".into(), serde_yaml::Value::Sequence(log.iter().map(|day| day.clone().into()).collect()));
    }
    fsutil::atomic_write(path, file::compose(&map, &file::skeleton(idea, ""))?.as_bytes())
}

/// 新建一条：`kind` 是打卡 / 提醒，提醒可带日子。
pub fn add(root: &Path, title: &str, kind: &str, due: Option<&str>, today: &str) -> TaskResult<Todo> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 200 {
        return Err(TaskError::new("invalid_input", "Title must contain 1 to 200 characters"));
    }
    // MCP / 旧版 todos 插件用英文别名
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
    fs::create_dir_all(root)?;
    let path = unique_path(root, title);
    write(&path, title, kind, due, None, &[], title)?;
    load(&path, date)
}

/// 勾选 / 取消：打卡切换今天的记录，提醒切换完成日。其余 frontmatter 和正文原样保留。
pub fn toggle(root: &Path, id: &str, today: &str) -> TaskResult<Todo> {
    let date = day(today)?;
    let path = path_of(root, id)?;
    let todo = load(&path, date)?;
    if todo.kind == DAILY {
        let mut log = todo.log.clone();
        match log.iter().position(|item| item == today) {
            Some(at) => {
                log.remove(at);
            }
            None => {
                log.push(today.to_owned());
                log.sort();
            }
        }
        let value = serde_json::to_string(&log).map_err(|error| TaskError::new("io_error", error.to_string()))?;
        file::set_yaml(&path, "log", &value)?;
    } else {
        file::set_field(&path, "done", if todo.done.is_some() { "" } else { today })?;
    }
    load(&path, date)
}

/// 删掉一条（文件一起删）。
pub fn remove(root: &Path, id: &str) -> TaskResult<Value> {
    fs::remove_file(path_of(root, id)?)?;
    Ok(json!({"removed": id}))
}

/// 旧 To-dos 插件的数据（`$BERTH_HOME/state/todos/storage.json` 的 `todos`）迁成文件；
/// 成功后原文件改名 `storage.json.migrated` 留作备份。没有旧数据时什么都不做，返回迁移条数。
pub fn migrate(root: &Path, storage: &Path) -> TaskResult<usize> {
    let Ok(text) = fs::read_to_string(storage) else {
        return Ok(0);
    };
    let data: Value = serde_json::from_str(&text)
        .map_err(|error| TaskError::new("invalid_json", format!("{}: {error}", storage.display())))?;
    fs::create_dir_all(root)?;
    let mut count = 0;
    for todo in data.get("todos").and_then(Value::as_array).into_iter().flatten() {
        let Some(title) = todo.get("title").and_then(Value::as_str).filter(|title| !title.trim().is_empty()) else {
            continue;
        };
        let kind = if todo.get("repeat").and_then(Value::as_str) == Some("daily") { "打卡" } else { "提醒" };
        let field = |key: &str| todo.get(key).and_then(Value::as_str).filter(|value| !value.is_empty());
        let log: Vec<String> = todo
            .get("log")
            .and_then(Value::as_array)
            .map(|days| days.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default();
        let path = unique_path(root, title);
        write(&path, title.trim(), kind, field("due"), field("done"), &log, title)?;
        count += 1;
    }
    let mut backup = storage.with_extension("json.migrated");
    let mut index = 2;
    while backup.exists() {
        backup = storage.with_extension(format!("json.migrated-{index}"));
        index += 1;
    }
    fs::rename(storage, backup)?;
    Ok(count)
}
