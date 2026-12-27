//! `berth_browser`：在 GUI 的浏览器动作之上选标签、整理页面文本、做完动作顺带看结果。

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::{opt_bool, opt_str, opt_u64, req_str, text};

/// 直接给出的内容里一行最多这么长；整行在文件里。
const MAX_LINE_CHARS: usize = 800;
const MAX_URLS: usize = 6;

/// 操作用的编号，如 `@e12`、`@f1:e3`。
static REF: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"@(?:f\d+:)?e\d+ ?").expect("valid"));

/// 标签 → 快照（网址、各行）。
type Pages = HashMap<String, (String, HashSet<String>)>;

/// 每个标签上次给出的快照，供 `diff` 只取变化；关标签时清掉。
static LAST_PAGE: LazyLock<Mutex<Pages>> = LazyLock::new(Default::default);

fn last_pages() -> std::sync::MutexGuard<'static, Pages> {
    LAST_PAGE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default().trim()
}

async fn act(payload: Value) -> Result<Value, String> {
    let result = tokio::task::spawn_blocking(move || crate::gui_client::browser_action(payload))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.message)?;
    if result["ok"] == false {
        return Err(result["error"].as_str().unwrap_or("browser action failed").to_owned());
    }
    Ok(result)
}

/// 会改变页面的动作。超时只说明没等到回话，动作多半已经生效，提醒先看再说，别重复做。
async fn change(payload: Value) -> Result<Value, String> {
    act(payload).await.map_err(unconfirmed)
}

fn unconfirmed(error: String) -> String {
    if error.to_lowercase().contains("timed out") {
        format!("{error}. The action may already have taken effect; check with `list` or `snapshot` before repeating it.")
    } else {
        error
    }
}

async fn tabs() -> Result<Vec<Value>, String> {
    match act(json!({ "action": "list" })).await?["tabs"].take() {
        Value::Array(tabs) => Ok(tabs),
        _ => Err("unexpected browser tab listing".to_owned()),
    }
}

fn describe_tabs<'a>(tabs: impl IntoIterator<Item = &'a Value>) -> String {
    let lines: Vec<String> = tabs
        .into_iter()
        .map(|tab| {
            let visible = if tab["visible"] == true { " [visible]" } else { "" };
            format!("- {}{visible} {} | {}", field(tab, "tabId"), field(tab, "title"), field(tab, "url"))
        })
        .collect();
    if lines.is_empty() {
        "No browser tabs are open.".to_owned()
    } else {
        lines.join("\n")
    }
}

/// 省略时取唯一或正显示的标签；也接受网址、标题里的关键词。id 的 `browser:` 前缀写不写都认。
fn pick_tab(tabs: &[Value], wanted: Option<&str>) -> Result<String, String> {
    let hits: Vec<&Value> = match wanted {
        None if tabs.len() == 1 => tabs.iter().collect(),
        None => tabs.iter().filter(|tab| tab["visible"] == true).collect(),
        Some(wanted) => {
            if let Some(tab) = tabs.iter().find(|tab| {
                let id = field(tab, "tabId");
                id == wanted || id.strip_prefix("browser:") == Some(wanted)
            }) {
                return Ok(field(tab, "tabId").to_owned());
            }
            let query = wanted.to_lowercase();
            tabs.iter()
                .filter(|tab| ["url", "title"].iter().any(|key| field(tab, key).to_lowercase().contains(&query)))
                .collect()
        }
    };
    match hits.as_slice() {
        [tab] => Ok(field(tab, "tabId").to_owned()),
        [] => Err(format!("no matching browser tab; pass `tabId`:\n{}", describe_tabs(tabs))),
        many => Err(format!("{} browser tabs match; pass `tabId`:\n{}", many.len(), describe_tabs(many.iter().copied()))),
    }
}

/// 页面输出的共用选项。
struct View {
    grep: Option<String>,
    context: usize,
    links: bool,
    only_elements: bool,
    only_errors: bool,
    max_chars: usize,
}

