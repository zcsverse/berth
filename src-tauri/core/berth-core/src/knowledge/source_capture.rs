//! 网页来源归档核心服务：GUI / CLI / MCP 共用同一套本地处理逻辑。
//!
//! 职责：
//! 1. 正文校验、URL 规范化与正文 SHA-256 哈希计算；
//! 2. 基于已有笔记 YAML Frontmatter 的查重与乐观锁冲突保护（绝不静默覆盖手写笔记）；
//! 3. 预抓图片落盘与 SSRF 防护下的安全 HTTP 回退抓取；
//! 4. 无脚本离线 HTML 原件归档与 `berth knowledge link` 同源链接关联；
//! 5. 写入标准 YAML Frontmatter 并经 `HubSyncEngine` 入库，返回不含正文的轻量回执。

use crate::call_steps::TimedSend;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use berth_mesh::protocol::SyncKind;
use berth_mesh::{HubSyncEngine, HubSyncWriteResult, MeshMembership, NodeIdentity};
use chrono::Utc;
use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::app_error::AppCommandError;
use crate::Core;

/// 单张图片落盘大小上限：20 MB。
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// 正文过短告警阈值（按 Unicode 字符数计）。
const SHORT_CONTENT_CHARS: usize = 40;
/// 回退 HTTP 抓取图片的单次请求超时。
const IMAGE_FETCH_TIMEOUT: Duration = Duration::from_secs(10);
/// 回退 HTTP 抓取图片的最大并发数。
const IMAGE_FETCH_CONCURRENCY: usize = 4;
/// 回退 HTTP 抓取允许的最大重定向跳数。
const MAX_HTTP_REDIRECTS: usize = 3;

fn default_true() -> bool {
    true
}

/// 同 URL 正文变化时的冲突处理策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictPolicy {
    /// 默认：返回冲突提示与已有版本信息，绝不覆盖原笔记。
    #[default]
    Conflict,
    /// 另存为一条新笔记。
    #[serde(alias = "saveAsNew")]
    SaveAsNew,
    /// 校验 `base_rev` 后按乐观锁更新已有笔记。
    Update,
}

/// 预抓取的图片输入（优先消费 Electron 同 session 传来的 base64 字节）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedImageInput {
    pub src: String,
    #[serde(default)]
    pub alt: Option<String>,
    #[serde(default)]
    pub content_type: Option<String>,
    #[serde(default)]
    pub base64: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// 网页来源归档请求（前端、CLI 与 MCP 共用契约）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureWebSourceRequest {
    pub url: String,
    #[serde(default)]
    pub canonical_url: Option<String>,
    pub title: String,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub published: Option<String>,
    #[serde(default)]
    pub site_name: Option<String>,
    #[serde(default)]
    pub captured_at: Option<String>,
    pub markdown: String,
    #[serde(default)]
    pub clean_html: Option<String>,
    #[serde(default)]
    pub navigation_revision: Option<u64>,
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub images: Vec<CapturedImageInput>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default = "default_true")]
    pub archive_original: bool,
    #[serde(default = "default_true")]
    pub download_images: bool,
    #[serde(default = "default_true")]
    pub deduplicate: bool,
    #[serde(default)]
    pub note_id: Option<String>,
    #[serde(default)]
    pub base_rev: Option<i64>,
    #[serde(default)]
    pub on_conflict: Option<ConflictPolicy>,
}

/// 单张图片下载/落盘失败记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedImage {
    pub src: String,
    pub reason: String,
}

/// 网页来源归档轻量回执（绝不回传正文全文）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureWebSourceResult {
    /// `"saved"` / `"partial"` / `"conflict"` / `"unchanged"`
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_ref: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// `"new"` / `"unchanged"` / `"changed"` / `"updated"` / `"saved_as_new"`
    pub dedup_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_rev: Option<i64>,
    pub images_total: usize,
    pub images_succeeded: usize,
    pub failed_images: Vec<FailedImage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_path: Option<String>,
    pub local_attachments_only: bool,
    pub warnings: Vec<String>,
}

/// 路由命令入口：桌面宿主与无头宿主共用。
pub async fn capture_web_source_command(
    core: &Arc<Core>,
    request: CaptureWebSourceRequest,
) -> Result<CaptureWebSourceResult, AppCommandError> {
    let knowledge_files_root = crate::platform::paths::knowledge_files_dir();
    capture_web_source_with_root(&core.hub_sync, &core.data_dir, &knowledge_files_root, request)
        .await
}

/// 面向 CLI / 外部调用的入口：固定使用 `paths::knowledge_files_dir()`。
pub async fn capture_web_source(
    engine: &HubSyncEngine,
    data_dir: &Path,
    request: CaptureWebSourceRequest,
) -> Result<CaptureWebSourceResult, AppCommandError> {
    let knowledge_files_root = crate::platform::paths::knowledge_files_dir();
    capture_web_source_with_root(engine, data_dir, &knowledge_files_root, request).await
}

