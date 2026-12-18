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
        let mut hub_rx = core.hub_sync.subscribe();
        let mut hub_rx_open = true;
        let mut deadlines = SchedulerDeadlines::new(tokio::time::Instant::now());
        loop {
            let now = tokio::time::Instant::now();
            if deadlines.automation_due(now) {
                automations::scheduler_tick(
                    &core.db,
                    &core.terminals,
                    core.emitter.clone(),
                    &mut state,
                )
                .await;
                let delay = automations::scheduler_sleep(&core.db).await;
                deadlines.set_automation_after(tokio::time::Instant::now(), delay);
            }
            let now = tokio::time::Instant::now();
            if deadlines.todo_due(now) {
                crate::commands::todo_scheduler::scheduler_tick(
                    &core.db,
                    &core.data_dir,
                    &core.hub_sync,
                    &core.terminals,
                    core.emitter.clone(),
                    &mut todo_state,
                )
                .await;
                let delay = crate::commands::todo_scheduler::scheduler_sleep(
                    &core.hub_sync,
                    &todo_state,
                );
                deadlines.set_todo_after(tokio::time::Instant::now(), delay);
            }
            let next_wake = deadlines.next_wake();
            tokio::select! {
                _ = tokio::time::sleep_until(next_wake) => {}
                _ = automations::SCHEDULER_WAKE.notified() => {
                    deadlines.wake_all(tokio::time::Instant::now());
                }
                event = hub_rx.recv(), if hub_rx_open => {
                    match event {
                        Ok(ev) => {
                            if should_wake_todo_on_hub_event(&ev) {
                                deadlines.wake_todo(tokio::time::Instant::now());
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            deadlines.wake_todo(tokio::time::Instant::now());
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            hub_rx_open = false;
                        }
                    }
                }
            }
        }
    });
}

/// 维护 `automations` 与 `todo_scheduler` 各自独立的下次到期时间，
/// 避免待办处于 2 秒活跃结算时把 `automations` 也拉到高频查库。
#[derive(Debug, Clone, Copy)]
struct SchedulerDeadlines {
    next_automation: tokio::time::Instant,
    next_todo: tokio::time::Instant,
}

impl SchedulerDeadlines {
    fn new(now: tokio::time::Instant) -> Self {
        Self {
            next_automation: now,
            next_todo: now,
        }
    }

    fn automation_due(&self, now: tokio::time::Instant) -> bool {
        now >= self.next_automation
    }

    fn todo_due(&self, now: tokio::time::Instant) -> bool {
        now >= self.next_todo
    }

    fn set_automation_after(&mut self, now: tokio::time::Instant, delay: std::time::Duration) {
        self.next_automation = now + delay;
    }

    fn set_todo_after(&mut self, now: tokio::time::Instant, delay: std::time::Duration) {
        self.next_todo = now + delay;
    }

    fn next_wake(&self) -> tokio::time::Instant {
        self.next_automation.min(self.next_todo)
    }

    fn wake_all(&mut self, now: tokio::time::Instant) {
        self.next_automation = now;
        self.next_todo = now;
    }

    fn wake_todo(&mut self, now: tokio::time::Instant) {
        self.next_todo = now;
    }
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
    use std::time::Duration;

    #[test]
    fn scheduler_deadlines_decouple_todo_settle_from_automation_idle() {
        let t0 = tokio::time::Instant::now();
        let mut d = SchedulerDeadlines::new(t0);
        assert!(d.automation_due(t0));
        assert!(d.todo_due(t0));

        // automations 空闲休眠 600s，todo 处于 2s 活跃结算
        d.set_automation_after(t0, Duration::from_secs(600));
        d.set_todo_after(t0, Duration::from_secs(2));
        assert_eq!(d.next_wake(), t0 + Duration::from_secs(2));

        // 2s 后仅 todo 到期，automations 不应被拉起
        let t2 = t0 + Duration::from_secs(2);
        assert!(!d.automation_due(t2));
        assert!(d.todo_due(t2));

        // HubSync Todo 变更仅唤醒 todo，不打扰 automations
        d.set_todo_after(t2, Duration::from_secs(600));
        let t10 = t0 + Duration::from_secs(10);
        d.wake_todo(t10);
        assert!(!d.automation_due(t10));
        assert!(d.todo_due(t10));

        // SCHEDULER_WAKE 同时唤醒两者
        d.set_todo_after(t10, Duration::from_secs(600));
        let t20 = t0 + Duration::from_secs(20);
        d.wake_all(t20);
        assert!(d.automation_due(t20));
        assert!(d.todo_due(t20));
    }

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
