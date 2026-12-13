//! `berth self-update`：单二进制原子升级并校验 SHA256。
//! 升级完成后若已安装 `berth-serve` 或 `berth-hub` 系统服务，平滑重启对应服务，严禁杀掉独立的 `berth-termd` 守护进程，
//! 确保运行中的终端与 Agent 会话不断开。

use std::path::Path;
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
        restart_serve_only_if_active();
    }
    Ok(())
}

/// 仅在 `berth-serve` / `berth-hub` 系统服务处于活动状态时平滑重启它；绝不触碰 `berth-termd`。
fn restart_serve_only_if_active() {
    #[cfg(target_os = "linux")]
    {
        for (scope_args, unit) in [
            (&["--user"][..], "berth-serve.service"),
            (&["--user"][..], "berth-hub.service"),
            (&[][..], "berth-hub.service"),
        ] {
            let active = Command::new("systemctl")
                .args(scope_args)
                .args(["is-active", "--quiet", unit])
                .stdin(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if active {
                let status = Command::new("systemctl")
                    .args(scope_args)
                    .args(["restart", unit])
                    .status();
                if status.is_ok_and(|s| s.success()) {
                    println!("Restarted {unit} (berth-termd left untouched).");
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let uid = unsafe { libc::getuid() };
        for label in ["com.berth.serve", "com.berth.hub"] {
            let target = format!("gui/{uid}/{label}");
            let active = Command::new("launchctl")
                .args(["print", &target])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if active {
                let _ = Command::new("launchctl")
                    .args(["kickstart", "-k", &target])
                    .status();
                println!("Restarted {label} (berth-termd left untouched).");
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
}
