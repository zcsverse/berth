//! 就地改字：新旧文字逐段比对，只动变了的那几个字，其余 run、图片、批注锚点、段落级别原样保留。
//! Word 段落、Word 单元格与 PPT 文本框共用。

use std::ops::Range;

use quick_xml::events::Event;
use quick_xml::Reader;

use super::xml_util::{get_attr, local_name, text_of, Span};
use super::OfficeError;

/// 段落里承载可见文字的一个元素：`<x:t>`，或算作一个字符的换行 / 制表符。
#[derive(Debug, Clone)]
pub struct Segment {
    pub span: Span,
    /// 所在的 run（`<x:r>`）；PPT 的 `<a:br>` 不在 run 里。
    pub run: Option<Span>,
    /// 在自动更新的域（PPT `<a:fld>`，如页码、日期）里。
    pub is_field: bool,
    pub is_text: bool,
    pub text: String,
}

/// 里面的字不属于这一段：文本框另有自己的段落；删掉和移走的修订已经不在正文里。
const APART: [&[u8]; 3] = [b"txbxContent", b"del", b"moveFrom"];

/// 有没有开着的 `<w:vanish>`。
fn hides(e: &quick_xml::events::BytesStart<'_>) -> bool {
    local_name(e.name().as_ref()) == b"vanish" && !matches!(get_attr(e, b"w:val").as_deref(), Some("0" | "false"))
}

/// 段落里有没有不列出来的字（文本框、隐藏文字）；改字时要留着它们。
pub fn has_unseen(p_xml: &str) -> bool {
    let mut reader = Reader::from_str(p_xml);
    while let Ok(event) = reader.read_event() {
        match &event {
            Event::Start(e) | Event::Empty(e) if hides(e) || local_name(e.name().as_ref()) == b"txbxContent" => return true,
            Event::Eof => break,
            _ => {}
        }
    }
    false
}

/// 按文档顺序列出段落里看得见的文字元素，文本框、隐藏文字、删掉的修订不算（[`has_unseen`]）。`breaks` 是算作一个字符的元素名与对应字符。
/// 读取与修改都以此为准，读到什么就能按什么改。
pub fn segments(p_xml: &str, breaks: &[(&[u8], char)]) -> Result<Vec<Segment>, OfficeError> {
    let mut reader = Reader::from_str(p_xml);
    let mut segs: Vec<Segment> = Vec::new();
    // 未闭合的 run：起点、是否域、其内第一个文字元素的序号、是否隐藏
    let mut runs: Vec<(usize, bool, usize, bool)> = Vec::new();
    let mut props = 0usize;
    // 在 `APART` 里面有几层
    let mut apart = 0usize;
    // 未闭合的文字元素
    let mut open: Option<Segment> = None;
    loop {
        let start = reader.buffer_position() as usize;
        let event = reader
            .read_event()
            .map_err(|e| OfficeError::Corrupted(format!("malformed paragraph: {e}")))?;
        let end = reader.buffer_position() as usize;
        if apart > 0 && !matches!(event, Event::Eof) {
            match event {
                Event::Start(_) => apart += 1,
                Event::End(_) => apart -= 1,
                _ => {}
            }
            continue;
        }
        match &event {
            Event::Start(e) | Event::Empty(e) => {
                let is_empty = matches!(event, Event::Empty(_));
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if APART.contains(&name) {
                    apart = usize::from(!is_empty);
                    continue;
                }
                // 只认 run 现在的属性，不认里面记着的旧属性
                if props == 1 && hides(e) {
                    if let Some(run) = runs.last_mut() {
                        run.3 = true;
                    }
                }
                if matches!(name, b"pPr" | b"rPr") {
                    // 段落属性里的制表位也叫 `tab`，不是文字
                    props += usize::from(!is_empty);
                } else if props > 0 || open.is_some() {
                } else if matches!(name, b"r" | b"fld") {
                    if !is_empty {
                        runs.push((start, name == b"fld", segs.len(), false));
                    }
                } else {
                    let brk = breaks.iter().find(|(tag, _)| *tag == name);
                    if name == b"t" || brk.is_some() {
                        let seg = Segment {
                            span: Span { start, end },
                            run: None,
                            is_field: false,
                            is_text: brk.is_none(),
                            text: brk.map(|(_, ch)| ch.to_string()).unwrap_or_default(),
                        };
                        if is_empty {
                            segs.push(seg);
                        } else {
                            open = Some(seg);
                        }
                    }
                }
            }
            Event::End(e) => {
                let qname = e.name();
                match local_name(qname.as_ref()) {
                    b"pPr" | b"rPr" => props = props.saturating_sub(1),
                    b"r" | b"fld" if props == 0 => {
                        if let Some((run_start, is_field, first, is_hidden)) = runs.pop() {
                            if is_hidden {
                                segs.truncate(first);
                            }
                            for seg in segs[first..].iter_mut().filter(|seg| seg.run.is_none()) {
                                seg.run = Some(Span { start: run_start, end });
                                seg.is_field = is_field;
                            }
                        }
                    }
                    name if props == 0 && (name == b"t" || breaks.iter().any(|(tag, _)| *tag == name)) => {
                        if let Some(mut seg) = open.take() {
                            seg.span.end = end;
                            segs.push(seg);
                        }
                    }
                    _ => {}
                }
            }
            Event::Eof => return Ok(segs),
            _ => {
                if let Some(seg) = open.as_mut().filter(|seg| seg.is_text && props == 0) {
                    seg.text.push_str(&text_of(&event).unwrap_or_default());
                }
            }
        }
    }
}

