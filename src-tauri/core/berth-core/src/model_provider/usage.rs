//! 账号用量语义:声明模型、窗口映射与查询入口。
//!
//! 一个执行器 + 纯数据声明,零品牌分支:新增 agent 只落一份
//! `tools/<agent>/tool.json` 的 `usage` 声明,零代码改动。
//! 请求与凭据来自 `super::declared`;站点余额见 `super::balance`;命令见 `super::commands`。
//!
//! 失败一律折叠成 `UsageStatus`(Missing/Unavailable/Error)供前端渲染,不 reject、
//! 不回落缓存冒充成功。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use berth_tool_core::provider_injection::DiscoveryConfig;
use chrono::{DateTime, Utc};
use futures::future::join_all;
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::event_bridge::{emit_event, EventEmitter};
use crate::tool::path::is_valid_manifest_id;

use super::declared::{
    declared_credential, fetch_prepared_json, first_string, first_value, prepare_declared_query,
    read_account, resolve_agent_subject, resolve_home_path, DeclaredJsonRequest, DeclaredQueryError,
    UsageCredentialSpec,
};
use super::usage_share::{self, ShareKey};

/// 后端用量/余额更新事件名（设置页与状态栏共同订阅）。
pub const EVENT_PROVIDER_USAGE_UPDATED: &str = "provider-usage:updated";

/// 走网络请求的用量/余额默认缓存有效期（5 分钟，防频繁请求触发风控）。
const NETWORK_CACHE_TTL_MS: i64 = 5 * 60 * 1000;
/// 401/403 鉴权失败后的冷却时间（10 分钟，避免拿失效凭据反复请求）。
const AUTH_FAILED_COOLDOWN_MS: i64 = 10 * 60 * 1000;
/// 本地快照/脚本的短缓存有效期（15 秒，显式强刷时跳过）。
const LOCAL_CACHE_TTL_MS: i64 = 15 * 1000;

#[derive(Debug, Clone)]
struct CachedQuota {
    state: UsageState,
    fetched_at_ms: i64,
    cooldown_until_ms: Option<i64>,
}

fn quota_cache() -> &'static Mutex<HashMap<String, CachedQuota>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedQuota>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 单飞共享表：同一 key 正在请求时，并发调用方挂在同一个 watch 通道上等待真实结果，
/// 既绝不重复发请求，也不会把正在拉取中的服务商误报为 `Missing`。
fn in_flight_waiters() -> &'static Mutex<HashMap<String, watch::Receiver<Option<UsageState>>>> {
    static IN_FLIGHT: OnceLock<Mutex<HashMap<String, watch::Receiver<Option<UsageState>>>>> =
        OnceLock::new();
    IN_FLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

enum InFlightSlot {
    Leader(InFlightGuard),
    Follower(watch::Receiver<Option<UsageState>>),
}

struct InFlightGuard {
    key: String,
    tx: watch::Sender<Option<UsageState>>,
}

impl InFlightGuard {
    fn acquire_or_follow(key: &str) -> InFlightSlot {
        let mut guard = match in_flight_waiters().lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(rx) = guard.get(key) {
            return InFlightSlot::Follower(rx.clone());
        }
        let (tx, rx) = watch::channel(None);
        guard.insert(key.to_string(), rx);
        InFlightSlot::Leader(Self {
            key: key.to_string(),
            tx,
        })
    }

    fn finish(self, state: UsageState) -> UsageState {
        let _ = self.tx.send(Some(state.clone()));
        state
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = in_flight_waiters().lock() {
            guard.remove(&self.key);
        }
    }
}

async fn wait_in_flight(
    key: &str,
    mut rx: watch::Receiver<Option<UsageState>>,
) -> UsageState {
    if let Ok(val) = rx.wait_for(|v| v.is_some()).await {
        if let Some(state) = val.clone() {
            return state;
        }
    }
    cache_get(key)
        .map(|c| c.state)
        .unwrap_or_else(|| UsageState::new(key, UsageStatus::Missing))
}

fn cache_get(key: &str) -> Option<CachedQuota> {
    quota_cache()
        .lock()
        .ok()
        .and_then(|map| map.get(key).cloned())
}

/// 写入缓存：若本次出错但旧数据有有效窗口，保留旧窗口并附带新诊断（SWR 容错）。
pub fn cache_put(key: &str, state: UsageState, cooldown_until_ms: Option<i64>) -> UsageState {
    let now = now_ms();
    let mut guard = match quota_cache().lock() {
        Ok(guard) => guard,
        Err(_) => return state,
    };
    let merged = if state.status == UsageStatus::Error {
        if let Some(prev) = guard.get(key) {
            if prev.state.status == UsageStatus::Ready && !prev.state.windows.is_empty() {
                let mut kept = prev.state.clone();
                if !state.diagnostics.is_empty() {
                    kept.diagnostics = state.diagnostics;
                }
                kept
            } else {
                state
            }
        } else {
            state
        }
    } else {
        state
    };
    guard.insert(
        key.to_string(),
        CachedQuota {
            state: merged.clone(),
            fetched_at_ms: now,
            cooldown_until_ms,
        },
    );
    merged
}

/// 读到了额度（不是报错、未登录或空的）。
pub(super) fn has_data(state: &UsageState) -> bool {
    state.status == UsageStatus::Ready && !state.windows.is_empty()
}

/// 换成其他设备刚查到的；本机同一账号的数据不比它旧就不动。
pub(super) fn cache_adopt(state: &UsageState) -> bool {
    let Ok(mut guard) = quota_cache().lock() else {
        return false;
    };
    let current = guard.get(&state.subject).is_some_and(|cached| {
        has_data(&cached.state)
            && cached.state.account == state.account
            && cached.state.updated_at >= state.updated_at
    });
    if !current {
        guard.insert(
            state.subject.clone(),
            CachedQuota {
                state: state.clone(),
                fetched_at_ms: state.updated_at.unwrap_or_default(),
                cooldown_until_ms: None,
            },
        );
    }
    !current
}

/// 本机查到的与组网里共用的取较新的；本机没查成时用共用的，附上本机的错误。
fn newest(local: UsageState, shared: Option<UsageState>) -> UsageState {
    let Some(shared) = shared else { return local };
    if has_data(&local) && local.updated_at >= shared.updated_at {
        return local;
    }
    let failed = local.status == UsageStatus::Error;
    UsageState {
        plan_type: shared.plan_type,
        windows: shared.windows,
        updated_at: shared.updated_at,
        status: UsageStatus::Ready,
        diagnostics: if failed { local.diagnostics } else { Vec::new() },
        ..local
    }
}

/// 其他设备在缓存有效期内查过，不用再查一次。
fn still_fresh(shared: &UsageState) -> bool {
    shared.updated_at.is_some_and(|at| now_ms() - at < NETWORK_CACHE_TTL_MS)
}

/// 清除单条或全部缓存（档案删除/配置修改后可调用）。
#[allow(dead_code)]
pub fn cache_invalidate(key: &str) {
    if let Ok(mut guard) = quota_cache().lock() {
        guard.remove(key);
    }
}

