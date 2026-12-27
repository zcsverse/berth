use sea_orm_migration::prelude::*;

/// 订阅记录对应 Hub 上的哪一版（NULL = 只在本机）；对应哪条由 `target_key` 推得。
#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let sql = "ALTER TABLE provider_subscription ADD COLUMN hub_revision BIGINT";
        manager.get_connection().execute_unprepared(sql).await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let sql = "ALTER TABLE provider_subscription DROP COLUMN hub_revision";
        manager.get_connection().execute_unprepared(sql).await?;
        Ok(())
    }
}
