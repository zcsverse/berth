//! 跨设备受控命令执行（超时 + 64KiB 输出截断 + 审计日志）与 `berth terminal` 转发。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use berth_mesh::protocol::PeerInfo;
use berth_node::api::{Lane, Push, Request};
use berth_node::exec_frame::{ExecFrame, ExecFrameDecoder, SIGNAL_SIGINT, SIGNAL_SIGTERM};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::{
    load_controller_context, map_node_error, resolve_peer_target, reuse, MeshPeerSession,
    CONNECT_TIMEOUT,
};
use crate::{CliError, EXIT_OPERATION_TIMEOUT};

/// `berth mesh exec` 默认超时时间（秒）。
pub(crate) const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 30;
/// 单路输出截断上限（64 KiB），防止超大输出撑爆终端或 Agent 上下文。
pub(crate) const MAX_EXEC_OUTPUT_BYTES: usize = 64 * 1024;

/// 远端非交互命令执行结果。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct RemoteExecOutput {
    pub device_name: String,
    pub device_node_id: String,
    pub exit_code: i32,
    pub signal: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub duration_ms: u64,
}

/// 带上限的字节缓冲：超出上限时截断并记录原始总字节数。
#[derive(Debug, Default)]
pub(crate) struct BoundedOutputBuffer {
    bytes: Vec<u8>,
    max_bytes: usize,
    total_bytes: usize,
    truncated: bool,
}

impl BoundedOutputBuffer {
    pub(crate) fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            ..Self::default()
        }
    }

    pub(crate) fn push(&mut self, chunk: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(chunk.len());
        let remaining = self.max_bytes.saturating_sub(self.bytes.len());
        if chunk.len() <= remaining {
            self.bytes.extend_from_slice(chunk);
        } else {
            self.bytes.extend_from_slice(&chunk[..remaining]);
            self.truncated = true;
        }
    }

    pub(crate) fn is_truncated(&self) -> bool {
        self.truncated
    }

    /// 转为 UTF-8 字符串；若发生截断则在末尾附带明确提示。
    pub(crate) fn into_string_with_notice(self) -> String {
        let mut text = String::from_utf8_lossy(&self.bytes).into_owned();
        if self.truncated {
            if !text.ends_with('\n') && !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&format!(
                "[output truncated at {} of {} bytes (limit {} bytes)]",
                self.bytes.len(),
                self.total_bytes,
                self.max_bytes
            ));
        }
        text
    }
}

/// 跨设备命令执行审计记录，追加写入 `<data_dir>/logs/mesh-exec-audit.jsonl`。
struct ExecAuditRecord<'a> {
    target_name: &'a str,
    target_node_id: &'a str,
    argv: &'a [String],
    timeout_secs: u64,
    exit_code: Option<i32>,
    timed_out: bool,
    truncated: bool,
}

fn append_exec_audit_log(data_dir: &Path, rec: &ExecAuditRecord<'_>) {
    let log_dir = data_dir.join("logs");
    if fs::create_dir_all(&log_dir).is_err() {
        return;
    }
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let record = serde_json::json!({
        "ts_ms": ts_ms,
        "target_name": rec.target_name,
        "target_node_id": rec.target_node_id,
        "argv": rec.argv,
        "timeout_secs": rec.timeout_secs,
        "exit_code": rec.exit_code,
        "timed_out": rec.timed_out,
        "truncated": rec.truncated,
    });
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("mesh-exec-audit.jsonl"))
    {
        let _ = writeln!(file, "{record}");
    }
}

