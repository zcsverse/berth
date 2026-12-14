//! Runtime bridge command: routes method strings to in-process handlers.
//!
//! Methods:
//! - `task.*` / `group.*` — project tasks and groups
//! - `device.*` — 可 SSH 连接的其他设备（`src/devices.rs`）
//! - `expert.*` — 设置 →「专家」：`catalog` / `save` / `create` / `delete` / `asset`（`berth_tool_core::experts`）；`options`（id 与名字）
//! - `personal.*` — 个人打卡与提醒（`berth_project_core::tasks::personal::hub`）
//! - `system.*` — 本机与 Berth 自身的资源占用（`src/system_resources.rs`）

use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Instant;

use crate::app_error::AppCommandError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeBridgeOperationArgs {
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
    #[serde(default)]
    pub folder_id: Option<i32>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

/// Tagged Runtime bridge operation.
pub async fn runtime_bridge_operation(
    core: &crate::Core,
    args: RuntimeBridgeOperationArgs,
) -> Result<Value, AppCommandError> {
    let db = &core.db;
    let method = args.method.trim().to_string();
    if method.is_empty() {
        return Err(AppCommandError::invalid_input("method is required"));
    }

    {
        let params = args.params.unwrap_or_else(|| json!({}));
        // 方法表只在 `collaboration::call` 一处（未知方法由它报错）。
        if ["task.", "group."]
            .iter()
            .any(|prefix| method.starts_with(prefix))
        {
            let folder_id = args
                .folder_id
                .ok_or_else(|| AppCommandError::invalid_input("folderId is required"))?;
            let folder = crate::commands::folders::get_folder_core(db, folder_id)
                .await
                .map_err(AppCommandError::from)?;
            let project_root = std::path::PathBuf::from(folder.path);
            let started = Instant::now();
            let launch = {
                core.terminals
                    .cli_launch()
                    .map(
                        |(socket, env)| crate::berth_tasks::collaboration::CliLaunch {
                            socket,
                            env,
                        },
                    )
            };
            let outcome = crate::berth_tasks::collaboration::call(
                &method,
                &project_root,
                &params,
                launch,
            )
            .await;
            // 任务、群组的数据都在空间目录里：读过就监视，CLI / Agent 改了界面跟着重读
            if let Ok(dir) = berth_project_core::tasks::berth_dir(&project_root) {
                crate::data_watch::watch(&dir, &format!("space:{folder_id}"));
            }
            return match outcome {
                Ok(result) => Ok(json!({
                    "ok": true,
                    "result": result,
                    "meta": {
                        "binaryPath": "",
                        "binarySource": "embedded-rust",
                        "durationMs": started.elapsed().as_millis(),
                        "method": method,
                    }
                })),
                Err(message) => Ok(json!({
                    "ok": false,
                    "error": {
                        "kind": "berth_tasks",
                        "message": message,
                        "method": method,
                    }
                })),
            };
        }

        // `device.*`、`expert.*`、`personal.*`、`system.*` 是全局的（不属于某个项目），不走下面按项目的分发。
        if ["device.", "expert.", "personal.", "system."]
            .iter()
            .any(|prefix| method.starts_with(prefix))
        {
            let started = Instant::now();
            let outcome = if method.starts_with("system.") {
                // 扫进程表、磁盘是同步 IO
                let method = method.clone();
                tokio::task::spawn_blocking(move || crate::system_resources::dispatch(&method, &params))
                    .await
                    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
            } else if method.starts_with("expert.") {
                // 读写专家目录是同步 IO：不占 async 运行时的工作线程
                let method = method.clone();
                tokio::task::spawn_blocking(move || expert_operation(&method, &params))
                    .await
                    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
            } else if let Some(action) = method.strip_prefix("personal.") {
                // 未入网时引擎读写本机库，入网后读写 Hub（ADR-003）。
                berth_project_core::tasks::personal::hub::run(&core.hub_sync, action, &params).await
            } else {
                let mount_root = core.data_dir.join("remote");
                // 退网前先把知识与待办写回本机库（ADR-003）；正文没补齐时不退网，返回缺失条数，
                // 用户确认后带 `force` 再退。
                let write_back = if method == "device.meshLeave" {
                    let force = params["force"].as_bool() == Some(true);
                    core.hub_sync.write_back_before_leave(force).await
                } else {
                    Ok(0)
                };
                let res = match write_back {
                    Err(berth_mesh::HubSyncClientError::MissingBodies(missing)) => {
                        Ok(json!({ "joined": true, "missing": missing }))
                    }
                    Err(err) => Err(err.to_string()),
                    Ok(_) => {
                        crate::devices::dispatch(db, &core.emitter, &mount_root, &method, &params)
                            .await
                    }
                };
                // 入网 / 退网 / 同步同网设备后先同步刷新会话代次（立即取消旧流并清理旧域缓存），
                // 再唤醒单一后台循环串行追平，避免并发竞态。
                if res.is_ok()
                    && matches!(
                        method.as_str(),
                        "device.meshJoin" | "device.meshLeave" | "device.meshSync"
                    )
                {
                    let _ = core.hub_sync.reload_membership();
                    core.hub_sync.notify_refresh();
                }
                res
            };
            return Ok(match outcome {
                Ok(result) => json!({
                    "ok": true,
                    "result": result,
                    "meta": {
                        "binaryPath": "",
                        "binarySource": "embedded-rust",
                        "durationMs": started.elapsed().as_millis(),
                        "method": method,
                    }
                }),
                Err(message) => json!({
                    "ok": false,
                    "error": { "kind": "knowledge", "message": message, "method": method }
                }),
            });
        }

        // 项目成员：ls 与 `berth project . member ls` 同一实现。GUI 用 ls 读
        // 未加入的 worktree，检出（含失效 / 临时）走 `list_project_members`；join|move|main 只有 GUI 用。
        if let Some(action) = method.strip_prefix("project.member.") {
            let folder_id = args
                .folder_id
                .ok_or_else(|| AppCommandError::invalid_input("folderId is required"))?;
            let started = Instant::now();
            let outcome = project_member(db, folder_id, action, &params).await;
            // 空间成员加入、移动或切换主目录成功后，异步幂等同步到 Hub 空间地址簿。
            if outcome.is_ok() && matches!(action, "join" | "move" | "main") {
                crate::commands::hub_sync::schedule_local_device_projects_reconcile(core);
            }
            return Ok(match outcome {
                Ok(result) => json!({
                    "ok": true,
                    "result": result,
                    "meta": {
                        "binaryPath": "",
                        "binarySource": "embedded-rust",
                        "durationMs": started.elapsed().as_millis(),
                        "method": method,
                    }
                }),
                Err(message) => json!({
                    "ok": false,
                    "error": { "kind": "project", "message": message, "method": method }
                }),
            });
        }

    }

    Ok(json!({
        "ok": false,
        "error": {
            "kind": "unknown",
            "message": format!("unknown runtime bridge method: {method}"),
            "method": method,
        }
    }))
}

/// `expert.*`：全局（不属于某个项目），读写 `$BERTH_HOME/experts`。
/// `project.member.*`，`folder_id` 是项目里的成员：
/// - `ls` 成员视图
/// - `join` 把 git 发现的检出（`path`）加入本项目
/// - `move` 把这个成员改挂到 `project`（项目 id）；`main` 设它为主成员
async fn project_member(
    db: &crate::db::AppDatabase,
    folder_id: i32,
    action: &str,
    params: &Value,
) -> Result<Value, String> {
    use berth_project_core::service::folder_service;
    let folder = crate::commands::folders::get_folder_core(db, folder_id)
        .await
        .map_err(|error| error.to_string())?;
    let project = match folder.project_id {
        Some(id) => folder_service::get_project(&db.conn, id)
            .await
            .map_err(|error| error.to_string())?,
        None => None,
    }
    .ok_or_else(|| format!("{} is not in a project", folder.path))?;
    let path = params["path"].as_str().unwrap_or_default();
    match action {
        "ls" => folder_service::project_view(&db.conn, &project)
            .await
            .map_err(|error| error.to_string())
            .and_then(|view| serde_json::to_value(view).map_err(|error| error.to_string())),
        "join" => folder_service::add_folder_to_project(&db.conn, path, project.id)
            .await
            .map(|entry| json!({ "folderId": entry.id }))
            .map_err(|error| error.to_string()),
        "move" => {
            let target = params["project"]
                .as_i64()
                .and_then(|id| i32::try_from(id).ok())
                .ok_or_else(|| "project is required".to_string())?;
            folder_service::get_project(&db.conn, target)
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("project {target} not found"))?;
            folder_service::add_folder_to_project(&db.conn, &folder.path, target)
                .await
                .map(|entry| json!({ "folderId": entry.id }))
                .map_err(|error| error.to_string())
        }
        "main" => folder_service::set_main_member(&db.conn, folder.id)
            .await
            .map(|()| json!({}))
            .map_err(|error| error.to_string()),
        _ => Err(format!("unknown method project.member.{action}")),
    }
}

