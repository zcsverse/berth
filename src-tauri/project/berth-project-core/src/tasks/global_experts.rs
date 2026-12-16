//! 全局专家运行配置、本机覆盖与三层合并（项目覆盖 > 本机覆盖 > 全局默认）。
//!
//! - 全局默认（跨设备同步）：`berth_home_dir()/experts/<id>.json` 中的可选 `runtime` 字段；
//!   写回时仅 patch `runtime` 键，完整保留 `name`/`prompt`/`skills` 等所有原有字段与未知字段。
//! - 本机设备覆盖（不同步）：`core.data_dir/experts.local.json`。
//! - 项目级覆盖（向后兼容）：`spaces/<project_id>/local/groups/experts.json`。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::fsutil;
use super::workspace_target::WorkspaceTarget;
use super::{TaskError, TaskResult};

/// 本机专家覆盖文件名（位于 `core.data_dir` 下，不同步）。
const EXPERTS_LOCAL_FILE: &str = "experts.local.json";
/// 全局对话线程与全局 routine 的标记文件（位于 `global_threads_dir()` 下）。
pub const GLOBAL_THREADS_MARKER: &str = ".global-threads";

/// 本机专家覆盖文件路径：`core.data_dir/experts.local.json`。
pub fn experts_local_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(EXPERTS_LOCAL_FILE)
}

/// 全局对话线程与全局 routine 根目录：`core.data_dir/global/threads/`。
pub fn global_threads_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("global").join("threads")
}

/// 确保全局对话线程根目录存在并写入标记文件。
pub fn ensure_global_threads_dir(app_data_dir: &Path) -> TaskResult<PathBuf> {
    let dir = global_threads_dir(app_data_dir);
    fs::create_dir_all(&dir)?;
    let marker = dir.join(GLOBAL_THREADS_MARKER);
    if !marker.is_file() {
        let _ = fs::write(marker, b"");
    }
    Ok(dir)
}

/// 判断给定目录是否为全局对话线程空间根。
pub fn is_global_threads_dir(path: &Path) -> bool {
    if path.join(GLOBAL_THREADS_MARKER).is_file() {
        return true;
    }
    let mut comps = path.components().rev();
    matches!(
        (
            comps.next().and_then(|c| c.as_os_str().to_str()),
            comps.next().and_then(|c| c.as_os_str().to_str()),
        ),
        (Some("threads"), Some("global"))
    )
}

/// 专家运行配置（用于全局默认、本机覆盖及项目覆盖三层合并）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpertRuntimeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub inputs: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_target: Option<WorkspaceTarget>,
    /// 保留未识别的扩展字段，确保往返不丢失。
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ExpertRuntimeConfig {
    pub fn is_empty(&self) -> bool {
        self.agent.is_none()
            && self.inputs.is_empty()
            && self.provider.is_none()
            && self.model.is_none()
            && self.default_target.is_none()
            && self.extra.is_empty()
    }

    /// 用更高优先级的配置覆盖当前配置（仅覆盖非空字段）。
    pub fn overlay(&mut self, higher: &Self) {
        if higher.agent.is_some() {
            self.agent = higher.agent.clone();
        }
        if !higher.inputs.is_empty() {
            for (k, v) in &higher.inputs {
                self.inputs.insert(k.clone(), v.clone());
            }
        }
        if higher.provider.is_some() {
            self.provider = higher.provider;
        }
        if higher.model.is_some() {
            self.model = higher.model.clone();
        }
        if higher.default_target.is_some() {
            self.default_target = higher.default_target.clone();
        }
        for (k, v) in &higher.extra {
            self.extra.insert(k.clone(), v.clone());
        }
    }
}

/// 三层合并结果（附带来源标记与各层原始快照，方便前端展示与一键重置/提升）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedExpertRuntime {
    /// 最终生效配置（兼容旧版 `config`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective: Option<ExpertRuntimeConfig>,
    /// 最高生效来源：`"project"` | `"local"` | `"global"`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_config: Option<ExpertRuntimeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_override: Option<ExpertRuntimeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_override: Option<ExpertRuntimeConfig>,
}

