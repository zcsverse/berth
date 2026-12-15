//! 「来源」：插件（如 smart-search）存下的网页、论文等，作为知识库「来源」主题下的文章，网址记在 `meta.url`。
//! 未入网时写本机库，入网后写 Hub（ADR-003）。这里的操作只认「来源」主题下的文章，不碰其他笔记。

use std::path::Path;

use berth_mesh::protocol::{SyncItemHeader, SyncKind};
use berth_mesh::{HubSyncEngine, HubSyncWriteResult, MeshMembership, NodeIdentity};
use serde_json::{json, Map, Value};

/// 来源文章所在的主题。
pub const FOLDER: &str = "来源";

/// 由宿主维护的属性：插件传的 `meta` 不能改写。
const RESERVED: [&str; 4] = ["title", "folder", "url", "excerpt"];

/// 写入结果：`Ok(新版本号)`；`Err(Some(当前版本号))` 为版本冲突；`Err(None)` 为不存在或不是来源。
pub type Write = Result<u64, Option<u64>>;

fn is_source(meta: &Value) -> bool {
    meta["folder"].as_str() == Some(FOLDER)
}

fn summary(id: &str, revision: u64, meta: &Value) -> Value {
    json!({ "id": id, "revision": revision, "title": meta["title"], "url": meta["url"], "meta": meta })
}

fn excerpt(markdown: &str) -> String {
    markdown.chars().take(200).collect()
}

/// 并入插件属性，跳过保留字段。
fn merge_meta(meta: &mut Map<String, Value>, extra: Option<&Map<String, Value>>) {
    for (key, value) in extra.into_iter().flatten() {
        if !RESERVED.contains(&key.as_str()) {
            meta.insert(key.clone(), value.clone());
        }
    }
}

fn source_headers(engine: &HubSyncEngine) -> impl Iterator<Item = SyncItemHeader> {
    engine
        .list_catalog(Some(SyncKind::Knowledge))
        .into_iter()
        .filter(|header| is_source(&header.meta))
}

/// 同网址已存的文章 id。
pub fn find(engine: &HubSyncEngine, url: &str) -> Option<String> {
    source_headers(engine)
        .find(|header| header.meta["url"].as_str() == Some(url))
        .map(|header| header.id)
}

/// 全部来源文章（不含正文）：`[{ id, revision, title, url, meta }]`。
pub async fn list(engine: &HubSyncEngine) -> Vec<Value> {
    // 入网时先追平目录，列表才包含别的设备刚存的来源。
    let _ = engine.sync_once().await;
    source_headers(engine)
        .map(|header| summary(&header.id, header.revision, &header.meta))
        .collect()
}

