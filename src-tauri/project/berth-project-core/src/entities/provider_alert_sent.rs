use sea_orm::entity::prelude::*;

/// 订阅与配额提醒的去重记录：同一周期内同一事件只发送一次桌面通知。
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "provider_alert_sent")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub dedupe_key: String,
    pub sent_at: DateTimeUtc,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
