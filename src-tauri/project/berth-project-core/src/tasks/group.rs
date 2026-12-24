//! 全局专家对话的账本：`<根>/groups.json` 元数据（`.lock` 保护）+ `group.db` 事件流（[`super::group_db`]），
//! 根（各函数的 `main`）是 [`super::global_experts::global_threads_dir`]。一个对话在账本里叫一个群；只追加，不改写已有事件。
//!
//! 成员不另存名单：由 `joined` / `left` 事件派生（[`members`]），每人以最近一条为准。

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Instant;

use serde::Serialize;
use serde_json::{json, Value};

use super::fsutil;
use super::{TaskError, TaskResult};

pub const NAME_MAX: usize = 64;
/// 用户的固定作者名。
pub const USER: &str = "user";
/// 旧版在每份账本里自动建的默认群；没人用，不列出来。
const FORMER_DEFAULT: &str = "main";

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// 删掉一个群在 `runtime/` 下的投递标记与成员 hook 状态（按群、成员、pane 派生的路径）。
fn forget_runtime(main: &Path, name: &str, events: &[Value]) {
    for event in events {
        let (Some(member), Some(target_ref)) = (text(event, "author"), text(event, "target_ref"))
        else {
            continue;
        };
        let delivery = delivery_path(main, name, member, target_ref);
        for ext in ["seq", "lock", "collector"] {
            let _ = fs::remove_file(delivery.with_extension(ext));
        }
        let _ = fs::remove_file(member_state_path(main, name, member, target_ref));
    }
}

/// 本机运行态（投递标记、后台进程锁）。
pub fn runtime_dir(main: &Path) -> PathBuf {
    main.join("local/runtime")
}

/// 成员 hook 状态路径：GUI 与 CLI 共用既有持久化键，不改格式。
pub fn member_state_path(main: &Path, name: &str, member: &str, target_ref: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{name}\0{member}\0{target_ref}").as_bytes());
    let key: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    runtime_dir(main)
        .join("members")
        .join(format!("{key}.json"))
}

/// 这个运行目标正在用的会话，只看运行态里登记的：清掉了就是没有，不拿历史消息里的旧会话顶上。
pub fn bound_session_in(
    main: &Path,
    name: &str,
    events: &[Value],
    target_ref: &str,
) -> Option<String> {
    let member = member_of(events, target_ref)?;
    let state: Option<Value> = fs::read(member_state_path(main, name, &member.name, target_ref))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    text(state.as_ref()?, "sessionId").map(str::to_owned)
}

fn meta_path(main: &Path) -> PathBuf {
    main.join("groups.json")
}

pub fn validate_name(name: &str) -> TaskResult<String> {
    fsutil::safe_component(name, "group name", NAME_MAX)
}

/// `groups.json`；不存在时为空表。
pub fn meta(main: &Path) -> TaskResult<Value> {
    let value = fsutil::read_json(&meta_path(main))?
        .unwrap_or_else(|| json!({"version": 1, "groups": {}}));
    if !value.get("groups").is_some_and(Value::is_object) {
        return Err(TaskError::new("invalid_json", "Malformed group metadata"));
    }
    Ok(value)
}

/// 群的元数据条目；不存在为 `None`。
pub fn info(main: &Path, name: &str) -> TaskResult<Option<Value>> {
    Ok(meta(main)?["groups"].get(name).cloned())
}

/// 群设置（`groups.json` 群条目）：每轮带给成员的群上下文条数与字数、显示名、群目录（成员的 Agent 在这里运行）。
/// 这些键只在这里读写。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    pub context_items: usize,
    pub context_chars: usize,
    pub title: Option<String>,
    pub cwd: Option<PathBuf>,
}

impl Settings {
    /// 群目录：设了用它，没设用 `$HOME`（绝不落到内部账本目录）。
    pub fn dir(&self) -> PathBuf {
        self.cwd
            .clone()
            .or_else(dirs::home_dir)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| PathBuf::from("/"))
    }
}

