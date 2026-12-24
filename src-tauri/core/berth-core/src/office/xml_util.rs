//! `quick-xml` 轻量辅助函数：安全转义、属性读取、关系表解析、UTF-8 字符边界截断。
//!
//! `quick-xml` 默认不解析任何外部实体（XXE-safe），适合不可信文档输入。

use std::collections::HashMap;

use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

use super::OfficeError;

/// XML 片段里某个元素的字节区间。
#[derive(Debug, Clone, Copy)]
pub struct Span {
    pub start: usize,
    pub end: usize,
}

/// 文字类事件的内容。`&amp;` 这类引用在 quick-xml 里是单独的事件，漏掉就会把「R&D」读成「RD」。
pub fn text_of(event: &Event<'_>) -> Option<String> {
    match event {
        Event::Text(e) => e.decode().ok().map(|text| text.into_owned()),
        Event::CData(e) => e.decode().ok().map(|text| text.into_owned()),
        Event::GeneralRef(e) => {
            let name = e.decode().ok()?;
            quick_xml::escape::unescape(&format!("&{name};")).ok().map(|text| text.into_owned())
        }
        _ => None,
    }
}

/// 扫描某个容器元素（如 `<w:tbl>` 或 `<w:tr>` 或 `<w:tc>`）的直接同名子元素字节区间（相对于 `fragment`）。
pub fn scan_direct_children(fragment: &str, child_local_name: &[u8]) -> Result<Vec<Span>, OfficeError> {
    let mut reader = Reader::from_str(fragment);
    let mut buf = Vec::new();
    let mut depth: usize = 0;
    let mut spans = Vec::new();
    let mut active_start: Option<usize> = None;

    loop {
        let ev_start = reader.buffer_position() as usize;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                depth += 1;
                if depth == 2 && local_name(e.name().as_ref()) == child_local_name {
                    active_start = Some(ev_start);
                }
            }
            Ok(Event::Empty(e)) => {
                let ev_end = reader.buffer_position() as usize;
                if depth == 1 && local_name(e.name().as_ref()) == child_local_name {
                    spans.push(Span {
                        start: ev_start,
                        end: ev_end,
                    });
                }
            }
            Ok(Event::End(_)) => {
                let ev_end = reader.buffer_position() as usize;
                if depth == 2 {
                    if let Some(start) = active_start.take() {
                        spans.push(Span { start, end: ev_end });
                    }
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(OfficeError::Corrupted(format!(
                    "malformed fragment: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }
    Ok(spans)
}

/// 第一个同名直接子元素的 XML。
pub fn first_direct_child(elem_xml: &str, child_name: &[u8]) -> Option<String> {
    let span = *scan_direct_children(elem_xml, child_name).ok()?.first()?;
    Some(elem_xml[span.start..span.end].to_string())
}

/// 去掉指定名字的直接子元素。
pub fn strip_child_tags(container_xml: &str, tag_names: &[&[u8]]) -> String {
    let mut out = container_xml.to_string();
    for &name in tag_names {
        if let Ok(spans) = scan_direct_children(&out, name) {
            for span in spans.into_iter().rev() {
                out.replace_range(span.start..span.end, "");
            }
        }
    }
    out
}

/// 把自闭合元素展开成一对标签，其余原样返回。
pub fn expand_empty(elem_xml: &str) -> String {
    match elem_xml.strip_suffix("/>") {
        Some(open) if !open.contains('>') => {
            let name = open[1..].split_whitespace().next().unwrap_or_default();
            format!("{open}></{name}>")
        }
        _ => elem_xml.to_string(),
    }
}

/// 字号（pt）是否合法。
pub fn check_font_size(size_pt: f32) -> Result<f32, OfficeError> {
    if !size_pt.is_finite() || size_pt <= 0.0 || size_pt > 400.0 {
        return Err(OfficeError::InvalidInput(format!("invalid fontSizePt: {size_pt}")));
    }
    Ok(size_pt)
}

/// XML 文本节点转义。
pub fn escape_xml_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// XML 属性值转义。
pub fn escape_xml_attr(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 去掉命名空间前缀取本地元素名（如 `w:p` → `p`）。
pub fn local_name(raw: &[u8]) -> &[u8] {
    match raw.iter().rposition(|&b| b == b':') {
        Some(pos) => &raw[pos + 1..],
        None => raw,
    }
}

/// 从 `BytesStart` 读取指定属性：优先精确匹配完整名（避免 `id` 误匹配 `r:id`），
/// 其次匹配同名带前缀属性，最后按本地名回退。
pub fn get_attr(start: &BytesStart<'_>, name: &[u8]) -> Option<String> {
    let want_local = local_name(name);
    let want_prefixed = name.contains(&b':');
    let mut prefixed_fallback: Option<String> = None;
    let mut local_fallback: Option<String> = None;

    for attr in start.attributes().flatten() {
        let key = attr.key.as_ref();
        if key == name {
            return attr
                .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                .ok()
                .map(|v| v.into_owned());
        }
        if local_name(key) == want_local {
            if want_prefixed && key.contains(&b':') {
                if prefixed_fallback.is_none() {
                    prefixed_fallback = attr
                        .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                        .ok()
                        .map(|v| v.into_owned());
                }
            } else if !want_prefixed && local_fallback.is_none() {
                local_fallback = attr
                    .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                    .ok()
                    .map(|v| v.into_owned());
            }
        }
    }
    prefixed_fallback.or(local_fallback)
}

/// 校验并规范化 6 位十六进制颜色值（如 `#FF0000` 或 `ff0000` → `FF0000`）。
pub fn normalize_hex_color(raw: &str) -> Result<String, OfficeError> {
    let trimmed = raw.trim().trim_start_matches('#');
    if trimmed.len() != 6 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(OfficeError::InvalidInput(format!(
            "color must be 6-digit hex (e.g. #1A2B3C), got `{raw}`"
        )));
    }
    Ok(trimmed.to_ascii_uppercase())
}

/// 按字符边界安全截断文本摘要。
pub fn truncate_excerpt(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// 解析 OOXML `.rels` 关系文件：`rId` → `Target`。
pub fn parse_rels(xml: &str) -> Result<HashMap<String, String>, OfficeError> {
    let mut reader = Reader::from_str(xml);
    let mut map = HashMap::new();
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e))
                if local_name(e.name().as_ref()) == b"Relationship" =>
            {
                if let (Some(id), Some(target)) = (get_attr(&e, b"Id"), get_attr(&e, b"Target")) {
                    map.insert(id, target);
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(OfficeError::Corrupted(format!("malformed rels xml: {e}"))),
            _ => {}
        }
        buf.clear();
    }
    Ok(map)
}

/// 将相对 OOXML 目录的 `Target` 规范化为 ZIP 根路径（如 `ppt/` + `slides/slide1.xml` → `ppt/slides/slide1.xml`）。
pub fn resolve_ooxml_target(base_dir: &str, target: &str) -> String {
    if let Some(stripped) = target.strip_prefix('/') {
        return stripped.to_string();
    }
    let mut parts: Vec<&str> = base_dir
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    for seg in target.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}
