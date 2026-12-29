//! `berth tools push|rollback`：组网共用插件的 CLI 适配，逻辑在 `berth_project_core::hub_plugins`。

use std::path::{Path, PathBuf};

use berth_mesh::HubSyncEngine;
use berth_project_core::hub_plugins::{self, HubPluginChange};
use serde_json::json;

use super::lifecycle::{report, TargetArgs};
use super::tool_error;
use crate::{CliError, EXIT_USER_ERROR};

fn package_dir(target: &str) -> Result<PathBuf, String> {
    let path = Path::new(target);
    if path.join("tool.json").is_file() {
        return Ok(path.to_path_buf());
    }
    berth_tool_core::plugins::require_installed(target).map_err(|error| error.to_string())
}

fn with_engine<T>(
    run: impl AsyncFnOnce(&HubSyncEngine) -> Result<T, String>,
) -> Result<T, String> {
    let dir = crate::hub::resolve_client_data_dir(None).map_err(|error| error.message)?;
    let engine = HubSyncEngine::open(&dir, Default::default()).map_err(|error| error.to_string())?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?
        .block_on(run(&engine))
}

fn describe(change: &HubPluginChange) -> String {
    let version = change.version.as_deref().unwrap_or("-");
    let state = if change.unchanged { "already on the Hub" } else { "now on the Hub" };
    format!("{} {version} {state} (revision {})", change.id, change.revision)
}

pub(super) fn push(plugins: &[String], json: bool) -> Result<(), CliError> {
    let changes = (|| {
        // 全部打好包再传：有一个打不成就一个都不传。
        let archives = plugins
            .iter()
            .map(|target| {
                let dir = package_dir(target)?;
                let archive = berth_tool_core::archive::pack(&dir)
                    .map_err(|error| format!("{target}: {error}"))?;
                // 按路径上传的是手头这份，不是哪个来源的版本。
                let origin = berth_tool_core::plugins::origin(target);
                Ok((archive, origin))
            })
            .collect::<Result<Vec<_>, String>>()?;
        with_engine(async |engine| {
            let mut changes = Vec::new();
            for (archive, origin) in archives {
                let change = hub_plugins::publish(engine, &archive, origin)
                    .await
                    .map_err(|error| format!("{}: {error}", archive.id))?;
                if !json {
                    println!("{}", describe(&change));
                }
                changes.push(change);
            }
            Ok(changes)
        })
    })()
    .map_err(|error| tool_error("tools.push", EXIT_USER_ERROR, error, json))?;
    if json {
        report("tools.push", true, json!({ "plugins": changes }), String::new());
    }
    Ok(())
}

pub(super) fn rollback(args: TargetArgs) -> Result<(), CliError> {
    let change = with_engine(async |engine| {
        hub_plugins::rollback(engine, &args.tool)
            .await
            .map_err(|error| error.to_string())
    })
    .map_err(|error| tool_error("tools.rollback", EXIT_USER_ERROR, error, args.json))?;
    report("tools.rollback", args.json, json!({ "plugin": change }), describe(&change));
    Ok(())
}
