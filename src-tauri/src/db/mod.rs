//! 应用数据库：句柄、打开流程（含备份恢复）与领域服务都在 `berth-core`，按原路径重导出。

pub use berth_core::db::*;
pub use berth_core::db::open as init_database;
