use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;

use serde::Serialize;


use crate::app_error::AppCommandError;
use crate::db::AppDatabase;
use crate::event_bridge::EventEmitter;
use crate::git::repo::ensure_git_repo;
use crate::models::GitCredentials;

async fn prepare_remote_git_cmd(
    cmd: &mut tokio::process::Command,
    repo_path: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) {
    prepare_remote_git_cmd_with_remote(cmd, repo_path, None, credentials, db, data_dir).await;
}

/// Same as `prepare_remote_git_cmd` but allows specifying a remote name
/// to match credentials against the correct remote URL.
async fn prepare_remote_git_cmd_with_remote(
    cmd: &mut tokio::process::Command,
    repo_path: &str,
    remote_name: Option<&str>,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) {
    cmd.env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());

    if let Some(creds) = credentials {
        // Explicit credentials provided (e.g. from credential dialog)
        if let Ok(askpass) = crate::git::credential::ensure_askpass_script(data_dir) {
            crate::git::credential::inject_credentials(
                cmd,
                &creds.username,
                &creds.password,
                &askpass,
            );
        }
    } else {
        // Fall back to stored accounts, matching against the specified remote
        crate::git::credential::try_inject_for_repo_remote(
            cmd,
            repo_path,
            remote_name,
            &db.conn,
            data_dir,
        )
        .await;
    }
}

/// Same as `prepare_remote_git_cmd` but for clone (URL only, no repo yet).
async fn prepare_remote_git_cmd_for_url(
    cmd: &mut tokio::process::Command,
    clone_url: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) {
    cmd.env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());

    if let Some(creds) = credentials {
        if let Ok(askpass) = crate::git::credential::ensure_askpass_script(data_dir) {
            crate::git::credential::inject_credentials(
                cmd,
                &creds.username,
                &creds.password,
                &askpass,
            );
        }
    } else {
        crate::git::credential::try_inject_for_url(cmd, clone_url, &db.conn, data_dir).await;
    }
}

/// Classify a git remote command error, detecting authentication failures.
fn classify_remote_git_error(operation: &str, stderr: &[u8]) -> AppCommandError {
    let msg = String::from_utf8_lossy(stderr).trim().to_string();
    tracing::error!("[GIT_CMD] {} failed, stderr: {}", operation, msg);
    let lower = msg.to_lowercase();

    if lower.contains("authentication failed")
        || lower.contains("invalid credentials")
        || lower.contains("could not read username")
        || lower.contains("could not read password")
        || lower.contains("logon failed")
        || lower.contains("terminal prompts disabled")
        || lower.contains("the requested url returned error: 401")
        || lower.contains("the requested url returned error: 403")
        || lower.contains("http basic: access denied")
    {
        return AppCommandError::authentication_failed(format!(
            "git {operation}: authentication failed. Configure a GitHub account in Settings → Version Control."
        ))
        .with_detail(msg);
    }

    if lower.contains("could not resolve host")
        || lower.contains("unable to access")
        || lower.contains("connection refused")
        || lower.contains("network is unreachable")
    {
        return AppCommandError::network(format!("git {operation}: network error"))
            .with_detail(msg);
    }

    AppCommandError::external_command(format!("git {operation} failed"), msg)
}

#[derive(Debug, Serialize)]
pub struct GitStatusEntry {
    pub status: String,
    pub file: String,
}

#[derive(Debug, Serialize)]
pub struct GitBranchList {
    pub local: Vec<String>,
    pub remote: Vec<String>,
    pub worktree_branches: Vec<String>,
    /// 当前检出的本地分支（与 `local` 同一次 `git branch` 顺带提取，省掉一次 `get_git_branch` 往返）。
    pub current_branch: Option<String>,
}

/// Where a given branch is checked out, resolved against the registered folders.
/// `path` is the canonical filesystem path of the worktree (or main working
/// tree) hosting the branch — `None` when the branch is not checked out in any
/// worktree. `folder_id` is the registered folder whose canonicalized path
/// matches `path` — `None` for an external/unregistered worktree. Drives the
/// branch selector's "navigate vs checkout" decision.
#[derive(Debug, Serialize)]
pub struct WorktreeResolution {
    pub path: Option<String>,
    pub folder_id: Option<i32>,
}

#[derive(Debug, Serialize)]
pub struct GitConflictInfo {
    pub has_conflicts: bool,
    pub conflicted_files: Vec<String>,
    pub operation: String,
    pub upstream_commit: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GitPullResult {
    pub updated_files: usize,
    pub conflict: Option<GitConflictInfo>,
}

#[derive(Debug, Serialize)]
pub struct GitPushResult {
    pub pushed_commits: usize,
    pub upstream_set: bool,
}

#[derive(Debug, Serialize)]
pub struct GitPushInfo {
    pub branch: String,
    pub remotes: Vec<GitRemote>,
    pub tracking_remote: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GitMergeResult {
    pub merged_commits: usize,
    pub conflict: Option<GitConflictInfo>,
}

#[derive(Debug, Serialize)]
pub struct GitRebaseResult {
    pub message: String,
    pub conflict: Option<GitConflictInfo>,
}

#[derive(Debug, Serialize)]
pub struct GitConflictFileVersions {
    pub base: String,
    pub ours: String,
    pub theirs: String,
    pub merged: String,
}

#[derive(Debug, Serialize)]
pub struct GitCommitResult {
    pub committed_files: usize,
    pub hash: String,
}

#[derive(Debug, Serialize)]
pub struct GitStashEntry {
    pub index: usize,
    pub message: String,
    pub branch: String,
    pub date: String,
    pub ref_name: String,
}

#[derive(Debug, Serialize)]
pub struct GitRemote {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
struct GitCommitSucceededEvent {
    folder_id: i32,
    committed_files: usize,
}

#[derive(Debug, Clone, Serialize)]
struct GitPushSucceededEvent {
    folder_id: i32,
    pushed_commits: usize,
    upstream_set: bool,
}

#[derive(Debug, Serialize)]
pub struct GitLogEntry {
    pub hash: String,
    pub full_hash: String,
    pub author: String,
    pub date: String,
    pub message: String,
    pub files: Vec<GitLogFileChange>,
    /// 整个提交的增删行数（带文件时由 numstat 求和，不带时取 `--shortstat`）。
    pub additions: u32,
    pub deletions: u32,
    pub pushed: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct GitLogFileChange {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Serialize)]
pub struct GitLogResult {
    pub entries: Vec<GitLogEntry>,
    pub has_upstream: bool,
    /// 是否还有下一页（通过内部多取 1 条精准判断，避免正好满页时多发一次空页请求）。
    pub has_more: bool,
}

fn count_non_empty_lines(content: &str) -> usize {
    content
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .count()
}

fn parse_count_from_output(stdout: &[u8]) -> Option<usize> {
    String::from_utf8_lossy(stdout).trim().parse::<usize>().ok()
}

pub fn git_command_error(operation: &str, stderr: &[u8]) -> AppCommandError {
    let stderr = String::from_utf8_lossy(stderr).trim().to_string();
    AppCommandError::external_command(format!("git {operation} failed"), stderr)
}

pub(crate) async fn detect_conflicts(path: &str) -> Result<Vec<String>, AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(["diff", "--name-only", "--diff-filter=U"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Ok(vec![]);
    }

    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(unquote_git_path)
        .filter(|l| !l.is_empty())
        .collect())
}

async fn get_head_hash(path: &str) -> Result<Option<String>, AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Ok(None);
    }

    let head = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if head.is_empty() {
        return Ok(None);
    }
    Ok(Some(head))
}

