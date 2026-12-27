//! 运维请求：节点调本机 `berth` CLI 取服务日志、重启常驻服务、自升级。
//!
//! 组网设备没有 ssh 地址，这些操作只能经节点通道；CLI 节点与宿主 mesh 入站共用这一份。

use std::process::Stdio;
use std::time::Duration;

use super::{answer, Answer};
use crate::api::ApiError;

const LOGS_TIMEOUT: Duration = Duration::from_secs(20);
/// 慢网络要下很久；超时后设备上的下载仍会继续，再次升级会接上。
const UPDATE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// 调用方等升级回复的上限：比节点自己的上限略长，先收到节点报的错。
pub const UPDATE_REPLY_TIMEOUT: Duration = Duration::from_secs(15 * 60 + 10);
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);

/// `berth service logs`，没有常驻服务时退回 `~/.berth/logs`（与 ssh 路径同一条命令）。
pub(super) async fn logs(lines: u32) -> Answer {
    let lines = lines.clamp(10, 2000);
    let logs = run(
        &format!(
            "\"$b\" service logs -n {lines} 2>&1 || tail -n {lines} \"$HOME\"/.berth/logs/*.log 2>&1 || true"
        ),
        LOGS_TIMEOUT,
    )
    .await?;
    answer(Ok(serde_json::json!({ "logs": logs })))
}

/// 先确认找得到 berth，再在后台重启：重启会结束当前进程，回复要先发出去。
pub(super) async fn restart() -> Answer {
    run(":", RESOLVE_TIMEOUT).await?;
    detach("\"$b\" service restart")?;
    answer(Ok(serde_json::json!({ "ok": true, "output": "" })))
}

/// 升级不重启，回复输出后再在后台重启本机常驻服务（没装时重启失败无害）。
pub(super) async fn self_update(version: Option<String>) -> Answer {
    let version = match version.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        Some(v) if v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-')) => {
            format!(" --version {v}")
        }
        Some(_) => return Err(ApiError::new("invalid", "invalid version")),
        None => String::new(),
    };
    let berth = run("printf %s \"$b\"", RESOLVE_TIMEOUT).await?;
    if is_desktop_cli(&berth) {
        return Err(ApiError::new("unsupported", "device.desktopInstall"));
    }
    let output = run(
        &format!("\"$b\" self-update --no-restart{version} 2>&1"),
        UPDATE_TIMEOUT,
    )
    .await?;
    detach("\"$b\" service restart")?;
    answer(Ok(serde_json::json!({ "ok": true, "output": output.trim() })))
}

/// 桌面安装包里的 CLI：跟着 App 走，`self-update` 会把它换成无头二进制，只能由 App 自己的更新升级。
pub fn is_desktop_cli(path: &str) -> bool {
    path.contains(".app/") || path == "/usr/bin/berth-cli"
}

/// 包一层 sh：先按 ssh 探测同一份候选找本机 berth 记作 `$b`，再执行 `action`。
fn script(action: &str) -> String {
    let candidates = crate::client::BERTH_CANDIDATES
        .iter()
        .map(|path| format!("\"{path}\""))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "b=; for c in {candidates} \"$(command -v berth)\"; do [ -n \"$c\" ] && [ -x \"$c\" ] && {{ b=$c; break; }}; done; \
         [ -n \"$b\" ] || {{ echo 'berth CLI not found' >&2; exit 127; }}; {action}"
    )
}

fn command(action: &str) -> Result<tokio::process::Command, ApiError> {
    if !cfg!(unix) {
        return Err(ApiError::new("unsupported", "maintenance needs a POSIX shell"));
    }
    let mut command = tokio::process::Command::new("sh");
    command.arg("-c").arg(script(action)).stdin(Stdio::null());
    Ok(command)
}

async fn run(action: &str, timeout: Duration) -> Result<String, ApiError> {
    let child = command(action)?.kill_on_drop(true).output();
    let output = tokio::time::timeout(timeout, child)
        .await
        .map_err(|_| ApiError::new("timeout", "command timed out"))?
        .map_err(|error| ApiError::new("internal", error.to_string()))?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    if !output.status.success() {
        let reason = text.lines().map(str::trim).rfind(|line| !line.is_empty());
        return Err(ApiError::new("internal", reason.unwrap_or("command failed")));
    }
    Ok(text)
}

fn detach(action: &str) -> Result<(), ApiError> {
    let mut child = command(&format!("sleep 1; {action} >/dev/null 2>&1"))?
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| ApiError::new("internal", error.to_string()))?;
    // 收尸：重启失败（没装常驻服务）时进程还在，不留僵尸。
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn desktop_cli_is_never_self_updated() {
        assert!(is_desktop_cli("/Applications/Berth.app/Contents/MacOS/berth-cli"));
        assert!(is_desktop_cli("/usr/bin/berth-cli"));
        assert!(!is_desktop_cli("/home/u/.local/bin/berth"));
    }

    #[tokio::test]
    async fn script_runs_action_with_resolved_berth() {
        // `$HOME/.local/bin/berth` 是第一候选：action 拿到它的路径。
        let dir = std::env::temp_dir().join(format!("berth-maintain-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".local/bin")).unwrap();
        let fake = dir.join(".local/bin/berth");
        std::fs::write(&fake, "#!/bin/sh\necho fake \"$@\"\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let out = tokio::process::Command::new("sh")
            .arg("-c")
            .arg(script("\"$b\" service logs -n 10"))
            .env("HOME", &dir)
            .output()
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "fake service logs -n 10\n");
        let _ = std::fs::remove_dir_all(dir);
    }
}
