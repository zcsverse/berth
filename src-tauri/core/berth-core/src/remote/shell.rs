//! 远程服务里由宿主提供的部分。命令结果的形状与 Tauri IPC 相同（桌面原样转换）。

use std::future::Future;
use std::pin::Pin;

pub use hyper::HeaderMap;
use serde_json::Value;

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
}
