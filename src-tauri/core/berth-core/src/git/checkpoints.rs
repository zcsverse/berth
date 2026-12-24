//! 轻量 Git Checkpoint：在独立命名空间 `refs/berth/checkpoints/<id>` 下保存工作区快照。
//!
//! 特点：
//! - 不移动 `HEAD`、不污染分支提交历史、不碰用户的 `.git/index` 与 `refs/stash`；
//! - 包含所有已追踪修改与未忽略的新建文件（遵循 `.gitignore`，绝不打包/删除 `node_modules`/`target`）；
//! - 恢复前默认自动创建一份 `auto: before restore` 备份点，保证回滚本身也可撤销。

use crate::call_steps::TimedOutput;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;
use crate::git::commands::git_command_error;

const CHECKPOINT_REF_PREFIX: &str = "refs/berth/checkpoints/";
const DEFAULT_LIST_LIMIT: usize = 50;
const MAX_LIST_LIMIT: usize = 200;

static CHECKPOINT_SEQ: AtomicU64 = AtomicU64::new(1);

/// 单个 Git Checkpoint 记录。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpoint {
    pub id: String,
    pub ref_name: String,
    pub commit: String,
    pub label: String,
    pub created_at_ms: i64,
    pub head_commit: Option<String>,
}

/// 恢复 Checkpoint 后的回执。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointRestoreResult {
    pub restored_id: String,
    pub backup_id: Option<String>,
    pub removed_files: usize,
}

/// 临时 `GIT_INDEX_FILE` 路径守卫：Drop 时自动清理，绝不污染真实 `.git/index`。
struct TempIndexPath(PathBuf);

impl TempIndexPath {
    fn new() -> Self {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = CHECKPOINT_SEQ.fetch_add(1, Ordering::Relaxed);
        let name = format!("berth-checkpoint-index-{}-{now}-{seq}", std::process::id());
        Self(std::env::temp_dir().join(name))
    }

    fn as_path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempIndexPath {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn validate_checkpoint_id(id: &str) -> Result<(), AppCommandError> {
    if id.is_empty()
        || id.len() > 80
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err(AppCommandError::invalid_input(
            "invalid checkpoint id: only ASCII alphanumeric, '-' and '_' are allowed",
        ));
    }
    Ok(())
}

fn generate_checkpoint_id() -> (String, i64) {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    let seq = CHECKPOINT_SEQ.fetch_add(1, Ordering::Relaxed);
    let id = format!("{now_ms}-{:04x}{:02x}", std::process::id() & 0xffff, seq & 0xff);
    (id, now_ms)
}

async fn run_git(
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
) -> Result<std::process::Output, AppCommandError> {
    let mut cmd = crate::platform::process::tokio_command("git");
    cmd.args(args).current_dir(cwd);
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    cmd.timed_output().await.map_err(AppCommandError::io)
}

async fn resolve_repo_root(path: &str) -> Result<PathBuf, AppCommandError> {
    let dir = Path::new(path);
    let out = run_git(dir, &["rev-parse", "--show-toplevel"], &[]).await?;
    if !out.status.success() {
        return Err(git_command_error("checkpoint rev-parse", &out.stderr));
    }
    let root = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if root.is_empty() {
        return Err(AppCommandError::invalid_input("not a git repository"));
    }
    Ok(PathBuf::from(root))
}

async fn resolve_head_oid(root: &Path) -> Option<String> {
    let out = run_git(root, &["rev-parse", "--verify", "HEAD"], &[])
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let oid = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!oid.is_empty()).then_some(oid)
}

/// 为当前工作区创建一份轻量 Git Checkpoint（包含已追踪修改与未忽略文件）。
pub async fn git_checkpoint_create(
    path: String,
    label: Option<String>,
) -> Result<GitCheckpoint, AppCommandError> {
    let root = resolve_repo_root(&path).await?;
    let head_commit = resolve_head_oid(&root).await;
    let temp_index = TempIndexPath::new();
    let index_str = temp_index.as_path().to_string_lossy().into_owned();
    let index_env = [("GIT_INDEX_FILE", index_str.as_str())];

    // 若仓库已有 HEAD，先载入 HEAD 树到临时索引，再把当前工作区全量写入临时索引。
    if let Some(ref head) = head_commit {
        let out = run_git(&root, &["read-tree", head], &index_env).await?;
        if !out.status.success() {
            return Err(git_command_error("checkpoint read-tree", &out.stderr));
        }
    }

    let add_out = run_git(&root, &["add", "-A"], &index_env).await?;
    if !add_out.status.success() {
        return Err(git_command_error("checkpoint add", &add_out.stderr));
    }

    let tree_out = run_git(&root, &["write-tree"], &index_env).await?;
    if !tree_out.status.success() {
        return Err(git_command_error("checkpoint write-tree", &tree_out.stderr));
    }
    let tree_oid = String::from_utf8_lossy(&tree_out.stdout).trim().to_owned();

    let (id, created_at_ms) = generate_checkpoint_id();
    let clean_label = label
        .map(|text| text.replace(['\r', '\n'], " ").trim().to_owned())
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| format!("Checkpoint {id}"));

    let mut commit_args: Vec<&str> = vec!["commit-tree", &tree_oid];
    if let Some(ref head) = head_commit {
        commit_args.push("-p");
        commit_args.push(head);
    }
    commit_args.push("-m");
    commit_args.push(&clean_label);

    // 兜底作者信息，避免无全局 git user.name / user.email 的无头环境失败。
    let commit_env = [
        ("GIT_AUTHOR_NAME", "Berth Checkpoint"),
        ("GIT_AUTHOR_EMAIL", "checkpoint@berth.local"),
        ("GIT_COMMITTER_NAME", "Berth Checkpoint"),
        ("GIT_COMMITTER_EMAIL", "checkpoint@berth.local"),
    ];
    let commit_out = run_git(&root, &commit_args, &commit_env).await?;
    if !commit_out.status.success() {
        return Err(git_command_error("checkpoint commit-tree", &commit_out.stderr));
    }
    let commit_oid = String::from_utf8_lossy(&commit_out.stdout).trim().to_owned();

    let ref_name = format!("{CHECKPOINT_REF_PREFIX}{id}");
    let ref_out = run_git(&root, &["update-ref", &ref_name, &commit_oid], &[]).await?;
    if !ref_out.status.success() {
        return Err(git_command_error("checkpoint update-ref", &ref_out.stderr));
    }

    Ok(GitCheckpoint {
        id,
        ref_name,
        commit: commit_oid,
        label: clean_label,
        created_at_ms,
        head_commit,
    })
}

