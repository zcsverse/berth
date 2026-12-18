//! 远程服务里由宿主提供的部分。命令结果的形状与 Tauri IPC 相同（桌面原样转换）。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub use hyper::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 远程浏览器投屏的一帧原始图像（JPEG/WebP 字节，未经 Base64）。
#[derive(Debug)]
pub struct BrowserStreamFrame {
    pub bytes: Vec<u8>,
    pub width: f64,
    pub height: f64,
    pub url: String,
    pub title: String,
    pub mime: &'static str,
}

/// 远程浏览器经 WebSocket 发往宿主的交互与控制指令。
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BrowserStreamControl {
    Resize {
        width: f64,
        height: f64,
        #[serde(default = "default_dpr")]
        dpr: f64,
    },
    Mouse {
        kind: String,
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        buttons: Option<i64>,
        #[serde(rename = "clickCount", default)]
        click_count: Option<i64>,
        #[serde(rename = "deltaX", default)]
        delta_x: Option<f64>,
        #[serde(rename = "deltaY", default)]
        delta_y: Option<f64>,
        #[serde(default)]
        modifiers: Option<i64>,
    },
    Key {
        kind: String,
        key: String,
        #[serde(default)]
        code: Option<String>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        modifiers: Option<i64>,
        #[serde(default)]
        vk: Option<i64>,
    },
    InsertText {
        text: String,
    },
    Refresh,
}

fn default_dpr() -> f64 {
    1.0
}

/// 宿主返回的浏览器投屏会话句柄：
/// - `frames` 使用 `watch` 通道，天然只保留最新帧、慢连接自动跳帧不积压；
/// - `control` 被 drop 时表示 WebSocket 已关闭，宿主据此减少订阅计数并停止 Screencast。
pub struct BrowserStreamSession {
    pub frames: tokio::sync::watch::Receiver<Option<Arc<BrowserStreamFrame>>>,
    pub control: tokio::sync::mpsc::UnboundedSender<BrowserStreamControl>,
}

/// 命令入参：JSON 参数对象或原始字节（终端输入等）。
pub enum InvokeBody {
    Json(Value),
    Raw(Vec<u8>),
}

#[derive(Debug)]
pub enum InvokeResponseBody {
    /// 已序列化的 JSON。
    Json(String),
    Raw(Vec<u8>),
}

/// 命令返回的错误值（JSON）。
pub struct InvokeError(pub Value);

pub enum InvokeResponse {
    Ok(InvokeResponseBody),
    Err(InvokeError),
}

/// 远程访问下无需本地桌面壳即可静默响应的纯桌面壳命令清单（唯一真源，供宿主与防漂移测试共用）。
pub const REMOTE_DESKTOP_NOOP_COMMANDS: &[&str] = &[
    "app_update_state",
    "update_appearance_mode",
    "set_tray_locale",
    "update_traffic_light_position",
    "send_notification",
];

/// 处理远程访问下无需本地桌面壳即可静默响应的桌面命令；非此类命令返回 `None`。
pub fn remote_desktop_noop(cmd: &str) -> Option<InvokeResponse> {
    match cmd {
        // 远程浏览器查询桌面更新器状态时返回空闲态，避免无意义告警
        "app_update_state" => Some(InvokeResponse::Ok(InvokeResponseBody::Json(
            r#"{"seq":0,"status":"idle"}"#.to_owned(),
        ))),
        // 桌面外观/托盘/红绿灯/系统通知命令仅作用于本地壳，远程端安全忽略
        "update_appearance_mode"
        | "set_tray_locale"
        | "update_traffic_light_position"
        | "send_notification" => Some(InvokeResponse::Ok(InvokeResponseBody::Json(
            "null".to_owned(),
        ))),
        _ => None,
    }
}

pub type Pending = Pin<Box<dyn Future<Output = InvokeResponse> + Send>>;

#[async_trait::async_trait]
pub trait Shell: Send + Sync + 'static {
    /// 核心路由表以外的命令。`headers` 已带 `Content-Type` 与页面转来的 IPC 头。
    fn invoke(&self, cmd: &str, body: InvokeBody, headers: HeaderMap) -> Pending;
    /// 订阅宿主事件：每发一次以 JSON 文本（空串表示无载荷）调 `deliver`。同名只订一次。
    fn listen(&self, event: &str, deliver: Box<dyn Fn(&str) + Send + Sync>);
    /// 前端静态资源：`(MIME, 字节)`。
    async fn asset(&self, path: &str, query: &str, headers: &HeaderMap) -> Result<(String, Vec<u8>), String>;
    /// 资源会变（dev）：`/_next/static/` 不能永久缓存。
    fn dev(&self) -> bool {
        false
    }
    /// 当前宿主是否为无头模式（`berth-host` 或 `berth-gui --headless`）。
    fn headless(&self) -> bool {
        false
    }
    /// 启动指定浏览器 Tab 的实时投屏会话（CDP Screencast）；不支持时返回 `None`。
    fn start_browser_stream(
        &self,
        _tab_id: String,
        _url: Option<String>,
        _width: f64,
        _height: f64,
        _dpr: f64,
    ) -> Option<BrowserStreamSession> {
        None
    }
}
