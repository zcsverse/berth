use chrono::{DateTime, Utc};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct QuickMessageInfo {
    pub id: i32,
    pub title: String,
    pub content: String,
    pub sort_order: i32,
    /// Hub 上的 id；`None` 表示只在本机。
    #[serde(skip)]
    pub hub_id: Option<String>,
    /// 来自 Hub 而本机不能改。
    pub read_only: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}
