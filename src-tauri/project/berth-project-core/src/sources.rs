//! 「来源」：插件（如 smart-search）存下的网页，作为知识库「来源」主题下的文章，网址记在 `meta.url`。
//! 未入网时写本机库，入网后写 Hub（ADR-003）。

use berth_mesh::protocol::SyncKind;
use berth_mesh::{HubSyncEngine, HubSyncWriteResult};
use serde_json::{json, Map, Value};

/// 来源文章所在的主题。
pub const FOLDER: &str = "来源";

/// 同网址已存的文章 id。
pub fn find(engine: &HubSyncEngine, url: &str) -> Option<String> {
    engine
        .list_catalog(Some(SyncKind::Knowledge))
        .into_iter()
        .find(|header| header.meta["url"].as_str() == Some(url))
        .map(|header| header.id)
}

/// 存一篇来源，返回新文章 id；同网址已有时返回 `Ok(Err(已有 id))`。`extra` 并进 meta，不覆盖保留字段。
pub async fn add(
    engine: &HubSyncEngine,
    url: &str,
    title: &str,
    markdown: &str,
    extra: Option<&Map<String, Value>>,
) -> Result<Result<String, String>, String> {
    // 入网时先追平目录，免得同网址在别的设备已存过还重复写。
    let _ = engine.sync_once().await;
    if let Some(existing) = find(engine, url) {
        return Ok(Err(existing));
    }
    let mut meta = extra.cloned().unwrap_or_default();
    meta.insert("title".into(), json!(title.trim()));
    meta.insert("folder".into(), json!(FOLDER));
    meta.insert("url".into(), json!(url));
    meta.insert("excerpt".into(), json!(markdown.chars().take(200).collect::<String>()));
    let id = format!("note_{}", uuid::Uuid::new_v4());
    let result = engine
        .put_item(SyncKind::Knowledge, &id, 0, Value::Object(meta), json!({ "markdown": markdown }))
        .await
        .map_err(|error| error.to_string())?;
    match result {
        HubSyncWriteResult::Applied { header } => Ok(Ok(header.id)),
        HubSyncWriteResult::Conflict { .. } => Err(format!("{id} 版本冲突")),
    }
}
