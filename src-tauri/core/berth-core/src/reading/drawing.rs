//! 解析画板（`.excalidraw`、Obsidian 的 `.excalidraw.md`）：每个图形的位置、文字、谁在谁里面、箭头从哪到哪。
//!
//! 原文件九成以上是渲染细节（描边、随机种子、采样点）。这里只留空间关系，编号就是图形在原文件
//! `elements` 里的下标，要改时照着编号去改原文件；颜色等样式也在那里查。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use serde_json::Value;

use super::{area, Block, Document, End, Link, Section, Shape};

#[derive(Clone, Copy)]
struct Bounds {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl Bounds {
    /// 线和笔画的 `x`、`y` 是起点，往左、往上画时起点不在左上角。
    fn of(raw: &Value) -> Self {
        let number = |key: &str| raw[key].as_f64().unwrap_or_default();
        let least = |axis: usize| {
            let points = raw["points"].as_array().into_iter().flatten();
            points.filter_map(|point| point[axis].as_f64()).fold(0.0, f64::min)
        };
        Self { x: number("x") + least(0), y: number("y") + least(1), w: number("width"), h: number("height") }
    }

    fn holds(&self, other: &Self) -> bool {
        self.w * self.h > other.w * other.h
            && self.x <= other.x
            && self.y <= other.y
            && self.x + self.w >= other.x + other.w
            && self.y + self.h >= other.y + other.h
    }

    fn join(self, other: Self) -> Self {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        let right = (self.x + self.w).max(other.x + other.w);
        let bottom = (self.y + self.h).max(other.y + other.h);
        Self { x, y, w: right - x, h: bottom - y }
    }

    fn edges(&self) -> [f64; 4] {
        [self.x, self.y, self.w, self.h]
    }
}

struct Element<'a> {
    raw: &'a Value,
    kind: &'a str,
    /// 在原文件 `elements` 里的下标。
    index: usize,
    at: Bounds,
    /// 自己的文字，或绑在它上面的文字。
    text: String,
    /// 绑在它上面的那个文字元素的下标。
    label: Option<usize>,
    parent: Option<usize>,
}

impl Element<'_> {
    fn area(&self) -> f64 {
        self.at.w * self.at.h
    }

    fn is_shape(&self) -> bool {
        matches!(self.kind, "rectangle" | "ellipse" | "diamond" | "frame" | "magicframe" | "image" | "embeddable" | "iframe")
    }
}

fn text_of(raw: &Value) -> &str {
    let field = |key: &str| raw[key].as_str().filter(|text| !text.trim().is_empty());
    field("originalText").or_else(|| field("text")).or_else(|| field("name")).unwrap_or_default()
}

pub(crate) fn is_drawing(path: &Path) -> bool {
    let name = path.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
    name.ends_with(".excalidraw") || name.ends_with(".excalidraw.md")
}

/// Obsidian 把场景放在 `## Drawing` 下的代码块里。返回场景和它是不是压缩的。
/// 格式以 `plugins/excalidraw/src/format.js` 为准。
fn obsidian_scene(source: &str) -> Option<(Value, bool)> {
    let source = source.replace("\r\n", "\n");
    let (_, drawing) = source.split_once("# Drawing\n")?;
    let (lang, body) = drawing.split_once("```")?.1.split_once('\n')?;
    let body = body.split("```").next()?;
    let compressed = lang == "compressed-json";
    let json = if compressed {
        let packed: String = body.split_whitespace().collect();
        String::from_utf16(&lz_str::decompress_from_base64(&packed)?).ok()?
    } else {
        body.to_owned()
    };
    // 解出来的末尾可能带填充字符。
    Some((serde_json::from_str(&json[..=json.rfind('}')?]).ok()?, compressed))
}

