//! Runtime bridge command: routes method strings to in-process handlers.
//!
//! Methods:
//! - `task.*` / `group.*` — project tasks and groups
//! - `device.*` — 可 SSH 连接的其他设备（`src/devices.rs`）
//! - `expert.*` — 设置 →「专家」：`catalog` / `save` / `create` / `delete` / `asset`（`berth_tool_core::experts`）；`options`（id 与名字）
//! - `personal.*` — 个人打卡与提醒（`berth_project_core::tasks::personal::hub`）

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
        // `group.*` 在未传 `folderId` 或 `params.scope == "global"` 时自动路由到全局线程空间（`core.data_dir/global/threads/`）。
        if ["task.", "group."]
            .iter()
            .any(|prefix| method.starts_with(prefix))
        {
            let is_global_group = method.starts_with("group.")
                && (args.folder_id.is_none()
                    || params.get("scope").and_then(Value::as_str) == Some("global"));
            let (project_root, watch_topic) = if is_global_group {
                let root = berth_project_core::tasks::global_experts::ensure_global_threads_dir(
                    &core.data_dir,
                )
                .map_err(|error| AppCommandError::task_execution_failed(error.message))?;
                (root, "global:threads".to_owned())
            } else {
                let folder_id = args
                    .folder_id
                    .ok_or_else(|| AppCommandError::invalid_input("folderId is required"))?;
                let folder = crate::commands::folders::get_folder_core(db, folder_id)
                    .await
                    .map_err(AppCommandError::from)?;
                (std::path::PathBuf::from(folder.path), format!("space:{folder_id}"))
            };
            // 全局线程创建时未传 cwd，自动使用用户的 globalDefaultDir（默认 $HOME），绝不落到内部账本目录。
            let mut call_params = params.clone();
            if is_global_group && method == "group.create" {
                let has_cwd = call_params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                if !has_cwd {
                    let (_, default_dir) =
                        crate::commands::system_settings::load_global_default_dir(&core.db.conn)
                            .await;
                    if let Some(obj) = call_params.as_object_mut() {
                        obj.insert("cwd".into(), json!(default_dir.to_string_lossy()));
                    }
                }
            }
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
                &call_params,
                launch,
            )
            .await;
            // 任务、群组的数据都在空间目录里：读过就监视，CLI / Agent 改了界面跟着重读
            if let Ok(dir) = berth_project_core::tasks::berth_dir(&project_root) {
                crate::data_watch::watch(&dir, &watch_topic);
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

        // `device.*`、`expert.*`、`personal.*` 是全局的（不属于某个项目），不走下面按项目的分发。
        if ["device.", "expert.", "personal."]
            .iter()
            .any(|prefix| method.starts_with(prefix))
        {
            let started = Instant::now();
            let outcome = if method.starts_with("expert.") {
                if matches!(
                    method.as_str(),
                    "expert.runtimeList"
                        | "expert.runtimeSave"
                        | "expert.runtimeClearLocal"
                        | "expert.runtimePromoteToGlobal"
                        | "expert.globalDefaultDirGet"
                        | "expert.globalDefaultDirSet"
                        | "expert.devices"
                ) {
                    expert_global_operation(core, &method, &params, args.folder_id).await
                } else {
                    // 读写专家目录是同步 IO：不占 async 运行时的工作线程
                    let method = method.clone();
                    tokio::task::spawn_blocking(move || expert_operation(&method, &params))
                        .await
                        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
                }
            } else if let Some(action) = method.strip_prefix("personal.") {
                // 开启定时若未显式指定 device_id，默认填入当前本机稳定 NodeId，防止多设备重复触发。
                let mut patched_params = params.clone();
                if matches!(action, "add" | "create" | "update") {
                    inject_default_schedule_device(core, &mut patched_params);
                }
                // 未入网时引擎读写本机库，入网后读写 Hub（ADR-003）。
                let result = berth_project_core::tasks::personal::hub::run(
                    &core.hub_sync,
                    action,
                    &patched_params,
                )
                .await;
                // 写入变更后立即唤醒调度器重算定时待办的下次触发时间。
                if result.is_ok() && !matches!(action, "list" | "get" | "read") {
                    crate::commands::automations::SCHEDULER_WAKE.notify_one();
                }
                result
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

/// 获取本机稳定设备 ID（优先 Hub `node_id`，未入网时从 `data_dir` 持久化稳定 ID）与设备名。
pub(crate) fn local_device_identity(core: &crate::Core) -> (String, String) {
    let status = core.hub_sync.status();
    let id = status.node_id.unwrap_or_else(|| {
        let path = core.data_dir.join("local-device-id");
        if let Ok(existing) = std::fs::read_to_string(&path) {
            let trimmed = existing.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
        let fresh = format!("local-{}", uuid::Uuid::new_v4());
        let _ = std::fs::write(&path, &fresh);
        fresh
    });
    let name = std::env::var("HOSTNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "This Device".to_owned());
    (id, name)
}

/// 开启定时且未指定 `device_id` 时，默认绑定本机 `NodeId` 与设备名，避免多设备重复执行。
fn inject_default_schedule_device(core: &crate::Core, params: &mut Value) {
    let Some(sched) = params.get_mut("schedule").and_then(Value::as_object_mut) else {
        return;
    };
    let enabled = sched
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        return;
    }
    let has_device = sched
        .get("device_id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_device {
        let (local_id, local_name) = local_device_identity(core);
        sched.insert("device_id".into(), json!(local_id));
        if !sched
            .get("device_name")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            sched.insert("device_name".into(), json!(local_name));
        }
    }
}

/// 全局专家运行配置、本机覆盖、全局默认目录与执行设备列表操作。
async fn expert_global_operation(
    core: &crate::Core,
    method: &str,
    params: &Value,
    folder_id: Option<i32>,
) -> Result<Value, String> {
    use berth_project_core::tasks::global_experts::{
        self, ExpertRuntimeConfig,
    };

    let home = crate::platform::paths::berth_home_dir();
    let app_data_dir = core.data_dir.clone();

    match method {
        "expert.globalDefaultDirGet" => {
            let (configured, resolved) =
                crate::commands::system_settings::load_global_default_dir(&core.db.conn).await;
            Ok(json!({
                "configured": configured,
                "resolved": resolved.to_string_lossy(),
            }))
        }
        "expert.globalDefaultDirSet" => {
            let dir = params.get("dir").and_then(Value::as_str);
            let (configured, resolved) =
                crate::commands::system_settings::save_global_default_dir(&core.db.conn, dir)
                    .await
                    .map_err(|e| e.to_string())?;
            Ok(json!({
                "configured": configured,
                "resolved": resolved.to_string_lossy(),
            }))
        }
        "expert.devices" => {
            let (local_id, local_name) = local_device_identity(core);
            let mut devices = vec![json!({
                "id": local_id,
                "name": local_name,
                "isLocal": true,
                "online": true,
            })];
            let mount_root = core.data_dir.join("remote");
            if let Ok(list) = crate::devices::dispatch(
                &core.db,
                &core.emitter,
                &mount_root,
                "device.list",
                &json!({}),
            )
            .await
            {
                for item in list.as_array().into_iter().flatten() {
                    let target = item
                        .get("target")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if let Some(node_id) = berth_mesh::parse_mesh_target(target) {
                        let id_str = node_id.to_string();
                        if id_str == local_id {
                            continue;
                        }
                        let name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or(&id_str);
                        let online = item
                            .pointer("/node/status")
                            .and_then(Value::as_str)
                            .is_some_and(|s| s == "online" || s == "connected");
                        devices.push(json!({
                            "id": id_str,
                            "name": name,
                            "isLocal": false,
                            "online": online,
                        }));
                    }
                }
            }
            Ok(json!({
                "localDeviceId": local_id,
                "localDeviceName": local_name,
                "devices": devices,
            }))
        }
        "expert.runtimeList" => {
            let target_folder_id = params
                .get("folderId")
                .and_then(Value::as_i64)
                .map(|v| v as i32)
                .or(folder_id);
            let project_configs = if let Some(fid) = target_folder_id {
                let folder = crate::commands::folders::get_folder_core(&core.db, fid)
                    .await
                    .map_err(|e| e.to_string())?;
                let root = std::path::PathBuf::from(folder.path);
                berth_project_core::tasks::group::expert_configs(&root)
                    .unwrap_or_default()
            } else {
                serde_json::Map::new()
            };

            let all = berth_tool_core::paths::experts(&home)?;
            let rows: Vec<Value> = all
                .into_iter()
                .map(|(id, name)| {
                    let resolved = global_experts::resolve_expert_runtime(
                        &home,
                        &app_data_dir,
                        &id,
                        project_configs.get(&id),
                    );
                    json!({
                        "id": id,
                        "name": name,
                        "config": resolved.effective,
                        "source": resolved.source,
                        "globalConfig": resolved.global_config,
                        "localOverride": resolved.local_override,
                        "projectOverride": resolved.project_override,
                    })
                })
                .collect();
            Ok(json!({ "experts": rows }))
        }
        "expert.runtimeSave" => {
            let expert_id = params
                .get("expert")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("expert is required")?;
            let scope = params
                .get("scope")
                .and_then(Value::as_str)
                .unwrap_or("global");

            let mut rt = ExpertRuntimeConfig {
                agent: params
                    .get("agent")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                inputs: params
                    .get("inputs")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default(),
                provider: params.get("provider").and_then(Value::as_i64),
                model: params
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                default_target: params
                    .get("defaultTarget")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()))
                    .transpose()
                    .map_err(|e| format!("Invalid defaultTarget: {e}"))?,
                extra: serde_json::Map::new(),
            };

            // 若指定了 agent，自动补齐该工具 launchbar 声明的专家输入键（不按 Agent id 分支）
            if let Some(ref agent) = rt.agent {
                if let Some(key) = berth_tool_core::paths::expert_input(
                    &berth_tool_core::paths::tools_root().join(agent),
                ) {
                    rt.inputs.insert(key, json!(expert_id));
                }
            }

            match scope {
                "global" => {
                    global_experts::write_global_runtime(&home, expert_id, Some(&rt))
                        .map_err(|e| e.message)?;
                }
                "local" => {
                    global_experts::write_local_override(&app_data_dir, expert_id, Some(&rt))
                        .map_err(|e| e.message)?;
                }
                "project" => {
                    let fid = params
                        .get("folderId")
                        .and_then(Value::as_i64)
                        .map(|v| v as i32)
                        .or(folder_id)
                        .ok_or("folderId is required for project scope")?;
                    let folder = crate::commands::folders::get_folder_core(&core.db, fid)
                        .await
                        .map_err(|e| e.to_string())?;
                    let root = std::path::PathBuf::from(folder.path);
                    let val = serde_json::to_value(&rt).map_err(|e| e.to_string())?;
                    berth_project_core::tasks::group::set_expert_config(
                        &root,
                        expert_id,
                        Some(val),
                    )
                    .map_err(|e| e.message)?;
                }
                other => return Err(format!("Invalid scope `{other}`: expected global | local | project")),
            }

            let resolved =
                global_experts::resolve_expert_runtime(&home, &app_data_dir, expert_id, None);
            Ok(json!({
                "expert": expert_id,
                "scope": scope,
                "config": resolved.effective,
                "source": resolved.source,
                "globalConfig": resolved.global_config,
                "localOverride": resolved.local_override,
            }))
        }
        "expert.runtimeClearLocal" => {
            let expert_id = params
                .get("expert")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("expert is required")?;
            global_experts::write_local_override(&app_data_dir, expert_id, None)
                .map_err(|e| e.message)?;
            let resolved =
                global_experts::resolve_expert_runtime(&home, &app_data_dir, expert_id, None);
            Ok(json!({
                "expert": expert_id,
                "config": resolved.effective,
                "source": resolved.source,
                "globalConfig": resolved.global_config,
                "localOverride": resolved.local_override,
            }))
        }
        "expert.runtimePromoteToGlobal" => {
            let expert_id = params
                .get("expert")
                .or_else(|| params.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("expert is required")?;
            let fid = params
                .get("folderId")
                .and_then(Value::as_i64)
                .map(|v| v as i32)
                .or(folder_id)
                .ok_or("folderId is required")?;
            let folder = crate::commands::folders::get_folder_core(&core.db, fid)
                .await
                .map_err(|e| e.to_string())?;
            let root = std::path::PathBuf::from(folder.path);
            let proj_configs = berth_project_core::tasks::group::expert_configs(&root)
                .map_err(|e| e.message)?;
            let proj_val = proj_configs
                .get(expert_id)
                .ok_or_else(|| format!("No project override found for expert `{expert_id}`"))?;
            let rt: ExpertRuntimeConfig = serde_json::from_value(proj_val.clone())
                .map_err(|e| format!("Invalid project expert config: {e}"))?;
            global_experts::write_global_runtime(&home, expert_id, Some(&rt))
                .map_err(|e| e.message)?;
            let resolved = global_experts::resolve_expert_runtime(
                &home,
                &app_data_dir,
                expert_id,
                Some(proj_val),
            );
            Ok(json!({
                "expert": expert_id,
                "config": resolved.effective,
                "source": resolved.source,
                "globalConfig": resolved.global_config,
                "localOverride": resolved.local_override,
                "projectOverride": resolved.project_override,
            }))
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
