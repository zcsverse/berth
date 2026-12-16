//! 宿主无关的后台服务：桌面与 berth-host 在核心就绪后各调一次 [`start`]。

use std::sync::Arc;

use crate::commands::automations;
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
    start_automation_scheduler(core);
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

    // 插件预览服务：回收死掉的子进程与无人引用的残留（`BERTH_PREVIEW_WATCH_IDLE_TIMEOUT_SECS`，0 关闭）。
    if let Some(idle_timeout) = crate::preview_watch::idle_timeout_from_env() {
        crate::rt::spawn(crate::preview_watch::preview_idle_sweep_task(
            idle_timeout,
            std::time::Duration::from_secs(crate::preview_watch::SWEEP_INTERVAL_SECS),
        ));
    }

    // 旧 ACP 垃圾位于正式版共享缓存；dev 实例不清扫正式版目录。
    if !crate::instance::is_dev() {
        std::thread::spawn(|| {
            let _ = std::panic::catch_unwind(crate::berth_agents::binary_cache::sweep_trash);
        });
    }
}

/// 自动化调度：同一数据实例只有一个进程调度（锁文件），deadline 驱动，计划变更即时唤醒。
fn start_automation_scheduler(core: &Arc<Core>) {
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
        tracing::info!("[automation] scheduler lock unavailable; scheduler disabled in this process");
        return;
    };
    let core = core.clone();
    crate::rt::spawn(async move {
        let _lock = lock;
        let mut state = automations::SchedulerState::default();
        let mut todo_state = crate::commands::todo_scheduler::TodoSchedulerState::default();
        loop {
            automations::scheduler_tick(&core.db, &core.terminals, core.emitter.clone(), &mut state)
                .await;
            crate::commands::todo_scheduler::scheduler_tick(
                &core.db,
                &core.data_dir,
                &core.hub_sync,
                &core.terminals,
                core.emitter.clone(),
                &mut todo_state,
            )
            .await;
            let delay = automations::scheduler_sleep(&core.db)
                .await
                .min(crate::commands::todo_scheduler::scheduler_sleep(
                    &core.hub_sync,
                    &todo_state,
                ));
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = automations::SCHEDULER_WAKE.notified() => {}
            }
        }
    });
}
