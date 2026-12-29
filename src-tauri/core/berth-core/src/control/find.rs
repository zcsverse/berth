//! `berth.find`：在 Berth 里找东西的唯一实现，MCP `berth_list` 与 `berth find` 只转发。
//!
//! 每种来源只负责交出 [`Item`]，匹配、排序、截断和排版共用。要多找一种东西：加一个
//! [`Kind`]、写一个来源函数、在 [`collect`] 里登记。只找名称和状态，不搜正文；只给位置和下一步，不操作。
//! 待办没有文件可指，看的或找的就是某一条时直接给正文。
//! 数据都来自宿主现有的那一份（数据库、termd、设备连接、页面），这里不缓存。

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use berth_control_proto::{ErrorKind, FindParams, FindResult, FoundTerminal, RpcRequest, TargetBindingRef};
use berth_project_core::service::folder::FolderDetail;
use berth_project_core::service::folder_service;
use berth_project_core::tasks::personal::{schedule_matches_day, ScheduleKind, TodoSchedule};
use serde::Deserialize;
use serde_json::{json, Value};

use super::content::{self, PageTab, TreeSelection};
use super::ControlContext;
use crate::devices::DeviceView;
use crate::office::OfficeFormat;
use crate::terminal::manager::TerminalDescriptor;
use crate::terminal::types::TerminalStatus;

const MAX_NAME_CHARS: usize = 60;
const MAX_SELECTION_CHARS: usize = 400;
/// 一次最多给几条：列得越长越容易挑错。
const MAX_HITS: usize = 5;
/// 概况里最多列几条没做完的待办。
const MAX_TODOS: usize = 10;
/// 一条待办的正文最多给多少字，其余用 `berth todo read` 看。
const MAX_BODY_CHARS: usize = 4_000;
/// 文件树里选中的最多列几项。
const MAX_SELECTED: usize = 50;
/// 正好说中一个空间或设备时，里面的东西最多列这么多。
const MAX_MEMBERS: usize = 30;
/// 一份文件最多列几段；幻灯片、章节多的文件不能把结果撑满。
const MAX_PARTS: usize = 60;
/// 每种来源最多等这么久，慢的不拖累其他。
const SOURCE_WAIT: Duration = Duration::from_secs(2);

/// 同等匹配时按这个顺序排。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    Space,
    Project,
    Terminal,
    Tab,
    Device,
    Todo,
    Expert,
}

impl Kind {
    /// 第一个用于显示，全部可以当关键词。
    fn words(self) -> [&'static str; 2] {
        match self {
            Self::Space => ["space", "空间"],
            Self::Project => ["project", "项目"],
            Self::Terminal => ["terminal", "终端"],
            Self::Tab => ["tab", "标签"],
            Self::Device => ["device", "设备"],
            Self::Todo => ["todo", "待办"],
            Self::Expert => ["expert", "专家"],
        }
    }
}

/// 状态的写法；中文只用来匹配。
const ATTENTION: &str = "needs you";
const MISSING: &str = "missing";
const OFFLINE: &str = "offline";
const TODAY: &str = "today";

/// 待办没有专门的工具，列出来时就给改法，免得 Agent 猜命令。
const CHANGE_TODO: &str = "Change a todo in the shell: berth todo update <id> --status done | --due YYYY-MM-DD | --text <whole body> --base-rev <revision>; new: berth todo create <title> --due YYYY-MM-DD";
const OVERDUE: &str = "overdue";
fn also_called(fact: &str) -> &'static str {
    match fact {
        ATTENTION => "需要处理 等我 attention",
        "working" => "工作中 运行中 running",
        "idle" => "空闲 运行中 running",
        "running" => "运行中",
        MISSING => "失效 不存在",
        "online" => "在线",
        OFFLINE => "离线",
        "open" => "未完成",
        "done" => "已完成",
        TODAY => "今天",
        OVERDUE => "过期 逾期",
        _ => "",
    }
}

#[derive(Debug)]
struct Item {
    kind: Kind,
    /// 编号：`项目:编号`、待办 id 等，也能当关键词。
    id: String,
    name: String,
    /// 括号里的说明：状态、Agent 等。
    facts: Vec<String>,
    /// 所在的空间、项目、设备。
    place: Vec<String>,
    /// 在另一台设备上时的设备名。
    device: Option<String>,
    path: String,
    /// 拿到之后用什么继续。
    next: String,
    /// 与提问的 Agent 同一空间。
    near: bool,
    tab: Option<PageTab>,
    /// 待办的正文；不参与匹配。
    body: String,
}

impl Item {
    fn new(kind: Kind, id: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            kind,
            id: id.into(),
            name: name.into(),
            facts: Vec::new(),
            place: Vec::new(),
            device: None,
            path: String::new(),
            next: String::new(),
            near: false,
            tab: None,
            body: String::new(),
        }
    }

    fn is(&self, fact: &str) -> bool {
        self.facts.iter().any(|own| own == fact)
    }

    /// 0：说的就是它；1：名称里都有；2：要靠所在位置、状态等才对上。`words` 已转小写。
    fn rank(&self, words: &[String]) -> Option<u8> {
        let name = self.name.to_lowercase();
        let mut all = vec![self.id.to_lowercase()];
        // 专家都在同一个目录里，路径分不出谁，只会让搜「berth」的带出全部专家。
        if self.kind != Kind::Expert {
            all.push(self.path.to_lowercase());
        }
        all.extend(self.kind.words().map(str::to_owned));
        all.extend(self.place.iter().map(|place| place.to_lowercase()));
        for fact in &self.facts {
            all.extend([fact.to_lowercase(), also_called(fact).to_owned()]);
        }
        if !words.iter().all(|word| name.contains(word) || all.iter().any(|text| text.contains(word))) {
            return None;
        }
        // 「空间 开发」说的就是名叫「开发」的空间。
        let named: Vec<&str> =
            words.iter().map(String::as_str).filter(|word| !self.kind.words().contains(word)).collect();
        let named = named.join(" ");
        Some(if !named.is_empty() && (named == name || named == self.id.to_lowercase()) {
            0
        } else if words.iter().all(|word| name.contains(word)) {
            1
        } else {
            2
        })
    }

    fn line(&self) -> String {
        let mut out = format!("- {} {}", self.kind.words()[0], short(&self.name, MAX_NAME_CHARS));
        if !self.id.is_empty() && self.id != self.name {
            out += &format!(" [{}]", self.id);
        }
        if !self.facts.is_empty() {
            out += &format!(" ({})", self.facts.join(", "));
        }
        if !self.place.is_empty() {
            out += &format!(" in {}", self.place.join(" › "));
        }
        for (mark, text) in [("", &self.path), ("→ ", &self.next)] {
            if !text.is_empty() {
                out += &format!(" {mark}{text}");
            }
        }
        out
    }
}

