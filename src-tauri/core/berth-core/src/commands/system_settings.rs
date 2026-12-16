use sea_orm::DatabaseConnection;

use crate::app_error::AppCommandError;
use crate::models::SystemRenderingSettings;
use crate::models::{
    AvailableTerminalShells, SystemLanguageSettings, SystemTerminalSettings, TerminalShellOption,
};
use crate::platform::preferences;
use crate::terminal::manager::resolve_shell;
use berth_project_core::service::app_metadata_service;

pub const SYSTEM_LANGUAGE_SETTINGS_KEY: &str = "system_language_settings";
pub const SYSTEM_TERMINAL_SETTINGS_KEY: &str = "system_terminal_settings";
pub const GLOBAL_DEFAULT_DIR_SETTINGS_KEY: &str = "global_default_dir";
pub const LANGUAGE_SETTINGS_UPDATED_EVENT: &str = "app://language-settings-updated";
pub const TERMINAL_SETTINGS_UPDATED_EVENT: &str = "app://terminal-settings-updated";

pub const TERMINAL_SHELL_OPTION_SYSTEM: &str = "system";
pub const TERMINAL_SHELL_OPTION_CUSTOM: &str = "custom";

pub async fn load_system_language_settings(
    conn: &DatabaseConnection,
) -> Result<SystemLanguageSettings, AppCommandError> {
    let raw = app_metadata_service::get_value(conn, SYSTEM_LANGUAGE_SETTINGS_KEY)
        .await
        .map_err(AppCommandError::from)?;

    let Some(raw) = raw else {
        return Ok(SystemLanguageSettings::default());
    };

    serde_json::from_str::<SystemLanguageSettings>(&raw).map_err(|e| {
        AppCommandError::configuration_invalid("Failed to parse stored language settings")
            .with_detail(e.to_string())
    })
}

/// Whether `value` resolves to an executable on the current host. Used to
/// drive the "not installed" badge in the picker; never used to *block* a
/// selection — users may legitimately preconfigure a shell before installing it.
fn shell_exists(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }

    let path = std::path::Path::new(trimmed);
    let looks_like_path = path.is_absolute()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || path.components().count() > 1;

    if looks_like_path {
        return path.is_file();
    }

    which::which(trimmed).is_ok()
}

/// Trim and drop empty-only. We deliberately do **not** filter by host
/// platform: the Settings UI's custom-path field lets users type any shell
/// they want, and silently rewriting their input is more confusing than
/// letting `terminal_create` surface the failure if the path is wrong.
pub fn normalize_terminal_settings(
    settings: SystemTerminalSettings,
) -> SystemTerminalSettings {
    SystemTerminalSettings {
        default_shell: settings
            .default_shell
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
    }
}

/// Build the per-platform option list shown in the "default shell" picker.
/// The frontend renders these verbatim, looking each `label_key` up under its
/// `SystemRuntimeSettings` namespace — so adding a new shell here requires zero
/// frontend code changes (only a new translation key).
pub fn build_available_terminal_shells() -> AvailableTerminalShells {
    let mut options: Vec<TerminalShellOption> = Vec::new();

    options.push(TerminalShellOption {
        id: TERMINAL_SHELL_OPTION_SYSTEM.to_string(),
        label_key: "terminalSystemDefault".to_string(),
        value: None,
        // System default always "exists" — resolve_shell() has its own fallback chain.
        exists: true,
        accepts_custom_path: false,
    });

    if cfg!(target_os = "windows") {
        for (id, label_key) in [
            ("pwsh.exe", "terminalPowerShell7"),
            ("powershell.exe", "terminalWindowsPowerShell"),
            ("cmd.exe", "terminalCmd"),
        ] {
            options.push(TerminalShellOption {
                id: id.to_string(),
                label_key: label_key.to_string(),
                value: Some(id.to_string()),
                exists: shell_exists(id),
                accepts_custom_path: false,
            });
        }
    }

    options.push(TerminalShellOption {
        id: TERMINAL_SHELL_OPTION_CUSTOM.to_string(),
        label_key: "terminalShellCustom".to_string(),
        value: None,
        // The "custom" row itself is always available; the path the user
        // types is validated via probe_terminal_shell_path.
        exists: true,
        accepts_custom_path: true,
    });

    AvailableTerminalShells {
        options,
        resolved_shell: resolve_shell(),
    }
}

/// Probe whether a user-supplied shell path or command exists on the host.
/// Returns `false` for empty / whitespace-only input.
pub fn probe_terminal_shell_path_core(path: &str) -> bool {
    shell_exists(path)
}

pub async fn load_system_terminal_settings(
    conn: &DatabaseConnection,
) -> Result<SystemTerminalSettings, AppCommandError> {
    let raw = app_metadata_service::get_value(conn, SYSTEM_TERMINAL_SETTINGS_KEY)
        .await
        .map_err(AppCommandError::from)?;

    let Some(raw) = raw else {
        return Ok(SystemTerminalSettings::default());
    };

    let parsed = serde_json::from_str::<SystemTerminalSettings>(&raw).map_err(|e| {
        AppCommandError::configuration_invalid("Failed to parse stored terminal settings")
            .with_detail(e.to_string())
    })?;

    Ok(normalize_terminal_settings(parsed))
}

