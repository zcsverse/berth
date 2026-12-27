//! 宿主无关的后台服务：桌面与 berth-host 在核心就绪后各调一次 [`start`]。

use std::sync::Arc;

use crate::commands::todo_scheduler;
use crate::Core;

/// 启动后台服务。都是尽力而为：单项失败只记日志，不影响宿主启动。
pub fn start(core: &Arc<Core>) {
    // 插件 / 空间数据目录的变更通知（界面跟着重读）。
    crate::data_watch::init(core.emitter.clone());
    core.terminals.start_lifecycle_watcher(core.emitter.clone());
    // Hub 轻量同步后台桥（未入网的单机实例静默保持未启用状态）。
    crate::commands::hub_sync::start_background_bridge(
        core.db.conn.clone(),
        core.data_dir.clone(),
        core.hub_sync.clone(),
        core.emitter.clone(),
    );
    start_todo_scheduler(core);
    // 登录账号的额度：没有窗口打开的设备也定时读，好让组网里的其他设备看到。
    // 服务商余额要联网，且各设备共用同一份，留给开着窗口的设备查。
    {
        let engine = core.hub_sync.clone();
        crate::rt::spawn(async move {
            loop {
                if engine.status().configured {
                    crate::model_provider::usage::read_all_with_providers(None, false, None).await;
                }
                tokio::time::sleep(std::time::Duration::from_secs(5 * 60)).await;
            }
        });
    }
    // 本机流量账本与延迟探测：没有页面打开也持续采集。
    {
        let data_dir = core.data_dir.clone();
        crate::rt::spawn(async move { drop(crate::devices::host_probe(&data_dir)) });
    }
    // 服务商凭据代理与用量遥测（OTLP）：端口被占（CLI 代理在跑）则跳过。
    crate::rt::spawn(crate::model_provider::proxy::host(core.db.conn.clone()));
    #[cfg(feature = "os-keyring")]
    crate::rt::spawn(crate::model_provider::secrets::import_legacy_keyring(core.db.conn.clone()));
    // 长时间运行后 glibc 留着的空闲页定期还给系统。
    crate::platform::memory::spawn_periodic_trim();

    // 日志：数据库就绪后按持久化的级别覆盖默认级别，并接上实时日志（`logs://appended`）。
    if let Some(hub) = crate::logging::hub::log_hub() {
        hub.set_emitter(core.emitter.clone());
    }
    {
        let conn = core.db.conn.clone();
        crate::rt::spawn(async move { crate::logging::init::apply_persisted_level(&conn).await });
    }

    // 回收没绑定会话的聊天草稿目录（发送前的草稿、已删会话留下的目录）；仍在用的留到下次。
    {
        let (conn, data_dir) = (core.db.conn.clone(), core.data_dir.clone());
        crate::rt::spawn(async move {
            match crate::commands::conversations::gc_orphan_chat_dirs_core(&conn, &data_dir).await {
                Ok(n) if n > 0 => {
                    tracing::info!("[conversations] chat-dir GC: reclaimed {n} orphan scratch dir(s)")
                }
                Ok(_) => {}
                Err(err) => tracing::error!("[conversations] chat-dir GC failed: {err}"),
            }
        });
    }

    // 旧 ACP 垃圾位于正式版共享缓存；dev 实例不清扫正式版目录。
    if !crate::instance::is_dev() {
        std::thread::spawn(|| {
            let _ = std::panic::catch_unwind(crate::berth_agents::binary_cache::sweep_trash);
        });
    }
}

/// 定时待办调度：同一数据实例只有一个进程调度（锁文件），deadline 驱动，待办变更即时唤醒。
fn start_todo_scheduler(core: &Arc<Core>) {
    // 锁文件名沿用旧版：新旧版本同时在跑时仍只有一个在调度。
    let lock_path = core
        .data_dir
        .join(format!("{}.automations.lock", crate::db::database_file_name()));
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .ok()
        .and_then(|file| file.try_lock().ok().map(|_| file));
    let Some(lock) = lock else {
        tracing::info!("[todo] scheduler lock unavailable; scheduler disabled in this process");
        return;
    };
    let core = core.clone();
    crate::rt::spawn(async move {
        let _lock = lock;
        let mut state = todo_scheduler::TodoSchedulerState::default();
        let mut hub_rx = core.hub_sync.subscribe();
        let mut hub_rx_open = true;
        loop {
            todo_scheduler::scheduler_tick(
                &core.db,
                &core.data_dir,
                &core.hub_sync,
                &core.terminals,
                core.emitter.clone(),
                &mut state,
            )
            .await;
            let next = tokio::time::Instant::now()
                + todo_scheduler::scheduler_sleep(&core.hub_sync, &state);
            // 与待办无关的同步事件不提前唤醒。
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(next) => break,
                    _ = todo_scheduler::SCHEDULER_WAKE.notified() => break,
                    event = hub_rx.recv(), if hub_rx_open => match event {
                        Ok(event) if !should_wake_todo_on_hub_event(&event) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => hub_rx_open = false,
                        _ => break,
                    }
                }
            }
        }
    });
}

/// 判断 HubSync 广播事件是否需要立即唤醒待办调度器。
fn should_wake_todo_on_hub_event(event: &berth_mesh::HubSyncEngineEvent) -> bool {
    match event {
        berth_mesh::HubSyncEngineEvent::Change(header) => {
            header.kind == berth_mesh::protocol::SyncKind::Todo
        }
        berth_mesh::HubSyncEngineEvent::CatalogSynced { .. }
        | berth_mesh::HubSyncEngineEvent::Status(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hub_event_filter_only_wakes_todo_for_relevant_events() {
        let todo_header = berth_mesh::protocol::SyncItemHeader {
            kind: berth_mesh::protocol::SyncKind::Todo,
            id: "t-1".into(),
            revision: 1,
            seq: 1,
            meta: serde_json::json!({}),
            updated_at: 0,
            updated_by: "node-a".into(),
            deleted: false,
        };
        assert!(should_wake_todo_on_hub_event(
            &berth_mesh::HubSyncEngineEvent::Change(todo_header)
        ));

        let provider_header = berth_mesh::protocol::SyncItemHeader {
            kind: berth_mesh::protocol::SyncKind::Provider,
            id: "p-1".into(),
            revision: 1,
            seq: 2,
            meta: serde_json::json!({}),
            updated_at: 0,
            updated_by: "node-a".into(),
            deleted: false,
        };
        assert!(!should_wake_todo_on_hub_event(
            &berth_mesh::HubSyncEngineEvent::Change(provider_header)
        ));

        assert!(should_wake_todo_on_hub_event(
            &berth_mesh::HubSyncEngineEvent::CatalogSynced {
                latest_seq: 3,
                count: 1,
            }
        ));
    }
}