async fn count_files_in_commit(path: &str, commit: &str) -> Result<usize, AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["show", "--name-only", "--pretty=format:", commit])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("show", &output.stderr));
    }

    Ok(count_non_empty_lines(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

async fn count_changed_files_between(
    path: &str,
    base: &str,
    head: &str,
) -> Result<usize, AppCommandError> {
    let range = format!("{}..{}", base, head);
    let output = crate::platform::process::tokio_command("git")
        .args(["diff", "--name-only", &range])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("diff", &output.stderr));
    }

    Ok(count_non_empty_lines(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

async fn estimate_push_commit_count(path: &str) -> usize {
    let upstream_ahead = crate::platform::process::tokio_command("git")
        .args(["rev-list", "--count", "@{push}..HEAD"])
        .current_dir(path)
        .output()
        .await;
    if let Ok(output) = upstream_ahead {
        if output.status.success() {
            if let Some(count) = parse_count_from_output(&output.stdout) {
                return count;
            }
        }
    }

    let branch_output = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(path)
        .output()
        .await;
    let Ok(branch_output) = branch_output else {
        return 0;
    };
    if !branch_output.status.success() {
        return 0;
    }

    let branch = String::from_utf8_lossy(&branch_output.stdout)
        .trim()
        .to_string();
    if branch.is_empty() || branch == "HEAD" {
        return 0;
    }

    let remote_key = format!("branch.{}.remote", branch);
    let remote_output = crate::platform::process::tokio_command("git")
        .args(["config", "--get", &remote_key])
        .current_dir(path)
        .output()
        .await;
    let remote = remote_output
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "origin".to_string());

    let remote_arg = format!("--remotes={}", remote);
    let output = crate::platform::process::tokio_command("git")
        .args(["rev-list", "--count", "HEAD", "--not", &remote_arg])
        .current_dir(path)
        .output()
        .await;
    let Ok(output) = output else {
        return 0;
    };
    if !output.status.success() {
        return 0;
    }

    parse_count_from_output(&output.stdout).unwrap_or(0)
}

pub async fn clone_repository(
    url: &str,
    target_dir: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<(), AppCommandError> {
    if url.trim().is_empty() || target_dir.trim().is_empty() {
        return Err(AppCommandError::invalid_input(
            "Repository URL and target directory are required",
        ));
    }

    let mut cmd = crate::platform::process::tokio_command("git");
    cmd.args(["clone", url, target_dir]);
    prepare_remote_git_cmd_for_url(&mut cmd, url, credentials, db, data_dir).await;

    let output = cmd.output().await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppCommandError::dependency_missing("Git is not installed. Please install Git first.")
                .with_detail("https://git-scm.com")
        } else {
            AppCommandError::external_command("Failed to run git clone", e.to_string())
        }
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(classify_git_clone_error(stderr.trim()));
    }
    Ok(())
}

fn classify_git_clone_error(stderr: &str) -> AppCommandError {
    let normalized = stderr.to_lowercase();

    if normalized.contains("already exists and is not an empty directory") {
        return AppCommandError::already_exists("Target directory already exists and is not empty")
            .with_detail(stderr.to_string());
    }

    if normalized.contains("repository not found") {
        return AppCommandError::not_found(
            "Repository not found. Check URL and access permissions.",
        )
        .with_detail(stderr.to_string());
    }

    if normalized.contains("could not resolve host")
        || normalized.contains("network is unreachable")
        || normalized.contains("connection timed out")
        || normalized.contains("failed to connect")
    {
        return AppCommandError::network("Network is unavailable while cloning repository")
            .with_detail(stderr.to_string());
    }

    if normalized.contains("authentication failed")
        || normalized.contains("could not read username")
        || normalized.contains("could not read password")
        || normalized.contains("logon failed")
        || normalized.contains("terminal prompts disabled")
        || normalized.contains("the requested url returned error: 401")
        || normalized.contains("the requested url returned error: 403")
        || normalized.contains("http basic: access denied")
        || normalized.contains("permission denied (publickey)")
    {
        return AppCommandError::authentication_failed(
            "Authentication failed while cloning repository",
        )
        .with_detail(stderr.to_string());
    }

    if normalized.contains("permission denied") {
        return AppCommandError::permission_denied("Permission denied while cloning repository")
            .with_detail(stderr.to_string());
    }

    AppCommandError::external_command("Git clone failed", stderr.to_string())
}

/// The state of a working tree's `HEAD`. The legacy `get_git_branch` contract
/// collapsed every non-branch state into `None`, so a detached HEAD looked
/// identical to a non-git folder and the UI hid all git operations (issue
/// #279). This distinguishes the four states the UI actually needs.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct GitHeadInfo {
    /// Whether git recognizes this path as a work tree.
    pub is_repo: bool,
    /// Branch name when `HEAD` points at a branch — including an unborn branch
    /// right after `git init`. `None` when detached or not a repo.
    pub branch: Option<String>,
    /// Whether `HEAD` is detached (points directly at a commit, not a branch).
    pub detached: bool,
    /// Short commit hash; present when detached and at least one commit exists.
    pub short_sha: Option<String>,
    /// 链接 worktree 指纹（`<common-dir>/worktrees/*` 条目名 + 目录是否仍在）。
    /// `git worktree add/remove/prune` 与手工删目录都会改变它，前端据此现读
    /// 项目成员（`list_project_members`）；未解析出 common dir（unborn / 非仓库）时为 `None`。
    pub worktrees_fingerprint: Option<String>,
}

/// 只读几个小文件，不起 git 进程，可以跟着 HEAD 轮询走。
fn linked_worktrees_fingerprint(common_dir: &std::path::Path) -> String {
    let Ok(entries) = std::fs::read_dir(common_dir.join("worktrees")) else {
        return String::new();
    };
    let mut items: Vec<String> = entries
        .filter_map(Result::ok)
        .map(|entry| {
            let alive = std::fs::read_to_string(entry.path().join("gitdir"))
                .is_ok_and(|gitdir| std::path::Path::new(gitdir.trim()).exists());
            format!(
                "{}:{}",
                entry.file_name().to_string_lossy(),
                u8::from(alive)
            )
        })
        .collect();
    items.sort();
    items.join("\n")
}

async fn git_output(path: &str, args: &[&str]) -> Result<std::process::Output, AppCommandError> {
    crate::platform::process::tokio_command("git")
        .args(args)
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)
}

/// Resolve the current `HEAD` state. The common cases (on a branch / detached)
/// cost a single git invocation; the rarer unborn-branch and non-repository
/// cases fall through to `symbolic-ref` and `--is-inside-work-tree`.
async fn resolve_git_head(path: &str) -> Result<GitHeadInfo, AppCommandError> {
    // `rev-parse --git-common-dir --abbrev-ref HEAD` prints the common dir, then
    // the branch name (the literal "HEAD" when detached); it fails on an unborn
    // branch or a non-repository.
    let head = git_output(
        path,
        &["rev-parse", "--git-common-dir", "--abbrev-ref", "HEAD"],
    )
    .await?;
    if head.status.success() {
        let stdout = String::from_utf8_lossy(&head.stdout);
        let mut lines = stdout.lines();
        // 相对路径（主工作树里是 `.git`）以 `path` 为基准；绝对路径 join 后不变。
        let worktrees_fingerprint = lines
            .next()
            .map(|dir| linked_worktrees_fingerprint(&std::path::Path::new(path).join(dir.trim())));
        let name = lines.next().unwrap_or_default().trim().to_string();
        if !name.is_empty() && name != "HEAD" {
            return Ok(GitHeadInfo {
                is_repo: true,
                branch: Some(name),
                detached: false,
                short_sha: None,
                worktrees_fingerprint,
            });
        }
        // Detached HEAD — surface the short commit so the UI can label it.
        let short_sha = git_output(path, &["rev-parse", "--short", "HEAD"])
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty());
        return Ok(GitHeadInfo {
            is_repo: true,
            branch: None,
            detached: true,
            short_sha,
            worktrees_fingerprint,
        });
    }

    // Unborn branch (after `git init`, before the first commit): `symbolic-ref`
    // still resolves the branch name where `rev-parse` cannot.
    let sym = git_output(path, &["symbolic-ref", "--short", "HEAD"]).await?;
    if sym.status.success() {
        let name = String::from_utf8_lossy(&sym.stdout).trim().to_string();
        if !name.is_empty() {
            return Ok(GitHeadInfo {
                is_repo: true,
                branch: Some(name),
                detached: false,
                short_sha: None,
                worktrees_fingerprint: None,
            });
        }
    }

    // Neither resolved a branch — authoritatively decide repo-ness. An unusual
    // work tree with no resolvable branch still counts as a repo so the UI
    // offers git operations rather than "initialize".
    let inside = git_output(path, &["rev-parse", "--is-inside-work-tree"]).await?;
    let is_repo =
        inside.status.success() && String::from_utf8_lossy(&inside.stdout).trim() == "true";
    Ok(GitHeadInfo {
        is_repo,
        branch: None,
        detached: false,
        short_sha: None,
        worktrees_fingerprint: None,
    })
}

pub async fn get_git_head(path: String) -> Result<GitHeadInfo, AppCommandError> {
    resolve_git_head(&path).await
}

pub async fn get_git_branch(path: String) -> Result<Option<String>, AppCommandError> {
    Ok(resolve_git_head(&path).await?.branch)
}

pub async fn git_init(path: String) -> Result<(), AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["init"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("init", &output.stderr));
    }
    Ok(())
}

