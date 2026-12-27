//! Excel (`.xlsx`) OOXML 无损读写实现。
//!
//! - 读取时完整解析 `xl/workbook.xml`、`xl/_rels/workbook.xml.rels` 与 `xl/sharedStrings.xml`；
//! - 写回时仅修改目标工作表的 `<sheetData>` 中指定单元格（数字写入数值 `<v>`，文本写入 `t="inlineStr"`，
//!   避免破坏原工作簿的共享字符串表、公式缓存、样式与图表），并在 `xl/workbook.xml` 标上打开时重算，其余条目字节级原样拷贝。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use serde_json::Value;

use super::path::{col_index_to_letters, parse_a1_ref, parse_xlsx_path, XlsxPath};
use super::xml_util::{
    escape_xml_attr, escape_xml_text, get_attr, local_name, parse_rels, resolve_ooxml_target,
    text_of, truncate_excerpt,
};
use super::zip_io::{rewrite_zip_atomic, write_new_zip_atomic, SafeOoxmlZip};
use super::{
    InspectItem, InspectOptions, InspectResult, OfficeEditOp, OfficeError, OfficeFormat, ReadItem,
    ReadResult, XlsxCreateSheet,
};

const WORKBOOK_XML: &str = "xl/workbook.xml";
const WORKBOOK_RELS: &str = "xl/_rels/workbook.xml.rels";
const SHARED_STRINGS_XML: &str = "xl/sharedStrings.xml";

#[derive(Debug, Clone)]
struct SheetEntry {
    name: String,
    zip_path: String,
}

#[derive(Debug, Clone)]
struct CellEntry {
    cell_ref: String,
    row: u32,
    col: u32,
    value: String,
}

