//! 模型服务商与订阅的按日工具调用聚合表（Bash / 文件编辑 / MCP 等，来自 OTLP 遥测）。
//!
//! 只存按 `(provider_key, day, tool_name, agent)` 累加后的次数、成功数与耗时，不存命令参数或输出正文。

use sea_orm_migration::prelude::*;
use sea_orm_migration::sea_orm::{ConnectionTrait, DbBackend, Statement};

#[derive(DeriveMigrationName)]
pub struct Migration;

const CREATE_TABLE: &str = "CREATE TABLE \"provider_tool_usage\" ( \
    \"provider_key\" varchar NOT NULL, \
    \"day\" varchar NOT NULL, \
    \"tool_name\" varchar NOT NULL, \
    \"agent\" varchar NOT NULL DEFAULT '', \
    \"calls\" integer NOT NULL DEFAULT 0, \
    \"success_calls\" integer NOT NULL DEFAULT 0, \
    \"total_duration_ms\" integer NOT NULL DEFAULT 0, \
    \"updated_at\" varchar NOT NULL, \
    PRIMARY KEY (\"provider_key\", \"day\", \"tool_name\", \"agent\") )";

const CREATE_INDEX: &str =
    "CREATE INDEX \"idx_provider_tool_usage_day\" ON \"provider_tool_usage\" (\"day\")";

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            CREATE_TABLE.to_owned(),
        ))
        .await?;
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            CREATE_INDEX.to_owned(),
        ))
        .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            "DROP TABLE IF EXISTS \"provider_tool_usage\"".to_owned(),
        ))
        .await?;
        Ok(())
    }
}