/// 可注入资料目录根路径的核心实现（生产传 `paths::knowledge_files_dir()`，单测可传临时目录隔离）。
pub async fn capture_web_source_with_root(
    engine: &HubSyncEngine,
    data_dir: &Path,
    knowledge_files_root: &Path,
    request: CaptureWebSourceRequest,
) -> Result<CaptureWebSourceResult, AppCommandError> {
    // 1. 基础校验
    let raw_url = request.url.trim();
    if raw_url.is_empty() {
        return Err(AppCommandError::invalid_input("来源 URL 不能为空"));
    }
    let trimmed_markdown = request.markdown.trim();
    if trimmed_markdown.is_empty() {
        return Err(AppCommandError::invalid_input("正文内容为空，无法归档"));
    }

    let mut warnings = Vec::new();
    if trimmed_markdown.chars().count() < SHORT_CONTENT_CHARS {
        warnings.push(format!(
            "正文内容过短（少于 {SHORT_CONTENT_CHARS} 字符），可能未完整提取页面主体"
        ));
    }

    // 2. URL 规范化 + 正文 SHA-256 哈希
    let normalized_url = normalize_source_url(raw_url);
    let canonical_url = request
        .canonical_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_source_url)
        .unwrap_or_else(|| normalized_url.clone());
    let content_hash = compute_content_hash(&request.markdown);

    let title = {
        let t = request.title.trim();
        if t.is_empty() {
            canonical_url.clone()
        } else {
            t.to_owned()
        }
    };
    let normalized_folder = request.folder.as_deref().and_then(normalize_folder);
    let captured_at = request
        .captured_at
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| Utc::now().to_rfc3339());

    // 入网时先追平目录，尽量发现其他设备刚写入的同源笔记。
    let _ = engine.sync_once().await;

    // 3. 查重与冲突保护
    let mut target_note: Option<(String, u64, Value, Value)> = None;
    let mut dedup_status = "new".to_owned();
    let mut existing_source_id: Option<String> = None;
    let mut existing_rev: Option<i64> = None;

    if let Some(explicit_id) = request
        .note_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let base_rev = parse_positive_base_rev(request.base_rev)?;
        let existing = load_existing_note(engine, explicit_id).await?;
        if existing.revision != base_rev {
            return Err(AppCommandError::already_exists(format!(
                "版本冲突：期望版本 {base_rev}，当前版本 {}",
                existing.revision
            )));
        }
        existing_source_id = Some(existing.id.clone());
        existing_rev = i64::try_from(existing.revision).ok();
        dedup_status = "updated".to_owned();
        target_note = Some((existing.id, existing.revision, existing.meta, existing.body));
    } else if request.deduplicate {
        if let Some(existing) =
            find_existing_by_url(engine, &canonical_url, &normalized_url).await?
        {
            existing_source_id = Some(existing.id.clone());
            existing_rev = i64::try_from(existing.revision).ok();

            if existing.content_hash.as_deref() == Some(content_hash.as_str()) {
                let existing_folder = existing
                    .meta
                    .get("folder")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let existing_title = existing
                    .meta
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or(&title)
                    .to_owned();
                return Ok(CaptureWebSourceResult {
                    status: "unchanged".to_owned(),
                    source_id: Some(existing.id.clone()),
                    content_ref: Some(format!("knowledge:{}", existing.id)),
                    title: existing_title,
                    folder: existing_folder,
                    dedup_status: "unchanged".to_owned(),
                    existing_source_id,
                    existing_rev,
                    images_total: 0,
                    images_succeeded: 0,
                    failed_images: Vec::new(),
                    archive_path: None,
                    local_attachments_only: false,
                    warnings,
                });
            }

            let policy = request.on_conflict.unwrap_or(ConflictPolicy::Conflict);
            match policy {
                ConflictPolicy::Conflict => {
                    warnings.push(format!(
                        "检测到同来源 URL 的已有笔记（ID: {}，版本: {}），正文已变化；已保留原笔记不覆盖，请使用 save_as_new 另存或携带 baseRev 使用 update 更新",
                        existing.id, existing.revision
                    ));
                    return Ok(CaptureWebSourceResult {
                        status: "conflict".to_owned(),
                        source_id: None,
                        content_ref: None,
                        title,
                        folder: normalized_folder,
                        dedup_status: "changed".to_owned(),
                        existing_source_id,
                        existing_rev,
                        images_total: 0,
                        images_succeeded: 0,
                        failed_images: Vec::new(),
                        archive_path: None,
                        local_attachments_only: false,
                        warnings,
                    });
                }
                ConflictPolicy::SaveAsNew => {
                    dedup_status = "saved_as_new".to_owned();
                }
                ConflictPolicy::Update => {
                    let base_rev = parse_positive_base_rev(request.base_rev)?;
                    if existing.revision != base_rev {
                        return Err(AppCommandError::already_exists(format!(
                            "版本冲突：期望版本 {base_rev}，当前版本 {}",
                            existing.revision
                        )));
                    }
                    dedup_status = "updated".to_owned();
                    target_note = Some((
                        existing.id,
                        existing.revision,
                        existing.meta,
                        existing.body,
                    ));
                }
            }
        }
    }

    // 4. 图片落盘与安全 HTTP 回退
    let source_slug = build_source_slug(&title, &canonical_url);
    let source_dir = knowledge_files_root.join("web-sources").join(&source_slug);

    let mut rewritten_markdown = request.markdown.clone();
    let mut rewritten_html = request.clean_html.clone();

    let mut images_total = 0usize;
    let mut images_succeeded = 0usize;
    let mut failed_images = Vec::new();

    if request.download_images && !request.images.is_empty() {
        images_total = request.images.len();
        let outcomes = resolve_images(&request.images).await;
        let images_dir = source_dir.join("images");
        let mut dir_created = false;
        let mut url_map: HashMap<String, (String, String)> = HashMap::new();

        for outcome in outcomes {
            match outcome {
                ImageResolveOutcome::Ok {
                    index,
                    src,
                    bytes,
                    ext,
                } => {
                    if !dir_created {
                        std::fs::create_dir_all(&images_dir).map_err(AppCommandError::io)?;
                        dir_created = true;
                    }
                    let file_name = format!("img-{:03}.{ext}", index + 1);
                    let file_path = images_dir.join(&file_name);
                    if let Err(err) = std::fs::write(&file_path, &bytes) {
                        failed_images.push(FailedImage {
                            src,
                            reason: format!("写入本地图片失败: {err}"),
                        });
                        continue;
                    }
                    let berth_uri =
                        build_berth_file_uri(data_dir, knowledge_files_root, &file_path)?;
                    let rel_for_html = format!("images/{file_name}");
                    url_map.insert(src, (berth_uri, rel_for_html));
                    images_succeeded += 1;
                }
                ImageResolveOutcome::Err { src, reason } => {
                    failed_images.push(FailedImage { src, reason });
                }
            }
        }

        for (orig_src, (berth_uri, rel_html)) in &url_map {
            rewritten_markdown = rewritten_markdown.replace(orig_src, berth_uri);
            if let Some(html) = rewritten_html.as_mut() {
                *html = replace_html_src(html, orig_src, rel_html);
            }
        }

        if !failed_images.is_empty() {
            warnings.push(format!(
                "部分图片落盘失败（失败 {} / 共 {} 张），失败图片保留原始链接",
                failed_images.len(),
                images_total
            ));
        }
    }

    // 5. 离线安全 HTML 原件与 `berth knowledge link` 关联
    let mut archive_path: Option<String> = None;
    let mut original_archive_link: Option<String> = None;

    if request.archive_original {
        if let Some(html_body) = rewritten_html
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            std::fs::create_dir_all(&source_dir).map_err(AppCommandError::io)?;
            let safe_doc = build_offline_html(
                &title,
                raw_url,
                request.author.as_deref(),
                request.published.as_deref(),
                request.site_name.as_deref(),
                &captured_at,
                html_body,
            );
            let html_file = source_dir.join("original.html");
            std::fs::write(&html_file, safe_doc.as_bytes()).map_err(AppCommandError::io)?;
            let link = build_knowledge_file_link(data_dir, knowledge_files_root, &html_file)?;
            archive_path = Some(html_file.to_string_lossy().into_owned());
            original_archive_link = Some(link);
        }
    }

    // 6. 组装标准 YAML Frontmatter + 正文 + 原始归档行
    let status = if failed_images.is_empty() {
        "saved".to_owned()
    } else {
        "partial".to_owned()
    };

    let has_local_attachments = images_succeeded > 0 || archive_path.is_some();
    let is_shared_hub = engine.status().configured;
    let local_attachments_only = is_shared_hub && has_local_attachments;
    if local_attachments_only {
        warnings.push(
            "当前知识库连接共享 Hub，本地图片与离线原件仅保存在本机资料目录，其他设备可能无法直接访问"
                .to_owned(),
        );
    }

    let frontmatter = build_frontmatter(
        raw_url,
        &canonical_url,
        &content_hash,
        &captured_at,
        request.author.as_deref(),
        request.published.as_deref(),
        &status,
        local_attachments_only,
    );

    let mut final_markdown = format!("{frontmatter}\n{}", rewritten_markdown.trim());
    if let Some(link) = &original_archive_link {
        final_markdown.push_str(&format!("\n\n---\n原始归档：{link}"));
    }

    // 7. 复用 HubSyncEngine 入库
    let (note_id, write_rev, mut meta, mut body) = match target_note {
        Some((id, rev, meta, body)) => (id, rev, meta, body),
        None => (
            format!("note_{}", uuid::Uuid::new_v4()),
            0,
            json!({ "tags": [] }),
            json!({}),
        ),
    };

    if !meta.is_object() {
        meta = json!({ "tags": [] });
    }
    if !body.is_object() {
        body = json!({});
    }

    let excerpt: String = rewritten_markdown.trim().chars().take(200).collect();
    if let Some(m) = meta.as_object_mut() {
        m.insert("title".into(), json!(&title));
        m.insert("excerpt".into(), json!(excerpt));
        m.insert("sourceUrl".into(), json!(raw_url));
        m.insert("canonicalUrl".into(), json!(&canonical_url));
        m.insert("contentHash".into(), json!(&content_hash));
        m.insert("archiveStatus".into(), json!(&status));
        m.insert("localAttachmentsOnly".into(), json!(local_attachments_only));
        if let Some(folder_arg) = request.folder.as_deref() {
            match normalize_folder(folder_arg) {
                Some(path) => {
                    m.insert("folder".into(), json!(path));
                }
                None => {
                    m.remove("folder");
                }
            }
        }
        // 使用服务端时间，与 `berth knowledge save` 一致。
        m.remove("updatedAt");
    }
    body["markdown"] = json!(final_markdown);

    let final_folder = meta
        .get("folder")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);

    let write_res = engine
        .put_item(SyncKind::Knowledge, &note_id, write_rev, meta, body)
        .await
        .map_err(|err| AppCommandError::task_execution_failed(format!("写入知识库失败: {err}")))?;

    let applied_id = match write_res {
        HubSyncWriteResult::Applied { header } => header.id,
        HubSyncWriteResult::Conflict { conflict } => {
            return Err(AppCommandError::already_exists(format!(
                "版本冲突，当前版本 {}",
                conflict.current_rev
            )));
        }
    };

    Ok(CaptureWebSourceResult {
        status,
        source_id: Some(applied_id.clone()),
        content_ref: Some(format!("knowledge:{applied_id}")),
        title,
        folder: final_folder,
        dedup_status,
        existing_source_id,
        existing_rev,
        images_total,
        images_succeeded,
        failed_images,
        archive_path,
        local_attachments_only,
        warnings,
    })
}

