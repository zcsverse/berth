//! `usage`：一个会话此刻走的哪个账号或 API、上下文占了多少、累计用量、哪些工具最占地方。

use berth_project_core::instance::DataInstance;
use berth_tool_core::session_usage::{session_usage, SessionUsage};

use super::*;

/// 列几个工具。
const TOOLS: usize = 8;
/// 查余量最多等这么久；查不到就不写。
#[cfg(feature = "serve")]
const QUOTA_TIME: Duration = Duration::from_secs(5);

pub(crate) async fn usage(id: String, agent: Option<String>) -> Result<String, CliError> {
    let read = {
        let id = id.clone();
        tokio::task::spawn_blocking(move || {
            let (agent, spec, path, _) = locate(&id, agent.as_deref(), false)?;
            let seen = session_usage(&spec, &path, &id)
                .ok_or_else(|| failure(EXIT_REJECTED, "unsupported", format!("{agent} does not record token usage in its sessions"), false))?;
            Ok::<_, CliError>((agent, seen))
        })
    };
    let (agent, seen) = read.await.map_err(CliError::from_runtime)??;
    let account = account(&id, &agent).await;
    Ok(render(&agent, &id, account.as_deref(), &seen))
}

/// 会话走的账号或 API 与余量。看它所在终端的启动清单；会话没在跑就不知道，不去猜。
async fn account(id: &str, agent: &str) -> Option<String> {
    let instance = crate::project::resolve_instance(false).ok()?;
    let target = crate::workspace_terminal::terminal_of_session(&instance, id).await?;
    let provider = berth_tool_core::experts::launch_provider(&berth_tool_core::paths::berth_home_dir(), &target, agent)?;
    let provider = provider.as_deref();
    let name = provider.map_or_else(|| "the agent's own login".to_owned(), |name| format!("API {name}"));
    let quota = quota(&instance, agent, provider).await;
    Some(std::iter::once(name).chain(quota).collect::<Vec<_>>().join(" · "))
}

#[cfg(feature = "serve")]
async fn quota(instance: &DataInstance, agent: &str, provider: Option<&str>) -> Vec<String> {
    let read = async {
        let Some(name) = provider else {
            return berth_core::model_provider::usage::read_for_agent(agent).await;
        };
        let id = crate::provider_launch::provider_id(instance, name).await?;
        let loaded = crate::provider_launch::load_with_secrets(instance, id, agent).await?.ok_or("no such provider")?;
        berth_core::model_provider::balance::query(&loaded.launch.provider.api_url, &loaded.api_key).await
    };
    let Ok(Ok(state)) = tokio::time::timeout(QUOTA_TIME, read).await else { return Vec::new() };
    let windows = state.windows.iter().filter_map(|window| {
        let used = window.used_percent.map(|percent| format!("{percent}% used"));
        let left = window.remaining.map(|left| format!("{left:.2} {} left", window.unit.as_deref().unwrap_or_default()));
        let resets = window.resets_at.map(|at| format!(", resets {}", clock(at, "%m-%d %H:%M"))).unwrap_or_default();
        Some(format!("{} {}{resets}", window.label, used.or(left)?))
    });
    state.plan_type.clone().into_iter().chain(windows).collect()
}

#[cfg(not(feature = "serve"))]
async fn quota(_: &DataInstance, _: &str, _: Option<&str>) -> Vec<String> {
    Vec::new()
}

fn count(tokens: u64) -> String {
    match tokens {
        0..1_000 => tokens.to_string(),
        1_000..1_000_000 => format!("{:.1}k", tokens as f64 / 1e3),
        _ => format!("{:.2}M", tokens as f64 / 1e6),
    }
}

fn render(agent: &str, id: &str, account: Option<&str>, seen: &SessionUsage) -> String {
    let model = seen.model.as_deref().map(|model| format!(" · {model}")).unwrap_or_default();
    let mut lines = vec![format!("{agent} {id}{model}")];
    lines.extend(account.map(|account| format!("account: {account}")));

    let context = match (seen.context, seen.window) {
        (Some(used), Some(window)) => {
            let percent = used * 100 / window.max(1);
            // 两个百分比差不多时，说明压缩窗口就是上限（或没开自动压缩）。
            let compact = seen.compact_percent.filter(|compact| compact.abs_diff(percent) > 1);
            let compact = compact.map(|compact| format!(", {compact}% of the auto-compact window")).unwrap_or_default();
            format!("{} of {} ({percent}%){compact}", count(used), count(window))
        }
        (Some(used), None) => format!("{} (limit unknown)", count(used)),
        (None, _) if seen.compactions > 0 => "just compacted, known after the next request".to_owned(),
        (None, _) => "no request yet".to_owned(),
    };
    let compactions = if seen.compactions > 0 { format!("; compacted {}x so far", seen.compactions) } else { String::new() };
    lines.push(format!("context at the last request: {context}{compactions}"));

    let total = &seen.total;
    let hit = total.cache_read * 100 / total.context().max(1);
    lines.push(format!(
        "whole session: {} requests · input {} + cache read {} + cache write {} · output {} · cache hit {hit}%",
        seen.requests, count(total.input), count(total.cache_read), count(total.cache_write), count(total.output)
    ));

    if !seen.tools.is_empty() {
        let since = if seen.compactions > 0 { " since the last compaction" } else { "" };
        lines.push(format!("tool calls{since}, by estimated tokens:"));
        lines.extend(seen.tools.iter().take(TOOLS).map(|tool| {
            format!("  {} ~{} in {} calls, largest ~{}: {}", tool.name, count(tool.tokens), tool.calls, count(tool.largest), clip(&tool.largest_call, 100))
        }));
        let rest = seen.tools.get(TOOLS..).unwrap_or_default();
        if !rest.is_empty() {
            lines.push(format!("  {} more tools ~{}", rest.len(), count(rest.iter().map(|tool| tool.tokens).sum())));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 上限不知道时只给已用，不出百分比；刚压缩完不拿旧数字充数。
    #[test]
    fn an_unknown_context_is_said_not_guessed() {
        let line = |context, window, compactions| {
            let compact_percent = (compactions == 1).then_some(46);
            let seen = SessionUsage { context, window, compactions, compact_percent, ..SessionUsage::default() };
            render("a", "s", None, &seen).lines().nth(1).unwrap().to_owned()
        };
        assert_eq!(line(Some(187_000), Some(1_000_000), 0), "context at the last request: 187.0k of 1.00M (18%)");
        assert_eq!(line(Some(187_000), None, 0), "context at the last request: 187.0k (limit unknown)");
        assert!(line(Some(183_000), Some(1_000_000), 1).contains("183.0k of 1.00M (18%), 46% of the auto-compact window;"));
        assert!(line(None, Some(1_000_000), 2).ends_with("just compacted, known after the next request; compacted 2x so far"));
    }
}