/// 压成一行再截断：标题、选中文字都来自外部内容，不能撑大或打乱输出。
fn short(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let total = line.chars().count();
    if total <= max {
        return line;
    }
    format!("{}… (+{} chars)", line.chars().take(max).collect::<String>(), total - max)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

/// 各来源凑齐的一份，只活在这一次查询里。
#[derive(Default)]
struct Found {
    items: Vec<Item>,
    /// 没查到的来源与原因：说清楚，免得被当成不存在。
    missed: Vec<String>,
    /// 提问的 Agent 自己。
    own: Option<String>,
    own_space: Option<String>,
    active: Option<PageTab>,
    tree: Vec<TreeSelection>,
    /// 今天的日期，算待办用的那个；Agent 自己不知道。
    today: String,
}

fn spaces(folders: &[FolderDetail], missing: &HashSet<i32>, own_space: Option<&str>) -> Vec<Item> {
    let mut spaces: Vec<(i32, Item, [usize; 2])> = Vec::new();
    let mut projects = Vec::new();
    for folder in folders {
        let (Some(id), Some(space)) = (folder.project_id, &folder.project) else { continue };
        let gone = missing.contains(&folder.id);
        let near = own_space == Some(space.name.as_str());
        let mut project = Item::new(Kind::Project, "", &folder.name);
        project.facts.extend(folder.is_main().then(|| "main".to_owned()));
        project.facts.extend(gone.then(|| MISSING.to_owned()));
        project.place = vec![space.name.clone()];
        project.path = folder.path.clone();
        project.near = near;
        projects.push(project);
        let at = spaces.iter().position(|(known, ..)| *known == id).unwrap_or_else(|| {
            let mut item = Item::new(Kind::Space, "", &space.name);
            item.near = near;
            spaces.push((id, item, [0, 0]));
            spaces.len() - 1
        });
        spaces[at].2[0] += 1;
        spaces[at].2[1] += usize::from(gone);
    }
    let spaces = spaces.into_iter().map(|(_, mut item, [total, gone])| {
        item.facts.push(format!("{total} project{}", if total == 1 { "" } else { "s" }));
        item.facts.extend((gone > 0).then(|| format!("{gone} {MISSING}")));
        item
    });
    spaces.chain(projects).collect()
}

/// 终端短名 `项目:编号`，与 `berth terminal ls` 相同；项目重名时改用项目 ID。
fn handle(folders: &[FolderDetail], folder: Option<i32>, session: &str, pane: u32) -> String {
    let Some(folder) = folder.and_then(|id| folders.iter().find(|folder| folder.id == id)) else {
        return session.to_owned();
    };
    if folders.iter().filter(|other| other.name == folder.name).count() > 1 {
        return format!("{}:{pane}", folder.id);
    }
    format!("{}:{pane}", folder.name)
}

fn agent_facts(agent: Option<&str>, state: Option<&str>) -> Vec<String> {
    let state = match (agent, state) {
        (Some(_), Some("attention")) => ATTENTION,
        (Some(_), Some("working")) => "working",
        (Some(_), Some("idle")) => "idle",
        _ => "running",
    };
    agent.into_iter().chain([state]).map(str::to_owned).collect()
}

fn local_terminals(
    found: &mut Found,
    terminals: Vec<TerminalDescriptor>,
    folders: &[FolderDetail],
    own_ref: Option<&str>,
) {
    for terminal in terminals {
        if terminal.status != TerminalStatus::Running {
            continue;
        }
        let binding = terminal.target_ref.as_deref().and_then(|target| TargetBindingRef::decode(target).ok());
        let (session, pane) = binding.map_or_else(|| (terminal.terminal_id.clone(), 0), |own| (own.session, own.pane_id));
        let id = handle(folders, terminal.folder_id, &session, pane);
        let mut item = Item::new(Kind::Terminal, &id, terminal.title);
        item.facts = agent_facts(
            terminal.agent_id.as_deref(),
            terminal.agent_signal.as_ref().map(|signal| signal.state.as_str()),
        );
        item.facts.extend(terminal.session_id.map(|session| format!("session {session}")));
        let folder = folders.iter().find(|folder| Some(folder.id) == terminal.folder_id);
        if let Some(folder) = folder {
            item.place = folder.project.iter().map(|space| space.name.clone()).chain([folder.name.clone()]).collect();
        }
        item.path = terminal.cwd.unwrap_or(terminal.initial_cwd);
        item.next = format!("berth_terminal_capture target={}", json!(id));
        if own_ref.is_some() && terminal.target_ref.as_deref() == own_ref {
            found.own = Some(format!("terminal {id}, cwd {}, {}", item.path, item.facts.join(", ")));
            found.own_space = folder.and_then(|folder| folder.project.as_ref()).map(|space| space.name.clone());
            continue;
        }
        found.items.push(item);
    }
}

/// 设备自己，以及它上面运行中的终端和打开的项目。
fn device(view: DeviceView, missed: &mut Vec<String>) -> Vec<Item> {
    let mut device = Item::new(Kind::Device, "", &view.name);
    let overview = match view.overview {
        Ok(overview) => overview,
        Err(reason) => {
            missed.push(format!("{} ({reason})", view.name));
            device.facts.push(if reason == OFFLINE { OFFLINE } else { "no answer" }.to_owned());
            return vec![device];
        }
    };
    let list = |key: &str| overview[key].as_array().cloned().unwrap_or_default();
    let projects = list("projects");
    let project_name = |id: &Value| {
        projects.iter().find(|project| !id.is_null() && project["id"] == *id).map(|project| text(project, "name"))
    };
    let mut inside = Vec::new();
    for terminal in list("terminals") {
        if terminal["status"] != "running" {
            continue;
        }
        let title = text(&terminal, "title");
        let project = project_name(&terminal["folderId"]);
        // 旧版节点不报编号，报的标题也可能与终端里的实时标题不同：按项目名找，有多个时那边会列出编号。
        let id = match (project, terminal["paneId"].as_u64()) {
            (Some(project), Some(pane)) => format!("{project}:{pane}"),
            _ => String::new(),
        };
        let target = if id.is_empty() { project.unwrap_or(title).to_owned() } else { id.clone() };
        let mut item = Item::new(Kind::Terminal, id, title);
        item.facts = agent_facts(terminal["agentId"].as_str(), terminal["agentState"].as_str());
        item.place = [Some(view.name.as_str()), project].into_iter().flatten().map(str::to_owned).collect();
        item.device = Some(view.name.clone());
        item.path = text(&terminal, "cwd").to_owned();
        item.next = format!("berth_terminal_capture device={} target={}", json!(view.name), json!(target));
        inside.push(item);
    }
    if overview["terminals"].is_null() {
        missed.push(format!("terminals on {} (its terminal service did not answer)", view.name));
    }
    device.facts.push("online".into());
    device.facts.extend(Some(text(&overview, "os")).filter(|os| !os.is_empty()).map(str::to_owned));
    device.facts.push(format!("{} running terminals", inside.len()));
    for project in &projects {
        let mut item = Item::new(Kind::Project, "", text(project, "name"));
        item.place = vec![view.name.clone()];
        item.path = text(project, "path").to_owned();
        inside.push(item);
    }
    inside.insert(0, device);
    inside
}

/// 没做完的在前：过期的、今天的、没日期的、以后的。
fn todos(listed: &Value, folders: &[FolderDetail]) -> Vec<Item> {
    let today = text(listed, "today");
    let day = chrono::NaiveDate::parse_from_str(today, "%Y-%m-%d").ok();
    let todos = listed["items"].as_array().into_iter().flatten();
    let mut todos: Vec<(u8, String, Item)> = todos
        .map(|todo| {
            let mut item = Item::new(Kind::Todo, text(todo, "id"), text(todo, "title"));
            let status = text(todo, "status");
            item.facts.push(status.to_owned());
            let schedule = TodoSchedule::deserialize(&todo["schedule"]).ok().filter(|schedule| schedule.enabled);
            // 与待办页一致：到期日优先，其次是单次定时的那天。
            let once = schedule.as_ref().filter(|schedule| schedule.kind == ScheduleKind::Once);
            let date = todo["due"].as_str().or_else(|| once.and_then(|once| once.at.trim().get(..10))).unwrap_or_default();
            let repeats = || schedule.as_ref().zip(day).is_some_and(|(schedule, day)| schedule_matches_day(schedule, day));
            let order = if status != "open" {
                4
            } else if !date.is_empty() && date < today {
                item.facts.push(OVERDUE.into());
                0
            } else if date == today && !date.is_empty() || date.is_empty() && repeats() {
                item.facts.push(TODAY.into());
                1
            } else if date.is_empty() && schedule.is_none() {
                2
            } else {
                3
            };
            item.facts.extend(todo["due"].as_str().map(|due| format!("due {due}")));
            item.facts.extend(schedule.as_ref().map(|schedule| format!("runs {} {}", text(&todo["schedule"], "kind"), schedule.at.trim())));
            let project = folders.iter().find(|folder| Some(folder.path.as_str()) == todo["project"].as_str());
            item.place = project.map(|folder| folder.name.clone()).into_iter().collect();
            item.next = format!("berth todo read {}", item.id);
            item.body = text(todo, "markdown").trim().to_owned();
            (order, date.to_owned(), item)
        })
        .collect();
    todos.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    todos.into_iter().map(|(_, _, item)| item).collect()
}

/// 待办的正文，缩进着放在它那一行下面。
fn body(todo: &Item) -> Option<String> {
    let text: String = todo.body.chars().take(MAX_BODY_CHARS).collect();
    let mut lines: Vec<String> = text.lines().map(|line| format!("  | {line}")).collect();
    let left = todo.body.chars().count().saturating_sub(MAX_BODY_CHARS);
    lines.extend((left > 0).then(|| format!("  {left} more characters → {}", todo.next)));
    (!lines.is_empty()).then(|| lines.join("\n"))
}

/// 命中的里面说的是哪一条待办：名称或编号正好对上的，或者只有这一条。
fn meant<'a>(hits: &'a [Item], find: &str) -> Option<&'a Item> {
    let find = find.trim().to_lowercase();
    let mut todos = hits.iter().filter(|item| item.kind == Kind::Todo);
    let exact = todos.clone().find(|todo| todo.name.to_lowercase() == find || todo.id.to_lowercase() == find);
    exact.or_else(|| todos.next().filter(|_| todos.next().is_none()))
}