pub fn settings(main: &Path, name: &str) -> TaskResult<Settings> {
    let entry = info(main, name)?.unwrap_or_default();
    let limit = |key: &str, default: usize| {
        entry
            .pointer(&format!("/context/{key}"))
            .and_then(Value::as_u64)
            .map_or(default, |value| value as usize)
    };
    let text = |key: &str| entry.get(key).and_then(Value::as_str).filter(|value| !value.is_empty()).map(str::to_owned);
    Ok(Settings {
        context_items: limit("items", 30),
        context_chars: limit("chars", 6000),
        title: text("title"),
        cwd: text("cwd").map(PathBuf::from),
    })
}

/// 设（`Some`）或清除（`None`）群条目里的一个设置键；群须存在。
fn set_setting(main: &Path, name: &str, key: &str, value: Option<Value>) -> TaskResult<()> {
    let _guard = fsutil::lock(&main.join(".lock"))?;
    let mut meta = meta(main)?;
    let entry = meta["groups"]
        .get_mut(name)
        .and_then(Value::as_object_mut)
        .ok_or_else(|| TaskError::new("not_found", format!("Group not found: {name}")))?;
    match value {
        Some(value) => entry.insert(key.to_owned(), value),
        None => entry.remove(key),
    };
    fsutil::write_json(&meta_path(main), &meta)
}

/// 显示名；`None` 改回群键。
pub fn set_title(main: &Path, name: &str, title: Option<&str>) -> TaskResult<()> {
    set_setting(main, name, "title", title.map(|title| json!(title)))
}

/// 群目录；`None` 为缺省目录。目录在不在由调用方检查。
pub fn set_cwd(main: &Path, name: &str, cwd: Option<&Path>) -> TaskResult<()> {
    set_setting(main, name, "cwd", cwd.map(|cwd| json!(cwd.to_string_lossy())))
}

/// 全部对话，按新建先后。
pub fn chat_groups(main: &Path) -> TaskResult<Vec<String>> {
    let meta = meta(main)?;
    let mut groups: Vec<(&str, &String)> = meta["groups"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(name, _)| *name != FORMER_DEFAULT)
        .map(|(name, entry)| (entry["createdAt"].as_str().unwrap_or_default(), name))
        .collect();
    groups.sort();
    Ok(groups.into_iter().map(|(_, name)| name.clone()).collect())
}

/// `name` 是现有的对话。
pub fn is_chat_group(main: &Path, name: &str) -> TaskResult<bool> {
    Ok(name != FORMER_DEFAULT && info(main, name)?.is_some())
}

pub fn events(main: &Path, name: &str) -> TaskResult<Vec<Value>> {
    super::group_db::after(main, name, 0)
}

/// 同 [`events`]，只读共享：缓存上次读到的事件，之后只按 seq 增量补读新追加的。
/// ponytail: 不察觉别的进程删群重建（seq 从头算）；群键带随机串，删了不会重名重建。
/// 给反复读同一份账本的长驻进程用（GUI 对话页、`berth group watch` 每轮）；只留最近用过的几份。
pub fn events_shared(main: &Path, name: &str) -> TaskResult<Arc<Vec<Value>>> {
    const KEEP: usize = 4;
    type Entry = (Instant, Arc<Vec<Value>>);
    static CACHE: LazyLock<Mutex<HashMap<(PathBuf, String), Entry>>> = LazyLock::new(Default::default);
    let key = (main.to_path_buf(), name.to_owned());
    let cached = CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
        .map(|entry| entry.1.clone());
    let events = match cached {
        Some(cached) => {
            let fresh = super::group_db::after(main, name, last_seq(&cached))?;
            if fresh.is_empty() {
                cached
            } else {
                let mut all = Vec::with_capacity(cached.len() + fresh.len());
                all.extend(cached.iter().cloned());
                all.extend(fresh);
                Arc::new(all)
            }
        }
        None => Arc::new(events(main, name)?),
    };
    let mut cache = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.insert(key, (Instant::now(), events.clone()));
    while cache.len() > KEEP {
        let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.0)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        cache.remove(&oldest);
    }
    Ok(events)
}

