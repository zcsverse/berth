//! `berth_browser`：在 GUI 的浏览器动作之上选标签、整理页面文本、做完动作顺带看结果。

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::{opt_bool, opt_str, opt_u64, req_str, text};

const MAX_ELEMENTS: usize = 25;
const MAX_ELEMENTS_ONLY: usize = 200;
const MAX_URLS: usize = 6;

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

/// 页面快照整理成文本。`tab` 为空表示后台读取，不参与 `diff`。
fn page(data: &Value, label: &str, tab: Option<&str>, view: &View, diff: bool) -> String {
    let url = field(data, "url");
    let mut head = format!("{label} | {} | {url}", field(data, "title"));
    let trimmed: Vec<&str> = field(data, "text").lines().map(str::trim).collect();
    let mut body = text::clean(&trimmed.join("\n"));
    let elements = data["elements"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut elements: Vec<String> = elements.iter().map(element_line).collect();

    if let Some(tab) = tab {
        let seen = body.lines().map(str::to_owned).chain(elements.iter().cloned()).collect();
        let previous = last_pages().insert(tab.to_owned(), (url.to_owned(), seen));
        if let Some((_, old)) = previous.filter(|(old_url, _)| diff && old_url == url) {
            head += " | changes only";
            body = body.lines().filter(|line| !line.is_empty() && !old.contains(*line)).collect::<Vec<_>>().join("\n");
            elements.retain(|line| !old.contains(line));
            if body.is_empty() && elements.is_empty() {
                return format!("[{head}] (nothing changed)");
            }
        }
    }

    // iframe 单独成段；其中的元素 ref 自带前缀（`@f1:e3`）。
    let frames = data["frames"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|frame| {
            let mut part = format!("\n\n[iframe {} | {}]", field(frame, "id"), field(frame, "url"));
            if !view.only_elements {
                part += &format!("\n{}", text::clean(field(frame, "text")));
            }
            for element in frame["elements"].as_array().into_iter().flatten() {
                part += &format!("\n{}", element_line(element));
            }
            part
        })
        .collect::<String>();
    if view.only_elements {
        let total = elements.len();
        elements.truncate(MAX_ELEMENTS_ONLY);
        head += &format!(" | {}/{total} elements", elements.len());
        let body = view.filter(&mut head, elements.join("\n") + &frames, 0);
        return format!("[{head}]\n{}", text::keep_head(body, view.max_chars));
    }
    if view.grep.is_some() {
        let body = view.filter(&mut head, format!("{body}\n{}{frames}", elements.join("\n")), view.context);
        return format!("[{head}]\n{}", text::keep_head(body, view.max_chars));
    }
    let mut out = format!("[{head}]\n{}", text::keep_head(body, view.max_chars));
    if view.links && !elements.is_empty() {
        let total = elements.len();
        elements.truncate(MAX_ELEMENTS);
        out += &format!("\n\nInteractive ({}/{total}, interactiveOnly=true for more):\n{}", elements.len(), elements.join("\n"));
    }
    if view.links {
        out += &text::keep_head(frames, view.max_chars);
    }
    out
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
        "snapshot" | "console" => act(payload).await?,
        _ => change(payload).await?,
    };
    let diff = opt_bool(args, "diff");
    Ok(match action.as_str() {
        "snapshot" => page(&result, &tab, Some(&tab), &view, diff == Some(true)),
        "console" => console(&result, &tab, &view),
        "close" => {
            last_pages().remove(&tab);
            format!("Closed tab {tab}.")
        }
        _ => {
            let diff = diff.unwrap_or(matches!(action.as_str(), "click" | "fill" | "press_key" | "scroll"));
            let mut done = format!("Done: {action} on tab {tab}.");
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
    view.links &= urls.len() == 1;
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
        "description": "Control Berth's built-in Chromium browser (the user's logged-in session, shared across projects). Use it for the pages the user has open, and pages that need their login, JavaScript or interaction; for ordinary public pages use your own search or fetch tool. `fetch_rendered` reads JS- or login-walled pages in the background without opening a tab. For interaction, `snapshot` returns readable text plus refs (`@e12`) to pass as `selector` to click/fill/press_key/scroll/upload_file. Add `waitMs`, `includeSnapshot` or `includeConsole` to an action to get the resulting page or console in the same call.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["open", "list", "navigate", "back", "forward", "reload", "snapshot", "console", "click", "fill", "press_key", "scroll", "upload_file", "handle_dialog", "fetch_rendered", "close"],
                    "description": "Browser operation to execute."
                },
                "tabId": { "type": "string", "description": "Tab ID, or a keyword from its URL or title. Defaults to the only or visible tab; omit for `open` to open a new tab." },
                "url": { "type": "string", "description": "URL or search query (for `open`, `navigate`, `fetch_rendered`)." },
                "urls": { "type": "array", "items": { "type": "string" }, "maxItems": MAX_URLS, "description": "Several URLs for `fetch_rendered`." },
                "reuse": { "type": "boolean", "description": "For `open`: reuse a tab already on this URL (default true)." },
                "selector": { "type": "string", "description": "Target for `click` / `fill` / `press_key` / `scroll` / `upload_file`: a ref from `snapshot` (`@e12` in the top page, `@f1:e3` inside iframe `f1` listed in its own [iframe f1] section), or a CSS selector in the top page. Refs expire on the next `snapshot`." },
                "text": { "type": "string", "description": "Text to input (for `fill`); for a dropdown, the option's label or value." },
                "key": { "type": "string", "description": "For `press_key`: `Enter`, `Escape`, `ArrowDown`, `a`, `Control+A`... Goes to `selector` if given, else to whatever is focused (`fill` leaves nothing focused)." },
                "deltaY": { "type": "number", "description": "For `scroll`: pixels, negative is up. Omit to bring `selector` into view, or to go one screen down." },
                "paths": { "type": "array", "items": { "type": "string" }, "description": "Absolute local file paths to put into the file input (for `upload_file`)." },
                "accept": { "type": "boolean", "description": "For `handle_dialog`: true (default) presses OK, false presses Cancel." },
                "promptText": { "type": "string", "description": "Text to enter into a `prompt` dialog (for `handle_dialog`)." },
                "waitMs": { "type": "integer", "minimum": 0, "maximum": 15000, "description": "After an action, wait this long and return the page." },
                "includeSnapshot": { "type": "boolean", "description": "Return the page after an action." },
                "includeConsole": { "type": "boolean", "description": "Return console messages after an action." },
                "interactiveOnly": { "type": "boolean", "description": "Return only interactive elements and their refs." },
                "diff": { "type": "boolean", "description": "Return only what changed since your last snapshot of the same URL (default true after click/fill/press_key/scroll)." },
                "includeLinks": { "type": "boolean", "description": "Include interactive elements (default true)." },
                "onlyErrors": { "type": "boolean", "description": "Only console errors and warnings." },
                "grep": { "type": "string", "description": "Case-insensitive regex; return only matching lines with context." },
                "contextLines": { "type": "integer", "minimum": 0, "maximum": 20, "description": "Lines around each `grep` match (default 2)." },
                "maxChars": { "type": "integer", "minimum": 500, "maximum": 50000, "description": "Maximum page text returned (default 6000)." },
                "timeoutMs": { "type": "integer", "description": "Optional timeout in milliseconds." }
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

    #[test]
    fn pages_show_refs_frames_and_only_changes_on_diff() {
        let view = View::new(&json!({}));
        let mut data = json!({
            "title": "T", "url": "https://x/", "text": "  hello \n\n\n world",
            "elements": [{ "ref": "e1", "role": "button", "text": "Go" }],
            "frames": [{ "id": "f1", "url": "https://y/", "text": "inner", "elements": [{ "ref": "f1:e1", "role": "link" }] }],
        });
        let first = page(&data, "t", Some("diff-test"), &view, true);
        assert!(first.contains("hello\n\nworld") && first.contains("- @e1 [button] \"Go\""), "{first}");
        assert!(first.contains("[iframe f1 | https://y/]\ninner\n- @f1:e1 [link]"), "{first}");
        data["text"] = "hello\nworld\nnew line".into();
        let changed = page(&data, "t", Some("diff-test"), &view, true);
        assert!(changed.contains("new line") && !changed.contains("hello"), "{changed}");
        assert!(page(&data, "t", Some("diff-test"), &view, true).contains("nothing changed"));
    }
}
