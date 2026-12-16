//! 命令层：每个文件实现一个领域的命令，并在自己的 `routes` 里登记进核心路由表。

pub mod automations;
pub mod background;
pub mod backup;
pub mod conversations;
pub mod current_document;
pub mod editor_language_packs;
pub mod file_io;
pub mod folder_commands;
pub mod folders;
pub mod hub_sync;
pub mod launchbar;
pub mod logging;
pub mod model_provider;
pub mod office;
pub mod path_guard;
pub mod pdf_preview;
pub mod plugin_views;
pub mod preview_tools;
pub mod primary_tabs;
pub mod quick_messages;
pub mod runtime_bridge;
pub mod system_settings;
pub mod terminal;
pub mod todo_scheduler;
pub mod tool_assets;
pub mod usage;
pub mod workspace_files;
pub mod workspace_state;

/// Git 命令在 `crate::git`；保留 `commands::git` 路径。
pub use crate::git::commands as git;

pub(crate) fn routes(table: &mut crate::router::Table) {
    automations::routes(table);
    background::routes(table);
    backup::routes(table);
    conversations::routes(table);
    current_document::routes(table);
    editor_language_packs::routes(table);
    file_io::routes(table);
    folder_commands::routes(table);
    folders::routes(table);
    hub_sync::routes(table);
    launchbar::routes(table);
    logging::routes(table);
    model_provider::routes(table);
    office::routes(table);
    pdf_preview::routes(table);
    plugin_views::routes(table);
    preview_tools::routes(table);
    primary_tabs::routes(table);
    quick_messages::routes(table);
    runtime_bridge::routes(table);
    system_settings::routes(table);
    terminal::routes(table);
    tool_assets::routes(table);
    usage::routes(table);
    workspace_files::routes(table);
    workspace_state::routes(table);
}
