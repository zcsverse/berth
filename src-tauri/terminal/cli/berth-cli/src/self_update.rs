//! `berth self-update`：单二进制原子升级并校验 SHA256。
//! 升级完成后自动发现并平滑重启本机运行中的 Berth 系统服务（严格排除独立的 `berth-termd` 守护进程），
//! 并校验 systemd unit（含 drop-in）实际执行路径是否与本次更新的二进制一致，
//! 确保运行中的终端与 Agent 会话不断开，同时避免 drop-in 覆盖导致的静默未生效。

use std::path::Path;
#[cfg(any(target_os = "linux", test))]
use std::path::PathBuf;
use std::process::{Command, Stdio};

use clap::Args;
use sha2::{Digest, Sha256};

use crate::CliError;

const DEFAULT_REPO: &str = "zcsverse/berth";

#[derive(Args, Debug)]
pub(crate) struct SelfUpdateArgs {
    /// 指定目标版本号（如 `0.41.0`，默认取最新 Release）。
    #[arg(long)]
    pub version: Option<String>,
    /// 自定义 GitHub 仓库（默认读取 `BERTH_REPO` 或 `zcsverse/berth`）。
    #[arg(long)]
    pub repo: Option<String>,
    /// 自定义单二进制下载直链（用于内网/镜像源）。
    #[arg(long)]
    pub url: Option<String>,
    /// 仅替换二进制，不重启已安装的系统服务。
    #[arg(long)]
    pub no_restart: bool,
}

pub(crate) fn run(args: SelfUpdateArgs) -> Result<(), CliError> {
    let target = target_triple()?;
    let current_exe = std::env::current_exe()
        .map_err(|e| CliError::user(format!("cannot locate current executable: {e}")))?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| CliError::user("cannot determine executable directory"))?;

    let official = args.url.is_none();
    let (bin_url, label) = if let Some(url) = args.url {
        (url, "custom".to_owned())
    } else {
        let repo = args
            .repo
            .or_else(|| std::env::var("BERTH_REPO").ok())
            .filter(|r| !r.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_REPO.to_owned());
        let ver = match args.version {
            Some(v) => v.trim_start_matches('v').to_owned(),
            None => resolve_latest_version(&repo)?,
        };
        let url = format!(
            "https://github.com/{repo}/releases/download/v{ver}/berth-headless-{ver}-{target}"
        );
        (url, ver)
    };

    // 远程升级等待超时后，设备上的下载仍在继续；再次触发时排在它后面，不同时写同一个文件。
    let lock = std::fs::File::open(exe_dir)
        .map_err(|e| CliError::user(format!("open {}: {e}", exe_dir.display())))?;
    lock.lock()
        .map_err(|e| CliError::user(format!("lock {}: {e}", exe_dir.display())))?;

    let expected = fetch_sha256(&format!("{bin_url}.sha256"));
    let tmp_bin = match &expected {
        Ok(expected) if sha256_file(&current_exe).is_ok_and(|actual| actual == *expected) => {
            println!("Already up to date: berth {label}");
            if !args.no_restart {
                restart_active_services(&current_exe);
            }
            return Ok(());
        }
        Ok(expected) => {
            println!("Downloading berth {label} ({target})...");
            let part = exe_dir.join(format!("{PART_PREFIX}{expected}{PART_SUFFIX}"));
            remove_stale_parts(exe_dir, &part);
            download_verified(&bin_url, &part, expected)?;
            println!("SHA256 verified: {expected}");
            part
        }
        // 正式版本都带校验文件，取不到就不装；自定义直链允许没有。
        Err(err) if official => {
            return Err(CliError::user(format!(
                "cannot verify berth {label}, not installed: {}",
                err.message
            )));
        }
        Err(_) => {
            println!("Downloading berth {label} ({target})...");
            let tmp = exe_dir.join(format!(".berth-update-{}.tmp", std::process::id()));
            if let Err(err) = download_file(&bin_url, &tmp) {
                let _ = std::fs::remove_file(&tmp);
                return Err(err);
            }
            eprintln!("Warning: no .sha256 next to the custom URL; installed unverified.");
            tmp
        }
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) =
            std::fs::set_permissions(&tmp_bin, std::fs::Permissions::from_mode(0o755))
        {
            let _ = std::fs::remove_file(&tmp_bin);
            return Err(CliError::user(format!("chmod updated binary: {err}")));
        }
    }

    // 同目录原子重命名替换可执行文件，不破坏正在运行的 berth-termd 进程。
    if let Err(err) = std::fs::rename(&tmp_bin, &current_exe) {
        let _ = std::fs::remove_file(&tmp_bin);
        return Err(CliError::user(format!(
            "replace {}: {err}",
            current_exe.display()
        )));
    }
    println!("Updated {}", current_exe.display());

    if !args.no_restart {
        restart_active_services(&current_exe);
    }
    Ok(())
}

