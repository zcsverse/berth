use std::collections::{HashMap, HashSet};

use crate::app_error::AppCommandError;
use crate::db::service::{
    agent_setting_service, conversation_service, import_service,
    project_agent_session_index_service,
};
use berth_project_core::service::folder_service;
use crate::event_bridge::{
    emit_event, ConversationChange, EventEmitter, CONVERSATION_CHANGED_EVENT,
};
use crate::models::*;
use crate::sessions::build_agent_parser;
use crate::sessions::{
    list_project_agent_sessions_core, path_eq_for_matching, AgentParser, ParseError,
};
use sha2::{Digest, Sha256};

pub async fn list_all_conversations_core(
    conn: &sea_orm::DatabaseConnection,
    folder_ids: Option<Vec<i32>>,
    agent_type: Option<AgentType>,
    search: Option<String>,
    sort_by: Option<String>,
    include_children: bool,
) -> Result<Vec<DbConversationSummary>, AppCommandError> {
    conversation_service::list_all(
        conn,
        folder_ids,
        agent_type,
        search,
        sort_by,
        include_children,
    )
    .await
    .map_err(AppCommandError::from)
}

pub async fn list_all_conversations(
    core: &crate::Core,
    folder_ids: Option<Vec<i32>>,
    agent_type: Option<AgentType>,
    search: Option<String>,
    sort_by: Option<String>,
    include_children: Option<bool>,
) -> Result<Vec<DbConversationSummary>, AppCommandError> {
    let db = &core.db;
    list_all_conversations_core(
        &db.conn,
        folder_ids,
        agent_type,
        search,
        sort_by,
        include_children.unwrap_or(false),
    )
    .await
}

struct ParserSlot {
    agent: AgentType,
    make: fn(AgentType) -> Box<dyn AgentParser>,
}

fn declared_parser_slots() -> Vec<ParserSlot> {
    crate::sessions::declared_session_agent_types()
        .into_iter()
        .map(|agent| ParserSlot {
            agent,
            make: build_agent_parser,
        })
        .collect()
}

fn collect_parser_conversations(
    slots: &[ParserSlot],
    agent_type: Option<AgentType>,
    enabled: Option<&HashSet<AgentType>>,
    exists: impl Fn(AgentType) -> bool,
) -> Vec<ConversationSummary> {
    let mut conversations = Vec::new();
    let mut seen_keys = HashSet::new();

    for slot in slots {
        if agent_type.is_some_and(|filter| filter != slot.agent) {
            continue;
        }
        if enabled.is_some_and(|set| !set.contains(&slot.agent)) {
            continue;
        }
        if !exists(slot.agent) {
            continue;
        }

        let parser = (slot.make)(slot.agent);
        match parser.list_conversations() {
            Ok(items) => {
                for conversation in items {
                    let key = format!("{:?}-{}", conversation.agent_type, conversation.id);
                    if seen_keys.insert(key) {
                        conversations.push(conversation);
                    }
                }
            }
            Err(error) => {
                tracing::error!("Error listing {} conversations: {}", slot.agent, error);
            }
        }
    }

    conversations
}

/// Synchronous scan behind `list_folders`.
///
/// `enabled`: when `Some(set)`, only agents in `set` are scanned. Agents with
/// `enabled = false` in the agent_setting table are excluded from the result.
/// When `None`, all agents are scanned (backward-compatible default — callers
/// that do not have a DB handle can still use this function).
fn list_conversations_sync(
    agent_type: Option<AgentType>,
    enabled: Option<&HashSet<AgentType>>,
    search: Option<String>,
    sort_by: Option<String>,
    folder_path: Option<String>,
) -> Vec<ConversationSummary> {
    // Parser declaration order remains the merge order for deduplication, so
    // the existing "first seen wins" contract is stable.
    let slots = declared_parser_slots();
    let mut all_conversations = collect_parser_conversations(
        &slots,
        agent_type,
        enabled,
        crate::sessions::agent_session_exists,
    );

    // Apply search filter
    if let Some(ref query) = search {
        let query_lower = query.to_lowercase();
        all_conversations.retain(|s| {
            s.title
                .as_ref()
                .map(|t| t.to_lowercase().contains(&query_lower))
                .unwrap_or(false)
                || s.folder_name
                    .as_ref()
                    .map(|p| p.to_lowercase().contains(&query_lower))
                    .unwrap_or(false)
                || s.folder_path
                    .as_ref()
                    .map(|p| p.to_lowercase().contains(&query_lower))
                    .unwrap_or(false)
                || s.git_branch
                    .as_ref()
                    .map(|b| b.to_lowercase().contains(&query_lower))
                    .unwrap_or(false)
                || s.model
                    .as_ref()
                    .map(|m| m.to_lowercase().contains(&query_lower))
                    .unwrap_or(false)
        });
    }

    // Apply folder path filter
    if let Some(ref fp) = folder_path {
        all_conversations.retain(|s| {
            s.folder_path
                .as_deref()
                .map(|p| path_eq_for_matching(p, fp.as_str()))
                .unwrap_or(false)
        });
    }

    // Apply sorting
    match sort_by.as_deref() {
        Some("oldest") => all_conversations.sort_by_key(|a| a.started_at),
        Some("messages") => {
            all_conversations.sort_by_key(|b| std::cmp::Reverse(b.message_count));
        }
        _ => all_conversations.sort_by_key(|b| std::cmp::Reverse(b.started_at)), // default: newest first
    }

    all_conversations
}

pub async fn list_project_agent_sessions(
    core: &crate::Core,
    request: ProjectAgentSessionPageRequest,
) -> Result<ProjectAgentSessionPage, AppCommandError> {
    let db = &core.db;
    // 会话只在显式列表/刷新请求中读取；不注册常驻 watcher。
    list_project_agent_sessions_core(&db.conn, request).await
}

/// 首页「Token 用量」：本项目近 `days` 天会话的用量，按天 × Agent × 模型。
pub async fn project_token_usage(
    core: &crate::Core,
    folder_id: i32,
    days: u32,
) -> Result<Vec<crate::sessions::TokenUsageRow>, AppCommandError> {
    let db = &core.db;
    let folder = folder_service::get_folder_by_id(&db.conn, folder_id)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found("Folder not found"))?;
    let days = days.clamp(1, 90);
    crate::rt::spawn_blocking(move || {
        crate::sessions::project_token_usage(std::path::Path::new(&folder.path), days)
    })
    .await
    .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))?
    .map_err(AppCommandError::task_execution_failed)
}

pub async fn list_folders_core(
    conn: &sea_orm::DatabaseConnection,
) -> Result<Vec<FolderInfo>, AppCommandError> {
    let enabled = agent_setting_service::enabled_conversation_agent_types(conn).await?;
    crate::rt::spawn_blocking(move || {
        let all_conversations = list_conversations_sync(None, Some(&enabled), None, None, None);
        compute_folders(&all_conversations)
    })
    .await
    .map_err(|e| {
        AppCommandError::task_execution_failed("Failed to list folders").with_detail(e.to_string())
    })
}

pub async fn list_folders(
    core: &crate::Core,
) -> Result<Vec<FolderInfo>, AppCommandError> {
    let db = &core.db;
    list_folders_core(&db.conn).await
}

fn compute_folders(all_conversations: &[ConversationSummary]) -> Vec<FolderInfo> {
    let mut folder_map: HashMap<String, FolderInfo> = HashMap::new();

    for conversation in all_conversations {
        let path = conversation
            .folder_path
            .clone()
            .unwrap_or_else(|| "unknown".to_string());
        let name = conversation
            .folder_name
            .clone()
            .unwrap_or_else(|| "unknown".to_string());

        let entry = folder_map
            .entry(path.clone())
            .or_insert_with(|| FolderInfo {
                path: path.clone(),
                name,
                agent_types: Vec::new(),
                conversation_count: 0,
            });

        entry.conversation_count += 1;
        if !entry.agent_types.contains(&conversation.agent_type) {
            entry.agent_types.push(conversation.agent_type);
        }
    }

    let mut folders: Vec<FolderInfo> = folder_map.into_values().collect();
    folders.sort_by_key(|b| std::cmp::Reverse(b.conversation_count));
    folders
}

