//! 解析 Word / Excel / PPT（含旧版 `.doc` / `.xls` / `.ppt`）。
//!
//! 位置照 `berth_office` 的路径写，读到哪里就能按哪里改；数法以 [`crate::office`] 为准。
//! 内容由 office_oxide 读。它不给的几样从原 XML 补：Word 的段落路径、修订、自动编号
//! （读之前写进正文，见 [`mark`]），PPT 的连接线和形状画面坐标，Excel 的隐藏行列。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;
use std::io::{Cursor, Read, Write as _};
use std::path::Path;
use std::sync::{Arc, Once};

use office_oxide::docx::numbering::NumberFormat;
use office_oxide::docx::{NumberingDefinitions, ParagraphProperties, StyleSheet};
use office_oxide::ir::{Element, InlineContent, List, Note, Table};
use office_oxide::limits::Limits;
use office_oxide::options::ParseOptions;
use office_oxide::pptx::{self, GraphicContent, TextBody, TextContent};
use office_oxide::xls::XlsDocument;
use office_oxide::xlsx::{CellValue, SheetState, XlsxDocument};
use office_oxide::{DocumentFormat, OfficeError};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use serde_json::Value;
use zip::ZipArchive;

use super::{Block, Document, End, Link, Section, Shape};
use crate::office::path::col_index_to_letters;
use crate::office::xml_util::{escape_xml_text, get_attr, local_name, parse_rels, resolve_ooxml_target};
use crate::office::xlsx::recalculate_on_open;

const EXTENSIONS: [&str; 6] = ["docx", "xlsx", "pptx", "doc", "xls", "ppt"];
// 坏文件只该读失败，不能拖垮宿主。解压出来的量由下面两个上限管（同时交给 office_oxide），其余占用和
// 耗时都跟着它走；嵌套由 `MAX_DEPTH` 和 office_oxide 自己的 100 层管，配上 `PARSE_STACK` 不会栈溢出；
// 等多久、同时读几份由调用方管。
/// 单个 XML 部件解压后的上限；五万行八列的工作表约 25 MB；最坏的表格约占它的 15 倍内存。
const MAX_PART_BYTES: u64 = 64 * 1024 * 1024;
/// 一份文件总共解压多少，同一部件读几次算几次。
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
/// XML 元素最多套多少层。
const MAX_DEPTH: usize = 1_000;
const PARSE_STACK: usize = 16 * 1024 * 1024;
/// 开头的说明里最多点名几张没写出来的表。
const MAX_NAMED_SHEETS: usize = 20;
/// 段内、单元格内的换行；一段、一格只占一行。
const LINE_BREAK: &str = " ⏎ ";
const TOO_DEEP: &str = "the file is damaged (its content is nested too deeply)";
/// 包住写进正文里的路径。
const PATH_OPEN: char = '\u{E000}';
const PATH_CLOSE: char = '\u{E001}';

struct Package {
    zip: ZipArchive<Cursor<Arc<[u8]>>>,
    /// 还能解压多少字节。
    left: u64,
}

impl Package {
    fn spend(&mut self, bytes: u64) -> Result<(), String> {
        self.left = self.left.checked_sub(bytes).ok_or("the file is too large to read once unpacked")?;
        Ok(())
    }
}

fn extension(path: &Path) -> String {
    path.extension().unwrap_or_default().to_string_lossy().to_lowercase()
}

pub(crate) fn is_office(path: &Path) -> bool {
    EXTENSIONS.contains(&extension(path).as_str())
}

/// `limit` 是正文上限；表格写到这里就停，并说明停在哪一行。读不了时返回原因。
pub(crate) fn parse(path: &Path, bytes: Vec<u8>, limit: usize) -> Result<Document, String> {
    static LIMITS: Once = Once::new();
    LIMITS.call_once(|| {
        let mut limits = Limits::current();
        limits.part_bytes = MAX_PART_BYTES;
        limits.package_bytes = MAX_TOTAL_BYTES;
        limits.memory_bytes = MAX_TOTAL_BYTES;
        limits.text_chars = 64 * 1024 * 1024;
        limits.apply();
    });
    let ext = extension(path);
    std::thread::Builder::new()
        .name("read-office".into())
        .stack_size(PARSE_STACK)
        .spawn(move || read(&ext, bytes.into(), limit))
        .map_err(|error| format!("cannot be read now: {error}"))?
        .join()
        .unwrap_or_else(|_| Err("the file is damaged in a way Berth cannot handle".into()))
}

fn read(ext: &str, bytes: Arc<[u8]>, limit: usize) -> Result<Document, String> {
    let old = |format| open(Cursor::new(bytes.clone()), format);
    match ext {
        "doc" => word(old(DocumentFormat::Doc)?, "DOC", false),
        "ppt" => old_slides(&old(DocumentFormat::Ppt)?),
        "xls" => match old(DocumentFormat::Xls)?.as_xls() {
            Some(book) => Ok(old_book(book, limit)),
            None => Err("it is not an Excel workbook".into()),
        },
        _ => {
            if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]) {
                return Err("it is password-protected (or an old binary file under a new extension); ask the user for an unprotected copy".into());
            }
            let zip = ZipArchive::new(Cursor::new(bytes.clone()))
                .map_err(|error| format!("the file is damaged or is not a .{ext} file ({error})"))?;
            let mut package = Package { zip, left: MAX_TOTAL_BYTES };
            match ext {
                "docx" => {
                    let (marked, damaged, hidden) = mark_package(&mut package)?;
                    let mut document = word(open(Cursor::new(marked), DocumentFormat::Docx)?, "DOCX", true)?;
                    if damaged {
                        // 缺的不是超长截掉的，原因由下面这句说。
                        document.truncated = false;
                        document.notes.push("The file is damaged: text after the damaged place is missing.".into());
                    }
                    if hidden {
                        document.notes.push("Some text is formatted as hidden (w:vanish) and is not shown here.".into());
                    }
                    Ok(document)
                }
                "xlsx" => book(bytes, &mut package, limit),
                "pptx" => slides(&open(Cursor::new(bytes), DocumentFormat::Pptx)?, &mut package),
                other => Err(format!(".{other} is not an Office document")),
            }
        }
    }
}

fn open(reader: Cursor<impl AsRef<[u8]> + Send + 'static>, format: DocumentFormat) -> Result<office_oxide::Document, String> {
    let mut options = ParseOptions::default();
    options.lazy_pictures = true;
    office_oxide::Document::from_reader_with(reader, format, &options).map_err(reason)
}

fn reason(error: OfficeError) -> String {
    let text = error.to_string();
    if text.contains("encrypted") || text.contains("password") {
        return "it is password-protected; ask the user for an unprotected copy".into();
    }
    if text.contains("limit exceeded") {
        return format!("the file is too large to read once unpacked ({text})");
    }
    format!("the file is damaged or in an unsupported variant ({text})")
}

