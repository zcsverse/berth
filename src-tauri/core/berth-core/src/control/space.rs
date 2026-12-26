//! `space.edit`：命令行整理侧栏里的空间（库表 `project`，成员是 `folder` 行）。
//!
//! 写库走界面用的同一套实现；改完发 [`FOLDERS_CHANGED_EVENT`]，界面据此重取列表。
//! 名称对不准就报出候选，不猜。

use berth_control_proto::{ErrorKind, RpcRequest, SpaceAction, SpaceParams};
use berth_project_core::service::folder::FolderDetail;
use berth_project_core::service::folder_service;
use serde_json::{json, Value};

use super::handlers::{app_error_to_kind, ControlDeps};
use super::{content, ControlContext};
use crate::terminal::types::TerminalStatus;

/// 空间或项目在界面之外被改动。载荷 `{ removed: 移出的 folder id }`。
pub const FOLDERS_CHANGED_EVENT: &str = "folder://list-changed";

type Failure = (ErrorKind, String);

fn internal(error: impl std::fmt::Display) -> Failure {
    (ErrorKind::Internal, error.to_string())
}

fn invalid(message: String) -> Failure {
    (ErrorKind::InvalidParams, message)
}

/// 先认完整名称，再认唯一的部分名称；一个都没有时返回 `None`。
fn one<T: Copy>(what: &str, query: &str, all: &[(T, String, String)]) -> Result<Option<T>, Failure> {
    let lower = query.trim().to_lowercase();
    if lower.is_empty() {
        return Err(invalid(format!("the {what} name is empty")));
    }
    let same: Vec<_> = all.iter().filter(|(_, name, _)| name.to_lowercase() == lower).collect();
    let hits = if same.is_empty() {
        all.iter().filter(|(_, name, _)| name.to_lowercase().contains(&lower)).collect()
    } else {
        same
    };
    match hits.as_slice() {
        [] => Ok(None),
        [(id, ..)] => Ok(Some(*id)),
        _ => {
            let names: Vec<String> = hits.iter().take(8).map(|(_, name, at)| format!("{name} ({at})")).collect();
            Err(invalid(format!("{what} `{query}` matches several: {}", names.join(", "))))
        }
    }
}

fn find_space(folders: &[FolderDetail], query: &str) -> Result<(i32, String), Failure> {
    let mut all: Vec<(i32, String, String)> = Vec::new();
    for folder in folders {
        if let (Some(id), Some(space)) = (folder.project_id, &folder.project) {
            if folder.is_main() {
                all.push((id, space.name.clone(), folder.path.clone()));
            }
        }
    }
    let id = one("space", query, &all)?
        .ok_or_else(|| (ErrorKind::NotFound, format!("no space matches `{query}`; see `berth find 空间`")))?;
    let name = all.into_iter().find(|(known, ..)| *known == id).map(|(_, name, _)| name);
    Ok((id, name.unwrap_or_default()))
}

/// 项目：绝对路径或名称。
fn find_project<'a>(folders: &'a [FolderDetail], query: &str) -> Result<Option<&'a FolderDetail>, Failure> {
    let folders: Vec<&FolderDetail> = folders.iter().filter(|folder| folder.project_id.is_some()).collect();
    if query.starts_with('/') || std::path::Path::new(query).is_absolute() {
        let path = query.trim_end_matches(['/', '\\']);
        let real = std::fs::canonicalize(path).ok().map(|path| path.to_string_lossy().into_owned());
        return Ok(folders.into_iter().find(|folder| folder.path == path || Some(&folder.path) == real.as_ref()));
    }
    let all: Vec<(usize, String, String)> =
        folders.iter().enumerate().map(|(at, folder)| (at, folder.name.clone(), folder.path.clone())).collect();
    Ok(one("project", query, &all)?.map(|at| folders[at]))
}

fn known_project<'a>(folders: &'a [FolderDetail], query: &str) -> Result<&'a FolderDetail, Failure> {
    find_project(folders, query)?
        .ok_or_else(|| (ErrorKind::NotFound, format!("no project matches `{query}`; see `berth find 项目`")))
}

fn space_name(folder: &FolderDetail) -> &str {
    folder.project.as_ref().map_or("", |space| space.name.as_str())
}

