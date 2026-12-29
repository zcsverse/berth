//! `berth todo`：个人待办。读写与 GUI、调度器同一套（`berth_project_core::tasks::personal::hub`），输出 JSON。

use berth_mesh::HubSyncEngine;
use berth_project_core::tasks::personal::today;
use clap::Subcommand;
use serde_json::{json, Map, Value};

use crate::CliError;

/// 接在帮助后面：Agent 写 `--due` 前会看帮助，而它自己不知道今天几号。
pub(crate) fn today_line() -> String {
    format!("今天是 {}。", today())
}

#[derive(Debug, Subcommand)]
pub(crate) enum TodoCommand {
    /// 列出待办（不含正文）。
    List {
        /// today：今天到期或今天要执行；scheduled：有日期或定时的；all：全部。
        #[arg(long, value_parser = ["today", "scheduled", "all"], default_value = "all")]
        view: String,
        #[arg(long, value_parser = ["open", "done", "all"], default_value = "all")]
        status: String,
        /// 只看这个项目路径的。
        #[arg(long)]
        project: Option<String>,
    },
    /// 读一条待办：全部字段与正文。
    Read { id: String },
    /// 新建待办。
    #[command(after_help = today_line(), after_long_help = today_line())]
    Create {
        title: String,
        #[command(flatten)]
        fields: Fields,
    },
    /// 修改待办，只改给出的字段。
    #[command(after_help = today_line(), after_long_help = today_line())]
    Update {
        id: String,
        #[arg(long)]
        title: Option<String>,
        /// 刚读到的 `revision`；期间被改过就报冲突。
        #[arg(long)]
        base_rev: Option<u64>,
        #[command(flatten)]
        fields: Fields,
    },
    /// 在正文末尾追加一条执行记录，不动用户写的内容。
    AppendLog { id: String, text: String },
    /// 删除待办。
    Delete { id: String },
}

/// 可写字段；空串表示清空。
#[derive(Debug, Default, clap::Args)]
pub(crate) struct Fields {
    #[arg(long, value_parser = ["open", "done"])]
    status: Option<String>,
    /// 截止日期 `YYYY-MM-DD`。
    #[arg(long)]
    due: Option<String>,
    /// 关联的项目路径。
    #[arg(long)]
    project: Option<String>,
    /// 定时，JSON：`{"kind":"once|daily|weekly|cron","at":"…","enabled":true}`。
    #[arg(long)]
    schedule: Option<String>,
    /// 执行结果，JSON：`{"at":"…","status":"running|success|failed","summary":"…"}`。
    #[arg(long)]
    last_run: Option<String>,
    /// Markdown 正文，整段替换；`-` 从标准输入读。
    #[arg(long, allow_hyphen_values = true)]
    text: Option<String>,
}

impl Fields {
    fn write_into(self, params: &mut Map<String, Value>) -> Result<(), String> {
        let clearable = |text: String| if text.trim().is_empty() { Value::Null } else { text.into() };
        for (key, value) in [("due", self.due), ("project", self.project)] {
            params.extend(value.map(|value| (key.to_owned(), clearable(value))));
        }
        for (key, value) in [("schedule", self.schedule), ("last_run", self.last_run)] {
            let Some(text) = value else { continue };
            let value = match text.trim() {
                "" => Value::Null,
                text => serde_json::from_str(text).map_err(|error| format!("{key} is not valid JSON: {error}"))?,
            };
            params.insert(key.into(), value);
        }
        params.extend(self.status.map(|value| ("status".to_owned(), value.into())));
        if let Some(text) = self.text {
            let text = if text == "-" {
                std::io::read_to_string(std::io::stdin()).map_err(|error| error.to_string())?
            } else {
                text
            };
            params.insert("markdown".into(), text.into());
        }
        Ok(())
    }
}

pub(crate) fn run(command: TodoCommand) -> Result<(), CliError> {
    let data_dir = crate::hub::resolve_client_data_dir(None)?;
    // 未入网时引擎直接读写本机库（ADR-003）。
    let engine = HubSyncEngine::open(&data_dir, Default::default()).map_err(CliError::from_runtime)?;
    let value = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(CliError::from_runtime)?
        .block_on(execute(&engine, command))
        .map_err(command_error)?;
    println!("{}", serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string()));
    Ok(())
}

/// 目标不存在单独一个退出码，其余是参数问题。
fn command_error(message: String) -> CliError {
    if message == "Todo not found" {
        CliError::not_found(message)
    } else {
        CliError::user(message)
    }
}

