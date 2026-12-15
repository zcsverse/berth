//! knowledge@1（权限 `knowledge`）：知识库「来源」主题下的文章，只认这个主题，不碰其他笔记。
//! - `findSource(url)` → `{id} | null`
//! - `addSource({url, title, markdown, meta?})` → `{id}`（同 url 已存在为 `conflict`，`data.id` 指向它）
//! - `listSources()` → `[{id, revision, title, url, meta}]`（不含正文）
//! - `getSource(id)` → `{id, revision, title, url, meta, markdown} | null`
//! - `updateSource({id, baseRev, title?, markdown?, meta?})` → `{id, revision}`
//! - `deleteSource({id, baseRev})` → `{id, revision}`
//! - `filesDir()` → 本机资料目录（原件只留在各设备，不进 Hub）
//! - `fileLink(path, page?)` → `[文件名](berth://file/…)`，`path` 是资料目录里的文件（绝对路径或相对资料目录）
//!
//! 改、删带 `baseRev`：版本不符为 `conflict`（`data.revision` 是当前版本），不存在或不是来源为 `not-found`。
//! `meta` 并入文章属性，`title` / `folder` / `url` / `excerpt` 由宿主维护，传了也不改。
//! 未入网写本机库、入网后写 Hub（ADR-003）。
//!
//! 实现由运行脚本的一方注入（[`set_knowledge`]）：berth-cli 的 `tools run|call` 与 GUI 各注册一次。
//! 没注入就是 `unsupported`。

use std::io;
use std::path::Path;
use std::sync::OnceLock;

use serde_json::{json, Map, Value};

use crate::rpc::{opt_str_param, str_param, ApiError, ApiResult, Host, Reason};

/// 改、删的结果：`Ok(新版本号)`；`Err(Some(当前版本号))` 为版本冲突；`Err(None)` 为不存在或不是来源。
pub type SourceWrite = Result<u64, Option<u64>>;

type FindSource = dyn Fn(&str) -> io::Result<Option<String>> + Send + Sync;
/// `Ok(Ok(新 id))`，同 url 已有为 `Ok(Err(已有 id))`。
type AddSource =
    dyn Fn(&str, &str, &str, Option<&Map<String, Value>>) -> io::Result<Result<String, String>> + Send + Sync;
type ListSources = dyn Fn() -> io::Result<Vec<Value>> + Send + Sync;
type GetSource = dyn Fn(&str) -> io::Result<Option<Value>> + Send + Sync;
/// `(id, baseRev, title, markdown, meta)`。
type UpdateSource = dyn Fn(&str, u64, Option<&str>, Option<&str>, Option<&Map<String, Value>>) -> io::Result<SourceWrite>
    + Send
    + Sync;
type DeleteSource = dyn Fn(&str, u64) -> io::Result<SourceWrite> + Send + Sync;
/// `Ok(Ok(链接))`；文件不在资料目录里为 `Ok(Err(原因))`。
type FileLink = dyn Fn(&Path, Option<u32>) -> io::Result<Result<String, String>> + Send + Sync;

/// 知识库「来源」的操作。
pub struct KnowledgeHost {
    pub find_source: Box<FindSource>,
    pub add_source: Box<AddSource>,
    pub list_sources: Box<ListSources>,
    pub get_source: Box<GetSource>,
    pub update_source: Box<UpdateSource>,
    pub delete_source: Box<DeleteSource>,
    pub file_link: Box<FileLink>,
}

static KNOWLEDGE: OnceLock<KnowledgeHost> = OnceLock::new();

/// 注入知识库实现；进程内只生效第一次。
pub fn set_knowledge(host: KnowledgeHost) {
    let _ = KNOWLEDGE.set(host);
}

fn meta_param(params: &Value) -> Result<Option<&Map<String, Value>>, ApiError> {
    match &params["meta"] {
        Value::Null => Ok(None),
        Value::Object(meta) => Ok(Some(meta)),
        _ => Err(ApiError::invalid("meta must be an object")),
    }
}

fn rev_param(params: &Value) -> Result<u64, ApiError> {
    params["baseRev"]
        .as_u64()
        .filter(|rev| *rev > 0)
        .ok_or_else(|| ApiError::invalid("baseRev must be a positive integer"))
}

fn written(id: &str, result: SourceWrite) -> ApiResult {
    match result {
        Ok(revision) => Ok(json!({ "id": id, "revision": revision })),
        Err(Some(current)) => Err(ApiError::new(
            Reason::Conflict,
            format!("{id} is at revision {current}"),
        )
        .with_data(json!({ "revision": current }))),
        Err(None) => Err(ApiError::new(Reason::NotFound, format!("{id} is not a source"))),
    }
}

pub fn call(_host: &Host, name: &str, params: &Value) -> Option<ApiResult> {
    if !matches!(
        name,
        "findSource"
            | "addSource"
            | "listSources"
            | "getSource"
            | "updateSource"
            | "deleteSource"
            | "filesDir"
            | "fileLink"
    ) {
        return None;
    }
    if name == "filesDir" {
        return Some(Ok(json!(berth_tool_core::paths::knowledge_files_dir())));
    }
    Some((|| {
        let knowledge = KNOWLEDGE
            .get()
            .ok_or_else(|| ApiError::new(Reason::Unsupported, "knowledge is not available here"))?;
        let io = |error| ApiError::io("knowledge", error);
        match name {
            "findSource" => {
                let found = (knowledge.find_source)(str_param(params, "url")?).map_err(io)?;
                Ok(found.map_or(Value::Null, |id| json!({ "id": id })))
            }
            "addSource" => {
                let url = str_param(params, "url")?;
                let (title, markdown) = (str_param(params, "title")?, str_param(params, "markdown")?);
                match (knowledge.add_source)(url, title, markdown, meta_param(params)?).map_err(io)? {
                    Ok(id) => Ok(json!({ "id": id })),
                    Err(existing) => Err(ApiError::new(
                        Reason::Conflict,
                        format!("{existing} already has this url"),
                    )
                    .with_data(json!({ "id": existing }))),
                }
            }
            "listSources" => Ok(Value::Array((knowledge.list_sources)().map_err(io)?)),
            "getSource" => Ok((knowledge.get_source)(str_param(params, "id")?)
                .map_err(io)?
                .unwrap_or(Value::Null)),
            "updateSource" => {
                let id = str_param(params, "id")?;
                let result = (knowledge.update_source)(
                    id,
                    rev_param(params)?,
                    opt_str_param(params, "title")?,
                    opt_str_param(params, "markdown")?,
                    meta_param(params)?,
                )
                .map_err(io)?;
                written(id, result)
            }
            "fileLink" => {
                let page = match &params["page"] {
                    Value::Null => None,
                    value => Some(
                        value
                            .as_u64()
                            .and_then(|page| u32::try_from(page).ok())
                            .filter(|page| *page > 0)
                            .ok_or_else(|| ApiError::invalid("page must be a positive integer"))?,
                    ),
                };
                let path = berth_tool_core::paths::knowledge_files_dir().join(str_param(params, "path")?);
                (knowledge.file_link)(&path, page)
                    .map_err(io)?
                    .map(Value::String)
                    .map_err(ApiError::invalid)
            }
            _ => {
                let id = str_param(params, "id")?;
                written(id, (knowledge.delete_source)(id, rev_param(params)?).map_err(io)?)
            }
        }
    })())
}
