//! 用真实 git 仓库与 worktree，不 mock。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value};

use super::*;

const PRD: &str = "# T\n\n## 目标\n\n做点事\n\n## 步骤\n\n- [ ] S1 先做 A\n- [ ] S2 再做 B\n\n## 验收\n\n- [x] A 通过\n- [ ] B 通过\n";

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

/// 主项目：`<tmp>/proj`，分支 dev，登记为一个空间，空间里有任务 `10-01-demo`。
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
        let task = data.join("tasks/10-01-demo");
        fs::create_dir_all(&task).unwrap();
        fs::write(task.join("task.json"), r#"{"title":"Demo"}"#).unwrap();
        fs::write(task.join("prd.md"), PRD).unwrap();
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

    /// 真实路径（GUI「New worktree」同款）：建 worktree `../proj-demo`（分支 demo）→ 对账成群 → 任务归入并开工。
    fn start(&self) -> (String, PathBuf) {
        let path = self.main.parent().unwrap().join("proj-demo");
        sh(
            &self.main,
            &[
                "git",
                "worktree",
                "add",
                "-q",
                "-b",
                "demo",
                path.to_str().unwrap(),
            ],
        );
        let (group, _) = group::checkout_groups(&self.main)
            .unwrap()
            .into_iter()
            .find(|(_, env)| git::same_path(Path::new(&env.worktree), &path))
            .unwrap();
        assign(&self.main, "demo", &group).unwrap();
        begin(&self.main, "demo").unwrap();
        (group, path)
    }

    fn commit(&self, cwd: &Path, file: &str, message: &str) {
        fs::write(cwd.join(file), message).unwrap();
        sh(cwd, &["git", "add", "-A"]);
        sh(cwd, &["git", "commit", "-qm", message]);
    }

    fn status(&self, cwd: &Path) -> String {
        sh(cwd, &["git", "status", "--porcelain"])
    }

    fn groups(&self) -> Value {
        let path = self.data.join("local/groups/groups.json");
        fs::read_to_string(path)
            .map(|text| serde_json::from_str(&text).unwrap())
            .unwrap_or(Value::Null)
    }
}

#[test]
fn a_directory_outside_every_space_is_refused_without_creating_anything() {
    let tmp = tempfile::tempdir().unwrap();
    sh(tmp.path(), &["git", "init", "-q"]);
    let error = views(tmp.path()).unwrap_err();
    assert_eq!(error.code, "not_initialized");
    assert!(!tmp.path().join(".berth").exists());
}

#[test]
fn list_reports_unreadable_tasks_and_falls_back_to_legacy_trellis() {
    let repo = Repo::new();
    let broken = repo.data.join("tasks/10-02-broken");
    fs::create_dir_all(&broken).unwrap();
    fs::write(broken.join("task.json"), "{").unwrap();
    let listed = list(&repo.main, true, 50).unwrap();
    assert_eq!(listed["tasks"][0]["id"], "10-01-demo");
    assert_eq!(listed["diagnostics"][0]["entry"], "10-02-broken");

    // `.berth/tasks` 没有任务时，列表与视图一样读旧 `.trellis/tasks`（状态取 task.json）。
    fs::remove_dir_all(repo.data.join("tasks")).unwrap();
    fs::create_dir(repo.data.join("tasks")).unwrap();
    let old = repo.main.join(".trellis/tasks/09-01-old");
    fs::create_dir_all(&old).unwrap();
    fs::write(
        old.join("task.json"),
        r#"{"title":"Old","priority":"P1","status":"in_progress"}"#,
    )
    .unwrap();
    let listed = list(&repo.main, true, 50).unwrap();
    assert_eq!(listed["tasks"][0]["id"], "09-01-old");
    assert_eq!(listed["tasks"][0]["status"], "in_progress");
    assert_eq!(views(&repo.main).unwrap()[0].task_dir_name, "09-01-old");
}

#[test]
fn checklist_progress_does_not_start_a_task() {
    let repo = Repo::new();
    let view = show(&repo.main, Some("demo")).unwrap();
    assert_eq!(view.state, "planning");
    assert_eq!(view.acceptance.done, 1);
    assert_eq!(view.acceptance.total, 2);
    assert_eq!(view.steps.len(), 2);
    assert_eq!(view.steps[0].id.as_deref(), Some("S1"));
    assert_eq!(view.current_step.as_deref(), Some("S1"));

    fs::write(
        repo.data.join("tasks/10-01-demo/prd.md"),
        PRD.replace("[x]", "[ ]"),
    )
    .unwrap();
    assert_eq!(show(&repo.main, Some("demo")).unwrap().state, "planning");
}

#[test]
fn trailer_commits_mark_steps_and_survive_the_merge() {
    let repo = Repo::new();
    let wt = repo.worktree("feat");
    bind(&repo.main, Some("demo"), "feat", Some("dev"), None).unwrap();
    begin(&repo.main, "demo").unwrap();
    repo.commit(&wt, "a.txt", "feat: a\n\nTask: 10-01-demo S1");
    repo.commit(&wt, "b.txt", "chore: unlinked");
    let view = show(&wt, None).unwrap();
    assert_eq!(view.state, "running");
    assert_eq!(view.steps[0].state, "committed");
    assert_eq!(view.steps[1].state, "todo");
    assert_eq!(view.unlinked_commits, 1);
    assert!(git::same_path(&PathBuf::from(view.worktree.unwrap()), &wt));

    sh(
        &repo.main,
        &["git", "merge", "-q", "--no-ff", "-m", "merge", "feat"],
    );
    let view = show(&repo.main, Some("demo")).unwrap();
    assert_eq!(view.state, "running");
    assert_eq!(view.steps[0].state, "merged");
}

#[test]
fn a_branch_binds_to_one_task_only() {
    let repo = Repo::new();
    let other = repo.data.join("tasks/10-02-other");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("task.json"), r#"{"id":"other","title":"Other"}"#).unwrap();
    bind(&repo.main, Some("demo"), "feat", None, None).unwrap();
    let error = bind(&repo.main, Some("other"), "feat", None, None).unwrap_err();
    assert_eq!(error.code, "invalid_state");
}

#[test]
fn worktree_completion_archives_in_main_without_changing_worktree() {
    let repo = Repo::new();
    let wt = repo.worktree("feat");
    bind(&wt, Some("demo"), "feat", None, Some(wt.to_str().unwrap())).unwrap();
    assert_eq!(show(&wt, None).unwrap().task_dir_name, "10-01-demo");
    assert_eq!(
        show(&repo.main, Some("demo")).unwrap().branch.as_deref(),
        Some("feat")
    );
    done(&wt, None).unwrap();
    assert_eq!(show(&repo.main, Some("demo")).unwrap().state, "completed");
    // 任务与实时状态都在空间目录，两个 checkout 都不留改动。
    assert!(!wt.join(".berth").exists());
    assert!(show(&repo.main, Some("demo")).unwrap().archived);
    assert!(repo.data.join("tasks/archive").is_dir());
    assert_eq!(repo.status(&repo.main), "");
    assert_eq!(repo.status(&wt), "");
}

#[test]
fn an_unregistered_worktree_belongs_to_the_space_of_its_repo() {
    let repo = Repo::new();
    // 命令行 `git worktree add` 建的 worktree 没登记进库，跟同仓库的主项目走。
    let wt = repo.worktree("feat");
    assert!(git::same_path(&main_project(&wt).unwrap(), &repo.main));
    assert_eq!(berth_dir(&wt).unwrap(), repo.data);
}

#[test]
fn migrate_imports_legacy_state_once_without_touching_task_json() {
    let repo = Repo::new();
    let legacy = r#"{"id":"demo","title":"Demo","status":"in_progress","branch":"old","base_branch":"dev","worktree_path":null}"#;
    let record = repo.data.join("tasks/10-01-demo/task.json");
    fs::write(&record, legacy).unwrap();
    assert_eq!(
        show(&repo.main, Some("demo")).unwrap().branch,
        None,
        "no inference before migrate"
    );
    let result = migrate(&repo.main).unwrap();
    assert_eq!(result["count"], 1);
    let view = show(&repo.main, Some("demo")).unwrap();
    assert_eq!(view.branch.as_deref(), Some("old"));
    assert_eq!(view.base_branch.as_deref(), Some("dev"));
    assert_eq!(fs::read_to_string(&record).unwrap(), legacy);
    bind(&repo.main, Some("demo"), "newer", None, None).unwrap();
    assert_eq!(migrate(&repo.main).unwrap()["count"], 0);
    assert_eq!(
        show(&repo.main, Some("demo")).unwrap().branch.as_deref(),
        Some("newer")
    );
}

