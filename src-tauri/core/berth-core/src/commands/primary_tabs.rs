use sea_orm::DatabaseConnection;

use crate::app_error::AppCommandError;
use crate::db::service::primary_tab_service;
use crate::event_bridge::{
    emit_event, EventEmitter, PrimaryTabsChanged, PRIMARY_TABS_CHANGED_EVENT,
};
use crate::models::{
    PrimaryTab, PrimaryTabsSnapshot, SavePrimaryTabsOutcome, SavePrimaryTabsRejection,
};

pub async fn list_primary_tabs_core(
    conn: &DatabaseConnection,
) -> Result<PrimaryTabsSnapshot, AppCommandError> {
    let (items, version) = primary_tab_service::snapshot_tabs(conn).await?;
    Ok(PrimaryTabsSnapshot { items, version })
}

pub async fn save_primary_tabs_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    items: Vec<PrimaryTab>,
    expected_version: i64,
    origin: String,
) -> Result<SavePrimaryTabsOutcome, AppCommandError> {
    let outcome = primary_tab_service::save_all_tabs_cas(conn, items, expected_version).await?;
    if outcome.accepted {
        emit_primary_tabs_changed(emitter, outcome.version, outcome.tabs.clone(), origin);
    }
    Ok(SavePrimaryTabsOutcome {
        accepted: outcome.accepted,
        version: outcome.version,
        tabs: outcome.tabs,
        rejection: (!outcome.accepted).then_some(SavePrimaryTabsRejection::VersionConflict),
    })
}

pub fn emit_primary_tabs_changed(
    emitter: &EventEmitter,
    version: i64,
    tabs: Vec<PrimaryTab>,
    origin: String,
) {
    emit_event(
        emitter,
        PRIMARY_TABS_CHANGED_EVENT,
        PrimaryTabsChanged {
            version,
            origin,
            tabs,
        },
    );
}

pub async fn list_primary_tabs(core: &crate::Core) -> Result<PrimaryTabsSnapshot, AppCommandError> {
    let result = list_primary_tabs_core(&core.db.conn).await;
    if result.is_ok() {
        // TabProvider 挂在 AppI18nProvider 的 `appReady` 之后：首次成功返回即证明前端已完成
        // HTML 加载、Next.js 水合、语言初始化、退出启动加载页并走通 Tauri IPC。
        static WORKSPACE_READY_LOGGED: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        if !WORKSPACE_READY_LOGGED.swap(true, std::sync::atomic::Ordering::Relaxed) {
            tracing::info!("[Startup] workspace frontend ready");
        }
    }
    result
}

pub async fn save_primary_tabs(
    core: &crate::Core,
    items: Vec<PrimaryTab>,
    expected_version: i64,
    origin: String,
) -> Result<SavePrimaryTabsOutcome, AppCommandError> {
    let db = &core.db;
    save_primary_tabs_core(
        &db.conn,
        &core.emitter.clone(),
        items,
        expected_version,
        origin,
    )
    .await
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        list_primary_tabs(core) => list_primary_tabs(&core);
        save_primary_tabs(core, items: Vec<PrimaryTab>, expected_version: i64, origin: String) => save_primary_tabs(&core, items, expected_version, origin);
    }
}
