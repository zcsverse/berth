//! 逻辑运行目录目标（`WorkspaceTarget`）与本机绝对路径解析器。
//!
//! 跨设备配置不硬编码本机绝对路径，统一用逻辑目标表示：
//! - `globalDefault`：本机全局默认目录（默认 `$HOME`，可在设置页修改）；
//! - `project`：按本机已登记项目表（优先 `gitRemote`，其次 `name`）解析，缺失直接报错；
//! - `localPath`：显式本机目录，跨设备若不存在直接报错，绝不静默回退到错误目录。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 跨设备可移植的逻辑目录目标。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WorkspaceTarget {
    /// 解析为本机全局默认目录（默认 `$HOME`）。
    GlobalDefault,
    /// 解析为本机已登记的对应项目目录（优先匹配 `gitRemote`，其次匹配 `name`）。
    Project {
        name: String,
        #[serde(default, rename = "gitRemote", skip_serializing_if = "Option::is_none")]
        git_remote: Option<String>,
    },
    /// 显式本机绝对路径（仅本机有效）。
    LocalPath { path: String },
}

impl WorkspaceTarget {
    /// 将历史字符串形式的 `project` 字段（可能是绝对路径或项目名）转换为逻辑目标。
    pub fn from_legacy_project_str(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let looks_like_path = trimmed.starts_with('/')
            || trimmed.starts_with('~')
            || trimmed.contains('\\')
            || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':');
        if looks_like_path {
            Some(Self::LocalPath {
                path: trimmed.to_owned(),
            })
        } else {
            Some(Self::Project {
                name: trimmed.to_owned(),
                git_remote: None,
            })
        }
    }
}

/// 本机已登记项目表条目（供 `WorkspaceTarget::Project` 解析匹配）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredProject {
    pub id: i32,
    pub name: String,
    pub path: String,
    pub git_remote: Option<String>,
}

/// 规范化 Git 远端 URL（忽略大小写、末尾斜杠与 `.git` 后缀），用于跨设备稳定匹配同一仓库。
pub fn normalize_git_remote(remote: &str) -> String {
    let trimmed = remote.trim().trim_end_matches('/');
    let without_git = trimmed
        .strip_suffix(".git")
        .or_else(|| trimmed.strip_suffix(".GIT"))
        .unwrap_or(trimmed);
    without_git.to_ascii_lowercase()
}

/// 解析单个 `WorkspaceTarget` 为本机绝对路径及可选 `folder_id`。
///
/// 若逻辑项目在本机未登记，或解析出的目录不存在，返回明确错误，绝不静默回退到错误目录。
pub fn resolve_workspace_target(
    target: &WorkspaceTarget,
    global_default_dir: &Path,
    projects: &[RegisteredProject],
) -> Result<(PathBuf, Option<i32>), String> {
    match target {
        WorkspaceTarget::GlobalDefault => {
            if !global_default_dir.is_dir() {
                return Err(format!(
                    "Global default directory does not exist: {}",
                    global_default_dir.display()
                ));
            }
            Ok((global_default_dir.to_path_buf(), None))
        }
        WorkspaceTarget::Project { name, git_remote } => {
            let trimmed_name = name.trim();
            // 1. 优先匹配 gitRemote
            let matched = git_remote
                .as_deref()
                .map(normalize_git_remote)
                .filter(|r| !r.is_empty())
                .and_then(|wanted| {
                    projects.iter().find(|p| {
                        p.git_remote
                            .as_deref()
                            .map(normalize_git_remote)
                            .is_some_and(|r| r == wanted)
                    })
                })
                // 2. 其次匹配项目名
                .or_else(|| {
                    if trimmed_name.is_empty() {
                        None
                    } else {
                        projects
                            .iter()
                            .find(|p| p.name == trimmed_name || p.path == trimmed_name)
                    }
                });

            let Some(project) = matched else {
                let label = if !trimmed_name.is_empty() {
                    trimmed_name
                } else {
                    git_remote.as_deref().unwrap_or("<unnamed>")
                };
                return Err(format!(
                    "Project '{label}' is not registered on this device"
                ));
            };

            let path = PathBuf::from(&project.path);
            if !path.is_dir() {
                return Err(format!(
                    "Project '{}' directory does not exist on this device: {}",
                    project.name,
                    path.display()
                ));
            }
            Ok((path, Some(project.id)))
        }
        WorkspaceTarget::LocalPath { path } => {
            let expanded = expand_tilde(path.trim());
            // 若该本地路径恰好属于已登记项目，顺带返回其 folder_id
            let folder_id = projects
                .iter()
                .find(|p| Path::new(&p.path) == expanded.as_path())
                .map(|p| p.id);
            if !expanded.is_dir() {
                return Err(format!(
                    "Directory does not exist on this device: {}",
                    expanded.display()
                ));
            }
            Ok((expanded, folder_id))
        }
    }
}

