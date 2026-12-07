//! Unified declarative Agent session domain.
//!
//! This module owns session readers and project-scoped session discovery. Tauri
//! commands and database services remain adapters around this interface.

pub mod declarative;
mod project;
mod reader;
mod scan_diagnostics;

pub use project::{
    list_project_agent_sessions_core, project_session_overview, project_token_usage,
    ProjectSessionOverview, TokenUsageRow,
};
pub use project::{
    build_agent_parser, session_group_link, forget_project_index, ProjectAgentSessionDbCursor,
    ProjectAgentSessionDbIdentity,
};
pub use reader::*;
