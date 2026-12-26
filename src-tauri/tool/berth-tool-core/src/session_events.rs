//! 把会话文件读成一串事件：谁说了什么、调了什么工具、返回了什么。`berth_sessions` 的查找、逐步查看与
//! 整理全文都用这一条流，所以步骤编号处处一致。
//!
//! 一条记录先按 `log.rows` 的规则认，没有命中再按 `message` 声明读。两边都认不出、又没列在 `log.ignore` 里的，
//! 按类型记进 [`Coverage`]：Agent 改了格式时看得见，不会悄悄漏掉。各 Agent 的差别只在声明里。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;

use crate::session_files::{collect_files, entries, file_id, find_session, first, lines, plain_text, record_messages, records, Entry, Line};
use crate::sessions::{
    file_extension, json_document_records, message_record, read_document, record_matches, select_json,
    select_json_with_path, sibling_document, value_string, value_text, RecordMatch, Selector, SessionSpec,
};

/// `sessions.json` 的 `log`。
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogSpec {
    /// 同目录里记得更全的文件（可用 `{@path.…}`）；没有这个文件就读会话文件本身。
    #[serde(default)]
    pub file: Option<String>,
    /// 记录的序号。没有声明 `inherited` 时按它排好再读：有的 Agent 不按顺序写文件。
    #[serde(default)]
    pub order: Option<Selector>,
    /// 子会话开头照抄的父会话历史：会话记录里的这个位置给出自己第一条记录的 `order`。
    #[serde(default)]
    pub inherited: Option<Selector>,
    /// 一个会话接着上一个文件往下写时。
    #[serde(default)]
    pub continues: Option<ContinueSpec>,
    /// 组成类型名的几个位置，如 `["/type", "/attachment/type"]` → `attachment/date`。
    #[serde(default)]
    pub types: Vec<Selector>,
    /// 从上到下第一条命中的生效。
    #[serde(default)]
    pub rows: Vec<RowSpec>,
    /// 不记调用 id 的 Agent：并行的几次调用都在同一条记录里，下一条带调用的记录就是下一批。
    #[serde(default)]
    pub calls_together: bool,
    /// 没有单独的成败标志、但 Agent 在返回里写了固定字样时：从上到下第一条出现的生效。
    /// `text` 为空的一条对什么都成立，用在“没标失败就是成功”的 Agent。
    #[serde(default)]
    pub marks: Vec<Mark>,
    /// 只在返回的前多少个字里找 `marks`，免得把命令输出里的字样当成标志；缺省看全文。
    #[serde(default)]
    pub mark_within: Option<usize>,
    /// 已知与会话内容无关的类型。
    #[serde(default)]
    pub ignore: BTreeSet<String>,
    #[serde(default)]
    pub children: Option<ChildSpec>,
    /// 压缩记在同目录另一个文件里时。
    #[serde(default)]
    pub compaction: Option<CompactionSpec>,
}

