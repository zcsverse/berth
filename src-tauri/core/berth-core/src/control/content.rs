//! `content.list`：告诉终端 Agent 用户在看什么、打开了什么，以及每份内容能直接读的文件路径。
//!
//! 只指路，不给正文：Agent 用自己的读文件、搜索工具去看。给出的 `read` 一定是文本；
//! PDF、Office 等的原文件只作为 `source` 注明来源。
//!
//! 宿主不保存「当前文档」：每次都现场问页面，所以切标签、切终端、窗口进后台都不影响结果。
//! 几个页面（本机窗口、远程浏览器）同时连着时，问用户最后真正操作过的那个。
//!
//! 能在 Berth 里打开的都能读，这里不按路径、项目或终端是否显示做限制；
//! 需要保密的内容由内容本身加密。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use berth_control_proto::{ErrorKind, RpcRequest};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{oneshot, Semaphore};

use super::{handlers, ControlContext, ControlDeps};
use crate::workspace_state::extract::{
    locate, prune_copies, readable_file, readable_text, Readable, TextCopy,
};

type HandlerResult = Result<Value, (ErrorKind, String)>;

/// 页面订阅的查询事件。
pub const CONTENT_QUERY_EVENT: &str = "workspace://content-query";
/// 等一个页面回话的上限。
#[cfg(not(test))]
const PAGE_TIMEOUT: Duration = Duration::from_millis(2_500);
#[cfg(test)]
const PAGE_TIMEOUT: Duration = Duration::from_millis(100);
const MAX_UNANSWERED: usize = 16;
/// 正在看的那份一定等它准备好；其余只等这么久，没好的在后台继续，下次列出时就有。
const OTHERS_WAIT: Duration = Duration::from_millis(1_000);
/// 同时抽取的份数。
static EXTRACTORS: Semaphore = Semaphore::const_new(4);
/// 网页正文取到这么多字为止。
const MAX_PAGE_CHARS: usize = 2_000_000;
/// 超过这个大小的原文件不为了数行数整份读进来。
const MAX_COUNTED_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Default)]
struct Registry {
    next_id: u64,
    /// 用户最后操作过的页面；只由真实的键鼠输入更新，不看窗口焦点。
    active_page: Option<String>,
    waiters: HashMap<u64, oneshot::Sender<Value>>,
    /// 最近几次没等到回话的查询，晚到时记下晚了多久。
    unanswered: VecDeque<(u64, Instant)>,
}

fn registry() -> std::sync::MutexGuard<'static, Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY
        .get_or_init(Default::default)
        .lock()
        .expect("content registry lock")
}

/// 页面报告「用户正在操作我」。
pub fn page_active(client_id: String) {
    if !client_id.is_empty() && client_id.len() <= 64 {
        registry().active_page = Some(client_id);
    }
}

/// 页面交回查询结果；未知编号忽略，已超时的只记下晚了多久。
pub fn content_query_complete(request_id: u64, result: Value) {
    let (waiter, asked) = {
        let mut registry = registry();
        let late = registry.unanswered.iter().position(|(id, _)| *id == request_id);
        (registry.waiters.remove(&request_id), late.and_then(|at| registry.unanswered.remove(at)))
    };
    if let Some(waiter) = waiter {
        let _ = waiter.send(result);
    } else if let Some((_, asked)) = asked {
        tracing::warn!(request_id, elapsed_ms = asked.elapsed().as_millis() as u64, "page answered a content query too late");
    }
}

/// 没有页面回话为 `None`；里层的错误是页面自己报的。
async fn ask(deps: &ControlDeps, what: &str, client: Option<&str>) -> Option<Result<Value, String>> {
    let (request_id, receiver) = {
        let mut registry = registry();
        registry.next_id += 1;
        let request_id = registry.next_id;
        let (sender, receiver) = oneshot::channel();
        registry.waiters.insert(request_id, sender);
        (request_id, receiver)
    };
    crate::event_bridge::emit_event(
        &deps.emitter,
        CONTENT_QUERY_EVENT,
        json!({ "requestId": request_id, "clientId": client, "what": what }),
    );
    let asked = Instant::now();
    let answer = tokio::time::timeout(PAGE_TIMEOUT, receiver).await;
    if answer.is_err() {
        tracing::warn!(request_id, what, client, "no page answered a content query");
        let mut registry = registry();
        registry.waiters.remove(&request_id);
        registry.unanswered.push_back((request_id, asked));
        if registry.unanswered.len() > MAX_UNANSWERED {
            registry.unanswered.pop_front();
        }
    }
    let answer = answer.ok()?.ok()?;
    if let Some(error) = answer["error"].as_str() {
        tracing::warn!(request_id, what, client, error, "page failed to answer a content query");
        return Some(Err(format!("the Berth window failed to answer: {error}")));
    }
    Some(Ok(answer))
}