fn experts(home: &Path) -> Result<Vec<Item>, String> {
    let listed = berth_tool_core::paths::experts(home)?.into_iter().map(|(id, name)| {
        let mut item = Item::new(Kind::Expert, &id, name);
        item.path = content::expert_file(home, &id).to_string_lossy().into_owned();
        item.next = format!("berth_sessions action=find expert={id}");
        item
    });
    Ok(listed.collect())
}

fn tab(tab: PageTab) -> Item {
    let mut item = Item::new(Kind::Tab, "", &tab.title);
    item.path = tab.path.clone().or_else(|| tab.url.clone()).unwrap_or_default();
    item.facts.extend((tab.kind != "file").then(|| tab.kind.clone()));
    item.facts.extend(tab.active.then(|| "viewing".to_owned()));
    item.tab = Some(tab);
    item
}

/// 各来源同时取；取不到的只记进 `missed`。
async fn collect(context: &ControlContext, own_ref: Option<&str>) -> Result<Found, (ErrorKind, String)> {
    let deps = content::deps(context)?;
    let conn = &deps.db.conn;
    let engine = deps.host.hub_sync.as_deref();
    let folders = async {
        let folders = folder_service::list_all_folder_details(conn).await.map_err(|error| error.to_string())?;
        let paths: Vec<(i32, String)> = folders.iter().map(|folder| (folder.id, folder.path.clone())).collect();
        // 挂载的远程目录可能卡住：不占运行时线程。
        let missing = crate::rt::spawn_blocking(move || {
            paths.into_iter().filter(|(_, path)| !Path::new(path).is_dir()).map(|(id, _)| id).collect()
        });
        let missing = tokio::time::timeout(SOURCE_WAIT, missing).await.ok().and_then(Result::ok);
        Ok::<_, String>((folders, missing.unwrap_or_default()))
    };
    let terminals = async {
        let manager = (deps.host.terminal_manager)().ok_or("not available")?;
        let listed = tokio::time::timeout(SOURCE_WAIT, manager.try_list()).await;
        listed.map_err(|_| "did not answer in time".to_owned())?.map_err(|error| error.to_string())
    };
    let mount_root = deps.data_dir.join("remote");
    let own_node = engine.and_then(|engine| engine.status().node_id);
    let devices = crate::devices::overviews(conn, &deps.emitter, &mount_root, own_node.as_deref(), SOURCE_WAIT);
    let todo_list = async {
        let engine = engine.ok_or("not available")?;
        berth_project_core::tasks::personal::hub::run(engine, "list", &json!({ "view": "all" })).await
    };
    let (folders, terminals, devices, todo_list, tabs) =
        tokio::join!(folders, terminals, devices, todo_list, content::page_state(context));

    let mut found = Found::default();
    let mut miss = |what: &str, error: String| found.missed.push(format!("{what} ({})", short(&error, 200)));
    let (folders, missing) = folders.unwrap_or_else(|error| {
        miss("spaces and projects", error);
        Default::default()
    });
    let terminals = terminals.unwrap_or_else(|error: String| {
        miss("terminals on this device", error);
        Vec::new()
    });
    let devices = devices.unwrap_or_else(|error| {
        miss("devices", error);
        Vec::new()
    });
    let todo_list = todo_list.unwrap_or_else(|error: String| {
        miss("todos", error);
        Value::Null
    });
    let page = tabs?.unwrap_or_else(|error| {
        miss("open tabs", error);
        Default::default()
    });

    local_terminals(&mut found, terminals, &folders, own_ref);
    let own_space = found.own_space.clone();
    for item in &mut found.items {
        item.near = own_space.is_some() && item.place.first() == own_space.as_ref();
    }
    found.items.extend(spaces(&folders, &missing, own_space.as_deref()));
    for view in devices {
        let items = device(view, &mut found.missed);
        found.items.extend(items);
    }
    found.today = text(&todo_list, "today").to_owned();
    found.items.extend(todos(&todo_list, &folders));
    match experts(&crate::platform::paths::berth_home_dir()) {
        Ok(items) => found.items.extend(items),
        Err(error) => found.missed.push(format!("experts ({})", short(&error, 200))),
    }
    found.active = page.open.iter().find(|tab| tab.active).cloned();
    found.tree = page.tree;
    found.items.extend(page.open.into_iter().map(tab));
    Ok(found)
}

