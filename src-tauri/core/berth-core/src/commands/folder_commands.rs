use berth_project_core::error::DbError;
use crate::db::service::folder_command_service;
use crate::models::FolderCommandInfo;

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

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        list_folder_commands(core, folder_id: i32) => list_folder_commands(&core, folder_id);
        create_folder_command(core, folder_id: i32, name: String, command: String) => create_folder_command(&core, folder_id, name, command);
        update_folder_command(core, id: i32, name: Option<String>, command: Option<String>, sort_order: Option<i32>) => update_folder_command(&core, id, name, command, sort_order);
        delete_folder_command(core, id: i32) => delete_folder_command(&core, id);
    }
}
