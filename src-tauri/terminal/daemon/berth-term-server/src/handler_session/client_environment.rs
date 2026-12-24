use std::collections::HashMap;
use std::ffi::OsString;

use berth_term_proto::TerminalError;

use crate::handler::{client_environment_snapshot, without_session};
use crate::terminal::parse_environment_assignments;

pub(super) fn new_session_client_environment(
    requester_pid: u32,
    request_environment: Option<&[String]>,
) -> Result<Option<HashMap<String, String>>, TerminalError> {
    if let Some(request_environment) = request_environment {
        return parse_environment_assignments(request_environment)
            .map(|environment| Some(without_session(environment)));
    }

    Ok(client_environment_snapshot(requester_pid))
}

#[cfg(any(unix, windows))]
pub(super) fn new_session_raw_client_environment(
    requester_pid: u32,
) -> Option<Vec<(OsString, OsString)>> {
    if requester_pid == std::process::id() {
        return Some(std::env::vars_os().collect());
    }
    berth_term_os::process::raw_environment(requester_pid)
        .map(berth_term_os::launch_env::without_session)
}

pub(super) fn raw_environment_from_assignments(
    environment: &HashMap<String, String>,
) -> Vec<(OsString, OsString)> {
    environment
        .iter()
        .map(|(name, value)| (OsString::from(name), OsString::from(value)))
        .collect()
}

#[cfg(not(any(unix, windows)))]
pub(super) fn new_session_raw_client_environment(
    _requester_pid: u32,
) -> Option<Vec<(OsString, OsString)>> {
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// 从 Agent 会话里新建终端：那个会话的配置目录、服务商变量与 pane 身份都不进新终端。
    #[test]
    fn a_new_session_does_not_inherit_the_requesting_agent_session() {
        use std::io::BufRead as _;
        use std::process::Stdio;

        // 等子进程自己输出一行再读：exec 刚返回时内核可能还没填好它的环境。
        let mut child = std::process::Command::new("sh")
            .args(["-c", "echo ready; read _"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .env("CODEX_HOME", "/home/u/.berth-codex-session-1-2")
            .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:1")
            .env("BERTH_LAUNCH_ENV", r#"{"ANTHROPIC_BASE_URL":["http://127.0.0.1:1",null]}"#)
            .env("BERTH_PANE", "%9")
            .env("KEEP", "1")
            .spawn()
            .expect("spawn requester");
        let mut ready = String::new();
        std::io::BufReader::new(child.stdout.take().expect("stdout"))
            .read_line(&mut ready)
            .expect("requester ready");
        let raw = new_session_raw_client_environment(child.id());
        let display = new_session_client_environment(child.id(), None);
        let _ = child.kill();
        let _ = child.wait();
        let raw = raw.expect("raw environment");
        let display = display.expect("snapshot").expect("snapshot");
        for name in ["CODEX_HOME", "ANTHROPIC_BASE_URL", "BERTH_LAUNCH_ENV", "BERTH_PANE"] {
            assert!(!raw.iter().any(|(key, _)| key == name), "{name}");
            assert!(!display.contains_key(name), "{name}");
        }
        assert!(raw.iter().any(|(key, _)| key == "KEEP"));
        assert_eq!(display.get("KEEP").map(String::as_str), Some("1"));
    }
}