/// 不是画板时返回 `None`。
pub(crate) fn parse(source: &str) -> Option<Document> {
    let (scene, compressed) = match serde_json::from_str(source) {
        Ok(scene) => (scene, false),
        Err(_) => obsidian_scene(source)?,
    };
    let all = scene["elements"].as_array()?;
    let ids: HashMap<&str, &Value> = all
        .iter()
        .filter(|raw| raw["isDeleted"] != true)
        .filter_map(|raw| Some((raw["id"].as_str()?, raw)))
        .collect();
    // 绑在图形或箭头上的文字，写在那个图形后面；写不进去的（一个图形绑了两份等）照独立文字列出，不丢。
    let mut labels: HashMap<&str, usize> = HashMap::new();
    for (index, raw) in all.iter().enumerate().filter(|(_, raw)| raw["type"] == "text" && raw["isDeleted"] != true) {
        let container = raw["containerId"].as_str().and_then(|id| Some((id, ids.get(id)?)));
        if let Some((id, _)) = container.filter(|(_, on)| on["type"] != "text" && on["type"] != "freedraw" && text_of(on).is_empty()) {
            labels.entry(id).or_insert(index);
        }
    }
    let bound: HashSet<usize> = labels.values().copied().collect();
    let mut elements: Vec<Element> = all
        .iter()
        .enumerate()
        .filter(|(index, raw)| raw["isDeleted"] != true && !bound.contains(index))
        .map(|(index, raw)| {
            let label = raw["id"].as_str().and_then(|id| labels.get(id)).copied();
            Element {
                raw,
                kind: raw["type"].as_str().unwrap_or("unknown"),
                index,
                at: Bounds::of(raw),
                text: text_of(label.map_or(raw, |at| &all[at])).to_owned(),
                label,
                parent: None,
            }
        })
        .collect();
    // 装得下它的图形里最小的那个；没有时按文件里写的画框归属，内容伸出画框也算里面。
    // 两种都要求父级面积严格更大：沿父级越来越大，不会绕成圈而从输出里消失。
    // ponytail: 两两比较，几千个图形仍是毫秒级；真有上万个再建空间索引。
    let parents: Vec<Option<usize>> = elements
        .iter()
        .map(|item| {
            let holders = elements.iter().enumerate().filter(|(_, other)| other.is_shape() && other.at.holds(&item.at));
            let smallest = holders.min_by(|(_, a), (_, b)| a.area().total_cmp(&b.area()));
            let frame = item.raw["frameId"].as_str().and_then(|id| {
                elements.iter().position(|other| other.raw["id"] == id && other.is_shape() && other.area() > item.area())
            });
            smallest.map(|(at, _)| at).or(frame)
        })
        .collect();
    for (item, parent) in elements.iter_mut().zip(parents) {
        item.parent = parent;
    }

    let mut inside: BTreeMap<Option<usize>, Vec<usize>> = BTreeMap::new();
    for (at, item) in elements.iter().enumerate().filter(|(_, item)| item.kind != "arrow") {
        inside.entry(item.parent).or_default().push(at);
    }
    for list in inside.values_mut() {
        // 从上到下、同一行从左到右；差不到 20 的算同一行。
        list.sort_by(|a, b| {
            let key = |at: &usize| ((elements[*at].at.y / 20.0).round(), elements[*at].at.x);
            let (a, b) = (key(a), key(b));
            a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1))
        });
    }

    let Some(all) = elements.iter().map(|item| item.at).reduce(Bounds::join) else {
        return Some(Document { about: "Excalidraw drawing, empty".into(), ..Document::default() });
    };
    let mut origin = "#n is the index in `elements` of the original file, which also has colors and styles; make changes there.".to_owned();
    if compressed {
        origin += " Its Drawing block is LZString base64 (compressed-json): decompress it first; a plain ```json block is accepted too.";
    }
    let mut shapes = Vec::new();
    add_level(&mut shapes, &elements, &inside, None, 0, &mut HashMap::new());
    let links = elements.iter().filter(|item| item.kind == "arrow").map(|arrow| link(&elements, &inside, arrow)).collect();
    Some(Document {
        about: format!("Excalidraw drawing, {} shapes, covering {}", elements.len(), area(all.edges())),
        origin,
        sections: vec![Section { at: None, blocks: vec![Block::Shapes { shapes, links }] }],
        ..Document::default()
    })
}

fn link(elements: &[Element], inside: &BTreeMap<Option<usize>, Vec<usize>>, arrow: &Element) -> Link {
    let end = |binding: &str, last: bool| {
        let bound = arrow.raw[binding]["elementId"].as_str();
        if let Some(at) = bound.and_then(|id| elements.iter().position(|item| item.raw["id"] == id)) {
            return End::Shape(elements[at].index, title(elements, inside, at).to_owned());
        }
        let points = arrow.raw["points"].as_array().map(Vec::as_slice).unwrap_or_default();
        let point = if last { points.last() } else { points.first() };
        let place = |key: &str, axis: usize| {
            arrow.raw[key].as_f64().unwrap_or_default() + point.and_then(|point| point[axis].as_f64()).unwrap_or_default()
        };
        End::Point(place("x", 0), place("y", 1))
    };
    Link {
        id: arrow.index,
        from: end("startBinding", false),
        to: end("endBinding", true),
        // 箭头头部画在哪端决定方向；默认只有末端有。
        heads: (!arrow.raw["startArrowhead"].is_null(), !arrow.raw["endArrowhead"].is_null()),
        text: arrow.text.clone(),
        label: arrow.label,
    }
}