/// 判断是否为 `berth self-update` 允许重启的常驻服务单元（仅 `hub` / `serve` / `node` 及其实例，
/// 严格排除 `berth-termd` 与 `berth-desktop-launch-*` 等桌面瞬态启动单元）。
#[cfg(any(target_os = "linux", test))]
fn is_restartable_berth_unit(unit: &str) -> bool {
    let Some(stem) = unit.strip_suffix(".service") else {
        return false;
    };
    let lower = stem.to_ascii_lowercase();
    if lower.contains("termd") || lower.starts_with("berth-desktop") {
        return false;
    }
    ["berth-hub", "berth-serve", "berth-node"].iter().any(|prefix| {
        lower == *prefix
            || lower.starts_with(&format!("{prefix}@"))
            || lower.starts_with(&format!("{prefix}-"))
    })
}

/// 从 `systemctl list-units --type=service --state=active --no-legend --plain 'berth-*.service'`
/// 输出中提取待重启服务列表：仅保留 Berth 常驻服务，排除 `termd` 与桌面瞬态单元，保序去重。
#[cfg(any(target_os = "linux", test))]
fn parse_restartable_systemd_units(stdout: &str) -> Vec<String> {
    let mut units = Vec::new();
    for unit in stdout.lines().filter_map(|l| l.split_whitespace().next()) {
        if is_restartable_berth_unit(unit) && !units.iter().any(|existing| existing == unit) {
            units.push(unit.to_owned());
        }
    }
    units
}

/// 规范化路径用于比对：优先 `fs::canonicalize`，目标不存在时回退词法规范化。
#[cfg(any(target_os = "linux", test))]
fn paths_match(a: &Path, b: &Path) -> bool {
    use std::path::Component;
    let normalize = |path: &Path| -> PathBuf {
        if let Ok(canonical) = std::fs::canonicalize(path) {
            return canonical;
        }
        let mut out = PathBuf::new();
        for c in path.components() {
            match c {
                Component::CurDir => {}
                Component::ParentDir => {
                    if !out.pop() {
                        out.push(c.as_os_str());
                    }
                }
                other => out.push(other.as_os_str()),
            }
        }
        out
    };
    normalize(a) == normalize(b)
}

/// 构造 `ExecStart` 与更新目标路径不一致时的醒目告警文案。
#[cfg(any(target_os = "linux", test))]
fn format_exec_mismatch_warning(
    unit: &str,
    scope_label: &str,
    exec_path: &Path,
    current_exe: &Path,
    drop_in_paths: &[PathBuf],
) -> String {
    let mut msg = format!(
        "WARNING: systemd service `{unit}` ({scope_label}) executes `{}` instead of updated binary `{}`.\n\
         Skipped restart for `{unit}` so this conflict is not silently masked.",
        exec_path.display(),
        current_exe.display()
    );
    if !drop_in_paths.is_empty() {
        let joined = drop_in_paths
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        msg.push_str(&format!("\n  Drop-in override file(s): {joined}"));
    }
    let reload_hint = if scope_label == "user" {
        format!("systemctl --user daemon-reload && systemctl --user restart {unit}")
    } else {
        format!("sudo systemctl daemon-reload && sudo systemctl restart {unit}")
    };
    msg.push_str(&format!(
        "\n  Update ExecStart to `{}` and run: {reload_hint}",
        current_exe.display()
    ));
    msg
}

