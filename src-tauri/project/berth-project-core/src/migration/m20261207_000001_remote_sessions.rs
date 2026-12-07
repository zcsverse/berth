use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .create_table(
                Table::create()
                    .table(RemoteSessions::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(RemoteSessions::Id)
                            .string()
                            .not_null()
                            .primary_key(),
                    )
                    .col(ColumnDef::new(RemoteSessions::DeviceName).string().not_null())
                    .col(
                        ColumnDef::new(RemoteSessions::TokenHash)
                            .string()
                            .not_null()
                            .unique_key(),
                    )
                    .col(ColumnDef::new(RemoteSessions::RemoteIp).string().not_null())
                    .col(
                        ColumnDef::new(RemoteSessions::CreatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(RemoteSessions::LastActiveAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(RemoteSessions::ExpiresAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .to_owned(),
            )
            .await?;

        manager
            .create_index(
                Index::create()
                    .name("idx_remote_sessions_expires_at")
                    .table(RemoteSessions::Table)
                    .col(RemoteSessions::ExpiresAt)
                    .if_not_exists()
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(Table::drop().table(RemoteSessions::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum RemoteSessions {
    Table,
    Id,
    DeviceName,
    TokenHash,
    RemoteIp,
    CreatedAt,
    LastActiveAt,
    ExpiresAt,
}