fn part(package: &mut Package, name: &str) -> Result<Option<String>, String> {
    let Ok(file) = package.zip.by_name(name) else { return Ok(None) };
    let mut bytes = Vec::new();
    file.take(MAX_PART_BYTES + 1).read_to_end(&mut bytes).map_err(|error| format!("the file is damaged ({name}: {error})"))?;
    if bytes.len() as u64 > MAX_PART_BYTES {
        return Err(format!("{name} is too large to read"));
    }
    package.spend(bytes.len() as u64)?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// 主文档的关系表：编号 → 包内路径。
fn targets(package: &mut Package, dir: &str, main: &str) -> Result<HashMap<String, String>, String> {
    let xml = part(package, &format!("{dir}/_rels/{main}.rels"))?.unwrap_or_default();
    let rels = parse_rels(&xml).map_err(|error| error.to_string())?;
    Ok(rels.into_iter().map(|(id, target)| (id, resolve_ooxml_target(dir, &target))).collect())
}

fn flat(text: &str) -> String {
    text.trim_end().replace('\n', LINE_BREAK)
}

fn plural(count: usize, one: &str) -> String {
    format!("{count} {one}{}", if count == 1 { "" } else { "s" })
}

fn section(at: String, text: String) -> Section {
    Section { at: Some(at), blocks: vec![Block::Text(text)] }
}

// ── Word ──────────────────────────────────────────────────────────────

/// 未闭合的元素。`path` 是它能被 `berth_office` 指到时的路径。
struct Open {
    name: Vec<u8>,
    path: Option<String>,
    counts: BTreeMap<Vec<u8>, usize>,
}

/// 段落开头要写的东西；段落属性读完才知道编号。
struct Pending {
    depth: usize,
    path: Option<String>,
    style: Option<String>,
    list: Option<u32>,
    level: Option<u8>,
}

#[derive(Default)]
struct Numbering {
    styles: Option<StyleSheet>,
    lists: Option<NumberingDefinitions>,
    /// 按抽象编号累计，几个列表共用一套时接着数。
    counts: HashMap<u32, [Option<u32>; 9]>,
    started: HashSet<u32>,
    by_style: HashMap<String, Option<(u32, u8)>>,
}

impl Numbering {
    fn label(&mut self, pending: &Pending) -> Option<String> {
        let (list, level) = match (pending.list, &pending.style) {
            (Some(list), _) => (list, pending.level.unwrap_or(0)),
            (None, Some(style)) => {
                let styles = self.styles.as_ref()?;
                (*self.by_style.entry(style.clone()).or_insert_with(|| {
                    let own = ParagraphProperties { style_id: Some(style.clone()), ..Default::default() };
                    styles.effective_paragraph_properties(Some(&own)).numbering_ref.map(|found| (found.num_id, found.ilvl))
                }))?
            }
            _ => return None,
        };
        let lists = self.lists.as_ref()?;
        let shape = lists.resolve_level(list, level)?;
        let counts = self.counts.entry(lists.instances.get(&list)?.abstract_num_id).or_default();
        if self.started.insert(list) {
            for (level, start) in &lists.instances[&list].start_overrides {
                *counts.get_mut(usize::from(*level))? = start.checked_sub(1);
            }
        }
        let at = usize::from(level);
        let start = lists.resolve_start(list, level).unwrap_or(1);
        let count = counts.get_mut(at)?;
        *count = Some(count.map_or(start, |count| count + 1));
        counts[at + 1..].fill(None);
        if shape.format == NumberFormat::Bullet {
            return Some("- ".into());
        }
        let mut text = shape.level_text.clone();
        for upper in 0..=level {
            let Some(shape) = lists.resolve_level(list, upper) else { continue };
            let count = counts[usize::from(upper)].unwrap_or(shape.start);
            text = text.replace(&format!("%{}", upper + 1), &counted(count, &shape.format));
        }
        (!text.is_empty()).then(|| text + " ")
    }
}

/// 编号写出来的样子；没见过的写法用阿拉伯数字。
fn counted(count: u32, format: &NumberFormat) -> String {
    let letters = |first: u8| char::from(first + ((count.max(1) - 1) % 26) as u8).to_string().repeat(((count.max(1) - 1) / 26 + 1).min(9) as usize);
    let roman = || {
        const DIGITS: [(u32, &str); 13] = [
            (1000, "m"), (900, "cm"), (500, "d"), (400, "cd"), (100, "c"), (90, "xc"),
            (50, "l"), (40, "xl"), (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i"),
        ];
        let mut left = count.min(9999);
        DIGITS.iter().fold(String::new(), |mut out, (value, digit)| {
            out += &digit.repeat((left / value) as usize);
            left %= value;
            out
        })
    };
    match format {
        NumberFormat::LowerLetter => letters(b'a'),
        NumberFormat::UpperLetter => letters(b'A'),
        NumberFormat::LowerRoman => roman(),
        NumberFormat::UpperRoman => roman().to_uppercase(),
        NumberFormat::None => String::new(),
        NumberFormat::Other(name) if name == "decimalZero" => format!("{count:02}"),
        NumberFormat::Other(name) if (name.starts_with("chinese") || name.starts_with("japaneseCounting") || name.starts_with("taiwaneseCounting")) && count < 1000 => {
            const DIGITS: [&str; 10] = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
            let digit = |n: u32| DIGITS[n as usize % 10];
            let (hundreds, tens, ones) = (count / 100, count / 10 % 10, count % 10);
            let mut out = String::new();
            if hundreds > 0 {
                out = format!("{}百", digit(hundreds));
            }
            match tens {
                0 if hundreds > 0 && ones > 0 => out += "零",
                0 => {}
                1 if hundreds == 0 => out += "十",
                _ => out += &format!("{}十", digit(tens)),
            }
            if ones > 0 || count == 0 {
                out += digit(ones);
            }
            out
        }
        _ => count.to_string(),
    }
}

/// 一段写进正文的字；段落样式设成隐藏时也要读得到。
fn run(text: &str) -> String {
    format!(r#"<w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t xml:space="preserve">{}</w:t></w:r>"#, escape_xml_text(text))
}

#[derive(Default)]
struct Marked {
    xml: String,
    damaged: bool,
    hidden: bool,
}

/// 把路径、自动编号写到段落开头，把修订写成文字。office_oxide 的结果里没有这三样：它跳过空段落、
/// 把内容控件里的段落并进正文，事后按顺序对不回去。
fn mark(xml: &str, numbering: &mut Numbering) -> Result<Marked, String> {
    let mut reader = Reader::from_str(xml);
    let mut out = String::with_capacity(xml.len() + xml.len() / 4);
    let mut copied = 0;
    let mut stack: Vec<Open> = Vec::new();
    let mut pending: Option<Pending> = None;
    let mut hidden = false;
    let damaged = loop {
        let start = reader.buffer_position() as usize;
        let Ok(event) = reader.read_event() else { break true };
        let end = reader.buffer_position() as usize;
        // 把原文抄到这个元素为止，换成 `text`。
        let mut replace = |text: &str| {
            out += &xml[copied..start];
            out += text;
            copied = end;
        };
        let name = match &event {
            Event::Start(e) | Event::Empty(e) => local_name(e.name().as_ref()).to_vec(),
            Event::End(e) => local_name(e.name().as_ref()).to_vec(),
            Event::Eof => break !stack.is_empty(),
            _ => continue,
        };
        if stack.len() > MAX_DEPTH {
            return Err(TOO_DEEP.into());
        }
        let is_end = matches!(event, Event::End(_));
        let mut before = String::new();
        if let Some(found) = pending.take_if(|found| found.depth == stack.len() && (name != b"pPr" || is_end)) {
            if let Some(path) = &found.path {
                before = format!("{PATH_OPEN}{path}{PATH_CLOSE}");
            }
            before += &numbering.label(&found).unwrap_or_default();
            if !before.is_empty() {
                before = run(&before);
            }
        }
        let tag = &xml[start..end];
        match &event {
            Event::Start(e) | Event::Empty(e) => {
                let is_empty = matches!(event, Event::Empty(_));
                let mut path = None;
                if let Some(parent) = stack.last_mut() {
                    if matches!((parent.name.as_slice(), name.as_slice()), (b"body", b"p" | b"tbl") | (b"tbl", b"tr") | (b"tr", b"tc")) {
                        let count = parent.counts.entry(name.clone()).or_default();
                        *count += 1;
                        path = parent.path.as_ref().map(|path| format!("{path}/{}[{count}]", String::from_utf8_lossy(&name)));
                    } else if parent.name == b"tc" && name == b"p" {
                        path = parent.path.take();
                    }
                }
                if name == b"body" {
                    path = Some("/body".into());
                }
                // 段落属性：只认段落自己的，不认修订记录里的旧属性。
                if let Some(found) = &mut pending {
                    let inside = stack.len() - found.depth;
                    let value = || get_attr(e, b"w:val");
                    match (inside, name.as_slice()) {
                        (1, b"pStyle") => found.style = value(),
                        (2, b"numId") if stack.last().is_some_and(|open| open.name == b"numPr") => found.list = value().and_then(|value| value.parse().ok()),
                        (2, b"ilvl") if stack.last().is_some_and(|open| open.name == b"numPr") => found.level = value().and_then(|value| value.parse().ok()),
                        _ => {}
                    }
                }
                let on = !matches!(get_attr(e, b"w:val").as_deref(), Some("0" | "false"));
                hidden |= name == b"vanish" && on && stack.iter().rev().nth(1).is_some_and(|open| open.name == b"r");
                let in_paragraph = || stack.iter().rev().find(|open| matches!(open.name.as_slice(), b"p" | b"tc" | b"txbxContent" | b"rPr" | b"trPr" | b"body")).is_some_and(|open| open.name == b"p");
                match name.as_slice() {
                    b"p" if is_empty => {
                        // 空单元格也要给路径，好往里填。
                        if let Some(path) = path.filter(|path| path.contains("/tc[")) {
                            replace(&format!("<w:p>{}</w:p>", run(&format!("{PATH_OPEN}{path}{PATH_CLOSE}"))));
                        }
                        continue;
                    }
                    b"p" => {
                        pending = Some(Pending { depth: stack.len() + 1, path: path.clone(), style: None, list: None, level: None });
                    }
                    b"ins" | b"del" | b"moveFrom" | b"moveTo" if !is_empty && in_paragraph() => {
                        let what = match name.as_slice() {
                            b"ins" => "inserted",
                            b"del" => "deleted",
                            b"moveFrom" => "moved away",
                            _ => "moved here",
                        };
                        let by = get_attr(e, b"w:author").map(|author| format!(" by {author}")).unwrap_or_default();
                        replace(&(std::mem::take(&mut before) + &run(&format!("[{what}{by}: "))));
                        stack.push(Open { name: b"revision".to_vec(), path: None, counts: BTreeMap::new() });
                        continue;
                    }
                    b"delText" if !is_empty => replace(&(std::mem::take(&mut before) + r#"<w:t xml:space="preserve">"#)),
                    // 留着它，office_oxide 会把整格丢掉。
                    b"cellDel" if is_empty => replace(""),
                    _ => {}
                }
                if !before.is_empty() {
                    replace(&(before + tag));
                }
                if !is_empty {
                    stack.push(Open { name, path, counts: BTreeMap::new() });
                }
            }
            _ => {
                let revision = stack.pop().is_some_and(|open| open.name == b"revision");
                if revision {
                    replace(&(before + &run("]")));
                } else if name == b"delText" {
                    replace(&(before + "</w:t>"));
                } else if !before.is_empty() {
                    replace(&(before + tag));
                }
            }
        }
    };
    out += &xml[copied..];
    Ok(Marked { xml: out, damaged, hidden })
}

/// 在内存里换掉带正文的部件；图片只留空位，读文字用不着。
fn mark_package(package: &mut Package) -> Result<(Vec<u8>, bool, bool), String> {
    let mut numbering = Numbering {
        styles: part(package, "word/styles.xml")?.and_then(|xml| StyleSheet::parse(xml.as_bytes()).ok()),
        lists: part(package, "word/numbering.xml")?.and_then(|xml| NumberingDefinitions::parse(xml.as_bytes()).ok()),
        ..Default::default()
    };
    if package.zip.index_for_name("word/document.xml").is_none() {
        return Err("the file is damaged or is not a .docx file (word/document.xml is missing)".into());
    }
    let (mut damaged, mut hidden) = (false, false);
    let mut out = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let failed = |error: zip::result::ZipError| format!("the file is damaged ({error})");
    let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for index in 0..package.zip.len() {
        let name = package.zip.by_index_raw(index).map_err(failed)?.name().to_owned();
        let story = name.strip_prefix("word/").is_some_and(|name| {
            name.ends_with(".xml") && ["document", "header", "footer", "footnotes", "endnotes"].iter().any(|kind| name.starts_with(kind))
        });
        if story {
            let marked = mark(&part(package, &name)?.unwrap_or_default(), &mut numbering)?;
            damaged |= marked.damaged;
            hidden |= marked.hidden;
            out.start_file(name, stored).map_err(failed)?;
            out.write_all(marked.xml.as_bytes()).map_err(|error| error.to_string())?;
        } else if name.starts_with("word/media/") {
            out.start_file(name, stored).map_err(failed)?;
        } else {
            // 目录里的几项可以指向同一段数据，抄出来会比原文件大得多。
            let size = package.zip.by_index_raw(index).map_err(failed)?.compressed_size();
            package.spend(size)?;
            out.raw_copy_file(package.zip.by_index_raw(index).map_err(failed)?).map_err(failed)?;
        }
    }
    Ok((out.finish().map_err(failed)?.into_inner(), damaged, hidden))
}

/// 把 office_oxide 的块写成一段一行。`marked`：路径和编号已在正文里。
struct Prose {
    marked: bool,
    out: String,
}

impl Prose {
    fn of(elements: &[Element], marked: bool) -> String {
        let mut prose = Self { marked, out: String::new() };
        prose.blocks(elements);
        prose.out
    }

    fn line(&mut self, prefix: &str, text: &str) {
        let (path, text) = split_path(text);
        if text.trim().is_empty() {
            return;
        }
        if let Some(path) = path {
            let _ = write!(self.out, "{path} ");
        }
        let _ = writeln!(self.out, "{prefix}{}", flat(text));
    }

    fn blocks(&mut self, elements: &[Element]) {
        for element in elements {
            match element {
                Element::Heading(heading) => {
                    self.line(&format!("{} ", "#".repeat(usize::from(heading.level.clamp(1, 6)))), &inline(&heading.content));
                }
                Element::Paragraph(paragraph) => self.line("", &inline(&paragraph.content)),
                Element::List(list) => self.list(list, 0),
                Element::Table(table) => self.table(table),
                Element::TextBox(text_box) => {
                    for line in Self::of(&text_box.content, self.marked).lines() {
                        self.line("[text box] ", line);
                    }
                }
                Element::Image(image) if !image.decorative => {
                    let alt = image.alt_text.as_deref().filter(|alt| !alt.trim().is_empty());
                    self.line("", &alt.map_or("[picture]".into(), |alt| format!("[picture: {alt}]")));
                }
                Element::CodeBlock(code) => self.line("", &code.content),
                Element::Footnote(note) => self.note("footnote", note),
                Element::Endnote(note) => {
                    let is_comment = note.marker.as_deref().is_some_and(|marker| marker.starts_with("Comment"));
                    self.note(if is_comment { "comment" } else { "endnote" }, note);
                }
                _ => {}
            }
        }
    }

    fn note(&mut self, kind: &str, note: &Note) {
        let by = note.author.as_ref().map(|author| format!(" by {author}")).unwrap_or_default();
        let text = Self::of(&note.content, self.marked);
        self.line(&format!("[{kind} {}{by}] ", note.id), text.trim());
    }

    fn list(&mut self, list: &List, depth: usize) {
        for (index, item) in list.items.iter().enumerate() {
            let text = Self::of(&item.content, self.marked);
            for (at, line) in text.lines().enumerate() {
                let marker = match (self.marked || at > 0, list.ordered) {
                    (true, _) => String::new(),
                    (_, true) => format!("{}. ", list.start_number.unwrap_or(1) as usize + index),
                    (_, false) => "- ".into(),
                };
                let indent = if self.marked { String::new() } else { "  ".repeat(depth) };
                let _ = writeln!(self.out, "{indent}{marker}{line}");
            }
            if let Some(nested) = &item.nested {
                self.list(nested, depth + 1);
            }
        }
    }

    fn table(&mut self, table: &Table) {
        for row in &table.rows {
            let mut cells = Vec::new();
            for cell in &row.cells {
                // 单元格里第一段带着这一格的路径；空格子也有。
                let mut inner = Self { marked: self.marked, out: String::new() };
                let first = cell.content.iter().find_map(|element| match element {
                    Element::Paragraph(paragraph) => Some(inline(&paragraph.content)),
                    Element::Heading(heading) => Some(inline(&heading.content)),
                    Element::List(list) => match list.items.first()?.content.first()? {
                        Element::Paragraph(paragraph) => Some(inline(&paragraph.content)),
                        _ => None,
                    },
                    _ => None,
                });
                let path = first.as_deref().and_then(|text| split_path(text).0).map(str::to_owned);
                inner.blocks(&cell.content);
                let mut text = inner.out;
                let mut shown = String::new();
                if let Some(path) = &path {
                    text = text.strip_prefix(path.as_str()).unwrap_or(&text).trim_start().to_owned();
                    shown += if cells.is_empty() { path } else { path.rsplit('/').next().unwrap_or_default() };
                    shown.push(' ');
                }
                shown += &flat(&text);
                for (count, what) in [(cell.col_span, "columns"), (cell.row_span, "rows")] {
                    if count > 1 {
                        let _ = write!(shown, " (spans {count} {what})");
                    }
                }
                cells.push(shown.trim_end().to_owned());
            }
            let _ = writeln!(self.out, "{}", cells.join(" | "));
        }
    }
}

fn split_path(text: &str) -> (Option<&str>, &str) {
    match text.strip_prefix(PATH_OPEN).and_then(|rest| rest.split_once(PATH_CLOSE)) {
        Some((path, rest)) => (Some(path), rest),
        None => (None, text),
    }
}

fn inline(content: &[InlineContent]) -> String {
    let mut out = String::new();
    let mut link: Option<&str> = None;
    let close = |out: &mut String, link: &mut Option<&str>| {
        if let Some(url) = link.take() {
            let _ = write!(out, "]({url})");
        }
    };
    for item in content {
        let next = match item {
            // 文档内的跳转（目录）不写。
            InlineContent::Text(span) => span.hyperlink.as_deref().filter(|url| !url.starts_with('#')),
            _ => None,
        };
        if next != link {
            close(&mut out, &mut link);
            if next.is_some() {
                out.push('[');
            }
            link = next;
        }
        let _ = match item {
            InlineContent::Text(span) => write!(out, "{}", span.text),
            InlineContent::LineBreak => out.write_char('\n'),
            InlineContent::FootnoteRef(note) => write!(out, "[footnote {}]", note.note_id),
            InlineContent::EndnoteRef(note) => write!(out, "[endnote {}]", note.note_id),
            InlineContent::CommentStart(comment) => write!(out, "[comment {} starts]", comment.comment_id),
            InlineContent::CommentRef(comment) => write!(out, "[comment {}]", comment.comment_id),
            _ => Ok(()),
        };
    }
    close(&mut out, &mut link);
    out
}

fn word(document: office_oxide::Document, kind: &str, marked: bool) -> Result<Document, String> {
    let ir = document.to_ir();
    drop(document);
    let mut sections: Vec<Section> = Vec::new();
    let mut notes_text = String::new();
    let (mut around, mut seen) = (String::new(), HashSet::new());
    for part in &ir.sections {
        let (notes, body): (Vec<&Element>, Vec<&Element>) =
            part.elements.iter().partition(|element| matches!(element, Element::Footnote(_) | Element::Endnote(_)));
        for element in body {
            let text = Prose::of(std::slice::from_ref(element), marked);
            if let Element::Heading(heading) = element {
                let title = flat(split_path(&inline(&heading.content)).1);
                // 只按前两级分段，概要里的目录不会太长。
                if !title.is_empty() && heading.level <= 2 {
                    sections.push(section(title, String::new()));
                }
            }
            if sections.is_empty() {
                sections.push(Section { at: None, blocks: vec![Block::Text(String::new())] });
            }
            if let Some(Block::Text(all)) = sections.last_mut().and_then(|section| section.blocks.last_mut()) {
                *all += &text;
            }
        }
        for note in notes {
            notes_text += &Prose::of(std::slice::from_ref(note), marked);
        }
        for (what, story) in [
            ("header", &part.header),
            ("first page header", &part.first_page_header),
            ("even page header", &part.even_page_header),
            ("footer", &part.footer),
            ("first page footer", &part.first_page_footer),
            ("even page footer", &part.even_page_footer),
        ] {
            let text = story.as_ref().map(|story| Prose::of(&story.content, marked)).unwrap_or_default();
            for line in text.lines() {
                let line = format!("{what}: {line}\n");
                if seen.insert(line.clone()) {
                    around += &line;
                }
            }
        }
    }
    if !notes_text.is_empty() {
        sections.push(section("Footnotes and comments".into(), notes_text));
    }
    if !around.is_empty() {
        sections.push(section("Headers and footers".into(), around));
    }
    let origin = if marked {
        format!(
            "/body/... are berth_office paths; the skipped p[n] are empty paragraphs. Lines without a path cannot be changed with it. \
             Paragraph numbers, #, [...] marks and (spans ...) are not part of the text: leave them out of set_text. \"{}\" is a line break.",
            LINE_BREAK.trim()
        )
    } else {
        "berth_office cannot change this old format. Tracked changes are shown as accepted.".into()
    };
    Ok(Document { about: format!("{kind} document"), origin, notes: ir.metadata.warnings, truncated: ir.metadata.text_truncated, sections })
}

// ── Excel ─────────────────────────────────────────────────────────────

/// 一张表写成文字。每行一行，每格前面是它的编号。
struct Rows {
    out: String,
    limit: usize,
    cut: Option<String>,
}

impl Rows {
    /// 写不下时返回 false，并记下停在哪。
    fn push(&mut self, sheet: &str, row: usize, last: usize, line: &str) -> bool {
        if self.out.len() + line.len() > self.limit {
            self.cut = Some(format!("/sheet[{sheet}] stops before row {row} of {last}"));
            return false;
        }
        self.out += line;
        self.out.push('\n');
        true
    }
}

/// 文字格会被认成别的东西时加引号：像数字、像公式、带分隔符。
fn cell_text(text: &str) -> String {
    let looks_like_other = text.is_empty()
        || text.trim() != text
        || text.starts_with(['=', '"'])
        || text.contains(" | ")
        || text.parse::<f64>().is_ok()
        || matches!(text, "TRUE" | "FALSE");
    let text = text.replace('\n', LINE_BREAK);
    if looks_like_other { Value::from(text).to_string() } else { text }
}

/// 显示出来的数能不能还原成原值；`15%` 可以，四舍五入过的不行。
fn is_exact(shown: &str, value: f64) -> bool {
    let plain: String = shown.chars().filter(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | 'E' | 'e' | '+')).collect();
    let scale = if shown.contains('%') { 100.0 } else { 1.0 };
    let sign = if shown.starts_with('(') { -1.0 } else { 1.0 };
    plain.parse::<f64>().is_ok_and(|read| (read * sign / scale - value).abs() <= value.abs() * 1e-12)
}

fn cut_notes(cut: Option<String>, left: &[String]) -> Vec<String> {
    let Some(mut note) = cut else { return Vec::new() };
    if !left.is_empty() {
        let more = left.len().saturating_sub(MAX_NAMED_SHEETS);
        let _ = write!(note, "; not shown at all: {}", left[..left.len() - more].join(", "));
        if more > 0 {
            let _ = write!(note, " and {more} more");
        }
    }
    vec![format!("Too large to show in full: {note}.")]
}

/// 工作表里隐藏的行和列，1 起。
fn hidden_lines(xml: &str) -> (BTreeSet<usize>, Vec<String>) {
    let (mut rows, mut columns) = (BTreeSet::new(), Vec::new());
    // 大表逐个事件扫一遍要几百毫秒，没有这个属性就不扫。
    if !xml.contains("hidden=\"1\"") && !xml.contains("hidden=\"true\"") {
        return (rows, columns);
    }
    let mut reader = Reader::from_str(xml);
    while let Ok(event) = reader.read_event() {
        let (Event::Start(e) | Event::Empty(e)) = &event else {
            if matches!(event, Event::Eof) {
                break;
            }
            continue;
        };
        let name = e.name();
        let name = local_name(name.as_ref());
        if !matches!(name, b"row" | b"col") || !matches!(get_attr(e, b"hidden").as_deref(), Some("1" | "true")) {
            continue;
        }
        let number = |key: &[u8]| get_attr(e, key).and_then(|value| value.parse::<u32>().ok());
        if name == b"row" {
            rows.extend(number(b"r").map(|row| row as usize));
        } else if let (Some(from), Some(to)) = (number(b"min"), number(b"max")) {
            let (from, to) = (col_index_to_letters(from), col_index_to_letters(to));
            columns.push(if from == to { from } else { format!("{from}-{to}") });
        }
    }
    (rows, columns)
}

fn book(bytes: Arc<[u8]>, package: &mut Package, limit: usize) -> Result<Document, String> {
    let mut book = XlsxDocument::from_reader(Cursor::new(bytes)).map_err(|error| reason(error.into()))?;
    book.ensure_styles();
    let dates = book.date_style_indices();
    let paths = targets(package, "xl", "workbook.xml")?;
    let ids: HashMap<&str, &str> = book.workbook.sheets.iter().map(|sheet| (sheet.name.as_str(), sheet.rel_id.as_str())).collect();
    let mut sections = Vec::new();
    let mut notes = Vec::new();
    let (mut left, mut cut, mut used) = (Vec::new(), None, 0);
    let (mut rounded, mut calculated, mut date) = (false, false, None);
    for sheet in &book.worksheets {
        let name = &sheet.name;
        if cut.is_some() {
            left.push(format!("/sheet[{name}]"));
            continue;
        }
        let xml = match ids.get(name.as_str()).and_then(|id| paths.get(*id)) {
            Some(path) => part(package, path)?.unwrap_or_default(),
            None => String::new(),
        };
        let (hidden_rows, hidden_columns) = hidden_lines(&xml);
        drop(xml);
        let mut comments: BTreeMap<String, String> = BTreeMap::new();
        for comment in sheet.comments.iter() {
            let by = comment.author.as_ref().map(|author| format!(" by {author}")).unwrap_or_default();
            let _ = write!(comments.entry(comment.cell_ref.clone()).or_default(), " [comment{by}: {}]", flat(&comment.text));
        }
        let mut rows = Rows { out: String::new(), limit: limit.saturating_sub(used), cut: None };
        if !hidden_columns.is_empty() {
            let _ = writeln!(rows.out, "Hidden columns: {}", hidden_columns.join(", "));
        }
        if !sheet.merged_cells.is_empty() {
            let _ = writeln!(rows.out, "Merged: {}", sheet.merged_cells.join(", "));
        }
        let last = sheet.rows.last().map_or(0, |row| row.index as usize);
        let mut line = String::new();
        for row in &sheet.rows {
            line.clear();
            for cell in &row.cells {
                // 一行就能超过上限：很多格引用同一段长文字。
                if line.len() > rows.limit {
                    break;
                }
                let at = cell.reference.to_string();
                let comment = if comments.is_empty() { None } else { comments.remove(&at) };
                if matches!(cell.value, CellValue::Empty) && cell.formula().is_none() && comment.is_none() {
                    continue;
                }
                line += if !line.is_empty() {
                    " | "
                } else if hidden_rows.contains(&(row.index as usize)) {
                    "(hidden row) "
                } else {
                    ""
                };
                line += &at;
                match &cell.value {
                    CellValue::Empty => {}
                    // openpyxl 之类存的公式带一个空的值。
                    CellValue::String(text) if text.is_empty() && cell.formula().is_some() => {}
                    CellValue::String(text) => line += &format!(" {}", cell_text(text)),
                    CellValue::SharedString(index) => line += &format!(" {}", cell_text(book.shared_strings.get(*index).unwrap_or_default())),
                    value => {
                        line.push(' ');
                        let from = line.len();
                        book.write_cell_value_fast(cell, &mut line, &dates);
                        if let CellValue::Number(number) = value {
                            if cell.style_index.is_some_and(|style| dates.contains(&style)) {
                                date.get_or_insert_with(|| format!(", {} is {number}", &line[from..]));
                            } else if !is_exact(&line[from..], *number) {
                                rounded = true;
                                let _ = write!(line, " [{number}]");
                            }
                        }
                    }
                }
                match (cell.formula(), &cell.value) {
                    (Some(formula), value) if matches!(value, CellValue::Empty) || matches!(value, CellValue::String(text) if text.is_empty()) => {
                        line += &format!(" (={formula}, no saved value)");
                    }
                    (Some(formula), _) => {
                        calculated = true;
                        line += &format!(" (={formula})");
                    }
                    _ => {}
                }
                line += &comment.unwrap_or_default();
            }
            if !line.is_empty() && !rows.push(name, row.index as usize, last, &line) {
                break;
            }
        }
        for (at, comment) in &comments {
            let _ = writeln!(rows.out, "{at}{comment}");
        }
        for text in sheet.text_shapes.iter().map(|shape| shape.text.as_str()).chain(sheet.chart_text.iter().map(AsRef::as_ref)) {
            let _ = writeln!(rows.out, "[drawn on the sheet] {}", flat(text));
        }
        if let Some(damage) = &sheet.damage {
            notes.push(format!("/sheet[{name}] is damaged: {damage}."));
        }
        if sheet.formulas_dropped > 0 {
            notes.push(format!("/sheet[{name}]: {} left out.", plural(sheet.formulas_dropped, "overlong formula")));
        }
        used += rows.out.len();
        cut = rows.cut;
        let hidden = if sheet.state == SheetState::Visible { "" } else { " (hidden)" };
        sections.push(section(format!("/sheet[{name}]{hidden}"), rows.out));
    }
    for (name, error) in &book.unreadable_sheets {
        notes.push(format!("/sheet[{name}] could not be read: {error}."));
    }
    if !book.chart_text.is_empty() {
        let text: Vec<String> = book.chart_text.iter().map(|text| flat(text)).collect();
        sections.push(section("Charts".into(), text.join("\n") + "\n"));
    }
    let names: Vec<String> = book.workbook.defined_names.iter().filter(|name| !name.hidden).map(|name| format!("{} = {}\n", name.name, name.value)).collect();
    if !names.is_empty() {
        sections.push(section("Named ranges".into(), names.concat()));
    }
    // 改过、还没被 Excel 重算过的文件。
    let workbook = part(package, "xl/workbook.xml")?.unwrap_or_default();
    if calculated && matches!(recalculate_on_open(&workbook), Ok(None)) {
        notes.push("The file was changed after its formulas were last calculated: values with (=...) may be old, work them out from the formula.".into());
    }
    let truncated = cut.is_some();
    notes.extend(cut_notes(cut, &left));
    let mut origin = format!(
        "D2 in /sheet[name] is /sheet[name]/cell[D2] for berth_office. (=...) is the formula behind a value, as last calculated by Excel. \
         set_cell takes raw numbers: 15% is 0.15{}. \"{}\" is a line break.",
        date.unwrap_or_default(),
        LINE_BREAK.trim()
    );
    if rounded {
        origin += " [n] is the exact number behind a rounded one.";
    }
    Ok(Document { about: format!("XLSX workbook, {}", plural(book.workbook.sheets.len(), "sheet")), origin, notes, truncated, sections })
}

fn old_book(book: &XlsDocument, limit: usize) -> Document {
    let mut sections = Vec::new();
    let (mut left, mut cut, mut used) = (Vec::new(), None, 0);
    for sheet in &book.sheets {
        let name = &sheet.name;
        if cut.is_some() {
            left.push(format!("/sheet[{name}]"));
            continue;
        }
        let at = |row: usize, column: usize| format!("{}{}", col_index_to_letters(column as u32 + 1), row + 1);
        let mut rows = Rows { out: String::new(), limit: limit.saturating_sub(used), cut: None };
        for row in 0..sheet.rows.len() {
            let cells: Vec<String> = (0..sheet.rows[row].len())
                .filter_map(|column| {
                    let text = sheet.display_text(row, column).filter(|text| !text.is_empty())?;
                    let is_text = matches!(sheet.rows[row][column], office_oxide::xls::CellValue::String(_));
                    Some(format!("{} {}", at(row, column), if is_text { cell_text(&text) } else { text.into_owned() }))
                })
                .collect();
            if !cells.is_empty() && !rows.push(name, row + 1, sheet.rows.len(), &cells.join(" | ")) {
                break;
            }
        }
        for comment in &sheet.comments {
            let by = comment.author.as_ref().map(|author| format!(" by {author}")).unwrap_or_default();
            let _ = writeln!(rows.out, "{} [comment{by}: {}]", at(comment.row.into(), comment.col.into()), flat(&comment.text));
        }
        used += rows.out.len();
        cut = rows.cut;
        sections.push(section(format!("/sheet[{name}]{}", if sheet.hidden { " (hidden)" } else { "" }), rows.out));
    }
    let truncated = cut.is_some() || book.truncated();
    let mut notes = book.notices().to_vec();
    notes.push("Formulas and hidden rows or columns are not marked in this old format: only the values are here.".into());
    notes.extend(cut_notes(cut, &left));
    Document {
        about: format!("XLS workbook, {}", plural(book.sheets.len(), "sheet")),
        origin: "berth_office cannot change this old format.".into(),
        notes,
        truncated,
        sections,
    }
}

// ── PPT ───────────────────────────────────────────────────────────────

const EMU_PER_POINT: f64 = 12_700.0;

/// 形状画在哪、什么样子；连接线另有两端。
#[derive(Default, Clone)]
struct Drawn {
    id: usize,
    tag: Vec<u8>,
    /// 流程图里菱形和方框意思不同。
    kind: String,
    at: [f64; 4],
    /// 组合里的坐标系：左、上、宽、高。
    inner: [f64; 4],
    rotated: f64,
    flip: (bool, bool),
    ends: [Option<usize>; 2],
    heads: (bool, bool),
}

fn numbers(e: &BytesStart<'_>, keys: [&[u8]; 2]) -> Option<[f64; 2]> {
    let read = |key| get_attr(e, key)?.parse::<f64>().ok();
    Some([read(keys[0])?, read(keys[1])?])
}

/// 一页里每个形状的位置（磅，已换算出组合的缩放）和连接线。
fn drawn(xml: &str) -> Result<Vec<Drawn>, String> {
    let mut reader = Reader::from_str(xml);
    let mut open: Vec<Drawn> = Vec::new();
    let mut done = Vec::new();
    let mut names: Vec<Vec<u8>> = Vec::new();
    // 老版本 Office 用的替身，和正文重复。
    let mut fallback = 0usize;
    while let Ok(event) = reader.read_event() {
        match &event {
            Event::Start(e) | Event::Empty(e) => {
                let name = local_name(e.name().as_ref()).to_vec();
                let is_start = matches!(event, Event::Start(_));
                if name == b"Fallback" && is_start {
                    fallback += 1;
                }
                if fallback > 0 {
                    continue;
                }
                if matches!(name.as_slice(), b"sp" | b"cxnSp" | b"pic" | b"graphicFrame" | b"grpSp") && is_start {
                    open.push(Drawn { tag: name.clone(), ..Drawn::default() });
                } else if let Some(shape) = open.last_mut() {
                    let in_xfrm = names.last().is_some_and(|name| name == b"xfrm");
                    let id = || get_attr(e, b"id").and_then(|id| id.parse().ok());
                    let head = || get_attr(e, b"type").is_some_and(|kind| kind != "none");
                    match name.as_slice() {
                        b"cNvPr" if shape.id == 0 => shape.id = id().unwrap_or_default(),
                        b"xfrm" => {
                            let on = |key: &[u8]| matches!(get_attr(e, key).as_deref(), Some("1" | "true"));
                            shape.rotated = get_attr(e, b"rot").and_then(|rot| rot.parse::<f64>().ok()).unwrap_or_default() / 60_000.0;
                            shape.flip = (on(b"flipH"), on(b"flipV"));
                        }
                        b"off" if in_xfrm => [shape.at[0], shape.at[1]] = numbers(e, [b"x", b"y"]).unwrap_or_default(),
                        b"ext" if in_xfrm => [shape.at[2], shape.at[3]] = numbers(e, [b"cx", b"cy"]).unwrap_or_default(),
                        b"chOff" => [shape.inner[0], shape.inner[1]] = numbers(e, [b"x", b"y"]).unwrap_or_default(),
                        b"chExt" => [shape.inner[2], shape.inner[3]] = numbers(e, [b"cx", b"cy"]).unwrap_or_default(),
                        b"prstGeom" => shape.kind = get_attr(e, b"prst").unwrap_or_default(),
                        b"custGeom" => shape.kind = "freeform".into(),
                        b"stCxn" => shape.ends[0] = id(),
                        b"endCxn" => shape.ends[1] = id(),
                        b"headEnd" => shape.heads.0 = head(),
                        b"tailEnd" => shape.heads.1 = head(),
                        _ => {}
                    }
                }
                if is_start {
                    if names.len() >= MAX_DEPTH {
                        return Err(TOO_DEEP.into());
                    }
                    names.push(name);
                }
            }
            Event::End(e) => {
                let name = e.name();
                let name = local_name(name.as_ref());
                if name == b"Fallback" {
                    fallback = fallback.saturating_sub(1);
                    continue;
                }
                if fallback > 0 {
                    continue;
                }
                names.pop();
                if open.last().is_some_and(|shape| shape.tag == name) {
                    let mut shape = open.pop().unwrap_or_default();
                    for group in open.iter().rev().filter(|group| group.inner[2] > 0.0 && group.inner[3] > 0.0) {
                        for (axis, scale) in [group.at[2] / group.inner[2], group.at[3] / group.inner[3]].into_iter().enumerate() {
                            shape.at[axis] = group.at[axis] + (shape.at[axis] - group.inner[axis]) * scale;
                            shape.at[axis + 2] *= scale;
                        }
                    }
                    shape.at = shape.at.map(|value| value / EMU_PER_POINT);
                    done.push(shape);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(done)
}

impl Drawn {
    /// 没连上形状的那一端在哪。
    fn end(&self, last: bool) -> End {
        let [x, y, w, h] = self.at;
        let (cx, cy) = (x + w / 2.0, y + h / 2.0);
        let side = |flip: bool, size: f64| if flip == last { -size / 2.0 } else { size / 2.0 };
        let (dx, dy) = (side(self.flip.0, w), side(self.flip.1, h));
        let (sin, cos) = self.rotated.to_radians().sin_cos();
        End::Point(cx + dx * cos - dy * sin, cy + dx * sin + dy * cos)
    }
}

/// 一段一行，缩进是级别。
fn body_lines(body: &TextBody) -> Vec<String> {
    body.paragraphs
        .iter()
        .map(|paragraph| {
            let text: String = paragraph
                .content
                .iter()
                .map(|item| match item {
                    TextContent::Run(run) => match run.hyperlink.as_ref().map(|link| &link.target) {
                        Some(pptx::HyperlinkTarget::External(url)) => format!("[{}]({url})", run.text),
                        _ => run.text.clone(),
                    },
                    TextContent::LineBreak => LINE_BREAK.into(),
                    TextContent::Field(field) => field.text.clone(),
                })
                .collect();
            format!("{}{text}", "  ".repeat(paragraph.level as usize))
        })
        .collect()
}

struct Slide<'a> {
    path: String,
    drawn: HashMap<usize, &'a Drawn>,
    /// 有连接线的页按画面列出形状。
    diagram: bool,
    text: String,
    shapes: Vec<Shape>,
    /// 形状的文字，给连接线两端用。
    texts: HashMap<usize, String>,
}

impl Slide<'_> {
    fn add(&mut self, shape: &pptx::Shape, depth: usize) {
        match shape {
            pptx::Shape::AutoShape(shape) => {
                let lines = shape.text_body.as_ref().map(body_lines).unwrap_or_default();
                let text = lines.join("\n");
                let role = shape.placeholder.as_ref().map(|holder| holder.ph_type.as_deref().unwrap_or("body"));
                if role == Some("sldNum") {
                    return;
                }
                self.texts.insert(shape.id as usize, text.trim().to_owned());
                let link = shape.hyperlink.as_ref().and_then(|link| match &link.target {
                    pptx::HyperlinkTarget::External(url) => Some(url.to_string()),
                    pptx::HyperlinkTarget::Internal(_) => None,
                });
                if role.is_none() && self.diagram {
                    self.push(shape.id, "", depth, text, link);
                    return;
                }
                // 空占位符要列出来，好往里填；空的装饰形状不列。
                if text.trim().is_empty() && role.is_none() {
                    return;
                }
                let what = role.map_or_else(|| self.area(shape.id), str::to_owned);
                let _ = write!(self.text, "{}/shape[@id={}] {what}", self.path, shape.id);
                if text.trim().is_empty() {
                    self.text += " (empty)\n";
                } else {
                    for line in lines {
                        let _ = write!(self.text, "\n  {line}");
                    }
                    self.text.push('\n');
                }
                if let Some(link) = link {
                    let _ = writeln!(self.text, "  link {link}");
                }
            }
            pptx::Shape::Picture(picture) => {
                let alt = picture.alt_text.clone().unwrap_or_default();
                if self.diagram {
                    self.push(picture.id, "picture", depth, alt, None);
                } else {
                    let _ = writeln!(self.text, "[picture{}{alt}] {}", if alt.is_empty() { "" } else { ": " }, self.area(picture.id));
                }
            }
            pptx::Shape::Group(group) => {
                if self.diagram {
                    self.push(group.id, "group", depth, String::new(), None);
                }
                for child in &group.children {
                    self.add(child, depth + 1);
                }
            }
            pptx::Shape::GraphicFrame(frame) => match &frame.content {
                GraphicContent::Table(table) => {
                    let _ = writeln!(self.text, "Table {}", self.area(frame.id));
                    for (index, row) in table.rows.iter().enumerate() {
                        let cells: Vec<String> = row
                            .cells
                            .iter()
                            .map(|cell| {
                                if cell.h_merge || cell.v_merge {
                                    return "(merged)".into();
                                }
                                cell.text_body.as_ref().map(body_lines).unwrap_or_default().join(LINE_BREAK)
                            })
                            .collect();
                        let _ = writeln!(self.text, "  {}: {}", index + 1, cells.join(" | "));
                    }
                }
                GraphicContent::Text(lines) => {
                    let _ = writeln!(self.text, "Chart or diagram {}, its text only: {}", self.area(frame.id), lines.join(" | "));
                }
                GraphicContent::OleObject(object) => {
                    let kind = object.prog_id.as_deref().unwrap_or("object");
                    let _ = writeln!(self.text, "Embedded {kind} {}, not read", self.area(frame.id));
                }
                GraphicContent::Unknown => {
                    let _ = writeln!(self.text, "Unsupported graphic {}", self.area(frame.id));
                }
            },
            pptx::Shape::Connector(_) => {}
        }
    }

    fn area(&self, id: u32) -> String {
        super::area(self.drawn.get(&(id as usize)).map(|drawn| drawn.at).unwrap_or_default())
    }

    fn push(&mut self, id: u32, kind: &str, depth: usize, text: String, link: Option<String>) {
        let id = id as usize;
        let drawn = self.drawn.get(&id).copied().cloned().unwrap_or_default();
        let kind = match (kind, drawn.kind.as_str()) {
            ("", "") => "text",
            ("", kind) => kind,
            (kind, _) => kind,
        };
        self.shapes.push(Shape { ids: vec![id], kind: kind.into(), at: drawn.at, depth, text, label: None, rotated: drawn.rotated, link, group: None });
    }
}

fn slides(document: &office_oxide::Document, package: &mut Package) -> Result<Document, String> {
    let Some(deck) = document.as_pptx() else { return Err("it is not a PowerPoint file".into()) };
    let paths = targets(package, "ppt", "presentation.xml")?;
    let mut sections = Vec::new();
    let mut notes = Vec::new();
    for (index, slide) in deck.slides.iter().enumerate() {
        let path = format!("/slide[{}]", index + 1);
        let xml = match deck.presentation.slides.get(index).and_then(|slide| paths.get(&slide.rel_id)) {
            Some(path) => part(package, path)?.unwrap_or_default(),
            None => String::new(),
        };
        let all = drawn(&xml)?;
        let links: Vec<&Drawn> = all.iter().filter(|shape| shape.tag == b"cxnSp").collect();
        let mut page = Slide {
            path: path.clone(),
            drawn: all.iter().map(|shape| (shape.id, shape)).collect(),
            diagram: !links.is_empty(),
            text: String::new(),
            shapes: Vec::new(),
            texts: HashMap::new(),
        };
        for shape in &slide.shapes {
            page.add(shape, 0);
        }
        let end = |link: &Drawn, last: bool| match link.ends[usize::from(last)] {
            Some(id) => End::Shape(id, page.texts.get(&id).cloned().unwrap_or_default()),
            None => link.end(last),
        };
        let links = links.into_iter().map(|link| Link { id: link.id, from: end(link, false), to: end(link, true), heads: link.heads, text: String::new(), label: None }).collect();
        let mut after = String::new();
        if let Some(body) = &slide.notes {
            let lines: Vec<String> = body_lines(body).into_iter().filter(|line| !line.trim().is_empty()).collect();
            if !lines.is_empty() {
                let _ = writeln!(after, "Speaker notes:\n  {}", lines.join("\n  "));
            }
        }
        for comment in slide.comments() {
            let by = comment.author.as_ref().map(|author| format!(" by {author}")).unwrap_or_default();
            let _ = writeln!(after, "[comment{by}: {}]", flat(&comment.text));
        }
        if let Some(error) = &slide.parse_error {
            notes.push(format!("{path} could not be read: {error}."));
        }
        let title = slide.shapes.iter().find_map(|shape| match shape {
            pptx::Shape::AutoShape(shape) if matches!(shape.placeholder.as_ref()?.ph_type.as_deref(), Some("title" | "ctrTitle")) => page.texts.get(&(shape.id as usize)),
            _ => None,
        });
        let mut at = path;
        if let Some(title) = title.filter(|title| !title.is_empty()) {
            let _ = write!(at, " {}", flat(title));
        }
        if slide.hidden {
            at += " (hidden)";
        }
        let mut blocks = vec![Block::Text(page.text)];
        if page.diagram {
            blocks.push(Block::Shapes { shapes: page.shapes, links });
        }
        blocks.push(Block::Text(after));
        sections.push(Section { at: Some(at), blocks });
    }
    let size = deck.presentation.slide_size.as_ref().map(|size| format!(", {:.0}x{:.0} pt", size.cx as f64 / EMU_PER_POINT, size.cy as f64 / EMU_PER_POINT));
    Ok(Document {
        about: format!("PPTX, {}{}", plural(deck.slides.len(), "slide"), size.unwrap_or_default()),
        origin: "/slide[n]/shape[@id=m] are berth_office paths; #m on a slide is its shape[@id=m]. One line is one paragraph, indented by level. \
                 Tables, notes and arrows cannot be changed with it."
            .into(),
        truncated: false,
        notes,
        sections,
    })
}

fn old_slides(document: &office_oxide::Document) -> Result<Document, String> {
    let ir = document.to_ir();
    let sections: Vec<Section> = ir
        .sections
        .iter()
        .enumerate()
        .map(|(index, slide)| {
            let mut text = Prose::of(&slide.elements, false);
            let notes = slide.speaker_notes.as_ref().map(|notes| Prose::of(notes, false)).unwrap_or_default();
            if !notes.is_empty() {
                let _ = writeln!(text, "Speaker notes:\n{}", notes.trim_end());
            }
            section(format!("Slide {}{}", index + 1, if slide.hidden { " (hidden)" } else { "" }), text)
        })
        .collect();
    Ok(Document {
        about: format!("PPT, {}", plural(sections.len(), "slide")),
        origin: "berth_office cannot change this old format.".into(),
        notes: ir.metadata.warnings,
        truncated: ir.metadata.text_truncated,
        sections,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::office::{self, zip_io::write_new_zip_atomic, OfficeEditOp};
    use crate::reading::write;

    const TYPES: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

    /// 只含给定部件的最小文件；`rels` 是主文档的关系（编号、类型、目标）。
    fn file(dir: &Path, name: &str, main: &str, rels: &[(&str, &str, &str)], parts: &[(&str, &str)]) -> std::path::PathBuf {
        let list = |rels: &[(&str, &str, &str)]| {
            let rels: String = rels.iter().map(|(id, kind, target)| format!(r#"<Relationship Id="{id}" Type="{TYPES}/{kind}" Target="{target}"/>"#)).collect();
            format!(r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{rels}</Relationships>"#)
        };
        let names = [
            ("w", "http://schemas.openxmlformats.org/wordprocessingml/2006/main"),
            ("p", "http://schemas.openxmlformats.org/presentationml/2006/main"),
            ("a", "http://schemas.openxmlformats.org/drawingml/2006/main"),
            ("r", TYPES),
        ];
        let names: String = names.iter().map(|(prefix, uri)| format!(r#" xmlns:{prefix}="{uri}""#)).collect();
        let (folder, file) = main.split_once('/').unwrap();
        let mut entries: BTreeMap<String, Vec<u8>> = parts.iter().map(|(name, xml)| ((*name).to_owned(), xml.replacen(" NS", &names, 1).into_bytes())).collect();
        let kinds = [
            ("word/document.xml", "wordprocessingml.document.main"),
            ("xl/workbook.xml", "spreadsheetml.sheet.main"),
            ("ppt/presentation.xml", "presentationml.presentation.main"),
            ("word/numbering.xml", "wordprocessingml.numbering"),
            ("word/comments.xml", "wordprocessingml.comments"),
            ("xl/styles.xml", "spreadsheetml.styles"),
            ("xl/worksheets/sheet1.xml", "spreadsheetml.worksheet"),
            ("xl/worksheets/sheet2.xml", "spreadsheetml.worksheet"),
            ("ppt/slides/slide1.xml", "presentationml.slide"),
        ];
        let kinds: String = kinds
            .iter()
            .filter(|(part, _)| entries.contains_key(*part))
            .map(|(part, kind)| format!(r#"<Override PartName="/{part}" ContentType="application/vnd.openxmlformats-officedocument.{kind}+xml"/>"#))
            .collect();
        let types = format!(
            r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>{kinds}</Types>"#
        );
        entries.insert("[Content_Types].xml".into(), types.into_bytes());
        entries.insert("_rels/.rels".into(), list(&[("rId1", "officeDocument", main)]).into_bytes());
        entries.insert(format!("{folder}/_rels/{file}.rels"), list(rels).into_bytes());
        let path = dir.join(name);
        write_new_zip_atomic(&path, &entries).unwrap();
        path
    }

    fn text(path: &Path, limit: usize) -> String {
        write(parse(path, std::fs::read(path).unwrap(), limit).unwrap(), limit).0
    }

    fn body(path: &Path) -> String {
        text(path, 100_000).split_once("\n\n").unwrap().1.to_owned()
    }

    fn set(path: &Path, target: &str, text: &str) {
        let op = OfficeEditOp::SetText { path: target.into(), text: text.into(), format: None };
        office::edit(path, &[op]).unwrap();
    }

    #[test]
    fn word_lines_carry_the_path_that_changes_them() {
        let dir = tempfile::tempdir().unwrap();
        let numbering = r#"<w:numbering NS><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/><w:lvlText w:val="第%1条"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2)"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>"#;
        let comments = r#"<w:comments NS><w:comment w:id="0" w:author="赵六"><w:p><w:r><w:t>请核实</w:t></w:r></w:p></w:comment></w:comments>"#;
        let item = |level: u8, text: &str| format!(r#"<w:p><w:pPr><w:numPr><w:ilvl w:val="{level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"#);
        let document = [
            r#"<w:document NS><w:body><w:p/><w:p><w:r><w:t>开头 a &amp; b</w:t></w:r></w:p><w:p><w:pPr/></w:p>"#,
            // 内容控件里的段落不算 /body/p[n]
            r#"<w:sdt><w:sdtContent><w:p><w:r><w:t>目录</w:t></w:r></w:p></w:sdtContent></w:sdt>"#,
            r#"<w:p><w:r><w:t>共 </w:t></w:r><w:del w:id="1" w:author="王五"><w:r><w:delText>100</w:delText></w:r></w:del>"#,
            r#"<w:ins w:id="2" w:author="李四"><w:r><w:t>120</w:t></w:r></w:ins>"#,
            r#"<w:commentRangeStart w:id="0"/><w:r><w:t> 万</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>"#,
            &item(0, "甲"),
            &item(1, "细则"),
            &item(0, "乙"),
            r#"<w:tbl><w:tr><w:tc><w:p><w:r><w:t>格</w:t></w:r></w:p><w:p><w:r><w:t>二</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>"#,
            r#"<w:p><w:r><w:t>结尾</w:t></w:r></w:p></w:body></w:document>"#,
        ]
        .concat();
        let rels = [("rId1", "numbering", "numbering.xml"), ("rId2", "comments", "comments.xml")];
        let path = file(dir.path(), "a.docx", "word/document.xml", &rels, &[("word/document.xml", &document), ("word/numbering.xml", numbering), ("word/comments.xml", comments)]);
        assert_eq!(
            body(&path),
            "/body/p[2] 开头 a & b\n\
             目录\n\
             /body/p[4] 共 [deleted by 王五: 100][inserted by 李四: 120][comment 0 starts] 万[comment 0]\n\
             /body/p[5] 第一条 甲\n\
             /body/p[6] 1) 细则\n\
             /body/p[7] 第二条 乙\n\
             /body/tbl[1]/tr[1]/tc[1] 格 ⏎ 二 | tc[2]\n\
             /body/p[8] 结尾\n\
             --- Footnotes and comments ---\n\
             [comment 0 by 赵六] 请核实\n"
        );
        for (target, new) in [("/body/p[8]", "新结尾"), ("/body/tbl[1]/tr[1]/tc[2]", "填上"), ("/body/p[5]", "丙")] {
            set(&path, target, new);
        }
        let after = body(&path);
        assert!(after.contains("/body/p[8] 新结尾\n") && after.contains("格 ⏎ 二 | tc[2] 填上\n") && after.contains("第一条 丙\n"), "{after}");
    }

    #[test]
    fn sheets_show_values_with_formulas_and_say_where_they_stop() {
        let dir = tempfile::tempdir().unwrap();
        let workbook = r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="销售" sheetId="1" r:id="rId1"/><sheet name="底稿" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>"#;
        let styles = r#"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="9" applyNumberFormat="1"/></cellXfs></styleSheet>"#;
        let sheet = |rows: &str| format!(r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="3" max="4" hidden="1"/></cols><sheetData>{rows}</sheetData></worksheet>"#);
        let first = sheet(concat!(
            r#"<row r="1"><c r="A1" t="inlineStr"><is><t>007</t></is></c><c r="B1"><v>2</v></c><c r="C1"><f>B1*2</f><v>4</v></c><c r="D1"><f>B1*3</f><v></v></c></row>"#,
            r#"<row r="2" hidden="1"><c r="A2" s="1"><v>0.153</v></c><c r="B2" s="1"><v>0.5</v></c></row>"#,
            r#"<row r="9"><c r="A9" t="inlineStr"><is><t>最后</t></is></c></row>"#,
        ));
        let second = sheet(r#"<row r="1"><c r="A1"><v>77</v></c></row>"#);
        let rels = [("rId1", "worksheet", "worksheets/sheet1.xml"), ("rId2", "worksheet", "worksheets/sheet2.xml"), ("rId3", "styles", "styles.xml")];
        let parts = [("xl/workbook.xml", workbook), ("xl/styles.xml", styles), ("xl/worksheets/sheet1.xml", &first), ("xl/worksheets/sheet2.xml", &second)];
        let path = file(dir.path(), "a.xlsx", "xl/workbook.xml", &rels, &parts);
        assert_eq!(
            body(&path),
            "--- /sheet[销售] ---\nHidden columns: C-D\n\
             A1 \"007\" | B1 2 | C1 4 (=B1*2) | D1 (=B1*3, no saved value)\n\
             (hidden row) A2 15% [0.153] | B2 50%\n\
             A9 最后\n\
             --- /sheet[底稿] (hidden) ---\nHidden columns: C-D\nA1 77\n"
        );
        let before = text(&path, 100_000);
        set(&path, "/sheet[销售]/cell[A9]", "改了");
        assert!(body(&path).contains("A9 改了\n"));
        assert!(!before.contains("may be old") && text(&path, 100_000).contains("may be old"));

        let cut = text(&path, 100);
        assert!(cut.contains("/sheet[销售] stops before row 2 of 9; not shown at all: /sheet[底稿]."), "{cut}");
    }

    #[test]
    fn slides_show_who_the_arrows_join_and_where_grouped_shapes_really_are() {
        let dir = tempfile::tempdir().unwrap();
        let shape = |id: u8, kind: &str, x: u32, text: &str| format!(
            r#"<p:sp><p:nvSpPr><p:cNvPr id="{id}" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="{x}" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="{kind}"/></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"#
        );
        let line = |id: u8, ends: &str| format!(
            r#"<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="{id}" name="l"/><p:cNvCxnSpPr>{ends}</p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm flipH="1"><a:off x="0" y="0"/><a:ext cx="254000" cy="127000"/></a:xfrm><a:prstGeom prst="line"/><a:ln><a:tailEnd type="triangle"/></a:ln></p:spPr></p:cxnSp>"#
        );
        let slide = format!(
            r#"<p:sld NS><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{}{}<p:grpSp><p:nvGrpSpPr><p:cNvPr id="9" name="g"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1270000" y="1270000"/><a:ext cx="508000" cy="508000"/><a:chOff x="0" y="0"/><a:chExt cx="254000" cy="254000"/></a:xfrm></p:grpSpPr>{}</p:grpSp>{}{}</p:spTree></p:cSld></p:sld>"#,
            shape(2, "rect", 0, "提交"),
            shape(3, "diamond", 635_000, "通过？"),
            shape(4, "rect", 127_000, "组里"),
            line(5, r#"<a:stCxn id="2" idx="3"/><a:endCxn id="3" idx="1"/>"#),
            line(6, ""),
        );
        let deck = r#"<p:presentation NS><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>"#;
        let path = file(dir.path(), "a.pptx", "ppt/presentation.xml", &[("rId1", "slide", "slides/slide1.xml")], &[("ppt/presentation.xml", deck), ("ppt/slides/slide1.xml", &slide)]);
        assert_eq!(
            body(&path),
            "--- /slide[1] ---\n\
             #2 rect [0,0,10,10] \"提交\"\n\
             #3 diamond [50,0,10,10] \"通过？\"\n\
             #9 group [100,100,40,40]\n  \
               #4 rect [120,100,20,20] \"组里\"\n\
             \nArrows:\n\
             #5 #2 \"提交\" -> #3 \"通过？\"\n\
             #6 (20,0) -> (0,10)\n"
        );
        set(&path, "/slide[1]/shape[@id=3]", "批准？");
        assert!(body(&path).contains("-> #3 \"批准？\""));
    }

    #[test]
    fn unreadable_files_say_why_and_broken_ones_keep_what_is_left() {
        let read = |name: &str, bytes: &[u8]| parse(Path::new(name), bytes.to_vec(), 1_000).unwrap_err();
        assert!(read("a.docx", b"not a zip").contains("damaged"));
        assert!(read("a.xlsx", &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]).contains("password"));
        for name in ["a.doc", "a.xls", "a.ppt", "a.pptx", "a.docx"] {
            read(name, b"");
            read(name, &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]);
        }
        let dir = tempfile::tempdir().unwrap();
        let cut = r#"<w:document NS><w:body><w:p><w:r><w:t>还在</w:t></w:r></w:p><w:p><w:r><w:t"#;
        let path = file(dir.path(), "a.docx", "word/document.xml", &[], &[("word/document.xml", cut)]);
        let shown = text(&path, 1_000);
        assert!(shown.contains("The file is damaged") && !shown.contains("size limit") && shown.contains("/body/p[1] 还在"), "{shown}");
    }

    /// 栈溢出接不住，会带走整个进程：这条测试坏了就是进程没了。
    #[test]
    fn deep_nesting_is_refused_or_cut_but_never_overflows_the_stack() {
        let dir = tempfile::tempdir().unwrap();
        let nest = |open: &str, close: &str, depth: usize| format!("{}{}", open.repeat(depth), close.repeat(depth));
        let paragraph = "<w:p><w:r><w:t>x</w:t></w:r></w:p>";
        for (open, close) in [
            ("<w:tbl><w:tr><w:tc>", "</w:tc></w:tr></w:tbl>"),
            ("<w:sdt><w:sdtContent>", "</w:sdtContent></w:sdt>"),
            ("<w:p><w:r><w:pict><w:txbxContent>", "</w:txbxContent></w:pict></w:r></w:p>"),
            ("<w:p><w:ins>", "</w:ins></w:p>"),
        ] {
            for depth in [90, 240, 60_000] {
                let xml = format!("<w:document NS><w:body>{paragraph}{}</w:body></w:document>", nest(open, close, depth));
                let path = file(dir.path(), "deep.docx", "word/document.xml", &[], &[("word/document.xml", &xml)]);
                let read = parse(&path, std::fs::read(&path).unwrap(), 100_000);
                assert_eq!(read.is_err(), depth == 60_000, "{open} {depth}: {read:?}");
            }
        }
        let group = nest("<p:grpSp><p:nvGrpSpPr><p:cNvPr id=\"3\" name=\"g\"/></p:nvGrpSpPr><p:grpSpPr/>", "</p:grpSp>", 60_000);
        let slide = format!("<p:sld NS><p:cSld><p:spTree>{group}</p:spTree></p:cSld></p:sld>");
        let deck = r#"<p:presentation NS><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>"#;
        let path = file(dir.path(), "a.pptx", "ppt/presentation.xml", &[("rId1", "slide", "slides/slide1.xml")], &[("ppt/presentation.xml", deck), ("ppt/slides/slide1.xml", &slide)]);
        assert_eq!(parse(&path, std::fs::read(&path).unwrap(), 1_000), Err(TOO_DEEP.into()));
    }

    /// 几 KB 的文件不许变出几 GB：很多格引用同一段长文字，很多页引用同一个部件。
    #[test]
    fn small_files_that_repeat_one_part_are_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let main = r#"xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main""#;
        let workbook = format!(r#"<workbook {main} xmlns:r="{TYPES}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>"#);
        let shared = format!("<sst {main}><si><t>{}</t></si></sst>", "长".repeat(300_000));
        let cells: String = (1..=5_000).map(|column| format!(r#"<c r="{}1" t="s"><v>0</v></c>"#, col_index_to_letters(column))).collect();
        let sheet = format!(r#"<worksheet {main}><sheetData><row r="1">{cells}</row></sheetData></worksheet>"#);
        let rels = [("rId1", "worksheet", "worksheets/sheet1.xml"), ("rId2", "sharedStrings", "sharedStrings.xml")];
        let parts = [("xl/workbook.xml", workbook.as_str()), ("xl/sharedStrings.xml", &shared), ("xl/worksheets/sheet1.xml", &sheet)];
        let path = file(dir.path(), "a.xlsx", "xl/workbook.xml", &rels, &parts);
        let started = std::time::Instant::now();
        assert!(text(&path, 2_000_000).contains("stops before row 1 of 1"));

        let mut package = Package { zip: ZipArchive::new(Cursor::new(std::fs::read(&path).unwrap().into())).unwrap(), left: 1_500_000 };
        assert!(part(&mut package, "xl/sharedStrings.xml").is_ok());
        assert!(part(&mut package, "xl/sharedStrings.xml").unwrap_err().contains("too large"));
        assert!(started.elapsed().as_secs() < 20);
    }
}
