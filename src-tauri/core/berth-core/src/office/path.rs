//! Office 文档统一元素定位协议（`data-path`），与前端 `src/pointer/serialize.ts` 的 `unit: "office"` 兼容。
//!
//! 语法规范（1-based 索引）：
//! - Word (`.docx`)：
//!   - `/body/p[n]`
//!   - `/body/tbl[n]`
//!   - `/body/tbl[n]/tr[r]`
//!   - `/body/tbl[n]/tr[r]/tc[c]`
//! - PPT (`.pptx`)：
//!   - `/slide[n]`
//!   - `/slide[n]/shape[@id=x]`
//!   - `/slide[n]/shape[k]`（无 shape id 时的序号回退）
//! - Excel (`.xlsx`)：
//!   - `/sheet[name]`
//!   - `/sheet[name]/cell[A1]`

use std::fmt;

use super::OfficeError;

/// Word `.docx` 文档内元素的 `data-path`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocxPath {
    /// `/body/p[n]`（1-based 顶层段落序号）
    Paragraph(usize),
    /// `/body/tbl[n]`（1-based 顶层表格序号）
    Table(usize),
    /// `/body/tbl[n]/tr[r]`（1-based 表格行序号）
    TableRow { table: usize, row: usize },
    /// `/body/tbl[n]/tr[r]/tc[c]`（1-based 表格单元格序号）
    TableCell {
        table: usize,
        row: usize,
        cell: usize,
    },
}

impl fmt::Display for DocxPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DocxPath::Paragraph(p) => write!(f, "/body/p[{p}]"),
            DocxPath::Table(t) => write!(f, "/body/tbl[{t}]"),
            DocxPath::TableRow { table, row } => write!(f, "/body/tbl[{table}]/tr[{row}]"),
            DocxPath::TableCell { table, row, cell } => {
                write!(f, "/body/tbl[{table}]/tr[{row}]/tc[{cell}]")
            }
        }
    }
}

/// PowerPoint `.pptx` 文档内元素的 `data-path`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PptxPath {
    /// `/slide[n]`（1-based 幻灯片序号）
    Slide(usize),
    /// `/slide[n]/shape[@id=x]`（按 `<p:cNvPr id="x"/>` 精准定位）
    ShapeById { slide: usize, id: u32 },
    /// `/slide[n]/shape[k]`（无 id 时按 1-based 文本框序号回退）
    ShapeByIndex { slide: usize, index: usize },
}

impl fmt::Display for PptxPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PptxPath::Slide(s) => write!(f, "/slide[{s}]"),
            PptxPath::ShapeById { slide, id } => write!(f, "/slide[{slide}]/shape[@id={id}]"),
            PptxPath::ShapeByIndex { slide, index } => write!(f, "/slide[{slide}]/shape[{index}]"),
        }
    }
}

/// Excel `.xlsx` 工作簿内元素的 `data-path`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XlsxPath {
    /// `/sheet[name]`
    Sheet(String),
    /// `/sheet[name]/cell[A1]`
    Cell {
        sheet: String,
        cell: String,
        row: u32,
        col: u32,
    },
}

impl fmt::Display for XlsxPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            XlsxPath::Sheet(name) => write!(f, "/sheet[{name}]"),
            XlsxPath::Cell { sheet, cell, .. } => write!(f, "/sheet[{sheet}]/cell[{cell}]"),
        }
    }
}

fn parse_1based(raw: &str, path: &str) -> Result<usize, OfficeError> {
    let n: usize = raw
        .parse()
        .map_err(|_| OfficeError::InvalidPath(format!("invalid index `{raw}` in `{path}`")))?;
    if n == 0 {
        return Err(OfficeError::InvalidPath(format!(
            "index must be >= 1 in `{path}`"
        )));
    }
    Ok(n)
}

fn parse_bracket<'a>(seg: &'a str, prefix: &str, full_path: &str) -> Result<&'a str, OfficeError> {
    let rest = seg
        .strip_prefix(prefix)
        .and_then(|s| s.strip_prefix('['))
        .and_then(|s| s.strip_suffix(']'))
        .ok_or_else(|| OfficeError::InvalidPath(format!("invalid path segment `{seg}` in `{full_path}`")))?;
    if rest.is_empty() {
        return Err(OfficeError::InvalidPath(format!(
            "empty bracket value in `{full_path}`"
        )));
    }
    Ok(rest)
}

