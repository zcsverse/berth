//! Locate and launch the desktop GUI binary when the control socket is down.
//! 没有显示器时直接以当前 `berth` 二进制拉起 `berth serve` 无头宿主。

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use berth_term_ipc::{connect_blocking, endpoint_for_label, LocalEndpoint};

const GUI_BINARY_ENV: &str = "BERTH_GUI_BINARY";
const LAUNCH_TIMEOUT_ENV: &str = "BERTH_GUI_LAUNCH_TIMEOUT_MS";
const DEFAULT_LAUNCH_TIMEOUT: Duration = Duration::from_secs(15);
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const PROBE_TIMEOUT: Duration = Duration::from_millis(200);

/// Attempts to start the GUI and wait until its control socket answers.
///
/// `deadline` 让 `open --wait` 的总预算覆盖拉起阶段；`None` 时沿用
/// `BERTH_GUI_LAUNCH_TIMEOUT_MS`（父契约 §5：无命令行覆盖时继续生效）。
/// Returns `Ok(true)` when the GUI is up (either newly launched or racing
/// with another launcher), `Ok(false)` only when the socket never became
/// reachable. Failures to even try (no binary, no display) are `Err` with a
/// user-facing message.
pub(crate) fn try_launch_gui(deadline: Option<Instant>) -> Result<bool, String> {
    if !display_available() {
        spawn_headless_host()?;
    } else {
        let binary = locate_gui_binary()
            .ok_or("cannot find the Berth desktop binary; set BERTH_GUI_BINARY or install Berth")?;
        spawn_detached(&binary, &[])?;
    }

    let endpoint = match endpoint_for_label("gui") {
        Ok(endpoint) => endpoint,
        Err(error) => return Err(format!("cannot resolve GUI endpoint: {error}")),
    };
    let deadline = deadline.unwrap_or_else(|| Instant::now() + launch_timeout());
    while Instant::now() < deadline {
        if connect_blocking(&endpoint, PROBE_TIMEOUT).is_ok() {
            return Ok(true);
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    Ok(false)
}

/// 无显示器环境下拉起无头宿主：
/// - 启用 `serve` feature 时直接用当前可执行文件拉起 `berth serve`；
/// - 关闭 `serve` feature（轻量纯 CLI 构建）时优雅回退到桌面端 `--headless`。
/// 不阻塞等待 GUI 控制面 socket（调用方如 `node/tunnel` 自行轮询 `remote.sock`）。
pub(crate) fn spawn_headless_host() -> Result<(), String> {
    #[cfg(feature = "serve")]
    {
        let exe = std::env::current_exe()
            .map_err(|error| format!("cannot locate current berth binary: {error}"))?;
        spawn_detached(&exe, &["serve"])
    }
    #[cfg(not(feature = "serve"))]
    {
        let binary = locate_gui_binary().ok_or(
            "cannot find the Berth desktop binary; set BERTH_GUI_BINARY or rebuild berth-cli with the `serve` feature",
        )?;
        spawn_detached(&binary, &["--headless"])
    }
}

/// 按优先级定位桌面端可执行文件：
/// `BERTH_GUI_BINARY` → Electron 打包目录 → 平台默认安装路径 → 同目录旧版 `berth-gui` → `APPIMAGE` / `PATH`。
fn locate_gui_binary() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(GUI_BINARY_ENV).filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(path));
    }
    if let Ok(exe) = std::env::current_exe() {
        let resolved = std::fs::canonicalize(&exe).unwrap_or_else(|_| exe.clone());
        if let Some(found) = gui_candidates_for_cli(&resolved)
            .into_iter()
            .find(|path| path.is_file())
        {
            return Some(found);
        }
        if resolved != exe {
            if let Some(found) = gui_candidates_for_cli(&exe)
                .into_iter()
                .find(|path| path.is_file())
            {
                return Some(found);
            }
        }
    }
    if let Some(appimage) = std::env::var_os("APPIMAGE")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
    {
        return Some(appimage);
    }
    #[cfg(target_os = "linux")]
    if let Some(found) = find_in_path("berth-gui") {
        return Some(found);
    }
    None
}

