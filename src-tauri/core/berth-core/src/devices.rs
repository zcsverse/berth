//! 设备：可通过 SSH 连接的其他机器（runtime bridge `device.*`）。
//!
//! Berth 只记「名称 → SSH 目标」。网络由 Tailscale / 局域网等负责，登录细节由 OpenSSH
//! （`~/.ssh/config`、密钥）负责；连得上与否以一次 `ssh … true` 为准。
//! 对方装了 berth 即为节点设备（见下）；没装的只能开 SSH 终端，装上后重新检测即成为节点设备。
//!
//! - `device.list` → `[{ id, name, target, localDir, node, shown }]`；`localDir`（`remote/<id>`）是从设备打开的
//!   SSH 终端的起始目录，前端据此把终端归到设备下；`shown` 是挑到侧栏的对方项目（主成员路径）
//! - `device.show { deviceId, path, shown }` → 新的 `shown`（存 `<数据目录>/devices/<id>/shown.json`）
//! - `device.local` → `{ host, os, arch }`：本机，项目列表与设备面板把它当一台设备显示
//! - `device.check { target, deviceId? }` → `{ ok, message }`
//! - `device.add { name, target }` → 先测连接，连得上才保存
//! - `device.remove { id }`
//! - `device.candidates` → `~/.ssh/config` 里尚未添加的 Host 别名
//! - `device.ensureKey` → `{ publicKey }`：本机没有 SSH 密钥就生成一把（配置免密登录用）
//!
//! 节点设备：添加 / 检查设备时探测到对方装了 berth（路径记在 `<数据目录>/devices/<id>/node.json`），
//! 即经一条节点连接（`ssh <目标> berth node stdio`）操作对方，不挂载。这一条连接承载全部往来：
//! 概览等请求、到对方 GUI 的隧道（终端专线插队、命令线普通、大块只用空闲带宽）、文件传输（只用空闲
//! 带宽），由会话按优先级与时延统一调度；分成多条 SSH 反而互相抢链路（任务 11-01-device-window S3 实测）。
//! 连接按需建立、常驻到设备删除，心跳与重连在 `berth_node::client`。
//!
//! - `device.list` / `device.add` / `device.check` 每台设备带 `node: { berth, status } | null`；
//!   `status` 是这条连接的状态（未建立时为 `null`）
//! - `device.node { deviceId }` → `{ status, overview }`：`overview` 是磁盘缓存里的上次设备概览（没有为
//!   `null`），同时后台取最新的，取到后写缓存并发 `device://node { deviceId, overview | error }`
//! - `device.connect { deviceId }` → `{ port }`：到对方 GUI 的本机回环端口（[`workspace`]），对方项目的
//!   调用经它发出；对方 GUI 未运行报 `device.windowUnavailable`，版本过旧报 `device.berthOutdated`，
//!   隧道不通报 `device.notConnected`。判定记入可达状态（见下）；已判定可用且隧道无故障时直接回端口
//! - `device.request { deviceId, request }` → 节点请求的转发（`request` 即 `berth_node::api::Request` 的
//!   JSON，前端只用浏览目录、添加项目）：成功 `{ result }`，节点报错 `{ error: { kind, message, detail? } }`
//! - `device.transfer { deviceId, source, dest }` → `{ id }`：把本机文件 `source` 传到对方 `dest`（绝对路径），
//!   同一条节点连接、只用空闲带宽（分块、断点续传、传完对方校验哈希，见 `berth_node::transfer`）；
//!   进度与结果发 `device://transfer { id, deviceId, source, dest, sent, total, state, error? }`，
//!   `state` 为 `running` / `done` / `failed` / `cancelled`。同一文件再传一次即从断点续上
//! - `device.pull { deviceId, source }` → `{ id, dest }`：把对方文件 `source` 拉到本机缓存 `dest`（拖到系统
//!   文件管理器前用，见 `berth_node::transfer::download`）；进度同上，事件带 `pull: true`
//! - `device.cancelTransfer { id }` → 取消（已收到的部分保留，下次续传）
//! - `device.stats { deviceId }` → 资源快照（`berth_node::stats::Stats`）。id 为 0 时在进程内采集，
//!   不起 berth 子进程；`NODES` 里该设备在线则发 `Request::Stats`；否则一次性
//!   `ssh … <berth> node stats`（`<berth>` 用记下的路径，没有就用 `berth`）。按有没有在线节点连接选路，
//!   不按操作系统。对方不认识 `stats` 报 `device.berthOutdated`，找不到 berth 报 `device.noBerth`，
//!   超时 `device.timeout`
//! - 连接状态变化发 `device://node-status { deviceId, status, line }`。`line` 是这台设备的可达状态
//!   `{ state: online | connecting | offline | unavailable, reason? }`，宿主唯一权威（[`compose_line`]）：
//!   由节点链路、对方 GUI 判定、隧道故障三层合成，任一层变化都推送；前端会话只读它，不自己探测
//! - `device.reconnect { deviceId? }` → 带 `deviceId` 时 `{ line }`：没建节点连接就建，立即重连（跳过退避），
//!   对方 GUI 判定不可用或隧道有故障时后台复核一次，复核结果经 `device://node-status` 推送

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use berth_node::api::{ApiError, Push, Request};
use berth_node::cache::Cache;
use berth_node::client::{self, Client};
use berth_node::probe::{
    ProbeHistorySnapshot, ProbeMonitorTarget, ProbeRuntime, ProbeRuntimeConfig, ProbeSnapshot,
    TrafficQuotaConfig,
};
use berth_node::transfer;

use berth_project_core::entities::device;
use chrono::Utc;
use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ColumnTrait, EntityTrait, QueryFilter, QueryOrder, Set,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};

pub mod remote_env;
mod workspace;
pub use workspace::{device_http, fetch, fetch_cancel, proxy_port};

/// 跨设备代理转发路由（桌面宿主与无头宿主 100% 共享）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::router::register(table, "device_fetch", |_core, _caller, body, headers| {
        Box::pin(async move {
            let data = match body {
                crate::router::InvokeBody::Raw(bytes) => bytes,
                crate::router::InvokeBody::Json(_) => Vec::new(),
            };
            crate::router::reply_raw(fetch(&headers, data).await)
        })
    });
    crate::router::register(
        table,
        "device_fetch_cancel",
        |_core, _caller, body, _headers| {
            if let crate::router::InvokeBody::Json(value) = body {
                if let Some(token) = value.get("token").and_then(|v| v.as_str()) {
                    fetch_cancel(token.to_owned());
                }
            }
            Box::pin(async move {
                Ok(crate::router::InvokeResponseBody::Json("null".to_owned()))
            })
        },
    );
}

use crate::call_steps::step;
use crate::db::AppDatabase;
use crate::event_bridge::{emit_event, EventEmitter};

/// ssh 自身的连接超时；外层再留余量兜住卡在认证阶段的情况。
const CONNECT_TIMEOUT_SECS: u64 = 5;
const CHECK_DEADLINE: Duration = Duration::from_secs(10);
/// 每台节点设备的磁盘缓存上限。
const CACHE_CAP: u64 = 64 * 1024 * 1024;
/// 设备概览请求的截止时间（最差链路下也够一次往返加几十 KB）。
const OVERVIEW_DEADLINE: Duration = Duration::from_secs(30);

/// `mount_root`：远程项目挂载点的父目录（数据目录下的 `remote/`）。
pub async fn dispatch(
    db: &AppDatabase,
    emitter: &EventEmitter,
    mount_root: &Path,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let conn = &db.conn;
    match method {
        "device.list" => {
            let devices = device::Entity::find()
                .order_by_asc(device::Column::Name)
                .all(conn)
                .await
                .map_err(|error| error.to_string())?;
            Ok(json!(devices
                .into_iter()
                .map(|row| {
                    let local_dir = device_dir(mount_root, row.id);
                    json!({
                        "id": row.id,
                        "name": row.name,
                        "target": row.ssh_target,
                        "localDir": local_dir,
                        "node": node_json(mount_root, row.id),
                        "shown": shown_projects(mount_root, row.id),
                        "probeConfig": load_probe_config(mount_root, row.id),
                    })
                })
                .collect::<Vec<_>>()))
        }
        "device.show" => {
            let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
            let path = params["path"].as_str().ok_or("path is required")?;
            let mut shown = shown_projects(mount_root, id);
            shown.retain(|item| item != path);
            if params["shown"].as_bool().unwrap_or(false) {
                shown.push(path.to_owned());
            }
            std::fs::create_dir_all(node_dir(mount_root, id)).map_err(|error| error.to_string())?;
            std::fs::write(
                node_dir(mount_root, id).join("shown.json"),
                json!(shown).to_string(),
            )
            .map_err(|error| error.to_string())?;
            Ok(json!(shown))
        }
        "device.check" => {
            let target = valid_target(params["target"].as_str().unwrap_or_default())?;
            let Some(id) = params["deviceId"].as_i64() else {
                if let Err(message) = check(&target).await {
                    let reason_code = client::classify_error(&message);
                    return Ok(json!({ "ok": false, "message": message, "reasonCode": reason_code }));
                }
                return Ok(json!({ "ok": true, "message": null, "reasonCode": null, "node": null }));
            };
            let id = id as i32;
            // Mesh 目标（`mesh://<node_id>`）直接走 iroh 通道，不跑 SSH 探测。
            if berth_mesh::parse_mesh_target(&target).is_some() {
                let data_dir = data_dir_from_mount(mount_root);
                let joined = berth_mesh::MeshMembership::load(&data_dir)
                    .ok()
                    .flatten()
                    .is_some();
                if !joined {
                    return Ok(json!({
                        "ok": false,
                        "message": "device.meshNotJoined",
                        "reasonCode": "network_unreachable",
                        "node": null,
                    }));
                }
                store_berth(mount_root, id, Some("mesh"));
                let row = device::Entity::find_by_id(id)
                    .one(conn)
                    .await
                    .map_err(|error| error.to_string())?;
                if let Some(node) = row.and_then(|row| node(emitter, mount_root, &row)) {
                    node.data.retry();
                }
                return Ok(json!({
                    "ok": true,
                    "message": null,
                    "reasonCode": null,
                    "node": node_json(mount_root, id),
                }));
            }
            // 节点常驻连接已在线时直接复用其连通状态，不再另起一次一次性 ssh 探测（避免并发握手超时误判离线）；
            // 补一次 retry 心跳探活：休眠唤醒后半开的连接会被尽快重建，而不是一直显示在线。
            let online_node = {
                let nodes = NODES.lock().expect("nodes lock");
                nodes
                    .get(&id)
                    .filter(|node| node.data.status().borrow().is_online())
                    .cloned()
            };
            if let Some(node) = online_node.filter(|_| stored_berth(mount_root, id).is_some()) {
                node.data.retry();
                return Ok(json!({
                    "ok": true,
                    "message": null,
                    "reasonCode": null,
                    "node": node_json(mount_root, id),
                }));
            }
            // 对方可能刚装上 / 升级挪了位置：每次上线重新探测，记下的路径仍可用就沿用。
            // 探测本身就测了连通：一次 ssh 握手，不再先跑 `ssh true`。
            let stored = stored_berth(mount_root, id);
            let berth = match probe(&target, stored.as_deref()).await {
                Ok(berth) => berth,
                Err(message) => {
                    let reason_code = client::classify_error(&message);
                    return Ok(json!({ "ok": false, "message": message, "reasonCode": reason_code }));
                }
            };
            store_berth(mount_root, id, berth.as_deref());
            let row = device::Entity::find_by_id(id)
                .one(conn)
                .await
                .map_err(|error| error.to_string())?;
            if let Some(node) = row.and_then(|row| node(emitter, mount_root, &row)) {
                node.data.retry();
                return Ok(json!({
                    "ok": true,
                    "message": null,
                    "reasonCode": null,
                    "node": node_json(mount_root, id),
                }));
            }
            Ok(json!({
                "ok": true,
                "message": null,
                "reasonCode": "berth_not_installed",
                "node": null,
            }))
        }
        // 休眠唤醒、网络恢复或用户手动重连：立即重置退避并重探。
        // 带 `deviceId` 时也是前端设备会话取初始可达状态、传输出错后请宿主复核的入口。
        "device.reconnect" => {
            if let Some(id) = params["deviceId"].as_i64() {
                let id = id as i32;
                let existing = NODES.lock().expect("nodes lock").get(&id).cloned();
                let node = match existing {
                    Some(node) => Some(node),
                    None => device::Entity::find_by_id(id)
                        .one(conn)
                        .await
                        .map_err(|error| error.to_string())?
                        .and_then(|row| node(emitter, mount_root, &row)),
                };
                let Some(node) = node else {
                    return Ok(json!({ "line": Line::unavailable("device.notNode") }));
                };
                // 唯一闸门：间隔内只回当前状态，不重连、不复核（前端每次快速失败都会来问）。
                let now = std::time::Instant::now();
                let allowed = {
                    let mut last = LAST_RECHECK.lock().expect("last recheck lock");
                    let allowed = recheck_allowed(last.get(&id).copied(), now);
                    if allowed {
                        last.insert(id, now);
                    }
                    allowed
                };
                if !allowed {
                    return Ok(json!({ "line": line_of(id, &node) }));
                }
                node.data.retry();
                recheck_gui(id, &node);
                // 只回当前状态、不额外推送：状态没变时推送会让前端立刻重发失败的调用，节奏交给链路心跳与复核结果。
                return Ok(json!({ "line": line_of(id, &node) }));
            }
            let all: Vec<(i32, Arc<Node>)> = NODES
                .lock()
                .expect("nodes lock")
                .iter()
                .map(|(id, node)| (*id, node.clone()))
                .collect();
            // 全局唤醒（visibilitychange / online）不限频，但记下时间戳：紧随其后的单台复核请求不再重复执行。
            let now = std::time::Instant::now();
            note_wake(
                &mut LAST_RECHECK.lock().expect("last recheck lock"),
                all.iter().map(|(id, _)| *id),
                now,
            );
            for (id, node) in all {
                node.data.retry();
                recheck_gui(id, &node);
            }
            Ok(Value::Null)
        }
        "device.add" => {
            let name = params["name"].as_str().unwrap_or_default().trim();
            if name.is_empty() {
                return Err("device.nameRequired".into());
            }
            let target = valid_target(params["target"].as_str().unwrap_or_default())?;
            let taken = device::Entity::find()
                .filter(device::Column::Name.eq(name))
                .one(conn)
                .await
                .map_err(|error| error.to_string())?;
            if taken.is_some() {
                return Err("device.nameTaken".into());
            }
            let password = params["password"]
                .as_str()
                .filter(|value| !value.is_empty());
            let berth = if let Some(password) = password {
                install_public_key_with_password(&target, password).await?;
                probe(&target, None).await?
            } else {
                match probe(&target, None).await {
                    Ok(berth) => berth,
                    Err(err)
                        if client::classify_error(&err) == client::ErrorReason::SshAuthFailed =>
                    {
                        return Err("device.authRequired".into());
                    }
                    Err(err) => return Err(err),
                }
            };
            let now = Utc::now();
            let row = device::ActiveModel {
                id: NotSet,
                name: Set(name.to_owned()),
                ssh_target: Set(target),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(conn)
            .await
            .map_err(|error| error.to_string())?;
            let local_dir = device_dir(mount_root, row.id);
            store_berth(mount_root, row.id, berth.as_deref());
            Ok(json!({
                "id": row.id,
                "name": row.name,
                "target": row.ssh_target,
                "localDir": local_dir,
                "node": node_json(mount_root, row.id),
            }))
        }
        "device.remove" => {
            let id = params["id"].as_i64().ok_or("id is required")? as i32;
            device::Entity::delete_by_id(id)
                .exec(conn)
                .await
                .map_err(|error| error.to_string())?;
            NODES.lock().expect("nodes lock").remove(&id);
            GUIS.lock().expect("guis lock").remove(&id);
            LAST_RECHECK.lock().expect("last recheck lock").remove(&id);
            let _ = std::fs::remove_dir_all(node_dir(mount_root, id));
            Ok(Value::Null)
        }
        // 本机：项目列表与设备面板把它当作一台设备显示
        "device.local" => Ok(json!({
            "host": sysinfo::System::host_name().unwrap_or_default(),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "probeConfig": load_probe_config(mount_root, 0),
            // 知识库原件链接 `berth://file/<nodeId>/…` 认本机用（ADR-003）；从未入网且没建过身份时为空。
            "nodeId": berth_mesh::NodeIdentity::load(berth_mesh::MeshMembership::identity_path(
                data_dir_from_mount(mount_root)
            ))
            .ok()
            .map(|id| id.node_id().to_string()),
            "knowledgeFiles": crate::platform::paths::knowledge_files_dir(),
        })),
        "device.candidates" => {
            let added: Vec<String> = device::Entity::find()
                .all(conn)
                .await
                .map_err(|error| error.to_string())?
                .into_iter()
                .map(|row| row.ssh_target)
                .collect();
            let config = dirs::home_dir()
                .map(|home| home.join(".ssh/config"))
                .and_then(|path| std::fs::read_to_string(path).ok())
                .unwrap_or_default();
            let hosts: Vec<String> = ssh_config_hosts(&config)
                .into_iter()
                .filter(|host| !added.contains(host))
                .collect();
            Ok(json!(hosts))
        }
        "device.ensureKey" => {
            let key = ensure_key().await?;
            Ok(json!({ "publicKey": key }))
        }
        "device.node" => {
            let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
            let row = device::Entity::find_by_id(id)
                .one(conn)
                .await
                .map_err(|error| error.to_string())?
                .ok_or("device not found")?;
            let node = node(emitter, mount_root, &row).ok_or("device.notNode")?;
            let overview = node
                .cache
                .get("device")
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            let (emitter, fresh) = (emitter.clone(), node.clone());
            tokio::spawn(async move {
                let payload = match fresh
                    .data
                    .request(&Request::Device, &[], OVERVIEW_DEADLINE)
                    .await
                {
                    Ok((overview, _)) => {
                        if let Ok(bytes) = serde_json::to_vec(&overview) {
                            let _ = fresh.cache.put("device", &bytes);
                        }
                        note_overview(id, &overview);
                        json!({ "deviceId": id, "overview": overview })
                    }
                    Err(error) => json!({ "deviceId": id, "error": error }),
                };
                emit_event(&emitter, "device://node", payload);
            });
            Ok(json!({ "status": node_status(&node), "overview": overview }))
        }
        // 到对方 GUI 命令线的本机回环端口：对方项目的调用经它发出（前端 `transport/device.ts`）。
        // 对方 GUI 未运行报 `device.windowUnavailable`。
        "device.connect" => {
            if !matches!(emitter, EventEmitter::Host(_)) {
                return Err("device.windowUnavailable".into());
            }
            let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
            let row = device::Entity::find_by_id(id)
                .one(conn)
                .await
                .map_err(|error| error.to_string())?
                .ok_or("device not found")?;
            let node = node(emitter, mount_root, &row).ok_or("device.notNode")?;
            Ok(json!({ "port": open_line(id, &node).await? }))
        }
        "device.request" => {
            let node = connected(params)?;
            let request: Request = serde_json::from_value(params["request"].clone())
                .map_err(|error| format!("invalid request: {error}"))?;
            Ok(
                match step("device", node.data.request(&request, &[], OVERVIEW_DEADLINE)).await {
                    Ok((result, _)) => json!({ "result": result }),
                    Err(error) => json!({ "error": error }),
                },
            )
        }
        "device.transfer" => {
            let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
            let source = params["source"]
                .as_str()
                .ok_or("source is required")?
                .to_owned();
            let dest = params["dest"]
                .as_str()
                .ok_or("dest is required")?
                .to_owned();
            let row = device::Entity::find_by_id(id)
                .one(conn)
                .await
                .map_err(|error| error.to_string())?
                .ok_or("device not found")?;
            let node = node(emitter, mount_root, &row).ok_or("device.notNode")?;
            Ok(json!({ "id": start_transfer(emitter.clone(), id, node, source, dest, false) }))
        }
        "device.pull" => {
            let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
            let source = params["source"]
                .as_str()
                .ok_or("source is required")?
                .to_owned();
            let row = device::Entity::find_by_id(id)
                .one(conn)
                .await
                .map_err(|error| error.to_string())?
                .ok_or("device not found")?;
            let node = node(emitter, mount_root, &row).ok_or("device.notNode")?;
            let dest = pull_dest(mount_root, id, &source)?;
            let transfer = start_transfer(emitter.clone(), id, node, source, dest.clone(), true);
            Ok(json!({ "id": transfer, "dest": dest }))
        }
        "device.cancelTransfer" => {
            let id = params["id"].as_u64().ok_or("id is required")?;
            if let Some(task) = TRANSFERS.lock().expect("transfers lock").remove(&id) {
                task.abort();
            }
            Ok(Value::Null)
        }
        "device.stats" => device_stats(db, mount_root, params).await,
        "device.probeConfigGet" => device_probe_config_get(mount_root, params),
        "device.probeConfigSet" => device_probe_config_set(mount_root, params).await,
        "device.probeSnapshot" => device_probe_snapshot(mount_root, params).await,
        "device.probeHistory" => device_probe_history(mount_root, params).await,
        "device.probeTemplatesGet" => device_probe_templates_get(mount_root),
        "device.probeTemplatesSet" => device_probe_templates_set(mount_root, params),
        "device.probeApplyTemplate" => device_probe_apply_template(conn, mount_root, params).await,
        "device.restartServe" => device_restart_serve(conn, mount_root, params).await,
        "device.logs" => device_logs(conn, mount_root, params).await,
        "device.selfUpdate" => device_self_update(conn, emitter, mount_root, params).await,
        "device.installBerth" => device_install_berth(conn, emitter, mount_root, params).await,
        "device.export" => device_export(conn, mount_root).await,
        "device.import" => device_import(conn, mount_root, params).await,
        "device.meshStatus" => device_mesh_status(mount_root).await,
        "device.meshJoin" => device_mesh_join(conn, mount_root, params).await,
        "device.meshLeave" => device_mesh_leave(conn, mount_root).await,
        "device.meshSync" => device_mesh_sync(conn, mount_root).await,
        _ => Err(format!("unsupported device operation: {method}")),
    }
}

/// 进行中的传输（按传输 id），取消即 abort。
static TRANSFERS: LazyLock<Mutex<HashMap<u64, tokio::task::AbortHandle>>> =
    LazyLock::new(Default::default);
static NEXT_TRANSFER: AtomicU64 = AtomicU64::new(1);

/// 拉取的缓存路径 `<设备目录>/pull/<源路径哈希>/<文件名>`：文件名不变，拖到文件管理器里就是这个名字。
/// ponytail: 只在下一次拉取时清掉一天前的缓存；缓存占用成问题再加上限。
fn pull_dest(mount_root: &Path, device_id: i32, source: &str) -> Result<String, String> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let name = Path::new(source)
        .file_name()
        .ok_or("source has no file name")?;
    let root = node_dir(mount_root, device_id).join("pull");
    if let Ok(entries) = std::fs::read_dir(&root) {
        let expired = |entry: &std::fs::DirEntry| {
            let age = entry.metadata().and_then(|meta| meta.modified()).ok();
            age.and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age > PULL_CACHE_MAX_AGE)
        };
        for entry in entries.flatten().filter(expired) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
    let mut hasher = DefaultHasher::new();
    source.hash(&mut hasher);
    let dir = root.join(format!("{:016x}", hasher.finish()));
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir.join(name).display().to_string())
}

