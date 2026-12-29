//! 插件生命周期（10-03 plugin-lifecycle S2）：`$BERTH_HOME/plugins.json`
//! 启用状态，与 git 来源的安装 / 更新 / 移除。
//!
//! 状态文件只记 Berth 无法从包本身推出的事实：`enabled`、`source`、`rev`。
//! 缺条目即启用（手工拷进 `tools/` 的包零迁移）；未知字段原样保留。
//! 安装先在 `$BERTH_HOME/.plugin-staging/` 完成克隆与校验，再 rename 进
//! `tools/<id>/`，任一步失败都不动 `tools/` 与状态文件。

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::error::ToolCoreError;
use crate::package::missing_package_resources;
use crate::paths::{
    berth_home_dir, default_tools_root, is_valid_manifest_id, plugin_state_dir,
    resolve_tools_directory, tools_root,
};
use crate::repository::{tool_asset_file_path, MAX_TOOL_JSON_BYTES};

const STATE_FILE: &str = "plugins.json";
const STATE_LOCK_FILE: &str = "plugins.json.lock";
const STAGING_DIR: &str = ".plugin-staging";
const STORAGE_FILE: &str = "storage.json";

/// 官方插件仓库：根下每个子目录一个插件（由 `scripts/publish-plugins` 从 `plugins/` 同步）。
pub const OFFICIAL_REPO: &str = "https://github.com/zcsverse/berth-plugins";
/// GitHub 账号改名前的官方仓库地址：旧版装的插件 `source` 记的是它，读取时换成 [`OFFICIAL_REPO`]。
const LEGACY_OFFICIAL_REPO: &str = "https://github.com/zqverse0/berth-plugins";

/// 读 `plugins.json` 里记录的安装来源，旧官方地址换成现地址（更新后由 `record_source` 写回新地址）。
fn stored_source(entry: Option<&Value>) -> Option<String> {
    let source = entry?.get("source")?.as_str()?;
    Some(match source.strip_prefix(LEGACY_OFFICIAL_REPO) {
        Some(rest) => format!("{OFFICIAL_REPO}{rest}"),
        None => source.to_owned(),
    })
}
/// 内置官方仓库的固定 id。
pub const OFFICIAL_REPO_ID: &str = "official";

/// 禁止被设为自定义插件目录的 `$BERTH_HOME` 保留子目录（例如 `plugins` 是专家的 Agent 原生插件目录）。
const RESERVED_HOME_SUBDIRS: &[&str] = &[
    "agents",
    "backgrounds",
    "backups",
    "bin",
    "commands",
    "credentials",
    "decisions",
    "devices",
    "experts",
    "guides",
    "hooks",
    "knowledge",
    "logs",
    "mcp",
    "memory",
    "pets",
    "plugins",
    "prompts",
    "remote",
    "run",
    "runtime",
    "skills",
    "state",
    "uploads",
];

/// 插件仓库配置项（内置官方仓库 + 用户自定义仓库）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRepository {
    pub id: String,
    pub name: String,
    pub url: String,
    pub enabled: bool,
    pub builtin: bool,
}

/// 单个插件在 `plugins.json` 中记录的生命周期元数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRecord {
    pub enabled: bool,
    pub source: Option<String>,
    pub rev: Option<String>,
}

/// 切换插件安装目录的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetDirectoryOutcome {
    pub directory: PathBuf,
    pub is_custom: bool,
    pub migrated: Vec<String>,
    pub skipped: Vec<String>,
}

fn state_path() -> PathBuf {
    berth_home_dir().join(STATE_FILE)
}

/// 跨进程串行化 `plugins.json` 的读改写：宿主后台同步与 CLI、设置页会同时改它。
/// 持有返回值期间有效；不可重入。
fn lock_state() -> Result<std::fs::File, ToolCoreError> {
    std::fs::create_dir_all(berth_home_dir())?;
    let file = std::fs::File::create(berth_home_dir().join(STATE_LOCK_FILE))?;
    file.lock()?;
    Ok(file)
}

pub(crate) fn read_state() -> Result<Value, ToolCoreError> {
    match std::fs::read(state_path()) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
            ToolCoreError::invalid_input(format!("{STATE_FILE} is not valid JSON: {error}"))
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(json!({ "version": 1, "plugins": {} }))
        }
        Err(error) => Err(error.into()),
    }
}

fn write_state(state: &Value) -> Result<(), ToolCoreError> {
    let path = state_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(state)
        .map_err(|error| ToolCoreError::Io(error.to_string()))?;
    std::fs::write(&temp, text + "\n")?;
    std::fs::rename(&temp, &path)?;
    Ok(())
}

/// 读改写一个插件条目；`edit` 返回 false 表示删除该条目。
pub(crate) fn update_entry(
    id: &str,
    edit: impl FnOnce(&mut Map<String, Value>) -> bool,
) -> Result<(), ToolCoreError> {
    let _lock = lock_state()?;
    let mut state = read_state()?;
    let root = state.as_object_mut().ok_or_else(|| {
        ToolCoreError::invalid_input(format!("{STATE_FILE} must be a JSON object"))
    })?;
    let plugins = root
        .entry("plugins")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| {
            ToolCoreError::invalid_input(format!("{STATE_FILE} `plugins` must be an object"))
        })?;
    let mut entry = plugins
        .get(id)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if edit(&mut entry) {
        plugins.insert(id.to_string(), Value::Object(entry));
    } else {
        plugins.remove(id);
    }
    write_state(&state)
}

