//! Git 冲突检测、三方版本并行读取与解决/中止/继续操作。

use crate::call_steps::TimedOutput;
use std::path::Path;

use crate::app_error::AppCommandError;
use crate::git::commands::{detect_conflicts, git_command_error, GitConflictFileVersions};

pub async fn git_list_conflicts(path: String) -> Result<Vec<String>, AppCommandError> {
    detect_conflicts(&path).await
}

async fn read_conflict_stage(
    path: &str,
    stage: &str,
    file: &str,
) -> Result<String, AppCommandError> {
    let file_spec = format!(":{stage}:{file}");
    let output = crate::platform::process::tokio_command("git")
        .args(["show", &file_spec])
        .current_dir(path)
        .timed_output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Ok(String::new());
    }
    let bytes = &output.stdout;
    if bytes.iter().take(2048).any(|b| *b == 0) {
        return Err(
            AppCommandError::invalid_input("Binary files are not supported")
                .with_detail(file_spec),
        );
    }
    Ok(String::from_utf8_lossy(bytes).to_string())
}

pub async fn git_conflict_file_versions(
    path: String,
    file: String,
) -> Result<GitConflictFileVersions, AppCommandError> {
    // 并发读取 :1: (base) / :2: (ours) / :3: (theirs)
    let (base, ours, theirs) = tokio::try_join!(
        read_conflict_stage(&path, "1", &file),
        read_conflict_stage(&path, "2", &file),
        read_conflict_stage(&path, "3", &file),
    )?;

    let file_path = Path::new(&path).join(&file);
    let merged = std::fs::read_to_string(&file_path).unwrap_or_default();

    Ok(GitConflictFileVersions {
        base,
        ours,
        theirs,
        merged,
    })
}

pub async fn git_resolve_conflict(
    path: String,
    file: String,
    content: String,
) -> Result<(), AppCommandError> {
    let file_path = Path::new(&path).join(&file);

    std::fs::write(&file_path, content)
        .map_err(|e| AppCommandError::io_error(format!("Failed to write resolved file: {}", e)))?;

    let output = crate::platform::process::tokio_command("git")
        .args(["add", &file])
        .current_dir(&path)
        .timed_output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("add", &output.stderr));
    }

    Ok(())
}

pub async fn git_abort_operation(path: String, operation: String) -> Result<(), AppCommandError> {
    let args = match operation.as_str() {
        "merge" | "pull" => vec!["merge", "--abort"],
        "rebase" => vec!["rebase", "--abort"],
        _ => {
            return Err(AppCommandError::invalid_input(format!(
                "Unknown operation: {operation}"
            )));
        }
    };

    let output = crate::platform::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .timed_output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error(
            &format!("{} --abort", operation),
            &output.stderr,
        ));
    }
    Ok(())
}

pub async fn git_continue_operation(
    path: String,
    operation: String,
) -> Result<(), AppCommandError> {
    let (program, args): (&str, Vec<&str>) = match operation.as_str() {
        "merge" | "pull" => ("git", vec!["commit", "--no-edit"]),
        "rebase" => ("git", vec!["rebase", "--continue"]),
        _ => {
            return Err(AppCommandError::invalid_input(format!(
                "Unknown operation: {operation}"
            )));
        }
    };

    let output = crate::platform::process::tokio_command(program)
        .args(&args)
        .current_dir(&path)
        .env("GIT_EDITOR", "true")
        .timed_output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error(
            &format!("{} --continue", operation),
            &output.stderr,
        ));
    }
    Ok(())
}
