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
use crate::reading::{drawing, locate, web, Summary};
use crate::workspace_state::extract::{
    private_dir, prune_copies, readable_document, readable_file, readable_text, unreadable, Readable, TextCopy,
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

/// 没有页面回话为 `None`；里层的错误是页面自己报的。没有页面在听时不发也不等。
async fn ask(deps: &ControlDeps, what: &str, client: Option<&str>) -> Option<Result<Value, String>> {
    if !(deps.host.page_listens)() {
        return None;
    }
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
pub(super) struct PageAnswer {
    pub(super) open: Vec<PageTab>,
    pub(super) tree: Vec<TreeSelection>,
}

/// 文件树里选中的一项；只选中了正在看的文件时页面不给。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct TreeSelection {
    pub(super) path: String,
    /// `file` / `folder`。
    pub(super) kind: String,
    /// 设备名；别的设备上的项目才有。
    pub(super) device: Option<String>,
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
    /// 设备名；别的设备上的文件才有，`path` 是它在那台设备上的路径，不能在本机读。
    pub(super) device: Option<String>,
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

/// 页面上打开的标签（还没准备可读的文字）与文件树的选中项；没问到时里层是原因。
pub(super) async fn page_state(context: &ControlContext) -> Result<Result<PageAnswer, String>, (ErrorKind, String)> {
    let answer = match ask_page(deps(context)?, "content").await {
        Some(Ok(answer)) => answer,
        Some(Err(error)) => return Ok(Err(error)),
        None => return Ok(Err("no Berth window answered".into())),
    };
    let mut answer: PageAnswer = serde_json::from_value(answer)
        .map_err(|error| (ErrorKind::Internal, format!("invalid page answer: {error}")))?;
    // 专家标签就是那份专家文件；页面不一定知道主目录在哪。
    for tab in answer.open.iter_mut().filter(|tab| tab.kind == "expert") {
        let file = tab.id.strip_prefix("expert:").map(|id| expert_file(&crate::platform::paths::berth_home_dir(), id));
        tab.path = file.map(|file| file.to_string_lossy().into_owned());
    }
    Ok(Ok(answer))
}

pub(super) fn expert_file(home: &Path, id: &str) -> PathBuf {
    home.join("experts").join(format!("{id}.json"))
}

/// 列出打开的标签；正在看的那个带页码、选区。没有页面连着也是正常结果。
pub async fn content_list(context: &ControlContext) -> HandlerResult {
    Ok(match page_state(context).await? {
        Ok(page) => json!({ "open": readable(page.open).await }),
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
        open.iter().flat_map(given_paths).collect();
    prune_copies(&given);
    open
}

/// 任意一个文件，写法与正在看的那份一样；读不了时是原因。开着且有未保存的修改时给未保存的内容。
pub(super) async fn file(tabs: Vec<PageTab>, path: &Path) -> Result<Value, String> {
    let real = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_owned());
    let wanted = real(path);
    let open = tabs.into_iter().find(|tab| {
        tab.kind == "file" && tab.device.is_none() && tab.path.as_deref().is_some_and(|open| real(Path::new(open)) == wanted)
    });
    if open.as_ref().is_none_or(|tab| tab.content.is_none()) {
        if let Some(reason) = unreadable(path).await {
            return Err(reason);
        }
    }
    let mut tab = open.unwrap_or_else(|| PageTab {
        id: path.to_string_lossy().into_owned(),
        kind: "file".into(),
        title: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
        path: Some(path.to_string_lossy().into_owned()),
        ..PageTab::default()
    });
    // 当成正在看的：不排队，并数好行数。
    tab.active = true;
    readable(vec![tab]).await.pop().ok_or_else(|| "it could not be prepared".into())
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
        Some(text) => {
            let board = tab.path.as_deref().filter(|path| drawing::is_drawing(Path::new(path)));
            match board.and_then(|_| drawing::parse(&text)) {
                // 没保存的画板同样转成文字，和已保存的一样读。
                Some(document) => readable_document(&tab.title, &tab.id, document),
                None => {
                    let ext = if tab.path.is_some() { "txt" } else { "md" };
                    readable_text(&tab.title, &tab.id, ext, text, tab.truncated)
                }
            }
        }
        None if tab.device.is_some() => Readable::None("not loaded here; read it on that device".into()),
        // 待办不是文件：`berth.find` 直接给正文。
        None if tab.kind == "todo" => Readable::None(String::new()),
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

/// 给出去的文件：文字版，和网页里 PDF 的原文件。
fn given_paths(item: &Value) -> impl Iterator<Item = PathBuf> + '_ {
    ["read", "source"].into_iter().filter_map(|key| item[key].as_str().map(PathBuf::from))
}

/// `berth_list` 看网页；与 `berth_browser` 的 `snapshot` 是同一次读取的同一种写法。
async fn read_browser(tab: &mut PageTab) -> Readable {
    match read_page(json!({ "action": "snapshot", "tabId": tab.id }), tab).await {
        Ok((_, readable)) => readable,
        Err((_, message)) => Readable::None(format!("page text is unavailable: {message}")),
    }
}

/// 浏览器动作。读网页的把文字版放进 `view`（写法同 [`describe`]），截图的给出图片文件，其余原样转给桌面端。
pub(super) async fn browser_action(request: &RpcRequest) -> HandlerResult {
    let params = request.params.clone();
    match params["action"].as_str() {
        Some("snapshot" | "fetch_rendered") => {
            let mut tab = PageTab { kind: "browser".into(), active: true, ..PageTab::default() };
            let (mut page, readable) = read_page(params, &mut tab).await?;
            let view = describe(&tab, readable);
            prune_copies(&given_paths(&view).collect::<Vec<_>>());
            page["view"] = view;
            Ok(page)
        }
        Some("screenshot") => super::inspect::picture(|path| async move {
            let mut params = params;
            arguments(&mut params)["path"] = json!(path);
            handlers::browser_action(&RpcRequest::browser_action(0, params)).await.map_err(|(_, message)| message)
        })
        .await
        .map_err(|message| (ErrorKind::Internal, message)),
        _ => handlers::browser_action(request).await,
    }
}

/// 参数可能平铺，也可能在 `payload` 里。
fn arguments(params: &mut Value) -> &mut Value {
    if params["payload"].is_object() { &mut params["payload"] } else { params }
}

/// 现读一个网页，拿到的就是此刻的样子。返回桌面端原本的字段与文字版，并把网址、标题、选区、PDF 原文件记到 `tab`。
async fn read_page(mut params: Value, tab: &mut PageTab) -> Result<(Value, Readable), (ErrorKind, String)> {
    let dir = crate::platform::paths::reading_copies_dir();
    private_dir(&dir).map_err(|error| (ErrorKind::Internal, format!("cannot write the text copy: {error}")))?;
    let args = arguments(&mut params);
    args["structure"] = true.into();
    args["fileDir"] = json!(dir);
    let tab_id = args["tabId"].as_str().unwrap_or_default().to_owned();
    let mut page = handlers::browser_action(&RpcRequest::browser_action(0, params)).await?;
    let mut structure = page.as_object_mut().and_then(|page| page.remove("structure")).unwrap_or_default();
    let field = |value: &Value, name: &str| {
        value[name].as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
    };
    if let Some(url) = field(&page, "url") {
        tab.url = Some(url);
    }
    if let Some(title) = field(&page, "title") {
        tab.title = title;
    }
    tab.selection = field(&structure, "selection")
        .filter(|_| tab.active)
        .map(|text| Selection { text, location: None });
    let pdf = structure["pdf"].take();
    if let Some(path) = pdf["path"].as_str() {
        tab.path = Some(path.to_owned());
        return Ok((page, readable_file(Path::new(path)).await));
    }
    if let Some(error) = pdf["error"].as_str() {
        return Ok((page, Readable::None(format!("the page is a PDF and its file could not be fetched: {error}"))));
    }
    // 编号只在这个标签里有效；同一标签换了网页是另一份，不覆盖 Agent 正在读的。
    let key = format!("{tab_id} {}", tab.url.as_deref().unwrap_or_default());
    let readable = match serde_json::from_value::<web::Page>(structure) {
        Ok(structure) => readable_document(&tab.title, &key, web::document(structure)),
        Err(error) => Readable::None(format!("the page came back in an unexpected form: {error}")),
    };
    Ok((page, readable))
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
    put("device", tab.device.clone().into());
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
        let here = tab.path.as_deref().filter(|_| tab.device.is_none());
        put("editable", here.is_some_and(|path| drawing::is_drawing(Path::new(path))).into());
    }
    if let Some(copy) = copy {
        let summary = &copy.summary;
        put("truncated", summary.truncated.into());
        put("about", Some(summary.about.as_str()).filter(|about| !about.is_empty()).into());
        put("notes", Some(summary.notes.clone()).filter(|notes| !notes.is_empty()).into());
        if summary.titles.first().is_some_and(|title| title.starts_with("Page ") && title != web::STRUCTURE) {
            put("pages", summary.sections.len().into());
        } else {
            let sections: Vec<_> = summary.titles.iter().zip(&summary.sections).collect();
            put("sections", Some(sections).filter(|sections| !sections.is_empty()).map(|sections| json!(sections)).into());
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
    let pages = &copy.summary.sections;
    let from = *pages.get(page.checked_sub(1)?)?;
    Some((from, pages.get(page).copied().unwrap_or(usize::MAX)))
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
        // 没说在哪一段（网页）：第一段是正文，后面的结构里会再出现一次。
        .or(location.is_empty().then_some(1))
        .and_then(|page| page_range(copy?, page));
    let whole = Summary::default();
    locate(text?, copy.map_or(&whole, |copy| &copy.summary), &selection.text, page)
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
                page_listens: Arc::new(|| true),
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

    /// 服务器上没有窗口：不发查询，也就不等、不记警告。
    #[tokio::test]
    async fn nothing_is_asked_when_no_page_listens() {
        let _lock = LOCK.lock().await;
        let mut ctx = context(|_| panic!("nobody is there to be asked"));
        ctx.deps.as_mut().unwrap().host.page_listens = Arc::new(|| false);
        assert_eq!(content_list(&ctx).await.unwrap(), json!({ "open": [], "note": "no Berth window answered" }));
    }

    /// 页面自己出错时说出原因，不当成什么都没打开。
    #[tokio::test]
    async fn a_page_that_fails_says_why() {
        let _lock = LOCK.lock().await;
        let ctx = context(|_| Some(json!({ "error": "TypeError: boom" })));
        let listed = content_list(&ctx).await.unwrap();
        assert!(listed["note"].as_str().unwrap().ends_with("TypeError: boom"), "{listed}");
    }

    #[tokio::test]
    async fn an_unsaved_drawing_is_converted_like_a_saved_one() {
        let _lock = LOCK.lock().await;
        let scene = r#"{"elements":[{"id":"a","type":"rectangle","x":1,"y":2,"width":3,"height":4}]}"#;
        let open = list(json!([{
            "id": "1", "kind": "file", "title": "a.excalidraw", "path": "/p/a.excalidraw",
            "active": true, "unsaved": true, "content": scene,
        }]))
        .await;
        assert!(text_at(&open[0]).contains("#0 rectangle [1,2,3,4]"), "{open:?}");
        assert_eq!(open[0]["editable"], true);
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

    #[tokio::test]
    async fn an_expert_tab_points_at_the_expert_file() {
        let _lock = LOCK.lock().await;
        let open = list(json!([{ "id": "expert:dev-expert", "kind": "expert", "title": "开发专家", "active": true }])).await;
        let file = expert_file(&crate::platform::paths::berth_home_dir(), "dev-expert");
        assert_eq!(open[0].get("source").or(open[0].get("read")), Some(&json!(file)), "{open:?}");
    }

    /// 别的设备上的文件：给页面已载入的正文，不去读本机同名路径。
    #[tokio::test]
    async fn a_file_on_another_device_is_never_read_from_this_one() {
        let _lock = LOCK.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.md");
        std::fs::write(&path, "this device").unwrap();
        let remote = |id: &str| json!({ "id": id, "kind": "file", "title": "a.md", "path": path, "device": "vps", "active": true });
        let mut loaded = remote("1");
        loaded["content"] = "that device".into();
        let open = list(json!([loaded, remote("2")])).await;
        assert_eq!(text_at(&open[0]), "that device");
        assert!(open[1]["read"].is_null() && open[1]["note"].is_string(), "{open:?}");
        for item in &open {
            assert_eq!((&item["device"], &item["source"]), (&json!("vps"), &json!(path)));
        }
        let tabs = serde_json::from_value(json!([loaded])).unwrap();
        assert_eq!(file(tabs, &path).await.unwrap()["read"], json!(path));
    }

    #[test]
    fn pdf_page_and_selection_point_into_the_text_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.txt");
        std::fs::write(&path, "--- Page 1 ---\nsame\n--- Page 2 ---\nsame\n").unwrap();
        let copy = TextCopy { path: path.clone(), summary: Summary {
            sections: vec![1, 3],
            titles: vec!["Page 1".into(), "Page 2".into()],
            ..Summary::default()
        } };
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

    /// 假桌面端：按标签 id 给不同的页面。登记只能一次，同一进程里的测试共用它。
    fn desktop(params: Value) -> Result<Value, String> {
        let args = if params["payload"].is_object() { &params["payload"] } else { &params };
        let page = |structure: Value| json!({ "url": "https://x.test/a", "title": "A", "text": "old text", "structure": structure });
        match (args["action"].as_str().unwrap(), args["tabId"].as_str().unwrap_or_default()) {
            ("snapshot", "browser:page") => Ok(page(json!({
                "nodes": [{ "depth": 0, "role": "button", "name": "Go", "ref": "e7" }],
                "articles": [{ "markdown": "Hello there" }],
                "selection": "Hello",
            }))),
            ("snapshot", "browser:pdf") => {
                let path = Path::new(args["fileDir"].as_str().unwrap()).join(format!("web-{}.pdf", std::process::id()));
                std::fs::write(&path, "%PDF broken").unwrap();
                Ok(page(json!({ "pdf": { "path": path } })))
            }
            ("snapshot", "browser:login") => Ok(page(json!({ "pdf": { "error": "login expired" } }))),
            ("screenshot", "browser:page") => {
                std::fs::write(args["path"].as_str().unwrap(), "png").unwrap();
                Ok(json!({ "width": 3, "height": 4 }))
            }
            _ => Err("Browser tab not found".into()),
        }
    }

    async fn browse(params: Value) -> Result<Value, String> {
        handlers::register_browser_handler(Arc::new(|params| Box::pin(async move { desktop(params) })));
        browser_action(&RpcRequest::browser_action(0, params)).await.map_err(|(_, message)| message)
    }

    #[tokio::test]
    async fn listing_a_web_page_and_its_snapshot_give_the_same_text() {
        let _lock = LOCK.lock().await;
        let args = json!({ "action": "snapshot", "tabId": "browser:page" });
        let page = browse(args.clone()).await.unwrap();
        assert!(page["structure"].is_null() && page["text"] == "old text", "{page}");
        // 参数包在 `payload` 里也一样。
        let wrapped = browse(json!({ "action": "snapshot", "payload": args })).await.unwrap();
        let tab = json!({ "id": "browser:page", "kind": "browser", "title": "old", "active": true });
        let listed = &list(json!([tab])).await[0];
        assert!(text_at(listed).contains("@e7 button \"Go\""));
        for view in [&page["view"], &wrapped["view"]] {
            assert_eq!(text_at(view), text_at(listed));
            assert_eq!((&view["read"], &view["sections"], &view["lines"]), (&listed["read"], &listed["sections"], &listed["lines"]));
        }
        let start = listed["sections"][1][1].as_u64().unwrap() as usize;
        assert_eq!(listed["sections"][1][0], web::STRUCTURE);
        assert!(text_at(listed).lines().nth(start - 1).unwrap().contains(web::STRUCTURE));
        assert_eq!((&listed["title"], &listed["url"]), (&json!("A"), &json!("https://x.test/a")));
        assert!(listed["selection"]["lines"].is_array(), "{listed}");
    }

    #[tokio::test]
    async fn a_pdf_in_the_browser_gives_the_original_or_the_reason() {
        let _lock = LOCK.lock().await;
        let pdf = browse(json!({ "action": "snapshot", "tabId": "browser:pdf" })).await.unwrap();
        let source = pdf["view"]["source"].as_str().unwrap();
        assert!(Path::new(source).is_file() && pdf["view"]["note"].is_string(), "{pdf}");
        std::fs::remove_file(source).unwrap();
        let login = browse(json!({ "action": "snapshot", "tabId": "browser:login" })).await.unwrap();
        assert!(login["view"]["note"].as_str().unwrap().ends_with("login expired"), "{login}");
        assert!(login["view"]["read"].is_null());
    }

    #[tokio::test]
    async fn a_browser_screenshot_is_a_file() {
        let _lock = LOCK.lock().await;
        let shot = browse(json!({ "action": "screenshot", "tabId": "browser:page", "path": "/elsewhere.png" })).await.unwrap();
        let path = shot["path"].as_str().unwrap();
        assert_eq!((std::fs::read(path).unwrap(), &shot["width"]), (b"png".to_vec(), &json!(3)));
        std::fs::remove_file(path).unwrap();
        assert!(browse(json!({ "action": "screenshot", "tabId": "gone" })).await.is_err());
    }
}
