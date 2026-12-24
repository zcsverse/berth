//! PowerPoint (`.pptx`) OOXML 无损读写实现。
//!
//! 仅修改目标幻灯片中目标文本框的 `<p:txBody>`，不改动 `<p:spPr>` 位置/尺寸、背景、
//! 图片、母版与主题；新增/删除幻灯片同步更新 `presentation.xml`、`.rels` 与 `[Content_Types].xml`。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use quick_xml::events::Event;
use quick_xml::Reader;

use super::path::{parse_pptx_path, PptxPath};
use super::text_edit::{self, Piece};
use super::xml_util::{
    check_font_size, escape_xml_text, expand_empty, first_direct_child, get_attr, local_name,
    normalize_hex_color, parse_rels, resolve_ooxml_target, scan_direct_children, strip_child_tags,
    truncate_excerpt, Span,
};
use super::zip_io::{rewrite_zip_atomic, write_new_zip_atomic, SafeOoxmlZip};
use super::{
    InspectItem, InspectOptions, InspectResult, OfficeEditOp, OfficeError, OfficeFormat,
    PptxCreateSlide, ReadItem, ReadResult, TextAlign, TextFormat,
};

const PRESENTATION_XML: &str = "ppt/presentation.xml";
const PRESENTATION_RELS: &str = "ppt/_rels/presentation.xml.rels";
const CONTENT_TYPES_XML: &str = "[Content_Types].xml";

#[derive(Debug, Clone)]
struct SlideEntry {
    /// 1-based 幻灯片序号
    index: usize,
    /// `presentation.xml` 中的 `r:id`
    rel_id: String,
    /// ZIP 内完整路径（如 `ppt/slides/slide1.xml`）
    zip_path: String,
}

#[derive(Debug, Clone)]
struct ShapeInfo {
    /// 1-based 序号（用于无 id 时的回退定位）
    index: usize,
    id: Option<u32>,
    name: Option<String>,
    /// `<p:txBody>` 在 slide XML 中的字节区间（无文本框则 `None`）
    tx_body_span: Option<Span>,
    text: String,
    format: TextFormat,
}