/// 只读快照当前内存缓存中的用量/余额状态（绝不发起任何网络请求，供本地提醒评估使用）。
pub fn cache_snapshot() -> HashMap<String, UsageState> {
    quota_cache()
        .lock()
        .map(|guard| {
            guard
                .iter()
                .map(|(k, v)| (k.clone(), v.state.clone()))
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsagePrefs {
    #[serde(default)]
    hidden_subjects: Vec<String>,
}

fn usage_prefs_path() -> std::path::PathBuf {
    crate::platform::paths::provider_usage_root().with_file_name("provider-usage-prefs.json")
}

fn read_usage_prefs() -> UsagePrefs {
    std::fs::read(usage_prefs_path())
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// 订阅类 subject 是否在状态栏显示（默认显示；用户在设置页关闭后写入 `_prefs.json`）。
pub fn is_subject_visible(subject: &str) -> bool {
    !read_usage_prefs()
        .hidden_subjects
        .iter()
        .any(|item| item == subject)
}

/// 切换订阅类 subject 在状态栏的可见性；关闭后后台也不再轮询请求它。
pub fn set_subject_visible(subject: &str, visible: bool) -> Result<(), String> {
    if !is_valid_manifest_id(subject) {
        return Err(format!("invalid usage subject: {subject}"));
    }
    let mut prefs = read_usage_prefs();
    prefs.hidden_subjects.retain(|item| item != subject);
    if !visible {
        prefs.hidden_subjects.push(subject.to_string());
    }
    let path = usage_prefs_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let raw = serde_json::to_string_pretty(&prefs).map_err(|error| error.to_string())?;
    std::fs::write(&path, raw + "\n").map_err(|error| error.to_string())?;
    cache_invalidate(subject);
    Ok(())
}

// ─── 声明模型(serde,deny_unknown_fields 防笔误静默通过) ─────────────
/// `tools/<agent>/tool.json` 中 `extensions.org.berth.agent.usage` 的投影。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageDeclaration {
    /// Popover 标题;缺省时前端回退到 agent 目录名。
    #[serde(default)]
    pub label: Option<String>,
    /// 本机 JSON 快照(`${home}` 起始),由 CLI 自己写出(如 Claude statusline)。
    /// 读文件即得用量:不出网、不读凭据。与 `request` 二选一。
    #[serde(default)]
    pub path: Option<String>,
    /// 包内脚本 / CLI 自带命令(argv 不经 shell,`${package}` = 包目录),stdout 为 JSON;
    /// 从 CLI 自己写的本地记录里摘额度,不出网、不读凭据。可带顶层 `updatedAt`(毫秒)。
    #[serde(default)]
    pub command: Option<Vec<String>>,
    #[serde(default)]
    pub credential: UsageCredentialSpec,
    /// 用量、余额、模型目录共用同一请求声明(见 `DeclaredJsonRequest`)。
    #[serde(default)]
    pub request: DeclaredJsonRequest,
    #[serde(default)]
    pub plan_type_pointers: Vec<String>,
    #[serde(default = "default_windows")]
    pub windows: Vec<UsageWindowSpec>,
    /// 本机登录的是哪个账号，来自并列的 `usageAccount`（写进 `usage` 里旧版会整份拒绝）。
    #[serde(skip)]
    pub account: Option<UsageCredentialSpec>,
}

fn default_windows() -> Vec<UsageWindowSpec> {
    Vec::new()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageWindowSpec {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub used_percent_pointers: Vec<String>,
    /// 与 limitPointers 配对算百分比(used/limit)。
    #[serde(default)]
    pub used_pointers: Vec<String>,
    #[serde(default)]
    pub limit_pointers: Vec<String>,
    /// 余量绝对值(中转站余额),与百分比互不影响。
    #[serde(default)]
    pub remaining_pointers: Vec<String>,
    /// 余量/used/limit 的乘法因子(novita 的 0.0001 USD 单位)。
    #[serde(default = "default_value_scale")]
    pub value_scale: f64,
    #[serde(default)]
    pub resets_at_pointers: Vec<String>,
    #[serde(default)]
    pub window_minutes: Option<u32>,
    /// 余量单位(如 "CNY" / "USD"),仅展示用。
    #[serde(default)]
    pub unit: Option<String>,
}

fn default_value_scale() -> f64 {
    1.0
}

// ─── 运行时状态(前端 wire 类型) ─────────────────────────────────────
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageStatus {
    /// 查询成功(窗口可能为空——响应无可用数据)。
    Ready,
    /// 凭据不存在(未登录,前端不渲染该 agent)。
    Missing,
    /// 声明/环境不可用(坏 JSON、未知 credential kind、无 home 目录)。
    Unavailable,
    /// 请求被拒或确定性失败(401/403/非 2xx)。
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub id: String,
    pub label: String,
    pub used_percent: Option<i32>,
    /// 绝对值用量(只给绝对值、不给分母的服务商,如 grok 的月度 used)。
    pub used: Option<f64>,
    pub remaining: Option<f64>,
    pub unit: Option<String>,
    pub window_minutes: Option<u32>,
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageDiagnostic {
    pub severity: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageState {
    /// agent 目录名,站点余额模板 id,或 API 档案标识(`provider:<id>`)。
    pub subject: String,
    /// 可选展示名（如 API 服务商档案名）；缺省时前端按 subject 查 Agent 名。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// 若来自数据库里的 API 服务商档案，记录其 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<i32>,
    pub status: UsageStatus,
    pub plan_type: Option<String>,
    pub windows: Vec<UsageWindow>,
    pub updated_at: Option<i64>,
    pub diagnostics: Vec<UsageDiagnostic>,
    /// 这份数据属于哪个账号（摘要）；说不准就是空，不与其他设备共用。
    #[serde(skip)]
    pub account: Option<String>,
}

impl UsageState {
    pub fn new(subject: &str, status: UsageStatus) -> Self {
        Self {
            subject: subject.to_string(),
            label: None,
            provider_id: None,
            status,
            plan_type: None,
            windows: Vec::new(),
            updated_at: None,
            diagnostics: Vec::new(),
            account: None,
        }
    }

    fn with_diagnostic(mut self, severity: &str, message: impl Into<String>) -> Self {
        self.diagnostics.push(UsageDiagnostic {
            severity: severity.to_string(),
            message: message.into(),
        });
        self
    }
}

/// API 服务商档案 `discovery_json.showInStatusBar` 开关。
pub fn show_in_status_bar(discovery_json: Option<&str>) -> bool {
    DiscoveryConfig::parse(discovery_json).show_in_status_bar
}

/// 从 API 档案解析余额查询使用的有效 URL（优先 endpoints.chat / claude / gemini，其次主 api_url）。
fn provider_balance_url(api_url: &str, discovery_json: Option<&str>) -> String {
    let config = DiscoveryConfig::parse(discovery_json);
    for key in ["chat", "claude", "gemini"] {
        if let Some(url) = config.endpoint_url(key) {
            return url;
        }
    }
    api_url.trim().to_string()
}

/// 从 API 档案读取首个可用 Key（主 Key 优先，其次首个非空分组 Key）。
fn provider_balance_key(api_key: &str, discovery_json: Option<&str>) -> String {
    if !api_key.trim().is_empty() {
        return api_key.trim().to_string();
    }
    DiscoveryConfig::parse(discovery_json)
        .first_group_key()
        .unwrap_or_default()
}

// ─── 入口:从工具资产与已钉选的 API 服务商聚合读取 ──────────────────────────
/// 并发聚合读取所有工具资产用量 + 勾选了 `showInStatusBar` 的 API 服务商余额。
/// 带统一缓存（TTL + 429 冷却退避）与单飞共享；`force=true` 跳过普通 TTL，但始终尊重 429 冷却期。
/// 传入 `emitter` 时，每完成一条新鲜拉取就立即推送 `provider-usage:updated`，避免慢/超时项阻塞整条状态栏。
pub async fn read_all_with_providers(
    conn: Option<&DatabaseConnection>,
    force: bool,
    emitter: Option<&EventEmitter>,
) -> Vec<UsageState> {
    let subjects = crate::tool::asset_repository::list_tool_asset_ids();
    let agent_tasks = subjects
        .into_iter()
        .filter(|subject| is_subject_visible(subject))
        .map(|subject| async move {
            match read_declaration(&subject) {
                Ok(Some(declaration)) => Some(
                    read_cached_declaration(&subject, &declaration, force, emitter).await,
                ),
                Ok(None) => None,
                Err(reason) => Some(
                    UsageState::new(&subject, UsageStatus::Unavailable)
                        .with_diagnostic("error", reason),
                ),
            }
        });

    let mut states: Vec<UsageState> = join_all(agent_tasks).await.into_iter().flatten().collect();

    if let Some(conn) = conn {
        if let Ok(rows) = crate::db::service::model_provider_service::list_all(conn).await {
            let pinned: Vec<_> = rows
                .into_iter()
                .filter(|row| {
                    row.kind != berth_project_core::entities::model_provider::KIND_OFFICIAL
                        && show_in_status_bar(row.discovery_json.as_deref())
                })
                .collect();

            let provider_tasks = pinned.into_iter().map(|row| async move {
                let cache_key = format!("provider:{}", row.id);
                let now = now_ms();
                if let Some(cached) = cache_get(&cache_key) {
                    if cached.cooldown_until_ms.is_some_and(|until| now < until) {
                        return cached.state;
                    }
                    if !force && now - cached.fetched_at_ms < NETWORK_CACHE_TTL_MS {
                        return cached.state;
                    }
                    // 过期但有旧值：先回旧值，后台刷新，新值经事件推送（见 `read_cached_declaration`）
                    if let (false, Some(emitter)) = (force, emitter) {
                        let (conn, emitter) = (conn.clone(), emitter.clone());
                        tokio::spawn(async move {
                            refresh_provider(&conn, &row, false, Some(&emitter)).await;
                        });
                        return cached.state;
                    }
                }
                refresh_provider(conn, &row, force, emitter).await
            });

            states.extend(join_all(provider_tasks).await);
        }
    }

    states
}

/// 按声明类型走不同 TTL（纯本地快照 15s / 含网络请求 5m）并始终尊重 429/401 冷却期与单飞共享。
/// 查一个钉到状态栏的服务商余额，写缓存并推送；同一服务商并发只查一次。
async fn refresh_provider(
    conn: &DatabaseConnection,
    row: &berth_project_core::entities::model_provider::Model,
    force: bool,
    emitter: Option<&EventEmitter>,
) -> UsageState {
    let cache_key = format!("provider:{}", row.id);
    let guard = match InFlightGuard::acquire_or_follow(&cache_key) {
        InFlightSlot::Leader(guard) => guard,
        InFlightSlot::Follower(rx) => return wait_in_flight(&cache_key, rx).await,
    };
    let share = ShareKey::provider(row);
    let shared = usage_share::lookup(share.as_ref());
    if let Some(mut state) = shared.clone().filter(|state| !force && still_fresh(state)) {
        state.subject = cache_key;
        state.label = Some(row.name.clone());
        state.provider_id = Some(row.id);
        cache_adopt(&state);
        if let Some(emitter) = emitter {
            emit_event(emitter, EVENT_PROVIDER_USAGE_UPDATED, &state);
        }
        return guard.finish(state);
    }
    let api_key = super::secrets::load_api_key(conn, row)
        .await
        .unwrap_or_default();
    let discovery = super::secrets::load_discovery(conn, row)
        .await
        .ok()
        .flatten()
        .or_else(|| row.discovery_json.clone());
    let url = provider_balance_url(&row.api_url, discovery.as_deref());
    let key = provider_balance_key(&api_key, discovery.as_deref());
    let mut state = match super::balance::query(&url, &key).await {
        Ok(state) => state,
        Err(reason) => {
            UsageState::new(&cache_key, UsageStatus::Error).with_diagnostic("error", reason)
        }
    };
    state.subject = cache_key.clone();
    state.label = Some(row.name.clone());
    state.provider_id = Some(row.id);
    let cooldown = cooldown_from_state(&state);
    let merged = cache_put(&cache_key, newest(state, shared), cooldown);
    usage_share::publish(share, &merged);
    if let Some(emitter) = emitter {
        emit_event(emitter, EVENT_PROVIDER_USAGE_UPDATED, &merged);
    }
    guard.finish(merged)
}

/// 设置页手动查到的余额也共用；用的是没保存的密钥就不算这个服务商的。
pub async fn share_saved_provider(conn: &DatabaseConnection, id: i32, key: &str, state: &UsageState) {
    let Ok(Some(row)) = crate::db::service::model_provider_service::get_by_id(conn, id).await else {
        return;
    };
    let saved = super::secrets::load_api_key(conn, &row).await.unwrap_or_default();
    let discovery = super::secrets::load_discovery(conn, &row).await.ok().flatten();
    if provider_balance_key(&saved, discovery.as_deref()) == key.trim() {
        usage_share::publish(ShareKey::provider(&row), state);
    }
}

async fn read_cached_declaration(
    subject: &str,
    declaration: &UsageDeclaration,
    force: bool,
    emitter: Option<&EventEmitter>,
) -> UsageState {
    let has_network = !declaration.request.url.is_empty();
    let ttl = if has_network {
        NETWORK_CACHE_TTL_MS
    } else {
        LOCAL_CACHE_TTL_MS
    };
    let now = now_ms();
    let account = declared_account(subject, declaration);
    // 换过账号的不能再用上一个账号的数据。
    let same_account =
        |cached: &CachedQuota| account.is_none() || cached.state.account.is_none() || cached.state.account == account;
    if let Some(cached) = cache_get(subject).filter(same_account) {
        if cached.cooldown_until_ms.is_some_and(|until| now < until) {
            return cached.state;
        }
        if !force && now - cached.fetched_at_ms < ttl {
            return cached.state;
        }
        // 过期但有旧值：先回旧值，后台刷新，新值经 `provider-usage:updated` 推送。
        // 状态栏 5 分钟轮询一次、TTL 也是 5 分钟，原来几乎每次都同步等网络（实测 3–8 秒，一直占着本机连接）。
        // 没有推送通道（无 emitter）或强制刷新时照旧同步等。
        if let (false, Some(emitter)) = (force, emitter) {
            let (subject, declaration, emitter) =
                (subject.to_owned(), declaration.clone(), emitter.clone());
            tokio::spawn(async move {
                refresh_declaration(&subject, &declaration, false, Some(&emitter)).await;
            });
            return cached.state;
        }
    }
    refresh_declaration(subject, declaration, force, emitter).await
}

/// 按声明拉一次用量，写缓存并推送；同一主体并发只拉一次。
async fn refresh_declaration(
    subject: &str,
    declaration: &UsageDeclaration,
    force: bool,
    emitter: Option<&EventEmitter>,
) -> UsageState {
    let guard = match InFlightGuard::acquire_or_follow(subject) {
        InFlightSlot::Leader(guard) => guard,
        InFlightSlot::Follower(rx) => return wait_in_flight(subject, rx).await,
    };
    let shared = usage_share::lookup(
        ShareKey::login(subject, declared_account(subject, declaration).as_deref()).as_ref(),
    );
    // 要联网才能查的，其他设备刚查过就直接用。
    if let Some(mut state) =
        shared.filter(|state| !force && !declaration.request.url.is_empty() && still_fresh(state))
    {
        state.subject = subject.to_owned();
        state.account = declared_account(subject, declaration);
        cache_adopt(&state);
        if let Some(emitter) = emitter {
            emit_event(emitter, EVENT_PROVIDER_USAGE_UPDATED, &state);
        }
        return guard.finish(state);
    }
    let (state, cooldown) = match execute_with_cooldown(subject, declaration, None).await {
        Ok(result) => result,
        Err(reason) => (
            UsageState::new(subject, UsageStatus::Error).with_diagnostic("error", reason),
            None,
        ),
    };
    let merged = put_login(subject, state, cooldown);
    if let Some(emitter) = emitter {
        emit_event(emitter, EVENT_PROVIDER_USAGE_UPDATED, &merged);
    }
    guard.finish(merged)
}

/// 登录账号查完的收尾：与组网里共用的取较新的，写缓存，再上报。
fn put_login(subject: &str, state: UsageState, cooldown: Option<i64>) -> UsageState {
    let share = ShareKey::login(subject, state.account.as_deref());
    let shared = usage_share::lookup(share.as_ref());
    let merged = cache_put(subject, newest(state, shared), cooldown);
    usage_share::publish(share, &merged);
    merged
}

/// 账号标识：不可还原的摘要，只用来认出是不是同一个账号。
fn account_id(subject: &str, raw: &str) -> String {
    let digest = Sha256::digest(format!("{subject}\0{raw}").as_bytes());
    digest[..16].iter().map(|byte| format!("{byte:02x}")).collect()
}

fn declared_account(subject: &str, declaration: &UsageDeclaration) -> Option<String> {
    let (raw, _) = read_account(declaration.account.as_ref()?)?;
    Some(account_id(subject, &raw))
}

/// 本机这个 Agent 现在登录的账号；没登录、没声明都是空。
pub(super) fn current_account(subject: &str) -> Option<String> {
    if !is_valid_manifest_id(subject) {
        return None;
    }
    declared_account(subject, &read_declaration(subject).ok()??)
}

/// 本机记录（CLI 写的快照、日志）属于哪个账号。记录里带了账号就以它为准，不是现在登录的那个就不能用；
/// 没带的，只有晚于登录文件最后一次改动才能确定是现在这个账号的。
fn attribute_local(state: UsageState, account: Option<&(String, i64)>) -> UsageState {
    let Some((current, signed_in_at)) = account else {
        return UsageState { account: None, ..state };
    };
    match state.account.as_ref() {
        Some(own) if own != current => UsageState {
            account: Some(current.clone()),
            ..UsageState::new(&state.subject, UsageStatus::Missing)
                .with_diagnostic("info", "usage snapshot belongs to another account")
        },
        Some(_) => state,
        None => {
            let known = !has_data(&state) || state.updated_at.is_some_and(|at| at >= *signed_in_at);
            UsageState { account: known.then(|| current.clone()), ..state }
        }
    }
}

fn cooldown_from_state(state: &UsageState) -> Option<i64> {
    if state.status != UsageStatus::Error {
        return None;
    }
    if state
        .diagnostics
        .iter()
        .any(|d| d.message.contains("HTTP 401") || d.message.contains("HTTP 403"))
    {
        return Some(now_ms() + AUTH_FAILED_COOLDOWN_MS);
    }
    if state
        .diagnostics
        .iter()
        .any(|d| d.message.contains("HTTP 429") || d.message.contains("rate limited"))
    {
        return Some(now_ms() + NETWORK_CACHE_TTL_MS);
    }
    None
}

/// 会话所用账号或服务商（按名字）的额度，走状态栏那份缓存；服务商没查过就没有。
pub async fn read_for_session(agent: &str, provider: Option<&str>, emitter: &EventEmitter) -> Option<UsageState> {
    if let Some(name) = provider {
        return cache_snapshot()
            .into_values()
            .find(|state| state.provider_id.is_some() && state.label.as_deref() == Some(name));
    }
    let subject = resolve_agent_subject(agent);
    let declaration = is_valid_manifest_id(&subject).then(|| read_declaration(&subject).ok().flatten()).flatten()?;
    Some(read_cached_declaration(&subject, &declaration, false, Some(emitter)).await)
}

pub async fn read_for_agent(agent: &str) -> Result<UsageState, String> {
    let subject = resolve_agent_subject(agent);
    if !is_valid_manifest_id(&subject) {
        return Err("agent id is invalid".to_string());
    }
    let Some(declaration) = read_declaration(&subject)? else {
        return Ok(
            UsageState::new(&subject, UsageStatus::Unavailable)
                .with_diagnostic("info", "account usage query is not declared"),
        );
    };
    let now = now_ms();
    if let Some(cached) = cache_get(&subject) {
        if cached.cooldown_until_ms.is_some_and(|until| now < until) {
            return Ok(cached.state);
        }
    }
    let guard = match InFlightGuard::acquire_or_follow(&subject) {
        InFlightSlot::Leader(guard) => guard,
        InFlightSlot::Follower(rx) => return Ok(wait_in_flight(&subject, rx).await),
    };
    let (state, cooldown) = execute_with_cooldown(&subject, &declaration, None).await?;
    Ok(guard.finish(put_login(&subject, state, cooldown)))
}

fn read_declaration(subject: &str) -> Result<Option<UsageDeclaration>, String> {
    let asset = crate::tool::asset_repository::load_tool_asset(subject)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "tool asset is missing".to_string())?;
    let Some(extension) = asset.agent_extension() else {
        return Ok(None);
    };
    parse_declaration(subject, extension)
}

fn parse_declaration(subject: &str, extension: &Value) -> Result<Option<UsageDeclaration>, String> {
    let Some(usage) = extension.get("usage") else {
        return Ok(None);
    };
    let mut declaration: UsageDeclaration =
        serde_json::from_value(usage.clone()).map_err(|error| error.to_string())?;
    let local = usize::from(declaration.path.is_some()) + usize::from(declaration.command.is_some());
    let has_request = !declaration.request.url.is_empty();
    if local > 1 {
        return Err("usage must declare at most one of path / command".to_string());
    }
    if local == 0 && !has_request {
        return Err("usage must declare path, command or request".to_string());
    }
    if has_request && declaration.credential.kind == "tool-ref" {
        let id = declaration
            .credential
            .path
            .as_deref()
            .filter(|id| is_valid_manifest_id(id))
            .ok_or_else(|| "credential reference is invalid".to_string())?;
        declaration.credential = declared_credential(subject, id)?;
    }
    if let Some(account) = extension.get("usageAccount") {
        declaration.account =
            Some(serde_json::from_value(account.clone()).map_err(|error| error.to_string())?);
    }
    Ok(Some(declaration))
}

// ─── 执行器:本地新鲜快照优先 → 否则单次声明式请求 → 窗口映射 ─────────────
/// 执行单份声明:凭据就绪 → 发请求 → 映射响应到 `UsageState`。
pub async fn execute(
    subject: &str,
    declaration: &UsageDeclaration,
    provider_key: Option<&str>,
) -> Result<UsageState, String> {
    let (state, _) = execute_with_cooldown(subject, declaration, provider_key).await?;
    Ok(state)
}

/// 执行单份声明并返回可选的冷却截止时间戳（精确透传 429 `Retry-After` 与 401/403 冷却）。
async fn execute_with_cooldown(
    subject: &str,
    declaration: &UsageDeclaration,
    provider_key: Option<&str>,
) -> Result<(UsageState, Option<i64>), String> {
    let has_request = !declaration.request.url.is_empty();
    let account = declaration
        .account
        .as_ref()
        .and_then(read_account)
        .map(|(raw, signed_in_at)| (account_id(subject, &raw), signed_in_at));

    // 若声明了本地快照/命令：先读本地；若同时声明了 request，只有本地新鲜（< 5 分钟）才直接命中，
    // 否则继续走单次 request（既在用 CLI 时零网络请求，又在不用 CLI 时能拿到最新额度）。
    let local_state = if let Some(template) = declaration.path.as_deref() {
        Some(read_snapshot(subject, declaration, template))
    } else if let Some(command) = declaration.command.as_deref() {
        Some(read_command(subject, declaration, command).await)
    } else {
        None
    };

    let mut stale_local: Option<UsageState> = None;
    if let Some(local) = local_state.map(|state| attribute_local(state, account.as_ref())) {
        if !has_request {
            return Ok((local, None));
        }
        let is_fresh = local.status == UsageStatus::Ready
            && !local.windows.is_empty()
            && local
                .updated_at
                .is_some_and(|ts| now_ms().saturating_sub(ts) < NETWORK_CACHE_TTL_MS);
        if is_fresh {
            return Ok((local, None));
        }
        if local.status == UsageStatus::Ready && !local.windows.is_empty() {
            stale_local = Some(local);
        }
    }

    // 全部失败都归成状态(不 reject):前端按 UsageStatus 渲染,与 401/403 同一路径。
    let (mut state, cooldown) = match prepare_declared_query(
        &declaration.credential,
        provider_key,
        &declaration.request,
    ) {
        Ok(prepared) => match fetch_prepared_json(prepared).await {
            Ok(json) => (map_usage_response(subject, declaration, json), None),
            Err(error) => {
                let cooldown = cooldown_for_query_error(&error);
                (usage_state_for_error(subject, error), cooldown)
            }
        },
        Err(error) => {
            let cooldown = cooldown_for_query_error(&error);
            (usage_state_for_error(subject, error), cooldown)
        }
    };
    state.account = account.map(|(id, _)| id);
    // 冷启动兜底：网络查询失败时，若本地历史快照里仍有未过期的窗口则保留展示；
    // 若快照窗口全部已过期（被归零为 0%），则保留 error 诊断提示实时查询失败，避免误导用户以为额度真是 0%。
    if state.status == UsageStatus::Error {
        if let Some(mut fallback) = stale_local {
            let now = now_ms();
            let all_expired = !fallback.windows.is_empty()
                && fallback
                    .windows
                    .iter()
                    .all(|w| w.resets_at.is_some_and(|at| at <= now));
            fallback.diagnostics = if all_expired {
                state.diagnostics
            } else {
                state
                    .diagnostics
                    .into_iter()
                    .map(|mut d| {
                        d.severity = "info".to_string();
                        d
                    })
                    .collect()
            };
            state = fallback;
        }
    }
    Ok((state, cooldown))
}

fn cooldown_for_query_error(error: &DeclaredQueryError) -> Option<i64> {
    match error {
        DeclaredQueryError::RateLimited {
            retry_after_secs, ..
        } => Some(now_ms() + (*retry_after_secs as i64) * 1000),
        DeclaredQueryError::AuthFailed(_) => Some(now_ms() + AUTH_FAILED_COOLDOWN_MS),
        _ => None,
    }
}

/// 本机快照上限:statusline 输入只有几 KB。
const MAX_SNAPSHOT_BYTES: u64 = 256 * 1024;

/// 读本机快照:文件还没写出 = Missing,其余读不到 = Unavailable;
/// `updated_at` 取文件修改时间,不把旧快照冒充成刚查到的。
fn read_snapshot(subject: &str, declaration: &UsageDeclaration, template: &str) -> UsageState {
    let unavailable = |message: String| {
        UsageState::new(subject, UsageStatus::Unavailable).with_diagnostic("error", message)
    };
    let path = match resolve_home_path(template) {
        Ok(Some(path)) => path,
        Ok(None) => return unavailable("home directory is unavailable".to_string()),
        Err(error) => return unavailable(error),
    };
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_SNAPSHOT_BYTES => metadata,
        Ok(_) => return unavailable("usage snapshot is not a readable file".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return UsageState::new(subject, UsageStatus::Missing)
                .with_diagnostic("info", "usage snapshot has not been written yet");
        }
        Err(error) => return unavailable(error.to_string()),
    };
    let json = match std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    {
        Some(json) => json,
        None => return unavailable("usage snapshot is not valid JSON".to_string()),
    };
    let mut state = map_usage_response(subject, declaration, json);
    state.updated_at = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as i64);
    state
}

/// 跑声明的本地命令取用量;失败归成 Unavailable,不 reject。
async fn read_command(subject: &str, declaration: &UsageDeclaration, command: &[String]) -> UsageState {
    match crate::model_provider::login::run_package_command(subject, command).await {
        Ok(json) => {
            let updated_at = json.get("updatedAt").and_then(Value::as_i64);
            let mut state = map_usage_response(subject, declaration, json);
            if updated_at.is_some() {
                state.updated_at = updated_at;
            }
            state
        }
        Err(error) => UsageState::new(subject, UsageStatus::Unavailable).with_diagnostic("error", error),
    }
}

/// 声明式失败分类 → 用量状态(wire 语义在 `UsageStatus`)。
fn usage_state_for_error(subject: &str, error: DeclaredQueryError) -> UsageState {
    match error {
        DeclaredQueryError::Missing(message) => {
            UsageState::new(subject, UsageStatus::Missing).with_diagnostic("info", message)
        }
        DeclaredQueryError::Unavailable(message) => {
            UsageState::new(subject, UsageStatus::Unavailable).with_diagnostic("error", message)
        }
        DeclaredQueryError::AuthFailed(message)
        | DeclaredQueryError::RateLimited { message, .. }
        | DeclaredQueryError::Failed(message) => {
            UsageState::new(subject, UsageStatus::Error).with_diagnostic("error", message)
        }
    }
}

fn map_usage_response(subject: &str, declaration: &UsageDeclaration, json: Value) -> UsageState {
    let windows = declaration
        .windows
        .iter()
        .filter_map(|spec| map_window(spec, &json))
        .collect::<Vec<_>>();
    let plan_type = first_string(&json, &declaration.plan_type_pointers);
    // 本机记录可以自带账号（`account`）；联网查到的随后以登录凭据为准。
    let account = json.get("account").and_then(Value::as_str).map(|raw| account_id(subject, raw));
    UsageState {
        subject: subject.to_string(),
        label: None,
        provider_id: None,
        status: UsageStatus::Ready,
        plan_type,
        windows,
        updated_at: Some(now_ms()),
        diagnostics: Vec::new(),
        account,
    }
}

fn map_window(spec: &UsageWindowSpec, json: &Value) -> Option<UsageWindow> {
    let scale = if spec.value_scale.is_finite() && spec.value_scale > 0.0 {
        spec.value_scale
    } else {
        1.0
    };
    let used = first_value(json, &spec.used_pointers)
        .and_then(as_finite_f64)
        .map(|value| value * scale);
    let used_percent = first_value(json, &spec.used_percent_pointers)
        .and_then(as_percent)
        .or_else(|| {
            let used = first_value(json, &spec.used_pointers)?;
            let limit = first_value(json, &spec.limit_pointers)?;
            ratio_percent(used, limit, spec.value_scale)
        });
    let remaining = first_value(json, &spec.remaining_pointers)
        .and_then(as_finite_f64)
        .map(|value| value * scale);
    let resets_at = first_value(json, &spec.resets_at_pointers).and_then(as_timestamp_ms);
    // 百分比、余量、绝对值、重置时间四者全无才弃掉(声明指针笔误/响应变形走这里)。
    // 只给绝对值(limit 缺失或 0)或只给重置时间都是合法上游形态,保留后分别显示
    // "已用 N" / "N 后重置"。
    if used_percent.is_none() && remaining.is_none() && used.is_none() && resets_at.is_none() {
        return None;
    }
    let mut window = UsageWindow {
        id: spec.id.clone(),
        label: spec.label.clone(),
        used_percent,
        used,
        remaining,
        unit: spec.unit.clone(),
        window_minutes: spec.window_minutes,
        resets_at,
    };
    zero_after_reset(&mut window);
    Some(window)
}

/// 重置时间已过：数据还是上个窗口的数（CLI 下次响应才会刷新），本窗口按 0 计。
/// 余量（中转站余额）不随窗口清零，保持原值。
pub(super) fn zero_after_reset(window: &mut UsageWindow) {
    if window.resets_at.is_some_and(|at| at <= now_ms()) {
        window.used_percent = window.used_percent.map(|_| 0);
        window.used = window.used.map(|_| 0.0);
    }
}

fn as_finite_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        Value::String(text) => text.parse::<f64>().ok().filter(|value| value.is_finite()),
        _ => None,
    }
}

fn as_percent(value: &Value) -> Option<i32> {
    Some(as_finite_f64(value)?.round().clamp(0.0, 100.0) as i32)
}

fn ratio_percent(used: &Value, limit: &Value, scale: f64) -> Option<i32> {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let used = as_finite_f64(used)? * scale;
    let limit = as_finite_f64(limit)? * scale;
    if limit <= 0.0 {
        return None;
    }
    Some(((used / limit) * 100.0).round().clamp(0.0, 100.0) as i32)
}

fn as_timestamp_ms(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number_to_timestamp_ms(number.as_f64()?),
        Value::String(text) => {
            if let Ok(number) = text.parse::<f64>() {
                return number_to_timestamp_ms(number);
            }
            DateTime::parse_from_rfc3339(text)
                .ok()
                .map(|value| value.with_timezone(&Utc).timestamp_millis())
                .filter(|ms| *ms > 0)
        }
        _ => None,
    }
}

