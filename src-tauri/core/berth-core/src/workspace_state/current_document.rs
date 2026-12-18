//! 阅读区当前文档的工作区快照：查看器登记身份与可选正文，终端 Agent 经
//! `berth_workspace_context` 按需读取；没有正文时宿主从源文件抽取有界文本。
//! 结果保留原路径，Agent 可用自己的文件工具深读，不经 MCP 传大块二进制。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berth_control_proto::{
    excerpt_tail, WorkspaceContextParams, WorkspaceContextRead, WorkspaceDocumentParams,
    WorkspaceDocumentRange, WorkspaceDocumentResult, DEFAULT_EXCERPT_BYTES, DEFAULT_EXCERPT_LINES,
    DEFAULT_SEARCH_MATCHES, MAX_EXCERPT_BYTES, MAX_SEARCH_MATCHES,
};

use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Maximum text sent from a browser/editor snapshot into the backend store.
/// This is intentionally smaller than the MCP frame limit: the context store
/// is updated from UI events and must not become an unbounded memory sink.
pub const MAX_CONTEXT_SNAPSHOT_CHARS: usize = 512 * 1024;

/// 单次抽取（PDF、Office）的正文上限。
pub const MAX_DOCUMENT_CONTENT_CHARS: usize = 256 * 1024;
/// 工作区按需读源文件的上限：整份读入才能给出真实行数，正文仍只保留尾部窗口。
const MAX_WORKSPACE_SOURCE_BYTES: usize = 16 * 1024 * 1024;

const OFFICE_MAX_LINES: &str = "12000";
const EXTRACTOR_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_EXTRACTOR_STDERR_BYTES: u64 = 16 * 1024;
/// 轻量大纲最多返回的条目数。
const MAX_OUTLINE_ITEMS: usize = 40;
/// 单条大纲标题的最大字符数。
const MAX_OUTLINE_LABEL_CHARS: usize = 120;
/// `metadata` 中直接内联短选区预览的最大字符数。
const MAX_SELECTION_PREVIEW_CHARS: usize = 300;
/// 版本级解析缓存容量（LRU）。
const MAX_PARSE_CACHE_ENTRIES: usize = 8;
/// 关键词搜索命中行的前后上下文行数。
const SEARCH_CONTEXT_RADIUS: usize = 2;
/// 探测未知二进制文件的前缀字节数。
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
/// 非文档面板的默认提示说明。
const NON_DOCUMENT_NOTE: &str = "The active workspace tab is not a document panel.";

/// A location hint supplied by a viewer (line range, page number, or an
/// application-specific DOM/path locator).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentDocumentSelection {
    pub text: String,
    #[serde(default)]
    pub location: Option<String>,
}

/// UI-to-backend registration payload.  A single shape is used for text,
/// markdown/html, PDF, Office, image, diff, and live web documents.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCurrentDocumentContextRequest {
    /// 清空工作区当前文档（关闭 tab、切到非文件视图时显式清掉，避免残留）。
    #[serde(default)]
    pub clear: bool,
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub mime: Option<String>,
    /// Optional frontend snapshot.  It is used for unsaved editors and live
    /// WebView/PDF text that is not available from the backend process.
    #[serde(default)]
    pub content: Option<String>,
    /// Explicitly discard a previous snapshot when the current viewer has no
    /// replacement body. `content: null` alone remains backward-compatible
    /// with metadata-only updates from older clients.
    #[serde(default)]
    pub clear_content: bool,
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub selection: Option<CurrentDocumentSelection>,
    /// `selection: null` normally means "not supplied" for backward
    /// compatibility; this flag makes a deliberate clear unambiguous.
    #[serde(default)]
    pub clear_selection: bool,
    /// 上报的前端实例；配合 `client_hidden` 防止后台页面改写前台页面的状态。
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub client_hidden: bool,
    #[serde(default)]
    pub client_focused: bool,
}

/// 查看器给出的定位：文本行号、PDF 页码，或查看器自定义定位（Office 路径、DOM 元素等）。
enum WorkspaceSpan {
    Lines { start: u64, end: u64 },
    Page(u64),
    Other(String),
}

impl WorkspaceSpan {
    /// `N:M` 为行号，`page:N` 为页码，其余原样保留（有界）。
    fn parse(location: Option<String>) -> Result<Option<Self>, &'static str> {
        let Some(location) = location.filter(|l| !l.trim().is_empty()) else {
            return Ok(None);
        };
        if let Some(page) = location.strip_prefix("page:") {
            return page
                .parse::<u64>()
                .ok()
                .filter(|page| *page > 0)
                .map(|page| Some(Self::Page(page)))
                .ok_or("invalid workspace selection page");
        }
        if let Some((a, b)) = location.split_once(':') {
            if let (Ok(start), Ok(end)) = (a.parse::<u64>(), b.parse::<u64>()) {
                return (start > 0 && start <= end)
                    .then_some(Some(Self::Lines { start, end }))
                    .ok_or("invalid workspace selection range");
            }
        }
        if location.len() > 512 {
            return Err("workspace selection location is too long");
        }
        Ok(Some(Self::Other(location)))
    }

    fn to_json(&self) -> serde_json::Value {
        match self {
            Self::Lines { start, end } => serde_json::json!({"startLine": start, "endLine": end}),
            Self::Page(page) => serde_json::json!({"page": page}),
            Self::Other(location) => serde_json::json!({"location": location}),
        }
    }
}

/// 选区来自查看器而非磁盘；保留半行原文，不按行号重建。
struct WorkspaceSelection {
    span: Option<WorkspaceSpan>,
    text: String,
    truncated: bool,
}

impl WorkspaceSelection {
    fn parse(selection: CurrentDocumentSelection) -> Result<Self, &'static str> {
        let span = WorkspaceSpan::parse(selection.location)?;
        let mut text = selection.text;
        if text.trim().is_empty() {
            return Err("invalid workspace selection text");
        }
        if let Some(WorkspaceSpan::Lines { start, end }) = span {
            if workspace_line_count(&text) != end - start + 1 {
                return Err("invalid workspace selection text");
            }
        }
        let mut limit = text
            .split_inclusive('\n')
            .take(DEFAULT_EXCERPT_LINES as usize)
            .map(str::len)
            .sum::<usize>()
            .min(DEFAULT_EXCERPT_BYTES);
        while !text.is_char_boundary(limit) {
            limit -= 1;
        }
        let truncated = text.len() > limit;
        text.truncate(limit);
        text.shrink_to_fit();
        Ok(Self {
            span,
            text,
            truncated,
        })
    }
}

/// 文档的身份描述，与查看器类型无关。
pub(crate) struct WorkspaceMeta {
    pub kind: String,
    pub title: String,
    pub mime: Option<String>,
    pub url: Option<String>,
}

/// 轻量文档大纲条目（1-based 行号与截断后的标题文本）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct WorkspaceOutlineItem {
    pub label: String,
    pub line: u64,
}

/// 版本级解析缓存键：同一文档与同一修订号不重复解析正文和大纲。
#[derive(Debug, Clone, PartialEq, Eq)]
struct ParseCacheKey {
    doc_key: String,
    revision: String,
}

/// 缓存的正文与大纲解析结果。
#[derive(Debug, Clone)]
struct CachedParsedDocument {
    content: Option<String>,
    input_truncated: bool,
    note: Option<String>,
    outline: Vec<WorkspaceOutlineItem>,
    file_size: Option<u64>,
}

/// 小容量 LRU 解析缓存（最多 [`MAX_PARSE_CACHE_ENTRIES`] 条）。
#[derive(Default)]
struct WorkspaceParseCache {
    entries: VecDeque<(ParseCacheKey, CachedParsedDocument)>,
    hits: u64,
    misses: u64,
}

impl WorkspaceParseCache {
    fn get(&mut self, key: &ParseCacheKey) -> Option<CachedParsedDocument> {
        if let Some(pos) = self.entries.iter().position(|(k, _)| k == key) {
            self.hits = self.hits.saturating_add(1);
            let entry = self.entries.remove(pos)?;
            let value = entry.1.clone();
            self.entries.push_back(entry);
            Some(value)
        } else {
            self.misses = self.misses.saturating_add(1);
            None
        }
    }

    fn put(&mut self, key: ParseCacheKey, value: CachedParsedDocument) {
        if let Some(pos) = self.entries.iter().position(|(k, _)| k == &key) {
            self.entries.remove(pos);
        }
        if self.entries.len() >= MAX_PARSE_CACHE_ENTRIES {
            self.entries.pop_front();
        }
        self.entries.push_back((key, value));
    }
}

/// 无文本快照的文档在首次读取时按类型抽取：文本读盘、PDF/Office 走现有抽取器。
pub(crate) struct WorkspaceExtraction {
    pub revision: u64,
    pub path: String,
    pub kind: String,
    pub editor_revision: Option<String>,
}