impl View {
    fn new(args: &Value) -> Self {
        Self {
            grep: opt_str(args, "grep"),
            context: opt_u64(args, "contextLines").unwrap_or(2).min(20) as usize,
            links: opt_bool(args, "includeLinks").unwrap_or(true),
            only_elements: opt_bool(args, "interactiveOnly").unwrap_or(false),
            only_errors: opt_bool(args, "onlyErrors").unwrap_or(false),
            max_chars: opt_u64(args, "maxChars").unwrap_or(6_000).clamp(500, 50_000) as usize,
        }
    }

    fn filter(&self, head: &mut String, body: String, context: usize) -> String {
        let Some(pattern) = &self.grep else {
            return body;
        };
        let (matched, count) = text::grep(&body, pattern, context);
        *head += &format!(" | grep={pattern:?}, {count} matches");
        matched
    }
}

fn element_line(element: &Value) -> String {
    let mut line = format!("- @{} [{}]", field(element, "ref"), field(element, "role"));
    for (key, label) in [("text", ""), ("placeholder", "placeholder="), ("value", "value=")] {
        let value = field(element, key);
        if !value.is_empty() {
            line += &format!(" {label}{value:?}");
        }
    }
    if element["disabled"] == true {
        line += " (disabled)";
    }
    if !field(element, "href").is_empty() {
        line += &format!(" -> {}", field(element, "href"));
    }
    line
}

/// 宿主写好的文字版。
struct Written {
    /// 去掉开头说明的全部内容。
    whole: String,
    /// 正文之后的部分：正文在页面结构里还会出现一次。
    rest: String,
    /// 文件在哪、各段从第几行开始。
    file: String,
}

fn written(view: &Value) -> Option<Written> {
    let path = view["read"].as_str()?;
    let text = std::fs::read_to_string(path).ok()?;
    let parts: Vec<(&str, u64)> = view["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| Some((part[0].as_str()?, part[1].as_u64()?)))
        .collect();
    let mut file = format!("Full text: {path} ({} lines", text.lines().count());
    for (title, line) in &parts {
        file += &format!("; {title} from line {line}");
    }
    file += ")";
    if let Some(source) = view["source"].as_str() {
        file += &format!("\nOriginal file: {source}");
    }
    let after = |line: u64| text.lines().skip(line as usize - 1).collect::<Vec<_>>().join("\n");
    let first = parts.first().map_or(1, |part| part.1);
    let next = parts.get(1).filter(|_| parts[0].0 == "Main text").map_or(first, |part| part.1);
    Some(Written { whole: after(first), rest: after(next), file })
}

/// 宿主还是旧版，或文件不在这台机器上：用平铺的字段拼一份。
fn flat(data: &Value) -> String {
    let elements = |part: &Value| -> String {
        part["elements"].as_array().into_iter().flatten().map(|element| element_line(element) + "\n").collect()
    };
    let trimmed: Vec<&str> = field(data, "text").lines().map(str::trim).collect();
    let mut body = format!("{}\n\n{}", text::clean(&trimmed.join("\n")), elements(data));
    for frame in data["frames"].as_array().into_iter().flatten() {
        body += &format!("\n[iframe {} | {}]\n", field(frame, "id"), field(frame, "url"));
        body += &format!("{}\n{}", text::clean(field(frame, "text")), elements(frame));
    }
    body.trim().to_owned()
}

/// 页面快照整理成文本。`tab` 为空表示后台读取：编号用不上，正文放在最前，也不参与 `diff`。
fn page(data: &Value, label: &str, tab: Option<&str>, view: &View, diff: bool) -> String {
    let url = field(data, "url");
    let mut head = format!("{label} | {} | {url}", field(data, "title"));
    let found = written(&data["view"]);
    let mut tail = found.as_ref().map(|found| format!("\n\n{}", found.file)).unwrap_or_default();
    // PDF 不分段，整份照给，说明已经在开头。
    let notes = data["view"]["notes"].as_array().filter(|_| data["view"]["sections"].is_array());
    let notes = notes.into_iter().flatten().filter_map(Value::as_str);
    let notes: String = notes.map(|note| format!("{note}\n")).collect();
    let mut body = match &found {
        Some(found) if tab.is_some() => found.rest.clone(),
        Some(found) => found.whole.clone(),
        None => flat(data),
    };
    if found.is_none() {
        if let Some(note) = data["view"]["note"].as_str() {
            tail = format!("\n\nNot read: {note}");
        }
        if let Some(source) = data["view"]["source"].as_str() {
            tail += &format!("\nOriginal file: {source}");
        }
    }

    if let Some(tab) = tab {
        let seen = body.lines().map(str::to_owned).collect();
        let previous = last_pages().insert(tab.to_owned(), (url.to_owned(), seen));
        if let Some((_, old)) = previous.filter(|(old_url, _)| diff && old_url == url) {
            head += " | changes only";
            body = body.lines().filter(|line| !line.is_empty() && !old.contains(*line)).collect::<Vec<_>>().join("\n");
            if body.is_empty() {
                return format!("[{head}] (nothing changed){tail}");
            }
        }
    }

    if view.only_elements {
        body = body.lines().filter(|line| REF.is_match(line)).collect::<Vec<_>>().join("\n");
    }
    if view.grep.is_some() {
        let context = if view.only_elements { 0 } else { view.context };
        let mut hits = view.filter(&mut head, body, context);
        // 页面结构里没有，正文里可能有
        if let Some(found) = found.filter(|_| hits.is_empty() && !diff) {
            head.truncate(head.rfind(" | grep=").unwrap_or(head.len()));
            hits = view.filter(&mut head, found.whole, context);
        }
        body = hits;
    } else if !view.only_elements {
        body = body.lines().map(short).collect::<Vec<_>>().join("\n");
    }
    if !view.links || tab.is_none() {
        body = REF.replace_all(&body, "").into_owned();
    }
    format!("[{head}]\n{notes}{}{tail}", text::keep_head(body, view.max_chars))
}

fn short(line: &str) -> String {
    match line.char_indices().nth(MAX_LINE_CHARS) {
        Some((end, _)) => format!("{}… (cut; the whole line is in the full text)", &line[..end]),
        None => line.to_owned(),
    }
}

fn console(data: &Value, tab: &str, view: &View) -> String {
    let lines: Vec<String> = data
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let level = field(entry, "level").to_lowercase();
            let wanted = !view.only_errors || matches!(level.as_str(), "error" | "warn" | "warning");
            wanted.then(|| format!("[{level}] {}", field(entry, "text")))
        })
        .collect();
    let mut head = format!("console {tab} | {} entries", lines.len());
    let body = view.filter(&mut head, lines.join("\n"), 0);
    format!("[{head}]\n{}", text::keep_tail(body, view.max_chars))
}