/// 用户在 `plugins.json` 中显式配置的插件目录；未配置或损坏时返回 None。
pub fn configured_tools_directory() -> Option<String> {
    let Ok(state) = read_state() else {
        return None;
    };
    state
        .get("directory")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// 切换已安装插件目录；`directory` 为 None 或空串表示恢复默认 `$BERTH_HOME/tools`。
/// `migrate` 为真时会把旧目录下已安装的插件包安全复制到新目录（同名跳过，不覆盖）。
pub fn set_tools_directory(
    directory: Option<&str>,
    migrate: bool,
) -> Result<SetDirectoryOutcome, ToolCoreError> {
    let old_root = tools_root();
    let default_root = default_tools_root();
    let trimmed = directory.map(str::trim).filter(|value| !value.is_empty());

    let (new_root, persisted_value) = match trimmed {
        None => (default_root.clone(), None),
        Some(raw) => {
            let resolved = resolve_tools_directory(raw);
            let home = berth_home_dir();
            for reserved in RESERVED_HOME_SUBDIRS {
                if resolved == home.join(reserved) {
                    return Err(ToolCoreError::invalid_input(format!(
                        "directory cannot use Berth reserved folder '{reserved}' (note: ~/.berth/plugins is reserved for expert agent-native plugins)"
                    )));
                }
            }
            if resolved == home {
                return Err(ToolCoreError::invalid_input(
                    "directory cannot be BERTH_HOME itself; choose a dedicated subfolder",
                ));
            }
            if resolved == default_root {
                (default_root.clone(), None)
            } else {
                (resolved.clone(), Some(resolved.to_string_lossy().into_owned()))
            }
        }
    };

    std::fs::create_dir_all(&new_root)?;

    let mut migrated = Vec::new();
    let mut skipped = Vec::new();
    let same_dir = same_path(&old_root, &new_root);

    if migrate && !same_dir && old_root.is_dir() {
        let old_canon = std::fs::canonicalize(&old_root).unwrap_or_else(|_| old_root.clone());
        let new_canon = std::fs::canonicalize(&new_root).unwrap_or_else(|_| new_root.clone());
        if new_canon.starts_with(&old_canon) || old_canon.starts_with(&new_canon) {
            return Err(ToolCoreError::invalid_input(
                "cannot migrate plugins between overlapping directories",
            ));
        }
        // 开发实例可能将 tools 软链到仓库 plugins/：软链根只拷贝不删源，避免误删源码。
        let old_is_symlink = std::fs::symlink_metadata(&old_root)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false);

        let mut entries: Vec<_> = std::fs::read_dir(&old_root)?.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !is_valid_manifest_id(&name) || !entry.path().join("tool.json").is_file() {
                continue;
            }
            let target = new_root.join(&name);
            if target.exists() {
                skipped.push(name);
                continue;
            }
            let temp = new_root.join(format!(".migrate-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&temp);
            if let Err(error) = copy_dir_recursive(&entry.path(), &temp)
                .and_then(|()| std::fs::rename(&temp, &target))
            {
                let _ = std::fs::remove_dir_all(&temp);
                return Err(error.into());
            }
            if !old_is_symlink {
                let _ = std::fs::remove_dir_all(entry.path());
            }
            migrated.push(name);
        }
    }

    let _lock = lock_state()?;
    let mut state = read_state()?;
    let root = state.as_object_mut().ok_or_else(|| {
        ToolCoreError::invalid_input(format!("{STATE_FILE} must be a JSON object"))
    })?;
    match &persisted_value {
        Some(path) => {
            root.insert("directory".into(), Value::String(path.clone()));
        }
        None => {
            root.remove("directory");
        }
    }
    write_state(&state)?;

    Ok(SetDirectoryOutcome {
        directory: new_root,
        is_custom: persisted_value.is_some(),
        migrated,
        skipped,
    })
}

fn same_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if file_type.is_file() {
            std::fs::copy(&from, &to)?;
            #[cfg(unix)]
            {
                let perms = std::fs::metadata(&from)?.permissions();
                let _ = std::fs::set_permissions(&to, perms);
            }
        }
    }
    Ok(())
}

/// 移动目录：优先同盘 rename，遇到跨设备错误回退到复制后删除。
pub(crate) fn move_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            // 仅在跨文件系统等非目标已存在错误时回退复制
            if to.exists() {
                return Err(rename_err);
            }
            if let Err(copy_err) = copy_dir_recursive(from, to) {
                let _ = std::fs::remove_dir_all(to);
                return Err(copy_err);
            }
            let _ = std::fs::remove_dir_all(from);
            Ok(())
        }
    }
}

/// 单个插件的记录元数据（启用状态、安装来源与 commit rev）。
pub fn plugin_record(id: &str) -> PluginRecord {
    let Ok(state) = read_state() else {
        return PluginRecord {
            enabled: true,
            source: None,
            rev: None,
        };
    };
    let entry = state.pointer(&format!("/plugins/{id}"));
    PluginRecord {
        enabled: entry
            .and_then(|v| v.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(true),
        source: stored_source(entry),
        rev: entry
            .and_then(|v| v.get("rev"))
            .and_then(Value::as_str)
            .map(str::to_owned),
    }
}

/// 列出全部插件仓库：内置官方仓库排第一，随后是用户自定义仓库。
pub fn list_repositories() -> Vec<PluginRepository> {
    let state = read_state().unwrap_or_else(|_| json!({}));
    let official_enabled = state
        .get("officialEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mut repos = vec![PluginRepository {
        id: OFFICIAL_REPO_ID.to_owned(),
        name: "Berth Official".to_owned(),
        url: OFFICIAL_REPO.to_owned(),
        enabled: official_enabled,
        builtin: true,
    }];
    if let Some(items) = state.get("repositories").and_then(Value::as_array) {
        for item in items {
            let Some(id) = item.get("id").and_then(Value::as_str).filter(|s| !s.is_empty() && *s != OFFICIAL_REPO_ID) else {
                continue;
            };
            let Some(url) = item.get("url").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| infer_repo_name(url));
            let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            repos.push(PluginRepository {
                id: id.to_owned(),
                name,
                url: url.to_owned(),
                enabled,
                builtin: false,
            });
        }
    }
    repos
}

fn validate_repository_url(raw: &str) -> Result<String, ToolCoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ToolCoreError::invalid_input("repository URL cannot be empty"));
    }
    let (repo_part, subdir) = split_source(trimmed);
    let repo_trimmed = repo_part.trim().trim_end_matches('/');
    if repo_trimmed.is_empty() {
        return Err(ToolCoreError::invalid_input("repository URL cannot be empty"));
    }
    if let Some(sub) = subdir {
        let relative = Path::new(sub);
        if !relative
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
        {
            return Err(ToolCoreError::invalid_input(format!(
                "repository subdirectory '{sub}' must be a plain relative path"
            )));
        }
    }
    let is_remote = repo_trimmed.starts_with("https://")
        || repo_trimmed.starts_with("http://")
        || repo_trimmed.starts_with("ssh://")
        || repo_trimmed.starts_with("git@")
        || repo_trimmed.starts_with("file://");
    let normalized_repo = if is_remote {
        repo_trimmed.to_owned()
    } else {
        let expanded = crate::paths::expand_tilde(repo_trimmed);
        if !expanded.is_dir() {
            return Err(ToolCoreError::invalid_input(
                "repository must be an http(s)/ssh/git URL or an existing local git directory",
            ));
        }
        std::fs::canonicalize(&expanded)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| expanded.to_string_lossy().into_owned())
    };
    Ok(match subdir {
        Some(sub) => format!("{normalized_repo}#{sub}"),
        None => normalized_repo,
    })
}

