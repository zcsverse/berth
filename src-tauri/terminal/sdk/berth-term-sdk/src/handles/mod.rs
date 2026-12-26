//! Opaque SDK facade and daemon-backed session handles.
//!
//! Constructing facade builders records caller intent without resolving
//! endpoints. Session handles are returned only after a daemon operation has
//! created or reused a live session.

mod builder;
mod pane;
pub(crate) mod session;
mod terminal;
mod window;

pub use builder::TerminalClientBuilder;
pub(crate) use pane::{pane_info_snapshot_with_parents, session_info_snapshot};
pub use pane::{Pane, PaneCapture, PaneCaptureBuilder, PaneCloseOutcome};
pub use session::Session;
pub use terminal::Terminal;
pub(crate) use window::list_window_entries_for_session;
pub use window::{ListedWindowEntry, NewWindowBuilder, Window, WindowCloseOutcome, WindowPane};

#[allow(dead_code)]
fn assert_static_facade_contract<T: Send + Sync + 'static>() {
    let _ = std::marker::PhantomData::<T>;
}

const _: fn() = assert_static_facade_contract::<Terminal>;
const _: fn() = assert_static_facade_contract::<TerminalClientBuilder>;
const _: fn() = assert_static_facade_contract::<Session>;
const _: fn() = assert_static_facade_contract::<Window>;
const _: fn() = assert_static_facade_contract::<Pane>;