pub async fn git_pull(
    path: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<GitPullResult, AppCommandError> {
    let head_before = get_head_hash(path).await?;

    // Step 1: fetch from remote
    let mut fetch_cmd = crate::platform::process::tokio_command("git");
    fetch_cmd.args(["fetch"]).current_dir(path);
    prepare_remote_git_cmd(&mut fetch_cmd, path, credentials, db, data_dir).await;

    let fetch_output = fetch_cmd.output().await.map_err(AppCommandError::io)?;

    if !fetch_output.status.success() {
        return Err(classify_remote_git_error("fetch", &fetch_output.stderr));
    }

    // Step 2: check if upstream exists
    let upstream_check = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "@{u}"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !upstream_check.status.success() {
        return Ok(GitPullResult {
            updated_files: 0,
            conflict: None,
        });
    }
    let upstream_commit = String::from_utf8_lossy(&upstream_check.stdout)
        .trim()
        .to_string();

    // Step 3: check if we can fast-forward
    let merge_base = crate::platform::process::tokio_command("git")
        .args(["merge-base", "HEAD", "@{u}"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    let head_hash = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let base_hash = String::from_utf8_lossy(&merge_base.stdout)
        .trim()
        .to_string();
    let current_head = String::from_utf8_lossy(&head_hash.stdout)
        .trim()
        .to_string();

    if base_hash == current_head {
        let ff_output = crate::platform::process::tokio_command("git")
            .args(["merge", "--ff-only", "@{u}"])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !ff_output.status.success() {
            return Err(git_command_error("merge --ff-only", &ff_output.stderr));
        }
    } else {
        let merge_output = crate::platform::process::tokio_command("git")
            .args(["merge", "--no-commit", "@{u}"])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !merge_output.status.success() {
            let conflicted_files = detect_conflicts(path).await?;
            if !conflicted_files.is_empty() {
                let _ = crate::platform::process::tokio_command("git")
                    .args(["merge", "--abort"])
                    .current_dir(path)
                    .output()
                    .await;

                return Ok(GitPullResult {
                    updated_files: 0,
                    conflict: Some(GitConflictInfo {
                        has_conflicts: true,
                        conflicted_files,
                        operation: "pull".to_string(),
                        upstream_commit: Some(upstream_commit),
                    }),
                });
            }
            return Err(git_command_error("merge", &merge_output.stderr));
        }

        let commit_output = crate::platform::process::tokio_command("git")
            .args(["commit", "--no-edit"])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !commit_output.status.success() {
            let stderr = String::from_utf8_lossy(&commit_output.stderr);
            let stdout = String::from_utf8_lossy(&commit_output.stdout);
            if !stderr.contains("nothing to commit") && !stdout.contains("nothing to commit") {
                return Err(git_command_error("commit", &commit_output.stderr));
            }
        }
    }

    let head_after = get_head_hash(path).await?;
    let updated_files = match (head_before.as_deref(), head_after.as_deref()) {
        (Some(before), Some(after)) if before != after => {
            count_changed_files_between(path, before, after).await?
        }
        (None, Some(after)) => count_files_in_commit(path, after).await?,
        _ => 0,
    };

    Ok(GitPullResult {
        updated_files,
        conflict: None,
    })
}

/// Start a merge with the upstream branch (used by merge workspace after pull conflict detection).
/// This recreates the conflict state so that :1:, :2:, :3: stage entries are available.
/// If `upstream_commit` is provided, merge against that specific commit instead of `@{u}`.
pub async fn git_start_pull_merge(
    path: String,
    upstream_commit: Option<String>,
) -> Result<(), AppCommandError> {
    let target = upstream_commit.as_deref().unwrap_or("@{u}");
    let output = crate::platform::process::tokio_command("git")
        .args(["merge", "--no-commit", target])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    // It's expected to fail with conflicts — that's the point.
    // We just need the merge state to be active so stage entries exist.
    if !output.status.success() {
        let conflicted_files = detect_conflicts(&path).await?;
        if !conflicted_files.is_empty() {
            return Ok(()); // Conflict state is now active — merge workspace can proceed
        }
        return Err(git_command_error("merge", &output.stderr));
    }

    Ok(())
}

pub async fn git_has_merge_head(path: String) -> Result<bool, AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "--verify", "MERGE_HEAD"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    Ok(output.status.success())
}

pub async fn git_fetch(
    path: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<String, AppCommandError> {
    let mut cmd = crate::platform::process::tokio_command("git");
    cmd.args(["fetch", "--all"]).current_dir(path);
    prepare_remote_git_cmd(&mut cmd, path, credentials, db, data_dir).await;

    let output = cmd.output().await.map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(classify_remote_git_error("fetch --all", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

pub async fn git_push_info(path: String) -> Result<GitPushInfo, AppCommandError> {
    ensure_git_repo(&path)?;

    // Get current branch name
    let branch_output = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    let branch = String::from_utf8_lossy(&branch_output.stdout)
        .trim()
        .to_string();

    // Get tracking remote for current branch
    let remote_key = format!("branch.{}.remote", branch);
    let remote_output = crate::platform::process::tokio_command("git")
        .args(["config", "--get", &remote_key])
        .current_dir(&path)
        .output()
        .await;
    let tracking_remote = remote_output
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|v| !v.is_empty());

    // Get all remotes
    let remotes = git_list_remotes(path).await?;

    Ok(GitPushInfo {
        branch,
        remotes,
        tracking_remote,
    })
}

pub async fn git_push(
    data_dir: &std::path::Path,
    emitter: &EventEmitter,
    folder_id: Option<i32>,
    path: &str,
    remote: Option<&str>,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
) -> Result<GitPushResult, AppCommandError> {
    let pushed_commits = estimate_push_commit_count(path).await;

    let target_remote = remote.filter(|s| !s.is_empty()).unwrap_or("origin");

    let branch_output = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    let branch = String::from_utf8_lossy(&branch_output.stdout)
        .trim()
        .to_string();

    let upstream_check = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let current_upstream = if upstream_check.status.success() {
        Some(
            String::from_utf8_lossy(&upstream_check.stdout)
                .trim()
                .to_string(),
        )
    } else {
        None
    };

    let needs_set_upstream = match &current_upstream {
        None => true,
        Some(upstream) => !upstream.starts_with(&format!("{}/", target_remote)),
    };

    let output = if needs_set_upstream {
        let mut cmd = crate::platform::process::tokio_command("git");
        cmd.args(["push", "--set-upstream", target_remote, &branch])
            .current_dir(path);
        prepare_remote_git_cmd_with_remote(
            &mut cmd,
            path,
            Some(target_remote),
            credentials,
            db,
            data_dir,
        )
        .await;
        cmd.output().await.map_err(AppCommandError::io)?
    } else {
        let mut cmd = crate::platform::process::tokio_command("git");
        cmd.args(["push", target_remote, &branch]).current_dir(path);
        prepare_remote_git_cmd_with_remote(
            &mut cmd,
            path,
            Some(target_remote),
            credentials,
            db,
            data_dir,
        )
        .await;
        cmd.output().await.map_err(AppCommandError::io)?
    };

    if !output.status.success() {
        return Err(classify_remote_git_error("push", &output.stderr));
    }

    let upstream_set = needs_set_upstream;

    if let Some(folder_id) = folder_id {
        crate::event_bridge::emit_event(
            emitter,
            "folder://git-push-succeeded",
            GitPushSucceededEvent {
                folder_id,
                pushed_commits,
                upstream_set,
            },
        );
    }

    Ok(GitPushResult {
        pushed_commits,
        upstream_set,
    })
}

pub async fn git_new_branch(
    path: String,
    branch_name: String,
    start_point: Option<String>,
) -> Result<(), AppCommandError> {
    let mut args = vec!["checkout".to_string(), "-b".to_string(), branch_name];
    if let Some(start_point) = start_point {
        let trimmed = start_point.trim();
        if !trimmed.is_empty() {
            args.push(trimmed.to_string());
        }
    }

    let output = crate::platform::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("checkout -b", &output.stderr));
    }
    Ok(())
}

pub async fn git_worktree_add(
    path: String,
    branch_name: String,
    worktree_path: String,
) -> Result<(), AppCommandError> {
    // 校验分支是否已存在
    let check = crate::platform::process::tokio_command("git")
        .args([
            "rev-parse",
            "--verify",
            &format!("refs/heads/{}", branch_name),
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    if check.status.success() {
        return Err(
            AppCommandError::already_exists("Branch already exists").with_detail(branch_name)
        );
    }

    // 校验目录是否已存在
    if std::path::Path::new(&worktree_path).exists() {
        return Err(
            AppCommandError::already_exists("Worktree directory already exists")
                .with_detail(worktree_path),
        );
    }

    // 执行 git worktree add -b <branch> <path>
    let output = crate::platform::process::tokio_command("git")
        .args(["worktree", "add", "-b", &branch_name, &worktree_path])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("worktree add", &output.stderr));
    }
    Ok(())
}

pub async fn git_checkout(path: String, branch_name: String) -> Result<(), AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["checkout", &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("checkout", &output.stderr));
    }
    Ok(())
}

/// Whether the working tree at `path` has no uncommitted changes to *tracked*
/// files (untracked files are ignored — they survive a branch switch). Used to
/// refuse a `shared_in_root` automation before it `git checkout`s the user's
/// root tree, which would otherwise carry their in-progress edits onto the
/// target branch (or fail outright).
pub async fn git_is_clean(path: String) -> Result<bool, AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["status", "--porcelain", "--untracked-files=no"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("status", &output.stderr));
    }
    // Porcelain prints one line per changed tracked path; clean ⇒ no output.
    Ok(output.stdout.iter().all(|b| b.is_ascii_whitespace()))
}

pub async fn git_reset(path: String, commit: String, mode: String) -> Result<(), AppCommandError> {
    let mode = mode.trim().to_lowercase();
    let mode_flag = match mode.as_str() {
        "soft" | "mixed" | "hard" | "keep" => format!("--{mode}"),
        _ => {
            return Err(AppCommandError::invalid_input(
                "Reset mode must be one of: soft, mixed, hard, keep",
            ))
        }
    };

    let output = crate::platform::process::tokio_command("git")
        .args(["reset", mode_flag.as_str(), commit.as_str()])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("reset", &output.stderr));
    }

    Ok(())
}

pub async fn git_list_branches(path: String) -> Result<Vec<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let output = crate::platform::process::tokio_command("git")
        .args(["branch", "--format=%(refname:short)"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("branch", &output.stderr));
    }

    let branches = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    Ok(branches)
}

pub use super::conflicts::{
    git_abort_operation, git_conflict_file_versions, git_continue_operation, git_list_conflicts,
    git_resolve_conflict,
};
pub use super::stash::{
    git_stash_apply, git_stash_clear, git_stash_drop, git_stash_list, git_stash_pop,
    git_stash_push, git_stash_show,
};

pub async fn git_status(
    path: String,
    show_all_untracked: Option<bool>,
) -> Result<Vec<GitStatusEntry>, AppCommandError> {
    ensure_git_repo(&path)?;

    let untracked_mode = if show_all_untracked.unwrap_or(false) {
        "-uall"
    } else {
        "-unormal"
    };
    // `--no-optional-locks` keeps this read-only query from contending with
    // concurrent agent writes on `.git/index.lock`. See PR #215 follow-up.
    let output = crate::platform::process::tokio_command("git")
        .arg("--no-optional-locks")
        .args(["-c", "core.quotePath=false"])
        .args(["status", "--porcelain=v1", untracked_mode])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("status", &output.stderr));
    }

    let entries = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|l| !l.is_empty())
        .map(|line| {
            let status = line[..2].trim().to_string();
            let file = unquote_git_path(&line[3..]);
            GitStatusEntry { status, file }
        })
        .collect();
    Ok(entries)
}

pub async fn git_is_tracked(path: String, file: String) -> Result<bool, AppCommandError> {
    let literal_file = to_git_literal_pathspec(&file);
    let output = crate::platform::process::tokio_command("git")
        .args(["ls-files", "--error-unmatch", "--"])
        .arg(&literal_file)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    Ok(output.status.success())
}