fn canonical_repo_key(url: &str) -> String {
    let (repo, subdir) = split_source(url.trim());
    let base = repo
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .to_lowercase();
    match subdir {
        Some(sub) => format!("{base}#{}", sub.trim_matches('/')),
        None => base,
    }
}

fn infer_repo_name(url: &str) -> String {
    let (repo, subdir) = split_source(url.trim());
    let last = repo
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .rsplit(['/', ':'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("custom-repo");
    match subdir {
        Some(sub) => format!("{last}/{sub}"),
        None => last.to_owned(),
    }
}

fn slugify_repo_id(name: &str, existing: &[String]) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in name.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let base = slug.trim_matches('-');
    let base = if base.is_empty() || base == OFFICIAL_REPO_ID || !is_valid_manifest_id(base) {
        "repo"
    } else {
        base
    };
    if !existing.iter().any(|id| id == base) {
        return base.to_owned();
    }
    for index in 2..10000 {
        let candidate = format!("{base}-{index}");
        if !existing.iter().any(|id| id == &candidate) {
            return candidate;
        }
    }
    format!("repo-{}", uuid::Uuid::new_v4().simple())
}

/// 添加一个自定义插件仓库（支持远程 Git URL、带 `#subdir` 的子目录或本地 Git 仓库路径）。
pub fn add_repository(name: &str, url: &str) -> Result<PluginRepository, ToolCoreError> {
    let normalized_url = validate_repository_url(url)?;
    let key = canonical_repo_key(&normalized_url);
    let existing = list_repositories();
    if existing.iter().any(|repo| canonical_repo_key(&repo.url) == key) {
        return Err(ToolCoreError::invalid_input(
            "this repository URL is already configured",
        ));
    }
    let display_name = {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            infer_repo_name(&normalized_url)
        } else {
            trimmed.to_owned()
        }
    };
    let existing_ids: Vec<String> = existing.iter().map(|r| r.id.clone()).collect();
    let id = slugify_repo_id(&display_name, &existing_ids);

    let _lock = lock_state()?;
    let mut state = read_state()?;
    let root = state.as_object_mut().ok_or_else(|| {
        ToolCoreError::invalid_input(format!("{STATE_FILE} must be a JSON object"))
    })?;
    let repos = root
        .entry("repositories")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| {
            ToolCoreError::invalid_input(format!("{STATE_FILE} `repositories` must be an array"))
        })?;
    repos.push(json!({
        "id": id,
        "name": display_name,
        "url": normalized_url,
        "enabled": true,
    }));
    write_state(&state)?;

    Ok(PluginRepository {
        id,
        name: display_name,
        url: normalized_url,
        enabled: true,
        builtin: false,
    })
}

/// 更新插件仓库配置：内置官方仓库仅允许切换 `enabled`；自定义仓库可修改名称、URL 与启用状态。
pub fn update_repository(
    id: &str,
    name: Option<&str>,
    url: Option<&str>,
    enabled: Option<bool>,
) -> Result<PluginRepository, ToolCoreError> {
    let _lock = lock_state()?;
    let mut state = read_state()?;
    let root = state.as_object_mut().ok_or_else(|| {
        ToolCoreError::invalid_input(format!("{STATE_FILE} must be a JSON object"))
    })?;
    if id == OFFICIAL_REPO_ID {
        if url.is_some() {
            return Err(ToolCoreError::invalid_input(
                "cannot change URL of the built-in official repository",
            ));
        }
        let official_enabled = if let Some(flag) = enabled {
            root.insert("officialEnabled".into(), Value::Bool(flag));
            write_state(&state)?;
            flag
        } else {
            root.get("officialEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true)
        };
        return Ok(PluginRepository {
            id: OFFICIAL_REPO_ID.to_owned(),
            name: "Berth Official".to_owned(),
            url: OFFICIAL_REPO.to_owned(),
            enabled: official_enabled,
            builtin: true,
        });
    }

    let validated_url = match url {
        Some(raw) => {
            let normalized = validate_repository_url(raw)?;
            let key = canonical_repo_key(&normalized);
            let existing = list_repositories();
            if existing
                .iter()
                .any(|repo| repo.id != id && canonical_repo_key(&repo.url) == key)
            {
                return Err(ToolCoreError::invalid_input(
                    "another repository already uses this URL",
                ));
            }
            Some(normalized)
        }
        None => None,
    };

    let repos = root
        .get_mut("repositories")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| ToolCoreError::invalid_input(format!("repository '{id}' not found")))?;
    let entry = repos
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| ToolCoreError::invalid_input(format!("repository '{id}' not found")))?;

    if let Some(new_url) = validated_url {
        entry.insert("url".into(), Value::String(new_url));
    }
    if let Some(new_name) = name {
        let trimmed = new_name.trim();
        let resolved_name = if trimmed.is_empty() {
            infer_repo_name(entry.get("url").and_then(Value::as_str).unwrap_or_default())
        } else {
            trimmed.to_owned()
        };
        entry.insert("name".into(), Value::String(resolved_name));
    }
    if let Some(flag) = enabled {
        entry.insert("enabled".into(), Value::Bool(flag));
    }

    let updated = PluginRepository {
        id: id.to_owned(),
        name: entry
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_owned(),
        url: entry
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        enabled: entry.get("enabled").and_then(Value::as_bool).unwrap_or(true),
        builtin: false,
    };
    write_state(&state)?;
    Ok(updated)
}

/// 删除自定义插件仓库（内置官方仓库不可删除）。
pub fn remove_repository(id: &str) -> Result<(), ToolCoreError> {
    if id == OFFICIAL_REPO_ID {
        return Err(ToolCoreError::invalid_input(
            "cannot remove the built-in official repository; disable it instead",
        ));
    }
    let _lock = lock_state()?;
    let mut state = read_state()?;
    let root = state.as_object_mut().ok_or_else(|| {
        ToolCoreError::invalid_input(format!("{STATE_FILE} must be a JSON object"))
    })?;
    let repos = root
        .get_mut("repositories")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| ToolCoreError::invalid_input(format!("repository '{id}' not found")))?;
    let before = repos.len();
    repos.retain(|item| item.get("id").and_then(Value::as_str) != Some(id));
    if repos.len() == before {
        return Err(ToolCoreError::invalid_input(format!(
            "repository '{id}' not found"
        )));
    }
    write_state(&state)
}