pub fn joined(segs: &[Segment]) -> String {
    segs.iter().map(|seg| seg.text.as_str()).collect()
}

/// 把段落文字改成 `new`：只重写有变动的文字元素。`segs` 不能为空。
/// `render` 给出承载一段文字的 XML：文字元素整个换成它；换行 / 制表符旁边要加字时把它放在旁边。
pub fn replace_text(
    p_xml: &str,
    segs: &[Segment],
    new: &str,
    render: &dyn Fn(&Segment, &str) -> Result<String, OfficeError>,
) -> Result<String, OfficeError> {
    // 每个旧字符在第几个元素、元素内第几个
    let chars: Vec<(usize, usize, char)> = segs
        .iter()
        .enumerate()
        .flat_map(|(idx, seg)| seg.text.chars().enumerate().map(move |(off, ch)| (idx, off, ch)))
        .collect();
    let mut keep = vec![true; chars.len()];
    let mut adds: Vec<Vec<(usize, String)>> = vec![Vec::new(); segs.len()];
    for (range, added) in diff(&joined(segs), new) {
        if !added.is_empty() {
            let (idx, off) = anchor(segs, &chars, &range);
            adds[idx].push((off, added));
        }
        keep[range].fill(false);
    }

    let mut out = p_xml.to_owned();
    let mut last = chars.len();
    for (idx, seg) in segs.iter().enumerate().rev() {
        let first = last - seg.text.chars().count();
        let own = first..last;
        last = first;
        if adds[idx].is_empty() && keep[own.clone()].iter().all(|kept| *kept) {
            continue;
        }
        let added_at = |off: usize| {
            adds[idx].iter().filter(move |(at, _)| *at == off).map(|(_, text)| text.as_str()).collect::<String>()
        };
        let replacement = if seg.is_text {
            let mut text = String::new();
            for at in own.clone() {
                text.push_str(&added_at(at - first));
                if keep[at] {
                    text.push(chars[at].2);
                }
            }
            text.push_str(&added_at(own.len()));
            render(seg, &text)?
        } else {
            let side = |text: String| if text.is_empty() { Ok(text) } else { render(seg, &text) };
            let raw = if keep[first] { &p_xml[seg.span.start..seg.span.end] } else { "" };
            format!("{}{raw}{}", side(added_at(0))?, side(added_at(1))?)
        };
        out.replace_range(seg.span.start..seg.span.end, &replacement);
    }
    Ok(out)
}