#[cfg(target_os = "linux")]
fn list_active_berth_systemd_units(scope_args: &[&str]) -> Vec<String> {
    let output = Command::new("systemctl")
        .args(scope_args)
        .args([
            "list-units",
            "--type=service",
            "--state=active",
            "--no-legend",
            "--plain",
            "berth-*.service",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    match output {
        Ok(out) if out.status.success() => {
            parse_restartable_systemd_units(&String::from_utf8_lossy(&out.stdout))
        }
        _ => Vec::new(),
    }
}

/// 自动发现并平滑重启本机运行中的 Berth 系统服务；严格排除 `berth-termd`。
#[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
fn restart_active_services(current_exe: &Path) {
    #[cfg(target_os = "linux")]
    {
        for (scope_label, scope_args) in SYSTEMD_SCOPES {
            let mut units = Vec::new();
            for unit in list_active_berth_systemd_units(scope_args) {
                if let Some(info) = crate::systemd_exec::show_unit_exec(scope_args, &unit) {
                    if let Some(exec_path) = info.exec_path.as_deref() {
                        if !paths_match(exec_path, current_exe) {
                            eprintln!(
                                "{}",
                                format_exec_mismatch_warning(
                                    &unit,
                                    scope_label,
                                    exec_path,
                                    current_exe,
                                    &info.drop_in_paths,
                                )
                            );
                            continue;
                        }
                    }
                }

                units.push(unit);
            }
            restart_systemd_units(scope_label, scope_args, &units);
        }
    }
    #[cfg(target_os = "macos")]
    restart_active_launchd_services();
}

/// `systemctl` 的两个作用域：用户级与系统级。
#[cfg(target_os = "linux")]
const SYSTEMD_SCOPES: [(&str, &[&str]); 2] = [("user", &["--user"]), ("system", &[])];

/// 一次提交全部重启：重启节点服务会结束发起升级的进程，逐个重启会停在半路。
#[cfg(target_os = "linux")]
fn restart_systemd_units(scope_label: &str, scope_args: &[&str], units: &[String]) -> bool {
    if units.is_empty() {
        return true;
    }
    let ok = Command::new("systemctl")
        .args(scope_args)
        .arg("restart")
        .args(units)
        .stdin(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    let names = units.join(", ");
    if ok {
        println!("Restarted {names} ({scope_label}; berth-termd left untouched).");
    } else {
        eprintln!("Warning: failed to restart {names} ({scope_label}).");
    }
    ok
}

/// `berth service restart`：重启本机全部运行中的常驻服务。`serve_unit` 装了却没在运行时一并拉起。
#[cfg(target_os = "linux")]
pub(crate) fn restart_all_services(serve_unit: &str, serve_installed: bool) -> Result<(), CliError> {
    let (mut found, mut ok) = (false, true);
    for (scope_label, scope_args) in SYSTEMD_SCOPES {
        let mut units = list_active_berth_systemd_units(scope_args);
        if scope_label == "user" {
            include_stopped_serve(&mut units, serve_unit, serve_installed);
        }
        found |= !units.is_empty();
        ok &= restart_systemd_units(scope_label, scope_args, &units);
    }
    if !found {
        return Err(CliError::user("no Berth service is installed or running"));
    }
    if !ok {
        return Err(CliError::user("some Berth services failed to restart"));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", test))]
fn include_stopped_serve(units: &mut Vec<String>, serve_unit: &str, installed: bool) {
    if installed && !units.iter().any(|unit| unit == serve_unit) {
        units.push(serve_unit.to_owned());
    }
}

/// 重启运行中的 launchd 服务，返回重启成功的标签。中枢排在前面：重启节点服务会结束发起升级的进程。
#[cfg(target_os = "macos")]
pub(crate) fn restart_active_launchd_services() -> Vec<&'static str> {
    let uid = unsafe { libc::getuid() };
    let mut restarted = Vec::new();
    for label in ["com.berth.hub", "com.berth.serve", "com.berth.node"] {
        let target = format!("gui/{uid}/{label}");
        let active = Command::new("launchctl")
            .args(["print", &target])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !active {
            continue;
        }
        let status = Command::new("launchctl")
            .args(["kickstart", "-k", &target])
            .status();
        if status.is_ok_and(|s| s.success()) {
            println!("Restarted {label} (berth-termd left untouched).");
            restarted.push(label);
        } else {
            eprintln!("Warning: failed to restart {label}.");
        }
    }
    restarted
}

pub(crate) fn target_triple() -> Result<&'static str, CliError> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Ok("x86_64-unknown-linux-gnu"),
        ("linux", "aarch64") => Ok("aarch64-unknown-linux-gnu"),
        ("macos", "x86_64") => Ok("x86_64-apple-darwin"),
        ("macos", "aarch64") => Ok("aarch64-apple-darwin"),
        (os, arch) => Err(CliError::user(format!("unsupported platform: {os}/{arch}"))),
    }
}

fn resolve_latest_version(repo: &str) -> Result<String, CliError> {
    let api = format!("https://api.github.com/repos/{repo}/releases/latest");
    let output = Command::new("curl")
        .args(["-fsSL", "--retry", "3", "--max-time", "30", &api])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| CliError::user(format!("curl failed: {e}")))?;
    if !output.status.success() {
        return Err(CliError::user(format!(
            "failed to query latest release from {api}"
        )));
    }
    let json: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| CliError::user(format!("invalid release json: {e}")))?;
    let tag = json["tag_name"]
        .as_str()
        .ok_or_else(|| CliError::user("release response missing tag_name"))?;
    Ok(tag.trim_start_matches('v').to_owned())
}

