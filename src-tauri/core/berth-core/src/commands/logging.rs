//! Commands backing the Settings → Logs viewer.
//!
//! `*_core` functions hold the logic used by the Tauri command wrappers. The
//! live viewer reads the in-memory ring buffer ([`get_recent_logs_core`]) and
//! live-tails `logs://appended`; on-disk files are reached via "open folder".

use sea_orm::DatabaseConnection;
use serde::Serialize;

use crate::app_error::AppCommandError;
use berth_project_core::service::app_metadata_service;
use crate::event_bridge::{emit_event, EventEmitter};
use crate::logging::hub::{level_rank, log_hub, LogRecord};
use crate::logging::{
    LogLevel, LogSettings, TargetDirective, LOGGING_LEVEL_KEY, LOG_SETTINGS_CHANGED_EVENT,
};

/// What the Settings UI needs to render the capture controls: the persisted
/// global level and per-target overrides, plus whether `BERTH_LOG`/`RUST_LOG`
/// currently locks them (env owns the live level, so the UI shows them
/// read-only to avoid silent divergence).
#[derive(Debug, Clone, Serialize)]
pub struct LogSettingsView {
    pub level: LogLevel,
    pub targets: Vec<TargetDirective>,
    pub env_locked: bool,
}

// ---------------------------------------------------------------------------
// Core logic (shared by Tauri commands and web handlers)
// ---------------------------------------------------------------------------

/// Load the persisted level (defaulting to [`LogLevel::Info`]) plus whether an
/// env var currently locks it, for the Settings UI.
pub async fn get_log_settings_core(
    conn: &DatabaseConnection,
) -> Result<LogSettingsView, AppCommandError> {
    let settings = match app_metadata_service::get_value(conn, LOGGING_LEVEL_KEY)
        .await
        .map_err(AppCommandError::from)?
    {
        Some(raw) => serde_json::from_str::<LogSettings>(&raw).map_err(|e| {
            AppCommandError::configuration_invalid("Failed to parse stored log settings")
                .with_detail(e.to_string())
        })?,
        None => LogSettings::default(),
    };
    Ok(LogSettingsView {
        level: settings.level,
        targets: settings.targets,
        env_locked: crate::logging::init::env_level_is_set(),
    })
}

/// Persist [`LogSettings`], apply the new level live (reload handle), and
/// broadcast [`LOG_SETTINGS_CHANGED_EVENT`] so a Logs viewer in another window
/// / WS client converges.
pub async fn set_log_settings_core(
    conn: &DatabaseConnection,
    settings: LogSettings,
    emitter: &EventEmitter,
) -> Result<LogSettings, AppCommandError> {
    let serialized = serde_json::to_string(&settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize log settings")
            .with_detail(e.to_string())
    })?;
    app_metadata_service::upsert_value(conn, LOGGING_LEVEL_KEY, &serialized)
        .await
        .map_err(AppCommandError::from)?;
    // The env var (BERTH_LOG/RUST_LOG) owns the live level when set; persist the
    // choice for when it's later removed, but don't override it at runtime — the
    // UI locks the control in that case, so this also guards a stale client.
    if !crate::logging::init::env_level_is_set() {
        if let Some(hub) = log_hub() {
            hub.apply_settings(&settings);
        }
    }
    // Emit by reference (LogSettings is no longer Copy now that it carries a Vec).
    emit_event(emitter, LOG_SETTINGS_CHANGED_EVENT, &settings);
    Ok(settings)
}

/// Filtered, newest-`limit` slice of the in-memory ring buffer. Pure: no DB, no
/// emitter, no file I/O — returns empty when no hub is installed.
pub fn get_recent_logs_core(
    limit: usize,
    min_level: Option<LogLevel>,
    search: Option<&str>,
) -> Vec<LogRecord> {
    match log_hub() {
        Some(hub) => filter_recent(hub.snapshot(), limit, min_level, search),
        None => Vec::new(),
    }
}

/// Apply the viewer filters to an oldest-first record list: drop anything below
/// `min_level`, keep only records whose message or target contains `search`
/// (case-insensitive), then keep the newest `limit`.
pub fn filter_recent(
    records: Vec<LogRecord>,
    limit: usize,
    min_level: Option<LogLevel>,
    search: Option<&str>,
) -> Vec<LogRecord> {
    let min_rank = min_level.map(LogLevel::rank).unwrap_or(0);
    let needle = search
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    let mut out: Vec<LogRecord> = records
        .into_iter()
        .filter(|r| level_rank(r.level) >= min_rank)
        .filter(|r| match &needle {
            Some(q) => r.message.to_lowercase().contains(q) || r.target.to_lowercase().contains(q),
            None => true,
        })
        .collect();
    if out.len() > limit {
        out.drain(0..out.len() - limit);
    }
    out
}

