use std::sync::Arc;

use serde::Serialize;
#[cfg(any(test, feature = "test-utils"))]
use serde::{ser::SerializeStruct, Serializer};
#[cfg(any(test, feature = "test-utils"))]
use tokio::sync::broadcast;

/// Test-only broadcast event used by core tests that need to inspect emitted
/// payloads without starting a Tauri application.
#[cfg(any(test, feature = "test-utils"))]
#[derive(Clone, Debug)]
pub struct TestEvent {
    pub channel: String,
    pub payload: Arc<serde_json::Value>,
}

#[cfg(any(test, feature = "test-utils"))]
impl Serialize for TestEvent {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("TestEvent", 2)?;
        state.serialize_field("channel", &self.channel)?;
        state.serialize_field("payload", self.payload.as_ref())?;
        state.end()
    }
}

#[cfg(any(test, feature = "test-utils"))]
pub struct TestEventBus {
    sender: broadcast::Sender<TestEvent>,
}

#[cfg(any(test, feature = "test-utils"))]
impl Default for TestEventBus {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(any(test, feature = "test-utils"))]
impl TestEventBus {
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(4096);
        Self { sender }
    }

    /// Serialize `payload` once and broadcast. Returns the serialized
    /// `Value` so Tauri callers can reuse it without serializing twice.
    pub fn send(&self, channel: &str, payload: &impl Serialize) -> Option<Arc<serde_json::Value>> {
        let value = Arc::new(serde_json::to_value(payload).ok()?);
        if self.sender.receiver_count() > 0 {
            let _ = self.sender.send(TestEvent {
                channel: channel.to_string(),
                payload: value.clone(),
            });
        }
        Some(value)
    }

    /// Broadcast a pre-serialized `Value` without re-serialization.
    pub fn send_value(&self, channel: &str, payload: Arc<serde_json::Value>) {
        if self.sender.receiver_count() == 0 {
            return;
        }
        let _ = self.sender.send(TestEvent {
            channel: channel.to_string(),
            payload,
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TestEvent> {
        self.sender.subscribe()
    }
}

/// 宿主发事件的回调。
pub type EmitFn = dyn Fn(&str, &serde_json::Value) + Send + Sync;

/// 事件发射目标。
///
/// - **Host**：宿主提供的回调。桌面是 Tauri `app.emit`（远程页面经 `listen_any` 收到），
///   无头宿主直接送进远程服务的事件总线。
/// - **Noop**：不需要流式进度的路径与部分测试。
/// - **Test**（仅测试 / `test-utils`）：给单测一个带 bus 的发射器。
#[derive(Clone)]
pub enum EventEmitter {
    /// 宿主（桌面或无头）：只留发事件的能力，发射器不随运行时泛型化。
    Host(Arc<EmitFn>),
    /// 测试用：直接持有 broadcaster + bus。
    #[cfg(any(test, feature = "test-utils"))]
    Test { broadcaster: Arc<TestEventBus> },
    /// Silent no-op emitter — drops all events. Used when streaming progress
    /// is not needed (e.g. legacy non-streaming call paths).
    Noop,
}

impl EventEmitter {
    pub fn host(emit: impl Fn(&str, &serde_json::Value) + Send + Sync + 'static) -> Self {
        EventEmitter::Host(Arc::new(emit))
    }

    /// Test helper: build a `Test` emitter. Production has no WS server.
    #[cfg(any(test, feature = "test-utils"))]
    pub fn test_with_bus(broadcaster: Arc<TestEventBus>) -> Self {
        EventEmitter::Test { broadcaster }
    }
}

/// Global side-channel for cross-client conversation list/status sync.
pub const CONVERSATION_CHANGED_EVENT: &str = "conversation://changed";

/// Global side-channel announcing a live-feedback enable/disable. Settings
/// normally lives in the main workspace, but the conversation feedback bar
/// still relies on this backend broadcast to converge across auxiliary windows
/// and clients, exactly like [`CONVERSATION_CHANGED_EVENT`]. Payload: `FeedbackSettings`
/// (`{ "enabled": bool }`).
pub const FEEDBACK_SETTINGS_CHANGED_EVENT: &str = "feedback-settings://changed";

/// Global side-channel announcing an ask-user-question enable/disable. Same
/// cross-window rationale as [`FEEDBACK_SETTINGS_CHANGED_EVENT`]: the settings UI
/// runs in a separate window, so a conversation view learns the flag flipped
/// only via this backend broadcast. Payload: `QuestionSettings` (`{ "enabled":
/// bool }`).
pub const QUESTION_SETTINGS_CHANGED_EVENT: &str = "question-settings://changed";

/// Global side-channel announcing a `get_session_info` enable/disable. Same
/// cross-window rationale as [`QUESTION_SETTINGS_CHANGED_EVENT`]: the settings UI
/// runs in a separate window, so other views learn the flag flipped only via this
/// backend broadcast. Payload: `SessionInfoSettings` (`{ "enabled": bool }`).
pub const SESSION_INFO_SETTINGS_CHANGED_EVENT: &str = "session-info-settings://changed";

/// Payload for the global [`CONVERSATION_CHANGED_EVENT`] side-channel. Drives
/// cross-client sidebar sync (membership + status) independent of the
/// per-connection ACP attach protocol, so clients that are NOT attached to a
/// conversation's connection still see it appear / update / disappear / change
/// state.
///
/// Delivered via [`emit_event`]：桌面只 `app.emit` 到 webview。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConversationChange {
    /// Insert-or-replace by id. Covers create and field updates (e.g. title).
    /// Carries the full summary so the frontend renders without a re-fetch.
    /// Root conversations omit `parent_id` (serde skips `None`); delegation
    /// children carry it and the frontend filters them out of the sidebar.
    ///
    /// Boxed so this variant doesn't bloat the whole enum (the summary is by far
    /// the largest payload); serde serializes `Box<T>` transparently, so the wire
    /// shape — `{ "kind": "upsert", "summary": { … } }` — is unchanged.
    Upsert {
        summary: Box<crate::models::DbConversationSummary>,
    },
    /// Remove by id (soft delete).
    Deleted { id: i32 },
}

pub const PRIMARY_TABS_CHANGED_EVENT: &str = "primary-tabs://changed";

#[derive(Debug, Clone, Serialize)]
pub struct PrimaryTabsChanged {
    pub version: i64,
    pub origin: String,
    pub tabs: Vec<crate::models::PrimaryTab>,
}

/// Unified event emission: serialize once and send to the desktop webview.
pub fn emit_event(emitter: &EventEmitter, event: &str, payload: impl Serialize) {
    match emitter {
        EventEmitter::Host(emit) => {
            let Ok(value) = serde_json::to_value(&payload) else {
                return;
            };
            emit(event, &value);
        }
        #[cfg(any(test, feature = "test-utils"))]
        EventEmitter::Test { broadcaster, .. } => {
            let _ = broadcaster.send(event, &payload);
        }
        EventEmitter::Noop => {}
    }
}
