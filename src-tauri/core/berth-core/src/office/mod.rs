//! Berth 内置 OOXML 文档引擎（单一权威来源）：同时服务前端 Tauri 命令与 Berth MCP 工具。
//!
//! - 支持标准 OOXML 格式：`.docx` / `.pptx` / `.xlsx`（不依赖外部 CLI 或本机 Office）。
//! - 局部 XML 节点无损读写 + 其余资源（图片、主题、样式、页眉页脚、批注）字节级原样拷贝。
//! - 所有写回均走同目录临时文件 + ZIP 二次校验 + 原子 rename；批量编辑任一操作失败则整体回滚。

pub mod docx;
pub mod path;
pub mod pptx;
pub mod xlsx;
pub mod xml_util;
pub mod zip_io;

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::app_error::{AppCommandError, AppErrorCode};

/// 支持的 OOXML 文档格式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OfficeFormat {
    Docx,
    Pptx,
    Xlsx,
}

impl OfficeFormat {
    /// 根据文件路径后缀识别 OOXML 格式。
    pub fn from_path(path: &Path) -> Result<Self, OfficeError> {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        match ext.as_str() {
            "docx" => Ok(Self::Docx),
            "pptx" => Ok(Self::Pptx),
            "xlsx" => Ok(Self::Xlsx),
            "doc" | "ppt" | "xls" => Err(OfficeError::EncryptedOrLegacy(format!(
                "legacy binary format `.{ext}` is not supported; please convert to `.{ext}x`"
            ))),
            _ => Err(OfficeError::UnsupportedFormat(format!(
                "unsupported Office format `{}` (expected .docx, .pptx, or .xlsx)",
                path.display()
            ))),
        }
    }
}

/// Office 引擎统一错误分类。
#[derive(Debug, thiserror::Error)]
pub enum OfficeError {
    #[error("unsupported format: {0}")]
    UnsupportedFormat(String),
    #[error("encrypted or legacy binary document: {0}")]
    EncryptedOrLegacy(String),
    #[error("corrupted document: {0}")]
    Corrupted(String),
    #[error("archive exceeds safety limits: {0}")]
    ZipLimitExceeded(String),
    #[error("invalid data-path: {0}")]
    InvalidPath(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("target not found: {0}")]
    NotFound(String),
    #[error("io error: {0}")]
    Io(String),
}

impl From<OfficeError> for AppCommandError {
    fn from(err: OfficeError) -> Self {
        let msg = err.to_string();
        match err {
            OfficeError::UnsupportedFormat(_)
            | OfficeError::InvalidPath(_)
            | OfficeError::InvalidInput(_) => AppCommandError::invalid_input(msg),
            OfficeError::EncryptedOrLegacy(_) => {
                AppCommandError::new(AppErrorCode::InvalidInput, msg)
                    .with_i18n("office.errors.encryptedOrLegacy", Default::default())
            }
            OfficeError::Corrupted(_) => AppCommandError::new(AppErrorCode::InvalidInput, msg)
                .with_i18n("office.errors.corrupted", Default::default()),
            OfficeError::ZipLimitExceeded(_) => {
                AppCommandError::new(AppErrorCode::ResourceCapacity, msg)
                    .with_i18n("office.errors.tooLarge", Default::default())
            }
            OfficeError::NotFound(_) => AppCommandError::not_found(msg),
            OfficeError::Io(_) => AppCommandError::io_error(msg),
        }
    }
}

/// 文本对齐方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextAlign {
    Left,
    Center,
    Right,
    Justify,
}

/// 跨 Word / PPT 统一的 5 项高频基础格式。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFormat {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    /// 字号（单位：pt）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size_pt: Option<f32>,
    /// 6 位十六进制颜色，如 `#1A2B3C`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align: Option<TextAlign>,
}

/// `inspect` 截断保护参数。
#[derive(Debug, Clone, Copy)]
pub struct InspectOptions {
    pub max_items: usize,
    pub max_bytes: usize,
}