/// 列出仓库下的所有 Berth Checkpoints（按创建时间倒序）。
pub async fn git_checkpoint_list(
    path: String,
    limit: Option<u32>,
) -> Result<Vec<GitCheckpoint>, AppCommandError> {
    let root = resolve_repo_root(&path).await?;
    let cap = limit
        .map(|n| (n as usize).clamp(1, MAX_LIST_LIMIT))
        .unwrap_or(DEFAULT_LIST_LIMIT);

    let format = "%(refname)%00%(objectname)%00%(creatordate:unix)%00%(parent)%00%(contents:subject)";
    let out = run_git(
        &root,
        &[
            "for-each-ref",
            "--sort=-creatordate",
            &format!("--format={format}"),
            CHECKPOINT_REF_PREFIX,
        ],
        &[],
    )
    .await?;
    if !out.status.success() {
        return Err(git_command_error("checkpoint list", &out.stderr));
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut items = Vec::new();
    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('\u{0000}');
        let Some(ref_name) = parts.next() else {
            continue;
        };
        let Some(commit) = parts.next() else {
            continue;
        };
        let Some(unix_secs) = parts.next() else {
            continue;
        };
        let parent = parts.next().unwrap_or_default();
        let label = parts.next().unwrap_or_default();
        let Some(id) = ref_name.strip_prefix(CHECKPOINT_REF_PREFIX) else {
            continue;
        };
        // 优先从 id 前缀解析毫秒时间戳，旧格式回退 creatordate 秒 * 1000。
        let created_at_ms = id
            .split('-')
            .next()
            .and_then(|ms| ms.parse::<i64>().ok())
            .unwrap_or_else(|| unix_secs.parse::<i64>().unwrap_or(0) * 1000);
        let head_commit = parent
            .split_whitespace()
            .next()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        items.push(GitCheckpoint {
            id: id.to_owned(),
            ref_name: ref_name.to_owned(),
            commit: commit.to_owned(),
            label: label.to_owned(),
            created_at_ms,
            head_commit,
        });
        if items.len() >= cap {
            break;
        }
    }
    // 同一秒内创建的快照按毫秒时间戳稳定倒序。
    items.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms).then_with(|| b.id.cmp(&a.id)));
    Ok(items)
}

