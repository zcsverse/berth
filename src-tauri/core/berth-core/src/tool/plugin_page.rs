//! 插件页面资源与清单：桌面 `berth-plugin` 协议、远程访问与插件命令共用。

use serde_json::Value;

use crate::app_error::AppCommandError;

/// 启用插件的 tool.json（已归一）；停用或不存在报错。
pub fn manifest(plugin: &str) -> Result<Value, AppCommandError> {
    berth_tool_core::plugins::ensure_enabled(plugin)
        .map_err(|error| AppCommandError::invalid_input(error.to_string()))?;
    crate::tool::asset_repository::load_tool_asset(plugin)?
        .map(|asset| asset.raw().clone())
        .ok_or_else(|| AppCommandError::not_found(format!("plugin {plugin} is not installed")))
}

/// 页面资源 `/<插件>/<包内路径>`（百分号编码）：桌面 `berth-plugin` 协议与远程访问共用。
/// 停用或不存在的插件、声明的页面目录以外的路径都报错。
pub fn page_asset(path: &str, origin: &str) -> Result<berth_plugin_api::page::Asset, String> {
    let path = urlencoding::decode(path).map_err(|error| error.to_string())?;
    let (plugin, rest) = path
        .trim_start_matches('/')
        .split_once('/')
        .ok_or_else(|| format!("{path}: expected /<plugin>/<path>"))?;
    let raw = manifest(plugin).map_err(|error| error.to_string())?;
    let pages: Vec<String> = berth_tool_core::views::parse(&raw)
        .0
        .into_iter()
        .filter_map(|view| match view.source {
            berth_tool_core::views::Source::Page(page) => Some(page),
            berth_tool_core::views::Source::Script(_) => None,
        })
        .chain(berth_tool_core::editors::parse(&raw).0.into_iter().map(|editor| editor.page))
        .chain(berth_tool_core::settings::parse(&raw).0.and_then(|spec| spec.page))
        .collect();
    let allow_external_images = raw["permissions"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some("network")));
    let package = crate::tool::asset_repository::tool_package_dir(plugin)
        .map_err(|error| error.to_string())?;
    berth_plugin_api::page::asset(&package, &pages, rest, origin, allow_external_images)
}
