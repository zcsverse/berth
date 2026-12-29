//! 全局专家运行配置、本机覆盖与合并（本机覆盖 > 全局默认）。
//!
//! - 全局默认（跨设备同步）：`berth_home_dir()/experts/<id>.json` 中的可选 `runtime` 字段；
//!   写回时仅 patch `runtime` 键，完整保留 `name`/`prompt`/`skills` 等所有原有字段与未知字段。
//! - 本机设备覆盖（不同步）：`core.data_dir/experts.local.json`；其中键 `*` 是这台设备的默认 Agent，
//!   给没有自己配 Agent 的专家用。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::fsutil;
use super::workspace_target::WorkspaceTarget;
use super::{TaskError, TaskResult};

/// 本机专家覆盖文件名（位于 `core.data_dir` 下，不同步）。
const EXPERTS_LOCAL_FILE: &str = "experts.local.json";
/// 本机覆盖文件里「这台设备的默认 Agent」的键；不是合法专家 id，不会撞上专家。
pub const DEFAULT_EXPERT_KEY: &str = "*";
/// 用户没设过默认 Agent 时的初值；只是一个可改的默认值，不按它走特殊分支。
const INITIAL_DEFAULT_AGENT: &str = "pi";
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
    Ok(dir.canonicalize()?)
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