/// 每次下载都用的 curl：30 秒几乎没有数据算卡住。不在终端里时不输出进度，免得混进远程升级的回复。
fn curl() -> Command {
    let mut command = Command::new("curl");
    command.args([
        "-fL",
        "--connect-timeout",
        "15",
        "--speed-limit",
        "1024",
        "--speed-time",
        "30",
    ]);
    if !std::io::IsTerminal::is_terminal(&std::io::stderr()) {
        command.arg("-sS");
    }
    command.stdin(Stdio::null());
    command
}

fn download_file(url: &str, dest: &Path) -> Result<(), CliError> {
    let status = curl()
        .args(["--retry", "3", "--retry-delay", "1", "-o"])
        .arg(dest)
        .arg(url)
        .status()
        .map_err(|e| CliError::user(format!("curl failed: {e}")))?;
    if !status.success() {
        return Err(CliError::user(format!("failed to download {url}")));
    }
    Ok(())
}

/// 取 `.sha256` 文件里的摘要；取不到或内容不是 SHA256 都算失败。
fn fetch_sha256(url: &str) -> Result<String, CliError> {
    let output = curl()
        .args(["-sS", "--retry", "3", "--retry-delay", "1", url])
        .output()
        .map_err(|e| CliError::user(format!("curl failed: {e}")))?;
    if !output.status.success() {
        return Err(CliError::user(format!("failed to download {url}")));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let digest = text.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CliError::user(format!("{url} is not a SHA256 file")));
    }
    Ok(digest)
}

const PART_PREFIX: &str = ".berth-update-";
const PART_SUFFIX: &str = ".part";
/// 连续这么多次没下到新数据就放弃，未完成的文件留给下次接着下。
const MAX_STALLS: u32 = 3;

