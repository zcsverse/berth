//! Office 文档工作台核心命令（桌面 Tauri invoke 与远程宿主共用）：
//! - `office_create_document`：在工作区内创建标准空白 `.docx` / `.pptx` / `.xlsx` 文档；
//! - `office_inspect_document`：读取文档结构大纲、元素 `data-path` 与摘要；
//! - `office_read_document`：按 `data-path` 读取详细文本与基础格式；
//! - `office_edit_document`：提交轻编辑操作（支持 `expectedMtimeMs` 乐观冲突检测）；
//! - `office_read_binary`：轻量读取 Office 原始二进制（base64）与 `mtimeMs`，跳过全篇 XML 解析；
//! - `office_save_document_base64`：校验 OOXML ZIP 完整性并原子写回完整二进制内容；
//! - `office_list_actions`：查询适用于目标文档格式的 `org.berth.office.actions` 插件动作；
//! - `office_run_action`：执行插件注册的 Office 动作（传入 `{file}` 与选中 `{paths}`）。

use crate::call_steps::TimedOutput;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;

use crate::app_error::AppCommandError;
use crate::commands::path_guard::{ensure_path_in_workspace, resolve_tree_path};
use crate::office::{
    self, CreateSpec, InspectOptions, InspectResult, OfficeEditOp, OfficeFormat, PptxCreateSlide,
    ReadResult,
};
use crate::platform::process::tokio_command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeCreateResponse {
    pub path: String,
    pub format: OfficeFormat,
    pub mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeInspectResponse {
    #[serde(flatten)]
    pub inspect: InspectResult,
    pub mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeEditResponse {
    pub format: OfficeFormat,
    pub applied: usize,
    pub mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeSaveBinaryResponse {
    pub mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeReadBinaryResponse {
    pub base64: String,
    pub mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeActionInfo {
    pub tool_id: String,
    pub tool_name: String,
    pub id: String,
    pub label: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub extensions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params_schema: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeActionRunResult {
    pub stdout: String,
    pub stderr: String,
    pub mtime_ms: Option<i64>,
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

fn resolve_workspace_office_file(
    root_path: &str,
    rel_path: &str,
) -> Result<(PathBuf, PathBuf), AppCommandError> {
    let root = PathBuf::from(root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }
    let target = resolve_tree_path(&root, rel_path)?;
    ensure_path_in_workspace(&root, &target)?;
    if !target.exists() {
        return Err(AppCommandError::not_found("File does not exist"));
    }
    if !target.is_file() {
        return Err(AppCommandError::invalid_input("Path is not a file"));
    }
    Ok((root, target))
}

pub async fn office_create_document(
    root_path: String,
    path: String,
    format: Option<OfficeFormat>,
    title: Option<String>,
) -> Result<OfficeCreateResponse, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }
    let trimmed_path = path.trim();
    if trimmed_path.is_empty() {
        return Err(AppCommandError::invalid_input("File path cannot be empty"));
    }
    let target = resolve_tree_path(&root, trimmed_path)?;
    ensure_path_in_workspace(&root, &target)?;

    let path_format = OfficeFormat::from_path(&target).map_err(AppCommandError::from)?;
    if let Some(explicit) = format {
        if explicit != path_format {
            return Err(AppCommandError::invalid_input(
                "Requested Office format does not match file extension",
            ));
        }
    }

    let rel_path = target
        .strip_prefix(&root)
        .unwrap_or(Path::new(trimmed_path))
        .to_string_lossy()
        .replace('\\', "/");

    crate::rt::spawn_blocking(move || {
        // 已存在（含软链接）时直接报错，不静默覆盖
        if target.exists() || std::fs::symlink_metadata(&target).is_ok() {
            return Err(AppCommandError::already_exists(format!(
                "File already exists: {rel_path}"
            )));
        }
        if let Some(parent) = target.parent() {
            if !parent.exists() {
                std::fs::create_dir_all(parent).map_err(AppCommandError::io)?;
            }
        }

        let normalized_title = title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        let spec = match path_format {
            OfficeFormat::Docx => CreateSpec::Docx {
                title: normalized_title,
                blocks: Vec::new(),
            },
            OfficeFormat::Pptx => {
                let slides = match normalized_title {
                    Some(t) => vec![PptxCreateSlide {
                        title: Some(t),
                        body: Vec::new(),
                    }],
                    None => Vec::new(),
                };
                CreateSpec::Pptx { slides }
            }
            OfficeFormat::Xlsx => CreateSpec::Xlsx { sheets: Vec::new() },
        };

        let created_format = office::create(&target, &spec).map_err(AppCommandError::from)?;
        let mtime_ms = std::fs::metadata(&target)
            .ok()
            .and_then(|meta| file_mtime_ms(&meta));
        Ok(OfficeCreateResponse {
            path: rel_path,
            format: created_format,
            mtime_ms,
        })
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

pub async fn office_inspect_document(
    root_path: String,
    path: String,
    max_items: Option<usize>,
    max_bytes: Option<usize>,
) -> Result<OfficeInspectResponse, AppCommandError> {
    let (_, target) = resolve_workspace_office_file(&root_path, &path)?;
    let defaults = InspectOptions::default();
    let opts = InspectOptions {
        max_items: max_items.unwrap_or(defaults.max_items).clamp(1, 2000),
        max_bytes: max_bytes
            .unwrap_or(defaults.max_bytes)
            .clamp(512, 256 * 1024),
    };
    crate::rt::spawn_blocking(move || {
        let mtime_ms = std::fs::metadata(&target)
            .ok()
            .and_then(|meta| file_mtime_ms(&meta));
        let inspect = office::inspect(&target, opts).map_err(AppCommandError::from)?;
        Ok(OfficeInspectResponse { inspect, mtime_ms })
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

pub async fn office_read_document(
    root_path: String,
    path: String,
    target_path: Option<String>,
) -> Result<ReadResult, AppCommandError> {
    let (_, target) = resolve_workspace_office_file(&root_path, &path)?;
    crate::rt::spawn_blocking(move || {
        office::read(&target, target_path.as_deref()).map_err(Into::into)
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

pub async fn office_edit_document(
    root_path: String,
    path: String,
    ops: Vec<OfficeEditOp>,
    expected_mtime_ms: Option<i64>,
) -> Result<OfficeEditResponse, AppCommandError> {
    let (_, target) = resolve_workspace_office_file(&root_path, &path)?;
    crate::rt::spawn_blocking(move || {
        let link_meta = std::fs::symlink_metadata(&target).map_err(AppCommandError::io)?;
        if link_meta.file_type().is_symlink() {
            return Err(AppCommandError::invalid_input(
                "Saving symlink targets is not supported",
            ));
        }
        let before_meta = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        if before_meta.permissions().readonly() {
            return Err(AppCommandError::permission_denied("File is read-only"));
        }
        if let (Some(expected), Some(current)) = (expected_mtime_ms, file_mtime_ms(&before_meta)) {
            if expected != current {
                return Err(AppCommandError::invalid_input(
                    "File has changed on disk. Reload before saving.",
                )
                .with_i18n("office.errors.conflict", Default::default()));
            }
        }

        let res = office::edit(&target, &ops).map_err(AppCommandError::from)?;
        let after_meta = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        Ok(OfficeEditResponse {
            format: res.format,
            applied: res.applied,
            mtime_ms: file_mtime_ms(&after_meta),
        })
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

/// 单次二进制读写允许的最大字节数（50 MiB）。
const MAX_SAVE_BINARY_BYTES: usize = 50 * 1024 * 1024;

/// 轻量读取 Office 文档原始二进制与 `mtimeMs`（不做 OOXML XML 解析，用于 Word/PPT 秒开）。
pub async fn office_read_binary(
    root_path: String,
    path: String,
    max_bytes: Option<usize>,
) -> Result<OfficeReadBinaryResponse, AppCommandError> {
    let (_, target) = resolve_workspace_office_file(&root_path, &path)?;
    OfficeFormat::from_path(&target).map_err(AppCommandError::from)?;
    let limit = max_bytes
        .unwrap_or(MAX_SAVE_BINARY_BYTES)
        .clamp(1, MAX_SAVE_BINARY_BYTES);

    crate::rt::spawn_blocking(move || {
        let meta = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        if meta.len() as usize > limit {
            return Err(
                AppCommandError::invalid_input("Office document exceeds maximum read size")
                    .with_i18n("office.errors.tooLarge", Default::default()),
            );
        }
        let mtime_ms = file_mtime_ms(&meta);
        let bytes = std::fs::read(&target).map_err(AppCommandError::io)?;
        if bytes.len() > limit {
            return Err(
                AppCommandError::invalid_input("Office document exceeds maximum read size")
                    .with_i18n("office.errors.tooLarge", Default::default()),
            );
        }
        let base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(OfficeReadBinaryResponse { base64, mtime_ms })
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

pub async fn office_save_document_base64(
    root_path: String,
    path: String,
    base64: String,
    expected_mtime_ms: Option<i64>,
) -> Result<OfficeSaveBinaryResponse, AppCommandError> {
    let (_, target) = resolve_workspace_office_file(&root_path, &path)?;
    OfficeFormat::from_path(&target).map_err(AppCommandError::from)?;

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.trim())
        .map_err(|e| AppCommandError::invalid_input(format!("invalid base64 payload: {e}")))?;
    if bytes.len() > MAX_SAVE_BINARY_BYTES {
        return Err(
            AppCommandError::invalid_input("Office document exceeds maximum save size")
                .with_i18n("office.errors.tooLarge", Default::default()),
        );
    }

    crate::rt::spawn_blocking(move || {
        let link_meta = std::fs::symlink_metadata(&target).map_err(AppCommandError::io)?;
        if link_meta.file_type().is_symlink() {
            return Err(AppCommandError::invalid_input(
                "Saving symlink targets is not supported",
            ));
        }
        let before_meta = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        if before_meta.permissions().readonly() {
            return Err(AppCommandError::permission_denied("File is read-only"));
        }
        if let (Some(expected), Some(current)) = (expected_mtime_ms, file_mtime_ms(&before_meta)) {
            if expected != current {
                return Err(AppCommandError::invalid_input(
                    "File has changed on disk. Reload before saving.",
                )
                .with_i18n("office.errors.conflict", Default::default()));
            }
        }

        office::zip_io::write_raw_zip_atomic(&target, &bytes).map_err(AppCommandError::from)?;
        let after_meta = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        Ok(OfficeSaveBinaryResponse {
            mtime_ms: file_mtime_ms(&after_meta),
        })
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

pub async fn office_list_actions(path: String) -> Result<Vec<OfficeActionInfo>, AppCommandError> {
    crate::rt::spawn_blocking(move || {
        let actions = berth_tool_core::file_tools::office_actions_for(Path::new(&path));
        Ok(actions
            .into_iter()
            .map(|a| OfficeActionInfo {
                tool_id: a.tool_id,
                tool_name: a.tool_name,
                id: a.id,
                label: a.label,
                icon: a.icon,
                extensions: a.extensions,
                params_schema: a.params_schema,
            })
            .collect())
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

pub async fn office_run_action(
    root_path: String,
    path: String,
    tool_id: String,
    action_id: String,
    paths: Vec<String>,
) -> Result<OfficeActionRunResult, AppCommandError> {
    let (_, target) = resolve_workspace_office_file(&root_path, &path)?;
    let target_for_lookup = target.clone();
    let action = crate::rt::spawn_blocking(move || {
        berth_tool_core::file_tools::office_actions_for(&target_for_lookup)
            .into_iter()
            .find(|a| a.tool_id == tool_id && a.id == action_id)
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
    .ok_or_else(|| AppCommandError::not_found("Office plugin action not found or not enabled"))?;

    let file_str = target.to_string_lossy().to_string();
    let paths_json = serde_json::to_string(&paths).unwrap_or_else(|_| "[]".to_string());
    let vars = [("file", file_str.as_str()), ("paths", paths_json.as_str())];

    let mut cmd = if let Some(script) = &action.script {
        let ext = script
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let mut c = match ext.as_str() {
            "js" | "mjs" | "cjs" => {
                let mut node = tokio_command("node");
                node.arg(script);
                node
            }
            "py" => {
                let mut py = tokio_command("python3");
                py.arg(script);
                py
            }
            _ => tokio_command(script),
        };
        if action.argv.is_empty() {
            c.arg(&file_str).arg(&paths_json);
        } else {
            c.args(berth_tool_core::file_tools::expand_argv(&action.argv, &vars));
        }
        c
    } else if let Some(install) = &action.install {
        let bin = crate::commands::preview_tools::resolve_bin(install)
            .ok_or_else(|| AppCommandError::dependency_missing("Plugin binary not installed"))?;
        let mut c = tokio_command(bin);
        c.args(berth_tool_core::file_tools::expand_argv(&action.argv, &vars));
        c
    } else {
        let expanded = berth_tool_core::file_tools::expand_argv(&action.argv, &vars);
        let (prog, rest) = expanded
            .split_first()
            .ok_or_else(|| AppCommandError::invalid_input("Office action has empty argv"))?;
        let mut c = tokio_command(prog);
        c.args(rest);
        c
    };

    cmd.current_dir(&action.dir)
        .env("BERTH_OFFICE_FILE", &file_str)
        .env("BERTH_OFFICE_PATHS", &paths_json);

    let output = cmd.timed_output().await.map_err(|e| {
        AppCommandError::external_command("Failed to run office action", e.to_string())
    })?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if !output.status.success() {
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("action exited with {}", output.status)
        };
        return Err(AppCommandError::external_command("Office action failed", detail));
    }

    let mtime_ms = std::fs::metadata(&target).ok().and_then(|m| file_mtime_ms(&m));
    Ok(OfficeActionRunResult {
        stdout,
        stderr,
        mtime_ms,
    })
}

pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        office_create_document(_core, root_path: String, path: String, format: Option<OfficeFormat>, title: Option<String>) => office_create_document(root_path, path, format, title);
        office_inspect_document(_core, root_path: String, path: String, max_items: Option<usize>, max_bytes: Option<usize>) => office_inspect_document(root_path, path, max_items, max_bytes);
        office_read_document(_core, root_path: String, path: String, target_path: Option<String>) => office_read_document(root_path, path, target_path);
        office_read_binary(_core, root_path: String, path: String, max_bytes: Option<usize>) => office_read_binary(root_path, path, max_bytes);
        office_edit_document(_core, root_path: String, path: String, ops: Vec<OfficeEditOp>, expected_mtime_ms: Option<i64>) => office_edit_document(root_path, path, ops, expected_mtime_ms);
        office_save_document_base64(_core, root_path: String, path: String, base64: String, expected_mtime_ms: Option<i64>) => office_save_document_base64(root_path, path, base64, expected_mtime_ms);
        office_list_actions(_core, path: String) => office_list_actions(path);
        office_run_action(_core, root_path: String, path: String, tool_id: String, action_id: String, paths: Vec<String>) => office_run_action(root_path, path, tool_id, action_id, paths);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::office::{CreateSpec, DocxCreateBlock};

    #[tokio::test]
    async fn workspace_office_commands_enforce_path_sandbox_and_conflict_guard() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("doc.docx");
        office::create(
            &file,
            &CreateSpec::Docx {
                title: Some("Hello".into()),
                blocks: vec![DocxCreateBlock::Paragraph {
                    text: "Body".into(),
                    format: None,
                }],
            },
        )
        .unwrap();

        let root = dir.path().to_string_lossy().to_string();

        // 路径穿越被拒绝
        let escape = office_inspect_document(root.clone(), "../escape.docx".into(), None, None)
            .await
            .unwrap_err();
        assert!(escape.to_string().contains(".."));

        // 正常 inspect + edit
        let inspected = office_inspect_document(root.clone(), "doc.docx".into(), None, None)
            .await
            .unwrap();
        assert_eq!(inspected.inspect.summary["paragraphs"], 2);
        assert!(inspected.mtime_ms.is_some());

        // 冲突保护：传入过期 mtime 拒绝写盘
        let conflict = office_edit_document(
            root.clone(),
            "doc.docx".into(),
            vec![OfficeEditOp::SetText {
                path: "/body/p[2]".into(),
                text: "Changed".into(),
                format: None,
            }],
            Some(1),
        )
        .await
        .unwrap_err();
        assert_eq!(conflict.i18n_key.as_deref(), Some("office.errors.conflict"));

        // 匹配 mtime 正常保存
        let saved = office_edit_document(
            root.clone(),
            "doc.docx".into(),
            vec![OfficeEditOp::SetText {
                path: "/body/p[2]".into(),
                text: "Changed".into(),
                format: None,
            }],
            inspected.mtime_ms,
        )
        .await
        .unwrap();
        assert_eq!(saved.applied, 1);

        let read = office_read_document(root.clone(), "doc.docx".into(), Some("/body/p[2]".into()))
            .await
            .unwrap();
        assert_eq!(read.items[0].text, "Changed");

        // 二进制保存：损坏 ZIP 字节被拒绝且原文件完好
        let corrupted = office_save_document_base64(
            root.clone(),
            "doc.docx".into(),
            base64::engine::general_purpose::STANDARD.encode(b"not-a-valid-zip"),
            saved.mtime_ms,
        )
        .await
        .unwrap_err();
        assert_eq!(corrupted.i18n_key.as_deref(), Some("office.errors.corrupted"));

        // 二进制保存：过期 mtime 触发冲突保护
        let valid_bytes = std::fs::read(&file).unwrap();
        let valid_b64 = base64::engine::general_purpose::STANDARD.encode(&valid_bytes);
        let binary_conflict = office_save_document_base64(
            root.clone(),
            "doc.docx".into(),
            valid_b64.clone(),
            Some(1),
        )
        .await
        .unwrap_err();
        assert_eq!(
            binary_conflict.i18n_key.as_deref(),
            Some("office.errors.conflict")
        );

        // 二进制保存：合法 OOXML ZIP + 匹配 mtime 原子写盘成功
        let binary_saved = office_save_document_base64(
            root,
            "doc.docx".into(),
            valid_b64,
            saved.mtime_ms,
        )
        .await
        .unwrap();
        assert!(binary_saved.mtime_ms.is_some());
    }

    #[tokio::test]
    async fn office_create_document_creates_all_three_formats_and_rejects_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().to_string();

        // 1. 路径穿越被拒绝
        let escape =
            office_create_document(root.clone(), "../escape.docx".into(), None, None)
                .await
                .unwrap_err();
        assert!(escape.to_string().contains(".."));

        // 2. 格式与后缀不匹配被拒绝
        let mismatch = office_create_document(
            root.clone(),
            "bad.docx".into(),
            Some(OfficeFormat::Pptx),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(mismatch.code, crate::app_error::AppErrorCode::InvalidInput);

        // 3. 创建空白 Word（不传 title）
        let docx_res =
            office_create_document(root.clone(), "document.docx".into(), None, None)
                .await
                .unwrap();
        assert_eq!(docx_res.format, OfficeFormat::Docx);
        assert_eq!(docx_res.path, "document.docx");
        assert!(docx_res.mtime_ms.is_some());
        let docx_inspect =
            office_inspect_document(root.clone(), "document.docx".into(), None, None)
                .await
                .unwrap();
        assert_eq!(docx_inspect.inspect.format, OfficeFormat::Docx);
        assert_eq!(docx_inspect.inspect.summary["paragraphs"], 1);

        // 4. 创建带标题的 Word
        let titled_docx = office_create_document(
            root.clone(),
            "titled.docx".into(),
            Some(OfficeFormat::Docx),
            Some("My Doc".into()),
        )
        .await
        .unwrap();
        assert_eq!(titled_docx.format, OfficeFormat::Docx);
        let titled_read = office_read_document(root.clone(), "titled.docx".into(), None)
            .await
            .unwrap();
        assert_eq!(titled_read.items[0].text, "My Doc");

        // 5. 创建空白 PPT（默认 1 页）
        let pptx_res =
            office_create_document(root.clone(), "slides.pptx".into(), None, None)
                .await
                .unwrap();
        assert_eq!(pptx_res.format, OfficeFormat::Pptx);
        let pptx_inspect =
            office_inspect_document(root.clone(), "slides.pptx".into(), None, None)
                .await
                .unwrap();
        assert_eq!(pptx_inspect.inspect.format, OfficeFormat::Pptx);
        assert_eq!(pptx_inspect.inspect.summary["slides"], 1);

        // 6. 创建空白 Excel（默认 Sheet1）
        let xlsx_res =
            office_create_document(root.clone(), "sheet.xlsx".into(), None, None)
                .await
                .unwrap();
        assert_eq!(xlsx_res.format, OfficeFormat::Xlsx);
        let xlsx_inspect =
            office_inspect_document(root.clone(), "sheet.xlsx".into(), None, None)
                .await
                .unwrap();
        assert_eq!(xlsx_inspect.inspect.format, OfficeFormat::Xlsx);
        assert_eq!(xlsx_inspect.inspect.summary["sheets"], 1);

        // 7. 已存在文件拒绝覆盖（返回 already_exists）
        let dup = office_create_document(root.clone(), "document.docx".into(), None, None)
            .await
            .unwrap_err();
        assert_eq!(dup.code, crate::app_error::AppErrorCode::AlreadyExists);

        // 8. 轻量二进制读取：直接返回 base64 与 mtimeMs，且执行路径沙箱与大小限制校验
        let bin = office_read_binary(root.clone(), "document.docx".into(), None)
            .await
            .unwrap();
        assert!(!bin.base64.is_empty());
        assert!(bin.mtime_ms.is_some());
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&bin.base64)
            .unwrap();
        assert!(decoded.starts_with(b"PK"));

        let bin_escape = office_read_binary(root.clone(), "../escape.docx".into(), None)
            .await
            .unwrap_err();
        assert!(bin_escape.to_string().contains(".."));

        let bin_too_large = office_read_binary(root, "document.docx".into(), Some(16))
            .await
            .unwrap_err();
        assert_eq!(
            bin_too_large.i18n_key.as_deref(),
            Some("office.errors.tooLarge")
        );
    }
}