const PULL_CACHE_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

fn start_transfer(
    emitter: EventEmitter,
    device_id: i32,
    node: Arc<Node>,
    source: String,
    dest: String,
    pull: bool,
) -> u64 {
    let id = NEXT_TRANSFER.fetch_add(1, Ordering::Relaxed);
    let emit = {
        let (source, dest) = (source.clone(), dest.clone());
        move |state: &str, sent: u64, total: u64, error: Option<&str>| {
            let payload = json!({
                "id": id, "deviceId": device_id, "source": source, "dest": dest,
                "sent": sent, "total": total, "state": state, "error": error, "pull": pull,
            });
            emit_event(&emitter, "device://transfer", payload);
        }
    };
    // 持锁登记再放任务跑：任务立刻结束时也能从表里移除。
    let mut transfers = TRANSFERS.lock().expect("transfers lock");
    let task = tokio::spawn({
        let emit = emit.clone();
        async move {
            let client = &node.data;
            let mut last = (0, 0);
            let send = |request: Request, body: Vec<u8>| {
                client.request(&request, &body, transfer::CHUNK_DEADLINE)
            };
            let progress = |sent: u64, total: u64| {
                last = (sent, total);
                emit("running", sent, total, None);
            };
            let result = if pull {
                transfer::download(&source, Path::new(&dest), send, progress).await
            } else {
                transfer::upload(Path::new(&source), &dest, send, progress)
                    .await
                    .map(|_| ())
            };
            TRANSFERS.lock().expect("transfers lock").remove(&id);
            match result {
                Ok(_) => emit("done", last.1, last.1, None),
                Err(error) => emit("failed", last.0, last.1, Some(&error.message)),
            }
        }
    });
    transfers.insert(id, task.abort_handle());
    drop(transfers);
    // abort 掉的任务发不了事件：由这里补发 `cancelled`。
    tokio::spawn(async move {
        if task.await.is_err_and(|error| error.is_cancelled()) {
            emit("cancelled", 0, 0, None);
        }
    });
    id
}

/// 资源快照。本机进程内采集；在线节点走常驻连接；其余一次性 ssh。
async fn device_stats(
    db: &AppDatabase,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
    if id == 0 {
        let stats = crate::rt::spawn_blocking(berth_node::stats::collect)
            .await
            .map_err(|error| error.to_string())??;
        let _ = local_probe(mount_root).record_net_sample(stats.net.rx, stats.net.tx);
        return serde_json::to_value(stats).map_err(|error| error.to_string());
    }
    let active_node = {
        let nodes = NODES.lock().expect("nodes lock");
        nodes.get(&id).cloned().filter(|node| {
            let status = node.data.status();
            let current = status.borrow();
            current.is_online() || matches!(*current, client::Status::Connecting { .. })
        })
    };
    if let Some(node) = active_node {
        return match step("device", node.data.request(&Request::Stats, &[], CHECK_DEADLINE)).await
        {
            Ok((value, _)) => Ok(value),
            Err(error) => Err(stats_node_error(&error)),
        };
    }
    let row = device::Entity::find_by_id(id)
        .one(&db.conn)
        .await
        .map_err(|error| error.to_string())?
        .ok_or("device not found")?;
    let berth = stored_berth(mount_root, id).unwrap_or_else(|| "berth".into());
    let timeout = format!("ConnectTimeout={CONNECT_TIMEOUT_SECS}");
    let mut command = tokio::process::Command::new("ssh");
    command.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        &timeout,
        "--",
        &row.ssh_target,
        &stats_remote(&berth),
    ]);
    match output(command, CHECK_DEADLINE).await {
        Ok(stdout) => parse_stats_stdout(&stdout),
        Err(error) => Err(stats_ssh_error(error)),
    }
}

/// 远端命令不经 `sh -c`：路径有空格才加双引号，cmd 与 shell 都认。
fn stats_remote(berth: &str) -> String {
    let quoted = if berth.contains([' ', '\t', '"', '&', '|', '<', '>', '^']) {
        format!("\"{}\"", berth.replace('"', "\\\""))
    } else {
        berth.to_owned()
    };
    format!("{quoted} node stats")
}

fn stats_node_error(error: &ApiError) -> String {
    if error.kind == "timeout" {
        return "device.timeout".into();
    }
    if error.kind == "invalid" && is_unknown_op(&error.message) {
        return "device.berthOutdated".into();
    }
    error.message.clone()
}

fn is_unknown_op(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("unknown variant") || lower.contains("unknown op")
}

fn stats_ssh_error(error: String) -> String {
    if error == "device.timeout" {
        return error;
    }
    let lower = error.to_ascii_lowercase();
    if lower.contains("command not found")
        || lower.contains("not recognized")
        || lower.contains("no such file")
        || lower.contains("cannot find the file")
        || lower.contains("cannot find the path")
    {
        return "device.noBerth".into();
    }
    if lower.contains("unrecognized subcommand") || lower.contains("unknown command") {
        return "device.berthOutdated".into();
    }
    error
}

fn parse_stats_stdout(stdout: &str) -> Result<Value, String> {
    let line = stdout
        .lines()
        .map(str::trim)
        .rev()
        .find(|line| line.starts_with('{'))
        .ok_or("empty stats output")?;
    serde_json::from_str(line).map_err(|error| error.to_string())
}

/// 已建立连接的节点设备（`params.deviceId`）。
fn connected(params: &Value) -> Result<Arc<Node>, String> {
    let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
    NODES
        .lock()
        .expect("nodes lock")
        .get(&id)
        .cloned()
        .ok_or_else(|| "device.notNode".to_owned())
}

/// 节点推送按流编号路由到的接收端。
type PushSinks = Arc<Mutex<HashMap<u64, UnboundedSender<(Push, Vec<u8>)>>>>;

/// 把节点推送按流编号送到各接收端。对方重启后会话是新建的，旧流不会再有推送也不会收到关闭：
/// 去掉全部接收端，本机连接随即结束，由各自的使用方重连到新会话（否则要等保活超时才发现）。
async fn route_pushes(
    mut pushes: UnboundedReceiver<(Push, Vec<u8>)>,
    mut sessions: tokio::sync::watch::Receiver<u64>,
    sinks: PushSinks,
) {
    loop {
        tokio::select! {
            biased;
            Ok(()) = sessions.changed() => {
                // 首次连上之前排队的流会在这个会话上打开，不算旧流。
                if *sessions.borrow_and_update() > 1 {
                    sinks.lock().expect("node push sinks lock").clear();
                }
            }
            push = pushes.recv() => {
                let Some((push, body)) = push else { return };
                let stream_id = match push {
                    Push::Data { stream, .. } | Push::Closed { stream, .. } => stream,
                };
                let mut sinks = sinks.lock().expect("node push sinks lock");
                if sinks.get(&stream_id).is_some_and(|tx| tx.send((push, body)).is_err()) {
                    sinks.remove(&stream_id);
                }
            }
        }
    }
}

/// 节点断开多久才记 warn：更短的断开会自己连上，不值得看。
const DOWN_REPORT_AFTER: Duration = Duration::from_secs(10);

/// 已经断开时的又一轮重连（Connecting → Offline）：离线设备每约 35 秒一轮，状态日志不记。
fn is_reconnect_churn(down: bool, status: &client::Status) -> bool {
    down && matches!(
        status,
        client::Status::Connecting { .. } | client::Status::Offline { .. }
    )
}

/// 一台节点设备：唯一的节点连接与设备概览的磁盘缓存。
pub(crate) struct Node {
    berth: String,
    pub(crate) data: Arc<Client>,
    /// 节点推送（隧道流与远端命令执行流的字节）按流编号共享路由表。
    /// - 派生来源：`workspace`（流号从 1 开始）与 `remote_env`（流号从 `1 << 32` 开始）各自按流号注册；
    /// - 失效方：对应流关闭或接收端释放时注销。
    push_sinks: PushSinks,
    cache: Cache,
    /// 建连时的事件发射器：可达状态变化（[`emit_status`]）经它推送。
    events: EventEmitter,
}

impl Node {
    /// 为指定流编号注册节点推送接收通道。
    pub(crate) fn register_push_sink(
        &self,
        stream_id: u64,
        tx: UnboundedSender<(Push, Vec<u8>)>,
    ) {
        self.push_sinks
            .lock()
            .expect("node push sinks lock")
            .insert(stream_id, tx);
    }

    /// 移除指定流编号的节点推送接收通道。
    pub(crate) fn unregister_push_sink(&self, stream_id: u64) {
        self.push_sinks
            .lock()
            .expect("node push sinks lock")
            .remove(&stream_id);
    }

    /// 节点当前是否明确处于离线或永久失败态（权威来源：`berth_node::client::Client::status`）。
    pub(crate) fn is_disconnected(&self) -> bool {
        matches!(
            &*self.data.status().borrow(),
            client::Status::Offline { .. } | client::Status::Failed { .. }
        )
    }
}

/// 供 `remote_env` 复用的目标设备解析结果（含在线节点连接与目标系统信息）。
pub(crate) struct ResolvedRemoteDevice {
    pub device_id: i32,
    pub device_name: String,
    pub node: Arc<Node>,
    pub target_os: String,
    pub target_arch: String,
}

