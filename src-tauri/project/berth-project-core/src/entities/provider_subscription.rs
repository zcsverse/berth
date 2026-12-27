use sea_orm::entity::prelude::*;

/// 模型服务商 / 官方账号 / 纯台账条目的订阅、重置周期与重置卡元数据。
/// `target_key` 形式：`provider:<id>` 或 `login:<agent_type>`。
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "provider_subscription")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub target_key: String,
    pub payload_json: String,
    /// 对应 Hub 上的哪一版；`None` 表示只在本机。
    pub hub_revision: Option<i64>,
    pub updated_at: DateTimeUtc,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
