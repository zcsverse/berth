//! Berth's supported terminal-client surface.
//!
//! Application code imports terminal primitives through this module instead
//! of depending on the full general-purpose SDK surface. The implementation
//! remains the original, tested SDK implementation; this module only fixes the
//! capability boundary Berth currently relies on.

pub use crate::binding::{verify, BindingFacts, BindingVerdict, RuntimeBinding};
pub use crate::create::{CreateTerminal, CreatedTerminal};
pub use crate::ensure::{EnsureSession, EnsureSessionPolicy};
pub use crate::error::TerminalError;
pub use crate::events::{PaneOutputChunk, PaneOutputStart, PaneOutputStream};
pub use crate::handles::{
    NewWindowBuilder, Pane, PaneCapture, PaneCaptureBuilder, PaneCloseOutcome, Session, Terminal,
    TerminalClientBuilder, Window, WindowCloseOutcome, WindowPane,
};
pub use crate::info::{PaneAgentSignal, PaneProcessState};
pub use crate::launch_environment::{
    prepend_dir_to_path, resolve_shell, TerminalLaunchEnvironment,
};
pub use crate::paint::{normalize_snapshot_line_endings_for_xterm, PaneHistoryPage, PanePaint};
pub use crate::snapshot::{PaneCursor, PaneSnapshot};
pub use crate::spec::ProcessSpec;
pub use crate::types::{PaneId, SessionName, TerminalSizeSpec, WindowRef};
pub use berth_term_proto::{PaneBindingFailure, TerminalError as ProtocolError};

/// Returns the default per-user `berth-termd` endpoint path.
pub fn default_endpoint_path() -> std::io::Result<std::path::PathBuf> {
    berth_term_ipc::default_endpoint().map(berth_term_ipc::LocalEndpoint::into_path)
}