/// 解析目标设备并获取在线 [`Node`] 连接及远端系统元信息。
pub(crate) async fn resolve_remote_device(
    db: &AppDatabase,
    emitter: &EventEmitter,
    mount_root: &Path,
    device_id: i32,
) -> Result<ResolvedRemoteDevice, String> {
    let row = device::Entity::find_by_id(device_id)
        .one(&db.conn)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "device not found".to_owned())?;
    let node = node(emitter, mount_root, &row).ok_or_else(|| "device.notNode".to_owned())?;
    let (overview, _) = step("device", node.data.request(&Request::Device, &[], OVERVIEW_DEADLINE))
        .await
        .map_err(|error| error.to_string())?;
    if let Ok(bytes) = serde_json::to_vec(&overview) {
        let _ = node.cache.put("device", &bytes);
    }
    note_overview(row.id, &overview);
    let target_os = overview["os"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("linux")
        .to_owned();
    let target_arch = overview["arch"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_owned();
    Ok(ResolvedRemoteDevice {
        device_id: row.id,
        device_name: row.name,
        node,
        target_os,
        target_arch,
    })
}

/// 已建立的节点连接，按设备 id。
static NODES: LazyLock<Mutex<HashMap<i32, Arc<Node>>>> = LazyLock::new(Default::default);

/// 设备的状态目录 `<数据目录>/devices/<id>/`：`node.json`（探测到的 berth 路径）与 `cache/`。
/// ponytail: 由 `mount_root`（`<数据目录>/remote`）推出数据目录；dispatch 改传数据目录时换掉。
fn node_dir(mount_root: &Path, id: i32) -> PathBuf {
    mount_root.with_file_name("devices").join(id.to_string())
}

/// 挑到侧栏显示的对方项目（主成员在对方的路径）；项目本身由对方 Berth 定义，本机只记这份选择。
fn shown_projects(mount_root: &Path, id: i32) -> Vec<String> {
    std::fs::read(node_dir(mount_root, id).join("shown.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn stored_berth(mount_root: &Path, id: i32) -> Option<String> {
    let bytes = std::fs::read(node_dir(mount_root, id).join("node.json")).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value["berth"].as_str().map(str::to_owned)
}

/// 记下（或清除）探测结果；路径变了的已建连接随之丢弃，下次按新路径重建。
fn store_berth(mount_root: &Path, id: i32, berth: Option<&str>) {
    let file = node_dir(mount_root, id).join("node.json");
    match berth {
        Some(berth) => {
            let _ = std::fs::create_dir_all(node_dir(mount_root, id));
            let _ = std::fs::write(&file, json!({ "berth": berth }).to_string());
        }
        None => {
            let _ = std::fs::remove_file(&file);
        }
    }
    let mut nodes = NODES.lock().expect("nodes lock");
    if nodes
        .get(&id)
        .is_some_and(|node| Some(node.berth.as_str()) != berth)
    {
        nodes.remove(&id);
    }
}

/// 探测对方 berth 的路径（`stored` 是上次记下的），一次 ssh 握手：
/// 连不上返回 ssh 的错误；连上返回对方 berth 路径，没装为 `None`。
async fn probe(target: &str, stored: Option<&str>) -> Result<Option<String>, String> {
    let mut command = tokio::process::Command::new("ssh");
    command.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        &format!("ConnectTimeout={CONNECT_TIMEOUT_SECS}"),
        "--",
        target,
        &client::probe_command(stored),
    ]);
    let stdout = output(command, CHECK_DEADLINE).await?;
    Ok(stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned))
}

/// 节点设备的连接：已建立的直接用；探测过但还没连的现在建立。不是节点设备返回 `None`。
fn node(emitter: &EventEmitter, mount_root: &Path, row: &device::Model) -> Option<Arc<Node>> {
    let (id, target) = (row.id, row.ssh_target.as_str());
    let mesh_target = berth_mesh::parse_mesh_target(target);
    let berth = match (&mesh_target, stored_berth(mount_root, id)) {
        (Some(_), existing) => existing.unwrap_or_else(|| "mesh".to_owned()),
        (None, Some(berth)) => berth,
        (None, None) => return None,
    };
    let mut nodes = NODES.lock().expect("nodes lock");
    if let Some(node) = nodes.get(&id) {
        return Some(node.clone());
    }
    let (connector, transport) = if let Some(target_node_id) = mesh_target {
        let connector = mesh_lazy_connector(data_dir_from_mount(mount_root), target_node_id);
        (connector, client::TransportKind::Mesh)
    } else {
        let connector = client::ssh(target.to_owned(), client::node_command(&berth));
        (connector, client::TransportKind::Ssh)
    };
    let (data, pushes) = Client::start_as(connector, transport);
    let push_sinks: PushSinks = Arc::new(Mutex::new(HashMap::new()));
    tokio::spawn(route_pushes(pushes, data.sessions(), push_sinks.clone()));
    let node = Arc::new(Node {
        berth,
        data: Arc::new(data),
        push_sinks,
        cache: Cache::new(node_dir(mount_root, id).join("cache"), CACHE_CAP)
            .with_max_age(berth_node::cache::DEFAULT_MAX_AGE),
        events: emitter.clone(),
    });
    // 新的节点会话：旧会话上的 GUI 判定不作数（端口要重新挂到新会话上，见 `workspace::port`）。
    GUIS.lock().expect("guis lock").remove(&id);
    let mut status = node.data.status();
    let events = emitter.clone();
    let weak_node = Arc::downgrade(&node);
    let ssh_target = target.to_owned();
    let is_mesh = mesh_target.is_some();
    let probe_mount_root = mount_root.to_path_buf();
    tokio::spawn(async move {
        let mut quic_attempted_for_online = false;
        let mut probe_synced_for_online = false;
        let mut last_state = None;
        // 断开起始时刻，以及是否已报过这次断开。
        let mut down_since: Option<std::time::Instant> = None;
        let mut down_reported = false;
        loop {
            let current = status.borrow_and_update().clone();
            // 状态种类变化记 info（在线时 RTT 每次心跳都变，不记）；降级界面上看得到，不升 warn。
            // 断开期间每轮重连都在 Connecting / Offline 间切一次，不记（断开与恢复另有 warn）。
            let state = std::mem::discriminant(&current);
            if last_state != Some(state) {
                last_state = Some(state);
                if !is_reconnect_churn(down_since.is_some(), &current) {
                    tracing::info!("[device] 设备 {id} 节点连接：{current:?}");
                }
            }
            // warn 只报真断开：断开超过 DOWN_REPORT_AFTER 才报（重启时旧进程一两秒后才放开 mesh 身份、
            // 偶发丢一次心跳都会很快连上）；每次重连失败都会更新状态，届时再判。报过的断开恢复时再报一条，带断了多久。
            match &current {
                client::Status::Offline { error, reason_code, .. } => {
                    if down_since.is_none() {
                        workspace::abort_device_fetches(id);
                        forget_line_facts(id);
                    }
                    let since = *down_since.get_or_insert_with(std::time::Instant::now);
                    if since.elapsed() >= DOWN_REPORT_AFTER && !down_reported {
                        down_reported = true;
                        tracing::warn!("[device] 设备 {id} 断开：{error}（{reason_code:?}），自动重连中");
                    }
                }
                client::Status::Failed { error, reason_code } => {
                    if down_since.is_none() {
                        workspace::abort_device_fetches(id);
                        forget_line_facts(id);
                    }
                    down_since.get_or_insert_with(std::time::Instant::now);
                    if !down_reported {
                        down_reported = true;
                        tracing::warn!("[device] 设备 {id} 断开：{error}（{reason_code:?}），不再自动重连");
                    }
                }
                client::Status::Online { .. } | client::Status::Degraded { .. } => {
                    if let Some(since) = down_since.take() {
                        if std::mem::take(&mut down_reported) {
                            tracing::warn!(
                                "[device] 设备 {id} 已恢复，断开 {} 秒",
                                since.elapsed().as_secs()
                            );
                        }
                    }
                }
                client::Status::Connecting { .. } => {}
            }
            emit_event(&events, "device://node-status", status_payload(id, &current));
            if current.is_online() && !probe_synced_for_online {
                probe_synced_for_online = true;
                if let Some(cfg) = load_probe_config(&probe_mount_root, id) {
                    let runtime_cfg = cfg.to_runtime_config();
                    if runtime_cfg.traffic.is_some() || !runtime_cfg.monitors.is_empty() {
                        if let Some(node) = weak_node.upgrade() {
                            sync_remote_probe(node, runtime_cfg);
                        }
                    }
                }
            }
            match current {
                client::Status::Online {
                    transport: client::TransportKind::Ssh,
                    ..
                } if !is_mesh && !quic_attempted_for_online => {
                    quic_attempted_for_online = true;
                    let weak = weak_node.clone();
                    let target_for_quic = ssh_target.clone();
                    tokio::spawn(async move {
                        let Some(host) = client::resolve_ssh_hostname(&target_for_quic).await
                        else {
                            return;
                        };
                        if let Some(node) = weak.upgrade() {
                            let _ = node.data.try_upgrade_quic(&host).await;
                        }
                    });
                }
                client::Status::Offline { .. } | client::Status::Failed { .. } => {
                    // 下次重新上线时再次尝试引导升级 QUIC 并同步探针配置。
                    quic_attempted_for_online = false;
                    probe_synced_for_online = false;
                }
                _ => {}
            }
            if status.changed().await.is_err() {
                return;
            }
        }
    });
    nodes.insert(id, node.clone());
    Some(node)
}

fn node_status(node: &Node) -> Value {
    json!(node.data.status().borrow().clone())
}

/// `device.*` 返回里的 `node` 字段。
fn node_json(mount_root: &Path, id: i32) -> Value {
    let Some(berth) = stored_berth(mount_root, id) else {
        return Value::Null;
    };
    let status = NODES
        .lock()
        .expect("nodes lock")
        .get(&id)
        .map_or(Value::Null, |node| node_status(node));
    json!({ "berth": berth, "status": status })
}

/// 对方 GUI 的判定（可达状态的第二层事实）。
#[derive(Clone, Debug, PartialEq)]
enum Gui {
    /// 没判定过（新会话、节点刚重新上线）：链路在线即按在线报，由前端取端口（`device.connect`）时判定。
    Unknown,
    /// `device.connect` / 复核确认对方 GUI 在运行且隧道通。
    Ready,
    /// 不可用，带错误码（`device.windowUnavailable` / `device.berthOutdated` / `device.notConnected`）。
    Unavailable(String),
}

/// 各设备对方 GUI 的最近判定。派生来源：[`open_line`]（`device.connect` 与复核）、[`note_overview`]（取到概览时）；
/// 失效方：节点会话新建（[`node`]）、链路断开（[`forget_line_facts`]）、设备删除时清掉。
static GUIS: LazyLock<Mutex<HashMap<i32, Gui>>> = LazyLock::new(Default::default);
/// `device.reconnect { deviceId }` 真正执行重连 + 复核的最小间隔（按设备）。
/// 负载上界：离线 / 不可用的设备不论前端以什么频率调用（每次快速失败都会请求复核），宿主侧最多每 10 秒
/// 一次节点重连（`retry`）加一次概览（`recheck_gui` → `open_line`）；对方 GUI 启动后，用户最迟在 10 秒内的
/// 下一次操作即触发复核并恢复。
const RECHECK_MIN_INTERVAL: Duration = Duration::from_secs(10);
/// 各设备上次真正执行重连 + 复核的时刻。派生来源：`device.reconnect`（单台放行时、全局唤醒时）；
/// 失效方：设备删除时清掉。
static LAST_RECHECK: LazyLock<Mutex<HashMap<i32, std::time::Instant>>> =
    LazyLock::new(Default::default);

/// 单台复核是否放行：从没执行过，或距上次执行已满 [`RECHECK_MIN_INTERVAL`]。
fn recheck_allowed(last: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    last.is_none_or(|at| now.saturating_duration_since(at) >= RECHECK_MIN_INTERVAL)
}

/// 全局唤醒：给这些设备记下执行时刻（不限频，但刷新时间戳）。
fn note_wake(
    last: &mut HashMap<i32, std::time::Instant>,
    ids: impl IntoIterator<Item = i32>,
    now: std::time::Instant,
) {
    for id in ids {
        last.insert(id, now);
    }
}

/// 正在后台复核 GUI 的设备：同一台只跑一个。与 [`RECHECK_MIN_INTERVAL`] 互补——限频管多久发起一次，
/// 这里管一次复核（概览 + ping 最长各 30 秒，可能超过 10 秒）还没跑完时不叠第二个。
static RECHECKING: LazyLock<Mutex<std::collections::HashSet<i32>>> = LazyLock::new(Default::default);

/// 一台设备的可达状态（`device://node-status` 的 `line`）。
#[derive(Clone, Debug, PartialEq, Serialize)]
struct Line {
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

impl Line {
    fn of(state: &'static str) -> Self {
        Self { state, reason: None }
    }
    fn unavailable(reason: &str) -> Self {
        Self {
            state: "unavailable",
            reason: Some(reason.to_owned()),
        }
    }
}

/// 三层事实合成可达状态：节点链路（`status`）→ 对方 GUI 判定（`gui`）→ 隧道是否有未恢复的传输故障。
/// 链路不在线时 GUI 与隧道不看；GUI 判定不可用优先于隧道故障；隧道故障等复核（[`recheck_gui`]）出结果期间报 `connecting`。
fn compose_line(status: &client::Status, gui: &Gui, tunnel_failing: bool) -> Line {
    match status {
        client::Status::Offline { .. } | client::Status::Failed { .. } => Line::of("offline"),
        client::Status::Connecting { .. } => Line::of("connecting"),
        client::Status::Online { .. } | client::Status::Degraded { .. } => match gui {
            Gui::Unavailable(reason) => Line::unavailable(reason),
            _ if tunnel_failing => Line::of("connecting"),
            _ => Line::of("online"),
        },
    }
}

fn gui_of(id: i32) -> Gui {
    GUIS.lock()
        .expect("guis lock")
        .get(&id)
        .cloned()
        .unwrap_or(Gui::Unknown)
}

fn line_with(id: i32, status: &client::Status) -> Line {
    compose_line(status, &gui_of(id), workspace::tunnel_failing(id))
}

fn line_of(id: i32, node: &Node) -> Line {
    let status = node.data.status().borrow().clone();
    line_with(id, &status)
}

fn status_payload(id: i32, status: &client::Status) -> Value {
    json!({ "deviceId": id, "status": status, "line": line_with(id, status) })
}

/// 有连接会话的设备：链路状态、对方窗口能否用、上面跑着几条流。
pub(crate) fn connections() -> Result<Vec<Value>, String> {
    let nodes: Vec<(i32, Arc<Node>)> =
        crate::rt::peek(&NODES, |nodes| nodes.iter().map(|(id, node)| (*id, node.clone())).collect())?;
    let mut devices = Vec::new();
    for (id, node) in nodes {
        let status = node.data.status().borrow().clone();
        let mut device = status_payload(id, &status);
        device["streams"] = crate::rt::peek(&node.push_sinks, |sinks| sinks.len())?.into();
        devices.push(device);
    }
    devices.sort_by_key(|device| device["deviceId"].as_i64());
    Ok(devices)
}

/// 推一次这台设备的连接与可达状态（GUI 判定或隧道故障变化时；链路变化由 [`node`] 里的状态循环推）。
fn emit_status(id: i32, node: &Node) {
    let status = node.data.status().borrow().clone();
    emit_event(&node.events, "device://node-status", status_payload(id, &status));
}

/// 可达状态的事实变了（GUI 判定、隧道故障出现或恢复）：这台设备有节点会话就推一次。
pub(crate) fn line_changed(id: i32) {
    let node = NODES.lock().expect("nodes lock").get(&id).cloned();
    if let Some(node) = node {
        emit_status(id, &node);
    }
}

fn set_gui(id: i32, gui: Gui) {
    let changed = GUIS.lock().expect("guis lock").insert(id, gui.clone()) != Some(gui);
    if changed {
        line_changed(id);
    }
}

/// 链路断开：对方可能重启或换了版本，GUI 判定与隧道故障都作废，重新上线后重新判定。
fn forget_line_facts(id: i32) {
    GUIS.lock().expect("guis lock").remove(&id);
    workspace::clear_tunnel_failure(id);
}

/// 概览里对方 GUI 能否用：版本过旧报 `device.berthOutdated`，没在运行（也不能起无界面宿主）报 `device.windowUnavailable`。
fn gui_of_overview(overview: &Value) -> Result<(), &'static str> {
    // 对方远程访问协议与本机不同（旧版不报 `remote`）：要升级，连上也只会反复失败。
    if overview["remote"] != berth_node::REMOTE_PROTOCOL {
        return Err("device.berthOutdated");
    }
    // 旧版对方不报 `window` 字段：要升级；报了但为空：对方 GUI 没在运行——除非对方能起
    // 无界面宿主（`hostable`，无显示器的设备），由隧道在首个连接时拉起。
    match overview.get("window") {
        None => Err("device.berthOutdated"),
        Some(window) if window.is_null() && overview["hostable"] != true => {
            Err("device.windowUnavailable")
        }
        Some(_) => Ok(()),
    }
}

/// 别处取到了概览（设备页、远程环境）：据此更新 GUI 判定。判为可用只把「不可用」撤成「没判定过」，
/// 隧道是否通由前端随后取端口时（[`open_line`]）确认。
fn note_overview(id: i32, overview: &Value) {
    match gui_of_overview(overview) {
        Err(reason) => set_gui(id, Gui::Unavailable(reason.to_owned())),
        Ok(()) if matches!(gui_of(id), Gui::Unavailable(_)) => set_gui(id, Gui::Unknown),
        Ok(()) => {}
    }
}

