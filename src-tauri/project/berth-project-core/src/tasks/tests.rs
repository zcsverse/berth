//! 用真实 git 仓库与 worktree，不 mock。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::*;

fn sh(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new(args[0])
        .args(&args[1..])
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@t")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@t")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// 主项目：`<tmp>/proj`，分支 dev，登记为一个空间。
struct Repo {
    _tmp: tempfile::TempDir,
    main: PathBuf,
    /// 空间目录。
    data: PathBuf,
}

impl Repo {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("proj");
        fs::create_dir(&main).unwrap();
        sh(&main, &["git", "init", "-q", "-b", "dev"]);
        fs::write(main.join("README.md"), "proj").unwrap();
        sh(&main, &["git", "add", "-A"]);
        sh(&main, &["git", "commit", "-qm", "init"]);
        let data = crate::space::testing::register(&main);
        Self { _tmp: tmp, main, data }
    }

    fn worktree(&self, branch: &str) -> PathBuf {
        let path = self.main.parent().unwrap().join(format!("wt-{branch}"));
        sh(
            &self.main,
            &[
                "git",
                "worktree",
                "add",
                "-q",
                "-b",
                branch,
                path.to_str().unwrap(),
            ],
        );
        path
    }

    fn commit(&self, cwd: &Path, file: &str, message: &str) {
        fs::write(cwd.join(file), message).unwrap();
        sh(cwd, &["git", "add", "-A"]);
        sh(cwd, &["git", "commit", "-qm", message]);
    }
}

#[test]
fn a_directory_outside_every_space_is_refused_without_creating_anything() {
    let tmp = tempfile::tempdir().unwrap();
    sh(tmp.path(), &["git", "init", "-q"]);
    assert_eq!(resolve(tmp.path()).unwrap_err().code, "not_initialized");
    assert!(!tmp.path().join(".berth").exists());
}

#[test]
fn an_unregistered_worktree_belongs_to_the_space_of_its_repo() {
    let repo = Repo::new();
    // 命令行 `git worktree add` 建的 worktree 没登记进库，跟同仓库的主项目走。
    let wt = repo.worktree("feat");
    assert!(git::same_path(&main_project(&wt).unwrap(), &repo.main));
    assert_eq!(hub::berth_dir(&wt).unwrap(), repo.data);
}

#[test]
fn resolve_gives_one_scope_for_every_directory_shape() {
    let same = |a: &Path, b: &Path| assert!(git::same_path(a, b), "{a:?} != {b:?}");
    // 仓库根与其子目录。
    let repo = Repo::new();
    let nested = repo.main.join("src/deep");
    fs::create_dir_all(&nested).unwrap();
    for dir in [&repo.main, &nested] {
        let scope = resolve(dir).unwrap();
        same(&scope.checkout, &repo.main);
        same(&scope.main, &repo.main);
    }
    // worktree：checkout 是它自己，主项目是空间的主项目。
    let wt = repo.worktree("feat");
    let scope = resolve(&wt).unwrap();
    same(&scope.checkout, &wt);
    same(&scope.main, &repo.main);

    // 仓库子目录里的项目；仓库根本身不在空间里。
    let tmp = tempfile::tempdir().unwrap();
    sh(tmp.path(), &["git", "init", "-q", "-b", "dev"]);
    assert_eq!(resolve(tmp.path()).unwrap_err().code, "not_initialized");
    let project = tmp.path().join("sub");
    fs::create_dir(&project).unwrap();
    crate::space::testing::register(&project);
    let scope = resolve(&project).unwrap();
    same(&scope.checkout, &project);
    same(&scope.main, &project);

    // 非 git 目录。
    let plain = tempfile::tempdir().unwrap();
    assert_eq!(resolve(plain.path()).unwrap_err().code, "not_initialized");
    crate::space::testing::register(plain.path());
    same(&resolve(plain.path()).unwrap().main, plain.path());
}

