//! 待办（[`personal`]）、全局专家对话的账本（[`group`]）与专家配置（[`global_experts`]）、项目的工作目录（[`checkouts`]）。
//! 模块名沿用旧的「任务」。

pub mod checkouts;
pub(crate) mod fsutil;
mod git;
pub mod global_experts;
pub mod group;
mod group_db;
mod hub;
pub mod personal;
pub mod workspace_target;

#[cfg(test)]
mod tests;

use std::fmt;

pub use hub::{main_project, resolve, Scope};

/// 错误：`code` 是稳定的机器可读值。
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
