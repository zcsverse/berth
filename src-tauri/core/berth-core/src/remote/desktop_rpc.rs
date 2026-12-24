//! Rust Host <-> Electron Main 双向受控通道（`ws://127.0.0.1:<port>/__berth/desktop-rpc`）。
//!
//! 严格对齐 `electron/contracts.d.ts` 契约 5：
//! - 仅允许携带有效 `rpcToken` 的本地 Electron Main 建立唯一连接；
//! - Rust 侧发起 `DesktopRpcRequest`（带 `id`、`caller`、`timeoutMs`），超时或取消发送 `DesktopRpcCancel`；
//! - Main 未连接或断连时，所有待处理与新建调用均立即返回 `UNAVAILABLE`，无悬挂 Future。

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use futures::{SinkExt, StreamExt};
use hyper::body::Incoming;
use hyper::header;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::shell::{BrowserStreamControl, BrowserStreamFrame, BrowserStreamSession};
use super::{plain, switching_protocols, Body, HEARTBEAT, MAX_BODY_BYTES};

/// DesktopRPC WebSocket 路径。
pub const DESKTOP_RPC_PATH: &str = "/__berth/desktop-rpc";
/// 默认单次 RPC 调用超时（毫秒）。
pub const DEFAULT_TIMEOUT_MS: u64 = 5_000;

/// 浏览器动作的 RPC 时限：动作时限（默认 10s，上限 30s）加 9s，正好短于 CLI 侧的 +10s，
/// 让真正的原因先回到调用方。
fn browser_action_timeout_ms(params: &Value) -> u64 {
    let asked = params["timeoutMs"].as_u64().or_else(|| params["payload"]["timeoutMs"].as_u64());
    asked.unwrap_or(10_000).min(30_000) + 9_000
}

/// RPC 调用方角色（对齐 `contracts.d.ts::DesktopRpcCaller`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DesktopRpcCaller {
    Main,
    Cli,
    Remote,
    Plugin,
}

/// RPC 错误码（对齐 `contracts.d.ts::DesktopRpcResponse["error"]["code"]`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DesktopRpcErrorCode {
    Unavailable,
    Unauthorized,
    InvalidParams,
    Timeout,
    Internal,
}

impl DesktopRpcErrorCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Unavailable => "UNAVAILABLE",
            Self::Unauthorized => "UNAUTHORIZED",
            Self::InvalidParams => "INVALID_PARAMS",
            Self::Timeout => "TIMEOUT",
            Self::Internal => "INTERNAL",
        }
    }
}

/// RPC 错误结构。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopRpcError {
    pub code: DesktopRpcErrorCode,
    pub message: String,
}

impl DesktopRpcError {
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: DesktopRpcErrorCode::Unavailable,
            message: message.into(),
        }
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self {
            code: DesktopRpcErrorCode::Timeout,
            message: message.into(),
        }
    }

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: DesktopRpcErrorCode::InvalidParams,
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: DesktopRpcErrorCode::Internal,
            message: message.into(),
        }
    }
}

impl fmt::Display for DesktopRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for DesktopRpcError {}

/// Rust -> Main 请求帧（对齐 `contracts.d.ts::DesktopRpcRequest`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRpcRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub caller: DesktopRpcCaller,
    pub method: String,
    pub params: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

/// 响应帧（对齐 `contracts.d.ts::DesktopRpcResponse`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRpcResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<DesktopRpcError>,
}

/// 流帧（对齐 `contracts.d.ts::DesktopRpcStreamFrame`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRpcStreamFrame {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub payload: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<bool>,
}

/// 取消帧（对齐 `contracts.d.ts::DesktopRpcCancel`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRpcCancel {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum IncomingMessage {
    Response {
        id: String,
        ok: bool,
        #[serde(default)]
        result: Option<Value>,
        #[serde(default)]
        error: Option<DesktopRpcError>,
    },
    Stream {
        id: String,
        payload: Value,
        #[serde(default)]
        done: Option<bool>,
    },
    Cancel {
        id: String,
    },
    Request {
        id: String,
        #[allow(dead_code)]
        caller: DesktopRpcCaller,
        method: String,
        #[allow(dead_code)]
        #[serde(default)]
        params: Value,
        #[allow(dead_code)]
        #[serde(rename = "timeoutMs", default)]
        timeout_ms: Option<u64>,
    },
}

