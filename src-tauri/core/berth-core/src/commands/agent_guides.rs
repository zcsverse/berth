//! 设置页「Agent 说明」：Berth 每次给 Agent 的说明与用户的补充（`berth_tool_core::guides`）。

use berth_tool_core::guides::{self, Guide};

use crate::app_error::AppCommandError;
use crate::platform::paths::berth_home_dir;

async fn list() -> Result<Vec<Guide>, AppCommandError> {
    crate::rt::spawn_blocking(|| guides::list(&berth_home_dir()))
        .await
        .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))
}

async fn save(core: &crate::Core, id: String, text: String, previous: String) -> Result<(), AppCommandError> {
    let engine = core.hub_sync.clone();
    crate::rt::spawn_blocking(move || {
        let home = berth_home_dir();
        crate::hub_assets::require_manager(&home, &engine)?;
        guides::save(&home, &id, &text, &previous)
    })
    .await
    .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))?
    .map_err(AppCommandError::invalid_input)?;
    // 马上传到 Hub，不等下一轮扫描。
    super::hub_sync::spawn_asset_sync(core.db.conn.clone(), core.hub_sync.clone());
    Ok(())
}

pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        list_agent_guides(core) => list();
        save_agent_guide(core, id: String, text: String, previous: String) => save(&core, id, text, previous);
    }
}