/// 按 `ppt/presentation.xml` 顺序解析全部幻灯片 ZIP 路径。
fn resolve_slides(zip: &mut SafeOoxmlZip) -> Result<Vec<SlideEntry>, OfficeError> {
    let pres_xml = zip
        .read_entry_utf8(PRESENTATION_XML)?
        .ok_or_else(|| OfficeError::Corrupted("missing ppt/presentation.xml".into()))?;
    let rels_xml = zip
        .read_entry_utf8(PRESENTATION_RELS)?
        .unwrap_or_default();
    let rels = if rels_xml.is_empty() {
        Default::default()
    } else {
        parse_rels(&rels_xml)?
    };

    let mut reader = Reader::from_str(&pres_xml);
    let mut buf = Vec::new();
    let mut slides = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e))
                if local_name(e.name().as_ref()) == b"sldId" =>
            {
                if let Some(rel_id) = get_attr(&e, b"r:id") {
                    if let Some(target) = rels.get(&rel_id) {
                        let zip_path = resolve_ooxml_target("ppt", target);
                        slides.push(SlideEntry {
                            index: slides.len() + 1,
                            rel_id,
                            zip_path,
                        });
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(OfficeError::Corrupted(format!(
                    "malformed ppt/presentation.xml: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(slides)
}

/// 扫描单页幻灯片中的所有 `<p:sp>` 形状（提取 id、名称、`<p:txBody>` 区间、文本与基础格式）。
fn scan_shapes(slide_xml: &str) -> Result<Vec<ShapeInfo>, OfficeError> {
    let mut reader = Reader::from_str(slide_xml);
    let mut buf = Vec::new();
    let mut depth: usize = 0;
    let mut sp_depth: Option<usize> = None;
    let mut sp_start: usize = 0;
    let mut shapes = Vec::new();

    loop {
        let ev_start = reader.buffer_position() as usize;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                depth += 1;
                if sp_depth.is_none() && local_name(e.name().as_ref()) == b"sp" {
                    sp_depth = Some(depth);
                    sp_start = ev_start;
                }
            }
            Ok(Event::End(e)) => {
                let ev_end = reader.buffer_position() as usize;
                if sp_depth == Some(depth) && local_name(e.name().as_ref()) == b"sp" {
                    let sp_xml = &slide_xml[sp_start..ev_end];
                    let info = parse_shape(shapes.len() + 1, sp_start, sp_xml)?;
                    shapes.push(info);
                    sp_depth = None;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(OfficeError::Corrupted(format!("malformed slide xml: {e}")));
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(shapes)
}

fn parse_shape(index: usize, base_offset: usize, sp_xml: &str) -> Result<ShapeInfo, OfficeError> {
    let mut reader = Reader::from_str(sp_xml);
    let mut buf = Vec::new();
    let mut id = None;
    let mut name = None;
    let mut tx_body_span: Option<Span> = None;
    let mut tx_start: Option<usize> = None;
    let mut depth: usize = 0;
    let mut tx_depth: Option<usize> = None;

    loop {
        let ev_start = reader.buffer_position() as usize;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                depth += 1;
                let qname = e.name();
                let lname = local_name(qname.as_ref());
                if lname == b"cNvPr" && id.is_none() {
                    id = get_attr(&e, b"id").and_then(|v| v.parse::<u32>().ok());
                    name = get_attr(&e, b"name");
                } else if lname == b"txBody" && tx_depth.is_none() {
                    tx_depth = Some(depth);
                    tx_start = Some(ev_start);
                }
            }
            Ok(Event::Empty(e)) => {
                let qname = e.name();
                let lname = local_name(qname.as_ref());
                if lname == b"cNvPr" && id.is_none() {
                    id = get_attr(&e, b"id").and_then(|v| v.parse::<u32>().ok());
                    name = get_attr(&e, b"name");
                }
            }
            Ok(Event::End(e)) => {
                let ev_end = reader.buffer_position() as usize;
                if tx_depth == Some(depth) && local_name(e.name().as_ref()) == b"txBody" {
                    if let Some(s) = tx_start.take() {
                        tx_body_span = Some(Span {
                            start: base_offset + s,
                            end: base_offset + ev_end,
                        });
                    }
                    tx_depth = None;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(OfficeError::Corrupted(format!("malformed shape xml: {e}"))),
            _ => {}
        }
        buf.clear();
    }

    let (text, format) = if let Some(span) = tx_body_span {
        let rel_start = span.start - base_offset;
        let rel_end = span.end - base_offset;
        parse_tx_body(&sp_xml[rel_start..rel_end])?
    } else {
        (String::new(), TextFormat::default())
    };

    Ok(ShapeInfo {
        index,
        id,
        name,
        tx_body_span,
        text,
        format,
    })
}

fn parse_tx_body(tx_xml: &str) -> Result<(String, TextFormat), OfficeError> {
    let mut reader = Reader::from_str(tx_xml);
    let mut buf = Vec::new();
    let mut fmt = TextFormat::default();
    let mut saw_ppr = false;
    let mut saw_rpr = false;
    let mut in_rpr = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let lname = local_name(qname.as_ref());
                match lname {
                    b"pPr" if !saw_ppr => {
                        saw_ppr = true;
                        parse_a_ppr(&e, &mut fmt);
                    }
                    b"rPr" if !saw_rpr => {
                        in_rpr = true;
                        parse_a_rpr(&e, &mut fmt);
                    }
                    b"srgbClr" if in_rpr => {
                        if let Some(val) = get_attr(&e, b"val") {
                            if val.len() == 6 && val.bytes().all(|b| b.is_ascii_hexdigit()) {
                                fmt.color = Some(format!("#{}", val.to_ascii_uppercase()));
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let qname = e.name();
                let lname = local_name(qname.as_ref());
                match lname {
                    b"pPr" if !saw_ppr => {
                        saw_ppr = true;
                        parse_a_ppr(&e, &mut fmt);
                    }
                    b"rPr" if !saw_rpr => {
                        saw_rpr = true;
                        parse_a_rpr(&e, &mut fmt);
                    }
                    b"srgbClr" if in_rpr => {
                        if let Some(val) = get_attr(&e, b"val") {
                            if val.len() == 6 && val.bytes().all(|b| b.is_ascii_hexdigit()) {
                                fmt.color = Some(format!("#{}", val.to_ascii_uppercase()));
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(e)) if in_rpr && local_name(e.name().as_ref()) == b"rPr" => {
                in_rpr = false;
                saw_rpr = true;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    Ok((paragraph_texts(tx_xml)?.join("\n"), fmt))
}

fn parse_a_ppr(e: &quick_xml::events::BytesStart<'_>, fmt: &mut TextFormat) {
    if let Some(algn) = get_attr(e, b"algn") {
        fmt.align = match algn.as_str() {
            "l" => Some(TextAlign::Left),
            "ctr" => Some(TextAlign::Center),
            "r" => Some(TextAlign::Right),
            "just" | "dist" => Some(TextAlign::Justify),
            _ => fmt.align,
        };
    }
}

fn parse_a_rpr(e: &quick_xml::events::BytesStart<'_>, fmt: &mut TextFormat) {
    if let Some(b) = get_attr(e, b"b") {
        fmt.bold = Some(b == "1" || b.eq_ignore_ascii_case("true"));
    }
    if let Some(i) = get_attr(e, b"i") {
        fmt.italic = Some(i == "1" || i.eq_ignore_ascii_case("true"));
    }
    if let Some(sz) = get_attr(e, b"sz").and_then(|v| v.parse::<f32>().ok()) {
        fmt.font_size_pt = Some(sz / 100.0);
    }
}

fn shape_path(slide_idx: usize, shape: &ShapeInfo) -> String {
    match shape.id {
        Some(id) => PptxPath::ShapeById {
            slide: slide_idx,
            id,
        }
        .to_string(),
        None => PptxPath::ShapeByIndex {
            slide: slide_idx,
            index: shape.index,
        }
        .to_string(),
    }
}

/// 读取 `.pptx` 幻灯片大纲与各文本框 `data-path`。
pub fn inspect(path: &Path, options: &InspectOptions) -> Result<InspectResult, OfficeError> {
    let mut zip = SafeOoxmlZip::open(path)?;
    let slides = resolve_slides(&mut zip)?;
    let mut items = Vec::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;

    for slide in &slides {
        if items.len() >= options.max_items || total_bytes >= options.max_bytes {
            truncated = true;
            break;
        }
        let slide_xml = zip
            .read_entry_utf8(&slide.zip_path)?
            .ok_or_else(|| OfficeError::Corrupted(format!("missing `{}`", slide.zip_path)))?;
        let shapes = scan_shapes(&slide_xml)?;
        let slide_summary = shapes
            .iter()
            .filter(|s| !s.text.trim().is_empty())
            .map(|s| s.text.trim())
            .collect::<Vec<_>>()
            .join(" | ");
        let excerpt = truncate_excerpt(&slide_summary, 160);
        total_bytes += excerpt.len() + 32;
        items.push(InspectItem {
            path: PptxPath::Slide(slide.index).to_string(),
            kind: "slide".to_string(),
            label: Some(format!("Slide {}", slide.index)),
            text: excerpt,
            meta: Some(serde_json::json!({ "shapes": shapes.len() })),
        });

        for shape in shapes {
            if shape.tx_body_span.is_none() {
                continue;
            }
            if items.len() >= options.max_items || total_bytes >= options.max_bytes {
                truncated = true;
                break;
            }
            let sh_excerpt = truncate_excerpt(&shape.text, 160);
            total_bytes += sh_excerpt.len() + 32;
            items.push(InspectItem {
                path: shape_path(slide.index, &shape),
                kind: "shape".to_string(),
                label: shape.name.clone(),
                text: sh_excerpt,
                meta: shape.id.map(|id| serde_json::json!({ "id": id })),
            });
        }
    }

    Ok(InspectResult {
        format: OfficeFormat::Pptx,
        summary: serde_json::json!({ "slides": slides.len() }),
        items,
        truncated,
    })
}

/// 按 `data-path` 读取 `.pptx` 幻灯片或文本框内容与格式（省略 `target_path` 读取第 1 页全部文本框）。
pub fn read(path: &Path, target_path: Option<&str>) -> Result<ReadResult, OfficeError> {
    let mut zip = SafeOoxmlZip::open(path)?;
    let slides = resolve_slides(&mut zip)?;
    if slides.is_empty() {
        return Ok(ReadResult {
            format: OfficeFormat::Pptx,
            items: Vec::new(),
        });
    }

    let parsed = match target_path {
        Some(raw) => parse_pptx_path(raw)?,
        None => PptxPath::Slide(1),
    };

    let slide_idx = match parsed {
        PptxPath::Slide(s)
        | PptxPath::ShapeById { slide: s, .. }
        | PptxPath::ShapeByIndex { slide: s, .. } => s,
    };
    let slide = slides
        .get(slide_idx - 1)
        .ok_or_else(|| OfficeError::NotFound(format!("slide /slide[{slide_idx}] not found")))?;
    let slide_xml = zip
        .read_entry_utf8(&slide.zip_path)?
        .ok_or_else(|| OfficeError::Corrupted(format!("missing `{}`", slide.zip_path)))?;
    let shapes = scan_shapes(&slide_xml)?;

    let items = match parsed {
        PptxPath::Slide(_) => shapes
            .into_iter()
            .filter(|s| s.tx_body_span.is_some())
            .map(|s| ReadItem {
                path: shape_path(slide_idx, &s),
                kind: "shape".to_string(),
                text: s.text,
                style: s.name,
                format: Some(s.format),
            })
            .collect(),
        PptxPath::ShapeById { id, .. } => {
            let shape = shapes
                .into_iter()
                .find(|s| s.id == Some(id))
                .ok_or_else(|| {
                    OfficeError::NotFound(format!(
                        "shape /slide[{slide_idx}]/shape[@id={id}] not found"
                    ))
                })?;
            vec![ReadItem {
                path: PptxPath::ShapeById {
                    slide: slide_idx,
                    id,
                }
                .to_string(),
                kind: "shape".to_string(),
                text: shape.text,
                style: shape.name,
                format: Some(shape.format),
            }]
        }
        PptxPath::ShapeByIndex { index, .. } => {
            let shape = shapes.get(index - 1).cloned().ok_or_else(|| {
                OfficeError::NotFound(format!(
                    "shape /slide[{slide_idx}]/shape[{index}] not found"
                ))
            })?;
            vec![ReadItem {
                path: shape_path(slide_idx, &shape),
                kind: "shape".to_string(),
                text: shape.text,
                style: shape.name,
                format: Some(shape.format),
            }]
        }
    };

    Ok(ReadResult {
        format: OfficeFormat::Pptx,
        items,
    })
}

/// 批量原子编辑 `.pptx`：修改文本框文字/格式、新增/删除幻灯片；任一操作失败则整体回滚不写盘。
pub fn edit(path: &Path, ops: &[OfficeEditOp]) -> Result<usize, OfficeError> {
    if ops.is_empty() {
        return Ok(0);
    }
    let mut zip = SafeOoxmlZip::open(path)?;
    let mut slides = resolve_slides(&mut zip)?;
    let mut pres_xml = zip
        .read_entry_utf8(PRESENTATION_XML)?
        .ok_or_else(|| OfficeError::Corrupted("missing ppt/presentation.xml".into()))?;
    let mut pres_rels = zip
        .read_entry_utf8(PRESENTATION_RELS)?
        .ok_or_else(|| OfficeError::Corrupted("missing ppt/_rels/presentation.xml.rels".into()))?;
    let mut content_types = zip
        .read_entry_utf8(CONTENT_TYPES_XML)?
        .ok_or_else(|| OfficeError::Corrupted("missing [Content_Types].xml".into()))?;

    let mut xml_cache: BTreeMap<String, String> = BTreeMap::new();
    let mut removals: BTreeSet<String> = BTreeSet::new();
    let mut pres_dirty = false;

    for op in ops {
        match op {
            OfficeEditOp::SetText { path, text, format } => {
                let parsed = parse_pptx_path(path)?;
                apply_shape_edit(
                    &mut zip,
                    &slides,
                    &mut xml_cache,
                    parsed,
                    Some(text.as_str()),
                    format.as_ref(),
                )?;
            }
            OfficeEditOp::SetFormat { path, format } => {
                let parsed = parse_pptx_path(path)?;
                apply_shape_edit(&mut zip, &slides, &mut xml_cache, parsed, None, Some(format))?;
            }
            OfficeEditOp::AddSlide {
                title,
                body,
                after_slide,
            } => {
                add_slide_in_memory(
                    &zip,
                    &mut slides,
                    &mut pres_xml,
                    &mut pres_rels,
                    &mut content_types,
                    &mut xml_cache,
                    title.as_deref(),
                    body.as_deref(),
                    *after_slide,
                )?;
                pres_dirty = true;
            }
            OfficeEditOp::DeleteSlide { slide } => {
                delete_slide_in_memory(
                    &mut slides,
                    &mut pres_xml,
                    &mut pres_rels,
                    &mut content_types,
                    &mut xml_cache,
                    &mut removals,
                    *slide,
                )?;
                pres_dirty = true;
            }
            other => {
                return Err(OfficeError::InvalidInput(format!(
                    "operation `{other:?}` is not supported for .pptx"
                )));
            }
        }
    }

    let mut overrides: BTreeMap<String, Vec<u8>> = xml_cache
        .into_iter()
        .map(|(k, v)| (k, v.into_bytes()))
        .collect();
    if pres_dirty {
        overrides.insert(PRESENTATION_XML.to_string(), pres_xml.into_bytes());
        overrides.insert(PRESENTATION_RELS.to_string(), pres_rels.into_bytes());
        overrides.insert(CONTENT_TYPES_XML.to_string(), content_types.into_bytes());
    }

    rewrite_zip_atomic(path, &overrides, &removals)?;
    Ok(ops.len())
}

fn load_slide_xml<'a>(
    zip: &mut SafeOoxmlZip,
    cache: &'a mut BTreeMap<String, String>,
    zip_path: &str,
) -> Result<&'a mut String, OfficeError> {
    if !cache.contains_key(zip_path) {
        let content = zip
            .read_entry_utf8(zip_path)?
            .ok_or_else(|| OfficeError::Corrupted(format!("missing `{zip_path}`")))?;
        cache.insert(zip_path.to_string(), content);
    }
    Ok(cache.get_mut(zip_path).expect("inserted"))
}

fn apply_shape_edit(
    zip: &mut SafeOoxmlZip,
    slides: &[SlideEntry],
    xml_cache: &mut BTreeMap<String, String>,
    parsed: PptxPath,
    new_text: Option<&str>,
    format: Option<&TextFormat>,
) -> Result<(), OfficeError> {
    let slide_idx = match &parsed {
        PptxPath::ShapeById { slide, .. } | PptxPath::ShapeByIndex { slide, .. } => *slide,
        PptxPath::Slide(s) => {
            return Err(OfficeError::InvalidInput(format!(
                "target `/slide[{s}]` must specify a shape (e.g. `/slide[{s}]/shape[@id=2]`)"
            )));
        }
    };
    let slide = slides
        .get(slide_idx - 1)
        .ok_or_else(|| OfficeError::NotFound(format!("slide /slide[{slide_idx}] not found")))?;
    let slide_xml = load_slide_xml(zip, xml_cache, &slide.zip_path)?;
    let shapes = scan_shapes(slide_xml)?;
    let shape = match parsed {
        PptxPath::ShapeById { id, .. } => shapes
            .into_iter()
            .find(|s| s.id == Some(id))
            .ok_or_else(|| {
                OfficeError::NotFound(format!(
                    "shape /slide[{slide_idx}]/shape[@id={id}] not found"
                ))
            })?,
        PptxPath::ShapeByIndex { index, .. } => {
            shapes.get(index - 1).cloned().ok_or_else(|| {
                OfficeError::NotFound(format!(
                    "shape /slide[{slide_idx}]/shape[{index}] not found"
                ))
            })?
        }
        PptxPath::Slide(_) => unreachable!(),
    };
    let tx_span = shape.tx_body_span.ok_or_else(|| {
        OfficeError::InvalidInput("target shape has no text body (<p:txBody>)".into())
    })?;

    let mut new_tx = slide_xml[tx_span.start..tx_span.end].to_string();
    if let Some(text) = new_text {
        new_tx = set_box_text(&new_tx, text)?;
    }
    if let Some(format) = format {
        for span in scan_direct_children(&new_tx, b"p")?.into_iter().rev() {
            let styled = format_paragraph(&new_tx[span.start..span.end], format)?;
            new_tx.replace_range(span.start..span.end, &styled);
        }
    }
    slide_xml.replace_range(tx_span.start..tx_span.end, &new_tx);
    Ok(())
}

/// 段落里算作一个字符的元素。
const BREAKS: &[(&[u8], char)] = &[(b"br", '\n')];
const DEFAULT_RPR: &str = r#"<a:rPr lang="zh-CN"/>"#;

fn paragraph_texts(tx_xml: &str) -> Result<Vec<String>, OfficeError> {
    let spans = scan_direct_children(tx_xml, b"p")?;
    let text = |span: &Span| {
        text_edit::segments(&tx_xml[span.start..span.end], BREAKS).map(|segs| text_edit::joined(&segs))
    };
    spans.iter().map(text).collect()
}

/// 改文本框文字：一行对应一段，各段的级别、项目符号与没变的字原样留着。
fn set_box_text(tx_xml: &str, text: &str) -> Result<String, OfficeError> {
    let spans = scan_direct_children(tx_xml, b"p")?;
    let mut out = tx_xml.to_string();
    if spans.is_empty() {
        let lines: String =
            text.split('\n').map(|line| format!("<a:p>{}</a:p>", build_runs(DEFAULT_RPR, line))).collect();
        let close = out.rfind("</").unwrap_or(out.len());
        out.insert_str(close, &lines);
        return Ok(out);
    }
    let plan = text_edit::plan_paragraphs(&paragraph_texts(tx_xml)?, text);
    for (span, pieces) in spans.iter().zip(plan).rev() {
        let p_xml = &tx_xml[span.start..span.end];
        let mut replaced = String::new();
        for piece in pieces {
            match piece {
                Piece::Edit(text) => replaced.push_str(&set_paragraph_text(p_xml, &text)?),
                Piece::Clone(text) => replaced.push_str(&format!(
                    "<a:p>{}{}</a:p>",
                    first_direct_child(p_xml, b"pPr").unwrap_or_default(),
                    build_runs(&paragraph_rpr(p_xml), &text)
                )),
            }
        }
        out.replace_range(span.start..span.end, &replaced);
    }
    Ok(out)
}

fn set_paragraph_text(p_xml: &str, text: &str) -> Result<String, OfficeError> {
    let segs = text_edit::segments(p_xml, BREAKS)?;
    if segs.is_empty() {
        if text.is_empty() {
            return Ok(p_xml.to_string());
        }
        let mut out = expand_empty(p_xml);
        let at = scan_direct_children(&out, b"endParaRPr")?
            .first()
            .map(|span| span.start)
            .or_else(|| out.rfind("</"))
            .unwrap_or(out.len());
        out.insert_str(at, &build_runs(&paragraph_rpr(p_xml), text));
        return Ok(out);
    }
    text_edit::replace_text(p_xml, &segs, text, &|seg, text| {
        if !seg.is_text {
            // 换行不在 run 里，旁边加字要自带 run
            let rpr = first_direct_child(&p_xml[seg.span.start..seg.span.end], b"rPr");
            return Ok(build_runs(&rpr.unwrap_or_default(), text));
        }
        if seg.is_field && text.contains('\n') {
            return Err(OfficeError::InvalidInput(
                "cannot put a line break inside an auto-updating field".into(),
            ));
        }
        let rpr = seg.run.and_then(|run| first_direct_child(&p_xml[run.start..run.end], b"rPr"));
        let rpr = rpr.unwrap_or_default();
        let next_line = format!("</a:t></a:r><a:br>{rpr}</a:br><a:r>{rpr}<a:t>");
        Ok(format!("<a:t>{}</a:t>", escape_xml_text(text).replace('\n', &next_line)))
    })
}

/// 新字用的格式：段内第一个 run 的，空段落用它留的段尾格式。
fn paragraph_rpr(p_xml: &str) -> String {
    first_direct_child(p_xml, b"r")
        .and_then(|run| first_direct_child(&run, b"rPr"))
        .or_else(|| first_direct_child(p_xml, b"endParaRPr").map(|end| end.replace("a:endParaRPr", "a:rPr")))
        .unwrap_or_else(|| DEFAULT_RPR.to_string())
}

fn build_runs(rpr: &str, text: &str) -> String {
    let runs: Vec<String> = text
        .split('\n')
        .map(|line| format!("<a:r>{rpr}<a:t>{}</a:t></a:r>", escape_xml_text(line)))
        .collect();
    runs.join(&format!("<a:br>{rpr}</a:br>"))
}

/// 只改点到的格式项，段内其余格式（字体、超链接、级别、项目符号）不动。
fn format_paragraph(p_xml: &str, fmt: &TextFormat) -> Result<String, OfficeError> {
    let mut out = p_xml.to_string();
    let mut runs = Vec::new();
    for name in [b"r".as_slice(), b"fld", b"br"] {
        runs.extend(scan_direct_children(p_xml, name)?);
    }
    runs.sort_by_key(|span| std::cmp::Reverse(span.start));
    for span in runs {
        let run = expand_empty(&p_xml[span.start..span.end]);
        let styled = patch_child(&run, "rPr", |rpr| format_rpr(rpr, fmt))?;
        out.replace_range(span.start..span.end, &styled);
    }
    if let Some(align) = fmt.align {
        let algn = match align {
            TextAlign::Left => "l",
            TextAlign::Center => "ctr",
            TextAlign::Right => "r",
            TextAlign::Justify => "just",
        };
        out = patch_child(&expand_empty(&out), "pPr", |ppr| Ok(set_attrs(ppr, &[("algn", algn.into())])))?;
    }
    Ok(out)
}

/// 改属性子元素；没有就在最前面补一个。
fn patch_child(
    elem_xml: &str,
    name: &str,
    patch: impl Fn(&str) -> Result<String, OfficeError>,
) -> Result<String, OfficeError> {
    let mut out = elem_xml.to_string();
    if let Some(span) = scan_direct_children(elem_xml, name.as_bytes())?.first() {
        out.replace_range(span.start..span.end, &patch(&elem_xml[span.start..span.end])?);
    } else if let Some(open_end) = elem_xml.find('>') {
        out.insert_str(open_end + 1, &patch(&format!("<a:{name}/>"))?);
    }
    Ok(out)
}

fn format_rpr(rpr: &str, fmt: &TextFormat) -> Result<String, OfficeError> {
    let flag = |on: bool| if on { "1" } else { "0" }.to_string();
    let mut attrs = Vec::new();
    if let Some(size) = fmt.font_size_pt {
        attrs.push(("sz", format!("{}", (check_font_size(size)? * 100.0).round() as u32)));
    }
    if let Some(bold) = fmt.bold {
        attrs.push(("b", flag(bold)));
    }
    if let Some(italic) = fmt.italic {
        attrs.push(("i", flag(italic)));
    }
    let mut out = set_attrs(rpr, &attrs);
    if let Some(color) = &fmt.color {
        let hex = normalize_hex_color(color)?;
        out = strip_child_tags(
            &expand_empty(&out),
            &[b"noFill", b"solidFill", b"gradFill", b"blipFill", b"pattFill", b"grpFill"],
        );
        // 填充必须排在轮廓 `<a:ln>` 之后、其余子元素之前
        let at = match scan_direct_children(&out, b"ln")?.first() {
            Some(ln) => ln.end,
            None => out.find('>').map_or(out.len(), |end| end + 1),
        };
        out.insert_str(at, &format!(r#"<a:solidFill><a:srgbClr val="{hex}"/></a:solidFill>"#));
    }
    Ok(out)
}

/// 设置元素开始标签上的属性，其余属性原样保留。
fn set_attrs(elem_xml: &str, attrs: &[(&str, String)]) -> String {
    let mut reader = Reader::from_str(elem_xml);
    let (tag, close) = match reader.read_event() {
        Ok(Event::Start(tag)) => (tag, ">"),
        Ok(Event::Empty(tag)) => (tag, "/>"),
        _ => return elem_xml.to_string(),
    };
    let mut open = format!("<{}", String::from_utf8_lossy(tag.name().as_ref()));
    for attr in tag.attributes().flatten() {
        let key = String::from_utf8_lossy(attr.key.as_ref()).into_owned();
        if !attrs.iter().any(|(name, _)| *name == key) {
            open.push_str(&format!(" {key}=\"{}\"", String::from_utf8_lossy(&attr.value).replace('"', "&quot;")));
        }
    }
    for (name, value) in attrs {
        open.push_str(&format!(" {name}=\"{value}\""));
    }
    format!("{open}{close}{}", &elem_xml[reader.buffer_position() as usize..])
}

fn next_numeric_id(haystack: &str, prefix: &str, min_start: u32) -> u32 {
    let mut max_id = min_start.saturating_sub(1);
    let mut rest = haystack;
    while let Some(pos) = rest.find(prefix) {
        rest = &rest[pos + prefix.len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u32>() {
            max_id = max_id.max(n);
        }
    }
    max_id + 1
}

#[allow(clippy::too_many_arguments)]
fn add_slide_in_memory(
    zip: &SafeOoxmlZip,
    slides: &mut Vec<SlideEntry>,
    pres_xml: &mut String,
    pres_rels: &mut String,
    content_types: &mut String,
    xml_cache: &mut BTreeMap<String, String>,
    title: Option<&str>,
    body: Option<&str>,
    after_slide: Option<usize>,
) -> Result<(), OfficeError> {
    let insert_pos = match after_slide {
        None => slides.len(),
        Some(0) => 0,
        Some(n) if n <= slides.len() => n,
        Some(n) => {
            return Err(OfficeError::NotFound(format!(
                "afterSlide {n} out of range (total {} slides)",
                slides.len()
            )));
        }
    };

    // 分配新的 slide 文件号、rId 和 sldId（必须 >= 256）
    let mut existing_nums: BTreeSet<u32> = BTreeSet::new();
    for name in zip.entry_names().into_iter().chain(xml_cache.keys().cloned()) {
        if let Some(rest) = name
            .strip_prefix("ppt/slides/slide")
            .and_then(|s| s.strip_suffix(".xml"))
        {
            if let Ok(n) = rest.parse::<u32>() {
                existing_nums.insert(n);
            }
        }
    }
    let next_num = existing_nums.iter().copied().max().unwrap_or(0) + 1;
    let next_rid_num = next_numeric_id(pres_rels, "Id=\"rId", 1);
    let next_sld_id = next_numeric_id(pres_xml, "sldId id=\"", 256);

    let new_rid = format!("rId{next_rid_num}");
    let new_slide_zip = format!("ppt/slides/slide{next_num}.xml");
    let new_slide_rels_zip = format!("ppt/slides/_rels/slide{next_num}.xml.rels");

    let body_lines: Vec<String> = body
        .map(|b| b.lines().map(str::to_string).collect())
        .unwrap_or_default();
    let slide_xml = build_standard_slide_xml(title, &body_lines);
    let slide_rels_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>"#
        .to_string();

    xml_cache.insert(new_slide_zip.clone(), slide_xml);
    xml_cache.insert(new_slide_rels_zip, slide_rels_xml);

    // 更新 `ppt/_rels/presentation.xml.rels`
    let rel_tag = format!(
        r#"<Relationship Id="{new_rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{next_num}.xml"/>"#
    );
    if let Some(close) = pres_rels.rfind("</Relationships>") {
        pres_rels.insert_str(close, &rel_tag);
    } else {
        return Err(OfficeError::Corrupted(
            "malformed ppt/_rels/presentation.xml.rels".into(),
        ));
    }

    // 更新 `[Content_Types].xml`
    let ct_tag = format!(
        r#"<Override PartName="/ppt/slides/slide{next_num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>"#
    );
    if let Some(close) = content_types.rfind("</Types>") {
        content_types.insert_str(close, &ct_tag);
    }

    // 更新 `ppt/presentation.xml` 中的 `<p:sldIdLst>`
    let sld_tag = format!(r#"<p:sldId id="{next_sld_id}" r:id="{new_rid}"/>"#);
    if insert_pos < slides.len() {
        let anchor_rid = &slides[insert_pos].rel_id;
        let marker = format!(r#"r:id="{anchor_rid}""#);
        if let Some(m_pos) = pres_xml.find(&marker) {
            if let Some(lt_pos) = pres_xml[..m_pos].rfind('<') {
                pres_xml.insert_str(lt_pos, &sld_tag);
            }
        }
    } else if let Some(close) = pres_xml.rfind("</p:sldIdLst>") {
        pres_xml.insert_str(close, &sld_tag);
    } else if let Some(close) = pres_xml.rfind("</p:presentation>") {
        pres_xml.insert_str(close, &format!("<p:sldIdLst>{sld_tag}</p:sldIdLst>"));
    }

    slides.insert(
        insert_pos,
        SlideEntry {
            index: insert_pos + 1,
            rel_id: new_rid,
            zip_path: new_slide_zip,
        },
    );
    for (i, s) in slides.iter_mut().enumerate() {
        s.index = i + 1;
    }
    Ok(())
}

fn delete_slide_in_memory(
    slides: &mut Vec<SlideEntry>,
    pres_xml: &mut String,
    pres_rels: &mut String,
    content_types: &mut String,
    xml_cache: &mut BTreeMap<String, String>,
    removals: &mut BTreeSet<String>,
    slide_idx: usize,
) -> Result<(), OfficeError> {
    if slide_idx == 0 || slide_idx > slides.len() {
        return Err(OfficeError::NotFound(format!(
            "slide /slide[{slide_idx}] not found"
        )));
    }
    let removed = slides.remove(slide_idx - 1);
    for (i, s) in slides.iter_mut().enumerate() {
        s.index = i + 1;
    }

    remove_tag_containing(pres_xml, &format!(r#"r:id="{}""#, removed.rel_id));
    remove_tag_containing(pres_rels, &format!(r#"Id="{}""#, removed.rel_id));
    remove_tag_containing(content_types, &format!(r#"PartName="/{}""#, removed.zip_path));

    xml_cache.remove(&removed.zip_path);
    removals.insert(removed.zip_path.clone());
    if let Some(file_name) = removed.zip_path.strip_prefix("ppt/slides/") {
        let rels_path = format!("ppt/slides/_rels/{file_name}.rels");
        xml_cache.remove(&rels_path);
        removals.insert(rels_path);
    }
    Ok(())
}

fn remove_tag_containing(xml: &mut String, needle: &str) {
    if let Some(pos) = xml.find(needle) {
        if let Some(start) = xml[..pos].rfind('<') {
            if let Some(rel_end) = xml[pos..].find('>') {
                let end = pos + rel_end + 1;
                xml.replace_range(start..end, "");
            }
        }
    }
}

fn build_standard_slide_xml(title: Option<&str>, body_lines: &[String]) -> String {
    let title_text = escape_xml_text(title.unwrap_or(""));
    let body_paragraphs: String = if body_lines.is_empty() {
        "<a:p><a:endParaRPr lang=\"zh-CN\"/></a:p>".to_string()
    } else {
        body_lines
            .iter()
            .map(|line| {
                let escaped = escape_xml_text(line);
                format!(
                    r#"<a:p><a:r><a:rPr lang="zh-CN" sz="2000"/><a:t>{escaped}</a:t></a:r></a:p>"#
                )
            })
            .collect()
    };

    format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="10820400" cy="1143000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="3200" b="1"/><a:t>{title_text}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="1828800"/><a:ext cx="10820400" cy="4343400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>{body_paragraphs}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>"#
    )
}

/// 从结构化描述创建标准 16:9 `.pptx` 文件（可被 PowerPoint / WPS / LibreOffice / `pptx-preview` 打开）。
pub fn create(path: &Path, slides: &[PptxCreateSlide]) -> Result<(), OfficeError> {
    let default_slide = vec![PptxCreateSlide {
        title: Some("Slide 1".to_string()),
        body: Vec::new(),
    }];
    let slides = if slides.is_empty() {
        &default_slide
    } else {
        slides
    };

    let mut entries = BTreeMap::new();
    let mut slide_overrides = String::new();
    let mut pres_rel_items = String::from(
        r#"  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
"#,
    );
    let mut sld_id_items = String::new();

    for (idx, slide) in slides.iter().enumerate() {
        let num = idx + 1;
        let rid = format!("rId{}", num + 1);
        let sld_id = 256 + idx as u32;
        slide_overrides.push_str(&format!(
            r#"  <Override PartName="/ppt/slides/slide{num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
"#
        ));
        pres_rel_items.push_str(&format!(
            r#"  <Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{num}.xml"/>
"#
        ));
        sld_id_items.push_str(&format!(r#"    <p:sldId id="{sld_id}" r:id="{rid}"/>"#));

        entries.insert(
            format!("ppt/slides/slide{num}.xml"),
            build_standard_slide_xml(slide.title.as_deref(), &slide.body).into_bytes(),
        );
        entries.insert(
            format!("ppt/slides/_rels/slide{num}.xml.rels"),
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>"#
                .as_bytes()
                .to_vec(),
        );
    }

    let content_types = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
{slide_overrides}</Types>"#
    );

    let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#;

    let presentation_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>{sld_id_items}</p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>"#
    );

    let presentation_rels = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
{pres_rel_items}</Relationships>"#
    );

    let slide_master = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>"#;

    let slide_master_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>"#;

    let slide_layout = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="obj">
  <p:cSld name="Title and Content">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>"#;

    let slide_layout_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>"#;

    let theme = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Berth Theme">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:srgbClr val="1F2328"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
      <a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="EA580C"/></a:accent2>
      <a:accent3><a:srgbClr val="64748B"/></a:accent3><a:accent4><a:srgbClr val="CA8A04"/></a:accent4>
      <a:accent5><a:srgbClr val="0284C7"/></a:accent5><a:accent6><a:srgbClr val="16A34A"/></a:accent6>
      <a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>"#;

    entries.insert(CONTENT_TYPES_XML.into(), content_types.into_bytes());
    entries.insert("_rels/.rels".into(), root_rels.as_bytes().to_vec());
    entries.insert(PRESENTATION_XML.into(), presentation_xml.into_bytes());
    entries.insert(PRESENTATION_RELS.into(), presentation_rels.into_bytes());
    entries.insert("ppt/slideMasters/slideMaster1.xml".into(), slide_master.as_bytes().to_vec());
    entries.insert("ppt/slideMasters/_rels/slideMaster1.xml.rels".into(), slide_master_rels.as_bytes().to_vec());
    entries.insert("ppt/slideLayouts/slideLayout1.xml".into(), slide_layout.as_bytes().to_vec());
    entries.insert("ppt/slideLayouts/_rels/slideLayout1.xml.rels".into(), slide_layout_rels.as_bytes().to_vec());
    entries.insert("ppt/theme/theme1.xml".into(), theme.as_bytes().to_vec());

    write_new_zip_atomic(path, &entries)
}