/// 校验并转换正整数版本号。
fn parse_positive_base_rev(base_rev: Option<i64>) -> Result<u64, AppCommandError> {
    match base_rev {
        Some(rev) if rev > 0 => Ok(rev as u64),
        Some(_) => Err(AppCommandError::invalid_input("baseRev 必须为正整数")),
        None => Err(AppCommandError::invalid_input(
            "更新已有笔记必须提供 baseRev 进行版本冲突检查",
        )),
    }
}

/// 目录路径规范化，与 `berth knowledge save` 及前端 `normalizeNoteFolder` 同一规则。
pub fn normalize_folder(folder: &str) -> Option<String> {
    let joined = folder
        .replace('\\', "/")
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    (!joined.is_empty()).then_some(joined)
}

/// URL 规范化：去 fragment、小写 scheme/host、剥离常见跟踪参数、去多余尾斜杠。
pub fn normalize_source_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let Ok(mut parsed) = reqwest::Url::parse(trimmed) else {
        let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
        return without_frag.trim_end_matches('/').to_owned();
    };

    parsed.set_fragment(None);

    let kept_pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| !is_tracking_param(k))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();

    if kept_pairs.is_empty() {
        parsed.set_query(None);
    } else {
        let mut serializer = parsed.query_pairs_mut();
        serializer.clear();
        for (k, v) in kept_pairs {
            serializer.append_pair(&k, &v);
        }
    }

    let path = parsed.path().to_owned();
    if path.len() > 1 && path.ends_with('/') {
        let stripped = path.trim_end_matches('/');
        parsed.set_path(if stripped.is_empty() { "/" } else { stripped });
    }

    let mut out = parsed.to_string();
    if parsed.query().is_none() && parsed.path() == "/" && out.ends_with('/') {
        out.pop();
    }
    out
}

fn is_tracking_param(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.starts_with("utm_")
        || matches!(lower.as_str(), "fbclid" | "gclid" | "spm" | "ref_src")
}

