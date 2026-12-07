use sea_orm_migration::prelude::*;

/// 新增服务商订阅元数据表（provider_subscription）与提醒去重表（provider_alert_sent）。
#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .create_table(
                Table::create()
                    .table(ProviderSubscription::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(ProviderSubscription::TargetKey)
                            .text()
                            .not_null()
                            .primary_key(),
                    )
                    .col(
                        ColumnDef::new(ProviderSubscription::PayloadJson)
                            .text()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(ProviderSubscription::UpdatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .to_owned(),
            )
            .await?;

        manager
            .create_table(
                Table::create()
                    .table(ProviderAlertSent::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(ProviderAlertSent::DedupeKey)
                            .text()
                            .not_null()
                            .primary_key(),
                    )
                    .col(
                        ColumnDef::new(ProviderAlertSent::SentAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(ProviderAlertSent::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        manager
            .drop_table(
                Table::drop()
                    .table(ProviderSubscription::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum ProviderSubscription {
    Table,
    TargetKey,
    PayloadJson,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum ProviderAlertSent {
    Table,
    DedupeKey,
    SentAt,
}

#[cfg(test)]
mod tests {
    use super::*;
    use sea_orm_migration::sea_orm::{ConnectionTrait, Database, DbBackend, Statement};

    #[tokio::test]
    async fn up_creates_subscription_and_alert_tables() {
        let conn = Database::connect("sqlite::memory:")
            .await
            .expect("open in-memory sqlite");

        Migration
            .up(&SchemaManager::new(&conn))
            .await
            .expect("run migration up");

        conn.execute_unprepared(
            "INSERT INTO provider_subscription (target_key, payload_json, updated_at) \
             VALUES ('provider:1', '{}', '2026-12-07T00:00:00Z')",
        )
        .await
        .expect("insert provider_subscription");

        conn.execute_unprepared(
            "INSERT INTO provider_alert_sent (dedupe_key, sent_at) \
             VALUES ('provider:1:expiry:2026-12-31', '2026-12-07T00:00:00Z')",
        )
        .await
        .expect("insert provider_alert_sent");

        let rows = conn
            .query_all(Statement::from_string(
                DbBackend::Sqlite,
                "SELECT target_key FROM provider_subscription".to_owned(),
            ))
            .await
            .expect("query rows");
        assert_eq!(rows.len(), 1);
    }
}