/// 在目标在线节点执行非交互运维命令（带默认 30s 超时、64KiB 截断与客户端审计日志）。
pub(crate) async fn run_remote_exec(
    device: &str,
    argv: Vec<String>,
    timeout_secs: u64,
    data_dir: Option<PathBuf>,
) -> Result<RemoteExecOutput, CliError> {
    if argv.is_empty() {
        return Err(CliError::user(
            "command must not be empty (usage: berth mesh exec --device <device> -- <cmd...>)",
        ));
    }
    let (data_dir, _membership, resp) = load_controller_context(data_dir).await?;
    let target = resolve_peer_target(&resp.peers, device)?.clone();

    let mut session = MeshPeerSession::connect(&data_dir, &resp.relay_url, &target).await?;
    let result = exec_command(
        &mut session,
        &target,
        argv.clone(),
        Duration::from_secs(timeout_secs.max(1)),
        MAX_EXEC_OUTPUT_BYTES,
    )
    .await;
    session.close().await;

    let (exit_code, timed_out, truncated) = match &result {
        Ok(out) => (Some(out.exit_code), false, out.stdout_truncated || out.stderr_truncated),
        Err(err) => (None, err.exit_code == EXIT_OPERATION_TIMEOUT, false),
    };
    append_exec_audit_log(
        &data_dir,
        &ExecAuditRecord {
            target_name: &target.name,
            target_node_id: &target.node_id,
            argv: &argv,
            timeout_secs,
            exit_code,
            timed_out,
            truncated,
        },
    );
    result
}