/// 计算正文规范化 SHA-256 哈希（统一换行并去除首尾空白）。
pub fn compute_content_hash(markdown: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let digest = Sha256::digest(normalized.trim().as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[derive(Debug, Default)]
struct FrontmatterFields {
    source_url: Option<String>,
    canonical_url: Option<String>,
    content_hash: Option<String>,
}

/// 解析笔记顶部的 YAML Frontmatter（仅提取去重所需字段）。
fn parse_frontmatter(markdown: &str) -> FrontmatterFields {
    let mut fields = FrontmatterFields::default();
    let text = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    let rest = if let Some(r) = text.strip_prefix("---\n") {
        r
    } else if let Some(r) = text.strip_prefix("---\r\n") {
        r
    } else {
        return fields;
    };

    for raw_line in rest.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.trim() == "---" {
            break;
        }
        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let value = unquote_yaml_scalar(val.trim());
        if value.is_empty() {
            continue;
        }
        match key {
            "source_url" => fields.source_url = Some(value),
            "canonical_url" => fields.canonical_url = Some(value),
            "content_hash" => fields.content_hash = Some(value),
            _ => {}
        }
    }
    fields
}

fn unquote_yaml_scalar(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        let inner = &raw[1..raw.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        out
    } else if raw.len() >= 2 && raw.starts_with('\'') && raw.ends_with('\'') {
        raw[1..raw.len() - 1].replace("''", "'")
    } else {
        raw.to_owned()
    }
}

fn yaml_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

#[allow(clippy::too_many_arguments)]
fn build_frontmatter(
    source_url: &str,
    canonical_url: &str,
    content_hash: &str,
    captured_at: &str,
    author: Option<&str>,
    published: Option<&str>,
    archive_status: &str,
    local_attachments_only: bool,
) -> String {
    let mut lines = vec![
        "---".to_owned(),
        format!("source_url: {}", yaml_quote(source_url)),
        format!("canonical_url: {}", yaml_quote(canonical_url)),
        format!("content_hash: {}", yaml_quote(content_hash)),
        format!("captured_at: {}", yaml_quote(captured_at)),
    ];
    if let Some(author) = author.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("author: {}", yaml_quote(author)));
    }
    if let Some(published) = published.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("published: {}", yaml_quote(published)));
    }
    lines.push(format!("archive_status: {}", yaml_quote(archive_status)));
    lines.push(format!("local_attachments_only: {local_attachments_only}"));
    lines.push("---".to_owned());
    lines.join("\n")
}

struct ExistingNote {
    id: String,
    revision: u64,
    content_hash: Option<String>,
    meta: Value,
    body: Value,
}

async fn load_existing_note(
    engine: &HubSyncEngine,
    id: &str,
) -> Result<ExistingNote, AppCommandError> {
    let item = engine
        .get_item(SyncKind::Knowledge, id)
        .await
        .map_err(|err| AppCommandError::task_execution_failed(format!("读取笔记失败: {err}")))?
        .item
        .filter(|n| !n.deleted)
        .ok_or_else(|| AppCommandError::not_found(format!("未找到笔记 {id}")))?;
    let fm = item
        .body
        .get("markdown")
        .and_then(Value::as_str)
        .map(parse_frontmatter)
        .unwrap_or_default();
    let content_hash = fm.content_hash.or_else(|| {
        item.meta
            .get("contentHash")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
    });
    Ok(ExistingNote {
        id: item.id,
        revision: item.revision,
        content_hash,
        meta: item.meta,
        body: item.body,
    })
}

/// 在现有知识库笔记中按 `canonical_url` 或 `source_url` 查重（以 YAML Frontmatter 为准）。
async fn find_existing_by_url(
    engine: &HubSyncEngine,
    canonical_url: &str,
    normalized_url: &str,
) -> Result<Option<ExistingNote>, AppCommandError> {
    let headers = engine.list_catalog(Some(SyncKind::Knowledge));
    let url_matches = |candidate: &str| {
        let norm = normalize_source_url(candidate);
        norm == canonical_url || norm == normalized_url
    };

    for header in headers {
        if header.deleted {
            continue;
        }
        let Ok(read) = engine.get_item(SyncKind::Knowledge, &header.id).await else {
            continue;
        };
        let Some(item) = read.item.filter(|n| !n.deleted) else {
            continue;
        };
        let markdown = item
            .body
            .get("markdown")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let fm = parse_frontmatter(markdown);

        let fm_matched = fm.canonical_url.as_deref().is_some_and(url_matches)
            || fm.source_url.as_deref().is_some_and(url_matches);
        let meta_matched = ["canonicalUrl", "sourceUrl", "url"].iter().any(|k| {
            item.meta
                .get(*k)
                .and_then(Value::as_str)
                .is_some_and(url_matches)
        });

        if fm_matched || meta_matched {
            let content_hash = fm.content_hash.or_else(|| {
                item.meta
                    .get("contentHash")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            });
            return Ok(Some(ExistingNote {
                id: item.id,
                revision: item.revision,
                content_hash,
                meta: item.meta,
                body: item.body,
            }));
        }
    }
    Ok(None)
}

enum ImageResolveOutcome {
    Ok {
        index: usize,
        src: String,
        bytes: Vec<u8>,
        ext: String,
    },
    Err {
        src: String,
        reason: String,
    },
}

/// 并发解析图片：优先解码同 session 传入的 base64，缺省且无错误时走 SSRF 防护 HTTP 回退。
async fn resolve_images(images: &[CapturedImageInput]) -> Vec<ImageResolveOutcome> {
    let http_client = build_safe_http_client();

    let owned: Vec<(usize, CapturedImageInput)> = images.iter().cloned().enumerate().collect();
    let mut outcomes: Vec<(usize, ImageResolveOutcome)> = stream::iter(owned)
        .map(|(index, img)| {
            let client = http_client.clone();
            async move {
                let outcome = resolve_single_image(index, img, client.as_ref()).await;
                (index, outcome)
            }
        })
        .buffer_unordered(IMAGE_FETCH_CONCURRENCY)
        .collect()
        .await;

    outcomes.sort_by_key(|(idx, _)| *idx);
    outcomes.into_iter().map(|(_, o)| o).collect()
}

async fn resolve_single_image(
    index: usize,
    img: CapturedImageInput,
    client: Option<&reqwest::Client>,
) -> ImageResolveOutcome {
    // 1. 优先消费 Electron 同 session 抓好的 base64
    if let Some(b64) = img
        .base64
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let (data_uri_mime, raw_b64) = split_data_uri(b64);
        match base64::engine::general_purpose::STANDARD.decode(raw_b64) {
            Ok(bytes) => {
                if bytes.is_empty() {
                    return ImageResolveOutcome::Err {
                        src: img.src,
                        reason: "图片内容为空".to_owned(),
                    };
                }
                if bytes.len() > MAX_IMAGE_BYTES {
                    return ImageResolveOutcome::Err {
                        src: img.src,
                        reason: format!("图片超过 20 MB 上限（{} 字节）", bytes.len()),
                    };
                }
                let mime = img.content_type.as_deref().or(data_uri_mime);
                let ext = infer_image_ext(mime, &img.src, &bytes);
                return ImageResolveOutcome::Ok {
                    index,
                    src: img.src,
                    bytes,
                    ext,
                };
            }
            Err(err) => {
                return ImageResolveOutcome::Err {
                    src: img.src,
                    reason: format!("base64 解码失败: {err}"),
                };
            }
        }
    }

    // 2. 前端/Electron 已明确报告抓取失败，不再重复请求
    if let Some(err) = img
        .error
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return ImageResolveOutcome::Err {
            src: img.src,
            reason: err.to_owned(),
        };
    }

    // 3. 安全 HTTP 回退抓取（SSRF 防护 + 10s 超时 + 20 MB 上限）
    let Some(client) = client else {
        return ImageResolveOutcome::Err {
            src: img.src,
            reason: "HTTP 客户端初始化失败".to_owned(),
        };
    };

    match fetch_image_safe(client, &img.src).await {
        Ok((bytes, fetched_mime)) => {
            let mime = fetched_mime.as_deref().or(img.content_type.as_deref());
            let ext = infer_image_ext(mime, &img.src, &bytes);
            ImageResolveOutcome::Ok {
                index,
                src: img.src,
                bytes,
                ext,
            }
        }
        Err(reason) => ImageResolveOutcome::Err {
            src: img.src,
            reason,
        },
    }
}

