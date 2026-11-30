//! 插件配置接入点（docs/plugin-architecture.md §4.3）：`contributes.settings`
//! （归一后 `extensions["org.berth.settings"]`）。
//!
//! 支持两层配置界面：
//! - 第 1 层（声明式表单）：声明 `fields`（以及可选的 `script` / `actions` / `storageKey`），
//!   宿主在设置 → 插件详情页中自动渲染表单并保存（默认写入 `$BERTH_HOME/state/<id>/storage.json`，
//!   声明 `script` 时交由包内脚本处理读写与测试动作）。
//! - 第 2 层（自定义页面）：声明 `page`（包内 HTML），宿主通过沙箱 iframe 渲染。

use serde::Serialize;
use serde_json::Value;

use crate::asset::AssetDiagnostic;
use crate::views::{package_path, valid_id, valid_title};

pub const SETTINGS: &str = "org.berth.settings";

const KNOWN_FIELD_TYPES: &[&str] = &[
    "string", "secret", "number", "boolean", "select", "url", "textarea", "json",
];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingsSpec {
    /// 第 2 层自定义设置页面（包内 html 路径）。
    pub page: Option<String>,
    /// 第 1 层声明式配置使用的包内脚本路径；省略时直接读写插件 storage.json。
    pub script: Option<String>,
    /// 无 script 时写入 storage.json 的嵌套对象键；省略时写入顶层键。
    pub storage_key: Option<String>,
    /// 声明式配置字段列表。
    pub fields: Vec<SettingField>,
    /// 可选快捷操作（例如「测试连通」「导入旧配置」），需配合 `script`。
    pub actions: Vec<SettingAction>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingField {
    pub key: String,
    pub label: Value,
    pub description: Option<Value>,
    #[serde(rename = "type")]
    pub field_type: String,
    pub group: Option<Value>,
    pub placeholder: Option<Value>,
    pub default: Option<Value>,
    pub required: bool,
    pub options: Vec<SettingOption>,
    pub min: Option<f64>,
    pub max: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingOption {
    pub value: String,
    pub label: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingAction {
    pub id: String,
    pub label: Value,
    pub description: Option<Value>,
    pub input: Value,
}

fn optional_localized(value: Option<&Value>, location: &str, name: &str, findings: &mut Vec<AssetDiagnostic>) -> Option<Value> {
    let val = value?;
    if valid_title(val) {
        Some(val.clone())
    } else {
        findings.push(AssetDiagnostic {
            location: format!("{location}/{name}"),
            message: format!("{name} must be a non-empty string or a {{ language: text }} object"),
        });
        None
    }
}

/// 解析插件的 `contributes.settings` 声明：返回有效规格（空时为 None）及诊断列表。
pub fn parse(raw: &Value) -> (Option<PluginSettingsSpec>, Vec<AssetDiagnostic>) {
    let mut findings = Vec::new();
    let Some(declared) = raw.get("extensions").and_then(|ext| ext.get(SETTINGS)) else {
        return (None, findings);
    };
    let Some(obj) = declared.as_object() else {
        findings.push(AssetDiagnostic {
            location: "tool.json#/contributes/settings".into(),
            message: "settings must be an object".into(),
        });
        return (None, findings);
    };

    let page = match obj.get("page") {
        None => None,
        Some(value) => match package_path(Some(value)) {
            Some(path) => Some(path.to_owned()),
            None => {
                findings.push(AssetDiagnostic {
                    location: "tool.json#/contributes/settings/page".into(),
                    message: "page must be an html file inside the package".into(),
                });
                None
            }
        },
    };

    let script = match obj.get("script") {
        None => None,
        Some(value) => match package_path(Some(value)) {
            Some(path) => Some(path.to_owned()),
            None => {
                findings.push(AssetDiagnostic {
                    location: "tool.json#/contributes/settings/script".into(),
                    message: "script must be a path inside the package".into(),
                });
                None
            }
        },
    };

    let storage_key = match obj.get("storageKey") {
        None => None,
        Some(Value::String(key)) if !key.trim().is_empty() => Some(key.trim().to_owned()),
        Some(_) => {
            findings.push(AssetDiagnostic {
                location: "tool.json#/contributes/settings/storageKey".into(),
                message: "storageKey must be a non-empty string".into(),
            });
            None
        }
    };

    let mut fields = Vec::new();
    if let Some(raw_fields) = obj.get("fields") {
        match raw_fields.as_array() {
            None => findings.push(AssetDiagnostic {
                location: "tool.json#/contributes/settings/fields".into(),
                message: "fields must be an array".into(),
            }),
            Some(items) => {
                for (index, item) in items.iter().enumerate() {
                    let location = format!("tool.json#/contributes/settings/fields/{index}");
                    let Some(map) = item.as_object() else {
                        findings.push(AssetDiagnostic {
                            location,
                            message: "field must be an object".into(),
                        });
                        continue;
                    };
                    let Some(key) = map
                        .get("key")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|k| !k.is_empty())
                    else {
                        findings.push(AssetDiagnostic {
                            location,
                            message: "field key must be a non-empty string".into(),
                        });
                        continue;
                    };
                    if fields.iter().any(|existing: &SettingField| existing.key == key) {
                        findings.push(AssetDiagnostic {
                            location,
                            message: format!("duplicate setting field key '{key}'"),
                        });
                        continue;
                    }
                    let Some(label) = map.get("label").filter(|v| valid_title(v)) else {
                        findings.push(AssetDiagnostic {
                            location,
                            message: "field label must be a non-empty string or a { language: text } object".into(),
                        });
                        continue;
                    };
                    let field_type = match map.get("type") {
                        None => "string".to_owned(),
                        Some(Value::String(t)) if KNOWN_FIELD_TYPES.contains(&t.as_str()) => t.clone(),
                        Some(_) => {
                            findings.push(AssetDiagnostic {
                                location,
                                message: format!(
                                    "field type must be one of {}",
                                    KNOWN_FIELD_TYPES.join(", ")
                                ),
                            });
                            continue;
                        }
                    };
                    let options = match map.get("options") {
                        None => Vec::new(),
                        Some(Value::Array(list)) => {
                            let mut parsed = Vec::new();
                            let mut bad = false;
                            for opt in list {
                                if let Some(text) = opt.as_str() {
                                    parsed.push(SettingOption {
                                        value: text.to_owned(),
                                        label: Value::String(text.to_owned()),
                                    });
                                } else if let Some(opt_obj) = opt.as_object() {
                                    let Some(value) = opt_obj.get("value").and_then(Value::as_str) else {
                                        bad = true;
                                        break;
                                    };
                                    let opt_label = opt_obj
                                        .get("label")
                                        .filter(|v| valid_title(v))
                                        .cloned()
                                        .unwrap_or_else(|| Value::String(value.to_owned()));
                                    parsed.push(SettingOption {
                                        value: value.to_owned(),
                                        label: opt_label,
                                    });
                                } else {
                                    bad = true;
                                    break;
                                }
                            }
                            if bad {
                                findings.push(AssetDiagnostic {
                                    location,
                                    message: "options must be strings or { value, label } objects".into(),
                                });
                                continue;
                            }
                            parsed
                        }
                        Some(_) => {
                            findings.push(AssetDiagnostic {
                                location,
                                message: "options must be an array".into(),
                            });
                            continue;
                        }
                    };
                    if field_type == "select" && options.is_empty() {
                        findings.push(AssetDiagnostic {
                            location,
                            message: "select field requires a non-empty options array".into(),
                        });
                        continue;
                    }
                    let description = optional_localized(map.get("description"), &location, "description", &mut findings);
                    let group = optional_localized(map.get("group"), &location, "group", &mut findings);
                    let placeholder = optional_localized(map.get("placeholder"), &location, "placeholder", &mut findings);

                    fields.push(SettingField {
                        key: key.to_owned(),
                        label: label.clone(),
                        description,
                        field_type,
                        group,
                        placeholder,
                        default: map.get("default").cloned(),
                        required: map.get("required").and_then(Value::as_bool).unwrap_or(false),
                        options,
                        min: map.get("min").and_then(Value::as_f64),
                        max: map.get("max").and_then(Value::as_f64),
                    });
                }
            }
        }
    }

    let mut actions = Vec::new();
    if let Some(raw_actions) = obj.get("actions") {
        match raw_actions.as_array() {
            None => findings.push(AssetDiagnostic {
                location: "tool.json#/contributes/settings/actions".into(),
                message: "actions must be an array".into(),
            }),
            Some(items) => {
                if script.is_none() && !items.is_empty() {
                    findings.push(AssetDiagnostic {
                        location: "tool.json#/contributes/settings/actions".into(),
                        message: "settings actions require a package script".into(),
                    });
                }
                for (index, item) in items.iter().enumerate() {
                    let location = format!("tool.json#/contributes/settings/actions/{index}");
                    let Some(map) = item.as_object() else {
                        findings.push(AssetDiagnostic {
                            location,
                            message: "action must be an object".into(),
                        });
                        continue;
                    };
                    let Some(id) = map.get("id").and_then(Value::as_str).filter(|id| valid_id(id)) else {
                        findings.push(AssetDiagnostic {
                            location,
                            message: "action id must match [a-z0-9-]+".into(),
                        });
                        continue;
                    };
                    if actions.iter().any(|existing: &SettingAction| existing.id == id) {
                        findings.push(AssetDiagnostic {
                            location,
                            message: format!("duplicate action id '{id}'"),
                        });
                        continue;
                    }
                    let Some(label) = map.get("label").filter(|v| valid_title(v)) else {
                        findings.push(AssetDiagnostic {
                            location,
                            message: "action label must be a non-empty string or a { language: text } object".into(),
                        });
                        continue;
                    };
                    let description = optional_localized(map.get("description"), &location, "description", &mut findings);
                    actions.push(SettingAction {
                        id: id.to_owned(),
                        label: label.clone(),
                        description,
                        input: map.get("input").cloned().unwrap_or(Value::Null),
                    });
                }
            }
        }
    }

    if page.is_none() && fields.is_empty() && actions.is_empty() {
        findings.push(AssetDiagnostic {
            location: "tool.json#/contributes/settings".into(),
            message: "settings must declare a page or at least one field/action".into(),
        });
        return (None, findings);
    }

    (
        Some(PluginSettingsSpec {
            page,
            script,
            storage_key,
            fields,
            actions,
        }),
        findings,
    )
}

/// settings 声明引用的包内文件（页面或脚本），供包边界检查放行。
pub fn package_paths(raw: &Value) -> Vec<&str> {
    let Some(obj) = raw
        .get("extensions")
        .and_then(|ext| ext.get(SETTINGS))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    [obj.get("page"), obj.get("script")]
        .into_iter()
        .filter_map(package_path)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn raw(settings: Value) -> Value {
        json!({ "extensions": { SETTINGS: settings } })
    }

    #[test]
    fn parses_declarative_fields_actions_and_page() {
        let (spec, findings) = parse(&raw(json!({
            "script": "private/config.js",
            "fields": [
                {
                    "key": "API_KEY",
                    "label": { "en": "API Key", "zh-CN": "API 密钥" },
                    "type": "secret",
                    "group": "Auth"
                },
                {
                    "key": "MODE",
                    "label": "Mode",
                    "type": "select",
                    "options": ["fast", { "value": "strict", "label": "Strict" }],
                    "default": "fast"
                },
                {
                    "key": "RETRIES",
                    "label": "Retries",
                    "type": "number",
                    "min": 0,
                    "max": 10
                }
            ],
            "actions": [
                { "id": "test", "label": "Test", "input": { "action": "test" } }
            ]
        })));
        assert!(findings.is_empty(), "{findings:?}");
        let spec = spec.unwrap();
        assert_eq!(spec.script.as_deref(), Some("private/config.js"));
        assert_eq!(spec.fields.len(), 3);
        assert_eq!(spec.fields[1].options.len(), 2);
        assert_eq!(spec.actions.len(), 1);
    }

    #[test]
    fn rejects_invalid_fields_and_escaping_paths() {
        let (spec, findings) = parse(&raw(json!({
            "page": "../evil.html",
            "fields": [
                { "key": "bad_select", "label": "S", "type": "select" },
                { "key": "ok", "label": "OK", "type": "boolean" },
                { "key": "ok", "label": "Dup", "type": "boolean" }
            ]
        })));
        let spec = spec.unwrap();
        assert!(spec.page.is_none());
        assert_eq!(spec.fields.len(), 1);
        assert_eq!(findings.len(), 3);
    }

    #[test]
    fn package_paths_collects_page_and_script() {
        let value = raw(json!({
            "page": "ui/settings.html",
            "script": "private/config.js"
        }));
        assert_eq!(package_paths(&value), ["ui/settings.html", "private/config.js"]);
    }
}