impl Default for InspectOptions {
    fn default() -> Self {
        Self {
            max_items: 200,
            max_bytes: 32 * 1024,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectItem {
    pub path: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectResult {
    pub format: OfficeFormat,
    pub summary: Value,
    pub items: Vec<InspectItem>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadItem {
    pub path: String,
    pub kind: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<TextFormat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    pub format: OfficeFormat,
    pub items: Vec<ReadItem>,
}

/// 结构化编辑操作（供前端轻改与 MCP 批量修改共用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum OfficeEditOp {
    /// 修改文本内容（可选同时调整基础格式）；兼容 Word 段落/单元格、PPT 文本框、Excel 单元格。
    SetText {
        path: String,
        text: String,
        #[serde(default)]
        format: Option<TextFormat>,
    },
    /// 仅调整基础格式，不改动原文本。
    SetFormat {
        path: String,
        format: TextFormat,
    },
    /// Word：在指定路径之后插入新段落（省略 `afterPath` 则追加至正文末尾）。
    InsertParagraph {
        #[serde(default, rename = "afterPath")]
        after_path: Option<String>,
        text: String,
        #[serde(default)]
        heading: Option<u8>,
        #[serde(default)]
        format: Option<TextFormat>,
    },
    /// Word：删除段落、表格或表格行。
    DeleteNode {
        path: String,
    },
    /// Word：向指定表格（`/body/tbl[n]`）新增一行。
    InsertTableRow {
        #[serde(rename = "tablePath")]
        table_path: String,
        cells: Vec<String>,
        #[serde(default, rename = "afterRow")]
        after_row: Option<usize>,
    },
    /// PPT：新增一页幻灯片（省略 `afterSlide` 追加至末尾）。
    AddSlide {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        body: Option<String>,
        #[serde(default, rename = "afterSlide")]
        after_slide: Option<usize>,
    },
    /// PPT：删除指定页码（1-based）幻灯片。
    DeleteSlide {
        slide: usize,
    },
    /// Excel：修改单元格值（数字、布尔、字符串或 `=公式`）。
    SetCell {
        path: String,
        value: Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResult {
    pub format: OfficeFormat,
    pub applied: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DocxCreateBlock {
    Heading {
        level: u8,
        text: String,
    },
    Paragraph {
        text: String,
        #[serde(default)]
        format: Option<TextFormat>,
    },
    Table {
        rows: Vec<Vec<String>>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxCreateSlide {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxCreateSheet {
    pub name: String,
    #[serde(default)]
    pub rows: Vec<Vec<Value>>,
}

/// 从结构化 JSON 创建标准 OOXML 文档的规格。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "format", rename_all = "lowercase")]
pub enum CreateSpec {
    Docx {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        blocks: Vec<DocxCreateBlock>,
    },
    Pptx {
        #[serde(default)]
        slides: Vec<PptxCreateSlide>,
    },
    Xlsx {
        #[serde(default)]
        sheets: Vec<XlsxCreateSheet>,
    },
}

/// 读取文档结构大纲、元素 `data-path` 与纯文本摘要。
pub fn inspect(path: &Path, options: InspectOptions) -> Result<InspectResult, OfficeError> {
    if !path.is_file() {
        return Err(OfficeError::NotFound(format!(
            "file not found: {}",
            path.display()
        )));
    }
    match OfficeFormat::from_path(path)? {
        OfficeFormat::Docx => docx::inspect(path, &options),
        OfficeFormat::Pptx => pptx::inspect(path, &options),
        OfficeFormat::Xlsx => xlsx::inspect(path, &options),
    }
}

/// 按 `data-path` 读取详细文本与基础格式。
pub fn read(path: &Path, target_path: Option<&str>) -> Result<ReadResult, OfficeError> {
    if !path.is_file() {
        return Err(OfficeError::NotFound(format!(
            "file not found: {}",
            path.display()
        )));
    }
    match OfficeFormat::from_path(path)? {
        OfficeFormat::Docx => docx::read(path, target_path),
        OfficeFormat::Pptx => pptx::read(path, target_path),
        OfficeFormat::Xlsx => xlsx::read(path, target_path),
    }
}

/// 批量原子编辑文档；任一操作失败则整体回滚不写盘。
pub fn edit(path: &Path, ops: &[OfficeEditOp]) -> Result<EditResult, OfficeError> {
    if !path.is_file() {
        return Err(OfficeError::NotFound(format!(
            "file not found: {}",
            path.display()
        )));
    }
    let format = OfficeFormat::from_path(path)?;
    let applied = match format {
        OfficeFormat::Docx => docx::edit(path, ops)?,
        OfficeFormat::Pptx => pptx::edit(path, ops)?,
        OfficeFormat::Xlsx => xlsx::edit(path, ops)?,
    };
    Ok(EditResult { format, applied })
}

/// 从结构化规格原子创建标准 `.docx` / `.pptx` / `.xlsx`。
pub fn create(path: &Path, spec: &CreateSpec) -> Result<OfficeFormat, OfficeError> {
    let expected = OfficeFormat::from_path(path)?;
    match (expected, spec) {
        (OfficeFormat::Docx, CreateSpec::Docx { title, blocks }) => {
            docx::create(path, title.as_deref(), blocks)?;
            Ok(OfficeFormat::Docx)
        }
        (OfficeFormat::Pptx, CreateSpec::Pptx { slides }) => {
            pptx::create(path, slides)?;
            Ok(OfficeFormat::Pptx)
        }
        (OfficeFormat::Xlsx, CreateSpec::Xlsx { sheets }) => {
            xlsx::create(path, sheets)?;
            Ok(OfficeFormat::Xlsx)
        }
        _ => Err(OfficeError::InvalidInput(format!(
            "file extension `{expected:?}` does not match create spec"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn docx_create_inspect_read_edit_and_preserve_media() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("report.docx");

        create(
            &file,
            &CreateSpec::Docx {
                title: Some("季度汇报".into()),
                blocks: vec![
                    DocxCreateBlock::Paragraph {
                        text: "第一段正文".into(),
                        format: None,
                    },
                    DocxCreateBlock::Table {
                        rows: vec![
                            vec!["指标".into(), "数值".into()],
                            vec!["收入".into(), "100".into()],
                        ],
                    },
                ],
            },
        )
        .unwrap();

        // 注入一个额外的媒体文件，验证编辑后 100% 字节级原样保留
        let dummy_png = vec![0x89, 0x50, 0x4E, 0x47, 1, 2, 3, 4];
        let mut extra = std::collections::BTreeMap::new();
        extra.insert("word/media/image1.png".to_string(), dummy_png.clone());
        zip_io::rewrite_zip_atomic(&file, &extra, &Default::default()).unwrap();

        let inspected = inspect(&file, InspectOptions::default()).unwrap();
        assert_eq!(inspected.format, OfficeFormat::Docx);
        assert_eq!(inspected.summary["paragraphs"], 2);
        assert_eq!(inspected.summary["tables"], 1);
        assert_eq!(inspected.items[0].path, "/body/p[1]");
        assert_eq!(inspected.items[1].path, "/body/p[2]");
        assert_eq!(inspected.items[2].path, "/body/tbl[1]");

        // 批量修改文本、格式、单元格、新增表格行与新段落
        let res = edit(
            &file,
            &[
                OfficeEditOp::SetText {
                    path: "/body/p[2]".into(),
                    text: "更新后的正文".into(),
                    format: Some(TextFormat {
                        bold: Some(true),
                        italic: Some(true),
                        font_size_pt: Some(14.0),
                        color: Some("#2563EB".into()),
                        align: Some(TextAlign::Center),
                    }),
                },
                OfficeEditOp::SetText {
                    path: "/body/tbl[1]/tr[2]/tc[2]".into(),
                    text: "250".into(),
                    format: None,
                },
                OfficeEditOp::InsertTableRow {
                    table_path: "/body/tbl[1]".into(),
                    cells: vec!["利润".into(), "80".into()],
                    after_row: None,
                },
                OfficeEditOp::InsertParagraph {
                    after_path: Some("/body/p[2]".into()),
                    text: "插入的新段落".into(),
                    heading: Some(2),
                    format: None,
                },
            ],
        )
        .unwrap();
        assert_eq!(res.applied, 4);

        // 二次读取验证
        let p2 = read(&file, Some("/body/p[2]")).unwrap();
        assert_eq!(p2.items[0].text, "更新后的正文");
        let fmt = p2.items[0].format.as_ref().unwrap();
        assert_eq!(fmt.bold, Some(true));
        assert_eq!(fmt.italic, Some(true));
        assert_eq!(fmt.font_size_pt, Some(14.0));
        assert_eq!(fmt.color.as_deref(), Some("#2563EB"));
        assert_eq!(fmt.align, Some(TextAlign::Center));

        let cell = read(&file, Some("/body/tbl[1]/tr[2]/tc[2]")).unwrap();
        assert_eq!(cell.items[0].text, "250");
        let new_cell = read(&file, Some("/body/tbl[1]/tr[3]/tc[1]")).unwrap();
        assert_eq!(new_cell.items[0].text, "利润");

        // 校验未改动的媒体条目字节级无损
        let mut z = zip_io::SafeOoxmlZip::open(&file).unwrap();
        assert_eq!(
            z.read_entry_bytes("word/media/image1.png").unwrap(),
            Some(dummy_png)
        );
    }

    #[test]
    fn pptx_create_inspect_read_edit_and_slide_ops() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("deck.pptx");

        create(
            &file,
            &CreateSpec::Pptx {
                slides: vec![PptxCreateSlide {
                    title: Some("产品规划".into()),
                    body: vec!["目标一".into(), "目标二".into()],
                }],
            },
        )
        .unwrap();

        let inspected = inspect(&file, InspectOptions::default()).unwrap();
        assert_eq!(inspected.format, OfficeFormat::Pptx);
        assert_eq!(inspected.summary["slides"], 1);
        assert!(inspected
            .items
            .iter()
            .any(|i| i.path == "/slide[1]/shape[@id=2]"));

        // 编辑标题文本框样式与内容 + 新增第 2 页
        edit(
            &file,
            &[
                OfficeEditOp::SetText {
                    path: "/slide[1]/shape[@id=2]".into(),
                    text: "2026 产品规划".into(),
                    format: Some(TextFormat {
                        bold: Some(true),
                        color: Some("#DC2626".into()),
                        font_size_pt: Some(36.0),
                        align: Some(TextAlign::Center),
                        italic: None,
                    }),
                },
                OfficeEditOp::AddSlide {
                    title: Some("里程碑".into()),
                    body: Some("Q1 启动\nQ2 交付".into()),
                    after_slide: None,
                },
            ],
        )
        .unwrap();

        let s1_title = read(&file, Some("/slide[1]/shape[@id=2]")).unwrap();
        assert_eq!(s1_title.items[0].text, "2026 产品规划");
        assert_eq!(
            s1_title.items[0].format.as_ref().unwrap().color.as_deref(),
            Some("#DC2626")
        );

        let after_add = inspect(&file, InspectOptions::default()).unwrap();
        assert_eq!(after_add.summary["slides"], 2);

        // 删除第 2 页
        edit(&file, &[OfficeEditOp::DeleteSlide { slide: 2 }]).unwrap();
        let after_del = inspect(&file, InspectOptions::default()).unwrap();
        assert_eq!(after_del.summary["slides"], 1);
    }

    #[test]
    fn xlsx_create_inspect_read_and_edit_cells() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("budget.xlsx");

        create(
            &file,
            &CreateSpec::Xlsx {
                sheets: vec![
                    XlsxCreateSheet {
                        name: "Summary".into(),
                        rows: vec![
                            vec![json!("Item"), json!("Cost")],
                            vec![json!("Server"), json!(1200)],
                        ],
                    },
                    XlsxCreateSheet {
                        name: "Notes".into(),
                        rows: vec![vec![json!("OK")]],
                    },
                ],
            },
        )
        .unwrap();

        let inspected = inspect(&file, InspectOptions::default()).unwrap();
        assert_eq!(inspected.summary["sheets"], 2);
        assert_eq!(inspected.items[0].path, "/sheet[Summary]");

        edit(
            &file,
            &[
                OfficeEditOp::SetCell {
                    path: "/sheet[Summary]/cell[B2]".into(),
                    value: json!(1500),
                },
                OfficeEditOp::SetCell {
                    path: "/sheet[Summary]/cell[A3]".into(),
                    value: json!("Domain"),
                },
                OfficeEditOp::SetText {
                    path: "/sheet[Notes]/cell[B1]".into(),
                    text: "Updated".into(),
                    format: None,
                },
            ],
        )
        .unwrap();

        assert_eq!(
            read(&file, Some("/sheet[Summary]/cell[B2]")).unwrap().items[0].text,
            "1500"
        );
        assert_eq!(
            read(&file, Some("/sheet[Summary]/cell[A3]")).unwrap().items[0].text,
            "Domain"
        );
        assert_eq!(
            read(&file, Some("/sheet[Notes]/cell[B1]")).unwrap().items[0].text,
            "Updated"
        );
    }

    #[test]
    fn atomic_rollback_on_batch_error_and_corrupted_or_encrypted_detection() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("rollback.docx");
        create(
            &file,
            &CreateSpec::Docx {
                title: Some("Original".into()),
                blocks: vec![],
            },
        )
        .unwrap();
        let before = std::fs::read(&file).unwrap();

        // 第 1 步合法，第 2 步指向不存在的段落 → 整体失败且磁盘文件字节完全不变
        let err = edit(
            &file,
            &[
                OfficeEditOp::SetText {
                    path: "/body/p[1]".into(),
                    text: "Should Not Persist".into(),
                    format: None,
                },
                OfficeEditOp::SetText {
                    path: "/body/p[99]".into(),
                    text: "Boom".into(),
                    format: None,
                },
            ],
        )
        .unwrap_err();
        assert!(matches!(err, OfficeError::NotFound(_)));
        assert_eq!(std::fs::read(&file).unwrap(), before);

        // 损坏文件检测
        let bad = dir.path().join("broken.docx");
        std::fs::write(&bad, b"not a zip file").unwrap();
        assert!(matches!(
            inspect(&bad, InspectOptions::default()),
            Err(OfficeError::Corrupted(_))
        ));

        // 加密/OLE2 文件检测
        let enc = dir.path().join("encrypted.docx");
        std::fs::write(&enc, [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0, 0]).unwrap();
        assert!(matches!(
            inspect(&enc, InspectOptions::default()),
            Err(OfficeError::EncryptedOrLegacy(_))
        ));
    }
}
