//! 节点 A 本机回环 TCP 执行代理协议（天然跨 Linux / macOS / Windows 三端）。
//!
//! 通信流程：
//! 1. 宿主在 `127.0.0.1:0` 上监听临时回环端口并生成一次性随机鉴权令牌，通过环境变量
//!    `BERTH_REMOTE_ENV_ADDR`、`BERTH_REMOTE_ENV_TOKEN`、`BERTH_REMOTE_ENV_LEASE` 传给 Agent 进程树；
//! 2. `berth remote-exec` 连接该回环端口，先发送 `[u32_le 长度][LocalExecHandshake JSON]`；
//! 3. 宿主校验令牌与租约后回写 `[u32_le 长度][LocalExecHandshakeReply JSON]`；
//! 4. 握手通过后双方直接复用 [`berth_node::exec_frame::ExecFrame`] 进行全双工流式透传。

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;

use crate::RemoteEnvError;

/// 本机回环执行代理监听地址环境变量（格式 `127.0.0.1:<port>`）。
pub const ENV_REMOTE_ENV_ADDR: &str = "BERTH_REMOTE_ENV_ADDR";
/// 本机回环执行代理一次性鉴权令牌环境变量。
pub const ENV_REMOTE_ENV_TOKEN: &str = "BERTH_REMOTE_ENV_TOKEN";
/// 当前虚拟挂载租约 ID 环境变量。
pub const ENV_REMOTE_ENV_LEASE: &str = "BERTH_REMOTE_ENV_LEASE";

/// 单条握手 JSON 载荷上限（1 MiB）。
pub const MAX_HANDSHAKE_BYTES: usize = 1024 * 1024;

/// `berth remote-exec` 发给节点 A 宿主代理的首包握手信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalExecHandshake {
    /// 一次性随机鉴权令牌。
    pub token: String,
    /// 虚拟挂载租约 ID。
    pub lease_id: String,
    /// 调用方当前的本地工作目录（宿主侧用 [`crate::path_map::PathMapper`] 翻译为节点 B 路径）。
    pub cwd: String,
    /// 待执行的命令与参数（`argv[0]` 为工具或 shell 名）。
    pub argv: Vec<String>,
    /// 经过本机过滤后的增量环境变量。
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// 若调用方需要 PTY 则传 `(cols, rows)`；普通管道为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty_size: Option<(u16, u16)>,
}

/// 节点 A 宿主代理对 [`LocalExecHandshake`] 的握手回复。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalExecHandshakeReply {
    /// 鉴权与租约校验是否通过。
    pub ok: bool,
    /// 拒绝时的可读原因。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl LocalExecHandshakeReply {
    /// 构造握手成功回复。
    pub fn ok() -> Self {
        Self {
            ok: true,
            error: None,
        }
    }

    /// 构造握手拒绝回复。
    pub fn err(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(message.into()),
        }
    }
}

/// 生成 256 位随机十六进制鉴权令牌。
pub fn generate_auth_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// 客户端连接节点 A 本机回环执行代理并完成握手；成功后返回可直接收发 `ExecFrame` 的 TCP 流。
pub async fn connect_local_exec(
    addr: &str,
    handshake: &LocalExecHandshake,
) -> Result<TcpStream, RemoteEnvError> {
    let mut stream = TcpStream::connect(addr).await?;
    let _ = stream.set_nodelay(true);
    write_json_frame(&mut stream, handshake).await?;
    let reply: LocalExecHandshakeReply = read_json_frame(&mut stream).await?;
    if !reply.ok {
        return Err(RemoteEnvError::AuthFailed(
            reply
                .error
                .unwrap_or_else(|| "handshake rejected by local exec proxy".to_owned()),
        ));
    }
    Ok(stream)
}

/// 服务端辅助：仅读取客户端发来的 [`LocalExecHandshake`]（不自动回复，便于进一步校验租约）。
pub async fn read_local_exec_handshake<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<LocalExecHandshake, RemoteEnvError> {
    read_json_frame(stream).await
}

/// 服务端辅助：发送 [`LocalExecHandshakeReply`]。
pub async fn send_handshake_reply<S: AsyncWrite + Unpin>(
    stream: &mut S,
    reply: &LocalExecHandshakeReply,
) -> Result<(), RemoteEnvError> {
    write_json_frame(stream, reply).await
}