/// 新建群；已存在报 `already_exists`。返回 `created` 事件。
pub fn create(main: &Path, name: &str) -> TaskResult<Value> {
    let _guard = fsutil::lock(&main.join(".lock"))?;
    let mut meta = meta(main)?;
    let groups = meta["groups"].as_object_mut().expect("checked object");
    if groups.contains_key(name) {
        return Err(TaskError::new("already_exists", "Group already exists"));
    }
    groups.insert(name.to_owned(), json!({"createdAt": now()}));
    fsutil::write_json(&meta_path(main), &meta)?;
    append(main, name, json!({"kind": "created"}))
}

/// 删除群：账本与 `runtime/` 下的投递标记、成员状态一起删掉。
pub fn remove(main: &Path, name: &str) -> TaskResult<()> {
    let _guard = fsutil::lock(&main.join(".lock"))?;
    let mut meta = meta(main)?;
    let events = events(main, name).unwrap_or_default();
    if let Some(groups) = meta["groups"].as_object_mut() {
        groups.remove(name);
    }
    fsutil::write_json(&meta_path(main), &meta)?;
    forget_runtime(main, name, &events);
    super::group_db::remove(main, name)
}

/// 追加事件，补 `schema_version` / `seq` / `timestamp_ms`。
pub fn append(main: &Path, name: &str, event: Value) -> TaskResult<Value> {
    Ok(append_new(main, name, event)?.0)
}

/// 同 [`append`]；带 `idempotency_key` 且已有同键事件时不再写，返回旧事件与 `false`。
pub fn append_new(main: &Path, name: &str, event: Value) -> TaskResult<(Value, bool)> {
    // seq 与幂等由 group.db 的事务保证，不占元数据锁。
    let Value::Object(event) = event else {
        return Err(TaskError::new(
            "invalid_input",
            "group event must be an object",
        ));
    };
    super::group_db::append(main, name, event)
}

pub fn seq(event: &Value) -> u64 {
    event.get("seq").and_then(Value::as_u64).unwrap_or(0)
}

pub fn last_seq(events: &[Value]) -> u64 {
    events.iter().map(seq).max().unwrap_or(0)
}

fn text<'a>(event: &'a Value, key: &str) -> Option<&'a str> {
    event
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

/// 群里的一位成员（专家）：可以同时有几个终端（[`Body`]）在干活，群里仍是一个成员。
/// 第一个终端入群算入群，最后一个终端离群算离群。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Member {
    pub name: String,
    /// 在群的终端，按入群先后；不在终端里 `join --as` 的成员没有，只能自己 `read`。
    pub bodies: Vec<Body>,
    pub joined_seq: u64,
    pub joined_at: Option<i64>,
}

/// 成员的一个终端：`joined` 事件带 `target_ref` 时登记，同一终端的 `left` 时去掉。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Body {
    pub target_ref: String,
    /// Agent 插件 id（Berth 识别出的 Agent pane）。
    pub agent: Option<String>,
    pub cwd: Option<String>,
    /// 一轮结束由 Berth 收集回复贴回群。
    pub collect: bool,
    /// 由后台进程按 worktree 派生（离开 worktree / pane 消失即离群）。
    pub derived: bool,
    pub joined_seq: u64,
    pub joined_at: Option<i64>,
}

impl Member {
    pub fn body(&self, target_ref: &str) -> Option<&Body> {
        self.bodies.iter().find(|body| body.target_ref == target_ref)
    }
}

/// 当前在群的成员，按入群先后。
pub fn members(events: &[Value]) -> Vec<Member> {
    roster(events)
        .into_iter()
        .filter(|(_, left_at)| left_at.is_none())
        .map(|(member, _)| member)
        .collect()
}

/// 终端（`target_ref`）所属的在群成员。
pub fn member_of(events: &[Value], target_ref: &str) -> Option<Member> {
    members(events)
        .into_iter()
        .find(|member| member.body(target_ref).is_some())
}

