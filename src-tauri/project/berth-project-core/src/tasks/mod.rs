//! 空间任务：`<空间目录>/tasks/<名>.md`（单文件，见 `file`；旧任务是 `<目录>/prd.md + task.json`）与本机实时状态
//! `<空间目录>/local/tasks.json`（绑定的分支 / worktree、完成状态）。
//!
//! CLI `berth task` 与 GUI 任务视图共用这里；状态只由命令写，步骤进度来自勾选项与带尾注的提交。
//! 契约见 `.berth/tasks/10-04-task-group/prd.md`。

pub mod global_experts;
pub mod group;
mod group_db;
pub(crate) mod fsutil;
pub(crate) mod file;
mod git;
mod hub;
mod ideas;
mod ops;
pub mod personal;
pub mod session_links;
mod session_snapshot;
mod state;
mod view;
pub mod workspace_target;

#[cfg(test)]
mod tests;

use std::fmt;

pub use hub::{berth_dir, main_project, resolve, Scope};
pub use ops::{
    parse_task_run, run_result_path, run_stamp, run_stamp_now, write_run_result, INCOMPLETE_MARK,
    RUNS_DIR, TASK_RUN_ENV,
    archive, assign, begin, bind, complete, create, done, ended_group_worktrees, group_worktrees, finish, finish_group, list, migrate,
    open_tasks_in_group, reopen, save, show, step, unbind, views, CreateOptions, SaveOptions,
    FinishOptions,
};
pub use file::{FileSession, FileStep};
pub use view::TaskView;

/// 给 Agent 看的工作流错误：`code` 是稳定的机器可读值，沿用旧脚本的取值。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskError {
    pub code: &'static str,
    pub message: String,
}

impl TaskError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for TaskError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for TaskError {}

impl From<std::io::Error> for TaskError {
    fn from(error: std::io::Error) -> Self {
        Self::new("io_error", error.to_string())
    }
}

pub type TaskResult<T> = Result<T, TaskError>;
