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

    let (bin_url, sha_url, label) = if let Some(url) = args.url {
        let sha = format!("{url}.sha256");
        (url, sha, "custom".to_owned())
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
        let asset = format!("berth-headless-{ver}-{target}");
        let base = format!("https://github.com/{repo}/releases/download/v{ver}");
        (format!("{base}/{asset}"), format!("{base}/{asset}.sha256"), ver)
    };

    let tmp_bin = exe_dir.join(format!(".berth-update-{}.tmp", std::process::id()));
    let tmp_sha = exe_dir.join(format!(".berth-update-{}.sha256", std::process::id()));

    let cleanup = |p1: &Path, p2: &Path| {
        let _ = std::fs::remove_file(p1);
        let _ = std::fs::remove_file(p2);
    };

    println!("Downloading berth {label} ({target})...");
    if let Err(err) = download_file(&bin_url, &tmp_bin) {
        cleanup(&tmp_bin, &tmp_sha);
        return Err(err);
    }

    // 校验 SHA256（若远端提供 .sha256 文件则强制严格匹配）。
    if download_file(&sha_url, &tmp_sha).is_ok() {
        let expected_raw = std::fs::read_to_string(&tmp_sha).unwrap_or_default();
        let expected = expected_raw
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let actual = match sha256_file(&tmp_bin) {
            Ok(h) => h,
            Err(err) => {
                cleanup(&tmp_bin, &tmp_sha);
                return Err(err);
            }
        };
        if expected.is_empty() || expected != actual {
            cleanup(&tmp_bin, &tmp_sha);
            return Err(CliError::user(format!(
                "SHA256 mismatch: expected={expected}, actual={actual}"
            )));
        }
        println!("SHA256 verified: {actual}");
    }
    let _ = std::fs::remove_file(&tmp_sha);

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
        for (scope_label, scope_args) in [("user", &["--user"][..]), ("system", &[][..])] {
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

                let status = Command::new("systemctl")
                    .args(scope_args)
                    .args(["restart", &unit])
                    .stdin(Stdio::null())
                    .status();
                if status.is_ok_and(|s| s.success()) {
                    println!("Restarted {unit} ({scope_label}; berth-termd left untouched).");
                } else {
                    eprintln!("Warning: failed to restart {unit} ({scope_label}).");
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let uid = unsafe { libc::getuid() };
        for label in ["com.berth.serve", "com.berth.hub", "com.berth.node"] {
            let target = format!("gui/{uid}/{label}");
            let active = Command::new("launchctl")
                .args(["print", &target])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if active {
                let status = Command::new("launchctl")
                    .args(["kickstart", "-k", &target])
                    .status();
                if status.is_ok_and(|s| s.success()) {
                    println!("Restarted {label} (berth-termd left untouched).");
                } else {
                    eprintln!("Warning: failed to restart {label}.");
                }
            }
        }
    }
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
        .args(["-fsSL", &api])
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

fn download_file(url: &str, dest: &Path) -> Result<(), CliError> {
    let dest_str = dest.to_string_lossy().into_owned();
    let status = Command::new("curl")
        .args(["-fL", "--retry", "3", "--retry-delay", "1", "-o", &dest_str, url])
        .stdin(Stdio::null())
        .status()
        .map_err(|e| CliError::user(format!("curl failed: {e}")))?;
    if !status.success() {
        return Err(CliError::user(format!("failed to download {url}")));
    }
    Ok(())
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, CliError> {
    let bytes =
        std::fs::read(path).map_err(|e| CliError::user(format!("read {}: {e}", path.display())))?;
    Ok(format!("{:x}", Sha256::digest(&bytes)))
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