#[test]
fn cached_git_queries_follow_commits_and_worktrees() {
    let repo = Repo::new();
    let head = |root: &Path| git::stdout_cached(root, &["log", "-n", "1", "--format=%s"]).unwrap();
    assert_eq!(head(&repo.main), "init");
    // 命中缓存后再提交：指纹变了，必须读到新提交。
    repo.commit(&repo.main, "a.txt", "second");
    assert_eq!(head(&repo.main), "second");
    assert_eq!(git::worktrees(&repo.main).len(), 1);
    let tree = repo.worktree("feat");
    assert_eq!(git::worktrees(&repo.main).len(), 2);
    let ahead =
        |root: &Path| git::stdout_cached(root, &["rev-list", "--count", "dev..feat"]).unwrap();
    assert_eq!(ahead(&repo.main), "0");
    // 在另一个 worktree 里提交，只动 refs/heads/feat。
    repo.commit(&tree, "b.txt", "on feat");
    assert_eq!(ahead(&repo.main), "1");
}

// ---------------------------------------------------------------- 对话账本

#[test]
fn channel_members_follow_the_latest_join_or_leave() {
    let temp = tempfile::tempdir().unwrap();
    let main = temp.path();
    group::create(main, "g").unwrap();
    let join = |name: &str, pane: &str| {
        group::append(
            main,
            "g",
            serde_json::json!({"kind": "joined", "author": name, "target_ref": pane, "agent": "claude", "collect": true}),
        )
        .unwrap();
    };
    join("claude-1", "p1");
    join("lead", "p0");
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "left", "author": "claude-1"}),
    )
    .unwrap();
    join("claude-1", "p2");
    let events = group::events(main, "g").unwrap();
    let members = group::members(&events);
    assert_eq!(
        members.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(),
        ["lead", "claude-1"],
        "rejoin moves to the end and is active again"
    );
    assert_eq!(members[1].bodies.len(), 1);
    assert_eq!(members[1].bodies[0].target_ref, "p2");
    assert!(members[1].bodies[0].collect);

    // 一个专家两个终端：仍是一个成员；走一个终端只去掉它，最后一个走了才离群。
    join("claude-1", "p3");
    let events = group::events(main, "g").unwrap();
    let member = group::member_of(&events, "p3").unwrap();
    assert_eq!(member.name, "claude-1");
    assert_eq!(member.bodies.iter().map(|b| b.target_ref.as_str()).collect::<Vec<_>>(), ["p2", "p3"]);
    let leave = |pane: &str| {
        group::append(main, "g", serde_json::json!({"kind": "left", "author": "claude-1", "target_ref": pane})).unwrap();
    };
    leave("p2");
    let events = group::events(main, "g").unwrap();
    assert_eq!(group::member_of(&events, "p2"), None);
    assert_eq!(group::member_of(&events, "p3").unwrap().joined_seq, member.joined_seq, "还在群，入群时间不变");
    leave("p3");
    let events = group::events(main, "g").unwrap();
    assert_eq!(group::members(&events).iter().map(|m| m.name.as_str()).collect::<Vec<_>>(), ["lead"]);
}

#[test]
fn events_page_by_seq_and_the_shared_read_only_appends() {
    let temp = tempfile::tempdir().unwrap();
    let main = temp.path();
    group::create(main, "g").unwrap();
    let post = || group::append(main, "g", serde_json::json!({"kind": "message"})).unwrap();
    (0..5).for_each(|_| drop(post()));
    let seqs = |page: &serde_json::Value| -> Vec<u64> {
        page["events"].as_array().unwrap().iter().map(group::seq).collect()
    };
    let last = group::read(main, "g", 0, None, 2, None).unwrap();
    assert_eq!((seqs(&last), last["more"] == true, last["nextAfter"] == 6), (vec![5, 6], true, true));
    let older = group::read(main, "g", 0, Some(5), 10, None).unwrap();
    assert_eq!((seqs(&older).len(), older["more"] == true), (4, false));
    let shared = group::events_shared(main, "g").unwrap();
    post();
    assert_eq!((shared.len(), group::events_shared(main, "g").unwrap().len()), (6, 7));
}

