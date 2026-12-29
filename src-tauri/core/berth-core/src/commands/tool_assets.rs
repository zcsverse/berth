//! `tool_assets(request)` — 插件管理核心命令：
//! - 列表 / 详情（含权限、来源、视图/编辑器/技能摘要、声明式设置规格、数据目录）
//! - 启用 / 停用、打包、移除、更新、从任意 git 来源安装
//! - 多插件仓库管理（内置官方仓 + 自定义仓库 URL / 本地路径）与聚合目录拉取
//! - 自定义已安装插件目录（支持安全迁移与恢复默认）
//! - 插件声明式设置（`contributes.settings`）读写与脚本动作、以及通用 `storage.json` 查看编辑
//!
//! 复用 `berth-tool-core` 的发现、开放投影、仓库与目录规则，与 CLI 共享同一权威来源。

use std::path::Path;
use std::sync::Arc;

use berth_mesh::protocol::{SyncItemHeader, SyncKind};
use berth_mesh::HubSyncEngine;
use berth_project_core::hub_plugins::{self, HubPluginError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::app_error::AppCommandError;

const MAX_DOCUMENT_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ToolAssetsRequest {
    List,
    Load {
        id: String,
    },
    /// 启用 / 停用插件（`$BERTH_HOME/plugins.json`），返回刷新后的列表。
    SetEnabled {
        id: String,
        enabled: bool,
    },
    /// 把插件包打成 `<id>/…` 结构的 zip：解压进插件目录即可使用。
    Pack {
        id: String,
        path: String,
    },
    /// 拉取插件仓库目录（省略 `repositoryId` 时聚合所有已启用仓库）。
    Catalog {
        #[serde(default)]
        repository_id: Option<String>,
    },
    /// 从 git 来源（`<仓库>[#<子目录>]`）安装插件，返回刷新后的列表。
    Install {
        source: String,
    },
    /// 按来源重装已安装的插件，返回刷新后的列表。
    Update {
        id: String,
    },
    /// 删除插件目录与它的状态条目，返回刷新后的列表。
    Remove {
        id: String,
    },
    /// 把本机这份插件传到 Hub，供全网使用；返回刷新后的列表。
    Publish {
        id: String,
    },
    /// 退回 Hub 上留着的上一版，返回刷新后的列表。
    Rollback {
        id: String,
    },
    /// 列出已配置的全部插件仓库（官方 + 自定义）。
    ListRepositories,
    /// 添加一个自定义插件仓库链接。
    AddRepository {
        #[serde(default)]
        name: String,
        url: String,
    },
    /// 更新插件仓库（官方仓仅允许修改 enabled）。
    UpdateRepository {
        id: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        url: Option<String>,
        #[serde(default)]
        enabled: Option<bool>,
    },
    /// 删除一个自定义插件仓库。
    RemoveRepository {
        id: String,
    },
    /// 修改已安装插件根目录；`directory` 为 null/空表示恢复默认 `$BERTH_HOME/tools`。
    SetDirectory {
        #[serde(default)]
        directory: Option<String>,
        #[serde(default)]
        migrate: bool,
    },
    /// 读取插件的 `$BERTH_HOME/state/<id>/storage.json` 与数据文件列表。
    LoadStorage {
        id: String,
    },
    /// 写入插件的 `$BERTH_HOME/state/<id>/storage.json`（JSON 对象）。
    SaveStorage {
        id: String,
        data: Value,
    },
    /// 清空插件的 `storage.json`。
    ResetStorage {
        id: String,
    },
    /// 读取插件声明式配置（`contributes.settings`）当前值。
    SettingsLoad {
        id: String,
    },
    /// 保存插件声明式配置的单个字段值。
    SettingsSet {
        id: String,
        key: String,
        value: Value,
    },
    /// 清除插件声明式配置的单个字段值（恢复默认）。
    SettingsUnset {
        id: String,
        key: String,
    },
    /// 执行插件声明式配置的快捷动作（如测试连通、导入旧配置）。
    SettingsAction {
        id: String,
        action_id: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[allow(clippy::large_enum_variant)]
pub enum ToolAssetsResponse {
    List {
        tools: Vec<ToolAssetSummary>,
        directory: String,
        default_directory: String,
        is_custom_directory: bool,
        repositories: Vec<berth_tool_core::plugins::PluginRepository>,
        access: ToolAccess,
    },
    Detail {
        detail: ToolAssetDetail,
    },
    Packed {
        path: String,
    },
    Catalog {
        repository: String,
        repositories: Vec<CatalogRepositoryStatus>,
        plugins: Vec<ToolCatalogEntry>,
    },
    Repositories {
        repositories: Vec<berth_tool_core::plugins::PluginRepository>,
    },
    DirectoryUpdated {
        directory: String,
        default_directory: String,
        is_custom_directory: bool,
        migrated: Vec<String>,
        skipped: Vec<String>,
        tools: Vec<ToolAssetSummary>,
    },
    Storage {
        directory: String,
        files: Vec<String>,
        data: Value,
    },
    SettingsState {
        values: Value,
    },
    SettingsActionResult {
        result: Value,
    },
}

/// 本机此刻能对插件做什么；界面据此给入口，后端各写操作仍各自把关。
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAccess {
    /// 能改 Hub 上的插件：管理设备、在线，且 Hub 会拦住普通设备。
    pub manage: bool,
    /// 能装新插件：普通设备用 Hub 上的，不单独装。
    pub install: bool,
}

/// 插件在 Hub 上的情况。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolHubState {
    pub version: Option<String>,
    /// 改动写到 Hub、全网生效：本机这份是 Hub 的缓存，或本机没有。
    pub managed: bool,
    /// Hub 上那版要求的 Berth 版本，本机不满足时才有。
    pub requires: Option<String>,
    pub can_rollback: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogRepositoryStatus {
    pub id: String,
    pub name: String,
    pub url: String,
    pub enabled: bool,
    pub builtin: bool,
    pub plugin_count: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCatalogEntry {
    /// 传给 `install` 的来源。
    pub source: String,
    pub repository_id: String,
    pub repository_name: String,
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub version: Option<String>,
    /// 包内 `icon.svg|icon.png` 的 data URL。
    pub icon: Option<String>,
    pub installed: bool,
    /// 本机已装包的版本；与 `version` 不同即可更新。
    pub installed_version: Option<String>,
    /// 本机已装包的安装来源（用于提示是否来自不同仓库）。
    pub installed_source: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAssetSummary {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// `tool.json` 的 `version`（旧包为 `revision`）。
    pub version: Option<String>,
    pub protocol: Option<String>,
    pub engines_berth: Option<String>,
    pub permissions: Vec<String>,
    pub tags: Vec<String>,
    pub homepage: Option<String>,
    pub source: Option<String>,
    pub rev: Option<String>,
    /// 接入了宿主哪些位置（与 `berth tools check` 同源）。
    pub contributes: Vec<String>,
    pub enabled: bool,
    pub diagnostics: Vec<ToolAssetDiagnostic>,
    /// 没入网，或 Hub 上没有时为 `None`。
    pub hub: Option<ToolHubState>,
    /// 本机与 Hub 还没对上时的原因。
    pub not_synced: Option<String>,
    /// 入网后仍只在本机。
    pub local_only: bool,
    /// 本机有没有这个插件的文件；组网里有、本机还没有的为 `false`。
    pub installed: bool,
    /// 直接用 git 仓库里的源码：更新与移除都在仓库里做。
    pub from_source: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPackageSkill {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolViewSummary {
    pub id: String,
    pub title: Value,
    pub location: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolEditorSummary {
    pub id: String,
    pub title: Value,
    pub suffixes: Vec<String>,
    pub embed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAssetDetail {
    pub summary: ToolAssetSummary,
    pub directory: String,
    pub state_directory: String,
    pub state_files: Vec<String>,
    pub raw: Value,
    pub usage: Option<String>,
    pub skills: Vec<ToolPackageSkill>,
    pub views: Vec<ToolViewSummary>,
    pub editors: Vec<ToolEditorSummary>,
    pub settings: Option<berth_tool_core::settings::PluginSettingsSpec>,
    /// 本机这份可以传到 Hub：Hub 上没有，或内容不同。
    pub publishable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAssetDiagnostic {
    pub location: String,
    pub message: String,
}

pub async fn tool_assets(
    engine: &Arc<HubSyncEngine>,
    request: ToolAssetsRequest,
) -> Result<ToolAssetsResponse, AppCommandError> {
    match request {
        ToolAssetsRequest::List => list(engine),
        ToolAssetsRequest::Load { id } => {
            let engine = engine.clone();
            blocking(move || load(&engine, &id)).await
        }
        ToolAssetsRequest::SetEnabled { id, enabled } => {
            if is_managed(engine, &id) {
                hub_plugins::set_enabled(engine, &id, enabled).await.map_err(hub_error)?;
                return synced_list(engine).await;
            }
            berth_tool_core::plugins::set_enabled(&id, enabled)
                .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
            list(engine)
        }
        ToolAssetsRequest::Pack { id, path } => {
            let package = crate::tool::asset_repository::tool_package_dir(&id)?;
            pack(&package, &id, Path::new(&path))?;
            Ok(ToolAssetsResponse::Packed { path })
        }
        ToolAssetsRequest::Catalog { repository_id } => {
            blocking(move || catalog(repository_id.as_deref())).await
        }
        ToolAssetsRequest::Install { source } => {
            if !access(engine).install {
                return Err(AppCommandError::permission_denied(
                    "只有管理设备能安装插件",
                ));
            }
            let installed = crate::rt::spawn_blocking(move || berth_tool_core::plugins::install(&source))
                .await
                .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))?
                .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
            // 组网里只有一套插件：装完就传。没传成的留在本机，详情里能再传。
            if access(engine).manage {
                if let Err(error) = publish(engine, installed.id.clone()).await {
                    crate::data_watch::changed(super::hub_sync::PLUGINS_TOPIC);
                    return Err(AppCommandError::invalid_input(format!(
                        "'{}' is installed on this device but not shared: {}",
                        installed.id, error.message
                    )));
                }
                return synced_list(engine).await;
            }
            list(engine)
        }
        ToolAssetsRequest::Update { id } => {
            if is_managed(engine, &id) {
                hub_plugins::update(engine, &id).await.map_err(hub_error)?;
                return synced_list(engine).await;
            }
            let engine = engine.clone();
            blocking(move || {
                berth_tool_core::plugins::update(&id)
                    .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
                list(&engine)
            })
            .await
        }
        ToolAssetsRequest::Remove { id } => {
            if is_managed(engine, &id) {
                hub_plugins::remove(engine, &id).await.map_err(hub_error)?;
                return synced_list(engine).await;
            }
            berth_tool_core::plugins::remove(&id)
                .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
            list(engine)
        }
        ToolAssetsRequest::Publish { id } => {
            publish(engine, id).await?;
            synced_list(engine).await
        }
        ToolAssetsRequest::Rollback { id } => {
            hub_plugins::rollback(engine, &id).await.map_err(hub_error)?;
            synced_list(engine).await
        }
        ToolAssetsRequest::ListRepositories => Ok(ToolAssetsResponse::Repositories {
            repositories: berth_tool_core::plugins::list_repositories(),
        }),
        ToolAssetsRequest::AddRepository { name, url } => {
            berth_tool_core::plugins::add_repository(&name, &url)
                .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
            Ok(ToolAssetsResponse::Repositories {
                repositories: berth_tool_core::plugins::list_repositories(),
            })
        }
        ToolAssetsRequest::UpdateRepository {
            id,
            name,
            url,
            enabled,
        } => {
            berth_tool_core::plugins::update_repository(
                &id,
                name.as_deref(),
                url.as_deref(),
                enabled,
            )
            .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
            Ok(ToolAssetsResponse::Repositories {
                repositories: berth_tool_core::plugins::list_repositories(),
            })
        }
        ToolAssetsRequest::RemoveRepository { id } => {
            berth_tool_core::plugins::remove_repository(&id)
                .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
            Ok(ToolAssetsResponse::Repositories {
                repositories: berth_tool_core::plugins::list_repositories(),
            })
        }
        ToolAssetsRequest::SetDirectory { directory, migrate } => {
            let engine = engine.clone();
            blocking(move || {
                let outcome =
                    berth_tool_core::plugins::set_tools_directory(directory.as_deref(), migrate)
                        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
                let default_dir = berth_tool_core::paths::default_tools_root();
                let tools = collect_summaries(&engine);
                Ok(ToolAssetsResponse::DirectoryUpdated {
                    directory: outcome.directory.to_string_lossy().into_owned(),
                    default_directory: default_dir.to_string_lossy().into_owned(),
                    is_custom_directory: outcome.is_custom,
                    migrated: outcome.migrated,
                    skipped: outcome.skipped,
                    tools,
                })
            })
            .await
        }
        ToolAssetsRequest::LoadStorage { id } => load_storage(&id),
        ToolAssetsRequest::SaveStorage { id, data } => save_storage(&id, data),
        ToolAssetsRequest::ResetStorage { id } => save_storage(&id, json!({})),
        ToolAssetsRequest::SettingsLoad { id } => blocking(move || settings_load(&id)).await,
        ToolAssetsRequest::SettingsSet { id, key, value } => {
            blocking(move || settings_set(&id, &key, value)).await
        }
        ToolAssetsRequest::SettingsUnset { id, key } => {
            blocking(move || settings_unset(&id, &key)).await
        }
        ToolAssetsRequest::SettingsAction { id, action_id } => {
            blocking(move || settings_run_action(&id, &action_id)).await
        }
    }
}

/// 把本机装着的这份传到 Hub。
async fn publish(engine: &HubSyncEngine, id: String) -> Result<(), AppCommandError> {
    let (archive, origin) = crate::rt::spawn_blocking(move || {
        let dir = berth_tool_core::plugins::require_installed(&id)?;
        let archive = berth_tool_core::archive::pack(&dir)?;
        Ok((archive, berth_tool_core::plugins::origin(&id)))
    })
    .await
    .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))?
    .map_err(|error: berth_tool_core::error::ToolCoreError| {
        AppCommandError::invalid_input(error.to_string())
    })?;
    hub_plugins::publish(engine, &archive, origin).await.map_err(hub_error)?;
    Ok(())
}

fn hub_error(error: HubPluginError) -> AppCommandError {
    AppCommandError::invalid_input(error.to_string())
}

/// Hub 改完后立即对齐本机这份，再返回列表。没成功的由后台同步重试。
async fn synced_list(engine: &HubSyncEngine) -> Result<ToolAssetsResponse, AppCommandError> {
    // Hub 同时留下的上一版是另一条记录，追平后才看得到；追不平时照旧返回，随后的推送会补上。
    let _ = engine.sync_once().await;
    crate::commands::hub_sync::sync_plugins(engine).await;
    list(engine)
}

fn access(engine: &HubSyncEngine) -> ToolAccess {
    let status = engine.status();
    ToolAccess {
        manage: status.configured
            && status.online
            && status.enforces_access
            && status.can_configure,
        install: !status.configured || status.can_configure,
    }
}

/// Hub 上的当前版本。旧版 Hub 不拦普通设备写入，那里的插件不认。
fn hub_header(engine: &HubSyncEngine, id: &str) -> Option<SyncItemHeader> {
    let status = engine.status();
    (status.configured && status.enforces_access)
        .then(|| engine.catalog_header(SyncKind::Plugin, id))
        .flatten()
        .filter(|header| !header.deleted)
}

/// 对这个插件的改动写到 Hub 还是只动本机。
fn is_managed(engine: &HubSyncEngine, id: &str) -> bool {
    berth_tool_core::shared::is_shared(id)
        || (berth_tool_core::plugins::require_installed(id).is_err()
            && hub_header(engine, id).is_some())
}

/// 补上插件在 Hub 上的情况；归 Hub 管的，来源与启用状态也以 Hub 为准。
fn with_hub(engine: &HubSyncEngine, mut summary: ToolAssetSummary) -> ToolAssetSummary {
    summary.not_synced = super::hub_sync::plugin_problem(&summary.id);
    let managed = is_managed(engine, &summary.id);
    let header = hub_header(engine, &summary.id);
    if !managed && header.is_none() {
        summary.local_only = engine.status().configured;
        return summary;
    }
    let meta = header.map_or(Value::Null, |header| header.meta);
    let text = |key: &str| meta[key].as_str().map(str::to_owned);
    if managed && !meta.is_null() {
        summary.source = text("source");
        summary.rev = text("rev");
        summary.enabled = meta["enabled"].as_bool().unwrap_or(true);
    }
    let previous = engine
        .catalog_header(SyncKind::PluginPrevious, &summary.id)
        .filter(|previous| !previous.deleted);
    summary.hub = Some(ToolHubState {
        version: text("version"),
        managed,
        requires: hub_plugins::required_berth(&meta).map(str::to_owned),
        can_rollback: !meta.is_null()
            && previous.is_some_and(|previous| previous.meta["sha256"] != meta["sha256"]),
    });
    summary
}

/// Hub 上有、本机没有的插件：要求更高的 Berth 版本，还没下载完，或本机从源码仓库加载。
fn hub_only_summary(header: SyncItemHeader) -> ToolAssetSummary {
    let message = match hub_plugins::required_berth(&header.meta) {
        Some(range) => format!("requires Berth {range}"),
        None => "not on this device yet".to_owned(),
    };
    ToolAssetSummary {
        version: header.meta["version"].as_str().map(str::to_owned),
        installed: false,
        ..broken_summary(header.id, message)
    }
}

/// git 克隆或脚本调用是阻塞操作，不占 async 运行时线程。
async fn blocking(
    operation: impl FnOnce() -> Result<ToolAssetsResponse, AppCommandError> + Send + 'static,
) -> Result<ToolAssetsResponse, AppCommandError> {
    crate::rt::spawn_blocking(operation)
        .await
        .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))?
}

fn catalog(repository_id: Option<&str>) -> Result<ToolAssetsResponse, AppCommandError> {
    let all_repos = berth_tool_core::plugins::list_repositories();
    let installed = crate::tool::asset_repository::list_installed_tool_asset_ids();
    let mut repo_statuses = Vec::new();
    let mut all_plugins = Vec::new();

    for repo in all_repos {
        let should_fetch = match repository_id {
            Some(target) => repo.id == target,
            None => repo.enabled,
        };
        if !should_fetch {
            repo_statuses.push(CatalogRepositoryStatus {
                id: repo.id,
                name: repo.name,
                url: repo.url,
                enabled: repo.enabled,
                builtin: repo.builtin,
                plugin_count: 0,
                error: None,
            });
            continue;
        }
        let repo_id = repo.id.clone();
        let repo_name = repo.name.clone();
        match berth_tool_core::plugins::catalog_entries(&repo.url, |name, dir, source, raw| {
            let id = raw
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or(name)
                .to_string();
            let is_installed = installed.contains(&id);
            let record = is_installed.then(|| berth_tool_core::plugins::plugin_record(&id));
            ToolCatalogEntry {
                source: source.to_owned(),
                repository_id: repo_id.clone(),
                repository_name: repo_name.clone(),
                name: localized_text(raw.pointer("/identity/name")).unwrap_or_else(|| id.clone()),
                description: localized_text(raw.pointer("/identity/description")),
                version: version_text(&raw),
                icon: crate::commands::launchbar::icon_data_url(dir).ok().flatten(),
                installed: is_installed,
                installed_version: is_installed
                    .then(|| crate::tool::asset_repository::load_tool_asset(&id).ok().flatten())
                    .flatten()
                    .and_then(|asset| version_text(asset.raw())),
                installed_source: record.and_then(|rec| rec.source),
                id,
            }
        }) {
            Ok(entries) => {
                let count = entries.len();
                all_plugins.extend(entries);
                repo_statuses.push(CatalogRepositoryStatus {
                    id: repo.id,
                    name: repo.name,
                    url: repo.url,
                    enabled: repo.enabled,
                    builtin: repo.builtin,
                    plugin_count: count,
                    error: None,
                });
            }
            Err(error) => {
                repo_statuses.push(CatalogRepositoryStatus {
                    id: repo.id,
                    name: repo.name,
                    url: repo.url,
                    enabled: repo.enabled,
                    builtin: repo.builtin,
                    plugin_count: 0,
                    error: Some(error.to_string()),
                });
            }
        }
    }

    let primary_repo = repo_statuses
        .iter()
        .find(|repo| repository_id.map_or(repo.enabled, |target| repo.id == target))
        .map(|repo| repo.url.clone())
        .unwrap_or_else(|| berth_tool_core::plugins::OFFICIAL_REPO.to_owned());

    Ok(ToolAssetsResponse::Catalog {
        repository: primary_repo,
        repositories: repo_statuses,
        plugins: all_plugins,
    })
}

fn load_storage(id: &str) -> Result<ToolAssetsResponse, AppCommandError> {
    let dir = berth_tool_core::paths::plugin_state_dir(id)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    let files = berth_tool_core::plugins::list_plugin_state_files(id)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    let data = berth_tool_core::plugins::read_plugin_storage(id)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    Ok(ToolAssetsResponse::Storage {
        directory: dir.to_string_lossy().into_owned(),
        files,
        data: Value::Object(data),
    })
}

fn save_storage(id: &str, data: Value) -> Result<ToolAssetsResponse, AppCommandError> {
    let Some(map) = data.as_object() else {
        return Err(AppCommandError::invalid_input(
            "storage data must be a JSON object",
        ));
    };
    berth_tool_core::plugins::write_plugin_storage(id, map)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    load_storage(id)
}

fn load_settings_spec(
    id: &str,
) -> Result<(std::path::PathBuf, berth_tool_core::settings::PluginSettingsSpec), AppCommandError> {
    let asset = crate::tool::asset_repository::load_tool_asset(id)?
        .ok_or_else(|| AppCommandError::not_found(format!("no tool.json registered for '{id}'")))?;
    let package = crate::tool::asset_repository::tool_package_dir(id)?;
    let (spec, _) = berth_tool_core::settings::parse(asset.raw());
    let spec = spec.ok_or_else(|| {
        AppCommandError::not_found(format!("plugin '{id}' does not declare contributes.settings"))
    })?;
    Ok((package, spec))
}

fn mask_secret(value: &Value) -> String {
    let text = match value {
        Value::String(s) => s.as_str(),
        Value::Null => return String::new(),
        other => return mask_str(&other.to_string()),
    };
    mask_str(text)
}

fn mask_str(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= 4 {
        return "••••".to_owned();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("…{tail}")
}

fn normalize_script_settings(
    spec: &berth_tool_core::settings::PluginSettingsSpec,
    result: Value,
) -> Result<Value, AppCommandError> {
    if result.get("ok").and_then(Value::as_bool) == Some(false) {
        let message = result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("plugin settings script returned an error");
        return Err(AppCommandError::invalid_input(message.to_owned()));
    }
    let source = result
        .get("config")
        .or_else(|| result.get("values"))
        .and_then(Value::as_object)
        .or_else(|| result.as_object())
        .cloned()
        .unwrap_or_default();

    let mut normalized = Map::new();
    for field in &spec.fields {
        let is_secret = field.field_type == "secret";
        match source.get(&field.key) {
            Some(Value::Object(obj)) if obj.contains_key("saved") || obj.contains_key("value") => {
                normalized.insert(field.key.clone(), Value::Object(obj.clone()));
            }
            Some(val) if !val.is_null() => {
                let display = if is_secret {
                    Value::String(mask_secret(val))
                } else {
                    val.clone()
                };
                normalized.insert(
                    field.key.clone(),
                    json!({
                        "value": display,
                        "default": field.default,
                        "saved": true,
                        "secret": is_secret,
                    }),
                );
            }
            _ => {
                normalized.insert(
                    field.key.clone(),
                    json!({
                        "value": Value::Null,
                        "default": field.default,
                        "saved": false,
                        "secret": is_secret,
                    }),
                );
            }
        }
    }
    Ok(Value::Object(normalized))
}

fn read_storage_settings(
    id: &str,
    spec: &berth_tool_core::settings::PluginSettingsSpec,
) -> Result<Value, AppCommandError> {
    let storage = berth_tool_core::plugins::read_plugin_storage(id)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    let bucket = match &spec.storage_key {
        Some(root_key) => storage
            .get(root_key)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default(),
        None => storage,
    };
    let mut normalized = Map::new();
    for field in &spec.fields {
        let is_secret = field.field_type == "secret";
        match bucket.get(&field.key) {
            Some(val) if !val.is_null() => {
                let display = if is_secret {
                    Value::String(mask_secret(val))
                } else {
                    val.clone()
                };
                normalized.insert(
                    field.key.clone(),
                    json!({
                        "value": display,
                        "default": field.default,
                        "saved": true,
                        "secret": is_secret,
                    }),
                );
            }
            _ => {
                normalized.insert(
                    field.key.clone(),
                    json!({
                        "value": Value::Null,
                        "default": field.default,
                        "saved": false,
                        "secret": is_secret,
                    }),
                );
            }
        }
    }
    Ok(Value::Object(normalized))
}

fn call_settings_script(
    package: &Path,
    script: &str,
    input: Value,
) -> Result<Value, AppCommandError> {
    berth_plugin_api::call_script(
        package,
        script,
        None,
        &input,
        Box::new(|| Value::Null),
        Default::default(),
    )
    .map_err(AppCommandError::task_execution_failed)
}

fn settings_load(id: &str) -> Result<ToolAssetsResponse, AppCommandError> {
    let (package, spec) = load_settings_spec(id)?;
    let values = if let Some(script) = &spec.script {
        let result = call_settings_script(&package, script, json!({ "action": "get" }))?;
        normalize_script_settings(&spec, result)?
    } else {
        read_storage_settings(id, &spec)?
    };
    Ok(ToolAssetsResponse::SettingsState { values })
}

fn settings_set(id: &str, key: &str, value: Value) -> Result<ToolAssetsResponse, AppCommandError> {
    let (package, spec) = load_settings_spec(id)?;
    if !spec.fields.iter().any(|field| field.key == key) {
        return Err(AppCommandError::invalid_input(format!(
            "unknown setting field '{key}'"
        )));
    }
    let values = if let Some(script) = &spec.script {
        let result = call_settings_script(
            &package,
            script,
            json!({ "action": "set", "key": key, "value": value }),
        )?;
        normalize_script_settings(&spec, result)?
    } else {
        let mut storage = berth_tool_core::plugins::read_plugin_storage(id)
            .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
        if let Some(root_key) = &spec.storage_key {
            let bucket = storage
                .entry(root_key.clone())
                .or_insert_with(|| Value::Object(Map::new()));
            if !bucket.is_object() {
                *bucket = Value::Object(Map::new());
            }
            if let Some(map) = bucket.as_object_mut() {
                map.insert(key.to_owned(), value);
            }
        } else {
            storage.insert(key.to_owned(), value);
        }
        berth_tool_core::plugins::write_plugin_storage(id, &storage)
            .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
        read_storage_settings(id, &spec)?
    };
    Ok(ToolAssetsResponse::SettingsState { values })
}

fn settings_unset(id: &str, key: &str) -> Result<ToolAssetsResponse, AppCommandError> {
    let (package, spec) = load_settings_spec(id)?;
    if !spec.fields.iter().any(|field| field.key == key) {
        return Err(AppCommandError::invalid_input(format!(
            "unknown setting field '{key}'"
        )));
    }
    let values = if let Some(script) = &spec.script {
        let result =
            call_settings_script(&package, script, json!({ "action": "unset", "key": key }))?;
        normalize_script_settings(&spec, result)?
    } else {
        let mut storage = berth_tool_core::plugins::read_plugin_storage(id)
            .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
        if let Some(root_key) = &spec.storage_key {
            if let Some(map) = storage.get_mut(root_key).and_then(Value::as_object_mut) {
                map.remove(key);
            }
        } else {
            storage.remove(key);
        }
        berth_tool_core::plugins::write_plugin_storage(id, &storage)
            .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
        read_storage_settings(id, &spec)?
    };
    Ok(ToolAssetsResponse::SettingsState { values })
}

fn settings_run_action(id: &str, action_id: &str) -> Result<ToolAssetsResponse, AppCommandError> {
    let (package, spec) = load_settings_spec(id)?;
    let script = spec.script.as_deref().ok_or_else(|| {
        AppCommandError::invalid_input("settings actions require a package script")
    })?;
    let action = spec
        .actions
        .iter()
        .find(|item| item.id == action_id)
        .ok_or_else(|| {
            AppCommandError::not_found(format!("unknown settings action '{action_id}'"))
        })?;
    let result = call_settings_script(&package, script, action.input.clone())?;
    Ok(ToolAssetsResponse::SettingsActionResult { result })
}

/// 打包插件目录（跳过 `.git` 与符号链接，保留文件权限），条目都放在 `<id>/` 下。
fn pack(package: &Path, id: &str, dest: &Path) -> Result<(), AppCommandError> {
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    if !package.join("tool.json").is_file() {
        return Err(AppCommandError::not_found(format!(
            "no tool.json registered for '{id}'"
        )));
    }
    if dest.starts_with(package) {
        return Err(AppCommandError::invalid_input(
            "save the archive outside the plugin directory",
        ));
    }
    let zip_error = |error: zip::result::ZipError| AppCommandError::io_error(error.to_string());
    let mut writer = zip::ZipWriter::new(std::fs::File::create(dest).map_err(AppCommandError::io)?);
    let files = berth_tool_core::archive::package_files(package)
        .map_err(|error| AppCommandError::io_error(error.to_string()))?;
    for relative in files {
        let path = package.join(&relative);
        let metadata = std::fs::symlink_metadata(&path).map_err(AppCommandError::io)?;
        if !metadata.is_file() {
            continue;
        }
        let name = format!("{id}/{}", relative.to_string_lossy().replace('\\', "/"));
        let options = SimpleFileOptions::default();
        #[cfg(unix)]
        let options = {
            use std::os::unix::fs::PermissionsExt;
            options.unix_permissions(metadata.permissions().mode())
        };
        writer.start_file(name, options).map_err(zip_error)?;
        writer
            .write_all(&std::fs::read(&path).map_err(AppCommandError::io)?)
            .map_err(AppCommandError::io)?;
    }
    writer.finish().map_err(zip_error)?;
    Ok(())
}

fn collect_summaries(engine: &HubSyncEngine) -> Vec<ToolAssetSummary> {
    let ids = crate::tool::asset_repository::list_installed_tool_asset_ids();
    let hub_only = engine
        .list_catalog(Some(SyncKind::Plugin))
        .into_iter()
        .filter(|header| hub_header(engine, &header.id).is_some() && !ids.contains(&header.id))
        .map(hub_only_summary)
        .collect::<Vec<_>>();
    let from_source = berth_tool_core::shared::source_ids();
    ids.into_iter()
        .map(
            |id| match crate::tool::asset_repository::load_tool_asset(&id) {
                Ok(Some(asset)) => summary(&id, &asset),
                Ok(None) => broken_summary(id, "tool.json disappeared while loading".into()),
                Err(error) => broken_summary(id, error.to_string()),
            },
        )
        .chain(hub_only)
        .map(|mut summary| {
            summary.from_source = from_source.contains(&summary.id);
            with_hub(engine, summary)
        })
        .collect()
}

fn list(engine: &HubSyncEngine) -> Result<ToolAssetsResponse, AppCommandError> {
    // 新装用户还没有插件目录：先建好，「打开目录」才打得开。
    let directory = crate::tool::path::cli_tools_directory();
    std::fs::create_dir_all(&directory).map_err(AppCommandError::io)?;
    let default_dir = berth_tool_core::paths::default_tools_root();
    let is_custom = directory != default_dir;
    Ok(ToolAssetsResponse::List {
        tools: collect_summaries(engine),
        directory: directory.to_string_lossy().into_owned(),
        default_directory: default_dir.to_string_lossy().into_owned(),
        is_custom_directory: is_custom,
        repositories: berth_tool_core::plugins::list_repositories(),
        access: access(engine),
    })
}

/// 本机这份能不能传到 Hub：归 Hub 管的不用传，内容相同的不用传。
fn publishable(engine: &HubSyncEngine, id: &str, package: &Path) -> bool {
    access(engine).manage
        && !is_managed(engine, id)
        && hub_header(engine, id).is_none_or(|header| {
            // 打不成包也给入口：点了才看得到原因。
            berth_tool_core::archive::pack(package)
                .map_or(true, |local| header.meta["sha256"] != json!(local.sha256))
        })
}

/// 本机没有的插件只有 Hub 上的那几项信息。
fn hub_only_detail(engine: &HubSyncEngine, id: &str) -> Option<ToolAssetDetail> {
    let header = hub_header(engine, id)?;
    Some(ToolAssetDetail {
        summary: with_hub(engine, hub_only_summary(header)),
        directory: String::new(),
        state_directory: String::new(),
        state_files: Vec::new(),
        raw: json!({}),
        usage: None,
        skills: Vec::new(),
        views: Vec::new(),
        editors: Vec::new(),
        settings: None,
        publishable: false,
    })
}

fn load(engine: &HubSyncEngine, id: &str) -> Result<ToolAssetsResponse, AppCommandError> {
    let Some(asset) = crate::tool::asset_repository::load_tool_asset(id)? else {
        return hub_only_detail(engine, id)
            .map(|detail| ToolAssetsResponse::Detail { detail })
            .ok_or_else(|| {
                AppCommandError::not_found(format!("no tool.json registered for '{id}'"))
            });
    };
    let package = crate::tool::asset_repository::tool_package_dir(id)?;
    let mut summary = with_hub(engine, summary(id, &asset));
    summary.from_source = berth_tool_core::shared::source_ids().contains(id);
    let usage = read_document_or_diagnostic(&package, "usage.md", &mut summary)
        .map(|text| berth_tool_core::package::without_frontmatter(&text).to_owned());
    let state_dir = berth_tool_core::paths::plugin_state_dir(id)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    let state_files = berth_tool_core::plugins::list_plugin_state_files(id).unwrap_or_default();
    let skills = berth_tool_core::package::skills(&package)
        .into_iter()
        .map(|skill| ToolPackageSkill {
            name: skill.name,
            description: skill.description,
        })
        .collect();
    let views = berth_tool_core::views::parse(asset.raw())
        .0
        .into_iter()
        .map(|view| ToolViewSummary {
            id: view.id,
            title: view.title,
            location: view.location.as_str().to_owned(),
            kind: match view.source {
                berth_tool_core::views::Source::Script(_) => "script".to_owned(),
                berth_tool_core::views::Source::Page(_) => "page".to_owned(),
            },
        })
        .collect();
    let editors = berth_tool_core::editors::parse(asset.raw())
        .0
        .into_iter()
        .map(|editor| ToolEditorSummary {
            id: editor.id,
            title: editor.title,
            suffixes: editor.suffixes,
            embed: editor.embed,
        })
        .collect();
    let settings = berth_tool_core::settings::parse(asset.raw()).0;

    let detail = ToolAssetDetail {
        summary,
        directory: package.to_string_lossy().into_owned(),
        state_directory: state_dir.to_string_lossy().into_owned(),
        state_files,
        raw: asset.raw().clone(),
        usage,
        skills,
        views,
        editors,
        settings,
        publishable: publishable(engine, id, &package),
    };
    Ok(ToolAssetsResponse::Detail { detail })
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

fn summary(id: &str, asset: &crate::tool::asset::ToolAsset) -> ToolAssetSummary {
    let raw = asset.raw();
    let dir = crate::tool::asset_repository::tool_package_dir(id).ok();
    let record = berth_tool_core::plugins::plugin_record(id);
    let diagnostics = asset
        .diagnostics()
        .into_iter()
        .chain(
            dir.iter()
                .flat_map(|dir| berth_tool_core::package::check_package(dir, raw)),
        )
        .map(|diagnostic| ToolAssetDiagnostic {
            location: diagnostic.location,
            message: diagnostic.message,
        })
        .collect();
    ToolAssetSummary {
        id: id.to_string(),
        name: localized_text(raw.pointer("/identity/name")).unwrap_or_else(|| id.to_string()),
        description: localized_text(raw.pointer("/identity/description")),
        version: version_text(raw),
        protocol: asset.protocol().map(str::to_string),
        engines_berth: raw
            .pointer("/engines/berth")
            .and_then(Value::as_str)
            .map(str::to_owned),
        permissions: string_list(raw.get("permissions")),
        tags: string_list(raw.pointer("/identity/tags")),
        homepage: raw
            .pointer("/identity/homepage")
            .and_then(Value::as_str)
            .map(str::to_owned),
        source: record.source,
        rev: record.rev,
        contributes: dir
            .map(|dir| berth_tool_core::package::contributions(&dir, raw))
            .unwrap_or_default(),
        enabled: record.enabled,
        diagnostics,
        hub: None,
        not_synced: None,
        local_only: false,
        installed: true,
        from_source: false,
    }
}

fn version_text(raw: &Value) -> Option<String> {
    ["/version", "/revision"]
        .iter()
        .find_map(|pointer| raw.pointer(pointer))
        .map(|value| {
            value
                .as_str()
                .map_or_else(|| value.to_string(), str::to_string)
        })
}

fn broken_summary(id: String, message: String) -> ToolAssetSummary {
    let record = berth_tool_core::plugins::plugin_record(&id);
    ToolAssetSummary {
        name: id.clone(),
        id,
        description: None,
        version: None,
        protocol: None,
        engines_berth: None,
        permissions: Vec::new(),
        tags: Vec::new(),
        homepage: None,
        source: record.source,
        rev: record.rev,
        contributes: Vec::new(),
        enabled: record.enabled,
        diagnostics: vec![ToolAssetDiagnostic {
            location: "tool.json".into(),
            message,
        }],
        hub: None,
        not_synced: None,
        local_only: false,
        installed: true,
        from_source: false,
    }
}

fn localized_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.clone()),
        Value::Object(map) => ["zh-CN", "en"]
            .iter()
            .find_map(|language| map.get(*language).and_then(Value::as_str))
            .or_else(|| map.values().find_map(Value::as_str))
            .map(str::to_string),
        _ => None,
    }
}

fn read_document_or_diagnostic(
    package: &Path,
    name: &str,
    summary: &mut ToolAssetSummary,
) -> Option<String> {
    match read_package_document(package, name) {
        Ok(content) => content,
        Err(error) => {
            summary.diagnostics.push(ToolAssetDiagnostic {
                location: name.to_string(),
                message: error.to_string(),
            });
            None
        }
    }
}

fn read_package_document(package: &Path, name: &str) -> Result<Option<String>, AppCommandError> {
    let candidate = package.join(name);
    let metadata = match std::fs::metadata(&candidate) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(AppCommandError::io(error)),
    };
    if !metadata.is_file() || metadata.len() > MAX_DOCUMENT_BYTES {
        return Err(AppCommandError::invalid_input(format!(
            "tool document {name} must be a regular file no larger than {MAX_DOCUMENT_BYTES} bytes"
        )));
    }
    let root = package.canonicalize().map_err(AppCommandError::io)?;
    let resolved = candidate.canonicalize().map_err(AppCommandError::io)?;
    if !resolved.starts_with(root) {
        return Err(AppCommandError::invalid_input(format!(
            "tool document {name} resolves outside its package"
        )));
    }
    std::fs::read_to_string(resolved)
        .map(Some)
        .map_err(AppCommandError::io)
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        tool_assets(core, request: ToolAssetsRequest) => tool_assets(&core.hub_sync, request);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tool::path::TEST_ENV_LOCK;

    #[test]
    fn lists_and_loads_usage_without_executing_the_tool() {
        let lock = TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        let home = std::env::temp_dir().join(format!("tool-assets-ui-{}", std::process::id()));
        let package = home.join("tools/demo");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            package.join("tool.json"),
            r#"{"protocol":"berth.tool/1","id":"demo","identity":{"name":"Demo","description":"Example"},"permissions":["network"],"contributes":{"settings":{"fields":[{"key":"apiKey","label":"API Key","type":"secret"}]}}}"#,
        )
        .unwrap();
        std::fs::write(package.join("usage.md"), "---\nname: demo\ndescription: x\n---\n\n# Usage\nRun it").unwrap();
        std::env::set_var("BERTH_HOME", &home);
        let engine = HubSyncEngine::open(&home, Default::default()).unwrap();

        let ToolAssetsResponse::List {
            tools,
            is_custom_directory,
            repositories,
            ..
        } = list(&engine).unwrap()
        else {
            panic!("expected list");
        };
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "Demo");
        assert!(tools[0].enabled);
        assert!(!is_custom_directory);
        assert_eq!(repositories.len(), 1);

        // 停用后仍在管理列表里，标记为停用；运行入口的列表不再包含它。
        berth_tool_core::plugins::set_enabled("demo", false).unwrap();
        let ToolAssetsResponse::List { tools, .. } = list(&engine).unwrap() else {
            panic!("expected list");
        };
        assert!(!tools[0].enabled);
        assert!(crate::tool::asset_repository::list_tool_asset_ids().is_empty());
        berth_tool_core::plugins::set_enabled("demo", true).unwrap();

        let ToolAssetsResponse::Detail { detail } = load(&engine, "demo").unwrap() else {
            panic!("expected detail");
        };
        assert_eq!(detail.usage.as_deref(), Some("# Usage\nRun it"));
        assert_eq!(detail.raw["id"], "demo");
        assert_eq!(detail.summary.permissions, ["network"]);
        assert!(detail.settings.is_some());

        // 声明式 storage 设置写入后 secret 自动打码返回。
        let ToolAssetsResponse::SettingsState { values } =
            settings_set("demo", "apiKey", json!("secret-1234")).unwrap()
        else {
            panic!("expected settings state");
        };
        assert_eq!(values["apiKey"]["saved"], json!(true));
        assert_eq!(values["apiKey"]["value"], json!("…1234"));

        let ToolAssetsResponse::SettingsState { values } = settings_unset("demo", "apiKey").unwrap()
        else {
            panic!("expected settings state");
        };
        assert_eq!(values["apiKey"]["saved"], json!(false));

        std::fs::write(package.join("usage.md"), [0xff]).unwrap();
        let ToolAssetsResponse::Detail { detail } = load(&engine, "demo").unwrap() else {
            panic!("expected detail with document diagnostic");
        };
        assert!(detail.usage.is_none());
        assert!(detail
            .summary
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.location == "usage.md"));

        // 依赖目录不进包，与组网共用同一份清单。
        std::fs::create_dir_all(package.join("node_modules")).unwrap();
        std::fs::write(package.join("node_modules/x.js"), "x").unwrap();
        let archive = home.join("demo.zip");
        pack(&package, "demo", &archive).unwrap();
        let mut zip = zip::ZipArchive::new(std::fs::File::open(&archive).unwrap()).unwrap();
        let mut names: Vec<_> = zip.file_names().map(str::to_string).collect();
        names.sort();
        assert_eq!(names, ["demo/tool.json", "demo/usage.md"]);
        assert!(zip.by_name("demo/tool.json").is_ok());
        assert!(pack(&package, "demo", &package.join("x.zip")).is_err());

        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }
        let _ = std::fs::remove_dir_all(home);
    }

    /// 管理设备在界面里发布、停用、退回、删除，都落到 Hub；普通设备改不了共用的，也不单独装。
    #[tokio::test]
    async fn managing_device_edits_the_hub_and_members_only_follow() {
        use berth_mesh::hub::{HubConfig, HubServer};

        let lock = TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous = std::env::var_os("BERTH_HOME");
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("BERTH_HOME", home.path());
        let package = home.path().join("tools/demo");
        let write = |version: &str| {
            std::fs::create_dir_all(&package).unwrap();
            let manifest = json!({"protocol": "berth.tool/1", "id": "demo", "version": version});
            std::fs::write(package.join("tool.json"), manifest.to_string()).unwrap();
        };
        write("1");

        let local = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
        let hub_dir = tempfile::tempdir().unwrap();
        let hub = HubServer::start(HubConfig::new(local, local, hub_dir.path().to_path_buf()))
            .await
            .unwrap();
        let url = format!("http://{}", hub.api_addr());
        let data = tempfile::tempdir().unwrap();
        let token = hub.store().create_token(None, Some(600)).unwrap().token;
        let (identity, _) =
            berth_mesh::join_hub(data.path(), &url, &token, "device", "0.46.0").await.unwrap();
        let engine = Arc::new(HubSyncEngine::open(data.path(), Default::default()).unwrap());
        engine.sync_once().await.unwrap();
        let id = || "demo".to_owned();
        let run = |request| tool_assets(&engine, request);
        let listed = |response: ToolAssetsResponse| match response {
            ToolAssetsResponse::List { mut tools, access, .. } => (tools.pop(), access),
            _ => panic!("expected list"),
        };
        let detail = |response: ToolAssetsResponse| match response {
            ToolAssetsResponse::Detail { detail } => detail,
            _ => panic!("expected detail"),
        };

        // 普通设备：装不了、发布不了；自己原有的插件不受影响。
        let (tool, access) = listed(run(ToolAssetsRequest::List).await.unwrap());
        let tool = tool.unwrap();
        assert!(!access.manage && !access.install && tool.hub.is_none() && tool.local_only);
        assert!(tool.installed && !tool.from_source);
        assert!(!detail(run(ToolAssetsRequest::Load { id: id() }).await.unwrap()).publishable);
        assert!(run(ToolAssetsRequest::Install { source: "x".into() }).await.is_err());
        assert!(run(ToolAssetsRequest::Publish { id: id() }).await.is_err());

        hub.store().set_controller(&identity.node_id().to_string(), true).unwrap();
        engine.sync_once().await.unwrap();
        assert!(detail(run(ToolAssetsRequest::Load { id: id() }).await.unwrap()).publishable);
        let (tool, access) = listed(run(ToolAssetsRequest::Publish { id: id() }).await.unwrap());
        let tool = tool.unwrap();
        assert!(!tool.local_only && tool.not_synced.is_none());
        let state = tool.hub.unwrap();
        assert!(access.manage && state.managed && !state.can_rollback);
        assert_eq!(state.version.as_deref(), Some("1"));
        assert!(!detail(run(ToolAssetsRequest::Load { id: id() }).await.unwrap()).publishable);

        // 归 Hub 管之后，停用写到 Hub，本机立即跟上。
        let off = ToolAssetsRequest::SetEnabled { id: id(), enabled: false };
        assert!(!listed(run(off).await.unwrap()).0.unwrap().enabled);
        assert!(!berth_tool_core::plugins::is_enabled("demo"));
        let header = engine.catalog_header(SyncKind::Plugin, "demo").unwrap();
        assert_eq!(header.meta["enabled"], json!(false));

        // 从源码仓库加载的那台：内容不同可以再发布，之后能退回。
        berth_tool_core::shared::detach("demo").unwrap();
        write("2");
        assert!(detail(run(ToolAssetsRequest::Load { id: id() }).await.unwrap()).publishable);
        let (tool, _) = listed(run(ToolAssetsRequest::Publish { id: id() }).await.unwrap());
        assert!(tool.unwrap().hub.unwrap().can_rollback);
        let (tool, _) = listed(run(ToolAssetsRequest::Rollback { id: id() }).await.unwrap());
        assert_eq!(tool.unwrap().version.as_deref(), Some("1"));

        // 撤掉管理权后，共用的改不了；删除由管理设备做，本机缓存跟着没。
        let set_role = |on| hub.store().set_controller(&identity.node_id().to_string(), on);
        set_role(false).unwrap();
        engine.sync_once().await.unwrap();
        assert!(run(ToolAssetsRequest::Remove { id: id() }).await.is_err());
        assert!(package.is_dir());
        set_role(true).unwrap();
        engine.sync_once().await.unwrap();
        let (tool, _) = listed(run(ToolAssetsRequest::Remove { id: id() }).await.unwrap());
        assert!(tool.is_none() && !package.exists());

        // Hub 上有、本机装不了的也列出来，说明原因，打得开详情。
        write("3");
        let manifest = json!({"id": "demo", "version": "3", "engines": {"berth": ">=99"}});
        std::fs::write(package.join("tool.json"), manifest.to_string()).unwrap();
        run(ToolAssetsRequest::Publish { id: id() }).await.unwrap();
        berth_tool_core::shared::remove("demo").unwrap();
        let (tool, _) = listed(run(ToolAssetsRequest::List).await.unwrap());
        let tool = tool.unwrap();
        assert!(!tool.installed);
        assert!(tool.diagnostics[0].message.contains(">=99"));
        assert_eq!(tool.hub.as_ref().unwrap().requires.as_deref(), Some(">=99"));
        assert!(detail(run(ToolAssetsRequest::Load { id: id() }).await.unwrap()).directory.is_empty());

        hub.shutdown().await.unwrap();
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }
    }
}