async fn execute(engine: &HubSyncEngine, command: TodoCommand) -> Result<Value, String> {
    let mut params = Map::new();
    let (action, id) = match command {
        TodoCommand::List { view, status, project } => {
            params.extend([("view".to_owned(), view.into()), ("status".to_owned(), status.into())]);
            params.extend(project.map(|project| ("project".to_owned(), project.into())));
            ("list", None)
        }
        TodoCommand::Read { id } => ("read", Some(id)),
        TodoCommand::Create { title, fields } => {
            params.insert("title".into(), title.into());
            fields.write_into(&mut params)?;
            ("add", None)
        }
        TodoCommand::Update { id, title, base_rev, fields } => {
            params.extend(title.map(|title| ("title".to_owned(), title.into())));
            params.extend(base_rev.map(|rev| ("revision".to_owned(), rev.into())));
            fields.write_into(&mut params)?;
            ("update", Some(id))
        }
        TodoCommand::AppendLog { id, text } => {
            params.insert("append_log".into(), text.into());
            ("update", Some(id))
        }
        TodoCommand::Delete { id } => ("remove", Some(id)),
    };
    params.extend(id.map(|id| ("id".to_owned(), id.into())));
    let due_given = params.contains_key("due");
    if matches!(action, "list" | "read") {
        crate::hub::refresh_text_cache(engine).await?;
    } else {
        engine.sync_once().await.map_err(|error| error.to_string())?;
    }
    let raw = berth_project_core::tasks::personal::hub::run(engine, action, &Value::Object(params)).await?;
    let written = matches!(action, "add" | "update") && due_given;
    Ok(match action {
        "list" => {
            let items = raw["items"].as_array().into_iter().flatten().map(|item| summary(item, false));
            json!({ "today": raw["today"], "view": raw["view"], "items": items.collect::<Vec<_>>() })
        }
        "remove" => raw,
        _ => {
            let mut item = summary(&raw, true);
            // 模型不知道今天几号，常把年份写成去年。
            let today = today();
            if let Some(due) = item["due"].as_str().filter(|due| written && *due < today.as_str()) {
                item["note"] = format!("截止日期 {due} 已经过去，今天是 {today}").into();
            }
            item
        }
    })
}

/// 只留 Agent 用得上的字段；界面用的旧字段不带。
fn summary(item: &Value, body: bool) -> Value {
    let keys = ["id", "revision", "title", "status", "due", "schedule", "last_run", "project"];
    let keys = keys.into_iter().chain(body.then_some("markdown"));
    Value::Object(keys.map(|key| (key.to_owned(), item[key].clone())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Args {
        #[command(subcommand)]
        command: TodoCommand,
    }

    async fn todo(engine: &HubSyncEngine, args: &[&str]) -> Result<Value, String> {
        let args = Args::try_parse_from([&["todo"], args].concat()).map_err(|error| error.to_string())?;
        execute(engine, args.command).await
    }

    #[tokio::test]
    async fn todos_are_created_read_changed_logged_and_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        let schedule = r#"{"kind":"once","at":"2026-12-16 10:00","enabled":true}"#;
        let created = todo(&engine, &[
            "create", "排查构建告警", "--due", "2026-12-16", "--project", "/p", "--schedule", schedule, "--text", "- 原文",
        ])
        .await
        .unwrap();
        let id = created["id"].as_str().unwrap();

        let listed = todo(&engine, &["list", "--view", "scheduled", "--project", "/p"]).await.unwrap();
        assert_eq!(listed["items"][0]["id"], id);
        assert!(listed["items"][0].get("markdown").is_none());

        let logged = todo(&engine, &["append-log", id, "已清理"]).await.unwrap();
        let body = logged["markdown"].as_str().unwrap();
        assert!(body.starts_with("- 原文") && body.contains("已清理"), "{body}");

        let run = r#"{"at":"2026-12-16T10:01:00Z","status":"success","summary":"ok"}"#;
        let updated = todo(&engine, &["update", id, "--status", "done", "--due", "", "--last-run", run]).await.unwrap();
        assert_eq!(updated["status"], "done");
        assert_eq!(updated["last_run"]["status"], "success");
        assert!(updated["due"].is_null());
        assert_eq!(updated["project"], "/p", "没给的字段不动");
        // 用旧版本号改：报冲突，不覆盖。
        todo(&engine, &["update", id, "--title", "x", "--base-rev", "1"]).await.unwrap_err();
        assert_eq!(todo(&engine, &["read", id]).await.unwrap()["title"], "排查构建告警");

        // 年份写错时当场说；没动日期的修改不提。
        let past = todo(&engine, &["update", id, "--due", "2025-12-31"]).await.unwrap();
        assert!(past["note"].as_str().unwrap().contains(&today()), "{past}");
        assert!(todo(&engine, &["update", id, "--title", "旧的"]).await.unwrap()["note"].is_null());
        assert!(todo(&engine, &["update", id, "--due", &today()]).await.unwrap()["note"].is_null());

        todo(&engine, &["delete", ""]).await.unwrap_err();
        todo(&engine, &["update", id, "--schedule", "daily"]).await.unwrap_err();
        todo(&engine, &["delete", id]).await.unwrap();
        assert_eq!(todo(&engine, &["list"]).await.unwrap()["items"], json!([]));

        for args in [vec!["read", id], vec!["update", id, "--title", "x"], vec!["delete", id]] {
            let error = todo(&engine, &args).await.unwrap_err();
            assert_eq!(command_error(error).exit_code, crate::EXIT_TARGET_NOT_FOUND, "{args:?}");
        }
    }
}
