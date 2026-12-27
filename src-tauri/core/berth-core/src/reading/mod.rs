//! 给 Agent 读的文字版：各种格式先解析成同一种结构（[`Document`]），再由 [`write`] 一处写成文字并算出概要。
//!
//! 加一种格式只加一个产出 [`Document`] 的函数；换输出格式只改 [`write`]。文字版存在哪、何时失效见
//! `workspace_state/extract.rs`。

pub(crate) mod drawing;
pub(crate) mod office;
pub(crate) mod web;

use std::fmt::Write;

use serde_json::Value;

/// 单份文字版的正文上限；超过时截断并注明。
pub(crate) const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const TRUNCATED_SUFFIX: &str = "\n[… truncated by Berth …]";

#[derive(Debug, Default, PartialEq)]
pub(crate) struct Document {
    /// 是什么，如 `PDF, 12 pages`。
    pub about: String,
    /// 编号对应原文件哪里、怎么改；只写在文件开头。
    pub origin: String,
    /// 内容缺了什么、哪里不能全信。
    pub notes: Vec<String>,
    /// 来源给的就不全。
    pub truncated: bool,
    pub sections: Vec<Section>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Section {
    /// 能回到原处的位置，如 `Page 3`。
    pub at: Option<String>,
    pub blocks: Vec<Block>,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Block {
    Text(String),
    Shapes { shapes: Vec<Shape>, links: Vec<Link> },
    Elements(Vec<Element>),
    Clip(Clip),
}

/// 界面上的一处内容；`kind` 为空就只是文字。
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Element {
    /// 操作时用的编号，如 `e12`。
    pub id: Option<String>,
    pub kind: String,
    pub text: String,
    /// 输入框里现在的值。
    pub value: Option<String>,
    /// 勾选、禁用等状态。
    pub facts: Vec<String>,
    pub layout: Layout,
    pub children: Vec<Element>,
}

/// `children` 怎么排。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) enum Layout {
    /// 各占一行，缩进在下面。
    #[default]
    Nested,
    /// 写在同一行，如一句话里的链接。
    Flow,
    /// 写在同一行、分格，如表格的一行。
    Cells,
    /// 一长串同类的，只写编号和名字。
    Names,
}

/// 一段音频或视频。
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Clip {
    pub id: Option<String>,
    pub kind: String,
    pub title: String,
    /// 时长与此刻放到的位置，秒；直播没有时长。
    pub length: Option<f64>,
    pub live: bool,
    pub at: f64,
    pub paused: bool,
    /// 字幕的名字与每句的开始时间。
    pub subtitles: Option<(String, Vec<(f64, String)>)>,
    /// 还有哪些字幕没有写出来。
    pub other_subtitles: Vec<String>,
}

/// 一个图形；按阅读顺序排，里面的图形紧跟在后、`depth` 加一。
#[derive(Debug, PartialEq)]
pub(crate) struct Shape {
    /// 在原文件里的编号；合并成一行的笔画有多个。
    pub ids: Vec<usize>,
    pub kind: String,
    /// 左、上、宽、高。
    pub at: [f64; 4],
    pub depth: usize,
    pub text: String,
    /// 文字在原文件里另是一个元素时，它的编号。
    pub label: Option<usize>,
    /// 顺时针角度。
    pub rotated: f64,
    pub link: Option<String>,
    pub group: Option<usize>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Link {
    pub id: usize,
    pub from: End,
    pub to: End,
    /// 起点、终点有没有箭头。
    pub heads: (bool, bool),
    pub text: String,
    /// 同 [`Shape::label`]。
    pub label: Option<usize>,
}

#[derive(Debug, PartialEq)]
pub(crate) enum End {
    /// 编号与它的文字。
    Shape(usize, String),
    Point(f64, f64),
}

/// 文字版的概要。
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Summary {
    pub about: String,
    pub notes: Vec<String>,
    pub truncated: bool,
    /// 开头的说明占几行。
    pub header_lines: usize,
    /// 有位置的各段从第几行开始（从 1 数）。
    pub sections: Vec<usize>,
    /// 各段的位置，与 `sections` 一一对应。
    pub titles: Vec<String>,
}

/// 写成文字版。正文超过 `limit` 字节时截断。
pub(crate) fn write(document: Document, limit: usize) -> (String, Summary) {
    let mut body = String::new();
    // `line` 是 `counted` 处的行号。
    let (mut starts, mut line, mut counted) = (Vec::new(), 1, 0);
    let mut has_shapes = false;
    for section in &document.sections {
        if let Some(at) = &section.at {
            if !body.is_empty() && !body.ends_with('\n') {
                body.push('\n');
            }
            line += body[counted..].matches('\n').count();
            counted = body.len();
            let _ = writeln!(body, "--- {at} ---");
            starts.push((line, body.len(), at.clone()));
        }
        for block in &section.blocks {
            match block {
                Block::Text(text) => body += text,
                Block::Shapes { shapes, links } => {
                    has_shapes = true;
                    write_shapes(&mut body, shapes, links);
                }
                Block::Elements(elements) => write_elements(&mut body, elements, 0),
                Block::Clip(clip) => write_clip(&mut body, clip),
            }
        }
    }
    let (body, cut) = truncate_text(body, limit);
    let truncated = document.truncated || cut;

    let mut header = format!("{}.\n", document.about);
    if truncated {
        header += "Cut at the size limit: the end is missing.\n";
    }
    for note in document.notes.iter().chain(Some(&document.origin).filter(|text| !text.is_empty())) {
        header += note;
        header.push('\n');
    }
    if has_shapes {
        header += "[x,y,width,height]; y grows downward; indented = drawn inside.\n";
    }
    if !body.is_empty() {
        header.push('\n');
    }
    let header_lines = header.lines().count();
    // 标记行被截掉的段不列。
    let kept = body.len() - if cut { TRUNCATED_SUFFIX.len() } else { 0 };
    let kept = starts.into_iter().filter(|(_, end, _)| *end <= kept);
    let (sections, titles) = kept.map(|(line, _, at)| (line + header_lines, at)).unzip();
    (header + &body, Summary { about: document.about, notes: document.notes, truncated, header_lines, sections, titles })
}

fn write_elements(out: &mut String, elements: &[Element], depth: usize) {
    for element in elements {
        *out += &"  ".repeat(depth);
        *out += &element_line(element);
        out.push('\n');
        if element.layout == Layout::Nested {
            write_elements(out, &element.children, depth + 1);
        }
    }
}

/// 一处内容写在一行里的样子；缩进在下面的不算。
fn element_line(element: &Element) -> String {
    let mut parts: Vec<String> = element.id.iter().map(|id| format!("@{id}")).collect();
    let plain = element.kind.is_empty() || element.kind.starts_with(['#', '-']);
    if !element.kind.is_empty() {
        parts.push(element.kind.clone());
    }
    if !element.text.is_empty() {
        parts.push(if plain { one_line(&element.text) } else { quoted(&element.text) });
    }
    if let Some(value) = &element.value {
        parts.push(format!("= {}", quoted(value)));
    }
    if !element.facts.is_empty() {
        parts.push(format!("[{}]", element.facts.join(", ")));
    }
    let mut line = parts.join(" ");
    if element.layout == Layout::Nested || element.children.is_empty() {
        return line;
    }
    let children: Vec<String> = element
        .children
        .iter()
        .map(|child| match (&child.id, element.layout) {
            (Some(id), Layout::Names) => {
                let facts = if child.facts.is_empty() { String::new() } else { format!(" [{}]", child.facts.join(", ")) };
                format!("@{id} {}{facts}", one_line(&child.text))
            }
            _ => element_line(child),
        })
        .collect();
    if !line.is_empty() {
        line += if plain { " " } else { ": " };
    }
    line + &children.join(match element.layout {
        Layout::Cells => " | ",
        Layout::Names => ", ",
        _ => " ",
    })
}

fn write_clip(out: &mut String, clip: &Clip) {
    if let Some(id) = &clip.id {
        *out += &format!("@{id} ");
    }
    *out += &clip.kind;
    if !clip.title.is_empty() {
        *out += &format!(" {}", quoted(&clip.title));
    }
    *out += &match clip.length {
        Some(length) => format!(", {} long", clock(length)),
        None if clip.live => ", live".into(),
        None => ", length unknown (not loaded yet)".into(),
    };
    *out += &format!(", {} at {}", if clip.paused { "paused" } else { "playing" }, clock(clip.at));
    match &clip.subtitles {
        None => *out += ". It has no subtitles.\n",
        Some((name, lines)) if lines.is_empty() => {
            let _ = writeln!(out, ". Subtitles {} could not be loaded.", quoted(name));
        }
        Some((name, lines)) => {
            let _ = writeln!(out, ". Subtitles {}:", quoted(name));
            for (at, text) in lines {
                let _ = writeln!(out, "[{}] {}", clock(*at), one_line(text));
            }
        }
    }
    if !clip.other_subtitles.is_empty() {
        let _ = writeln!(out, "Other subtitles: {}.", clip.other_subtitles.join(", "));
    }
}

/// `3725.4` → `1:02:05`。
fn clock(seconds: f64) -> String {
    let total = seconds as u64;
    let (hours, minutes, seconds) = (total / 3600, total / 60 % 60, total % 60);
    if hours > 0 { format!("{hours}:{minutes:02}:{seconds:02}") } else { format!("{minutes}:{seconds:02}") }
}

fn write_shapes(out: &mut String, shapes: &[Shape], links: &[Link]) {
    for shape in shapes {
        *out += &"  ".repeat(shape.depth);
        let _ = match shape.ids.as_slice() {
            [id] => write!(out, "#{id} {} {}", shape.kind, area(shape.at)),
            ids => {
                let shown: Vec<String> = ids.iter().take(3).map(|id| format!("#{id}")).collect();
                let more = if ids.len() > 3 { ", ..." } else { "" };
                write!(out, "{} {}s {} ({}{more})", ids.len(), shape.kind, area(shape.at), shown.join(", "))
            }
        };
        if !shape.text.is_empty() {
            let _ = write!(out, " {}{}", quoted(&shape.text), label(shape.label));
        }
        if shape.rotated.abs() >= 1.0 {
            let _ = write!(out, " rotated {:.0}°", shape.rotated);
        }
        if let Some(link) = &shape.link {
            let _ = write!(out, " link {link}");
        }
        if let Some(group) = shape.group {
            let _ = write!(out, " group {group}");
        }
        out.push('\n');
    }
    if !links.is_empty() {
        *out += "\nArrows:\n";
    }
    let end = |end: &End| match end {
        End::Shape(id, text) if text.is_empty() => format!("#{id}"),
        End::Shape(id, text) => format!("#{id} {}", quoted(text)),
        End::Point(x, y) => format!("({x:.0},{y:.0})"),
    };
    for link in links {
        let sign = match link.heads {
            (true, true) => "<->",
            (true, false) => "<-",
            (false, true) => "->",
            (false, false) => "--",
        };
        let _ = write!(out, "#{} {} {sign} {}", link.id, end(&link.from), end(&link.to));
        if !link.text.is_empty() {
            let _ = write!(out, " labelled {}{}", quoted(&link.text), label(link.label));
        }
        out.push('\n');
    }
}

fn label(id: Option<usize>) -> String {
    id.map(|id| format!(" (text #{id})")).unwrap_or_default()
}

fn area([x, y, w, h]: [f64; 4]) -> String {
    format!("[{x:.0},{y:.0},{w:.0},{h:.0}]")
}

/// 多行文字压成一行，一个图形、一处内容只占一行。
fn one_line(text: &str) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    lines.join(" / ")
}

fn quoted(text: &str) -> String {
    Value::from(one_line(text)).to_string()
}

/// 在 [`write`] 或原样写出的文字里找选中的文字，返回起止行号。只比较字母数字（大写化同时拆开 ﬁ
/// 这类连字），所以断行、连字符、Markdown 标记都不影响；开头的说明和位置标记不是正文，跳过。
/// `within` 是所在段的行范围，优先在里面找；找不到或有多处都返回 `None`，不猜。
pub(crate) fn locate(
    text: &str,
    summary: &Summary,
    wanted: &str,
    within: Option<(usize, usize)>,
) -> Option<(usize, usize)> {
    fn fold(text: &str) -> impl Iterator<Item = char> + '_ {
        text.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_uppercase)
    }
    let needle: String = fold(wanted).collect();
    if needle.is_empty() {
        return None;
    }
    let mut folded = String::with_capacity(text.len());
    let mut starts = Vec::new();
    for (index, line) in text.lines().enumerate() {
        starts.push(folded.len());
        if index >= summary.header_lines && summary.sections.binary_search(&(index + 1)).is_err() {
            folded.extend(fold(line));
        }
    }
    let line_at = |offset: usize| starts.partition_point(|start| *start <= offset);
    let hits: Vec<_> = folded
        .match_indices(&needle)
        .map(|(at, _)| (line_at(at), line_at(at + needle.len() - 1)))
        .collect();
    let inside: Vec<_> = hits
        .iter()
        .filter(|(line, _)| within.is_some_and(|(from, to)| (from..to).contains(line)))
        .collect();
    match (inside.as_slice(), hits.as_slice()) {
        ([hit], _) => Some(**hit),
        ([], [hit]) => Some(*hit),
        _ => None,
    }
}