struct WorkspaceDocument {
    kind: String,
    title: String,
    mime: Option<String>,
    url: Option<String>,
    /// `false`：尚无正文快照，读取时由宿主抽取；抽取失败的原因记在 `note`。
    has_body: bool,
    note: Option<String>,
    editor_revision: Option<String>,
    selection: Option<WorkspaceSelection>,
    outline: Vec<WorkspaceOutlineItem>,
    file_size: Option<u64>,
    context_id: uuid::Uuid,
    source_path: String,
    content: String,
    input_truncated: bool,
    available_start_line: u64,
    first_line_complete: bool,
    total_lines: u64,
    committed_at_ms: u64,
    revision: u64,
}

struct WorkspaceDocumentState {
    current: Option<WorkspaceDocument>,
    revision: u64,
    scope: uuid::Uuid,
}

impl Default for WorkspaceDocumentState {
    fn default() -> Self {
        Self {
            current: None,
            revision: 0,
            scope: uuid::Uuid::new_v4(),
        }
    }
}

/// 只读失败不触发磁盘回退，也不保留历史快照以满足旧引用。
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceDocumentReadError {
    #[error("{0}")]
    InvalidParams(&'static str),
    #[error("no unique visible text document is available")]
    NotFound,
    #[error("workspace snapshot changed; read the current document again")]
    StaleSnapshot,
    #[error("line {requested} is unavailable; buffered tail starts at line {available_start_line} (first line complete: {first_line_complete}), total lines: {total_lines}")]
    RangeUnavailable {
        requested: u64,
        available_start_line: u64,
        first_line_complete: bool,
        total_lines: u64,
    },
}

fn workspace_line_count(text: &str) -> u64 {
    text.split_inclusive('\n').count().max(1) as u64
}

/// 阅读区当前文档；只有一份工作区快照。
#[derive(Default)]
pub struct CurrentDocumentContextStore {
    workspace: std::sync::RwLock<WorkspaceDocumentState>,
    parse_cache: std::sync::Mutex<WorkspaceParseCache>,
}

impl CurrentDocumentContextStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// 提交编辑器缓冲快照，包括未修改与空内容，不读取磁盘。
    pub async fn set_workspace(&self, source_path: String, content: String) {
        let meta = WorkspaceMeta {
            kind: "text".into(),
            title: String::new(),
            mime: None,
            url: None,
        };
        self.commit_workspace(source_path, meta, Some(content), None, None);
    }

    /// 增量只能改同一份编辑器缓冲的选区；不推进正文快照版本。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn update_workspace(
        &self,
        path: String,
        meta: WorkspaceMeta,
        content: Option<String>,
        clear_content: bool,
        revision: Option<String>,
        selection: Option<CurrentDocumentSelection>,
        clear_selection: bool,
    ) -> Result<(), WorkspaceDocumentReadError> {
        use WorkspaceDocumentReadError::{InvalidParams, StaleSnapshot};
        if revision
            .as_ref()
            .is_some_and(|s| s.trim().is_empty() || s.len() > 256)
            || (clear_selection && selection.is_some())
        {
            return Err(InvalidParams("invalid workspace revision or selection"));
        }
        let selection = selection
            .map(WorkspaceSelection::parse)
            .transpose()
            .map_err(InvalidParams)?;
        // 带正文、明确声明「无快照，由宿主读源文件」、非文档面板，或无本地路径虚拟视图元数据提交时整篇提交。
        if content.is_some()
            || clear_content
            || meta.kind == "non-document"
            || (path.is_empty() && selection.is_none() && !clear_selection)
        {
            self.commit_workspace(path, meta, content, revision, selection);
            return Ok(());
        }
        if revision.is_none() || (selection.is_none() && !clear_selection) {
            return Err(InvalidParams(
                "selection update requires a revision and explicit selection state",
            ));
        }
        let mut workspace = self.workspace.write().expect("workspace document lock");
        let current = workspace
            .current
            .as_mut()
            .filter(|doc| {
                doc.source_path == path
                    && doc.kind == meta.kind
                    && doc.url == meta.url
                    && doc.editor_revision == revision
            })
            .ok_or(StaleSnapshot)?;
        current.selection = selection;
        current.context_id = uuid::Uuid::new_v4();
        Ok(())
    }

    fn commit_workspace(
        &self,
        source_path: String,
        meta: WorkspaceMeta,
        content: Option<String>,
        editor_revision: Option<String>,
        selection: Option<WorkspaceSelection>,
    ) {
        let is_non_document = meta.kind == "non-document";
        let has_body = !is_non_document && content.is_some();
        let body = WorkspaceBody::new(if is_non_document {
            String::new()
        } else {
            content.unwrap_or_default()
        });
        let outline = if has_body {
            self.resolve_outline_cached(
                &meta.kind,
                &source_path,
                meta.url.as_deref(),
                &meta.title,
                editor_revision.as_deref(),
                &body.content,
                body.available_start_line,
            )
        } else {
            Vec::new()
        };
        let note = if is_non_document {
            Some(NON_DOCUMENT_NOTE.to_owned())
        } else if source_path.is_empty() && !has_body {
            Some("No text snapshot is available for this view.".to_owned())
        } else {
            None
        };
        let committed_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let mut workspace = self.workspace.write().expect("workspace document lock");
        workspace.revision = workspace.revision.saturating_add(1);
        workspace.current = Some(WorkspaceDocument {
            kind: meta.kind,
            title: meta.title,
            mime: meta.mime,
            url: meta.url,
            has_body,
            note,
            editor_revision,
            selection,
            outline,
            file_size: None,
            context_id: uuid::Uuid::new_v4(),
            source_path,
            content: body.content,
            input_truncated: body.input_truncated,
            available_start_line: body.available_start_line,
            first_line_complete: body.first_line_complete,
            total_lines: body.total_lines,
            committed_at_ms,
            revision: workspace.revision,
        });
    }

    /// 带正文提交时按 `(doc_key, revision)` 复用已提取的大纲，避免同版本重复扫描。
    #[allow(clippy::too_many_arguments)]
    fn resolve_outline_cached(
        &self,
        kind: &str,
        source_path: &str,
        url: Option<&str>,
        title: &str,
        editor_revision: Option<&str>,
        content: &str,
        available_start_line: u64,
    ) -> Vec<WorkspaceOutlineItem> {
        let Some(rev) = editor_revision else {
            return extract_outline(kind, source_path, content, available_start_line);
        };
        let Some(doc_key) = workspace_cache_doc_key(kind, source_path, url, title) else {
            return extract_outline(kind, source_path, content, available_start_line);
        };
        let key = ParseCacheKey {
            doc_key,
            revision: rev.to_owned(),
        };
        if let Some(cached) = self.parse_cache.lock().expect("parse cache lock").get(&key) {
            return cached.outline;
        }
        let outline = extract_outline(kind, source_path, content, available_start_line);
        self.parse_cache.lock().expect("parse cache lock").put(
            key,
            CachedParsedDocument {
                content: None,
                input_truncated: false,
                note: None,
                outline: outline.clone(),
                file_size: None,
            },
        );
        outline
    }

    /// 返回需要抽取正文的当前文档；已抽取、已失败、非文档面板或无本地路径的虚拟视图不再触发读盘抽取。
    pub(crate) fn workspace_extraction(&self) -> Option<WorkspaceExtraction> {
        let workspace = self.workspace.read().expect("workspace document lock");
        let doc = workspace.current.as_ref()?;
        (!doc.has_body
            && doc.note.is_none()
            && doc.kind != "non-document"
            && !doc.source_path.is_empty())
        .then(|| WorkspaceExtraction {
            revision: doc.revision,
            path: doc.source_path.clone(),
            kind: doc.kind.clone(),
            editor_revision: doc.editor_revision.clone(),
        })
    }

    /// 抽取在锁外完成；优先命中 `(doc_key, revision)` 解析缓存，避免同版本重复读盘/子进程抽取。
    /// 只有文档仍是发起时那一版才写回；不推进快照版本：正文来自同一份源。
    pub(crate) async fn extract_workspace(&self, job: WorkspaceExtraction) {
        if job.path.is_empty() {
            return;
        }
        let file_meta = tokio::fs::metadata(&job.path).await.ok();
        let file_size = file_meta.as_ref().map(|m| m.len());
        let cache_rev = job.editor_revision.clone().or_else(|| {
            file_meta.as_ref().map(|m| {
                let mtime_ns = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                format!("fs:{}:{mtime_ns}", m.len())
            })
        });
        let cache_key = cache_rev.map(|revision| ParseCacheKey {
            doc_key: format!("{}:{}", job.kind, job.path),
            revision,
        });

        let cached = cache_key.as_ref().and_then(|key| {
            self.parse_cache
                .lock()
                .expect("parse cache lock")
                .get(key)
        });

        let (content, truncated, note, cached_outline, resolved_size) = if let Some(entry) = cached
        {
            (
                entry.content,
                entry.input_truncated,
                entry.note,
                Some(entry.outline),
                entry.file_size.or(file_size),
            )
        } else {
            let (content, truncated, note) = extract_from_path(&job.path, &job.kind).await;
            let outline = content.as_deref().map(|text| {
                let body = WorkspaceBody::new(text.to_owned());
                extract_outline(&job.kind, &job.path, &body.content, body.available_start_line)
            });
            if let Some(key) = cache_key {
                self.parse_cache.lock().expect("parse cache lock").put(
                    key,
                    CachedParsedDocument {
                        content: content.clone(),
                        input_truncated: truncated,
                        note: note.clone(),
                        outline: outline.clone().unwrap_or_default(),
                        file_size,
                    },
                );
            }
            (content, truncated, note, outline, file_size)
        };

        let mut workspace = self.workspace.write().expect("workspace document lock");
        let Some(doc) = workspace
            .current
            .as_mut()
            .filter(|doc| doc.revision == job.revision && !doc.has_body)
        else {
            return;
        };
        doc.file_size = resolved_size;
        match content {
            Some(content) => {
                let body = WorkspaceBody::new(content);
                let outline = cached_outline.unwrap_or_else(|| {
                    extract_outline(&doc.kind, &doc.source_path, &body.content, body.available_start_line)
                });
                doc.has_body = true;
                doc.content = body.content;
                doc.input_truncated = body.input_truncated || truncated;
                doc.available_start_line = body.available_start_line;
                doc.first_line_complete = body.first_line_complete;
                doc.total_lines = body.total_lines;
                doc.outline = outline;
                doc.note = note;
            }
            None => {
                doc.note = Some(note.unwrap_or_else(|| "no readable text".into()));
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn parse_cache_stats(&self) -> (u64, u64, usize) {
        let cache = self.parse_cache.lock().expect("parse cache lock");
        (cache.hits, cache.misses, cache.entries.len())
    }
}

/// 正文快照只保留尾部 [`MAX_CONTEXT_SNAPSHOT_CHARS`]，并记录可读起点。
struct WorkspaceBody {
    content: String,
    input_truncated: bool,
    available_start_line: u64,
    first_line_complete: bool,
    total_lines: u64,
}

impl WorkspaceBody {
    fn new(content: String) -> Self {
        let total_lines = workspace_line_count(&content);
        let mut start = content.len().saturating_sub(MAX_CONTEXT_SNAPSHOT_CHARS);
        while !content.is_char_boundary(start) {
            start += 1;
        }
        let input_truncated = start > 0;
        let available_start_line = 1 + content[..start]
            .bytes()
            .filter(|byte| *byte == b'\n')
            .count() as u64;
        let first_line_complete = start == 0 || content.as_bytes()[start - 1] == b'\n';
        let content = if input_truncated {
            content[start..].to_owned()
        } else {
            content
        };
        Self {
            content,
            input_truncated,
            available_start_line,
            first_line_complete,
            total_lines,
        }
    }
}

impl CurrentDocumentContextStore {

    /// 窗口隐藏时同步清空当前工作区文档。
    pub fn clear_workspace(&self) {
        let mut workspace = self.workspace.write().expect("workspace document lock");
        workspace.revision = workspace.revision.saturating_add(1);
        workspace.current = None;
    }

    pub(crate) fn invalidate_workspace_context(&self) {
        let mut workspace = self.workspace.write().expect("workspace document lock");
        if let Some(doc) = workspace.current.as_mut() {
            doc.context_id = uuid::Uuid::new_v4();
        }
    }

    /// 返回当前工作区文档的 `(source_path, kind)`，供控制面决定路径放行与降级。
    pub(crate) fn workspace_target(&self) -> Option<(String, String)> {
        self.workspace
            .read()
            .expect("workspace document lock")
            .current
            .as_ref()
            .map(|doc| (doc.source_path.clone(), doc.kind.clone()))
    }

    /// 路径校验在锁外进行；读锁内再次核对路径、绑定和选区版本后再取原文。
    pub(crate) fn workspace_context(
        &self,
        checked_path: &str,
        params: &WorkspaceContextParams,
    ) -> Result<serde_json::Value, WorkspaceDocumentReadError> {
        use serde_json::json;
        use sha2::{Digest, Sha256};

        let workspace = self.workspace.read().expect("workspace document lock");
        let doc = workspace
            .current
            .as_ref()
            .ok_or(WorkspaceDocumentReadError::NotFound)?;
        let digest = Sha256::new()
            .chain_update(doc.context_id.as_bytes())
            .chain_update(params.target_ref.as_bytes())
            .finalize();
        let context_ref = format!("ctx.{digest:x}");
        if doc.source_path != checked_path
            || (params.read != WorkspaceContextRead::Metadata
                && params.context_ref.as_deref() != Some(context_ref.as_str()))
        {
            return Err(WorkspaceDocumentReadError::StaleSnapshot);
        }
        let is_non_document = doc.kind == "non-document";
        let target = if is_non_document {
            "non-document"
        } else if doc.selection.is_some() {
            "selection"
        } else {
            "document"
        };
        let path_value = if doc.source_path.is_empty() {
            serde_json::Value::Null
        } else {
            json!(doc.source_path)
        };
        let note = doc
            .note
            .as_deref()
            .or_else(|| is_non_document.then_some(NON_DOCUMENT_NOTE));
        let mut document = json!({
            "path": path_value,
            "title": (!doc.title.is_empty()).then_some(&doc.title),
            "kind": doc.kind,
            "mime": doc.mime,
            "snapshotRef": format!("v1.{}.{}", workspace.scope.simple(), workspace.revision),
            "totalLines": doc.has_body.then_some(doc.total_lines),
            "selection": doc.selection.as_ref().map(|s| s.span.as_ref().map_or(json!({}), WorkspaceSpan::to_json)),
            "note": note,
        });
        if let Some(obj) = document.as_object_mut() {
            if let Some(url) = doc.url.as_deref() {
                obj.insert("url".into(), json!(url));
            }
            if !doc.outline.is_empty() {
                obj.insert("outline".into(), json!(doc.outline));
            }
            if let Some(preview) = doc
                .selection
                .as_ref()
                .filter(|s| !s.truncated && s.text.chars().count() <= MAX_SELECTION_PREVIEW_CHARS)
                .map(|s| s.text.as_str())
            {
                obj.insert("selectionPreview".into(), json!(preview));
            }
            let file_size = doc.file_size.or_else(|| {
                (!is_non_document && !doc.source_path.is_empty())
                    .then(|| std::fs::metadata(&doc.source_path).ok().map(|m| m.len()))
                    .flatten()
            });
            if let Some(size) = file_size {
                obj.insert("fileSize".into(), json!(size));
            }
        }
        let mut result = json!({
            "target": target,
            "contextRef": context_ref,
            "document": document,
        });
        match params.read {
            WorkspaceContextRead::Metadata => {}
            WorkspaceContextRead::Selection => {
                if is_non_document {
                    return Err(WorkspaceDocumentReadError::InvalidParams(
                        "the active workspace tab is not a document panel",
                    ));
                }
                let selection =
                    doc.selection
                        .as_ref()
                        .ok_or(WorkspaceDocumentReadError::InvalidParams(
                            "no text selected",
                        ))?;
                result["text"] = json!(selection.text);
                result["truncated"] = json!(selection.truncated);
            }
            WorkspaceContextRead::Range => {
                if is_non_document {
                    return Err(WorkspaceDocumentReadError::InvalidParams(
                        "the active workspace tab is not a document panel",
                    ));
                }
                if !doc.has_body {
                    return Err(WorkspaceDocumentReadError::InvalidParams(
                        "this document has no readable text; see document.note",
                    ));
                }
                let range = Self::read_workspace(
                    &workspace,
                    WorkspaceDocumentParams {
                        offset: params.offset,
                        lines: params.lines,
                        snapshot_ref: None,
                    },
                )?;
                result["text"] = range.content.into();
                result["truncated"] = range.truncated.into();
                result["range"] = json!(range.range.map(|r| json!({
                    "startLine": r.start_line,
                    "endLine": r.end_line,
                    "totalLines": r.total_lines,
                    "availableStartLine": r.available_start_line,
                    "startLineComplete": r.start_line_complete,
                    "endLineComplete": r.end_line_complete,
                    "nextOffset": r.next_offset,
                })));
            }
            WorkspaceContextRead::Search => {
                if is_non_document {
                    return Err(WorkspaceDocumentReadError::InvalidParams(
                        "the active workspace tab is not a document panel",
                    ));
                }
                if !doc.has_body {
                    return Err(WorkspaceDocumentReadError::InvalidParams(
                        "this document has no readable text; see document.note",
                    ));
                }
                let query = params
                    .query
                    .as_deref()
                    .map(str::trim)
                    .filter(|q| !q.is_empty())
                    .ok_or(WorkspaceDocumentReadError::InvalidParams(
                        "search requires a non-empty query",
                    ))?;
                let max_matches = params
                    .max_matches
                    .unwrap_or(DEFAULT_SEARCH_MATCHES)
                    .clamp(1, MAX_SEARCH_MATCHES);
                let (matches, truncated) = search_workspace_content(doc, query, max_matches);
                result["query"] = json!(query);
                result["matches"] = json!(matches);
                result["truncated"] = json!(truncated);
            }
        }
        Ok(result)
    }

    /// 仅读取最近一次提交的 GUI 缓冲，不执行源文件提取。
    pub async fn get_workspace(
        &self,
        params: WorkspaceDocumentParams,
    ) -> Result<WorkspaceDocumentResult, WorkspaceDocumentReadError> {
        let workspace = self.workspace.read().expect("workspace document lock");
        Self::read_workspace(&workspace, params)
    }

    fn read_workspace(
        workspace: &WorkspaceDocumentState,
        params: WorkspaceDocumentParams,
    ) -> Result<WorkspaceDocumentResult, WorkspaceDocumentReadError> {
        let (lines, bytes) = params
            .limits()
            .map_err(WorkspaceDocumentReadError::InvalidParams)?;
        let bytes = bytes.min(MAX_DOCUMENT_CONTENT_CHARS).min(MAX_EXCERPT_BYTES);
        let snapshot_ref = format!("v1.{}.{}", workspace.scope.simple(), workspace.revision);
        // 引用比较与正文切片持有同一个读锁，不能检查 A 后又取到 B。
        if params
            .snapshot_ref
            .as_ref()
            .is_some_and(|reference| *reference != snapshot_ref)
        {
            return Err(WorkspaceDocumentReadError::StaleSnapshot);
        }
        let current = workspace
            .current
            .as_ref()
            .filter(|doc| doc.has_body)
            .ok_or(WorkspaceDocumentReadError::NotFound)?;
        let (content, start_line, end_line, start_complete, end_complete, clipped) =
            if let Some(offset) = params.offset {
                if offset < current.available_start_line
                    || offset > current.total_lines
                    || (offset == current.available_start_line && !current.first_line_complete)
                {
                    return Err(WorkspaceDocumentReadError::RangeUnavailable {
                        requested: offset,
                        available_start_line: current.available_start_line,
                        first_line_complete: current.first_line_complete,
                        total_lines: current.total_lines,
                    });
                }
                let start: usize = current
                    .content
                    .split_inclusive('\n')
                    .take((offset - current.available_start_line) as usize)
                    .map(str::len)
                    .sum();
                let remaining = &current.content[start..];
                let requested_bytes: usize = remaining
                    .split_inclusive('\n')
                    .take(lines as usize)
                    .map(str::len)
                    .sum();
                let mut end = requested_bytes.min(bytes);
                while !remaining.is_char_boundary(end) {
                    end -= 1;
                }
                let content = remaining[..end].to_owned();
                let end_line = offset + workspace_line_count(&content) - 1;
                let end_complete = end == requested_bytes || content.ends_with('\n');
                let clipped = start > 0 || end < remaining.len();
                (content, offset, end_line, true, end_complete, clipped)
            } else {
                let (content, clipped) = excerpt_tail(&current.content, lines, bytes);
                let start = current.content.len() - content.len();
                let start_line = current.available_start_line
                    + current.content[..start]
                        .bytes()
                        .filter(|byte| *byte == b'\n')
                        .count() as u64;
                let start_complete = if start == 0 {
                    current.first_line_complete
                } else {
                    current.content.as_bytes()[start - 1] == b'\n'
                };
                (
                    content,
                    start_line,
                    current.total_lines,
                    start_complete,
                    true,
                    clipped,
                )
            };
        let next_offset = (end_complete && end_line < current.total_lines).then_some(end_line + 1);
        Ok(WorkspaceDocumentResult {
            source_path: current.source_path.clone(),
            content,
            committed_at_ms: current.committed_at_ms,
            revision: current.revision,
            truncated: current.input_truncated || clipped,
            snapshot_ref: Some(snapshot_ref),
            range: Some(WorkspaceDocumentRange {
                start_line,
                end_line,
                total_lines: current.total_lines,
                available_start_line: current.available_start_line,
                start_line_complete: start_complete,
                end_line_complete: end_complete,
                next_offset,
            }),
        })
    }

}

/// 生成解析缓存文档键：有本地路径时用 `kind:path`，无路径时用 `kind + url/title` 组合防碰撞。
fn workspace_cache_doc_key(
    kind: &str,
    source_path: &str,
    url: Option<&str>,
    title: &str,
) -> Option<String> {
    if !source_path.is_empty() {
        Some(format!("{kind}:{source_path}"))
    } else if let Some(url) = url.filter(|u| !u.is_empty()) {
        Some(format!("{kind}:url:{url}"))
    } else if !title.is_empty() {
        Some(format!("{kind}:title:{title}"))
    } else {
        None
    }
}

/// 提取轻量文档大纲（最多 40 项，单条标题 ≤ 120 字符，带 1-based 行号）。
fn extract_outline(
    kind: &str,
    path: &str,
    content: &str,
    available_start_line: u64,
) -> Vec<WorkspaceOutlineItem> {
    let is_markdown_like = matches!(
        kind,
        "markdown"
            | "md"
            | "web"
            | "html"
            | "browser"
            | "hub-note"
            | "transcript"
            | "task"
            | "todo"
            | "thread"
            | "expert"
            | "plugin-page"
    ) || is_markdown_or_html_path(path);
    let is_paged_or_office = matches!(kind, "pdf" | "office");
    if !is_markdown_like && !is_paged_or_office {
        return Vec::new();
    }

    let mut items = Vec::new();
    let mut in_fence = false;
    for (idx, raw_line) in content.lines().enumerate() {
        let trimmed = raw_line.trim();
        if is_markdown_like && (trimmed.starts_with("```") || trimmed.starts_with("~~~")) {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let label = if is_paged_or_office {
            parse_page_or_sheet_marker(trimmed).or_else(|| parse_markdown_heading(trimmed))
        } else {
            parse_markdown_heading(trimmed)
        };
        if let Some(label) = label {
            items.push(WorkspaceOutlineItem {
                label: truncate_outline_label(label),
                line: available_start_line + idx as u64,
            });
            if items.len() >= MAX_OUTLINE_ITEMS {
                break;
            }
        }
    }
    items
}

fn is_markdown_or_html_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "md" | "mdx" | "markdown" | "html" | "htm"
            )
        })
}