/// 全部命中的终端：`berth_terminal_*` 靠它判断是不是只有一个。
fn matching_terminals(items: &[Item], find: &str) -> Vec<FoundTerminal> {
    let words: Vec<String> = find.split_whitespace().map(str::to_lowercase).collect();
    let hits = items.iter().filter(|item| item.kind == Kind::Terminal && item.rank(&words).is_some());
    hits.map(|item| FoundTerminal {
        device: item.device.clone(),
        handle: (!item.id.is_empty()).then(|| item.id.clone()),
        line: item.line(),
    })
    .collect()
}

/// 命中的条目（最好的在前）与没列出的条数。
fn pick(items: Vec<Item>, find: &str) -> (Vec<Item>, usize) {
    let words: Vec<String> = find.split_whitespace().map(str::to_lowercase).collect();
    let mut hits: Vec<(u8, Item)> =
        items.into_iter().filter_map(|item| Some((item.rank(&words)?, item))).collect();
    // 稳定排序：都一样时保持来源给的顺序。
    hits.sort_by_key(|(rank, item)| (*rank, !item.near, !item.is(ATTENTION), item.kind));
    // 说中一个空间或设备，就是想看里面有什么。
    let container = hits
        .first()
        .filter(|(rank, item)| *rank == 0 && matches!(item.kind, Kind::Space | Kind::Device))
        .map(|(_, item)| item.name.clone());
    let (mut inside, mut others) = (0, 0);
    let total = hits.len();
    let kept: Vec<Item> = hits
        .into_iter()
        .map(|(_, item)| item)
        .filter(|item| {
            let (count, max) = match &container {
                Some(name) if item.place.contains(name) => (&mut inside, MAX_MEMBERS),
                _ => (&mut others, MAX_HITS),
            };
            *count += 1;
            *count <= max
        })
        .collect();
    let left = total - kept.len();
    (kept, left)
}

/// 标签要先备好能直接读的文字才知道路径。
async fn with_readable(items: &mut [Item]) {
    let tabs: Vec<PageTab> = items.iter().filter_map(|item| item.tab.clone()).collect();
    if tabs.is_empty() {
        return;
    }
    let ready = content::readable(tabs).await;
    for item in items.iter_mut() {
        let Some(tab) = &item.tab else { continue };
        let Some(ready) = ready.iter().find(|ready| ready["id"] == tab.id.as_str()) else { continue };
        let place = ["read", "source", "url"].map(|key| text(ready, key)).into_iter().find(|text| !text.is_empty());
        item.path = short(place.unwrap_or_default(), 300);
        let note = text(ready, "note");
        item.facts.extend((!note.is_empty()).then(|| note.to_owned()));
        if let Some(id) = tab_handle(ready) {
            item.id = id.to_owned();
        }
    }
}

/// 有专门工具可操作的标签，带上那边认的 id。
fn tab_handle(tab: &Value) -> Option<&str> {
    match text(tab, "kind") {
        "browser" => Some(text(tab, "id")),
        "todo" => text(tab, "id").strip_prefix("todo:"),
        _ => None,
    }
}

