//! 随 Berth 内置的资产：专家「Berth 助手」（`$BERTH_HOME` 下的专家表与提示词）、Berth 的 MCP 定义与 skill。
//!
//! 「Berth 助手」是普通专家，用户可以在「专家」页里改，配任意插件 Agent。GUI 启动时逐个文件对齐内置版本：
//! 缺失就写入；用户没改过（内容还是上次写入的那版）就换成新版；用户改过的不动。
//! 上次写入的版本记在 `$BERTH_HOME/state/builtin.json`（文件 → 内容指纹）。

use std::collections::BTreeMap;
use std::path::Path;

use crate::error::ToolCoreError;
use crate::paths::berth_home_dir;

/// 内置专家「Berth 助手」的 id（`experts/<id>.json`）。
pub const EXPERT: &str = "berth-assistant";

/// 内置 skill 的名字，也是它在 `$BERTH_HOME/skills` 下的目录名。
pub const SKILL: &str = "berth";
const SKILL_DIR: &str = "skills/berth/";

/// 内置文件（路径相对 `$BERTH_HOME`）。
const FILES: &[(&str, &str)] = &[
    ("experts/berth-assistant.json", include_str!("../builtin/experts/berth-assistant.json")),
    ("prompts/berth-assistant.md", include_str!("../builtin/prompts/berth-assistant.md")),
    ("mcp/berth.json", include_str!("../builtin/mcp/berth.json")),
    ("skills/berth/SKILL.md", include_str!("../builtin/skills/berth/SKILL.md")),
    ("skills/berth/todos.md", include_str!("../builtin/skills/berth/todos.md")),
    ("skills/berth/devices.md", include_str!("../builtin/skills/berth/devices.md")),
    ("skills/berth/office.md", include_str!("../builtin/skills/berth/office.md")),
    ("skills/berth/doctor.md", include_str!("../builtin/skills/berth/doctor.md")),
    ("skills/berth/experts.md", include_str!("../builtin/skills/berth/experts.md")),
    ("skills/berth/sessions.md", include_str!("../builtin/skills/berth/sessions.md")),
];

/// 以前内置、现在不再分发的文件：用户没改过就删掉，改过的留着。
const RETIRED: &[&str] = &["skills/office-docs/SKILL.md", "skills/berth/tasks.md", "skills/berth/knowledge.md"];

/// 内置 skill 的全部文件（文件名, 内容），`SKILL.md` 在最前。命令与规则只有这一份：
/// Agent 从 `$BERTH_HOME/skills/berth/` 读，`berth guide` 也打印它。
pub fn skill_files() -> impl Iterator<Item = (&'static str, &'static str)> {
    FILES.iter().filter_map(|(path, text)| Some((path.strip_prefix(SKILL_DIR)?, *text)))
}

/// `<dir>/<id>` 是不是随程序内置的资产：跟着程序版本走，不参与组网同步。
pub fn owns(dir: &str, id: &str) -> bool {
    FILES.iter().any(|(path, _)| {
        path.strip_prefix(dir)
            .and_then(|rest| rest.strip_prefix('/')?.strip_prefix(id))
            .is_some_and(|rest| rest.starts_with(['.', '/']))
    })
}

/// 对齐内置文件；返回本次写入的文件。
pub fn ensure() -> Result<Vec<&'static str>, ToolCoreError> {
    ensure_in(&berth_home_dir(), FILES, RETIRED)
}