pub async fn git_diff(path: String, file: Option<String>) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let literal_file = file.as_deref().map(to_git_literal_pathspec);
    let mut args = vec!["diff".to_string(), "HEAD".to_string()];
    if let Some(ref f) = literal_file {
        args.push("--".to_string());
        args.push(f.clone());
    }

    let output = crate::platform::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        // For new repos with no HEAD, fall back to diff --cached
        let mut fallback_args = vec!["diff".to_string(), "--cached".to_string()];
        if let Some(ref f) = literal_file {
            fallback_args.push("--".to_string());
            fallback_args.push(f.clone());
        }
        let fallback = crate::platform::process::tokio_command("git")
            .args(&fallback_args)
            .current_dir(&path)
            .output()
            .await
            .map_err(AppCommandError::io)?;
        return Ok(String::from_utf8_lossy(&fallback.stdout).to_string());
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub async fn git_diff_with_branch(
    path: String,
    branch: String,
    file: Option<String>,
) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let target_branch = branch.trim();
    if target_branch.is_empty() {
        return Err(AppCommandError::invalid_input(
            "Branch name cannot be empty",
        ));
    }

    let literal_file = file.as_deref().map(to_git_literal_pathspec);
    let mut args = vec![
        "diff".to_string(),
        "--no-color".to_string(),
        target_branch.to_string(),
    ];
    if let Some(ref f) = literal_file {
        args.push("--".to_string());
        args.push(f.clone());
    }

    let output = crate::platform::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(AppCommandError::external_command(
            "git diff failed",
            format!("branch={target_branch}; {stderr}"),
        ));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub async fn git_show_diff(
    path: String,
    commit: String,
    file: Option<String>,
) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let literal_file = file.as_deref().map(to_git_literal_pathspec);
    let mut args = vec![
        "show".to_string(),
        "--no-color".to_string(),
        "--format=".to_string(),
        commit,
    ];
    if let Some(ref f) = literal_file {
        args.push("--".to_string());
        args.push(f.clone());
    }

    let output = crate::platform::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("show", &output.stderr));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub async fn git_show_file(
    path: String,
    file: String,
    ref_name: Option<String>,
) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let git_ref = ref_name.unwrap_or_else(|| "HEAD".to_string());
    let file_spec = format!("{}:{}", git_ref, file);

    let output = crate::platform::process::tokio_command("git")
        .args(["show", &file_spec])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        // 这个 ref 下没有该文件（新文件 / 首个提交没有 `~1` / 空仓库）当空内容；其余是真错误，抛出去显示原因。
        if missing_at_ref(&output.stderr) {
            return Ok(String::new());
        }
        return Err(git_command_error("show", &output.stderr));
    }

    let bytes = &output.stdout;
    if bytes.iter().take(2048).any(|b| *b == 0) {
        return Err(
            AppCommandError::invalid_input("Binary files are not supported").with_detail(file_spec),
        );
    }

    Ok(String::from_utf8_lossy(bytes).to_string())
}

/// `git show <ref>:<path>` 的失败是不是「该 ref 下没有这个路径 / 没有这个 ref」（子进程已固定 C 语言环境）。
fn missing_at_ref(stderr: &[u8]) -> bool {
    let text = String::from_utf8_lossy(stderr);
    [
        "does not exist in",
        "exists on disk, but not in",
        "invalid object name",
    ]
    .iter()
    .any(|pattern| text.contains(pattern))
}

pub async fn git_commit(
    emitter: &EventEmitter,
    folder_id: Option<i32>,
    conn: &sea_orm::DatabaseConnection,
    path: &str,
    message: &str,
    files: &[String],
    amend: bool,
) -> Result<GitCommitResult, AppCommandError> {
    if message.trim().is_empty() {
        return Err(AppCommandError::invalid_input(
            "Commit message cannot be empty",
        ));
    }

    // 改写上一条提交的信息：`--only` 不带路径时只改信息，不碰暂存区与工作区。
    if !amend {
        // Find files already staged for deletion — git add would fail on these
        // because they no longer exist in either the working tree or the index.
        let staged_deletions: std::collections::HashSet<String> =
            crate::platform::process::tokio_command("git")
                .args(["diff", "--cached", "--name-only", "--diff-filter=D", "-z"])
                .current_dir(path)
                .output()
                .await
                .ok()
                .map(|o| {
                    String::from_utf8_lossy(&o.stdout)
                        .split('\0')
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                        .collect()
                })
                .unwrap_or_default();

        // Stage only files that aren't already staged deletions
        let files_to_add: Vec<_> = files
            .iter()
            .filter(|f| !staged_deletions.contains(f.as_str()))
            .collect();

        if !files_to_add.is_empty() {
            let mut add_args = vec!["add".to_string(), "--".to_string()];
            add_args.extend(
                files_to_add
                    .iter()
                    .map(|file| to_git_literal_pathspec(file)),
            );

            let add_output = crate::platform::process::tokio_command("git")
                .args(&add_args)
                .current_dir(path)
                .output()
                .await
                .map_err(AppCommandError::io)?;

            if !add_output.status.success() {
                return Err(git_command_error("add", &add_output.stderr));
            }
        }
    }

    // Resolve commit author from matching account (e.g. GitHub username)
    let author_override = crate::git::credential::resolve_commit_author(path, conn).await;

    // Commit
    let mut commit_cmd = crate::platform::process::tokio_command("git");
    if let Some((ref name, ref email)) = author_override {
        commit_cmd.args([
            "-c",
            &format!("user.name={name}"),
            "-c",
            &format!("user.email={email}"),
        ]);
    }
    commit_cmd.arg("commit");
    if amend {
        commit_cmd.args(["--amend", "--only"]);
    }
    commit_cmd.args(["-m", message]).current_dir(path);

    let commit_output = commit_cmd.output().await.map_err(AppCommandError::io)?;

    if !commit_output.status.success() {
        return Err(git_command_error("commit", &commit_output.stderr));
    }

    let hash = crate::platform::process::tokio_command("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(path)
        .output()
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let committed_files = count_files_in_commit(path, "HEAD")
        .await
        .unwrap_or(if amend { 0 } else { files.len() });

    if let Some(folder_id) = folder_id {
        crate::event_bridge::emit_event(
            emitter,
            "folder://git-commit-succeeded",
            GitCommitSucceededEvent {
                folder_id,
                committed_files,
            },
        );
    }

    Ok(GitCommitResult {
        committed_files,
        hash,
    })
}

pub async fn git_rollback_file(path: String, file: String) -> Result<(), AppCommandError> {
    let target = file.trim();
    if target.is_empty() {
        return Err(AppCommandError::invalid_input("File path cannot be empty"));
    }

    let literal_file = to_git_literal_pathspec(target);
    let restore_output = crate::platform::process::tokio_command("git")
        .args([
            "restore",
            "--source=HEAD",
            "--staged",
            "--worktree",
            "--",
            &literal_file,
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if restore_output.status.success() {
        return Ok(());
    }

    let restore_stderr = String::from_utf8_lossy(&restore_output.stderr)
        .trim()
        .to_string();
    let restore_stderr_lower = restore_stderr.to_lowercase();
    let supports_restore = !restore_stderr_lower.contains("unknown option")
        && !restore_stderr_lower.contains("unknown switch")
        && !restore_stderr_lower.contains("not a git command")
        && !restore_stderr_lower.contains("did you mean");

    if supports_restore {
        return Err(AppCommandError::external_command(
            "git restore failed",
            restore_stderr,
        ));
    }

    let _ = crate::platform::process::tokio_command("git")
        .args(["reset", "HEAD", "--", &literal_file])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let checkout_output = crate::platform::process::tokio_command("git")
        .args(["checkout", "--", &literal_file])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !checkout_output.status.success() {
        return Err(git_command_error("checkout --", &checkout_output.stderr));
    }

    Ok(())
}

pub async fn git_add_files(path: String, files: Vec<String>) -> Result<(), AppCommandError> {
    if files.is_empty() {
        return Ok(());
    }

    let mut args = vec!["add".to_string(), "--".to_string()];
    args.extend(files.iter().map(|file| to_git_literal_pathspec(file)));

    let output = crate::platform::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("add", &output.stderr));
    }

    Ok(())
}

pub async fn git_list_all_branches(path: String) -> Result<GitBranchList, AppCommandError> {
    ensure_git_repo(&path)?;

    let local_fut = crate::platform::process::tokio_command("git")
        .args(["branch", "--format=%(HEAD)%00%(refname:short)"])
        .current_dir(&path)
        .output();

    let remote_fut = crate::platform::process::tokio_command("git")
        .args(["branch", "-r", "--format=%(refname:short)"])
        .current_dir(&path)
        .output();

    let wt_fut = crate::platform::process::tokio_command("git")
        .args(["worktree", "list", "--porcelain"])
        .current_dir(&path)
        .output();

    let (local_output, remote_output, wt_output) = tokio::join!(local_fut, remote_fut, wt_fut);

    let local_output = local_output.map_err(AppCommandError::io)?;
    if !local_output.status.success() {
        return Err(git_command_error("branch", &local_output.stderr));
    }

    let mut local = Vec::new();
    let mut current_branch = None;
    for line in String::from_utf8_lossy(&local_output.stdout).lines() {
        let Some((head_mark, name)) = line.split_once('\0') else {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                local.push(trimmed.to_string());
            }
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        if head_mark.trim() == "*" {
            current_branch = Some(name.to_string());
        }
        local.push(name.to_string());
    }

    let remote: Vec<String> = match remote_output {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty() && !l.contains("HEAD") && l.contains('/'))
            .collect(),
        _ => vec![],
    };

    // Parse worktree entries, excluding the current worktree (path itself)
    let worktree_branches: Vec<String> = match wt_output {
        Ok(output) if output.status.success() => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let canonical_path =
                std::fs::canonicalize(&path).unwrap_or_else(|_| PathBuf::from(&path));
            let mut branches = Vec::new();
            let mut current_wt_path: Option<String> = None;
            for line in stdout.lines() {
                if let Some(wt) = line.strip_prefix("worktree ") {
                    current_wt_path = Some(wt.trim().to_string());
                } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
                    if let Some(ref wt) = current_wt_path {
                        let wt_canonical =
                            std::fs::canonicalize(wt).unwrap_or_else(|_| PathBuf::from(wt));
                        if wt_canonical != canonical_path {
                            branches.push(b.trim().to_string());
                        }
                    }
                } else if line.is_empty() {
                    current_wt_path = None;
                }
            }
            branches
        }
        _ => vec![],
    };

    Ok(GitBranchList {
        local,
        remote,
        worktree_branches,
        current_branch,
    })
}

pub use berth_project_core::service::folder_service::parse_worktrees;