fn build_safe_http_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(IMAGE_FETCH_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("BerthWebCapture/1.0")
        .build()
        .ok()
}

/// 校验 URL 是否为允许的公网 HTTP(S) 地址（拒绝 `file://`、回环、内网 IP 与本地域名）。
pub fn validate_public_http_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|e| format!("无效图片 URL: {e}"))?;
    match url.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(format!("SSRF 防护拦截：不支持的协议 `{scheme}://`"));
        }
    }
    let host = url
        .host_str()
        .ok_or_else(|| "SSRF 防护拦截：缺少主机名".to_owned())?;
    let lower_host = host.trim_end_matches('.').to_ascii_lowercase();
    if lower_host == "localhost"
        || lower_host.ends_with(".localhost")
        || lower_host.ends_with(".local")
        || lower_host.ends_with(".internal")
    {
        return Err(format!("SSRF 防护拦截：禁止访问本机或内网域名 `{host}`"));
    }

    let bare_host = lower_host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare_host.parse::<IpAddr>() {
        if is_forbidden_ip(ip) {
            return Err(format!("SSRF 防护拦截：禁止访问非公网 IP `{ip}`"));
        }
    }
    Ok(url)
}

/// 检查 IP 是否属于回环、私有、链路本地或其他非公网地址段。
pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    }
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        // CGNAT 100.64.0.0/10
        || (a == 100 && (64..=127).contains(&b))
        // 基准测试 198.18.0.0/15
        || (a == 198 && (18..=19).contains(&b))
        // 保留地址 240.0.0.0/4 及 0.0.0.0/8
        || a == 0
        || a >= 240
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(mapped);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Unique local fc00::/7
        || (seg0 & 0xfe00) == 0xfc00
        // Link-local fe80::/10
        || (seg0 & 0xffc0) == 0xfe80
}

async fn check_dns_public(url: &reqwest::Url) -> Result<(), String> {
    let host = url
        .host_str()
        .ok_or_else(|| "SSRF 防护拦截：缺少主机名".to_owned())?;
    let port = url.port_or_known_default().unwrap_or(80);
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return if is_forbidden_ip(ip) {
            Err(format!("SSRF 防护拦截：禁止访问非公网 IP `{ip}`"))
        } else {
            Ok(())
        };
    }
    let addrs = tokio::net::lookup_host((bare, port))
        .await
        .map_err(|e| format!("DNS 解析失败: {e}"))?;
    let mut resolved_any = false;
    for addr in addrs {
        resolved_any = true;
        if is_forbidden_ip(addr.ip()) {
            return Err(format!(
                "SSRF 防护拦截：域名 `{host}` 解析到非公网 IP `{}`",
                addr.ip()
            ));
        }
    }
    if !resolved_any {
        return Err(format!("DNS 未返回有效地址: `{host}`"));
    }
    Ok(())
}

/// 带 SSRF 防护与重定向校验的安全图片下载。
async fn fetch_image_safe(
    client: &reqwest::Client,
    raw_url: &str,
) -> Result<(Vec<u8>, Option<String>), String> {
    let mut current = validate_public_http_url(raw_url)?;
    for hop in 0..=MAX_HTTP_REDIRECTS {
        check_dns_public(&current).await?;
        let resp = client
            .get(current.clone())
            .timed_send()
            .await
            .map_err(|e| format!("HTTP 请求失败: {e}"))?;

        if resp.status().is_redirection() {
            if hop == MAX_HTTP_REDIRECTS {
                return Err("图片重定向次数过多".to_owned());
            }
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "重定向响应缺少 Location 头".to_owned())?;
            let next = current
                .join(location)
                .map_err(|e| format!("无效重定向地址: {e}"))?;
            current = validate_public_http_url(next.as_str())?;
            continue;
        }

        if !resp.status().is_success() {
            return Err(format!("HTTP 状态异常: {}", resp.status()));
        }

        if let Some(len) = resp.content_length() {
            if len as usize > MAX_IMAGE_BYTES {
                return Err(format!("图片超过 20 MB 上限（{len} 字节）"));
            }
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);

        let mut bytes = Vec::new();
        let mut body_stream = resp.bytes_stream();
        while let Some(chunk) = body_stream.next().await {
            let chunk = chunk.map_err(|e| format!("读取图片流失败: {e}"))?;
            if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
                return Err("图片超过 20 MB 上限".to_owned());
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err("图片响应为空".to_owned());
        }
        return Ok((bytes, content_type));
    }
    Err("图片下载中止".to_owned())
}

fn split_data_uri(input: &str) -> (Option<&str>, &str) {
    if let Some(rest) = input.strip_prefix("data:") {
        if let Some((meta, payload)) = rest.split_once(',') {
            let mime = meta.split(';').next().filter(|s| !s.is_empty());
            return (mime, payload);
        }
    }
    (None, input)
}

fn infer_image_ext(content_type: Option<&str>, src: &str, bytes: &[u8]) -> String {
    if let Some(ct) = content_type {
        let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        let mapped = match mime.as_str() {
            "image/png" => Some("png"),
            "image/jpeg" | "image/jpg" => Some("jpg"),
            "image/webp" => Some("webp"),
            "image/gif" => Some("gif"),
            "image/svg+xml" => Some("svg"),
            "image/avif" => Some("avif"),
            "image/bmp" => Some("bmp"),
            "image/x-icon" | "image/vnd.microsoft.icon" => Some("ico"),
            _ => None,
        };
        if let Some(ext) = mapped {
            return ext.to_owned();
        }
    }

    // 魔数回退识别常见格式
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "png".to_owned();
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "jpg".to_owned();
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "gif".to_owned();
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "webp".to_owned();
    }

    if let Ok(parsed) = reqwest::Url::parse(src) {
        if let Some(ext) = Path::new(parsed.path())
            .extension()
            .and_then(|e| e.to_str())
        {
            let lower = ext.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" | "avif" | "bmp" | "ico"
            ) {
                return if lower == "jpeg" {
                    "jpg".to_owned()
                } else {
                    lower
                };
            }
        }
    }

    "bin".to_owned()
}

