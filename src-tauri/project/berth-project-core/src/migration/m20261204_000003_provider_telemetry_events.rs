//! 模型服务商遥测明细升级：
//! 1) `provider_token_usage` 新增 `total_ttft_ms` 与 `ttft_samples` 以计算各模型平均首字延迟；
//! 2) 新增 `provider_telemetry_events` 轻量滚动记录表（每服务商只保留最近 200 条纯指标事件，不存正文/参数）。

use sea_orm_migration::prelude::*;
use sea_orm_migration::sea_orm::{ConnectionTrait, DbBackend, Statement};

#[derive(DeriveMigrationName)]
pub struct Migration;

const CREATE_EVENTS_TABLE: &str = "CREATE TABLE \"provider_telemetry_events\" ( \
    \"id\" integer NOT NULL PRIMARY KEY AUTOINCREMENT, \
    \"provider_key\" varchar NOT NULL, \
    \"kind\" varchar NOT NULL, \
    \"created_at_ms\" integer NOT NULL, \
    \"day\" varchar NOT NULL, \
    \"agent\" varchar NOT NULL DEFAULT '', \
    \"model\" varchar NOT NULL DEFAULT '', \
    \"tool_name\" varchar NOT NULL DEFAULT '', \
    \"reasoning_effort\" varchar NOT NULL DEFAULT '', \
    \"input_tokens\" integer NOT NULL DEFAULT 0, \
    \"output_tokens\" integer NOT NULL DEFAULT 0, \
    \"cache_read_tokens\" integer NOT NULL DEFAULT 0, \
    \"cache_write_tokens\" integer NOT NULL DEFAULT 0, \
    \"reasoning_tokens\" integer NOT NULL DEFAULT 0, \
    \"duration_ms\" integer NOT NULL DEFAULT 0, \
    \"success\" integer NOT NULL DEFAULT 1 )";

const CREATE_EVENTS_INDEX: &str = "CREATE INDEX \"idx_provider_telemetry_events_lookup\" \
    ON \"provider_telemetry_events\" (\"provider_key\", \"created_at_ms\" DESC)";

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            "ALTER TABLE \"provider_token_usage\" ADD COLUMN \"total_ttft_ms\" integer NOT NULL DEFAULT 0"
                .to_owned(),
        ))
        .await?;
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            "ALTER TABLE \"provider_token_usage\" ADD COLUMN \"ttft_samples\" integer NOT NULL DEFAULT 0"
                .to_owned(),
        ))
        .await?;
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            CREATE_EVENTS_TABLE.to_owned(),
        ))
        .await?;
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            CREATE_EVENTS_INDEX.to_owned(),
        ))
        .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        conn.execute(Statement::from_string(
            DbBackend::Sqlite,
            "DROP TABLE IF EXISTS \"provider_telemetry_events\"".to_owned(),
        ))
        .await?;
        Ok(())
    }
}