/// 打开到对方 GUI 的线路并判定（`device.connect` 与复核共用）：取概览看 GUI，开本机端口，经隧道 ping 一次。
/// 已判定可用、隧道无故障且端口已开时直接回端口，不再往返。
async fn open_line(id: i32, node: &Arc<Node>) -> Result<u16, String> {
    if gui_of(id) == Gui::Ready && !workspace::tunnel_failing(id) {
        if let Some(port) = workspace::proxy_port(id) {
            return Ok(port);
        }
    }
    let overview = match step("device", node.data.request(&Request::Device, &[], OVERVIEW_DEADLINE)).await {
        Ok((overview, _)) => overview,
        Err(error) => {
            // 隧道已报故障、概览也取不到：不让状态停在等复核的 `connecting`。
            if workspace::tunnel_failing(id) {
                set_gui(id, Gui::Unavailable("device.notConnected".into()));
            }
            return Err(error.to_string());
        }
    };
    if let Ok(bytes) = serde_json::to_vec(&overview) {
        let _ = node.cache.put("device", &bytes);
    }
    if let Err(reason) = gui_of_overview(&overview) {
        set_gui(id, Gui::Unavailable(reason.to_owned()));
        return Err(reason.into());
    }
    let port = workspace::port(id, node).await?;
    if let Err(error) = workspace::ping(id, OVERVIEW_DEADLINE).await {
        tracing::warn!("[device] 设备 {id} 隧道不通：{error}");
        set_gui(id, Gui::Unavailable("device.notConnected".into()));
        return Err("device.notConnected".into());
    }
    // ping 通了即隧道已恢复：先清故障再记可用，只推一次最终状态。
    workspace::clear_tunnel_failure(id);
    GUIS.lock().expect("guis lock").insert(id, Gui::Ready);
    line_changed(id);
    Ok(port)
}

/// 前端报传输出错 / 唤醒时请宿主复核：链路在线且 GUI 判定不可用或隧道有故障，后台跑一次 [`open_line`]，
/// 结果经推送到达。同一台只跑一个；判定可用或没判定过且隧道无故障时不跑。
fn recheck_gui(id: i32, node: &Arc<Node>) {
    if !node.data.status().borrow().is_online() {
        return;
    }
    if !matches!(gui_of(id), Gui::Unavailable(_)) && !workspace::tunnel_failing(id) {
        return;
    }
    if !RECHECKING.lock().expect("rechecking lock").insert(id) {
        return;
    }
    let node = node.clone();
    tokio::spawn(async move {
        if let Err(error) = open_line(id, &node).await {
            tracing::debug!("[device] 设备 {id} 复核未通过：{error}");
        }
        RECHECKING.lock().expect("rechecking lock").remove(&id);
    });
}

/// 设备在本机的目录 `remote/<id>`：从设备打开的 SSH 终端的起始目录（建好再返回）。
fn device_dir(mount_root: &Path, id: i32) -> String {
    let dir = mount_root.join(id.to_string());
    let _ = std::fs::create_dir_all(&dir);
    dir.to_string_lossy().into_owned()
}

/// 归一化并安全校验 SSH 目标：
/// - 原样支持：`user@host`、`host`、`ssh://user@host:port`、`~/.ssh/config` 别名；
/// - 自动兼容并归一化：
///   - `user@host:2222` / `host:2222` / `[::1]:2222` → `ssh://user@host:2222` / `ssh://host:2222` / `ssh://[::1]:2222`；
///   - `ssh -p 2222 user@host` / `ssh user@host -p 2222` / `ssh user@host` → `ssh://user@host:2222` / `user@host`；
/// - 严格拒绝 `-oProxyCommand=...` 等非法选项注入、控制字符或多余无法识别的 token。
fn valid_target(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("device.targetInvalid".into());
    }
    if let Some(node_id) = berth_mesh::parse_mesh_target(trimmed) {
        return Ok(berth_mesh::format_mesh_target(&node_id));
    }

    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    if tokens.is_empty() {
        return Err("device.targetInvalid".into());
    }

    let (base, explicit_port) = if tokens.len() > 1 {
        if tokens[0] != "ssh" {
            return Err("device.targetInvalid".into());
        }
        let mut port: Option<u16> = None;
        let mut target: Option<&str> = None;
        let mut idx = 1;
        while idx < tokens.len() {
            let tok = tokens[idx];
            if tok == "-p" {
                let Some(port_str) = tokens.get(idx + 1) else {
                    return Err("device.targetInvalid".into());
                };
                let parsed: u16 = port_str
                    .parse()
                    .ok()
                    .filter(|&p| p > 0)
                    .ok_or_else(|| "device.targetInvalid".to_owned())?;
                if port.replace(parsed).is_some() {
                    return Err("device.targetInvalid".into());
                }
                idx += 2;
                continue;
            }
            if tok.starts_with('-') {
                return Err("device.targetInvalid".into());
            }
            if target.replace(tok).is_some() {
                return Err("device.targetInvalid".into());
            }
            idx += 1;
        }
        let Some(target) = target else {
            return Err("device.targetInvalid".into());
        };
        (target, port)
    } else {
        let single = tokens[0];
        if single.starts_with('-') {
            return Err("device.targetInvalid".into());
        }
        (single, None)
    };

    if base.is_empty() || base.starts_with('-') {
        return Err("device.targetInvalid".into());
    }

    if let Some(rest) = base.strip_prefix("ssh://") {
        if rest.is_empty() || explicit_port.is_some() {
            return Err("device.targetInvalid".into());
        }
        return Ok(base.to_owned());
    }

    if let Some(port) = explicit_port {
        // 已有 :port 时拒绝与 -p 冲突
        if split_host_port(base).is_some() {
            return Err("device.targetInvalid".into());
        }
        return Ok(format!("ssh://{base}:{port}"));
    }

    if let Some((host_part, port)) = split_host_port(base) {
        return Ok(format!("ssh://{host_part}:{port}"));
    }

    Ok(base.to_owned())
}

/// 识别 `host:port`、`user@host:port`、`[::1]:port`、`user@[::1]:port`（避免误判裸 IPv6 如 `fe80::1`）。
fn split_host_port(value: &str) -> Option<(&str, u16)> {
    let (prefix, port_str) = value.rsplit_once(':')?;
    let port: u16 = port_str.parse().ok().filter(|&p| p > 0)?;
    if prefix.is_empty() {
        return None;
    }
    let host_part = prefix.rsplit_once('@').map_or(prefix, |(_, h)| h);
    if host_part.is_empty() {
        return None;
    }
    if host_part.starts_with('[') && host_part.ends_with(']') && host_part.len() > 2 {
        return Some((prefix, port));
    }
    if !host_part.contains(':') {
        return Some((prefix, port));
    }
    None
}

/// `ssh -o BatchMode=yes <target> true`：不弹密码，连不上返回 ssh 的最后一行错误。
async fn check(target: &str) -> Result<(), String> {
    let mut command = tokio::process::Command::new("ssh");
    command.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        &format!("ConnectTimeout={CONNECT_TIMEOUT_SECS}"),
        "--",
        target,
        "true",
    ]);
    run(command, CHECK_DEADLINE).await
}

/// 临时文件 RAII 守卫：退出作用域立即删除临时 askpass 脚本。
#[cfg(unix)]
struct TempFileGuard(PathBuf);

#[cfg(unix)]
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// 仅用一次 SSH 密码通过 OpenSSH 原生 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`
/// 自动将本机公钥幂等写入远端 `~/.ssh/authorized_keys`（绝不把密码写入磁盘或命令行参数）。
#[cfg(unix)]
async fn install_public_key_with_password(target: &str, password: &str) -> Result<(), String> {
    let pub_path = ensure_key().await?;
    let pub_key = std::fs::read_to_string(&pub_path)
        .map_err(|error| error.to_string())?
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .ok_or_else(|| "SSH public key is empty".to_owned())?
        .to_owned();

    let helper_path = std::env::temp_dir().join(format!(
        "berth-askpass-{}-{}.sh",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let _guard = TempFileGuard(helper_path.clone());

    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o700)
            .open(&helper_path)
            .map_err(|error| format!("create askpass helper: {error}"))?;
        file.write_all(b"#!/bin/sh\nprintf '%s\\n' \"$BERTH_SSH_PASS\"\n")
            .map_err(|error| format!("write askpass helper: {error}"))?;
    }

    let quoted_key = sh_quote(&pub_key);
    let remote_script = format!(
        "umask 077 && mkdir -p \"$HOME/.ssh\" && chmod 700 \"$HOME/.ssh\" && \
         touch \"$HOME/.ssh/authorized_keys\" && chmod 600 \"$HOME/.ssh/authorized_keys\" && \
         (grep -qxF {quoted_key} \"$HOME/.ssh/authorized_keys\" || printf '%s\\n' {quoted_key} >> \"$HOME/.ssh/authorized_keys\")"
    );
    let remote_cmd = format!("sh -c {}", sh_quote(&remote_script));

    let mut command = tokio::process::Command::new("ssh");
    command
        .args([
            "-T",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            "BatchMode=no",
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "PreferredAuthentications=password,keyboard-interactive",
            "-o",
            "NumberOfPasswordPrompts=1",
            "-o",
            &format!("ConnectTimeout={CONNECT_TIMEOUT_SECS}"),
            "--",
            target,
            &remote_cmd,
        ])
        .env("SSH_ASKPASS", &helper_path)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env("DISPLAY", "berth:0")
        .env("BERTH_SSH_PASS", password);

    match output(command, Duration::from_secs(20)).await {
        Ok(_) => Ok(()),
        Err(err) if client::classify_error(&err) == client::ErrorReason::SshAuthFailed => {
            Err("device.authFailed".into())
        }
        Err(err) => Err(err),
    }
}

#[cfg(not(unix))]
async fn install_public_key_with_password(_target: &str, _password: &str) -> Result<(), String> {
    Err("Password-assisted SSH key setup is supported on Unix hosts".into())
}

/// 本机已有的公钥；都没有就生成 `~/.ssh/id_ed25519`（无口令，与 `ssh-keygen` 默认位置一致）。
async fn ensure_key() -> Result<String, String> {
    let ssh_dir = dirs::home_dir()
        .ok_or("home directory is unavailable")?
        .join(".ssh");
    for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
        let public = ssh_dir.join(format!("{name}.pub"));
        if public.is_file() {
            return Ok(public.to_string_lossy().into_owned());
        }
    }
    std::fs::create_dir_all(&ssh_dir).map_err(|error| error.to_string())?;
    let private = ssh_dir.join("id_ed25519");
    let mut command = tokio::process::Command::new("ssh-keygen");
    command
        .args(["-q", "-t", "ed25519", "-N", "", "-C", "berth", "-f"])
        .arg(&private);
    run(command, CHECK_DEADLINE).await?;
    Ok(format!("{}.pub", private.to_string_lossy()))
}

/// 跑一个不需要输入的命令；失败时返回 stderr 最后一行。
async fn run(command: tokio::process::Command, deadline: Duration) -> Result<(), String> {
    output(command, deadline).await.map(drop)
}

/// 同 [`run`]，成功时返回 stdout。
async fn output(
    mut command: tokio::process::Command,
    deadline: Duration,
) -> Result<String, String> {
    let program = command
        .as_std()
        .get_program()
        .to_string_lossy()
        .into_owned();
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("{program}: {error}"))?;
    let output = tokio::time::timeout(deadline, child.wait_with_output())
        .await
        .map_err(|_| "device.timeout".to_owned())?
        .map_err(|error| format!("{program}: {error}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(stderr
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .map_or_else(|| format!("{program} failed"), str::to_owned))
}

/// `~/.ssh/config` 顶层 `Host` 行里的具体别名（跳过通配符与否定模式；不跟随 Include）。
fn ssh_config_hosts(config: &str) -> Vec<String> {
    let mut hosts = Vec::new();
    for line in config.lines() {
        let mut words = line.split_whitespace();
        let Some(keyword) = words.next() else {
            continue;
        };
        if !keyword.eq_ignore_ascii_case("host") {
            continue;
        }
        for host in words {
            if host.starts_with('#') {
                break;
            }
            if host.contains(['*', '?']) || host.starts_with('!') || hosts.iter().any(|h| h == host)
            {
                continue;
            }
            hosts.push(host.to_owned());
        }
    }
    hosts
}

/// 远端运维 SSH 通用封装（带保活与超时）。
async fn ssh_exec_remote(
    target: &str,
    remote_cmd: &str,
    deadline: Duration,
) -> Result<String, String> {
    let mut command = tokio::process::Command::new("ssh");
    command.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        &format!("ConnectTimeout={CONNECT_TIMEOUT_SECS}"),
        "-o",
        "ServerAliveInterval=10",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "TCPKeepAlive=yes",
        "--",
        target,
        remote_cmd,
    ]);
    output(command, deadline).await
}

fn sh_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

async fn load_device_row(
    conn: &sea_orm::DatabaseConnection,
    params: &Value,
) -> Result<device::Model, String> {
    let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
    device::Entity::find_by_id(id)
        .one(conn)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "device not found".to_owned())
}

/// 已在线的节点连接：运维请求优先走它（组网设备没有 ssh 地址，只能走这里）。
fn online_node(id: i32) -> Option<Arc<Node>> {
    NODES
        .lock()
        .expect("nodes lock")
        .get(&id)
        .cloned()
        .filter(|node| node.data.status().borrow().is_online())
}

/// 运维请求经节点通道；对方不认识这个请求报 `device.berthOutdated`。
async fn node_maintain(node: &Node, request: &Request, deadline: Duration) -> Result<Value, String> {
    step("device", node.data.request(request, &[], deadline))
        .await
        .map(|(value, _)| value)
        .map_err(|error| stats_node_error(&error))
}

/// 没有在线节点时的 ssh 路径；组网设备没有 ssh 地址，直接报离线。
fn ssh_fallback_target(row: &device::Model) -> Result<&str, String> {
    if berth_mesh::parse_mesh_target(&row.ssh_target).is_some() {
        return Err("device.offline".into());
    }
    Ok(&row.ssh_target)
}

/// 平滑重启远端 `berth serve`（不动 `berth-termd`）。
async fn device_restart_serve(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let row = load_device_row(conn, params).await?;
    if let Some(node) = online_node(row.id) {
        return node_maintain(&node, &Request::ServiceRestart, CHECK_DEADLINE).await;
    }
    let berth = stored_berth(mount_root, row.id).unwrap_or_else(|| "berth".into());
    let cmd = format!("{} service restart", sh_quote(&berth));
    let out = ssh_exec_remote(ssh_fallback_target(&row)?, &cmd, Duration::from_secs(30)).await?;
    Ok(json!({ "ok": true, "output": out.trim() }))
}

/// 拉取远端最近 N 行服务日志（默认 200 行）。
async fn device_logs(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let row = load_device_row(conn, params).await?;
    let lines = params["lines"].as_u64().unwrap_or(200).clamp(10, 2000);
    if let Some(node) = online_node(row.id) {
        let request = Request::ServiceLogs { lines: lines as u32 };
        return node_maintain(&node, &request, Duration::from_secs(25)).await;
    }
    let berth = stored_berth(mount_root, row.id).unwrap_or_else(|| "berth".into());
    let script = format!(
        "{} service logs -n {lines} 2>&1 || tail -n {lines} \"$HOME\"/.berth/logs/*.log 2>&1 || true",
        sh_quote(&berth)
    );
    let cmd = format!("sh -c {}", sh_quote(&script));
    let logs = ssh_exec_remote(ssh_fallback_target(&row)?, &cmd, Duration::from_secs(20)).await?;
    Ok(json!({ "logs": logs }))
}

/// 触发远端平滑升级 `berth self-update`（不杀 `berth-termd`），完成后重探并重连。
async fn device_self_update(
    conn: &sea_orm::DatabaseConnection,
    emitter: &EventEmitter,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let row = load_device_row(conn, params).await?;
    let version = params["version"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-')))
        .map(str::to_owned);
    if let Some(node) = online_node(row.id) {
        // 节点回复后自己在后台重启 serve，连接随之断开重连，不必这里 retry。
        let request = Request::SelfUpdate { version };
        return node_maintain(&node, &request, Duration::from_secs(130)).await;
    }
    let target = ssh_fallback_target(&row)?;
    let berth = stored_berth(mount_root, row.id).unwrap_or_else(|| "berth".into());
    if berth_node::server::maintain::is_desktop_cli(&berth) {
        return Err("device.desktopInstall".into());
    }
    let version_arg = version
        .map(|v| format!(" --version {}", sh_quote(&v)))
        .unwrap_or_default();
    let cmd = format!("{} self-update{version_arg}", sh_quote(&berth));
    let out = ssh_exec_remote(target, &cmd, Duration::from_secs(120)).await?;
    if let Ok(found) = probe(target, Some(&berth)).await {
        store_berth(mount_root, row.id, found.as_deref());
    }
    if let Some(n) = node(emitter, mount_root, &row) {
        n.data.retry();
    }
    Ok(json!({ "ok": true, "output": out.trim() }))
}

/// 针对 `berth_not_installed` 设备：通过 SSH 一键安装无头 `berth` 并拉起常驻服务。
async fn device_install_berth(
    conn: &sea_orm::DatabaseConnection,
    emitter: &EventEmitter,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let row = load_device_row(conn, params).await?;
    let repo = params["repo"]
        .as_str()
        .map(str::trim)
        .filter(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.')))
        .unwrap_or("zcsverse/berth");
    let script = format!(
        "curl -fsSL https://raw.githubusercontent.com/{repo}/main/scripts/install.sh | sh && \
         \"$HOME/.local/bin/berth\" service install"
    );
    let cmd = format!("sh -c {}", sh_quote(&script));
    let out = ssh_exec_remote(&row.ssh_target, &cmd, Duration::from_secs(180)).await?;
    let found = probe(&row.ssh_target, None).await?;
    store_berth(mount_root, row.id, found.as_deref());
    if let Some(n) = node(emitter, mount_root, &row) {
        n.data.retry();
    }
    Ok(json!({
        "ok": true,
        "output": out.trim(),
        "node": node_json(mount_root, row.id),
    }))
}

/// 导出非敏感设备清单（名称、SSH target 与可选的探针配置，不含密钥或凭据）。
/// 保持 `version: 1` 与兼容结构，老版本仍可照常解析 `devices[].name` / `target`。
async fn device_export(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
) -> Result<Value, String> {
    let rows = device::Entity::find()
        .order_by_asc(device::Column::Name)
        .all(conn)
        .await
        .map_err(|error| error.to_string())?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            let mut obj = serde_json::Map::new();
            obj.insert("name".into(), json!(row.name));
            obj.insert("target".into(), json!(row.ssh_target));
            if let Some(cfg) = load_probe_config(mount_root, row.id).filter(|c| !c.is_empty()) {
                if let Ok(val) = serde_json::to_value(cfg) {
                    obj.insert("probeConfig".into(), val);
                }
            }
            Value::Object(obj)
        })
        .collect();
    let mut payload = serde_json::Map::new();
    payload.insert("version".into(), json!(1));
    payload.insert("devices".into(), Value::Array(items));
    if let Some(local_cfg) = load_probe_config(mount_root, 0).filter(|c| !c.is_empty()) {
        if let Ok(val) = serde_json::to_value(local_cfg) {
            payload.insert("localProbeConfig".into(), val);
        }
    }
    let templates = load_probe_templates(mount_root);
    if !templates.is_empty() {
        if let Ok(val) = serde_json::to_value(templates) {
            payload.insert("probeTemplates".into(), val);
        }
    }
    Ok(Value::Object(payload))
}

