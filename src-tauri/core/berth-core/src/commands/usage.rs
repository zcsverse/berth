//! 账号用量与余额命令(见 `model_provider::usage` / `model_provider::balance`)。
//!
//! 统一入口:设置页与状态栏共用后端 `usage` 缓存与 `provider-usage:updated` 事件，
//! 一处刷新全端同步，带 TTL 与 429 冷却退避。

use crate::app_error::AppCommandError;
use crate::event_bridge::emit_event;
use crate::model_provider::usage::{UsageState, EVENT_PROVIDER_USAGE_UPDATED};

/// 聚合读取所有工具资产用量 + 已开启 `showInStatusBar` 的 API 服务商余额。
/// 坏声明/网络失败都折叠为对应状态(见 `usage::read_all_with_providers`),不 reject。
/// 每完成一条新鲜拉取就立即广播 `provider-usage:updated`，避免慢项阻塞整条状态栏。
pub async fn read_account_usage(
    core: &crate::Core,
    force: Option<bool>,
) -> Result<Vec<UsageState>, AppCommandError> {
    let db = &core.db;
    let emitter = core.emitter.clone();
    Ok(
        crate::model_provider::usage::read_all_with_providers(
            Some(&db.conn),
            force.unwrap_or(false),
            Some(&emitter),
        )
        .await,
    )
}

/// 按档案 api_url 匹配站点模板查余额(见 `balance`)。
/// 若传入 `provider_id`，同步写入统一缓存并推送事件，状态栏立即更新。
pub async fn fetch_provider_balance(
    core: &crate::Core,
    api_url: String,
    api_key: String,
    provider_id: Option<i32>,
    provider_name: Option<String>,
) -> Result<UsageState, AppCommandError> {
    let mut state = crate::model_provider::balance::query(&api_url, &api_key)
        .await
        .map_err(AppCommandError::task_execution_failed)?;
    if let Some(id) = provider_id {
        let key = format!("provider:{id}");
        state.subject = key.clone();
        state.provider_id = Some(id);
        if let Some(name) = provider_name.filter(|s| !s.trim().is_empty()) {
            state.label = Some(name);
        }
        let merged = crate::model_provider::usage::cache_put(&key, state, None);
        let emitter = core.emitter.clone();
        emit_event(&emitter, EVENT_PROVIDER_USAGE_UPDATED, &merged);
        return Ok(merged);
    }
    Ok(state)
}

/// 按 Agent 类型查询账户配额与用量；查完同步更新缓存并广播事件。
pub async fn fetch_official_account_usage(
    core: &crate::Core,
    agent_type: String,
) -> Result<UsageState, AppCommandError> {
    let state = crate::model_provider::usage::read_for_agent(&agent_type)
        .await
        .map_err(AppCommandError::task_execution_failed)?;
    let emitter = core.emitter.clone();
    emit_event(&emitter, EVENT_PROVIDER_USAGE_UPDATED, &state);
    Ok(state)
}

/// 切换订阅类账号用量在状态栏的可见性，并通知状态栏立即刷新。
pub async fn set_usage_visibility(
    core: &crate::Core,
    subject: String,
    visible: bool,
) -> Result<(), AppCommandError> {
    crate::model_provider::usage::set_subject_visible(&subject, visible)
        .map_err(AppCommandError::invalid_input)?;
    let emitter = core.emitter.clone();
    emit_event(&emitter, "provider-usage:changed", &subject);
    Ok(())
}

/// 按服务商 / 订阅标识与时间窗口（近 `days` 天）聚合查询 Token 用量。
pub async fn read_provider_token_usage(
    core: &crate::Core,
    provider_key: String,
    days: Option<u32>,
) -> Result<crate::model_provider::telemetry::ProviderTokenUsageReport, AppCommandError> {
    let db = &core.db;
    crate::model_provider::telemetry::query_usage(
        &db.conn,
        &provider_key,
        days.unwrap_or(14),
    )
    .await
    .map_err(AppCommandError::task_execution_failed)
}

/// 声明式登录凭证卡（不落库）：每条 = 一个 Agent 的一个登录来源。
pub async fn list_login_cards() -> Result<Vec<crate::model_provider::login::LoginEntry>, AppCommandError> {
    Ok(
        tokio::task::spawn_blocking(crate::model_provider::login::list_entries)
            .await
            .unwrap_or_default(),
    )
}

/// 按登录声明读模型（本地文件或包内脚本；不联网、不读 token），并入用户预选项。
pub async fn fetch_login_models(
    agent_id: String,
    login_id: String,
) -> Result<crate::model_provider::login::LoginModels, AppCommandError> {
    crate::model_provider::login::fetch_models(&agent_id, &login_id)
        .await
        .map_err(AppCommandError::invalid_input)
}

/// 覆盖保存某个登录的预选模型（工具包 `login-presets.json`，不落库、不含凭证）。
pub async fn save_login_presets(
    agent_id: String,
    login_id: String,
    models: Vec<crate::model_provider::login::LoginModel>,
) -> Result<(), AppCommandError> {
    crate::model_provider::login::save_presets(&agent_id, &login_id, models)
        .map_err(AppCommandError::invalid_input)
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        read_account_usage(core, force: Option<bool>) => read_account_usage(&core, force);
        fetch_provider_balance(core, api_url: String, api_key: String, provider_id: Option<i32>, provider_name: Option<String>) => fetch_provider_balance(&core, api_url, api_key, provider_id, provider_name);
        fetch_official_account_usage(core, agent_type: String) => fetch_official_account_usage(&core, agent_type);
        set_usage_visibility(core, subject: String, visible: bool) => set_usage_visibility(&core, subject, visible);
        read_provider_token_usage(core, provider_key: String, days: Option<u32>) => read_provider_token_usage(&core, provider_key, days);
        list_login_cards(core) => list_login_cards();
        fetch_login_models(core, agent_id: String, login_id: String) => fetch_login_models(agent_id, login_id);
        save_login_presets(core, agent_id: String, login_id: String, models: Vec<crate::model_provider::login::LoginModel>) => save_login_presets(agent_id, login_id, models);
    }
}
