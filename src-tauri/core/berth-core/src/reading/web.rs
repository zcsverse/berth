//! 网页：Electron 读到的结构树（`electron/browser-page.cjs` 的 `read`）→ [`Document`]。
//!
//! 树里大半是只起排版作用的层。这里去掉它们，只留下说明「这个按钮属于哪一行、哪张卡片」所需的层级；
//! 能操作的元素一个都不丢。

use serde::Deserialize;
use serde_json::Value;

use super::{Block, Clip, Document, Element, Layout, Section};

/// 结构那一段的名字。
pub(crate) const STRUCTURE: &str = "Page structure";
/// 连续这么多个同类的元素写成一行。
const RUN: usize = 4;
/// 一行里最多放这么多字、这么多个能操作的元素；再多就分行写。
const LINE_CHARS: usize = 300;
const LINE_CONTROLS: usize = 8;

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Page {
    /// 按先后顺序，`depth` 是层级：网页可以嵌套得很深，不写成嵌套的 JSON。
    nodes: Vec<Node>,
    articles: Vec<Article>,
    media: Vec<Media>,
    /// 被浮层挡住、没有列出的有几处。
    hidden: usize,
    loading: bool,
    unread: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Article {
    /// 在哪个 iframe 里，如 `f1`；主文档为空。
    frame: String,
    url: String,
    markdown: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Media {
    kind: String,
    #[serde(rename = "ref")]
    id: Option<String>,
    title: String,
    duration: Option<f64>,
    live: bool,
    position: f64,
    paused: bool,
    subtitles: Option<Subtitles>,
    other_subtitles: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Subtitles {
    name: String,
    cues: Vec<(f64, String)>,
}

/// 网页里的一个元素；`role` 为空时是一段文字，在 `name` 里。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Node {
    depth: usize,
    role: String,
    name: String,
    inline: bool,
    #[serde(rename = "ref")]
    id: Option<String>,
    url: String,
    value: Option<String>,
    placeholder: String,
    options: Vec<String>,
    level: usize,
    checked: Value,
    pressed: Value,
    expanded: Option<bool>,
    selected: bool,
    disabled: bool,
    readonly: bool,
    focused: bool,
    invalid: Value,
    /// iframe 的短名，如 `f1`。
    frame: String,
    #[serde(skip)]
    children: Vec<Node>,
}

pub(crate) fn document(page: Page) -> Document {
    let pictures: Vec<&str> = ["canvas", "chart", "video"]
        .into_iter()
        .filter(|kind| page.nodes.iter().any(|node| node.role == *kind && node.id.is_some()))
        .collect();
    let operable = page.nodes.iter().any(|node| node.id.is_some());
    let mut notes = Vec::new();
    if page.loading {
        notes.push("The page is still loading; read it again for the rest.".to_owned());
    }
    if page.hidden > 0 {
        notes.push("Something covers the whole page (a dialog?); what is behind it is not in the page structure.".into());
    }
    if !page.unread.is_empty() {
        notes.push(format!("Not read: {}.", page.unread.join("; ")));
    }
    if !pictures.is_empty() {
        notes.push(format!(
            "Text cannot tell what is drawn in: {}. To look at it, use berth_browser `screenshot` with its ref as `selector`.",
            pictures.join(", ")
        ));
    }

    let mut sections = Vec::new();
    let mut section = |at: &str, blocks: Vec<Block>| {
        if !blocks.is_empty() {
            sections.push(Section { at: Some(at.to_owned()), blocks });
        }
    };
    let text = |article: Article| {
        let place = match article.frame.as_str() {
            "" => String::new(),
            frame => format!("[iframe {frame} {}]\n", article.url),
        };
        Block::Text(format!("{place}{}\n", article.markdown.trim()))
    };
    section("Main text", page.articles.into_iter().map(text).collect());
    section("Media", page.media.into_iter().map(clip).collect());
    let elements = tidy(nest(page.nodes));
    section(STRUCTURE, if elements.is_empty() { Vec::new() } else { vec![Block::Elements(elements)] });

    Document {
        about: "Web page".into(),
        origin: if operable {
            "Refs such as @e12 are the `selector` for berth_browser; each stays with its element until the element changes.".into()
        } else {
            String::new()
        },
        notes,
        truncated: false,
        sections,
    }
}

fn clip(media: Media) -> Block {
    Block::Clip(Clip {
        id: media.id,
        kind: media.kind,
        title: media.title,
        length: media.duration,
        live: media.live,
        at: media.position,
        paused: media.paused,
        subtitles: media.subtitles.map(|found| (found.name, found.cues)),
        other_subtitles: media.other_subtitles,
    })
}

fn nest(nodes: Vec<Node>) -> Vec<Node> {
    // `open[n]` 是第 n 层还没收尾的节点。
    let mut open: Vec<Node> = Vec::new();
    let mut top = Vec::new();
    fn shut(open: &mut Vec<Node>, top: &mut Vec<Node>, depth: usize) {
        while open.len() > depth {
            let Some(node) = open.pop() else { return };
            open.last_mut().map_or(&mut *top, |parent| &mut parent.children).push(node);
        }
    }
    for node in nodes {
        shut(&mut open, &mut top, node.depth);
        open.push(node);
    }
    shut(&mut open, &mut top, 0);
    top
}

fn plain(text: &str) -> Element {
    Element { text: text.to_owned(), ..Element::default() }
}

fn line(layout: Layout, children: Vec<Element>) -> Element {
    Element { layout, children, ..Element::default() }
}

/// 只有一件时不必再包一层。
fn flow(mut children: Vec<Element>) -> Element {
    if children.len() == 1 { children.remove(0) } else { line(Layout::Flow, children) }
}

fn is_text(element: &Element) -> bool {
    element.kind.is_empty() && element.children.is_empty()
}

/// 能写进同一行：下面没有缩进的内容，也不是标题、表格的一行。
fn fits_in_line(element: &Element) -> bool {
    !element.kind.starts_with('#')
        && element.layout != Layout::Cells
        && holds_one_line(element)
}

fn holds_one_line(element: &Element) -> bool {
    element.children.is_empty() || (element.layout != Layout::Nested && element.children.iter().all(fits_in_line))
}

fn controls(element: &Element) -> usize {
    usize::from(element.id.is_some()) + element.children.iter().map(controls).sum::<usize>()
}

fn chars(element: &Element) -> usize {
    let own = [&element.kind, &element.text].into_iter().chain(&element.value).chain(&element.facts);
    own.map(|text| text.chars().count()).sum::<usize>() + element.children.iter().map(chars).sum::<usize>()
}

/// 全部文字，用来给没有名字的按钮、链接起名。
fn words(elements: &[Element]) -> String {
    let words = elements.iter().map(|element| {
        let own = element.value.as_deref().unwrap_or(&element.text);
        format!("{own} {}", words(&element.children))
    });
    words.collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 一层里的节点 → 精简后的各行。
fn tidy(nodes: Vec<Node>) -> Vec<Element> {
    let mut out: Vec<Element> = Vec::new();
    // 正在凑的一行，以及里面有没有必须连着读的文字。
    let mut run: Vec<Element> = Vec::new();
    let mut joined = false;
    fn finish(out: &mut Vec<Element>, run: &mut Vec<Element>, joined: &mut bool) {
        let items = without_labels(std::mem::take(run));
        let whole = line(Layout::Flow, items);
        if std::mem::take(joined) && controls(&whole) <= LINE_CONTROLS {
            out.extend((!whole.children.is_empty()).then(|| flow(whole.children)));
        } else {
            out.extend(whole.children);
        }
    }
    // 各张卡片的位置：并排几张时保留边界，只有一张时拆开。
    let mut cards = Vec::new();
    for node in nodes {
        let inline = node.inline || node.role.is_empty();
        let mut made = element(node);
        if made.len() == 1 && fits_in_line(&made[0]) && (inline || (made[0].id.is_some() && !run.is_empty())) {
            joined |= inline && is_text(&made[0]);
            run.append(&mut made);
            continue;
        }
        if made.len() == 1 && made[0].id.is_some() && fits_in_line(&made[0]) {
            run.append(&mut made);
            continue;
        }
        finish(&mut out, &mut run, &mut joined);
        if made.len() == 1 && made[0].kind == CARD {
            cards.push(out.len());
        }
        out.append(&mut made);
    }
    finish(&mut out, &mut run, &mut joined);

    if cards.len() == 1 || (cards.len() == 2 && cards.iter().any(|at| !is_short(&out[*at]))) {
        for at in cards.into_iter().rev() {
            let inside = std::mem::take(&mut out[at].children);
            out.splice(at..=at, inside);
        }
    } else {
        for at in cards {
            if is_short(&out[at]) {
                out[at].kind = "-".into();
                out[at].layout = Layout::Cells;
            }
        }
    }
    gather(out)
}

/// 还没决定要不要保留的一组。
const CARD: &str = "group";

fn is_short(group: &Element) -> bool {
    let one_line = |item: &Element| fits_in_line(item) || (item.kind.starts_with('#') && holds_one_line(item));
    group.children.iter().all(one_line) && controls(group) <= LINE_CONTROLS && chars(group) <= LINE_CHARS
}

/// 输入框旁边的标签与它自己的名字重复，去掉一个。
fn without_labels(items: Vec<Element>) -> Vec<Element> {
    let named = |at: Option<usize>, text: &str| {
        at.and_then(|at| items.get(at)).is_some_and(|item| item.id.is_some() && item.text == text)
    };
    let keep: Vec<bool> = items
        .iter()
        .enumerate()
        .map(|(at, item)| !(is_text(item) && (named(at.checked_sub(1), &item.text) || named(Some(at + 1), &item.text))))
        .collect();
    items.into_iter().zip(keep).filter_map(|(item, keep)| keep.then_some(item)).collect()
}

/// 连着一长串同类的（导航、页脚、工具栏）写成一行。
fn gather(items: Vec<Element>) -> Vec<Element> {
    let simple = |item: &Element| {
        item.id.is_some() && !item.text.is_empty() && item.children.is_empty() && item.value.is_none()
    };
    let mut out = Vec::new();
    for run in items.chunk_by(|a, b| simple(a) && simple(b) && a.kind == b.kind) {
        if run.len() >= RUN {
            out.push(Element { kind: format!("{}s", run[0].kind), layout: Layout::Names, children: run.to_vec(), ..Element::default() });
        } else {
            out.extend_from_slice(run);
        }
    }
    out
}

fn states(node: &Node) -> Vec<String> {
    let mut facts = Vec::new();
    let mut fact = |on: bool, text: &str| facts.extend(on.then(|| text.to_owned()));
    match &node.checked {
        Value::Bool(true) => fact(true, "checked"),
        Value::Bool(false) => fact(true, "not checked"),
        other => fact(!other.is_null(), "partly checked"),
    }
    fact(node.pressed == true || node.pressed == "mixed", "pressed");
    fact(node.selected, "selected");
    fact(node.expanded == Some(true), "expanded");
    fact(node.expanded == Some(false), "collapsed");
    fact(node.disabled, "disabled");
    fact(node.readonly, "read-only");
    fact(!node.invalid.is_null() && node.invalid != false, "invalid");
    fact(node.focused, "focused");
    if node.value.as_deref().is_some_and(str::is_empty) && !node.placeholder.is_empty() && node.placeholder != node.name {
        facts.push(format!("placeholder {}", node.placeholder));
    }
    if !node.options.is_empty() {
        facts.push(format!("options: {}", node.options.join(" | ")));
    }
    facts
}

/// 一个节点变成几行；只起排版作用的层消失，里面的内容直接上来。
fn element(mut node: Node) -> Vec<Element> {
    let children = std::mem::take(&mut node.children);
    let named = |kind: &str, children: Vec<Element>| Element {
        id: node.id.clone(),
        kind: kind.to_owned(),
        text: node.name.clone(),
        value: node.value.clone(),
        facts: states(&node),
        layout: Layout::Nested,
        children,
    };
    match node.role.as_str() {
        "" => return vec![plain(&node.name)],
        "iframe" => {
            let mut own = named("iframe", tidy(children));
            own.facts = vec![format!("{} {}", node.frame, node.url).trim().to_owned()];
            own.facts.retain(|fact| !fact.is_empty());
            return vec![own];
        }
        "img" => return vec![named("image", tidy(children))],
        "canvas" | "chart" | "video" | "audio" | "embed" | "object" => return vec![named(&node.role, tidy(children))],
        "progressbar" | "meter" if node.value.is_some() || !node.name.is_empty() => {
            return vec![named(&node.role, tidy(children))];
        }
        "row" => return row(node, children),
        "heading" => {
            let inside = tidy(children);
            let mut own = named(&"#".repeat(node.level.clamp(1, 6)), Vec::new());
            if inside.iter().any(|item| controls(item) > 0) {
                own.text.clear();
                if inside.iter().all(fits_in_line) {
                    own.layout = Layout::Flow;
                }
                own.children = inside;
            } else if !inside.is_empty() {
                own.text = words(&inside);
            }
            return vec![own];
        }
        _ => {}
    }
    if node.id.is_some() {
        let inside = tidy(children);
        let mut own = named(&node.role, Vec::new());
        if inside.iter().any(|item| controls(item) > 0) {
            own.children = inside;
        } else if own.text.is_empty() {
            own.text = words(&inside);
        }
        if own.text.is_empty() && own.children.is_empty() && !node.url.is_empty() {
            own.facts.push(node.url.clone());
        }
        return vec![own];
    }
    if children.is_empty() {
        return if node.name.is_empty() { Vec::new() } else { vec![plain(&node.name)] };
    }
    match node.role.as_str() {
        "listitem" => {
            let mut inside = tidy(children);
            match inside.as_mut_slice() {
                [one] if one.id.is_some() => inside,
                [one] if fits_in_line(one) => vec![Element { kind: "-".into(), layout: Layout::Flow, children: inside, ..Element::default() }],
                [_, ..] => {
                    let group = Element { kind: CARD.into(), children: inside, ..Element::default() };
                    vec![group]
                }
                [] => inside,
            }
        }
        "table" | "grid" | "treegrid" => {
            let inside = tidy(children);
            // 只用来排版的表格没有成行的内容，直接写里面的东西。
            if inside.iter().any(|item| item.layout == Layout::Cells) { vec![named("table", inside)] } else { inside }
        }
        "dialog" | "alertdialog" | "alert" => vec![named(&node.role, tidy(children))],
        "form" | "region" | "group" | "radiogroup" | "toolbar" | "tablist" | "tabpanel" | "menu" | "listbox" | "tree"
        | "search" | "figure" | "navigation" | "article"
            if !node.name.is_empty() =>
        {
            vec![named(&node.role, tidy(children))]
        }
        role => {
            let inside = tidy(children);
            let has_text = inside.iter().any(|item| !words(std::slice::from_ref(item)).is_empty() && item.id.is_none());
            let card = matches!(role, "generic" | "article") && inside.len() > 1 && has_text;
            if card && inside.iter().any(|item| controls(item) > 0) {
                vec![Element { kind: CARD.into(), children: inside, ..Element::default() }]
            } else {
                inside
            }
        }
    }
}

/// 表格的一行写成一行；格子里装着大块内容的（用表格排版的老页面）按普通内容写。
fn row(node: Node, cells: Vec<Node>) -> Vec<Element> {
    let cells: Vec<Vec<Element>> = cells.into_iter().map(element).collect();
    let heavy = cells.iter().flatten().any(|item| !fits_in_line(item) || controls(item) > LINE_CONTROLS)
        || cells.iter().any(|cell| cell.iter().map(chars).sum::<usize>() > LINE_CHARS);
    if node.id.is_none() && (heavy || cells.len() < 2) {
        return cells.into_iter().flatten().collect();
    }
    let facts = states(&node);
    let (layout, children) = if heavy {
        (Layout::Nested, cells.into_iter().flatten().collect())
    } else {
        (Layout::Cells, cells.into_iter().map(flow).collect())
    };
    vec![Element {
        kind: if node.id.is_some() { "row".into() } else { "-".into() },
        id: node.id,
        facts,
        layout,
        children,
        ..Element::default()
    }]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn written(page: Value) -> String {
        crate::reading::write(document(serde_json::from_value(page).unwrap()), 1 << 20).0
    }

    /// 结构那一段的各行；每个节点写作 `[层级, 角色, 名字, 编号]`，其余字段另加。
    fn lines(nodes: &[(usize, &str, &str, &str)], extra: &[(&str, Value)]) -> Vec<String> {
        let nodes: Vec<Value> = nodes
            .iter()
            .map(|(depth, role, name, id)| {
                let mut node = json!({ "depth": depth, "role": role, "name": name });
                if !id.is_empty() {
                    node["ref"] = json!(id);
                }
                for (at, fields) in extra {
                    if at == id {
                        node.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
                    }
                }
                node
            })
            .collect();
        let text = written(json!({ "nodes": nodes }));
        text.lines().skip_while(|line| !line.starts_with("---")).skip(1).map(str::to_owned).collect()
    }

    #[test]
    fn rows_navigation_and_fields_take_one_line_each() {
        let out = lines(
            &[
                (0, "navigation", "", ""),
                (1, "list", "", ""),
                (2, "listitem", "", ""),
                (3, "link", "Home", "e1"),
                (2, "listitem", "", ""),
                (3, "link", "Docs", "e2"),
                (2, "listitem", "", ""),
                (3, "link", "Blog", "e3"),
                (2, "listitem", "", ""),
                (3, "link", "Help", "e4"),
                (0, "heading", "Orders", ""),
                (0, "table", "", ""),
                (1, "rowgroup", "", ""),
                (2, "row", "Order 1 Edit", ""),
                (3, "cell", "Order 1", ""),
                (3, "cell", "Edit", ""),
                (4, "generic", "", ""),
                (5, "button", "Edit", "e5"),
                (0, "generic", "", ""),
                (1, "", "City", ""),
                (1, "combobox", "City", "e6"),
                (0, "link", "", "e7"),
            ],
            &[
                ("e6", json!({ "value": "Paris", "options": ["Rome", "Paris"], "disabled": true })),
                ("e7", json!({ "url": "https://x.test/" })),
            ],
        );
        assert_eq!(
            out,
            [
                "links: @e1 Home, @e2 Docs, @e3 Blog, @e4 Help",
                "# Orders",
                "table",
                "  - Order 1 | @e5 button \"Edit\"",
                "@e6 combobox \"City\" = \"Paris\" [disabled, options: Rome | Paris]",
                "@e7 link [https://x.test/]",
            ]
        );
    }

    #[test]
    fn a_gauge_without_a_name_still_shows_its_value() {
        let out = written(json!({ "nodes": [{ "depth": 0, "role": "progressbar", "value": "30%" }] }));
        assert!(out.ends_with("progressbar = \"30%\"\n"), "{out}");
    }

    #[test]
    fn a_button_stays_with_its_card() {
        let card = |id: &'static str, name: &'static str| {
            [(1, "generic", "", ""), (2, "heading", name, ""), (2, "", "in stock", ""), (2, "button", "Buy", id)]
        };
        let nodes = [vec![(0, "main", "", "")], card("e1", "Pen").to_vec(), card("e2", "Ink").to_vec()].concat();
        let out = lines(&nodes, &[]);
        assert_eq!(out.len(), 2, "{out:?}");
        assert!(out[0].contains("Pen") && out[0].contains("@e1"), "{out:?}");
        assert!(out[1].contains("Ink") && out[1].contains("@e2"), "{out:?}");
    }

    /// 精简只能去掉层级和重复的文字，不能弄丢能操作的元素。
    #[test]
    fn no_ref_is_ever_lost() {
        let roles = ["generic", "link", "row", "cell", "listitem", "heading", "table", "", "button", "iframe", "article", "list"];
        // 固定的伪随机序列：各种角色互相嵌套，每次跑都一样。
        let mut seed = 7usize;
        let mut pick = |below: usize| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345) & 0x7fff_ffff;
            (seed >> 8) % below
        };
        // 文字下面不会再有内容。
        let mut deepest = 0;
        let nodes: Vec<Value> = (0..3_000)
            .map(|at| {
                let depth = pick(deepest + 1).min(200);
                let role = roles[pick(roles.len())];
                deepest = if role.is_empty() { depth } else { depth + 1 };
                let name = ["", "x", "y z"][pick(3)];
                let mut node = json!({ "depth": depth, "role": role, "name": name, "inline": pick(2) == 0 });
                if !role.is_empty() && pick(2) == 0 {
                    node["ref"] = json!(format!("e{at}"));
                }
                node
            })
            .collect();
        let ids: Vec<String> = nodes.iter().filter_map(|node| Some(format!("@{}", node["ref"].as_str()?))).collect();
        let text = written(json!({ "nodes": nodes }));
        let shown: std::collections::HashSet<&str> = text.split([' ', '\n']).collect();
        let lost: Vec<_> = ids.iter().filter(|id| !shown.contains(id.as_str())).collect();
        assert!(ids.len() > 500 && lost.is_empty(), "{lost:?}");
    }

    #[test]
    fn empty_parts_are_left_out_and_media_come_with_timed_subtitles() {
        let text = written(json!({
            "nodes": [{ "depth": 0, "role": "video", "name": "Intro", "ref": "e1" }],
            "articles": [{ "frame": "", "markdown": "Hello" }, { "frame": "f1", "url": "https://x.test/", "markdown": "Inner" }],
            "media": [{ "kind": "video", "ref": "e1", "title": "Intro", "duration": 3725.4, "position": 61.0, "paused": true,
                "subtitles": { "name": "English", "cues": [[1.5, "Hi"]] }, "otherSubtitles": ["Deutsch"] },
                { "kind": "audio", "title": "", "duration": null, "live": true, "paused": false, "subtitles": null }],
            "hidden": 2, "loading": true, "unread": ["https://y.test/ (timed out)"],
        }));
        let (head, body) = text.split_once("--- Main text ---\n").unwrap();
        assert_eq!(
            body,
            "Hello\n[iframe f1 https://x.test/]\nInner\n\
             --- Media ---\n\
             @e1 video \"Intro\", 1:02:05 long, paused at 1:01. Subtitles \"English\":\n[0:01] Hi\nOther subtitles: Deutsch.\n\
             audio, live, playing at 0:00. It has no subtitles.\n\
             --- Page structure ---\n@e1 video \"Intro\"\n"
        );
        for note in ["still loading", "covers the whole page", "https://y.test/ (timed out)", "`screenshot`"] {
            assert!(head.contains(note), "{note}: {head}");
        }
        let empty = written(json!({}));
        assert!(!empty.contains("---"), "{empty}");
    }
}