/// 专家运行配置。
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

    /// 用更高优先级的配置覆盖当前配置：Agent、启动项、服务商、模型是一套，设了 Agent 就整套换掉
    /// （不把另一个 Agent 的模型套过来），目录单独算。
    pub fn overlay(&mut self, higher: &Self) {
        if higher.agent.is_some() {
            self.agent = higher.agent.clone();
            self.inputs = Map::new();
            self.provider = None;
            self.model = None;
        }
        self.inputs.extend(higher.inputs.clone());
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

/// 合并结果（附带来源标记与各层原始快照，方便前端展示与重置）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedExpertRuntime {
    /// 最终生效配置。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective: Option<ExpertRuntimeConfig>,
    /// 最高生效来源：`"local"` | `"global"`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_config: Option<ExpertRuntimeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_override: Option<ExpertRuntimeConfig>,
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

/// 专家文件里的 `avatar`（界面图标，宿主不解释）。
pub fn expert_avatar(berth_home: &Path, expert_id: &str) -> Option<Value> {
    let path = expert_file_path(berth_home, expert_id).ok()?;
    fsutil::read_json(&path).ok()??.get("avatar").cloned()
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

/// 专家的运行配置：本机覆盖叠在全局默认上。
pub fn resolve_expert_runtime(
    berth_home: &Path,
    app_data_dir: &Path,
    expert_id: &str,
) -> ResolvedExpertRuntime {
    let global_config = read_global_runtime(berth_home, expert_id);
    let local_override = read_local_override(app_data_dir, expert_id);
    let effective = match (&global_config, &local_override) {
        (Some(global), Some(local)) => {
            let mut merged = global.clone();
            merged.overlay(local);
            Some(merged)
        }
        (global, local) => local.clone().or_else(|| global.clone()),
    };
    let source = if local_override.is_some() {
        Some("local")
    } else {
        global_config.is_some().then_some("global")
    };
    ResolvedExpertRuntime {
        effective,
        source: source.map(str::to_owned),
        global_config,
        local_override,
    }
}

/// 这台设备的默认 Agent 配置；没设过为初值。
pub fn default_expert_runtime(app_data_dir: &Path) -> ExpertRuntimeConfig {
    read_local_override(app_data_dir, DEFAULT_EXPERT_KEY)
        .filter(|config| config.agent.is_some())
        .unwrap_or_else(|| ExpertRuntimeConfig {
            agent: Some(INITIAL_DEFAULT_AGENT.to_owned()),
            ..Default::default()
        })
}

/// 专家对话实际用的配置：自己配了 Agent 的照旧；没配的整套（Agent、启动项、服务商、模型）用设备默认，
/// 只保留它自己的默认目录。模型跟着 Agent 走，不把孤立的模型名套到默认 Agent 上。
pub fn effective_expert_runtime(
    berth_home: &Path,
    app_data_dir: &Path,
    expert_id: &str,
) -> ExpertRuntimeConfig {
    let own = resolve_expert_runtime(berth_home, app_data_dir, expert_id)
        .effective
        .unwrap_or_default();
    if own.agent.as_deref().is_some_and(|agent| !agent.is_empty()) {
        return own;
    }
    ExpertRuntimeConfig {
        default_target: own.default_target,
        ..default_expert_runtime(app_data_dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_runtime_patch_preserves_unknown_fields_and_merges_with_the_local_override() {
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

        // 2. 写入本机覆盖（换了 Agent：模型不跟过来，目录照旧）
        let local_rt = ExpertRuntimeConfig {
            agent: Some("codex".into()),
            ..Default::default()
        };
        write_local_override(data_dir.path(), "dev", Some(&local_rt)).unwrap();

        let resolved_local = resolve_expert_runtime(home.path(), data_dir.path(), "dev");
        assert_eq!(resolved_local.source.as_deref(), Some("local"));
        assert_eq!(
            resolved_local.effective.as_ref().unwrap().agent.as_deref(),
            Some("codex")
        );
        assert_eq!(resolved_local.effective.as_ref().unwrap().model, None);
        assert_eq!(
            resolved_local.effective.as_ref().unwrap().default_target,
            Some(WorkspaceTarget::GlobalDefault)
        );

        // 3. 清除本机覆盖后回到全局默认
        write_local_override(data_dir.path(), "dev", None).unwrap();
        let resolved_global = resolve_expert_runtime(home.path(), data_dir.path(), "dev");
        assert_eq!(resolved_global.source.as_deref(), Some("global"));
        assert_eq!(
            resolved_global.effective.as_ref().unwrap().agent.as_deref(),
            Some("claude")
        );
        assert!(resolved_global.local_override.is_none());
    }

    #[test]
    fn experts_without_an_agent_use_the_device_default() {
        let home = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join("experts")).unwrap();
        let expert = |id: &str, runtime: Value| {
            fs::write(home.path().join(format!("experts/{id}.json")), json!({"name": id, "runtime": runtime}).to_string()).unwrap();
        };
        expert("plain", json!(null));
        expert("own", json!({"agent": "codex", "model": "m"}));
        expert("dir", json!({"model": "orphan", "defaultTarget": {"kind": "localPath", "path": "/x"}}));
        let effective = |id: &str| effective_expert_runtime(home.path(), data.path(), id);

        // 没设过：初值。
        assert_eq!(effective("plain").agent.as_deref(), Some("pi"));

        let chosen = ExpertRuntimeConfig {
            agent: Some("claude".into()),
            provider: Some(3),
            model: Some("sonnet".into()),
            default_target: Some(WorkspaceTarget::GlobalDefault),
            ..Default::default()
        };
        write_local_override(data.path(), DEFAULT_EXPERT_KEY, Some(&chosen)).unwrap();
        let plain = effective("plain");
        assert_eq!((plain.agent.as_deref(), plain.provider, plain.model.as_deref()), (Some("claude"), Some(3), Some("sonnet")));
        // 默认的目录不算专家自己的目录。
        assert_eq!(plain.default_target, None);
        // 自己配了 Agent 的不受影响；只配了目录的保留目录，模型跟默认 Agent 走。
        assert_eq!(effective("own").agent.as_deref(), Some("codex"));
        assert_eq!(effective("own").model.as_deref(), Some("m"));
        let dir = effective("dir");
        assert_eq!((dir.agent.as_deref(), dir.model.as_deref()), (Some("claude"), Some("sonnet")));
        assert_eq!(dir.default_target, Some(WorkspaceTarget::LocalPath { path: "/x".into() }));
        // 定时待办用的合并结果不带设备默认。
        assert!(resolve_expert_runtime(home.path(), data.path(), "plain").effective.is_none());
    }
}