/// 生成安全且唯一的来源附件子目录名。
fn build_source_slug(title: &str, canonical_url: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    let hash = compute_content_hash(canonical_url);
    let short_hash = &hash[..8];
    let unique = &uuid::Uuid::new_v4().simple().to_string()[..6];
    if slug.is_empty() {
        format!("source-{short_hash}-{unique}")
    } else {
        format!("{slug}-{short_hash}-{unique}")
    }
}

/// 构造 `berth://file/<node_id>/<encoded_rel>` URI，与 `berth knowledge link` 一致。
fn build_berth_file_uri(
    data_dir: &Path,
    knowledge_files_root: &Path,
    file_path: &Path,
) -> Result<String, AppCommandError> {
    let canonical_file = std::fs::canonicalize(file_path).map_err(AppCommandError::io)?;
    let canonical_root =
        std::fs::canonicalize(knowledge_files_root).map_err(AppCommandError::io)?;
    let rel = canonical_file
        .strip_prefix(&canonical_root)
        .map_err(|_| {
            AppCommandError::invalid_input(format!(
                "文件 {} 不在资料目录 {} 内",
                file_path.display(),
                knowledge_files_root.display()
            ))
        })?;
    let node = NodeIdentity::load_or_create(MeshMembership::identity_path(data_dir))
        .map_err(|e| AppCommandError::task_execution_failed(format!("读取节点身份失败: {e}")))?
        .node_id();
    let encoded: Vec<String> = rel
        .components()
        .map(|part| encode_uri_segment(&part.as_os_str().to_string_lossy()))
        .collect();
    Ok(format!("berth://file/{node}/{}", encoded.join("/")))
}

/// 生成与 `berth knowledge link` 完全一致的 Markdown 原件链接 `[文件名](berth://file/...)`。
fn build_knowledge_file_link(
    data_dir: &Path,
    knowledge_files_root: &Path,
    file_path: &Path,
) -> Result<String, AppCommandError> {
    // 生产路径直接复用 `berth_project_core::sources::file_link` 单一实现；
    // 单测隔离目录时使用完全等价的链接构造逻辑。
    let default_root = crate::platform::paths::knowledge_files_dir();
    let same_root = std::fs::canonicalize(knowledge_files_root).ok()
        == std::fs::canonicalize(&default_root).ok()
        && std::fs::canonicalize(&default_root).is_ok();
    if same_root {
        return berth_project_core::sources::file_link(data_dir, file_path, None)
            .map_err(AppCommandError::invalid_input);
    }

    let uri = build_berth_file_uri(data_dir, knowledge_files_root, file_path)?;
    let name = file_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "original.html".to_owned());
    Ok(format!("[{name}]({uri})"))
}

