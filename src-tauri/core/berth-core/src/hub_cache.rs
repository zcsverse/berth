//! 共享配置在本机的缓存归属：Hub 是唯一正本，数据库里带 `hub_id` 的行只是它的一份拷贝。

use berth_mesh::HubSyncEngine;
use berth_project_core::error::DbError;
use berth_project_core::service::app_metadata_service;
use sea_orm::{ConnectionTrait, DatabaseConnection, TransactionTrait};

/// 本机缓存来自哪个守望节点（`MeshMembership::hub_node_id`）；没有这个键表示没入网。
const OWNER_KEY: &str = "hub_cache_owner";
/// 带 `hub_id` / `hub_revision` 的表。
const CACHED_TABLES: [&str; 2] = ["model_provider", "quick_message"];

/// 退网或换了守望节点：内容留在本机，改归本机自管；之后按新的守望节点重新对应。
pub async fn follow_hub(conn: &DatabaseConnection, engine: &HubSyncEngine) -> Result<(), DbError> {
    let owner = engine
        .hub_identity()
        .map_err(|err| DbError::Io(std::io::Error::other(err)))?;
    let previous = app_metadata_service::get_value(conn, OWNER_KEY).await?;
    if owner == previous {
        return Ok(());
    }
    let tx = conn.begin().await?;
    for table in CACHED_TABLES {
        tx.execute_unprepared(&format!("UPDATE {table} SET hub_id = NULL, hub_revision = NULL"))
            .await?;
    }
    tx.execute_unprepared("UPDATE provider_subscription SET hub_revision = NULL").await?;
    for key in crate::hub_settings::REVISION_KEYS {
        app_metadata_service::remove_value(&tx, key).await?;
    }
    match owner {
        Some(owner) => app_metadata_service::upsert_value(&tx, OWNER_KEY, &owner).await?,
        None => app_metadata_service::remove_value(&tx, OWNER_KEY).await?,
    }
    tx.commit().await?;
    Ok(())
}