fn resolve_sheets(zip: &mut SafeOoxmlZip) -> Result<Vec<SheetEntry>, OfficeError> {
    let wb_xml = zip
        .read_entry_utf8(WORKBOOK_XML)?
        .ok_or_else(|| OfficeError::Corrupted("missing xl/workbook.xml".into()))?;
    let rels_xml = zip.read_entry_utf8(WORKBOOK_RELS)?.unwrap_or_default();
    let rels = if rels_xml.is_empty() {
        Default::default()
    } else {
        parse_rels(&rels_xml)?
    };

    let mut reader = Reader::from_str(&wb_xml);
    let mut buf = Vec::new();
    let mut sheets = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e))
                if local_name(e.name().as_ref()) == b"sheet" =>
            {
                if let (Some(name), Some(rid)) = (get_attr(&e, b"name"), get_attr(&e, b"r:id")) {
                    if let Some(target) = rels.get(&rid) {
                        sheets.push(SheetEntry {
                            name,
                            zip_path: resolve_ooxml_target("xl", target),
                        });
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(OfficeError::Corrupted(format!(
                    "malformed xl/workbook.xml: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }
    Ok(sheets)
}

fn read_shared_strings(zip: &mut SafeOoxmlZip) -> Result<Vec<String>, OfficeError> {
    let Some(xml) = zip.read_entry_utf8(SHARED_STRINGS_XML)? else {
        return Ok(Vec::new());
    };
    let mut reader = Reader::from_str(&xml);
    let mut buf = Vec::new();
    let mut strings = Vec::new();
    let mut current: Option<String> = None;
    let mut in_t = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => match local_name(e.name().as_ref()) {
                b"si" => current = Some(String::new()),
                b"t" if current.is_some() => in_t = true,
                _ => {}
            },
            Ok(event @ (Event::Text(_) | Event::CData(_) | Event::GeneralRef(_))) if in_t => {
                if let (Some(s), Some(text)) = (current.as_mut(), text_of(&event)) {
                    s.push_str(&text);
                }
            }
            Ok(Event::End(e)) => match local_name(e.name().as_ref()) {
                b"t" => in_t = false,
                b"si" => {
                    if let Some(s) = current.take() {
                        strings.push(s);
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(OfficeError::Corrupted(format!(
                    "malformed xl/sharedStrings.xml: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }
    Ok(strings)
}

fn parse_sheet_cells(sheet_xml: &str, shared: &[String]) -> Result<Vec<CellEntry>, OfficeError> {
    let mut reader = Reader::from_str(sheet_xml);
    let mut buf = Vec::new();
    let mut cells = Vec::new();

    let mut cur_ref: Option<(String, u32, u32)> = None;
    let mut cur_type: Option<String> = None;
    let mut cur_val = String::new();
    let mut in_v = false;
    let mut in_t = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => match local_name(e.name().as_ref()) {
                b"c" => {
                    if let Some(r) = get_attr(&e, b"r") {
                        if let Ok((row, col, canon)) = parse_a1_ref(&r) {
                            cur_ref = Some((canon, row, col));
                            cur_type = get_attr(&e, b"t");
                            cur_val.clear();
                        }
                    }
                }
                b"v" if cur_ref.is_some() => in_v = true,
                b"t" if cur_ref.is_some() => in_t = true,
                _ => {}
            },
            Ok(event @ (Event::Text(_) | Event::CData(_) | Event::GeneralRef(_))) if in_v || in_t => {
                cur_val.push_str(&text_of(&event).unwrap_or_default());
            }
            Ok(Event::End(e)) => match local_name(e.name().as_ref()) {
                b"v" => in_v = false,
                b"t" => in_t = false,
                b"c" => {
                    if let Some((cell_ref, row, col)) = cur_ref.take() {
                        let resolved = match cur_type.as_deref() {
                            Some("s") => cur_val
                                .trim()
                                .parse::<usize>()
                                .ok()
                                .and_then(|idx| shared.get(idx))
                                .cloned()
                                .unwrap_or_else(|| cur_val.clone()),
                            Some("b") => {
                                if cur_val.trim() == "1" {
                                    "TRUE".to_string()
                                } else {
                                    "FALSE".to_string()
                                }
                            }
                            _ => cur_val.clone(),
                        };
                        cells.push(CellEntry {
                            cell_ref,
                            row,
                            col,
                            value: resolved,
                        });
                    }
                    cur_type = None;
                    cur_val.clear();
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(OfficeError::Corrupted(format!("malformed sheet xml: {e}"))),
            _ => {}
        }
        buf.clear();
    }
    Ok(cells)
}

/// 读取 `.xlsx` 工作簿大纲（全部 Sheet 名称、行列统计与首行预览）。
pub fn inspect(path: &Path, options: &InspectOptions) -> Result<InspectResult, OfficeError> {
    let mut zip = SafeOoxmlZip::open(path)?;
    let sheets = resolve_sheets(&mut zip)?;
    let shared = read_shared_strings(&mut zip)?;
    let mut items = Vec::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;

    for sheet in &sheets {
        if items.len() >= options.max_items || total_bytes >= options.max_bytes {
            truncated = true;
            break;
        }
        let sheet_xml = zip
            .read_entry_utf8(&sheet.zip_path)?
            .ok_or_else(|| OfficeError::Corrupted(format!("missing `{}`", sheet.zip_path)))?;
        let cells = parse_sheet_cells(&sheet_xml, &shared)?;
        let max_row = cells.iter().map(|c| c.row).max().unwrap_or(0);
        let max_col = cells.iter().map(|c| c.col).max().unwrap_or(0);
        let header_preview = cells
            .iter()
            .filter(|c| c.row == 1)
            .take(8)
            .map(|c| c.value.as_str())
            .collect::<Vec<_>>()
            .join(" | ");
        let excerpt = truncate_excerpt(&header_preview, 160);
        total_bytes += excerpt.len() + 32;

        items.push(InspectItem {
            path: XlsxPath::Sheet(sheet.name.clone()).to_string(),
            kind: "sheet".to_string(),
            label: Some(sheet.name.clone()),
            text: excerpt,
            meta: Some(serde_json::json!({
                "rows": max_row,
                "cols": max_col,
                "nonEmptyCells": cells.len(),
            })),
        });
    }

    Ok(InspectResult {
        format: OfficeFormat::Xlsx,
        summary: serde_json::json!({ "sheets": sheets.len() }),
        items,
        truncated,
    })
}

/// 读取 `.xlsx` 指定工作表（前 200 个非空单元格）或指定单元格（`/sheet[name]/cell[A1]`）。
pub fn read(path: &Path, target_path: Option<&str>) -> Result<ReadResult, OfficeError> {
    let mut zip = SafeOoxmlZip::open(path)?;
    let sheets = resolve_sheets(&mut zip)?;
    if sheets.is_empty() {
        return Ok(ReadResult {
            format: OfficeFormat::Xlsx,
            items: Vec::new(),
        });
    }
    let shared = read_shared_strings(&mut zip)?;

    let parsed = match target_path {
        Some(raw) => parse_xlsx_path(raw)?,
        None => XlsxPath::Sheet(sheets[0].name.clone()),
    };

    let sheet_name = match &parsed {
        XlsxPath::Sheet(n) | XlsxPath::Cell { sheet: n, .. } => n.as_str(),
    };
    let sheet = sheets
        .iter()
        .find(|s| s.name == sheet_name)
        .ok_or_else(|| OfficeError::NotFound(format!("sheet `/sheet[{sheet_name}]` not found")))?;
    let sheet_xml = zip
        .read_entry_utf8(&sheet.zip_path)?
        .ok_or_else(|| OfficeError::Corrupted(format!("missing `{}`", sheet.zip_path)))?;
    let cells = parse_sheet_cells(&sheet_xml, &shared)?;

    let items = match parsed {
        XlsxPath::Sheet(_) => cells
            .into_iter()
            .take(200)
            .map(|c| ReadItem {
                path: XlsxPath::Cell {
                    sheet: sheet.name.clone(),
                    cell: c.cell_ref,
                    row: c.row,
                    col: c.col,
                }
                .to_string(),
                kind: "cell".to_string(),
                text: c.value,
                style: None,
                format: None,
            })
            .collect(),
        XlsxPath::Cell { cell, row, col, .. } => {
            let value = cells
                .into_iter()
                .find(|c| c.cell_ref == cell)
                .map(|c| c.value)
                .unwrap_or_default();
            vec![ReadItem {
                path: XlsxPath::Cell {
                    sheet: sheet.name.clone(),
                    cell,
                    row,
                    col,
                }
                .to_string(),
                kind: "cell".to_string(),
                text: value,
                style: None,
                format: None,
            }]
        }
    };

    Ok(ReadResult {
        format: OfficeFormat::Xlsx,
        items,
    })
}

/// 批量原子编辑 `.xlsx` 单元格值（支持 `SetCell` 与 `SetText`）。
pub fn edit(path: &Path, ops: &[OfficeEditOp]) -> Result<Vec<String>, OfficeError> {
    let mut warnings = Vec::new();
    if ops.is_empty() {
        return Ok(warnings);
    }
    let mut zip = SafeOoxmlZip::open(path)?;
    let sheets = resolve_sheets(&mut zip)?;
    let mut xml_cache: BTreeMap<String, String> = BTreeMap::new();

    for op in ops {
        let (raw_path, val) = match op {
            OfficeEditOp::SetCell { path, value } => (path.as_str(), value.clone()),
            OfficeEditOp::SetText { path, text, .. } => {
                (path.as_str(), Value::String(text.clone()))
            }
            other => {
                return Err(OfficeError::InvalidInput(format!(
                    "operation `{other:?}` is not supported for .xlsx"
                )));
            }
        };
        let XlsxPath::Cell {
            sheet: sheet_name,
            cell,
            row,
            col,
        } = parse_xlsx_path(raw_path)?
        else {
            return Err(OfficeError::InvalidInput(format!(
                "xlsx edit target must be `/sheet[name]/cell[A1]`, got `{raw_path}`"
            )));
        };
        let sheet = sheets
            .iter()
            .find(|s| s.name == sheet_name)
            .ok_or_else(|| {
                OfficeError::NotFound(format!("sheet `/sheet[{sheet_name}]` not found"))
            })?;
        if !xml_cache.contains_key(&sheet.zip_path) {
            let content = zip
                .read_entry_utf8(&sheet.zip_path)?
                .ok_or_else(|| OfficeError::Corrupted(format!("missing `{}`", sheet.zip_path)))?;
            xml_cache.insert(sheet.zip_path.clone(), content);
        }
        let sheet_xml = xml_cache.get_mut(&sheet.zip_path).expect("inserted");
        if let Some(old) = upsert_cell_xml(sheet_xml, &cell, row, col, &val)? {
            warnings.extend(replaced_formula(&old, raw_path, &val));
        }
    }

    let mut stale = false;
    for sheet in &sheets {
        stale = match xml_cache.get(&sheet.zip_path) {
            Some(xml) => has_formula_results(xml),
            None => matches!(zip.read_entry_utf8(&sheet.zip_path), Ok(Some(xml)) if has_formula_results(&xml)),
        };
        if stale {
            break;
        }
    }
    if stale {
        warnings.push(
            "Formulas in this workbook still hold their results from before this edit. Excel recalculates them when it opens the file; \
             LibreOffice may show the old ones until a hard recalculation. Do not quote them."
                .into(),
        );
    }
    let workbook = zip.read_entry_utf8(WORKBOOK_XML)?.unwrap_or_default();
    if let Some(workbook) = recalculate_on_open(&workbook)? {
        xml_cache.insert(WORKBOOK_XML.into(), workbook);
    }

    let overrides: BTreeMap<String, Vec<u8>> = xml_cache
        .into_iter()
        .map(|(k, v)| (k, v.into_bytes()))
        .collect();
    rewrite_zip_atomic(path, &overrides, &BTreeSet::new())?;
    Ok(warnings)
}

/// 让 Excel 打开时重算全部公式：不标的话它直接显示文件里存的旧结果。已经标了返回 `None`。
pub(crate) fn recalculate_on_open(workbook_xml: &str) -> Result<Option<String>, OfficeError> {
    /// 按规范排在 `calcPr` 前面、又可能出现在 `sheets` 之后的元素。
    const BEFORE: [&[u8]; 4] = [b"sheets", b"functionGroups", b"externalReferences", b"definedNames"];
    let broken = |error: &dyn std::fmt::Display| OfficeError::Corrupted(format!("malformed xl/workbook.xml: {error}"));
    let mut reader = Reader::from_str(workbook_xml);
    let mut after = None;
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(|error| broken(&error))?;
        let end = reader.buffer_position() as usize;
        match &event {
            Event::Start(e) | Event::Empty(e) if local_name(e.name().as_ref()) == b"calcPr" => {
                if matches!(get_attr(e, b"fullCalcOnLoad").as_deref(), Some("1" | "true")) {
                    return Ok(None);
                }
                let mut tag = BytesStart::new(String::from_utf8_lossy(e.name().as_ref()).into_owned());
                tag.extend_attributes(e.attributes().flatten().filter(|attr| attr.key.as_ref() != b"fullCalcOnLoad"));
                tag.push_attribute(("fullCalcOnLoad", "1"));
                let close = if matches!(event, Event::Empty(_)) { "/>" } else { ">" };
                return Ok(Some(format!("{}<{}{close}{}", &workbook_xml[..start], String::from_utf8_lossy(&tag), &workbook_xml[end..])));
            }
            Event::End(e) if BEFORE.contains(&local_name(e.name().as_ref())) => {
                let prefix = String::from_utf8_lossy(e.name().as_ref()).rsplit_once(':').map(|(prefix, _)| format!("{prefix}:"));
                after = Some((end, prefix.unwrap_or_default()));
            }
            Event::Empty(e) if BEFORE.contains(&local_name(e.name().as_ref())) => after = after.map(|(_, prefix)| (end, prefix)),
            Event::Eof => break,
            _ => {}
        }
    }
    let (at, prefix) = after.ok_or_else(|| broken(&"it lists no sheets"))?;
    Ok(Some(format!(r#"{}<{prefix}calcPr fullCalcOnLoad="1"/>{}"#, &workbook_xml[..at], &workbook_xml[at..])))
}

/// 有没有存着结果的公式。
fn has_formula_results(sheet_xml: &str) -> bool {
    let mut reader = Reader::from_str(sheet_xml);
    let (mut formula, mut value) = (false, false);
    while let Ok(event) = reader.read_event() {
        match &event {
            Event::Start(e) | Event::Empty(e) => match local_name(e.name().as_ref()) {
                b"c" => (formula, value) = (false, false),
                b"f" => formula = true,
                b"v" => value = matches!(event, Event::Start(_)),
                _ => {}
            },
            Event::End(e) if local_name(e.name().as_ref()) == b"v" => value = false,
            Event::Eof => break,
            _ if formula && value && text_of(&event).is_some_and(|text| !text.is_empty()) => return true,
            _ => {}
        }
    }
    false
}

/// 换掉的单元格原来有公式时，说明丢了什么；公式换公式只说受牵连的格子。
fn replaced_formula(old_cell: &str, path: &str, value: &Value) -> Option<String> {
    let mut reader = Reader::from_str(old_cell);
    let mut formula: Option<String> = None;
    let mut filled = None;
    while let Ok(event) = reader.read_event() {
        match &event {
            Event::Start(e) | Event::Empty(e) if local_name(e.name().as_ref()) == b"f" => {
                formula = Some(String::new());
                filled = get_attr(e, b"ref").filter(|range| range.contains(':'));
                if matches!(event, Event::Empty(_)) {
                    break;
                }
            }
            Event::End(e) if local_name(e.name().as_ref()) == b"f" => break,
            Event::Eof => break,
            _ => {
                if let (Some(formula), Some(text)) = (&mut formula, text_of(&event)) {
                    formula.push_str(&text);
                }
            }
        }
    }
    let formula = formula?;
    let mut said = Vec::new();
    if !value.as_str().is_some_and(|text| text.starts_with('=')) {
        let what = if formula.is_empty() { "a formula shared with other cells".into() } else { format!("the formula ={formula}") };
        said.push(format!("{path} held {what}; it is now a fixed value."));
    }
    if let Some(range) = filled {
        said.push(format!("{path} also supplied the formula of the other cells in {range}: they lost it, set them again."));
    }
    (!said.is_empty()).then(|| said.join(" "))
}

/// `style` 是单元格样式的编号（`s`），日期、百分比这些显示方式都在里面。
fn format_cell_xml(cell_ref: &str, style: Option<&str>, value: &Value) -> String {
    let style = style.map(|style| format!(r#" s="{}""#, escape_xml_attr(style))).unwrap_or_default();
    match value {
        Value::Null => format!(r#"<c r="{cell_ref}"{style}/>"#),
        Value::Number(n) => format!(r#"<c r="{cell_ref}"{style}><v>{n}</v></c>"#),
        Value::Bool(b) => {
            let flag = if *b { "1" } else { "0" };
            format!(r#"<c r="{cell_ref}"{style} t="b"><v>{flag}</v></c>"#)
        }
        Value::String(s) => {
            if let Some(formula) = s.strip_prefix('=') {
                let escaped = escape_xml_text(formula);
                format!(r#"<c r="{cell_ref}"{style}><f>{escaped}</f></c>"#)
            } else {
                let escaped = escape_xml_text(s);
                format!(r#"<c r="{cell_ref}"{style} t="inlineStr"><is><t>{escaped}</t></is></c>"#)
            }
        }
        other => {
            let escaped = escape_xml_text(&other.to_string());
            format!(r#"<c r="{cell_ref}"{style} t="inlineStr"><is><t>{escaped}</t></is></c>"#)
        }
    }
}

/// 在工作表 XML 的 `<sheetData>` 中精确更新或插入指定单元格，保持行号与列号升序；返回被换掉的单元格。
fn upsert_cell_xml(
    sheet_xml: &mut String,
    target_ref: &str,
    target_row: u32,
    target_col: u32,
    value: &Value,
) -> Result<Option<String>, OfficeError> {
    let new_cell = format_cell_xml(target_ref, None, value);
    let mut reader = Reader::from_str(sheet_xml);
    let mut buf = Vec::new();

    let mut in_target_row = false;
    let mut target_row_close_start: Option<usize> = None;
    let mut insert_row_before: Option<usize> = None;
    let mut sheet_data_close: Option<usize> = None;
    let mut sheet_data_empty: Option<(usize, usize)> = None;

    let mut active_c_start: Option<usize> = None;
    let mut existing_c_span: Option<(usize, usize)> = None;
    let mut insert_c_before: Option<usize> = None;

    loop {
        let ev_start = reader.buffer_position() as usize;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => match local_name(e.name().as_ref()) {
                b"row" => {
                    if let Some(r_num) = get_attr(&e, b"r").and_then(|v| v.parse::<u32>().ok()) {
                        if r_num == target_row {
                            in_target_row = true;
                        } else if r_num > target_row && insert_row_before.is_none() {
                            insert_row_before = Some(ev_start);
                        }
                    }
                }
                b"c" if in_target_row => {
                    if let Some(r) = get_attr(&e, b"r") {
                        if let Ok((_, col, canon)) = parse_a1_ref(&r) {
                            if canon == target_ref {
                                active_c_start = Some(ev_start);
                            } else if col > target_col && insert_c_before.is_none() {
                                insert_c_before = Some(ev_start);
                            }
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(e)) => {
                let ev_end = reader.buffer_position() as usize;
                match local_name(e.name().as_ref()) {
                    b"sheetData" => {
                        sheet_data_empty = Some((ev_start, ev_end));
                    }
                    b"row" => {
                        if let Some(r_num) = get_attr(&e, b"r").and_then(|v| v.parse::<u32>().ok())
                        {
                            if r_num == target_row {
                                // 自闭合空行直接替换为包含该单元格的完整行
                                sheet_xml.replace_range(
                                    ev_start..ev_end,
                                    &format!(r#"<row r="{target_row}">{new_cell}</row>"#),
                                );
                                return Ok(None);
                            } else if r_num > target_row && insert_row_before.is_none() {
                                insert_row_before = Some(ev_start);
                            }
                        }
                    }
                    b"c" if in_target_row => {
                        if let Some(r) = get_attr(&e, b"r") {
                            if let Ok((_, col, canon)) = parse_a1_ref(&r) {
                                if canon == target_ref {
                                    existing_c_span = Some((ev_start, ev_end));
                                } else if col > target_col && insert_c_before.is_none() {
                                    insert_c_before = Some(ev_start);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let ev_end = reader.buffer_position() as usize;
                match local_name(e.name().as_ref()) {
                    b"c" if active_c_start.is_some() => {
                        existing_c_span = Some((active_c_start.take().unwrap(), ev_end));
                    }
                    b"row" if in_target_row => {
                        target_row_close_start = Some(ev_start);
                        in_target_row = false;
                    }
                    b"sheetData" => {
                        sheet_data_close = Some(ev_start);
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(OfficeError::Corrupted(format!("malformed sheet xml: {e}"))),
            _ => {}
        }
        buf.clear();
    }

    if let Some((s, e)) = existing_c_span {
        let old = sheet_xml[s..e].to_owned();
        let style = match Reader::from_str(&old).read_event() {
            Ok(Event::Start(cell) | Event::Empty(cell)) => get_attr(&cell, b"s"),
            _ => None,
        };
        sheet_xml.replace_range(s..e, &format_cell_xml(target_ref, style.as_deref(), value));
        return Ok(Some(old));
    }
    if let Some(pos) = insert_c_before.or(target_row_close_start) {
        sheet_xml.insert_str(pos, &new_cell);
    } else if let Some((s, e)) = sheet_data_empty {
        sheet_xml.replace_range(
            s..e,
            &format!(r#"<sheetData><row r="{target_row}">{new_cell}</row></sheetData>"#),
        );
    } else if let Some(pos) = insert_row_before.or(sheet_data_close) {
        sheet_xml.insert_str(pos, &format!(r#"<row r="{target_row}">{new_cell}</row>"#));
    } else {
        return Err(OfficeError::Corrupted(
            "missing <sheetData> in worksheet XML".into(),
        ));
    }
    Ok(None)
}

/// 从结构化描述创建标准 `.xlsx` 工作簿（可被 Excel / WPS / LibreOffice 打开）。
pub fn create(path: &Path, sheets: &[XlsxCreateSheet]) -> Result<(), OfficeError> {
    let default_sheets = vec![XlsxCreateSheet {
        name: "Sheet1".to_string(),
        rows: Vec::new(),
    }];
    let sheets = if sheets.is_empty() {
        &default_sheets
    } else {
        sheets
    };

    let mut entries = BTreeMap::new();
    let mut sheet_overrides = String::new();
    let mut wb_sheets = String::new();
    let mut wb_rels = String::from(
        r#"  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
"#,
    );

    for (idx, sheet) in sheets.iter().enumerate() {
        let num = idx + 1;
        let rid = format!("rId{}", num + 1);
        let safe_name = escape_xml_attr(if sheet.name.trim().is_empty() {
            "Sheet"
        } else {
            sheet.name.trim()
        });
        sheet_overrides.push_str(&format!(
            r#"  <Override PartName="/xl/worksheets/sheet{num}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
"#
        ));
        wb_sheets.push_str(&format!(
            r#"    <sheet name="{safe_name}" sheetId="{num}" r:id="{rid}"/>
"#
        ));
        wb_rels.push_str(&format!(
            r#"  <Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{num}.xml"/>
"#
        ));

        let mut rows_xml = String::new();
        for (r_idx, row) in sheet.rows.iter().enumerate() {
            let r_num = (r_idx + 1) as u32;
            rows_xml.push_str(&format!(r#"    <row r="{r_num}">"#));
            for (c_idx, val) in row.iter().enumerate() {
                let c_ref = format!("{}{}", col_index_to_letters((c_idx + 1) as u32), r_num);
                rows_xml.push_str(&format_cell_xml(&c_ref, None, val));
            }
            rows_xml.push_str("</row>\n");
        }
        let sheet_xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
{rows_xml}  </sheetData>
</worksheet>"#
        );
        entries.insert(format!("xl/worksheets/sheet{num}.xml"), sheet_xml.into_bytes());
    }

    let content_types = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
{sheet_overrides}</Types>"#
    );

    let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;

    let workbook_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
{wb_sheets}  </sheets>
</workbook>"#
    );

    let workbook_rels = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
{wb_rels}</Relationships>"#
    );

    let styles_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>"#;

    entries.insert("[Content_Types].xml".into(), content_types.into_bytes());
    entries.insert("_rels/.rels".into(), root_rels.as_bytes().to_vec());
    entries.insert(WORKBOOK_XML.into(), workbook_xml.into_bytes());
    entries.insert(WORKBOOK_RELS.into(), workbook_rels.into_bytes());
    entries.insert("xl/styles.xml".into(), styles_xml.as_bytes().to_vec());

    write_new_zip_atomic(path, &entries)
}
