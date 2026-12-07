//! 应用数据库句柄与宿主侧的领域服务（`service`）。实体、迁移与项目领域服务在 `berth-project-core`。

pub mod service;

#[cfg(any(test, feature = "test-utils"))]
pub mod test_helpers;

use std::path::Path;

use sea_orm::DatabaseConnection;

use berth_project_core::error::DbError;
use berth_project_core::instance::DataInstance;
use berth_project_core::open::open_or_upgrade;

pub struct AppDatabase {
    pub conn: DatabaseConnection,
}

/// dev 实例用独立的库文件，不碰正式数据（见 [`crate::instance`]）。
pub fn database_file_name() -> &'static str {
    crate::instance::pick("berth-dev.db", "berth.db")
}

/// 打开（必要时迁移）数据目录下的应用库。先应用待恢复的备份：在活连接下换掉 `berth.db` 会损坏
/// 它；恢复失败就中止启动（安全快照保留），不带着恢复了一半的数据目录启动。
pub async fn open(app_data_dir: &Path, app_version: &str) -> Result<AppDatabase, DbError> {
    std::fs::create_dir_all(app_data_dir)?;
    use crate::commands::backup::restore;
    restore::apply_pending_restore_on_startup(app_data_dir).map_err(DbError::Io)?;
    restore::cleanup_transient_dirs(app_data_dir);
    // 共享 crate 是唯一迁移入口：单连接顺序迁移，WAL 之后再建运行时连接池。
    let instance = DataInstance::create_if_missing(app_data_dir, database_file_name());
    let (conn, state) = open_or_upgrade(&instance).await;
    let Some(conn) = conn else {
        // 启动随之中止：错误（迁移失败时含迁移前快照路径）先进日志，不只留在 stderr。
        let message = format!("database instance is not ready: {}", state.message());
        tracing::error!("[Startup] {message}");
        return Err(DbError::Migration(message));
    };

    // 任务、群组、知识库按空间存放：本进程从这个实例查空间成员。
    berth_project_core::space::configure(&instance);

    berth_project_core::service::app_metadata_service::update_app_version(&conn, app_version)
        .await?;

    Ok(AppDatabase { conn })
}

#[cfg(test)]
mod tests {
    #[test]
    fn database_name_separates_dev_from_release() {
        let expected = if crate::instance::is_dev() {
            "berth-dev.db"
        } else {
            "berth.db"
        };
        assert_eq!(super::database_file_name(), expected);
    }
}
