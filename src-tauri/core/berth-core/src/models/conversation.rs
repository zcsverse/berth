
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::agent::AgentType;
use super::message::MessageTurn;
use berth_project_core::entities::conversation::ConversationKind;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationSummary {
    pub id: String,
    pub agent_type: AgentType,
    pub folder_path: Option<String>,
    pub folder_name: Option<String>,
    pub title: Option<String>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub message_count: u32,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_call_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DbConversationSummary {
    pub id: i32,
    pub folder_id: i32,
    pub title: Option<String>,
    /// Mirror of `conversation.title_locked`: the user renamed this row by hand,
    /// so the auto-title backfill must leave it alone.
    pub title_locked: bool,
    pub agent_type: AgentType,
    /// Mirrors `conversation.kind` — drives sidebar visibility/grouping
    /// (serialized as "regular" | "chat" | "loop" | "delegate").
    pub kind: ConversationKind,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub external_id: Option<String>,
    pub message_count: u32,
    /// Number of direct, non-deleted delegation children. Drives the sidebar
    /// chevron: a row with `child_count > 0` is expandable into its sub-session
    /// subtree. Not stored on the row — computed by a single GROUP BY aggregate
    /// (`fill_child_counts`) over the returned set, so `child_count > 0` iff
    /// it has live children. Always serialized (the frontend reads
    /// `child_count` to decide chevron visibility).
    pub child_count: u32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Mirror of `conversation.pinned_at`: when set, the sidebar shows this row in
    /// its "Pinned" section (sorted by this timestamp descending) instead of its
    /// folder group. Serialized as `null` when absent so the frontend's
    /// `pinned_at: string | null` always sees the field.
    pub pinned_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_call_id: Option<String>,
}

/// Request for one bounded project + Agent history page.
///
/// `limit` is a hint only: the command clamps it to the server-owned range.
/// The scan budget is deliberately absent so clients cannot turn one request
/// back into an unbounded transcript walk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAgentSessionPageRequest {
    pub folder_id: i32,
    /// agent 标识 = tool.json Agent 扩展的 `projectType`(文件驱动,任意字符串)。
    /// 特化枚举在 core 入口解析,未知栏位安静降级为空页。
    pub agent_type: String,
    pub cursor: Option<String>,
    pub search: Option<String>,
    pub limit: Option<u32>,
    /// Bypass an already-complete persistent index for one bounded provider
    /// reconciliation pass (used after a native-store invalidation).
    #[serde(default)]
    pub refresh: bool,
}

/// Origin relationship between one browser row and Berth's conversation DB.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectAgentSessionSource {
    NativeOnly,
    Both,
    DatabaseOnly,
}

/// Unified, bounded project-browser row.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAgentSessionSummary {
    pub agent_type: AgentType,
    pub external_id: Option<String>,
    pub conversation_id: Option<i32>,
    /// Full DB projection when this row is already persisted. Bounded page
    /// size keeps this cheap and lets existing detail/resume UI reuse its
    /// established conversation contract without a second summary request.
    pub conversation: Option<DbConversationSummary>,
    pub title: Option<String>,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub message_count: u32,
    pub started_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub source: ProjectAgentSessionSource,
    /// `Some(true)` is proven by a native summary. `Some(false)` is only set
    /// after a targeted lookup proves the source disappeared. `None` means a
    /// bounded page has not inspected that DB row's native candidate yet.
    pub source_available: Option<bool>,
}

/// One independently bounded DB + native page. The cursor owns both source
/// frontiers and is opaque to clients.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAgentSessionPage {
    pub items: Vec<ProjectAgentSessionSummary>,
    pub next_cursor: Option<String>,
    pub scan_complete: bool,
    pub source_warning: Option<String>,
}

/// Result of resolving a selected native-only row into a single DB row.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveProjectAgentSessionResult {
    pub conversation: Option<DbConversationSummary>,
    pub source_available: bool,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationDetail {
    pub summary: ConversationSummary,
    pub turns: Vec<MessageTurn>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DbConversationDetail {
    pub summary: DbConversationSummary,
    pub turns: Vec<MessageTurn>,
    /// 读取前的源文件变化标记，见 `get_conversation_source_revision`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<String>,
    /// 全量 `turns` 的内容指纹（用于下次增量拉取校验前 N 轮未被截断或改写）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_epoch: Option<String>,
    /// 增量拉取结果标记：`Some(false)` 表示本次仅返回 `after_turn_index` 之后的增量 turns；
    /// `Some(true)` 表示因源内容截断/改写已回退全量；未请求增量时省略。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full: Option<bool>,
    /// 增量响应对应的起始轮次下标（仅 `full == Some(false)` 时出现）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_turn_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderInfo {
    pub path: String,
    pub name: String,
    pub agent_types: Vec<AgentType>,
    pub conversation_count: u32,
}
