//! 模型服务商注入(启动链路的核心):把选中的 provider 档案写成一次性启动档案,
//! 以 `--berth-provider <文件>` 交给 Agent 的 launch.js。
//!
//! 数据流：`tools/<id>/tool.json` 声明 × 当次 `terminal_create`
//! 载荷(provider_id/model_id) × overlay/档案 → 启动档案文件。
//! spawn 只信当次载荷，不读 `agent_setting`。官方 kind 不注入。
//! 档案解析与写文件在 `berth_tool_core::provider_injection`，档案读取在
//! `berth_project_core::service::model_provider_launch`，CLI 走同一实现；
//! 本模块只接 GUI 的 本地凭据文件（含旧明文迁移）。

use sea_orm::DatabaseConnection;

use crate::app_error::AppCommandError;
use crate::tool::profile::load_agent_profile;
use berth_project_core::service::model_provider_launch;
use berth_tool_core::provider_injection::{self, ProviderProfile, ProxyRoute};

/// 启动注入：只信当次 `provider_id` / `model_id` / `group`（启动栏选中的分组）。
/// 自定义服务商写入一次性启动档案；同时在本机遥测端点监听时附加 `--berth-telemetry-*`（不进环境，不阻塞启动）。
pub async fn resolve_for_launch(
    conn: &DatabaseConnection,
    agent_id: &str,
    provider_id: Option<i32>,
    model_id: Option<&str>,
    group: Option<&str>,
) -> Result<Vec<String>, AppCommandError> {
    let mut args = Vec::new();
    if let Some(provider_id) = provider_id {
        if let Some(profile) = load_agent_profile(agent_id)? {
            if let (Some(spec), Some(project_type)) =
                (profile.provider_injection, profile.project_type.as_deref())
            {
                if let Some(mut launch_profile) = launch_profile(
                    conn,
                    provider_id,
                    project_type,
                    spec.apis.as_deref(),
                    model_id,
                    group,
                    has_declared_telemetry(agent_id),
                )
                .await?
                {
                    launch_profile.id = Some(provider_id.into());
                    args.extend(
                        provider_injection::write_launch_profile(&launch_profile)
                            .map_err(AppCommandError::configuration_invalid)?,
                    );
                }
            }
        }
    }
    args.extend(telemetry_launch_args(agent_id, provider_id).await);
    Ok(args)
}

/// 组装会话级 OTLP 遥测参数：本机监听就绪且能确定服务商/订阅归属时附加，失败静默跳过不挡启动。
async fn telemetry_launch_args(agent_id: &str, provider_id: Option<i32>) -> Vec<String> {
    let port = super::proxy::port();
    if !berth_provider_proxy::is_listening(port) {
        return Vec::new();
    }
    let provider_key = match provider_id {
        Some(id) => format!("provider:{id}"),
        None => {
            let Some(login_id) = default_login_id(agent_id) else {
                return Vec::new();
            };
            format!("login:{login_id}")
        }
    };
    let Ok(token) = super::proxy::token().await else {
        return Vec::new();
    };
    vec![
        "--berth-telemetry-endpoint".to_string(),
        berth_provider_proxy::telemetry_logs_url(port),
        "--berth-telemetry-token".to_string(),
        token,
        "--berth-telemetry-provider".to_string(),
        provider_key,
    ]
}

/// 读取工具包声明的首个登录 id（如 codex → `chatgpt`），不认品牌名。
fn default_login_id(agent_id: &str) -> Option<String> {
    let asset = crate::tool::asset_repository::load_tool_asset(agent_id)
        .ok()
        .flatten()?;
    asset
        .agent_extension()?
        .get("logins")?
        .as_array()?
        .first()?
        .get("id")?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 工具包是否已声明自带遥测（OTLP / 扩展）：已声明时代理跳过旁路记账，避免重复计数。
fn has_declared_telemetry(agent_id: &str) -> bool {
    crate::tool::asset_repository::load_tool_asset(agent_id)
        .ok()
        .flatten()
        .and_then(|asset| asset.agent_extension().cloned())
        .is_some_and(|ext| ext.get("telemetry").is_some())
}

/// 服务商档案 → 启动档案（各模型选定的接口与端点、各端点的地址与 Key，经代理时为代理地址）。
/// 官方档案或找不到为 `None`。`agent_type` 决定叠加哪个 Agent 的模型清单；Berth 群成员也用它。
#[allow(clippy::too_many_arguments)]
pub async fn launch_profile(
    conn: &DatabaseConnection,
    provider_id: i32,
    agent_type: &str,
    apis: Option<&[String]>,
    model_id: Option<&str>,
    group: Option<&str>,
    skip_proxy_tap: bool,
) -> Result<Option<provider_injection::LaunchProfile>, AppCommandError> {
    let Some(launch) = model_provider_launch::load(conn, provider_id, agent_type)
        .await
        .map_err(AppCommandError::from)?
    else {
        return Ok(None);
    };
    let provider = &launch.provider;
    let api_key = crate::model_provider::secrets::load_api_key(conn, provider)
        .await
        .map_err(AppCommandError::from)?;
    let discovery = crate::model_provider::secrets::load_discovery(conn, provider)
        .await
        .map_err(AppCommandError::from)?;
    let proxy = if provider_injection::via_proxy(discovery.as_deref()) {
        let port = super::proxy::port();
        if !berth_provider_proxy::is_listening(port) {
            return Err(AppCommandError::configuration_invalid(format!(
                "Provider \"{}\" is set to use the Berth proxy, but nothing listens on 127.0.0.1:{port}",
                provider.name
            )));
        }
        let token = super::proxy::token()
            .await
            .map_err(AppCommandError::configuration_invalid)?;
        let base_url = if skip_proxy_tap {
            berth_provider_proxy::provider_base_url_no_tap(port, provider_id)
        } else {
            berth_provider_proxy::provider_base_url(port, provider_id)
        };
        Some((base_url, token))
    } else {
        None
    };
    let launch_profile = provider_injection::launch_profile(
        &ProviderProfile {
            name: &provider.name,
            api_url: &provider.api_url,
            api_key: &api_key,
            discovery: discovery.as_deref(),
            overlay_models: launch.overlay_models.as_deref(),
            directory_models: provider.model.as_deref(),
            proxy: proxy
                .as_ref()
                .map(|(base_url, token)| ProxyRoute { base_url, token }),
            group,
        },
        apis,
        model_id,
    )
    .map_err(AppCommandError::configuration_invalid)?;
    Ok(Some(launch_profile))
}