/// 一份内容的全部：正在看的（`Viewing`）和按路径要的（`File`）写法相同。
fn shown(label: &str, item: &Value) -> String {
    let mut facts = Vec::new();
    // 文件的类型看扩展名就知道，不重复写。
    if text(item, "kind") != "file" {
        facts.push(text(item, "kind"));
    }
    if !text(item, "about").is_empty() {
        facts.push(text(item, "about"));
    }
    if item["unsaved"] == true {
        facts.push("unsaved edits");
    }
    if item["truncated"] == true {
        facts.push("text cut at the size limit");
    }
    if !text(item, "note").is_empty() {
        facts.push(text(item, "note"));
    }
    let mut out = format!("{label}: {}", short(text(item, "title"), MAX_NAME_CHARS));
    if !facts.is_empty() {
        out += &format!(" ({})", facts.join(", "));
    }
    for note in item["notes"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        out += &format!("\n  note: {note}");
    }
    if let Some(page) = item["page"].as_u64() {
        out += &format!("\n  page: {page}");
        if let Some(pages) = item["pages"].as_u64() {
            out += &format!(" of {pages}");
        }
        if let Some(line) = item["pageLine"].as_u64() {
            out += &format!(" (starts at line {line})");
        }
    }
    if !text(item, "read").is_empty() {
        out += &format!("\n  text file: {}", text(item, "read"));
        if let Some(lines) = item["lines"].as_u64() {
            out += &format!(" ({lines} lines)");
        }
    }
    let parts: Vec<String> = item["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| Some(format!("{} from line {}", part[0].as_str()?, part[1].as_u64()?)))
        .collect();
    if !parts.is_empty() {
        let more = parts.len().saturating_sub(MAX_PARTS);
        out += &format!("\n  parts: {}", parts[..parts.len() - more].join(", "));
        if more > 0 {
            out += &format!(", and {more} more");
        }
    }
    if !text(item, "source").is_empty() {
        // 图片 Agent 自己能看；其余原文件不是文本，写明免得去读。
        let on_device = format!("path on device {}", text(item, "device"));
        let label = match text(item, "note") {
            _ if !text(item, "device").is_empty() => on_device.as_str(),
            "image" => "image file",
            _ if item["unsaved"] == true => "saved version",
            _ if item["editable"] == true => "original to edit",
            _ if OfficeFormat::from_path(Path::new(text(item, "source"))).is_ok() => "original (berth_office can change it)",
            _ => "original (not text)",
        };
        out += &format!("\n  {label}: {}", text(item, "source"));
        // 对话里能点开跳页的写法，照抄换页码就行
        if let Some(page) = item["page"].as_u64() {
            out += &format!(
                "\n  when you mention a page in a Berth chat, link it: [page {page}](<{}#page={page}>)",
                text(item, "source")
            );
        }
    }
    if !text(item, "url").is_empty() {
        out += &format!("\n  url: {}", short(text(item, "url"), 300));
    }
    if let Some(id) = tab_handle(item) {
        out += &format!("\n  id: {id}");
    }
    let selection = &item["selection"];
    if !text(selection, "text").is_empty() {
        let at = match (selection["lines"][0].as_u64(), selection["lines"][1].as_u64()) {
            (Some(from), Some(to)) if from == to => format!(" line {from}"),
            (Some(from), Some(to)) => format!(" lines {from}-{to}"),
            _ if text(selection, "location").is_empty() => String::new(),
            _ => format!(" {}", short(text(selection, "location"), 120)),
        };
        out += &format!("\n  selected{at}: \"{}\"", short(text(selection, "text"), MAX_SELECTION_CHARS));
    }
    out
}

/// 概况：正在看的给全，其余只给数量，只点名等着处理的和出问题的。
fn overview(found: &Found, active: Option<&Value>) -> String {
    let of = |kind: Kind| found.items.iter().filter(move |item| item.kind == kind);
    let names = |items: Vec<&Item>| {
        let left = items.len().saturating_sub(MAX_HITS);
        let mut names: Vec<String> = items.into_iter().take(MAX_HITS).map(|item| short(&item.name, MAX_NAME_CHARS)).collect();
        names.extend((left > 0).then(|| format!("{left} more")));
        names.join(", ")
    };
    let mut lines: Vec<String> = found.own.iter().map(|own| format!("You: {own}")).collect();
    let tabs_missed = found.missed.iter().find_map(|missed| missed.strip_prefix("open tabs "));
    lines.push(match active {
        Some(active) => shown("Viewing", active),
        None => tabs_missed.map_or_else(|| "Viewing: nothing in the reading area".into(), |why| format!("Viewing: unknown {why}")),
    });
    let viewed = active.filter(|active| text(active, "kind") == "todo").and_then(tab_handle);
    if let Some(todo) = viewed.and_then(|id| of(Kind::Todo).find(|todo| todo.id == id)) {
        lines.push(format!("  state: {}", todo.facts.join(", ")));
        lines.extend(body(todo));
    }
    let selected = |item: &TreeSelection| {
        let device = item.device.as_ref().map(|name| format!(", on device {name}")).unwrap_or_default();
        format!("{} ({}{device})", item.path, item.kind)
    };
    match found.tree.as_slice() {
        [] => {}
        [one] => lines.push(format!("Selected in the file tree: {}", selected(one))),
        many => {
            lines.push(format!("Selected in the file tree ({}):", many.len()));
            lines.extend(many.iter().take(MAX_SELECTED).map(|item| format!("- {}", selected(item))));
            if many.len() > MAX_SELECTED {
                lines.push(format!("- and {} more", many.len() - MAX_SELECTED));
            }
        }
    }
    if tabs_missed.is_none() {
        lines.push(format!("Open tabs: {}", of(Kind::Tab).count()));
    }
    if let Some(space) = of(Kind::Space).find(|space| space.near) {
        lines.push(format!("Space: {} ({})", space.name, space.facts.join(", ")));
    }
    lines.push(format!("Other terminals running: {}", of(Kind::Terminal).count()));
    let waiting: Vec<String> = of(Kind::Terminal).filter(|item| item.is(ATTENTION)).take(MAX_HITS).map(Item::line).collect();
    lines.extend(waiting);
    let (online, away): (Vec<&Item>, Vec<&Item>) = of(Kind::Device).partition(|item| item.is("online"));
    if !online.is_empty() || !away.is_empty() {
        let mut line = format!("Other devices: {} online", online.len());
        if !away.is_empty() {
            line += &format!("; not reachable: {}", names(away));
        }
        lines.push(line);
    }
    let open: Vec<&Item> = of(Kind::Todo).filter(|todo| todo.is("open")).collect();
    if !open.is_empty() {
        lines.push(format!("Open todos (today is {}): {}", found.today, open.len()));
        lines.extend(open.iter().take(MAX_TODOS).map(|todo| todo.line()));
        if open.len() > MAX_TODOS {
            lines.push(format!("- and {} more → berth todo list --status open", open.len() - MAX_TODOS));
        }
        lines.push(CHANGE_TODO.into());
    }
    lines.join("\n")
}

/// 按路径读一个文件，不要求先打开。
async fn read_path(context: &ControlContext, path: &str) -> Result<String, (ErrorKind, String)> {
    if !Path::new(path).is_absolute() {
        return Err((ErrorKind::InvalidParams, format!("path must be absolute: {path}")));
    }
    let (tabs, unknown) = match content::page_state(context).await? {
        Ok(page) => (page.open, None),
        Err(error) => (Vec::new(), Some(error)),
    };
    let mut out = match content::file(tabs, Path::new(path)).await {
        Ok(item) => {
            let mut out = shown("File", &item);
            if item["read"].is_string() && item["source"].is_null() {
                out += "\n  This is the original, already plain text; read it directly.";
            }
            out
        }
        Err(reason) => format!("Cannot read {path}: {reason}."),
    };
    if let Some(error) = unknown {
        out += &format!("\nUnsaved edits, if any, are not included ({}).", short(&error, 200));
    }
    Ok(out)
}

pub(super) async fn find(request: &RpcRequest, context: &ControlContext) -> Result<Value, (ErrorKind, String)> {
    let params: FindParams = serde_json::from_value(request.params.clone())
        .map_err(|error| (ErrorKind::InvalidParams, error.to_string()))?;
    if let Some(path) = &params.path {
        let text = read_path(context, path).await?;
        return Ok(json!(FindResult { text, terminals: Vec::new() }));
    }
    let mut found = collect(context, params.own_ref.as_deref()).await?;
    let missed = found.missed.join("; ");
    let mut terminals = Vec::new();
    let mut text = if params.find.trim().is_empty() {
        let active = match found.active.clone() {
            Some(tab) => content::readable(vec![tab]).await.pop(),
            None => None,
        };
        let text = overview(&found, active.as_ref());
        let wanted = |kind: Kind| {
            params.include.iter().any(|include| match include.as_str() {
                "all" => matches!(kind, Kind::Tab | Kind::Terminal),
                "projects" => matches!(kind, Kind::Space | Kind::Project),
                "devices" => kind == Kind::Device,
                _ => false,
            })
        };
        let mut listed: Vec<Item> = found.items.drain(..).filter(|item| wanted(item.kind)).collect();
        listed.sort_by_key(|item| item.kind);
        with_readable(&mut listed).await;
        let lines: Vec<String> = listed.iter().map(Item::line).collect();
        if lines.is_empty() { text } else { format!("{text}\n\n{}", lines.join("\n")) }
    } else {
        terminals = matching_terminals(&found.items, &params.find);
        let (mut hits, left) = pick(found.items, &params.find);
        with_readable(&mut hits).await;
        let meant = meant(&hits, &params.find).map(|todo| todo.id.clone());
        let mut lines = Vec::new();
        for item in &hits {
            lines.push(item.line());
            if item.kind == Kind::Todo && meant.as_ref() == Some(&item.id) {
                lines.extend(body(item));
            }
        }
        if lines.is_empty() {
            lines.push(format!("Nothing matches \"{}\". Every word has to match; try fewer words.", short(&params.find, 100)));
        }
        if left > 0 {
            lines.push(format!("{left} more; add a word to narrow it down."));
        }
        if hits.iter().any(|item| item.kind == Kind::Todo) {
            lines.push(CHANGE_TODO.into());
        }
        lines.join("\n")
    };
    if !missed.is_empty() {
        text += &format!("\nNot searched: {missed}");
    }
    Ok(json!(FindResult { text, terminals }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use berth_project_core::service::folder::ProjectSummary;

    fn folder(id: i32, name: &str, space: (i32, &str, i32)) -> FolderDetail {
        FolderDetail {
            id,
            name: name.into(),
            path: format!("/p/{name}"),
            project_runtime_id: String::new(),
            git_branch: None,
            default_agent_type: None,
            last_opened_at: Default::default(),
            kind: berth_project_core::entities::folder::FolderKind::Regular,
            project_id: Some(space.0),
            project: Some(ProjectSummary {
                name: space.1.into(),
                main_folder_id: space.2,
                pinned_at: None,
                sort_order: 0,
                dir: None,
            }),
        }
    }

    fn folders() -> Vec<FolderDetail> {
        let dev = (1, "开发", 1);
        vec![folder(1, "berth-dev", dev), folder(2, "orca", dev), folder(3, "old", dev), folder(4, "小工具", (2, "小工具", 4))]
    }

    fn terminal(folder: i32, pane: u32, title: &str, agent: Option<&str>, state: &str) -> TerminalDescriptor {
        let target = TargetBindingRef {
            version: 1,
            daemon_instance: None,
            session: format!("s{folder}"),
            pane_id: pane,
            generation: 1,
        };
        serde_json::from_value(json!({
            "terminalId": format!("t{pane}"), "backendInstanceId": "", "folderId": folder, "title": title,
            "initialCwd": "/p", "shell": "bash", "status": "running", "processId": null,
            "createdAt": "2026-01-01T00:00:00Z", "exitedAt": null, "agentId": agent,
            "agentSignal": { "state": state, "notification": null, "stateChangedAt": null, "progressState": "", "progress": 0 },
            "targetRef": target.encode().unwrap(),
        }))
        .unwrap()
    }

    fn sample() -> Found {
        let mut found = Found { today: "2026-12-28".into(), ..Default::default() };
        let own = terminal(1, 1, "me", Some("claude"), "working");
        let own_ref = own.target_ref.clone();
        let mut exited = terminal(1, 9, "exited claude", Some("claude"), "idle");
        exited.status = serde_json::from_value(json!("exited")).unwrap();
        let terminals = vec![own, terminal(1, 2, "pnpm dev", None, "idle"), terminal(4, 3, "修复登录", Some("codex"), "attention"), exited];
        local_terminals(&mut found, terminals, &folders(), own_ref.as_deref());
        found.items.extend(spaces(&folders(), &HashSet::from([3]), found.own_space.as_deref()));
        let node = json!({ "os": "macos", "projects": [{ "id": 7, "name": "小工具", "path": "/Users/k/小工具" }], "terminals": [
            { "title": "写测试", "folderId": 7, "status": "running", "agentId": "claude", "agentState": "working", "paneId": 9, "cwd": "/Users/k/小工具" },
            { "title": "旧节点", "folderId": 7, "status": "running", "agentId": null, "cwd": "/Users/k" },
            { "title": "完了", "folderId": 7, "status": "exited", "agentId": "claude", "paneId": 1 },
        ]});
        for (name, overview) in [("macmini", Ok(node)), ("vps", Err(OFFLINE))] {
            let items = device(DeviceView { name: name.into(), overview }, &mut found.missed);
            found.items.extend(items);
        }
        found.items.extend(todos(&json!({ "items": [{ "id": "42", "title": "登录超时", "status": "open", "project": "/p/orca" }] }), &folders()));
        found
    }

    /// 真实问法。找错了就先把那次的问法加进来再修。
    #[test]
    fn what_people_say_finds_the_right_thing_first() {
        for (find, expected) in [
            ("开发", "- space 开发 (3 projects, 1 missing)"),
            ("空间 小工具", "- space 小工具 (1 project)"),
            ("macmini 小工具 claude", "- terminal 写测试 [小工具:9] (claude, working) in macmini › 小工具 /Users/k/小工具 → berth_terminal_capture device=\"macmini\" target=\"小工具:9\""),
            ("终端 等我", "- terminal 修复登录 [小工具:3] (codex, needs you) in 小工具 › 小工具 /p → berth_terminal_capture target=\"小工具:3\""),
            ("项目 失效", "- project old (missing) in 开发 /p/old"),
            ("MacMini", "- device macmini (online, macos, 2 running terminals)"),
            ("离线", "- device vps (offline)"),
            ("orca", "- project orca in 开发 /p/orca"),
            ("登录超时", "- todo 登录超时 [42] (open) in orca → berth todo read 42"),
            // 旧版节点不报编号。
            ("旧节点", "- terminal 旧节点 (running) in macmini › 小工具 /Users/k → berth_terminal_capture device=\"macmini\" target=\"小工具\""),
        ] {
            let (hits, _) = pick(sample().items, find);
            assert_eq!(hits.first().map(Item::line).as_deref(), Some(expected), "{find}");
        }
        assert!(pick(sample().items, "claude 完了").0.is_empty(), "exited terminals are noise");
        assert!(pick(sample().items, "macmini 不存在").0.is_empty(), "every word has to match");
    }

    #[test]
    fn an_expert_is_found_by_name_or_id_with_its_file() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join("experts")).unwrap();
        let file = home.path().join("experts/dev-expert.json");
        std::fs::write(&file, r#"{"name":"开发专家"}"#).unwrap();
        for find in ["开发专家", "专家 dev-expert"] {
            let mut items = sample().items;
            items.extend(experts(home.path()).unwrap());
            assert_eq!(
                pick(items, find).0.first().map(Item::line),
                Some(format!("- expert 开发专家 [dev-expert] {} → berth_sessions action=find expert=dev-expert", file.display()))
            );
        }
    }

    #[test]
    fn the_shared_folder_of_experts_is_not_a_keyword() {
        let mut item = Item::new(Kind::Expert, "dev-expert", "开发专家");
        item.path = "/home/k/.berth/experts/dev-expert.json".into();
        assert!(pick(vec![item], "berth").0.is_empty());
    }

    #[test]
    fn every_matching_terminal_is_reported_for_direct_use() {
        let mut items = sample().items;
        let found = matching_terminals(&items, "macmini 写测试");
        assert_eq!(found.len(), 1);
        assert_eq!((found[0].device.as_deref(), found[0].handle.as_deref()), (Some("macmini"), Some("小工具:9")));
        assert_eq!(matching_terminals(&items, "旧节点")[0].handle, None, "older nodes report no number");
        assert_eq!(matching_terminals(&items, "修复登录")[0].device, None);
        assert!(matching_terminals(&items, "登录超时").is_empty(), "todos are not terminals");
        items.extend((0..20).map(|n| Item::new(Kind::Terminal, format!("x:{n}"), "same")));
        assert_eq!(matching_terminals(&items, "same").len(), 20, "not cut like the listing");
    }

    #[test]
    fn naming_a_space_lists_what_is_in_it_and_other_searches_stay_short() {
        let mut items = sample().items;
        items.extend((0..40).map(|n| {
            let mut item = Item::new(Kind::Project, "", format!("many{n}"));
            item.place = vec!["开发".into()];
            item
        }));
        let (hits, left) = pick(items, "开发");
        assert_eq!((hits.len(), left), (1 + MAX_MEMBERS, 4 + 40 - MAX_MEMBERS));
        let (hits, left) = pick(sample().items, "项目");
        assert_eq!((hits.len(), left), (MAX_HITS, 0));
    }

    #[test]
    fn the_overview_counts_and_names_only_what_needs_attention() {
        let found = sample();
        let tab = json!({ "kind": "file", "title": "a.pdf", "page": 5, "pages": 12, "pageLine": 210, "lines": 900,
            "read": "/run/a.txt", "source": "/p/a.pdf",
            "selection": { "text": "two\nlines", "location": "page 5", "lines": [215, 216] } });
        assert_eq!(
            overview(&found, Some(&tab)).strip_suffix(CHANGE_TODO).unwrap(),
            "You: terminal berth-dev:1, cwd /p, claude, working\n\
             Viewing: a.pdf\n  page: 5 of 12 (starts at line 210)\n  text file: /run/a.txt (900 lines)\n  \
             original (not text): /p/a.pdf\n  \
             when you mention a page in a Berth chat, link it: [page 5](</p/a.pdf#page=5>)\n  selected lines 215-216: \"two lines\"\n\
             Open tabs: 0\n\
             Space: 开发 (3 projects, 1 missing)\n\
             Other terminals running: 4\n\
             - terminal 修复登录 [小工具:3] (codex, needs you) in 小工具 › 小工具 /p → berth_terminal_capture target=\"小工具:3\"\n\
             Other devices: 1 online; not reachable: vps\n\
             Open todos (today is 2026-12-28): 1\n\
             - todo 登录超时 [42] (open) in orca → berth todo read 42\n"
        );
        assert_eq!(found.missed, ["vps (offline)"]);
    }

    #[test]
    fn open_todos_are_listed_with_what_is_due_first() {
        let todo = |id: &str, extra: Value| {
            let mut todo = json!({ "id": id, "title": id, "status": "open" });
            todo.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            todo
        };
        let once = |at: &str| json!({ "schedule": { "kind": "once", "at": at } });
        // 2026-12-28 是周一。
        let listed = json!({ "today": "2026-12-28", "items": [
            todo("later", json!({ "due": "2026-12-30" })),
            todo("tuesdays", json!({ "schedule": { "kind": "weekly", "at": "tue 09:00" } })),
            todo("finished", json!({ "due": "2026-12-28", "status": "done" })),
            todo("someday", json!({})),
            todo("mondays", json!({ "schedule": { "kind": "weekly", "at": "mon 09:00" } })),
            todo("now", json!({ "due": "2026-12-28" })),
            todo("missed", once("2026-12-20 09:00")),
        ] });
        let mut found = Found { items: todos(&listed, &[]), today: "2026-12-28".into(), ..Default::default() };
        let text = overview(&found, None);
        assert!(
            text.strip_suffix(CHANGE_TODO).unwrap().ends_with(
                "Open todos (today is 2026-12-28): 6\n\
                 - todo missed (open, overdue, runs once 2026-12-20 09:00) → berth todo read missed\n\
                 - todo mondays (open, today, runs weekly mon 09:00) → berth todo read mondays\n\
                 - todo now (open, today, due 2026-12-28) → berth todo read now\n\
                 - todo someday (open) → berth todo read someday\n\
                 - todo tuesdays (open, runs weekly tue 09:00) → berth todo read tuesdays\n\
                 - todo later (open, due 2026-12-30) → berth todo read later\n"
            ),
            "{text}"
        );
        let (hits, _) = pick(todos(&listed, &[]), "待办 过期");
        assert_eq!(hits.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>(), ["missed"]);
        let many: Vec<Value> = (0..MAX_TODOS + 3).map(|n| todo(&n.to_string(), json!({}))).collect();
        found.items = todos(&json!({ "today": "2026-12-28", "items": many }), &[]);
        assert!(overview(&found, None).contains("\n- and 3 more → berth todo list --status open\n"));
    }

    /// 只列标题 Agent 还得再查一次；说的就是某一条时正文一起给。
    #[test]
    fn a_todo_that_is_meant_or_viewed_comes_with_its_text() {
        let listed = json!({ "today": "2026-12-28", "items": [
            { "id": "a1", "title": "日语学习", "status": "open", "markdown": "# 要什么\n\n背完第 3 课" },
            { "id": "b2", "title": "日语学习第3单元", "status": "done", "markdown": "x".repeat(MAX_BODY_CHARS + 5) },
        ] });
        let items = || todos(&listed, &[]);
        let id = |find: &str| meant(&pick(items(), find).0, find).map(|todo| todo.id.clone());
        assert_eq!(id("日语学习").as_deref(), Some("a1"), "exact name");
        assert_eq!(id("b2").as_deref(), Some("b2"));
        assert_eq!(id("第3单元").as_deref(), Some("b2"), "the only one");
        assert_eq!(id("日语"), None, "could be either");
        assert_eq!(body(&items()[0]).unwrap(), "  | # 要什么\n  | \n  | 背完第 3 课");
        assert!(body(&items()[1]).unwrap().ends_with("\n  5 more characters → berth todo read b2"));

        let tab = json!({ "id": "todo:a1", "kind": "todo", "title": "日语学习", "note": "",
            "selection": { "text": "背完", "location": "lines 3-3", "lines": [3, 3] } });
        let found = Found { items: items(), ..Default::default() };
        let text = overview(&found, Some(&tab));
        assert!(
            text.starts_with(
                "Viewing: 日语学习 (todo)\n  id: a1\n  selected line 3: \"背完\"\n  state: open\n  \
                 | # 要什么\n  | \n  | 背完第 3 课\nOpen tabs: 0\n"
            ),
            "{text}"
        );
    }

    #[test]
    fn the_overview_says_what_is_selected_in_the_file_tree() {
        let page: content::PageAnswer =
            serde_json::from_value(json!({ "open": [], "tree": [{ "path": "/p/src", "kind": "folder" }] })).unwrap();
        let mut found = Found { tree: page.tree, ..Default::default() };
        assert!(overview(&found, None).contains("\nSelected in the file tree: /p/src (folder)\n"));
        found.tree[0].device = Some("vps".into());
        assert!(overview(&found, None).contains("/p/src (folder, on device vps)\n"));
        found.tree = vec![found.tree[0].clone(); MAX_SELECTED + 2];
        let text = overview(&found, None);
        assert!(text.contains("\nSelected in the file tree (52):\n- /p/src (folder, on device vps)\n"), "{text}");
        assert!(text.contains("\n- and 2 more\n"), "{text}");
        found.tree.clear();
        assert!(!overview(&found, None).contains("file tree"));
    }

    #[test]
    fn an_office_file_says_how_to_change_it_and_lists_only_so_many_parts() {
        let parts: Vec<_> = (1..=90).map(|n| json!([format!("/slide[{n}]"), n * 10])).collect();
        let deck = json!({ "kind": "file", "title": "a.pptx", "read": "/run/a.txt", "source": "/p/a.pptx", "sections": parts });
        let shown = shown("Viewing", &deck);
        assert!(shown.contains("/slide[60] from line 600, and 30 more"), "{shown}");
        assert!(shown.contains("original (berth_office can change it): /p/a.pptx"), "{shown}");
    }

    #[test]
    fn a_web_page_says_where_each_part_starts() {
        let page = json!({ "kind": "browser", "title": "A", "read": "/run/a.txt", "sections": [["Main text", 5], ["Page structure", 40]] });
        assert!(shown("Viewing", &page).contains("\n  parts: Main text from line 5, Page structure from line 40\n"));
    }

    /// 没打开的、开着没改的、有未保存修改的、读不了的，各按路径要一次。
    #[tokio::test]
    async fn a_path_is_read_whether_or_not_it_is_open() {
        let _lock = content::tests::LOCK.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path.display().to_string()
        };
        let board = |text: &str| json!({ "elements": [{ "id": "a", "type": "text", "x": 1, "y": 2, "width": 3, "height": 4, "text": text }] }).to_string();
        let saved = file("saved.excalidraw", board("on disk").as_bytes());
        let edited = file("edited.excalidraw", board("on disk").as_bytes());
        let (plain, binary) = (file("a.md", b"one\ntwo\n"), file("a.bin", b"a\0b"));
        let viewed = file("viewed.md", b"what the user looks at");
        let open = json!([
            { "id": "1", "kind": "file", "title": "viewed.md", "path": viewed, "active": true },
            { "id": "2", "kind": "file", "title": "edited.excalidraw", "path": edited, "unsaved": true, "content": board("draft") },
        ]);
        let context = content::tests::context(move |_| Some(json!({ "open": open })));
        let ask = |path: String| {
            let request = RpcRequest::find(1, &FindParams { path: Some(path), ..Default::default() });
            let context = &context;
            async move { find(&request, context).await.map(|result| result["text"].as_str().unwrap().to_owned()) }
        };
        let copy = |text: &str| {
            let line = text.lines().find_map(|line| line.strip_prefix("  text file: ")).unwrap();
            std::fs::read_to_string(line.rsplit_once(" (").unwrap().0).unwrap()
        };

        let text = ask(saved.clone()).await.unwrap();
        assert!(text.starts_with("File: saved.excalidraw (Excalidraw drawing, 1 shapes, covering [1,2,3,4])\n"), "{text}");
        assert!(text.ends_with(&format!("(5 lines)\n  original to edit: {saved}")), "{text}");
        assert!(copy(&text).contains("\"on disk\"") && !text.contains("viewed.md"), "{text}");

        let text = ask(edited.clone()).await.unwrap();
        assert!(text.contains("unsaved edits") && text.contains(&format!("saved version: {edited}")), "{text}");
        assert!(copy(&text).contains("\"draft\""), "{text}");

        let text = ask(plain.clone()).await.unwrap();
        assert_eq!(text, format!("File: a.md\n  text file: {plain} (2 lines)\n  This is the original, already plain text; read it directly."));

        let text = ask(binary.clone()).await.unwrap();
        assert!(text.contains("binary file without a text version") && !text.contains("text file:"), "{text}");
        let gone = dir.path().join("gone.pdf").display().to_string();
        assert_eq!(ask(gone.clone()).await.unwrap(), format!("Cannot read {gone}: the file does not exist."));
        let folder = dir.path().display().to_string();
        assert_eq!(ask(folder.clone()).await.unwrap(), format!("Cannot read {folder}: this is a directory, not a file."));
        assert_eq!(ask("a.md".into()).await.unwrap_err().0, ErrorKind::InvalidParams);
    }

    /// 没有页面回话时照样读磁盘上的，并说明没算上未保存的修改。
    #[tokio::test]
    async fn a_path_is_read_from_disk_when_no_window_answers() {
        let _lock = content::tests::LOCK.lock().await;
        let context = content::tests::context(|_| None);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.md");
        std::fs::write(&path, "x").unwrap();
        let text = read_path(&context, path.to_str().unwrap()).await.unwrap();
        assert!(text.contains("(1 lines)") && text.contains("Unsaved edits, if any, are not included"), "{text}");
    }

    /// 页面、终端、数据库都不在时照样回答，并说明哪些没查到。
    #[tokio::test]
    async fn sources_that_fail_are_named_instead_of_failing_the_search() {
        let _lock = content::tests::LOCK.lock().await;
        let mut context = content::tests::context(|_| None);
        // 没建表的库：查询报错，等同读不到。
        let conn = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        context.deps.as_mut().unwrap().db = std::sync::Arc::new(crate::db::AppDatabase { conn });
        let request = RpcRequest::find(1, &FindParams { find: "没有的".into(), ..Default::default() });
        let result = find(&request, &context).await.unwrap();
        let text = result["text"].as_str().unwrap();
        assert!(text.starts_with("Nothing matches \"没有的\""), "{text}");
        for source in ["spaces and projects", "terminals on this device", "todos", "open tabs"] {
            assert!(text.contains(source), "{source}: {text}");
        }
    }
}
