use super::*;

#[test]
fn pane_output_start_maps_to_proto_variants() {
    assert_eq!(
        PaneOutputStart::Now.into_proto(),
        PaneOutputSubscriptionStart::Now
    );
    assert_eq!(
        PaneOutputStart::Oldest.into_proto(),
        PaneOutputSubscriptionStart::Oldest
    );
}

#[test]
fn is_subscription_gone_matches_known_server_strings() {
    let gone = TerminalError::protocol(berth_term_proto::TerminalError::Server(
        "subscription not found".to_owned(),
    ));
    let receiver_gone = TerminalError::protocol(berth_term_proto::TerminalError::Server(
        "subscription receiver not found".to_owned(),
    ));
    let other = TerminalError::protocol(berth_term_proto::TerminalError::Server(
        "different daemon error".to_owned(),
    ));
    assert!(is_subscription_gone(&gone));
    assert!(is_subscription_gone(&receiver_gone));
    assert!(!is_subscription_gone(&other));
}

#[test]
fn is_subscription_gone_does_not_match_ownership_or_invalid_target_errors() {
    // The daemon emits a separate "not owned by this connection"
    // error when a cursor is driven from the wrong transport. That
    // is a real protocol violation, not a subscription-gone signal,
    // so it must propagate as an SDK error rather than silently
    // ending the stream.
    let owned_elsewhere = TerminalError::protocol(berth_term_proto::TerminalError::Server(
        "subscription is not owned by this connection".to_owned(),
    ));
    let invalid_target = TerminalError::protocol(berth_term_proto::TerminalError::InvalidTarget {
        value: "alpha:0.0".to_owned(),
        reason: "pane index does not exist in session".to_owned(),
    });
    let session_not_found = TerminalError::protocol(
        berth_term_proto::TerminalError::SessionNotFound("alpha".to_owned()),
    );
    assert!(!is_subscription_gone(&owned_elsewhere));
    assert!(!is_subscription_gone(&invalid_target));
    assert!(!is_subscription_gone(&session_not_found));
}

#[test]
fn ingest_cursor_preserves_event_order_and_payload_bytes() {
    let mut pending: VecDeque<PaneOutputChunk> = VecDeque::new();
    ingest_cursor(
        &mut pending,
        vec![
            PaneOutputEvent {
                sequence: 5,
                bytes: vec![0xff, 0x00, b'a'],
            },
            PaneOutputEvent {
                sequence: 6,
                bytes: b"b\n".to_vec(),
            },
        ],
    );
    let chunk = pending.pop_front().expect("first event");
    match chunk {
        PaneOutputChunk::Bytes { sequence, bytes } => {
            assert_eq!(sequence, 5);
            assert_eq!(bytes, vec![0xff, 0x00, b'a']);
        }
        other => panic!("expected bytes chunk, got {other:?}"),
    }
    let chunk = pending.pop_front().expect("second event");
    match chunk {
        PaneOutputChunk::Bytes { sequence, bytes } => {
            assert_eq!(sequence, 6);
            assert_eq!(bytes, b"b\n");
        }
        other => panic!("expected bytes chunk, got {other:?}"),
    }
}

#[test]
fn pane_output_start_default_is_now() {
    // The default is `Now` — replaying the entire retained backlog
    // by accident on every stream open would be a surprising
    // performance footgun, so the default deliberately starts at
    // the live tail.
    assert_eq!(PaneOutputStart::default(), PaneOutputStart::Now);
}

#[test]
fn pane_recent_output_from_proto_round_trips_payload_and_sequences() {
    let proto = ProtoRecentOutput {
        bytes: vec![0xff, 0xfe, 0x00, b'!'],
        oldest_sequence: Some(11),
        newest_sequence: Some(13),
    };
    let recent = PaneRecentOutput::from_proto(proto);
    assert_eq!(recent.bytes, vec![0xff, 0xfe, 0x00, b'!']);
    assert_eq!(recent.oldest_sequence, Some(11));
    assert_eq!(recent.newest_sequence, Some(13));
}

#[test]
fn pane_lag_notice_from_proto_round_trips_all_fields() {
    let proto = ProtoLagNotice {
        expected_sequence: 3,
        resume_sequence: 9,
        missed_events: 6,
        newest_sequence: 12,
        recent: ProtoRecentOutput {
            bytes: b"abc".to_vec(),
            oldest_sequence: Some(8),
            newest_sequence: Some(9),
        },
    };
    let notice = PaneLagNotice::from_proto(proto);
    assert_eq!(notice.expected_sequence, 3);
    assert_eq!(notice.resume_sequence, 9);
    assert_eq!(notice.missed_events, 6);
    assert_eq!(notice.newest_sequence, 12);
    assert_eq!(notice.recent.bytes, b"abc");
    assert_eq!(notice.recent.oldest_sequence, Some(8));
    assert_eq!(notice.recent.newest_sequence, Some(9));
}
