use berth_project_core::error::DbError;
use crate::db::service::folder_command_service;
use crate::models::FolderCommandInfo;
use std::path::Path;
use tokio::sync::Mutex;

static BOOTSTRAP_FOLDER_COMMANDS_LOCK: Mutex<()> = Mutex::const_new(());

pub fn load_package_scripts_as_commands(folder_path: &str) -> Vec<(String, String)> {
    let mut has_package_json = false;
    let mut has_pnpm_lock = false;
    let mut has_yarn_lock = false;
    let mut has_bun_lock = false;

    let entries = match std::fs::read_dir(folder_path) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };

    for entry in entries.flatten() {
        let Some(file_name) = entry.file_name().to_str().map(|s| s.to_string()) else {
            continue;
        };
        match file_name.as_str() {
            "package.json" => has_package_json = true,
            "pnpm-lock.yaml" => has_pnpm_lock = true,
            "yarn.lock" => has_yarn_lock = true,
            "bun.lockb" | "bun.lock" => has_bun_lock = true,
            _ => {}
        }
    }

    if !has_package_json {
        return Vec::new();
    }

    let package_json_path = Path::new(folder_path).join("package.json");
    let package_json_content = match std::fs::read_to_string(package_json_path) {
        Ok(content) => content,
        Err(_) => return Vec::new(),
    };

    let package_json: serde_json::Value = match serde_json::from_str(&package_json_content) {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };

    let package_manager = if has_pnpm_lock {
        "pnpm"
    } else if has_yarn_lock {
        "yarn"
    } else if has_bun_lock {
        "bun"
    } else {
        "npm"
    };

    let mut commands = Vec::new();
    if let Some(scripts) = package_json.get("scripts").and_then(|s| s.as_object()) {
        for (script_name, script_value) in scripts {
            if script_name.trim().is_empty() || script_value.as_str().is_none() {
                continue;
            }
            commands.push((
                script_name.to_string(),
                format!("{package_manager} run {script_name}"),
            ));
        }
    }

    commands
}

pub async fn list_folder_commands(
    core: &crate::Core,
    folder_id: i32,
) -> Result<Vec<FolderCommandInfo>, DbError> {
    let db = &core.db;
    folder_command_service::list_by_folder(&db.conn, folder_id).await
}

pub async fn create_folder_command(
    core: &crate::Core,
    folder_id: i32,
    name: String,
    command: String,
) -> Result<FolderCommandInfo, DbError> {
    let db = &core.db;
    folder_command_service::create(&db.conn, folder_id, &name, &command).await
}

pub async fn update_folder_command(
    core: &crate::Core,
    id: i32,
    name: Option<String>,
    command: Option<String>,
    sort_order: Option<i32>,
) -> Result<FolderCommandInfo, DbError> {
    let db = &core.db;
    folder_command_service::update(&db.conn, id, name, command, sort_order).await
}

pub async fn delete_folder_command(
    core: &crate::Core,
    id: i32,
) -> Result<(), DbError> {
    let db = &core.db;
    folder_command_service::delete(&db.conn, id).await
}

pub async fn reorder_folder_commands(
    core: &crate::Core,
    folder_id: i32,
    ids: Vec<i32>,
) -> Result<(), DbError> {
    let db = &core.db;
    folder_command_service::reorder(&db.conn, folder_id, ids).await
}

pub async fn bootstrap_folder_commands_from_package_json(
    core: &crate::Core,
    folder_id: i32,
    folder_path: String,
) -> Result<Vec<FolderCommandInfo>, DbError> {
    let db = &core.db;
    let existing = folder_command_service::list_by_folder(&db.conn, folder_id).await?;
    if !existing.is_empty() {
        return Ok(existing);
    }

    let path_for_task = folder_path;
    let commands_to_create =
        tokio::task::spawn_blocking(move || load_package_scripts_as_commands(&path_for_task))
            .await
            .map_err(|e| DbError::Migration(format!("bootstrap task failed: {e}")))?;

    if commands_to_create.is_empty() {
        return Ok(existing);
    }

    // Serialize bootstrap so concurrent calls do not create duplicate commands.
    let _bootstrap_guard = BOOTSTRAP_FOLDER_COMMANDS_LOCK.lock().await;

    let latest = folder_command_service::list_by_folder(&db.conn, folder_id).await?;
    if !latest.is_empty() {
        return Ok(latest);
    }

    folder_command_service::create_many(&db.conn, folder_id, &commands_to_create).await?;

    folder_command_service::list_by_folder(&db.conn, folder_id).await
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        list_folder_commands(core, folder_id: i32) => list_folder_commands(&core, folder_id);
        create_folder_command(core, folder_id: i32, name: String, command: String) => create_folder_command(&core, folder_id, name, command);
        update_folder_command(core, id: i32, name: Option<String>, command: Option<String>, sort_order: Option<i32>) => update_folder_command(&core, id, name, command, sort_order);
        delete_folder_command(core, id: i32) => delete_folder_command(&core, id);
        reorder_folder_commands(core, folder_id: i32, ids: Vec<i32>) => reorder_folder_commands(&core, folder_id, ids);
        bootstrap_folder_commands_from_package_json(core, folder_id: i32, folder_path: String) => bootstrap_folder_commands_from_package_json(&core, folder_id, folder_path);
    }
}