/// 服务端一步式辅助：读取握手、常量时间校验令牌并自动回写成功或拒绝回复。
pub async fn accept_local_exec_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    expected_token: &str,
) -> Result<LocalExecHandshake, RemoteEnvError> {
    let handshake = read_local_exec_handshake(stream).await?;
    if !constant_time_eq(handshake.token.as_bytes(), expected_token.as_bytes()) {
        let _ = send_handshake_reply(stream, &LocalExecHandshakeReply::err("invalid auth token"))
            .await;
        return Err(RemoteEnvError::AuthFailed("invalid auth token".to_owned()));
    }
    send_handshake_reply(stream, &LocalExecHandshakeReply::ok()).await?;
    Ok(handshake)
}

/// 常量时间字节比较，防止一次性鉴权令牌时序侧信道泄露。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn write_json_frame<S: AsyncWrite + Unpin, T: Serialize>(
    stream: &mut S,
    value: &T,
) -> Result<(), RemoteEnvError> {
    let json = serde_json::to_vec(value)
        .map_err(|err| RemoteEnvError::Protocol(format!("serialize handshake json: {err}")))?;
    if json.len() > MAX_HANDSHAKE_BYTES {
        return Err(RemoteEnvError::Protocol(format!(
            "handshake frame too large: {} bytes",
            json.len()
        )));
    }
    stream.write_all(&(json.len() as u32).to_le_bytes()).await?;
    stream.write_all(&json).await?;
    stream.flush().await?;
    Ok(())
}

async fn read_json_frame<S: AsyncRead + Unpin, T: for<'de> Deserialize<'de>>(
    stream: &mut S,
) -> Result<T, RemoteEnvError> {
    let mut len_buf = [0u8; 4];
    stream.read_exact(&mut len_buf).await?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_HANDSHAKE_BYTES {
        return Err(RemoteEnvError::Protocol(format!(
            "invalid handshake frame length: {len}"
        )));
    }
    let mut buf = vec![0u8; len];
    stream.read_exact(&mut buf).await?;
    serde_json::from_slice(&buf)
        .map_err(|err| RemoteEnvError::Protocol(format!("decode handshake json: {err}")))
}

#[cfg(test)]
mod tests {
    use berth_node::api::RemoteExecExit;
    use berth_node::exec_frame::{self, ExecFrame};
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn loopback_handshake_and_exec_frame_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let token = generate_auth_token();
        let server_token = token.clone();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let hs = accept_local_exec_handshake(&mut sock, &server_token)
                .await
                .unwrap();
            assert_eq!(hs.lease_id, "lease-1");
            assert_eq!(hs.argv, vec!["rg", "hello"]);

            let first = exec_frame::read_frame(&mut sock).await.unwrap().unwrap();
            assert_eq!(first, ExecFrame::Stdin(b"ping\n".to_vec()));

            exec_frame::write_frame(&mut sock, &ExecFrame::Stdout(b"pong\n".to_vec()))
                .await
                .unwrap();
            exec_frame::write_frame(
                &mut sock,
                &ExecFrame::Exit(RemoteExecExit {
                    exit_code: 0,
                    signal: None,
                    changed_paths: vec![],
                    truncated_changes: false,
                }),
            )
            .await
            .unwrap();
        });

        let handshake = LocalExecHandshake {
            token,
            lease_id: "lease-1".into(),
            cwd: "/tmp/mount".into(),
            argv: vec!["rg".into(), "hello".into()],
            env: vec![("RUST_LOG".into(), "info".into())],
            pty_size: None,
        };
        let mut client = connect_local_exec(&addr, &handshake).await.unwrap();
        exec_frame::write_frame(&mut client, &ExecFrame::Stdin(b"ping\n".to_vec()))
            .await
            .unwrap();

        let out = exec_frame::read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(out, ExecFrame::Stdout(b"pong\n".to_vec()));
        let exit = exec_frame::read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(
            exit,
            ExecFrame::Exit(RemoteExecExit {
                exit_code: 0,
                signal: None,
                changed_paths: vec![],
                truncated_changes: false,
            })
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn loopback_handshake_rejects_wrong_token() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let res = accept_local_exec_handshake(&mut sock, "expected-secret").await;
            assert!(matches!(res, Err(RemoteEnvError::AuthFailed(_))));
        });

        let handshake = LocalExecHandshake {
            token: "wrong-secret".into(),
            lease_id: "lease-1".into(),
            cwd: "/tmp/mount".into(),
            argv: vec!["bash".into()],
            env: vec![],
            pty_size: None,
        };
        let res = connect_local_exec(&addr, &handshake).await;
        assert!(matches!(res, Err(RemoteEnvError::AuthFailed(_))));
        server.await.unwrap();
    }
}
