//! Berth 终端守护进程连接边界与伴生二进制解析。

use std::path::{Path, PathBuf};

use berth_term_sdk::berth::Terminal;

use super::terminal_manager::{terminal_error_from_sdk, TerminalSessionManager};
use crate::terminal::error::TerminalError;

impl TerminalSessionManager {
    /// 为管理通道或新 attachment 建立一条独立的异步 daemon 连接。
    /// daemon 按连接串行处理请求，因此管理操作按需短连接，避免 list 阻塞输入。
    pub(super) async fn connect_terminal(
        &self,
        start_daemon: bool,
        terminal_id: Option<&str>,
    ) -> Result<Terminal, TerminalError> {
        connect_terminal_for_operation(
            start_daemon,
            &self.inner.endpoint,
            self.inner.daemon_binary.clone(),
            terminal_id,
        )
        .await
    }
}

async fn connect_terminal_for_operation(
    start_daemon: bool,
    endpoint: &Path,
    daemon_binary: Option<PathBuf>,
    terminal_id: Option<&str>,
) -> Result<Terminal, TerminalError> {
    let builder = Terminal::builder().unix_socket(endpoint.to_path_buf());
    let result = if start_daemon {
        let daemon_binary = daemon_binary
            .filter(|path| path.is_file())
            .or_else(resolve_terminald_binary)
            .ok_or_else(|| {
                TerminalError::SpawnFailed(
                    "berth-cli (embedded terminal daemon) is not bundled beside the Berth runtime"
                        .to_string(),
                )
            })?;
        if !daemon_binary.is_file() {
            return Err(TerminalError::SpawnFailed(format!(
                "terminal daemon binary was not found at {}",
                daemon_binary.display()
            )));
        }
        #[cfg(unix)]
        {
            replace_stale_endpoint_daemon(endpoint, &daemon_binary).await;
        }
        builder
            .daemon_binary(daemon_binary)
            .connect_or_start()
            .await
    } else {
        builder.connect().await
    };

    result.map_err(|error| terminal_error_from_sdk(error, terminal_id))
}

/// 旧版独立守护进程（`berth-terminald` / `berth-termd`）可能仍占着 default socket，`connect_or_start`
/// 会直接加入，pane spawn 就走旧进程：结束它。
///
/// 程序文件已被替换的现役守护进程（刚升级过）默认留用——结束它会断开全部终端。只有握手表明协议
/// 确实不兼容时才结束；连不上、超时都不算。
#[cfg(unix)]
async fn replace_stale_endpoint_daemon(endpoint: &Path, expected_binary: &Path) {
    let scan = {
        let endpoint = endpoint.to_path_buf();
        let expected = expected_binary.to_path_buf();
        crate::rt::spawn_blocking(move || {
            let (legacy, replaced) = stale_endpoint_daemons(&endpoint, &expected);
            legacy.into_iter().for_each(terminate_pid);
            replaced
        })
    };
    let Ok(replaced) = scan.await else {
        return;
    };
    if replaced.is_empty() || !daemon_is_incompatible(endpoint).await {
        return;
    }
    tracing::warn!("[terminal] 升级前的终端守护进程协议不兼容，结束后重启：{replaced:?}");
    let _ = crate::rt::spawn_blocking(move || replaced.into_iter().for_each(terminate_pid)).await;
}

/// 占着 `endpoint` 的旧守护进程：（旧版独立进程，程序文件已被替换的现役进程）。
#[cfg(unix)]
fn stale_endpoint_daemons(endpoint: &Path, expected_binary: &Path) -> (Vec<u32>, Vec<u32>) {
    let expected_stem = expected_binary
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("berth-cli");
    let endpoint_text = endpoint.to_string_lossy();
    let self_pid = std::process::id();
    let (mut legacy, mut replaced) = (Vec::new(), Vec::new());
    for pid in unix_process_ids() {
        if pid == self_pid {
            continue;
        }
        let Some(cmdline) = proc_cmdline(pid) else {
            continue;
        };
        if !cmdline.contains(endpoint_text.as_ref()) || !is_terminal_daemon_command(&cmdline) {
            continue;
        }
        match daemon_exe_state(&proc_exe_link(pid).unwrap_or_default(), expected_stem) {
            DaemonExe::Current => {}
            DaemonExe::Legacy => legacy.push(pid),
            DaemonExe::Replaced => replaced.push(pid),
        }
    }
    (legacy, replaced)
}