/// 接着 `part` 已有的部分下载，直到摘要与 `expected` 一致。
fn download_verified(url: &str, part: &Path, expected: &str) -> Result<(), CliError> {
    let size = || std::fs::metadata(part).map_or(0, |meta| meta.len());
    let mut stalls = 0;
    loop {
        let before = size();
        // 上次可能已经下完、只差替换：已完整的文件再续传，服务器会报 416。
        if before > 0 && sha256_file(part)? == expected {
            return Ok(());
        }
        let status = curl()
            .args(["-C", "-", "-o"])
            .arg(part)
            .arg(url)
            .status()
            .map_err(|e| CliError::user(format!("curl failed: {e}")))?;
        if status.success() {
            let actual = sha256_file(part)?;
            if actual == expected {
                return Ok(());
            }
            let _ = std::fs::remove_file(part);
            return Err(CliError::user(format!(
                "SHA256 mismatch: expected={expected}, actual={actual}"
            )));
        }
        if size() > before {
            stalls = 0;
        } else {
            stalls += 1;
        }
        if stalls >= MAX_STALLS {
            return Err(CliError::user(format!("failed to download {url}")));
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
}

/// 清掉其他版本没下完的文件。
fn remove_stale_parts(dir: &Path, keep: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(PART_PREFIX) && name.ends_with(PART_SUFFIX) && entry.path() != keep {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, CliError> {
    let mut hasher = Sha256::new();
    std::fs::File::open(path)
        .and_then(|mut file| std::io::copy(&mut file, &mut hasher))
        .map_err(|e| CliError::user(format!("read {}: {e}", path.display())))?;
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_triple_resolves_for_current_host() {
        let triple = target_triple().unwrap();
        assert!(!triple.is_empty());
    }

    #[test]
    fn sha256_file_matches_standard_vector() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.bin");
        std::fs::write(&path, b"abc").unwrap();
        assert_eq!(
            sha256_file(&path).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    /// 单文件 HTTP 服务：支持 Range；首个请求只发一半就断开，记录每次请求的起点。
    fn flaky_server(body: Vec<u8>) -> (String, std::sync::Arc<std::sync::Mutex<Vec<usize>>>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/berth", listener.local_addr().unwrap());
        let starts = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = starts.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut start = None;
                for line in BufReader::new(stream.try_clone().unwrap()).lines() {
                    let line = line.unwrap().to_ascii_lowercase();
                    if line.is_empty() {
                        break;
                    }
                    if let Some(range) = line.strip_prefix("range: bytes=") {
                        start = range.trim_end_matches('-').parse::<usize>().ok();
                    }
                }
                let from = start.unwrap_or(0);
                let mut seen = seen.lock().unwrap();
                let first = seen.is_empty();
                seen.push(from);
                drop(seen);
                let rest = &body[from..];
                let head = match start {
                    Some(_) => format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {from}-{}/{}\r\n",
                        body.len() - 1,
                        body.len()
                    ),
                    None => "HTTP/1.1 200 OK\r\n".to_owned(),
                };
                let sent = if first { rest.len() / 2 } else { rest.len() };
                let _ = write!(
                    stream,
                    "{head}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    rest.len()
                );
                let _ = stream.write_all(&rest[..sent]);
            }
        });
        (url, starts)
    }

    #[test]
    fn interrupted_download_resumes_from_partial_file() {
        let body: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let expected = format!("{:x}", Sha256::digest(&body));
        let (url, starts) = flaky_server(body.clone());
        let dir = tempfile::tempdir().unwrap();
        let part = dir.path().join("berth.part");
        download_verified(&url, &part, &expected).unwrap();
        assert_eq!(std::fs::read(&part).unwrap(), body);
        assert_eq!(*starts.lock().unwrap(), vec![0, body.len() / 2]);
        // 已经下完的文件不再请求。
        download_verified(&url, &part, &expected).unwrap();
        assert_eq!(starts.lock().unwrap().len(), 2);
    }

    #[test]
    fn mismatched_download_is_rejected_and_removed() {
        let (url, _) = flaky_server(b"not the release".to_vec());
        let dir = tempfile::tempdir().unwrap();
        let part = dir.path().join("berth.part");
        let err = download_verified(&url, &part, &"0".repeat(64)).unwrap_err();
        assert!(err.message.contains("SHA256 mismatch"), "{}", err.message);
        assert!(!part.exists());
    }

    #[test]
    fn missing_or_bogus_sha256_file_is_an_error() {
        assert!(fetch_sha256("http://127.0.0.1:1/berth.sha256").is_err());
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page");
        std::fs::write(&page, "<html>login</html>").unwrap();
        assert!(fetch_sha256(&format!("file://{}", page.display())).is_err());
        let digest = "a".repeat(64);
        std::fs::write(&page, format!("{digest}  berth\n")).unwrap();
        assert_eq!(fetch_sha256(&format!("file://{}", page.display())).unwrap(), digest);
    }

    #[test]
    fn service_restart_covers_hub_and_node_and_revives_stopped_serve() {
        let mut units = parse_restartable_systemd_units(
            "berth-hub.service loaded active running Hub\nberth-node.service loaded active running Node\n",
        );
        include_stopped_serve(&mut units, "berth-serve.service", false);
        assert_eq!(units, ["berth-hub.service", "berth-node.service"]);
        include_stopped_serve(&mut units, "berth-serve.service", true);
        include_stopped_serve(&mut units, "berth-serve.service", true);
        assert_eq!(units, ["berth-hub.service", "berth-node.service", "berth-serve.service"]);
    }

    #[test]
    fn parse_restartable_systemd_units_includes_node_and_excludes_termd() {
        let sample = "\
berth-hub.service     loaded active running Berth Hub
berth-node.service    loaded active running Berth Node
berth-serve.service   loaded active running Berth Headless Host
berth-termd.service   loaded active running Berth Terminal Daemon
berth-desktop-launch-17974.service loaded active running Berth Desktop Launcher
berth-termd@dev.service loaded active running Berth Dev Termd
berth-TERMD-custom.service loaded active running Uppercase Termd
berth-hub@eu.service  loaded active running Berth Hub EU
berth-hub.service     loaded active running Duplicate
other-daemon.service  loaded active running Unrelated
berth-hub.socket      loaded active listening Socket Unit
";
        let units = parse_restartable_systemd_units(sample);
        assert_eq!(
            units,
            vec![
                "berth-hub.service",
                "berth-node.service",
                "berth-serve.service",
                "berth-hub@eu.service",
            ]
        );
    }

    #[test]
    fn paths_match_handles_symlinks_and_missing_paths() {
        // 真实文件 + 符号链接场景
        #[cfg(unix)]
        {
            let dir = tempfile::tempdir().unwrap();
            let real_bin = dir.path().join("berth-real");
            let link_bin = dir.path().join("berth-link");
            std::fs::write(&real_bin, b"bin").unwrap();
            std::os::unix::fs::symlink(&real_bin, &link_bin).unwrap();
            assert!(paths_match(&link_bin, &real_bin));
        }

        // 不存在文件的词法回退比对
        assert!(paths_match(
            Path::new("/usr/local/bin/./berth"),
            Path::new("/usr/local/bin/berth")
        ));
        assert!(!paths_match(
            Path::new("/opt/old/berth"),
            Path::new("/usr/local/bin/berth")
        ));
    }

    #[test]
    fn format_exec_mismatch_warning_lists_service_paths_and_drop_ins() {
        let warning = format_exec_mismatch_warning(
            "berth-hub.service",
            "user",
            Path::new("/opt/old/berth"),
            Path::new("/home/u/.local/bin/berth"),
            &[PathBuf::from(
                "/home/u/.config/systemd/user/berth-hub.service.d/override.conf",
            )],
        );
        assert!(warning.contains("berth-hub.service"));
        assert!(warning.contains("/opt/old/berth"));
        assert!(warning.contains("/home/u/.local/bin/berth"));
        assert!(warning.contains("override.conf"));
        assert!(warning.contains("systemctl --user daemon-reload"));
    }
}