fn encode_uri_segment(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn replace_html_src(html: &str, orig_src: &str, replacement: &str) -> String {
    let escaped_amp = orig_src.replace('&', "&amp;");
    html.replace(orig_src, replacement)
        .replace(&escaped_amp, replacement)
}

/// 二次清洗 HTML，确保不含任何 `<script` 标签或 `javascript:` 链接。
fn sanitize_html_no_script(html: &str) -> String {
    let mut out = html.to_owned();
    // 循环剥离 `<script ...>...</script>` 块（不区分大小写）
    loop {
        let lower = out.to_ascii_lowercase();
        let Some(start) = lower.find("<script") else {
            break;
        };
        if let Some(close_rel) = lower[start..].find("</script>") {
            let end = start + close_rel + "</script>".len();
            out.replace_range(start..end, "");
        } else if let Some(gt_rel) = lower[start..].find('>') {
            let end = start + gt_rel + 1;
            out.replace_range(start..end, "");
        } else {
            out.truncate(start);
            break;
        }
    }
    // 兜底清除残留的 `javascript:` 伪协议
    let mut cleaned = String::with_capacity(out.len());
    let lower = out.to_ascii_lowercase();
    let mut cursor = 0usize;
    while let Some(pos) = lower[cursor..].find("javascript:") {
        let abs = cursor + pos;
        cleaned.push_str(&out[cursor..abs]);
        cursor = abs + "javascript:".len();
    }
    cleaned.push_str(&out[cursor..]);
    cleaned
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// 封装自包含无脚本离线 HTML 文档。
fn build_offline_html(
    title: &str,
    url: &str,
    author: Option<&str>,
    published: Option<&str>,
    site_name: Option<&str>,
    captured_at: &str,
    clean_html: &str,
) -> String {
    let safe_body = sanitize_html_no_script(clean_html);
    let mut meta_parts = Vec::new();
    if let Some(site) = site_name.map(str::trim).filter(|s| !s.is_empty()) {
        meta_parts.push(format!("站点：{}", escape_html(site)));
    }
    if let Some(author) = author.map(str::trim).filter(|s| !s.is_empty()) {
        meta_parts.push(format!("作者：{}", escape_html(author)));
    }
    if let Some(pub_time) = published.map(str::trim).filter(|s| !s.is_empty()) {
        meta_parts.push(format!("发布时间：{}", escape_html(pub_time)));
    }
    meta_parts.push(format!("归档时间：{}", escape_html(captured_at)));
    let meta_line = meta_parts.join(" · ");
    let escaped_title = escape_html(title);
    let escaped_url = escape_html(url);

    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escaped_title}</title>
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.7; max-width: 820px; margin: 2rem auto; padding: 0 1.25rem; color: #1f2328; background: #fff; }}
  header {{ border-bottom: 1px solid #d0d7de; padding-bottom: 1rem; margin-bottom: 1.5rem; }}
  h1 {{ font-size: 1.75rem; margin: 0 0 0.5rem; }}
  .source-meta {{ font-size: 0.875rem; color: #57606a; margin: 0.25rem 0; word-break: break-all; }}
  img {{ max-width: 100%; height: auto; }}
  pre {{ background: #f6f8fa; padding: 0.75rem 1rem; border-radius: 6px; overflow-x: auto; }}
  code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }}
  table {{ border-collapse: collapse; width: 100%; margin: 1rem 0; }}
  th, td {{ border: 1px solid #d0d7de; padding: 0.5rem 0.75rem; text-align: left; }}
</style>
</head>
<body>
<header>
  <h1>{escaped_title}</h1>
  <p class="source-meta">原始链接：<a href="{escaped_url}" rel="noopener noreferrer">{escaped_url}</a></p>
  <p class="source-meta">{meta_line}</p>
</header>
<main>
{safe_body}
</main>
</body>
</html>
"#
    )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    /// 1x1 最小合法 PNG 字节的 base64。
    const TINY_PNG_B64: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

    fn sample_markdown() -> String {
        r#"这是一篇关于分布式存储与本地优先架构的深度技术文章，包含多张配图、代码块与对比表格，用于验证网页来源归档全流程。

![架构图](https://cdn.example.com/images/arch.png)

```rust
fn main() {
    println!("hello berth");
}
```

| 方案 | 延迟 | 离线能力 |
| --- | --- | --- |
| 本地优先 | 低 | 完整 |
| 纯云端 | 中 | 无 |

![流程图](https://cdn.example.com/images/flow.jpg)
"#
        .to_owned()
    }

    fn sample_html() -> String {
        r#"<article>
<p>这是一篇关于分布式存储与本地优先架构的深度技术文章。</p>
<img src="https://cdn.example.com/images/arch.png" alt="架构图" />
<script>alert("xss")</script>
<pre><code>fn main() {}</code></pre>
<img src="https://cdn.example.com/images/flow.jpg" alt="流程图" />
</article>"#
            .to_owned()
    }

    fn base_request() -> CaptureWebSourceRequest {
        CaptureWebSourceRequest {
            url: "https://EXAMPLE.com/posts/local-first/?utm_source=twitter&utm_medium=social&id=42#section-2"
                .to_owned(),
            canonical_url: None,
            title: "本地优先架构实践".to_owned(),
            author: Some("张三".to_owned()),
            published: Some("2026-04-01".to_owned()),
            site_name: Some("技术博客".to_owned()),
            captured_at: Some("2026-04-10T08:00:00Z".to_owned()),
            markdown: sample_markdown(),
            clean_html: Some(sample_html()),
            navigation_revision: Some(1),
            tab_id: Some("tab-1".to_owned()),
            images: vec![
                CapturedImageInput {
                    src: "https://cdn.example.com/images/arch.png".to_owned(),
                    alt: Some("架构图".to_owned()),
                    content_type: Some("image/png".to_owned()),
                    base64: Some(TINY_PNG_B64.to_owned()),
                    error: None,
                },
                CapturedImageInput {
                    src: "https://cdn.example.com/images/flow.jpg".to_owned(),
                    alt: Some("流程图".to_owned()),
                    content_type: Some("image/jpeg".to_owned()),
                    base64: Some(TINY_PNG_B64.to_owned()),
                    error: None,
                },
            ],
            folder: Some("技术\\架构//本地优先/".to_owned()),
            archive_original: true,
            download_images: true,
            deduplicate: true,
            note_id: None,
            base_rev: None,
            on_conflict: None,
        }
    }

    #[test]
    fn normalize_url_strips_tracking_fragment_and_trailing_slash() {
        assert_eq!(
            normalize_source_url(
                "https://Example.COM/a/b/?utm_source=x&fbclid=1&id=7&gclid=2&spm=3&ref_src=4#top"
            ),
            "https://example.com/a/b?id=7"
        );
        assert_eq!(
            normalize_source_url("https://Example.COM/?utm_campaign=abc#frag"),
            "https://example.com"
        );
    }

    #[tokio::test]
    async fn capture_saves_images_html_frontmatter_and_folder() {
        let data_dir = tempfile::tempdir().unwrap();
        let files_dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(data_dir.path(), Default::default()).unwrap();

        let result = capture_web_source_with_root(
            &engine,
            data_dir.path(),
            files_dir.path(),
            base_request(),
        )
        .await
        .expect("capture should succeed");

        assert_eq!(result.status, "saved");
        assert_eq!(result.dedup_status, "new");
        assert_eq!(result.folder.as_deref(), Some("技术/架构/本地优先"));
        assert_eq!(result.images_total, 2);
        assert_eq!(result.images_succeeded, 2);
        assert!(result.failed_images.is_empty());
        assert!(!result.local_attachments_only);
        assert!(result.warnings.is_empty());

        let source_id = result.source_id.as_deref().expect("source_id");
        assert_eq!(
            result.content_ref.as_deref(),
            Some(format!("knowledge:{source_id}").as_str())
        );

        // 验证离线 HTML 存在、无脚本、图片路径已重写为相对路径
        let archive_path = PathBuf::from(result.archive_path.as_deref().expect("archive_path"));
        assert!(archive_path.is_file());
        let html_content = std::fs::read_to_string(&archive_path).unwrap();
        assert!(!html_content.to_ascii_lowercase().contains("<script"));
        assert!(html_content.contains("images/img-001.png"));
        assert!(html_content.contains("images/img-002.jpg"));

        // 验证落盘图片存在
        let parent = archive_path.parent().unwrap();
        assert!(parent.join("images/img-001.png").is_file());
        assert!(parent.join("images/img-002.jpg").is_file());

        // 验证入库笔记正文含 Frontmatter、代码块、表格、图片 berth://file 链接与原始归档行
        let stored = engine
            .get_item(SyncKind::Knowledge, source_id)
            .await
            .unwrap()
            .item
            .expect("stored note");
        assert_eq!(stored.meta["folder"], "技术/架构/本地优先");
        let md = stored.body["markdown"].as_str().unwrap();
        assert!(md.starts_with("---\n"));
        assert!(md.contains("canonical_url: \"https://example.com/posts/local-first?id=42\""));
        assert!(md.contains("author: \"张三\""));
        assert!(md.contains("published: \"2026-04-01\""));
        assert!(md.contains("archive_status: \"saved\""));
        assert!(md.contains("local_attachments_only: false"));
        assert!(md.contains("```rust"));
        assert!(md.contains("| 本地优先 | 低 | 完整 |"));
        assert!(md.contains("berth://file/"));
        assert!(md.contains("原始归档：[original.html](berth://file/"));
    }

    #[tokio::test]
    async fn duplicate_same_url_and_hash_returns_unchanged_without_new_note() {
        let data_dir = tempfile::tempdir().unwrap();
        let files_dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(data_dir.path(), Default::default()).unwrap();

        let first = capture_web_source_with_root(
            &engine,
            data_dir.path(),
            files_dir.path(),
            base_request(),
        )
        .await
        .unwrap();
        let first_id = first.source_id.clone().unwrap();

        // 换掉跟踪参数和 fragment，正文不变，应命中 unchanged
        let mut second_req = base_request();
        second_req.url =
            "https://example.com/posts/local-first?id=42&fbclid=xyz#other".to_owned();
        let second =
            capture_web_source_with_root(&engine, data_dir.path(), files_dir.path(), second_req)
                .await
                .unwrap();

        assert_eq!(second.status, "unchanged");
        assert_eq!(second.dedup_status, "unchanged");
        assert_eq!(second.source_id.as_deref(), Some(first_id.as_str()));
        assert_eq!(second.existing_source_id.as_deref(), Some(first_id.as_str()));
        assert_eq!(second.existing_rev, Some(1));
        assert_eq!(engine.list_catalog(Some(SyncKind::Knowledge)).len(), 1);
    }

    #[tokio::test]
    async fn changed_content_respects_conflict_save_as_new_and_update_optimistic_lock() {
        let data_dir = tempfile::tempdir().unwrap();
        let files_dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(data_dir.path(), Default::default()).unwrap();

        let first = capture_web_source_with_root(
            &engine,
            data_dir.path(),
            files_dir.path(),
            base_request(),
        )
        .await
        .unwrap();
        let first_id = first.source_id.clone().unwrap();

        // 1. 默认冲突策略：不覆盖原笔记，返回 conflict + existingRev
        let mut changed_req = base_request();
        changed_req.markdown = format!("{}\n\n新增第二版更新内容段落，足够长。", sample_markdown());
        let conflict = capture_web_source_with_root(
            &engine,
            data_dir.path(),
            files_dir.path(),
            changed_req.clone(),
        )
        .await
        .unwrap();
        assert_eq!(conflict.status, "conflict");
        assert_eq!(conflict.dedup_status, "changed");
        assert!(conflict.source_id.is_none());
        assert_eq!(conflict.existing_source_id.as_deref(), Some(first_id.as_str()));
        assert_eq!(conflict.existing_rev, Some(1));
        assert!(!conflict.warnings.is_empty());

        // 确认原笔记完全未被修改
        let untouched = engine
            .get_item(SyncKind::Knowledge, &first_id)
            .await
            .unwrap()
            .item
            .unwrap();
        assert_eq!(untouched.revision, 1);
        assert!(!untouched.body["markdown"]
            .as_str()
            .unwrap()
            .contains("新增第二版更新内容段落"));

        // 2. update + 错误 baseRev：报版本冲突错误
        let mut bad_update = changed_req.clone();
        bad_update.on_conflict = Some(ConflictPolicy::Update);
        bad_update.base_rev = Some(99);
        let err =
            capture_web_source_with_root(&engine, data_dir.path(), files_dir.path(), bad_update)
                .await
                .expect_err("wrong baseRev must fail");
        assert_eq!(err.code, crate::app_error::AppErrorCode::AlreadyExists);

        // 3. update + 正确 baseRev：乐观锁更新原笔记，版本号变为 2
        let mut good_update = changed_req.clone();
        good_update.on_conflict = Some(ConflictPolicy::Update);
        good_update.base_rev = Some(1);
        let updated =
            capture_web_source_with_root(&engine, data_dir.path(), files_dir.path(), good_update)
                .await
                .unwrap();
        assert_eq!(updated.status, "saved");
        assert_eq!(updated.dedup_status, "updated");
        assert_eq!(updated.source_id.as_deref(), Some(first_id.as_str()));
        let after_update = engine
            .get_item(SyncKind::Knowledge, &first_id)
            .await
            .unwrap()
            .item
            .unwrap();
        assert_eq!(after_update.revision, 2);
        assert!(after_update.body["markdown"]
            .as_str()
            .unwrap()
            .contains("新增第二版更新内容段落"));

        // 4. save_as_new：另存为新笔记
        let mut save_new_req = base_request();
        save_new_req.markdown = format!("{}\n\n第三版另存为独立笔记。", sample_markdown());
        save_new_req.on_conflict = Some(ConflictPolicy::SaveAsNew);
        let saved_new = capture_web_source_with_root(
            &engine,
            data_dir.path(),
            files_dir.path(),
            save_new_req,
        )
        .await
        .unwrap();
        assert_eq!(saved_new.status, "saved");
        assert_eq!(saved_new.dedup_status, "saved_as_new");
        assert_ne!(saved_new.source_id.as_deref(), Some(first_id.as_str()));
        assert_eq!(engine.list_catalog(Some(SyncKind::Knowledge)).len(), 2);
    }

    #[tokio::test]
    async fn partial_image_failure_marks_status_partial_and_lists_failed() {
        let data_dir = tempfile::tempdir().unwrap();
        let files_dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(data_dir.path(), Default::default()).unwrap();

        let mut req = base_request();
        req.images[1].base64 = None;
        req.images[1].error = Some("403 Forbidden".to_owned());

        let result =
            capture_web_source_with_root(&engine, data_dir.path(), files_dir.path(), req)
                .await
                .unwrap();

        assert_eq!(result.status, "partial");
        assert_eq!(result.images_total, 2);
        assert_eq!(result.images_succeeded, 1);
        assert_eq!(result.failed_images.len(), 1);
        assert_eq!(
            result.failed_images[0].src,
            "https://cdn.example.com/images/flow.jpg"
        );
        assert_eq!(result.failed_images[0].reason, "403 Forbidden");
        assert!(result.warnings.iter().any(|w| w.contains("部分图片落盘失败")));
    }

    #[tokio::test]
    async fn ssrf_fallback_urls_are_blocked() {
        let data_dir = tempfile::tempdir().unwrap();
        let files_dir = tempfile::tempdir().unwrap();
        let engine = HubSyncEngine::open(data_dir.path(), Default::default()).unwrap();

        let mut req = base_request();
        req.images = vec![
            CapturedImageInput {
                src: "file:///etc/passwd".to_owned(),
                alt: None,
                content_type: None,
                base64: None,
                error: None,
            },
            CapturedImageInput {
                src: "http://127.0.0.1:8080/secret.png".to_owned(),
                alt: None,
                content_type: None,
                base64: None,
                error: None,
            },
            CapturedImageInput {
                src: "http://192.168.1.1/admin.png".to_owned(),
                alt: None,
                content_type: None,
                base64: None,
                error: None,
            },
            CapturedImageInput {
                src: "http://[::1]/local.png".to_owned(),
                alt: None,
                content_type: None,
                base64: None,
                error: None,
            },
            CapturedImageInput {
                src: "http://localhost:3000/a.png".to_owned(),
                alt: None,
                content_type: None,
                base64: None,
                error: None,
            },
        ];

        let result =
            capture_web_source_with_root(&engine, data_dir.path(), files_dir.path(), req)
                .await
                .unwrap();

        assert_eq!(result.status, "partial");
        assert_eq!(result.images_total, 5);
        assert_eq!(result.images_succeeded, 0);
        assert_eq!(result.failed_images.len(), 5);
        for failed in &result.failed_images {
            assert!(
                failed.reason.contains("SSRF 防护拦截"),
                "expected SSRF block for {}, got {}",
                failed.src,
                failed.reason
            );
        }
    }
}