pub async fn resolve_project_agent_session_core(
    conn: &sea_orm::DatabaseConnection,
    emitter: &EventEmitter,
    folder_id: i32,
    agent_type: AgentType,
    external_id: String,
) -> Result<ResolveProjectAgentSessionResult, AppCommandError> {
    let _guard = IMPORT_GUARD.lock().await;
    let folder = folder_service::get_folder_by_id(conn, folder_id)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found("Folder not found"))?;
    let enabled = agent_setting_service::enabled_conversation_agent_types(conn).await?;
    if !enabled.contains(&agent_type) {
        return Err(AppCommandError::invalid_input(
            "Selected Agent is disabled for conversation browsing",
        ));
    }

    let identity_rows = conversation_service::project_agent_session_identity_rows(
        conn,
        agent_type,
        std::slice::from_ref(&external_id),
    )
    .await
    .map_err(AppCommandError::from)?;
    let live_conversation = identity_rows
        .iter()
        .find(|row| !row.deleted)
        .map(|row| row.summary.clone());
    if live_conversation
        .as_ref()
        .is_some_and(|conversation| conversation.folder_id != folder_id)
    {
        return Err(AppCommandError::invalid_input(
            "Agent session is already bound to a different project",
        ));
    }
    if live_conversation.is_none() && identity_rows.iter().any(|row| row.deleted) {
        return Ok(ResolveProjectAgentSessionResult {
            conversation: None,
            source_available: true,
            deleted: true,
        });
    }

    hydrate_declarative_locator(conn, agent_type, &external_id).await;

    let target_external_id = external_id.clone();
    let summary = crate::rt::spawn_blocking(move || {
        build_agent_parser(agent_type).get_conversation_summary(&target_external_id)
    })
    .await
    .map_err(|error| {
        AppCommandError::task_execution_failed("Failed to resolve Agent session")
            .with_detail(error.to_string())
    })?;
    let summary = match summary {
        Ok(summary) => summary,
        Err(ParseError::ConversationNotFound(_)) if live_conversation.is_some() => {
            return Ok(ResolveProjectAgentSessionResult {
                conversation: live_conversation,
                source_available: false,
                deleted: false,
            });
        }
        Err(error) => return Err(parse_error_to_app_error(error)),
    };
    // 会话记录的目录可能是指向项目的符号链接（如 worktree 的别名路径）：字符串不等时再比真实路径。
    let same_dir = |path: &str| {
        path_eq_for_matching(path, &folder.path)
            || matches!(
                (std::fs::canonicalize(path), std::fs::canonicalize(&folder.path)),
                (Ok(left), Ok(right)) if left == right
            )
    };
    if summary.parent_id.is_some() || !summary.folder_path.as_deref().is_some_and(same_dir) {
        return Err(AppCommandError::invalid_input(
            "Agent session does not belong to the selected project",
        ));
    }
    if let Some(conversation) = live_conversation {
        return Ok(ResolveProjectAgentSessionResult {
            conversation: Some(conversation),
            source_available: true,
            deleted: false,
        });
    }
    import_service::import_one(conn, folder_id, &agent_type, &summary)
        .await
        .map_err(AppCommandError::from)?;
    let identity_rows = conversation_service::project_agent_session_identity_rows(
        conn,
        agent_type,
        std::slice::from_ref(&external_id),
    )
    .await
    .map_err(AppCommandError::from)?;
    let conversation = identity_rows
        .into_iter()
        .find(|row| !row.deleted && row.summary.folder_id == folder_id)
        .map(|row| row.summary)
        .ok_or_else(|| {
            AppCommandError::task_execution_failed("Agent session import produced no live row")
        })?;
    emit_conversation_upsert(emitter, conn, conversation.id).await;
    Ok(ResolveProjectAgentSessionResult {
        conversation: Some(conversation),
        source_available: true,
        deleted: false,
    })
}

pub async fn resolve_project_agent_session(
    core: &crate::Core,
    folder_id: i32,
    agent_type: AgentType,
    external_id: String,
) -> Result<ResolveProjectAgentSessionResult, AppCommandError> {
    let db = &core.db;
    resolve_project_agent_session_core(
        &db.conn,
        &core.emitter.clone(),
        folder_id,
        agent_type,
        external_id,
    )
    .await
}

/// Serializes session imports: `(external_id, agent_type)` has no DB unique
/// index (and adding one now could fail on historical duplicates), so two
/// overlapping resolves could double-insert the same session.
static IMPORT_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Core logic for loading a folder conversation from the declared session
/// source. Shared by both the Tauri command and the web handler.
///
/// Returns the detail plus the title parsed from the session file this call
/// just read (`None` when no file matched). The live wrapper uses that title to
/// backfill the DB row's title when the user hasn't locked it — reusing this
/// already-happening per-turn parse rather than reading the file again.
pub async fn get_folder_conversation_core(
    conn: &sea_orm::DatabaseConnection,
    conversation_id: i32,
) -> Result<(DbConversationDetail, Option<String>), AppCommandError> {
    let summary = conversation_service::get_by_id(conn, conversation_id)
        .await
        .map_err(AppCommandError::from)?;

    // 先取变化标记再解析：解析期间的新写入会让下一次比对不同，而不是被漏掉。
    let mut source_revision = None;
    let (turns, parsed_title) = if let Some(ref ext_id) = summary.external_id {
        let at = summary.agent_type;
        let eid = ext_id.clone();
        hydrate_declarative_locator(conn, at, &eid).await;
        source_revision = crate::sessions::declarative::source_revision(at, &eid);
        crate::rt::spawn_blocking(move || -> Result<_, AppCommandError> {
            let parser: Box<dyn AgentParser> = build_agent_parser(at);
            // 会话读取基线（11-16-session-detail-pipeline S0）：只在 debug 级别计时、量峰值
            let measure = tracing::enabled!(tracing::Level::DEBUG);
            let rss_before_kb = if measure {
                crate::platform::memory::reset_peak();
                crate::platform::memory::rss_and_peak_kb().map_or(0, |(rss, _)| rss)
            } else {
                0
            };
            let started = std::time::Instant::now();
            let parsed = parser.get_conversation(&eid);
            if measure {
                let (rss_kb, peak_kb) =
                    crate::platform::memory::rss_and_peak_kb().unwrap_or_default();
                tracing::debug!(
                    "[conversations] parse {at:?} {eid}: {} ms, turns={}, rss {rss_before_kb} -> {rss_kb} KB, peak={peak_kb} KB",
                    started.elapsed().as_millis(),
                    parsed.as_ref().map(|d| d.turns.len()).unwrap_or(0),
                );
            }
            match parsed {
                Ok(d) => Ok((d.turns, d.summary.title)),
                Err(crate::sessions::ParseError::ConversationNotFound(_)) => Ok((vec![], None)),
                Err(e) => Err(parse_error_to_app_error(e)),
            }
        })
        .await
        .map_err(|e| {
            AppCommandError::task_execution_failed(
                "Failed to read conversation turns from session file",
            )
            .with_detail(e.to_string())
        })??
    } else {
        (vec![], None)
    };

    // 首次读取时定位缓存由本次解析填充
    if source_revision.is_none() {
        source_revision = summary
            .external_id
            .as_deref()
            .and_then(|id| crate::sessions::declarative::source_revision(summary.agent_type, id));
    }

    let mut summary = summary;
    summary.message_count = turns.len() as u32;

    let source_epoch = Some(turns_prefix_hash(&turns));
    let detail = DbConversationDetail {
        summary,
        turns,
        source_revision,
        source_epoch,
        full: None,
        after_turn_index: None,
    };
    // 会话读取基线（S0）：另序列化一次量响应大小与耗时，只在 debug 级别做
    if tracing::enabled!(tracing::Level::DEBUG) {
        let started = std::time::Instant::now();
        let bytes = serde_json::to_vec(&detail).map(|v| v.len()).unwrap_or(0);
        tracing::debug!(
            "[conversations] serialize {conversation_id}: {} ms, {bytes} bytes",
            started.elapsed().as_millis(),
        );
    }
    Ok((detail, parsed_title))
}