/// 仅提取 `#` / `##` / `###` 三级标题，避免把代码注释或深层子项当成噪音。
fn parse_markdown_heading(line: &str) -> Option<&str> {
    let rest = line
        .strip_prefix("### ")
        .or_else(|| line.strip_prefix("## "))
        .or_else(|| line.strip_prefix("# "))?;
    let cleaned = rest.trim().trim_end_matches('#').trim();
    (!cleaned.is_empty()).then_some(cleaned)
}

/// 识别 PDF/Office 抽取文本中的页码或 Sheet 标记行（如 `--- Page 1 ---` / `=== Sheet1 ===`）。
fn parse_page_or_sheet_marker(line: &str) -> Option<&str> {
    let inner = line
        .strip_prefix("---")
        .and_then(|s| s.strip_suffix("---"))
        .or_else(|| line.strip_prefix("===").and_then(|s| s.strip_suffix("===")))?;
    let cleaned = inner.trim();
    (!cleaned.is_empty()).then_some(cleaned)
}

fn truncate_outline_label(raw: &str) -> String {
    let mut chars = raw.chars();
    let prefix: String = chars.by_ref().take(MAX_OUTLINE_LABEL_CHARS).collect();
    if chars.next().is_some() {
        let shortened: String = prefix
            .chars()
            .take(MAX_OUTLINE_LABEL_CHARS.saturating_sub(1))
            .collect();
        format!("{shortened}…")
    } else {
        prefix
    }
}

