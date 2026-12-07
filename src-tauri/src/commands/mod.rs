//! 桌面专属命令；其余命令在 `berth-core`，按原路径重导出，经核心路由表派发（见 `crate::core_bridge`）。

#[cfg(feature = "tauri-runtime")]
pub mod app_update;
#[cfg(feature = "tauri-runtime")]
pub mod browser;
#[cfg(feature = "tauri-runtime")]
pub mod notification;
#[cfg(feature = "tauri-runtime")]
pub mod terminal_tauri;
#[cfg(feature = "tauri-runtime")]
pub mod windows;

pub use berth_core::commands::{
    automations, background, backup, conversations, current_document, editor_language_packs,
    file_io, folder_commands, folders, git, launchbar, logging, model_provider, path_guard,
    pdf_preview, plugin_views, preview_tools, primary_tabs, quick_messages, runtime_bridge,
    system_settings, terminal, tool_assets, translate, workspace_files, workspace_state,
};