/// 将工作区恢复到指定 Checkpoint（不移动 HEAD，恢复前默认自动打一份安全点）。
pub async fn git_checkpoint_restore(
    path: String,
    id: String,
    skip_backup: Option<bool>,
) -> Result<GitCheckpointRestoreResult, AppCommandError> {
    validate_checkpoint_id(&id)?;
    let root = resolve_repo_root(&path).await?;
    let ref_name = format!("{CHECKPOINT_REF_PREFIX}{id}");

    let verify = run_git(&root, &["rev-parse", "--verify", &ref_name], &[]).await?;
    if !verify.status.success() {
        return Err(AppCommandError::not_found(format!(
            "checkpoint '{id}' not found"
        )));
    }
    let commit_oid = String::from_utf8_lossy(&verify.stdout).trim().to_owned();

    // 1. 恢复前自动保存当前工作区安全点，确保回滚可逆。
    let backup_id = if skip_backup == Some(true) {
        None
    } else {
        let backup =
            git_checkpoint_create(path.clone(), Some(format!("auto: before restore {id}")))
                .await?;
        Some(backup.id)
    };

    // 2. 对比目标快照与当前工作区文件集合，删除多出来的受控/未忽略文件。
    let target_tree = run_git(
        &root,
        &["ls-tree", "-r", "-z", "--name-only", &commit_oid],
        &[],
    )
    .await?;
    if !target_tree.status.success() {
        return Err(git_command_error("checkpoint ls-tree", &target_tree.stderr));
    }
    let target_files: HashSet<String> = target_tree
        .stdout
        .split(|byte| *byte == 0)
        .filter(|slice| !slice.is_empty())
        .map(|slice| String::from_utf8_lossy(slice).into_owned())
        .collect();

    let current_files_out = run_git(
        &root,
        &["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        &[],
    )
    .await?;
    if !current_files_out.status.success() {
        return Err(git_command_error(
            "checkpoint ls-files",
            &current_files_out.stderr,
        ));
    }
    let mut removed_files = 0usize;
    for raw in current_files_out
        .stdout
        .split(|byte| *byte == 0)
        .filter(|slice| !slice.is_empty())
    {
        let rel = String::from_utf8_lossy(raw);
        if !target_files.contains(rel.as_ref()) {
            let abs = root.join(rel.as_ref());
            if (abs.is_file() || abs.is_symlink())
                && std::fs::remove_file(&abs).is_ok() {
                    removed_files += 1;
                }
        }
    }

    // 3. 将快照文件内容检出到工作区（仅文件，不移动 HEAD），再重置暂存区与 HEAD 对齐。
    if !target_files.is_empty() {
        let checkout_out = run_git(&root, &["checkout", &commit_oid, "--", "."], &[]).await?;
        if !checkout_out.status.success() {
            return Err(git_command_error(
                "checkpoint checkout",
                &checkout_out.stderr,
            ));
        }
    }
    if resolve_head_oid(&root).await.is_some() {
        let _ = run_git(&root, &["reset", "-q"], &[]).await;
    }

    Ok(GitCheckpointRestoreResult {
        restored_id: id,
        backup_id,
        removed_files,
    })
}

/// 删除指定 Checkpoint 引用。
pub async fn git_checkpoint_delete(path: String, id: String) -> Result<(), AppCommandError> {
    validate_checkpoint_id(&id)?;
    let root = resolve_repo_root(&path).await?;
    let ref_name = format!("{CHECKPOINT_REF_PREFIX}{id}");
    let out = run_git(&root, &["update-ref", "-d", &ref_name], &[]).await?;
    if !out.status.success() {
        return Err(git_command_error("checkpoint delete", &out.stderr));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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
            .expect("git command");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[tokio::test]
    async fn checkpoint_create_list_restore_and_delete_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-b", "main"]);
        std::fs::write(root.join(".gitignore"), "ignored.log\n").unwrap();
        std::fs::write(root.join("app.txt"), "v1\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-m", "initial"]);
        let head_before = resolve_head_oid(root).await.unwrap();

        // 模拟工作区有已追踪改动 + 未追踪新文件 + 被忽略文件
        std::fs::write(root.join("app.txt"), "v2\n").unwrap();
        std::fs::write(root.join("draft.txt"), "hello\n").unwrap();
        std::fs::write(root.join("ignored.log"), "keep me\n").unwrap();

        let cp = git_checkpoint_create(root.to_string_lossy().into_owned(), Some("before refactor".into()))
            .await
            .unwrap();
        assert_eq!(cp.label, "before refactor");
        assert_eq!(cp.head_commit.as_deref(), Some(head_before.as_str()));

        // Agent 随后大改并新增临时文件
        std::fs::write(root.join("app.txt"), "broken\n").unwrap();
        std::fs::remove_file(root.join("draft.txt")).unwrap();
        std::fs::write(root.join("extra.txt"), "junk\n").unwrap();

        let restored = git_checkpoint_restore(
            root.to_string_lossy().into_owned(),
            cp.id.clone(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(restored.restored_id, cp.id);
        assert!(restored.backup_id.is_some());
        assert_eq!(restored.removed_files, 1);

        // 验证工作区已恢复，ignored 文件保留，HEAD 未移动
        assert_eq!(std::fs::read_to_string(root.join("app.txt")).unwrap(), "v2\n");
        assert_eq!(std::fs::read_to_string(root.join("draft.txt")).unwrap(), "hello\n");
        assert!(!root.join("extra.txt").exists());
        assert_eq!(std::fs::read_to_string(root.join("ignored.log")).unwrap(), "keep me\n");
        assert_eq!(resolve_head_oid(root).await.as_deref(), Some(head_before.as_str()));

        // 列表应有 2 条（原始快照 + 自动备份点）
        let list = git_checkpoint_list(root.to_string_lossy().into_owned(), None)
            .await
            .unwrap();
        assert_eq!(list.len(), 2);

        // 删除原始快照
        git_checkpoint_delete(root.to_string_lossy().into_owned(), cp.id.clone())
            .await
            .unwrap();
        let after_delete = git_checkpoint_list(root.to_string_lossy().into_owned(), None)
            .await
            .unwrap();
        assert_eq!(after_delete.len(), 1);
    }

    #[tokio::test]
    async fn checkpoint_rejects_invalid_id() {
        let err = git_checkpoint_delete("/tmp".into(), "../HEAD".into())
            .await
            .unwrap_err();
        assert!(err.message.contains("invalid checkpoint id"));
    }
}