fn parse_non_empty_probe_config(value: Option<&Value>) -> Option<DeviceProbeConfig> {
    let value = value.filter(|v| !v.is_null())?;
    let cfg: DeviceProbeConfig = serde_json::from_value(value.clone()).ok()?;
    if cfg.is_empty() {
        None
    } else {
        Some(cfg)
    }
}

/// 导入设备清单：按 SSH target 与名称去重；若设备已存在且导入项带有非空 `probeConfig`，
/// 同步更新其 `probe.json` 并下发在线节点；顶层带 `localProbeConfig` 时同步更新本机配置。
async fn device_import(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let items = params["devices"]
        .as_array()
        .ok_or("devices array is required")?;
    let existing = device::Entity::find()
        .all(conn)
        .await
        .map_err(|error| error.to_string())?;
    let mut existing_by_target: HashMap<String, i32> = existing
        .iter()
        .map(|r| (r.ssh_target.clone(), r.id))
        .collect();
    let mut existing_by_name: HashMap<String, i32> =
        existing.iter().map(|r| (r.name.clone(), r.id)).collect();

    let mut added = 0usize;
    let mut skipped = 0usize;
    let mut probe_updated = 0usize;

    if let Some(local_cfg) = parse_non_empty_probe_config(params.get("localProbeConfig")) {
        if let Ok(saved) = save_probe_config(mount_root, 0, local_cfg) {
            local_probe(mount_root).sync(saved.to_runtime_config());
            probe_updated += 1;
        }
    }
    if let Some(raw_templates) = params.get("probeTemplates").filter(|v| !v.is_null()) {
        if let Ok(templates) = serde_json::from_value::<Vec<ProbeMonitorTarget>>(raw_templates.clone())
        {
            if !templates.is_empty() && save_probe_templates(mount_root, templates).is_ok() {
                probe_updated += 1;
            }
        }
    }

    for item in items {
        let raw_name = item["name"].as_str().unwrap_or_default().trim();
        let raw_target = item["target"].as_str().unwrap_or_default().trim();
        if raw_name.is_empty() {
            skipped += 1;
            continue;
        }
        let Ok(target) = valid_target(raw_target) else {
            skipped += 1;
            continue;
        };
        let probe_cfg = parse_non_empty_probe_config(item.get("probeConfig"));

        if let Some(existing_id) = existing_by_target
            .get(&target)
            .or_else(|| existing_by_name.get(raw_name))
            .copied()
        {
            skipped += 1;
            if let Some(cfg) = probe_cfg {
                if let Ok(saved) = save_probe_config(mount_root, existing_id, cfg) {
                    probe_updated += 1;
                    let online = {
                        let nodes = NODES.lock().expect("nodes lock");
                        nodes
                            .get(&existing_id)
                            .cloned()
                            .filter(|node| node.data.status().borrow().is_online())
                    };
                    if let Some(node) = online {
                        sync_remote_probe(node, saved.to_runtime_config());
                    }
                }
            }
            continue;
        }

        let now = Utc::now();
        let inserted = device::ActiveModel {
            id: NotSet,
            name: Set(raw_name.to_owned()),
            ssh_target: Set(target.clone()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(conn)
        .await;
        if let Ok(row) = inserted {
            existing_by_target.insert(target, row.id);
            existing_by_name.insert(raw_name.to_owned(), row.id);
            added += 1;
            if let Some(cfg) = probe_cfg {
                if save_probe_config(mount_root, row.id, cfg).is_ok() {
                    probe_updated += 1;
                }
            }
        } else {
            skipped += 1;
        }
    }
    Ok(json!({
        "added": added,
        "skipped": skipped,
        "probeUpdated": probe_updated,
    }))
}

/// 设备的资产元数据（保留未识别字段以便向前/向后兼容）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProbeMeta {
    /// 国家/地区二位码（如 `US`/`HK`/`JP`/`CN`/`SG`/`DE`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    /// 自定义备注条。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// 价格数值。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_amount: Option<f64>,
    /// 币种（如 `USD`/`CNY`/`EUR`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_currency: Option<String>,
    /// 计费周期（`month` / `year` / `quarter` / `onetime`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_period: Option<String>,
    /// 到期日期（ISO `YYYY-MM-DD`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    /// 保留未知字段。
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// 单台设备的探针配置（存 `<数据目录>/devices/<id|local>/probe.json`）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProbeConfig {
    /// 资产元数据。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<DeviceProbeMeta>,
    /// 月流量配额配置。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traffic: Option<TrafficQuotaConfig>,
    /// 网络延迟探测目标列表。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub monitors: Vec<ProbeMonitorTarget>,
    /// 守望节点标记（本期持久化与徽标展示，预留后续互监告警扩展）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_watcher: Option<bool>,
    /// 保留未知字段，防止覆盖未来版本新增配置。
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl DeviceProbeConfig {
    /// 判断探针配置是否为空（无任何有效资产元数据、流量配额、探测目标、守望标记或扩展字段）。
    fn is_empty(&self) -> bool {
        let meta_empty = self.meta.as_ref().is_none_or(|m| {
            m.region.as_deref().is_none_or(|s| s.trim().is_empty())
                && m.note.as_deref().is_none_or(|s| s.trim().is_empty())
                && m.price_amount.is_none()
                && m.expires_at.as_deref().is_none_or(|s| s.trim().is_empty())
                && m.extra.is_empty()
        });
        meta_empty
            && self.traffic.as_ref().is_none_or(|t| t.limit_bytes == 0)
            && self.monitors.is_empty()
            && self.is_watcher != Some(true)
            && self.extra.is_empty()
    }

    /// 提取下发给 `berth-node` 运行的探针配置。
    fn to_runtime_config(&self) -> ProbeRuntimeConfig {
        ProbeRuntimeConfig {
            traffic: self.traffic.clone(),
            monitors: self.monitors.clone(),
        }
        .normalized()
    }
}

type LocalProbeSlot = Mutex<Option<(PathBuf, Arc<ProbeRuntime>)>>;

/// 本机进程内探针运行时（复用 `berth_node::probe::ProbeRuntime`，不启子进程）。
static LOCAL_PROBE: LazyLock<LocalProbeSlot> = LazyLock::new(|| Mutex::new(None));

fn probe_dir(mount_root: &Path, device_id: i32) -> PathBuf {
    if device_id == 0 {
        mount_root.with_file_name("devices").join("local")
    } else {
        node_dir(mount_root, device_id)
    }
}

fn probe_config_path(mount_root: &Path, device_id: i32) -> PathBuf {
    probe_dir(mount_root, device_id).join("probe.json")
}

fn load_probe_config(mount_root: &Path, device_id: i32) -> Option<DeviceProbeConfig> {
    let bytes = std::fs::read(probe_config_path(mount_root, device_id)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn save_probe_config(
    mount_root: &Path,
    device_id: i32,
    incoming: DeviceProbeConfig,
) -> Result<DeviceProbeConfig, String> {
    let mut merged = incoming;
    // 若磁盘已有旧配置，合并其未识别字段，避免覆盖未来版本新增项
    if let Some(existing) = load_probe_config(mount_root, device_id) {
        for (k, v) in existing.extra {
            merged.extra.entry(k).or_insert(v);
        }
        if let (Some(new_meta), Some(old_meta)) = (merged.meta.as_mut(), existing.meta) {
            for (k, v) in old_meta.extra {
                new_meta.extra.entry(k).or_insert(v);
            }
        }
    }
    // 规范化流量配置与探测目标
    merged.traffic = merged
        .traffic
        .filter(|t| t.limit_bytes > 0)
        .map(|t| t.normalized());
    merged.monitors = merged
        .monitors
        .into_iter()
        .map(|m| m.normalized())
        .filter(|m| !m.id.is_empty() && !m.host.is_empty())
        .collect();

    let dir = probe_dir(mount_root, device_id);
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join("probe.json");
    let bytes = serde_json::to_vec_pretty(&merged).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
        return Ok(merged);
    }
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    Ok(merged)
}

fn local_probe(mount_root: &Path) -> Arc<ProbeRuntime> {
    let state_path = probe_dir(mount_root, 0).join("probe-traffic.json");
    let mut guard = LOCAL_PROBE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((path, runtime)) = guard.as_ref() {
        if *path == state_path {
            return Arc::clone(runtime);
        }
    }
    let runtime = Arc::new(ProbeRuntime::new(state_path.clone()));
    if let Some(cfg) = load_probe_config(mount_root, 0) {
        runtime.sync(cfg.to_runtime_config());
    } else {
        runtime.start_background();
    }
    *guard = Some((state_path, Arc::clone(&runtime)));
    runtime
}

fn sync_remote_probe(node: Arc<Node>, config: ProbeRuntimeConfig) {
    tokio::spawn(async move {
        let _ = node
            .data
            .request(&Request::ProbeSync { config }, &[], CHECK_DEADLINE)
            .await;
    });
}

fn device_probe_config_get(mount_root: &Path, params: &Value) -> Result<Value, String> {
    let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
    Ok(match load_probe_config(mount_root, id) {
        Some(cfg) => serde_json::to_value(cfg).map_err(|error| error.to_string())?,
        None => Value::Null,
    })
}

async fn device_probe_config_set(mount_root: &Path, params: &Value) -> Result<Value, String> {
    let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
    let config: DeviceProbeConfig = serde_json::from_value(params["config"].clone())
        .map_err(|error| format!("invalid probe config: {error}"))?;
    let saved = save_probe_config(mount_root, id, config)?;
    let runtime_cfg = saved.to_runtime_config();
    if id == 0 {
        local_probe(mount_root).sync(runtime_cfg);
    } else {
        let online = {
            let nodes = NODES.lock().expect("nodes lock");
            nodes
                .get(&id)
                .cloned()
                .filter(|node| node.data.status().borrow().is_online())
        };
        if let Some(node) = online {
            sync_remote_probe(node, runtime_cfg);
        }
    }
    serde_json::to_value(saved).map_err(|error| error.to_string())
}

async fn device_probe_snapshot(mount_root: &Path, params: &Value) -> Result<Value, String> {
    let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
    if id == 0 {
        let runtime = local_probe(mount_root);
        let snapshot = crate::rt::spawn_blocking(move || runtime.snapshot())
            .await
            .map_err(|error| error.to_string())?;
        return serde_json::to_value(snapshot).map_err(|error| error.to_string());
    }
    let online = {
        let nodes = NODES.lock().expect("nodes lock");
        nodes
            .get(&id)
            .cloned()
            .filter(|node| node.data.status().borrow().is_online())
    };
    let Some(node) = online else {
        return serde_json::to_value(ProbeSnapshot::default()).map_err(|error| error.to_string());
    };
    match step("device", node.data.request(&Request::ProbeSnapshot, &[], CHECK_DEADLINE)).await
    {
        Ok((value, _)) => Ok(value),
        Err(error) if error.kind == "invalid" && is_unknown_op(&error.message) => {
            // 远端节点版本过旧不支持 ProbeSnapshot：优雅降级为空快照，不阻断界面
            Ok(json!({
                "at": 0,
                "traffic": null,
                "monitors": [],
                "unsupported": true,
            }))
        }
        Err(_) => {
            // 网络抖动或超时同样优雅降级为空快照
            serde_json::to_value(ProbeSnapshot::default()).map_err(|error| error.to_string())
        }
    }
}

async fn device_probe_history(mount_root: &Path, params: &Value) -> Result<Value, String> {
    let id = params["deviceId"].as_i64().ok_or("deviceId is required")? as i32;
    let hours = params["hours"]
        .as_u64()
        .map(|h| h.clamp(1, 24) as u16)
        .unwrap_or(24);
    if id == 0 {
        let runtime = local_probe(mount_root);
        let history = crate::rt::spawn_blocking(move || runtime.history(Some(hours)))
            .await
            .map_err(|error| error.to_string())?;
        return serde_json::to_value(history).map_err(|error| error.to_string());
    }
    let online = {
        let nodes = NODES.lock().expect("nodes lock");
        nodes
            .get(&id)
            .cloned()
            .filter(|node| node.data.status().borrow().is_online())
    };
    let Some(node) = online else {
        return serde_json::to_value(ProbeHistorySnapshot {
            at: 0,
            hours,
            monitors: Vec::new(),
        })
        .map_err(|error| error.to_string());
    };
    let request = Request::ProbeHistory { hours: Some(hours) };
    match step("device", node.data.request(&request, &[], CHECK_DEADLINE)).await
    {
        Ok((value, _)) => Ok(value),
        Err(error) if error.kind == "invalid" && is_unknown_op(&error.message) => Ok(json!({
            "at": 0,
            "hours": hours,
            "monitors": [],
            "unsupported": true,
        })),
        Err(_) => serde_json::to_value(ProbeHistorySnapshot {
            at: 0,
            hours,
            monitors: Vec::new(),
        })
        .map_err(|error| error.to_string()),
    }
}

fn probe_templates_path(mount_root: &Path) -> PathBuf {
    mount_root
        .with_file_name("devices")
        .join("probe-templates.json")
}

fn load_probe_templates(mount_root: &Path) -> Vec<ProbeMonitorTarget> {
    std::fs::read(probe_templates_path(mount_root))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<ProbeMonitorTarget>>(&bytes).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|m| m.normalized())
        .filter(|m| !m.id.is_empty() && !m.host.is_empty())
        .collect()
}

fn save_probe_templates(
    mount_root: &Path,
    monitors: Vec<ProbeMonitorTarget>,
) -> Result<Vec<ProbeMonitorTarget>, String> {
    let cleaned: Vec<ProbeMonitorTarget> = monitors
        .into_iter()
        .map(|m| m.normalized())
        .filter(|m| !m.id.is_empty() && !m.host.is_empty())
        .collect();
    let path = probe_templates_path(mount_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(&cleaned).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
        return Ok(cleaned);
    }
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    Ok(cleaned)
}

fn device_probe_templates_get(mount_root: &Path) -> Result<Value, String> {
    let monitors = load_probe_templates(mount_root);
    Ok(json!({ "monitors": monitors }))
}

fn device_probe_templates_set(mount_root: &Path, params: &Value) -> Result<Value, String> {
    let raw = params["monitors"]
        .as_array()
        .ok_or("monitors array is required")?;
    let monitors: Vec<ProbeMonitorTarget> = serde_json::from_value(Value::Array(raw.clone()))
        .map_err(|error| format!("invalid monitors: {error}"))?;
    let saved = save_probe_templates(mount_root, monitors)?;
    Ok(json!({ "monitors": saved }))
}

/// 将模板批量合并或替换到全部已注册设备（及可选本机），并同步下发在线节点。
async fn device_probe_apply_template(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let raw = params["monitors"]
        .as_array()
        .ok_or("monitors array is required")?;
    let template: Vec<ProbeMonitorTarget> =
        serde_json::from_value::<Vec<ProbeMonitorTarget>>(Value::Array(raw.clone()))
            .map_err(|error| format!("invalid monitors: {error}"))?
            .into_iter()
            .map(|m| m.normalized())
            .filter(|m| !m.id.is_empty() && !m.host.is_empty())
            .collect();
    let mode = params["mode"].as_str().unwrap_or("merge");
    let include_local = params["includeLocal"].as_bool().unwrap_or(true);

    let rows = device::Entity::find()
        .all(conn)
        .await
        .map_err(|error| error.to_string())?;
    let mut target_ids: Vec<i32> = rows.into_iter().map(|r| r.id).collect();
    if include_local {
        target_ids.push(0);
    }

    let mut updated = 0usize;
    for id in target_ids {
        let mut cfg = load_probe_config(mount_root, id).unwrap_or_default();
        cfg.monitors = if mode == "replace" {
            template.clone()
        } else {
            // merge：按 (host.to_lowercase(), port) 去重，保留原有目标并追加新目标
            let mut merged = cfg.monitors;
            let mut seen: std::collections::HashSet<(String, u16)> = merged
                .iter()
                .map(|m| (m.host.to_ascii_lowercase(), m.port))
                .collect();
            for item in &template {
                let key = (item.host.to_ascii_lowercase(), item.port);
                if seen.insert(key) {
                    merged.push(item.clone());
                }
            }
            merged
        };
        let saved = save_probe_config(mount_root, id, cfg)?;
        let runtime_cfg = saved.to_runtime_config();
        if id == 0 {
            local_probe(mount_root).sync(runtime_cfg);
        } else {
            let online = {
                let nodes = NODES.lock().expect("nodes lock");
                nodes
                    .get(&id)
                    .cloned()
                    .filter(|node| node.data.status().borrow().is_online())
            };
            if let Some(node) = online {
                sync_remote_probe(node, runtime_cfg);
            }
        }
        updated += 1;
    }

    Ok(json!({ "updated": updated }))
}

/// 由 `mount_root`（`<data_dir>/remote`）推导实例数据根目录。
fn data_dir_from_mount(mount_root: &Path) -> PathBuf {
    mount_root.parent().unwrap_or(mount_root).to_path_buf()
}

/// 本机已入网的共享 Mesh 守护句柄缓存（同时服务于入站监听、30 秒心跳保活与出站拨号）。
///
/// 缓存派生关系：按 `data_dir` 索引，由 `<data_dir>/mesh_membership.json` 与 `mesh_identity.key` 派生；
/// 当调用 `device.meshJoin`（重建）或 `device.meshLeave` / [`stop_mesh_inbound`] 时显式失效并关闭旧句柄。
static MESH_INBOUND: LazyLock<
    tokio::sync::Mutex<HashMap<PathBuf, Arc<berth_mesh::MeshInboundHandle>>>,
> = LazyLock::new(Default::default);

/// 确保指定数据目录的入站 Mesh 守护处于运行状态（若尚未入网则静默返回 `false`）。
///
/// 由 [`keep_mesh_inbound_running`] 与 `device.meshJoin` 调用。
async fn ensure_mesh_inbound_running(data_dir: PathBuf) -> bool {
    matches!(get_or_start_mesh_handle(&data_dir).await, Ok(Some(_)))
}

/// 宿主启动时调用（GUI / 无头宿主，`host_lock` 保证每个数据目录唯一）：已入网就拉起入站守护。
/// 起不来就重试、退网即止：只装 CLI 时兜底的 `berth node serve` 可能还持有身份（发现宿主后
/// 2 秒内让出），前 10 次每秒重试一次实现秒级接管，之后每 5 秒重试。
pub async fn keep_mesh_inbound_running(data_dir: PathBuf) {
    let mut attempts: u32 = 0;
    while !ensure_mesh_inbound_running(data_dir.clone()).await
        && matches!(berth_mesh::MeshMembership::load(&data_dir), Ok(Some(_)))
    {
        attempts = attempts.saturating_add(1);
        let delay = if attempts <= 10 {
            Duration::from_secs(1)
        } else {
            Duration::from_secs(5)
        };
        tokio::time::sleep(delay).await;
    }
}

/// 停止指定数据目录的入站 Mesh 守护并关闭底层 `MeshEndpoint`。
pub async fn stop_mesh_inbound(data_dir: &Path) {
    let removed = {
        let mut cache = MESH_INBOUND.lock().await;
        cache.remove(data_dir)
    };
    // 不论是否还有别处持有句柄都关闭端点：否则旧端点与随后重建的端点会以同一身份同时在线。
    if let Some(handle) = removed {
        handle.shutdown().await;
    }
}

/// 未入网返回 `Ok(None)`。
async fn get_or_start_mesh_handle(
    data_dir: &Path,
) -> Result<Option<Arc<berth_mesh::MeshInboundHandle>>, berth_mesh::MeshError> {
    let key = data_dir.to_path_buf();
    {
        let cache = MESH_INBOUND.lock().await;
        if let Some(handle) = cache.get(&key) {
            return Ok(Some(handle.clone()));
        }
    }

    let host = MeshHost {
        data_dir: key.clone(),
        conn: Arc::default(),
    };
    let hub = berth_node::server::Hub::new(Arc::new(host), MESH_SESSION_LINGER);
    let Some(started) =
        berth_mesh::MeshInboundDaemon::start_hub(&key, env!("CARGO_PKG_VERSION"), hub).await?
    else {
        return Ok(None);
    };

    let handle = Arc::new(started);
    let mut cache = MESH_INBOUND.lock().await;
    if let Some(existing) = cache.get(&key) {
        let existing = existing.clone();
        drop(cache);
        handle.shutdown().await;
        return Ok(Some(existing));
    }
    cache.insert(key, handle.clone());
    Ok(Some(handle))
}

/// 出站拨号等身份空出来最多多久；须小于节点客户端的建连超时（20 秒），给拨号本身留时间。
const MESH_IDENTITY_WAIT: Duration = Duration::from_secs(10);

/// 出站拨号用的句柄。宿主刚启动时身份常被占着：兜底的 `berth node serve` 约 2 秒后才让出，
/// 本进程的入站守护又在启动中。这不是对方离线，等它就绪（设备保持 Connecting）再拨。
async fn mesh_handle_for_dial(
    data_dir: &Path,
) -> Result<Arc<berth_mesh::MeshInboundHandle>, String> {
    let deadline = tokio::time::Instant::now() + MESH_IDENTITY_WAIT;
    loop {
        match get_or_start_mesh_handle(data_dir).await {
            Ok(Some(handle)) => return Ok(handle),
            Ok(None) => return Err("device.meshNotJoined".to_owned()),
            Err(berth_mesh::MeshError::InboundBusy)
                if tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Err(error) => return Err(error.to_string()),
        }
    }
}

/// mesh 入站会话没有连接后保留多久（与 `berth node serve` 一致）。
const MESH_SESSION_LINGER: Duration = Duration::from_secs(600);

/// 宿主的 mesh 入站：会话、续传、隧道用 `berth_node::server`（与 `berth node serve` 同一份），
/// 这里只回答领域请求；项目读写用宿主自己的库（首次用到时打开）。
#[derive(Clone)]
struct MeshHost {
    data_dir: PathBuf,
    conn: Arc<tokio::sync::OnceCell<sea_orm::DatabaseConnection>>,
}

impl MeshHost {
    async fn conn(&self) -> Result<&sea_orm::DatabaseConnection, ApiError> {
        self.conn
            .get_or_try_init(|| async {
                let instance = berth_project_core::instance::DataInstance::existing_only(
                    &self.data_dir,
                    crate::db::database_file_name(),
                );
                let (conn, state) = berth_project_core::open::open_or_upgrade(&instance).await;
                conn.ok_or_else(|| ApiError::new("unavailable", state.message()))
            })
            .await
    }

    /// 文件访问范围：宿主库里全部项目的根目录加资料目录（与 CLI 节点同口径）。
    async fn scope(&self) -> Result<berth_node::server::files::Scope, ApiError> {
        use berth_project_core::service::catalog::{list_catalog, CatalogScope};
        let roots: Vec<PathBuf> = list_catalog(self.conn().await?, CatalogScope::All)
            .await
            .map_err(|e| ApiError::new("internal", e.to_string()))?
            .into_iter()
            .map(|entry| PathBuf::from(entry.path))
            .collect();
        Ok(berth_node::server::files::Scope::new(roots)
            .with_knowledge_files(crate::platform::paths::knowledge_files_dir()))
    }

    async fn answer(&self, request: Request, body: Vec<u8>) -> berth_node::server::Answer {
        use berth_project_core::service::catalog::{list_catalog, CatalogScope};
        use berth_project_core::service::folder_service;

        let internal = |error: String| ApiError::new("internal", error);
        let value = |value: Value| Ok((value, Vec::new()));
        match request {
            Request::Device => {
                // 与 CLI 节点一致：还没有库时项目为空，概览照常回答。
                let conn = self.conn().await.ok();
                let projects = match conn {
                    Some(conn) => folder_service::list_open_folder_details(conn)
                        .await
                        .map_err(|e| internal(e.to_string()))?,
                    None => Vec::new(),
                };
                // 回答的就是宿主本身：设备 socket 在即 GUI 远程访问可用（只有 unix 有设备 socket）。
                #[cfg(unix)]
                let window = {
                    let socket = self.data_dir.join(crate::remote::DEVICE_SOCKET);
                    socket.exists().then(|| socket.to_string_lossy().into_owned())
                };
                #[cfg(not(unix))]
                let window: Option<String> = None;
                let active_terminals =
                    berth_term_sdk::Terminal::count_sessions(Duration::from_millis(400)).await;
                // 终端按全部项目归属，与宿主 GUI 的 `terminal_list_sessions` 同一份扫描。
                let catalog = match conn {
                    Some(conn) => list_catalog(conn, CatalogScope::All)
                        .await
                        .unwrap_or_default(),
                    None => Vec::new(),
                };
                let namespace = berth_project_core::instance::DataInstance::existing_only(
                    &self.data_dir,
                    crate::db::database_file_name(),
                )
                .namespace_key()
                .unwrap_or_default();
                let terminals = crate::terminal::manager::overview_terminals(
                    &namespace,
                    &catalog,
                    Duration::from_millis(400),
                )
                .await;
                value(berth_node::server::device_overview(
                    window,
                    false,
                    projects,
                    active_terminals,
                    terminals,
                ))
            }
            Request::ProjectAdd { path } => {
                // 与 CLI 节点（`project::add_entry`）同口径：相对路径 `invalid`，目录不存在 `not_found`。
                if !Path::new(&path).is_absolute() {
                    return Err(ApiError::new("invalid", "project path must be absolute"));
                }
                if !Path::new(&path).is_dir() {
                    return Err(ApiError::new(
                        "not_found",
                        format!("project path '{path}' is not an existing directory"),
                    ));
                }
                let detail = folder_service::open_project(self.conn().await?, &path)
                    .await
                    .map_err(|e| internal(e.to_string()))?;
                value(json!(berth_control_proto::ProjectEntry {
                    id: i64::from(detail.id),
                    path: detail.path,
                    name: detail.name,
                    is_open: true,
                }))
            }
            request => {
                let probe = local_probe(&self.data_dir.join("remote"));
                berth_node::server::common_request(probe, self.scope(), request, body).await
            }
        }
    }
}

impl berth_node::server::Handler for MeshHost {
    fn handle(
        &self,
        request: Request,
        body: Vec<u8>,
    ) -> berth_node::server::BoxFuture<berth_node::server::Answer> {
        let host = self.clone();
        Box::pin(async move { host.answer(request, body).await })
    }

    fn connect_host(
        &self,
    ) -> berth_node::server::BoxFuture<Option<Box<dyn berth_node::server::Duplex>>> {
        #[cfg(unix)]
        {
            let socket = self.data_dir.join(crate::remote::DEVICE_SOCKET);
            Box::pin(async move {
                let conn = tokio::net::UnixStream::connect(&socket).await.ok()?;
                Some(Box::new(conn) as Box<dyn berth_node::server::Duplex>)
            })
        }
        #[cfg(not(unix))]
        {
            Box::pin(async { None })
        }
    }

    fn open_exec(
        &self,
        spec: berth_node::api::RemoteExecSpec,
    ) -> berth_node::server::BoxFuture<Result<Box<dyn berth_node::server::Duplex>, ApiError>> {
        let host = self.clone();
        Box::pin(async move {
            let scope = host.scope().await?;
            berth_node::server::exec::open_exec(&scope, host.data_dir, spec).await
        })
    }
}

/// 构造懒加载的 `iroh` 连接器：复用共享 [`MeshInboundHandle`] 中的 `MeshEndpoint` 发起出站连接。
fn mesh_lazy_connector(data_dir: PathBuf, target_node_id: berth_mesh::NodeId) -> client::Connector {
    Box::new(move || {
        let data_dir = data_dir.clone();
        Box::pin(async move {
            let handle = mesh_handle_for_dial(&data_dir)
                .await
                .map_err(|err| std::io::Error::new(std::io::ErrorKind::NotConnected, err))?;
            let mut inner = berth_mesh::iroh_connector_with_relay(
                handle.endpoint().endpoint().clone(),
                target_node_id,
                handle.relay_url().cloned(),
            );
            (inner)().await
        })
    })
}

/// 用宿主的端点连一台设备（命令经控制通道借用）。本实例的身份不是 `self_node_id` 时返回 `None`。
pub(crate) async fn dial_mesh_peer(
    data_dir: &Path,
    self_node_id: &str,
    target: berth_mesh::NodeId,
) -> std::io::Result<Option<client::Link>> {
    let own = berth_mesh::MeshMembership::load(data_dir).ok().flatten();
    if own.is_none_or(|own| own.node_id != self_node_id) {
        return Ok(None);
    }
    mesh_lazy_connector(data_dir.to_path_buf(), target)().await.map(Some)
}

fn default_mesh_device_name() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "berth-node".to_owned())
}