/// 一篇来源文章（含正文 `markdown`）；不存在或不是来源时为 `None`。
pub async fn get(engine: &HubSyncEngine, id: &str) -> Result<Option<Value>, String> {
    let item = engine
        .get_item(SyncKind::Knowledge, id)
        .await
        .map_err(|error| error.to_string())?
        .item
        .filter(|item| !item.deleted && is_source(&item.meta));
    Ok(item.map(|item| {
        let mut value = summary(&item.id, item.revision, &item.meta);
        value["markdown"] = item.body["markdown"].clone();
        value
    }))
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
    let mut meta = Map::new();
    merge_meta(&mut meta, extra);
    meta.insert("title".into(), json!(title.trim()));
    meta.insert("folder".into(), json!(FOLDER));
    meta.insert("url".into(), json!(url));
    meta.insert("excerpt".into(), json!(excerpt(markdown)));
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

/// 按版本改一篇来源：给了才改标题 / 正文，`extra` 并进 meta（保留字段不变）。
pub async fn update(
    engine: &HubSyncEngine,
    id: &str,
    base_rev: u64,
    title: Option<&str>,
    markdown: Option<&str>,
    extra: Option<&Map<String, Value>>,
) -> Result<Write, String> {
    let Some(item) = engine
        .get_item(SyncKind::Knowledge, id)
        .await
        .map_err(|error| error.to_string())?
        .item
        .filter(|item| !item.deleted && is_source(&item.meta))
    else {
        return Ok(Err(None));
    };
    if item.revision != base_rev {
        return Ok(Err(Some(item.revision)));
    }
    let (Value::Object(mut meta), Value::Object(mut body)) = (item.meta, item.body) else {
        return Err(format!("{id} 格式错误"));
    };
    merge_meta(&mut meta, extra);
    if let Some(title) = title {
        meta.insert("title".into(), json!(title.trim()));
    }
    if let Some(markdown) = markdown {
        meta.insert("excerpt".into(), json!(excerpt(markdown)));
        body.insert("markdown".into(), json!(markdown));
    }
    // 使用服务端时间，与 `berth knowledge save` 一致。
    meta.remove("updatedAt");
    let result = engine
        .put_item(SyncKind::Knowledge, id, base_rev, Value::Object(meta), Value::Object(body))
        .await
        .map_err(|error| error.to_string())?;
    Ok(write_result(result))
}

/// 按版本删一篇来源（软删除，原件不动）。
pub async fn delete(engine: &HubSyncEngine, id: &str, base_rev: u64) -> Result<Write, String> {
    let _ = engine.sync_once().await;
    let Some(header) = source_headers(engine).find(|header| header.id == id) else {
        return Ok(Err(None));
    };
    if header.revision != base_rev {
        return Ok(Err(Some(header.revision)));
    }
    let result = engine
        .delete_item(SyncKind::Knowledge, id, base_rev)
        .await
        .map_err(|error| error.to_string())?;
    Ok(write_result(result))
}

/// 资料目录里原件的知识库链接 `[文件名](berth://file/<node_id>/<相对路径>[#page=N])`（ADR-003）。
/// `data_dir` 是放组网身份的数据目录；身份不存在时建出来，与入网后用的是同一份，链接入网前后都有效。
pub fn file_link(data_dir: &Path, path: &Path, page: Option<u32>) -> Result<String, String> {
    let root = berth_tool_core::paths::knowledge_files_dir();
    let outside = || format!("{} 不在资料目录 {} 里；先把原件放进去", path.display(), root.display());
    let file = std::fs::canonicalize(path).map_err(|_| outside())?;
    let rel = std::fs::canonicalize(&root)
        .ok()
        .and_then(|root| file.strip_prefix(root).ok().map(ToOwned::to_owned))
        .filter(|rel| !rel.as_os_str().is_empty() && file.is_file())
        .ok_or_else(outside)?;
    let node = NodeIdentity::load_or_create(MeshMembership::identity_path(data_dir))
        .map_err(|error| error.to_string())?
        .node_id();
    let encoded: Vec<String> = rel
        .components()
        .map(|part| encode_segment(&part.as_os_str().to_string_lossy()))
        .collect();
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let anchor = page.filter(|p| *p > 0).map(|p| format!("#page={p}")).unwrap_or_default();
    Ok(format!("[{name}](berth://file/{node}/{}{anchor})", encoded.join("/")))
}

/// 百分号编码路径段：保留 RFC 3986 非保留字符，其余（含空格、括号、中文）按 UTF-8 字节编码，
/// 免得 Markdown 链接被空格或括号截断。
fn encode_segment(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn write_result(result: HubSyncWriteResult) -> Write {
    match result {
        HubSyncWriteResult::Applied { header } => Ok(header.revision),
        HubSyncWriteResult::Conflict { conflict } => Err(Some(conflict.current_rev)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sources_round_trip_and_leave_other_notes_alone() {
        let dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(dir.path(), Default::default()).unwrap();
        // 普通笔记：来源接口看不到、改不了。
        engine
            .put_item(SyncKind::Knowledge, "note_plain", 0, json!({"title": "笔记"}), json!({"markdown": "x"}))
            .await
            .unwrap();

        let status = Map::from_iter([
            ("status".to_owned(), json!("想看")),
            ("folder".to_owned(), json!("别处")),
        ]);
        let id = add(&engine, "https://arxiv.org/abs/1", "论文", "摘要", Some(&status))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(add(&engine, "https://arxiv.org/abs/1", "重复", "", None).await.unwrap(), Err(id.clone()));

        let listed = list(&engine).await;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["meta"]["folder"], FOLDER);
        assert_eq!(listed[0]["meta"]["status"], "想看");

        let read = |id: &str| {
            let id = id.to_owned();
            let engine = &engine;
            async move { get(engine, &id).await.unwrap() }
        };
        assert_eq!(read(&id).await.unwrap()["markdown"], "摘要");
        assert_eq!(read("note_plain").await, None);

        // 改状态与正文：保留字段不被 meta 改写，版本不符不覆盖。
        let done = Map::from_iter([
            ("status".to_owned(), json!("已读")),
            ("url".to_owned(), json!("https://evil")),
        ]);
        assert_eq!(update(&engine, &id, 1, None, Some("读后笔记"), Some(&done)).await.unwrap(), Ok(2));
        assert_eq!(update(&engine, &id, 1, Some("旧"), None, None).await.unwrap(), Err(Some(2)));
        assert_eq!(update(&engine, "note_plain", 1, Some("改"), None, None).await.unwrap(), Err(None));
        let note = read(&id).await.unwrap();
        assert_eq!((note["title"].clone(), note["url"].clone()), (json!("论文"), json!("https://arxiv.org/abs/1")));
        assert_eq!((note["meta"]["status"].clone(), note["markdown"].clone()), (json!("已读"), json!("读后笔记")));

        assert_eq!(delete(&engine, "note_plain", 1).await.unwrap(), Err(None));
        assert_eq!(delete(&engine, &id, 1).await.unwrap(), Err(Some(2)));
        assert_eq!(delete(&engine, &id, 2).await.unwrap(), Ok(3));
        assert!(list(&engine).await.is_empty());
        assert_eq!(engine.list_catalog(Some(SyncKind::Knowledge)).len(), 1);
    }
}
