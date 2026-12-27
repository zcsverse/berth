//! `berth service`：将 `berth serve` 注册为系统常驻用户服务（Linux `systemd --user` / macOS `launchd`）。
//! 自动捕获用户 login shell 的 `PATH` 等基础环境，并检测 Linux `loginctl linger` 状态与单宿主锁冲突。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use clap::Subcommand;

use crate::CliError;

#[derive(Subcommand, Debug)]
pub(crate) enum ServiceCommand {
    /// 安装并启动常驻用户服务（开机/登录后自动运行）。
    Install,
    /// 启动常驻服务。
    Start,
    /// 停止常驻服务。
    Stop,
    /// 重启本机全部运行中的 Berth 常驻服务（`serve` / `node` / `hub`，不动 `berth-termd`）。
    Restart,
    /// 查看服务状态、linger 状态与单宿主锁状态。
    Status,
    /// 查看服务最近日志。
    Logs {
        /// 显示最近多少行日志（默认 80）。
        #[arg(short = 'n', long, default_value_t = 80)]
        lines: usize,
        /// 持续跟踪实时日志。
        #[arg(short = 'f', long)]
        follow: bool,
    },
    /// 停止并卸载常驻用户服务。
    Uninstall,
}

pub(crate) fn run(command: ServiceCommand) -> Result<(), CliError> {
    match command {
        ServiceCommand::Install => install(),
        ServiceCommand::Start => start(),
        ServiceCommand::Stop => stop(),
        ServiceCommand::Restart => restart(),
        ServiceCommand::Status => status(),
        ServiceCommand::Logs { lines, follow } => logs(lines, follow),
        ServiceCommand::Uninstall => uninstall(),
    }
}

/// 捕获用户 login shell 的 `PATH`（回退到当前进程 `PATH`），写入服务配置避免找不到 `node`/`cargo`/`claude`。
pub(crate) fn capture_login_path() -> String {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_owned());
        if let Ok(output) = Command::new(&shell)
            .args(["-lc", "printf '%s' \"$PATH\""])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if output.status.success() {
                let path = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                if !path.is_empty() {
                    return path;
                }
            }
        }
    }
    std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".to_owned())
}

fn current_berth_exe() -> Result<PathBuf, CliError> {
    std::env::current_exe().map_err(|e| CliError::user(format!("cannot locate berth binary: {e}")))
}

fn home_dir() -> Result<PathBuf, CliError> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| CliError::user("HOME environment variable is not set"))
}

