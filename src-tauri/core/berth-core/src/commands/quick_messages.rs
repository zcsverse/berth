use berth_project_core::error::DbError;
use crate::db::service::quick_message_service;
use crate::models::QuickMessageInfo;

pub async fn quick_messages_list(
    core: &crate::Core,
) -> Result<Vec<QuickMessageInfo>, DbError> {
    let db = &core.db;
    quick_message_service::list(&db.conn).await
}

pub async fn quick_messages_create(
    core: &crate::Core,
    title: String,
    content: String,
) -> Result<QuickMessageInfo, DbError> {
    let db = &core.db;
    quick_message_service::create(&db.conn, &title, &content).await
}

pub async fn quick_messages_update(
    core: &crate::Core,
    id: i32,
    title: Option<String>,
    content: Option<String>,
) -> Result<QuickMessageInfo, DbError> {
    let db = &core.db;
    quick_message_service::update(&db.conn, id, title, content).await
}

pub async fn quick_messages_delete(
    core: &crate::Core,
    id: i32,
) -> Result<(), DbError> {
    let db = &core.db;
    quick_message_service::delete(&db.conn, id).await
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        quick_messages_list(core) => quick_messages_list(&core);
        quick_messages_create(core, title: String, content: String) => quick_messages_create(&core, title, content);
        quick_messages_update(core, id: i32, title: Option<String>, content: Option<String>) => quick_messages_update(&core, id, title, content);
        quick_messages_delete(core, id: i32) => quick_messages_delete(&core, id);
    }
}