/// 新字放进哪个元素：替换时跟被换掉的第一段文字，纯插入时接在前一个字后面（与 Word 打字一致）。
fn anchor(segs: &[Segment], chars: &[(usize, usize, char)], range: &Range<usize>) -> (usize, usize) {
    let is_text = |(idx, _): &(usize, usize)| segs[*idx].is_text;
    let at = |pos: usize| chars.get(pos).map(|(idx, off, _)| (*idx, *off));
    if !range.is_empty() {
        let replaced: Vec<(usize, usize)> = range.clone().filter_map(at).collect();
        return replaced.iter().copied().find(is_text).unwrap_or(replaced[0]);
    }
    let before = range.start.checked_sub(1).and_then(at).map(|(idx, off)| (idx, off + 1));
    let after = at(range.start);
    before
        .filter(is_text)
        .or(after.filter(is_text))
        .or(before)
        .or(after)
        .unwrap_or_else(|| (segs.iter().position(|seg| seg.is_text).unwrap_or(0), 0))
}

/// 比对上限（词数相乘）；超过就把中间整段当作一处替换。
const MAX_DIFF_CELLS: usize = 4_000_000;

/// 新旧文字的差异：被换掉的旧字符区间与换上的文字，按先后排列。
fn diff(old: &str, new: &str) -> Vec<(Range<usize>, String)> {
    let (old, new) = (words(old), words(new));
    let prefix = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let suffix =
        old[prefix..].iter().rev().zip(new[prefix..].iter().rev()).take_while(|(a, b)| a == b).count();
    let start: usize = old[..prefix].iter().map(|word| word.chars().count()).sum();
    let (old, new) = (&old[prefix..old.len() - suffix], &new[prefix..new.len() - suffix]);
    if old.is_empty() && new.is_empty() {
        return Vec::new();
    }
    let total: usize = old.iter().map(|word| word.chars().count()).sum();
    let whole = vec![(start..start + total, new.concat())];
    if old.is_empty() || new.is_empty() || old.len().saturating_mul(new.len()) > MAX_DIFF_CELLS {
        return whole;
    }

    // 最长公共子序列：lcs[i][j] 是 old[i..] 与 new[j..] 的公共词数
    let width = new.len() + 1;
    let mut lcs = vec![0u32; (old.len() + 1) * width];
    for i in (0..old.len()).rev() {
        for j in (0..new.len()).rev() {
            lcs[i * width + j] = if old[i] == new[j] {
                lcs[(i + 1) * width + j + 1] + 1
            } else {
                lcs[(i + 1) * width + j].max(lcs[i * width + j + 1])
            };
        }
    }
    let mut edits: Vec<(Range<usize>, String)> = Vec::new();
    let (mut i, mut j, mut pos, mut same) = (0, 0, start, 0);
    let mut current: Option<(Range<usize>, String)> = None;
    while i < old.len() || j < new.len() {
        if i < old.len() && j < new.len() && old[i] == new[j] {
            edits.extend(current.take());
            let len = old[i].chars().count();
            (i, j, pos, same) = (i + 1, j + 1, pos + len, same + 1);
            continue;
        }
        let edit = current.get_or_insert_with(|| (pos..pos, String::new()));
        if j == new.len() || (i < old.len() && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
            pos += old[i].chars().count();
            edit.0.end = pos;
            i += 1;
        } else {
            edit.1.push_str(new[j]);
            j += 1;
        }
    }
    edits.extend(current);
    // 旧字大半没留下就是重写：零星撞上的字不该带着旧格式散落在新句子里
    if same * 2 < old.len() {
        whole
    } else {
        edits
    }
}

/// 连续的英文字母与数字算一个词（数字整个换，不拆成几位），其余一字一词。
fn words(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let len = match rest.find(|ch: char| !ch.is_ascii_alphanumeric()) {
            Some(0) => first.len_utf8(),
            Some(len) => len,
            None => rest.len(),
        };
        let (word, tail) = rest.split_at(len);
        out.push(word);
        rest = tail;
    }
    out
}

