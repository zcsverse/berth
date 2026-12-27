//! 插件在多台设备之间怎么放（docs/plugin-architecture.md §4.4），tool.json 的两个顶层键：
//! - `runsOn`：后端脚本在哪台设备上跑；
//! - `sharedData`：数据目录里哪些条目经 Hub 在各设备共享。

use serde_json::Value;

use crate::asset::AssetDiagnostic;

/// 插件后端在哪台设备上运行。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunsOn {
    /// 当前项目所在的设备（默认）：读写项目文件、用那台设备上的程序。
    Project,
    /// 正在使用的这台设备：与项目无关的工具。
    Current,
}

impl RunsOn {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Current => "current",
        }
    }
}

pub fn runs_on(raw: &Value) -> RunsOn {
    match raw["runsOn"].as_str() {
        Some("current") => RunsOn::Current,
        _ => RunsOn::Project,
    }
}

/// 一类共享条目：`records/*/*` 表示 `records/` 下第二层的每个文件或目录各是一条。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedData {
    /// 数据目录下的位置，`/` 分隔。
    pub dir: String,
    /// 条目在 `dir` 下第几层。
    pub depth: usize,
}

impl SharedData {
    fn parse(pattern: &str) -> Option<Self> {
        let parts: Vec<&str> = pattern.split('/').collect();
        let depth = parts.iter().rev().take_while(|part| **part == "*").count();
        let dir = &parts[..parts.len() - depth];
        let valid = depth > 0 && !dir.is_empty() && dir.iter().all(|part| plain(part) && !part.contains('*'));
        valid.then(|| Self { dir: dir.join("/"), depth })
    }

    /// `entry`（可能来自网络）是不是这一类里的条目：层数对、每一段都是普通名字。
    pub fn contains(&self, entry: &str) -> bool {
        entry
            .strip_prefix(&self.dir)
            .and_then(|rest| rest.strip_prefix('/'))
            .is_some_and(|rest| rest.split('/').count() == self.depth && rest.split('/').all(plain))
    }
}

/// 能在每个平台上当文件名、不会跳出目录的名字；`.` 开头的是临时文件与内部记录。
fn plain(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains(['\\', ':', '\0'])
}

/// `sharedData` 声明：可用项与每条坏声明的诊断。
pub fn shared_data(raw: &Value) -> (Vec<SharedData>, Vec<AssetDiagnostic>) {
    let mut found = Vec::new();
    let mut findings = Vec::new();
    let Some(declared) = raw.get("sharedData") else {
        return (found, findings);
    };
    for (index, item) in declared.as_array().into_iter().flatten().enumerate() {
        match item.as_str().and_then(SharedData::parse) {
            Some(shared) => found.push(shared),
            None => findings.push(AssetDiagnostic {
                location: format!("tool.json#/sharedData/{index}"),
                message: "must look like `notebook/*` or `records/*/*`".into(),
            }),
        }
    }
    if !declared.is_array() {
        findings.push(AssetDiagnostic {
            location: "tool.json#/sharedData".into(),
            message: "must be an array of patterns".into(),
        });
    }
    (found, findings)
}

/// 坏声明的诊断（`tools check`）。
pub fn check(raw: &Value) -> Vec<AssetDiagnostic> {
    let mut findings = shared_data(raw).1;
    if raw.get("runsOn").is_some_and(|value| !matches!(value.as_str(), Some("project" | "current"))) {
        findings.push(AssetDiagnostic {
            location: "tool.json#/runsOn".into(),
            message: "must be `project` or `current`".into(),
        });
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn plugins_run_with_the_project_unless_they_say_otherwise() {
        assert_eq!(runs_on(&json!({})), RunsOn::Project);
        assert_eq!(runs_on(&json!({ "runsOn": "current" })), RunsOn::Current);
        assert_eq!(runs_on(&json!({ "runsOn": "moon" })), RunsOn::Project);
        assert_eq!(check(&json!({ "runsOn": "moon" })).len(), 1);
        assert!(check(&json!({ "runsOn": "current", "sharedData": ["a/*"] })).is_empty());
    }

    #[test]
    fn shared_entries_stay_inside_the_declared_directory() {
        let raw = json!({ "sharedData": ["notebook/*", "records/*/*", "*", "../x/*", "a", 1, "a/*/b"] });
        let (shared, findings) = shared_data(&raw);
        assert_eq!(findings.len(), 5);
        assert!(shared[0].contains("notebook/a.json"));
        assert!(shared[1].contains("records/2026-01-01/x"));
        for entry in ["records/x", "records/../x", "records/a/.tmp", "records/a/b/c", "other/a/b", "recordsx/a/b"] {
            assert!(!shared[1].contains(entry), "{entry}");
        }
    }
}