/// 检测 Linux `systemd --user` 的 linger 状态（退出 SSH 后服务是否继续存活）。
#[cfg(target_os = "linux")]
pub(crate) fn check_linger_enabled() -> Option<bool> {
    let user = std::env::var("USER").ok()?;
    let output = Command::new("loginctl")
        .args(["show-user", &user, "-p", "Linger", "--value"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&output.stdout).trim().to_ascii_lowercase();
    Some(val == "yes")
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn check_linger_enabled() -> Option<bool> {
    None
}

/// 生成 Linux systemd user unit 内容。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn render_systemd_unit(exe: &std::path::Path, login_path: &str) -> String {
    let exe = exe.display();
    let escaped_path = login_path.replace('"', "\\\"");
    format!(
        "[Unit]\n\
         Description=Berth Headless Host\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         ExecStart=\"{exe}\" serve\n\
         Environment=\"PATH={escaped_path}\"\n\
         Restart=on-failure\n\
         RestartSec=3\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

/// 生成 macOS LaunchAgent plist 内容。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn render_launchd_plist(
    exe: &std::path::Path,
    login_path: &str,
    log_path: &std::path::Path,
) -> String {
    let exe = xml_escape(&exe.display().to_string());
    let path = xml_escape(login_path);
    let log = xml_escape(&log_path.display().to_string());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
           <key>Label</key>\n\
           <string>com.berth.serve</string>\n\
           <key>ProgramArguments</key>\n\
           <array>\n\
             <string>{exe}</string>\n\
             <string>serve</string>\n\
           </array>\n\
           <key>EnvironmentVariables</key>\n\
           <dict>\n\
             <key>PATH</key>\n\
             <string>{path}</string>\n\
           </dict>\n\
           <key>RunAtLoad</key>\n\
           <true/>\n\
           <key>KeepAlive</key>\n\
           <dict>\n\
             <key>SuccessfulExit</key>\n\
             <false/>\n\
           </dict>\n\
           <key>StandardOutPath</key>\n\
           <string>{log}</string>\n\
           <key>StandardErrorPath</key>\n\
           <string>{log}</string>\n\
         </dict>\n\
         </plist>\n"
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn run_cmd(program: &str, args: &[&str]) -> Result<(), CliError> {
    let status = Command::new(program)
        .args(args)
        .status()
        .map_err(|e| CliError::user(format!("failed to execute `{program}`: {e}")))?;
    if !status.success() {
        return Err(CliError::user(format!(
            "`{program} {}` exited with status {status}",
            args.join(" ")
        )));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
const SYSTEMD_UNIT_NAME: &str = "berth-serve.service";

#[cfg(target_os = "linux")]
fn systemd_unit_path() -> Result<PathBuf, CliError> {
    Ok(home_dir()?
        .join(".config/systemd/user")
        .join(SYSTEMD_UNIT_NAME))
}

#[cfg(target_os = "macos")]
fn launchd_plist_path() -> Result<PathBuf, CliError> {
    Ok(home_dir()?.join("Library/LaunchAgents/com.berth.serve.plist"))
}

#[cfg(target_os = "macos")]
fn launchd_log_path() -> Result<PathBuf, CliError> {
    Ok(home_dir()?.join("Library/Logs/berth-serve.log"))
}

#[cfg(target_os = "linux")]
pub(crate) fn install() -> Result<(), CliError> {
    let exe = current_berth_exe()?;
    let login_path = capture_login_path();
    let unit_path = systemd_unit_path()?;
    if let Some(parent) = unit_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| CliError::user(format!("create {}: {e}", parent.display())))?;
    }
    let content = render_systemd_unit(&exe, &login_path);
    std::fs::write(&unit_path, content)
        .map_err(|e| CliError::user(format!("write {}: {e}", unit_path.display())))?;
    println!("Installed unit: {}", unit_path.display());

    run_cmd("systemctl", &["--user", "daemon-reload"])?;
    run_cmd("systemctl", &["--user", "enable", "--now", SYSTEMD_UNIT_NAME])?;
    println!("Service `{SYSTEMD_UNIT_NAME}` enabled and started.");

    if check_linger_enabled() == Some(false) {
        let user = std::env::var("USER").unwrap_or_else(|_| "$USER".to_owned());
        println!(
            "\nNote: user linger is disabled, so the service may stop after SSH logout.\n\
             Run: sudo loginctl enable-linger {user}"
        );
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn install() -> Result<(), CliError> {
    let exe = current_berth_exe()?;
    let login_path = capture_login_path();
    let plist_path = launchd_plist_path()?;
    let log_path = launchd_log_path()?;
    if let Some(parent) = plist_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| CliError::user(format!("create {}: {e}", parent.display())))?;
    }
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let content = render_launchd_plist(&exe, &login_path, &log_path);
    std::fs::write(&plist_path, content)
        .map_err(|e| CliError::user(format!("write {}: {e}", plist_path.display())))?;
    println!("Installed LaunchAgent: {}", plist_path.display());
    let uid = unsafe { libc::getuid() };
    let domain = format!("gui/{uid}");
    let plist_str = plist_path.to_string_lossy().into_owned();
    let _ = Command::new("launchctl")
        .args(["bootout", &domain, &plist_str])
        .status();
    run_cmd("launchctl", &["bootstrap", &domain, &plist_str])?;
    println!("Service `com.berth.serve` loaded and started.");
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn install() -> Result<(), CliError> {
    Err(CliError::user(
        "`berth service` is supported on Linux (systemd --user) and macOS (launchd).",
    ))
}

#[cfg(target_os = "linux")]
fn start() -> Result<(), CliError> {
    run_cmd("systemctl", &["--user", "start", SYSTEMD_UNIT_NAME])
}

#[cfg(target_os = "macos")]
fn start() -> Result<(), CliError> {
    let uid = unsafe { libc::getuid() };
    let target = format!("gui/{uid}/com.berth.serve");
    run_cmd("launchctl", &["kickstart", "-k", &target])
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn start() -> Result<(), CliError> {
    install()
}

#[cfg(target_os = "linux")]
fn stop() -> Result<(), CliError> {
    run_cmd("systemctl", &["--user", "stop", SYSTEMD_UNIT_NAME])
}

#[cfg(target_os = "macos")]
fn stop() -> Result<(), CliError> {
    let uid = unsafe { libc::getuid() };
    let domain = format!("gui/{uid}");
    let plist = launchd_plist_path()?.to_string_lossy().into_owned();
    run_cmd("launchctl", &["bootout", &domain, &plist])
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn stop() -> Result<(), CliError> {
    install()
}

#[cfg(target_os = "linux")]
fn restart() -> Result<(), CliError> {
    let installed = systemd_unit_path().is_ok_and(|path| path.exists());
    crate::self_update::restart_all_services(SYSTEMD_UNIT_NAME, installed)
}

#[cfg(target_os = "macos")]
fn restart() -> Result<(), CliError> {
    let restarted = crate::self_update::restart_active_launchd_services();
    if restarted.contains(&"com.berth.serve") || !(launchd_plist_path()?.exists() || restarted.is_empty()) {
        return Ok(());
    }
    start()
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn restart() -> Result<(), CliError> {
    install()
}

#[cfg(target_os = "linux")]
fn status() -> Result<(), CliError> {
    let _ = Command::new("systemctl")
        .args(["--user", "status", "--no-pager", SYSTEMD_UNIT_NAME])
        .status();
    if let Some(linger) = check_linger_enabled() {
        println!(
            "User linger: {}",
            if linger {
                "enabled"
            } else {
                "disabled (run `sudo loginctl enable-linger $USER`)"
            }
        );
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn status() -> Result<(), CliError> {
    let uid = unsafe { libc::getuid() };
    let target = format!("gui/{uid}/com.berth.serve");
    let _ = Command::new("launchctl").args(["print", &target]).status();
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn status() -> Result<(), CliError> {
    install()
}

#[cfg(target_os = "linux")]
fn logs(lines: usize, follow: bool) -> Result<(), CliError> {
    let n = lines.to_string();
    let mut args = vec!["--user", "-u", SYSTEMD_UNIT_NAME, "-n", &n, "--no-pager"];
    if follow {
        args.push("-f");
    }
    run_cmd("journalctl", &args)
}

#[cfg(target_os = "macos")]
fn logs(lines: usize, follow: bool) -> Result<(), CliError> {
    let log_path = launchd_log_path()?;
    let log_str = log_path.to_string_lossy().into_owned();
    let n = lines.to_string();
    let mut args = vec!["-n", &n];
    if follow {
        args.push("-f");
    }
    args.push(&log_str);
    run_cmd("tail", &args)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn logs(_lines: usize, _follow: bool) -> Result<(), CliError> {
    install()
}

#[cfg(target_os = "linux")]
fn uninstall() -> Result<(), CliError> {
    let _ = Command::new("systemctl")
        .args(["--user", "disable", "--now", SYSTEMD_UNIT_NAME])
        .status();
    let unit_path = systemd_unit_path()?;
    if unit_path.exists() {
        std::fs::remove_file(&unit_path)
            .map_err(|e| CliError::user(format!("remove {}: {e}", unit_path.display())))?;
    }
    let _ = Command::new("systemctl")
        .args(["--user", "daemon-reload"])
        .status();
    println!("Uninstalled service `{SYSTEMD_UNIT_NAME}`.");
    Ok(())
}

#[cfg(target_os = "macos")]
fn uninstall() -> Result<(), CliError> {
    let _ = stop();
    let plist_path = launchd_plist_path()?;
    if plist_path.exists() {
        std::fs::remove_file(&plist_path)
            .map_err(|e| CliError::user(format!("remove {}: {e}", plist_path.display())))?;
    }
    println!("Uninstalled service `com.berth.serve`.");
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn uninstall() -> Result<(), CliError> {
    install()
}

/// `berth doctor` 的部署检查：只列出有问题的项。
pub(crate) fn deployment_check() -> Vec<String> {
    #[allow(unused_mut)]
    let mut problems: Vec<String> = std::env::current_exe()
        .ok()
        .and_then(|exe| loader_problem(&exe))
        .into_iter()
        .collect();
    #[cfg(target_os = "linux")]
    problems.extend(node_serve_units());
    problems
}

/// 经动态加载器启动（`ld-linux-*.so berth …`）时 `current_exe` 是加载器：拉起宿主、找内嵌 termd 都落到加载器上。
fn loader_problem(exe: &Path) -> Option<String> {
    let name = exe.file_name()?.to_str()?;
    name.starts_with("ld-").then(|| {
        format!(
            "berth runs through the dynamic loader {}: `berth serve` and the terminal daemon cannot be \
             launched; install a berth binary built for this system's glibc (the berth-headless release asset)",
            exe.display()
        )
    })
}

/// 常驻的 `berth node serve` 空闲 10 分钟后正常退出，服务管理器重启它时连带杀掉它拉起的宿主与终端；
/// 常驻的应是 `berth serve`（`berth service install`）。
#[cfg(target_os = "linux")]
fn node_serve_units() -> Vec<String> {
    let mut dirs = vec![PathBuf::from("/etc/systemd/system")];
    if let Ok(home) = home_dir() {
        dirs.push(home.join(".config/systemd/user"));
    }
    let mut units: Vec<PathBuf> = dirs
        .iter()
        .filter_map(|dir| std::fs::read_dir(dir).ok())
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "service"))
        .filter(|path| std::fs::read_to_string(path).is_ok_and(|unit| runs_node_serve(&unit)))
        .collect();
    units.sort();
    units
        .into_iter()
        .map(|path| {
            format!(
                "{} keeps `berth node serve` running: it exits after 10 idle minutes and the restart kills \
                 the host and its terminals; run `berth serve` instead (`berth service install`)",
                path.display()
            )
        })
        .collect()
}

#[cfg(any(target_os = "linux", test))]
fn runs_node_serve(unit: &str) -> bool {
    unit.lines().any(|line| {
        let line = line.trim();
        line.starts_with("ExecStart=")
            && line
                .split_whitespace()
                .collect::<Vec<_>>()
                .windows(2)
                .any(|w| w == ["node", "serve"])
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_loader_launch_and_resident_node_serve() {
        assert!(
            loader_problem(Path::new("/opt/berth-node/runtime/ld-linux-x86-64.so.2")).is_some()
        );
        assert!(loader_problem(Path::new("/usr/local/bin/berth")).is_none());
        assert!(runs_node_serve(
            "[Service]\nExecStart=/usr/local/bin/berth-cli node serve\n"
        ));
        assert!(!runs_node_serve(
            "[Service]\nExecStart=\"/usr/local/bin/berth\" serve\n"
        ));
        assert!(!runs_node_serve("# ExecStart=berth node serve\n"));
    }

    #[test]
    fn renders_systemd_unit_with_path() {
        let unit = render_systemd_unit(Path::new("/home/u/.local/bin/berth"), "/home/u/.cargo/bin:/usr/bin");
        assert!(unit.contains("ExecStart=\"/home/u/.local/bin/berth\" serve"));
        assert!(unit.contains("Environment=\"PATH=/home/u/.cargo/bin:/usr/bin\""));
        assert!(unit.contains("Restart=on-failure"));
    }

    #[test]
    fn renders_launchd_plist_with_xml_escaping() {
        let plist = render_launchd_plist(
            Path::new("/usr/local/bin/berth"),
            "/opt/homebrew/bin:/usr/bin",
            Path::new("/tmp/berth.log"),
        );
        assert!(plist.contains("<string>com.berth.serve</string>"));
        assert!(plist.contains("<string>/opt/homebrew/bin:/usr/bin</string>"));
        assert!(plist.contains("<string>serve</string>"));
    }
}