/// 只有明确的「不支持」才算；传输错误可能只是一时的，不能据此结束带着终端的进程。
#[cfg(unix)]
async fn daemon_is_incompatible(endpoint: &Path) -> bool {
    let builder = Terminal::builder().unix_socket(endpoint.to_path_buf());
    let Ok(terminal) = builder.connect().await else {
        return false;
    };
    matches!(
        terminal.capabilities().await,
        Err(berth_term_sdk::berth::TerminalError::Unsupported { .. })
    )
}

/// 精准识别终端守护进程：新版按 `--__internal-daemon` 识别，避免误伤 `berth group watch`
/// 等普通长驻 CLI 进程；同时兼容升级前的 `berth-termd` / `berth-terminald`。
#[cfg(unix)]
fn is_terminal_daemon_command(cmdline: &str) -> bool {
    cmdline.contains("--__internal-daemon")
        || cmdline.contains("berth-termd")
        || cmdline.contains("berth-terminald")
}

#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum DaemonExe {
    Current,
    /// 合并进 `berth-cli` 之前的独立守护进程。
    Legacy,
    /// 现役守护进程，但程序文件已被删除或替换。
    Replaced,
}

#[cfg(unix)]
fn daemon_exe_state(exe_link: &str, expected_stem: &str) -> DaemonExe {
    const DELETED_SUFFIX: &str = " (deleted)";
    let deleted = exe_link.ends_with(DELETED_SUFFIX);
    let path = exe_link.trim_end_matches(DELETED_SUFFIX);
    let leaf = Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let stem = leaf.strip_suffix(".exe").unwrap_or(leaf);
    let expected_is_unified_cli = expected_stem == "berth-cli"
        || expected_stem == "berth"
        || expected_stem.starts_with("berth-cli-");
    let legacy = matches!(stem, "berth-terminald" | "berth-termd") && expected_is_unified_cli
        || stem == "berth-terminald" && expected_stem == "berth-termd";
    if legacy {
        return DaemonExe::Legacy;
    }
    let known = matches!(stem, "berth-cli" | "berth" | "berth-termd" | "berth-terminald")
        || stem.starts_with("berth-cli-");
    if deleted && known {
        DaemonExe::Replaced
    } else {
        DaemonExe::Current
    }
}

#[cfg(unix)]
fn unix_process_ids() -> Vec<u32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
        .collect()
}

#[cfg(unix)]
fn proc_cmdline(pid: u32) -> Option<String> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    Some(String::from_utf8_lossy(&raw).replace('\0', " "))
}

#[cfg(unix)]
fn proc_exe_link(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .map(|path| path.to_string_lossy().into_owned())
}

#[cfg(unix)]
fn terminate_pid(pid: u32) {
    let pid_text = pid.to_string();
    let _ = std::process::Command::new("kill")
        .args(["-TERM", &pid_text])
        .status();
    for _ in 0..25 {
        if !Path::new(&format!("/proc/{pid}")).exists() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &pid_text])
        .status();
}

/// 终端守护进程已内置进 `berth-cli`；仍保留 `BERTH_TERMINALD_PATH` 环境变量覆盖以便测试与调试。
pub(super) fn resolve_terminald_binary() -> Option<PathBuf> {
    resolve_companion_binary("berth-cli", Some("BERTH_TERMINALD_PATH"))
}

/// 与 GUI 同版本的 CLI：启动 Agent、`berth group` 的 GUI 回退用它。
pub fn resolve_cli_binary() -> Option<PathBuf> {
    resolve_companion_binary("berth-cli", None).map(prefer_product_command)
}

/// cargo 编出的 CLI 叫 `berth`，同目录的 `berth-cli` 只可能是以前暂存的旧版（开发态 Agent 会读不懂
/// 新配置，一启动就退出）；安装包里 `berth` 是 `berth-cli` 的别名。两种布局都以 `berth` 为准。
/// 守护进程不走这里：开发态每次编译都会替换 `berth`，换下的文件会让在跑的守护进程被当成旧版回收。
fn prefer_product_command(cli: PathBuf) -> PathBuf {
    let name = if cfg!(windows) { "berth.exe" } else { "berth" };
    which::which(cli.with_file_name(name)).unwrap_or(cli)
}