fn number_to_timestamp_ms(value: f64) -> Option<i64> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    Some(if value > 10_000_000_000.0 {
        value as i64
    } else {
        (value * 1000.0) as i64
    })
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::io::Write;

    use std::fs;
    use std::path::PathBuf;

    use crate::model_provider::declared::{
        apply_query_values, read_credential_material, resolve_home_path,
        server_error_hint, validate_https_url, AuthHeaderSpec, QueryValue,
    };

    /// 失败响应提示：有界、去控制字符；非 JSON 或没有 error 字段时留空。
    #[test]
    fn server_error_hint_is_bounded_and_reads_nested_error() {
        let hint = server_error_hint(
            br#"{"error":{"message":"Invalid or expired credentials (auth_kind=bearer)"}}"#,
        );
        assert_eq!(hint, ": Invalid or expired credentials (auth_kind=bearer)");
        assert_eq!(server_error_hint(b"<html>404</html>"), "");
        assert_eq!(server_error_hint(br#"{"detail":"no error key"}"#), "");
        let long = format!("{{\"error\":\"{}\"}}", "x".repeat(400));
        assert!(server_error_hint(long.as_bytes()).chars().count() <= 202);
    }

    /// 声明查询参数：字面量原样追加；文件形式必须 rooted at `${home}`。
    #[test]
    fn declared_query_values_append_and_reject_loose_paths() {
        let mut literal = BTreeMap::new();
        literal.insert(
            "client_version".to_string(),
            QueryValue::Literal("0.155.1".to_string()),
        );
        let url = apply_query_values("https://example.invalid/models", &literal).unwrap();
        assert_eq!(url, "https://example.invalid/models?client_version=0.155.1");

        let mut loose = BTreeMap::new();
        loose.insert(
            "client_version".to_string(),
            QueryValue::FromFile {
                file: "/tmp/not-home.json".to_string(),
                pointer: "/client_version".to_string(),
            },
        );
        let error = apply_query_values("https://example.invalid/models", &loose).unwrap_err();
        assert!(error.contains("${home}"), "unexpected error: {error}");
    }

    #[test]
    fn usage_resolves_named_credential_without_agent_branches() {
        let lock = crate::tool::path::TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        let home = tempfile::tempdir().unwrap();
        let package = home.path().join("tools/example");
        fs::create_dir_all(&package).unwrap();
        std::env::set_var("BERTH_HOME", home.path());
        let mut usage = sample_declaration("billing");
        usage.credential.kind = "tool-ref".into();
        fs::write(
            package.join("tool.json"),
            serde_json::json!({
                "protocol": "berth.tool/1",
                "id": "example",
                "identity": {"name": "Example", "roles": ["agent"]},
                "extensions": {"org.berth.agent": {
                    "projectType": "example",
                    "credentials": {
                        "login": {"kind": "json-file", "path": "${home}/.example/login.json", "tokenPointer": "/access"},
                        "billing": {"kind": "json-file", "path": "${home}/.example/billing.json", "tokenPointer": "/key"}
                    },
                    "usage": usage
                }}
            })
            .to_string(),
        )
        .unwrap();
        let resolved = read_declaration("example").unwrap().unwrap();
        assert_eq!(
            resolved.credential.path.as_deref(),
            Some("${home}/.example/billing.json")
        );
        assert_eq!(resolved.credential.token_pointer.as_deref(), Some("/key"));
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }
    }

    /// 最小请求声明:无 query/头/body,便于逐字段断言。
    fn declared_request(method: &str, url: &str) -> DeclaredJsonRequest {
        DeclaredJsonRequest {
            method: method.into(),
            url: url.into(),
            query: BTreeMap::new(),
            headers: BTreeMap::new(),
            body: None,
        }
    }

    /// provider-key 凭据声明(站点余额形态)。
    fn provider_declaration(
        auth_header: Option<AuthHeaderSpec>,
        request: DeclaredJsonRequest,
    ) -> UsageDeclaration {
        UsageDeclaration {
            label: None,
            credential: UsageCredentialSpec {
                kind: "provider-key".into(),
                path: None,
                token_pointer: None,
                header_pointers: BTreeMap::new(),
                from_object_values: false,
                prefer_key_prefix: None,
                auth_header,
            },
            request,
            path: None,
            command: None,
            plan_type_pointers: Vec::new(),
            windows: Vec::new(),
            account: None,
        }
    }

    /// json-file 凭据声明(agent 官方形态)。
    fn file_declaration(path: String, request: DeclaredJsonRequest) -> UsageDeclaration {
        UsageDeclaration {
            label: None,
            credential: UsageCredentialSpec {
                kind: "json-file".into(),
                path: Some(path),
                token_pointer: Some("/accessToken".into()),
                header_pointers: BTreeMap::new(),
                from_object_values: false,
                prefer_key_prefix: None,
                auth_header: None,
            },
            request,
            path: None,
            command: None,
            plan_type_pointers: Vec::new(),
            windows: Vec::new(),
            account: None,
        }
    }

    fn sample_declaration(path: &str) -> UsageDeclaration {
        UsageDeclaration {
            label: Some("Plan usage".into()),
            path: None,
            command: None,
            credential: UsageCredentialSpec {
                kind: "json-file".into(),
                path: Some(path.into()),
                token_pointer: Some("/accessToken".into()),
                header_pointers: BTreeMap::from([("X-Account".into(), "/accountId".into())]),
                from_object_values: false,
                prefer_key_prefix: None,
                auth_header: None,
            },
            request: DeclaredJsonRequest {
                method: "GET".into(),
                url: "https://example.invalid/usage".into(),
                query: BTreeMap::new(),
                headers: BTreeMap::from([("Accept".into(), "application/json".into())]),
                body: None,
            },
            plan_type_pointers: vec!["/planType".into()],
            account: None,
            windows: vec![
                UsageWindowSpec {
                    id: "session".into(),
                    label: "5h".into(),
                    used_percent_pointers: vec!["/session/used".into()],
                    used_pointers: Vec::new(),
                    limit_pointers: Vec::new(),
                    remaining_pointers: Vec::new(),
                    value_scale: 1.0,
                    resets_at_pointers: vec!["/session/reset".into()],
                    window_minutes: Some(300),
                    unit: None,
                },
                UsageWindowSpec {
                    id: "monthly".into(),
                    label: "30d".into(),
                    used_percent_pointers: Vec::new(),
                    used_pointers: vec!["/used/val".into(), "/config/used/val".into()],
                    limit_pointers: vec!["/limit/val".into(), "/config/limit/val".into()],
                    remaining_pointers: Vec::new(),
                    value_scale: 1.0,
                    resets_at_pointers: vec!["/end".into()],
                    window_minutes: Some(43_200),
                    unit: None,
                },
            ],
        }
    }

    #[test]
    fn maps_percent_ratio_and_timestamp_windows() {
        let declaration = sample_declaration("${home}/auth.json");
        let json = serde_json::json!({
            "planType": "plus",
            "session": { "used": 12.4, "reset": 4_000_000_000_i64},
            "config": { "used": { "val": "30" }, "limit": { "val": "100" } },
            "end": "2096-01-02T03:04:05Z"
        });
        let state = map_usage_response("demo", &declaration, json);
        assert_eq!(state.status, UsageStatus::Ready);
        assert_eq!(state.plan_type.as_deref(), Some("plus"));
        assert_eq!(state.windows[0].used_percent, Some(12));
        assert_eq!(state.windows[0].resets_at, Some(4_000_000_000_000));
        assert_eq!(state.windows[1].used_percent, Some(30));
        assert!(state.windows[1].resets_at.is_some());
    }

    #[test]
    fn maps_remaining_with_value_scale() {
        let spec = UsageWindowSpec {
            id: "balance".into(),
            label: "Balance".into(),
            used_percent_pointers: Vec::new(),
            used_pointers: Vec::new(),
            limit_pointers: Vec::new(),
            remaining_pointers: vec!["/availableBalance".into()],
            value_scale: 0.0001,
            resets_at_pointers: Vec::new(),
            window_minutes: None,
            unit: Some("USD".into()),
        };
        let json = serde_json::json!({ "availableBalance": 12345.0 });
        let window = map_window(&spec, &json).unwrap();
        assert_eq!(window.used_percent, None);
        assert!((window.remaining.unwrap() - 1.2345).abs() < 1e-9);
        assert_eq!(window.unit.as_deref(), Some("USD"));
    }

    /// 重置时间已过的快照：用量按 0 计（不再显示上个窗口的旧数），余量不动。
    #[test]
    fn zeroes_usage_once_reset_has_passed() {
        let spec = UsageWindowSpec {
            id: "session".into(),
            label: "5h".into(),
            used_percent_pointers: vec!["/pct".into()],
            used_pointers: vec!["/used".into()],
            limit_pointers: Vec::new(),
            remaining_pointers: vec!["/left".into()],
            value_scale: 1.0,
            resets_at_pointers: vec!["/reset".into()],
            window_minutes: Some(300),
            unit: None,
        };
        let past = serde_json::json!({ "pct": 90, "used": 9, "left": 1, "reset": 1_700_000_000 });
        let window = map_window(&spec, &past).unwrap();
        assert_eq!(window.used_percent, Some(0));
        assert_eq!(window.used, Some(0.0));
        assert_eq!(window.remaining, Some(1.0));
        assert_eq!(window.resets_at, Some(1_700_000_000_000));

        let future = serde_json::json!({ "pct": 90, "reset": 4_000_000_000_i64});
        assert_eq!(map_window(&spec, &future).unwrap().used_percent, Some(90));
    }

    #[test]
    fn skips_windows_without_usable_numbers() {
        let declaration = sample_declaration("${home}/auth.json");
        let state = map_usage_response("demo", &declaration, serde_json::json!({}));
        assert!(state.windows.is_empty());
        assert_eq!(state.status, UsageStatus::Ready);
    }

    /// 只有绝对值 used、没有可用分母(limit 缺失或 0)的窗口也要保留:
    /// 上游只给绝对值时,界面显示"已用 N"而不是把窗口丢掉。
    /// 上游只给重置时间（没有百分比/绝对值/余量）时也要保留窗口:
    /// 界面至少能告诉用户"什么时候重置"。
    #[test]
    fn maps_reset_only_window_when_upstream_gives_no_numbers() {
        let mut declaration = sample_declaration("${home}/auth.json");
        declaration.windows = vec![UsageWindowSpec {
            id: "weekly".into(),
            label: "7d".into(),
            used_percent_pointers: vec!["/config/creditUsagePercent".into()],
            used_pointers: Vec::new(),
            limit_pointers: Vec::new(),
            remaining_pointers: Vec::new(),
            value_scale: 1.0,
            resets_at_pointers: vec!["/config/currentPeriod/end".into()],
            window_minutes: Some(10_080),
            unit: None,
        }];
        // 只有周期结束时间:creditUsagePercent 缺失(grok 当前上游行为)。
        let json = serde_json::json!({
            "config": {"currentPeriod": {"type": "USAGE_PERIOD_TYPE_WEEKLY", "end": 1_790_000_000}}
        });
        let state = map_usage_response("grok", &declaration, json);
        assert_eq!(state.windows.len(), 1);
        assert_eq!(state.windows[0].used_percent, None);
        assert_eq!(state.windows[0].used, None);
        assert!(state.windows[0].resets_at.is_some());
        assert_eq!(state.windows[0].window_minutes, Some(10_080));
    }

    #[test]
    fn maps_used_only_window_without_percentage() {
        let mut declaration = sample_declaration("${home}/auth.json");
        declaration.windows = vec![UsageWindowSpec {
            id: "used".into(),
            label: "Used".into(),
            used_percent_pointers: Vec::new(),
            used_pointers: vec!["/config/used/val".into()],
            limit_pointers: vec!["/config/monthlyLimit/val".into()],
            remaining_pointers: Vec::new(),
            value_scale: 1.0,
            resets_at_pointers: vec!["/config/billingPeriodEnd".into()],
            window_minutes: Some(43_200),
            unit: Some("credits".into()),
        }];
        let json = serde_json::json!({
            "config": {
                "used": {"val": 2},
                "monthlyLimit": {"val": 0},
                "billingPeriodEnd": 4_000_000_000_i64
            }
        });
        let state = map_usage_response("grok", &declaration, json);
        assert_eq!(state.windows.len(), 1);
        assert_eq!(state.windows[0].used, Some(2.0));
        assert_eq!(
            state.windows[0].used_percent, None,
            "limit 为 0 时不算百分比"
        );
        assert_eq!(state.windows[0].unit.as_deref(), Some("credits"));
        assert!(state.windows[0].resets_at.is_some());
    }

    #[test]
    fn rejects_non_https_urls() {
        assert!(validate_https_url("http://example.com/usage").is_err());
        assert!(validate_https_url("https://user:pass@example.com/usage").is_err());
        assert!(validate_https_url("https://example.com/usage").is_ok());
    }

    #[test]
    fn credential_read_does_not_echo_token() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(br#"{"accessToken":"secret-token","accountId":"acc-1"}"#)
            .unwrap();
        let declaration = sample_declaration("${home}/auth.json");
        let material = read_credential_material(&declaration.credential, file.path())
            .unwrap()
            .unwrap();
        assert_eq!(material.token, "secret-token");
        assert_eq!(material.extra_headers["X-Account"], "acc-1");
        let state = UsageState::new("demo", UsageStatus::Ready);
        let encoded = serde_json::to_string(&state).unwrap();
        assert!(!encoded.contains("secret-token"));
    }

    #[test]
    fn object_value_scan_reads_nested_issuer_entries() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(
            br#"{
              "https://other.example/iss": {"key":"other-tok","user_id":"u-other"},
              "https://auth.x.ai::abc": {"key":"xai-tok","user_id":"u-1"}
            }"#,
        )
        .unwrap();
        let mut declaration = sample_declaration("${home}/auth.json");
        declaration.credential.token_pointer = Some("/key".into());
        declaration.credential.header_pointers =
            BTreeMap::from([("x-userid".into(), "/user_id".into())]);
        declaration.credential.from_object_values = true;
        declaration.credential.prefer_key_prefix = Some("https://auth.x.ai".into());
        let material = read_credential_material(&declaration.credential, file.path())
            .unwrap()
            .unwrap();
        assert_eq!(material.token, "xai-tok");
        assert_eq!(material.extra_headers["x-userid"], "u-1");
    }

    #[test]
    fn missing_credential_file_is_not_an_error() {
        let declaration = sample_declaration("${home}/auth.json");
        let missing = PathBuf::from("/tmp/berth-missing-account-usage.json");
        assert!(read_credential_material(&declaration.credential, &missing)
            .unwrap()
            .is_none());
    }

    #[test]
    fn prepare_query_injects_bearer_and_declaration_headers() {
        // 声明路径必须 ${home} 根;凭据文件落在 home 下的一次性目录,
        // 内容是无害假 token,失败残留也无妨,不做事后清理。
        let home = dirs::home_dir().unwrap();
        let unique = format!(".berth-usage-test-{}", now_ms());
        let directory = home.join(&unique);
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join("auth.json"),
            br#"{"accessToken":"tok-1","accountId":"acc-9"}"#,
        )
        .unwrap();
        let mut request = declared_request("GET", "https://example.com/usage");
        request.headers = BTreeMap::from([
            ("Accept".into(), "application/json".into()),
            // 声明头不得覆盖 Authorization。
            ("authorization".into(), "Bearer declared".into()),
        ]);
        let declaration = file_declaration(format!("${{home}}/{unique}/auth.json"), request);
        let prepared =
            prepare_declared_query(&declaration.credential, None, &declaration.request)
                .expect("credential file exists");
        assert_eq!(prepared.method, "GET");
        assert_eq!(prepared.headers.get("Authorization").unwrap(), "Bearer tok-1");
        assert_eq!(prepared.headers.get("Accept").unwrap(), "application/json");
        let _ = std::fs::remove_dir_all(&directory);
    }

    /// 本机快照:不出网、不要凭据;没写出 = Missing,写出后按指针映射窗口。
    #[test]
    fn snapshot_usage_reads_local_file_without_request() {
        let home = dirs::home_dir().unwrap();
        let unique = format!(".berth-usage-snapshot-test-{}", now_ms());
        let extension = serde_json::json!({ "usage": {
            "path": format!("${{home}}/{unique}/usage.json"),
            "windows": [{
                "id": "five_hour", "label": "5h",
                "usedPercentPointers": ["/rate_limits/five_hour/used_percentage"],
                "resetsAtPointers": ["/rate_limits/five_hour/resets_at"]
            }]
        }});
        let declaration = parse_declaration("claude", &extension)
            .expect("path-only usage is valid")
            .expect("declared");

        let missing = read_snapshot("claude", &declaration, declaration.path.as_deref().unwrap());
        assert_eq!(missing.status, UsageStatus::Missing);

        let directory = home.join(&unique);
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join("usage.json"),
            br#"{"rate_limits":{"five_hour":{"used_percentage":23.5,"resets_at":4000000000}}}"#,
        )
        .unwrap();
        let ready = read_snapshot("claude", &declaration, declaration.path.as_deref().unwrap());
        assert_eq!(ready.status, UsageStatus::Ready);
        assert_eq!(ready.windows[0].used_percent, Some(24));
        assert_eq!(ready.windows[0].resets_at, Some(4_000_000_000_000));
        assert!(ready.updated_at.is_some());
        let _ = std::fs::remove_dir_all(&directory);

        // path 与 request 可并存（本地新鲜快照优先，否则回退请求）；path 与 command 必须二选一。
        let path_and_request = serde_json::json!({ "usage": {
            "path": "${home}/x.json",
            "request": { "method": "GET", "url": "https://example.com/usage" }
        }});
        assert!(parse_declaration("claude", &path_and_request).is_ok());
        let both_local = serde_json::json!({ "usage": {
            "path": "${home}/x.json",
            "command": ["echo", "{}"]
        }});
        assert!(parse_declaration("claude", &both_local).is_err());
        let neither = serde_json::json!({ "usage": { "windows": [] } });
        assert!(parse_declaration("claude", &neither).is_err());
    }

    /// 缺文件与空文件都是「未登录」类别,由调用方映射成 Missing 状态。
    #[test]
    fn prepare_query_reports_missing_credentials() {
        let absent = file_declaration(
            "${home}/.berth-usage-absent/auth.json".into(),
            declared_request("GET", "https://example.com/usage"),
        );
        let error = prepare_declared_query(&absent.credential, None, &absent.request)
            .expect_err("missing credentials must not fetch");
        assert!(matches!(error, DeclaredQueryError::Missing(_)), "{error:?}");
        assert!(!error.to_string().contains("accessToken"));

        let home = dirs::home_dir().unwrap();
        let unique = format!(".berth-usage-empty-test-{}", now_ms());
        let directory = home.join(&unique);
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("auth.json"), b"").unwrap();
        let empty = file_declaration(
            format!("${{home}}/{unique}/auth.json"),
            declared_request("GET", "https://example.com/usage"),
        );
        let error = prepare_declared_query(&empty.credential, None, &empty.request)
            .expect_err("empty credentials must not fetch");
        assert!(matches!(error, DeclaredQueryError::Missing(_)), "{error:?}");
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn provider_key_uses_supplied_key_without_file() {
        let declaration =
            provider_declaration(None, declared_request("GET", "https://example.com/usage"));
        let prepared = prepare_declared_query(
            &declaration.credential,
            Some("sk-live"),
            &declaration.request,
        )
        .expect("supplied key");
        assert_eq!(
            prepared.headers.get("Authorization").unwrap(),
            "Bearer sk-live"
        );
        let error = prepare_declared_query(
            &declaration.credential,
            Some("  "),
            &declaration.request,
        )
        .expect_err("blank key must not fetch");
        assert!(matches!(error, DeclaredQueryError::Missing(_)), "{error:?}");
    }

    /// auth 头三形态:默认 Bearer、裸值(智谱)、自定义头名 + POST body 透传。
    #[test]
    fn auth_header_shapes_and_post_body() {
        // 裸值:智谱形态,Authorization 头直接是 key。
        let zhipu = provider_declaration(
            Some(AuthHeaderSpec {
                name: "Authorization".into(),
                prefix: Some(String::new()),
            }),
            declared_request("GET", "https://example.com/usage"),
        );
        let prepared =
            prepare_declared_query(&zhipu.credential, Some("sk-zp"), &zhipu.request)
                .expect("prepared");
        assert_eq!(prepared.headers.get("Authorization").unwrap(), "sk-zp");

        // 自定义头名 + POST body。
        let mut post = declared_request("POST", "https://example.com/usage");
        post.body = Some(serde_json::json!({"range": "week"}));
        let custom = provider_declaration(
            Some(AuthHeaderSpec {
                name: "X-Api-Key".into(),
                prefix: None,
            }),
            post,
        );
        let prepared =
            prepare_declared_query(&custom.credential, Some("sk-x"), &custom.request)
                .expect("prepared");
        assert_eq!(prepared.headers.get("X-Api-Key").unwrap(), "sk-x");
        assert!(!prepared.headers.contains_key("Authorization"));
        assert_eq!(prepared.body, Some(serde_json::json!({"range": "week"})));

        // 缺省 = Authorization: Bearer(现有声明零改动兼容)。
        let default = provider_declaration(
            None,
            declared_request("GET", "https://example.com/usage"),
        );
        let prepared =
            prepare_declared_query(&default.credential, Some("sk-d"), &default.request)
                .expect("prepared");
        assert_eq!(
            prepared.headers.get("Authorization").unwrap(),
            "Bearer sk-d"
        );
    }

    #[test]
    fn home_template_expansion_and_boundaries() {
        let home = dirs::home_dir().unwrap();
        let resolved = resolve_home_path("${home}/.codex/auth.json")
            .unwrap()
            .unwrap();
        assert_eq!(resolved, home.join(".codex/auth.json"));
        assert!(resolve_home_path("/absolute/auth.json").is_err());
        assert!(resolve_home_path("${home}/../etc/passwd").is_err());
        assert!(resolve_home_path("${other}/auth.json").is_err());
        assert!(resolve_home_path("${home/auth.json").is_err());
    }

    #[test]
    fn usage_declaration_rejects_bad_blocks() {
        assert!(parse_declaration("example", &serde_json::json!({})).unwrap().is_none());
        assert!(parse_declaration("example", &serde_json::json!({"usage": "bad"})).is_err());
        assert!(parse_declaration(
            "example",
            &serde_json::json!({"usage": {"unknownField": 1}})
        )
        .is_err());
    }

    /// 过期但有旧值时立即回旧值，后台刷新完经事件推送（不再同步等网络）。
    #[tokio::test]
    async fn stale_cache_returns_immediately_and_refreshes_in_background() {
        let key = format!("test-swr-{}", now_ms());
        let mut old = UsageState::new(&key, UsageStatus::Ready);
        old.plan_type = Some("old".into());
        quota_cache().lock().unwrap().insert(
            key.clone(),
            CachedQuota {
                state: old,
                fetched_at_ms: now_ms() - 60 * 60 * 1000,
                cooldown_until_ms: None,
            },
        );
        let events = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = events.clone();
        let emitter = EventEmitter::host(move |name, _| sink.lock().unwrap().push(name.into()));
        let declaration: UsageDeclaration =
            serde_json::from_value(serde_json::json!({ "path": "${home}/.berth-test-missing.json" }))
                .unwrap();

        let state = read_cached_declaration(&key, &declaration, false, Some(&emitter)).await;
        assert_eq!(state.plan_type.as_deref(), Some("old"));
        for _ in 0..200 {
            if !events.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(*events.lock().unwrap(), [EVENT_PROVIDER_USAGE_UPDATED]);
    }

    /// 回归测试：并发等待同一 subject 的单飞拉取时，后到调用应收到首飞的真实结果而非假的 Missing。
    #[tokio::test]
    async fn in_flight_follower_receives_leader_result_instead_of_missing() {
        let key = format!("test-singleflight-{}", now_ms());
        let leader = match InFlightGuard::acquire_or_follow(&key) {
            InFlightSlot::Leader(guard) => guard,
            InFlightSlot::Follower(_) => panic!("first caller must be leader"),
        };
        let follower_rx = match InFlightGuard::acquire_or_follow(&key) {
            InFlightSlot::Follower(rx) => rx,
            InFlightSlot::Leader(_) => panic!("second caller must be follower"),
        };
        let key_clone = key.clone();
        let wait_task = tokio::spawn(async move { wait_in_flight(&key_clone, follower_rx).await });

        let mut ready = UsageState::new(&key, UsageStatus::Ready);
        ready.plan_type = Some("plus".into());
        leader.finish(ready.clone());

        let received = wait_task.await.unwrap();
        assert_eq!(received.status, UsageStatus::Ready);
        assert_eq!(received.plan_type.as_deref(), Some("plus"));
    }

    /// 本机记录只有确定属于现在登录的账号才拿来共用；换过账号后不再当成当前账号的。
    #[test]
    fn local_records_are_only_attributed_to_the_account_they_belong_to() {
        let state = |account: Option<&str>, at| UsageState {
            windows: vec![window(40, None)],
            updated_at: Some(at),
            account: account.map(Into::into),
            ..UsageState::new("a", UsageStatus::Ready)
        };
        let current = ("me".to_owned(), 100);
        let account = |state| attribute_local(state, Some(&current)).account;
        assert_eq!(account(state(None, 150)).as_deref(), Some("me"));
        assert_eq!(account(state(None, 50)), None);
        assert_eq!(account(state(Some("me"), 50)).as_deref(), Some("me"));
        let other = attribute_local(state(Some("other"), 150), Some(&current));
        assert!(other.status == UsageStatus::Missing && other.windows.is_empty());
        assert_eq!(attribute_local(state(Some("me"), 150), None).account, None);
    }

    #[tokio::test]
    async fn a_session_on_an_api_gets_that_apis_balance_only() {
        let state = UsageState {
            label: Some("session-api".into()),
            provider_id: Some(987_654),
            windows: vec![window(77, None)],
            updated_at: Some(now_ms()),
            ..UsageState::new("provider:987654", UsageStatus::Ready)
        };
        cache_adopt(&state);
        let read = |name| async move { read_for_session("claude", Some(name), &EventEmitter::Noop).await };
        assert_eq!(read("session-api").await, Some(state));
        assert_eq!(read("another-api").await, None);
    }

    #[test]
    fn the_newer_of_local_and_shared_usage_wins() {
        let state = |percent, at| UsageState {
            windows: vec![window(percent, None)],
            updated_at: Some(at),
            ..UsageState::new("a", UsageStatus::Ready)
        };
        let percent = |state: &UsageState| state.windows[0].used_percent.unwrap();
        assert_eq!(percent(&newest(state(10, 2), Some(state(20, 1)))), 10);
        assert_eq!(percent(&newest(state(10, 1), Some(state(20, 2)))), 20);
        // 本机没查成：用共用的，错误照样留着。
        let failed = UsageState::new("a", UsageStatus::Error).with_diagnostic("error", "HTTP 401");
        let shown = newest(failed, Some(state(20, 2)));
        assert!(percent(&shown) == 20 && shown.status == UsageStatus::Ready && shown.diagnostics.len() == 1);
    }

    pub(crate) fn window(percent: i32, resets_at: Option<i64>) -> UsageWindow {
        UsageWindow {
            id: "session".into(),
            label: "5h".into(),
            used_percent: Some(percent),
            used: None,
            remaining: None,
            unit: None,
            window_minutes: Some(300),
            resets_at,
        }
    }
}