fn expert_operation(method: &str, params: &Value) -> Result<Value, String> {
    use berth_tool_core::experts;
    let home = crate::platform::paths::berth_home_dir();
    let id = params["id"].as_str().unwrap_or_default();
    match method {
        "expert.catalog" => experts::catalog(&home),
        // 只要 id 与名字（群组「添加专家」下拉）：不像 catalog 那样读提示词正文与技能
        "expert.options" => crate::commands::launchbar::expert_options()
            .map(Value::from)
            .map_err(|error| error.to_string()),
        "expert.save" => {
            let expert = serde_json::from_value(params["expert"].clone())
                .map_err(|error| format!("专家无效：{error}"))?;
            experts::save(
                &home,
                id,
                &expert,
                params["promptText"].as_str(),
                params["modified"].as_u64(),
            )
            .map(|()| Value::Null)
        }
        "expert.asset" => {
            experts::asset(&home, params["kind"].as_str().unwrap_or_default(), id).map(Value::from)
        }
        "expert.memoryList" => experts::memory_list(&home, id),
        "expert.memorySave" => experts::memory_save(
            &home,
            id,
            params["name"].as_str().unwrap_or_default(),
            params["description"].as_str().unwrap_or_default(),
            params["body"].as_str().unwrap_or_default(),
        )
        .map(|()| Value::Null),
        "expert.memoryDelete" => {
            experts::memory_delete(&home, id, params["name"].as_str().unwrap_or_default()).map(|()| Value::Null)
        }
        "expert.create" => {
            experts::create(&home, id, params["name"].as_str().unwrap_or(id)).map(|()| Value::Null)
        }
        "expert.delete" => experts::delete(&home, id).map(|()| Value::Null),
        // 任意终端的启动清单（`$BERTH_HOME/run/launches`）
        "expert.launch" => experts::latest_launch(&home, params["target"].as_str().unwrap_or_default()),
        // 插件可选的 inspect 钩子：核对这份清单的声明与实际，按需运行
        "expert.inspect" => {
            let manifest = experts::latest_launch(&home, params["target"].as_str().unwrap_or_default())?;
            berth_plugin_api::agent::inspect(&home, &manifest, Box::new(|| Value::Null))
        }
        _ => Err(format!("Unsupported expert operation: {method}")),
    }
}



/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        runtime_bridge_operation(core, args: RuntimeBridgeOperationArgs) => runtime_bridge_operation(&core, args);
    }
}
