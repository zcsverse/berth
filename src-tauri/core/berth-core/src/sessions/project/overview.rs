//! 项目会话总览（侧栏「会话」视图）：全部 Agent 在主 checkout 与各群目录下的会话，
//! 带所属群、来源与在跑成员。与 CLI `berth session list` 共用 `session_files` 与 `session_links`。

use std::collections::HashMap;
use std::path::Path;

use berth_project_core::tasks::{main_project, session_links::session_links};
use berth_tool_core::session_files::{readable_spec, recent_sessions, title};
use serde::Serialize;

use crate::models::SessionGroupLink;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSessionOverviewItem {
    /// 工具 id（`tools/<id>`）。
    pub agent: String,
    pub session_id: Option<String>,
    pub cwd: String,
    /// 最后活动（毫秒 mtime）。
    pub updated_at: u64,
    pub title: Option<String>,
    pub group: String,
    pub group_name: String,
    pub group_dir: String,
    /// `berth` / `external` / `unknown`。
    pub origin: &'static str,
    /// 在跑时绑定它的群成员名。
    pub live_member: Option<String>,
    /// 已在本地 SQLite 入库的 conversation id（由命令层一次批量查询附带，前端免逐条 resolve）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSessionOverview {
    pub items: Vec<ProjectSessionOverviewItem>,
    pub has_more: bool,
}

/// 会话 tab 头部用：`project_path` 目录下的会话 `session_id` 在本项目群里的归属。
pub fn session_group_link(
    project_path: &Path,
    session_id: &str,
    updated_at_ms: u64,
) -> Option<SessionGroupLink> {
    let main = main_project(project_path).ok()?;
    let links = session_links(&main).ok()?;
    let cwd = project_path
        .canonicalize()
        .unwrap_or_else(|_| project_path.to_owned());
    let group = links.group_of(&cwd)?;
    let dir = links.group_dir(group);
    Some(SessionGroupLink {
        group: group.to_owned(),
        group_name: links.group_label(group).unwrap_or_else(|| group.to_owned()),
        group_dir: dir
            .map(|dir| dir.to_string_lossy().into_owned())
            .unwrap_or_default(),
        group_dir_exists: dir.is_some_and(Path::is_dir),
        main_dir: main.to_string_lossy().into_owned(),
        origin: links.origin(Some(session_id), updated_at_ms).as_str(),
        live_member: links
            .live_member(Some(session_id))
            .map(|(_, member)| member.to_owned()),
    })
}

/// `project_path` 所在项目的会话，最近活动在前，最多 `limit` 条。
/// `since_ms` 透传给 `recent_sessions` 提前按文件 mtime 剪枝历史会话。
pub fn project_session_overview(
    project_path: &Path,
    limit: usize,
    since_ms: Option<u64>,
) -> Result<ProjectSessionOverview, String> {
    let main = main_project(project_path).map_err(|error| error.to_string())?;
    let links = session_links(&main).map_err(|error| error.to_string())?;
    let min_updated_at = since_ms.unwrap_or(0);
    let mut specs = HashMap::new();
    let mut rows = Vec::new();
    for agent in berth_tool_core::repository::list_tool_asset_ids() {
        // 没有可读会话声明的 Agent 不进列表。
        let Ok(spec) = readable_spec(&agent) else {
            continue;
        };
        // 各 Agent 取够 limit + 1 条就停，合并后仍能判断 has_more。
        for session in recent_sessions(&spec, min_updated_at, |cwd| links.group_of(cwd).is_some())
            .take(limit + 1)
        {
            rows.push((agent.clone(), session));
        }
        specs.insert(agent, spec);
    }
    rows.sort_by_key(|(_, session)| std::cmp::Reverse(session.updated_at));
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    // 按 agent 去重预构建映射，避免每条会话重复读取解析 tool.json。
    let agent_types = resolve_agent_types(
        rows.iter().map(|(agent, _)| agent.as_str()),
        agent_type_of,
    );
    // 列出的会话已知文件位置：登记给声明式 reader，点开时不必在整个会话目录里按 id 查找。
    for (agent, session) in &rows {
        if let (Some(Some(agent_type)), Some(id)) = (agent_types.get(agent), &session.session_id) {
            crate::sessions::declarative::remember_source_locator(*agent_type, id, &session.path);
        }
    }
    let items = rows
        .into_iter()
        .map(|(agent, session)| {
            let group = links.group_of(&session.cwd).unwrap_or_default().to_owned();
            let id = session.session_id.as_deref();
            ProjectSessionOverviewItem {
                title: specs
                    .get(&agent)
                    .and_then(|spec| title(spec, &session.path)),
                group_name: links.group_label(&group).unwrap_or_else(|| group.clone()),
                group_dir: links
                    .group_dir(&group)
                    .map(|dir| dir.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                origin: links.origin(id, session.updated_at).as_str(),
                live_member: links.live_member(id).map(|(_, member)| member.to_owned()),
                conversation_id: None,
                cwd: session.cwd.to_string_lossy().into_owned(),
                updated_at: session.updated_at,
                session_id: session.session_id,
                agent,
                group,
            }
        })
        .collect();
    Ok(ProjectSessionOverview { items, has_more })
}

/// 按 agent 去重预解析 `AgentType`，包含 `None` 结果以防未知工具重复读盘。
fn resolve_agent_types<'a>(
    agents: impl IntoIterator<Item = &'a str>,
    mut resolver: impl FnMut(&str) -> Option<crate::models::AgentType>,
) -> HashMap<String, Option<crate::models::AgentType>> {
    let mut resolved = HashMap::new();
    for agent in agents {
        if !resolved.contains_key(agent) {
            resolved.insert(agent.to_owned(), resolver(agent));
        }
    }
    resolved
}

/// 工具声明的 `projectType` 对应的会话身份；未声明或未知时为 `None`。
fn agent_type_of(agent: &str) -> Option<crate::models::AgentType> {
    let asset = berth_tool_core::repository::load_tool_asset(agent).ok()??;
    let project_type = asset
        .agent_extension()?
        .get("projectType")?
        .as_str()?
        .to_owned();
    crate::models::agent::parse_known_agent_type(&project_type)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_agent_types_deduplicates_lookup_per_agent() {
        let mut calls: HashMap<String, usize> = HashMap::new();
        let claude_type = crate::models::agent::parse_known_agent_type("claude_code")
            .expect("claude_code agent type");
        let codex_type =
            crate::models::agent::parse_known_agent_type("codex").expect("codex agent type");
        let resolved = resolve_agent_types(
            ["claude", "codex", "claude", "unknown", "unknown", "codex"],
            |agent| {
                *calls.entry(agent.to_owned()).or_insert(0) += 1;
                match agent {
                    "claude" => Some(claude_type),
                    "codex" => Some(codex_type),
                    _ => None,
                }
            },
        );

        assert_eq!(calls.get("claude"), Some(&1));
        assert_eq!(calls.get("codex"), Some(&1));
        assert_eq!(calls.get("unknown"), Some(&1));
        assert_eq!(resolved.get("claude"), Some(&Some(claude_type)));
        assert_eq!(resolved.get("codex"), Some(&Some(codex_type)));
        assert_eq!(resolved.get("unknown"), Some(&None));
    }
}
