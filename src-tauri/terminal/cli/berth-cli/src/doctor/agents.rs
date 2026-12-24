//! 正在运行的 Agent：在哪个终端、用哪个会话、手里的 Berth 工具是不是旧的。
//! 有项目名、目录和会话 id，只给本机看，不进可上报的 [`super::Report`]。

use std::path::{Path, PathBuf};

use chrono::{DateTime, Local};

use super::{Section, PROBE_TIMEOUT};
use crate::workspace_terminal::{self, ListedTerminal};

/// 没有在跑的 Agent，或终端服务没开时为空（后者由「运行」那块说）。
pub(super) async fn section() -> Section {
    let mut section = Section::default();
    let Ok(terminals) = list().await else { return section };
    let updated = this_command().and_then(|path| updated_at(&path));
    let home = berth_tool_core::paths::berth_home_dir();
    let mut sessions = Vec::new();
    for terminal in &terminals {
        let Some((agent, name, cwd)) = terminal.running_agent() else { continue };
        let started = terminal.target_ref().and_then(|target| started_at(&home, target));
        let session = terminal.session_id().map(|id| format!(", session {id}")).unwrap_or_default();
        let since = started.map(|at| format!(", since {}", clock(at))).unwrap_or_default();
        let line = format!("{name}: {agent}{session}{since}, in {cwd}");
        if is_outdated(started, updated) {
            section.warnings.push(format!("{line}; its Berth tools are from before the last update, restart it"));
        } else {
            section.note(line);
        }
        if let Some(id) = terminal.session_id() {
            let (id, agent) = (id.to_owned(), agent.to_owned());
            let read = tokio::task::spawn_blocking(move || crate::session_log::failed_berth_calls(&id, &agent));
            sessions.push((name.clone(), read));
        }
    }
    // 各会话一起读，共用一个时限：要读整个文件，太大的读不完就算了。
    let deadline = tokio::time::Instant::now() + PROBE_TIMEOUT;
    for (name, read) in sessions {
        match tokio::time::timeout_at(deadline, read).await {
            Ok(Ok(Ok(lines))) => section.warnings.extend(lines.into_iter().map(|line| format!("{name}: {line}"))),
            Err(_) => section.note(format!("{name}: its session is too long to check for failed Berth tools here; open it with berth_sessions")),
            // 刚开的会话还没有文件，或这个 Agent 的会话读不了。
            _ => {}
        }
    }
    section
}

async fn list() -> Result<Vec<ListedTerminal>, crate::CliError> {
    let instance = crate::project::resolve_instance(false)?;
    let socket = berth_term_ipc::resolve_endpoint(None, None).map_err(crate::CliError::from_runtime)?.into_path();
    workspace_terminal::list_entries(&instance, &socket, None, false).await
}

/// Agent 的 MCP 进程随它启动、一直用那时的程序，更新 Berth 后要重开才换。
fn is_outdated(started: Option<DateTime<Local>>, updated: Option<DateTime<Local>>) -> bool {
    started.zip(updated).is_some_and(|(started, updated)| started < updated)
}

fn clock(at: DateTime<Local>) -> String {
    at.format("%m-%d %H:%M").to_string()
}

fn started_at(home: &Path, target: &str) -> Option<DateTime<Local>> {
    let launch = berth_tool_core::experts::latest_launch(home, target).ok()?;
    Some(DateTime::from_timestamp_millis(launch["startedAt"].as_i64()?)?.with_timezone(&Local))
}

/// 自己就是被换掉的旧程序时，Linux 会在路径后面加 ` (deleted)`；要看的是现在那一份。
fn this_command() -> Option<PathBuf> {
    let path = std::env::current_exe().ok()?;
    Some(match path.to_str().and_then(|text| text.strip_suffix(" (deleted)")) {
        Some(current) => current.into(),
        None => path,
    })
}

/// 安装包保留打包时的修改时间，装上的时间看 ctime。
fn updated_at(path: &Path) -> Option<DateTime<Local>> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    #[cfg(unix)]
    let modified = {
        use std::os::unix::fs::MetadataExt;
        let changed = std::time::Duration::from_secs(u64::try_from(meta.ctime()).ok()?);
        modified.max(std::time::SystemTime::UNIX_EPOCH + changed)
    };
    Some(modified.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_older_than_the_command_is_outdated() {
        let home = tempfile::tempdir().unwrap();
        let launches = home.path().join("run/launches");
        std::fs::create_dir_all(&launches).unwrap();
        std::fs::write(launches.join("1-2.json"), r#"{"target":"old","startedAt":1000}"#).unwrap();
        let command = home.path().join("berth");
        std::fs::write(&command, "").unwrap();

        let updated = updated_at(&command);
        assert!(is_outdated(started_at(home.path(), "old"), updated));
        assert!(!is_outdated(Some(Local::now() + chrono::Duration::seconds(5)), updated));
        // 手动启动、没有清单的不猜。
        assert!(!is_outdated(started_at(home.path(), "other"), updated));
    }
}
