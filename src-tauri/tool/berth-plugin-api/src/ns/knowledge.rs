//! knowledge@1（权限 `knowledge`）：知识库「来源」。`findSource(url)` → `{id} | null`，
//! `addSource({url, title, markdown, meta?})` → `{id}`（同 url 已存在为 `conflict`，`data.id` 指向它）。
//! 来源是知识库「来源」主题下的文章，未入网写本机库、入网后写 Hub（ADR-003）。
//!
//! 实现由运行脚本的一方注入（[`set_knowledge`]）：berth-cli 的 `tools run|call` 与 GUI 各注册一次。
//! 没注入就是 `unsupported`。

use std::io;
use std::sync::OnceLock;

use serde_json::{json, Map, Value};

use crate::rpc::{str_param, ApiError, ApiResult, Host, Reason};

type FindSource = dyn Fn(&str) -> io::Result<Option<String>> + Send + Sync;
/// `Ok(Ok(新 id))`，同 url 已有为 `Ok(Err(已有 id))`。
type AddSource =
    dyn Fn(&str, &str, &str, Option<&Map<String, Value>>) -> io::Result<Result<String, String>> + Send + Sync;

/// 知识库「来源」的两个操作。
pub struct KnowledgeHost {
    pub find_source: Box<FindSource>,
    pub add_source: Box<AddSource>,
}

static KNOWLEDGE: OnceLock<KnowledgeHost> = OnceLock::new();

/// 注入知识库实现；进程内只生效第一次。
pub fn set_knowledge(host: KnowledgeHost) {
    let _ = KNOWLEDGE.set(host);
}

pub fn call(_host: &Host, name: &str, params: &Value) -> Option<ApiResult> {
    if !matches!(name, "findSource" | "addSource") {
        return None;
    }
    Some((|| {
        let url = str_param(params, "url")?;
        let source = if name == "addSource" {
            if !(params["meta"].is_null() || params["meta"].is_object()) {
                return Err(ApiError::invalid("meta must be an object"));
            }
            Some((str_param(params, "title")?, str_param(params, "markdown")?))
        } else {
            None
        };
        let knowledge = KNOWLEDGE
            .get()
            .ok_or_else(|| ApiError::new(Reason::Unsupported, "knowledge is not available here"))?;
        let io = |error| ApiError::io("knowledge", error);
        let Some((title, markdown)) = source else {
            let found = (knowledge.find_source)(url).map_err(io)?;
            return Ok(found.map_or(Value::Null, |id| json!({ "id": id })));
        };
        match (knowledge.add_source)(url, title, markdown, params["meta"].as_object()).map_err(io)? {
            Ok(id) => Ok(json!({ "id": id })),
            Err(existing) => Err(ApiError::new(
                Reason::Conflict,
                format!("{existing} already has this url"),
            )
            .with_data(json!({ "id": existing }))),
        }
    })())
}