pub(super) async fn edit(request: &RpcRequest, context: &ControlContext) -> Result<Value, Failure> {
    let params: SpaceParams = serde_json::from_value(request.params.clone()).map_err(|error| invalid(error.to_string()))?;
    let deps = content::deps(context)?;
    let folders = folder_service::list_all_folder_details(&deps.db.conn).await.map_err(internal)?;
    let mut removed = Vec::new();
    let text = match params.action {
        SpaceAction::Add => add(deps, &folders, &params).await?,
        SpaceAction::Main => {
            let folder = known_project(&folders, &params.project)?;
            folder_service::set_main_member(&deps.db.conn, folder.id).await.map_err(internal)?;
            format!("{} is now the main project of space {}.", folder.name, space_name(folder))
        }
        SpaceAction::Rename => rename(deps, &folders, &params).await?,
        SpaceAction::Remove => {
            let folder = known_project(&folders, &params.project)?;
            let text = remove(deps, &folders, folder, &params).await?;
            if !params.confirm {
                return Ok(json!({ "text": text }));
            }
            removed.push(folder.id);
            text
        }
    };
    crate::event_bridge::emit_event(&deps.emitter, FOLDERS_CHANGED_EVENT, json!({ "removed": removed }));
    (deps.host.projects_changed)();
    Ok(json!({ "text": text }))
}

async fn add(deps: &ControlDeps, folders: &[FolderDetail], params: &SpaceParams) -> Result<String, Failure> {
    let (space, name) = find_space(folders, &params.space)?;
    let (path, from) = match find_project(folders, &params.project)? {
        Some(folder) if folder.project_id == Some(space) => {
            return Ok(format!("{} is already in space {name}.", folder.name));
        }
        Some(folder) => (folder.path.clone(), Some(folder)),
        // 还没加进 Berth 的目录：给绝对路径就一并登记。
        None if std::path::Path::new(&params.project).is_absolute() && std::path::Path::new(&params.project).is_dir() => {
            (params.project.clone(), None)
        }
        None => {
            let message = format!("no project matches `{}`; for a new one give the absolute path of its directory", params.project);
            return Err((ErrorKind::NotFound, message));
        }
    };
    let added = folder_service::add_folder_to_project(&deps.db.conn, &path, space).await.map_err(internal)?;
    let mut text = format!("Added {} to space {name}.", added.name);
    if let Some(from) = from {
        let left = folders.iter().filter(|other| other.project_id == from.project_id).count() - 1;
        text += &format!(" It was in space {}", space_name(from));
        text += if left == 0 { ", which is now empty and gone." } else { "." };
    }
    Ok(text)
}

async fn rename(deps: &ControlDeps, folders: &[FolderDetail], params: &SpaceParams) -> Result<String, Failure> {
    let (space, old) = find_space(folders, &params.space)?;
    let name = params.name.trim();
    if name.is_empty() {
        return Err(invalid("the new name is empty".into()));
    }
    // 重名后按名称就分不清了。
    if folders.iter().any(|folder| folder.project_id != Some(space) && folder.project_id.is_some() && space_name(folder) == name) {
        return Err(invalid(format!("there is already a space named {name}")));
    }
    let member = folders.iter().find(|folder| folder.project_id == Some(space)).ok_or_else(|| internal("space has no project"))?;
    crate::commands::folders::update_folder_alias_core(&deps.db, member.id, Some(name.to_owned()), None, None)
        .await
        .map_err(app_error_to_kind)?;
    Ok(format!("Renamed space {old} to {name}."))
}

