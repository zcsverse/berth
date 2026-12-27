//! Berth 内置 OOXML 文档引擎（单一权威来源）：同时服务前端 Tauri 命令与 Berth MCP 工具。
//!
//! - 支持标准 OOXML 格式：`.docx` / `.pptx` / `.xlsx`（不依赖外部 CLI 或本机 Office）。
//! - 局部 XML 节点无损读写 + 其余资源（图片、主题、样式、页眉页脚、批注）字节级原样拷贝。
//! - 所有写回均走同目录临时文件 + ZIP 二次校验 + 原子 rename；批量编辑任一操作失败则整体回滚。

pub mod docx;
pub mod path;
pub mod pptx;
mod text_edit;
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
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

/// 结构化编辑操作（供前端轻改与 MCP 批量修改共用）。写错的字段名直接报错，不悄悄忽略。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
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
    /// 顺带盖掉或影响了什么，如公式、批注、修订；没有就不写。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PptxCreateSlide {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct XlsxCreateSheet {
    pub name: String,
    #[serde(default)]
    pub rows: Vec<Vec<Value>>,
}

/// 从结构化 JSON 创建标准 OOXML 文档的规格。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "format", rename_all = "lowercase", deny_unknown_fields)]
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
    let warnings = match format {
        OfficeFormat::Docx => docx::edit(path, ops)?,
        OfficeFormat::Pptx => pptx::edit(path, ops).map(|_| Vec::new())?,
        OfficeFormat::Xlsx => xlsx::edit(path, ops)?,
    };
    Ok(EditResult { format, applied: ops.len(), warnings })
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
        // 主题的每组样式规范要求至少三项，少了 PowerPoint 会提示修复
        let theme = part(&file, "ppt/theme/theme1.xml");
        assert_eq!((theme.matches("<a:ln ").count(), theme.matches("<a:effectStyle>").count()), (3, 3));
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

    /// 用给定正文 / 幻灯片替换新建文件里的 XML，返回文件路径。
    fn with_part(dir: &Path, name: &str, spec: CreateSpec, part: &str, edit: impl Fn(String) -> String) -> std::path::PathBuf {
        let file = dir.join(name);
        create(&file, &spec).unwrap();
        let xml = zip_io::SafeOoxmlZip::open(&file).unwrap().read_entry_utf8(part).unwrap().unwrap();
        let parts = [(part.to_owned(), edit(xml).into_bytes())].into();
        zip_io::rewrite_zip_atomic(&file, &parts, &Default::default()).unwrap();
        file
    }

    fn part(file: &Path, name: &str) -> String {
        zip_io::SafeOoxmlZip::open(file).unwrap().read_entry_utf8(name).unwrap().unwrap()
    }

    fn set_text(file: &Path, path: &str, text: &str, format: Option<TextFormat>) {
        edit(file, &[OfficeEditOp::SetText { path: path.into(), text: text.into(), format }]).unwrap();
        assert_eq!(read(file, Some(path)).unwrap().items[0].text, text);
    }

    const DOC: &str = "word/document.xml";
    const SLIDE: &str = "ppt/slides/slide1.xml";

    #[test]
    fn docx_set_text_keeps_local_formatting_images_comments_and_entities() {
        let dir = tempfile::tempdir().unwrap();
        let body = concat!(
            r#"<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>"#,
            r#"<w:commentRangeStart w:id="7"/><w:r><w:t>R&amp;D 收入</w:t></w:r><w:commentRangeEnd w:id="7"/>"#,
            r#"<w:r><w:rPr><w:b/><w:color w:val="FF0000"/></w:rPr><w:t>1200</w:t></w:r>"#,
            r#"<w:r><w:t>万元</w:t></w:r><w:r><w:drawing/></w:r><w:r><w:br/></w:r>"#,
            r#"<w:hyperlink r:id="rId9"><w:r><w:rPr><w:i/></w:rPr><w:t>增长15%</w:t></w:r></w:hyperlink></w:p>"#,
            r#"<w:tbl><w:tr><w:tc><w:p><w:pPr><w:pStyle w:val="A"/></w:pPr><w:r><w:t>甲</w:t></w:r></w:p>"#,
            r#"<w:p><w:pPr><w:pStyle w:val="B"/></w:pPr><w:r><w:t>乙</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p/>"#,
        );
        let spec = CreateSpec::Docx { title: None, blocks: vec![] };
        let file = with_part(dir.path(), "a.docx", spec, DOC, |xml| {
            let start = xml.find("<w:body>").unwrap() + 8;
            format!("{}{body}{}", &xml[..start], &xml[start..])
        });
        assert_eq!(read(&file, Some("/body/p[1]")).unwrap().items[0].text, "R&D 收入1200万元\n增长15%");

        set_text(&file, "/body/p[1]", "R&D 总收入1350万元\n增长18%", None);
        let xml = part(&file, DOC);
        for kept in [
            r#"<w:rPr><w:b/><w:color w:val="FF0000"/></w:rPr><w:t xml:space="preserve">1350</w:t>"#,
            r#"<w:rPr><w:i/></w:rPr><w:t xml:space="preserve">增长18%</w:t>"#,
            r#"<w:t xml:space="preserve">R&amp;D 总收入</w:t>"#,
            r#"<w:commentRangeStart w:id="7"/>"#,
            r#"<w:hyperlink r:id="rId9">"#,
            r#"<w:r><w:t>万元</w:t></w:r><w:r><w:drawing/></w:r><w:r><w:br/></w:r>"#,
        ] {
            assert!(xml.contains(kept), "丢了 {kept}\n{xml}");
        }

        // 单元格多段：各段样式不变，加的一行照上一段
        set_text(&file, "/body/tbl[1]/tr[1]/tc[1]", "甲\n丙\n丁\t戊", None);
        let xml = part(&file, DOC);
        assert_eq!((xml.matches(r#"w:val="A""#).count(), xml.matches(r#"w:val="B""#).count()), (1, 2), "{xml}");

        // 空段落（自闭合）也能写入
        set_text(&file, "/body/p[2]", "新内容", Some(TextFormat { bold: Some(true), ..Default::default() }));
        set_text(&file, "/body/p[2]", "", None);
        set_text(&file, "/body/p[2]", "再写", None);
        let format = read(&file, Some("/body/p[2]")).unwrap().items[0].format.clone();
        assert_eq!(format.unwrap().bold, Some(true));
    }

    #[test]
    fn pptx_edits_keep_levels_bullets_and_run_formatting() {
        let dir = tempfile::tempdir().unwrap();
        let paragraphs = concat!(
            r#"<a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="en-US" sz="2400"/><a:t>总收入 </a:t></a:r>"#,
            r#"<a:r><a:rPr lang="en-US" b="1"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>1200</a:t></a:r></a:p>"#,
            r#"<a:p><a:pPr lvl="1"/><a:r><a:rPr sz="1800"/><a:t>华东 R&amp;D</a:t></a:r></a:p>"#,
        );
        let spec = CreateSpec::Pptx { slides: vec![PptxCreateSlide { title: Some("T".into()), body: vec!["占位".into()] }] };
        let file = with_part(dir.path(), "a.pptx", spec, SLIDE, |xml| {
            let end = xml.rfind("</p:txBody>").unwrap();
            let start = xml[..end].rfind("<p:txBody>").unwrap() + "<p:txBody>".len();
            format!("{}<a:bodyPr/><a:lstStyle/>{paragraphs}{}", &xml[..start], &xml[end..])
        });
        let path = "/slide[1]/shape[@id=3]";
        assert_eq!(read(&file, Some(path)).unwrap().items[0].text, "总收入 1200\n华东 R&D");

        set_text(&file, path, "总收入 1350\n华东 R&D\n华北", None);
        let xml = part(&file, SLIDE);
        for kept in [
            r#"<a:pPr lvl="0"><a:buChar char="•"/></a:pPr>"#,
            r#"<a:latin typeface="Arial"/></a:rPr><a:t>1350</a:t>"#,
            r#"<a:p><a:pPr lvl="1"/><a:r><a:rPr sz="1800"/><a:t>华北</a:t></a:r></a:p>"#,
        ] {
            assert!(xml.contains(kept), "丢了 {kept}\n{xml}");
        }

        // 只改颜色与对齐：字号、字体、级别、文字都不动
        let format = TextFormat { color: Some("#00FF00".into()), align: Some(TextAlign::Center), ..Default::default() };
        edit(&file, &[OfficeEditOp::SetFormat { path: path.into(), format }]).unwrap();
        let xml = part(&file, SLIDE);
        assert!(!xml.contains("FF0000"), "{xml}");
        for kept in [
            r#"<a:rPr lang="en-US" sz="2400"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:rPr>"#,
            r#"b="1"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:latin typeface="Arial"/>"#,
            r#"<a:pPr lvl="1" algn="ctr"/>"#,
        ] {
            assert!(xml.contains(kept), "丢了 {kept}\n{xml}");
        }

        // 清空再写、段内换行
        set_text(&file, path, "", None);
        set_text(&file, path, "重写", None);
        assert!(part(&file, SLIDE).contains(r#"<a:pPr lvl="0" algn="ctr">"#));
    }

    #[test]
    fn xlsx_text_with_entities_is_read_whole() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.xlsx");
        let sheets = vec![XlsxCreateSheet { name: "S".into(), rows: vec![vec![json!("R&D <1>")]] }];
        create(&file, &CreateSpec::Xlsx { sheets }).unwrap();
        assert_eq!(read(&file, Some("/sheet[S]/cell[A1]")).unwrap().items[0].text, "R&D <1>");
    }

    #[test]
    fn docx_set_text_leaves_text_boxes_and_hidden_text_alone() {
        let dir = tempfile::tempdir().unwrap();
        let hidden = r#"<w:r><w:rPr><w:vanish/></w:rPr><w:t>底价 88 万</w:t></w:r>"#;
        let text_box = r#"<w:r><w:pict><w:txbxContent><w:p><w:r><w:t>框里</w:t></w:r></w:p></w:txbxContent></w:pict></w:r>"#;
        let body = format!(
            "<w:p><w:r><w:t>旁边有文本框</w:t></w:r>{text_box}</w:p><w:p><w:r><w:t>可见</w:t></w:r>{hidden}</w:p><w:p>{hidden}</w:p>\
             <w:tbl><w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p><w:p>{hidden}</w:p><w:p><w:r><w:t>乙</w:t></w:r>{text_box}</w:p></w:tc></w:tr></w:tbl>"
        );
        let spec = CreateSpec::Docx { title: None, blocks: vec![] };
        let file = with_part(dir.path(), "a.docx", spec, DOC, |xml| xml.replacen("<w:body>", &format!("<w:body>{body}"), 1));
        assert_eq!(read(&file, Some("/body/p[1]")).unwrap().items[0].text, "旁边有文本框");
        set_text(&file, "/body/p[1]", "旁边有个文本框", None);
        set_text(&file, "/body/p[2]", "可见的", None);
        set_text(&file, "/body/p[3]", "新写的", None);
        set_text(&file, "/body/tbl[1]/tr[1]/tc[1]", "甲\n丙", None);
        set_text(&file, "/body/tbl[1]/tr[1]/tc[1]", "丁", None);
        let xml = part(&file, DOC);
        assert_eq!((xml.matches("底价 88 万").count(), xml.matches("框里").count()), (3, 2), "{xml}");
        assert_eq!(xml.matches("<w:vanish/>").count(), 3, "新写的字不能也隐藏\n{xml}");

        let gone = edit(&file, &[OfficeEditOp::DeleteNode { path: "/body/p[1]".into() }]).unwrap();
        assert!(gone.warnings[0].contains("text box or hidden text"), "{:?}", gone.warnings);
    }

    #[test]
    fn docx_edits_say_which_comments_and_tracked_changes_they_touch() {
        let dir = tempfile::tempdir().unwrap();
        let body = concat!(
            r#"<w:p><w:commentRangeStart w:id="7"/><w:r><w:t>批注从这里</w:t></w:r></w:p>"#,
            r#"<w:p><w:r><w:t>到这里</w:t></w:r><w:commentRangeEnd w:id="7"/></w:p>"#,
            r#"<w:p><w:r><w:t>合同 </w:t></w:r><w:del w:id="1" w:author="王五"><w:r><w:delText>100</w:delText></w:r></w:del>"#,
            r#"<w:ins w:id="2" w:author="李四"><w:r><w:t>120</w:t></w:r></w:ins></w:p>"#,
            r#"<w:p><w:r><w:t>普通</w:t></w:r></w:p>"#,
        );
        let spec = CreateSpec::Docx { title: None, blocks: vec![] };
        let file = with_part(dir.path(), "a.docx", spec, DOC, |xml| xml.replacen("<w:body>", &format!("<w:body>{body}"), 1));
        let run = |ops: Value| edit(&file, &serde_json::from_value::<Vec<OfficeEditOp>>(ops).unwrap()).unwrap();

        let done = run(json!([
            { "op": "set_text", "path": "/body/p[2]", "text": "改了" },
            { "op": "set_text", "path": "/body/p[3]", "text": "合同 130" },
            { "op": "set_text", "path": "/body/p[4]", "text": "也改了" },
        ]));
        assert_eq!(done.applied, 3);
        assert_eq!(done.warnings.len(), 2, "{:?}", done.warnings);
        assert!(done.warnings[0].contains("/body/p[2]") && done.warnings[0].contains("comment 7"), "{:?}", done.warnings);
        assert!(done.warnings[1].contains("/body/p[3]") && done.warnings[1].contains("王五, 李四"), "{:?}", done.warnings);

        // 字没变、只改格式：什么也没影响，结果里不出现这一项
        let same = run(json!([
            { "op": "set_text", "path": "/body/p[2]", "text": "改了" },
            { "op": "set_format", "path": "/body/p[3]", "format": { "bold": true } },
        ]));
        assert!(json!(same).get("warnings").is_none(), "{same:?}");

        let gone = run(json!([{ "op": "delete_node", "path": "/body/p[3]" }]));
        assert!(gone.warnings[0].contains("deleted with it"), "{:?}", gone.warnings);
    }

    #[test]
    fn xlsx_set_cell_keeps_how_the_cell_is_shown() {
        let dir = tempfile::tempdir().unwrap();
        let sheets = vec![XlsxCreateSheet { name: "S".into(), rows: vec![vec![json!(1), json!(2), json!("字")]] }];
        let sheet = "xl/worksheets/sheet1.xml";
        let file = with_part(dir.path(), "a.xlsx", CreateSpec::Xlsx { sheets }, sheet, |xml| {
            xml.replace(r#"<c r="A1">"#, r#"<c r="A1" s="3" t="n">"#).replace(r#"<c r="B1"><v>2</v></c>"#, r#"<c s="4" r="B1"/>"#)
        });
        let values = [("A1", json!(46090)), ("B1", json!("=A1")), ("C1", json!(true))];
        let ops: Vec<_> = values.map(|(cell, value)| OfficeEditOp::SetCell { path: format!("/sheet[S]/cell[{cell}]"), value }).into();
        edit(&file, &ops).unwrap();
        let xml = part(&file, sheet);
        assert!(xml.contains(r#"<c r="A1" s="3"><v>46090</v></c><c r="B1" s="4"><f>A1</f></c><c r="C1" t="b">"#), "{xml}");
        edit(&file, &[OfficeEditOp::SetCell { path: "/sheet[S]/cell[A1]".into(), value: Value::Null }]).unwrap();
        assert!(part(&file, sheet).contains(r#"<c r="A1" s="3"/>"#));
    }

    #[test]
    fn xlsx_edits_say_which_formulas_they_replace() {
        let dir = tempfile::tempdir().unwrap();
        let sheets = vec![XlsxCreateSheet { name: "S".into(), rows: vec![vec![json!(1), json!("=A1"), json!("=A1+1")], vec![json!(2)]] }];
        let file = with_part(dir.path(), "a.xlsx", CreateSpec::Xlsx { sheets }, "xl/worksheets/sheet1.xml", |xml| {
            xml.replace(r#"<c r="A2"><v>2</v></c>"#, r#"<c r="A2"><v>2</v></c><c r="C2"><f t="shared" si="0"/></c>"#)
                .replace("<f>A1+1</f>", r#"<f t="shared" ref="C1:C2" si="0">A1+1</f>"#)
        });
        let set = |cell: &str, value: Value| edit(&file, &[OfficeEditOp::SetCell { path: format!("/sheet[S]/cell[{cell}]"), value }]).unwrap().warnings;

        assert!(set("A1", json!(5)).is_empty());
        assert_eq!(set("B1", json!("=A1*2")), Vec::<String>::new(), "公式换公式就是本意");
        assert_eq!(set("B1", json!(3)), ["/sheet[S]/cell[B1] held the formula =A1*2; it is now a fixed value."]);
        let shared = set("C1", json!("=A1+2")).concat();
        assert!(shared.contains("C1:C2") && !shared.contains("fixed value"), "{shared}");
        let follower = set("C2", json!(9)).concat();
        assert!(follower.contains("C2] held a formula shared"), "{follower}");
    }

    /// Excel 存的文件不带重算标记，不补上的话打开看到的还是旧合计。
    #[test]
    fn xlsx_edits_make_excel_recalculate_and_say_the_old_results_are_stale() {
        let recalculated = |xml: &str| xlsx::recalculate_on_open(xml).unwrap();
        let book = |rest: &str| format!(r#"<workbook><sheets><sheet name="S"/></sheets>{rest}<extLst/></workbook>"#);
        let on = r#"<calcPr fullCalcOnLoad="1"/>"#;
        assert_eq!(recalculated(&book("")), Some(book(on)));
        assert_eq!(recalculated(&book("<definedNames/>")), Some(book(&format!("<definedNames/>{on}"))));
        assert_eq!(recalculated(&book(r#"<calcPr calcId="191029" fullCalcOnLoad="0"/>"#)), Some(book(r#"<calcPr calcId="191029" fullCalcOnLoad="1"/>"#)));
        assert_eq!(recalculated(&book(on)), None);
        assert_eq!(recalculated("<x:workbook><x:sheets></x:sheets></x:workbook>").unwrap(), r#"<x:workbook><x:sheets></x:sheets><x:calcPr fullCalcOnLoad="1"/></x:workbook>"#);

        // 公式在另一张表上也一样。
        let dir = tempfile::tempdir().unwrap();
        let sheets = vec![
            XlsxCreateSheet { name: "S".into(), rows: vec![vec![json!(1)]] },
            XlsxCreateSheet { name: "T".into(), rows: vec![vec![json!("=S!A1")]] },
        ];
        let file = with_part(dir.path(), "a.xlsx", CreateSpec::Xlsx { sheets }, "xl/worksheets/sheet2.xml", |xml| xml.replace("</f>", "</f><v>1</v>"));
        let result = edit(&file, &[OfficeEditOp::SetCell { path: "/sheet[S]/cell[A1]".into(), value: json!(5) }]).unwrap();
        assert!(result.warnings.concat().contains("before this edit"), "{:?}", result.warnings);
        assert!(part(&file, "xl/workbook.xml").contains(on));
    }

    #[test]
    fn misspelled_fields_are_rejected_instead_of_ignored() {
        for op in [
            json!({ "op": "insert_paragraph", "after": "/body/p[1]", "text": "x" }),
            json!({ "op": "set_text", "path": "/body/p[1]", "text": "x", "format": { "fontSize": 12 } }),
        ] {
            let error = serde_json::from_value::<OfficeEditOp>(op).unwrap_err().to_string();
            assert!(error.contains("unknown field"), "{error}");
        }
        let spec = json!({ "format": "pptx", "slides": [{ "title": "x", "bullets": ["y"] }] });
        assert!(serde_json::from_value::<CreateSpec>(spec).is_err());
        let ok = json!({ "op": "insert_table_row", "tablePath": "/body/tbl[1]", "cells": ["a"], "afterRow": 1 });
        serde_json::from_value::<OfficeEditOp>(ok).unwrap();
    }
}