/// 读取插件 `$BERTH_HOME/state/<id>/storage.json` 键值对象；文件不存在时返回空 Map。
pub fn read_plugin_storage(id: &str) -> Result<Map<String, Value>, ToolCoreError> {
    let path = plugin_state_dir(id)?.join(STORAGE_FILE);
    match std::fs::read(&path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
                ToolCoreError::invalid_input(format!("storage.json is not valid JSON: {error}"))
            })?;
            value.as_object().cloned().ok_or_else(|| {
                ToolCoreError::invalid_input("storage.json must be a JSON object")
            })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(error.into()),
    }
}

/// 原子写入插件 `$BERTH_HOME/state/<id>/storage.json`（Unix 0600 权限）。
pub fn write_plugin_storage(id: &str, data: &Map<String, Value>) -> Result<(), ToolCoreError> {
    let dir = plugin_state_dir(id)?;
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(STORAGE_FILE);
    let temp = dir.join(format!("{STORAGE_FILE}.tmp"));
    let text = serde_json::to_string_pretty(&Value::Object(data.clone()))
        .map_err(|error| ToolCoreError::Io(error.to_string()))?;
    std::fs::write(&temp, text + "\n")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temp, &path)?;
    Ok(())
}

/// 列出插件数据目录 `$BERTH_HOME/state/<id>/` 中的顶层文件名。
pub fn list_plugin_state_files(id: &str) -> Result<Vec<String>, ToolCoreError> {
    let dir = plugin_state_dir(id)?;
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut files: Vec<String> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_owned();
            (!name.starts_with('.')).then_some(name)
        })
        .collect();
    files.sort();
    Ok(files)
}

/// 被停用的插件 id。状态文件损坏时按「全部启用」处理：枚举路径（会话、
/// 用量、启动栏）不能因一个坏文件整体失效；写操作会报出损坏。
pub fn disabled_ids() -> Vec<String> {
    let Ok(state) = read_state() else {
        return Vec::new();
    };
    state
        .get("plugins")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(_, entry)| entry.get("enabled").and_then(Value::as_bool) == Some(false))
        .map(|(id, _)| id.clone())
        .collect()
}

pub fn is_enabled(id: &str) -> bool {
    !disabled_ids().iter().any(|disabled| disabled == id)
}

/// 插件声明的 `engines.berth` 本 Berth 不满足的原因（tool.json 缺失或损坏时不在这里报）。
pub fn incompatibility(id: &str) -> Option<String> {
    let asset = crate::repository::load_tool_asset(id).ok().flatten()?;
    crate::manifest::incompatibility(asset.raw())
}

/// 启动 / 执行入口的闸口：停用或与本 Berth 不兼容的插件给出可操作的错误。
pub fn ensure_enabled(id: &str) -> Result<(), ToolCoreError> {
    if !is_enabled(id) {
        return Err(ToolCoreError::invalid_input(format!(
            "plugin '{id}' is disabled; run `berth tools enable {id}` or enable it in Settings → Tools"
        )));
    }
    match incompatibility(id) {
        None => Ok(()),
        Some(reason) => Err(ToolCoreError::invalid_input(format!(
            "plugin '{id}' is not loaded: {reason}"
        ))),
    }
}

/// 已安装插件的目录；没有就报错。
pub fn require_installed(id: &str) -> Result<PathBuf, ToolCoreError> {
    let manifest = tool_asset_file_path(id)?;
    if !manifest.is_file() {
        return Err(ToolCoreError::invalid_input(format!(
            "no plugin '{id}' installed at {}",
            manifest.display()
        )));
    }
    Ok(manifest.parent().map(Path::to_path_buf).unwrap_or_default())
}

/// 组网共用的插件只在 Hub 上改；本机这份是缓存，单独改了下次同步也会被换掉。
fn ensure_not_shared(id: &str) -> Result<(), ToolCoreError> {
    if crate::shared::is_shared(id) {
        return Err(ToolCoreError::invalid_input(format!(
            "plugin '{id}' is shared through the Hub; change it there from a managing device"
        )));
    }
    Ok(())
}

pub fn set_enabled(id: &str, enabled: bool) -> Result<(), ToolCoreError> {
    require_installed(id)?;
    ensure_not_shared(id)?;
    update_entry(id, |entry| {
        entry.insert("enabled".into(), Value::Bool(enabled));
        true
    })
}

/// 一次成功的安装 / 更新。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Installed {
    pub id: String,
    pub source: String,
    pub rev: String,
}

/// 已存在的本地路径记成绝对路径，`update` 在任意 cwd 下都能重取。
/// 来源 = `<git 仓库>[#<子目录>]`：子目录用于一个仓库放多个插件（如 berth 仓库的 `plugins/claude`）。
fn split_source(source: &str) -> (&str, Option<&str>) {
    match source.rsplit_once('#') {
        Some((repo, subdir)) if !subdir.is_empty() => (repo, Some(subdir)),
        _ => (source, None),
    }
}

fn normalize_source(source: &str) -> String {
    let (repo, subdir) = split_source(source);
    let repo = std::fs::canonicalize(repo)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| repo.to_string());
    match subdir {
        Some(subdir) => format!("{repo}#{subdir}"),
        None => repo,
    }
}