pub async fn git_list_remotes(path: String) -> Result<Vec<GitRemote>, AppCommandError> {
    ensure_git_repo(&path)?;

    let output = crate::platform::process::tokio_command("git")
        .args(["remote", "-v"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote -v", &output.stderr));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut seen = HashSet::new();
    let mut remotes = Vec::new();
    for line in stdout.lines() {
        // Format: "name\turl (fetch|push)"
        if !line.ends_with("(fetch)") {
            continue;
        }
        let Some((name, rest)) = line.split_once('\t') else {
            continue;
        };
        let url = rest.trim_end_matches("(fetch)").trim();
        if seen.insert(name.to_string()) {
            remotes.push(GitRemote {
                name: name.to_string(),
                url: url.to_string(),
            });
        }
    }
    Ok(remotes)
}

pub async fn git_fetch_remote(
    path: &str,
    name: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<String, AppCommandError> {
    let mut cmd = crate::platform::process::tokio_command("git");
    cmd.args(["fetch", name]).current_dir(path);
    prepare_remote_git_cmd_with_remote(&mut cmd, path, Some(name), credentials, db, data_dir).await;

    let output = cmd.output().await.map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(classify_remote_git_error("fetch", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

pub async fn git_add_remote(
    path: String,
    name: String,
    url: String,
) -> Result<(), AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["remote", "add", &name, &url])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote add", &output.stderr));
    }
    Ok(())
}

pub async fn git_remove_remote(path: String, name: String) -> Result<(), AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["remote", "remove", &name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote remove", &output.stderr));
    }
    Ok(())
}

pub async fn git_set_remote_url(
    path: String,
    name: String,
    url: String,
) -> Result<(), AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["remote", "set-url", &name, &url])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote set-url", &output.stderr));
    }
    Ok(())
}

pub async fn git_merge(
    path: String,
    branch_name: String,
) -> Result<GitMergeResult, AppCommandError> {
    // Count commits to be merged before performing merge
    let count_output = crate::platform::process::tokio_command("git")
        .args(["rev-list", "--count", &format!("HEAD..{}", branch_name)])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let merged_commits = if count_output.status.success() {
        String::from_utf8_lossy(&count_output.stdout)
            .trim()
            .parse::<usize>()
            .unwrap_or(0)
    } else {
        0
    };

    let output = crate::platform::process::tokio_command("git")
        .args(["merge", &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        let conflicted_files = detect_conflicts(&path).await?;
        if !conflicted_files.is_empty() {
            return Ok(GitMergeResult {
                merged_commits,
                conflict: Some(GitConflictInfo {
                    has_conflicts: true,
                    conflicted_files,
                    operation: "merge".to_string(),
                    upstream_commit: None,
                }),
            });
        }
        return Err(git_command_error("merge", &output.stderr));
    }
    Ok(GitMergeResult {
        merged_commits,
        conflict: None,
    })
}

pub async fn git_rebase(
    path: String,
    branch_name: String,
) -> Result<GitRebaseResult, AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["rebase", &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        let conflicted_files = detect_conflicts(&path).await?;
        if !conflicted_files.is_empty() {
            return Ok(GitRebaseResult {
                message: String::from_utf8_lossy(&output.stdout).trim().to_string(),
                conflict: Some(GitConflictInfo {
                    has_conflicts: true,
                    conflicted_files,
                    operation: "rebase".to_string(),
                    upstream_commit: None,
                }),
            });
        }
        return Err(git_command_error("rebase", &output.stderr));
    }
    Ok(GitRebaseResult {
        message: String::from_utf8_lossy(&output.stdout).trim().to_string(),
        conflict: None,
    })
}

