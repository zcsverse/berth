use sea_orm::entity::prelude::*;

/// 远程 Web 访问按设备独立持久化的会话记录。
/// 数据库中只存令牌哈希（`token_hash`），明文令牌仅在颁发时写入浏览器 Cookie。
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "remote_sessions")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub device_name: String,
    #[sea_orm(unique)]
    pub token_hash: String,
    pub remote_ip: String,
    pub created_at: DateTimeUtc,
    pub last_active_at: DateTimeUtc,
    pub expires_at: DateTimeUtc,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