/// 说清点到了什么：页面看不出变化时，只回「完成」会让 Agent 以为没点上，再点一次。
fn clicked(result: &Value, tab: &str) -> String {
    let named = |label: &str, name: &str| {
        let text = field(result, name).split_whitespace().collect::<Vec<_>>().join(" ");
        if text.is_empty() { String::new() } else { format!("{label} {}", Value::from(text)) }
    };
    format!(
        "Clicked{}{} on tab {tab}. The click was delivered, so do not repeat it even if the page looks the same.",
        named("", "text"),
        named(" in the row", "row")
    )
}

fn unread(what: &str, error: &str) -> String {
    format!("The action took effect, do not repeat it. Only reading the {what} failed ({error}); use `snapshot` later.")
}

/// 动作做完后按需附上页面和控制台。动作已经生效，这里读不到也不算失败。
async fn follow(args: &Value, tab: &str, done: String, result: &Value, view: &View, diff: bool) -> String {
    let mut parts = vec![done];
    if result["loading"] == true {
        parts.push("The page is still loading.".into());
    }
    if !result["dialog"].is_null() {
        // 弹窗挡着页面，读快照只会等到超时。
        parts.push(format!("The page is blocked by a dialog; answer it with handle_dialog: {}", result["dialog"]));
        return parts.join("\n\n");
    }
    let wait = opt_u64(args, "waitMs");
    let want_console = opt_bool(args, "includeConsole") == Some(true);
    let want_page = opt_bool(args, "includeSnapshot").unwrap_or(wait.is_some() && !want_console);
    if want_page || want_console {
        tokio::time::sleep(Duration::from_millis(wait.unwrap_or(800).min(15_000))).await;
    }
    if want_page {
        parts.push(match act(json!({ "action": "snapshot", "tabId": tab })).await {
            Ok(data) => page(&data, tab, Some(tab), view, diff),
            Err(error) => unread("page", &error),
        });
    }
    if want_console {
        parts.push(match act(json!({ "action": "console", "tabId": tab })).await {
            Ok(data) => console(&data, tab, view),
            Err(error) => unread("console", &error),
        });
    }
    parts.join("\n\n")
}