fn git(args: &[&str]) -> Result<String, ToolCoreError> {
    let output = Command::new("git")
        .args(args)
        // 不弹凭证提示：私有仓库失败即报错，不挂住 CLI / GUI。
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|error| ToolCoreError::Io(format!("cannot run git: {error}")))?;
    if !output.status.success() {
        return Err(ToolCoreError::invalid_input(format!(
            "git {} failed: {}",
            args.first().copied().unwrap_or_default(),
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub(crate) fn read_staged_id(dir: &Path) -> Result<String, ToolCoreError> {
    let manifest = dir.join("tool.json");
    let metadata = std::fs::metadata(&manifest)
        .map_err(|_| ToolCoreError::invalid_input("source has no tool.json at its root"))?;
    if !metadata.is_file() || metadata.len() > MAX_TOOL_JSON_BYTES {
        return Err(ToolCoreError::invalid_input(
            "tool.json must be a regular file under 1 MiB",
        ));
    }
    let raw: Value = serde_json::from_slice(&std::fs::read(&manifest)?).map_err(|error| {
        ToolCoreError::invalid_input(format!("tool.json is not valid JSON: {error}"))
    })?;
    let id = raw
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| is_valid_manifest_id(id))
        .ok_or_else(|| {
            ToolCoreError::invalid_input("tool.json `id` must match [a-z0-9][a-z0-9._-]*")
        })?
        .to_string();
    if let Some(missing) = missing_package_resources(dir, &raw).first() {
        return Err(ToolCoreError::invalid_input(format!(
            "{}: {}",
            missing.location, missing.message
        )));
    }
    Ok(id)
}

/// staging 下一个不重名的新路径（尚未创建）。
pub(crate) fn staging_path(prefix: &str) -> Result<PathBuf, ToolCoreError> {
    let staging = berth_home_dir().join(STAGING_DIR);
    std::fs::create_dir_all(&staging)?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    Ok(staging.join(format!("{prefix}-{}-{nanos}", std::process::id())))
}

/// 克隆并校验到 staging；返回 (目录, id, rev)。失败时已清理目录。
fn stage(source: &str) -> Result<(PathBuf, String, String), ToolCoreError> {
    let dir = staging_path("clone")?;
    let checkout = dir.with_extension("checkout");
    let checkout_text = checkout.to_string_lossy().into_owned();
    let (repo, subdir) = split_source(source);
    let result = (|| {
        git(&["clone", "--depth", "1", "--quiet", "--", repo, &checkout_text])?;
        let rev = git(&["-C", &checkout_text, "rev-parse", "HEAD"])?;
        let package = match subdir {
            Some(subdir) => {
                let relative = Path::new(subdir);
                if !relative
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_)))
                {
                    return Err(ToolCoreError::invalid_input(format!(
                        "subdirectory '{subdir}' must be a plain relative path"
                    )));
                }
                checkout.join(relative)
            }
            None => checkout.clone(),
        };
        if !package.is_dir() {
            return Err(ToolCoreError::invalid_input(format!(
                "'{}' is not a directory in {repo}",
                subdir.unwrap_or(".")
            )));
        }
        std::fs::rename(&package, &dir)?;
        let _ = std::fs::remove_dir_all(dir.join(".git"));
        let id = read_staged_id(&dir)?;
        Ok((id, rev))
    })();
    let _ = std::fs::remove_dir_all(&checkout);
    match result {
        Ok((id, rev)) => Ok((dir, id, rev)),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&dir);
            Err(error)
        }
    }
}

fn record_source(installed: &Installed) -> Result<(), ToolCoreError> {
    update_entry(&installed.id, |entry| {
        entry.insert("source".into(), Value::String(installed.source.clone()));
        entry.insert("rev".into(), Value::String(installed.rev.clone()));
        true
    })
}

/// 仓库里可安装的插件：同时支持多插件仓库（一级子目录含 tool.json）、单插件仓库（根目录含
/// tool.json）与带 `#<子目录>` 的仓库链接；回调接收 `(名称, 包目录, 可安装的 source, 归一后的 tool.json)`。
pub fn catalog_entries<T>(
    repo: &str,
    mut inspect: impl FnMut(&str, &Path, &str, Value) -> T,
) -> Result<Vec<T>, ToolCoreError> {
    let normalized = normalize_source(repo);
    let (git_repo, subdir) = split_source(&normalized);
    let checkout = staging_path("catalog")?;
    let checkout_text = checkout.to_string_lossy().into_owned();
    let result = (|| {
        // 只取清单和图标：插件页面动辄几十 MB，看有哪些插件、什么版本用不着。
        git(&[
            "clone", "--depth", "1", "--filter=blob:none", "--no-checkout", "--quiet", "--", git_repo, &checkout_text,
        ])?;
        git(&["-C", &checkout_text, "config", "core.sparseCheckout", "true"])?;
        std::fs::create_dir_all(checkout.join(".git/info"))?;
        std::fs::write(checkout.join(".git/info/sparse-checkout"), "tool.json\nicon.svg\nicon.png\n")?;
        git(&["-C", &checkout_text, "checkout", "--quiet", "HEAD"])?;
        let base = match subdir {
            Some(sub) => {
                let relative = Path::new(sub);
                if !relative
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_)))
                {
                    return Err(ToolCoreError::invalid_input(format!(
                        "subdirectory '{sub}' must be a plain relative path"
                    )));
                }
                checkout.join(relative)
            }
            None => checkout.clone(),
        };
        if !base.is_dir() {
            return Err(ToolCoreError::invalid_input(format!(
                "'{}' is not a directory in {git_repo}",
                subdir.unwrap_or(".")
            )));
        }
        // 单插件仓库：根目录（或指定子目录）本身就带 tool.json。
        if let Ok(bytes) = std::fs::read(base.join("tool.json")) {
            if let Ok(mut raw) = serde_json::from_slice::<Value>(&bytes) {
                crate::manifest::normalize(&mut raw);
                let name = raw
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| {
                        subdir
                            .and_then(|s| s.rsplit('/').next())
                            .map(str::to_owned)
                    })
                    .unwrap_or_else(|| infer_repo_name(&normalized));
                return Ok(vec![inspect(&name, &base, &normalized, raw)]);
            }
        }
        // 多插件仓库：扫描一级子目录中的 tool.json。
        let mut dirs: Vec<_> = std::fs::read_dir(&base)?.flatten().collect();
        dirs.sort_by_key(|entry| entry.file_name());
        let mut entries = Vec::new();
        for entry in dirs {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(bytes) = std::fs::read(entry.path().join("tool.json")) else {
                continue;
            };
            let Ok(mut raw) = serde_json::from_slice::<Value>(&bytes) else {
                continue;
            };
            crate::manifest::normalize(&mut raw);
            let source = match subdir {
                Some(sub) => format!("{git_repo}#{sub}/{name}"),
                None => format!("{git_repo}#{name}"),
            };
            entries.push(inspect(&name, &entry.path(), &source, raw));
        }
        Ok(entries)
    })();
    let _ = std::fs::remove_dir_all(&checkout);
    result
}