/// 来过群的全部成员（含已离群的）及离群时间（在群为 `None`），按最近一次入群先后。
/// 离群的成员保留离群前最后的终端，供成员详情显示。
pub fn roster(events: &[Value]) -> Vec<(Member, Option<i64>)> {
    let mut latest: BTreeMap<String, (Member, Option<i64>)> = BTreeMap::new();
    for event in events {
        let Some(author) = text(event, "author") else {
            continue;
        };
        let at = event.get("timestamp_ms").and_then(Value::as_i64);
        let target_ref = text(event, "target_ref");
        match event.get("kind").and_then(Value::as_str) {
            Some("joined") => {
                let entry = latest.entry(author.to_owned()).or_insert_with(|| {
                    let member = Member {
                        name: author.to_owned(),
                        bodies: Vec::new(),
                        joined_seq: 0,
                        joined_at: None,
                    };
                    (member, Some(0))
                });
                if entry.1.is_some() {
                    entry.0.bodies.clear();
                    entry.0.joined_seq = seq(event);
                    entry.0.joined_at = at;
                    entry.1 = None;
                }
                if let Some(target_ref) = target_ref {
                    let flag = |key| event.get(key).and_then(Value::as_bool).unwrap_or(false);
                    entry.0.bodies.retain(|body| body.target_ref != target_ref);
                    entry.0.bodies.push(Body {
                        target_ref: target_ref.to_owned(),
                        agent: text(event, "agent").map(str::to_owned),
                        cwd: text(event, "cwd").map(str::to_owned),
                        collect: flag("collect"),
                        derived: flag("derived"),
                        joined_seq: seq(event),
                        joined_at: at,
                    });
                }
            }
            Some("left") => {
                let Some(entry) = latest.get_mut(author).filter(|entry| entry.1.is_none()) else {
                    continue;
                };
                // 带终端的只走这个终端；最后一个终端走了（或不带终端）成员才离群。
                let rest = match target_ref {
                    Some(target_ref) => entry.0.bodies.iter().filter(|body| body.target_ref != target_ref).cloned().collect(),
                    None => Vec::new(),
                };
                if rest.is_empty() {
                    entry.1 = Some(at.unwrap_or(0));
                } else {
                    entry.0.bodies = rest;
                }
            }
            _ => {}
        }
    }
    let mut out: Vec<(Member, Option<i64>)> = latest.into_values().collect();
    out.sort_by_key(|(member, _)| member.joined_seq);
    out
}

/// 发给 `participant` 的消息（`kind: message` 且 `to` 是它）。
pub fn messages_to<'a>(
    events: &'a [Value],
    participant: &'a str,
) -> impl Iterator<Item = &'a Value> {
    events.iter().filter(move |event| {
        event.get("kind").and_then(Value::as_str) == Some("message")
            && text(event, "to") == Some(participant)
    })
}

/// `read`：`after` 之后、`before`（不含）之前、发给所有人或 `to` 的最近 `limit` 条（最多 500），
/// `nextAfter` 为下一个增量游标，`more` 为这页之前还有更早的（往上翻带 `before` = 这页第一条的 seq）。
pub fn read(
    main: &Path,
    name: &str,
    after: u64,
    before: Option<u64>,
    limit: usize,
    to: Option<&str>,
) -> TaskResult<Value> {
    let (events, last, more) =
        super::group_db::page(main, name, after, before, limit.clamp(1, 500), to)?;
    Ok(json!({
        "events": events,
        "nextAfter": last.max(after),
        "more": more,
    }))
}