/// 会话源文件的变化标记；与详情里的 `source_revision` 不同即说明有新内容。
/// 只查库与 stat，不解析会话文件，供群组日志低成本轮询。
pub async fn get_conversation_source_revision_core(
    conn: &sea_orm::DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<String>, AppCommandError> {
    let summary = conversation_service::get_by_id(conn, conversation_id)
        .await
        .map_err(AppCommandError::from)?;
    let Some(external_id) = summary.external_id else {
        return Ok(None);
    };
    let agent_type = summary.agent_type;
    if crate::sessions::declarative::cached_source_locator(agent_type, &external_id).is_none() {
        hydrate_declarative_locator(conn, agent_type, &external_id).await;
    }
    Ok(crate::sessions::declarative::source_revision(
        agent_type,
        &external_id,
    ))
}

pub async fn get_conversation_source_revision(
    core: &crate::Core,
    conversation_id: i32,
) -> Result<Option<String>, AppCommandError> {
    let db = &core.db;
    get_conversation_source_revision_core(&db.conn, conversation_id).await
}

async fn hydrate_declarative_locator(
    conn: &sea_orm::DatabaseConnection,
    agent_type: AgentType,
    external_id: &str,
) {
    if !crate::sessions::declarative::DeclarativeSessionParser::declared(agent_type) {
        return;
    }
    let Some(agent_key) = serde_json::to_value(agent_type)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
    else {
        return;
    };
    let Ok(Some(locator)) = project_agent_session_index_service::declarative_source_locator(
        conn,
        &agent_key,
        external_id,
    )
    .await
    else {
        return;
    };
    crate::sessions::declarative::remember_source_locator(
        agent_type,
        external_id,
        std::path::Path::new(&locator),
    );
}

/// `get_folder_conversation_core`，并把刚解析出的会话标题补到列表。
pub async fn get_folder_conversation_with_live_core(
    conn: &sea_orm::DatabaseConnection,
    emitter: &EventEmitter,
    conversation_id: i32,
) -> Result<DbConversationDetail, AppCommandError> {
    let (mut detail, parsed_title) = get_folder_conversation_core(conn, conversation_id).await?;
    adopt_parsed_title(conn, emitter, &mut detail.summary, parsed_title.as_deref()).await;
    Ok(detail)
}

/// Per-turn auto-title backfill. The parse that just ran already produced the
/// session-file title; adopt it (and broadcast a sidebar upsert) whenever the
/// user hasn't renamed this conversation by hand. `refresh_auto_title`
/// re-checks the lock and equality, so once the title converges this becomes a
/// cheap no-op on every later turn. The pre-check here just avoids the extra DB
/// round-trip in the common case.
async fn adopt_parsed_title(
    conn: &sea_orm::DatabaseConnection,
    emitter: &EventEmitter,
    summary: &mut DbConversationSummary,
    parsed_title: Option<&str>,
) {
    let conversation_id = summary.id;
    if summary.title_locked {
        return;
    }
    let Some(parsed) = parsed_title.map(str::trim) else {
        return;
    };
    if parsed.is_empty() || summary.title.as_deref() == Some(parsed) {
        return;
    }
    match conversation_service::refresh_auto_title(conn, conversation_id, parsed.to_string())
        .await
    {
        Ok(true) => {
            summary.title = Some(parsed.to_string());
            emit_conversation_upsert(emitter, conn, conversation_id).await;
        }
        Ok(false) => {}
        Err(e) => tracing::error!(
            "[conversations] auto-title refresh failed for {conversation_id}: {e}"
        ),
    }
}

/// 计算会话前 N 轮内容的确定性指纹（SHA-256 前 16 字节十六进制）。
/// 任何前序轮次内容变化、删除或重写都会改变指纹，确保增量同步不产生脏数据。
pub(crate) fn turns_prefix_hash(turns: &[MessageTurn]) -> String {
    let mut hasher = Sha256::new();
    hasher.update((turns.len() as u64).to_le_bytes());
    for turn in turns {
        let bytes = serde_json::to_vec(turn).unwrap_or_default();
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// 根据客户端携带的 `(after_turn_index, source_epoch)` 将全量 `detail` 裁切为增量响应。
/// - 未传 `after_turn_index`：保持老客户端全量行为（`full` / `after_turn_index` 均省略）。
/// - 前 `after_turn_index` 轮指纹与 `source_epoch` 一致：仅保留新增后缀轮次并置 `full = Some(false)`。
/// - 源文件截断、重写或前序轮次变动：保留全量并置 `full = Some(true)` 通知客户端整份替换。
pub(crate) fn apply_conversation_detail_delta(
    detail: &mut DbConversationDetail,
    after_turn_index: Option<usize>,
    source_epoch: Option<&str>,
) {
    let full_epoch = detail
        .source_epoch
        .clone()
        .unwrap_or_else(|| turns_prefix_hash(&detail.turns));
    detail.source_epoch = Some(full_epoch);

    let Some(after) = after_turn_index else {
        detail.full = None;
        detail.after_turn_index = None;
        return;
    };

    let matched = source_epoch.is_some_and(|expected| {
        after <= detail.turns.len() && turns_prefix_hash(&detail.turns[..after]) == expected
    });

    if matched {
        detail.turns = detail.turns.split_off(after);
        detail.full = Some(false);
        detail.after_turn_index = Some(after);
    } else {
        detail.full = Some(true);
        detail.after_turn_index = None;
    }
}

pub async fn get_folder_conversation(
    core: &crate::Core,
    conversation_id: i32,
    after_turn_index: Option<usize>,
    source_epoch: Option<String>,
) -> Result<DbConversationDetail, AppCommandError> {
    let db = &core.db;
    let emitter = core.emitter.clone();
    let result = get_folder_conversation_with_live_core(&db.conn, &emitter, conversation_id)
        .await
        .map(|mut detail| {
            apply_conversation_detail_delta(
                &mut detail,
                after_turn_index,
                source_epoch.as_deref(),
            );
            detail
        });
    // 大会话解析和序列化的峰值用完后 glibc 不还给系统；等响应发出后归还空闲页
    // （实测每次 6–37 MB，耗时 1–10 ms）。
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(1));
        crate::platform::memory::trim();
    });
    result
}

/// Emit a `conversation://changed` Upsert for `conversation_id` so every
/// client's sidebar inserts-or-replaces the row in real time. Re-fetches the
/// fresh summary via `get_by_id`, which filters out soft-deleted rows — so an
/// upsert racing a delete is silently dropped (no row resurrection).
/// Best-effort: the DB write already succeeded; on fetch failure clients
/// reconcile on the next refresh / WS reconnect.
///
pub async fn emit_conversation_upsert(
    emitter: &EventEmitter,
    conn: &sea_orm::DatabaseConnection,
    conversation_id: i32,
) {
    match conversation_service::get_by_id(conn, conversation_id).await {
        Ok(summary) => {
            // Broadcast EVERY conversation, root or delegation child. The
            // sidebar's root list still drops children (the frontend keeps
            // `parent_id != null` out of its root array via `applyConversationUpsert`);
            // a separate subscriber routes child upserts into the expanded
            // sub-session subtree by `parent_id`. The summary carries `parent_id`
            // (serialized for children only) and a fresh `child_count`, so a
            // newly-spawned child can appear live and bump its parent's chevron.
            emit_event(
                emitter,
                CONVERSATION_CHANGED_EVENT,
                ConversationChange::Upsert {
                    summary: Box::new(summary),
                },
            )
        }
        Err(e) => tracing::warn!(
            "[conversations] upsert emit skipped (get_by_id {conversation_id} failed): {e}"
        ),
    }
}

