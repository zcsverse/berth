//! Unified declarative Agent session domain.
//!
//! This module owns session readers and project-scoped session discovery. Tauri
//! commands and database services remain adapters around this interface.

pub mod declarative;
mod project;
mod reader;

pub use project::{
    build_agent_parser, forget_project_index, list_project_agent_sessions_core,
    ProjectAgentSessionDbCursor, ProjectAgentSessionDbIdentity,
};
pub use reader::*;
