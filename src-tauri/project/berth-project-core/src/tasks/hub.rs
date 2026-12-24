//! 空间范围：数据在哪、主项目是谁——一律以库为准（[`crate::space`]）。

use std::path::{Path, PathBuf};

use crate::space::Space;

use super::git;
use super::{TaskError, TaskResult};

/// 空间范围。
#[derive(Debug, Clone)]
pub struct Scope {
    /// `dir` 所在 checkout。
    pub checkout: PathBuf,
    /// 空间的主项目（git 对账的基准）。
    pub main: PathBuf,
}

/// `dir` 所属的空间。没登记进库的 worktree（如 Agent 用 `git worktree add` 建的）跟同仓库已登记的 checkout 走。
fn space_of(dir: &Path) -> TaskResult<Space> {
    if !crate::space::configured() {
        return Err(TaskError::new(
            "not_initialized",
            "空间不可用：Berth 数据库还没升级到空间，请先打开一次新版 Berth",
        ));
    }
    crate::space::of(dir)
        .or_else(|| {
            git::worktrees(dir)
                .iter()
                .find_map(|worktree| crate::space::of(worktree))
        })
        .ok_or_else(|| {
            TaskError::new(
                "not_initialized",
                format!(
                    "{} 不属于任何空间：请先在 Berth 里把这个项目加进空间（或 `berth project add`）",
                    dir.display()
                ),
            )
        })
}

/// 空间范围的唯一入口。
pub fn resolve(dir: &Path) -> TaskResult<Scope> {
    let space = space_of(dir)?;
    let main = space.main.canonicalize().unwrap_or_else(|_| space.main.clone());
    let checkout = match git::stdout(dir, &["rev-parse", "--show-toplevel"]).filter(|s| !s.is_empty()) {
        // 主项目是仓库的子目录：checkout 就是主项目本身。
        Some(top) if main.starts_with(&top) => space.main.clone(),
        Some(top) => PathBuf::from(top),
        None => space.main.clone(),
    };
    Ok(Scope {
        checkout,
        main: space.main,
    })
}

/// `dir` 所属空间的主项目。
pub fn main_project(dir: &Path) -> TaskResult<PathBuf> {
    space_of(dir).map(|space| space.main)
}

/// 数据目录：`dir` 所属空间的空间目录。
pub(crate) fn berth_dir(dir: &Path) -> TaskResult<PathBuf> {
    space_of(dir).map(|space| space.dir)
}