/// 合并三层配置：`project > local > global`。
pub fn merge_expert_runtime(
    global: Option<ExpertRuntimeConfig>,
    local: Option<ExpertRuntimeConfig>,
    project: Option<ExpertRuntimeConfig>,
) -> ResolvedExpertRuntime {
    let global = global.filter(|c| !c.is_empty());
    let local = local.filter(|c| !c.is_empty());
    let project = project.filter(|c| !c.is_empty());

    let mut merged: Option<ExpertRuntimeConfig> = None;
    let mut source: Option<String> = None;

    if let Some(ref g) = global {
        merged = Some(g.clone());
        source = Some("global".into());
    }
    if let Some(ref l) = local {
        match &mut merged {
            Some(cur) => cur.overlay(l),
            None => merged = Some(l.clone()),
        }
        source = Some("local".into());
    }
    if let Some(ref p) = project {
        match &mut merged {
            Some(cur) => cur.overlay(p),
            None => merged = Some(p.clone()),
        }
        source = Some("project".into());
    }

    ResolvedExpertRuntime {
        effective: merged,
        source,
        global_config: global,
        local_override: local,
        project_override: project,
    }
}

fn expert_file_path(berth_home: &Path, expert_id: &str) -> TaskResult<PathBuf> {
    let id = expert_id.trim();
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(TaskError::new(
            "invalid_input",
            format!("Invalid expert id: {expert_id}"),
        ));
    }
    Ok(berth_home.join("experts").join(format!("{id}.json")))
}

/// 读取 `berth_home_dir()/experts/<id>.json` 中的全局默认 `runtime` 配置。
pub fn read_global_runtime(berth_home: &Path, expert_id: &str) -> Option<ExpertRuntimeConfig> {
    let path = expert_file_path(berth_home, expert_id).ok()?;
    let raw = fsutil::read_json(&path).ok()??;
    let rt = raw.get("runtime")?;
    if rt.is_null() {
        return None;
    }
    serde_json::from_value::<ExpertRuntimeConfig>(rt.clone())
        .ok()
        .filter(|c| !c.is_empty())
}

/// 写回或清除 `berth_home_dir()/experts/<id>.json` 中的 `runtime` 字段。
/// 原地 JSON patch，完整保留原有 `name` / `prompt` / `skills` 及所有未知字段。
pub fn write_global_runtime(
    berth_home: &Path,
    expert_id: &str,
    runtime: Option<&ExpertRuntimeConfig>,
) -> TaskResult<()> {
    let path = expert_file_path(berth_home, expert_id)?;
    if !path.is_file() {
        return Err(TaskError::new(
            "not_found",
            format!("Expert not found: {expert_id}"),
        ));
    }
    let mut doc = fsutil::read_json(&path)?.unwrap_or_else(|| json!({}));
    let obj = doc.as_object_mut().ok_or_else(|| {
        TaskError::new(
            "invalid_input",
            format!("Expert file is not a JSON object: {}", path.display()),
        )
    })?;
    match runtime.filter(|r| !r.is_empty()) {
        Some(rt) => {
            let val = serde_json::to_value(rt)
                .map_err(|e| TaskError::new("invalid_input", e.to_string()))?;
            obj.insert("runtime".into(), val);
        }
        None => {
            obj.remove("runtime");
        }
    }
    fsutil::write_json(&path, &doc)
}