/// 读取全局默认运行目录（留空或未设置时回退 `$HOME`）。
pub async fn load_global_default_dir(conn: &DatabaseConnection) -> (Option<String>, std::path::PathBuf) {
    let configured = app_metadata_service::get_value(conn, GLOBAL_DEFAULT_DIR_SETTINGS_KEY)
        .await
        .ok()
        .flatten()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let fallback = dirs::home_dir()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| std::path::PathBuf::from("/"));

    let resolved = configured
        .as_deref()
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or(fallback);

    (configured, resolved)
}

/// 保存全局默认运行目录：留空清除并回退 `$HOME`；非空则校验目录必须存在。
pub async fn save_global_default_dir(
    conn: &DatabaseConnection,
    dir: Option<&str>,
) -> Result<(Option<String>, std::path::PathBuf), AppCommandError> {
    let trimmed = dir.map(str::trim).filter(|s| !s.is_empty());
    if let Some(raw) = trimmed {
        let path = std::path::Path::new(raw);
        if !path.is_dir() {
            return Err(AppCommandError::invalid_input(format!(
                "Directory does not exist: {raw}"
            )));
        }
        let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        let canonical_str = canonical.to_string_lossy().into_owned();
        app_metadata_service::upsert_value(conn, GLOBAL_DEFAULT_DIR_SETTINGS_KEY, &canonical_str)
            .await
            .map_err(AppCommandError::from)?;
        Ok((Some(canonical_str), canonical))
    } else {
        app_metadata_service::upsert_value(conn, GLOBAL_DEFAULT_DIR_SETTINGS_KEY, "")
            .await
            .map_err(AppCommandError::from)?;
        let fallback = dirs::home_dir()
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| std::path::PathBuf::from("/"));
        Ok((None, fallback))
    }
}

pub async fn get_system_language_settings(
    core: &crate::Core,
) -> Result<SystemLanguageSettings, AppCommandError> {
    let db = &core.db;
    load_system_language_settings(&db.conn).await
}

pub async fn get_system_terminal_settings(
    core: &crate::Core,
) -> Result<SystemTerminalSettings, AppCommandError> {
    let db = &core.db;
    load_system_terminal_settings(&db.conn).await
}

pub async fn get_available_terminal_shells() -> Result<AvailableTerminalShells, AppCommandError> {
    Ok(build_available_terminal_shells())
}

pub async fn probe_terminal_shell_path(
    path: String,
) -> Result<bool, AppCommandError> {
    Ok(probe_terminal_shell_path_core(&path))
}

pub async fn update_system_language_settings(
    core: &crate::Core,
    settings: SystemLanguageSettings,
) -> Result<SystemLanguageSettings, AppCommandError> {
    let db = &core.db;
    let serialized = serde_json::to_string(&settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize language settings")
            .with_detail(e.to_string())
    })?;

    app_metadata_service::upsert_value(&db.conn, SYSTEM_LANGUAGE_SETTINGS_KEY, &serialized)
        .await
        .map_err(AppCommandError::from)?;

    let emitter = core.emitter.clone();
    crate::event_bridge::emit_event(&emitter, LANGUAGE_SETTINGS_UPDATED_EVENT, settings.clone());

    Ok(settings)
}

pub async fn update_system_terminal_settings(
    core: &crate::Core,
    settings: SystemTerminalSettings,
) -> Result<SystemTerminalSettings, AppCommandError> {
    let db = &core.db;
    let normalized = normalize_terminal_settings(settings);
    let serialized = serde_json::to_string(&normalized).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize terminal settings")
            .with_detail(e.to_string())
    })?;

    app_metadata_service::upsert_value(&db.conn, SYSTEM_TERMINAL_SETTINGS_KEY, &serialized)
        .await
        .map_err(AppCommandError::from)?;

    let emitter = core.emitter.clone();
    crate::event_bridge::emit_event(
        &emitter,
        TERMINAL_SETTINGS_UPDATED_EVENT,
        normalized.clone(),
    );

    Ok(normalized)
}

pub async fn get_system_rendering_settings() -> Result<SystemRenderingSettings, AppCommandError> {
    let prefs = preferences::load();
    Ok(SystemRenderingSettings {
        disable_hardware_acceleration: prefs.disable_hardware_acceleration,
    })
}

pub async fn update_system_rendering_settings(
    settings: SystemRenderingSettings,
) -> Result<SystemRenderingSettings, AppCommandError> {
    let mut prefs = preferences::load();
    prefs.disable_hardware_acceleration = settings.disable_hardware_acceleration;
    preferences::save(&prefs).map_err(|err| {
        AppCommandError::io_error("Failed to persist rendering settings")
            .with_detail(err.to_string())
    })?;
    Ok(settings)
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        get_system_language_settings(core) => get_system_language_settings(&core);
        get_system_terminal_settings(core) => get_system_terminal_settings(&core);
        get_available_terminal_shells(core) => get_available_terminal_shells();
        probe_terminal_shell_path(core, path: String) => probe_terminal_shell_path(path);
        update_system_language_settings(core, settings: SystemLanguageSettings) => update_system_language_settings(&core, settings);
        update_system_terminal_settings(core, settings: SystemTerminalSettings) => update_system_terminal_settings(&core, settings);
        get_system_rendering_settings(core) => get_system_rendering_settings();
        update_system_rendering_settings(core, settings: SystemRenderingSettings) => update_system_rendering_settings(settings);
    }
}
