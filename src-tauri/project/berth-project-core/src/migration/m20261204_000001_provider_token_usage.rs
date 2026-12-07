//! 模型服务商与订阅的按日 Token 用量聚合表（OTLP 遥测与代理旁路共用）。
//!
//! 只存按 `(provider_key, day, model, agent)` 累加后的统计值，不存原始请求流水或对话内容。

use sea_orm_migration::prelude::*;
use sea_orm_migration::sea_orm::{ConnectionTrait, DbBackend, Statement};

#[derive(DeriveMigrationName)]
pub struct Migration;

const CREATE_TABLE: &str = "CREATE TABLE \"provider_token_usage\" ( \
    \"provider_key\" varchar NOT NULL, \
    \"day\" varchar NOT NULL, \
    \"model\" varchar NOT NULL, \
    \"agent\" varchar NOT NULL DEFAULT '', \
    \"requests\" integer NOT NULL DEFAULT 0, \
    \"input_tokens\" integer NOT NULL DEFAULT 0, \
    \"output_tokens\" integer NOT NULL DEFAULT 0, \
    \"cache_read_tokens\" integer NOT NULL DEFAULT 0, \
    \"cache_write_tokens\" integer NOT NULL DEFAULT 0, \
    \"reasoning_tokens\" integer NOT NULL DEFAULT 0, \
    \"updated_at\" varchar NOT NULL, \
    PRIMARY KEY (\"provider_key\", \"day\", \"model\", \"agent\") )";

const CREATE_INDEX: &str =
    "CREATE INDEX \"idx_provider_token_usage_day\" ON \"provider_token_usage\" (\"day\")";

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
            "DROP TABLE IF EXISTS \"provider_token_usage\"".to_owned(),
        ))
        .await?;
        Ok(())
    }
}
