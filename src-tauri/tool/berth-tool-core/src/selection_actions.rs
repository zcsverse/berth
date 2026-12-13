//! 划词菜单动作接入点（docs/plugin-architecture.md §4）：`contributes.selectionAction`
//! （归一后 `extensions["org.berth.selectionAction"]`）是划词动作声明数组。
//!
//! 用户在阅读区 / 终端 / 预览选中文本时，宿主在划词胶囊菜单中展示动作按钮；点击后运行包内脚本
//! 的默认导出函数，返回 `{ text, copyText?, meta?, openSettings? }` 由宿主用原生面板渲染。
//! 坏声明逐条跳过，不拖累同包其他声明。

use serde_json::Value;

use crate::asset::AssetDiagnostic;
use crate::views::{package_path, valid_id, valid_title};

pub const SELECTION_ACTION: &str = "org.berth.selectionAction";

/// 一条可用的划词菜单动作声明。
#[derive(Debug, Clone, PartialEq)]
pub struct SelectionAction {
    pub id: String,
    /// 字符串，或 `{ "<语言>": "<标题>" }`（缺当前语言取 `en`，由展示方挑）。
    pub title: Value,
    /// 宿主固定图标名（如 `languages`）或包内图标的相对路径；省略时用插件图标。
    pub icon: Option<String>,
    /// 包内脚本相对路径，默认导出函数收 `{ text, locale }`。
    pub script: String,
}

/// 解析插件的划词菜单动作声明：可用项与每条坏声明的诊断。
pub fn parse(raw: &Value) -> (Vec<SelectionAction>, Vec<AssetDiagnostic>) {
    let mut actions = Vec::new();
    let mut findings = Vec::new();
    let Some(declared) = raw.get("extensions").and_then(|ext| ext.get(SELECTION_ACTION)) else {
        return (actions, findings);
    };
    let Some(items) = declared.as_array() else {
        findings.push(AssetDiagnostic {
            location: "tool.json#/contributes/selectionAction".into(),
            message: "selectionAction must be an array of selection action declarations".into(),
        });
        return (actions, findings);
    };
    for (index, item) in items.iter().enumerate() {
        let location = format!("tool.json#/contributes/selectionAction/{index}");
        let mut fail = |message: &str| {
            findings.push(AssetDiagnostic {
                location: location.clone(),
                message: message.into(),
            })
        };
        let Some(id) = item
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_id(id))
        else {
            fail("id must match [a-z0-9-]+");
            continue;
        };
        if actions.iter().any(|action: &SelectionAction| action.id == id) {
            fail("duplicate selectionAction id");
            continue;
        }
        let Some(title) = item.get("title").filter(|title| valid_title(title)) else {
            fail("title must be a non-empty string or a { language: title } object");
            continue;
        };
        let Some(script) = package_path(item.get("script")) else {
            fail("script must be a path inside the package");
            continue;
        };
        let icon = match item.get("icon") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) if !text.trim().is_empty() => {
                // 允许宿主内置图标名（不含 `/` 与 `.`）或包内相对路径。
                if text.contains('/') || text.contains('.') {
                    if package_path(item.get("icon")).is_none() {
                        fail("icon must be a built-in icon name or a path inside the package");
                        continue;
                    }
                }
                Some(text.trim().to_owned())
            }
            _ => {
                fail("icon must be a non-empty string");
                continue;
            }
        };
        actions.push(SelectionAction {
            id: id.to_owned(),
            title: title.clone(),
            icon,
            script: script.to_owned(),
        });
    }
    (actions, findings)
}

/// 声明里引用的包内文件路径（供包边界检查）。
pub fn package_paths(raw: &Value) -> Vec<&str> {
    let mut paths = Vec::new();
    let Some(items) = raw
        .get("extensions")
        .and_then(|ext| ext.get(SELECTION_ACTION))
        .and_then(Value::as_array)
    else {
        return paths;
    };
    for item in items {
        if let Some(script) = package_path(item.get("script")) {
            paths.push(script);
        }
        if let Some(icon) = item.get("icon").and_then(Value::as_str) {
            if (icon.contains('/') || icon.contains('.')) && package_path(item.get("icon")).is_some()
            {
                paths.push(icon);
            }
        }
    }
    paths
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_valid_selection_action() {
        let raw = json!({
            "extensions": {
                "org.berth.selectionAction": [
                    {
                        "id": "translate",
                        "title": { "en": "Translate", "zh-CN": "翻译" },
                        "icon": "languages",
                        "script": "scripts/translate.js"
                    }
                ]
            }
        });
        let (actions, findings) = parse(&raw);
        assert!(findings.is_empty());
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].id, "translate");
        assert_eq!(actions[0].icon.as_deref(), Some("languages"));
        assert_eq!(actions[0].script, "scripts/translate.js");
        assert_eq!(package_paths(&raw), vec!["scripts/translate.js"]);
    }

    #[test]
    fn rejects_invalid_and_duplicate_entries() {
        let raw = json!({
            "extensions": {
                "org.berth.selectionAction": [
                    { "id": "BAD_ID", "title": "A", "script": "a.js" },
                    { "id": "ok", "title": "A", "script": "../escape.js" },
                    { "id": "ok", "title": "A", "script": "a.js" },
                    { "id": "ok", "title": "B", "script": "b.js" }
                ]
            }
        });
        let (actions, findings) = parse(&raw);
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].script, "a.js");
        assert_eq!(findings.len(), 3);
    }
}