/// Result of [`create_chat_conversation_core`]: the new conversation id plus the
/// hidden chat folder backing it, so the frontend can drop the folder straight
/// into `allFolders` (resolving cwd / active-folder) without a refetch.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChatConversationResult {
    pub conversation_id: i32,
    pub folder_id: i32,
    pub folder: FolderDetail,
}

/// Result of [`create_chat_dir`]: the freshly created scratch directory path.
/// Handed to the frontend so a chat draft can point its ACP connection at a real
/// cwd *before* any conversation row exists.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChatDirResult {
    pub path: String,
}

/// Create a fresh dated scratch directory for a chat-mode conversation and
/// return its absolute path. Mirrors Codex's date-grouped session dirs:
/// `<data_dir>/chat-sessions/<YYYY-MM-DD>/<uuid>/`.
///
/// This is a pure filesystem operation — it writes NO database rows — so it can
/// run eagerly the moment the user picks "no-folder mode" (giving the ACP
/// connection a cwd to spawn in) without breaching the lazy-conversation
/// invariant. The row-creating [`create_chat_conversation_core`] later reuses
/// this directory via its `existing_dir` parameter, so the connection's cwd
/// never moves across the first send.
pub fn create_chat_dir_core(data_dir: &std::path::Path) -> Result<String, AppCommandError> {
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let unique = uuid::Uuid::new_v4().simple().to_string();
    let dir = data_dir.join("chat-sessions").join(date).join(unique);
    std::fs::create_dir_all(&dir).map_err(AppCommandError::io)?;
    Ok(dir.to_string_lossy().to_string())
}

/// How long a scratch dir must have sat untouched before the GC may reclaim it.
/// Spares a directory that an in-flight chat draft in another window just minted
/// (it has no conversation row yet, so it would otherwise look orphaned).
const CHAT_SCRATCH_STALE: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Layout-invariant key for a chat scratch dir: its trailing `(<date>, <uuid>)`
/// path components. The GC matches live dirs by this tail rather than the full
/// path string, so a different *spelling* of the same data_dir (e.g. a symlinked
/// vs canonical `BERTH_DATA_DIR` naming the same storage) still matches — a live
/// dir must never be misclassified as an orphan and deleted. `<uuid>` is a v4
/// UUID (globally unique), so the tail is collision-free in practice. Returns
/// `None` if the path lacks a leaf or parent component.
fn chat_dir_key(path: &std::path::Path) -> Option<(String, String)> {
    let uuid = path.file_name()?.to_string_lossy().to_string();
    let date = path.parent()?.file_name()?.to_string_lossy().to_string();
    Some((date, uuid))
}

/// Reclaim orphaned chat scratch directories under
/// `<data_dir>/chat-sessions/<date>/<uuid>/`. A chat draft eagerly mints a
/// scratch dir (see [`create_chat_dir_core`]) the moment "no-folder mode" is
/// picked, *before* any DB row exists; quitting before the first send — or
/// deleting a chat conversation, which intentionally leaves the dir on disk —
/// orphans it forever. This startup sweep removes the leak.
///
/// A `<uuid>` dir is reclaimed iff it is NOT bound to a live chat folder AND it
/// is older than [`CHAT_SCRATCH_STALE`]. "Live" excludes both pre-send drafts
/// (no row) and post-delete dirs (soft-deleted row), so both are reclaimed while
/// bound chats are spared. Returns the number of `<uuid>` dirs removed. Never
/// fatal: every filesystem error is logged and skipped.
pub async fn gc_orphan_chat_dirs_core(
    conn: &sea_orm::DatabaseConnection,
    data_dir: &std::path::Path,
) -> Result<usize, AppCommandError> {
    gc_orphan_chat_dirs_core_with_threshold(conn, data_dir, CHAT_SCRATCH_STALE).await
}

/// [`gc_orphan_chat_dirs_core`] with the staleness threshold injected, for tests.
/// A zero `stale` forces every dir to count as stale (deterministic, independent
/// of clock/mtime resolution); the production entry point always passes
/// [`CHAT_SCRATCH_STALE`].
pub async fn gc_orphan_chat_dirs_core_with_threshold(
    conn: &sea_orm::DatabaseConnection,
    data_dir: &std::path::Path,
    stale: std::time::Duration,
) -> Result<usize, AppCommandError> {
    let root = data_dir.join("chat-sessions");
    if !root.is_dir() {
        return Ok(0);
    }

    // Dirs bound to a live chat conversation, keyed by their layout-invariant
    // `(<date>, <uuid>)` tail (see `chat_dir_key`) rather than the full path
    // string. This survives a data_dir spelled differently across runs (e.g. a
    // symlinked vs canonical `BERTH_DATA_DIR` pointing at the same storage),
    // which a full-string compare would miss — misclassifying the live dir as an
    // orphan and deleting it. We deliberately do NOT canonicalize (it fails on
    // missing paths and could itself alias two distinct dirs); keying by the tail
    // makes the worst case a missed deletion (a leak), never data loss.
    let live: HashSet<(String, String)> = folder_service::list_live_chat_folder_paths(conn)
        .await
        .map_err(AppCommandError::from)?
        .iter()
        .filter_map(|p| chat_dir_key(std::path::Path::new(p)))
        .collect();

    let now = std::time::SystemTime::now();
    let mut removed = 0usize;

    let date_dirs = match std::fs::read_dir(&root) {
        Ok(rd) => rd,
        Err(err) => {
            tracing::error!(
                "[conversations] chat-dir GC: read {} failed: {err}",
                root.display()
            );
            return Ok(0);
        }
    };

    for date_entry in date_dirs.filter_map(Result::ok) {
        let date_path = date_entry.path();
        if !date_path.is_dir() {
            continue;
        }
        let date_key = match date_path.file_name() {
            Some(name) => name.to_string_lossy().to_string(),
            None => continue,
        };
        let uuid_dirs = match std::fs::read_dir(&date_path) {
            Ok(rd) => rd,
            Err(err) => {
                tracing::error!(
                    "[conversations] chat-dir GC: read {} failed: {err}",
                    date_path.display()
                );
                continue;
            }
        };
        for uuid_entry in uuid_dirs.filter_map(Result::ok) {
            let uuid_path = uuid_entry.path();
            if !uuid_path.is_dir() {
                continue;
            }
            // Match by the layout-invariant `(<date>, <uuid>)` tail, not the full
            // path — see the `live` set above.
            let uuid_key = uuid_entry.file_name().to_string_lossy().to_string();
            if live.contains(&(date_key.clone(), uuid_key)) {
                continue;
            }
            // Old enough to reclaim? Unknown age (mtime unreadable / in the
            // future) → treat as fresh and spare it (a GC should leak before it
            // deletes something possibly in use). A zero threshold short-circuits
            // to "always stale" so tests don't race the filesystem clock.
            let stale_enough = stale.is_zero()
                || uuid_path
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|m| now.duration_since(m).ok())
                    .is_some_and(|age| age >= stale);
            if !stale_enough {
                continue;
            }
            match std::fs::remove_dir_all(&uuid_path) {
                Ok(()) => removed += 1,
                Err(err) => tracing::error!(
                    "[conversations] chat-dir GC: remove {} failed: {err}",
                    uuid_path.display()
                ),
            }
        }
        // Best-effort: drop the date bucket if it is now empty (`remove_dir` only
        // succeeds on an empty dir, so this never touches a bucket with survivors).
        let _ = std::fs::remove_dir(&date_path);
    }

    Ok(removed)
}

