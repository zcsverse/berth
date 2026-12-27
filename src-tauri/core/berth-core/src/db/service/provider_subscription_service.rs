use std::collections::BTreeMap;

use chrono::Utc;
use sea_orm::{
    ActiveModelTrait, DatabaseConnection, EntityTrait, IntoActiveModel, Set,
};

use berth_project_core::entities::{provider_alert_sent, provider_subscription};
use berth_project_core::error::DbError;
use berth_project_core::service::app_metadata_service;

use crate::model_provider::subscription::{ProviderAlertPrefs, ProviderSubscriptionPayload};

pub(crate) const ALERT_PREFS_METADATA_KEY: &str = "provider_alert_prefs";

pub async fn list_all(
    conn: &DatabaseConnection,
) -> Result<BTreeMap<String, ProviderSubscriptionPayload>, DbError> {
    let rows = provider_subscription::Entity::find().all(conn).await?;
    let mut map = BTreeMap::new();
    for row in rows {
        if let Ok(payload) = serde_json::from_str::<ProviderSubscriptionPayload>(&row.payload_json)
        {
            map.insert(row.target_key, payload);
        }
    }
    Ok(map)
}

pub async fn get(
    conn: &DatabaseConnection,
    target_key: &str,
) -> Result<Option<ProviderSubscriptionPayload>, DbError> {
    let Some(row) = provider_subscription::Entity::find_by_id(target_key.to_string())
        .one(conn)
        .await?
    else {
        return Ok(None);
    };
    let payload = serde_json::from_str::<ProviderSubscriptionPayload>(&row.payload_json)
        .unwrap_or_default();
    Ok(Some(payload))
}

pub async fn upsert(
    conn: &DatabaseConnection,
    target_key: &str,
    payload: &ProviderSubscriptionPayload,
) -> Result<(), DbError> {
    if payload.is_empty() {
        return delete(conn, target_key).await;
    }
    let payload_json =
        serde_json::to_string(payload).map_err(|e| DbError::Migration(e.to_string()))?;
    let now = Utc::now();
    if let Some(existing) = provider_subscription::Entity::find_by_id(target_key.to_string())
        .one(conn)
        .await?
    {
        let mut active = existing.into_active_model();
        active.payload_json = Set(payload_json);
        active.updated_at = Set(now);
        active.update(conn).await?;
    } else {
        let active = provider_subscription::ActiveModel {
            target_key: Set(target_key.to_string()),
            payload_json: Set(payload_json),
            hub_revision: Set(None),
            updated_at: Set(now),
        };
        active.insert(conn).await?;
    }
    Ok(())
}

pub async fn delete(conn: &DatabaseConnection, target_key: &str) -> Result<(), DbError> {
    provider_subscription::Entity::delete_by_id(target_key.to_string())
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn has_alert_sent(
    conn: &DatabaseConnection,
    dedupe_key: &str,
) -> Result<bool, DbError> {
    Ok(
        provider_alert_sent::Entity::find_by_id(dedupe_key.to_string())
            .one(conn)
            .await?
            .is_some(),
    )
}

pub async fn mark_alert_sent(
    conn: &DatabaseConnection,
    dedupe_key: &str,
) -> Result<(), DbError> {
    if has_alert_sent(conn, dedupe_key).await? {
        return Ok(());
    }
    let active = provider_alert_sent::ActiveModel {
        dedupe_key: Set(dedupe_key.to_string()),
        sent_at: Set(Utc::now()),
    };
    let _ = active.insert(conn).await;
    Ok(())
}

pub async fn get_alert_prefs(conn: &DatabaseConnection) -> Result<ProviderAlertPrefs, DbError> {
    let raw = app_metadata_service::get_value_conn(conn, ALERT_PREFS_METADATA_KEY).await?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<ProviderAlertPrefs>(&s).ok())
        .unwrap_or_default())
}

pub async fn set_alert_prefs(
    conn: &DatabaseConnection,
    prefs: &ProviderAlertPrefs,
) -> Result<(), DbError> {
    let json = serde_json::to_string(prefs).map_err(|e| DbError::Migration(e.to_string()))?;
    app_metadata_service::upsert_value(conn, ALERT_PREFS_METADATA_KEY, &json).await
}