pub(super) async fn call(args: &Value) -> Result<String, String> {
    let action = req_str(args, "action")?;
    let view = View::new(args);
    // 除了这里自己消化的参数，其余原样交给 GUI。
    let mut payload = args.clone();
    match action.as_str() {
        "list" => return Ok(describe_tabs(&tabs().await?)),
        "fetch_rendered" => return fetch_rendered(args, view).await,
        "open" => {
            if let Some(url) = opt_str(args, "url").filter(|_| opt_bool(args, "reuse") != Some(false) && opt_str(args, "tabId").is_none()) {
                let same = |tab: &&Value| field(tab, "url").trim_end_matches('/') == url.trim_end_matches('/');
                if let Some(tab) = tabs().await?.iter().find(same) {
                    let tab = field(tab, "tabId");
                    return Ok(follow(args, tab, format!("Reused tab {tab}, already open on this URL."), &Value::Null, &view, false).await);
                }
            }
            let result = change(payload).await?;
            let tab = field(&result, "tabId").to_owned();
            return Ok(follow(args, &tab, format!("Opened tab {tab}."), &result, &view, false).await);
        }
        _ => {}
    }

    let tab = pick_tab(&tabs().await?, opt_str(args, "tabId").as_deref())?;
    payload["tabId"] = tab.clone().into();
    let result = match action.as_str() {
        "snapshot" | "console" | "screenshot" => act(payload).await?,
        _ => change(payload).await?,
    };
    let diff = opt_bool(args, "diff");
    Ok(match action.as_str() {
        "snapshot" => page(&result, &tab, Some(&tab), &view, diff == Some(true)),
        "console" => console(&result, &tab, &view),
        "screenshot" => format!("Screenshot of tab {tab} ({}x{}): {}", result["width"], result["height"], field(&result, "path")),
        "close" => {
            last_pages().remove(&tab);
            format!("Closed tab {tab}.")
        }
        _ => {
            let diff = diff.unwrap_or(matches!(action.as_str(), "click" | "fill" | "press_key" | "scroll"));
            let mut done = match action.as_str() {
                "click" => clicked(&result, &tab),
                _ => format!("Done: {action} on tab {tab}."),
            };
            if action == "scroll" {
                let end = if result["atEnd"] == true { ", at the end" } else { "" };
                done += &format!(" Now at {} of {}{end}.", result["top"], result["max"]);
            }
            follow(args, &tab, done, &result, &view, diff).await
        }
    })
}