/// 解析 Word `.docx` 的 `data-path`。
pub fn parse_docx_path(raw: &str) -> Result<DocxPath, OfficeError> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("/body/")
        .ok_or_else(|| OfficeError::InvalidPath(format!("docx path must start with `/body/`: `{trimmed}`")))?;
    let segments: Vec<&str> = rest.split('/').collect();
    match segments.as_slice() {
        [p] if p.starts_with("p[") => {
            let idx = parse_1based(parse_bracket(p, "p", trimmed)?, trimmed)?;
            Ok(DocxPath::Paragraph(idx))
        }
        [t] if t.starts_with("tbl[") => {
            let table = parse_1based(parse_bracket(t, "tbl", trimmed)?, trimmed)?;
            Ok(DocxPath::Table(table))
        }
        [t, r] if t.starts_with("tbl[") && r.starts_with("tr[") => {
            let table = parse_1based(parse_bracket(t, "tbl", trimmed)?, trimmed)?;
            let row = parse_1based(parse_bracket(r, "tr", trimmed)?, trimmed)?;
            Ok(DocxPath::TableRow { table, row })
        }
        [t, r, c] if t.starts_with("tbl[") && r.starts_with("tr[") && c.starts_with("tc[") => {
            let table = parse_1based(parse_bracket(t, "tbl", trimmed)?, trimmed)?;
            let row = parse_1based(parse_bracket(r, "tr", trimmed)?, trimmed)?;
            let cell = parse_1based(parse_bracket(c, "tc", trimmed)?, trimmed)?;
            Ok(DocxPath::TableCell { table, row, cell })
        }
        _ => Err(OfficeError::InvalidPath(format!(
            "unsupported docx path: `{trimmed}`"
        ))),
    }
}

/// 解析 PPT `.pptx` 的 `data-path`。
pub fn parse_pptx_path(raw: &str) -> Result<PptxPath, OfficeError> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix('/')
        .ok_or_else(|| OfficeError::InvalidPath(format!("pptx path must start with `/slide[`: `{trimmed}`")))?;
    let segments: Vec<&str> = rest.split('/').collect();
    match segments.as_slice() {
        [s] if s.starts_with("slide[") => {
            let slide = parse_1based(parse_bracket(s, "slide", trimmed)?, trimmed)?;
            Ok(PptxPath::Slide(slide))
        }
        [s, sh] if s.starts_with("slide[") && sh.starts_with("shape[") => {
            let slide = parse_1based(parse_bracket(s, "slide", trimmed)?, trimmed)?;
            let inner = parse_bracket(sh, "shape", trimmed)?;
            if let Some(id_str) = inner.strip_prefix("@id=") {
                let id: u32 = id_str.parse().map_err(|_| {
                    OfficeError::InvalidPath(format!("invalid shape id `{id_str}` in `{trimmed}`"))
                })?;
                Ok(PptxPath::ShapeById { slide, id })
            } else {
                let index = parse_1based(inner, trimmed)?;
                Ok(PptxPath::ShapeByIndex { slide, index })
            }
        }
        _ => Err(OfficeError::InvalidPath(format!(
            "unsupported pptx path: `{trimmed}`"
        ))),
    }
}

/// 解析 Excel `.xlsx` 的 `data-path`（支持工作表名含空格或符号，但不含 `]`）。
pub fn parse_xlsx_path(raw: &str) -> Result<XlsxPath, OfficeError> {
    let trimmed = raw.trim();
    let after_sheet = trimmed
        .strip_prefix("/sheet[")
        .ok_or_else(|| OfficeError::InvalidPath(format!("xlsx path must start with `/sheet[`: `{trimmed}`")))?;
    let Some(close_idx) = after_sheet.find(']') else {
        return Err(OfficeError::InvalidPath(format!(
            "unclosed `/sheet[...]` in `{trimmed}`"
        )));
    };
    let sheet = &after_sheet[..close_idx];
    if sheet.is_empty() {
        return Err(OfficeError::InvalidPath(format!(
            "empty sheet name in `{trimmed}`"
        )));
    }
    let remainder = &after_sheet[close_idx + 1..];
    if remainder.is_empty() {
        return Ok(XlsxPath::Sheet(sheet.to_string()));
    }
    let cell_seg = remainder
        .strip_prefix('/')
        .ok_or_else(|| OfficeError::InvalidPath(format!("invalid xlsx path `{trimmed}`")))?;
    let cell_raw = parse_bracket(cell_seg, "cell", trimmed)?;
    let (row, col, canonical) = parse_a1_ref(cell_raw)?;
    Ok(XlsxPath::Cell {
        sheet: sheet.to_string(),
        cell: canonical,
        row,
        col,
    })
}