/// Core logic for creating a folderless "chat mode" conversation. Mirrors
/// Codex's date-grouped session dirs: each chat conversation gets its own
/// scratch directory under `<data_dir>/chat-sessions/<YYYY-MM-DD>/<uuid>/` plus a
/// dedicated hidden chat folder (`folder.kind = 'chat'`) pointing at it, so the
/// NOT-NULL `folder_id` FK stays satisfied. Called lazily on first prompt send — never before — so
/// merely selecting "no-folder mode" writes nothing to the DB. Shared by the
/// Tauri command and the web handler.
///
/// `existing_dir`: when the frontend already eagerly created a scratch dir (to
/// connect ACP before sending), pass it here so this reuses it instead of
/// minting a second one — keeping the connection's cwd put across the lazy
/// create. `None` mints a fresh dir (the send-before-dir-ready fallback).
/// `create_dir_all` is idempotent, so re-ensuring an existing dir is harmless.
pub async fn create_chat_conversation_core(
    conn: &sea_orm::DatabaseConnection,
    data_dir: &std::path::Path,
    agent_type: AgentType,
    title: Option<String>,
    existing_dir: Option<&str>,
) -> Result<CreateChatConversationResult, AppCommandError> {
    let path = match existing_dir {
        Some(dir) => {
            std::fs::create_dir_all(dir).map_err(AppCommandError::io)?;
            dir.to_string()
        }
        None => create_chat_dir_core(data_dir)?,
    };

    let folder = folder_service::add_chat_folder(conn, &path)
        .await
        .map_err(AppCommandError::from)?;

    // A fresh empty scratch dir has no git repo, so skip branch detection — this
    // also keeps the composer/top-bar branch pickers hidden in chat mode. No
    // transaction spans the folder + conversation inserts (the service calls take
    // a plain connection), so if the conversation insert fails, compensate by
    // soft-deleting the just-created hidden folder — otherwise it would linger as
    // an orphan (active, conversation-less, never reached by the delete path) and
    // pollute the active-folder scope.
    let model = match conversation_service::create_chat(conn, folder.id, agent_type, title, None)
        .await
    {
        Ok(model) => model,
        Err(create_err) => {
            if let Err(cleanup_err) = folder_service::remove_folder(conn, &folder.path).await {
                tracing::error!(
                        "[conversations] failed to clean up orphan chat folder {} after conversation create error: {cleanup_err}",
                        folder.id
                    );
            }
            return Err(AppCommandError::from(create_err));
        }
    };

    Ok(CreateChatConversationResult {
        conversation_id: model.id,
        folder_id: folder.id,
        folder,
    })
}

pub async fn create_chat_conversation(
    core: &crate::Core,
    agent_type: AgentType,
    title: Option<String>,
    existing_dir: Option<String>,
) -> Result<CreateChatConversationResult, AppCommandError> {
    let db = &core.db;
    let data_dir = core.data_dir.clone();
    let result = create_chat_conversation_core(
        &db.conn,
        &data_dir,
        agent_type,
        title,
        existing_dir.as_deref(),
    )
    .await?;
    emit_conversation_upsert(&core.emitter.clone(), &db.conn, result.conversation_id).await;
    Ok(result)
}

/// Eagerly create a chat-mode scratch directory (no DB rows) and return its
/// path, so the frontend can connect ACP at a real cwd the instant the user
/// selects "no-folder mode" — before any first prompt. The hidden folder +
/// conversation are still created lazily on first send (reusing this dir).
pub async fn create_chat_dir(
    core: &crate::Core,
) -> Result<CreateChatDirResult, AppCommandError> {
    let data_dir = core.data_dir.clone();
    let path = create_chat_dir_core(&data_dir)?;
    Ok(CreateChatDirResult { path })
}