/// 向页面要一样东西（`what`：`content` 打开的内容，`ui` 最近的操作与报错）。
/// 先问用户最后操作的页面；它不回话（关了、断线）就问所有页面，取最先答的。
pub(super) async fn ask_page(deps: &ControlDeps, what: &str) -> Option<Result<Value, String>> {
    let active = registry().active_page.clone();
    if let Some(client) = active {
        if let Some(answer) = ask(deps, what, Some(&client)).await {
            return Some(answer);
        }
        let mut registry = registry();
        if registry.active_page.as_deref() == Some(client.as_str()) {
            registry.active_page = None;
        }
    }
    ask(deps, what, None).await
}

pub(super) fn deps(context: &ControlContext) -> Result<&ControlDeps, (ErrorKind, String)> {
    context.deps.as_ref().ok_or((
        ErrorKind::Internal,
        "content query requires runtime dependencies".into(),
    ))
}

/// 页面的回答。
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PageAnswer {
    open: Vec<PageTab>,
}

/// 页面对一个标签的描述。`content` 只在页面掌握着磁盘上没有的正文时给出（未保存的编辑、
/// 会话记录、任务等）。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct PageTab {
    pub(super) id: String,
    pub(super) kind: String,
    pub(super) title: String,
    pub(super) path: Option<String>,
    pub(super) url: Option<String>,
    pub(super) active: bool,
    unsaved: bool,
    /// 正在看的 PDF 停在哪一页。
    page: Option<usize>,
    content: Option<String>,
    /// `content` 超长被页面截断。
    truncated: bool,
    selection: Option<Selection>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct Selection {
    text: String,
    /// `lines a-b` / `page N` / Office 元素路径 / 选择器。
    location: Option<String>,
}

/// 页面上打开的标签，还没准备可读的文字；没问到时里层是原因。
pub(super) async fn open_tabs(context: &ControlContext) -> Result<Result<Vec<PageTab>, String>, (ErrorKind, String)> {
    let answer = match ask_page(deps(context)?, "content").await {
        Some(Ok(answer)) => answer,
        Some(Err(error)) => return Ok(Err(error)),
        None => return Ok(Err("no Berth window answered".into())),
    };
    let answer: PageAnswer = serde_json::from_value(answer)
        .map_err(|error| (ErrorKind::Internal, format!("invalid page answer: {error}")))?;
    Ok(Ok(answer.open))
}

/// 列出打开的标签；正在看的那个带页码、选区。没有页面连着也是正常结果。
pub async fn content_list(context: &ControlContext) -> HandlerResult {
    Ok(match open_tabs(context).await? {
        Ok(tabs) => json!({ "open": readable(tabs).await }),
        Err(note) => json!({ "open": [], "note": note }),
    })
}

/// 给这些标签各准备一份能直接读的文字，正在看的排第一。
pub(super) async fn readable(tabs: Vec<PageTab>) -> Vec<Value> {
    let live = if tabs.iter().any(|tab| tab.kind == "browser") {
        live_pages().await
    } else {
        HashSet::new()
    };
    let started = tokio::time::Instant::now();
    let tasks: Vec<_> = tabs
        .into_iter()
        .map(|mut tab| {
            // 准备超时时仍要给出标题等，正文不必留。
            let content = tab.content.take();
            let brief = tab.clone();
            tab.content = content;
            let awake = tab.active || live.contains(&tab.id);
            (brief, tokio::spawn(prepare(tab, awake)))
        })
        .collect();
    let (active, others): (Vec<_>, Vec<_>) = tasks.into_iter().partition(|(tab, _)| tab.active);
    let mut open = Vec::new();
    for (tab, task) in active {
        open.push(task.await.unwrap_or_else(|error| {
            describe(&tab, Readable::None(format!("could not be prepared: {error}")))
        }));
    }
    let deadline = (started + OTHERS_WAIT).max(tokio::time::Instant::now());
    for (tab, task) in others {
        // 超时只是不再等：任务继续跑完并留下文字版。
        open.push(match tokio::time::timeout_at(deadline, task).await {
            Ok(Ok(item)) => item,
            Ok(Err(error)) => describe(&tab, Readable::None(format!("could not be prepared: {error}"))),
            Err(_) => describe(&tab, Readable::None("text is still being prepared; list again".into())),
        });
    }
    let given: Vec<PathBuf> =
        open.iter().filter_map(|item| item["read"].as_str().map(PathBuf::from)).collect();
    prune_copies(&given);
    open
}

