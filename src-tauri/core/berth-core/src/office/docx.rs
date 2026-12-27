//! Word (`.docx`) OOXML 无损读写实现。
//!
//! 采用 `quick-xml` 字节区间定位 + 局部节点替换：未修改的段落、表格、图片、批注、
//! 页眉页脚与样式定义保持 100% 字节级原样；修改文本或基础格式时保留原 `<w:pPr>` 与 `<w:rPr>` 中未覆盖的属性。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;

use super::path::{parse_docx_path, DocxPath};
use super::text_edit::{self, Piece};
use super::xml_util::{
    check_font_size, escape_xml_attr, escape_xml_text, expand_empty, first_direct_child, get_attr,
    local_name, normalize_hex_color, scan_direct_children, strip_child_tags, truncate_excerpt, Span,
};
use super::zip_io::{rewrite_zip_atomic, write_new_zip_atomic, SafeOoxmlZip};
use super::{
    DocxCreateBlock, InspectItem, InspectOptions, InspectResult, OfficeEditOp, OfficeError,
    OfficeFormat, ReadItem, ReadResult, TextAlign, TextFormat,
};

const DOCUMENT_XML: &str = "word/document.xml";

/// 顶层 `<w:body>` 下的段落或表格位置索引。
#[derive(Debug, Clone)]
enum BodyNode {
    Paragraph { index: usize, span: Span },
    Table { index: usize, span: Span },
}

type ScannedBodyNodes = (Vec<BodyNode>, Option<usize>, Option<usize>);