async fn device_mesh_status(mount_root: &Path) -> Result<Value, String> {
    let data_dir = data_dir_from_mount(mount_root);
    let membership = berth_mesh::MeshMembership::load(&data_dir).map_err(|e| e.to_string())?;
    let Some(membership) = membership else {
        let node_id =
            berth_mesh::NodeIdentity::load(berth_mesh::MeshMembership::identity_path(&data_dir))
                .ok()
                .map(|id| id.node_id().to_string());
        return Ok(json!({
            "joined": false,
            "nodeId": node_id,
            "deviceName": null,
            "hubUrl": null,
            "relayUrl": null,
            "peers": [],
        }));
    };

    let client = berth_mesh::HubClient::new(&membership.hub_url).map_err(|e| e.to_string())?;
    match step("mesh hub", client.peers(&membership.device_credential)).await {
        Ok(resp) => Ok(json!({
            "joined": true,
            "nodeId": membership.node_id,
            "deviceName": membership.device_name,
            "hubUrl": membership.hub_url,
            "relayUrl": resp.relay_url,
            // 本机是否管理端（只有管理端能操作同网其他设备）；旧版守望节点不报角色时为 null
            "controller": resp.peers.iter().find(|p| p.node_id == membership.node_id).and_then(|p| p.controller),
            "peers": resp.peers,
        })),
        Err(err) => Ok(json!({
            "joined": true,
            "nodeId": membership.node_id,
            "deviceName": membership.device_name,
            "hubUrl": membership.hub_url,
            "relayUrl": membership.relay_url,
            "hubError": err.to_string(),
            "peers": [],
        })),
    }
}

