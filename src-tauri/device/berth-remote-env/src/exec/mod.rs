//! 远端命令流式执行客户端、本机回环执行代理协议与 `PATH` shim 生成器。

pub mod local_ipc;
pub mod server;
pub mod shim;

pub use server::{
    LocalExecLeaseContext, LocalExecLeaseResolver, LocalExecServer, ManagedLeaseResolver,
    RemoteExecLauncher, RemoteExecStream,
};

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use berth_node::api::{Lane, Push, RemoteExecSpec, Request};
use berth_node::client::Client;
use berth_node::exec_frame::{ExecFrame, ExecFrameDecoder};
use tokio::sync::mpsc::UnboundedReceiver;

use crate::vfs::{VfsEngine, DEFAULT_VFS_RPC_TIMEOUT};
use crate::RemoteEnvError;

/// 默认流编号起始值（高位段），避免与普通 GUI 隧道流编号重叠。
const DEFAULT_EXEC_STREAM_BASE: u64 = 1u64 << 32;

/// 基于 `berth_node::client::Client` 的远端流式命令执行客户端。
///
/// 复用 `berth-node` 现有隧道原语（`ExecOpen` / `Send` / `Shut` / `Push::Data` / `Push::Closed`），
/// 并在收到 `ExecFrame::Exit` 时自动回调 [`VfsEngine::invalidate_after_exec`] 完成强一致缓存闭环。
pub struct RemoteExecClient {
    client: Arc<Client>,
    next_stream: Arc<AtomicU64>,
    vfs: Option<Arc<VfsEngine>>,
    rpc_timeout: Duration,
}

impl RemoteExecClient {
    /// 创建远端执行客户端，可选绑定 [`VfsEngine`] 以在命令退出时自动失效缓存。
    pub fn new(client: Arc<Client>, vfs: Option<Arc<VfsEngine>>) -> Self {
        Self {
            client,
            next_stream: Arc::new(AtomicU64::new(DEFAULT_EXEC_STREAM_BASE)),
            vfs,
            rpc_timeout: DEFAULT_VFS_RPC_TIMEOUT,
        }
    }

    /// 覆盖控制面 RPC 超时时间（默认 6 秒）。
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.rpc_timeout = timeout;
        self
    }

    /// 分配一个新的唯一执行流编号（便于调用方先在 push 路由器中注册接收通道，再调 [`Self::open_with_stream`]）。
    pub fn allocate_stream_id(&self) -> u64 {
        self.next_stream.fetch_add(1, Ordering::Relaxed)
    }

    /// 分配流编号并打开一条远端命令执行流。
    pub async fn open(
        &self,
        spec: RemoteExecSpec,
        push_rx: UnboundedReceiver<(Push, Vec<u8>)>,
    ) -> Result<ExecSession, RemoteEnvError> {
        let stream_id = self.allocate_stream_id();
        self.open_with_stream(stream_id, spec, push_rx).await
    }

    /// 使用预先分配的 `stream_id` 打开一条远端命令执行流。
    pub async fn open_with_stream(
        &self,
        stream_id: u64,
        spec: RemoteExecSpec,
        push_rx: UnboundedReceiver<(Push, Vec<u8>)>,
    ) -> Result<ExecSession, RemoteEnvError> {
        let req = Request::ExecOpen {
            stream: stream_id,
            spec,
        };
        self.client
            .request(&req, &[], self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;

        Ok(ExecSession {
            client: self.client.clone(),
            stream_id,
            tx_offset: 0,
            rx_offset: 0,
            closed_at: None,
            reorder: BTreeMap::new(),
            decoder: ExecFrameDecoder::new(),
            push_rx,
            vfs: self.vfs.clone(),
            rpc_timeout: self.rpc_timeout,
            shut_sent: false,
            invalidated_on_exit: false,
        })
    }
}

/// 一条活跃的远端流式命令执行会话句柄。
pub struct ExecSession {
    client: Arc<Client>,
    stream_id: u64,
    tx_offset: u64,
    rx_offset: u64,
    closed_at: Option<u64>,
    reorder: BTreeMap<u64, Vec<u8>>,
    decoder: ExecFrameDecoder,
    push_rx: UnboundedReceiver<(Push, Vec<u8>)>,
    vfs: Option<Arc<VfsEngine>>,
    rpc_timeout: Duration,
    shut_sent: bool,
    invalidated_on_exit: bool,
}

