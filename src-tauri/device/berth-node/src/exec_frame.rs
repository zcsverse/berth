//! 远端命令执行隧道子帧编解码。
//!
//! 每条子帧格式为：`[u32_le 长度][u8 类型 tag][载荷字节]`，其中 `长度 = 1 + 载荷字节数`。
//! 该字节流承载在 `berth-node` 现有隧道（`Send` / `Push::Data`）之上。

use std::io;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::api::RemoteExecExit;

/// 单条执行子帧长度上限（tag + payload，4 MiB）。
pub const MAX_EXEC_FRAME_LEN: usize = 4 * 1024 * 1024;

/// `SIGINT` 信号编号。
pub const SIGNAL_SIGINT: u8 = 1;
/// `SIGTERM` 信号编号。
pub const SIGNAL_SIGTERM: u8 = 2;
/// `SIGKILL` 信号编号。
pub const SIGNAL_SIGKILL: u8 = 3;

const TAG_STDIN: u8 = 0x01;
const TAG_STDIN_EOF: u8 = 0x02;
const TAG_SIGNAL: u8 = 0x03;
const TAG_RESIZE: u8 = 0x04;
const TAG_STDOUT: u8 = 0x11;
const TAG_STDERR: u8 = 0x12;
const TAG_EXIT: u8 = 0x13;

/// 远端命令执行隧道子帧。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecFrame {
    /// A → B：原始标准输入字节。
    Stdin(Vec<u8>),
    /// A → B：标准输入结束（EOF）。
    StdinEof,
    /// A → B：向远端进程组发送信号（`1=SIGINT, 2=SIGTERM, 3=SIGKILL`）。
    Signal(u8),
    /// A → B：调整远端 PTY 窗口尺寸。
    Resize {
        /// 列数。
        cols: u16,
        /// 行数。
        rows: u16,
    },
    /// B → A：原始标准输出字节。
    Stdout(Vec<u8>),
    /// B → A：原始标准错误字节。
    Stderr(Vec<u8>),
    /// B → A：进程退出及变更文件路径汇总。
    Exit(RemoteExecExit),
}

impl ExecFrame {
    /// 编码为线上传输字节：`[u32_le len][u8 tag][payload]`，其中 `len = 1 + payload.len()`。
    pub fn encode(&self) -> io::Result<Vec<u8>> {
        let (tag, payload): (u8, Vec<u8>) = match self {
            ExecFrame::Stdin(bytes) => (TAG_STDIN, bytes.clone()),
            ExecFrame::StdinEof => (TAG_STDIN_EOF, Vec::new()),
            ExecFrame::Signal(sig) => (TAG_SIGNAL, vec![*sig]),
            ExecFrame::Resize { cols, rows } => {
                let mut buf = Vec::with_capacity(4);
                buf.extend_from_slice(&cols.to_le_bytes());
                buf.extend_from_slice(&rows.to_le_bytes());
                (TAG_RESIZE, buf)
            }
            ExecFrame::Stdout(bytes) => (TAG_STDOUT, bytes.clone()),
            ExecFrame::Stderr(bytes) => (TAG_STDERR, bytes.clone()),
            ExecFrame::Exit(exit) => {
                let json = serde_json::to_vec(exit)
                    .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
                (TAG_EXIT, json)
            }
        };
        let len = 1usize
            .checked_add(payload.len())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "exec frame length overflow"))?;
        if len > MAX_EXEC_FRAME_LEN {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("exec frame too large: {len} bytes"),
            ));
        }
        let mut out = Vec::with_capacity(4 + len);
        out.extend_from_slice(&(len as u32).to_le_bytes());
        out.push(tag);
        out.extend_from_slice(&payload);
        Ok(out)
    }

    /// 由 `tag` 与 `payload` 解码子帧。
    pub fn decode(tag: u8, payload: &[u8]) -> io::Result<Self> {
        match tag {
            TAG_STDIN => Ok(ExecFrame::Stdin(payload.to_vec())),
            TAG_STDIN_EOF => {
                if !payload.is_empty() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "stdin_eof frame must have empty payload",
                    ));
                }
                Ok(ExecFrame::StdinEof)
            }
            TAG_SIGNAL => {
                if payload.len() != 1 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "signal frame payload must be 1 byte",
                    ));
                }
                Ok(ExecFrame::Signal(payload[0]))
            }
            TAG_RESIZE => {
                if payload.len() != 4 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "resize frame payload must be 4 bytes",
                    ));
                }
                let cols = u16::from_le_bytes([payload[0], payload[1]]);
                let rows = u16::from_le_bytes([payload[2], payload[3]]);
                Ok(ExecFrame::Resize { cols, rows })
            }
            TAG_STDOUT => Ok(ExecFrame::Stdout(payload.to_vec())),
            TAG_STDERR => Ok(ExecFrame::Stderr(payload.to_vec())),
            TAG_EXIT => {
                let exit: RemoteExecExit = serde_json::from_slice(payload)
                    .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
                Ok(ExecFrame::Exit(exit))
            }
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unknown exec frame tag: 0x{other:02x}"),
            )),
        }
    }
}