fn parse_error_to_app_error(error: ParseError) -> AppCommandError {
    match error {
        ParseError::ConversationNotFound(id) => {
            AppCommandError::not_found("Conversation not found").with_detail(id)
        }
        ParseError::InvalidData(message) => {
            AppCommandError::invalid_input("Invalid conversation data").with_detail(message)
        }
        ParseError::Io(err) => AppCommandError::io(err),
        ParseError::Json(err) => {
            AppCommandError::invalid_input("Failed to parse conversation file")
                .with_detail(err.to_string())
        }
        ParseError::Db(err) => AppCommandError::database_error("Database operation failed")
            .with_detail(err.to_string()),
    }
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        list_all_conversations(core, folder_ids: Option<Vec<i32>>, agent_type: Option<AgentType>, search: Option<String>, sort_by: Option<String>, include_children: Option<bool>) => list_all_conversations(&core, folder_ids, agent_type, search, sort_by, include_children);
        list_project_agent_sessions(core, request: ProjectAgentSessionPageRequest) => list_project_agent_sessions(&core, request);
        project_token_usage(core, folder_id: i32, days: u32) => project_token_usage(&core, folder_id, days);
        list_folders(core) => list_folders(&core);
        resolve_project_agent_session(core, folder_id: i32, agent_type: AgentType, external_id: String) => resolve_project_agent_session(&core, folder_id, agent_type, external_id);
        get_conversation_source_revision(core, conversation_id: i32) => get_conversation_source_revision(&core, conversation_id);
        get_folder_conversation(core, conversation_id: i32, after_turn_index: Option<usize>, source_epoch: Option<String>) => get_folder_conversation(&core, conversation_id, after_turn_index, source_epoch);
        create_chat_conversation(core, agent_type: AgentType, title: Option<String>, existing_dir: Option<String>) => create_chat_conversation(&core, agent_type, title, existing_dir);
        create_chat_dir(core) => create_chat_dir(&core);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berth_project_core::entities::folder::FolderKind;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static MISSING_FACTORY_CALLS: AtomicUsize = AtomicUsize::new(0);
    static DISABLED_FACTORY_CALLS: AtomicUsize = AtomicUsize::new(0);

    struct SuccessfulTestParser {
        id: &'static str,
        agent_type: AgentType,
    }

    impl AgentParser for SuccessfulTestParser {
        fn list_conversations(&self) -> Result<Vec<ConversationSummary>, ParseError> {
            // `scan_summary` yields the (agent, summary) pair used by folder
            // fixtures; this parser contract only needs the summary.
            Ok(vec![
                scan_summary(self.id, self.agent_type, Some("/tmp/on-demand-scan"), at(1)).1,
            ])
        }

        fn get_conversation(
            &self,
            _conversation_id: &str,
        ) -> Result<ConversationDetail, ParseError> {
            Err(ParseError::InvalidData("not used by scan test".into()))
        }
    }

    struct FailingTestParser;

    impl AgentParser for FailingTestParser {
        fn list_conversations(&self) -> Result<Vec<ConversationSummary>, ParseError> {
            Err(ParseError::InvalidData("expected parser failure".into()))
        }

        fn get_conversation(
            &self,
            _conversation_id: &str,
        ) -> Result<ConversationDetail, ParseError> {
            Err(ParseError::InvalidData("not used by scan test".into()))
        }
    }

    fn missing_factory(_agent: AgentType) -> Box<dyn AgentParser> {
        MISSING_FACTORY_CALLS.fetch_add(1, Ordering::SeqCst);
        Box::new(SuccessfulTestParser {
            id: "missing",
            agent_type: AgentType::new("claude_code"),
        })
    }

    fn disabled_factory(_agent: AgentType) -> Box<dyn AgentParser> {
        DISABLED_FACTORY_CALLS.fetch_add(1, Ordering::SeqCst);
        Box::new(SuccessfulTestParser {
            id: "disabled",
            agent_type: AgentType::new("codex"),
        })
    }

    fn failing_factory(_agent: AgentType) -> Box<dyn AgentParser> {
        Box::new(FailingTestParser)
    }

    fn successful_factory(_agent: AgentType) -> Box<dyn AgentParser> {
        Box::new(SuccessfulTestParser {
            id: "survivor",
            agent_type: AgentType::new("codex"),
        })
    }

    #[test]
    fn missing_session_root_skips_parser_construction() {
        MISSING_FACTORY_CALLS.store(0, Ordering::SeqCst);
        let slots = [ParserSlot {
            agent: AgentType::new("claude_code"),
            make: missing_factory,
        }];

        let result = collect_parser_conversations(&slots, None, None, |_| false);

        assert!(result.is_empty());
        assert_eq!(MISSING_FACTORY_CALLS.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn disabled_agent_skips_parser_construction() {
        DISABLED_FACTORY_CALLS.store(0, Ordering::SeqCst);
        let slots = [ParserSlot {
            agent: AgentType::new("codex"),
            make: disabled_factory,
        }];
        let enabled = HashSet::new();

        let result = collect_parser_conversations(&slots, None, Some(&enabled), |_| true);

        assert!(result.is_empty());
        assert_eq!(DISABLED_FACTORY_CALLS.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn parser_error_does_not_hide_other_agent_results() {
        let slots = [
            ParserSlot {
                agent: AgentType::new("claude_code"),
                make: failing_factory,
            },
            ParserSlot {
                agent: AgentType::new("codex"),
                make: successful_factory,
            },
        ];

        let result = collect_parser_conversations(&slots, None, None, |_| true);

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "survivor");
    }

    // ──────────────────────────────────────────────────────────────────────
    // Delegation meta injection for historical reload. Parsers always emit
    // `ContentBlock::ToolUse { meta: None }`; without this helper, a
    // conversation reloaded from JSONL has no way to surface its
    // sub-agent children to the parent UI's read-only viewer.
    // ──────────────────────────────────────────────────────────────────────

    fn turn_started() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc)
    }

    fn at(offset_secs: i64) -> chrono::DateTime<chrono::Utc> {
        turn_started() + chrono::Duration::seconds(offset_secs)
    }

    #[tokio::test]
    async fn create_chat_conversation_core_creates_dir_folder_and_conversation() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let result = create_chat_conversation_core(
            &db.conn,
            data_dir.path(),
            AgentType::new("claude_code"),
            Some("hello chat".into()),
            None,
        )
        .await
        .expect("create chat conversation");

        // The backing folder is a hidden, top-level chat folder.
        assert_eq!(
            result.folder.kind,
            FolderKind::Chat,
            "folder must be a chat folder"
        );
        assert_eq!(result.folder.project_id, None);
        assert_eq!(result.folder_id, result.folder.id);
        assert!(
            result
                .folder
                .path
                .starts_with(&*data_dir.path().to_string_lossy()),
            "scratch path under data dir: {}",
            result.folder.path
        );
        // The dated scratch dir exists on disk.
        assert!(
            std::path::Path::new(&result.folder.path).is_dir(),
            "scratch dir created"
        );

        // The conversation points at the hidden folder, with no git branch.
        let summary = conversation_service::get_by_id(&db.conn, result.conversation_id)
            .await
            .expect("read back");
        assert_eq!(summary.folder_id, result.folder_id);
        assert_eq!(summary.agent_type, AgentType::new("claude_code"));
        assert!(summary.git_branch.is_none());

        // It surfaces in the default sidebar query (active-folder scope).
        let rows = list_all_conversations_core(&db.conn, None, None, None, None, false)
            .await
            .expect("list");
        assert!(rows.iter().any(|c| c.id == result.conversation_id));
    }

    #[tokio::test]
    async fn create_chat_dir_core_creates_dated_dir_without_db_rows() {
        let data_dir = tempfile::tempdir().expect("tempdir");
        let path = create_chat_dir_core(data_dir.path()).expect("create chat dir");

        assert!(std::path::Path::new(&path).is_dir(), "scratch dir exists");
        assert!(
            path.starts_with(&*data_dir.path().to_string_lossy()),
            "under data dir: {path}"
        );
        assert!(
            path.contains("chat-sessions"),
            "date-grouped under chat-sessions: {path}"
        );
        // Two calls mint distinct directories (uuid segment).
        let other = create_chat_dir_core(data_dir.path()).expect("second chat dir");
        assert_ne!(path, other, "each prepare gets its own dir");
    }

    #[tokio::test]
    async fn create_chat_conversation_core_reuses_existing_dir() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        // Eager step: mint the scratch dir first (as the frontend does on select).
        let prepared = create_chat_dir_core(data_dir.path()).expect("prepare dir");

        let result = create_chat_conversation_core(
            &db.conn,
            data_dir.path(),
            AgentType::new("claude_code"),
            None,
            Some(prepared.as_str()),
        )
        .await
        .expect("create chat conversation reusing dir");

        // The conversation's hidden folder points at the SAME pre-created dir —
        // no second directory was minted, so the ACP cwd never moved.
        assert_eq!(
            result.folder.path, prepared,
            "reuses the eagerly-created scratch dir"
        );

        // Exactly one uuid dir exists under that date bucket.
        let date_dir = std::path::Path::new(&prepared)
            .parent()
            .expect("date dir")
            .to_path_buf();
        let count = std::fs::read_dir(&date_dir)
            .expect("read date dir")
            .filter_map(Result::ok)
            .filter(|e| e.path().is_dir())
            .count();
        assert_eq!(count, 1, "no duplicate scratch dir created");
    }

    // ── Orphan chat scratch-dir GC ────────────────────────────────────────────
    // The GC walks the real `chat-sessions` tree under a tempdir; the in-memory
    // DB only supplies the live-chat-folder path set (matching the chat tests
    // above). `Duration::ZERO` forces "always stale" so removal is deterministic.

    #[tokio::test]
    async fn gc_removes_pre_send_orphan_scratch_dir() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        // Eager pre-send dir: minted, but never bound to a conversation/folder.
        let orphan = create_chat_dir_core(data_dir.path()).expect("prepare dir");
        assert!(std::path::Path::new(&orphan).is_dir());

        let removed = gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            std::time::Duration::ZERO,
        )
        .await
        .expect("gc");

        assert_eq!(removed, 1, "the unbound pre-send dir is reclaimed");
        assert!(
            !std::path::Path::new(&orphan).exists(),
            "orphan scratch dir removed"
        );
        // Emptied date bucket is cleaned up too.
        let date_dir = std::path::Path::new(&orphan).parent().expect("date dir");
        assert!(!date_dir.exists(), "emptied date bucket removed");
    }

    #[tokio::test]
    async fn gc_spares_live_chat_dir() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let res =
            create_chat_conversation_core(&db.conn, data_dir.path(), AgentType::new("codex"), None, None)
                .await
                .expect("create");

        let removed = gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            std::time::Duration::ZERO,
        )
        .await
        .expect("gc");

        assert_eq!(removed, 0, "a dir bound to a live chat folder is spared");
        assert!(
            std::path::Path::new(&res.folder.path).is_dir(),
            "live chat dir retained"
        );
    }

    #[tokio::test]
    async fn gc_reclaims_soft_deleted_chat_dir() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let res =
            create_chat_conversation_core(&db.conn, data_dir.path(), AgentType::new("codex"), None, None)
                .await
                .expect("create");
        folder_service::remove_folder(&db.conn, &res.folder.path)
            .await
            .expect("soft-delete chat folder");
        assert!(std::path::Path::new(&res.folder.path).is_dir());

        let removed = gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            std::time::Duration::ZERO,
        )
        .await
        .expect("gc");

        assert_eq!(removed, 1, "the soft-deleted (not live) dir is reclaimed");
        assert!(
            !std::path::Path::new(&res.folder.path).exists(),
            "post-delete scratch dir removed"
        );
    }

    #[tokio::test]
    async fn gc_spares_fresh_dir_below_threshold() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let fresh = create_chat_dir_core(data_dir.path()).expect("prepare dir");

        // A 10-minute threshold spares a dir an in-flight draft just minted.
        let removed = gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            std::time::Duration::from_secs(600),
        )
        .await
        .expect("gc");

        assert_eq!(
            removed, 0,
            "a fresh dir below the staleness threshold is spared"
        );
        assert!(
            std::path::Path::new(&fresh).is_dir(),
            "fresh dir retained (anti-race)"
        );
    }

    #[tokio::test]
    async fn gc_missing_root_is_noop() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        // No `chat-sessions` dir exists at all.
        let removed = gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            std::time::Duration::ZERO,
        )
        .await
        .expect("gc");

        assert_eq!(removed, 0, "absent chat-sessions root is a no-op");
    }

    #[tokio::test]
    async fn gc_removes_orphan_but_spares_live_dir_in_same_bucket() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        // A live chat conversation — its scratch path is recorded in the DB via
        // the real create path (`add_chat_folder`), the exact string the GC
        // compares against ...
        let live =
            create_chat_conversation_core(&db.conn, data_dir.path(), AgentType::new("codex"), None, None)
                .await
                .expect("create live");
        // ... alongside an unbound orphan dir in the same `chat-sessions` tree
        // (same day → same date bucket).
        let orphan = create_chat_dir_core(data_dir.path()).expect("orphan dir");
        assert_ne!(live.folder.path, orphan);

        let removed = gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            std::time::Duration::ZERO,
        )
        .await
        .expect("gc");

        // The predicate discriminates by exact stored path: only the orphan goes.
        assert_eq!(removed, 1, "only the orphan is reclaimed");
        assert!(
            std::path::Path::new(&live.folder.path).is_dir(),
            "the live chat dir is spared even with an orphan beside it"
        );
        assert!(
            !std::path::Path::new(&orphan).exists(),
            "the orphan is removed"
        );
    }

    // A live dir must survive even when this GC run's data_dir is a different
    // *spelling* (here a symlink) of the storage that created it — full-path
    // matching would misclassify it as an orphan and delete it (data loss). The
    // layout-invariant `(<date>, <uuid>)` keying is what prevents that.
    #[cfg(unix)]
    #[tokio::test]
    async fn gc_spares_live_dir_under_aliased_data_dir() {
        use std::os::unix::fs::symlink;
        let db = fresh_in_memory_db().await;
        let real = tempfile::tempdir().expect("tempdir");
        // DB records the live path under the REAL data_dir spelling.
        let live =
            create_chat_conversation_core(&db.conn, real.path(), AgentType::new("codex"), None, None)
                .await
                .expect("create live");
        // A second spelling of the same storage: a symlink pointing at it.
        let link_parent = tempfile::tempdir().expect("link parent");
        let link = link_parent.path().join("data-link");
        symlink(real.path(), &link).expect("symlink");

        // GC runs under the symlinked spelling; the live dir must still be spared.
        let removed =
            gc_orphan_chat_dirs_core_with_threshold(&db.conn, &link, std::time::Duration::ZERO)
                .await
                .expect("gc");

        assert_eq!(
            removed, 0,
            "live dir spared despite an aliased data_dir spelling"
        );
        assert!(
            std::path::Path::new(&live.folder.path).is_dir(),
            "live chat dir retained under data_dir aliasing"
        );
    }

    #[tokio::test]
    async fn chat_folders_excluded_from_user_facing_lists_but_in_all_details() {
        let db = fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let normal_id = seed_folder(&db, "/tmp/codeg-chat-list-test").await;
        let chat_id =
            create_chat_conversation_core(&db.conn, data_dir.path(), AgentType::new("codex"), None, None)
                .await
                .expect("chat")
                .folder_id;

        // Folder history excludes the hidden chat folder, keeps the normal one.
        let history = folder_service::list_folders(&db.conn).await.unwrap();
        assert!(history.iter().any(|f| f.id == normal_id));
        assert!(!history.iter().any(|f| f.id == chat_id));

        // Open-folder surfaces exclude it too.
        let open_details = folder_service::list_open_folder_details(&db.conn)
            .await
            .unwrap();
        assert!(!open_details.iter().any(|f| f.id == chat_id));
        let open_entries = folder_service::list_open_folders(&db.conn).await.unwrap();
        assert!(!open_entries.iter().any(|f| f.id == chat_id));

        // But the full set keeps it (internal cwd / active-folder resolution).
        let all = folder_service::list_all_folder_details(&db.conn)
            .await
            .unwrap();
        assert!(all
            .iter()
            .any(|f| f.id == chat_id && f.kind == FolderKind::Chat));
    }

    #[tokio::test]
    async fn get_folder_conversation_core_missing_id_errors() {
        let db = fresh_in_memory_db().await;
        let err = get_folder_conversation_core(&db.conn, 999_999)
            .await
            .expect_err("missing conversation must error, not panic");
        let msg = format!("{err:?}");
        assert!(
            msg.to_lowercase().contains("not found") || msg.to_lowercase().contains("999999"),
            "expected not-found-shaped error, got: {msg}"
        );
    }

    // ──────────────────────────────────────────────────────────────────────
    // Phase 8 — _core wrappers around DB-only service calls. These were
    // extracted from the web handlers so HTTP and Tauri callers share one
    // implementation. Tests pin the boundary contract: empty-state shape,
    // roundtrip behavior, and how the wrappers surface error conditions.
    // ──────────────────────────────────────────────────────────────────────

    #[tokio::test]
    async fn list_all_conversations_core_empty_db_returns_empty() {
        let db = fresh_in_memory_db().await;
        let rows = list_all_conversations_core(&db.conn, None, None, None, None, false)
            .await
            .expect("list");
        assert!(rows.is_empty(), "fresh db must have zero conversations");
    }

    #[tokio::test]
    async fn remove_folder_from_workspace_cleans_tabs_and_rejects_stale_save() {
        use crate::commands::primary_tabs::{list_primary_tabs_core, save_primary_tabs_core};

        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/codeg-folder-remove-tabs").await;
        let conversation_id =
            crate::db::test_helpers::seed_conversation(&db, folder_id, AgentType::new("claude_code"))
                .await;
        let tabs = vec![PrimaryTab::Conversation(ConversationTab {
            id: "conv".into(),
            folder_id,
            conversation_id,
            agent_type: AgentType::new("claude_code"),
            title: String::new(),
            is_pinned: true,
        })];
        let noop = EventEmitter::Noop;
        let saved = save_primary_tabs_core(&db.conn, &noop, tabs.clone(), 0, "a".into())
            .await
            .expect("save");
        assert!(saved.accepted);

        let (broadcaster, emitter) = sync_test_emitter();
        let mut rx = broadcaster.subscribe();
        crate::commands::folders::remove_folder_from_workspace_core(&emitter, &db, folder_id, None)
            .await
            .expect("remove folder");
        let evt = rx
            .try_recv()
            .expect("folder removal should broadcast a tab change");
        assert_eq!(evt.channel, crate::event_bridge::PRIMARY_TABS_CHANGED_EVENT);
        assert_eq!(evt.payload["origin"], "server");

        // A stale re-add built on the pre-removal version must be rejected.
        let stale = save_primary_tabs_core(&db.conn, &noop, tabs, saved.version, "b".into())
            .await
            .expect("stale save returns Ok");
        assert!(!stale.accepted);
        let snap = list_primary_tabs_core(&db.conn).await.expect("list");
        assert!(snap.items.is_empty(), "folder removal must drop its tabs");
    }

    // ──────────────────────────────────────────────────────────────────────
    // Cross-client list/status sync. The wrapper-layer emit helpers
    // broadcast `conversation://changed` so every client's sidebar stays in
    // sync regardless of which transport made the change. Drive the helpers
    // directly against a test broadcaster and assert the emitted JSON.
    // ──────────────────────────────────────────────────────────────────────

    fn sync_test_emitter() -> (
        std::sync::Arc<crate::event_bridge::TestEventBus>,
        EventEmitter,
    ) {
        let broadcaster = std::sync::Arc::new(crate::event_bridge::TestEventBus::new());
        let emitter = EventEmitter::test_with_bus(broadcaster.clone());
        (broadcaster, emitter)
    }

    #[tokio::test]
    async fn emit_conversation_upsert_broadcasts_full_root_summary() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/codeg-sync-upsert").await;
        let id = crate::db::test_helpers::seed_conversation(&db, folder_id, AgentType::new("claude_code")).await;
        let (broadcaster, emitter) = sync_test_emitter();
        let mut rx = broadcaster.subscribe();
        emit_conversation_upsert(&emitter, &db.conn, id).await;
        let evt = rx.try_recv().expect("upsert should broadcast");
        let p = &*evt.payload;
        assert_eq!(evt.channel, CONVERSATION_CHANGED_EVENT);
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["summary"]["id"], id);
        // Root conversation → parent_id omitted (serde skip_serializing_if), so
        // the frontend keeps it in the sidebar.
        assert!(
            p["summary"].get("parent_id").is_none(),
            "root summary must omit parent_id"
        );
    }

    #[tokio::test]
    async fn emit_conversation_upsert_on_soft_deleted_row_is_silent() {
        // Anti-resurrection: get_by_id filters deleted_at, so an upsert that
        // races a delete emits nothing instead of re-inserting a tombstone.
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/codeg-sync-deleted-silent").await;
        let id = crate::db::test_helpers::seed_conversation(&db, folder_id, AgentType::new("gemini")).await;
        crate::db::test_helpers::soft_delete(&db.conn, id)
            .await
            .expect("delete");
        let (broadcaster, emitter) = sync_test_emitter();
        let mut rx = broadcaster.subscribe();
        emit_conversation_upsert(&emitter, &db.conn, id).await;
        assert!(
            rx.try_recv().is_err(),
            "upsert for a soft-deleted row must not broadcast (no resurrection)"
        );
    }

    #[tokio::test]
    async fn emit_conversation_upsert_broadcasts_delegation_child_with_parent() {
        // Delegation children now broadcast too: a dedicated frontend subscriber
        // routes them into their parent's expanded sub-session subtree by
        // `parent_id`. The payload must therefore carry `parent_id` (the routing
        // key) and a fresh `child_count` (so a grandchild bumps the nested
        // chevron), unlike a root whose `parent_id` is omitted.
        use crate::models::delegation::DelegationLink;
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/codeg-sync-child-broadcast").await;
        let parent_id = crate::db::test_helpers::seed_conversation(&db, folder_id, AgentType::new("claude_code")).await;
        let child = conversation_service::create_with_delegation(
            &db.conn,
            folder_id,
            AgentType::new("codex"),
            Some("child".into()),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent_id,
                parent_tool_use_id: "tu-1".into(),
                delegation_call_id: "call-1".into(),
            }),
        )
        .await
        .expect("child");
        let (broadcaster, emitter) = sync_test_emitter();
        let mut rx = broadcaster.subscribe();
        emit_conversation_upsert(&emitter, &db.conn, child.id).await;
        let evt = rx
            .try_recv()
            .expect("delegation child should broadcast an upsert");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["summary"]["id"], child.id);
        assert_eq!(
            p["summary"]["parent_id"], parent_id,
            "child summary must carry parent_id so the frontend can route it"
        );
        assert_eq!(
            p["summary"]["child_count"], 0,
            "leaf child carries child_count 0"
        );
    }

    fn scan_summary(
        id: &str,
        agent: AgentType,
        cwd: Option<&str>,
        ts: chrono::DateTime<chrono::Utc>,
    ) -> (AgentType, ConversationSummary) {
        (
            agent,
            ConversationSummary {
                id: id.into(),
                agent_type: agent,
                folder_path: cwd.map(String::from),
                folder_name: cwd.map(crate::sessions::folder_name_from_path),
                title: Some(format!("title-{id}")),
                started_at: ts,
                ended_at: None,
                message_count: 1,
                model: None,
                git_branch: None,
                parent_id: None,
                parent_tool_use_id: None,
                delegation_call_id: None,
            },
        )
    }

    fn make_large_detail(turn_count: usize) -> DbConversationDetail {
        let now = chrono::DateTime::<chrono::Utc>::from_timestamp(1_700_000_000, 0).unwrap();
        let turns = (0..turn_count)
            .map(|i| MessageTurn {
                id: format!("turn-{i}"),
                role: if i % 2 == 0 {
                    TurnRole::User
                } else {
                    TurnRole::Assistant
                },
                blocks: vec![ContentBlock::Text {
                    text: format!(
                        "Turn #{i}: {}",
                        "long-transcript-payload-segment-".repeat(40)
                    ),
                }],
                timestamp: now,
                usage: None,
                duration_ms: None,
                model: None,
                fields: Default::default(),
                completed_at: None,
            })
            .collect::<Vec<_>>();
        let source_epoch = Some(turns_prefix_hash(&turns));
        DbConversationDetail {
            summary: DbConversationSummary {
                id: 42,
                folder_id: 1,
                title: Some("Long Session".to_string()),
                agent_type: AgentType::new("claude_code"),
                created_at: now,
                updated_at: now,
                message_count: turn_count as u32,
                model: None,
                git_branch: None,
                external_id: Some("ext-long".to_string()),
                parent_id: None,
                kind: berth_project_core::entities::conversation::ConversationKind::Regular,
                title_locked: false,
                pinned_at: None,
                child_count: 0,
                parent_tool_use_id: None,
                delegation_call_id: None,
            },
            turns,
            source_revision: Some("rev-1".to_string()),
            source_epoch,
            full: None,
            after_turn_index: None,
        }
    }

    #[test]
    fn conversation_detail_delta_returns_only_new_turns_and_shrinks_payload() {
        let base_200 = make_large_detail(200);
        let epoch_200 = base_200.source_epoch.clone().unwrap();

        let full_201 = make_large_detail(201);
        let full_bytes = serde_json::to_vec(&full_201).unwrap().len();

        let mut delta = full_201.clone();
        apply_conversation_detail_delta(&mut delta, Some(200), Some(&epoch_200));

        assert_eq!(delta.full, Some(false));
        assert_eq!(delta.after_turn_index, Some(200));
        assert_eq!(delta.turns.len(), 1);
        assert_eq!(delta.turns[0].id, "turn-200");
        assert_eq!(delta.source_epoch, full_201.source_epoch);

        let delta_bytes = serde_json::to_vec(&delta).unwrap().len();
        assert!(
            delta_bytes <= 15 * 1024,
            "AC-B06: delta payload should be <= 15 KB, got {delta_bytes} bytes"
        );
        assert!(
            delta_bytes * 20 <= full_bytes,
            "AC-B06: delta payload ({delta_bytes}) should reduce full ({full_bytes}) by >= 95%"
        );
    }

    #[test]
    fn conversation_detail_delta_falls_back_to_full_on_truncate_or_rewrite() {
        let base_20 = make_large_detail(20);
        let epoch_20 = base_20.source_epoch.clone().unwrap();

        // 1) 源文件被截断为 5 轮 → 自动回退全量
        let mut truncated = make_large_detail(5);
        apply_conversation_detail_delta(&mut truncated, Some(20), Some(&epoch_20));
        assert_eq!(truncated.full, Some(true));
        assert_eq!(truncated.after_turn_index, None);
        assert_eq!(truncated.turns.len(), 5);

        // 2) 前序轮次被改写 → 自动回退全量
        let mut rewritten = make_large_detail(21);
        rewritten.turns[3].blocks = vec![ContentBlock::Text {
            text: "mutated-history".to_string(),
        }];
        rewritten.source_epoch = None;
        apply_conversation_detail_delta(&mut rewritten, Some(20), Some(&epoch_20));
        assert_eq!(rewritten.full, Some(true));
        assert_eq!(rewritten.after_turn_index, None);
        assert_eq!(rewritten.turns.len(), 21);

        // 3) 老客户端不传 after_turn_index → 保持全量且省略 full / after_turn_index
        let mut legacy = make_large_detail(10);
        apply_conversation_detail_delta(&mut legacy, None, None);
        assert_eq!(legacy.full, None);
        assert_eq!(legacy.after_turn_index, None);
        assert_eq!(legacy.turns.len(), 10);
    }
}