#[test]
fn create_writes_a_single_task_file_and_done_then_archive() {
    let repo = Repo::new();
    let created = create(
        &repo.main,
        CreateOptions {
            title: "新任务: 带冒号".into(),
            slug: Some("fresh".into()),
            description: String::new(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
    let name = created["taskDirName"].as_str().unwrap().to_owned();
    assert!(name.ends_with("-fresh"));
    let path = repo.data.join("tasks").join(format!("{name}.md"));
    assert_eq!(created["prd"].as_str().unwrap(), path.to_str().unwrap());
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.ends_with("---\n\n## 我的想法\n\n## Agent\n"), "{text}");
    assert_eq!(created["task"]["title"], "新任务: 带冒号");
    assert_eq!(created["task"]["status"], "想法");
    assert_eq!(created["task"]["type"], "任务");
    let view = show(&repo.main, Some("fresh")).unwrap();
    assert_eq!(view.title, "新任务: 带冒号");
    assert_eq!(view.kind, "任务");
    assert!(!view.prd_text.contains("title:"), "正文不带 frontmatter");
    assert!(view.steps.is_empty(), "新事项没有步骤，等 Agent 写");

    // 描述是 Agent 自己的补充，进「Agent」一节；类型只认猜想 / 任务。
    let described = create(
        &repo.main,
        CreateOptions {
            title: "带描述".into(),
            slug: Some("described".into()),
            description: "## 目标\n\n一句话结果。\n\n## 验收\n\n- [ ] 做完".into(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
    let text = fs::read_to_string(described["prd"].as_str().unwrap()).unwrap();
    assert!(text.ends_with("## Agent\n\n## 目标\n\n一句话结果。\n\n## 验收\n\n- [ ] 做完\n"), "{text}");
    let wrong = create(
        &repo.main,
        CreateOptions {
            title: "错的".into(),
            slug: None,
            description: String::new(),
            branch: None,
            base: None,
            idea: None,
            kind: Some("杂项".into()),
        },
    );
    assert_eq!(wrong.unwrap_err().code, "invalid_input");
    let listed = list(&repo.main, false, 200).unwrap();
    let entry = listed["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|task| task["id"] == name.as_str())
        .unwrap();
    assert_eq!(entry["status"], "idea");
    assert_eq!(entry["title"], "新任务: 带冒号");

    // 旧任务（目录）与单文件任务并存。
    assert!(listed["tasks"].as_array().unwrap().iter().any(|task| task["id"] == "10-01-demo"));

    done(&repo.main, Some("fresh")).unwrap();
    let archived = archive(&repo.main, "fresh", None).unwrap();
    let archived_path = PathBuf::from(archived["path"].as_str().unwrap());
    assert!(archived_path.is_file());
    assert!(fs::read_to_string(&archived_path).unwrap().contains("status: 已完成"));
}

const PLAN: &str = "- id: S1\n  title: 写 a\n  do: 写 a\n  change: a.txt\n  verify: cat a.txt\n- id: S2\n  title: 写 b\n  do: 写 b\n  change: b.txt\n  verify: cat b.txt\n";

#[test]
fn single_file_task_steps_are_ticked_from_trailer_commits() {
    let repo = Repo::new();
    new_task(&repo, "flow");
    let name = show(&repo.main, Some("flow")).unwrap().task_dir_name;
    let path = repo.data.join("tasks").join(format!("{name}.md"));

    // 没有步骤不能开工；步骤缺标题也不行。
    let error = begin(&repo.main, "flow").unwrap_err();
    assert_eq!(error.code, "invalid_state");
    assert!(error.message.contains("No steps"), "{}", error.message);
    let mut untitled: Vec<FileStep> = serde_yaml::from_str(PLAN).unwrap();
    untitled[1].title.clear();
    save(&repo.main, "flow", SaveOptions { steps: Some(untitled), ..Default::default() }).unwrap();
    assert!(begin(&repo.main, "flow").unwrap_err().message.contains("S2.title"));

    // 任务页保存步骤与正文；正文以加载时为基准，磁盘已变就拒绝。
    let steps: Vec<FileStep> = serde_yaml::from_str(PLAN).unwrap();
    let body = show(&repo.main, Some("flow")).unwrap().prd_text;
    let edited = body.replace("## Agent", "## Agent\n\n用户补充");
    save(
        &repo.main,
        "flow",
        SaveOptions { steps: Some(steps), body: Some((body.clone(), edited.clone())), ..Default::default() },
    )
    .unwrap();
    assert_eq!(
        save(&repo.main, "flow", SaveOptions { body: Some((body, "x".into())), ..Default::default() })
            .unwrap_err()
            .code,
        "conflict"
    );
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.contains("title: flow") && text.contains("用户补充"), "{text}");

    let started = begin(&repo.main, "flow").unwrap();
    assert_eq!(started["next"]["id"], "S1");
    assert_eq!(started["file"], path.to_str().unwrap());
    assert!(fs::read_to_string(&path).unwrap().contains("status: 进行中"));
    assert_eq!(show(&repo.main, Some("flow")).unwrap().state, "running");

    // 没提交就不能勾。
    assert_eq!(step(&repo.main, "flow", "S1").unwrap_err().code, "not_committed");
    assert_eq!(step(&repo.main, "flow", "S9").unwrap_err().code, "not_found");

    repo.commit(&repo.main, "a.txt", &format!("feat: a\n\nTask: {name} S1"));
    let hash = sh(&repo.main, &["git", "rev-parse", "--short", "HEAD"]).trim().to_owned();
    let ticked = step(&repo.main, "flow", "S1").unwrap();
    assert_eq!(ticked["commit"], hash.as_str());
    assert_eq!(ticked["next"]["id"], "S2");
    assert_eq!(ticked["next"]["verify"], "cat b.txt");
    assert_eq!(ticked["steps"], json!(["[x] S1 写 a", "[ ] S2 写 b"]));
    let text = fs::read_to_string(&path).unwrap();
    // 像数字的短 hash 会被 YAML 加引号，这里不比引号。
    assert!(text.contains("commit: ") && text.contains(&hash), "{text}");
    // 再勾一次不改文件。
    step(&repo.main, "flow", "S1").unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), text);

    let view = show(&repo.main, Some("flow")).unwrap();
    assert!(view.steps[0].checked);
    assert_eq!(view.steps[0].verify.as_deref(), Some("cat a.txt"));
    assert_eq!(view.steps[0].state, "merged", "主目录直接提交，当前分支上就算落地");
    assert_eq!(view.current_step.as_deref(), Some("S2"));

    repo.commit(&repo.main, "b.txt", &format!("feat: b\n\nTask: {name} S2"));
    let last = step(&repo.main, "flow", "S2").unwrap();
    assert!(last["next"].is_null());
    assert!(last["then"].as_str().unwrap().contains("user marks it done"), "做完最后一步不自动完成");
    assert!(!show(&repo.main, Some("flow")).unwrap().archived);
    // 用户点「完成」才归档。
    complete(&repo.main, Some("flow")).unwrap();
    let view = show(&repo.main, Some("flow")).unwrap();
    assert!(view.archived && !view.abandoned);

    // 放弃 → 文件进归档、标已放弃；重开回到进行中。
    reopen(&repo.main, "flow").unwrap();
    archive(&repo.main, "flow", Some("不做了")).unwrap();
    let view = show(&repo.main, Some("flow")).unwrap();
    assert!(view.archived && view.abandoned);
    reopen(&repo.main, "flow").unwrap();
    assert!(fs::read_to_string(&path).unwrap().contains("status: 进行中"));
    assert_eq!(step(&repo.main, "demo", "S1").unwrap_err().code, "invalid_state", "旧任务没有 step");
}

/// 建好步骤（PLAN 的 S1、S2）并开工的单文件任务，返回任务名。
fn planned_task(repo: &Repo, slug: &str) -> String {
    new_task(repo, slug);
    let steps: Vec<FileStep> = serde_yaml::from_str(PLAN).unwrap();
    save(&repo.main, slug, SaveOptions { steps: Some(steps), ..Default::default() }).unwrap();
    begin(&repo.main, slug).unwrap();
    show(&repo.main, Some(slug)).unwrap().task_dir_name
}

#[test]
fn a_task_with_every_step_merged_stays_open_until_the_user_completes_it() {
    let repo = Repo::new();
    let name = planned_task(&repo, "merged");
    let wt = repo.worktree("feat");
    bind(&repo.main, Some("merged"), "feat", Some("dev"), None).unwrap();
    repo.commit(&wt, "a.txt", &format!("feat: a\n\nTask: {name} S1"));
    repo.commit(&wt, "b.txt", &format!("feat: b\n\nTask: {name} S2"));
    step(&wt, "merged", "S1").unwrap();
    step(&wt, "merged", "S2").unwrap();
    sh(&repo.main, &["git", "merge", "-q", "--no-ff", "-m", "merge", "feat"]);
    list(&repo.main, true, 200).unwrap();
    let view = show(&repo.main, Some("merged")).unwrap();
    assert!(view.steps.iter().all(|step| step.state == "merged"));
    assert!(!view.archived && view.state == "running", "全部合并也不自动归档");
}

#[test]
fn an_idea_keeps_its_type_and_its_text_is_edited_in_place() {
    let repo = Repo::new();
    let created = create(
        &repo.main,
        CreateOptions {
            title: "群组消息折叠".into(),
            slug: Some("fold".into()),
            description: String::new(),
            branch: None,
            base: None,
            idea: Some("一屏全是工具调用".into()),
            kind: Some("猜想".into()),
        },
    )
    .unwrap();
    let name = created["taskDirName"].as_str().unwrap().to_owned();
    let text = fs::read_to_string(created["prd"].as_str().unwrap()).unwrap();
    assert!(text.contains("status: 想法") && text.contains("type: 猜想") && !text.contains("steps:"), "{text}");
    assert!(text.contains("## 我的想法\n\n一屏全是工具调用\n\n## Agent"), "{text}");
    let listed = list(&repo.main, false, 200).unwrap();
    assert!(listed["tasks"].as_array().unwrap().iter().any(|task| task["id"] == name.as_str() && task["status"] == "idea"));
    assert!(listed.get("template").is_none());
    let view = show(&repo.main, Some("fold")).unwrap();
    assert_eq!((view.state, view.kind.as_str()), ("idea", "猜想"));

    // 用户改想法：以加载时的内容为基准，就地改，不留版本；磁盘已变就拒绝。
    let idea = |base: &str, next: &str| SaveOptions { idea: Some((base.into(), next.into())), ..Default::default() };
    save(&repo.main, "fold", idea("一屏全是工具调用", "一屏全是工具调用\n\n折成一行")).unwrap();
    assert_eq!(save(&repo.main, "fold", idea("旧的", "x")).unwrap_err().code, "conflict");
    assert!(show(&repo.main, Some("fold")).unwrap().prd_text.contains("折成一行\n\n## Agent"));
    assert!(!repo.data.join("tasks/.history").exists());

    // 类型可以改；有了步骤仍是想法，开工才进行中。
    let kind = |kind: &str| SaveOptions { kind: Some(kind.into()), ..Default::default() };
    assert_eq!(save(&repo.main, "fold", kind("杂项")).unwrap_err().code, "invalid_input");
    save(&repo.main, "fold", kind("任务")).unwrap();
    let steps: Vec<FileStep> = serde_yaml::from_str(PLAN).unwrap();
    save(&repo.main, "fold", SaveOptions { steps: Some(steps), ..Default::default() }).unwrap();
    let view = show(&repo.main, Some("fold")).unwrap();
    assert_eq!((view.state, view.kind.as_str()), ("idea", "任务"));
    begin(&repo.main, "fold").unwrap();
    assert_eq!(show(&repo.main, Some("fold")).unwrap().state, "running");
}

#[test]
fn old_ideas_are_merged_into_tasks_once() {
    let repo = Repo::new();
    let target = planned_task(&repo, "landed");
    let ideas = repo.data.join("ideas");
    fs::create_dir_all(ideas.join("归档")).unwrap();
    fs::write(
        ideas.join("2026-10-13-223110-2.idea.md"),
        "---\ntype: 想法\nstatus: 讨论中\ntags: [工具栏]\n---\n\n工具栏改成固定骨架\n\n## 讨论\n\n- 10-13 Agent：先量\n\n## 结论\n",
    )
    .unwrap();
    fs::write(
        ideas.join("归档/2026-10-14-055950.idea.md"),
        format!("---\nstatus: 已落地\n---\n\n要一个落地的东西\n\n## 讨论\n\n## 结论\n\n→ 任务 {target}\n"),
    )
    .unwrap();
    fs::write(
        ideas.join("归档/2026-10-15-000000.idea.md"),
        "---\nstatus: 已放下\n---\n\n不做的事\n\n## 结论\n\n放下：重复\n",
    )
    .unwrap();

    let listed = list(&repo.main, true, 200).unwrap();
    assert_eq!(listed["migratedIdeas"], 3, "{listed}");
    assert!(!ideas.exists() && repo.data.join("ideas.migrated").is_dir(), "原目录留作备份");

    let open = show(&repo.main, Some("10-13-idea")).unwrap();
    assert_eq!(open.state, "idea");
    assert!(open.prd_text.contains("## 我的想法\n\n工具栏改成固定骨架") && open.prd_text.contains("先量"));
    assert_eq!(open.kind, "猜想");
    assert!(open.prd_text.contains("## Agent\n\n- 10-13 Agent：先量"), "{}", open.prd_text);
    assert!(show(&repo.main, Some("landed")).unwrap().prd_text.contains("要一个落地的东西"));
    let dropped = show(&repo.main, Some("10-15-idea")).unwrap();
    assert!(dropped.archived && dropped.prd_text.contains("放下：重复"));

    // 再来一份同 id 的旧想法：已迁过的跳过。
    fs::create_dir_all(&ideas).unwrap();
    fs::write(ideas.join("2026-10-13-223110-2.idea.md"), "---\nstatus: 待讨论\n---\n\n重复\n").unwrap();
    assert!(list(&repo.main, true, 200).unwrap().get("migratedIdeas").is_none());
    assert!(repo.data.join("ideas.migrated-2").is_dir());
}

#[test]
fn create_and_start_report_running_tasks_and_warn_past_the_limit() {
    let repo = Repo::new();
    let first = planned_task(&repo, "one");
    let created = create(
        &repo.main,
        CreateOptions {
            title: "新".into(),
            slug: Some("fresh".into()),
            description: String::new(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
    assert_eq!(created["running"], json!([{"id": first, "title": "one"}]));
    planned_task(&repo, "two");
    planned_task(&repo, "three");
    new_task(&repo, "four");
    let steps: Vec<FileStep> = serde_yaml::from_str(PLAN).unwrap();
    save(&repo.main, "four", SaveOptions { steps: Some(steps), ..Default::default() }).unwrap();
    let started = begin(&repo.main, "four").unwrap();
    assert_eq!(started["running"].as_array().unwrap().len(), 4);
    assert!(started["warning"].as_str().unwrap().contains("4 tasks"), "警告但不阻止");
    assert_eq!(started["state"], "running");
    archive(&repo.main, "four", Some("")).unwrap();
    let again = begin(&repo.main, "three").unwrap();
    assert!(again.get("warning").is_none(), "三个不警告");
}

#[test]
fn list_marks_planning_tasks_untouched_for_30_days() {
    let repo = Repo::new();
    new_task(&repo, "old");
    new_task(&repo, "recent");
    let running = planned_task(&repo, "busy");
    let age = |slug: &str| {
        let name = show(&repo.main, Some(slug)).unwrap().task_dir_name;
        let path = repo.data.join("tasks").join(format!("{name}.md"));
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(31 * 24 * 3600))
            .unwrap();
        name
    };
    let old = age("old");
    age("busy");
    let listed = list(&repo.main, false, 50).unwrap();
    let stale = |id: &str| {
        listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|task| task["id"] == id)
            .unwrap()
            .get("stale")
            .cloned()
    };
    assert_eq!(stale(&old), Some(json!(true)));
    let recent = show(&repo.main, Some("recent")).unwrap().task_dir_name;
    assert_eq!(stale(&recent), None);
    assert_eq!(stale(&running), None, "进行中的不标");
}

#[test]
fn archiving_survives_a_failed_session_scan_and_notes_it_in_the_task() {
    let repo = Repo::new();
    let name = planned_task(&repo, "scan");
    // 快照目录被一个文件占住：扫描写不了。
    fs::write(repo.data.join("local/task-sessions"), "").unwrap();
    let archived = archive(&repo.main, "scan", Some("")).unwrap();
    assert!(archived["sessionScanError"].is_string(), "{archived}");
    let path = PathBuf::from(archived["path"].as_str().unwrap());
    assert!(path.ends_with(format!("{name}.md")) && path.is_file());
    assert!(fs::read_to_string(path).unwrap().contains("- 归档时关联会话失败"));
}

/// 一个 Claude 形状的会话文件：工具调用的命令是 `commands`。
fn write_session(root: &Path, id: &str, cwd: &Path, commands: &[&str]) -> PathBuf {
    let mut lines = vec![
        json!({"type": "user", "sessionId": id, "cwd": cwd, "message": {"role": "user", "content": format!("会话 {id}")}}),
    ];
    for command in commands {
        lines.push(json!({"type": "assistant", "sessionId": id, "message": {"role": "assistant", "content": [
            {"type": "tool_use", "id": "t", "name": "Bash", "input": {"command": command}}]}}));
    }
    let path = root.join(format!("{id}.jsonl"));
    fs::write(&path, lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    path
}

#[test]
fn only_task_commands_and_commit_trailers_link_a_session() {
    let repo = Repo::new();
    let name = planned_task(&repo, "linked");
    let root = repo.main.parent().unwrap().join("sessions");
    fs::create_dir_all(&root).unwrap();
    let cwd = repo.main.canonicalize().unwrap();
    write_session(&root, "by-command", &cwd, &[&format!("berth project . task --json step {name} S1")]);
    write_session(&root, "by-slug", &cwd, &["cd x && berth task start linked"]);
    write_session(&root, "by-trailer", &cwd, &[&format!("git commit -m \"feat\n\nTask: {name} S2\n\"")]);
    // 只提到任务名、只读任务、别的任务、别的项目都不算。
    write_session(&root, "mention", &cwd, &[&format!("cat .berth/tasks/{name}.md"), &format!("berth task show {name}"), "berth task step other S1"]);
    let elsewhere = repo.main.parent().unwrap().canonicalize().unwrap();
    write_session(&root, "elsewhere", &elsewhere, &[&format!("berth task step {name} S1")]);
    let spec: berth_tool_core::sessions::SessionSpec = serde_json::from_value(json!({
        "storage": "jsonl", "path": root, "files": "*.jsonl",
        "session": {"record": "user", "id": "/sessionId", "project": "/cwd"},
        "message": {"record": ["user", "assistant"], "value": "/message", "role": "/role", "content": "/content"}
    }))
    .unwrap();

    let found = session_snapshot::scan(&repo.main, &name, &[("claude".to_owned(), spec)]).unwrap();
    let mut ids: Vec<&str> = found.iter().map(|session| session.id.as_str()).collect();
    ids.sort();
    assert_eq!(ids, ["by-command", "by-slug", "by-trailer"]);
    assert!(found.iter().all(|session| session.agent == "claude" && session.title.starts_with("会话 ")));

    // 任务视图列出会话和快照路径。
    let task_file = repo.data.join("tasks").join(format!("{name}.md"));
    file::add_sessions(&task_file, found).unwrap();
    let view = show(&repo.main, Some("linked")).unwrap();
    assert_eq!(view.sessions.len(), 3);
    let linked = view.sessions.iter().find(|session| session.id == "by-command").unwrap();
    assert_eq!(linked.cwd, cwd.to_str().unwrap());
    assert!(Path::new(&linked.snapshot).is_file());

    // 会话文件被清理后快照还在，内容是可读的对话文本。
    fs::remove_dir_all(&root).unwrap();
    let snapshot = fs::read_to_string(session_snapshot::snapshot_path(&repo.main, &name, "claude", "by-command")).unwrap();
    assert!(snapshot.contains("## #1 用户\n会话 by-command"), "{snapshot}");
    assert!(snapshot.contains("→ Bash berth project"), "{snapshot}");
    // 快照在 local/，不进 git。
    assert!(session_snapshot::snapshot_path(&repo.main, &name, "claude", "x").starts_with(repo.data.join("local")));
}

#[test]
fn archiving_fills_the_knowledge_inbox_and_reopening_clears_it() {
    use crate::knowledge::inbox;
    let repo = Repo::new();
    let name = planned_task(&repo, "boxed");
    let task_file = repo.data.join("tasks").join(format!("{name}.md"));
    file::append_note(&task_file, "S1 换了文件").unwrap();
    assert!(fs::read_to_string(&task_file).unwrap().contains("## 记录\n\n- S1 换了文件"));
    repo.commit(&repo.main, "a.txt", &format!("feat: a\n\nTask: {name} S1"));
    step(&repo.main, "boxed", "S1").unwrap();
    repo.commit(&repo.main, "b.txt", &format!("feat: b\n\nTask: {name} S2"));
    step(&repo.main, "boxed", "S2").unwrap();
    let body = show(&repo.main, Some("boxed")).unwrap().prd_text;
    let agent = file::replace_section(&body, file::AGENT_SECTION, "结论：先测量");
    let edited = file::replace_section(&agent, file::IDEA_SECTION, "第一段\n\n第二段");
    save(&repo.main, "boxed", SaveOptions { body: Some((body, edited)), ..Default::default() }).unwrap();
    let last = json!({"settled": complete(&repo.main, Some("boxed")).unwrap()});

    let items = inbox::list(&repo.main).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!((items[0].kind.as_str(), items[0].result.as_str()), ("任务", "已完成"));
    assert_eq!(items[0].source, name);
    assert_eq!(last["settled"]["inbox"], 1, "归档结果带当前总数");
    let text = fs::read_to_string(repo.data.join(&items[0].path)).unwrap();
    assert!(text.contains("## 提交\n\n- S1 ") && text.contains("写 a"), "{text}");
    assert!(text.contains("## 偏离记录\n\n- S1 换了文件"), "{text}");
    assert!(text.contains("## Agent\n\n结论：先测量"), "{text}");
    assert!(text.contains("## 我的想法\n\n第一段\n\n第二段"), "想法保留分段：{text}");
    assert!(text.contains("tasks/archive/"), "{text}");

    reopen(&repo.main, "boxed").unwrap();
    assert!(inbox::list(&repo.main).unwrap().is_empty());

    // 放弃也进清单，带原因；旧任务（目录）同样进。
    archive(&repo.main, "boxed", Some("不做了")).unwrap();
    archive(&repo.main, "demo", None).unwrap();
    let items = inbox::list(&repo.main).unwrap();
    assert_eq!(items.len(), 2);
    let abandoned = items.iter().find(|item| item.source == name).unwrap();
    assert_eq!(abandoned.result, "已放弃");
    assert!(fs::read_to_string(repo.data.join(&abandoned.path)).unwrap().contains("放弃原因：不做了"));

    // 处理后不计数；再重开也不动已处理的记录。
    let processed = inbox::done(&repo.main, &name, "不入库").unwrap();
    assert_eq!(inbox::list(&repo.main).unwrap().len(), 1);
    reopen(&repo.main, "boxed").unwrap();
    assert!(repo.data.join(processed).is_file());
}

#[test]
fn checklist_parsing_matches_the_old_script() {
    let (steps, accept) = view::checklists(
        "## 步骤\n- [ ] S1 一\n* [x] S2: 二\n- [ ] S3先做\n- [ ] 无编号\n### 其他\n- [ ] 不算\n## Acceptance\n  - [X] ok\n- [] 坏的\n",
    );
    let ids: Vec<Option<&str>> = steps.iter().map(|step| step.id.as_deref()).collect();
    assert_eq!(ids, [Some("S1"), Some("S2"), None, None]);
    assert!(steps[1].checked);
    assert_eq!(accept.len(), 1);
    assert!(accept[0].checked);
}

#[test]
fn slugify_matches_the_old_script() {
    assert_eq!(fsutil::slugify("Task Group!"), "task-group");
    assert_eq!(fsutil::slugify("任务"), "task");
    assert_eq!(fsutil::slugify("--a__b--"), "a-b");
}

#[test]
fn channel_members_follow_the_latest_join_or_leave() {
    let repo = Repo::new();
    let main = &repo.main;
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
fn group_jsonl_is_imported_once_and_read_pages_by_seq() {
    let repo = Repo::new();
    let main = &repo.main;
    group::create(main, "g").unwrap();
    let dir = group::dir(main);
    let lines: String = (1..=5)
        .map(|seq| format!("{{\"kind\":\"message\",\"author\":\"user\",\"text\":\"m{seq}\",\"seq\":{seq}}}\n"))
        .collect();
    std::fs::write(dir.join("old.jsonl"), lines).unwrap();
    assert_eq!(group::events(main, "old").unwrap().len(), 5);
    assert!(dir.join("old.jsonl.imported").is_file() && !dir.join("old.jsonl").exists());
    assert_eq!(group::seq(&group::append(main, "old", serde_json::json!({"kind": "message"})).unwrap()), 6);
    let texts = |page: &serde_json::Value| -> Vec<String> {
        page["events"].as_array().unwrap().iter().map(|e| e["seq"].to_string()).collect()
    };
    let last = group::read(main, "old", 0, None, 2, None).unwrap();
    assert_eq!((texts(&last), last["more"].clone(), last["nextAfter"].clone()), (vec!["5".into(), "6".into()], serde_json::json!(true), serde_json::json!(6)));
    let older = group::read(main, "old", 0, Some(5), 10, None).unwrap();
    assert_eq!((texts(&older).len(), older["more"].clone()), (4, serde_json::json!(false)));
    let shared = group::events_shared(main, "old").unwrap();
    group::append(main, "old", serde_json::json!({"kind": "message"})).unwrap();
    assert_eq!((shared.len(), group::events_shared(main, "old").unwrap().len()), (6, 7));
}

#[test]
fn channel_idempotent_append_and_addressed_read() {
    let repo = Repo::new();
    let main = &repo.main;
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
fn a_renamed_worktree_keeps_its_group_and_tasks() {
    let repo = Repo::new();
    let (group, old) = repo.start();
    let new = old.parent().unwrap().join("proj-renamed");
    sh(&repo.main, &["git", "-C", old.to_str().unwrap(), "branch", "-m", "demo", "renamed"]);
    sh(&repo.main, &["git", "worktree", "move", old.to_str().unwrap(), new.to_str().unwrap()]);
    group::move_checkout(&repo.main, &old, &new, Some(("demo", "renamed"))).unwrap();

    let env = group::env(&repo.main, &group).unwrap().unwrap();
    assert!(git::same_path(Path::new(&env.worktree), &new));
    assert_eq!(env.branch, "renamed");
    // 对账不新建群：改名后的目录仍是原来那个群。
    let (found, _) = group::checkout_group(&new).unwrap();
    assert_eq!(found, group);
    assert_eq!(
        group::group_of_task(&repo.main, "10-01-demo").unwrap(),
        Some(group)
    );
}

#[test]
fn view_counts_base_commits_the_branch_lacks() {
    let repo = Repo::new();
    repo.start();
    assert_eq!(show(&repo.main, Some("demo")).unwrap().behind, 0);
    repo.commit(&repo.main, "b.txt", "base moved");
    assert_eq!(show(&repo.main, Some("demo")).unwrap().behind, 1);
}

#[test]
fn delivery_states_follow_markers_and_membership() {
    let repo = Repo::new();
    let main = &repo.main;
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
fn group_cleanup_blocks_unmerged_dirty_and_open_tasks() {
    let repo = Repo::new();
    let (group, wt) = repo.start();
    let group = group.as_str();
    repo.commit(&wt, "a.txt", "feat: a");
    complete(&repo.main, Some("demo")).unwrap();
    let inspect = FinishOptions {
        dry_run: true,
        ..Default::default()
    };
    let plan = finish_group(&repo.main, group, inspect).unwrap();
    assert_eq!(plan["ready"], false);
    assert_eq!(plan["merged"], false);
    assert_eq!(
        finish_group(&repo.main, group, FinishOptions::default())
            .unwrap_err()
            .code,
        "invalid_state"
    );
    sh(
        &repo.main,
        &["git", "merge", "-q", "--no-ff", "-m", "merge", "demo"],
    );
    fs::write(wt.join("a.txt"), "edited").unwrap();
    fs::write(wt.join("new.txt"), "x").unwrap();
    let plan = finish_group(&repo.main, group, inspect).unwrap();
    assert_eq!(plan["dirty"], serde_json::json!(["a.txt", "new.txt"]));
    assert_eq!(plan["ready"], false);
    assert_eq!(
        finish_group(&repo.main, group, FinishOptions::default())
            .unwrap_err()
            .code,
        "dirty"
    );
    assert!(wt.is_dir());
    assert!(git::branch_exists(&repo.main, "demo"));
    sh(&wt, &["git", "checkout", "--", "a.txt"]);
    fs::remove_file(wt.join("new.txt")).unwrap();
    assert_eq!(
        finish_group(&repo.main, group, inspect).unwrap()["ready"],
        true
    );
    let result = finish_group(&repo.main, group, FinishOptions::default()).unwrap();
    assert_eq!(result["commit"].as_str().map(str::len), Some(40));
    assert!(!wt.exists());
    assert!(!git::branch_exists(&repo.main, "demo"));
    assert_eq!(git::worktrees(&repo.main).len(), 1);
    assert!(show(&repo.main, Some("demo")).unwrap().archived);
    // 群随目录一起删除：没有元数据、没有账本，只在 `retired` 留原目录（会话列表仍按它归组）。
    assert_eq!(group::info(&repo.main, group).unwrap(), None);
    assert!(group::events(&repo.main, group).unwrap().is_empty());
    assert_eq!(
        repo.groups()["retired"][group]["worktree"].as_str(),
        Some(wt.to_str().unwrap())
    );
    assert_eq!(
        finish_group(&repo.main, group, inspect).unwrap_err().code,
        "invalid_group"
    );
}

#[test]
fn cancellation_preserves_unmerged_code_regardless_of_legacy_branch_flag() {
    for keep_branch in [true, false] {
        let repo = Repo::new();
        let (_, wt) = repo.start();
        repo.commit(&wt, "a.txt", "feat: a");
        finish(
            &repo.main,
            "demo",
            FinishOptions {
                abandon: true,
                keep_branch,
                ..Default::default()
            },
        )
        .unwrap();
        let view = show(&repo.main, Some("demo")).unwrap();
        assert!(view.archived);
        assert_eq!(view.state, "completed");
        assert_eq!(view.cancel_reason.as_deref(), Some("Cancelled"));
        assert!(wt.join("a.txt").is_file());
        assert!(git::branch_exists(&repo.main, "demo"));
        assert!(group::env(
            &repo.main,
            &group::group_of_task(&repo.main, "10-01-demo")
                .unwrap()
                .unwrap()
        )
        .unwrap()
        .is_some());
    }
}

#[test]
fn rename_sets_a_unique_label_that_survives_rejoin() {
    let repo = Repo::new();
    let main = &repo.main;
    group::create(main, "g").unwrap();
    for (name, pane) in [("claude-1", "p1"), ("codex-1", "p2")] {
        group::append(
            main,
            "g",
            serde_json::json!({"kind": "joined", "author": name, "target_ref": pane}),
        )
        .unwrap();
    }
    group::rename(main, "g", "claude-1", Some(" 前端 ")).unwrap();
    for (label, code) in [
        ("claude-1", "already_exists"),
        ("前端", "already_exists"),
        ("user", "already_exists"),
        ("a b", "invalid_input"),
        ("@x", "invalid_input"),
    ] {
        assert_eq!(
            group::rename(main, "g", "codex-1", Some(label))
                .unwrap_err()
                .code,
            code,
            "{label}"
        );
    }
    assert_eq!(
        group::rename(main, "g", "nobody", Some("x"))
            .unwrap_err()
            .code,
        "not_found"
    );
    // 自己改回同名不算冲突；离群再入群仍保留显示名。
    group::rename(main, "g", "claude-1", Some("前端")).unwrap();
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "left", "author": "claude-1"}),
    )
    .unwrap();
    group::append(
        main,
        "g",
        serde_json::json!({"kind": "joined", "author": "claude-1", "target_ref": "p3"}),
    )
    .unwrap();
    let label = |events: &[Value], name: &str| {
        group::roster(events)
            .into_iter()
            .find(|(m, _)| m.name == name)
            .unwrap()
            .0
            .label
    };
    let events = group::events(main, "g").unwrap();
    assert_eq!(label(&events, "claude-1").as_deref(), Some("前端"));
    assert_eq!(label(&events, "codex-1"), None);
    group::rename(main, "g", "claude-1", Some("")).unwrap();
    let events = group::events(main, "g").unwrap();
    assert_eq!(label(&events, "claude-1"), None);
    group::rename(main, "g", "codex-1", Some("codex-1")).unwrap();
    let events = group::events(main, "g").unwrap();
    assert_eq!(label(&events, "codex-1"), None);
}

#[test]
fn assign_moves_tasks_between_groups_and_finish_returns_open_ones_to_main() {
    let repo = Repo::new();
    let (group, _) = repo.start();
    // 归入的任务在新群组里
    assert_eq!(
        group::group_of_task(&repo.main, "10-01-demo").unwrap(),
        Some(group.clone())
    );
    // 分配到 main / 不存在的群组
    assert_eq!(
        assign(&repo.main, "demo", "main").unwrap_err().code,
        "migration_required"
    );
    assert_eq!(
        assign(&repo.main, "demo", "nope").unwrap_err().code,
        "invalid_group"
    );
    assign(&repo.main, "demo", &group).unwrap();
    assert_eq!(
        group::group_of_task(&repo.main, "10-01-demo").unwrap(),
        Some(group)
    );
}

#[test]
fn a_task_assigned_to_a_worktree_group_inherits_its_branch_and_worktree() {
    let repo = Repo::new();
    let (group, wt) = repo.start();
    create(
        &repo.main,
        CreateOptions {
            title: "Other".into(),
            slug: Some("other".into()),
            description: String::new(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
    assert_eq!(show(&repo.main, Some("other")).unwrap().worktree, None);
    assign(&repo.main, "other", &group).unwrap();
    let view = show(&repo.main, Some("other")).unwrap();
    assert_eq!(view.worktree.as_deref(), wt.to_str());
    assert_eq!(view.branch.as_deref(), Some("demo"));
}

#[test]
fn legacy_started_tasks_migrate_to_their_project_group() {
    let repo = Repo::new();
    let (_, wt) = repo.start();
    // 模拟旧数据：没有 group 字段，环境绑在任务自己身上（旧开工写的）
    state::update(&repo.main, |live| {
        let entry = live.tasks.get_mut("10-01-demo").unwrap();
        entry.group = None;
        entry.branch = Some("demo".into());
        entry.worktree = Some(wt.to_string_lossy().into_owned());
        live.version = 1;
        Ok(())
    })
    .unwrap();
    let view = show(&repo.main, Some("demo")).unwrap();
    assert_eq!(
        view.group,
        group::checkout_group(Path::new(view.worktree.as_deref().unwrap()))
            .unwrap()
            .0
    );
}

fn new_task(repo: &Repo, slug: &str) {
    create(
        &repo.main,
        CreateOptions {
            title: slug.into(),
            slug: Some(slug.into()),
            description: String::new(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
}

#[test]
fn a_new_worktree_group_takes_the_main_branch_as_base() {
    let repo = Repo::new();
    let (group, wt) = repo.start();
    let env = group::env(
        &repo.main,
        &group::group_of_task(&repo.main, "10-01-demo")
            .unwrap()
            .unwrap(),
    )
    .unwrap()
    .unwrap();
    assert_eq!(env.branch, "demo");
    assert_eq!(env.base_branch, "dev");
    assert_eq!(Some(env.worktree.as_str()), wt.to_str());
    let stored = &repo.groups()["groups"][&group]["env"];
    assert_eq!(stored["baseBranch"], "dev");
    // 旧对账记录的基线等于分支本身：下次对账改回主项目当前分支。
    let stale = group::GroupEnv {
        base_branch: "demo".into(),
        ..env.clone()
    };
    group::set_env(&repo.main, &group, Some(&stale)).unwrap();
    group::checkout_groups(&repo.main).unwrap();
    assert_eq!(
        group::env(&repo.main, &group)
            .unwrap()
            .unwrap()
            .base_branch,
        "dev"
    );
    // 修不了（主项目游离 HEAD）时收尾不把它当成已合并。
    sh(&repo.main, &["git", "checkout", "-q", "--detach"]);
    group::set_env(&repo.main, &group, Some(&stale)).unwrap();
    complete(&repo.main, Some("demo")).unwrap();
    let plan = finish_group(
        &repo.main,
        &group,
        FinishOptions {
            dry_run: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(plan["merged"], false);
    assert_eq!(plan["ready"], false);
    sh(&repo.main, &["git", "checkout", "-q", "dev"]);
    // 主目录也是项目群组。
    group::ensure_group(&repo.main, "main").unwrap();
    assert_eq!(
        group::env(&repo.main, "main").unwrap().unwrap().worktree,
        repo.main.to_string_lossy()
    );
}

#[test]
fn group_environment_survives_all_tasks_archiving() {
    let repo = Repo::new();
    let (group, wt) = repo.start();
    new_task(&repo, "other");
    assign(&repo.main, "other", &group).unwrap();
    // 提供环境的任务归档后，剩余任务仍使用群环境。
    complete(&repo.main, Some("demo")).unwrap();
    let view = show(&repo.main, Some("other")).unwrap();
    assert_eq!(view.branch.as_deref(), Some("demo"));
    assert_eq!(view.worktree.as_deref(), wt.to_str());
    // 全部任务归档后，群环境仍然存在。
    complete(&repo.main, Some("other")).unwrap();
    assert!(group::env(&repo.main, &group).unwrap().is_some());
}

#[test]
fn a_group_without_env_never_borrows_from_tasks() {
    let repo = Repo::new();
    let (group, _) = repo.start();
    // 模拟旧群：没有 env 字段。
    group::set_env(&repo.main, &group, None).unwrap();
    new_task(&repo, "other");
    assert_eq!(
        assign(&repo.main, "other", &group).unwrap_err().code,
        "invalid_group"
    );
    let view = show(&repo.main, Some("other")).unwrap();
    assert_eq!(view.branch, None);
    assert_eq!(view.worktree, None);
}

#[test]
fn one_worktree_belongs_to_one_group() {
    let repo = Repo::new();
    let path = repo
        .main
        .parent()
        .unwrap()
        .join("proj-demo")
        .to_string_lossy()
        .into_owned();
    group::ensure_group(&repo.main, "other-group").unwrap();
    let taken = group::GroupEnv {
        branch: "x".into(),
        base_branch: "dev".into(),
        worktree: path,
    };
    group::set_env(&repo.main, "other-group", Some(&taken)).unwrap();
    assert_eq!(
        group::set_env(&repo.main, "ghost", Some(&taken))
            .unwrap_err()
            .code,
        "not_found"
    );
}

#[test]
fn finish_clears_the_group_environment() {
    let repo = Repo::new();
    let (group, wt) = repo.start();
    repo.commit(&wt, "a.txt", "feat: a\n\nTask: 10-01-demo S1");
    sh(
        &repo.main,
        &["git", "merge", "-q", "--no-ff", "-m", "merge", "demo"],
    );
    complete(&repo.main, Some("demo")).unwrap();
    finish_group(
        &repo.main,
        &group,
        FinishOptions {
            dry_run: false,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(group::env(&repo.main, &group).unwrap(), None);
}

#[test]
fn complete_archives_in_one_step_and_reopen_returns_to_running() {
    let repo = Repo::new();
    new_task(&repo, "one");
    let done = complete(&repo.main, Some("one")).unwrap();
    assert_eq!(done["archived"], true);
    let view = show(&repo.main, Some("one")).unwrap();
    assert!(view.archived);
    assert_eq!(view.state, "completed");
    assert_eq!(view.cancel_reason, None);
    assert!(!repo
        .data
        .join("tasks")
        .join(format!("{}.md", view.task_dir_name))
        .exists());
    // 已归档的不能再完成
    assert_eq!(
        complete(&repo.main, Some("one")).unwrap_err().code,
        "invalid_state"
    );

    let reopened = reopen(&repo.main, "one").unwrap();
    assert_eq!(reopened["archived"], false);
    let view = show(&repo.main, Some("one")).unwrap();
    assert!(!view.archived);
    assert_eq!(view.state, "running");
    assert!(repo
        .data
        .join("tasks")
        .join(format!("{}.md", view.task_dir_name))
        .is_file());
    // 没归档的不能重开
    assert_eq!(reopen(&repo.main, "one").unwrap_err().code, "invalid_state");
}

#[test]
fn archiving_an_open_task_cancels_it_with_a_reason_and_keeps_the_worktree() {
    let repo = Repo::new();
    // 待开始：直接归档，原因可省
    new_task(&repo, "plan");
    archive(&repo.main, "plan", None).unwrap();
    let view = show(&repo.main, Some("plan")).unwrap();
    assert!(view.archived);
    assert_eq!(view.cancel_reason.as_deref(), Some(""));

    // 进行中：带原因取消，worktree 与分支不动
    let (_, wt) = repo.start();
    archive(&repo.main, "demo", Some("不做了")).unwrap();
    let view = show(&repo.main, Some("demo")).unwrap();
    assert!(view.archived);
    assert_eq!(view.cancel_reason.as_deref(), Some("不做了"));
    assert!(wt.is_dir());
    assert!(git::branch_exists(&repo.main, "demo"));

    // 重开清掉取消原因
    reopen(&repo.main, "demo").unwrap();
    assert_eq!(show(&repo.main, Some("demo")).unwrap().cancel_reason, None);
    // 已完成的任务照旧能直接归档（兼容旧流程）
    new_task(&repo, "old");
    done(&repo.main, Some("old")).unwrap();
    archive(&repo.main, "old", None).unwrap();
    assert_eq!(show(&repo.main, Some("old")).unwrap().cancel_reason, None);
}

#[test]
fn archiving_the_last_task_only_hints_and_keeps_the_group_environment() {
    let repo = Repo::new();
    let (group, wt) = repo.start();
    new_task(&repo, "other");
    assign(&repo.main, "other", &group).unwrap();

    let first = complete(&repo.main, Some("demo")).unwrap();
    assert_eq!(first["groupAllArchived"], false);
    let last = complete(&repo.main, Some("other")).unwrap();
    assert_eq!(last["groupAllArchived"], true);
    assert_eq!(last["group"], group.as_str());
    // 仅提示：worktree、分支、群环境都还在
    assert!(wt.is_dir());
    assert!(git::branch_exists(&repo.main, "demo"));
    assert!(group::env(&repo.main, &group).unwrap().is_some());
}

#[test]
fn group_cleanup_requires_all_tasks_archived_and_preserves_membership() {
    let repo = Repo::new();
    let (group, wt) = repo.start();
    let group = group.as_str();
    new_task(&repo, "other");
    assign(&repo.main, "other", group).unwrap();
    repo.commit(&wt, "a.txt", "feat: a");
    sh(
        &repo.main,
        &["git", "merge", "-q", "--no-ff", "-m", "merge", "demo"],
    );
    let inspect = FinishOptions {
        dry_run: true,
        ..Default::default()
    };
    assert_eq!(
        finish_group(&repo.main, group, inspect).unwrap()["openTasks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    complete(&repo.main, Some("demo")).unwrap();
    let plan = finish_group(&repo.main, group, inspect).unwrap();
    assert_eq!(plan["openTasks"].as_array().unwrap().len(), 1);
    assert_eq!(plan["ready"], false);
    assert_eq!(
        finish_group(&repo.main, group, FinishOptions::default())
            .unwrap_err()
            .code,
        "invalid_state"
    );
    assert!(wt.is_dir());
    assert_eq!(show(&repo.main, Some("other")).unwrap().group, group);
    complete(&repo.main, Some("other")).unwrap();
    assert_eq!(
        finish_group(&repo.main, group, inspect).unwrap()["ready"],
        true
    );
    finish_group(&repo.main, group, FinishOptions::default()).unwrap();
    assert!(!wt.exists());
    assert_eq!(show(&repo.main, Some("other")).unwrap().group, group);
    assert!(show(&repo.main, Some("other")).unwrap().archived);
}

#[test]
fn worktree_task_creation_uses_its_group_and_main_content_root() {
    let repo = Repo::new();
    let (group, path) = repo.start();
    let created = create(
        &path,
        CreateOptions {
            title: "New shared task".into(),
            slug: Some("new-shared".into()),
            description: "".into(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
    let name = created["taskDirName"].as_str().unwrap();
    assert!(repo.data.join("tasks").join(format!("{name}.md")).is_file());
    assert!(!path.join(".berth").exists());
    assert_eq!(
        group::group_of_task(&repo.main, name)
            .unwrap()
            .as_deref(),
        Some(group.as_str())
    );
    let view = show(&path, Some(name)).unwrap();
    assert_eq!(view.state, "idea");
    assert_eq!(view.worktree.as_deref(), Some(path.to_str().unwrap()));
    assert!(created["task"].get("assignee").is_none());
}

#[test]
fn checkout_group_is_independent_of_tasks_and_preserves_history() {
    let repo = Repo::new();
    let worktree = repo.worktree("empty");
    group::ensure_group(&repo.main, group::MAIN_GROUP).unwrap();
    group::append(
        &repo.main,
        group::MAIN_GROUP,
        serde_json::json!({"kind": "joined", "author": "codex-1", "agent": "codex"}),
    )
    .unwrap();
    let (hub_name, hub_env) = group::checkout_group(&repo.main).unwrap();
    assert_eq!(hub_name, "main");
    assert!(git::same_path(Path::new(&hub_env.worktree), &repo.main));
    assert_eq!(
        group::members(&group::events(&repo.main, &hub_name).unwrap()).len(),
        1
    );
    let (name, env) = group::checkout_group(&worktree).unwrap();
    assert_ne!(name, hub_name);
    assert!(git::same_path(Path::new(&env.worktree), &worktree));
    assert_eq!(group::checkout_group(&worktree).unwrap().0, name);
    assert_eq!(group::checkout_groups(&repo.main).unwrap().len(), 2);
    let created = create(
        &worktree,
        CreateOptions {
            title: "Empty checkout task".into(),
            slug: Some("empty-task".into()),
            description: "".into(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
    assert_eq!(
        group::group_of_task(&repo.main, created["taskDirName"].as_str().unwrap()).unwrap(),
        Some(name)
    );
}

#[test]
fn bound_session_follows_the_hook_reported_state() {
    let repo = Repo::new();
    group::ensure_group(&repo.main, group::MAIN_GROUP).unwrap();
    group::append(
        &repo.main,
        group::MAIN_GROUP,
        serde_json::json!({"kind":"joined", "author":"worker", "target_ref":"pane"}),
    )
    .unwrap();
    let path = group::member_state_path(&repo.main, group::MAIN_GROUP, "worker", "pane");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, r#"{"sessionId":"native-1"}"#).unwrap();
    assert_eq!(
        group::bound_session_id(&repo.main, group::MAIN_GROUP, "pane"),
        Some("native-1".into())
    );
    group::append(
        &repo.main,
        group::MAIN_GROUP,
        serde_json::json!({"kind":"message", "author":"worker", "session_id":"native-1"}),
    )
    .unwrap();
    fs::write(&path, r#"{"sessionId":"native-2"}"#).unwrap();
    assert_eq!(
        group::bound_session_id(&repo.main, group::MAIN_GROUP, "pane"),
        Some("native-2".into())
    );
    assert_eq!(
        group::bound_session_id(&repo.main, group::MAIN_GROUP, "unknown"),
        None
    );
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
    let (group, env) = group::checkout_group(&project).unwrap();
    assert_eq!(group, "main");
    same(Path::new(&env.worktree), &project);

    // 非 git 目录。
    let plain = tempfile::tempdir().unwrap();
    assert_eq!(resolve(plain.path()).unwrap_err().code, "not_initialized");
    crate::space::testing::register(plain.path());
    same(&resolve(plain.path()).unwrap().main, plain.path());
}

#[test]
fn legacy_channel_layout_moves_to_groups_and_retires_unused_ledgers() {
    let repo = Repo::new();
    let main = &repo.main;
    let local = repo.data.join("local");
    let old = local.join("channel");
    fs::create_dir_all(&old).unwrap();
    let gone = repo._tmp.path().join("gone-worktree");
    fs::write(
        old.join("channels.json"),
        serde_json::json!({"version": 1, "channels": {
            "main": {"description": null, "task": null, "env": {"branch": "main", "baseBranch": "main", "worktree": main}},
            "checkout-gone": {"env": {"branch": "x", "baseBranch": "main", "worktree": gone}},
            "10-01-demo": {"task": "10-01-demo"},
            "empty-task": {"task": "empty-task"},
        }})
        .to_string(),
    )
    .unwrap();
    let line = |value: serde_json::Value| format!("{value}\n");
    fs::write(old.join("main.jsonl"), line(serde_json::json!({"seq": 1, "kind": "created", "channel": "main"}))).unwrap();
    fs::write(
        old.join("checkout-gone.jsonl"),
        line(serde_json::json!({"seq": 1, "kind": "joined", "author": "1", "target_ref": "t1", "timestamp_ms": 7})),
    )
    .unwrap();
    fs::write(
        old.join("10-01-demo.jsonl"),
        line(serde_json::json!({"seq": 1, "kind": "message", "author": "a", "session_id": "s1", "timestamp_ms": 5})),
    )
    .unwrap();
    let runtime = local.join("runtime");
    let doorbell = group::delivery_path(main, "checkout-gone", "1", "t1");
    fs::create_dir_all(doorbell.parent().unwrap()).unwrap();
    fs::write(doorbell.with_extension("seq"), "1").unwrap();
    fs::write(runtime.join("doorbell/stale.collector"), "").unwrap();
    fs::write(runtime.join("before-project-groups.json"), "{}").unwrap();

    let meta = group::meta(main).unwrap();
    assert_eq!(meta["groups"].as_object().unwrap().keys().collect::<Vec<_>>(), ["main"]);
    assert_eq!(meta["groups"]["main"].get("task"), None, "dead fields are dropped");
    // 有目录或有会话的旧群留一行；两样都没有的（empty-task）什么都不留。
    assert_eq!(
        meta["retired"],
        serde_json::json!({
            "10-01-demo": {"worktree": null, "sessions": ["s1"], "since": 5},
            "checkout-gone": {"worktree": gone, "sessions": [], "since": null},
        })
    );
    assert_eq!(group::events(main, "main").unwrap().len(), 1);
    assert!(!old.exists());
    assert!(fs::read_dir(&local)
        .unwrap()
        .flatten()
        .any(|entry| entry.file_name().to_string_lossy().starts_with("channel.bak-")));
    assert!(!local.join("groups/checkout-gone.jsonl").exists());
    assert!(!doorbell.with_extension("seq").exists());
    assert!(!runtime.join("doorbell/stale.collector").exists());
    assert!(!runtime.join("before-project-groups.json").exists());

    // 旧版 berth 迁移后又建出 `local/channel/`：不再迁移，`groups/` 原样，旧目录留给旧版自己用。
    group::append(main, "main", serde_json::json!({"kind": "message", "author": "user"})).unwrap();
    fs::create_dir_all(&old).unwrap();
    fs::write(
        old.join("channels.json"),
        serde_json::json!({"version": 1, "channels": {
            "main": {"env": {"branch": "dev", "baseBranch": "dev", "worktree": main}},
        }})
        .to_string(),
    )
    .unwrap();
    fs::write(old.join("main.jsonl"), line(serde_json::json!({"seq": 1, "kind": "created"}))).unwrap();
    assert_eq!(group::events(main, "main").unwrap().len(), 2);
    assert!(old.join("main.jsonl").is_file());
}

#[test]
fn a_new_project_writes_no_migration_backup() {
    let repo = Repo::new();
    group::checkout_groups(&repo.main).unwrap();
    assert!(!repo.data.join("local/runtime/before-project-groups.json").exists());
    assert_eq!(
        repo.groups()["groups"].as_object().unwrap().keys().collect::<Vec<_>>(),
        ["main"]
    );
}

#[test]
fn run_results_live_under_berth_runs_by_task_name_and_survive_archive() {
    let repo = Repo::new();
    let written = write_run_result(&repo.main, "demo", "2026-10-21-0800", "  论文 A\n").unwrap();
    let path = repo.data.join("runs/10-01-demo/2026-10-21-0800.md");
    assert_eq!(written["path"].as_str().unwrap(), path.to_str().unwrap());
    assert_eq!(fs::read_to_string(&path).unwrap(), "论文 A\n");
    assert!(write_run_result(&repo.main, "demo", "../x", "a").is_err(), "stamp 不能越界");
    assert!(write_run_result(&repo.main, "demo", "s", "  ").is_err(), "空结果");
    archive(&repo.main, "demo", None).unwrap();
    assert_eq!(run_result_path(&repo.main, "demo", "2026-10-21-0800").unwrap(), path);
}

#[test]
fn task_in_a_detached_worktree_group_knows_its_worktree() {
    let repo = Repo::new();
    let path = repo.main.parent().unwrap().join("proj-detached");
    let detached = [
        "git",
        "worktree",
        "add",
        "-q",
        "--detach",
        path.to_str().unwrap(),
    ];
    sh(&repo.main, &detached);
    let (group, _) = group::checkout_groups(&repo.main)
        .unwrap()
        .into_iter()
        .find(|(_, env)| git::same_path(Path::new(&env.worktree), &path))
        .unwrap();
    assign(&repo.main, "demo", &group).unwrap();
    let view = show(&repo.main, Some("demo")).unwrap();
    assert_eq!(view.group, group);
    assert!(
        view.worktree.as_deref().is_some_and(|w| git::same_path(Path::new(w), &path)),
        "worktree = {:?}",
        view.worktree
    );
}

#[test]
fn worktree_lists_only_tasks_assigned_to_its_group_from_main_records() {
    let repo = Repo::new();
    let (group, path) = repo.start();
    create(
        &repo.main,
        CreateOptions {
            title: "留在主项目".into(),
            slug: Some("stay".into()),
            description: String::new(),
            branch: None,
            base: None,
            idea: None,
            kind: None,
        },
    )
    .unwrap();
    let ids = |listed: Value| -> Vec<(String, String)> {
        listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| {
                (
                    task["id"].as_str().unwrap().to_owned(),
                    task["group"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    };
    let in_worktree = ids(list(&path, true, 100).unwrap());
    assert_eq!(in_worktree, vec![("10-01-demo".to_owned(), group.clone())]);
    let in_main = ids(list(&repo.main, true, 100).unwrap());
    assert_eq!(in_main.len(), 2, "{in_main:?}");
    // worktree 里换了分支也不影响：只看记录。
    sh(&path, &["git", "checkout", "-q", "-b", "renamed"]);
    assert_eq!(ids(list(&path, true, 100).unwrap()).len(), 1);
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
    assert_eq!(git::current_branch(&tree).as_deref(), Some("feat"));
    let ahead =
        |root: &Path| git::stdout_cached(root, &["rev-list", "--count", "dev..feat"]).unwrap();
    assert_eq!(ahead(&repo.main), "0");
    // 在另一个 worktree 里提交，只动 refs/heads/feat。
    repo.commit(&tree, "b.txt", "on feat");
    assert_eq!(ahead(&repo.main), "1");
    sh(&tree, &["git", "switch", "-q", "-c", "other"]);
    assert_eq!(git::current_branch(&tree).as_deref(), Some("other"));
}

#[test]
fn a_group_whose_tasks_all_completed_is_ended() {
    let repo = Repo::new();
    let (_, wt) = repo.start();
    assert!(
        ended_group_worktrees(&repo.main).is_empty(),
        "open task keeps the group live"
    );
    complete(&repo.main, Some("demo")).unwrap();
    let ended = ended_group_worktrees(&repo.main);
    assert_eq!(ended.len(), 1);
    assert!(git::same_path(&ended[0], &wt));
}

#[test]
fn group_settings_default_and_chat_groups_skip_checkout_records() {
    let repo = Repo::new();
    let main = &repo.main;
    // 对账出主目录群与一条 worktree 的 checkout 记录。
    sh(main, &["git", "worktree", "add", "-q", "-b", "side", "../side"]);
    let checkouts = group::checkout_groups(main).unwrap();
    assert_eq!(checkouts.len(), 2);
    let defaults = group::settings(main, group::MAIN_GROUP).unwrap();
    assert_eq!((defaults.cwd.clone(), defaults.title.clone()), (None, None));
    assert_eq!(defaults.dir(main), main.to_path_buf());
    group::create(main, "review").unwrap();
    let side = main.parent().unwrap().join("side");
    group::set_cwd(main, "review", Some(&side)).unwrap();
    group::set_title(main, "review", Some("评审")).unwrap();
    let set = group::settings(main, "review").unwrap();
    assert_eq!((set.dir(main), set.title.as_deref()), (side, Some("评审")));
    assert!(group::set_cwd(main, "nope", None).is_err());
    // 群列表：main 在前，checkout 记录不算群。
    assert_eq!(group::chat_groups(main).unwrap(), vec!["main".to_owned(), "review".to_owned()]);
    assert!(!group::is_chat_group(main, &checkouts.iter().find(|(name, _)| name != "main").unwrap().0).unwrap());
}

#[test]
fn personal_checkins_and_reminders_are_plain_files_and_old_todos_migrate_once() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("personal");
    let today = "2026-11-26";
    let daily = personal::add(&root, "学六级", "打卡", Some("2026-12-01"), today).unwrap();
    assert_eq!((daily.id.as_str(), daily.due.as_deref()), ("学六级", None), "文件名就是标题，打卡没有日子");
    let text = fs::read_to_string(&daily.path).unwrap();
    assert!(text.contains("type: 打卡") && text.contains("## 我的想法\n\n学六级\n\n## Agent"), "{text}");
    assert_eq!(personal::add(&root, "学六级", "打卡", None, today).unwrap().id, "学六级-2");
    assert_eq!(personal::add(&root, "", "打卡", None, today).unwrap_err().code, "invalid_input");
    assert_eq!(personal::add(&root, "x", "猜想", None, today).unwrap_err().code, "invalid_input");
    let aliases = dir.path().join("aliases");
    assert_eq!(personal::add(&aliases, "背单词", "daily", None, today).unwrap().kind, "打卡", "英文别名归一");
    assert_eq!(personal::add(&aliases, "交作业", "none", None, today).unwrap().kind, "提醒");

    // 打卡记今天、连续天数从今天往回数；提醒切换完成日。正文原样保留。
    fs::write(&daily.path, text.replace("## Agent", "## Agent\n\n每天 30 分钟")).unwrap();
    personal::toggle(&root, "学六级", "2026-11-25").unwrap();
    let checked = personal::toggle(&root, "学六级", today).unwrap();
    assert_eq!((checked.log.len(), checked.streak), (2, 2));
    assert!(fs::read_to_string(&daily.path).unwrap().contains("每天 30 分钟"));
    assert_eq!(personal::toggle(&root, "学六级", today).unwrap().streak, 1, "今天取消后从昨天数");
    let reminder = personal::add(&root, "交房租", "提醒", Some("2026-11-30"), today).unwrap();
    assert_eq!(personal::toggle(&root, &reminder.id, today).unwrap().done.as_deref(), Some(today));
    assert_eq!(personal::toggle(&root, &reminder.id, today).unwrap().done, None);

    let listed = personal::list(&root, today).unwrap();
    let kinds: Vec<&str> = listed["items"].as_array().unwrap().iter().map(|item| item["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["打卡", "打卡", "提醒"], "打卡在前");
    personal::remove(&root, "学六级-2").unwrap();
    assert_eq!(personal::remove(&root, "学六级-2").unwrap_err().code, "not_found");
    assert_eq!(personal::remove(&root, "../x").unwrap_err().code, "invalid_input");

    // 旧 To-dos 插件数据迁成文件，原文件留作备份；再迁一次什么都不做。
    let storage = dir.path().join("storage.json");
    fs::write(
        &storage,
        r#"{"todos":[{"id":"a","title":"背单词","repeat":"daily","due":null,"done":null,"log":["2026-11-26"]},{"id":"b","title":"买菜","repeat":"none","due":"2026-11-27","done":null,"log":[]}]}"#,
    )
    .unwrap();
    assert_eq!(personal::migrate(&root, &storage).unwrap(), 2);
    assert!(!storage.exists() && dir.path().join("storage.json.migrated").is_file());
    assert_eq!(personal::migrate(&root, &storage).unwrap(), 0);
    let items = personal::list(&root, today).unwrap()["items"].clone();
    let word = items.as_array().unwrap().iter().find(|item| item["title"] == "背单词").unwrap();
    assert_eq!((word["kind"].as_str(), word["streak"].as_u64()), (Some("打卡"), Some(1)));
    let food = items.as_array().unwrap().iter().find(|item| item["title"] == "买菜").unwrap();
    assert_eq!(food["due"], "2026-11-27");
}