/// 一个旧段落的去处。
#[derive(Debug, PartialEq)]
pub enum Piece {
    /// 在原段落上改成这些字
    Edit(String),
    /// 照原段落的样式新建一段
    Clone(String),
}

/// 多段文字（一行一段）改写时，每个旧段落变成哪几段；空的表示删掉。
/// 首尾没变的段落先对上，中间的按顺序一一对应，多出来的照最后对上的那段新建。
// ponytail: 中间段落只按顺序对，不按相似度；同时改写又插入多段时新段的级别可能要再调。
pub fn plan_paragraphs(old: &[String], new: &str) -> Vec<Vec<Piece>> {
    let lines: Vec<&str> = new.split('\n').collect();
    // 段内换行也占一行
    let height = |text: &str| text.matches('\n').count() + 1;
    let mut plan: Vec<Vec<Piece>> = old.iter().map(|_| Vec::new()).collect();
    let (mut first, mut top) = (0, 0);
    while first < old.len() {
        let next = top + height(&old[first]);
        if next > lines.len() || lines[top..next].join("\n") != old[first] {
            break;
        }
        plan[first].push(Piece::Edit(old[first].clone()));
        (first, top) = (first + 1, next);
    }
    let (mut last, mut bottom) = (old.len(), lines.len());
    while last > first {
        let size = height(&old[last - 1]);
        if bottom < top + size || lines[bottom - size..bottom].join("\n") != old[last - 1] {
            break;
        }
        plan[last - 1].push(Piece::Edit(old[last - 1].clone()));
        (last, bottom) = (last - 1, bottom - size);
    }
    for idx in first..last {
        let (left, others) = (bottom - top, last - idx - 1);
        if left == 0 {
            break;
        }
        let size = height(&old[idx]);
        let size = if left >= size + others { size } else { 1 };
        plan[idx].push(Piece::Edit(lines[top..top + size].join("\n")));
        top += size;
    }
    let extra = lines[top..bottom].iter().map(|line| Piece::Clone((*line).to_owned()));
    if last > 0 {
        plan[last - 1].extend(extra);
    } else if let Some(pieces) = plan.first_mut() {
        pieces.splice(0..0, extra);
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_only_reports_what_changed_and_treats_a_rewrite_as_one_edit() {
        assert_eq!(
            diff("收入1200万元，增长15%", "收入1350万元，增长18%"),
            [(2..6, "1350".to_owned()), (11..13, "18".to_owned())]
        );
        assert_eq!(diff("相同", "相同"), []);
        assert_eq!(diff("", "新"), [(0..0, "新".to_owned())]);
        assert_eq!(diff("甲的乙丙丁", "全新的一句话"), [(0..5, "全新的一句话".to_owned())]);
    }

    #[test]
    fn paragraphs_keep_their_place_when_lines_are_added_or_removed() {
        let edit = |text: &str| Piece::Edit(text.into());
        let clone = |text: &str| Piece::Clone(text.into());
        let old = |lines: &[&str]| lines.iter().map(|line| (*line).to_owned()).collect::<Vec<_>>();
        assert_eq!(plan_paragraphs(&old(&["A", "B", "C"]), "A\nC"), [vec![edit("A")], vec![], vec![edit("C")]]);
        assert_eq!(plan_paragraphs(&old(&["A", "B"]), "A\nX\nB"), [vec![edit("A"), clone("X")], vec![edit("B")]]);
        assert_eq!(plan_paragraphs(&old(&["A"]), "X\nA"), [vec![clone("X"), edit("A")]]);
        assert_eq!(plan_paragraphs(&old(&["A\nB", "C"]), "A\nB2\nC"), [vec![edit("A\nB2")], vec![edit("C")]]);
        assert_eq!(plan_paragraphs(&old(&["A", "B"]), ""), [vec![edit("")], vec![]]);
        assert_eq!(plan_paragraphs(&old(&["A"]), "A2\nB"), [vec![edit("A2"), clone("B")]]);
    }
}