fn delivery_key(target_ref: &str, name: &str, participant: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{target_ref}\0{name}\0{participant}").as_bytes());
    digest
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 投递标记与投递锁的路径前缀（同一 pane、群、成员一组）。
pub fn delivery_path(main: &Path, name: &str, participant: &str, target_ref: &str) -> PathBuf {
    runtime_dir(main)
        .join("doorbell")
        .join(delivery_key(target_ref, name, participant))
}

/// 已送达该 pane 的最大 seq（没有为 0）。GUI 据此显示「已送达 / 排队中」。
pub fn delivered_seq(main: &Path, name: &str, participant: &str, target_ref: &str) -> u64 {
    fs::read_to_string(delivery_path(main, name, participant, target_ref).with_extension("seq"))
        .ok()
        .and_then(|text| text.trim().parse().ok())
        .unwrap_or(0)
}

pub fn set_delivered(
    main: &Path,
    name: &str,
    participant: &str,
    target_ref: &str,
    seq: u64,
) -> TaskResult<()> {
    fsutil::atomic_write(
        &delivery_path(main, name, participant, target_ref).with_extension("seq"),
        seq.to_string().as_bytes(),
    )
}

/// 发给成员的消息的送达状态（GUI 时间线用），按 seq：
/// `delivered` 已投进它的 pane；`queued` 它还在群、还没投到（忙、停在对话框、后台进程没在跑）；
/// `undelivered` 它已离群，或这条消息早于它最近一次入群（不会再投）。hook 贴回的汇报与发给群主的不算。
/// 成员从哪条之后的消息开始该收：上次全部离群的位置（离线时发给它的，回来后照投），从没离过群就是入群位置。
pub fn delivery_floor(events: &[Value], member: &Member) -> u64 {
    events
        .iter()
        .filter(|event| event.get("kind").and_then(Value::as_str) == Some("left"))
        .filter(|event| text(event, "author") == Some(member.name.as_str()))
        .map(seq)
        .filter(|left| *left < member.joined_seq)
        .max()
        .unwrap_or(member.joined_seq)
}

pub fn delivery_states(main: &Path, name: &str, events: &[Value]) -> BTreeMap<u64, &'static str> {
    let current: BTreeMap<String, Member> = members(events)
        .into_iter()
        .map(|member| (member.name.clone(), member))
        .collect();
    // 每次入群（可能换过 pane）各有一段投递区间：上次离群（没离过就是入群）之后、投递标记之前的消息已送达。
    let mut delivered: BTreeMap<&str, Vec<(u64, u64)>> = BTreeMap::new();
    let mut last_left: BTreeMap<&str, u64> = BTreeMap::new();
    for event in events {
        if event.get("kind").and_then(Value::as_str) == Some("left") {
            if let Some(author) = text(event, "author") {
                last_left.insert(author, seq(event));
            }
            continue;
        }
        if event.get("kind").and_then(Value::as_str) != Some("joined") {
            continue;
        }
        let (Some(author), Some(target_ref)) = (text(event, "author"), text(event, "target_ref"))
        else {
            continue;
        };
        delivered
            .entry(author)
            .or_default()
            .push((
                last_left.get(author).copied().unwrap_or(seq(event)),
                delivered_seq(main, name, author, target_ref),
            ));
    }
    events
        .iter()
        .filter(|event| event.get("kind").and_then(Value::as_str) == Some("message"))
        .filter(|event| text(event, "source") != Some("transcript"))
        .filter_map(|event| {
            let to = text(event, "to").filter(|to| *to != USER)?;
            let seq = seq(event);
            let ranges = delivered.get(to).map(Vec::as_slice).unwrap_or_default();
            let state = if ranges
                .iter()
                .any(|(joined, marker)| *joined < seq && seq <= *marker)
            {
                "delivered"
            } else {
                match current.get(to) {
                    Some(member) if !member.bodies.is_empty() && delivery_floor(events, member) < seq => {
                        "queued"
                    }
                    _ => "undelivered",
                }
            };
            Some((seq, state))
        })
        .collect()
}

fn short_hash(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes())
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 后台进程 `berth group watch` 的单实例锁：每个 termd 端点一个。
pub fn watch_lock_path(main: &Path, socket: &Path) -> PathBuf {
    runtime_dir(main).join(format!(
        "watch-{}.lock",
        short_hash(&socket.to_string_lossy())
    ))
}

/// 后台进程是否在跑（锁被占用）。
pub fn watch_running(main: &Path, socket: &Path) -> bool {
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(watch_lock_path(main, socket))
        .is_ok_and(|handle| handle.try_lock().is_err())
}