/// 仓库里可安装的插件（简化版，保留兼容签名）。
pub fn catalog<T>(
    repo: &str,
    mut inspect: impl FnMut(&str, &Path, Value) -> T,
) -> Result<Vec<T>, ToolCoreError> {
    catalog_entries(repo, |name, dir, _source, raw| inspect(name, dir, raw))
}

/// 从 git 仓库（URL 或本地仓库路径，可带 `#<子目录>`）安装一个新插件；
/// 只给插件 id（且不是本地路径）时从 [`OFFICIAL_REPO`] 安装。
pub fn install(source: &str) -> Result<Installed, ToolCoreError> {
    let source = if is_valid_manifest_id(source) && !Path::new(source).exists() {
        format!("{OFFICIAL_REPO}#{source}")
    } else {
        normalize_source(source)
    };
    let (dir, id, rev) = stage(&source)?;
    let target = tools_root().join(&id);
    let placed = if target.exists() {
        Err(ToolCoreError::invalid_input(format!(
            "plugin '{id}' is already installed; use `berth tools update {id}`"
        )))
    } else {
        std::fs::create_dir_all(tools_root())
            .and_then(|()| move_dir(&dir, &target))
            .map_err(ToolCoreError::from)
    };
    if let Err(error) = placed {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(error);
    }
    let installed = Installed { id, source, rev };
    record_source(&installed)?;
    Ok(installed)
}

/// 这个包是不是 git 仓库里的源码（进了 git，不只是放在仓库目录里）。
pub(crate) fn tracked_by_git(dir: &Path) -> bool {
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["ls-files", "--error-unmatch", "tool.json"])
        .output()
        .is_ok_and(|output| output.status.success())
}

/// 插件目录可以直接指向 git 仓库里的源码；那里的包由 git 管，更新 / 卸载会换掉或删掉没提交的改动。
fn ensure_not_source(id: &str, dir: &Path) -> Result<(), ToolCoreError> {
    if tracked_by_git(dir) {
        return Err(ToolCoreError::invalid_input(format!(
            "plugin '{id}' is loaded from its git source at {}; change it there, or disable it here",
            dir.display()
        )));
    }
    Ok(())
}

/// 取插件 `id` 的最新包到 staging；没有记录来源的按官方仓库 `#<id>`。返回 (目录, 来源, rev)。
fn stage_latest(id: &str, source: Option<String>) -> Result<(PathBuf, String, String), ToolCoreError> {
    let source = source.unwrap_or_else(|| format!("{OFFICIAL_REPO}#{id}"));
    let (dir, staged_id, rev) = stage(&source)?;
    if staged_id != id {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(ToolCoreError::invalid_input(format!(
            "source now declares id '{staged_id}', not '{id}'"
        )));
    }
    Ok((dir, source, rev))
}

/// 从来源取插件 `id` 的最新包打好，不动本机已装的那份；组网共用的插件更新时传到 Hub。
pub fn pack_latest(
    id: &str,
    source: Option<String>,
) -> Result<(crate::archive::PluginArchive, Installed), ToolCoreError> {
    let (dir, source, rev) = stage_latest(id, source)?;
    let archive = crate::archive::pack(&dir);
    let _ = std::fs::remove_dir_all(&dir);
    Ok((archive?, Installed { id: id.to_owned(), source, rev }))
}

/// 已安装插件的 `(来源, rev)`；没有记录，或目录是 git 仓库里的源码（内容不等于来源的那版）时为 `None`。
pub fn origin(id: &str) -> Option<(String, String)> {
    let dir = require_installed(id).ok()?;
    let record = plugin_record(id);
    record.source.zip(record.rev).filter(|_| !tracked_by_git(&dir))
}

/// 按记录的来源重装；新包无效或就位失败时保留旧包。
pub fn update(id: &str) -> Result<Installed, ToolCoreError> {
    let target = require_installed(id)?;
    ensure_not_source(id, &target)?;
    ensure_not_shared(id)?;
    let recorded = stored_source(read_state()?.pointer(&format!("/plugins/{id}")));
    let (dir, source, rev) = stage_latest(id, recorded)?;
    let backup = dir.with_extension("previous");
    move_dir(&target, &backup).inspect_err(|_| {
        let _ = std::fs::remove_dir_all(&dir);
    })?;
    if let Err(error) = move_dir(&dir, &target) {
        let _ = move_dir(&backup, &target);
        let _ = std::fs::remove_dir_all(&dir);
        return Err(error.into());
    }
    let _ = std::fs::remove_dir_all(&backup);
    let installed = Installed {
        id: id.to_string(),
        source,
        rev,
    };
    record_source(&installed)?;
    Ok(installed)
}

/// 删除插件目录与状态条目。
pub fn remove(id: &str) -> Result<(), ToolCoreError> {
    let dir = require_installed(id)?;
    ensure_not_source(id, &dir)?;
    ensure_not_shared(id)?;
    std::fs::remove_dir_all(&dir)?;
    update_entry(id, |_| false)
}

#[cfg(test)]
pub(crate) mod tests {
    #[test]
    fn stored_source_maps_legacy_official_repo() {
        let legacy = serde_json::json!({ "source": "https://github.com/zqverse0/berth-plugins#pi" });
        assert_eq!(
            super::stored_source(Some(&legacy)).as_deref(),
            Some("https://github.com/zcsverse/berth-plugins#pi")
        );
        let custom = serde_json::json!({ "source": "https://example.com/repo#x" });
        assert_eq!(
            super::stored_source(Some(&custom)).as_deref(),
            Some("https://example.com/repo#x")
        );
        assert_eq!(super::stored_source(None), None);
    }

    use super::*;
    use crate::paths::TEST_ENV_LOCK;