impl ExecSession {
    /// 返回该会话在 `berth-node` 中的流编号。
    pub fn stream_id(&self) -> u64 {
        self.stream_id
    }

    /// 发送任意上行 [`ExecFrame`]（`Stdin` / `StdinEof` / `Signal` / `Resize`）。
    pub async fn send_frame(&mut self, frame: &ExecFrame) -> Result<(), RemoteEnvError> {
        let bytes = frame.encode()?;
        let offset = self.tx_offset;
        self.tx_offset = self
            .tx_offset
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| RemoteEnvError::Protocol("exec tx_offset overflow".to_owned()))?;
        let req = Request::Send {
            stream: self.stream_id,
            lane: Lane::Interactive,
            offset,
        };
        self.client
            .request(&req, &bytes, self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;
        Ok(())
    }

    /// 向远端进程写入标准输入字节。
    pub async fn send_stdin(&mut self, bytes: &[u8]) -> Result<(), RemoteEnvError> {
        self.send_frame(&ExecFrame::Stdin(bytes.to_vec())).await
    }

    /// 通知远端进程标准输入结束（EOF）。
    pub async fn send_stdin_eof(&mut self) -> Result<(), RemoteEnvError> {
        self.send_frame(&ExecFrame::StdinEof).await
    }

    /// 向远端进程组发送信号（`SIGNAL_SIGINT` / `SIGNAL_SIGTERM` / `SIGNAL_SIGKILL`）。
    pub async fn send_signal(&mut self, signal: u8) -> Result<(), RemoteEnvError> {
        self.send_frame(&ExecFrame::Signal(signal)).await
    }

    /// 调整远端 PTY 窗口尺寸。
    pub async fn send_resize(&mut self, cols: u16, rows: u16) -> Result<(), RemoteEnvError> {
        self.send_frame(&ExecFrame::Resize { cols, rows }).await
    }

    /// 接收下一条下行 [`ExecFrame`]（`Stdout` / `Stderr` / `Exit`）；远端关闭流时返回 `Ok(None)`。
    ///
    /// 当收到 [`ExecFrame::Exit`] 且会话绑定了 [`VfsEngine`] 时，自动触发
    /// [`VfsEngine::invalidate_after_exec`]，确保命令返回前完成缓存失效闭环。
    pub async fn next_frame(&mut self) -> Result<Option<ExecFrame>, RemoteEnvError> {
        loop {
            if let Some(frame) = self
                .decoder
                .next_frame()
                .map_err(|err| RemoteEnvError::Protocol(format!("decode exec frame: {err}")))?
            {
                if let ExecFrame::Exit(ref exit) = frame {
                    if !self.invalidated_on_exit {
                        self.invalidated_on_exit = true;
                        if let Some(ref vfs) = self.vfs {
                            vfs.invalidate_after_exec(&exit.changed_paths, exit.truncated_changes);
                        }
                    }
                }
                return Ok(Some(frame));
            }

            if self.closed_at == Some(self.rx_offset) {
                return Ok(None);
            }

            let Some((push, body)) = self.push_rx.recv().await else {
                return Ok(None);
            };
            match push {
                Push::Data { stream, offset } if stream == self.stream_id => {
                    self.ingest_chunk(offset, body);
                }
                Push::Closed { stream, offset } if stream == self.stream_id => {
                    self.closed_at = Some(offset);
                }
                _ => {}
            }
        }
    }

    /// 关闭远端执行流（幂等）。
    pub async fn close(&mut self) -> Result<(), RemoteEnvError> {
        if self.shut_sent {
            return Ok(());
        }
        self.shut_sent = true;
        let req = Request::Shut {
            stream: self.stream_id,
        };
        let _ = self.client.request(&req, &[], self.rpc_timeout).await;
        Ok(())
    }

    fn ingest_chunk(&mut self, offset: u64, body: Vec<u8>) {
        if body.is_empty() {
            return;
        }
        if offset == self.rx_offset {
            self.decoder.push(&body);
            self.rx_offset += body.len() as u64;
            while let Some(next_bytes) = self.reorder.remove(&self.rx_offset) {
                self.decoder.push(&next_bytes);
                self.rx_offset += next_bytes.len() as u64;
            }
        } else if offset > self.rx_offset {
            self.reorder.insert(offset, body);
        }
    }
}