async fn fetch_rendered(args: &Value, mut view: View) -> Result<String, String> {
    let mut urls: Vec<&str> = args["urls"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    if urls.is_empty() {
        urls.push(args["url"].as_str().ok_or("`url` or `urls` is required")?);
    }
    if urls.len() > MAX_URLS {
        return Err(format!("at most {MAX_URLS} URLs per call"));
    }
    view.max_chars = (view.max_chars / urls.len()).max(800);
    let mut parts = Vec::new();
    for url in &urls {
        let mut payload = json!({ "action": "fetch_rendered", "url": url });
        if let Some(timeout) = opt_u64(args, "timeoutMs") {
            payload["timeoutMs"] = timeout.into();
        }
        match act(payload).await {
            Ok(data) => parts.push(page(&data, "page", None, &view, false)),
            Err(error) if urls.len() == 1 => return Err(error),
            Err(error) => parts.push(format!("[page | {url}] failed: {error}")),
        }
    }
    Ok(parts.join("\n\n"))
}

pub(super) fn definition() -> Value {
    json!({
        "name": "berth_browser",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["open", "list", "navigate", "back", "forward", "reload", "snapshot", "console", "click", "fill", "press_key", "scroll", "upload_file", "handle_dialog", "fetch_rendered", "screenshot", "close"]
                },
                "tabId": { "type": "string", "description": "Id, or a word from its URL or title. Default: the visible tab." },
                "url": { "type": "string", "description": "URL or search words." },
                "urls": { "type": "array", "items": { "type": "string" }, "description": "For fetch_rendered." },
                "reuse": { "type": "boolean", "description": "For open: use a tab already on this URL (default true)." },
                "selector": { "type": "string", "description": "Ref from a snapshot or berth_list (`@e12`; `@f1:e3` in an iframe), or CSS." },
                "text": { "type": "string", "description": "For fill; for a dropdown, the option's label." },
                "key": { "type": "string", "description": "For press_key: `Enter`, `Control+A`. Goes to `selector`, else to the focused element." },
                "deltaY": { "type": "number", "description": "For scroll, in pixels. Omit to show `selector` or go down one screen." },
                "paths": { "type": "array", "items": { "type": "string" }, "description": "For upload_file, absolute." },
                "accept": { "type": "boolean", "description": "For handle_dialog (default true)." },
                "promptText": { "type": "string", "description": "For handle_dialog." },
                "waitMs": { "type": "integer", "description": "After an action, wait this long and return the page." },
                "includeSnapshot": { "type": "boolean", "description": "Return the page after an action." },
                "includeConsole": { "type": "boolean" },
                "interactiveOnly": { "type": "boolean", "description": "Only lines with refs." },
                "diff": { "type": "boolean", "description": "Only what changed since your last snapshot." },
                "includeLinks": { "type": "boolean" },
                "onlyErrors": { "type": "boolean", "description": "For console." },
                "grep": { "type": "string", "description": "Regex; return only matching lines." },
                "contextLines": { "type": "integer" },
                "maxChars": { "type": "integer", "description": "Default 6000." },
                "timeoutMs": { "type": "integer" }
            },
            "required": ["action"]
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tabs_are_picked_by_id_keyword_or_visibility() {
        let tabs = [
            json!({ "tabId": "a", "url": "https://docs.rs/x", "title": "Docs", "visible": false }),
            json!({ "tabId": "b", "url": "https://github.com/x", "title": "Repo", "visible": true }),
        ];
        assert_eq!(pick_tab(&tabs, None).unwrap(), "b");
        assert_eq!(pick_tab(&tabs, Some("a")).unwrap(), "a");
        assert_eq!(pick_tab(&tabs, Some("DOCS")).unwrap(), "a");
        assert_eq!(pick_tab(&tabs[..1], None).unwrap(), "a");
        let error = pick_tab(&tabs, Some("https")).unwrap_err();
        assert!(error.contains("- a ") && error.contains("- b [visible]"), "{error}");
        assert!(pick_tab(&tabs, Some("nope")).is_err());
        // `berth_list` 给的是带前缀的 id，去掉前缀也是同一个。
        let tabs = [json!({ "tabId": "browser:agent-1-1" }), json!({ "tabId": "browser:agent-1-2" })];
        for wanted in ["agent-1-1", "browser:agent-1-1"] {
            assert_eq!(pick_tab(&tabs, Some(wanted)).unwrap(), "browser:agent-1-1");
        }
    }

    #[tokio::test]
    async fn a_dialog_is_reported_instead_of_reading_the_blocked_page() {
        let args = json!({ "includeSnapshot": true });
        let result = json!({ "ok": true, "dialog": { "type": "confirm" } });
        let out = follow(&args, "t", "Done.".into(), &result, &View::new(&args), false).await;
        assert!(out.starts_with("Done.") && out.contains("handle_dialog") && out.contains("confirm"), "{out}");
    }

    #[tokio::test]
    async fn an_action_that_worked_is_never_reported_as_failed() {
        let args = json!({});
        let out = follow(&args, "t", "Opened.".into(), &json!({ "loading": true }), &View::new(&args), false).await;
        assert_eq!(out, "Opened.\n\nThe page is still loading.");
        assert!(unread("page", "timed out").starts_with("The action took effect, do not repeat it."));
        assert!(unconfirmed("[TIMEOUT] RPC request timed out after 9ms".into()).contains("before repeating"));
        assert_eq!(unconfirmed("Browser tab not found: x".into()), "Browser tab not found: x");
    }

    #[test]
    fn console_can_show_only_problems() {
        let data = json!([{ "level": "log", "text": "hi" }, { "level": "error", "text": "boom" }]);
        let out = console(&data, "t", &View::new(&json!({ "onlyErrors": true })));
        assert_eq!(out, "[console t | 1 entries]\n[error] boom");
    }

    /// 旧宿主没有文字版，照样能读能点。
    #[test]
    fn an_older_desktop_still_shows_refs_and_frames() {
        let view = View::new(&json!({}));
        let data = json!({
            "title": "T", "url": "https://x/", "text": "  hello \n\n\n world",
            "elements": [{ "ref": "e1", "role": "button", "text": "Go" }],
            "frames": [{ "id": "f1", "url": "https://y/", "text": "inner", "elements": [{ "ref": "f1:e1", "role": "link" }] }],
        });
        let out = page(&data, "t", Some("old-host"), &view, false);
        assert!(out.contains("hello\n\nworld") && out.contains("- @e1 [button] \"Go\""), "{out}");
        assert!(out.contains("[iframe f1 | https://y/]\ninner\n- @f1:e1 [link]"), "{out}");
    }

    #[test]
    fn a_page_is_shown_from_its_text_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.txt");
        let write = |rows: &str| {
            std::fs::write(&path, format!("Web page.\n--- Main text ---\nhello article\n--- Page structure ---\nhello\n{rows}")).unwrap();
            json!({ "title": "T", "url": "https://x/", "text": "flat", "view": {
                "read": path, "sections": [["Main text", 2], ["Page structure", 4]], "notes": ["Still loading."] } })
        };
        let show = |data: &Value, args: Value| page(data, "t", Some("file-test"), &View::new(&args), args["diff"] == true);
        let data = write("- Order 1 | @e1 button \"Edit\"\n@f1:e2 link \"More\"\n");
        let file = format!("Full text: {} (7 lines; Main text from line 2; Page structure from line 4)", path.display());
        assert_eq!(
            show(&data, json!({})),
            format!("[t | T | https://x/]\nStill loading.\n--- Page structure ---\nhello\n- Order 1 | @e1 button \"Edit\"\n@f1:e2 link \"More\"\n\n{file}")
        );
        let only = show(&data, json!({ "interactiveOnly": true }));
        assert!(only.contains("@e1") && only.contains("@f1:e2") && !only.contains("hello"), "{only}");
        let plain = show(&data, json!({ "includeLinks": false }));
        assert!(plain.contains("- Order 1 | button \"Edit\"\nlink"), "{plain}");
        // 结构里没有的，到整份里找。
        let found = show(&data, json!({ "grep": "article", "contextLines": 0 }));
        assert!(found.contains("1 matches]\nStill loading.\nhello article\n"), "{found}");
        // 后台读取：正文在前，编号用不上。
        let fetched = page(&data, "page", None, &View::new(&json!({})), false);
        assert!(fetched.contains("--- Main text ---\nhello article\n") && !fetched.contains('@'), "{fetched}");

        assert!(show(&data, json!({ "diff": true })).contains("(nothing changed)"));
        let changed = show(&write("- Order 2 | @e3 button \"Edit\"\n"), json!({ "diff": true }));
        assert!(changed.contains("changes only") && changed.contains("@e3") && !changed.contains("hello\n"), "{changed}");

        let long = write(&format!("links: @e1 {}\n", "x".repeat(MAX_LINE_CHARS)));
        assert!(show(&long, json!({})).contains("… (cut;"));
    }

    #[test]
    fn a_click_says_what_it_hit() {
        let out = clicked(&json!({ "ok": true, "text": "Approve\n", "row": "A-1329" }), "t");
        assert!(out.starts_with(r#"Clicked "Approve" in the row "A-1329" on tab t. "#) && out.contains("do not repeat"), "{out}");
        // 旧宿主和没有文字的图标按钮。
        assert!(clicked(&json!({ "ok": true, "text": "" }), "t").starts_with("Clicked on tab t. "));
    }

    #[test]
    fn a_page_that_cannot_be_read_says_why() {
        let data = json!({ "title": "T", "url": "https://x/a.pdf", "text": "", "view": { "note": "login expired" } });
        assert!(page(&data, "t", None, &View::new(&json!({})), false).ends_with("Not read: login expired"));
    }
}