/// 在当前文档正文中大小写不敏感匹配 `query`，返回最多 `max_matches` 处有界上下文窗口。
fn search_workspace_content(
    doc: &WorkspaceDocument,
    query: &str,
    max_matches: usize,
) -> (Vec<serde_json::Value>, bool) {
    let needle = query.to_lowercase();
    let lines: Vec<&str> = doc.content.lines().collect();
    let mut matches = Vec::new();
    let mut used_bytes: usize = 0;
    let mut truncated = false;

    for (idx, line) in lines.iter().enumerate() {
        if !line.to_lowercase().contains(&needle) {
            continue;
        }
        if matches.len() >= max_matches {
            truncated = true;
            break;
        }
        let start_idx = idx.saturating_sub(SEARCH_CONTEXT_RADIUS);
        let end_idx = (idx + SEARCH_CONTEXT_RADIUS).min(lines.len().saturating_sub(1));
        let mut snippet = lines[start_idx..=end_idx].join("\n");
        let remaining = MAX_EXCERPT_BYTES.saturating_sub(used_bytes);
        if remaining == 0 {
            truncated = true;
            break;
        }
        if snippet.len() > remaining {
            let mut end = remaining;
            while end > 0 && !snippet.is_char_boundary(end) {
                end -= 1;
            }
            snippet.truncate(end);
            truncated = true;
        }
        used_bytes += snippet.len();
        matches.push(serde_json::json!({
            "line": doc.available_start_line + idx as u64,
            "startLine": doc.available_start_line + start_idx as u64,
            "endLine": doc.available_start_line + end_idx as u64,
            "snippet": snippet,
        }));
        if truncated {
            break;
        }
    }
    (matches, truncated)
}