/// 跨设备转发 `berth terminal ...`（供 CLI `berth terminal --device`）。
pub(crate) async fn run_remote_terminal_cli(
    device: &str,
    terminal_sub_args: Vec<String>,
    interactive: bool,
) -> Result<RemoteExecOutput, CliError> {
    let (data_dir, _membership, resp) = load_controller_context(None).await?;
    let target = resolve_peer_target(&resp.peers, device)?.clone();

    let mut argv = Vec::with_capacity(terminal_sub_args.len() + 2);
    argv.extend(["berth".to_owned(), "terminal".to_owned()]);
    argv.extend(terminal_sub_args);

    let mut session = MeshPeerSession::connect(&data_dir, &resp.relay_url, &target).await?;
    if interactive {
        let code = exec_interactive(&mut session, argv).await;
        session.close().await;
        return Ok(RemoteExecOutput {
            device_name: target.name,
            device_node_id: target.node_id,
            exit_code: code?,
            signal: None,
            stdout: String::new(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
            duration_ms: 0,
        });
    }

    let result = exec_command(
        &mut session,
        &target,
        argv,
        Duration::from_secs(DEFAULT_EXEC_TIMEOUT_SECS),
        MAX_EXEC_OUTPUT_BYTES,
    )
    .await;
    session.close().await;
    result
}

/// 同 [`run_remote_terminal_cli`] 的非交互形式，供常驻的 MCP：连续操作同一台设备时复用连接。
pub(crate) async fn run_remote_terminal_reusing(
    device: &str,
    terminal_sub_args: Vec<String>,
) -> Result<RemoteExecOutput, CliError> {
    let (mut session, target) = match reuse::take(device) {
        Some(kept) => kept,
        None => {
            let (data_dir, _membership, resp) = load_controller_context(None).await?;
            let target = resolve_peer_target(&resp.peers, device)?.clone();
            (MeshPeerSession::connect(&data_dir, &resp.relay_url, &target).await?, target)
        }
    };
    let argv = ["berth".to_owned(), "terminal".to_owned()].into_iter().chain(terminal_sub_args).collect();
    let timeout = Duration::from_secs(DEFAULT_EXEC_TIMEOUT_SECS);
    let result = exec_command(&mut session, &target, argv, timeout, MAX_EXEC_OUTPUT_BYTES).await;
    // 出错的连接不留。不在这里重试：发送类命令可能已经送达。
    if result.is_ok() && session.reusable() {
        reuse::keep(device, session, target);
    } else {
        session.close().await;
    }
    result
}

async fn send_exec_frame(
    client: &berth_node::client::Client,
    stream: u64,
    offset: &mut u64,
    frame: &ExecFrame,
    timeout: Duration,
) -> Result<(), CliError> {
    let encoded = frame
        .encode()
        .map_err(|e| CliError::user(format!("encode exec frame: {e}")))?;
    let len = encoded.len() as u64;
    client
        .request(
            &Request::Send {
                stream,
                lane: Lane::Interactive,
                offset: *offset,
            },
            &encoded,
            timeout,
        )
        .await
        .map_err(map_node_error)?;
    *offset += len;
    Ok(())
}

/// 「输入结束」一帧的长度：之后再写同一条流要从这里接着算。
fn eof_len() -> u64 {
    ExecFrame::StdinEof.encode().map_or(0, |frame| frame.len() as u64)
}

async fn exec_command(
    session: &mut MeshPeerSession,
    target: &PeerInfo,
    argv: Vec<String>,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<RemoteExecOutput, CliError> {
    let started = Instant::now();
    let stream_id = session.open_exec(argv, None).await?;

    // 非交互命令立即关闭远端 stdin，避免等待输入卡死。不等回应：等一次就多一个来回。
    let client = session.client.clone();
    tokio::spawn(async move {
        let _ = send_exec_frame(&client, stream_id, &mut 0, &ExecFrame::StdinEof, CONNECT_TIMEOUT).await;
    });

    let mut decoder = ExecFrameDecoder::new();
    let mut stdout_buf = BoundedOutputBuffer::new(max_output_bytes);
    let mut stderr_buf = BoundedOutputBuffer::new(max_output_bytes);
    let mut exit_status: Option<(i32, Option<i32>)> = None;

    let waited = tokio::time::timeout(timeout, async {
        while let Some((push, data)) = session.pushes.recv().await {
            match push {
                Push::Data { stream, .. } if stream == stream_id => {
                    decoder.push(&data);
                    while let Some(frame) = decoder
                        .next_frame()
                        .map_err(|e| CliError::user(format!("decode exec frame: {e}")))?
                    {
                        match frame {
                            ExecFrame::Stdout(b) => stdout_buf.push(&b),
                            ExecFrame::Stderr(b) => stderr_buf.push(&b),
                            ExecFrame::Exit(exit) => {
                                exit_status = Some((exit.exit_code, exit.signal));
                                return Ok::<(), CliError>(());
                            }
                            _ => {}
                        }
                    }
                }
                Push::Closed { stream, .. } if stream == stream_id => break,
                _ => {}
            }
        }
        Ok(())
    })
    .await;

    let shut_timeout = Duration::from_secs(2);
    if waited.is_err() {
        let mut send_offset = eof_len();
        let _ = send_exec_frame(
            &session.client,
            stream_id,
            &mut send_offset,
            &ExecFrame::Signal(SIGNAL_SIGTERM),
            shut_timeout,
        )
        .await;
        let _ = session
            .client
            .request(&Request::Shut { stream: stream_id }, &[], shut_timeout)
            .await;
        return Err(CliError {
            exit_code: EXIT_OPERATION_TIMEOUT,
            message: format!(
                "remote exec on `{}` timed out after {}s",
                target.name,
                timeout.as_secs()
            ),
            json_message: None,
        });
    }
    waited.expect("checked above")?;

    // 命令已经结束，关流只是清理，同样不等。
    tokio::spawn(session.client.request(&Request::Shut { stream: stream_id }, &[], shut_timeout));

    let (exit_code, signal) = exit_status.unwrap_or((-1, None));
    let (stdout_truncated, stderr_truncated) = (stdout_buf.is_truncated(), stderr_buf.is_truncated());
    Ok(RemoteExecOutput {
        device_name: target.name.clone(),
        device_node_id: target.node_id.clone(),
        exit_code,
        signal,
        stdout: stdout_buf.into_string_with_notice(),
        stderr: stderr_buf.into_string_with_notice(),
        stdout_truncated,
        stderr_truncated,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

async fn exec_interactive(session: &mut MeshPeerSession, argv: Vec<String>) -> Result<i32, CliError> {
    let stream_id = session.open_exec(argv, Some((24, 80))).await?;

    let (tx, mut rx) = tokio::sync::mpsc::channel::<ExecFrame>(64);
    let client_for_writer = session.client.clone();
    let writer_task = tokio::spawn(async move {
        let mut offset = 0u64;
        while let Some(frame) = rx.recv().await {
            if send_exec_frame(&client_for_writer, stream_id, &mut offset, &frame, CONNECT_TIMEOUT)
                .await
                .is_err()
            {
                break;
            }
        }
    });

    let stdin_tx = tx.clone();
    let stdin_task = tokio::spawn(async move {
        let mut stdin = tokio::io::stdin();
        let mut buf = vec![0u8; 8 * 1024];
        loop {
            match stdin.read(&mut buf).await {
                Ok(0) => {
                    let _ = stdin_tx.send(ExecFrame::StdinEof).await;
                    break;
                }
                Ok(n) if stdin_tx.send(ExecFrame::Stdin(buf[..n].to_vec())).await.is_ok() => {}
                _ => break,
            }
        }
    });

    let sig_tx = tx.clone();
    let sig_task = tokio::spawn(async move {
        while tokio::signal::ctrl_c().await.is_ok() {
            if sig_tx.send(ExecFrame::Signal(SIGNAL_SIGINT)).await.is_err() {
                break;
            }
        }
    });

    let (mut stdout, mut stderr) = (tokio::io::stdout(), tokio::io::stderr());
    let mut decoder = ExecFrameDecoder::new();
    let mut exit_code = 0i32;

    'recv: while let Some((push, data)) = session.pushes.recv().await {
        match push {
            Push::Data { stream, .. } if stream == stream_id => {
                decoder.push(&data);
                while let Some(frame) = decoder
                    .next_frame()
                    .map_err(|e| CliError::user(format!("decode exec frame: {e}")))?
                {
                    match frame {
                        ExecFrame::Stdout(b) => {
                            let _ = stdout.write_all(&b).await;
                            let _ = stdout.flush().await;
                        }
                        ExecFrame::Stderr(b) => {
                            let _ = stderr.write_all(&b).await;
                            let _ = stderr.flush().await;
                        }
                        ExecFrame::Exit(exit) => {
                            exit_code = exit.exit_code;
                            break 'recv;
                        }
                        _ => {}
                    }
                }
            }
            Push::Closed { stream, .. } if stream == stream_id => break,
            _ => {}
        }
    }

    stdin_task.abort();
    sig_task.abort();
    drop(tx);
    let _ = writer_task.await;
    Ok(exit_code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_output_buffer_truncates_and_attaches_notice() {
        let mut buf = BoundedOutputBuffer::new(16);
        buf.push(b"hello ");
        buf.push(b"world!");
        assert!(!buf.is_truncated());
        assert_eq!(buf.into_string_with_notice(), "hello world!");

        let mut big = BoundedOutputBuffer::new(10);
        big.push(b"0123456789abcdef");
        assert!(big.is_truncated());
        let text = big.into_string_with_notice();
        assert!(text.starts_with("0123456789"));
        assert!(text.contains("truncated at 10 of 16 bytes"));
    }

    #[test]
    fn append_exec_audit_log_writes_jsonl_record() {
        let dir = tempfile::tempdir().unwrap();
        let argv = vec!["uname".into(), "-a".into()];
        append_exec_audit_log(
            dir.path(),
            &ExecAuditRecord {
                target_name: "gpu-box",
                target_node_id: "node-gpu",
                argv: &argv,
                timeout_secs: 30,
                exit_code: Some(0),
                timed_out: false,
                truncated: false,
            },
        );
        let content = fs::read_to_string(dir.path().join("logs/mesh-exec-audit.jsonl")).unwrap();
        let line: serde_json::Value = serde_json::from_str(content.trim()).unwrap();
        assert_eq!(line["target_name"], "gpu-box");
        assert_eq!(line["target_node_id"], "node-gpu");
        assert_eq!(line["exit_code"], 0);
        assert_eq!(line["timed_out"], false);
    }
}