/// 解析 Excel A1 坐标（如 `A1`、`AB12`），返回 `(1-based row, 1-based col, 规范化大写坐标)`。
pub fn parse_a1_ref(raw: &str) -> Result<(u32, u32, String), OfficeError> {
    let s = raw.trim().to_ascii_uppercase();
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut col: u32 = 0;
    while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
        col = col
            .checked_mul(26)
            .and_then(|v| v.checked_add((bytes[i] - b'A' + 1) as u32))
            .ok_or_else(|| OfficeError::InvalidPath(format!("column overflow in `{raw}`")))?;
        i += 1;
    }
    if i == 0 || i >= bytes.len() {
        return Err(OfficeError::InvalidPath(format!(
            "invalid cell reference `{raw}`"
        )));
    }
    if !bytes[i..].iter().all(u8::is_ascii_digit) {
        return Err(OfficeError::InvalidPath(format!(
            "invalid cell reference `{raw}`"
        )));
    }
    let row: u32 = s[i..]
        .parse()
        .map_err(|_| OfficeError::InvalidPath(format!("invalid row in `{raw}`")))?;
    if row == 0 || col == 0 || col > 16_384 || row > 1_048_576 {
        return Err(OfficeError::InvalidPath(format!(
            "cell reference out of range: `{raw}`"
        )));
    }
    Ok((row, col, s))
}

/// 将 1-based 列号转换为 Excel 列字母（1 → `A`，27 → `AA`）。
pub fn col_index_to_letters(mut col: u32) -> String {
    let mut chars = Vec::new();
    while col > 0 {
        let rem = (col - 1) % 26;
        chars.push((b'A' + rem as u8) as char);
        col = (col - 1) / 26;
    }
    chars.into_iter().rev().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_formats_docx_paths() {
        assert_eq!(parse_docx_path("/body/p[3]").unwrap(), DocxPath::Paragraph(3));
        assert_eq!(DocxPath::Paragraph(3).to_string(), "/body/p[3]");
        assert_eq!(
            parse_docx_path("/body/tbl[1]/tr[2]/tc[4]").unwrap(),
            DocxPath::TableCell {
                table: 1,
                row: 2,
                cell: 4
            }
        );
        assert!(parse_docx_path("/body/p[0]").is_err());
        assert!(parse_docx_path("/slide[1]").is_err());
    }

    #[test]
    fn parses_and_formats_pptx_paths() {
        assert_eq!(parse_pptx_path("/slide[2]").unwrap(), PptxPath::Slide(2));
        assert_eq!(
            parse_pptx_path("/slide[1]/shape[@id=12]").unwrap(),
            PptxPath::ShapeById { slide: 1, id: 12 }
        );
        assert_eq!(
            PptxPath::ShapeById { slide: 1, id: 12 }.to_string(),
            "/slide[1]/shape[@id=12]"
        );
        assert_eq!(
            parse_pptx_path("/slide[1]/shape[2]").unwrap(),
            PptxPath::ShapeByIndex { slide: 1, index: 2 }
        );
        assert!(parse_pptx_path("/slide[0]/shape[1]").is_err());
    }

    #[test]
    fn parses_and_formats_xlsx_paths() {
        assert_eq!(
            parse_xlsx_path("/sheet[Sheet 1]").unwrap(),
            XlsxPath::Sheet("Sheet 1".to_string())
        );
        assert_eq!(
            parse_xlsx_path("/sheet[Sales Q1]/cell[ab12]").unwrap(),
            XlsxPath::Cell {
                sheet: "Sales Q1".to_string(),
                cell: "AB12".to_string(),
                row: 12,
                col: 28,
            }
        );
        assert_eq!(col_index_to_letters(1), "A");
        assert_eq!(col_index_to_letters(28), "AB");
        assert!(parse_xlsx_path("/sheet[S1]/cell[0A]").is_err());
    }
}
