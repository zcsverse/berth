use crate::app_error::AppCommandError;
use crate::db::service::quick_message_service;
use crate::hub_settings::{edit, Setting};
use crate::models::QuickMessageInfo;

pub async fn quick_messages_list(
    core: &crate::Core,
) -> Result<Vec<QuickMessageInfo>, AppCommandError> {
    let mut rows = quick_message_service::list(&core.db.conn).await?;
    let status = core.hub_sync.status();
    for row in &mut rows {
        row.read_only = status.configured && !status.can_configure && row.hub_id.is_some();
    }
    Ok(rows)
}

pub async fn quick_messages_create(
    core: &crate::Core,
    title: String,
    content: String,
) -> Result<QuickMessageInfo, AppCommandError> {
    edit(core, Setting::QuickMessage, None, async {
        let row = quick_message_service::create(&core.db.conn, &title, &content).await?;
        Ok((row.id.to_string(), row))
    })
    .await
}

pub async fn quick_messages_update(
    core: &crate::Core,
    id: i32,
    title: Option<String>,
    content: Option<String>,
) -> Result<QuickMessageInfo, AppCommandError> {
    let key = id.to_string();
    edit(core, Setting::QuickMessage, Some(&key), async {
        let row = quick_message_service::update(&core.db.conn, id, title, content).await?;
        Ok((key.clone(), row))
    })
    .await
}

pub async fn quick_messages_delete(core: &crate::Core, id: i32) -> Result<(), AppCommandError> {
    let key = id.to_string();
    edit(core, Setting::QuickMessage, Some(&key), async {
        quick_message_service::delete(&core.db.conn, id).await?;
        Ok((key.clone(), ()))
    })
    .await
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
