#![deny(missing_docs)]

//! Small OS-boundary helpers for Berth terminal.
//!
//! This crate is intentionally narrow. Add modules only when a real migrated
//! call site consumes them in the same change.

pub mod daemon;
pub mod host;
pub mod identity;
pub mod launch_env;
pub mod memory;
pub mod process;
pub mod scope;
pub mod signals;
pub mod terminal;