/// Return `(text, truncated)` while preserving valid UTF-8 boundaries.
fn truncate_text(mut text: String, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text, false);
    }
    const SUFFIX: &str = "\n[… truncated by Berth …]";
    if limit <= SUFFIX.len() {
        let mut end = limit;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        return (text, true);
    }
    let mut end = limit.saturating_sub(SUFFIX.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text.push_str(SUFFIX);
    (text, true)
}

async fn extract_from_path(raw_path: &str, kind: &str) -> (Option<String>, bool, Option<String>) {
    let path = PathBuf::from(raw_path);
    if !path.is_absolute() {
        return (
            None,
            false,
            Some("The source path is not absolute; refusing to read it.".to_string()),
        );
    }

    match kind {
        "non-document" => (None, false, Some(NON_DOCUMENT_NOTE.to_owned())),
        "office" => extract_with_plugin(&path).await,
        "pdf" => extract_with_pdftotext(&path).await,
        "image" => (
            None,
            false,
            Some(
                "The original image is at document.path; inspect it with an image-capable file tool."
                    .to_string(),
            ),
        ),
        "web" => (
            None,
            false,
            Some("A web document needs a live-page or saved snapshot.".to_string()),
        ),
        _ => read_workspace_source(&path).await,
    }
}

/// 整份读入文本源文件；超过上限或为二进制文件时不给正文，保留原路径供文件工具处理。
async fn read_workspace_source(path: &Path) -> (Option<String>, bool, Option<String>) {
    let read = async {
        let file = tokio::fs::File::open(path).await?;
        let mut bytes = Vec::new();
        file.take(MAX_WORKSPACE_SOURCE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .await?;
        Ok::<_, std::io::Error>(bytes)
    };
    match read.await {
        Ok(bytes) if bytes.len() > MAX_WORKSPACE_SOURCE_BYTES => {
            (None, false, Some("source file is too large to read".into()))
        }
        Ok(bytes) if looks_like_binary(&bytes) => (
            None,
            false,
            Some(
                "Binary file cannot be extracted as text; inspect document.path with an appropriate file tool."
                    .into(),
            ),
        ),
        Ok(bytes) => (Some(String::from_utf8_lossy(&bytes).into_owned()), false, None),
        Err(error) => (None, false, Some(format!("Unable to read the source file: {error}"))),
    }
}

/// 检查前 8 KiB 是否包含 NUL 字节，识别无法直接抽取正文的未知二进制文件。
fn looks_like_binary(bytes: &[u8]) -> bool {
    let sample_len = bytes.len().min(BINARY_SNIFF_BYTES);
    bytes[..sample_len].contains(&0)
}

/// Office 文本抽取由启用插件的 `org.berth.extract` 提供（`{file}` / `{maxLines}` 占位）。
async fn extract_with_plugin(path: &Path) -> (Option<String>, bool, Option<String>) {
    use berth_tool_core::file_tools;
    let Some(tool) = file_tools::provider_for(file_tools::EXTRACT, path) else {
        return (
            None,
            false,
            Some("No enabled plugin extracts text from this file type; the original file is still referenced.".into()),
        );
    };
    let Some(binary) = crate::commands::preview_tools::resolve_bin(&tool.install) else {
        return (
            None,
            false,
            Some(format!(
                "{} is not available; the original file is still referenced.",
                tool.name
            )),
        );
    };
    let file = path.to_string_lossy();
    run_text_extractor(
        Command::new(binary).args(file_tools::expand_argv(
            &tool.argv,
            &[("file", &file), ("maxLines", OFFICE_MAX_LINES)],
        )),
        &tool.name,
    )
    .await
}

async fn extract_with_pdftotext(path: &Path) -> (Option<String>, bool, Option<String>) {
    let Some(binary) = locate_binary("pdftotext") else {
        return (
            None,
            false,
            Some("pdftotext is not available; provide a PDF viewer snapshot or use the original file.".into()),
        );
    };

    run_text_extractor(Command::new(binary).arg(path).arg("-"), "pdftotext").await
}

async fn run_text_extractor(
    command: &mut Command,
    name: &str,
) -> (Option<String>, bool, Option<String>) {
    let mut child = match command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return (None, false, Some(format!("Unable to run {name}: {error}"))),
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return (
            None,
            false,
            Some(format!("{name} did not provide a stdout pipe")),
        );
    };
    let stderr = child.stderr.take();
    let mut stdout_task = tokio::spawn(async move {
        let mut bytes = Vec::new();
        stdout
            .take((MAX_DOCUMENT_CONTENT_CHARS + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map(|_| bytes)
    });
    let stderr_task = tokio::spawn(async move {
        let Some(stderr) = stderr else {
            return Ok(Vec::new());
        };
        let mut bytes = Vec::new();
        stderr
            .take(MAX_EXTRACTOR_STDERR_BYTES)
            .read_to_end(&mut bytes)
            .await
            .map(|_| bytes)
    });

    let stdout = match tokio::time::timeout(EXTRACTOR_TIMEOUT, &mut stdout_task).await {
        Ok(Ok(Ok(bytes))) => bytes,
        Ok(Ok(Err(error))) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!("{name} output read failed: {error}")),
            );
        }
        Ok(Err(error)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!("{name} output task failed: {error}")),
            );
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stdout_task.await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!(
                    "{name} timed out after {} seconds",
                    EXTRACTOR_TIMEOUT.as_secs()
                )),
            );
        }
    };
    let output_truncated = stdout.len() > MAX_DOCUMENT_CONTENT_CHARS;
    if output_truncated {
        let _ = child.kill().await;
    }
    let status = match tokio::time::timeout(EXTRACTOR_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(error)) => {
            let _ = stderr_task.await;
            return (None, false, Some(format!("{name} wait failed: {error}")));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!("{name} timed out while finishing")),
            );
        }
    };
    let stderr = stderr_task
        .await
        .ok()
        .and_then(Result::ok)
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
        .unwrap_or_default();

    if !status.success() && !output_truncated {
        let detail = if stderr.is_empty() {
            format!("{name} failed with status {status}")
        } else {
            format!("{name} failed: {stderr}")
        };
        return (None, false, Some(detail));
    }

    let text = String::from_utf8_lossy(&stdout).into_owned();
    let (text, truncated) = truncate_text(text, MAX_DOCUMENT_CONTENT_CHARS);
    let note = output_truncated.then(|| format!("{name} output exceeded the context limit"));
    (Some(text), truncated || output_truncated, note)
}