/// 会话记录里写着前面的内容在哪个文件、用到哪条为止。
#[derive(Debug, Clone, Deserialize)]
pub struct ContinueSpec {
    /// 上一个文件的 id。
    pub from: Selector,
    /// 只取上一个文件里 `order` 小于它的记录，后面的已经作废。
    pub until: Selector,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RowSpec {
    /// JSON pointer → 要满足的条件，全部满足才算命中。
    pub when: BTreeMap<String, Test>,
    #[serde(rename = "as")]
    pub kind: RowKind,
    #[serde(default)]
    pub text: Option<Selector>,
    #[serde(default)]
    pub id: Option<Selector>,
    #[serde(default)]
    pub name: Option<Selector>,
    #[serde(default)]
    pub input: Option<Selector>,
    /// 工具的返回；调用与返回记在同一条记录里时写在 `call` 上。
    #[serde(default)]
    pub output: Option<Selector>,
    /// 命中这条就说明成败；没有就是会话里没记。
    #[serde(default)]
    pub failed: Option<bool>,
    /// 这条规则只取记录的一部分：其余照常往下认，排在它前面（如正文之外还记了一句报错）。
    #[serde(default)]
    pub more: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RowKind {
    User,
    Agent,
    /// 系统注入、任务通知、其他 Agent 的来信：不是用户说的。
    Note,
    /// 压缩上下文时写的摘要。
    Summary,
    Call,
    Result,
    Ignore,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Test {
    /// 有没有值。
    Present(bool),
    Equals(RecordMatch),
    Prefix { prefix: Vec<String> },
}

impl Test {
    pub(crate) fn passes(&self, value: Option<&Value>) -> bool {
        match self {
            Self::Present(expected) => value.is_some_and(|value| !value.is_null()) == *expected,
            Self::Equals(expected) => value.and_then(value_string).is_some_and(|actual| expected.matches(&actual)),
            Self::Prefix { prefix } => value.and_then(value_text).is_some_and(|text| {
                prefix.iter().any(|prefix| text.trim_start().starts_with(prefix.as_str()))
            }),
        }
    }
}

/// 子会话的文件在哪、属于谁。没声明时改从派活那一步的返回里找能打开的会话 id。
#[derive(Debug, Clone, Deserialize)]
pub struct ChildSpec {
    /// 文件模式，语法同 `files`。
    pub files: String,
    /// 父会话 id；取自会话记录或文件路径。
    pub parent: Selector,
    /// 派活时用的名字，返回里没有 id 时靠它对上是哪一步；都没有就比对派活的那句话。
    #[serde(default)]
    pub name: Option<Selector>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Mark {
    pub text: String,
    pub failed: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CompactionSpec {
    pub file: String,
    /// 压缩了前多少条记录。
    pub after: Selector,
    pub text: Selector,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Who {
    User,
    Agent,
    Note,
    Summary,
}

impl Who {
    pub fn label(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Agent => "agent",
            Self::Note => "note",
            Self::Summary => "summary",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Said { who: Who, text: String },
    Call { id: Option<String>, name: String, arguments: String },
    Result { id: Option<String>, text: String, failed: Option<bool> },
}

/// 这个会话读全了没有。
#[derive(Debug, Default, PartialEq)]
pub struct Coverage {
    pub records: usize,
    /// 文档太大或读不出来。
    pub unreadable: bool,
    pub bad_lines: usize,
    pub long_lines: usize,
    pub unfinished: bool,
    /// 认不出的记录与内容块，按类型计数。
    pub unknown: BTreeMap<String, usize>,
    /// 认得但不输出的：思考过程、图片。
    pub omitted: BTreeMap<String, usize>,
    /// 从父会话照抄来、已跳过的记录。
    pub inherited: usize,
    /// 声明了更全的文件，但这个会话没有。
    pub missing_file: Option<String>,
}

/// 实际要读的文件。
pub fn log_path(spec: &SessionSpec, path: &Path) -> PathBuf {
    let fuller = spec.log.file.as_deref().and_then(|file| sibling_document(path, file));
    fuller.filter(|file| file.is_file()).unwrap_or_else(|| path.to_owned())
}

/// 一个会话分在几个文件里时，按先后给出每个文件与读到哪条为止。
fn chain(spec: &SessionSpec, path: &Path, source: PathBuf) -> Vec<(PathBuf, Option<u64>)> {
    let Some(continues) = &spec.log.continues else { return vec![(source, None)] };
    // 续写的文件名是 `…<会话 id>_<自己的 id>`；给的是第一个文件时从最新的续篇往回找。
    let id = spec.session.id.as_ref().and_then(|id| session_field(spec, path, id));
    let next = id.filter(|id| file_id(path).ends_with(id.as_str())).and_then(|id| {
        let root = crate::paths::expand_tilde(&spec.path);
        let mut files = Vec::new();
        collect_files(&root, &root, file_extension(&spec.storage)?, spec.files.as_deref(), &mut files);
        let id = format!("{id}_");
        files.retain(|(_, file)| file_id(file).contains(&id));
        files.into_iter().map(|(_, file)| file).max_by(|a, b| a.file_name().cmp(&b.file_name()))
    });
    let mut parts = vec![(next.unwrap_or(source), None)];
    while let Some((from, until)) = parts.last().and_then(|(file, _)| {
        let record = session_record(spec, file)?;
        let from = value_string(&select_json(&record, &continues.from)?)?;
        let until = select_json(&record, &continues.until)?.as_u64()?;
        Some((find_file(spec, &from)?, until))
    }) {
        if parts.iter().any(|(file, _)| *file == from) {
            break;
        }
        parts.push((from, Some(until)));
    }
    parts.reverse();
    parts
}

/// 从头读一遍。`each` 依次收到：第几条记录、记录里的时间、事件。
pub fn read_events(spec: &SessionSpec, path: &Path, mut each: impl FnMut(usize, Option<&Value>, Event)) -> Coverage {
    read_items(spec, path, |record, time, item| {
        if let Item::Event(event) = item {
            each(record, time, event);
        }
    })
}

/// 每条记录先给原文，再给从它读出的事件。
pub(crate) enum Item<'a> {
    Record(&'a Value),
    Event(Event),
}

pub(crate) fn read_items(spec: &SessionSpec, path: &Path, mut each: impl FnMut(usize, Option<&Value>, Item)) -> Coverage {
    let log = &spec.log;
    let mut coverage = Coverage::default();
    let source = log_path(spec, path);
    if log.file.is_some() && source == path {
        coverage.missing_file = log.file.clone();
    }
    let compaction = log.compaction.as_ref().and_then(|compaction| {
        let document = read_document(&sibling_document(path, &compaction.file)?)?;
        let after = select_json(&document, &compaction.after)?.as_u64()? as usize;
        Some((after, select_json(&document, &compaction.text).and_then(|text| said(&text)).unwrap_or_default()))
    });
    let own = log.inherited.as_ref().and_then(|selector| select_json(&session_record(spec, path)?, selector)?.as_u64());
    let order = |record: &Value| log.order.as_ref().and_then(|selector| select_json(record, selector)?.as_u64());

    let mut read = |record: Value, coverage: &mut Coverage| {
        coverage.records += 1;
        if own.is_some_and(|own| order(&record).is_some_and(|at| at < own)) {
            coverage.inherited += 1;
            return;
        }
        let time = spec.message.as_ref().and_then(|message| select_json(&record, message.time.as_ref()?));
        each(coverage.records, time.as_ref(), Item::Record(&record));
        for event in read_record(spec, &record, coverage) {
            each(coverage.records, time.as_ref(), Item::Event(event));
        }
        if let Some((_, text)) = compaction.as_ref().filter(|(after, _)| *after == coverage.records) {
            each(coverage.records, None, Item::Event(Event::Said { who: Who::Summary, text: text.clone() }));
        }
    };
    if spec.storage == "json" {
        match json_document_records(spec, &source) {
            // 第一条是会话信息。
            Some(records) => records.into_iter().skip(1).for_each(|record| read(record, &mut coverage)),
            None => coverage.unreadable = true,
        }
        return coverage;
    }
    // 要排序的才整份放进内存。
    let mut waiting = Vec::new();
    let parts = chain(spec, path, source);
    let all = parts.iter().flat_map(|(file, until)| lines(file).map(move |line| (*until, line)));
    for (until, line) in all {
        match line {
            Line::Record(record) if until.is_some_and(|until| order(&record).is_some_and(|at| at >= until)) => {}
            Line::Record(record) if log.order.is_some() && log.inherited.is_none() => waiting.push(record),
            Line::Record(record) => read(record, &mut coverage),
            Line::Bad => coverage.bad_lines += 1,
            Line::TooLong => coverage.long_lines += 1,
            Line::Unfinished => coverage.unfinished = true,
        }
    }
    waiting.sort_by_key(|record| order(record).unwrap_or(0));
    waiting.into_iter().for_each(|record| read(record, &mut coverage));
    coverage
}

/// 单条记录里的事件；查找时先在原始行上筛过，不从头读。
pub fn record_events(spec: &SessionSpec, record: &Value) -> Vec<Event> {
    read_record(spec, record, &mut Coverage::default())
}

fn said(value: &Value) -> Option<String> {
    plain_text(value).or_else(|| value_text(value)).filter(|text| !text.trim().is_empty())
}

fn read_record(spec: &SessionSpec, record: &Value, coverage: &mut Coverage) -> Vec<Event> {
    let mut extra = Vec::new();
    for row in &spec.log.rows {
        if row.when.iter().all(|(at, test)| test.passes(record.pointer(at))) {
            extra.extend(row_events(row, record));
            if !row.more {
                return marked(spec, extra);
            }
        }
    }
    let mut events = declared_events(spec, record, coverage);
    events.append(&mut extra);
    marked(spec, events)
}

/// 没有成败标志的返回，按 `marks` 补上。
fn marked(spec: &SessionSpec, mut events: Vec<Event>) -> Vec<Event> {
    for event in &mut events {
        if let Event::Result { text, failed: failed @ None, .. } = event {
            let end = spec.log.mark_within.and_then(|chars| text.char_indices().nth(chars)).map_or(text.len(), |(at, _)| at);
            *failed = spec.log.marks.iter().find(|mark| text[..end].contains(&mark.text)).map(|mark| mark.failed);
        }
    }
    events
}

/// 按 `message` 声明读。
fn declared_events(spec: &SessionSpec, record: &Value, coverage: &mut Coverage) -> Vec<Event> {
    let message_spec = spec.message.as_ref().filter(|message| record_matches(record, message));
    let message = message_spec.map(|message| message_record(message, record));
    let role = message.as_ref().and_then(|message| value_string(message.role.as_ref()?));
    let (Some(message), Some(role)) = (message, role) else {
        let known = spec.session.record.is_some() && record_matches(record, &spec.session);
        let kind = kind_of(spec, record);
        if !known && !spec.log.ignore.contains(&kind) {
            *coverage.unknown.entry(kind).or_default() += 1;
        }
        return Vec::new();
    };
    if message.variant.as_ref().and_then(value_string).as_deref() == Some("reasoning") {
        *coverage.omitted.entry("thinking".into()).or_default() += 1;
        return Vec::new();
    }
    count_blocks(message.content.as_ref(), &spec.log.ignore, coverage);
    let mut events: Vec<Event> = record_messages(spec, record).iter().flat_map(message_events).collect();
    if matches!(role.as_str(), "system" | "developer") {
        let text = message.content.as_ref().and_then(if events.is_empty() { said } else { plain_text });
        events.extend(text.map(|text| Event::Said { who: Who::Note, text }));
    }
    events
}

fn row_events(row: &RowSpec, record: &Value) -> Vec<Event> {
    let field = |selector: &Option<Selector>| selector.as_ref().and_then(|selector| select_json(record, selector));
    let text = |selector| field(selector).as_ref().and_then(said);
    let id = || field(&row.id).as_ref().and_then(value_string);
    let speak = |who| Event::Said { who, text: text(&row.text).unwrap_or_default() };
    let events = match row.kind {
        RowKind::Ignore => Vec::new(),
        RowKind::User => vec![speak(Who::User)],
        RowKind::Agent => vec![speak(Who::Agent)],
        RowKind::Note => vec![speak(Who::Note)],
        // 摘要没有正文也要标出压缩发生在哪。
        RowKind::Summary => return vec![speak(Who::Summary)],
        RowKind::Call => {
            let arguments = match field(&row.input) {
                Some(Value::String(text)) => text,
                Some(value) => value.to_string(),
                None => "{}".to_owned(),
            };
            let name = field(&row.name).as_ref().and_then(value_string).unwrap_or_else(|| "unnamed".to_owned());
            let mut events = vec![call_event(id(), name, arguments)];
            if row.output.is_some() {
                let text = text(&row.output).unwrap_or_default();
                events.push(Event::Result { id: id(), text, failed: row.failed });
            }
            events
        }
        RowKind::Result => {
            vec![Event::Result { id: id(), text: text(&row.output).unwrap_or_default(), failed: row.failed }]
        }
    };
    events.into_iter().filter(|event| !matches!(event, Event::Said { text, .. } if text.is_empty())).collect()
}

/// `record_messages` 的一条消息拆成事件。
fn message_events(message: &Value) -> Vec<Event> {
    let string = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
    let text = string(&message["content"]).unwrap_or_default();
    if message["role"] == "tool" {
        let failed = message.get("is_error").and_then(Value::as_bool);
        return vec![Event::Result { id: string(&message["tool_call_id"]), text, failed }];
    }
    let who = if message["role"] == "user" { Who::User } else { Who::Agent };
    let mut events = Vec::new();
    if !text.trim().is_empty() {
        events.push(Event::Said { who, text });
    }
    events.extend(message["tool_calls"].as_array().into_iter().flatten().map(|call| {
        call_event(
            string(&call["id"]),
            string(&call["function"]["name"]).unwrap_or_default(),
            string(&call["function"]["arguments"]).unwrap_or_default(),
        )
    }));
    events
}

fn call_event(id: Option<String>, name: String, arguments: String) -> Event {
    let (name, arguments) = inner_call(&arguments).unwrap_or((name, arguments));
    Event::Call { id, name, arguments }
}

/// 有的 Agent 经一个总工具转调 MCP 工具，真名和参数写在它的参数里：换成里面那个，
/// 查找、展开和统计看到的就是实际调用的工具。只带工具名、没有服务器也没有参数的，得没有别的字段才算转调。
fn inner_call(arguments: &str) -> Option<(String, String)> {
    let fields: Value = serde_json::from_str(arguments).ok()?;
    // 有的 Agent 给字符串参数再套一层引号。
    let text = |keys: &[&str]| {
        first(&fields, keys)?.as_str().map(|text| text.trim_matches('"').to_owned()).filter(|text| !text.is_empty())
    };
    let tool = text(&["tool", "tool_name", "toolName", "ToolName"])?;
    let server = text(&["server", "server_name", "serverName", "ServerName"]);
    let input = first(&fields, &["args", "arguments", "Arguments", "tool_input", "toolInput"]);
    if server.is_none() && input.is_none() && fields.as_object()?.len() > 1 {
        return None;
    }
    let name = match server {
        Some(server) if !tool.contains(&server) => format!("{server}__{tool}"),
        _ => tool,
    };
    let input = match input {
        Some(Value::String(text)) if !text.is_empty() => text.clone(),
        Some(value @ (Value::Object(_) | Value::Array(_))) => value.to_string(),
        _ => "{}".to_owned(),
    };
    Some((name, input))
}

/// 内容块里没有输出的部分。
fn count_blocks(content: Option<&Value>, ignore: &BTreeSet<String>, coverage: &mut Coverage) {
    for block in content.and_then(Value::as_array).into_iter().flatten() {
        let Some(kind) = block["type"].as_str() else { continue };
        match kind {
            "text" | "input_text" | "output_text" | "summary_text" | "tool_use" | "toolCall" | "tool_call" => {}
            "tool_result" | "toolResult" => count_blocks(first(block, &["content", "output"]), ignore, coverage),
            "thinking" | "redacted_thinking" => *coverage.omitted.entry("thinking".into()).or_default() += 1,
            "image" | "input_image" => *coverage.omitted.entry("images".into()).or_default() += 1,
            other => {
                let kind = format!("block:{other}");
                if !ignore.contains(&kind) {
                    *coverage.unknown.entry(kind).or_default() += 1;
                }
            }
        }
    }
}

fn kind_of(spec: &SessionSpec, record: &Value) -> String {
    let default = [Selector::One("/type".into())];
    let types = if spec.log.types.is_empty() { &default[..] } else { &spec.log.types };
    let parts: Vec<_> = types.iter().filter_map(|at| select_json(record, at).as_ref().and_then(value_string)).collect();
    if parts.is_empty() { "(no type)".to_owned() } else { parts.join("/") }
}

/// 文件名以这个 id 结尾的文件；续写的文件头里是会话 id，不是自己的。
fn find_file(spec: &SessionSpec, id: &str) -> Option<PathBuf> {
    let root = crate::paths::expand_tilde(&spec.path);
    let mut files = Vec::new();
    collect_files(&root, &root, file_extension(&spec.storage)?, spec.files.as_deref(), &mut files);
    files.into_iter().map(|(_, file)| file).find(|file| file_id(file).ends_with(id))
}

fn session_record(spec: &SessionSpec, path: &Path) -> Option<Value> {
    records(spec, path).find(|record| record_matches(record, &spec.session))
}

#[derive(Debug, Clone, PartialEq)]
pub struct Child {
    /// 拿它能再打开这个会话。
    pub id: String,
    pub name: Option<String>,
    /// 交给它的第一句话，全文。
    pub asked: Option<String>,
}

/// 会话文件的 `selector`：只看路径就能定的不打开文件。
fn session_field(spec: &SessionSpec, path: &Path, selector: &Selector) -> Option<String> {
    let on_path = selector.entries().all(|entry| entry.starts_with("@path."));
    let record = if on_path { Value::Null } else { session_record(spec, path)? };
    select_json_with_path(&record, selector, path).as_ref().and_then(value_string)
}

/// `ids`（会话 id 与文件名）派出去的会话，先后同修改时间；`since` 是会话开始的毫秒数。
pub fn children(spec: &SessionSpec, path: &Path, ids: &[String], since: u64) -> Vec<Child> {
    let (Some(child), Some(extension)) = (&spec.log.children, file_extension(&spec.storage)) else {
        return Vec::new();
    };
    let root = crate::paths::expand_tilde(&spec.path);
    let mut files = Vec::new();
    collect_files(&root, &root, extension, Some(&child.files), &mut files);
    files.retain(|(updated_at, file)| *updated_at >= since && file != path);
    files.sort();
    files
        .into_iter()
        .filter(|(_, file)| session_field(spec, file, &child.parent).is_some_and(|parent| ids.contains(&parent)))
        .map(|(_, file)| Child {
            name: child.name.as_ref().and_then(|name| session_field(spec, &file, name)),
            id: address(spec, &file),
            asked: entries(spec, &file).find_map(|entry| match entry {
                Entry::User(text) => Some(text.trim().to_owned()),
                _ => None,
            }),
        })
        .collect()
}

/// 这个会话是谁派出来的。
pub fn parent(spec: &SessionSpec, path: &Path) -> Option<String> {
    let child = spec.log.children.as_ref()?;
    let root = crate::paths::expand_tilde(&spec.path);
    if !crate::sessions::matches_file_pattern(&root, path, &child.files) {
        return None;
    }
    session_field(spec, path, &child.parent).filter(|parent| *parent != file_id(path))
}

/// 拿什么 id 能再打开这个文件：子 Agent 的文件可能与主会话同一个会话 id，那就用文件名。
pub fn address(spec: &SessionSpec, path: &Path) -> String {
    let id = spec.session.id.as_ref().and_then(|id| session_field(spec, path, id));
    id.filter(|id| find_session(spec, id).is_some_and(|(found, _)| found == path)).unwrap_or_else(|| file_id(path))
}

/// 派活那一步的返回里能打开的会话 id（没声明 `children` 的 Agent）。
pub fn sessions_named_in(spec: &SessionSpec, text: &str, own: &str) -> Vec<Child> {
    let mut words: Vec<&str> = text
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
        .filter(|word| word.len() >= 16 && word.contains(|c: char| c.is_ascii_digit()) && *word != own)
        .collect();
    let mut seen = BTreeSet::new();
    words.retain(|word| seen.insert(*word));
    // ponytail: 每个词要扫一遍目录，只看前几个；真有 Agent 把 id 放在后面再改成声明位置。
    words.truncate(8);
    words.retain(|word| find_session(spec, word).is_some());
    words.into_iter().map(|id| Child { id: id.to_owned(), name: None, asked: None }).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn write(path: &Path, lines: &[Value]) {
        std::fs::write(path, lines.iter().map(|line| format!("{line}\n")).collect::<String>()).unwrap();
    }

    fn texts(spec: &SessionSpec, path: &Path) -> (Vec<String>, Coverage) {
        let mut texts = Vec::new();
        let coverage = read_events(spec, path, |_, _, event| match event {
            Event::Said { who, text } => texts.push(format!("{}:{text}", who.label())),
            Event::Call { name, .. } => texts.push(format!("call:{name}")),
            Event::Result { text, failed, .. } => texts.push(format!("result:{text}:{failed:?}")),
        });
        (texts, coverage)
    }

    /// 读不全的地方都数得出来：没见过的类型、坏行、还没写完的末行。
    #[test]
    fn whatever_is_not_read_is_counted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.jsonl");
        let spec: SessionSpec = serde_json::from_value(json!({
            "storage": "jsonl", "path": dir.path(), "session": {},
            "message": { "record": "message", "role": "/role", "content": "/content" },
            "log": { "types": ["/type", "/kind"], "ignore": ["tick"],
                "marks": [{ "text": "exit 0", "failed": false }, { "text": "exit ", "failed": true }], "markWithin": 8 }
        }))
        .unwrap();
        let lines = [
            json!({ "type": "message", "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "a", "content": "exit 1" },
                { "type": "tool_result", "tool_use_id": "b", "content": "ok, later says exit 1" },
                { "type": "text", "text": "同一条里的话" }, { "type": "video" }] }),
            json!({ "type": "new", "kind": "thing" }),
            json!({ "type": "tick" }),
        ];
        let body: String = lines.iter().map(|line| format!("{line}\n")).collect();
        std::fs::write(&path, format!("{body}{{broken\n{{\"type\":\"mess")).unwrap();
        let (texts, coverage) = texts(&spec, &path);
        assert_eq!(texts, ["result:exit 1:Some(true)", "result:ok, later says exit 1:None", "user:同一条里的话"]);
        let unknown: Vec<_> = coverage.unknown.keys().map(String::as_str).collect();
        assert_eq!(unknown, ["block:video", "new/thing"]);
        assert!(coverage.bad_lines == 1 && coverage.unfinished, "{coverage:?}");
    }

    #[test]
    fn a_relayed_call_is_the_tool_it_reaches() {
        let inner = |arguments: Value| inner_call(&arguments.to_string());
        let is = |name: &str, arguments: &str| Some((name.to_owned(), arguments.to_owned()));
        assert_eq!(inner(json!({ "tool": "berth_list", "server": "berth", "args": "{\"find\":\"x\"}" })), is("berth_list", "{\"find\":\"x\"}"));
        assert_eq!(inner(json!({ "tool_name": "berth__berth_list", "tool_input": { "find": "x" } })), is("berth__berth_list", "{\"find\":\"x\"}"));
        assert_eq!(
            inner(json!({ "ServerName": "\"context7\"", "ToolName": "\"query-docs\"", "Arguments": {}, "toolSummary": "docs" })),
            is("context7__query-docs", "{}")
        );
        assert_eq!(inner(json!({ "tool": "memory_index" })), is("memory_index", "{}"));
        // 自己就有叫 tool 的参数、列出服务器的工具，都不是转调。
        assert_eq!(inner(json!({ "action": "find", "tool": "berth_" })), None);
        assert_eq!(inner(json!({ "server": "berth" })), None);
        assert_eq!(inner(json!({ "command": "ls" })), None);
    }

    /// 会话接着写在另一个文件里：从哪个文件打开都给完整的，作废的尾巴不要。
    #[test]
    fn a_session_split_across_files_reads_as_one() {
        let dir = tempfile::tempdir().unwrap();
        let spec: SessionSpec = serde_json::from_value(json!({
            "storage": "jsonl", "path": dir.path(), "files": "**/*.jsonl", "locate": "**/none-{id}.jsonl", "locateAlso": ["**/*-{id}.jsonl"],
            "session": { "record": "meta", "id": "/id" },
            "message": { "record": "message", "role": "/role", "content": "/content" },
            "log": { "order": "/n", "inherited": "/own", "continues": { "from": "/base/id", "until": "/base/end" } }
        }))
        .unwrap();
        let said = |n: u64, text: &str| json!({ "type": "message", "n": n, "role": "user", "content": text });
        let first = dir.path().join("1-main.jsonl");
        write(&first, &[json!({ "type": "meta", "id": "main" }), said(1, "一"), said(2, "作废")]);
        let base = |id: &str, end: u64| json!({ "type": "meta", "id": "main", "base": { "id": id, "end": end } });
        write(&dir.path().join("2-main_x.jsonl"), &[base("main", 2), said(2, "二"), said(3, "作废")]);
        write(&dir.path().join("3-main_y.jsonl"), &[base("x", 3), said(3, "三")]);
        assert_eq!(texts(&spec, &first).0, ["user:一", "user:二", "user:三"]);
    }
}
