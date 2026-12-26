#![deny(missing_docs)]
#![deny(rustdoc::broken_intra_doc_links)]
#![deny(rustdoc::invalid_codeblock_attributes)]
#![forbid(unsafe_code)]

//! Public daemon-backed Berth terminal SDK.
//!
//! Exposes live facade handles, session builders, pane streams, and snapshots
//! over the terminal daemon.
//!
//! `berth-term-sdk` is a public integration peer of `berth-cli` and must not
//! depend on `berth-cli`, `berth-term-engine`, `berth-term-server`, or `berth-term-pty` as
//! normal dependencies. The authoritative identity newtypes
//! ([`SessionName`], [`SessionId`], [`WindowId`], [`PaneId`]) live in
//! `berth-term-proto` and are re-exported here so SDK users import them through
//! `berth_term_sdk` without ever depending on those internal crates.
//!
//! # Quickstart
//!
//! The shortest daemon-backed SDK program connects to a daemon, starting one
//! through the platform hidden-daemon path if needed, then ensures a session:
//!
//! ```no_run
//! use std::time::Duration;
//!
//! use berth_term_sdk::{
//!     EnsureSession, EnsureSessionPolicy, ProcessSpec, Terminal, TerminalEndpoint, SessionName,
//!     TerminalSizeSpec,
//! };
//!
//! # async fn run() -> berth_term_sdk::Result<()> {
//! let terminal = Terminal::builder()
//!     .default_timeout(Duration::from_secs(5))
//!     .connect_or_start()
//!     .await?;
//! assert!(!matches!(terminal.endpoint(), TerminalEndpoint::Default));
//!
//! let session = SessionName::new("quickstart").expect("valid session name");
//! let session = terminal
//!     .ensure_session(
//!         EnsureSession::named(session)
//!             .policy(EnsureSessionPolicy::CreateOrReuse)
//!             .detached(true)
//!             .size(TerminalSizeSpec::new(120, 32))
//!             .process(ProcessSpec::default()),
//!     )
//!     .await?;
//! assert!(session.exists().await?);
//! # Ok(())
//! # }
//! ```
//!
pub mod binding;

/// Berth's supported terminal-client capability boundary.
pub mod berth;
pub mod bootstrap;
pub(crate) mod capabilities;
pub mod create;
pub mod diagnostics;
pub mod discovery;
pub mod ensure;
pub mod error;
pub mod events;
pub mod handles;
pub mod info;
pub mod launch_environment;
pub mod paint;
pub mod snapshot;
pub mod spec;
pub mod types;

#[allow(dead_code)]
pub(crate) mod transport;

pub use berth_term_proto::LayoutName;
pub use create::{CreateTerminal, CreatedTerminal};
pub use diagnostics::{
    command_feature_id, protocol_diagnostic, unsupported_feature_id, Diagnostic,
    DiagnosticSeverity, FEATURE_DAEMON_SHUTDOWN, FEATURE_PROTOCOL_CAPABILITIES,
    FEATURE_PROTOCOL_WIRE_VERSION, FEATURE_TRANSPORT_UNIX_SOCKET, FEATURE_TRANSPORT_WINDOWS_PIPE,
};
pub use discovery::{DiscoveredPane, PaneFinder, PaneGeometry};
pub use ensure::{EnsureSession, EnsureSessionPolicy};
pub use error::{Result, TerminalError};
pub use events::{
    PaneCommandStatus, PaneCommandSummary, PaneDisconnectReason, PaneEvent, PaneExitReason,
    PaneLagNotice, PaneNotification, PaneOutputChunk, PaneOutputStart, PaneOutputStream,
    PanePermissionScope, PaneRecentOutput,
};
pub use handles::{
    ListedWindowEntry, NewWindowBuilder, Pane, PaneCapture, PaneCaptureBuilder, PaneCloseOutcome,
    Session, Terminal, TerminalClientBuilder, Window, WindowCloseOutcome, WindowPane,
};
pub use info::{
    InfoSnapshot, PaneAgentSignal, PaneExitState, PaneInfo, PaneProcessState, SessionInfo,
    WindowInfo,
};
pub use snapshot::{
    PaneAttributes, PaneCell, PaneColor, PaneCursor, PaneGlyph, PaneSnapshot,
    PaneSnapshotShapeError,
};
pub use spec::{ProcessCommandSpec, ProcessSpec};
pub use types::{
    PaneId, PaneRef, SessionId, SessionName, TargetRef, TerminalEndpoint, TerminalSizeSpec,
    WindowId, WindowRef,
};