fn ensure_in(
    home: &Path,
    files: &[(&'static str, &str)],
    retired: &[&str],
) -> Result<Vec<&'static str>, ToolCoreError> {
    let record_path = home.join("state").join("builtin.json");
    let mut record: BTreeMap<String, String> = std::fs::read(&record_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let before = record.clone();
    let mut written = Vec::new();
    for (relative, content) in files {
        let path = home.join(relative);
        let shipped = fingerprint(content);
        match std::fs::read_to_string(&path) {
            Ok(current) if current == *content => {}
            // 用户改过（或记录丢了，无从判断）：保留用户的
            Ok(current) if record.get(*relative) != Some(&fingerprint(&current)) => continue,
            Ok(_) | Err(_) => {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&path, content)?;
                written.push(*relative);
            }
        }
        record.insert((*relative).to_owned(), shipped);
    }
    for relative in retired {
        // 没有记录就不知道是谁写的，不动。
        let Some(shipped) = record.get(*relative) else { continue };
        let path = home.join(relative);
        match std::fs::read_to_string(&path) {
            Ok(current) if fingerprint(&current) == *shipped => {
                std::fs::remove_file(&path)?;
                // 目录里还有用户的文件时删不掉，正好留着。
                let _ = path.parent().map(std::fs::remove_dir);
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            // 这次读不了，留着记录下次再看。
            Err(_) => continue,
        }
        record.remove(*relative);
    }
    if record != before {
        std::fs::create_dir_all(home.join("state"))?;
        let text = serde_json::to_string_pretty(&record).map_err(|error| ToolCoreError::Io(error.to_string()))?;
        std::fs::write(&record_path, text + "\n")?;
    }
    Ok(written)
}

/// 内容指纹（FNV-1a 64）：只用来认出「还是上次写入的那版」，跨版本稳定。
fn fingerprint(text: &str) -> String {
    let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3)
    });
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_missing_upgrades_untouched_and_keeps_user_edits() {
        let home = tempfile_dir("ensure");
        let v1: &[(&str, &str)] = &[("prompts/a.md", "v1"), ("prompts/b.md", "v1")];
        assert_eq!(ensure_in(&home, v1, &[]).unwrap(), ["prompts/a.md", "prompts/b.md"]);
        assert!(ensure_in(&home, v1, &[]).unwrap().is_empty());

        // 用户改了 b；新版本发布：a 换新，b 保留用户的
        std::fs::write(home.join("prompts/b.md"), "mine").unwrap();
        let v2: &[(&str, &str)] = &[("prompts/a.md", "v2"), ("prompts/b.md", "v2")];
        assert_eq!(ensure_in(&home, v2, &[]).unwrap(), ["prompts/a.md"]);
        assert_eq!(std::fs::read_to_string(home.join("prompts/a.md")).unwrap(), "v2");
        assert_eq!(std::fs::read_to_string(home.join("prompts/b.md")).unwrap(), "mine");

        // 删掉的补回来
        std::fs::remove_file(home.join("prompts/a.md")).unwrap();
        assert_eq!(ensure_in(&home, v2, &[]).unwrap(), ["prompts/a.md"]);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn builtin_expert_points_at_its_prompt() {
        let expert: serde_json::Value = serde_json::from_str(FILES[0].1).unwrap();
        assert_eq!(FILES[0].0, format!("experts/{EXPERT}.json"));
        assert_eq!(FILES[1].0, format!("prompts/{}.md", expert["prompt"].as_str().unwrap()));
        assert_eq!(FILES[2].0, "mcp/berth.json");
        let mcp: serde_json::Value = serde_json::from_str(FILES[2].1).unwrap();
        assert_eq!(mcp["command"], "${BERTH_BIN}");
        assert_eq!(mcp["args"], serde_json::json!(["mcp", "serve"]));
        assert!(expert["mcp"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item == "berth"));
    }

    /// 入口在最前且只有它带 frontmatter；入口里提到的文件都存在，每个文件也都有人指过去。
    #[test]
    fn skill_entry_lists_every_file_it_ships() {
        let files: Vec<_> = skill_files().collect();
        let (name, entry) = files[0];
        assert_eq!(name, "SKILL.md");
        assert!(entry.starts_with(&format!("---\nname: {SKILL}\ndescription: ")));
        // 只看目录表；正文里还会提到用户自己的 `guides/*.md`。
        let table: String = entry.lines().filter(|line| line.starts_with('|')).collect();
        let mentioned: Vec<_> = table
            .split('`')
            .skip(1)
            .step_by(2)
            .filter(|word| word.ends_with(".md"))
            .collect();
        let shipped: Vec<_> = files[1..].iter().map(|(name, _)| *name).collect();
        assert_eq!(mentioned, shipped);
        assert!(files[1..].iter().all(|(_, text)| text.starts_with("# ")));
    }

    #[test]
    fn retired_files_go_only_when_untouched() {
        let home = tempfile_dir("retired");
        let old: &[(&str, &str)] = &[("skills/a/SKILL.md", "v1"), ("skills/b/SKILL.md", "v1"), ("skills/c/SKILL.md", "v1")];
        ensure_in(&home, old, &[]).unwrap();
        std::fs::write(home.join("skills/b/SKILL.md"), "mine").unwrap();
        std::fs::write(home.join("skills/c/notes.md"), "mine").unwrap();
        // d 没有记录：来历不明，不动
        std::fs::create_dir_all(home.join("skills/d")).unwrap();
        std::fs::write(home.join("skills/d/SKILL.md"), "v1").unwrap();
        let gone = ["skills/a/SKILL.md", "skills/b/SKILL.md", "skills/c/SKILL.md", "skills/d/SKILL.md"];
        for _ in 0..2 {
            ensure_in(&home, &[], &gone).unwrap();
        }
        assert!(!home.join("skills/a").exists());
        assert_eq!(std::fs::read_to_string(home.join("skills/b/SKILL.md")).unwrap(), "mine");
        assert!(!home.join("skills/c/SKILL.md").exists() && home.join("skills/c/notes.md").exists());
        assert!(home.join("skills/d/SKILL.md").exists());
        assert_eq!(std::fs::read_to_string(home.join("state/builtin.json")).unwrap(), "{}\n");
        let _ = std::fs::remove_dir_all(&home);
    }

    fn tempfile_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("berth-builtin-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