pub async fn git_delete_branch(
    path: String,
    branch_name: String,
    force: bool,
) -> Result<String, AppCommandError> {
    let flag = if force { "-D" } else { "-d" };
    let output = crate::platform::process::tokio_command("git")
        .args(["branch", flag, &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error(&format!("branch {flag}"), &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub async fn git_delete_remote_branch(
    path: &str,
    remote: &str,
    branch: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<String, AppCommandError> {
    let mut cmd = crate::platform::process::tokio_command("git");
    cmd.args(["push", remote, "--delete", branch])
        .current_dir(path);
    prepare_remote_git_cmd_with_remote(&mut cmd, path, Some(remote), credentials, db, data_dir)
        .await;

    let output = cmd.output().await.map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(classify_remote_git_error("push --delete", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

fn to_git_literal_pathspec(path: &str) -> String {
    format!(":(literal){path}")
}

/// Remove surrounding quotes from a git output path.
/// Git quotes paths containing non-ASCII or special characters, e.g.
/// `"path/\344\270\255\346\226\207.txt"`.  With `core.quotePath=false`
/// the octal escapes are gone, but the quotes may still appear for paths
/// with spaces, tabs, etc.
pub(crate) fn unquote_git_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Serialize)]
pub struct GitCommitDay {
    /// 本地日期 `YYYY-MM-DD`
    pub date: String,
    pub count: u32,
}

/// 近 `days` 天每天的提交数（所有分支，按作者日期），首页提交热力用。不是 git 仓库时为空。
pub async fn git_commit_days(
    path: String,
    days: u32,
) -> Result<Vec<GitCommitDay>, AppCommandError> {
    let output = crate::platform::process::tokio_command("git")
        .args(["log", "--all", "--format=%ad", "--date=short"])
        .arg(format!("--since={days}.days"))
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    if !output.status.success() {
        return Ok(Vec::new());
    }
    Ok(count_commit_days(&String::from_utf8_lossy(&output.stdout)))
}

fn count_commit_days(stdout: &str) -> Vec<GitCommitDay> {
    let mut days = std::collections::BTreeMap::<&str, u32>::new();
    for line in stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        *days.entry(line).or_default() += 1;
    }
    days.into_iter()
        .map(|(date, count)| GitCommitDay {
            date: date.to_owned(),
            count,
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub async fn git_log(
    path: String,
    limit: Option<u32>,
    branch: Option<String>,
    remote: Option<String>,
    skip: Option<u32>,
    author: Option<String>,
    all_branches: Option<bool>,
    with_files: Option<bool>,
    include_unpushed: Option<bool>,
) -> Result<GitLogResult, AppCommandError> {
    ensure_git_repo(&path)?;

    const COMMIT_META_PREFIX: &str = "__COMMIT__\0";
    const MESSAGE_END_MARKER: &str = "__COMMIT_MESSAGE_END__";

    let all_branches = all_branches.unwrap_or(false);
    // Per-commit file changes (`--raw --numstat`) diff every commit against its
    // parent, which dominates the cost of a page. Callers that only need the
    // commit list (the log tab, which lazy-loads a commit's files on expand via
    // git_commit_files) pass with_files=false to skip it. Defaults to true for
    // back-compat (e.g. the push window renders files inline).
    let with_files = with_files.unwrap_or(true);
    let include_unpushed = include_unpushed.unwrap_or(true);

    // Offset for paginated (infinite-scroll) loading: the frontend requests
    // successive pages by their running commit count.
    let skip = skip.unwrap_or(0);
    let requested_limit = limit.unwrap_or(100);
    // 多取 1 条用于精确计算 has_more，返回前截断到 requested_limit。
    let limit_str = format!("-{}", requested_limit.saturating_add(1));
    let mut args = vec![
        "log".to_string(),
        limit_str,
        format!("--format=__COMMIT__%x00%h%x00%H%x00%an%x00%aI%n%B%n{MESSAGE_END_MARKER}"),
    ];
    if with_files {
        args.push("--raw".to_string());
        args.push("--numstat".to_string());
        args.push("--no-renames".to_string());
    } else if include_unpushed {
        // 列表也要显示每个提交的 +/- 行数：shortstat 只出一行合计，不列文件。
        // 当调用方连 unpushed 都不要（如首页 worktree 最近提交摘要）时连 shortstat 也跳过，零 diff 开销。
        args.push("--shortstat".to_string());
    }
    if skip > 0 {
        args.push(format!("--skip={}", skip));
    }
    // Author filter (IDEA-style "User" filter): match the EXACT author name via
    // an anchored, BRE-escaped pattern (see git_author_match_pattern) so e.g.
    // "Alice" does not also match "Alice Smith" or a commit whose email contains
    // "alice". `--basic-regexp` pins the pattern language so a user's
    // grep.patternType config can't reinterpret it. Must precede the
    // revision/pathspec arg below.
    if let Some(ref a) = author {
        if !a.is_empty() {
            args.push("--basic-regexp".to_string());
            args.push(format!("--author={}", git_author_match_pattern(a)));
        }
    }
    // `--all` (all refs) is the default "all branches" view; an explicit branch
    // narrows to that ref. `--all` wins if both are somehow set.
    if all_branches {
        args.push("--all".to_string());
    } else if let Some(ref b) = branch {
        args.push(b.clone());
    }
    // 并发执行 `git log` 与 `get_unpushed_hashes`，省掉一次串行子进程等待。
    let log_limit = skip.saturating_add(requested_limit);
    let log_fut = crate::platform::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(&args)
        .current_dir(&path)
        .output();
    let unpushed_fut = async {
        if include_unpushed {
            get_unpushed_hashes(
                &path,
                log_limit,
                remote.as_deref(),
                branch.as_deref(),
                all_branches,
                author.as_deref(),
            )
            .await
        } else {
            Ok((None, false))
        }
    };
    let (log_output, unpushed_result) = tokio::join!(log_fut, unpushed_fut);
    let output = log_output.map_err(AppCommandError::io)?;

    if !output.status.success() {
        // Empty repo (no commits yet) — return empty list instead of error
        let stderr_str = String::from_utf8_lossy(&output.stderr);
        if stderr_str.contains("does not have any commits yet")
            || stderr_str.contains("unknown revision or path not in the working tree")
        {
            return Ok(GitLogResult {
                entries: Vec::new(),
                has_upstream: false,
                has_more: false,
            });
        }
        return Err(git_command_error("log", &output.stderr));
    }

    let mut entries = Vec::<GitLogEntry>::new();
    let mut current: Option<GitLogEntryBuilder> = None;
    let mut reading_message = false;

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if let Some(meta) = line.strip_prefix(COMMIT_META_PREFIX) {
            if let Some(entry) = current.take() {
                entries.push(entry.finish());
            }

            let parts: Vec<&str> = meta.splitn(4, '\0').collect();
            if parts.len() == 4 {
                current = Some(GitLogEntryBuilder::new(parts));
                reading_message = true;
            } else {
                reading_message = false;
            }
            continue;
        }

        let Some(entry) = current.as_mut() else {
            continue;
        };

        if reading_message {
            if line == MESSAGE_END_MARKER {
                reading_message = false;
                entry.finalize_message();
            } else {
                entry.push_message_line(line);
            }
            continue;
        }

        if line.is_empty() {
            continue;
        }

        if let Some((additions, deletions)) = parse_shortstat_line(line) {
            entry.additions = additions;
            entry.deletions = deletions;
            continue;
        }

        if line.starts_with(':') {
            if let Some((status, file_path)) = parse_raw_file_line(line) {
                let file = entry.get_or_insert_file(file_path);
                file.status = status;
            }
            continue;
        }

        if let Some((additions, deletions, file_path)) = parse_numstat_file_line(line) {
            let file = entry.get_or_insert_file(file_path);
            file.additions = additions;
            file.deletions = deletions;
        }
    }

    if let Some(entry) = current {
        entries.push(entry.finish());
    }

    let has_more = entries.len() > requested_limit as usize;
    entries.truncate(requested_limit as usize);

    let (unpushed_hashes, has_upstream) = unpushed_result.unwrap_or((None, false));
    for entry in entries.iter_mut() {
        entry.pushed = unpushed_hashes
            .as_ref()
            .map(|hashes| !hashes.contains(&entry.full_hash));
    }

    Ok(GitLogResult {
        entries,
        has_upstream,
        has_more,
    })
}

pub async fn git_commit_branches(
    path: String,
    commit: String,
) -> Result<Vec<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let contains_arg = format!("--contains={commit}");
    let output = crate::platform::process::tokio_command("git")
        .args([
            "for-each-ref",
            &contains_arg,
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes",
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("for-each-ref", &output.stderr));
    }

    let mut seen = HashSet::new();
    let mut branches = Vec::new();

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let branch = line.trim();
        if branch.is_empty() || branch.ends_with("/HEAD") {
            continue;
        }

        if seen.insert(branch.to_string()) {
            branches.push(branch.to_string());
        }
    }

    branches.sort();
    Ok(branches)
}

/// Build a `git log --author` pattern matching EXACTLY the given author name
/// (`%an`) — not a substring, and not a match inside the email. The name is
/// escaped for basic regular expressions (BRE) and anchored to the start of the
/// "Name <email>" author ident with a trailing " <", so "Alice" matches
/// "Alice <…>" but not "Alice Smith <…>" nor "Bob <alice@…>". Pair with
/// `--basic-regexp` so the escaping is interpreted as BRE regardless of the
/// user's grep.patternType config. Note `|`, `+`, `?`, `(`, `)`, `{`, `}` are
/// literal in BRE, so they are intentionally left unescaped. Pure — unit-tested
/// without a repo.
fn git_author_match_pattern(name: &str) -> String {
    let mut escaped = String::with_capacity(name.len() + 4);
    for ch in name.chars() {
        if matches!(ch, '\\' | '.' | '*' | '[' | ']' | '^' | '$') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    format!("^{escaped} <")
}

/// The configured commit author name (`git config user.name`) so the author
/// filter can offer a pinned "me" quick-select. Best-effort: absent/blank →
/// None. Cheap (no history walk), unlike a full repo author scan.
pub async fn git_current_user(path: String) -> Result<Option<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let output = crate::platform::process::tokio_command("git")
        .args(["config", "user.name"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Ok(None);
    }
    let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(if name.is_empty() { None } else { Some(name) })
}

/// Parse `git shortlog -sne` output into a de-duplicated, frequency-ordered list
/// of author names whose name contains `query` (case-insensitive). shortlog lines
/// look like `"   123\tAlice <alice@example.com>"` (a padded count, a tab, then
/// `Name <email>`); we return just the display names. Pure — unit-tested without
/// a repo.
fn filter_shortlog_authors(stdout: &str, query: &str, limit: usize) -> Vec<String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in stdout.lines() {
        // Strip the leading count column ("   123\t").
        let rest = match line.split_once('\t') {
            Some((_count, rest)) => rest.trim(),
            None => continue,
        };
        // Drop the trailing " <email>" so we key on the display name only (the
        // author filter matches names, see git_author_match_pattern).
        let name = match rest.rsplit_once(" <") {
            Some((name, _email)) => name.trim(),
            None => rest,
        };
        if name.is_empty() || !name.to_lowercase().contains(&needle) {
            continue;
        }
        // Same author under two emails collapses to one name (first = most
        // frequent, since shortlog is count-sorted).
        if seen.insert(name.to_string()) {
            out.push(name.to_string());
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

/// On-demand author search for the log filter: real commit authors whose name
/// matches `query` (case-insensitive substring), most-active first. Backed by
/// `git shortlog -s -n -e --all` (dedup + counts across all refs). Unlike a full
/// upfront author scan (removed for perf), this runs only while the user is
/// actively typing in the filter box (debounced client-side), so the history walk
/// is paid on demand.
pub async fn git_search_authors(
    path: String,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    // `--all` summarizes every ref; `-s -n -e` = counts only, sorted by count
    // desc, identities distinguished by email. stdin is nulled so shortlog never
    // blocks trying to read a revision range from a (possibly piped) stdin.
    let output = crate::platform::process::tokio_command("git")
        .args(["shortlog", "-s", "-n", "-e", "--all"])
        .current_dir(&path)
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("shortlog", &output.stderr));
    }

    let limit = limit.unwrap_or(20).clamp(1, 100) as usize;
    Ok(filter_shortlog_authors(
        &String::from_utf8_lossy(&output.stdout),
        trimmed,
        limit,
    ))
}

/// File changes for a single commit, loaded on demand when a commit row is
/// expanded (git_log with with_files=false omits these to keep the list fast).
/// Same `--raw`/`--numstat` shape as git_log so the same parsing applies.
pub async fn git_commit_files(
    path: String,
    commit: String,
) -> Result<Vec<GitLogFileChange>, AppCommandError> {
    ensure_git_repo(&path)?;

    // `--first-parent` keeps merge commits on a normal (first-parent) diff
    // instead of git show's default combined (`--cc`) output, whose `--raw`
    // section uses a different shape that would mis-parse (files defaulting to
    // "M"). This matches the first-parent diff git_log itself produces.
    let output = crate::platform::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args([
            "show",
            "--format=",
            "--first-parent",
            "--raw",
            "--numstat",
            "--no-renames",
            &commit,
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("show", &output.stderr));
    }

    // `git show` for a single commit emits the same `:`-prefixed raw lines and
    // numstat lines git_log parses; reuse the same builder to merge them.
    let mut builder = GitLogFilesBuilder::default();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if line.is_empty() {
            continue;
        }
        if line.starts_with(':') {
            if let Some((status, file_path)) = parse_raw_file_line(line) {
                builder.get_or_insert_file(file_path).status = status;
            }
            continue;
        }
        if let Some((additions, deletions, file_path)) = parse_numstat_file_line(line) {
            let file = builder.get_or_insert_file(file_path);
            file.additions = additions;
            file.deletions = deletions;
        }
    }

    Ok(builder.files)
}
#[derive(Default)]
struct GitLogFilesBuilder {
    files: Vec<GitLogFileChange>,
    index_by_path: HashMap<String, usize>,
}

impl GitLogFilesBuilder {
    fn get_or_insert_file(&mut self, path: String) -> &mut GitLogFileChange {
        let index = if let Some(index) = self.index_by_path.get(&path) {
            *index
        } else {
            self.files.push(GitLogFileChange {
                path: path.clone(),
                status: "M".to_string(),
                additions: 0,
                deletions: 0,
            });
            let index = self.files.len() - 1;
            self.index_by_path.insert(path, index);
            index
        };

        &mut self.files[index]
    }
}

struct GitLogEntryBuilder {
    hash: String,
    full_hash: String,
    author: String,
    date: String,
    message: String,
    files: GitLogFilesBuilder,
    additions: u32,
    deletions: u32,
}

impl GitLogEntryBuilder {
    fn new(parts: Vec<&str>) -> Self {
        Self {
            hash: parts[0].to_string(),
            full_hash: parts[1].to_string(),
            author: parts[2].to_string(),
            date: parts[3].to_string(),
            message: String::new(),
            files: GitLogFilesBuilder::default(),
            additions: 0,
            deletions: 0,
        }
    }

    fn push_message_line(&mut self, line: &str) {
        if !self.message.is_empty() {
            self.message.push('\n');
        }
        self.message.push_str(line);
    }

    fn finalize_message(&mut self) {
        self.message = self.message.trim_end_matches('\n').to_string();
    }

    fn get_or_insert_file(&mut self, path: String) -> &mut GitLogFileChange {
        self.files.get_or_insert_file(path)
    }

    fn finish(self) -> GitLogEntry {
        let files = &self.files.files;
        let (additions, deletions) = if files.is_empty() {
            (self.additions, self.deletions)
        } else {
            files.iter().fold((0, 0), |(a, d), file| {
                (a + file.additions, d + file.deletions)
            })
        };
        GitLogEntry {
            hash: self.hash,
            full_hash: self.full_hash,
            author: self.author,
            date: self.date,
            message: self.message,
            files: self.files.files,
            additions,
            deletions,
            pushed: None,
        }
    }
}

fn parse_raw_file_line(line: &str) -> Option<(String, String)> {
    let mut parts = line.split('\t');
    let meta = parts.next()?;
    let file_path = unquote_git_path(parts.next()?);
    let status = meta
        .split_whitespace()
        .last()
        .and_then(|v| v.chars().next())
        .unwrap_or('M')
        .to_string();
    Some((status, file_path))
}

/// ` 3 files changed, 10 insertions(+), 2 deletions(-)`（插入或删除为 0 时那段不出现）。
fn parse_shortstat_line(line: &str) -> Option<(u32, u32)> {
    let line = line.trim();
    if !line.contains(" changed") || line.contains('\t') {
        return None;
    }
    let mut additions = 0;
    let mut deletions = 0;
    for part in line.split(", ") {
        let mut words = part.split_whitespace();
        let count = words.next().and_then(|n| n.parse::<u32>().ok());
        match (count, words.next()) {
            (Some(n), Some(word)) if word.starts_with("insertion") => additions = n,
            (Some(n), Some(word)) if word.starts_with("deletion") => deletions = n,
            _ => {}
        }
    }
    Some((additions, deletions))
}

fn parse_numstat_file_line(line: &str) -> Option<(u32, u32, String)> {
    let mut parts = line.splitn(3, '\t');
    let additions = parse_numstat_count(parts.next()?);
    let deletions = parse_numstat_count(parts.next()?);
    let file_path = unquote_git_path(parts.next()?);
    Some((additions, deletions, file_path))
}

fn parse_numstat_count(value: &str) -> u32 {
    if value == "-" {
        return 0;
    }

    value.parse::<u32>().unwrap_or(0)
}

/// Returns (unpushed_hashes, has_upstream).
async fn get_unpushed_hashes(
    path: &str,
    limit: u32,
    remote_override: Option<&str>,
    branch: Option<&str>,
    all_branches: bool,
    author: Option<&str>,
) -> Result<(Option<HashSet<String>>, bool), AppCommandError> {
    let limit_arg = format!("-{}", limit);

    // All-branches view: a commit counts as "pushed" iff it is reachable from any
    // remote-tracking ref. "unpushed" = commits the log (`git log --all`) shows
    // that sit on no remote. Two things must line up with git_log so every
    // *displayed* commit gets a correct, definite badge:
    //  - Walk the SAME `--all` ref universe (not just `--branches`), so tag-/
    //    stash-only commits that appear in the log are classified too (walking
    //    only `--branches` would leave them absent from the set → wrongly
    //    "pushed").
    //  - Apply the SAME `--author` filter (anchored BRE, see
    //    git_author_match_pattern), so a sparse author-filtered page's commits
    //    fall inside the `-{limit}` window instead of being pushed past it by
    //    unrelated commits and mislabeled "pushed".
    // The status is always definite (never "unknown"): with no remote-tracking
    // refs `--not --remotes` is a no-op, so every listed commit reads "not
    // pushed" — accurate, nothing is on a remote — instead of a question mark.
    if all_branches {
        // Drives only the has_upstream flag; push status is resolved regardless.
        let has_remotes = crate::platform::process::tokio_command("git")
            .args(["for-each-ref", "--count=1", "refs/remotes"])
            .current_dir(path)
            .output()
            .await
            .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
            .unwrap_or(false);
        let mut rev_args = vec!["rev-list".to_string(), limit_arg.clone()];
        if let Some(a) = author.filter(|a| !a.is_empty()) {
            rev_args.push("--basic-regexp".to_string());
            rev_args.push(format!("--author={}", git_author_match_pattern(a)));
        }
        rev_args.push("--all".to_string());
        rev_args.push("--not".to_string());
        rev_args.push("--remotes".to_string());
        let output = crate::platform::process::tokio_command("git")
            .args(&rev_args)
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;
        if !output.status.success() {
            return Ok((None, has_remotes));
        }
        let hashes = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter(|line| !line.is_empty())
            .map(|line| line.to_string())
            .collect::<HashSet<_>>();
        return Ok((Some(hashes), has_remotes));
    }

    // If viewing a remote branch (e.g. "origin/main"), all commits are pushed
    if let Some(b) = branch {
        let is_remote = crate::platform::process::tokio_command("git")
            .args([
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/remotes/{}", b),
            ])
            .current_dir(path)
            .output()
            .await
            .is_ok_and(|o| o.status.success());
        if is_remote {
            return Ok((Some(HashSet::new()), true));
        }
    }

    // The local ref to compare: specified branch or HEAD
    let local_ref = branch.unwrap_or("HEAD");

    // Check upstream for the target branch
    let upstream_arg = if branch.is_some() {
        format!("{}@{{upstream}}", local_ref)
    } else {
        "@{upstream}".to_string()
    };

    let upstream_output = crate::platform::process::tokio_command("git")
        .args([
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            &upstream_arg,
        ])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let has_upstream = upstream_output.status.success()
        && !String::from_utf8_lossy(&upstream_output.stdout)
            .trim()
            .is_empty();

    // Determine the comparison target for unpushed commits.
    // We compare against <remote>/<branch> specifically rather than all remote
    // branches, so that commits shared with other remote branches still appear.
    let rev_list_output = if has_upstream && remote_override.is_none() {
        // Fast path: branch has an upstream tracking ref, use it directly
        let upstream = String::from_utf8_lossy(&upstream_output.stdout)
            .trim()
            .to_string();
        let range = format!("{upstream}..{local_ref}");
        crate::platform::process::tokio_command("git")
            .args(["rev-list", &limit_arg, &range])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?
    } else {
        // Either remote_override is specified or no upstream exists.
        // Resolve the branch name and the target remote.
        let branch_name = if let Some(b) = branch {
            b.to_string()
        } else {
            let branch_output = crate::platform::process::tokio_command("git")
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(path)
                .output()
                .await
                .map_err(AppCommandError::io)?;
            if !branch_output.status.success() {
                return Ok((None, has_upstream));
            }
            let name = String::from_utf8_lossy(&branch_output.stdout)
                .trim()
                .to_string();
            if name.is_empty() || name == "HEAD" {
                return Ok((None, has_upstream));
            }
            name
        };

        let remote = if let Some(r) = remote_override {
            r.to_string()
        } else {
            let remote_key = format!("branch.{}.remote", branch_name);
            let remote_output = crate::platform::process::tokio_command("git")
                .args(["config", "--get", &remote_key])
                .current_dir(path)
                .output()
                .await;
            remote_output
                .ok()
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "origin".to_string())
        };

        // Try comparing against <remote>/<branch> directly
        let remote_branch_ref = format!("refs/remotes/{}/{}", remote, branch_name);
        let verify_output = crate::platform::process::tokio_command("git")
            .args(["rev-parse", "--verify", "--quiet", &remote_branch_ref])
            .current_dir(path)
            .output()
            .await;
        let remote_branch_exists = verify_output.is_ok_and(|o| o.status.success());

        if remote_branch_exists {
            let range = format!("{}/{}..{}", remote, branch_name, local_ref);
            crate::platform::process::tokio_command("git")
                .args(["rev-list", &limit_arg, &range])
                .current_dir(path)
                .output()
                .await
                .map_err(AppCommandError::io)?
        } else {
            // Branch doesn't exist on remote yet (new branch).
            // Try merge-base with the remote's default branch to show
            // the meaningful divergence point.
            let remote_head = format!("{}/HEAD", remote);
            let mb_output = crate::platform::process::tokio_command("git")
                .args(["merge-base", local_ref, &remote_head])
                .current_dir(path)
                .output()
                .await;
            let merge_base = mb_output
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty());

            if let Some(base) = merge_base {
                let range = format!("{}..{}", base, local_ref);
                crate::platform::process::tokio_command("git")
                    .args(["rev-list", &limit_arg, &range])
                    .current_dir(path)
                    .output()
                    .await
                    .map_err(AppCommandError::io)?
            } else {
                // Last resort: compare against all branches on the remote
                let remote_arg = format!("--remotes={}", remote);
                crate::platform::process::tokio_command("git")
                    .args(["rev-list", &limit_arg, local_ref, "--not", &remote_arg])
                    .current_dir(path)
                    .output()
                    .await
                    .map_err(AppCommandError::io)?
            }
        }
    };

    if !rev_list_output.status.success() {
        return Ok((None, has_upstream));
    }

    let hashes = String::from_utf8_lossy(&rev_list_output.stdout)
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| line.to_string())
        .collect::<HashSet<_>>();

    Ok((Some(hashes), has_upstream))
}

#[cfg(test)]
mod tests {
    #[test]
    fn commit_days_are_counted_per_date() {
        let days = super::count_commit_days("2026-11-02\n2026-11-01\n2026-11-02\n\n");
        let pairs: Vec<_> = days.iter().map(|d| (d.date.as_str(), d.count)).collect();
        assert_eq!(pairs, [("2026-11-01", 1), ("2026-11-02", 2)]);
    }

    #[test]
    fn shortstat_line_counts_insertions_and_deletions() {
        assert_eq!(
            super::parse_shortstat_line(" 3 files changed, 10 insertions(+), 2 deletions(-)"),
            Some((10, 2))
        );
        assert_eq!(
            super::parse_shortstat_line(" 1 file changed, 4 deletions(-)"),
            Some((0, 4))
        );
        assert_eq!(super::parse_shortstat_line("12\t3\tsrc/changed.rs"), None);
    }

    use super::*;

    #[tokio::test]
    async fn git_show_file_empty_only_when_missing_at_ref() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_string_lossy().into_owned();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .current_dir(dir.path())
                .output()
                .unwrap()
        };
        git(&["init", "-q"]);
        std::fs::write(dir.path().join("a.txt"), "x\n").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-qm", "1"]);
        std::fs::write(dir.path().join("b.txt"), "y\n").unwrap();

        let show =
            |file: &str, rev: &str| git_show_file(path.clone(), file.into(), Some(rev.into()));
        assert_eq!(show("a.txt", "HEAD").await.unwrap(), "x\n");
        // 未提交的新文件、不存在的路径、首个提交的父提交：都当空内容
        assert_eq!(show("b.txt", "HEAD").await.unwrap(), "");
        assert_eq!(show("c.txt", "HEAD").await.unwrap(), "");
        assert_eq!(show("a.txt", "HEAD~1").await.unwrap(), "");
        // 其余失败要报错（如损坏的对象库），不能吞成空白
        assert!(!missing_at_ref(b"fatal: unable to read 0123abc"));
    }

    #[test]
    fn git_author_match_pattern_anchors_and_escapes() {
        // Anchored to the name start + trailing " <" so it can't match a longer
        // name or the email portion.
        assert_eq!(git_author_match_pattern("Alice"), "^Alice <");
        // BRE metacharacters are backslash-escaped...
        assert_eq!(git_author_match_pattern("a.b*c"), "^a\\.b\\*c <");
        assert_eq!(git_author_match_pattern("na[me]"), "^na\\[me\\] <");
        assert_eq!(git_author_match_pattern("back\\slash"), "^back\\\\slash <");
        // ...but `|` is literal in BRE, so a name like `程相|cx` is left as-is.
        assert_eq!(git_author_match_pattern("程相|cx"), "^程相|cx <");
    }

    #[test]
    fn filter_shortlog_authors_matches_dedupes_and_caps() {
        // Real shortlog rows: a space-padded count, a tab, then `Name <email>`.
        let out = "    10\tAlice <alice@example.com>\n     5\tBob <bob@example.com>\n     3\tAlice <alice@other.com>\n     1\tCarol <carol@example.com>\n";
        // Case-insensitive substring on the name; the same name under two emails
        // collapses to a single entry (first/most-frequent wins).
        assert_eq!(filter_shortlog_authors(out, "ali", 20), vec!["Alice"]);
        assert_eq!(filter_shortlog_authors(out, "B", 20), vec!["Bob"]);
        // Empty / whitespace query → no candidates.
        assert!(filter_shortlog_authors(out, "  ", 20).is_empty());
        // The limit caps the result count.
        let many = "   3\tAaa <a@x>\n   2\tAab <b@x>\n   1\tAac <c@x>\n";
        assert_eq!(filter_shortlog_authors(many, "aa", 2), vec!["Aaa", "Aab"]);
    }

    fn git_run(dir: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[tokio::test]
    async fn resolve_git_head_reports_branch_name() {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c1"]);
        git_run(dir.path(), &["checkout", "-q", "-b", "feature"]);

        let info = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve");
        assert_eq!(
            info,
            GitHeadInfo {
                is_repo: true,
                branch: Some("feature".into()),
                detached: false,
                short_sha: None,
                worktrees_fingerprint: Some(String::new()),
            }
        );
    }

    #[tokio::test]
    async fn resolve_git_head_detects_detached_head() {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c1"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c2"]);
        git_run(dir.path(), &["checkout", "-q", "HEAD~1"]);

        let info = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve");
        assert!(info.is_repo, "detached HEAD is still a repo");
        assert!(info.detached, "must be flagged detached");
        assert_eq!(info.branch, None, "no branch when detached");
        assert!(
            info.short_sha.as_deref().is_some_and(|s| !s.is_empty()),
            "detached HEAD should expose a short sha, got {:?}",
            info.short_sha
        );
    }

    #[tokio::test]
    async fn resolve_git_head_fingerprint_tracks_worktree_lifecycle() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path().join("repo");
        let wt = dir.path().join("wt");
        std::fs::create_dir(&repo).unwrap();
        git_run(&repo, &["init", "-q"]);
        git_run(&repo, &["commit", "-q", "--allow-empty", "-m", "c1"]);
        let fp = |p: &std::path::Path| {
            let p = p.to_str().unwrap().to_string();
            async move { resolve_git_head(&p).await.unwrap().worktrees_fingerprint }
        };
        let none = fp(&repo).await;
        git_run(&repo, &["worktree", "add", "-q", wt.to_str().unwrap()]);
        let added = fp(&repo).await;
        // 主工作树与链接 worktree 看到的是同一份指纹。
        assert_eq!(fp(&wt).await, added);
        std::fs::remove_dir_all(&wt).unwrap();
        let prunable = fp(&repo).await;
        git_run(&repo, &["worktree", "prune"]);
        let pruned = fp(&repo).await;
        assert_ne!(none, added);
        assert_ne!(added, prunable);
        assert_ne!(prunable, pruned);
        assert_eq!(none, pruned);
    }

    #[tokio::test]
    async fn resolve_git_head_handles_non_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let info = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve");
        assert_eq!(
            info,
            GitHeadInfo {
                is_repo: false,
                branch: None,
                detached: false,
                short_sha: None,
                worktrees_fingerprint: None,
            }
        );
    }

    #[tokio::test]
    async fn resolve_git_head_handles_unborn_branch() {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q"]);

        let info = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve");
        assert!(info.is_repo, "freshly-initialized repo is a repo");
        assert!(!info.detached, "unborn branch is not detached");
        assert!(
            info.branch.is_some(),
            "unborn branch should resolve a name, got {:?}",
            info.branch
        );
    }

    #[tokio::test]
    async fn get_git_branch_stays_none_on_detached_head() {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c1"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c2"]);
        git_run(dir.path(), &["checkout", "-q", "HEAD~1"]);

        // The legacy `Option<String>` contract intentionally reports no branch
        // for a detached HEAD; git-log default selection and compare rely on it.
        assert_eq!(
            get_git_branch(dir.path().to_str().unwrap().to_string())
                .await
                .expect("branch"),
            None
        );
    }

    fn git_capture(dir: &std::path::Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn git_log_all_branches_no_remote_marks_every_commit_not_pushed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c1"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c2"]);
        // A tag-only commit: create c3, tag it, then move the branch back so c3 is
        // reachable only via refs/tags — shown by `git log --all` but absent from
        // `--branches`.
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c3"]);
        let c3 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["tag", "v1"]);
        git_run(p, &["reset", "-q", "--hard", "HEAD~1"]);

        let result = git_log(
            p.to_string_lossy().to_string(),
            None,        // limit
            None,        // branch
            None,        // remote
            None,        // skip
            None,        // author
            Some(true),  // all_branches
            Some(false), // with_files
            None,        // include_unpushed
        )
        .await
        .expect("git_log");

        assert!(
            result.entries.iter().any(|e| e.full_hash == c3),
            "tag-only commit must be listed (proves the --all universe is walked)"
        );
        for e in &result.entries {
            assert_eq!(
                e.pushed,
                Some(false),
                "commit {} must read not-pushed, got {:?}",
                e.hash,
                e.pushed
            );
        }
        assert!(!result.has_upstream, "no remotes → has_upstream=false");
    }

    #[tokio::test]
    async fn git_log_all_branches_marks_remote_reachable_commits_pushed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c1"]);
        let c1 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c2"]);
        let c2 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c3"]);
        let c3 = git_capture(p, &["rev-parse", "HEAD"]);
        // "Pushed up to c2" without a network: point a remote-tracking ref at c2.
        git_run(p, &["update-ref", "refs/remotes/origin/main", &c2]);

        let result = git_log(
            p.to_string_lossy().to_string(),
            None,
            None,
            None,
            None,
            None,
            Some(true),
            Some(false),
            None,
        )
        .await
        .expect("git_log");

        let pushed_of = |hash: &str| {
            result
                .entries
                .iter()
                .find(|e| e.full_hash == hash)
                .unwrap_or_else(|| panic!("commit {hash} missing from log"))
                .pushed
        };
        assert_eq!(pushed_of(&c1), Some(true), "c1 is on the remote → pushed");
        assert_eq!(pushed_of(&c2), Some(true), "c2 is the remote tip → pushed");
        assert_eq!(
            pushed_of(&c3),
            Some(false),
            "c3 is ahead of the remote → not pushed"
        );
        assert!(result.has_upstream, "a remote-tracking ref → has_upstream");
    }

    #[tokio::test]
    async fn git_log_all_branches_author_match_past_window_stays_not_pushed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q"]);
        git_run(
            p,
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "a1",
                "--author=Alice <alice@example.com>",
            ],
        );
        let alice = git_capture(p, &["rev-parse", "HEAD"]);
        // Six Bob commits push Alice (the root) to rank 7, past a `-5` window.
        for i in 0..6 {
            let msg = format!("b{i}");
            git_run(
                p,
                &[
                    "commit",
                    "-q",
                    "--allow-empty",
                    "-m",
                    &msg,
                    "--author=Bob <bob@example.com>",
                ],
            );
        }

        let result = git_log(
            p.to_string_lossy().to_string(),
            Some(5), // limit → status window is `-5`
            None,
            None,
            None,
            Some("Alice".to_string()), // author filter
            Some(true),
            Some(false),
            None,
        )
        .await
        .expect("git_log");

        assert_eq!(result.entries.len(), 1, "only the one Alice commit matches");
        let e = &result.entries[0];
        assert_eq!(e.full_hash, alice);
        assert_eq!(
            e.pushed,
            Some(false),
            "author-filtered match past the unfiltered window must read not-pushed"
        );
    }

    #[tokio::test]
    async fn git_log_has_more_and_list_all_branches_current_branch() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(p)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init", "-b", "main", "-q"]);
        run(&["config", "user.email", "test@example.com"]);
        run(&["config", "user.name", "Test"]);
        for i in 1..=3 {
            std::fs::write(p.join("f.txt"), format!("{i}")).unwrap();
            run(&["add", "f.txt"]);
            run(&["commit", "-q", "-m", &format!("c{i}")]);
        }

        let branches = git_list_all_branches(p.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(branches.current_branch.as_deref(), Some("main"));
        assert!(branches.local.contains(&"main".to_string()));

        // limit=2 < 3 条提交 → has_more=true 且只返回 2 条
        let page1 = git_log(
            p.to_string_lossy().to_string(),
            Some(2),
            None,
            None,
            Some(0),
            None,
            Some(true),
            Some(false),
            Some(false),
        )
        .await
        .unwrap();
        assert_eq!(page1.entries.len(), 2);
        assert!(page1.has_more);

        // limit=3 == 3 条提交 → has_more=false，不再多发空页请求
        let exact = git_log(
            p.to_string_lossy().to_string(),
            Some(3),
            None,
            None,
            Some(0),
            None,
            Some(true),
            Some(false),
            Some(false),
        )
        .await
        .unwrap();
        assert_eq!(exact.entries.len(), 3);
        assert!(!exact.has_more);
    }
}
