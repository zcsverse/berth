use sea_orm_migration::prelude::*;

/// 共享配置在本机只是 Hub 的缓存：`hub_id` / `hub_revision` 记这一行对应 Hub 上哪条的哪一版
/// （NULL = 只在本机）。与内容放在同一行，库被还原或替换时两者一起走，不会错位。
#[derive(DeriveMigrationName)]
pub struct Migration;

const TABLES: [&str; 2] = ["model_provider", "quick_message"];

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        for table in TABLES {
            for sql in [
                format!("ALTER TABLE {table} ADD COLUMN hub_id TEXT"),
                format!("ALTER TABLE {table} ADD COLUMN hub_revision BIGINT"),
                format!("CREATE UNIQUE INDEX idx_{table}_hub_id ON {table} (hub_id)"),
            ] {
                conn.execute_unprepared(&sql).await?;
            }
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        for table in TABLES {
            for sql in [
                format!("DROP INDEX IF EXISTS idx_{table}_hub_id"),
                format!("ALTER TABLE {table} DROP COLUMN hub_revision"),
                format!("ALTER TABLE {table} DROP COLUMN hub_id"),
            ] {
                conn.execute_unprepared(&sql).await?;
            }
        }
        Ok(())
    }
}