/// 读取本机 `core.data_dir/experts.local.json` 中所有专家的本机覆盖配置。
pub fn read_local_overrides(app_data_dir: &Path) -> Map<String, Value> {
    let path = experts_local_path(app_data_dir);
    fsutil::read_json(&path)
        .ok()
        .flatten()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// 读取单个专家的本机覆盖配置。
pub fn read_local_override(app_data_dir: &Path, expert_id: &str) -> Option<ExpertRuntimeConfig> {
    let all = read_local_overrides(app_data_dir);
    let val = all.get(expert_id)?;
    serde_json::from_value::<ExpertRuntimeConfig>(val.clone())
        .ok()
        .filter(|c| !c.is_empty())
}

/// 写入或清除单个专家在本机 `experts.local.json` 的覆盖配置（保留其余专家与未知字段）。
pub fn write_local_override(
    app_data_dir: &Path,
    expert_id: &str,
    runtime: Option<&ExpertRuntimeConfig>,
) -> TaskResult<()> {
    let id = expert_id.trim();
    if id.is_empty() {
        return Err(TaskError::new("invalid_input", "Expert id is required"));
    }
    let path = experts_local_path(app_data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut doc = fsutil::read_json(&path)?.unwrap_or_else(|| json!({}));
    if !doc.is_object() {
        doc = json!({});
    }
    let map = doc.as_object_mut().expect("object");
    match runtime.filter(|r| !r.is_empty()) {
        Some(rt) => {
            let val = serde_json::to_value(rt)
                .map_err(|e| TaskError::new("invalid_input", e.to_string()))?;
            map.insert(id.to_owned(), val);
        }
        None => {
            map.remove(id);
        }
    }
    fsutil::write_json(&path, &doc)
}

/// 读取项目级覆盖（兼容 `spaces/<project_id>/local/groups/experts.json`）并做三层合并。
pub fn resolve_expert_runtime(
    berth_home: &Path,
    app_data_dir: &Path,
    expert_id: &str,
    project_override: Option<&Value>,
) -> ResolvedExpertRuntime {
    let global = read_global_runtime(berth_home, expert_id);
    let local = read_local_override(app_data_dir, expert_id);
    let project = project_override.and_then(|v| {
        serde_json::from_value::<ExpertRuntimeConfig>(v.clone())
            .ok()
            .filter(|c| !c.is_empty())
    });
    merge_expert_runtime(global, local, project)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_runtime_patch_preserves_unknown_fields_and_merges_three_layers() {
        let home = tempfile::tempdir().unwrap();
        let data_dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join("experts")).unwrap();

        let expert_path = home.path().join("experts/dev.json");
        fs::write(
            &expert_path,
            serde_json::to_string_pretty(&json!({
                "name": "开发专家",
                "prompt": "你是资深工程师",
                "customFutureField": { "keep": true }
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. 写入全局默认 runtime
        let global_rt = ExpertRuntimeConfig {
            agent: Some("claude".into()),
            model: Some("sonnet".into()),
            default_target: Some(WorkspaceTarget::GlobalDefault),
            ..Default::default()
        };
        write_global_runtime(home.path(), "dev", Some(&global_rt)).unwrap();

        // 原有 prompt 和未知字段必须完整保留
        let saved: Value = serde_json::from_str(&fs::read_to_string(&expert_path).unwrap()).unwrap();
        assert_eq!(saved["prompt"], "你是资深工程师");
        assert_eq!(saved["customFutureField"]["keep"], true);
        assert_eq!(saved["runtime"]["agent"], "claude");

        // 2. 写入本机覆盖（仅改 agent，model 继承全局）
        let local_rt = ExpertRuntimeConfig {
            agent: Some("codex".into()),
            ..Default::default()
        };
        write_local_override(data_dir.path(), "dev", Some(&local_rt)).unwrap();

        let resolved_local = resolve_expert_runtime(home.path(), data_dir.path(), "dev", None);
        assert_eq!(resolved_local.source.as_deref(), Some("local"));
        assert_eq!(
            resolved_local.effective.as_ref().unwrap().agent.as_deref(),
            Some("codex")
        );
        assert_eq!(
            resolved_local.effective.as_ref().unwrap().model.as_deref(),
            Some("sonnet")
        );

        // 3. 项目级覆盖优先级最高
        let project_val = json!({ "model": "opus" });
        let resolved_proj =
            resolve_expert_runtime(home.path(), data_dir.path(), "dev", Some(&project_val));
        assert_eq!(resolved_proj.source.as_deref(), Some("project"));
        assert_eq!(
            resolved_proj.effective.as_ref().unwrap().agent.as_deref(),
            Some("codex")
        );
        assert_eq!(
            resolved_proj.effective.as_ref().unwrap().model.as_deref(),
            Some("opus")
        );

        // 4. 清除本机覆盖后回到全局默认
        write_local_override(data_dir.path(), "dev", None).unwrap();
        let resolved_global = resolve_expert_runtime(home.path(), data_dir.path(), "dev", None);
        assert_eq!(resolved_global.source.as_deref(), Some("global"));
        assert_eq!(
            resolved_global.effective.as_ref().unwrap().agent.as_deref(),
            Some("claude")
        );
        assert!(resolved_global.local_override.is_none());
    }
}