fn locate_binary(name: &str) -> Option<PathBuf> {
    which::which(name).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Office 抽取走启用插件的 `org.berth.extract`：占位符替换后运行 `install.bin`；
    /// 停用后返回说明而不是报错。Unix-only（fixture 是 sh 脚本）。
    #[cfg(unix)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn office_extraction_uses_the_enabled_plugin() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let package = home.path().join("tools/fixture");
        let bin = home.path().join("fixture-extract");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(&bin, "#!/bin/sh\necho \"$1|$2\"\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(
            package.join("tool.json"),
            serde_json::json!({
                "id": "fixture",
                "identity": { "name": "Fixture" },
                "extensions": {
                    "org.berth.extract": { "extensions": ["docx"], "argv": ["{file}", "{maxLines}"] },
                    "org.berth.install": { "bin": "berth-fixture-not-on-path", "paths": { "unix": [bin.to_string_lossy()] } }
                }
            })
            .to_string(),
        )
        .unwrap();
        let doc = home.path().join("a.docx");
        std::fs::write(&doc, b"x").unwrap();

        let lock = berth_tool_core::paths::TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());
        let (text, _, _) = extract_from_path(doc.to_str().unwrap(), "office").await;
        std::fs::write(
            home.path().join("plugins.json"),
            r#"{"version":1,"plugins":{"fixture":{"enabled":false}}}"#,
        )
        .unwrap();
        let (disabled, _, note) = extract_from_path(doc.to_str().unwrap(), "office").await;
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }

        assert_eq!(
            text.as_deref().map(str::trim),
            Some(format!("{}|{OFFICE_MAX_LINES}", doc.display()).as_str())
        );
        assert!(disabled.is_none());
        assert!(note.unwrap().contains("No enabled plugin"));
    }

    #[test]
    fn workspace_selection_preserves_utf8_and_bounds_line_budget() {
        for (text, location, expected) in [
            (
                "a".repeat(DEFAULT_EXCERPT_BYTES - 1) + "🧭",
                "1:1".to_owned(),
                "a".repeat(DEFAULT_EXCERPT_BYTES - 1),
            ),
            ("x\n".repeat(81), "1:81".to_owned(), "x\n".repeat(80)),
        ] {
            let selected = WorkspaceSelection::parse(CurrentDocumentSelection {
                text,
                location: Some(location),
            })
            .unwrap();
            assert_eq!(selected.text, expected);
            assert!(selected.truncated);
        }
    }

    #[tokio::test]
    async fn workspace_buffer_never_reads_disk() {
        let store = CurrentDocumentContextStore::new();
        store
            .set_workspace(
                "/definitely/missing/clean.txt".into(),
                "clean buffer".into(),
            )
            .await;
        let first = store
            .get_workspace(WorkspaceDocumentParams::default())
            .await
            .unwrap();
        assert_eq!(first.content, "clean buffer");
        assert_eq!(first.source_path, "/definitely/missing/clean.txt");

        store
            .set_workspace("/definitely/missing/dirty.txt".into(), "unsaved\n界".into())
            .await;
        let second = store
            .get_workspace(WorkspaceDocumentParams {
                lines: Some(1),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(second.content, "界");
        assert!(second.revision > first.revision);
        assert!(second.truncated);

        let large = format!("begin\n{}\nlast", "界".repeat(180_000));
        store
            .set_workspace("/definitely/missing/large.txt".into(), large)
            .await;
        let clipped = store
            .get_workspace(WorkspaceDocumentParams::default())
            .await
            .unwrap();
        assert!(clipped.content.ends_with("last"));
        assert!(!clipped.content.contains("begin"));
        assert!(clipped.content.len() <= 8 * 1024);
        assert!(clipped.truncated);

        store
            .set_workspace("/definitely/missing/empty.txt".into(), String::new())
            .await;
        assert_eq!(
            store
                .get_workspace(WorkspaceDocumentParams::default())
                .await
                .unwrap()
                .content,
            ""
        );
        store.clear_workspace();
        assert!(matches!(
            store
                .get_workspace(WorkspaceDocumentParams::default())
                .await,
            Err(WorkspaceDocumentReadError::NotFound)
        ));
        store
            .set_workspace("/definitely/missing/restored.txt".into(), "restored".into())
            .await;
        let restored = store
            .get_workspace(WorkspaceDocumentParams::default())
            .await
            .unwrap();
        assert_eq!(restored.content, "restored");
        assert!(restored.revision > second.revision);
    }

    #[tokio::test]
    async fn workspace_range_reads_the_requested_lines_and_reports_continuation() {
        let store = CurrentDocumentContextStore::new();
        store
            .set_workspace(
                "/synthetic/range.txt".into(),
                "first\n第二\n\nlast\n".into(),
            )
            .await;
        let params = serde_json::from_value(serde_json::json!({ "offset": 1, "lines": 2 }))
            .expect("document range parameters");
        let first = store.get_workspace(params).await.unwrap();
        assert_eq!(first.content, "first\n第二\n");
        let value = serde_json::to_value(&first).unwrap();
        assert!(value["snapshot_ref"]
            .as_str()
            .is_some_and(|reference| !reference.is_empty()));
        assert_eq!(value["range"]["start_line"], 1);
        assert_eq!(value["range"]["end_line"], 2);
        assert_eq!(value["range"]["total_lines"], 4);
        assert_eq!(value["range"]["next_offset"], 3);
        assert_eq!(value["range"]["start_line_complete"], true);
        assert_eq!(value["range"]["end_line_complete"], true);
        let params = serde_json::from_value(serde_json::json!({
            "offset": 3, "lines": 2, "snapshot_ref": value["snapshot_ref"],
        }))
        .unwrap();
        let second = store.get_workspace(params).await.unwrap();
        assert_eq!(second.content, "\nlast\n");
        let second = serde_json::to_value(second).unwrap();
        assert_eq!(second["snapshot_ref"], value["snapshot_ref"]);
        assert!(second["range"]["next_offset"].is_null());
    }

    #[tokio::test]
    async fn workspace_snapshot_ref_is_scoped_to_the_store_and_every_commit() {
        let store = CurrentDocumentContextStore::new();
        store
            .set_workspace("/synthetic/a.txt".into(), "same".into())
            .await;
        let first = store
            .get_workspace(serde_json::from_value(serde_json::json!({})).unwrap())
            .await
            .unwrap();
        let first = serde_json::to_value(first).unwrap();
        let reference = first["snapshot_ref"]
            .as_str()
            .expect("first read returns a snapshot ref");
        let restarted = CurrentDocumentContextStore::new();
        restarted
            .set_workspace("/synthetic/a.txt".into(), "same".into())
            .await;
        let other = restarted
            .get_workspace(serde_json::from_value(serde_json::json!({})).unwrap())
            .await
            .unwrap();
        assert_ne!(
            serde_json::to_value(other).unwrap()["snapshot_ref"],
            reference
        );
        store
            .set_workspace("/synthetic/b.txt".into(), "other".into())
            .await;
        store
            .set_workspace("/synthetic/a.txt".into(), "same".into())
            .await;
        let restored = store
            .get_workspace(serde_json::from_value(serde_json::json!({})).unwrap())
            .await
            .unwrap();
        assert_ne!(
            serde_json::to_value(restored).unwrap()["snapshot_ref"],
            reference
        );
    }

    #[tokio::test]
    async fn workspace_snapshot_guard_rejects_edit_switch_clear_and_restart() {
        let store = CurrentDocumentContextStore::new();
        store
            .set_workspace("/synthetic/a.txt".into(), "one\ntwo\nthree".into())
            .await;
        let first = store
            .get_workspace(WorkspaceDocumentParams::default())
            .await
            .unwrap();
        let guarded = WorkspaceDocumentParams {
            offset: Some(2),
            lines: Some(1),
            snapshot_ref: first.snapshot_ref.clone(),
        };
        assert_eq!(
            store.get_workspace(guarded.clone()).await.unwrap().content,
            "two\n"
        );
        store
            .set_workspace("/synthetic/a.txt".into(), "one\nEDIT\nthree".into())
            .await;
        assert!(matches!(
            store.get_workspace(guarded.clone()).await,
            Err(WorkspaceDocumentReadError::StaleSnapshot)
        ));
        store
            .set_workspace("/synthetic/b.txt".into(), "one\ntwo\nthree".into())
            .await;
        assert!(matches!(
            store.get_workspace(guarded.clone()).await,
            Err(WorkspaceDocumentReadError::StaleSnapshot)
        ));
        store
            .set_workspace("/synthetic/a.txt".into(), "one\ntwo\nthree".into())
            .await;
        assert!(matches!(
            store.get_workspace(guarded.clone()).await,
            Err(WorkspaceDocumentReadError::StaleSnapshot)
        ));
        let current = store
            .get_workspace(WorkspaceDocumentParams::default())
            .await
            .unwrap();
        store.clear_workspace();
        assert!(matches!(
            store
                .get_workspace(WorkspaceDocumentParams {
                    snapshot_ref: current.snapshot_ref,
                    ..Default::default()
                })
                .await,
            Err(WorkspaceDocumentReadError::StaleSnapshot)
        ));
        let restarted = CurrentDocumentContextStore::new();
        restarted
            .set_workspace("/synthetic/a.txt".into(), "one\ntwo\nthree".into())
            .await;
        assert!(matches!(
            restarted.get_workspace(guarded).await,
            Err(WorkspaceDocumentReadError::StaleSnapshot)
        ));
    }

    #[tokio::test]
    async fn workspace_large_input_keeps_real_source_lines_and_rejects_lost_head() {
        let store = CurrentDocumentContextStore::new();
        let text: String = (1..=60_000)
            .map(|line| format!("source-{line:06}\n"))
            .collect();
        assert!(text.len() > MAX_CONTEXT_SNAPSHOT_CHARS);
        store
            .set_workspace("/synthetic/large.txt".into(), text)
            .await;
        let tail = store
            .get_workspace(WorkspaceDocumentParams {
                lines: Some(2),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(tail.content, "source-059999\nsource-060000\n");
        let range = tail.range.unwrap();
        assert_eq!(
            (range.start_line, range.end_line, range.total_lines),
            (59_999, 60_000, 60_000)
        );
        assert!(range.available_start_line > 1);
        let read_line = |offset| WorkspaceDocumentParams {
            offset: Some(offset),
            lines: Some(1),
            ..Default::default()
        };
        assert!(matches!(
            store.get_workspace(read_line(1)).await,
            Err(WorkspaceDocumentReadError::RangeUnavailable { requested: 1, .. })
        ));
        assert!(matches!(
            store.get_workspace(read_line(60_001)).await,
            Err(WorkspaceDocumentReadError::RangeUnavailable { .. })
        ));
        let available = range.available_start_line + 1;
        let content = store.get_workspace(read_line(available)).await.unwrap();
        assert_eq!(content.content, format!("source-{available:06}\n"));
        assert_eq!(content.range.unwrap().start_line, available);
        let state = store.workspace.read().unwrap();
        assert!(state.current.as_ref().unwrap().content.len() <= MAX_CONTEXT_SNAPSHOT_CHARS);
    }

    #[tokio::test]
    async fn workspace_partial_lines_never_invent_a_next_offset() {
        let store = CurrentDocumentContextStore::new();
        store
            .set_workspace(
                "/synthetic/long-line.txt".into(),
                format!("{}\nlast", "界".repeat(100_000)),
            )
            .await;
        for lines in [None, Some(1)] {
            let result = store
                .get_workspace(WorkspaceDocumentParams {
                    offset: Some(1),
                    lines,
                    ..Default::default()
                })
                .await
                .unwrap();
            assert!(result.truncated);
            assert!(result.content.is_char_boundary(result.content.len()));
            let range = result.range.unwrap();
            assert_eq!(
                (range.start_line, range.end_line, range.total_lines),
                (1, 1, 2)
            );
            assert!(range.start_line_complete);
            assert!(!range.end_line_complete);
            assert_eq!(range.next_offset, None);
        }
        store
            .set_workspace(
                "/synthetic/lost-partial.txt".into(),
                format!("{}\nlast", "界".repeat(200_000)),
            )
            .await;
        assert!(matches!(
            store
                .get_workspace(WorkspaceDocumentParams {
                    offset: Some(1),
                    ..Default::default()
                })
                .await,
            Err(WorkspaceDocumentReadError::RangeUnavailable {
                first_line_complete: false,
                ..
            })
        ));
        let second = store
            .get_workspace(WorkspaceDocumentParams {
                offset: Some(2),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(second.content, "last");
    }

    #[tokio::test]
    async fn workspace_empty_crlf_and_default_tail_remain_literal() {
        let store = CurrentDocumentContextStore::new();
        store
            .set_workspace("/synthetic/empty.txt".into(), String::new())
            .await;
        let empty = store
            .get_workspace(WorkspaceDocumentParams {
                offset: Some(1),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(empty.content, "");
        let range = empty.range.unwrap();
        assert_eq!(
            (range.start_line, range.end_line, range.total_lines),
            (1, 1, 1)
        );
        assert!(
            range.start_line_complete && range.end_line_complete && range.next_offset.is_none()
        );
        store
            .set_workspace(
                "/synthetic/lines.txt".into(),
                "first\r\n第二\r\n\r\n".into(),
            )
            .await;
        let lines = store
            .get_workspace(WorkspaceDocumentParams {
                offset: Some(2),
                lines: Some(1),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(lines.content, "第二\r\n");
        assert_eq!(lines.range.unwrap().next_offset, Some(3));
        let tail = store
            .get_workspace(WorkspaceDocumentParams {
                lines: Some(1),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(tail.content, "\r\n");
        assert_eq!(tail.range.unwrap().start_line, 3);
    }

    #[test]
    fn truncation_preserves_utf8() {
        let (text, truncated) = truncate_text("界".repeat(10), 5);
        assert!(truncated);
        assert!(text.is_char_boundary(text.len()));
    }

    fn meta_params() -> WorkspaceContextParams {
        WorkspaceContextParams {
            target_ref: "pane-test".into(),
            read: WorkspaceContextRead::Metadata,
            context_ref: None,
            offset: None,
            lines: None,
            query: None,
            max_matches: None,
        }
    }

    #[test]
    fn outline_extracts_markdown_pdf_and_ignores_code_noise() {
        let store = CurrentDocumentContextStore::new();
        let long_title = "标".repeat(150);
        let md = format!(
            "# 顶层标题\n正文\n```bash\n# 代码块里的注释不应进入大纲\n```\n## 二级标题\n### {long_title}\n#### 四级忽略\n"
        );
        store
            .update_workspace(
                "/synthetic/guide.md".into(),
                WorkspaceMeta {
                    kind: "markdown".into(),
                    title: "Guide".into(),
                    mime: Some("text/markdown".into()),
                    url: None,
                },
                Some(md),
                false,
                Some("rev-1".into()),
                None,
                false,
            )
            .unwrap();
        let meta = store
            .workspace_context("/synthetic/guide.md", &meta_params())
            .unwrap();
        let outline = meta["document"]["outline"].as_array().unwrap();
        assert_eq!(outline.len(), 3);
        assert_eq!(outline[0], serde_json::json!({"label": "顶层标题", "line": 1}));
        assert_eq!(outline[1], serde_json::json!({"label": "二级标题", "line": 6}));
        assert_eq!(outline[2]["line"], 7);
        assert_eq!(
            outline[2]["label"].as_str().unwrap().chars().count(),
            MAX_OUTLINE_LABEL_CHARS
        );

        // 超过 40 个标题时截断至 40 条。
        let many_headings: String = (1..=50).map(|i| format!("## Section {i}\n")).collect();
        let bounded = extract_outline("markdown", "/synthetic/many.md", &many_headings, 1);
        assert_eq!(bounded.len(), MAX_OUTLINE_ITEMS);

        // PDF / Office 提取页码与 Sheet 标记行。
        let pdf_text = "--- Page 1 ---\nIntro\n=== Page 2 ===\n## Summary\n";
        let pdf_outline = extract_outline("pdf", "/synthetic/paper.pdf", pdf_text, 1);
        assert_eq!(pdf_outline.len(), 3);
        assert_eq!(pdf_outline[0].label, "Page 1");
        assert_eq!(pdf_outline[0].line, 1);
        assert_eq!(pdf_outline[1].label, "Page 2");
        assert_eq!(pdf_outline[1].line, 3);
        assert_eq!(pdf_outline[2].label, "Summary");
        assert_eq!(pdf_outline[2].line, 4);

        // 普通代码文件中的 `#` 注释不生成大纲噪音。
        store
            .update_workspace(
                "/synthetic/script.py".into(),
                WorkspaceMeta {
                    kind: "text".into(),
                    title: "script.py".into(),
                    mime: Some("text/x-python".into()),
                    url: None,
                },
                Some("# python comment\ndef main():\n    pass\n".into()),
                false,
                None,
                None,
                false,
            )
            .unwrap();
        let py_meta = store
            .workspace_context("/synthetic/script.py", &meta_params())
            .unwrap();
        assert!(py_meta["document"].get("outline").is_none());
    }

    #[test]
    fn selection_preview_inlines_only_short_selections() {
        let store = CurrentDocumentContextStore::new();
        store
            .update_workspace(
                "/synthetic/a.md".into(),
                WorkspaceMeta {
                    kind: "markdown".into(),
                    title: "A".into(),
                    mime: None,
                    url: None,
                },
                Some("hello short world".into()),
                false,
                Some("r1".into()),
                Some(CurrentDocumentSelection {
                    text: "short".into(),
                    location: Some("1:1".into()),
                }),
                false,
            )
            .unwrap();
        let meta = store
            .workspace_context("/synthetic/a.md", &meta_params())
            .unwrap();
        assert_eq!(meta["document"]["selectionPreview"], "short");

        let long_sel = "x".repeat(MAX_SELECTION_PREVIEW_CHARS + 1);
        store
            .update_workspace(
                "/synthetic/a.md".into(),
                WorkspaceMeta {
                    kind: "markdown".into(),
                    title: "A".into(),
                    mime: None,
                    url: None,
                },
                Some(long_sel.clone()),
                false,
                Some("r2".into()),
                Some(CurrentDocumentSelection {
                    text: long_sel,
                    location: Some("1:1".into()),
                }),
                false,
            )
            .unwrap();
        let meta = store
            .workspace_context("/synthetic/a.md", &meta_params())
            .unwrap();
        assert!(meta["document"].get("selectionPreview").is_none());
    }

    #[test]
    fn workspace_search_matches_case_insensitively_with_bounded_windows() {
        let store = CurrentDocumentContextStore::new();
        let body = (1..=10)
            .map(|i| match i {
                3 => "Line 3: Alpha Beta".to_owned(),
                7 => "Line 7: ALPHA gamma".to_owned(),
                9 => "Line 9: alpha delta".to_owned(),
                _ => format!("Line {i}: filler"),
            })
            .collect::<Vec<_>>()
            .join("\n");
        store
            .update_workspace(
                "/synthetic/notes.txt".into(),
                WorkspaceMeta {
                    kind: "text".into(),
                    title: "notes.txt".into(),
                    mime: None,
                    url: None,
                },
                Some(body),
                false,
                None,
                None,
                false,
            )
            .unwrap();
        let meta = store
            .workspace_context("/synthetic/notes.txt", &meta_params())
            .unwrap();
        let ctx_ref = meta["contextRef"].as_str().unwrap().to_owned();
        let search = store
            .workspace_context(
                "/synthetic/notes.txt",
                &WorkspaceContextParams {
                    target_ref: "pane-test".into(),
                    read: WorkspaceContextRead::Search,
                    context_ref: Some(ctx_ref),
                    offset: None,
                    lines: None,
                    query: Some("alpha".into()),
                    max_matches: Some(2),
                },
            )
            .unwrap();
        assert_eq!(search["query"], "alpha");
        assert_eq!(search["truncated"], true);
        let matches = search["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 2);
        assert_eq!(matches[0]["line"], 3);
        assert_eq!(matches[0]["startLine"], 1);
        assert_eq!(matches[0]["endLine"], 5);
        assert!(matches[0]["snippet"]
            .as_str()
            .unwrap()
            .contains("Line 3: Alpha Beta"));
        assert_eq!(matches[1]["line"], 7);
        assert_eq!(matches[1]["startLine"], 5);
        assert_eq!(matches[1]["endLine"], 9);
    }

    #[tokio::test]
    async fn parse_cache_hits_same_revision_invalidates_on_change_and_bounds_capacity() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("doc.md");
        std::fs::write(&file, "# V1\nbody v1\n").unwrap();
        let path = file.to_string_lossy().to_string();
        let store = CurrentDocumentContextStore::new();

        // 首次抽取：未命中缓存。
        store
            .update_workspace(
                path.clone(),
                WorkspaceMeta {
                    kind: "markdown".into(),
                    title: "doc.md".into(),
                    mime: None,
                    url: None,
                },
                None,
                true,
                Some("rev-1".into()),
                None,
                false,
            )
            .unwrap();
        store
            .extract_workspace(store.workspace_extraction().unwrap())
            .await;
        let (hits, misses, len) = store.parse_cache_stats();
        assert_eq!((hits, misses, len), (0, 1, 1));

        // 改写磁盘内容但保持相同 revision，再次切回时命中缓存、零重复读盘解析。
        std::fs::write(&file, "# DiskChanged\n").unwrap();
        store
            .update_workspace(
                path.clone(),
                WorkspaceMeta {
                    kind: "markdown".into(),
                    title: "doc.md".into(),
                    mime: None,
                    url: None,
                },
                None,
                true,
                Some("rev-1".into()),
                None,
                false,
            )
            .unwrap();
        store
            .extract_workspace(store.workspace_extraction().unwrap())
            .await;
        let (hits, misses, _) = store.parse_cache_stats();
        assert_eq!((hits, misses), (1, 1));
        let meta_cached = store.workspace_context(&path, &meta_params()).unwrap();
        assert_eq!(meta_cached["document"]["outline"][0]["label"], "V1");

        // revision 变化后缓存失效，重新从磁盘解析最新标题。
        store
            .update_workspace(
                path.clone(),
                WorkspaceMeta {
                    kind: "markdown".into(),
                    title: "doc.md".into(),
                    mime: None,
                    url: None,
                },
                None,
                true,
                Some("rev-2".into()),
                None,
                false,
            )
            .unwrap();
        store
            .extract_workspace(store.workspace_extraction().unwrap())
            .await;
        let (hits, misses, _) = store.parse_cache_stats();
        assert_eq!((hits, misses), (1, 2));
        let meta_fresh = store.workspace_context(&path, &meta_params()).unwrap();
        assert_eq!(meta_fresh["document"]["outline"][0]["label"], "DiskChanged");

        // 超过 8 条时按 LRU 淘汰，总条目数不超过 MAX_PARSE_CACHE_ENTRIES。
        for i in 0..12 {
            store
                .update_workspace(
                    format!("/synthetic/cap-{i}.md"),
                    WorkspaceMeta {
                        kind: "markdown".into(),
                        title: format!("cap-{i}.md"),
                        mime: None,
                        url: None,
                    },
                    Some(format!("# Heading {i}\n")),
                    false,
                    Some("r1".into()),
                    None,
                    false,
                )
                .unwrap();
        }
        let (_, _, len) = store.parse_cache_stats();
        assert_eq!(len, MAX_PARSE_CACHE_ENTRIES);
    }

    #[tokio::test]
    async fn non_document_image_and_binary_degrade_gracefully_with_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let store = CurrentDocumentContextStore::new();

        // 1. non-document：返回明确元信息而不报错。
        store
            .update_workspace(
                String::new(),
                WorkspaceMeta {
                    kind: "non-document".into(),
                    title: "Terminal".into(),
                    mime: None,
                    url: None,
                },
                None,
                false,
                None,
                None,
                false,
            )
            .unwrap();
        assert!(store.workspace_extraction().is_none());
        let non_doc = store.workspace_context("", &meta_params()).unwrap();
        assert_eq!(non_doc["target"], "non-document");
        assert_eq!(non_doc["document"]["kind"], "non-document");
        assert_eq!(non_doc["document"]["title"], "Terminal");
        assert!(non_doc["document"]["path"].is_null());
        assert!(non_doc["document"]["note"].as_str().unwrap().contains("not a document"));

        // 2. 本地图片：metadata 返回 kind/title/path/mime/fileSize，不报错。
        let img = dir.path().join("diagram.png");
        std::fs::write(&img, [0x89, b'P', b'N', b'G', 0, 1, 2, 3]).unwrap();
        let img_path = img.to_string_lossy().to_string();
        store
            .update_workspace(
                img_path.clone(),
                WorkspaceMeta {
                    kind: "image".into(),
                    title: "diagram.png".into(),
                    mime: Some("image/png".into()),
                    url: None,
                },
                None,
                true,
                None,
                None,
                false,
            )
            .unwrap();
        store
            .extract_workspace(store.workspace_extraction().unwrap())
            .await;
        let img_meta = store.workspace_context(&img_path, &meta_params()).unwrap();
        assert_eq!(img_meta["document"]["kind"], "image");
        assert_eq!(img_meta["document"]["mime"], "image/png");
        assert_eq!(img_meta["document"]["fileSize"], 8);
        assert!(img_meta["document"]["totalLines"].is_null());

        // 3. 未知二进制文件：不输出乱码，返回 fileSize 与降级说明。
        let bin = dir.path().join("archive.bin");
        std::fs::write(&bin, [0x50, 0x4b, 0x00, 0x03, 0x04]).unwrap();
        let bin_path = bin.to_string_lossy().to_string();
        store
            .update_workspace(
                bin_path.clone(),
                WorkspaceMeta {
                    kind: "binary".into(),
                    title: "archive.bin".into(),
                    mime: Some("application/octet-stream".into()),
                    url: None,
                },
                None,
                true,
                None,
                None,
                false,
            )
            .unwrap();
        store
            .extract_workspace(store.workspace_extraction().unwrap())
            .await;
        let bin_meta = store.workspace_context(&bin_path, &meta_params()).unwrap();
        assert_eq!(bin_meta["document"]["kind"], "binary");
        assert_eq!(bin_meta["document"]["fileSize"], 5);
        assert!(bin_meta["document"]["totalLines"].is_null());
        assert!(bin_meta["document"]["note"]
            .as_str()
            .unwrap()
            .contains("Binary file"));
    }

    #[test]
    fn virtual_document_cache_keys_isolate_distinct_urls_and_titles() {
        let store = CurrentDocumentContextStore::new();

        // 两个不同网页复用同一个 revision 时，大纲缓存键按 url 隔离，不会互相串台。
        store
            .update_workspace(
                String::new(),
                WorkspaceMeta {
                    kind: "browser".into(),
                    title: "Docs".into(),
                    mime: Some("text/html".into()),
                    url: Some("https://docs.example.com/a".into()),
                },
                Some("# Page A\nbody a\n".into()),
                false,
                Some("rev-1".into()),
                None,
                false,
            )
            .unwrap();
        let meta_a = store.workspace_context("", &meta_params()).unwrap();
        assert_eq!(meta_a["document"]["url"], "https://docs.example.com/a");
        assert!(meta_a["document"]["path"].is_null());
        assert_eq!(meta_a["document"]["outline"][0]["label"], "Page A");

        store
            .update_workspace(
                String::new(),
                WorkspaceMeta {
                    kind: "browser".into(),
                    title: "Docs".into(),
                    mime: Some("text/html".into()),
                    url: Some("https://docs.example.com/b".into()),
                },
                Some("# Page B\nbody b\n".into()),
                false,
                Some("rev-1".into()),
                None,
                false,
            )
            .unwrap();
        let meta_b = store.workspace_context("", &meta_params()).unwrap();
        assert_eq!(meta_b["document"]["url"], "https://docs.example.com/b");
        assert_eq!(meta_b["document"]["outline"][0]["label"], "Page B");

        // 两个无 path 的共享笔记复用同一 revision 时，按 title 隔离缓存键，且永不触发读盘抽取。
        store
            .update_workspace(
                String::new(),
                WorkspaceMeta {
                    kind: "hub-note".into(),
                    title: "Note Alpha".into(),
                    mime: None,
                    url: None,
                },
                Some("# Alpha Heading\nalpha\n".into()),
                false,
                Some("rev-1".into()),
                None,
                false,
            )
            .unwrap();
        assert!(store.workspace_extraction().is_none());
        let note_a = store.workspace_context("", &meta_params()).unwrap();
        assert_eq!(note_a["document"]["outline"][0]["label"], "Alpha Heading");
        assert!(note_a["document"].get("url").is_none());

        store
            .update_workspace(
                String::new(),
                WorkspaceMeta {
                    kind: "hub-note".into(),
                    title: "Note Beta".into(),
                    mime: None,
                    url: None,
                },
                Some("# Beta Heading\nbeta\n".into()),
                false,
                Some("rev-1".into()),
                None,
                false,
            )
            .unwrap();
        let note_b = store.workspace_context("", &meta_params()).unwrap();
        assert_eq!(note_b["document"]["outline"][0]["label"], "Beta Heading");
    }
}