/// 没有显示器时是否具备拉起无头宿主的能力。
pub(crate) fn can_launch_host() -> bool {
    if display_available() {
        return false;
    }
    #[cfg(feature = "serve")]
    {
        std::env::current_exe().is_ok()
    }
    #[cfg(not(feature = "serve"))]
    {
        locate_gui_binary().is_some()
    }
}

/// 根据 CLI 路径生成当前平台的桌面端候选路径列表（按优先级排序）。
fn gui_candidates_for_cli(cli: &std::path::Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut push_unique = |path: PathBuf| {
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    };

    #[cfg(target_os = "macos")]
    {
        // 打包后 berth-cli 在 Berth.app/Contents/Resources/bin/，GUI 在 Berth.app/Contents/MacOS/Berth
        if let Some(contents_dir) = cli.ancestors().nth(3) {
            push_unique(contents_dir.join("MacOS").join("Berth"));
        }
        push_unique(PathBuf::from("/Applications/Berth.app/Contents/MacOS/Berth"));
    }

    #[cfg(target_os = "linux")]
    {
        // 打包后 berth-cli 在 /opt/Berth/resources/bin/，GUI 在 /opt/Berth/berth
        if let Some(app_root) = cli.ancestors().nth(3) {
            push_unique(app_root.join("berth"));
        }
        push_unique(PathBuf::from("/opt/Berth/berth"));
    }

    #[cfg(windows)]
    {
        // 打包后 berth-cli 在 <InstallDir>\resources\bin\，GUI 在 <InstallDir>\Berth.exe
        if let Some(app_root) = cli.ancestors().nth(3) {
            push_unique(app_root.join("Berth.exe"));
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        if let Some(app_root) = cli.ancestors().nth(3) {
            push_unique(app_root.join("berth"));
        }
    }

    // 兼容旧版同级 berth-gui 可执行文件
    push_unique(sibling_gui(cli));
    candidates
}

fn sibling_gui(cli: &std::path::Path) -> PathBuf {
    cli.with_file_name(if cfg!(windows) {
        "berth-gui.exe"
    } else {
        "berth-gui"
    })
}

#[cfg(target_os = "linux")]
fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

/// Linux 无 X11/Wayland 时不可能启动桌面进程；macOS/Windows 桌面会话由
/// 系统显示服务保证，不依赖 DISPLAY（父契约 A6）。
fn display_available() -> bool {
    #[cfg(target_os = "linux")]
    {
        linux_has_display(
            std::env::var_os("DISPLAY").as_deref(),
            std::env::var_os("WAYLAND_DISPLAY").as_deref(),
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

/// 空/缺失的 DISPLAY 与 WAYLAND_DISPLAY 都视作无显示。
#[cfg(target_os = "linux")]
fn linux_has_display(display: Option<&std::ffi::OsStr>, wayland: Option<&std::ffi::OsStr>) -> bool {
    let present = |value: Option<&std::ffi::OsStr>| value.is_some_and(|v| !v.is_empty());
    present(display) || present(wayland)
}

fn spawn_detached(binary: &std::path::Path, args: &[&str]) -> Result<(), String> {
    let mut command = Command::new(binary);
    command.args(args);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // 脱离父进程组，CLI 退出不能带走 GUI。
        command.process_group(0);
    }
    command
        .spawn()
        .map(|mut child| {
            // 常驻的 `berth node serve` 也会拉起宿主：子进程退出（如重复的无界面宿主让出）时要回收，
            // 否则留下僵尸；CLI 先退出则由 init 接管。
            std::thread::spawn(move || child.wait());
        })
        .map_err(|error| format!("failed to start '{}': {error}", binary.display()))
}

fn launch_timeout() -> Duration {
    parse_launch_timeout(std::env::var(LAUNCH_TIMEOUT_ENV).ok().as_deref())
}

/// 解析 `BERTH_GUI_LAUNCH_TIMEOUT_MS`；无效值回退默认 15 s。
fn parse_launch_timeout(raw: Option<&str>) -> Duration {
    raw.and_then(|value| value.parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_LAUNCH_TIMEOUT)
}

/// doctor 用的 GUI socket 探测（只探测，不拉起）。
pub(crate) fn probe_gui_socket(cli_override: Option<&OsString>) -> String {
    let endpoint: LocalEndpoint = match crate::gui_client::resolve_gui_endpoint(cli_override) {
        Ok(endpoint) => endpoint,
        Err(error) => return format!("invalid: {error}"),
    };
    let display = {
        #[cfg(windows)]
        {
            endpoint.as_pipe_name().to_string_lossy().into_owned()
        }
        #[cfg(not(windows))]
        {
            endpoint.as_path().display().to_string()
        }
    };
    match connect_blocking(&endpoint, PROBE_TIMEOUT) {
        Ok(_) => format!("gui socket: {display} (reachable)"),
        Err(error) => format!("gui socket: {display} (unreachable: {error})"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_timeout_parsing_covers_default_invalid_and_override() {
        assert_eq!(parse_launch_timeout(None), Duration::from_secs(15));
        assert_eq!(
            parse_launch_timeout(Some("250")),
            Duration::from_millis(250)
        );
        // 无效值回退默认，而不是失败。
        assert_eq!(parse_launch_timeout(Some("soon")), Duration::from_secs(15));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_display_detection_treats_empty_as_missing() {
        use std::ffi::OsStr;
        assert!(linux_has_display(Some(OsStr::new(":0")), None));
        assert!(linux_has_display(None, Some(OsStr::new("wayland-0"))));
        assert!(!linux_has_display(
            Some(OsStr::new("")),
            Some(OsStr::new(""))
        ));
        assert!(!linux_has_display(None, None));
    }

    #[test]
    fn sibling_gui_matches_platform_name() {
        let cli = PathBuf::from("/opt/berth/bin/berth");
        let gui = sibling_gui(&cli);
        if cfg!(windows) {
            assert_eq!(gui, PathBuf::from("/opt/berth/bin/berth-gui.exe"));
        } else {
            assert_eq!(gui, PathBuf::from("/opt/berth/bin/berth-gui"));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_candidates_prefer_bundle_then_applications() {
        let cli = PathBuf::from("/Users/dev/Berth.app/Contents/Resources/bin/berth");
        let candidates = gui_candidates_for_cli(&cli);
        assert_eq!(
            candidates,
            vec![
                PathBuf::from("/Users/dev/Berth.app/Contents/MacOS/Berth"),
                PathBuf::from("/Applications/Berth.app/Contents/MacOS/Berth"),
                PathBuf::from("/Users/dev/Berth.app/Contents/Resources/bin/berth-gui"),
            ]
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_candidates_prefer_electron_root_then_opt_then_sibling() {
        let cli = PathBuf::from("/home/dev/Berth/resources/bin/berth");
        let candidates = gui_candidates_for_cli(&cli);
        assert_eq!(
            candidates,
            vec![
                PathBuf::from("/home/dev/Berth/berth"),
                PathBuf::from("/opt/Berth/berth"),
                PathBuf::from("/home/dev/Berth/resources/bin/berth-gui"),
            ]
        );

        // 在 /opt/Berth 下时不重复添加 /opt/Berth/berth
        let opt_cli = PathBuf::from("/opt/Berth/resources/bin/berth");
        let opt_candidates = gui_candidates_for_cli(&opt_cli);
        assert_eq!(
            opt_candidates,
            vec![
                PathBuf::from("/opt/Berth/berth"),
                PathBuf::from("/opt/Berth/resources/bin/berth-gui"),
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_candidates_prefer_electron_root_then_sibling() {
        let cli = PathBuf::from(r"C:\Program Files\Berth\resources\bin\berth.exe");
        let candidates = gui_candidates_for_cli(&cli);
        assert_eq!(
            candidates,
            vec![
                PathBuf::from(r"C:\Program Files\Berth\Berth.exe"),
                PathBuf::from(r"C:\Program Files\Berth\resources\bin\berth-gui.exe"),
            ]
        );
    }
}
