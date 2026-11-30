//! 旧「想法」插件的数据（`<空间目录>/ideas/*.idea.md`，关闭的在 `ideas/归档/`）并进任务：
//! 想法和任务是同一件事，现在一个文件从「想法」走到「已完成」。
//!
//! - 每条成一个「猜想」：原话进「我的想法」，讨论和结论进「Agent」；
//! - 待讨论 / 讨论中 → 「想法」状态；已落地 / 已完成 → 归档为已完成，已放下 → 归档为已放弃；
//! - 已落地且结论是 `→ 任务 <名>` → 原话并进那个任务的「我的想法」（那一节还空着时），不另建。
//!
//! 迁出的任务 frontmatter 记 `idea: <想法 id>`，中途失败重试时跳过；全部成功后 `ideas/` 改名
//! `ideas.migrated/` 留作备份。

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::file;
use super::fsutil;
use super::TaskResult;
use crate::knowledge::split_frontmatter;

/// 一条旧想法。
struct Idea {
    id: String,
    status: String,
    tags: Vec<String>,
    words: String,
    discussion: Vec<String>,
    conclusion: String,
}

fn parse(id: &str, text: &str) -> Idea {
    let (frontmatter, body) = split_frontmatter(text);
    let meta: serde_yaml::Value = frontmatter
        .and_then(|frontmatter| serde_yaml::from_str(frontmatter).ok())
        .unwrap_or_default();
    let status = meta.get("status").and_then(|value| value.as_str()).unwrap_or("待讨论").to_owned();
    let tags = meta
        .get("tags")
        .and_then(|value| value.as_sequence())
        .map(|tags| tags.iter().filter_map(|tag| tag.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let words = body.split("\n## ").next().unwrap_or_default().trim().to_owned();
    let discussion = file::section(body, "讨论")
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_owned)
        .collect();
    let conclusion = file::section(body, "结论").unwrap_or_default();
    Idea { id: id.to_owned(), status, tags, words, discussion, conclusion }
}

/// 结论里 `→ 任务 <名>` 的任务名。
fn linked_task(conclusion: &str) -> Option<&str> {
    let rest = &conclusion[conclusion.find("→ 任务")? + "→ 任务".len()..];
    rest.split(|ch: char| ch.is_whitespace() || "（(，,".contains(ch))
        .find(|word| !word.is_empty())
}

/// 任务文件：活跃的或归档的单文件任务。
fn find_task_file(tasks_root: &Path, name: &str) -> Option<PathBuf> {
    let active = tasks_root.join(format!("{name}.md"));
    if file::is_file_task(&active) {
        return Some(active);
    }
    fs::read_dir(tasks_root.join("archive"))
        .ok()?
        .filter_map(Result::ok)
        .map(|month| month.path().join(format!("{name}.md")))
        .find(|path| file::is_file_task(path))
}

/// 已迁过的想法 id：任务 frontmatter 的 `idea`。
fn migrated_ids(tasks_root: &Path) -> Vec<String> {
    let mut dirs = vec![tasks_root.to_path_buf()];
    if let Ok(months) = fs::read_dir(tasks_root.join("archive")) {
        dirs.extend(months.filter_map(Result::ok).map(|month| month.path()));
    }
    dirs.iter()
        .filter_map(|dir| fs::read_dir(dir).ok())
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| file::is_file_task(path))
        .filter_map(|path| file::record(&path).ok())
        .filter_map(|record| record.get("idea").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

fn title_of(words: &str) -> String {
    let line = words.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("想法");
    let title: String = line.trim_start_matches('#').trim().chars().take(60).collect();
    if title.is_empty() { "想法".to_owned() } else { title }
}

/// 想法 id 形如 `2026-10-13-223110-2`：取出 `MM-DD` 与 `YYYY-MM`。
fn dates(id: &str) -> (String, String) {
    let parts: Vec<&str> = id.split('-').collect();
    match parts.as_slice() {
        [year, month, day, ..] if year.len() == 4 => (format!("{month}-{day}"), format!("{year}-{month}")),
        _ => (
            chrono::Local::now().format("%m-%d").to_string(),
            chrono::Local::now().format("%Y-%m").to_string(),
        ),
    }
}

fn unique_name(tasks_root: &Path, stamp: &str, title: &str) -> String {
    let slug = match fsutil::slugify(title).as_str() {
        "task" => "idea".to_owned(),
        slug => slug.to_owned(),
    };
    let base = format!("{stamp}-{slug}");
    let mut name = base.clone();
    let mut index = 2;
    while find_task_file(tasks_root, &name).is_some() || tasks_root.join(&name).exists() {
        name = format!("{base}-{index}");
        index += 1;
    }
    name
}

/// 迁移一条；返回是否写了东西。
fn migrate_one(tasks_root: &Path, idea: &Idea) -> TaskResult<bool> {
    if let Some(target) = (idea.status == "已落地")
        .then(|| linked_task(&idea.conclusion))
        .flatten()
        .and_then(|name| find_task_file(tasks_root, name))
    {
        let text = file::read(&target)?;
        let body = file::body(&text);
        if file::section(body, file::IDEA_SECTION).is_some_and(|section| !section.is_empty()) {
            return Ok(false);
        }
        let next = file::replace_section(body, file::IDEA_SECTION, &idea.words);
        file::save(&target, None, Some((body, &next)))?;
        return Ok(true);
    }

    let open = matches!(idea.status.as_str(), "待讨论" | "讨论中");
    let title = title_of(&idea.words);
    let (stamp, month) = dates(&idea.id);
    let name = unique_name(tasks_root, &stamp, &title);
    let mut agent = idea.discussion.join("\n");
    if !idea.conclusion.is_empty() {
        agent = format!("{agent}\n\n结论：{}", idea.conclusion.trim()).trim().to_owned();
    }
    let body = file::skeleton(&idea.words, &agent);
    let status = match idea.status.as_str() {
        "待讨论" | "讨论中" => file::IDEA,
        "已放下" => file::ABANDONED,
        _ => file::DONE,
    };
    let mut map = serde_yaml::Mapping::new();
    map.insert("title".into(), title.into());
    map.insert("type".into(), "猜想".into());
    map.insert("status".into(), status.into());
    map.insert("idea".into(), idea.id.clone().into());
    if !idea.tags.is_empty() {
        map.insert(
            "tags".into(),
            serde_yaml::Value::Sequence(idea.tags.iter().map(|tag| tag.clone().into()).collect()),
        );
    }
    let path = if open {
        tasks_root.join(format!("{name}.md"))
    } else {
        tasks_root.join("archive").join(month).join(format!("{name}.md"))
    };
    fs::create_dir_all(path.parent().expect("task dir"))?;
    fsutil::atomic_write(&path, file::compose(&map, &body)?.as_bytes())?;
    Ok(true)
}

/// 把 `ideas_parent/ideas/` 里的旧想法并进 `tasks_root`；没有旧想法时什么都不做。返回迁移条数。
pub(crate) fn migrate(tasks_root: &Path, ideas_parent: &Path) -> TaskResult<usize> {
    let dir = ideas_parent.join("ideas");
    if !dir.is_dir() {
        return Ok(0);
    }
    let done = migrated_ids(tasks_root);
    let mut count = 0;
    for folder in [dir.clone(), dir.join("归档")] {
        let Ok(entries) = fs::read_dir(&folder) else { continue };
        let mut paths: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.is_file() && path.extension().is_some_and(|ext| ext == "md"))
            .collect();
        paths.sort();
        for path in paths {
            let file_name = path.file_name().unwrap_or_default().to_string_lossy();
            let id = file_name.trim_end_matches(".md").trim_end_matches(".idea").to_owned();
            if done.contains(&id) {
                continue;
            }
            let idea = parse(&id, &file::read(&path)?);
            if migrate_one(tasks_root, &idea)? {
                count += 1;
            }
        }
    }
    let mut backup = ideas_parent.join("ideas.migrated");
    let mut index = 2;
    while backup.exists() {
        backup = ideas_parent.join(format!("ideas.migrated-{index}"));
        index += 1;
    }
    fs::rename(&dir, &backup)?;
    Ok(count)
}