/// Ensure the logs dir exists and return its absolute path. The desktop
/// frontend reveals it via the opener — mirrors `experts_open_central_dir`.
pub fn open_logs_dir_core() -> Result<String, AppCommandError> {
    let dir = crate::platform::paths::berth_logs_root();
    std::fs::create_dir_all(&dir).map_err(|e| {
        AppCommandError::io_error("Failed to create log directory").with_detail(e.to_string())
    })?;
    Ok(dir.to_string_lossy().into_owned())
}

// ---------------------------------------------------------------------------
// Tauri command wrappers (desktop only)
// ---------------------------------------------------------------------------

pub async fn get_log_settings(
    core: &crate::Core,
) -> Result<LogSettingsView, AppCommandError> {
    let db = &core.db;
    get_log_settings_core(&db.conn).await
}

pub async fn set_log_settings(
    core: &crate::Core,
    settings: LogSettings,
) -> Result<LogSettings, AppCommandError> {
    let db = &core.db;
    let emitter = core.emitter.clone();
    set_log_settings_core(&db.conn, settings, &emitter).await
}

pub async fn get_recent_logs(
    limit: usize,
    min_level: Option<LogLevel>,
    search: Option<String>,
) -> Result<Vec<LogRecord>, AppCommandError> {
    Ok(get_recent_logs_core(limit, min_level, search.as_deref()))
}

pub async fn open_logs_dir() -> Result<String, AppCommandError> {
    open_logs_dir_core()
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        get_log_settings(core) => get_log_settings(&core);
        set_log_settings(core, settings: LogSettings) => set_log_settings(&core, settings);
        get_recent_logs(core, limit: usize, min_level: Option<LogLevel>, search: Option<String>) => get_recent_logs(limit, min_level, search);
        open_logs_dir(core) => open_logs_dir();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(level: &'static str, target: &str, message: &str) -> LogRecord {
        LogRecord {
            seq: 0,
            timestamp_ms: 0,
            level,
            target: target.to_string(),
            message: message.to_string(),
            fields: std::collections::BTreeMap::new(),
            spans: Vec::new(),
        }
    }

    #[test]
    fn filter_recent_min_level_keeps_at_or_above() {
        let recs = vec![
            rec("DEBUG", "a", "d"),
            rec("INFO", "a", "i"),
            rec("WARN", "a", "w"),
            rec("ERROR", "a", "e"),
        ];
        let out = filter_recent(recs, 100, Some(LogLevel::Warn), None);
        let msgs: Vec<&str> = out.iter().map(|r| r.message.as_str()).collect();
        assert_eq!(msgs, vec!["w", "e"]);
    }

    #[test]
    fn filter_recent_search_matches_message_and_target_case_insensitive() {
        let recs = vec![
            rec("INFO", "acp", "hello"),
            rec("INFO", "web", "world"),
            rec("INFO", "ACP", "other"),
        ];
        assert_eq!(
            filter_recent(recs.clone(), 100, None, Some("HELLO")).len(),
            1
        );
        // Both "acp" and "ACP" targets match (case-insensitive).
        assert_eq!(filter_recent(recs, 100, None, Some("acp")).len(), 2);
    }

    #[test]
    fn filter_recent_keeps_newest_limit() {
        let recs: Vec<LogRecord> = (0..10)
            .map(|i| rec("INFO", "a", &format!("m{i}")))
            .collect();
        let out = filter_recent(recs, 3, None, None);
        let msgs: Vec<String> = out.iter().map(|r| r.message.clone()).collect();
        assert_eq!(msgs, vec!["m7", "m8", "m9"]);
    }

    #[tokio::test]
    async fn log_settings_round_trip_persists_json() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        // Default when unset.
        assert_eq!(
            get_log_settings_core(&db.conn).await.unwrap().level,
            LogLevel::Info
        );
        // Persist + read back; Noop emitter avoids needing a broadcaster.
        set_log_settings_core(
            &db.conn,
            LogSettings {
                level: LogLevel::Debug,
                targets: Vec::new(),
            },
            &EventEmitter::Noop,
        )
        .await
        .unwrap();
        assert_eq!(
            get_log_settings_core(&db.conn).await.unwrap().level,
            LogLevel::Debug
        );
        let raw = app_metadata_service::get_value(&db.conn, LOGGING_LEVEL_KEY)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(raw, r#"{"level":"debug"}"#);
    }
}
