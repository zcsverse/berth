//! 项目的各个工作目录：主项目、空间里的其他成员、git worktree，含已经删掉的 worktree。
//! 会话按启动目录归到其中一个；CLI `berth session list`、首页用量、知识整理共用。

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{fsutil, git, hub, TaskResult};

/// 见过的 worktree 目录：`{"dirs": [...]}`。git 不记已删的 worktree，靠它把旧会话仍归到项目；
/// 只增不减，由 [`checkouts`] 写。
const SEEN_FILE: &str = "checkouts.json";

#[derive(Debug, Default)]
pub struct Checkouts(Vec<PathBuf>);

/// 主项目 `main` 的各个工作目录，主项目在前。
pub fn checkouts(main: &Path) -> TaskResult<Checkouts> {
    let local = hub::berth_dir(main)?.join("local");
    let path = local.join(SEEN_FILE);
    let known = fsutil::read_json(&path)?;
    let mut seen = match &known {
        Some(value) => strings(&value["dirs"]),
        None => former_groups(&local),
    };
    let before = seen.len();
    for tree in git::worktrees(main) {
        if !git::same_path(&tree, main) && !seen.contains(&tree) {
            seen.push(tree);
        }
    }
    if known.is_none() || seen.len() > before {
        // 记不下来只影响以后：这个 worktree 删掉后，它的会话不再归到项目。
        let _ = fs::create_dir_all(&local)
            .map_err(Into::into)
            .and_then(|()| fsutil::write_json(&path, &json!({ "dirs": seen })));
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    let members = crate::space::members(main);
    for dir in std::iter::once(main.to_path_buf()).chain(members).chain(seen) {
        // 统一成真实路径（目录已删的保持原样），与会话里的目录可比。
        let dir = dir.canonicalize().unwrap_or(dir);
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    Ok(Checkouts(dirs))
}

fn strings(value: &Value) -> Vec<PathBuf> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(PathBuf::from).collect()
}

/// 旧版项目群组的账本（`groups/groups.json`）记过的 worktree 目录，含已删的群；只在第一次建 [`SEEN_FILE`] 时读。
fn former_groups(local: &Path) -> Vec<PathBuf> {
    let Ok(Some(meta)) = fsutil::read_json(&local.join("groups/groups.json")) else {
        return Vec::new();
    };
    let dirs = |key: &str, pointer: &str| -> Vec<PathBuf> {
        meta[key]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(_, entry)| entry.pointer(pointer)?.as_str().map(PathBuf::from))
            .collect()
    };
    [dirs("groups", "/env/worktree"), dirs("retired", "/worktree")].concat()
}

impl Checkouts {
    pub fn dirs(&self) -> &[PathBuf] {
        &self.0
    }

    /// `cwd` 所在的工作目录：包含它的最深的那个；不在项目里为 `None`。
    pub fn of(&self, cwd: &Path) -> Option<&Path> {
        self.0
            .iter()
            .filter(|root| cwd.starts_with(root))
            .max_by_key(|root| root.components().count())
            .map(PathBuf::as_path)
    }
}

/// 工作目录的显示名：目录名。
pub fn label(dir: &Path) -> String {
    dir.file_name().unwrap_or(dir.as_os_str()).to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let output = git::run(dir, &[&["-c", "user.name=t", "-c", "user.email=t@t"], args].concat()).unwrap();
        assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn a_deleted_worktree_still_belongs_to_the_project() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (main, tree) = (root.join("proj"), root.join("proj-feat"));
        fs::create_dir_all(&main).unwrap();
        git(&main, &["init", "-q"]);
        git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
        git(&main, &["worktree", "add", "-q", "../proj-feat"]);
        // 旧账本里的群目录：在用的、已删的；没有目录的不算。
        let space = crate::space::testing::register(&main);
        fs::create_dir_all(space.join("local/groups")).unwrap();
        let ledger = json!({"groups": {
            "main": {"env": {"worktree": main}},
            "checkout-1": {"env": {"worktree": root.join("proj-old")}},
            "dm-x": {"dm": "x"},
        }, "retired": {"gone": {"worktree": root.join("proj-gone")}, "10-04-x": {"worktree": null}}});
        fs::write(space.join("local/groups/groups.json"), ledger.to_string()).unwrap();

        let found = checkouts(&main).unwrap();
        assert_eq!(found.dirs()[0], main);
        assert_eq!(found.dirs().len(), 4);
        assert_eq!(found.of(&main.join("src")), Some(main.as_path()));
        assert_eq!(found.of(&root.join("proj-gone/src")), Some(root.join("proj-gone").as_path()));
        assert_eq!(found.of(&root.join("project")), None);

        git(&main, &["worktree", "remove", "../proj-feat"]);
        fs::remove_file(space.join("local/groups/groups.json")).unwrap();
        let found = checkouts(&main).unwrap();
        assert_eq!(found.of(&tree.join("src")), Some(tree.as_path()));
        assert_eq!(found.dirs().len(), 4);
        assert_eq!(label(&tree), "proj-feat");
    }
}