/// 扫描 `<w:body>` 的直接子节点 `<w:p>`、`<w:tbl>` 以及 `<w:sectPr>` 的起始位置。
fn scan_body_nodes(xml: &str) -> Result<ScannedBodyNodes, OfficeError> {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut depth: usize = 0;
    let mut body_depth: Option<usize> = None;
    let mut p_idx: usize = 0;
    let mut tbl_idx: usize = 0;
    let mut nodes = Vec::new();
    let mut active: Option<(bool, usize, usize)> = None; // (is_p, index, start)
    let mut sect_pr_start: Option<usize> = None;
    let mut body_close_start: Option<usize> = None;

    loop {
        let ev_start = reader.buffer_position() as usize;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref()).to_vec();
                depth += 1;
                if body_depth.is_none() && name == b"body" {
                    body_depth = Some(depth);
                } else if let Some(bd) = body_depth {
                    if depth == bd + 1 {
                        if name == b"p" {
                            p_idx += 1;
                            active = Some((true, p_idx, ev_start));
                        } else if name == b"tbl" {
                            tbl_idx += 1;
                            active = Some((false, tbl_idx, ev_start));
                        } else if name == b"sectPr" && sect_pr_start.is_none() {
                            sect_pr_start = Some(ev_start);
                        }
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref()).to_vec();
                let ev_end = reader.buffer_position() as usize;
                if let Some(bd) = body_depth {
                    if depth == bd {
                        if name == b"p" {
                            p_idx += 1;
                            nodes.push(BodyNode::Paragraph {
                                index: p_idx,
                                span: Span {
                                    start: ev_start,
                                    end: ev_end,
                                },
                            });
                        } else if name == b"tbl" {
                            tbl_idx += 1;
                            nodes.push(BodyNode::Table {
                                index: tbl_idx,
                                span: Span {
                                    start: ev_start,
                                    end: ev_end,
                                },
                            });
                        } else if name == b"sectPr" && sect_pr_start.is_none() {
                            sect_pr_start = Some(ev_start);
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref()).to_vec();
                let ev_end = reader.buffer_position() as usize;
                if let Some(bd) = body_depth {
                    if depth == bd + 1 {
                        if let Some((is_p, index, start)) = active.take() {
                            let span = Span { start, end: ev_end };
                            if is_p {
                                nodes.push(BodyNode::Paragraph { index, span });
                            } else {
                                nodes.push(BodyNode::Table { index, span });
                            }
                        }
                    } else if depth == bd && name == b"body" {
                        body_close_start = Some(ev_start);
                        body_depth = None;
                    }
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(OfficeError::Corrupted(format!(
                    "malformed word/document.xml: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }
    Ok((nodes, sect_pr_start, body_close_start))
}

/// 解析 `<w:p>` 片段的纯文本、段落样式名与当前基础格式。
fn parse_paragraph_info(p_xml: &str) -> Result<(String, Option<String>, TextFormat), OfficeError> {
    let mut reader = Reader::from_str(p_xml);
    let mut buf = Vec::new();
    let mut style: Option<String> = None;
    let mut fmt = TextFormat::default();
    let mut in_ppr = false;
    let mut in_rpr = false;
    let mut saw_rpr = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"pPr" => in_ppr = true,
                    b"rPr" => {
                        if !saw_rpr {
                            in_rpr = true;
                        }
                    }
                    _ => {
                        if in_ppr {
                            apply_ppr_tag(&e, &mut style, &mut fmt);
                        } else if in_rpr {
                            apply_rpr_tag(&e, &mut fmt);
                        }
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                if in_ppr {
                    apply_ppr_tag(&e, &mut style, &mut fmt);
                } else if in_rpr {
                    apply_rpr_tag(&e, &mut fmt);
                }
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"pPr" => in_ppr = false,
                    b"rPr"
                        if in_rpr => {
                            in_rpr = false;
                            saw_rpr = true;
                        }
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    Ok((text_edit::joined(&text_edit::segments(p_xml, BREAKS)?), style, fmt))
}

fn apply_ppr_tag(e: &quick_xml::events::BytesStart<'_>, style: &mut Option<String>, fmt: &mut TextFormat) {
    match local_name(e.name().as_ref()) {
        b"pStyle" => {
            if let Some(val) = get_attr(e, b"w:val") {
                *style = Some(val);
            }
        }
        b"jc" => {
            if let Some(val) = get_attr(e, b"w:val") {
                fmt.align = match val.as_str() {
                    "left" | "start" => Some(TextAlign::Left),
                    "center" => Some(TextAlign::Center),
                    "right" | "end" => Some(TextAlign::Right),
                    "both" | "distribute" => Some(TextAlign::Justify),
                    _ => fmt.align,
                };
            }
        }
        _ => {}
    }
}

fn apply_rpr_tag(e: &quick_xml::events::BytesStart<'_>, fmt: &mut TextFormat) {
    match local_name(e.name().as_ref()) {
        b"b" => {
            let val = get_attr(e, b"w:val");
            fmt.bold = Some(!matches!(val.as_deref(), Some("0" | "false")));
        }
        b"i" => {
            let val = get_attr(e, b"w:val");
            fmt.italic = Some(!matches!(val.as_deref(), Some("0" | "false")));
        }
        b"sz" => {
            if let Some(val) = get_attr(e, b"w:val").and_then(|v| v.parse::<f32>().ok()) {
                fmt.font_size_pt = Some(val / 2.0);
            }
        }
        b"color" => {
            if let Some(val) = get_attr(e, b"w:val") {
                if val.len() == 6 && val.bytes().all(|b| b.is_ascii_hexdigit()) {
                    fmt.color = Some(format!("#{}", val.to_ascii_uppercase()));
                }
            }
        }
        _ => {}
    }
}

/// 解析整个 `<w:tc>` 单元格内的文本与首个段落的格式。
fn parse_cell_info(tc_xml: &str) -> Result<(String, Option<String>, TextFormat), OfficeError> {
    let p_spans = cell_paragraphs(tc_xml)?;
    if p_spans.is_empty() {
        return Ok((String::new(), None, TextFormat::default()));
    }
    let mut lines = Vec::with_capacity(p_spans.len());
    let mut first_style = None;
    let mut first_fmt = TextFormat::default();
    for (idx, span) in p_spans.iter().enumerate() {
        let (t, style, fmt) = parse_paragraph_info(&tc_xml[span.start..span.end])?;
        if idx == 0 {
            first_style = style;
            first_fmt = fmt;
        }
        lines.push(t);
    }
    Ok((lines.join("\n"), first_style, first_fmt))
}

/// 读取 `.docx` 文档大纲与 `data-path` 摘要。
pub fn inspect(path: &Path, options: &InspectOptions) -> Result<InspectResult, OfficeError> {
    let mut zip = SafeOoxmlZip::open(path)?;
    let xml = zip
        .read_entry_utf8(DOCUMENT_XML)?
        .ok_or_else(|| OfficeError::Corrupted("missing word/document.xml".into()))?;
    let (nodes, _, _) = scan_body_nodes(&xml)?;

    let mut items = Vec::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;
    let mut paragraph_count = 0usize;
    let mut table_count = 0usize;

    for node in &nodes {
        match node {
            BodyNode::Paragraph { .. } => paragraph_count += 1,
            BodyNode::Table { .. } => table_count += 1,
        }
    }

    for node in &nodes {
        if items.len() >= options.max_items || total_bytes >= options.max_bytes {
            truncated = true;
            break;
        }
        match node {
            BodyNode::Paragraph { index, span } => {
                let (text, style, _) = parse_paragraph_info(&xml[span.start..span.end])?;
                let excerpt = truncate_excerpt(&text, 160);
                total_bytes += excerpt.len() + 32;
                items.push(InspectItem {
                    path: DocxPath::Paragraph(*index).to_string(),
                    kind: style
                        .as_deref()
                        .filter(|s| s.to_ascii_lowercase().contains("heading"))
                        .map(|_| "heading".to_string())
                        .unwrap_or_else(|| "paragraph".to_string()),
                    label: style,
                    text: excerpt,
                    meta: None,
                });
            }
            BodyNode::Table { index, span } => {
                let tbl_xml = &xml[span.start..span.end];
                let rows = scan_direct_children(tbl_xml, b"tr")?;
                let first_row_cols = if let Some(first_row) = rows.first() {
                    scan_direct_children(&tbl_xml[first_row.start..first_row.end], b"tc")?.len()
                } else {
                    0
                };
                let summary = format!("Table ({} rows × {} cols)", rows.len(), first_row_cols);
                total_bytes += summary.len() + 32;
                items.push(InspectItem {
                    path: DocxPath::Table(*index).to_string(),
                    kind: "table".to_string(),
                    label: None,
                    text: summary,
                    meta: Some(serde_json::json!({
                        "rows": rows.len(),
                        "cols": first_row_cols,
                    })),
                });
            }
        }
    }

    Ok(InspectResult {
        format: OfficeFormat::Docx,
        summary: serde_json::json!({
            "paragraphs": paragraph_count,
            "tables": table_count,
        }),
        items,
        truncated,
    })
}

/// 按 `data-path` 读取 `.docx` 详细内容与基础格式（省略 `target_path` 时读取前 50 个顶层元素）。
pub fn read(path: &Path, target_path: Option<&str>) -> Result<ReadResult, OfficeError> {
    let mut zip = SafeOoxmlZip::open(path)?;
    let xml = zip
        .read_entry_utf8(DOCUMENT_XML)?
        .ok_or_else(|| OfficeError::Corrupted("missing word/document.xml".into()))?;
    let (nodes, _, _) = scan_body_nodes(&xml)?;

    if let Some(raw_path) = target_path {
        let parsed = parse_docx_path(raw_path)?;
        let items = match parsed {
            DocxPath::Paragraph(idx) => {
                let span = find_paragraph_span(&nodes, idx)?;
                let (text, style, format) = parse_paragraph_info(&xml[span.start..span.end])?;
                vec![ReadItem {
                    path: DocxPath::Paragraph(idx).to_string(),
                    kind: "paragraph".to_string(),
                    text,
                    style,
                    format: Some(format),
                }]
            }
            DocxPath::Table(tbl_idx) => {
                let tbl_span = find_table_span(&nodes, tbl_idx)?;
                let tbl_xml = &xml[tbl_span.start..tbl_span.end];
                let rows = scan_direct_children(tbl_xml, b"tr")?;
                let mut out = Vec::new();
                for (r_idx, r_span) in rows.iter().enumerate() {
                    let row_xml = &tbl_xml[r_span.start..r_span.end];
                    let cells = scan_direct_children(row_xml, b"tc")?;
                    for (c_idx, c_span) in cells.iter().enumerate() {
                        let (text, style, format) =
                            parse_cell_info(&row_xml[c_span.start..c_span.end])?;
                        out.push(ReadItem {
                            path: DocxPath::TableCell {
                                table: tbl_idx,
                                row: r_idx + 1,
                                cell: c_idx + 1,
                            }
                            .to_string(),
                            kind: "table_cell".to_string(),
                            text,
                            style,
                            format: Some(format),
                        });
                    }
                }
                out
            }
            DocxPath::TableRow { table, row } => {
                let tbl_span = find_table_span(&nodes, table)?;
                let tbl_xml = &xml[tbl_span.start..tbl_span.end];
                let rows = scan_direct_children(tbl_xml, b"tr")?;
                let r_span = rows
                    .get(row - 1)
                    .ok_or_else(|| OfficeError::NotFound(format!("table row {row} not found")))?;
                let row_xml = &tbl_xml[r_span.start..r_span.end];
                let cells = scan_direct_children(row_xml, b"tc")?;
                let mut out = Vec::with_capacity(cells.len());
                for (c_idx, c_span) in cells.iter().enumerate() {
                    let (text, style, format) =
                        parse_cell_info(&row_xml[c_span.start..c_span.end])?;
                    out.push(ReadItem {
                        path: DocxPath::TableCell {
                            table,
                            row,
                            cell: c_idx + 1,
                        }
                        .to_string(),
                        kind: "table_cell".to_string(),
                        text,
                        style,
                        format: Some(format),
                    });
                }
                out
            }
            DocxPath::TableCell { table, row, cell } => {
                let cell_span = find_table_cell_span(&xml, &nodes, table, row, cell)?;
                let (text, style, format) = parse_cell_info(&xml[cell_span.start..cell_span.end])?;
                vec![ReadItem {
                    path: DocxPath::TableCell { table, row, cell }.to_string(),
                    kind: "table_cell".to_string(),
                    text,
                    style,
                    format: Some(format),
                }]
            }
        };
        return Ok(ReadResult {
            format: OfficeFormat::Docx,
            items,
        });
    }

    // 省略路径时读取前 50 个段落
    let mut items = Vec::new();
    for node in nodes.iter().take(50) {
        if let BodyNode::Paragraph { index, span } = node {
            let (text, style, format) = parse_paragraph_info(&xml[span.start..span.end])?;
            items.push(ReadItem {
                path: DocxPath::Paragraph(*index).to_string(),
                kind: "paragraph".to_string(),
                text,
                style,
                format: Some(format),
            });
        }
    }
    Ok(ReadResult {
        format: OfficeFormat::Docx,
        items,
    })
}

fn find_paragraph_span(nodes: &[BodyNode], idx: usize) -> Result<Span, OfficeError> {
    nodes
        .iter()
        .find_map(|n| match n {
            BodyNode::Paragraph { index, span } if *index == idx => Some(*span),
            _ => None,
        })
        .ok_or_else(|| OfficeError::NotFound(format!("paragraph /body/p[{idx}] not found")))
}

fn find_table_span(nodes: &[BodyNode], idx: usize) -> Result<Span, OfficeError> {
    nodes
        .iter()
        .find_map(|n| match n {
            BodyNode::Table { index, span } if *index == idx => Some(*span),
            _ => None,
        })
        .ok_or_else(|| OfficeError::NotFound(format!("table /body/tbl[{idx}] not found")))
}

fn find_table_cell_span(
    xml: &str,
    nodes: &[BodyNode],
    table: usize,
    row: usize,
    cell: usize,
) -> Result<Span, OfficeError> {
    let tbl_span = find_table_span(nodes, table)?;
    let tbl_xml = &xml[tbl_span.start..tbl_span.end];
    let rows = scan_direct_children(tbl_xml, b"tr")?;
    let r_span = rows.get(row - 1).ok_or_else(|| {
        OfficeError::NotFound(format!("table row /body/tbl[{table}]/tr[{row}] not found"))
    })?;
    let row_xml = &tbl_xml[r_span.start..r_span.end];
    let cells = scan_direct_children(row_xml, b"tc")?;
    let c_span = cells.get(cell - 1).ok_or_else(|| {
        OfficeError::NotFound(format!(
            "table cell /body/tbl[{table}]/tr[{row}]/tc[{cell}] not found"
        ))
    })?;
    Ok(Span {
        start: tbl_span.start + r_span.start + c_span.start,
        end: tbl_span.start + r_span.start + c_span.end,
    })
}

/// 段落里算作一个字符的元素。
const BREAKS: &[(&[u8], char)] = &[(b"br", '\n'), (b"tab", '\t')];

/// 改段落文字，没变的部分（局部格式、图片、批注、书签）原样留着。
fn set_paragraph_text(p_xml: &str, text: &str) -> Result<String, OfficeError> {
    let segs = text_edit::segments(p_xml, BREAKS)?;
    if !segs.is_empty() {
        return text_edit::replace_text(p_xml, &segs, text, &|_, text| Ok(run_content(text)));
    }
    if text.is_empty() {
        return Ok(p_xml.to_string());
    }
    let mut out = expand_empty(p_xml);
    let close = out.rfind("</").unwrap_or(out.len());
    out.insert_str(close, &build_docx_run(text, &extract_first_rpr(p_xml).unwrap_or_default()));
    Ok(out)
}

/// 单元格里的段落；只有文本框或隐藏文字的段落不算一行。
fn cell_paragraphs(cell_xml: &str) -> Result<Vec<Span>, OfficeError> {
    let all = scan_direct_children(cell_xml, b"p")?;
    let mut shown = Vec::with_capacity(all.len());
    for span in &all {
        let p_xml = &cell_xml[span.start..span.end];
        if !text_edit::joined(&text_edit::segments(p_xml, BREAKS)?).is_empty() || !text_edit::has_unseen(p_xml) {
            shown.push(*span);
        }
    }
    Ok(if shown.is_empty() { all } else { shown })
}

/// 改单元格文字：一行对应一段，各段自己的样式不变。
fn set_cell_text(cell_xml: &str, text: &str) -> Result<String, OfficeError> {
    let spans = cell_paragraphs(cell_xml)?;
    let mut old = Vec::with_capacity(spans.len());
    for span in &spans {
        old.push(text_edit::joined(&text_edit::segments(&cell_xml[span.start..span.end], BREAKS)?));
    }
    let mut plan = text_edit::plan_paragraphs(&old, text);
    // 单元格必须以段落结尾：嵌套表格后面那段只清空，不删
    if let Some(last) = plan.last_mut().filter(|last| last.is_empty()) {
        if !scan_direct_children(cell_xml, b"tbl")?.is_empty() {
            last.push(Piece::Edit(String::new()));
        }
    }
    let mut out = cell_xml.to_string();
    for (span, mut pieces) in spans.iter().zip(plan).rev() {
        let p_xml = &cell_xml[span.start..span.end];
        if pieces.is_empty() && text_edit::has_unseen(p_xml) {
            pieces.push(Piece::Edit(String::new()));
        }
        let mut replaced = String::new();
        for piece in pieces {
            match piece {
                Piece::Edit(text) => replaced.push_str(&set_paragraph_text(p_xml, &text)?),
                Piece::Clone(text) => replaced.push_str(&format!(
                    "<w:p>{}{}</w:p>",
                    first_direct_child(p_xml, b"pPr").unwrap_or_default(),
                    build_docx_run(&text, &extract_first_rpr(p_xml).unwrap_or_default())
                )),
            }
        }
        out.replace_range(span.start..span.end, &replaced);
    }
    Ok(out)
}

/// 在 `<w:p>` 内改文字与/或格式。
fn transform_paragraph(
    p_xml: &str,
    new_text: Option<&str>,
    format: Option<&TextFormat>,
) -> Result<String, OfficeError> {
    if let Some(fmt) = format {
        if let Some(color) = &fmt.color {
            normalize_hex_color(color)?;
        }
    }

    let mut out = match new_text {
        Some(text) => set_paragraph_text(p_xml, text)?,
        None => p_xml.to_string(),
    };
    let Some(fmt) = format else {
        return Ok(out);
    };

    // 1. 更新每个 `<w:r>` 中的 `<w:rPr>`
    if fmt.bold.is_some()
        || fmt.italic.is_some()
        || fmt.font_size_pt.is_some()
        || fmt.color.is_some()
    {
        let r_spans = scan_direct_children(&out, b"r")?;
        for r_span in r_spans.into_iter().rev() {
            let r_xml = &out[r_span.start..r_span.end];
            let updated_r = apply_format_to_run(r_xml, fmt)?;
            out.replace_range(r_span.start..r_span.end, &updated_r);
        }
    }

    // 2. 更新 `<w:pPr>` 对齐
    if fmt.align.is_some() {
        let updated_ppr = merge_ppr(first_direct_child(&out, b"pPr").as_deref(), fmt.align);
        let ppr_spans = scan_direct_children(&out, b"pPr")?;
        if let Some(first_ppr) = ppr_spans.first() {
            out.replace_range(first_ppr.start..first_ppr.end, &updated_ppr);
        } else if let Some(gt) = out.find('>') {
            if out.as_bytes().get(gt.saturating_sub(1)) == Some(&b'/') {
                // 自闭合 `<w:p/>` 展开
                let open = format!("{}>", &out[..gt - 1]);
                out = format!("{open}{updated_ppr}</w:p>");
            } else {
                out.insert_str(gt + 1, &updated_ppr);
            }
        }
    }

    Ok(out)
}

fn apply_format_to_run(r_xml: &str, fmt: &TextFormat) -> Result<String, OfficeError> {
    let rpr_spans = scan_direct_children(r_xml, b"rPr")?;
    let merged = if let Some(span) = rpr_spans.first() {
        merge_rpr(Some(&r_xml[span.start..span.end]), Some(fmt))?
    } else {
        merge_rpr(None, Some(fmt))?
    };

    let mut out = r_xml.to_string();
    if let Some(span) = rpr_spans.first() {
        out.replace_range(span.start..span.end, &merged);
    } else if let Some(gt) = out.find('>') {
        if out.as_bytes().get(gt.saturating_sub(1)) != Some(&b'/') {
            out.insert_str(gt + 1, &merged);
        }
    }
    Ok(out)
}

/// 新写的字照哪种格式；不照隐藏。
fn extract_first_rpr(p_xml: &str) -> Option<String> {
    let runs = scan_direct_children(p_xml, b"r").ok()?;
    for r in runs {
        if let Some(rpr) = first_direct_child(&p_xml[r.start..r.end], b"rPr") {
            return Some(strip_child_tags(&rpr, &[b"vanish"]));
        }
    }
    None
}

fn merge_ppr(existing: Option<&str>, align: Option<TextAlign>) -> String {
    let Some(align) = align else {
        return existing.unwrap_or("").to_string();
    };
    let jc_val = match align {
        TextAlign::Left => "left",
        TextAlign::Center => "center",
        TextAlign::Right => "right",
        TextAlign::Justify => "both",
    };
    let jc_tag = format!(r#"<w:jc w:val="{jc_val}"/>"#);
    let Some(existing) = existing else {
        return format!("<w:pPr>{jc_tag}</w:pPr>");
    };
    let mut cleaned = strip_child_tags(existing, &[b"jc"]);
    if let Some(close_pos) = cleaned.rfind("</") {
        cleaned.insert_str(close_pos, &jc_tag);
        cleaned
    } else {
        format!("<w:pPr>{jc_tag}</w:pPr>")
    }
}

fn merge_rpr(existing: Option<&str>, format: Option<&TextFormat>) -> Result<String, OfficeError> {
    let Some(fmt) = format else {
        return Ok(existing.unwrap_or("").to_string());
    };
    if fmt.bold.is_none()
        && fmt.italic.is_none()
        && fmt.font_size_pt.is_none()
        && fmt.color.is_none()
    {
        return Ok(existing.unwrap_or("").to_string());
    }

    let mut to_strip: Vec<&[u8]> = Vec::new();
    let mut additions = String::new();

    if let Some(bold) = fmt.bold {
        to_strip.push(b"b");
        to_strip.push(b"bCs");
        if bold {
            additions.push_str("<w:b/><w:bCs/>");
        } else {
            additions.push_str(r#"<w:b w:val="0"/><w:bCs w:val="0"/>"#);
        }
    }
    if let Some(italic) = fmt.italic {
        to_strip.push(b"i");
        to_strip.push(b"iCs");
        if italic {
            additions.push_str("<w:i/><w:iCs/>");
        } else {
            additions.push_str(r#"<w:i w:val="0"/><w:iCs w:val="0"/>"#);
        }
    }
    if let Some(size_pt) = fmt.font_size_pt {
        check_font_size(size_pt)?;
        to_strip.push(b"sz");
        to_strip.push(b"szCs");
        let half_pt = (size_pt * 2.0).round() as u32;
        additions.push_str(&format!(
            r#"<w:sz w:val="{half_pt}"/><w:szCs w:val="{half_pt}"/>"#
        ));
    }
    if let Some(color) = &fmt.color {
        let hex = normalize_hex_color(color)?;
        to_strip.push(b"color");
        additions.push_str(&format!(r#"<w:color w:val="{hex}"/>"#));
    }

    let Some(existing) = existing else {
        return Ok(format!("<w:rPr>{additions}</w:rPr>"));
    };
    let mut cleaned = strip_child_tags(existing, &to_strip);
    if let Some(close_pos) = cleaned.rfind("</") {
        cleaned.insert_str(close_pos, &additions);
        Ok(cleaned)
    } else {
        Ok(format!("<w:rPr>{additions}</w:rPr>"))
    }
}

fn build_docx_run(text: &str, rpr_xml: &str) -> String {
    format!("<w:r>{rpr_xml}{}</w:r>", run_content(text))
}

/// run 里承载一段文字的元素；换行与制表符各有自己的元素。
fn run_content(text: &str) -> String {
    let piece = |text: &str| format!(r#"<w:t xml:space="preserve">{}</w:t>"#, escape_xml_text(text));
    if text.is_empty() {
        return piece("");
    }
    let mut out = String::new();
    for part in text.split_inclusive(['\n', '\t']) {
        let plain = part.trim_end_matches(['\n', '\t']);
        if !plain.is_empty() {
            out.push_str(&piece(plain));
        }
        match part.as_bytes().last() {
            Some(b'\n') => out.push_str("<w:br/>"),
            Some(b'\t') => out.push_str("<w:tab/>"),
            _ => {}
        }
    }
    out
}

fn build_new_paragraph(
    text: &str,
    heading: Option<u8>,
    format: Option<&TextFormat>,
) -> Result<String, OfficeError> {
    let mut ppr_inner = String::new();
    if let Some(level) = heading {
        let clamped = level.clamp(1, 6);
        ppr_inner.push_str(&format!(r#"<w:pStyle w:val="Heading{clamped}"/>"#));
    }
    if let Some(align) = format.and_then(|f| f.align) {
        let jc_val = match align {
            TextAlign::Left => "left",
            TextAlign::Center => "center",
            TextAlign::Right => "right",
            TextAlign::Justify => "both",
        };
        ppr_inner.push_str(&format!(r#"<w:jc w:val="{jc_val}"/>"#));
    }
    let ppr = if ppr_inner.is_empty() {
        String::new()
    } else {
        format!("<w:pPr>{ppr_inner}</w:pPr>")
    };
    let rpr = merge_rpr(None, format)?;
    let runs = build_docx_run(text, &rpr);
    Ok(format!("<w:p>{ppr}{runs}</w:p>"))
}

fn build_table_row(cells: &[String]) -> String {
    let mut out = String::from("<w:tr>");
    for cell in cells {
        let escaped = escape_xml_text(cell);
        out.push_str(&format!(
            r#"<w:tc><w:p><w:r><w:t xml:space="preserve">{escaped}</w:t></w:r></w:p></w:tc>"#
        ));
    }
    out.push_str("</w:tr>");
    out
}

/// 批量原子编辑 `.docx`；任一操作失败则整体回滚，不写盘。
pub fn edit(path: &Path, ops: &[OfficeEditOp]) -> Result<Vec<String>, OfficeError> {
    let mut warnings = Vec::new();
    if ops.is_empty() {
        return Ok(warnings);
    }
    let mut zip = SafeOoxmlZip::open(path)?;
    let mut xml = zip
        .read_entry_utf8(DOCUMENT_XML)?
        .ok_or_else(|| OfficeError::Corrupted("missing word/document.xml".into()))?;

    for op in ops {
        let before = xml.clone();
        apply_docx_op(&mut xml, op)?;
        if xml != before {
            warnings.extend(touched_markup(&before, op)?);
        }
    }

    let mut overrides = BTreeMap::new();
    overrides.insert(DOCUMENT_XML.to_string(), xml.into_bytes());
    rewrite_zip_atomic(path, &overrides, &BTreeSet::new())?;
    Ok(warnings)
}

/// 改掉或删掉的地方原来带着哪些批注和修订；改动本身不会记成修订。连带删掉的文本框、隐藏文字也说。
fn touched_markup(xml: &str, op: &OfficeEditOp) -> Result<Vec<String>, OfficeError> {
    let (path, is_deleted) = match op {
        OfficeEditOp::SetText { path, .. } => (path, false),
        OfficeEditOp::DeleteNode { path } => (path, true),
        _ => return Ok(Vec::new()),
    };
    let (nodes, ..) = scan_body_nodes(xml)?;
    let span = match parse_docx_path(path)? {
        DocxPath::Paragraph(idx) => find_paragraph_span(&nodes, idx)?,
        DocxPath::Table(idx) => find_table_span(&nodes, idx)?,
        DocxPath::TableCell { table, row, cell } => find_table_cell_span(xml, &nodes, table, row, cell)?,
        DocxPath::TableRow { table, row } => {
            let table = find_table_span(&nodes, table)?;
            let row = scan_direct_children(&xml[table.start..table.end], b"tr")?[row - 1];
            Span { start: table.start + row.start, end: table.start + row.end }
        }
    };

    // 批注的范围可以从前面的段落开始，所以从头数。
    let (mut comments, mut authors): (Vec<String>, Vec<String>) = Default::default();
    let mut reader = Reader::from_str(xml);
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(|e| OfficeError::Corrupted(format!("malformed word/document.xml: {e}")))?;
        if start >= span.end || matches!(event, Event::Eof) {
            break;
        }
        let (Event::Start(e) | Event::Empty(e)) = &event else { continue };
        let id = || get_attr(e, b"w:id").unwrap_or_default();
        match local_name(e.name().as_ref()) {
            b"commentRangeStart" => comments.push(id()),
            b"commentRangeEnd" if start < span.start => comments.retain(|open| *open != id()),
            b"commentReference" if start >= span.start && !comments.contains(&id()) => comments.push(id()),
            b"ins" | b"del" | b"moveFrom" | b"moveTo" if start >= span.start => {
                let author = get_attr(e, b"w:author").unwrap_or_else(|| "unknown".into());
                if !authors.contains(&author) {
                    authors.push(author);
                }
            }
            _ => {}
        }
    }
    let (comments, authors) = (comments.join(", "), authors.join(", "));
    let mut warnings = Vec::new();
    if !comments.is_empty() {
        let effect = if is_deleted { "the text it was about is gone" } else { "check that it still fits the new text" };
        warnings.push(format!("{path} carried comment {comments}: {effect}."));
    }
    if is_deleted && text_edit::has_unseen(&xml[span.start..span.end]) {
        warnings.push(format!("{path} also held a text box or hidden text: it was deleted with it."));
    }
    if !authors.is_empty() {
        let effect = if is_deleted { "they were deleted with it" } else { "this edit went over them and is not itself tracked" };
        warnings.push(format!("{path} had tracked changes by {authors}: {effect}."));
    }
    Ok(warnings)
}

fn apply_docx_op(xml: &mut String, op: &OfficeEditOp) -> Result<(), OfficeError> {
    let (nodes, sect_pr_start, body_close_start) = scan_body_nodes(xml)?;
    match op {
        OfficeEditOp::SetText { path, text, format } => match parse_docx_path(path)? {
            DocxPath::Paragraph(idx) => {
                let span = find_paragraph_span(&nodes, idx)?;
                let replaced =
                    transform_paragraph(&xml[span.start..span.end], Some(text), format.as_ref())?;
                xml.replace_range(span.start..span.end, &replaced);
            }
            DocxPath::TableCell { table, row, cell } => {
                let cell_span = find_table_cell_span(xml, &nodes, table, row, cell)?;
                let cell_xml = &xml[cell_span.start..cell_span.end];
                if !scan_direct_children(cell_xml, b"p")?.is_empty() {
                    let mut cell = set_cell_text(cell_xml, text)?;
                    if format.is_some() {
                        for p in scan_direct_children(&cell, b"p")?.into_iter().rev() {
                            let styled = transform_paragraph(&cell[p.start..p.end], None, format.as_ref())?;
                            cell.replace_range(p.start..p.end, &styled);
                        }
                    }
                    xml.replace_range(cell_span.start..cell_span.end, &cell);
                } else if let Some(close_pos) = cell_xml.rfind("</") {
                    let new_p = build_new_paragraph(text, None, format.as_ref())?;
                    xml.insert_str(cell_span.start + close_pos, &new_p);
                }
            }
            other => {
                return Err(OfficeError::InvalidInput(format!(
                    "set_text does not support target `{other}`"
                )));
            }
        },
        OfficeEditOp::SetFormat { path, format } => match parse_docx_path(path)? {
            DocxPath::Paragraph(idx) => {
                let span = find_paragraph_span(&nodes, idx)?;
                let replaced = transform_paragraph(&xml[span.start..span.end], None, Some(format))?;
                xml.replace_range(span.start..span.end, &replaced);
            }
            DocxPath::TableCell { table, row, cell } => {
                let cell_span = find_table_cell_span(xml, &nodes, table, row, cell)?;
                let cell_xml = &xml[cell_span.start..cell_span.end];
                let p_spans = scan_direct_children(cell_xml, b"p")?;
                for p_span in p_spans.into_iter().rev() {
                    let abs_start = cell_span.start + p_span.start;
                    let abs_end = cell_span.start + p_span.end;
                    let replaced =
                        transform_paragraph(&xml[abs_start..abs_end], None, Some(format))?;
                    xml.replace_range(abs_start..abs_end, &replaced);
                }
            }
            other => {
                return Err(OfficeError::InvalidInput(format!(
                    "set_format does not support target `{other}`"
                )));
            }
        },
        OfficeEditOp::InsertParagraph {
            after_path,
            text,
            heading,
            format,
        } => {
            let new_p = build_new_paragraph(text, *heading, format.as_ref())?;
            let insert_at = if let Some(after) = after_path {
                match parse_docx_path(after)? {
                    DocxPath::Paragraph(idx) => find_paragraph_span(&nodes, idx)?.end,
                    DocxPath::Table(idx) => find_table_span(&nodes, idx)?.end,
                    other => {
                        return Err(OfficeError::InvalidInput(format!(
                            "insert_paragraph `afterPath` must be top-level paragraph or table, got `{other}`"
                        )));
                    }
                }
            } else {
                sect_pr_start.or(body_close_start).ok_or_else(|| {
                    OfficeError::Corrupted("missing </w:body> in word/document.xml".into())
                })?
            };
            xml.insert_str(insert_at, &new_p);
        }
        OfficeEditOp::DeleteNode { path } => match parse_docx_path(path)? {
            DocxPath::Paragraph(idx) => {
                let span = find_paragraph_span(&nodes, idx)?;
                xml.replace_range(span.start..span.end, "");
            }
            DocxPath::Table(idx) => {
                let span = find_table_span(&nodes, idx)?;
                xml.replace_range(span.start..span.end, "");
            }
            DocxPath::TableRow { table, row } => {
                let tbl_span = find_table_span(&nodes, table)?;
                let tbl_xml = &xml[tbl_span.start..tbl_span.end];
                let rows = scan_direct_children(tbl_xml, b"tr")?;
                let r_span = rows.get(row - 1).ok_or_else(|| {
                    OfficeError::NotFound(format!(
                        "table row /body/tbl[{table}]/tr[{row}] not found"
                    ))
                })?;
                let abs_start = tbl_span.start + r_span.start;
                let abs_end = tbl_span.start + r_span.end;
                xml.replace_range(abs_start..abs_end, "");
            }
            other => {
                return Err(OfficeError::InvalidInput(format!(
                    "delete_node does not support `{other}`"
                )));
            }
        },
        OfficeEditOp::InsertTableRow {
            table_path,
            cells,
            after_row,
        } => {
            let DocxPath::Table(table_idx) = parse_docx_path(table_path)? else {
                return Err(OfficeError::InvalidInput(format!(
                    "insert_table_row requires `/body/tbl[n]`, got `{table_path}`"
                )));
            };
            if cells.is_empty() {
                return Err(OfficeError::InvalidInput(
                    "insert_table_row requires at least one cell".into(),
                ));
            }
            let tbl_span = find_table_span(&nodes, table_idx)?;
            let tbl_xml = &xml[tbl_span.start..tbl_span.end];
            let rows = scan_direct_children(tbl_xml, b"tr")?;
            let insert_at = if let Some(after) = after_row {
                if *after == 0 {
                    return Err(OfficeError::InvalidInput("afterRow must be >= 1".into()));
                }
                let r_span = rows.get(*after - 1).ok_or_else(|| {
                    OfficeError::NotFound(format!(
                        "table row /body/tbl[{table_idx}]/tr[{after}] not found"
                    ))
                })?;
                tbl_span.start + r_span.end
            } else if let Some(last) = rows.last() {
                tbl_span.start + last.end
            } else if let Some(close_pos) = tbl_xml.rfind("</") {
                tbl_span.start + close_pos
            } else {
                return Err(OfficeError::Corrupted("malformed <w:tbl>".into()));
            };
            let new_row = build_table_row(cells);
            xml.insert_str(insert_at, &new_row);
        }
        other => {
            return Err(OfficeError::InvalidInput(format!(
                "operation `{other:?}` is not supported for .docx"
            )));
        }
    }
    Ok(())
}

/// 从结构化描述创建标准 `.docx` 文件（可被 Word / WPS / LibreOffice / `docx-preview` 直接打开）。
pub fn create(
    path: &Path,
    title: Option<&str>,
    blocks: &[DocxCreateBlock],
) -> Result<(), OfficeError> {
    let mut body = String::new();
    if let Some(title_text) = title.filter(|t| !t.trim().is_empty()) {
        body.push_str(&build_new_paragraph(title_text, Some(1), None)?);
    }
    for block in blocks {
        match block {
            DocxCreateBlock::Heading { level, text } => {
                body.push_str(&build_new_paragraph(text, Some(*level), None)?);
            }
            DocxCreateBlock::Paragraph { text, format } => {
                body.push_str(&build_new_paragraph(text, None, format.as_ref())?);
            }
            DocxCreateBlock::Table { rows } => {
                body.push_str(
                    r#"<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/><w:left w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/><w:right w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/></w:tblBorders></w:tblPr>"#,
                );
                for row in rows {
                    body.push_str(&build_table_row(row));
                }
                body.push_str("</w:tbl>");
            }
        }
    }
    if body.is_empty() {
        body.push_str("<w:p/>");
    }

    let doc_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>{body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body>
</w:document>"#
    );

    let title_attr = escape_xml_attr(title.unwrap_or("Document"));
    let styles_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/>
        <w:sz w:val="22"/>
        <w:szCs w:val="22"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="160" w:line="259" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
    <w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:before="160" w:after="60"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
  </w:style>
</w:styles>"#;

    let content_types = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>"#;

    let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>"#;

    let doc_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#;

    let core_props = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>{title_attr}</dc:title>
  <dc:creator>Berth</dc:creator>
</cp:coreProperties>"#
    );

    let mut entries = BTreeMap::new();
    entries.insert("[Content_Types].xml".into(), content_types.as_bytes().to_vec());
    entries.insert("_rels/.rels".into(), root_rels.as_bytes().to_vec());
    entries.insert(DOCUMENT_XML.into(), doc_xml.into_bytes());
    entries.insert("word/_rels/document.xml.rels".into(), doc_rels.as_bytes().to_vec());
    entries.insert("word/styles.xml".into(), styles_xml.as_bytes().to_vec());
    entries.insert("docProps/core.xml".into(), core_props.into_bytes());

    write_new_zip_atomic(path, &entries)
}
