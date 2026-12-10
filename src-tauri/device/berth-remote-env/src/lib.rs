//! Berth 透明远程工作环境（Remote Env）跨平台核心库。
//!
//! 职责划分：
//! - [`path_map`]：三端（Linux / macOS / Windows）双向路径、盘符、分隔符与流式输出翻译器；
//! - [`vfs`]：纯内存 LRU 虚拟文件系统缓存、6 秒硬超时引擎与 `berth-node` 客户端适配器；
//! - [`exec`]：基于 `berth-node` 隧道的远端命令流式执行客户端、本机回环执行代理协议与 `PATH` shim 生成器；
//! - [`mount`]：预留给各平台虚拟挂载驱动与租约管理器的统一接口边界。

pub mod exec;
pub mod mount;
pub mod path_map;
pub mod vfs;

use berth_node::api::ApiError;
use thiserror::Error;

/// 远程工作环境核心错误类型。
#[derive(Debug, Error)]
pub enum RemoteEnvError {
    /// 跨网 VFS 或执行控制 RPC 超过硬超时（默认 6 秒）。
    #[error("remote operation timed out: {0}")]
    Timeout(String),

    /// 本地或网络底层 I/O 错误。
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    /// 协议编解码、帧格式或握手状态错误。
    #[error("protocol error: {0}")]
    Protocol(String),

    /// 远端节点返回的结构化 `ApiError`。
    #[error("remote api error: {0}")]
    Api(ApiError),

    /// 远端节点或当前平台不支持所需能力（例如旧版 `berth` 节点）。
    #[error("unsupported: {0}")]
    Unsupported(String),

    /// 路径非法、越界或无法映射。
    #[error("invalid path: {0}")]
    InvalidPath(String),

    /// 本机执行代理鉴权失败（一次性令牌不匹配或租约无效）。
    #[error("local exec auth failed: {0}")]
    AuthFailed(String),

    /// Windows 节点 A 未安装 WinFsp 运行时。
    #[error("WinFsp runtime is not installed")]
    WinFspMissing,
}

impl RemoteEnvError {
    /// 判断是否为超时错误（供平台挂载驱动映射为 `ETIMEDOUT`）。
    pub fn is_timeout(&self) -> bool {
        matches!(self, Self::Timeout(_))
    }

    /// 判断是否为远端路径不存在错误（供平台挂载驱动映射为 `ENOENT`）。
    pub fn is_not_found(&self) -> bool {
        matches!(self, Self::Api(err) if err.kind == "not_found")
    }

    /// 判断是否为远端权限拒绝或越界错误（供平台挂载驱动映射为 `EACCES`）。
    pub fn is_forbidden(&self) -> bool {
        matches!(self, Self::Api(err) if err.kind == "forbidden")
    }

    /// 判断是否为远端冲突错误（如 `EEXIST`）。
    pub fn is_conflict(&self) -> bool {
        matches!(self, Self::Api(err) if err.kind == "conflict")
    }

    /// 判断是否为远端节点版本过旧不支持该能力。
    pub fn is_unsupported(&self) -> bool {
        matches!(self, Self::Unsupported(_))
    }

    /// 将 `berth-node` 返回的 [`ApiError`] 归类转换为 [`RemoteEnvError`]。
    pub fn from_api_error(err: ApiError) -> Self {
        if err.kind == "timeout" {
            return Self::Timeout(err.message);
        }
        let lower = err.message.to_ascii_lowercase();
        if err.kind == "unsupported"
            || lower.contains("unknown variant")
            || lower.contains("not supported")
        {
            return Self::Unsupported(err.message);
        }
        Self::Api(err)
    }
}