/// 按三级优先级解析最终目录：`primary > secondary > GlobalDefault`。
pub fn resolve_effective_target(
    primary: Option<&WorkspaceTarget>,
    secondary: Option<&WorkspaceTarget>,
    global_default_dir: &Path,
    projects: &[RegisteredProject],
) -> Result<(PathBuf, Option<i32>), String> {
    let chosen = primary
        .or(secondary)
        .unwrap_or(&WorkspaceTarget::GlobalDefault);
    resolve_workspace_target(chosen, global_default_dir, projects)
}

fn expand_tilde(raw: &str) -> PathBuf {
    if raw == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(raw));
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_project_by_git_remote_before_name_and_errors_when_missing() {
        let home = tempfile::tempdir().unwrap();
        let proj_a = tempfile::tempdir().unwrap();
        let proj_b = tempfile::tempdir().unwrap();

        let projects = vec![
            RegisteredProject {
                id: 1,
                name: "berth".into(),
                path: proj_a.path().to_string_lossy().into_owned(),
                git_remote: Some("https://github.com/org/berth.git".into()),
            },
            RegisteredProject {
                id: 2,
                name: "berth-dev".into(),
                path: proj_b.path().to_string_lossy().into_owned(),
                git_remote: Some("git@github.com:org/berth-dev.git".into()),
            },
        ];

        // 1. 优先按 gitRemote 匹配（即使名字不同也能跨设备命中）
        let target_remote = WorkspaceTarget::Project {
            name: "renamed-on-mac".into(),
            git_remote: Some("https://github.com/ORG/berth".into()),
        };
        let (path, fid) = resolve_workspace_target(&target_remote, home.path(), &projects).unwrap();
        assert_eq!(path, proj_a.path());
        assert_eq!(fid, Some(1));

        // 2. 其次按 name 匹配
        let target_name = WorkspaceTarget::Project {
            name: "berth-dev".into(),
            git_remote: None,
        };
        let (path, fid) = resolve_workspace_target(&target_name, home.path(), &projects).unwrap();
        assert_eq!(path, proj_b.path());
        assert_eq!(fid, Some(2));

        // 3. 本机缺失项目必须报错，绝不静默回退到 home
        let missing = WorkspaceTarget::Project {
            name: "only-on-mac".into(),
            git_remote: None,
        };
        let err = resolve_workspace_target(&missing, home.path(), &projects).unwrap_err();
        assert!(err.contains("only-on-mac"));

        // 4. LocalPath 不存在必须报错
        let bad_local = WorkspaceTarget::LocalPath {
            path: "/nonexistent/berth-test-dir-xyz".into(),
        };
        assert!(resolve_workspace_target(&bad_local, home.path(), &projects).is_err());

        // 5. 三级优先级：primary > secondary > globalDefault
        let (eff_path, eff_id) =
            resolve_effective_target(None, Some(&target_name), home.path(), &projects).unwrap();
        assert_eq!(eff_path, proj_b.path());
        assert_eq!(eff_id, Some(2));

        let (def_path, def_id) =
            resolve_effective_target(None, None, home.path(), &projects).unwrap();
        assert_eq!(def_path, home.path());
        assert_eq!(def_id, None);
    }
}
