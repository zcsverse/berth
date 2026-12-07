//! 结构化跨 Agent 上下文交接（Context Handoff）。
//!
//! 并发汇总当前分支、最近提交、工作区变更、Diff 统计/片段与最近 Checkpoints，
//! 严格按字节预算安全截断，供接手 Agent 一次调用即掌握完整现场。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;
use crate::git::checkpoints::{git_checkpoint_list, GitCheckpoint};

const DEFAULT_MAX_DIFF_BYTES: usize = 8 * 1024;
const MAX_ALLOWED_DIFF_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitContextHandoff {
    pub repo_root: String,
    pub branch: String,
    pub head_commit: Option<String>,
    pub recent_commits: Vec<String>,
    pub changed_files: Vec<String>,
    pub diff_stat: String,
    pub diff_excerpt: String,
    pub diff_truncated: bool,
    pub checkpoints: Vec<GitCheckpoint>,
    pub markdown: String,
}

async fn run_git_stdout(cwd: &Path, args: &[&str]) -> Option<String> {
    let out = crate::platform::process::tokio_command("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn truncate_utf8(input: &str, max_bytes: usize) -> (String, bool) {
    if input.len() <= max_bytes {
        return (input.to_owned(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (input[..end].to_owned(), true)
}

/// 生成结构化工作区交接摘要（并发采集，单次 <100ms）。
pub async fn git_context_handoff(
    path: String,
    max_diff_bytes: Option<usize>,
) -> Result<GitContextHandoff, AppCommandError> {
    let dir = Path::new(&path);
    let repo_root = run_git_stdout(dir, &["rev-parse", "--show-toplevel"])
        .await
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppCommandError::invalid_input("not a git repository"))?;
    let root = Path::new(&repo_root);
    let diff_budget = max_diff_bytes
        .unwrap_or(DEFAULT_MAX_DIFF_BYTES)
        .clamp(512, MAX_ALLOWED_DIFF_BYTES);

    let (branch_raw, head_raw, log_raw, status_raw, stat_raw, diff_raw, checkpoints) = tokio::join!(
        run_git_stdout(root, &["rev-parse", "--abbrev-ref", "HEAD"]),
        run_git_stdout(root, &["rev-parse", "--short", "HEAD"]),
        run_git_stdout(root, &["log", "-n", "5", "--oneline"]),
        run_git_stdout(root, &["status", "--porcelain=v1"]),
        run_git_stdout(root, &["diff", "--stat", "--no-color"]),
        run_git_stdout(root, &["diff", "--no-color"]),
        async {
            git_checkpoint_list(repo_root.clone(), Some(5))
                .await
                .unwrap_or_default()
        }
    );

    let branch = branch_raw
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "HEAD".to_owned());
    let head_commit = head_raw
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let recent_commits: Vec<String> = log_raw
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    let changed_files: Vec<String> = status_raw
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_owned)
        .collect();
    let diff_stat = stat_raw.unwrap_or_default().trim_end().to_owned();
    let (diff_excerpt, diff_truncated) =
        truncate_utf8(diff_raw.as_deref().unwrap_or_default(), diff_budget);

    // 拼装紧凑 Markdown 摘要，方便 Agent 直接阅读或粘贴到群组消息。
    let mut md = String::with_capacity(1024);
    md.push_str(&format!(
        "## Workspace Handoff\n- Repo: `{repo_root}`\n- Branch: `{branch}`"
    ));
    if let Some(ref head) = head_commit {
        md.push_str(&format!(" (`{head}`)"));
    }
    md.push('\n');

    if !recent_commits.is_empty() {
        md.push_str("\n### Recent Commits\n");
        for line in &recent_commits {
            md.push_str(&format!("- {line}\n"));
        }
    }

    if !changed_files.is_empty() {
        md.push_str(&format!("\n### Working Tree ({} entries)\n", changed_files.len()));
        for line in changed_files.iter().take(50) {
            md.push_str(&format!("- `{line}`\n"));
        }
        if changed_files.len() > 50 {
            md.push_str(&format!("- ... and {} more\n", changed_files.len() - 50));
        }
    }

    if !checkpoints.is_empty() {
        md.push_str("\n### Recent Checkpoints\n");
        for cp in &checkpoints {
            md.push_str(&format!("- `{}` — {}\n", cp.id, cp.label));
        }
    }

    if !diff_stat.is_empty() {
        md.push_str("\n### Diff Stat\n```text\n");
        md.push_str(&diff_stat);
        md.push_str("\n```\n");
    }

    if !diff_excerpt.is_empty() {
        md.push_str("\n### Diff Excerpt\n```diff\n");
        md.push_str(&diff_excerpt);
        if diff_truncated {
            md.push_str("\n... [truncated]");
        }
        md.push_str("\n```\n");
    }

    Ok(GitContextHandoff {
        repo_root,
        branch,
        head_commit,
        recent_commits,
        changed_files,
        diff_stat,
        diff_excerpt,
        diff_truncated,
        checkpoints,
        markdown: md,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::checkpoints::git_checkpoint_create;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "tester@example.com")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "tester@example.com")
            .output()
            .expect("git");
        assert!(out.status.success(), "{:?} failed", args);
    }

    #[tokio::test]
    async fn handoff_aggregates_branch_diff_and_checkpoints() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-b", "feat/demo"]);
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-m", "init repo"]);

        std::fs::write(root.join("main.rs"), "fn main() { println!(\"hi\"); }\n").unwrap();
        let cp = git_checkpoint_create(root.to_string_lossy().into_owned(), Some("snap1".into()))
            .await
            .unwrap();

        let handoff = git_context_handoff(root.to_string_lossy().into_owned(), Some(2048))
            .await
            .unwrap();
        assert_eq!(handoff.branch, "feat/demo");
        assert_eq!(handoff.recent_commits.len(), 1);
        assert!(handoff.changed_files.iter().any(|l| l.contains("main.rs")));
        assert!(handoff.diff_excerpt.contains("println!"));
        assert_eq!(handoff.checkpoints.len(), 1);
        assert_eq!(handoff.checkpoints[0].id, cp.id);
        assert!(handoff.markdown.contains("## Workspace Handoff"));
        assert!(handoff.markdown.contains("snap1"));
    }
}
