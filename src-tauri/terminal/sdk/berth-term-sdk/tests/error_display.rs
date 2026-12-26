use std::error::Error as StdError;
use std::fmt::Debug;
use std::io;

use berth_term_sdk::TerminalError;

fn assert_error_bounds_without_clone<T>()
where
    T: Debug + StdError + Send + Sync + 'static,
{
}

macro_rules! assert_not_clone {
    ($type:ty) => {
        const _: fn() = || {
            trait AmbiguousIfClone<Marker> {
                fn probe() {}
            }

            impl<T: ?Sized> AmbiguousIfClone<()> for T {}
            impl<T: ?Sized + Clone> AmbiguousIfClone<u8> for T {}

            <$type as AmbiguousIfClone<_>>::probe();
        };
    };
}

assert_not_clone!(TerminalError);

#[test]
fn result_alias_uses_sdk_facade_error() {
    fn returns_alias() -> berth_term_sdk::Result<u8> {
        Err(TerminalError::unsupported(
            "operation.test",
            "use a daemon that supports operation.test",
        ))
    }

    let result: core::result::Result<u8, TerminalError> = returns_alias();
    let error = result.expect_err("alias must use TerminalError as its error type");

    assert_eq!(error.feature(), Some("operation.test"));
}

#[test]
fn sdk_errors_have_required_bounds_without_clone() {
    assert_error_bounds_without_clone::<TerminalError>();
}

#[test]
fn unsupported_display_is_two_visible_lines() {
    let error = TerminalError::unsupported(
        "protocol.wire_version",
        "upgrade the berth daemon or use an SDK that supports this wire version",
    );

    assert_eq!(
        error.to_string(),
        "unsupported feature `protocol.wire_version`\n\
         hint: upgrade the berth daemon or use an SDK that supports this wire version"
    );
    assert_eq!(error.feature(), Some("protocol.wire_version"));
    assert_eq!(
        error.hint(),
        Some("upgrade the berth daemon or use an SDK that supports this wire version")
    );
    assert!(StdError::source(&error).is_none());
}

#[test]
fn protocol_wire_version_maps_to_sdk_guidance() {
    let error = TerminalError::from(berth_term_proto::TerminalError::UnsupportedWireVersion {
        got: 7,
        minimum: 1,
        maximum: 1,
    });

    assert_eq!(
        error.to_string(),
        "unsupported feature `protocol.wire_version`\n\
         hint: upgrade the berth daemon or use an SDK that supports wire version 7 \
         (supported range 1..=1)"
    );
    assert_eq!(error.feature(), Some("protocol.wire_version"));
    assert_eq!(
        error.hint(),
        Some(
            "upgrade the berth daemon or use an SDK that supports wire version 7 \
             (supported range 1..=1)"
        )
    );
    assert!(
        !error.to_string().contains("unsupported RMUX wire version"),
        "SDK display should not expose raw lower-crate wire-version text"
    );
    assert!(StdError::source(&error).is_none());
}

#[test]
fn unknown_command_maps_to_unsupported_capability_guidance() {
    let error = TerminalError::from(berth_term_proto::TerminalError::UnknownCommand(
        "capture-pane".to_owned(),
    ));

    assert_eq!(
        error.to_string(),
        "unsupported feature `command.capture-pane`\n\
         hint: upgrade the berth daemon or use a command advertised by the negotiated \
         command inventory before sending `capture-pane`"
    );
    assert_eq!(error.feature(), Some("command.capture-pane"));
    assert_eq!(
        error.hint(),
        Some(
            "upgrade the berth daemon or use a command advertised by the negotiated \
             command inventory before sending `capture-pane`"
        )
    );
    assert!(StdError::source(&error).is_none());
}

#[test]
fn protocol_error_display_wraps_source() {
    let error = TerminalError::protocol(berth_term_proto::TerminalError::SessionNotFound(
        "demo".to_owned(),
    ));

    assert_eq!(
        error.to_string(),
        "berth protocol error: session not found: demo\n\
         hint: check the request and daemon state, then retry after correcting the request"
    );
    assert_eq!(error.feature(), None);
    assert_eq!(
        error.hint(),
        Some("check the request and daemon state, then retry after correcting the request")
    );
    assert_eq!(
        StdError::source(&error)
            .expect("protocol wrapper must expose its source")
            .to_string(),
        "session not found: demo"
    );
}

#[test]
fn typed_proto_runtime_errors_map_without_text_parsing() {
    let pane_not_found = TerminalError::from(berth_term_proto::TerminalError::PaneNotFound {
        session_name: berth_term_proto::SessionName::new("alpha").expect("valid session"),
        pane_id: berth_term_proto::PaneId::new(42),
    });
    assert!(matches!(
        pane_not_found,
        TerminalError::PaneNotFound {
            pane_id,
            ..
        } if pane_id == berth_term_proto::PaneId::new(42)
    ));

    let still_running = TerminalError::from(berth_term_proto::TerminalError::ProcessStillRunning);
    assert!(matches!(
        still_running,
        TerminalError::ProcessStillRunning { .. }
    ));

    let spawn_failed = TerminalError::from(berth_term_proto::TerminalError::SpawnFailed {
        message: "failed to spawn pane shell: denied".to_owned(),
    });
    assert!(matches!(
        spawn_failed,
        TerminalError::SpawnFailed { ref message, .. } if message.contains("denied")
    ));

    let lease_lost = TerminalError::from(berth_term_proto::TerminalError::OwnedSessionLeaseLost {
        session_name: berth_term_proto::SessionName::new("owned").expect("valid session"),
    });
    assert!(matches!(
        lease_lost,
        TerminalError::OwnedSessionLeaseLost { ref message, .. } if message.contains("owned")
    ));
}

#[test]
fn transport_error_display_wraps_source() {
    let error = TerminalError::transport(
        "connect to unix socket",
        io::Error::new(io::ErrorKind::ConnectionRefused, "socket refused"),
    );

    assert_eq!(
        error.to_string(),
        "berth transport error while connect to unix socket: socket refused\n\
         hint: verify the berth daemon is running and the endpoint is reachable"
    );
    assert_eq!(error.feature(), None);
    assert_eq!(
        error.hint(),
        Some("verify the berth daemon is running and the endpoint is reachable")
    );
    assert_eq!(
        StdError::source(&error)
            .expect("transport wrapper must expose its source")
            .to_string(),
        "socket refused"
    );
}
