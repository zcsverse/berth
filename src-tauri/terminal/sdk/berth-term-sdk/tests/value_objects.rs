use std::fmt::Debug;
use std::path::PathBuf;

use serde::de::DeserializeOwned;
use serde::Serialize;

use berth_term_sdk::{PaneRef, ProcessSpec, SessionName, TargetRef, TerminalEndpoint, WindowRef};

fn session_name(value: &str) -> SessionName {
    SessionName::new(value).expect("valid session name")
}

fn round_trip<T>(value: T) -> T
where
    T: Serialize + DeserializeOwned + PartialEq + Debug,
{
    let bytes = bincode::serialize(&value).expect("value serializes");
    let decoded = bincode::deserialize::<T>(&bytes).expect("value deserializes");
    assert_eq!(decoded, value);

    let json = serde_json::to_string(&value).expect("value serializes as JSON");
    let decoded_json = serde_json::from_str::<T>(&json).expect("value deserializes from JSON");
    assert_eq!(decoded_json, value);

    decoded
}

#[test]
fn endpoint_value_objects_round_trip() {
    round_trip(TerminalEndpoint::Default);
    round_trip(TerminalEndpoint::UnixSocket(PathBuf::from(
        "/tmp/rmux.sock",
    )));
    round_trip(TerminalEndpoint::WindowsPipe("rmux-pipe".to_owned()));
}

#[test]
fn process_spec_round_trip() {
    round_trip(ProcessSpec {
        command: Some(vec!["printf".to_owned(), "ok".to_owned()]),
        process_command: None,
        environment: Some(vec!["A=B".to_owned()]),
    });
}

#[test]
fn structured_targets_round_trip_through_proto_without_parsing() {
    let window = round_trip(WindowRef::new(session_name("alpha"), 2));
    let window_target = berth_term_proto::WindowTarget::from(window.clone());
    assert_eq!(WindowRef::from(window_target), window);

    let pane = round_trip(PaneRef::new(session_name("alpha"), 2, 3));
    let pane_target = berth_term_proto::PaneTarget::from(pane.clone());
    assert_eq!(PaneRef::from(pane_target), pane);

    let target = round_trip(TargetRef::Pane(PaneRef::new(session_name("alpha"), 4, 5)));
    let proto_target = berth_term_proto::Target::from(target.clone());
    assert_eq!(TargetRef::from(proto_target), target);
}