/// 箭头两端怎么称呼：它的文字；没有文字的框用框里最上面那行。
fn title<'a>(elements: &'a [Element], inside: &BTreeMap<Option<usize>, Vec<usize>>, at: usize) -> &'a str {
    if !elements[at].text.is_empty() {
        return &elements[at].text;
    }
    let mut children = inside.get(&Some(at)).into_iter().flatten().map(|child| &elements[*child]);
    children.find(|child| child.kind == "text").map_or("", |child| &child.text)
}

fn add_level<'a>(
    out: &mut Vec<Shape>,
    elements: &[Element<'a>],
    inside: &BTreeMap<Option<usize>, Vec<usize>>,
    parent: Option<usize>,
    depth: usize,
    groups: &mut HashMap<&'a str, usize>,
) {
    let here = inside.get(&parent).map(Vec::as_slice).unwrap_or_default();
    for at in here.iter().filter(|at| elements[**at].kind != "freedraw") {
        let item = &elements[*at];
        // 最外层的组：用户一起选中、一起移动的那些。
        let group = item.raw["groupIds"].as_array().and_then(|ids| ids.last()?.as_str()).map(|group| {
            let next = groups.len() + 1;
            *groups.entry(group).or_insert(next)
        });
        out.push(Shape {
            ids: vec![item.index],
            kind: item.kind.to_owned(),
            at: item.at.edges(),
            depth,
            text: item.text.clone(),
            label: item.label,
            rotated: item.raw["angle"].as_f64().unwrap_or_default().to_degrees(),
            link: item.raw["link"].as_str().filter(|link| !link.is_empty()).map(str::to_owned),
            group,
        });
        add_level(out, elements, inside, Some(*at), depth + 1, groups);
    }
    // 手绘笔画逐条列没有意义，合成一条，给出数量和范围。
    let strokes = here.iter().map(|at| &elements[*at]).filter(|item| item.kind == "freedraw");
    if let Some(all) = strokes.clone().map(|item| item.at).reduce(Bounds::join) {
        out.push(Shape {
            ids: strokes.map(|item| item.index).collect(),
            kind: "freehand stroke".into(),
            at: all.edges(),
            depth,
            text: String::new(),
            label: None,
            rotated: 0.0,
            link: None,
            group: None,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn to_text(source: &str) -> Option<String> {
        Some(crate::reading::write(parse(source)?, usize::MAX).0)
    }

    fn shape(id: &str, kind: &str, at: [f64; 4]) -> Value {
        json!({ "id": id, "type": kind, "x": at[0], "y": at[1], "width": at[2], "height": at[3], "seed": 1, "strokeColor": "#1e1e1e", "angle": 0, "groupIds": [] })
    }

    fn with(mut base: Value, extra: Value) -> Value {
        base.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        base
    }

    #[test]
    fn positions_nesting_and_connections_survive() {
        let arrow = |id: &str, extra: Value| with(shape(id, "arrow", [100.0, 50.0, 100.0, 0.0]), extra);
        let scene = json!({ "type": "excalidraw", "elements": [
            shape("region", "rectangle", [0.0, 0.0, 400.0, 200.0]),
            with(shape("gone", "rectangle", [0.0, 0.0, 9.0, 9.0]), json!({ "isDeleted": true })),
            // 右边的框排在文件前面，读出来仍按画面从左到右。
            shape("b", "rectangle", [200.4, 41.0, 100.0, 50.0]),
            with(shape("a", "rectangle", [20.0, 40.0, 100.0, 50.0]), json!({ "groupIds": ["inner", "outer"], "angle": 0.5 })),
            with(shape("ta", "text", [30.0, 50.0, 40.0, 20.0]), json!({ "text": "Hub\nmain", "containerId": "a" })),
            with(shape("tb", "text", [210.0, 50.0, 40.0, 20.0]), json!({ "text": "Device", "containerId": null })),
            arrow("bound", json!({ "startBinding": { "elementId": "a" }, "endBinding": { "elementId": "b" }, "startArrowhead": null, "endArrowhead": "arrow" })),
            with(shape("tc", "text", [140.0, 50.0, 20.0, 20.0]), json!({ "text": "sync", "containerId": "bound" })),
            arrow("loose", json!({ "points": [[0, 0], [100, 30]], "startArrowhead": "arrow", "endArrowhead": "arrow" })),
            shape("s1", "freedraw", [500.0, 0.0, 10.0, 10.0]),
            shape("s2", "freedraw", [520.0, 5.0, 10.0, 10.0]),
        ]});
        let text = to_text(&scene.to_string()).unwrap();
        let body = text.split_once("\n\n").unwrap().1;
        assert_eq!(
            body,
            "#0 rectangle [0,0,400,200]\n\
             \x20 #3 rectangle [20,40,100,50] \"Hub / main\" (text #4) rotated 29° group 1\n\
             \x20 #2 rectangle [200,41,100,50]\n\
             \x20   #5 text [210,50,40,20] \"Device\"\n\
             2 freehand strokes [500,0,30,15] (#9, #10)\n\
             \nArrows:\n\
             #6 #3 \"Hub / main\" -> #2 \"Device\" labelled \"sync\" (text #7)\n\
             #8 (100,50) <-> (200,80)\n"
        );
        assert!(!text.contains("seed") && !text.contains("1e1e1e"));
    }

    /// 归属画框的框比画框大、还包住它；一个框绑了两份文字；文字绑在文字、笔画上。都不能从输出里消失。
    #[test]
    fn every_element_appears_exactly_once() {
        let framed = |id: &str, kind: &str, at, frame: &str| with(shape(id, kind, at), json!({ "frameId": frame }));
        let text = |id: &str, on: &str| with(shape(id, "text", [20.0, 20.0, 5.0, 5.0]), json!({ "text": id, "containerId": on }));
        let scene = json!({ "elements": [
            framed("big", "rectangle", [0.0, 0.0, 300.0, 300.0], "frame"),
            shape("frame", "frame", [10.0, 10.0, 100.0, 100.0]),
            framed("same", "rectangle", [90.0, 10.0, 100.0, 100.0], "frame"),
            framed("out", "rectangle", [500.0, 10.0, 50.0, 50.0], "frame"),
            framed("self", "frame", [600.0, 0.0, 50.0, 50.0], "self"),
            framed("lost", "rectangle", [700.0, 0.0, 5.0, 5.0], "arrow"),
            with(shape("arrow", "arrow", [800.0, 0.0, 50.0, 50.0]), json!({ "points": [[0, 0], [50, 50]] })),
            shape("pen", "freedraw", [900.0, 0.0, 5.0, 5.0]),
            text("one", "big"), text("two", "big"), text("three", "two"), text("four", "pen"), text("five", "gone"),
        ]});
        let document = parse(&scene.to_string()).unwrap();
        let Block::Shapes { shapes, links } = &document.sections[0].blocks[0] else { panic!() };
        let mut seen: Vec<usize> = shapes.iter().flat_map(|shape| shape.ids.clone()).chain(links.iter().map(|link| link.id)).collect();
        seen.sort_unstable();
        // 8 写在 0 后面。
        assert_eq!(seen, [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12]);
        assert_eq!((shapes[0].text.as_str(), shapes[0].label), ("one", Some(8)));
        // 伸出画框的仍算在画框里。
        let depth = |id| shapes.iter().find(|shape| shape.ids == [id]).unwrap().depth;
        assert_eq!((depth(1), depth(3)), (1, 2));
    }

    #[test]
    fn lines_drawn_leftwards_are_placed_where_they_are_seen() {
        let line = |id: &str, kind: &str| with(shape(id, kind, [100.0, 50.0, 80.0, 30.0]), json!({ "points": [[0, 0], [-80, -30]] }));
        let scene = json!({ "elements": [shape("box", "rectangle", [10.0, 10.0, 95.0, 45.0]), line("l", "line"), line("a", "arrow")] });
        let text = to_text(&scene.to_string()).unwrap();
        assert!(text.contains("covering [10,10,95,45]"), "{text}");
        assert!(text.contains("\n  #1 line [20,20,80,30]\n"), "{text}");
        assert!(text.ends_with("#2 (100,50) -- (20,20)\n"), "{text}");
    }

    #[test]
    fn obsidian_drawings_read_the_same() {
        let scene = json!({ "elements": [with(shape("t", "text", [1.0, 2.0, 3.0, 4.0]), json!({ "text": "中文" }))] }).to_string();
        let packed = lz_str::compress_to_base64(&scene);
        let (head, tail) = packed.split_at(20);
        let file = |lang: &str, body: &str| format!("---\n---\n# Excalidraw Data\n\n%%\n## Drawing\n```{lang}\n{body}\n```\n%%");
        for (lang, body) in [("json", scene.clone()), ("compressed-json", format!("{head}\n\n{tail}"))] {
            let text = to_text(&file(lang, &body)).unwrap();
            assert!(text.ends_with("#0 text [1,2,3,4] \"中文\"\n"), "{text}");
            assert_eq!(text.contains("LZString"), lang == "compressed-json");
        }
        assert_eq!(to_text(&file("compressed-json", "broken")), None);
        assert!(is_drawing(Path::new("/a/b.Excalidraw.md")) && !is_drawing(Path::new("/a/b.md")));
    }

    #[test]
    fn other_json_is_not_a_drawing() {
        assert_eq!(to_text("{}"), None);
        assert_eq!(to_text("not json"), None);
        assert!(to_text(r#"{"elements":[]}"#).unwrap().contains("empty"));
    }
}