/// 截到 `limit` 字节以内并注明，不切开字符。
pub(crate) fn truncate_text(mut text: String, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text, false);
    }
    let mut end = limit.saturating_sub(TRUNCATED_SUFFIX.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text.push_str(TRUNCATED_SUFFIX);
    (text, true)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn section(at: Option<&str>, text: &str) -> Section {
        Section { at: at.map(str::to_owned), blocks: vec![Block::Text(text.into())] }
    }

    /// 段的行号指向它的标记行；说明写在最前面，不管段里是文字还是图形。
    #[test]
    fn sections_are_marked_and_found_the_same_way_for_every_kind_of_block() {
        let shape = Shape { ids: vec![4], kind: "box".into(), at: [1.0, 2.0, 3.0, 4.0], depth: 0, text: "c".into(), label: None, rotated: 0.0, link: None, group: None };
        let document = Document {
            about: "Thing".into(),
            origin: "Edit there.".into(),
            notes: vec!["Careful.".into()],
            truncated: false,
            sections: vec![
                section(Some("Page 1"), "a\nb"),
                section(Some("Page 2"), ""),
                Section { at: Some("Page 3".into()), blocks: vec![Block::Shapes { shapes: vec![shape], links: vec![] }] },
            ],
        };
        let (text, summary) = write(document, 1_000);
        assert_eq!(
            text,
            "Thing.\nCareful.\nEdit there.\n[x,y,width,height]; y grows downward; indented = drawn inside.\n\n\
             --- Page 1 ---\na\nb\n--- Page 2 ---\n--- Page 3 ---\n#4 box [1,2,3,4] \"c\"\n"
        );
        let lines: Vec<_> = text.lines().collect();
        let marks: Vec<_> = summary.sections.iter().map(|line| lines[line - 1]).collect();
        assert_eq!(marks, ["--- Page 1 ---", "--- Page 2 ---", "--- Page 3 ---"]);
        assert_eq!(summary.notes, ["Careful."]);
        assert!(!summary.truncated);
    }

    #[test]
    fn what_is_cut_is_said_at_the_top_and_its_sections_are_not_listed() {
        let document = Document {
            about: "Thing".into(),
            sections: vec![section(Some("Page 1"), &"界".repeat(40)), section(Some("Page 2"), "x")],
            ..Document::default()
        };
        let (text, summary) = write(document, 80);
        assert!(text.starts_with("Thing.\nCut at the size limit") && text.ends_with(TRUNCATED_SUFFIX), "{text}");
        assert!(summary.truncated);
        assert_eq!(summary.sections, [4]);
    }

    #[test]
    fn selections_are_located_across_line_breaks_and_hyphens() {
        let document = Document {
            about: "PDF, 2 pages, absent".into(),
            sections: vec![
                section(Some("Page 1"), "The model is ef\u{FB01}-\ncient and\nfast.\n"),
                section(Some("Page 2"), "fast.\n选中的\n中文。\n"),
            ],
            ..Document::default()
        };
        // 开头两行说明，页标记在第 3、7 行。
        let (text, summary) = write(document, 1_000);
        let locate = |wanted: &str, within| locate(&text, &summary, wanted, within);
        assert_eq!(locate("efficient AND  fast", None), Some((4, 6)));
        assert_eq!(locate("选中的中文", None), Some((9, 10)));
        // 两处相同：知道页码才定得下来，否则不猜。
        assert_eq!(locate("fast", None), None);
        assert_eq!(locate("fast", Some((7, 11))), Some((8, 8)));
        assert_eq!(locate(" — ", None), None);
        // 开头的说明和页标记不是正文。
        assert_eq!(locate("absent", None), None);
        assert_eq!(locate("Page 2", None), None);
    }
}