    pub(crate) fn with_home(test: impl FnOnce(&Path)) {
        let lock = TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous = std::env::var_os("BERTH_HOME");
        let home = std::env::temp_dir().join(format!("berth-plugins-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join("tools")).unwrap();
        std::env::set_var("BERTH_HOME", &home);
        test(&home);
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 建一个本地 git 仓库作为安装来源。
    fn repo(home: &Path, name: &str, files: &[(&str, &str)]) -> String {
        let dir = home.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        for (file, content) in files {
            std::fs::write(dir.join(file), content).unwrap();
        }
        commit(&dir);
        dir.to_string_lossy().into_owned()
    }

    fn commit(dir: &Path) {
        let dir = dir.to_string_lossy();
        git(&["-C", &dir, "init", "--quiet"]).unwrap();
        git(&["-C", &dir, "add", "-A"]).unwrap();
        git(&[
            "-C",
            &dir,
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "commit",
            "--quiet",
            "-m",
            "v",
        ])
        .unwrap();
    }

    fn staging_is_empty(home: &Path) -> bool {
        std::fs::read_dir(home.join(STAGING_DIR))
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(true)
    }

    #[test]
    fn enable_state_defaults_to_enabled_and_round_trips() {
        with_home(|home| {
            std::fs::create_dir_all(home.join("tools/demo")).unwrap();
            std::fs::write(home.join("tools/demo/tool.json"), "{}").unwrap();
            assert!(is_enabled("demo"));
            set_enabled("demo", false).unwrap();
            assert_eq!(disabled_ids(), ["demo"]);
            assert!(ensure_enabled("demo").is_err());
            set_enabled("demo", true).unwrap();
            assert!(ensure_enabled("demo").is_ok());
            assert!(set_enabled("ghost", false).is_err());
        });
    }

    /// `engines.berth` 不满足：不进运行入口，启动闸口报出原因；管理视图仍列出它。
    #[test]
    fn incompatible_plugins_are_listed_but_not_loaded() {
        with_home(|home| {
            for (id, engines) in [("old", r#"{"berth":">=0.1"}"#), ("future", r#"{"berth":">=99.0"}"#)] {
                std::fs::create_dir_all(home.join("tools").join(id)).unwrap();
                std::fs::write(
                    home.join("tools").join(id).join("tool.json"),
                    format!(r#"{{"id":"{id}","engines":{engines}}}"#),
                )
                .unwrap();
            }
            assert_eq!(crate::repository::list_tool_asset_ids(), ["old"]);
            assert_eq!(crate::repository::list_installed_tool_asset_ids().len(), 2);
            assert!(ensure_enabled("old").is_ok());
            let error = ensure_enabled("future").unwrap_err().to_string();
            assert!(error.contains(">=99.0"), "{error}");
        });
    }

    #[test]
    fn install_places_package_and_records_source() {
        with_home(|home| {
            let source = repo(
                home,
                "src",
                &[("tool.json", r#"{"id":"demo"}"#), ("README.md", "x")],
            );
            let installed = install(&source).unwrap();
            assert_eq!(installed.id, "demo");
            assert!(home.join("tools/demo/tool.json").is_file());
            assert!(!home.join("tools/demo/.git").exists());
            let state = read_state().unwrap();
            assert_eq!(state["plugins"]["demo"]["rev"], installed.rev);
            assert!(staging_is_empty(home));
            // 重复安装被拒，原包不动。
            assert!(install(&source).is_err());
            assert!(home.join("tools/demo/tool.json").is_file());
        });
    }

    /// 插件目录指向源码仓库时，更新与卸载不能动没提交的改动；同目录里没进 git 的包照常。
    #[test]
    fn packages_tracked_by_git_are_never_replaced_or_removed() {
        with_home(|home| {
            std::fs::create_dir_all(home.join("src/demo")).unwrap();
            let source = repo(home, "src", &[("demo/tool.json", r#"{"id":"demo"}"#)]);
            set_tools_directory(Some(&source), false).unwrap();
            let edited = Path::new(&source).join("demo/tool.json");
            std::fs::write(&edited, r#"{"id":"demo","name":"edited"}"#).unwrap();
            for result in [update("demo").map(drop), remove("demo")] {
                assert!(result.unwrap_err().to_string().contains("git source"));
            }
            assert!(std::fs::read_to_string(&edited).unwrap().contains("edited"));

            let local = Path::new(&source).join("local");
            std::fs::create_dir(&local).unwrap();
            std::fs::write(local.join("tool.json"), r#"{"id":"local"}"#).unwrap();
            remove("local").unwrap();
            assert!(!local.exists());
        });
    }

    #[test]
    fn install_takes_a_plugin_from_a_repo_subdirectory() {
        with_home(|home| {
            let dir = home.join("mono/plugins/demo");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("tool.json"), r#"{"id":"demo"}"#).unwrap();
            std::fs::write(home.join("mono/README.md"), "repo").unwrap();
            commit(&home.join("mono"));
            let repo = home.join("mono").to_string_lossy().into_owned();
            let installed = install(&format!("{repo}#plugins/demo")).unwrap();
            assert_eq!(installed.id, "demo");
            assert!(installed.source.ends_with("#plugins/demo"));
            assert!(home.join("tools/demo/tool.json").is_file());
            assert!(!home.join("tools/demo/README.md").exists(), "只取子目录");
            // update 沿用记录的子目录来源。
            std::fs::write(dir.join("usage.md"), "v2").unwrap();
            commit(&home.join("mono"));
            update("demo").unwrap();
            assert!(home.join("tools/demo/usage.md").is_file());
            for bad in ["#../mono", "#plugins/missing", "#/etc"] {
                assert!(install(&format!("{repo}{bad}")).is_err(), "{bad}");
            }
            assert!(staging_is_empty(home));
        });
    }

    #[test]
    fn catalog_lists_plugin_subdirectories_and_cleans_up() {
        with_home(|home| {
            for id in ["b", "a"] {
                let dir = home.join("market").join(id);
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(
                    dir.join("tool.json"),
                    format!(r#"{{"id":"{id}","contributes":{{"identity":{{"name":"N{id}"}}}}}}"#),
                )
                .unwrap();
            }
            std::fs::write(home.join("market/README.md"), "x").unwrap();
            std::fs::write(home.join("market/a/page.js"), "x").unwrap();
            commit(&home.join("market"));
            let entries = catalog(&home.join("market").to_string_lossy(), |name, dir, raw| {
                assert!(dir.join("tool.json").is_file() && !dir.join("page.js").exists());
                (name.to_string(), raw)
            })
            .unwrap();
            let names: Vec<_> = entries.iter().map(|(name, _)| name.as_str()).collect();
            assert_eq!(names, ["a", "b"]);
            assert_eq!(entries[0].1.pointer("/identity/name"), Some(&json!("Na")));
            assert!(staging_is_empty(home));
        });
    }

    #[test]
    fn invalid_sources_leave_tools_and_state_untouched() {
        with_home(|home| {
            let no_manifest = repo(home, "a", &[("README.md", "x")]);
            let bad_id = repo(home, "b", &[("tool.json", r#"{"id":"Bad"}"#)]);
            let missing = repo(
                home,
                "c",
                &[(
                    "tool.json",
                    r#"{"id":"demo","resources":{"s":{"locator":{"base":"package","path":"sessions.json"}}}}"#,
                )],
            );
            for source in [
                no_manifest,
                bad_id,
                missing,
                "/nonexistent/repo".to_string(),
            ] {
                assert!(install(&source).is_err(), "{source}");
            }
            assert_eq!(std::fs::read_dir(home.join("tools")).unwrap().count(), 0);
            assert!(!home.join(STATE_FILE).exists());
            assert!(staging_is_empty(home));
        });
    }

    #[test]
    fn update_replaces_package_and_keeps_old_one_when_new_is_invalid() {
        with_home(|home| {
            let source = repo(home, "src", &[("tool.json", r#"{"id":"demo"}"#)]);
            let first = install(&source).unwrap();
            std::fs::write(home.join("src/usage.md"), "v2").unwrap();
            commit(&home.join("src"));
            let second = update("demo").unwrap();
            assert_ne!(first.rev, second.rev);
            assert!(home.join("tools/demo/usage.md").is_file());

            std::fs::write(home.join("src/tool.json"), r#"{"id":"other"}"#).unwrap();
            commit(&home.join("src"));
            assert!(update("demo").is_err());
            assert!(home.join("tools/demo/usage.md").is_file());
            assert_eq!(read_state().unwrap()["plugins"]["demo"]["rev"], second.rev);
            assert!(staging_is_empty(home));

            // 只打包不落地：组网共用的插件更新用，本机那份不动。
            assert!(pack_latest("demo", Some(source.clone())).is_err());
            let (archive, latest) = pack_latest("other", Some(source)).unwrap();
            assert_eq!((archive.id.as_str(), latest.id.as_str()), ("other", "other"));
            assert!(staging_is_empty(home) && !home.join("tools/other").exists());
            assert_eq!(origin("demo"), Some((second.source, second.rev)));

            remove("demo").unwrap();
            assert!(!home.join("tools/demo").exists());
            assert!(read_state().unwrap()["plugins"].get("demo").is_none());
        });
    }

    #[test]
    fn custom_repositories_crud_and_single_plugin_catalog() {
        with_home(|home| {
            // 默认只有内置官方仓库
            let repos = list_repositories();
            assert_eq!(repos.len(), 1);
            assert!(repos[0].builtin);
            assert_eq!(repos[0].id, OFFICIAL_REPO_ID);
            assert!(remove_repository(OFFICIAL_REPO_ID).is_err());

            // 建一个单插件本地 git 仓库
            let single = repo(
                home,
                "single-plugin",
                &[("tool.json", r#"{"id":"solo","contributes":{"identity":{"name":"Solo"}}}"#)],
            );
            let added = add_repository("Solo Repo", &single).unwrap();
            assert_eq!(added.id, "solo-repo");
            assert!(!added.builtin);
            assert!(added.enabled);
            // 重复 URL 被拒
            assert!(add_repository("Dup", &single).is_err());

            // 单插件仓库 catalog_entries 识别根级 tool.json
            let entries = catalog_entries(&added.url, |name, _dir, source, raw| {
                (name.to_owned(), source.to_owned(), raw["id"].as_str().unwrap().to_owned())
            })
            .unwrap();
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].2, "solo");
            assert_eq!(entries[0].1, added.url);

            // 更新名称、停用并验证持久化
            let updated = update_repository(&added.id, Some("Renamed"), None, Some(false)).unwrap();
            assert_eq!(updated.name, "Renamed");
            assert!(!updated.enabled);
            let official = update_repository(OFFICIAL_REPO_ID, None, None, Some(false)).unwrap();
            assert!(!official.enabled);

            // 删除自定义仓库
            remove_repository(&added.id).unwrap();
            assert_eq!(list_repositories().len(), 1);
        });
    }

    #[test]
    fn custom_tools_directory_switches_and_migrates_safely() {
        with_home(|home| {
            let demo = home.join("tools/demo");
            std::fs::create_dir_all(&demo).unwrap();
            std::fs::write(demo.join("tool.json"), r#"{"id":"demo"}"#).unwrap();
            std::fs::write(demo.join("usage.md"), "hello").unwrap();

            // 禁止指向保留目录 ~/.berth/plugins
            assert!(set_tools_directory(Some(&home.join("plugins").to_string_lossy()), true).is_err());

            // 切换到自定义目录并迁移
            let custom = home.join("my-berth-plugins");
            let outcome = set_tools_directory(Some(&custom.to_string_lossy()), true).unwrap();
            assert!(outcome.is_custom);
            assert_eq!(outcome.migrated, ["demo"]);
            assert!(outcome.skipped.is_empty());
            assert_eq!(tools_root(), custom);
            assert!(custom.join("demo/tool.json").is_file());
            assert!(!demo.exists());

            // launch_tool_id 在自定义目录下依然认得 Agent pane
            let cmd = vec![
                "berth-cli".into(),
                "tools".into(),
                "launch".into(),
                custom.join("demo/launch.js").to_string_lossy().into_owned(),
            ];
            assert_eq!(crate::paths::launch_tool_id(&cmd).as_deref(), Some("demo"));

            // 恢复默认目录并迁回
            let restored = set_tools_directory(None, true).unwrap();
            assert!(!restored.is_custom);
            assert_eq!(restored.migrated, ["demo"]);
            assert_eq!(tools_root(), home.join("tools"));
            assert!(home.join("tools/demo/tool.json").is_file());
        });
    }

    #[test]
    fn plugin_storage_round_trips() {
        with_home(|_home| {
            assert!(read_plugin_storage("demo").unwrap().is_empty());
            let mut map = Map::new();
            map.insert("token".into(), json!("abc"));
            map.insert("limit".into(), json!(10));
            write_plugin_storage("demo", &map).unwrap();
            let loaded = read_plugin_storage("demo").unwrap();
            assert_eq!(loaded.get("token"), Some(&json!("abc")));
            assert_eq!(loaded.get("limit"), Some(&json!(10)));
            assert_eq!(list_plugin_state_files("demo").unwrap(), ["storage.json"]);
        });
    }
}