/// 已经加载着的网页标签。休眠和还没显示过的不为了列个清单去加载。
async fn live_pages() -> HashSet<String> {
    let request = RpcRequest::browser_action(0, json!({ "action": "list" }));
    let listed = handlers::browser_action(&request).await.unwrap_or_default();
    listed["tabs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tab| tab["sleeping"] != true)
        .filter_map(|tab| tab["tabId"].as_str().map(str::to_owned))
        .collect()
}

async fn prepare(mut tab: PageTab, awake: bool) -> Value {
    let readable = match tab.content.take() {
        Some(text) => readable_text(
            &tab.title,
            &tab.id,
            if tab.path.is_some() { "txt" } else { "md" },
            text,
            tab.truncated,
        ),
        None if tab.kind == "browser" && !awake => Readable::None("page not loaded".into()),
        None if tab.kind == "browser" => read_browser(&mut tab).await,
        None => match tab.path.as_deref().map(Path::new) {
            // 正在看的不排队。
            Some(path) if tab.active => readable_file(path).await,
            Some(path) => {
                let _permit = EXTRACTORS.acquire().await;
                readable_file(path).await
            }
            None => Readable::None("no text until it is shown on screen".into()),
        },
    };
    describe(&tab, readable)
}

/// 直接向内置浏览器取网页正文，拿到的就是此刻的页面。
async fn read_browser(tab: &mut PageTab) -> Readable {
    let request = RpcRequest::browser_action(
        0,
        json!({
            "action": "extract_article",
            "tabId": tab.id,
            "includeCleanHtml": false,
            "maxTextChars": MAX_PAGE_CHARS,
        }),
    );
    let article = match handlers::browser_action(&request).await {
        Ok(article) => article,
        Err((_, message)) => return Readable::None(format!("page text is unavailable: {message}")),
    };
    let field = |name: &str| {
        article[name].as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
    };
    if let Some(url) = field("url") {
        tab.url = Some(url);
    }
    if let Some(title) = field("title") {
        tab.title = title;
    }
    tab.selection = field("selection")
        .filter(|_| tab.active)
        .map(|text| Selection { text, location: None });
    let text = field("markdown").unwrap_or_default();
    // 页面按 UTF-16 长度截断。
    let cut = text.encode_utf16().count() >= MAX_PAGE_CHARS;
    // 按网址命名：同一标签换了网页就是另一份，不覆盖 Agent 正在读的。
    readable_text(&tab.title, tab.url.as_deref().unwrap_or(&tab.id), "md", text, cut)
}

/// `read` 是能直接读的文本；`source` 是读不了的原文件。
fn describe(tab: &PageTab, readable: Readable) -> Value {
    let mut item = json!({ "id": tab.id, "kind": tab.kind, "title": tab.title });
    let mut put = |key: &str, value: Value| {
        if !value.is_null() && value != false {
            item[key] = value;
        }
    };
    put("active", tab.active.into());
    put("unsaved", tab.unsaved.into());
    put("url", tab.url.clone().into());
    put("page", tab.page.into());
    let (read, copy) = match &readable {
        Readable::Original => (tab.path.as_deref().map(Path::new), None),
        Readable::Copy(copy) => (Some(copy.path.as_path()), Some(copy)),
        Readable::None(note) => {
            put("note", note.clone().into());
            (None, None)
        }
    };
    put("read", read.map(|path| path.to_string_lossy()).into());
    if !matches!(readable, Readable::Original) {
        put("source", tab.path.clone().into());
    }
    if let Some(copy) = copy {
        put("truncated", copy.truncated.into());
        if !copy.pages.is_empty() {
            put("pages", copy.pages.len().into());
        }
        put("pageLine", tab.page.and_then(|page| page_range(copy, page)).map(|(from, _)| from).into());
    }
    // 只有正在看的那份需要：总行数让 Agent 一眼知道该分几段读，选区要在正文里定位。
    let text = read
        .filter(|path| tab.active && path.metadata().is_ok_and(|meta| meta.len() <= MAX_COUNTED_BYTES))
        .and_then(|path| std::fs::read_to_string(path).ok());
    put("lines", text.as_ref().map(|text| text.lines().count()).into());
    if let Some(selection) = &tab.selection {
        let lines = selected_lines(selection, text.as_deref(), copy);
        put(
            "selection",
            json!({ "text": selection.text, "location": selection.location, "lines": lines }),
        );
    }
    item
}

/// 第 `page` 页在文字版里的行范围（不含末尾）。
fn page_range(copy: &TextCopy, page: usize) -> Option<(usize, usize)> {
    let from = *copy.pages.get(page.checked_sub(1)?)?;
    Some((from, copy.pages.get(page).copied().unwrap_or(usize::MAX)))
}

/// 选中文字在可读文件里的起止行；定不下来就是 `None`。
fn selected_lines(
    selection: &Selection,
    text: Option<&str>,
    copy: Option<&TextCopy>,
) -> Option<(usize, usize)> {
    let location = selection.location.as_deref().unwrap_or_default();
    if let Some((from, to)) = location.strip_prefix("lines ").and_then(|range| range.split_once('-')) {
        return Some((from.parse().ok()?, to.parse().ok()?));
    }
    let page = location
        .strip_prefix("page ")
        .and_then(|page| page.parse().ok())
        .and_then(|page| page_range(copy?, page));
    locate(text?, &selection.text, page)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::event_bridge::EventEmitter;
    use std::sync::Arc;

    /// 登记表是进程内单例，用到它的测试串行执行。
    pub(crate) static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// 假页面：按 `answer` 回话，返回 `None` 表示不出声。
    pub(crate) fn context(answer: impl Fn(&Value) -> Option<Value> + Send + Sync + 'static) -> ControlContext {
        let mut context = ControlContext::current();
        context.deps = Some(ControlDeps {
            db: Arc::new(crate::db::AppDatabase { conn: sea_orm::DatabaseConnection::default() }),
            emitter: EventEmitter::Host(Arc::new(move |event, payload| {
                assert_eq!(event, CONTENT_QUERY_EVENT);
                if let Some(result) = answer(payload) {
                    content_query_complete(payload["requestId"].as_u64().unwrap(), result);
                }
            })),
            data_dir: Default::default(),
            host: handlers::HostView {
                main_window: Arc::new(|| Some(false)),
                terminal_manager: Arc::new(|| None),
                hub_sync: None,
                projects_changed: Arc::new(|| {}),
            },
        });
        context
    }

    async fn list(answer: Value) -> Vec<Value> {
        let ctx = context(move |_| Some(json!({ "open": answer })));
        content_list(&ctx).await.unwrap()["open"].as_array().unwrap().clone()
    }

    fn text_at(item: &Value) -> String {
        std::fs::read_to_string(item["read"].as_str().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn the_page_the_user_last_touched_answers() {
        let _lock = LOCK.lock().await;
        let ctx = context(|query| {
            let client = query["clientId"].as_str()?;
            Some(json!({ "open": [{ "id": client }] }))
        });
        page_active("safari".into());
        assert_eq!(content_list(&ctx).await.unwrap()["open"][0]["id"], "safari");
        page_active("desktop".into());
        assert_eq!(content_list(&ctx).await.unwrap()["open"][0]["id"], "desktop");
    }

    #[tokio::test]
    async fn a_closed_page_does_not_block_the_others() {
        let _lock = LOCK.lock().await;
        page_active("closed".into());
        let ctx = context(|query| {
            query["clientId"].is_null().then(|| json!({ "open": [{ "id": "file:/a" }] }))
        });
        assert_eq!(content_list(&ctx).await.unwrap()["open"][0]["id"], "file:/a");
        // 一个页面都不在：列表为空，不是错误。
        let silent = context(|_| None);
        assert_eq!(content_list(&silent).await.unwrap()["open"], json!([]));
    }

    /// 页面自己出错时说出原因，不当成什么都没打开。
    #[tokio::test]
    async fn a_page_that_fails_says_why() {
        let _lock = LOCK.lock().await;
        let ctx = context(|_| Some(json!({ "error": "TypeError: boom" })));
        let listed = content_list(&ctx).await.unwrap();
        assert!(listed["note"].as_str().unwrap().ends_with("TypeError: boom"), "{listed}");
    }

    /// 主窗口不可见、文件在任何项目之外、名字像密钥：都照常给原路径。
    #[tokio::test]
    async fn text_files_are_read_in_place_and_never_a_binary_original() {
        let _lock = LOCK.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path.display().to_string()
        };
        let env = file(".env", b"A=1\n");
        let pdf = file("scan.pdf", b"%PDF broken");
        let image = file("a.png", b"\x89PNG\0");
        let open = list(json!([
            { "id": "1", "kind": "file", "title": ".env", "path": env, "active": true },
            { "id": "2", "kind": "file", "title": "scan.pdf", "path": pdf },
            { "id": "3", "kind": "file", "title": "a.png", "path": image },
        ]))
        .await;
        assert_eq!(open[0]["read"], env);
        assert!(open[0]["source"].is_null());
        assert_eq!(open[0]["lines"], 1);
        for (item, source) in [(&open[1], pdf), (&open[2], image)] {
            assert!(item["read"].is_null() && item["note"].is_string(), "{item}");
            assert_eq!(item["source"], source);
        }
    }

    #[tokio::test]
    async fn unsaved_text_and_panels_get_a_text_copy() {
        let _lock = LOCK.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.md");
        std::fs::write(&path, "disk").unwrap();
        let open = list(json!([
            { "id": "file:a", "kind": "file", "title": "a.md", "path": path, "active": true,
              "unsaved": true, "content": "intro\ndraft text", "truncated": true,
              "selection": { "text": "draft", "location": null } },
            { "id": "task:1", "kind": "task", "title": "T", "content": "steps" },
            { "id": "task:2", "kind": "task", "title": "U" },
        ]))
        .await;
        assert!(text_at(&open[0]).starts_with("intro\ndraft text\n[… truncated"));
        assert_eq!(open[0]["truncated"], true);
        assert_eq!(open[0]["unsaved"], true);
        assert_eq!(open[0]["source"], json!(path));
        assert_eq!(open[0]["selection"]["lines"], json!([2, 2]));
        assert_eq!(text_at(&open[1]), "steps");
        assert!(open[2]["read"].is_null() && open[2]["note"].is_string());
    }

    #[test]
    fn pdf_page_and_selection_point_into_the_text_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.txt");
        std::fs::write(&path, "--- Page 1 ---\nsame\n--- Page 2 ---\nsame\n").unwrap();
        let copy = TextCopy { path: path.clone(), truncated: false, pages: vec![1, 3] };
        let mut tab = PageTab {
            path: Some("/p/t.pdf".into()),
            page: Some(2),
            active: true,
            selection: Some(Selection { text: "same".into(), location: Some("page 2".into()) }),
            ..PageTab::default()
        };
        let item = describe(&tab, Readable::Copy(copy.clone()));
        assert_eq!((&item["read"], &item["source"]), (&json!(path), &json!("/p/t.pdf")));
        assert_eq!((&item["pages"], &item["pageLine"]), (&json!(2), &json!(3)));
        assert_eq!(item["lines"], 4);
        assert_eq!(item["selection"]["lines"], json!([4, 4]));
        // 对不上就只剩页码。
        tab.selection.as_mut().unwrap().text = "missing".into();
        let item = describe(&tab, Readable::Copy(copy));
        assert!(item["selection"]["lines"].is_null());
        assert_eq!(item["selection"]["location"], "page 2");
    }

    #[tokio::test]
    async fn an_unloaded_web_tab_still_gives_its_url() {
        let _lock = LOCK.lock().await;
        let tab = json!({ "id": "browser:none", "kind": "browser", "title": "W", "url": "https://example.com/" });
        let mut shown = tab.clone();
        shown["active"] = true.into();
        for item in list(json!([shown, tab])).await {
            assert_eq!(item["url"], "https://example.com/");
            assert!(item["note"].is_string() && item["read"].is_null());
        }
    }
}
