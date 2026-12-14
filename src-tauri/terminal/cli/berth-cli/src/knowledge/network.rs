//! 人和 Agent 读写同一个 knowledge 资源：入网读写 Hub，未入网读写本机库（ADR-003），不回退到项目 Markdown。
use crate::{CliError, KnowledgeCommand};
use berth_mesh::{
    protocol::{SyncItemHeader, SyncKind},
    HubSyncEngine, HubSyncWriteResult,
};
use serde_json::{json, Value};

pub(crate) fn open() -> Result<HubSyncEngine, CliError> {
    let dir = crate::hub::resolve_client_data_dir(None)?;
    HubSyncEngine::open(&dir, Default::default()).map_err(CliError::from_runtime)
}

pub(crate) fn dispatch(command: &KnowledgeCommand) -> Result<(), CliError> {
    if let KnowledgeCommand::Link { path, page } = command {
        println!("{}", source_link(path, *page)?);
        return Ok(());
    }
    let engine = open()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(CliError::from_runtime)?;
    runtime
        .block_on(run(&engine, command))
        .map_err(CliError::from_runtime)
}

async fn run(engine: &HubSyncEngine, command: &KnowledgeCommand) -> Result<(), String> {
    match command {
        KnowledgeCommand::Search {
            query,
            note_type,
            limit,
            json,
        } => {
            let hits = search(engine, &query.join(" "), note_type.as_deref(), *limit).await?;
            if *json {
                super::print_json(&json!({"hits":hits}))?;
            } else {
                let mut output = String::new();
                for hit in hits {
                    let row = format!(
                        "{} [{} v{}] {}\n",
                        hit["title"].as_str().unwrap_or_default(),
                        hit["id"].as_str().unwrap_or_default(),
                        hit["revision"],
                        super::clip(hit["excerpt"].as_str().unwrap_or_default(), 60)
                    );
                    if output.len() + row.len() > super::SEARCH_BUDGET {
                        break;
                    }
                    output.push_str(&row);
                }
                print!("{output}");
            }
        }
        KnowledgeCommand::Show { name, links, json } => {
            if *links {
                return Err("组网知识库不提供项目双链视图".into());
            }
            let value = show(engine, &name.join(" ")).await?;
            if *json {
                super::print_json(&value)?;
            } else {
                println!("{}", value["body"].as_str().unwrap_or_default());
            }
        }
        KnowledgeCommand::Save {
            title,
            id,
            base_rev,
        } => {
            let markdown = std::io::read_to_string(std::io::stdin()).map_err(|e| e.to_string())?;
            let applied = save(engine, id.as_deref(), *base_rev, title, &markdown).await?;
            super::print_json(&applied)?;
        }
        KnowledgeCommand::Delete { id, base_rev } => {
            super::print_json(&delete(engine, id, *base_rev).await?)?;
        }
        KnowledgeCommand::Link { .. } | KnowledgeCommand::Digest { .. } => {}
    }
    Ok(())
}