#[derive(Default)]
struct HubState {
    generation: u64,
    active_tx: Option<mpsc::UnboundedSender<String>>,
    active_disconnect: Option<Arc<Notify>>,
    pending: HashMap<String, oneshot::Sender<Result<Value, DesktopRpcError>>>,
    streams: HashMap<String, mpsc::UnboundedSender<DesktopRpcStreamFrame>>,
}

/// 本地桌面双向 RPC 枢纽：管理唯一的 Electron Main WebSocket 连接与在途请求。
pub struct DesktopRpcHub {
    next_id: AtomicU64,
    state: Mutex<HubState>,
}

impl Default for DesktopRpcHub {
    fn default() -> Self {
        Self::new()
    }
}

impl DesktopRpcHub {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(0),
            state: Mutex::default(),
        }
    }

    /// 当前是否已有活跃的 Electron Main 连接。
    pub fn is_connected(&self) -> bool {
        self.state
            .lock()
            .expect("desktop rpc state")
            .active_tx
            .is_some()
    }

    /// 发起一次带超时与取消保护的 RPC 调用。
    /// Main 未连接或调用期间断连时立即返回 `UNAVAILABLE`。
    pub async fn call(
        &self,
        caller: DesktopRpcCaller,
        method: &str,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, DesktopRpcError> {
        let id = self.allocate_id("rpc");
        self.call_with_id(id, caller, method, params, timeout_ms)
            .await
    }

    async fn call_with_id(
        &self,
        id: String,
        caller: DesktopRpcCaller,
        method: &str,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, DesktopRpcError> {
        let effective_timeout_ms = timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).max(1);
        let normalized_params = if params.is_null() {
            json!({})
        } else if params.is_object() {
            params
        } else {
            return Err(DesktopRpcError::invalid_params(format!(
                "DesktopRPC method {method} expects params to be a JSON object"
            )));
        };

        let request = DesktopRpcRequest {
            kind: "request".to_owned(),
            id: id.clone(),
            caller,
            method: method.to_owned(),
            params: normalized_params,
            timeout_ms: Some(effective_timeout_ms),
        };
        let encoded = serde_json::to_string(&request)
            .map_err(|err| DesktopRpcError::internal(format!("serialize request: {err}")))?;

        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.state.lock().expect("desktop rpc state");
            let Some(active_tx) = state.active_tx.clone() else {
                return Err(DesktopRpcError::unavailable(
                    "Electron main DesktopRPC is not connected",
                ));
            };
            state.pending.insert(id.clone(), tx);
            if active_tx.send(encoded).is_err() {
                state.pending.remove(&id);
                return Err(DesktopRpcError::unavailable(
                    "Electron main DesktopRPC connection closed",
                ));
            }
        }

        // 若 Future 被外部提前 drop，则自动清理 pending 并尽力发送 cancel 帧。
        struct PendingGuard<'a> {
            hub: &'a DesktopRpcHub,
            id: String,
            armed: bool,
        }
        impl Drop for PendingGuard<'_> {
            fn drop(&mut self) {
                if self.armed {
                    self.hub.cancel_pending(&self.id);
                }
            }
        }
        let mut guard = PendingGuard {
            hub: self,
            id: id.clone(),
            armed: true,
        };

        match tokio::time::timeout(Duration::from_millis(effective_timeout_ms), rx).await {
            Ok(Ok(result)) => {
                guard.armed = false;
                result
            }
            Ok(Err(_closed)) => {
                guard.armed = false;
                Err(DesktopRpcError::unavailable(
                    "Electron main DesktopRPC disconnected while request was in flight",
                ))
            }
            Err(_elapsed) => {
                guard.armed = false;
                self.cancel_pending(&id);
                Err(DesktopRpcError::timeout(format!(
                    "DesktopRPC request {method} timed out after {effective_timeout_ms}ms"
                )))
            }
        }
    }

    /// 查询主窗口当前是否可见。
    pub async fn window_is_visible(
        &self,
        caller: DesktopRpcCaller,
        timeout_ms: Option<u64>,
    ) -> Result<bool, DesktopRpcError> {
        let value = self
            .call(caller, "window.isVisible", json!({}), timeout_ms)
            .await?;
        if let Some(visible) = value.as_bool() {
            return Ok(visible);
        }
        if let Some(visible) = value.get("visible").and_then(Value::as_bool) {
            return Ok(visible);
        }
        Err(DesktopRpcError::internal(format!(
            "unexpected window.isVisible response: {value}"
        )))
    }

    /// 请求 Electron Main 展示并激活主窗口。
    pub async fn window_show(
        &self,
        caller: DesktopRpcCaller,
        timeout_ms: Option<u64>,
    ) -> Result<Value, DesktopRpcError> {
        self.call(caller, "window.show", json!({}), timeout_ms)
            .await
    }

    /// 请求 Electron Main 把主窗口画面写成 `params.path` 的 PNG。
    pub async fn window_capture(
        &self,
        caller: DesktopRpcCaller,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, DesktopRpcError> {
        self.call(caller, "window.capture", params, timeout_ms)
            .await
    }

    /// 转发内置浏览器操作到 Electron Main。
    /// 省略 `timeout_ms` 时按动作自己的时限（`timeoutMs`）留够余量：网页还在加载时，
    /// 脚本要等它停下来才执行，用通用的 5s 会在动作已经生效后报超时。
    pub async fn browser_action(
        &self,
        caller: DesktopRpcCaller,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, DesktopRpcError> {
        let timeout_ms = timeout_ms.or_else(|| Some(browser_action_timeout_ms(&params)));
        self.call(caller, "browser.action", params, timeout_ms)
            .await
    }

    /// 请求 Electron Main 使用系统默认应用打开本地路径。
    pub async fn desktop_open_path(
        &self,
        caller: DesktopRpcCaller,
        path: &str,
        timeout_ms: Option<u64>,
    ) -> Result<Value, DesktopRpcError> {
        self.call(
            caller,
            "desktop.openPath",
            json!({ "path": path }),
            timeout_ms,
        )
        .await
    }

    /// 请求 Electron Main 使用系统默认浏览器打开外部 URL。
    pub async fn desktop_open_url(
        &self,
        caller: DesktopRpcCaller,
        url: &str,
        timeout_ms: Option<u64>,
    ) -> Result<Value, DesktopRpcError> {
        self.call(
            caller,
            "desktop.openUrl",
            json!({ "url": url }),
            timeout_ms,
        )
        .await
    }

    /// 经 DesktopRPC 启动指定浏览器 Tab 的实时投屏会话。
    /// Main 未连接时立即返回 `None`。
    pub fn start_browser_stream(
        self: &Arc<Self>,
        tab_id: String,
        url: Option<String>,
        width: f64,
        height: f64,
        dpr: f64,
    ) -> Option<BrowserStreamSession> {
        if !self.is_connected() {
            return None;
        }
        let stream_id = self.allocate_id("stream");
        let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<DesktopRpcStreamFrame>();
        {
            let mut state = self.state.lock().expect("desktop rpc state");
            state.active_tx.as_ref()?;
            state.streams.insert(stream_id.clone(), frame_tx);
        }

        let (watch_tx, watch_rx) = watch::channel::<Option<Arc<BrowserStreamFrame>>>(None);
        let (control_tx, mut control_rx) = mpsc::unbounded_channel::<BrowserStreamControl>();

        let hub = self.clone();
        tokio::spawn(async move {
            let start_params = json!({
                "streamId": stream_id,
                "tabId": tab_id,
                "url": url,
                "width": width,
                "height": height,
                "dpr": dpr,
            });
            // 使用 stream_id 作为 browser.streamStart 的请求 id，
            // 无论 Main 侧按 request.id 还是 params.streamId 推送 stream 帧都能一致路由。
            if let Err(error) = hub
                .call_with_id(
                    stream_id.clone(),
                    DesktopRpcCaller::Remote,
                    "browser.streamStart",
                    start_params,
                    Some(DEFAULT_TIMEOUT_MS),
                )
                .await
            {
                tracing::debug!("[desktop-rpc] browser.streamStart failed: {error}");
                hub.remove_stream(&stream_id);
                return;
            }

            // 单独一个任务逐条转发并等回执：按下/抬起、连续打字不能乱序，也不挡住画面
            let hub_ctrl = hub.clone();
            let tab_id_ctrl = tab_id.clone();
            let stream_id_ctrl = stream_id.clone();
            let mut forward_controls = tokio::spawn(async move {
                while let Some(ctrl) = control_rx.recv().await {
                    let Ok(control) = serde_json::to_value(&ctrl) else {
                        continue;
                    };
                    let _ = hub_ctrl
                        .browser_action(
                            DesktopRpcCaller::Remote,
                            json!({
                                "action": "streamControl",
                                "tabId": tab_id_ctrl,
                                "streamId": stream_id_ctrl,
                                "control": control,
                            }),
                            Some(2_000),
                        )
                        .await;
                }
            });

            loop {
                tokio::select! {
                    maybe_frame = frame_rx.recv() => {
                        let Some(frame) = maybe_frame else {
                            break;
                        };
                        if let Some(decoded) = decode_stream_frame(&frame.payload) {
                            let _ = watch_tx.send(Some(Arc::new(decoded)));
                        }
                        if frame.done.unwrap_or(false) {
                            break;
                        }
                    }
                    // 网页端断开：转发任务收完剩下的指令后结束
                    _ = &mut forward_controls => break,
                }
            }

            forward_controls.abort();
            hub.remove_stream(&stream_id);
            let _ = hub
                .call(
                    DesktopRpcCaller::Remote,
                    "browser.streamStop",
                    json!({
                        "streamId": stream_id,
                        "tabId": tab_id,
                    }),
                    Some(2_000),
                )
                .await;
        });

        Some(BrowserStreamSession {
            frames: watch_rx,
            control: control_tx,
        })
    }

    fn allocate_id(&self, prefix: &str) -> String {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        format!("{prefix}-{seq}")
    }

    fn cancel_pending(&self, id: &str) {
        let maybe_tx = {
            let mut state = self.state.lock().expect("desktop rpc state");
            let removed = state.pending.remove(id).is_some();
            if removed {
                state.active_tx.clone()
            } else {
                None
            }
        };
        if let Some(tx) = maybe_tx {
            let cancel = DesktopRpcCancel {
                kind: "cancel".to_owned(),
                id: id.to_owned(),
            };
            if let Ok(encoded) = serde_json::to_string(&cancel) {
                let _ = tx.send(encoded);
            }
        }
    }

    fn remove_stream(&self, stream_id: &str) {
        self.state
            .lock()
            .expect("desktop rpc state")
            .streams
            .remove(stream_id);
    }

    fn register_connection(&self) -> (u64, mpsc::UnboundedReceiver<String>, Arc<Notify>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let disconnect = Arc::new(Notify::new());
        let mut state = self.state.lock().expect("desktop rpc state");
        state.generation += 1;
        let generation = state.generation;
        if let Some(old_disconnect) = state.active_disconnect.replace(disconnect.clone()) {
            old_disconnect.notify_waiters();
        }
        state.active_tx = Some(tx);
        // 新连接接管时，将旧连接上尚未完成的请求立即以 UNAVAILABLE 结束，避免悬挂。
        for (_, waiter) in state.pending.drain() {
            let _ = waiter.send(Err(DesktopRpcError::unavailable(
                "Electron main DesktopRPC connection was replaced",
            )));
        }
        state.streams.clear();
        (generation, rx, disconnect)
    }

    fn unregister_connection(&self, generation: u64) {
        let mut state = self.state.lock().expect("desktop rpc state");
        if state.generation != generation {
            return;
        }
        state.active_tx = None;
        state.active_disconnect = None;
        for (_, waiter) in state.pending.drain() {
            let _ = waiter.send(Err(DesktopRpcError::unavailable(
                "Electron main DesktopRPC disconnected",
            )));
        }
        state.streams.clear();
    }

    fn handle_incoming_text(&self, text: &str) {
        let parsed: IncomingMessage = match serde_json::from_str(text) {
            Ok(msg) => msg,
            Err(error) => {
                tracing::debug!("[desktop-rpc] ignore malformed message: {error}");
                return;
            }
        };
        match parsed {
            IncomingMessage::Response {
                id,
                ok,
                result,
                error,
            } => {
                let waiter = self
                    .state
                    .lock()
                    .expect("desktop rpc state")
                    .pending
                    .remove(&id);
                let Some(waiter) = waiter else {
                    return;
                };
                if ok {
                    let _ = waiter.send(Ok(result.unwrap_or(Value::Null)));
                } else {
                    let err = error.unwrap_or_else(|| {
                        DesktopRpcError::internal("DesktopRPC returned ok=false without error")
                    });
                    let _ = waiter.send(Err(err));
                }
            }
            IncomingMessage::Stream { id, payload, done } => {
                let stream_tx = self
                    .state
                    .lock()
                    .expect("desktop rpc state")
                    .streams
                    .get(&id)
                    .cloned();
                if let Some(tx) = stream_tx {
                    let _ = tx.send(DesktopRpcStreamFrame {
                        kind: "stream".to_owned(),
                        id,
                        payload,
                        done,
                    });
                }
            }
            IncomingMessage::Cancel { id } => {
                let mut state = self.state.lock().expect("desktop rpc state");
                state.streams.remove(&id);
                if let Some(waiter) = state.pending.remove(&id) {
                    let _ = waiter.send(Err(DesktopRpcError::unavailable(
                        "DesktopRPC request cancelled by peer",
                    )));
                }
            }
            IncomingMessage::Request { id, method, .. } => {
                // 目前所有受控方法均由 Rust Host 向 Electron Main 发起；
                // 若对端发来未知请求，返回明确错误响应而不中断连接。
                let resp = DesktopRpcResponse {
                    kind: "response".to_owned(),
                    id,
                    ok: false,
                    result: None,
                    error: Some(DesktopRpcError::invalid_params(format!(
                        "method {method} is not handled by Rust host"
                    ))),
                };
                if let Ok(encoded) = serde_json::to_string(&resp) {
                    if let Some(tx) = self
                        .state
                        .lock()
                        .expect("desktop rpc state")
                        .active_tx
                        .clone()
                    {
                        let _ = tx.send(encoded);
                    }
                }
            }
        }
    }
}

/// 将 `DesktopRpcStreamFrame.payload` 解码为 `BrowserStreamFrame`。
fn decode_stream_frame(payload: &Value) -> Option<BrowserStreamFrame> {
    let data_b64 = payload
        .get("data")
        .or_else(|| payload.get("base64"))
        .and_then(Value::as_str)?;
    let bytes = BASE64_STANDARD.decode(data_b64).ok()?;
    let width = payload
        .get("width")
        .or_else(|| payload.get("w"))
        .and_then(Value::as_f64)
        .unwrap_or(1280.0);
    let height = payload
        .get("height")
        .or_else(|| payload.get("h"))
        .and_then(Value::as_f64)
        .unwrap_or(800.0);
    let url = payload
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let mime = match payload.get("mime").and_then(Value::as_str) {
        Some("image/webp") => "image/webp",
        Some("image/png") => "image/png",
        _ => "image/jpeg",
    };
    Some(BrowserStreamFrame {
        bytes,
        width,
        height,
        url,
        title,
        mime,
    })
}

/// 升级 `/__berth/desktop-rpc` WebSocket 连接并交由 `DesktopRpcHub` 托管。
pub(super) fn upgrade(hub: Arc<DesktopRpcHub>, request: Request<Incoming>) -> Response<Body> {
    let Some(key) = request.headers().get(header::SEC_WEBSOCKET_KEY) else {
        return plain(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let accept = derive_accept_key(key.as_bytes());
    tokio::spawn(async move {
        let Ok(upgraded) = hyper::upgrade::on(request).await else {
            return;
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_BODY_BYTES))
            .max_frame_size(Some(MAX_BODY_BYTES));
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config))
                .await;
        serve_desktop_rpc_ws(hub, socket).await;
    });
    switching_protocols(accept)
}

async fn serve_desktop_rpc_ws(
    hub: Arc<DesktopRpcHub>,
    mut socket: WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>,
) {
    let (generation, mut outgoing_rx, disconnect) = hub.register_connection();
    tracing::info!("[desktop-rpc] Electron main connected (gen={generation})");

    let replaced = disconnect.notified();
    tokio::pin!(replaced);
    replaced.as_mut().enable();

    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);

    loop {
        tokio::select! {
            biased;
            _ = &mut replaced => {
                let _ = socket.close(None).await;
                break;
            }
            maybe_out = outgoing_rx.recv() => {
                let Some(text) = maybe_out else {
                    break;
                };
                if socket.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                if socket.send(Message::Ping(hyper::body::Bytes::new())).await.is_err() {
                    break;
                }
            }
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        hub.handle_incoming_text(&text);
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }

    hub.unregister_connection(generation);
    tracing::info!("[desktop-rpc] Electron main disconnected (gen={generation})");
}