/// 只复用已存在的产品命令或 PATH shim，不把 berth-cli 冒充名为 berth 的入口。
pub(super) fn resolve_cli_command() -> Option<PathBuf> {
    let command_name = if cfg!(windows) { "berth.exe" } else { "berth" };
    // `tauri dev`（有 CARGO_MANIFEST_DIR）：先用本仓库刚 staging 的 berth；共享 target 目录与 PATH 上
    // 其他检出的 shim 可能是旧版，pane 里的 `berth` 会读不了 dev 库。
    std::env::var_os("CARGO_MANIFEST_DIR")
        .map(|manifest| PathBuf::from(manifest).join("binaries").join(command_name))
        .and_then(|command| which::which(command).ok())
        .or_else(|| {
            resolve_companion_binary("berth-cli", None)
                .and_then(|binary| binary.parent().map(|parent| parent.join(command_name)))
                .and_then(|command| which::which(command).ok())
        })
        .or_else(|| which::which("berth").ok())
}

fn resolve_companion_binary(binary_name: &str, override_env: Option<&str>) -> Option<PathBuf> {
    let current = std::env::current_exe().ok()?;
    resolve_companion_binary_from(binary_name, override_env, &current)
}

fn resolve_companion_binary_from(
    binary_name: &str,
    override_env: Option<&str>,
    current: &Path,
) -> Option<PathBuf> {
    let filename = if cfg!(windows) {
        format!("{binary_name}.exe")
    } else {
        binary_name.to_owned()
    };
    let sidecar_prefix = format!("{binary_name}-");
    let is_executable_file = |path: &Path| {
        let Ok(metadata) = std::fs::metadata(path) else {
            return false;
        };
        if !metadata.is_file() || metadata.len() == 0 {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            metadata.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        {
            true
        }
    };

    if let Some(path) = override_env.and_then(std::env::var_os).map(PathBuf::from) {
        if is_executable_file(&path) {
            return Some(path);
        }
    }

    // 统一 CLI 常以 `berth` 安装（无头宿主、发布的 headless 资产）：它自己就是 `berth-cli`。
    if current
        .file_stem()
        .and_then(|stem| stem.to_str())
        .is_some_and(|stem| {
            stem == binary_name || (binary_name == "berth-cli" && stem == "berth")
        })
    {
        return Some(current.to_path_buf());
    }

    let mut candidates = Vec::new();
    for ancestor in current.parent().into_iter().flat_map(Path::ancestors) {
        candidates.push(ancestor.join(&filename));
        candidates.push(ancestor.join("resources").join(&filename));
        candidates.push(ancestor.join("binaries").join(&filename));

        let sidecar_dir = ancestor.join("binaries");
        if let Ok(entries) = std::fs::read_dir(sidecar_dir) {
            let mut sidecars = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| {
                            name.starts_with(&sidecar_prefix)
                                && (cfg!(windows) && name.ends_with(".exe")
                                    || !cfg!(windows) && !name.ends_with(".exe"))
                        })
                })
                .collect::<Vec<_>>();
            sidecars.sort();
            candidates.extend(sidecars);
        }
    }

    // CEF 的 deb/rpm 打包把主程序放在 `<prefix>/share/<productName>/`，sidecar 仍在 `<prefix>/bin/`。
    // 只针对该布局查 `<prefix>/bin/`，避免祖先遍历到 `/` 时经 `/bin -> /usr/bin` 误命中系统正式版。
    let prefix_bin = current
        .parent()
        .and_then(Path::parent)
        .filter(|share_dir| share_dir.file_name().and_then(|name| name.to_str()) == Some("share"))
        .and_then(Path::parent)
        .map(|prefix| prefix.join("bin").join(&filename));
    if let Some(candidate) = prefix_bin {
        candidates.push(candidate);
    }

    let mut fallback_roots = Vec::new();
    if let Some(manifest) = std::env::var_os("CARGO_MANIFEST_DIR").map(PathBuf::from) {
        fallback_roots.push(manifest.clone());
        if let Some(parent) = manifest.parent() {
            fallback_roots.push(parent.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        fallback_roots.push(cwd.join("src-tauri"));
        fallback_roots.push(cwd);
    }
    for root in fallback_roots {
        candidates.push(root.join(&filename));
        candidates.push(root.join("target").join("debug").join(&filename));
        candidates.push(root.join("target").join("release").join(&filename));
        candidates.push(root.join("binaries").join(&filename));
        let sidecar_dir = root.join("binaries");
        if let Ok(entries) = std::fs::read_dir(sidecar_dir) {
            let mut sidecars = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| {
                            name.starts_with(&sidecar_prefix)
                                && (cfg!(windows) && name.ends_with(".exe")
                                    || !cfg!(windows) && !name.ends_with(".exe"))
                        })
                })
                .collect::<Vec<_>>();
            sidecars.sort();
            candidates.extend(sidecars);
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(&filename));
        }
    }

    candidates.into_iter().find(|path| is_executable_file(path))
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::resolve_companion_binary_from;
    #[cfg(unix)]
    use super::{daemon_exe_state, is_terminal_daemon_command, DaemonExe};

    fn write_executable(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create parent dir");
        }
        std::fs::write(path, b"#!/bin/sh\n").expect("write mock binary");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
                .expect("chmod mock binary");
        }
    }

    fn exe_name(stem: &str) -> String {
        if cfg!(windows) {
            format!("{stem}.exe")
        } else {
            stem.to_owned()
        }
    }

    #[cfg(unix)]
    #[test]
    fn daemon_exe_tells_legacy_replaced_and_current_apart() {
        for (exe, state) in [
            ("/usr/bin/berth-terminald", DaemonExe::Legacy),
            ("/usr/bin/berth-termd", DaemonExe::Legacy),
            ("/usr/bin/berth-termd (deleted)", DaemonExe::Legacy),
            ("/usr/bin/berth-cli (deleted)", DaemonExe::Replaced),
            ("/usr/bin/berth-cli", DaemonExe::Current),
        ] {
            assert_eq!(daemon_exe_state(exe, "berth-cli"), state, "{exe}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn terminal_daemon_cmdline_does_not_match_regular_cli_commands() {
        assert!(is_terminal_daemon_command(
            "/usr/bin/berth-cli --__internal-daemon /tmp/berth-1000/default"
        ));
        assert!(is_terminal_daemon_command(
            "/usr/bin/berth-termd /tmp/berth-1000/default"
        ));
        assert!(!is_terminal_daemon_command(
            "/usr/bin/berth-cli project demo group watch"
        ));
    }

    #[test]
    fn headless_berth_binary_is_its_own_cli() {
        let dir = tempfile::tempdir().expect("tempdir");
        let berth = dir.path().join("usr/local/bin").join(exe_name("berth"));
        write_executable(&berth);

        assert_eq!(
            resolve_companion_binary_from("berth-cli", None, &berth),
            Some(berth)
        );
    }

    #[test]
    fn stale_staged_cli_never_wins_over_the_built_command() {
        let dir = tempfile::tempdir().expect("tempdir");
        let debug = dir.path().join("target/debug");
        let staged = debug.join(exe_name("berth-cli"));
        write_executable(&staged);
        assert_eq!(super::prefer_product_command(staged.clone()), staged);

        let built = debug.join(exe_name("berth"));
        write_executable(&built);
        assert_eq!(super::prefer_product_command(staged), built);
    }

    #[test]
    fn resolves_cef_deb_rpm_layout_sidecar_under_prefix_bin() {
        let dir = tempfile::tempdir().expect("tempdir");
        let gui = dir.path().join("usr/share/berth").join(exe_name("berth-gui"));
        let cli = dir.path().join("usr/bin").join(exe_name("berth-cli"));
        write_executable(&gui);
        write_executable(&cli);

        assert_eq!(
            resolve_companion_binary_from("berth-cli", None, &gui),
            Some(cli)
        );
    }

    #[test]
    fn keeps_sibling_priority_over_prefix_bin() {
        let dir = tempfile::tempdir().expect("tempdir");
        let gui = dir.path().join("usr/share/berth").join(exe_name("berth-gui"));
        let sibling = dir
            .path()
            .join("usr/share/berth")
            .join(exe_name("berth-cli"));
        let prefix_bin = dir.path().join("usr/bin").join(exe_name("berth-cli"));
        write_executable(&gui);
        write_executable(&sibling);
        write_executable(&prefix_bin);

        assert_eq!(
            resolve_companion_binary_from("berth-cli", None, &gui),
            Some(sibling)
        );
    }

    #[test]
    fn does_not_probe_bin_outside_share_layout() {
        let dir = tempfile::tempdir().expect("tempdir");
        let gui = dir
            .path()
            .join("target/debug")
            .join(exe_name("berth-gui"));
        let unrelated_bin = dir
            .path()
            .join("bin")
            .join(exe_name("berth-sidecar-nonexistent-test"));
        write_executable(&gui);
        write_executable(&unrelated_bin);

        let resolved: Option<PathBuf> =
            resolve_companion_binary_from("berth-sidecar-nonexistent-test", None, &gui);
        assert_eq!(resolved, None);
    }
}