/// 异步写入一条执行子帧并立即 flush。
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &ExecFrame,
) -> io::Result<()> {
    let bytes = frame.encode()?;
    writer.write_all(&bytes).await?;
    writer.flush().await
}

/// 异步读取一条执行子帧；正常遇到流末尾返回 `Ok(None)`，半截帧返回 `UnexpectedEof`。
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<ExecFrame>> {
    let mut len_buf = [0u8; 4];
    let mut read_len = 0;
    while read_len < 4 {
        let n = reader.read(&mut len_buf[read_len..]).await?;
        if n == 0 {
            if read_len == 0 {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated exec frame length header",
            ));
        }
        read_len += n;
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "exec frame length must be >= 1",
        ));
    }
    if len > MAX_EXEC_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("exec frame too large: {len} bytes"),
        ));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).await?;
    ExecFrame::decode(body[0], &body[1..]).map(Some)
}

/// 增量流式子帧解码器：适合从分片到达的 `Push::Data` 中逐帧拆包。
#[derive(Debug, Default)]
pub struct ExecFrameDecoder {
    buf: Vec<u8>,
}

impl ExecFrameDecoder {
    /// 新建空解码器。
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    /// 追加收到的原始字节。
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// 尝试取出下一条完整子帧；数据不足返回 `Ok(None)`。
    pub fn next_frame(&mut self) -> io::Result<Option<ExecFrame>> {
        if self.buf.len() < 4 {
            return Ok(None);
        }
        let len = u32::from_le_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]) as usize;
        if len == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "exec frame length must be >= 1",
            ));
        }
        if len > MAX_EXEC_FRAME_LEN {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("exec frame too large: {len} bytes"),
            ));
        }
        let total = 4 + len;
        if self.buf.len() < total {
            return Ok(None);
        }
        let tag = self.buf[4];
        let frame = ExecFrame::decode(tag, &self.buf[5..total])?;
        self.buf.drain(..total);
        Ok(Some(frame))
    }

    /// 缓冲中尚未消费的字节数。
    pub fn buffered_len(&self) -> usize {
        self.buf.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exec_frames_roundtrip_async_and_incremental() {
        let frames = vec![
            ExecFrame::Stdin(b"hello\n".to_vec()),
            ExecFrame::StdinEof,
            ExecFrame::Signal(SIGNAL_SIGINT),
            ExecFrame::Resize { cols: 120, rows: 40 },
            ExecFrame::Stdout(b"out bytes\x00\xff".to_vec()),
            ExecFrame::Stderr(b"err line\n".to_vec()),
            ExecFrame::Exit(RemoteExecExit {
                exit_code: 0,
                signal: None,
                changed_paths: vec!["src/main.rs".into(), "Cargo.toml".into()],
                truncated_changes: false,
            }),
        ];

        // 异步流式读写测试
        let (mut tx, mut rx) = tokio::io::duplex(1024);
        let expected = frames.clone();
        let writer = tokio::spawn(async move {
            for frame in &expected {
                write_frame(&mut tx, frame).await.unwrap();
            }
            tx.shutdown().await.unwrap();
        });
        let mut received = Vec::new();
        while let Some(frame) = read_frame(&mut rx).await.unwrap() {
            received.push(frame);
        }
        writer.await.unwrap();
        assert_eq!(received, frames);

        // 增量逐字节分片解码测试
        let mut raw = Vec::new();
        for frame in &frames {
            raw.extend_from_slice(&frame.encode().unwrap());
        }
        let mut decoder = ExecFrameDecoder::new();
        let mut decoded = Vec::new();
        for chunk in raw.chunks(3) {
            decoder.push(chunk);
            while let Some(frame) = decoder.next_frame().unwrap() {
                decoded.push(frame);
            }
        }
        assert_eq!(decoder.buffered_len(), 0);
        assert_eq!(decoded, frames);
    }

    #[test]
    fn exec_frame_rejects_invalid_frames() {
        assert!(ExecFrame::decode(0x99, b"").is_err());
        assert!(ExecFrame::decode(TAG_STDIN_EOF, b"x").is_err());
        assert!(ExecFrame::decode(TAG_SIGNAL, b"").is_err());
        assert!(ExecFrame::decode(TAG_RESIZE, b"\x01\x02").is_err());
        assert!(ExecFrame::decode(TAG_EXIT, b"not-json").is_err());

        let mut decoder = ExecFrameDecoder::new();
        decoder.push(&0u32.to_le_bytes());
        assert!(decoder.next_frame().is_err());
    }
}