#[test]
fn channel_idempotent_append_and_addressed_read() {
    let temp = tempfile::tempdir().unwrap();
    let main = temp.path();
    group::create(main, "g").unwrap();
    assert_eq!(
        group::create(main, "g").unwrap_err().code,
        "already_exists"
    );
    let first = group::append_new(
        main,
        "g",
        serde_json::json!({"kind": "message", "author": "user", "to": "a", "text": "x", "idempotency_key": "k"}),
    )
    .unwrap();
    let again = group::append_new(
        main,
        "g",
        serde_json::json!({"kind": "message", "author": "user", "to": "a", "text": "y", "idempotency_key": "k"}),
    )
    .unwrap();
    assert!(first.1 && !again.1);
    assert_eq!(again.0["text"], "x");
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "message", "author": "user", "to": "b", "text": "z"}),
    )
    .unwrap();
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "message", "author": "user", "text": "all"}),
    )
    .unwrap();
    let read = group::read(main, "g", 1, None, 500, Some("a")).unwrap();
    let texts: Vec<&str> = read["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["text"].as_str())
        .collect();
    assert_eq!(texts, ["x", "all"]);
    assert_eq!(read["nextAfter"], 4);
}

#[test]
fn delivery_states_follow_markers_and_membership() {
    let temp = tempfile::tempdir().unwrap();
    let main = temp.path();
    group::create(main, "g").unwrap();
    let post = |to: &str| {
        group::append(
            main,
            "g",
            serde_json::json!({"kind": "message", "author": "user", "to": to, "text": "x"}),
        )
        .map(|event| group::seq(&event))
        .unwrap()
    };
    let early = post("a"); // a 还没入群
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "joined", "author": "a", "target_ref": "pane-a"}),
    )
    .unwrap();
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "joined", "author": "b", "target_ref": "pane-b"}),
    )
    .unwrap();
    let sent = post("a");
    let waiting = post("a");
    let gone = post("b");
    group::append(main, "g", serde_json::json!({"kind": "message", "author": "a", "to": "user", "source": "transcript", "text": "r"})).unwrap();
    group::set_delivered(main, "g", "a", "pane-a", sent).unwrap();
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "left", "author": "b"}),
    )
    .unwrap();

    let states = group::delivery_states(main, "g", &group::events(main, "g").unwrap());
    assert_eq!(states.get(&early), Some(&"undelivered"));
    assert_eq!(states.get(&sent), Some(&"delivered"));
    assert_eq!(states.get(&waiting), Some(&"queued"));
    assert_eq!(states.get(&gone), Some(&"undelivered"));
    assert_eq!(states.len(), 4, "汇报不算");
}

#[test]
fn bound_session_follows_the_hook_reported_state() {
    let temp = tempfile::tempdir().unwrap();
    let main = temp.path();
    group::create(main, "g").unwrap();
    let bound = |target: &str| group::bound_session_in(main, "g", &group::events(main, "g").unwrap(), target);
    group::append(
        main,
        "g",
        serde_json::json!({"kind":"joined", "author":"worker", "target_ref":"pane"}),
    )
    .unwrap();
    let path = group::member_state_path(main, "g", "worker", "pane");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, r#"{"sessionId":"native-1"}"#).unwrap();
    assert_eq!(
        bound("pane"),
        Some("native-1".into())
    );
    group::append(
        main,
        "g",
        serde_json::json!({"kind":"message", "author":"worker", "session_id":"native-1"}),
    )
    .unwrap();
    fs::write(&path, r#"{"sessionId":"native-2"}"#).unwrap();
    assert_eq!(
        bound("pane"),
        Some("native-2".into())
    );
    // 清掉登记（新开会话）后就是没有，不回到历史消息里的 native-1。
    fs::write(&path, "{}").unwrap();
    assert_eq!(bound("pane"), None);
    assert_eq!(
        bound("unknown"),
        None
    );
}

#[test]
fn settings_default_to_home_and_the_former_default_group_is_not_listed() {
    let temp = tempfile::tempdir().unwrap();
    let main = temp.path();
    for name in ["main", "review"] {
        group::create(main, name).unwrap();
    }
    let defaults = group::settings(main, "review").unwrap();
    assert_eq!((&defaults.cwd, &defaults.title), (&None, &None));
    assert_ne!(defaults.dir(), main);
    group::set_cwd(main, "review", Some(Path::new("/side"))).unwrap();
    group::set_title(main, "review", Some("评审")).unwrap();
    let set = group::settings(main, "review").unwrap();
    assert_eq!((set.dir(), set.title.as_deref()), (PathBuf::from("/side"), Some("评审")));
    assert!(group::set_cwd(main, "nope", None).is_err());
    // 旧版自动建的 `main` 留在文件里，但不算对话。
    assert_eq!(group::chat_groups(main).unwrap(), ["review"]);
    assert!(!group::is_chat_group(main, "main").unwrap());
}