/// 移出 Berth，与界面里的「移出」相同：关掉它的终端和标签，不删文件。没有 `confirm` 时只说会发生什么。
async fn remove(
    deps: &ControlDeps,
    folders: &[FolderDetail],
    folder: &FolderDetail,
    params: &SpaceParams,
) -> Result<String, Failure> {
    let others = folders.iter().filter(|other| other.project_id == folder.project_id).count() - 1;
    if folder.is_main() && others > 0 {
        let message = format!(
            "{} is the main project of space {}; removing it would remove the other {others} too. Set another main project first: berth space main <project>",
            folder.name,
            space_name(folder)
        );
        return Err((ErrorKind::Rejected, message));
    }
    // 看不到终端就不动手：会关掉什么说不清。
    let manager = (deps.host.terminal_manager)().ok_or_else(|| internal("terminals are not available"))?;
    // 现扫，不用清单缓存：刚开的终端也要算进去，尤其是调用者自己的。
    let terminals = manager.scan_live_terminals().await.map_err(internal)?;
    let running: Vec<_> = terminals
        .iter()
        .filter(|terminal| terminal.folder_id == Some(folder.id) && terminal.status == TerminalStatus::Running)
        .collect();
    if params.own_ref.is_some() && running.iter().any(|terminal| terminal.target_ref == params.own_ref) {
        let message = format!("your own terminal is in {}; removing it would close you", folder.name);
        return Err((ErrorKind::Rejected, message));
    }
    let titles: Vec<&str> = running.iter().take(8).map(|terminal| terminal.title.as_str()).collect();
    let closes = match running.len() {
        0 => "no terminal is running in it".to_owned(),
        count => format!("{count} running terminal(s) in it: {}", titles.join(", ")),
    };
    if !params.confirm {
        return Ok(format!(
            "Nothing changed yet. Removing {} ({}) from Berth closes its tabs and terminals ({closes}). Files stay on disk. If the user agrees, run again with --yes.",
            folder.name, folder.path
        ));
    }
    crate::commands::folders::remove_folder_from_workspace_core(&deps.emitter, &deps.db, folder.id, Some(&manager))
        .await
        .map_err(app_error_to_kind)?;
    Ok(format!("Removed {} ({}) from Berth and closed its tabs and terminals ({closes}). Files stay on disk.", folder.name, folder.path))
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
    use crate::event_bridge::EventEmitter;

    type Events = Arc<Mutex<Vec<(String, Value)>>>;

    async fn setup() -> (ControlContext, Events) {
        let db = fresh_in_memory_db().await;
        for path in ["/p/alpha", "/p/beta", "/p/gamma", "/q/gamma"] {
            seed_folder(&db, path).await;
        }
        let events = Events::default();
        let seen = events.clone();
        let mut context = content::tests::context(|_| None);
        let deps = context.deps.as_mut().unwrap();
        deps.db = Arc::new(db);
        deps.emitter = EventEmitter::Host(Arc::new(move |event, payload| {
            seen.lock().unwrap().push((event.to_string(), payload.clone()));
        }));
        (context, events)
    }

    async fn run(context: &ControlContext, params: Value) -> Result<String, String> {
        let params: SpaceParams = serde_json::from_value(params).unwrap();
        let done = edit(&RpcRequest::space_edit(1, &params), context).await;
        done.map(|value| value["text"].as_str().unwrap().to_owned()).map_err(|(_, message)| message)
    }

    #[tokio::test]
    async fn projects_are_grouped_renamed_and_the_page_is_told() {
        let (context, events) = setup().await;
        let done = run(&context, json!({ "action": "add", "space": "alpha", "project": "beta" })).await.unwrap();
        assert_eq!(done, "Added beta to space alpha. It was in space beta, which is now empty and gone.");
        let again = run(&context, json!({ "action": "add", "space": "alpha", "project": "/p/beta" })).await.unwrap();
        assert!(again.contains("already in"), "{again}");
        run(&context, json!({ "action": "main", "project": "beta" })).await.unwrap();
        run(&context, json!({ "action": "rename", "space": "alpha", "name": "开发" })).await.unwrap();
        let folders = folder_service::list_all_folder_details(&context.deps.as_ref().unwrap().db.conn).await.unwrap();
        let of = |name: &str| folders.iter().find(|folder| folder.name == name).unwrap();
        assert_eq!((space_name(of("alpha")), space_name(of("beta"))), ("开发", "开发"));
        assert!(of("beta").is_main() && !of("alpha").is_main());
        let events = events.lock().unwrap();
        assert!(events.iter().any(|(name, body)| name == FOLDERS_CHANGED_EVENT && body["removed"] == json!([])));
    }

    #[tokio::test]
    async fn unclear_names_change_nothing() {
        let (context, events) = setup().await;
        for (params, says) in [
            (json!({ "action": "add", "space": "alpha", "project": "gamma" }), "/q/gamma"),
            (json!({ "action": "add", "space": "nope", "project": "beta" }), "no space matches"),
            (json!({ "action": "add", "space": "alpha", "project": "/no/such/dir" }), "no project matches"),
            (json!({ "action": "add", "space": "", "project": "beta" }), "is empty"),
            (json!({ "action": "rename", "space": "alpha", "name": "beta" }), "already a space"),
            (json!({ "action": "rename", "space": "alpha", "name": " " }), "is empty"),
        ] {
            let error = run(&context, params.clone()).await.unwrap_err();
            assert!(error.contains(says), "{params}: {error}");
        }
        assert!(events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn removing_never_takes_other_projects_or_unseen_terminals_along() {
        let (context, events) = setup().await;
        run(&context, json!({ "action": "add", "space": "alpha", "project": "beta" })).await.unwrap();
        events.lock().unwrap().clear();
        let main = run(&context, json!({ "action": "remove", "project": "alpha", "confirm": true })).await.unwrap_err();
        assert!(main.contains("another main project first"), "{main}");
        // 终端服务不在：说不清会关掉什么，不动手。
        let blind = run(&context, json!({ "action": "remove", "project": "beta", "confirm": true })).await.unwrap_err();
        assert!(blind.contains("terminals are not available"), "{blind}");
        assert!(events.lock().unwrap().is_empty());
    }
}