async fn device_mesh_join(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
    params: &Value,
) -> Result<Value, String> {
    let hub_url = params["hubUrl"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_owned();
    let token = params["token"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_owned();
    if hub_url.is_empty() || token.is_empty() {
        return Err("device.meshParamsRequired".into());
    }
    let name = params["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(default_mesh_device_name);

    let data_dir = data_dir_from_mount(mount_root);
    let (_, membership) =
        berth_mesh::join_hub(&data_dir, &hub_url, &token, &name, env!("CARGO_PKG_VERSION"))
            .await
            .map_err(|e| e.to_string())?;
    stop_mesh_inbound(&data_dir).await;
    // 入网后立即拉起入站 Mesh 守护（心跳保活 + 白名单同步 + IrohNodeListener）。
    let _ = ensure_mesh_inbound_running(data_dir).await;

    let sync = sync_mesh_peers_into_db(conn, mount_root, &membership).await?;
    Ok(json!({
        "joined": true,
        "nodeId": membership.node_id,
        "deviceName": membership.device_name,
        "hubUrl": membership.hub_url,
        "relayUrl": membership.relay_url,
        "added": sync.added,
        "updated": sync.updated,
        "peers": sync.peers,
    }))
}

async fn device_mesh_leave(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
) -> Result<Value, String> {
    let data_dir = data_dir_from_mount(mount_root);
    berth_mesh::MeshMembership::remove(&data_dir).map_err(|e| e.to_string())?;
    stop_mesh_inbound(&data_dir).await;

    // 断开所有 mesh:// 设备的活跃节点连接（不删除用户设备记录，保留自主选择权）。
    let rows = device::Entity::find()
        .all(conn)
        .await
        .map_err(|e| e.to_string())?;
    let mut nodes = NODES.lock().expect("nodes lock");
    for row in rows {
        if berth_mesh::parse_mesh_target(&row.ssh_target).is_some() {
            nodes.remove(&row.id);
        }
    }
    Ok(json!({ "joined": false }))
}

async fn device_mesh_sync(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
) -> Result<Value, String> {
    let data_dir = data_dir_from_mount(mount_root);
    let membership = berth_mesh::MeshMembership::load(&data_dir)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "device.meshNotJoined".to_owned())?;
    let sync = sync_mesh_peers_into_db(conn, mount_root, &membership).await?;
    Ok(json!({
        "added": sync.added,
        "updated": sync.updated,
        "peers": sync.peers,
    }))
}

struct MeshSyncSummary {
    added: usize,
    updated: usize,
    peers: Vec<berth_mesh::protocol::PeerInfo>,
}

/// 将 `/hub/peers` 中的同网设备同步到本地 `device` 表：
/// 仅新增或更新 `mesh://<node_id>` 记录，绝不覆盖用户手工添加的 SSH 设备。
async fn sync_mesh_peers_into_db(
    conn: &sea_orm::DatabaseConnection,
    mount_root: &Path,
    membership: &berth_mesh::MeshMembership,
) -> Result<MeshSyncSummary, String> {
    let client = berth_mesh::HubClient::new(&membership.hub_url).map_err(|e| e.to_string())?;
    let heartbeat = berth_mesh::protocol::HeartbeatRequest {
        node_id: Some(membership.node_id.clone()),
        name: Some(membership.device_name.clone()),
        version: Some(env!("CARGO_PKG_VERSION").to_owned()),
    };
    let _ = step("mesh hub", client.heartbeat(&membership.device_credential, &heartbeat)).await;

    let resp = step("mesh hub", client.peers(&membership.device_credential))
        .await
        .map_err(|e| e.to_string())?;

    let existing = device::Entity::find()
        .all(conn)
        .await
        .map_err(|e| e.to_string())?;
    let mut by_target: HashMap<String, device::Model> = existing
        .iter()
        .cloned()
        .map(|row| (row.ssh_target.clone(), row))
        .collect();
    let mut used_names: std::collections::HashSet<String> =
        existing.iter().map(|row| row.name.clone()).collect();

    let mut added = 0usize;
    let mut updated = 0usize;

    for peer in &resp.peers {
        if peer.node_id == membership.node_id {
            continue;
        }
        let Ok(parsed_id) = peer.node_id.parse::<berth_mesh::NodeId>() else {
            continue;
        };
        let target = berth_mesh::format_mesh_target(&parsed_id);
        let desired_name = peer.name.trim();
        let base_name = if desired_name.is_empty() {
            parsed_id.fmt_short().to_string()
        } else {
            desired_name.to_owned()
        };

        if let Some(row) = by_target.get(&target) {
            store_berth(mount_root, row.id, Some("mesh"));
            if row.name != base_name && !used_names.contains(&base_name) {
                let mut active: device::ActiveModel = row.clone().into();
                active.name = Set(base_name.clone());
                active.updated_at = Set(Utc::now());
                active.update(conn).await.map_err(|e| e.to_string())?;
                used_names.remove(&row.name);
                used_names.insert(base_name);
                updated += 1;
            }
            continue;
        }

        // 若名称与现有 SSH 设备冲突，追加短 NodeId 后缀，绝不覆盖已有 SSH 设备。
        let unique_name = if used_names.contains(&base_name) {
            format!("{base_name} ({})", parsed_id.fmt_short())
        } else {
            base_name
        };

        let now = Utc::now();
        let inserted = device::ActiveModel {
            id: NotSet,
            name: Set(unique_name.clone()),
            ssh_target: Set(target.clone()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(conn)
        .await
        .map_err(|e| e.to_string())?;

        store_berth(mount_root, inserted.id, Some("mesh"));
        used_names.insert(unique_name);
        by_target.insert(target, inserted);
        added += 1;
    }

    Ok(MeshSyncSummary {
        added,
        updated,
        peers: resp.peers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_offline_device_logs_its_first_drop_and_its_return_but_not_every_retry() {
        let connecting = client::Status::Connecting { attempt: 3 };
        let offline = client::Status::Offline {
            error: "connection timed out".into(),
            reason_code: client::ErrorReason::Unresponsive,
            attempt: 3,
            retry_in_ms: 15_000,
        };
        let online = client::Status::Online {
            rtt_ms: Some(20),
            transport: client::TransportKind::Mesh,
            mesh_path: None,
        };
        // 刚断开（还没记下断开时刻）：记
        assert!(!is_reconnect_churn(false, &offline));
        assert!(!is_reconnect_churn(false, &connecting));
        // 断开期间的每轮重连：不记
        assert!(is_reconnect_churn(true, &connecting));
        assert!(is_reconnect_churn(true, &offline));
        // 恢复：记
        assert!(!is_reconnect_churn(true, &online));
    }

    #[test]
    fn compose_line_layers_link_gui_and_tunnel() {
        let online = client::Status::Online {
            rtt_ms: Some(20),
            transport: client::TransportKind::Ssh,
            mesh_path: None,
        };
        let degraded = client::Status::Degraded {
            rtt_ms: 900,
            transport: client::TransportKind::Mesh,
            mesh_path: None,
        };
        let offline = client::Status::Offline {
            error: "x".into(),
            reason_code: client::ErrorReason::NetworkUnreachable,
            attempt: 1,
            retry_in_ms: 500,
        };
        let connecting = client::Status::Connecting { attempt: 0 };
        let window = Gui::Unavailable("device.windowUnavailable".into());
        let state = |line: Line| (line.state, line.reason);

        // 链路不在线：GUI 与隧道不看。
        assert_eq!(state(compose_line(&offline, &window, true)), ("offline", None));
        assert_eq!(state(compose_line(&connecting, &Gui::Ready, false)), ("connecting", None));
        // 链路在线：没判定过也按在线报（由前端取端口时判定）。
        assert_eq!(state(compose_line(&online, &Gui::Unknown, false)), ("online", None));
        assert_eq!(state(compose_line(&degraded, &Gui::Ready, false)), ("online", None));
        // GUI 不可用带原因码，优先于隧道故障。
        assert_eq!(
            state(compose_line(&online, &window, true)),
            ("unavailable", Some("device.windowUnavailable".into()))
        );
        // 隧道故障等复核：connecting。
        assert_eq!(state(compose_line(&online, &Gui::Ready, true)), ("connecting", None));
        assert_eq!(
            serde_json::to_value(compose_line(&online, &Gui::Unknown, false)).unwrap(),
            json!({ "state": "online" })
        );
    }

    #[test]
    fn recheck_allowed_throttles_per_interval() {
        let start = std::time::Instant::now();
        // 从没执行过：放行
        assert!(recheck_allowed(None, start));
        // 间隔内：拒绝
        assert!(!recheck_allowed(Some(start), start + Duration::from_secs(3)));
        assert!(!recheck_allowed(Some(start), start + RECHECK_MIN_INTERVAL - Duration::from_millis(1)));
        // 满间隔：放行
        assert!(recheck_allowed(Some(start), start + RECHECK_MIN_INTERVAL));
        assert!(recheck_allowed(Some(start), start + Duration::from_secs(60)));
        // 全局唤醒刷新时间戳后，紧随其后的单台请求按新时间戳拒绝
        let woke = start + Duration::from_secs(30);
        assert!(recheck_allowed(Some(start), woke));
        assert!(!recheck_allowed(Some(woke), woke + Duration::from_secs(5)));
    }

    #[test]
    fn global_wake_refreshes_recheck_timestamps() {
        let mut last: HashMap<i32, std::time::Instant> = HashMap::new();
        let old = std::time::Instant::now();
        last.insert(1, old);
        let woke = old + Duration::from_secs(20);
        note_wake(&mut last, [1, 2], woke);
        assert_eq!(last[&1], woke);
        assert!(!recheck_allowed(last.get(&1).copied(), woke + Duration::from_secs(1)));
        assert!(!recheck_allowed(last.get(&2).copied(), woke + Duration::from_secs(1)));
        assert!(recheck_allowed(last.get(&3).copied(), woke));
    }

    #[test]
    fn gui_of_overview_reads_window_hostable_and_protocol() {
        let remote = berth_node::REMOTE_PROTOCOL;
        assert_eq!(gui_of_overview(&json!({ "remote": remote, "window": {} })), Ok(()));
        assert_eq!(
            gui_of_overview(&json!({ "remote": remote, "window": null })),
            Err("device.windowUnavailable")
        );
        assert_eq!(
            gui_of_overview(&json!({ "remote": remote, "window": null, "hostable": true })),
            Ok(())
        );
        assert_eq!(gui_of_overview(&json!({ "remote": remote })), Err("device.berthOutdated"));
        assert_eq!(gui_of_overview(&json!({ "window": {} })), Err("device.berthOutdated"));
    }

    #[test]
    fn ssh_config_hosts_skips_patterns_and_comments() {
        let config = "Host *\n  User x\n  Host mac  server # comment\nhost !bad dev?\nHost mac\nHostName 1.2.3.4\n";
        assert_eq!(ssh_config_hosts(config), ["mac", "server"]);
    }

    #[test]
    fn valid_target_normalizes_ports_and_rejects_injections() {
        assert_eq!(valid_target(" m@100.0.0.3 "), Ok("m@100.0.0.3".into()));
        assert_eq!(valid_target("prod-box"), Ok("prod-box".into()));
        assert_eq!(
            valid_target("ssh://m@100.0.0.3:2222"),
            Ok("ssh://m@100.0.0.3:2222".into())
        );
        assert_eq!(
            valid_target("user@10.0.0.1:2222"),
            Ok("ssh://user@10.0.0.1:2222".into())
        );
        assert_eq!(
            valid_target("10.0.0.1:2222"),
            Ok("ssh://10.0.0.1:2222".into())
        );
        assert_eq!(
            valid_target("[::1]:2222"),
            Ok("ssh://[::1]:2222".into())
        );
        assert_eq!(
            valid_target("user@[::1]:2222"),
            Ok("ssh://user@[::1]:2222".into())
        );
        assert_eq!(
            valid_target("ssh -p 2222 user@host"),
            Ok("ssh://user@host:2222".into())
        );
        assert_eq!(
            valid_target("ssh user@host -p 2222"),
            Ok("ssh://user@host:2222".into())
        );
        assert_eq!(
            valid_target("ssh user@host"),
            Ok("user@host".into())
        );
        // 裸 IPv6 地址不应被误判为 host:port
        assert_eq!(valid_target("fe80::1"), Ok("fe80::1".into()));

        // 非法选项注入、控制字符、多余 token 一律拒绝
        assert!(valid_target("-oProxyCommand=x").is_err());
        assert!(valid_target("ssh -oProxyCommand=x user@host").is_err());
        assert!(valid_target("ssh -p 0 user@host").is_err());
        assert!(valid_target("ssh -p abc user@host").is_err());
        assert!(valid_target("ssh user@host extra").is_err());
        assert!(valid_target("a b").is_err());
        assert!(valid_target("user@host\nwhoami").is_err());
        assert!(valid_target("").is_err());
    }

    #[test]
    fn probe_config_persists_and_preserves_unknown_fields() {
        let dir = tempfile::tempdir().unwrap();
        let mount_root = dir.path().join("remote");

        // 模拟磁盘上存在未来版本写入的未知字段
        let local_dir = probe_dir(&mount_root, 0);
        std::fs::create_dir_all(&local_dir).unwrap();
        std::fs::write(
            local_dir.join("probe.json"),
            r#"{
                "meta": { "region": "JP", "futureMetaField": "keep-me" },
                "futureTopField": { "enabled": true }
            }"#,
        )
        .unwrap();

        let loaded = load_probe_config(&mount_root, 0).unwrap();
        assert_eq!(
            loaded.meta.as_ref().and_then(|m| m.region.as_deref()),
            Some("JP")
        );
        assert_eq!(
            loaded.extra.get("futureTopField"),
            Some(&json!({ "enabled": true }))
        );

        // 通过 save_probe_config 更新已知字段后，未知字段仍然完整保留
        let updated = DeviceProbeConfig {
            meta: Some(DeviceProbeMeta {
                region: Some("SG".into()),
                note: Some("主力机".into()),
                price_amount: Some(5.49),
                price_currency: Some("USD".into()),
                price_period: Some("month".into()),
                expires_at: Some("2027-01-15".into()),
                extra: Default::default(),
            }),
            traffic: Some(TrafficQuotaConfig {
                limit_bytes: 1024 * 1024 * 1024,
                reset_day: 31, // 应被钳位至 28
                mode: berth_node::probe::TrafficMode::Tx,
            }),
            monitors: vec![ProbeMonitorTarget {
                id: "ct".into(),
                name: "电信".into(),
                host: "1.1.1.1".into(),
                port: 443,
                interval_secs: 3, // 应被钳位至下限 10
            }],
            is_watcher: Some(true),
            extra: Default::default(),
        };

        let saved = save_probe_config(&mount_root, 0, updated).unwrap();
        assert_eq!(saved.traffic.as_ref().unwrap().reset_day, 28);
        assert_eq!(saved.monitors[0].interval_secs, 10);
        assert_eq!(
            saved.extra.get("futureTopField"),
            Some(&json!({ "enabled": true }))
        );
        assert_eq!(
            saved.meta.as_ref().unwrap().extra.get("futureMetaField"),
            Some(&json!("keep-me"))
        );

        let reloaded = load_probe_config(&mount_root, 0).unwrap();
        assert_eq!(reloaded, saved);
        assert!(local_dir.join("probe.json").exists());
        assert!(load_probe_config(&mount_root, 42).is_none());
    }

    #[tokio::test]
    async fn export_and_import_preserves_probe_configs_and_stays_backward_compatible() {
        // 源实例：写入 2 台设备（1 台带探针配置，1 台不带）+ 本机探针配置
        let src_db = crate::db::test_helpers::fresh_in_memory_db().await;
        let src_dir = tempfile::tempdir().unwrap();
        let src_mount = src_dir.path().join("remote");

        let now = Utc::now();
        let dev_a = device::ActiveModel {
            id: NotSet,
            name: Set("tokyo".into()),
            ssh_target: Set("root@10.0.0.1".into()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(&src_db.conn)
        .await
        .unwrap();

        let _dev_b = device::ActiveModel {
            id: NotSet,
            name: Set("plain".into()),
            ssh_target: Set("root@10.0.0.2".into()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(&src_db.conn)
        .await
        .unwrap();

        let tokyo_cfg = DeviceProbeConfig {
            meta: Some(DeviceProbeMeta {
                region: Some("JP".into()),
                note: Some("东京主力".into()),
                price_amount: Some(5.5),
                price_currency: Some("USD".into()),
                price_period: Some("month".into()),
                expires_at: Some("2027-03-01".into()),
                extra: Default::default(),
            }),
            traffic: Some(TrafficQuotaConfig {
                limit_bytes: 500 * 1024 * 1024 * 1024,
                reset_day: 12,
                mode: berth_node::probe::TrafficMode::Both,
            }),
            monitors: vec![ProbeMonitorTarget {
                id: "ct".into(),
                name: "电信".into(),
                host: "1.1.1.1".into(),
                port: 443,
                interval_secs: 60,
            }],
            is_watcher: Some(true),
            extra: Default::default(),
        };
        save_probe_config(&src_mount, dev_a.id, tokyo_cfg.clone()).unwrap();

        let local_cfg = DeviceProbeConfig {
            meta: Some(DeviceProbeMeta {
                region: Some("CN".into()),
                note: Some("本机工作站".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        save_probe_config(&src_mount, 0, local_cfg.clone()).unwrap();

        // 1. 导出：version=1，携带 probeConfig 与 localProbeConfig，无配置设备不带 probeConfig
        let exported = device_export(&src_db.conn, &src_mount).await.unwrap();
        assert_eq!(exported["version"], 1);
        assert!(exported.get("localProbeConfig").is_some());
        let exported_devices = exported["devices"].as_array().unwrap();
        assert_eq!(exported_devices.len(), 2);
        let exp_plain = exported_devices
            .iter()
            .find(|d| d["name"] == "plain")
            .unwrap();
        assert!(exp_plain.get("probeConfig").is_none());
        let exp_tokyo = exported_devices
            .iter()
            .find(|d| d["name"] == "tokyo")
            .unwrap();
        assert_eq!(exp_tokyo["probeConfig"]["meta"]["region"], "JP");

        // 2. 导入到目标实例（模拟正式版里已存在 tokyo 但尚未配置探针）
        let dst_db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dst_dir = tempfile::tempdir().unwrap();
        let dst_mount = dst_dir.path().join("remote");

        let pre_existing = device::ActiveModel {
            id: NotSet,
            name: Set("tokyo".into()),
            ssh_target: Set("root@10.0.0.1".into()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(&dst_db.conn)
        .await
        .unwrap();
        assert!(load_probe_config(&dst_mount, pre_existing.id).is_none());

        let result = device_import(&dst_db.conn, &dst_mount, &exported)
            .await
            .unwrap();
        assert_eq!(result["added"], 1); // 新增 plain
        assert_eq!(result["skipped"], 1); // tokyo 已存在
        assert_eq!(result["probeUpdated"], 2); // localProbeConfig + tokyo 补齐探针配置

        // 已存在的 tokyo 已补齐探针配置
        let restored_tokyo = load_probe_config(&dst_mount, pre_existing.id).unwrap();
        assert_eq!(restored_tokyo, tokyo_cfg);

        // 本机探针配置已还原
        let restored_local = load_probe_config(&dst_mount, 0).unwrap();
        assert_eq!(restored_local, local_cfg);

        // 3. 兼容不含 probeConfig / localProbeConfig 的旧版 JSON
        let legacy = json!({
            "version": 1,
            "devices": [
                { "name": "legacy-box", "target": "user@10.0.0.9" }
            ]
        });
        let legacy_res = device_import(&dst_db.conn, &dst_mount, &legacy)
            .await
            .unwrap();
        assert_eq!(legacy_res["added"], 1);
        assert_eq!(legacy_res["skipped"], 0);
        assert_eq!(legacy_res["probeUpdated"], 0);
    }

    #[tokio::test]
    async fn probe_templates_persist_apply_and_export_import() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dir = tempfile::tempdir().unwrap();
        let mount_root = dir.path().join("remote");

        let now = Utc::now();
        let dev1 = device::ActiveModel {
            id: NotSet,
            name: Set("box-1".into()),
            ssh_target: Set("root@10.0.1.1".into()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(&db.conn)
        .await
        .unwrap();

        // 给 box-1 预先配置一个目标（与模板中一个目标同 host:port，验证 merge 去重）
        save_probe_config(
            &mount_root,
            dev1.id,
            DeviceProbeConfig {
                monitors: vec![ProbeMonitorTarget {
                    id: "existing-ct".into(),
                    name: "原有电信".into(),
                    host: "1.1.1.1".into(),
                    port: 443,
                    interval_secs: 60,
                }],
                ..Default::default()
            },
        )
        .unwrap();

        let template_monitors = vec![
            ProbeMonitorTarget {
                id: "tpl-ct".into(),
                name: "电信".into(),
                host: "1.1.1.1".into(),
                port: 443,
                interval_secs: 60,
            },
            ProbeMonitorTarget {
                id: "tpl-cu".into(),
                name: "联通".into(),
                host: "8.8.8.8".into(),
                port: 443,
                interval_secs: 60,
            },
        ];

        // 1. 模板读写
        let saved_tpl = save_probe_templates(&mount_root, template_monitors.clone()).unwrap();
        assert_eq!(saved_tpl.len(), 2);
        assert_eq!(load_probe_templates(&mount_root), saved_tpl);

        // 2. merge 模式批量应用（含本机）
        let merge_res = device_probe_apply_template(
            &db.conn,
            &mount_root,
            &json!({
                "monitors": template_monitors,
                "mode": "merge",
                "includeLocal": true,
            }),
        )
        .await
        .unwrap();
        assert_eq!(merge_res["updated"], 2);
        let box1_merged = load_probe_config(&mount_root, dev1.id).unwrap();
        assert_eq!(box1_merged.monitors.len(), 2);
        assert_eq!(box1_merged.monitors[0].id, "existing-ct");
        assert_eq!(box1_merged.monitors[1].host, "8.8.8.8");

        // 3. replace 模式批量应用（不含本机）
        let replace_res = device_probe_apply_template(
            &db.conn,
            &mount_root,
            &json!({
                "monitors": [template_monitors[1]],
                "mode": "replace",
                "includeLocal": false,
            }),
        )
        .await
        .unwrap();
        assert_eq!(replace_res["updated"], 1);
        let box1_replaced = load_probe_config(&mount_root, dev1.id).unwrap();
        assert_eq!(box1_replaced.monitors.len(), 1);
        assert_eq!(box1_replaced.monitors[0].host, "8.8.8.8");

        // 4. 导出携带 probeTemplates，导入到新实例自动还原
        let exported = device_export(&db.conn, &mount_root).await.unwrap();
        assert_eq!(exported["probeTemplates"].as_array().unwrap().len(), 2);

        let dst_db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dst_dir = tempfile::tempdir().unwrap();
        let dst_mount = dst_dir.path().join("remote");
        device_import(&dst_db.conn, &dst_mount, &exported)
            .await
            .unwrap();
        assert_eq!(load_probe_templates(&dst_mount).len(), 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mesh_join_sync_and_connect_without_ssh() {
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let hub_dir = tempfile::tempdir().unwrap();
        let local_dir = tempfile::tempdir().unwrap();
        let remote_dir = tempfile::tempdir().unwrap();

        let bind_any = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        let hub = berth_mesh::hub::HubServer::start(berth_mesh::hub::HubConfig::new(
            bind_any,
            bind_any,
            hub_dir.path().to_path_buf(),
        ))
        .await
        .expect("start local hub");
        let hub_url = format!("http://{}", hub.api_addr());
        let join_token = hub
            .store()
            .create_token(Some("ac-m07".into()), Some(600))
            .expect("create token")
            .token;

        // 1. 远端实例 B 入网并启动 IrohNodeListener（响应 Request::Device 返回设备概览与项目列表）。
        let (remote_id, remote_membership) = berth_mesh::join_hub(
            remote_dir.path(),
            &hub_url,
            &join_token,
            "shared-box",
            "0.40.5",
        )
        .await
        .expect("remote join");
        let remote_ep = berth_mesh::MeshEndpoint::bind(
            berth_mesh::MeshEndpointConfig::new(remote_id)
                .with_relay_url(remote_membership.parsed_relay_url().ok()),
        )
        .await
        .expect("bind remote endpoint");
        tokio::time::timeout(Duration::from_secs(10), remote_ep.endpoint().online())
            .await
            .expect("remote online on relay");

        let allowlist = berth_mesh::PeerAllowlist::new();
        let listener = berth_mesh::IrohNodeListener::new(
            remote_ep.endpoint().clone(),
            allowlist.clone(),
        );
        let remote_server = tokio::spawn(async move {
            if let Ok(Some(accepted)) = listener.accept().await {
                let berth_node::client::Link {
                    mut reader,
                    mut writer,
                    guard: _guard,
                    ..
                } = accepted.into_link();
                let mut session = berth_node::Session::server();
                let mut decoder = berth_node::Decoder::synced();
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    while let Some(event) = session.poll_event() {
                        let berth_node::Event::Message(msg) = event else {
                            continue;
                        };
                        if msg.reply {
                            continue;
                        }
                        if let Ok((Request::Device, _)) =
                            berth_node::api::decode::<Request>(&msg.payload)
                        {
                            let payload = berth_node::api::encode(
                                &berth_node::api::Reply::Ok(json!({
                                    "host": "shared-box",
                                    "os": "linux",
                                    "arch": "x86_64",
                                    "version": "0.40.5",
                                    "projects": [{ "id": 1, "name": "berth-dev", "path": "/srv/berth-dev" }],
                                })),
                                &[],
                            );
                            session.send(berth_node::Outgoing::reply(
                                msg.id,
                                msg.priority,
                                payload,
                            ));
                        }
                    }
                    while let Some(bytes) = session.poll_transmit(std::time::Instant::now()) {
                        if writer.write_all(&bytes).await.is_err() {
                            return;
                        }
                    }
                    if writer.flush().await.is_err() {
                        return;
                    }
                    match reader.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => {
                            decoder.push(&buf[..n]);
                            while let Ok(Some(frame)) = decoder.next_frame() {
                                if session.handle(std::time::Instant::now(), frame).is_err() {
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        });

        // 2. 本地实例 A 已有手工 SSH 设备 `shared-box`，验证 mesh 同步不会覆盖它。
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let mount_root = local_dir.path().join("remote");
        let emitter = EventEmitter::host(|_, _| {});
        let now = Utc::now();
        let manual_ssh = device::ActiveModel {
            id: NotSet,
            name: Set("shared-box".into()),
            ssh_target: Set("ops@ssh-box.example.com".into()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(&db.conn)
        .await
        .unwrap();

        let joined = dispatch(
            &db,
            &emitter,
            &mount_root,
            "device.meshJoin",
            &json!({
                "hubUrl": hub_url,
                "token": join_token,
                "name": "local-mac",
            }),
        )
        .await
        .expect("local meshJoin");
        assert_eq!(joined["joined"], true);
        assert_eq!(joined["added"], 1);
        let local_node_id: berth_mesh::NodeId =
            joined["nodeId"].as_str().unwrap().parse().unwrap();
        allowlist.allow(local_node_id);

        // 校验手工 SSH 设备原样保留，同时新增了一条 mesh:// 设备。
        let all_devices = device::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all_devices.len(), 2);
        assert!(all_devices
            .iter()
            .any(|d| d.id == manual_ssh.id && d.ssh_target == "ops@ssh-box.example.com"));
        let mesh_dev = all_devices
            .iter()
            .find(|d| d.ssh_target.starts_with("mesh://"))
            .expect("mesh device inserted");
        assert_ne!(mesh_dev.name, "shared-box");

        // 3. 无需 SSH，直接经 devices::dispatch 触发建连并拉取设备概览与项目列表。
        let _ = dispatch(
            &db,
            &emitter,
            &mount_root,
            "device.node",
            &json!({ "deviceId": mesh_dev.id }),
        )
        .await
        .expect("device.node over mesh");

        let reply = dispatch(
            &db,
            &emitter,
            &mount_root,
            "device.request",
            &json!({
                "deviceId": mesh_dev.id,
                "request": { "op": "device" },
            }),
        )
        .await
        .expect("device.request over mesh");
        assert_eq!(reply["result"]["host"], "shared-box");
        assert_eq!(reply["result"]["projects"][0]["name"], "berth-dev");

        // 清理连接与服务。
        let _ = dispatch(&db, &emitter, &mount_root, "device.meshLeave", &json!({})).await;
        remote_ep.close().await;
        let _ = tokio::time::timeout(Duration::from_secs(5), remote_server).await;
        hub.shutdown().await.expect("shutdown hub");
    }

    #[tokio::test]
    async fn streams_of_a_restarted_peer_end_instead_of_waiting_for_keepalive() {
        let (pushes, pushes_rx) = tokio::sync::mpsc::unbounded_channel();
        let (sessions, sessions_rx) = tokio::sync::watch::channel(0u64);
        let sinks: PushSinks = Default::default();
        let (tx, mut stream) = tokio::sync::mpsc::unbounded_channel();
        sinks.lock().unwrap().insert(7, tx);
        tokio::spawn(route_pushes(pushes_rx, sessions_rx, sinks));
        // 首次连上：先登记的流照常收推送。
        sessions.send(1).unwrap();
        pushes.send((Push::Data { stream: 7, offset: 0 }, b"x".to_vec())).unwrap();
        assert_eq!(stream.recv().await.unwrap().1, b"x");
        // 对方重启、会话换新：流立即结束。
        sessions.send(2).unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(1), stream.recv()).await;
        assert!(ended.expect("stream should end").is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dialing_waits_for_the_mesh_identity_to_be_released() {
        let dir = tempfile::tempdir().unwrap();
        berth_mesh::MeshMembership {
            hub_url: "http://127.0.0.1:9".into(),
            relay_url: String::new(),
            device_credential: "cred".into(),
            node_id: String::new(),
            device_name: "box".into(),
            hub_node_id: None,
        }
        .save(dir.path())
        .unwrap();
        // 兜底节点持有身份，1 秒后让出
        let holder = berth_mesh::MeshInboundDaemon::start(dir.path(), "test", |_, _| async {})
            .await
            .unwrap()
            .expect("joined");
        let release = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            holder.shutdown().await;
        });
        assert!(mesh_handle_for_dial(dir.path()).await.is_ok());
        release.await.unwrap();
        stop_mesh_inbound(dir.path()).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mesh_join_auto_starts_inbound_daemon_and_leave_stops_it() {
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        let hub_dir = tempfile::tempdir().unwrap();
        let desktop_dir = tempfile::tempdir().unwrap();
        let peer_dir = tempfile::tempdir().unwrap();

        let bind_any = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        let hub = berth_mesh::hub::HubServer::start(berth_mesh::hub::HubConfig::new(
            bind_any,
            bind_any,
            hub_dir.path().to_path_buf(),
        ))
        .await
        .expect("start hub");
        let hub_url = format!("http://{}", hub.api_addr());
        let join_token = hub
            .store()
            .create_token(Some("inbound-test".into()), Some(600))
            .expect("create token")
            .token;

        // 1. 对端设备先入网并授予管理端权限，使桌面端入网时就能在首次白名单同步中将其纳入授权列表。
        let (peer_id, peer_membership) =
            berth_mesh::join_hub(peer_dir.path(), &hub_url, &join_token, "peer-box", "0.40.5")
                .await
                .expect("peer join");
        hub.store()
            .set_controller(&peer_id.node_id().to_string(), true)
            .expect("grant peer controller");

        // 2. 桌面端仅调用 `device.meshJoin`（不手动启动任何 IrohNodeListener）。
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let mount_root = desktop_dir.path().join("remote");
        let emitter = EventEmitter::host(|_, _| {});
        let joined = dispatch(
            &db,
            &emitter,
            &mount_root,
            "device.meshJoin",
            &json!({
                "hubUrl": hub_url,
                "token": join_token,
                "name": "desktop-gui",
            }),
        )
        .await
        .expect("desktop meshJoin");
        let desktop_node_id: berth_mesh::NodeId =
            joined["nodeId"].as_str().unwrap().parse().unwrap();

        // 3. 对端直接经自建中继连入桌面端，验证能收到 Request::Device 与 Request::Stats 回复。
        let peer_ep = berth_mesh::MeshEndpoint::bind(
            berth_mesh::MeshEndpointConfig::new(peer_id)
                .with_relay_url(peer_membership.parsed_relay_url().ok())
                .with_relay_only(true),
        )
        .await
        .expect("bind peer endpoint");
        tokio::time::timeout(Duration::from_secs(10), peer_ep.endpoint().online())
            .await
            .expect("peer online");

        let connector = berth_mesh::iroh_connector_with_relay(
            peer_ep.endpoint().clone(),
            desktop_node_id,
            peer_membership.parsed_relay_url().ok(),
        );
        let (client, _pushes) = Client::start(connector);
        let (device_val, _) = client
            .request(&Request::Device, &[], Duration::from_secs(10))
            .await
            .expect("peer should reach desktop inbound daemon");
        assert_eq!(device_val["version"], env!("CARGO_PKG_VERSION"));
        // 客户端按 `remote` 判定对方是否需要升级：宿主必须与 `berth node serve` 报同一份字段。
        assert_eq!(device_val["remote"], berth_node::REMOTE_PROTOCOL);
        // 探针与目录浏览与 CLI 节点同等可用（不回 unsupported）。
        client
            .request(&Request::ProbeSnapshot, &[], Duration::from_secs(10))
            .await
            .expect("probe snapshot over mesh");
        client
            .request(&Request::Dirs { path: None }, &[], Duration::from_secs(10))
            .await
            .expect("dirs over mesh");

        // 4. 命令经控制通道借宿主的端点连对端：不另开同身份端点；身份不是本实例的回 not_found。
        #[cfg(unix)]
        {
            use berth_control_proto::MeshDialParams;
            let peer_node = berth_mesh::MeshInboundDaemon::start_hub(
                peer_dir.path(),
                "9.9.9",
                berth_node::server::Hub::new(
                    Arc::new(MeshHost { data_dir: peer_dir.path().to_path_buf(), conn: Arc::default() }),
                    MESH_SESSION_LINGER,
                ),
            );
            drop(client);
            peer_ep.close().await;
            let peer_node = peer_node.await.expect("peer inbound").expect("peer joined");
            let dial = |self_node_id: String| MeshDialParams {
                self_node_id,
                node_id: peer_node.node_id().to_string(),
            };
            let refused = crate::control::dial_for_test(desktop_dir.path(), &dial("other".into())).await;
            assert_eq!(refused.err(), Some(berth_control_proto::ErrorKind::NotFound));
            let stream = crate::control::dial_for_test(desktop_dir.path(), &dial(desktop_node_id.to_string()))
                .await
                .expect("dial through the host");
            let mut stream = Some(stream);
            let (via_host, _pushes) = Client::start(Box::new(move || {
                let stream = stream.take();
                Box::pin(async move {
                    let (reader, writer) = tokio::io::split(stream.ok_or(std::io::ErrorKind::NotConnected)?);
                    Ok(client::Link {
                        reader: Box::new(reader),
                        writer: Box::new(writer),
                        reason: None,
                        guard: None,
                        mesh_path: None,
                    })
                })
            }));
            via_host
                .request(&Request::Device, &[], Duration::from_secs(10))
                .await
                .expect("peer answers through the host");
            peer_node.shutdown().await;
        }

        // 5. 调用 `device.meshLeave` 后，共享入站守护必须被移除并关闭。
        let left = dispatch(&db, &emitter, &mount_root, "device.meshLeave", &json!({}))
            .await
            .expect("desktop meshLeave");
        assert_eq!(left["joined"], false);
        assert!(
            !MESH_INBOUND.lock().await.contains_key(desktop_dir.path()),
            "meshLeave 后必须停止并清理入站守护"
        );

        #[cfg(not(unix))]
        {
            drop(client);
            peer_ep.close().await;
        }
        hub.shutdown().await.expect("shutdown hub");
    }
}
