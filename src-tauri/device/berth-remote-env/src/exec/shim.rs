//! `PATH` 前置 shim 目录生成器。
//!
//! 在会话临时目录下生成包装脚本，使 Agent 执行原生 `bash` / `sh` / `rg` / `git` / `fd`
//! 或 `berth-remote-bash` 时透明转发到 `berth remote-exec --as <tool> -- "$@"`。

use std::fs;
use std::path::{Path, PathBuf};

use crate::path_map::OsKind;
use crate::RemoteEnvError;

/// Unix（Linux / macOS）下默认生成的 shim 工具名列表。
pub const UNIX_SHIM_TOOLS: &[&str] = &["berth-remote-bash", "bash", "sh", "rg", "git", "fd"];

/// Windows 下默认生成的 `.cmd` shim 工具名列表。
pub const WINDOWS_SHIM_TOOLS: &[&str] = &["berth-remote-bash", "bash", "rg", "git", "fd"];

/// 会话级 `PATH` 前置 shim 目录句柄；默认在 [`Drop`] 时自动清理临时目录。
#[derive(Debug)]
pub struct ShimDir {
    dir: PathBuf,
    target_os: OsKind,
    auto_cleanup: bool,
}

impl ShimDir {
    /// 在 `dir` 中为当前操作系统生成全部 shim 脚本。
    pub fn create(dir: impl Into<PathBuf>, berth_bin: &Path) -> Result<Self, RemoteEnvError> {
        Self::create_for_os(dir, berth_bin, OsKind::current())
    }

    /// 在 `dir` 中为指定目标操作系统生成全部 shim 脚本（便于跨平台单元测试）。
    pub fn create_for_os(
        dir: impl Into<PathBuf>,
        berth_bin: &Path,
        target_os: OsKind,
    ) -> Result<Self, RemoteEnvError> {
        let dir = dir.into();
        fs::create_dir_all(&dir)?;

        match target_os {
            OsKind::Linux | OsKind::Macos => {
                let escaped_bin = sh_single_quote(&berth_bin.to_string_lossy());
                for &tool in UNIX_SHIM_TOOLS {
                    let script_path = dir.join(tool);
                    let content = format!(
                        "#!/bin/sh\nexec {escaped_bin} remote-exec --as {tool} -- \"$@\"\n"
                    );
                    fs::write(&script_path, content)?;
                    set_executable_if_unix(&script_path)?;
                }
            }
            OsKind::Windows => {
                let bin_str = berth_bin.to_string_lossy();
                for &tool in WINDOWS_SHIM_TOOLS {
                    let script_path = dir.join(format!("{tool}.cmd"));
                    let content = format!(
                        "@echo off\r\n\"{bin_str}\" remote-exec --as {tool} -- %*\r\n"
                    );
                    fs::write(&script_path, content)?;
                }
            }
        }

        Ok(Self {
            dir,
            target_os,
            auto_cleanup: true,
        })
    }

    /// 返回 shim 目录路径（供前置到 `PATH`）。
    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// 返回面向 Agent `SHELL` / `CLAUDE_CODE_SHELL` 的远程 shell 包装路径。
    pub fn remote_shell_bin(&self) -> PathBuf {
        match self.target_os {
            OsKind::Windows => self.dir.join("berth-remote-bash.cmd"),
            OsKind::Linux | OsKind::Macos => self.dir.join("berth-remote-bash"),
        }
    }

    /// 返回本目录生成的工具名列表。
    pub fn tool_names(&self) -> &'static [&'static str] {
        match self.target_os {
            OsKind::Windows => WINDOWS_SHIM_TOOLS,
            OsKind::Linux | OsKind::Macos => UNIX_SHIM_TOOLS,
        }
    }

    /// 关闭 [`Drop`] 时的自动删除（由外部生命周期接管清理）。
    pub fn keep(mut self) -> Self {
        self.auto_cleanup = false;
        self
    }

    /// 主动清理 shim 目录。
    pub fn cleanup(&mut self) -> std::io::Result<()> {
        self.auto_cleanup = false;
        if self.dir.exists() {
            fs::remove_dir_all(&self.dir)?;
        }
        Ok(())
    }
}

impl Drop for ShimDir {
    fn drop(&mut self) {
        if self.auto_cleanup && self.dir.exists() {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

/// POSIX shell 单引号安全转义。
fn sh_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

fn set_executable_if_unix(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_shim_dir_creates_executables_and_cleans_up_on_drop() {
        let root = tempfile::tempdir().unwrap();
        let shim_path = root.path().join("shims-unix");
        let berth_bin = Path::new("/opt/berth/bin/berth");

        {
            let shim = ShimDir::create_for_os(&shim_path, berth_bin, OsKind::Linux).unwrap();
            assert_eq!(shim.remote_shell_bin(), shim_path.join("berth-remote-bash"));
            for &tool in UNIX_SHIM_TOOLS {
                let p = shim_path.join(tool);
                assert!(p.is_file(), "missing unix shim: {tool}");
                let body = fs::read_to_string(&p).unwrap();
                assert!(body.contains("remote-exec --as"));
                assert!(body.contains(tool));
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = fs::metadata(&p).unwrap().permissions().mode();
                    assert_ne!(mode & 0o111, 0, "shim {tool} should be executable");
                }
            }
        }
        assert!(!shim_path.exists(), "ShimDir should auto-clean on drop");
    }

    #[test]
    fn windows_shim_dir_creates_cmd_wrappers() {
        let root = tempfile::tempdir().unwrap();
        let shim_path = root.path().join("shims-win");
        let berth_bin = Path::new(r"C:\Program Files\Berth\berth.exe");

        let mut shim = ShimDir::create_for_os(&shim_path, berth_bin, OsKind::Windows).unwrap();
        assert_eq!(
            shim.remote_shell_bin(),
            shim_path.join("berth-remote-bash.cmd")
        );
        for &tool in WINDOWS_SHIM_TOOLS {
            let p = shim_path.join(format!("{tool}.cmd"));
            assert!(p.is_file(), "missing windows shim: {tool}.cmd");
            let body = fs::read_to_string(&p).unwrap();
            assert!(body.starts_with("@echo off\r\n"));
            assert!(body.contains(&format!("remote-exec --as {tool} -- %*")));
        }
        shim.cleanup().unwrap();
        assert!(!shim_path.exists());
    }
}