/// 原件链接 `[文件名](berth://file/<node_id>/<资料目录内相对路径>[#page=N])`（ADR-003）。
/// 身份不存在时建出来，与入网后用的是同一份，链接入网前后都有效。
fn source_link(path: &std::path::Path, page: Option<u32>) -> Result<String, CliError> {
    let root = berth_tool_core::paths::knowledge_files_dir();
    let outside = || {
        CliError::user(format!(
            "{} 不在资料目录 {} 里；先把原件放进去",
            path.display(),
            root.display()
        ))
    };
    let file = std::fs::canonicalize(path).map_err(|_| outside())?;
    let rel = std::fs::canonicalize(&root)
        .ok()
        .and_then(|root| file.strip_prefix(root).ok().map(ToOwned::to_owned))
        .filter(|rel| !rel.as_os_str().is_empty() && file.is_file())
        .ok_or_else(outside)?;
    let dir = crate::hub::resolve_client_data_dir(None)?;
    let node = berth_mesh::NodeIdentity::load_or_create(berth_mesh::MeshMembership::identity_path(&dir))
        .map_err(CliError::from_runtime)?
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

pub(crate) async fn search(
    engine: &HubSyncEngine,
    query: &str,
    note_type: Option<&str>,
    limit: usize,
) -> Result<Vec<Value>, String> {
    crate::hub::refresh_text_cache(engine).await?;
    let hits = engine.search_knowledge(query)
        .into_iter().rev()
        .filter(|h| note_type.is_none_or(|t| h.meta["type"].as_str() == Some(t) || h.meta["folder"].as_str() == Some(t)))
        .take(limit)
        .map(|h| json!({"id": h.id, "revision":h.revision,"title":h.meta["title"],"excerpt":h.meta["excerpt"]}))
        .collect();
    Ok(hits)
}

fn resolve(headers: &[SyncItemHeader], name: &str) -> Result<String, String> {
    if headers.iter().any(|h| h.id == name) {
        return Ok(name.to_owned());
    }
    let mut matching = headers
        .iter()
        .filter(|h| h.meta["title"].as_str() == Some(name));
    let first = matching
        .next()
        .ok_or_else(|| format!("未找到笔记 {name}"))?;
    if matching.next().is_some() {
        return Err("存在同名笔记，请用搜索结果中的 id".into());
    }
    Ok(first.id.clone())
}

pub(crate) async fn show(engine: &HubSyncEngine, name: &str) -> Result<Value, String> {
    crate::hub::refresh_text_cache(engine).await?;
    let headers = engine.list_catalog(Some(SyncKind::Knowledge));
    let id = resolve(&headers, name)?;
    let item = engine
        .get_item(SyncKind::Knowledge, &id)
        .await
        .map_err(|e| e.to_string())?
        .item
        .filter(|n| !n.deleted)
        .ok_or("笔记不存在")?;
    Ok(
        json!({"id":item.id,"revision":item.revision,"title":item.meta["title"],"body":item.body["markdown"]}),
    )
}

pub(crate) async fn save(
    engine: &HubSyncEngine,
    id: Option<&str>,
    base_rev: Option<u64>,
    title: &str,
    markdown: &str,
) -> Result<Value, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("标题不能为空".into());
    }
    engine.sync_once().await.map_err(|e| e.to_string())?;
    let (id, rev, mut meta, mut body) = match (id, base_rev) {
        (None, None) => (
            format!("note_{}", uuid::Uuid::new_v4()),
            0,
            json!({"tags":[]}),
            json!({}),
        ),
        (Some(id), Some(rev)) if rev > 0 => {
            let item = engine
                .get_item(SyncKind::Knowledge, id)
                .await
                .map_err(|e| e.to_string())?
                .item
                .filter(|n| !n.deleted)
                .ok_or("笔记不存在")?;
            if item.revision != rev {
                return Err(format!("版本冲突，当前版本 {}", item.revision));
            }
            if !item.meta.is_object() || !item.body.is_object() {
                return Err("笔记格式错误".into());
            }
            (id.to_owned(), rev, item.meta, item.body)
        }
        _ => return Err("修改需要同时提供 id 和 baseRev".into()),
    };
    meta["title"] = json!(title);
    meta["excerpt"] = json!(markdown.chars().take(200).collect::<String>());
    // 使用服务端时间，避免编辑后仍按原记录的创建时间排序。
    if let Some(m) = meta.as_object_mut() {
        m.remove("updatedAt");
    }
    body["markdown"] = json!(markdown);
    let result = engine
        .put_item(SyncKind::Knowledge, &id, rev, meta, body)
        .await
        .map_err(|e| e.to_string())?;
    mutation_result(result)
}

pub(crate) async fn delete(
    engine: &HubSyncEngine,
    id: &str,
    base_rev: u64,
) -> Result<Value, String> {
    if id.trim().is_empty() || base_rev == 0 {
        return Err("删除需要 id 和已读版本号".into());
    }
    engine.sync_once().await.map_err(|e| e.to_string())?;
    let result = engine
        .delete_item(SyncKind::Knowledge, id, base_rev)
        .await
        .map_err(|e| e.to_string())?;
    mutation_result(result)
}

fn mutation_result(result: HubSyncWriteResult) -> Result<Value, String> {
    match result {
        HubSyncWriteResult::Applied { header } => {
            Ok(json!({"id":header.id,"revision":header.revision}))
        }
        HubSyncWriteResult::Conflict { conflict } => {
            Err(format!("版本冲突，当前版本 {}", conflict.current_rev))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_title_requires_an_id() {
        let make = |id: &str| SyncItemHeader {
            id: id.to_owned(),
            kind: SyncKind::Knowledge,
            revision: 1,
            seq: 1,
            meta: json!({"title":"文档"}),
            updated_at: 0,
            updated_by: "owner".to_owned(),
            deleted: false,
        };
        let notes = [make("a"), make("b")];
        assert!(resolve(&notes, "文档").is_err());
        assert_eq!(resolve(&notes, "b").unwrap(), "b");
        assert_eq!(resolve(&notes[..1], "文档").unwrap(), "a");
    }
}
