//! 节点 B 侧远端流式命令执行（`ExecOpen`）服务端实现。
//!
//! 通过 `tokio::io::duplex` 挂接到 `berth-node` 现有隧道，驱动 [`ExecFrame`] 双向流式转发：
//! - 实时透传 `Stdin` / `StdinEof` / `Signal` / `Stdout` / `Stderr` / `Exit`；
//! - 执行前后对 `watch_root` 采集轻量快照，对比得出 `changed_paths`（超过 1000 条截断）；
//! - 每次执行结束后追加结构化审计记录到 `<data_dir>/logs/remote-exec-audit.jsonl`。

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::api::{ApiError, RemoteExecExit, RemoteExecSpec};
use crate::exec_frame::{self, ExecFrame, SIGNAL_SIGTERM};
#[cfg(unix)]
use crate::exec_frame::{SIGNAL_SIGINT, SIGNAL_SIGKILL};
use super::files::Scope;
use super::Duplex;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc;

use super::vfs::{mtime_ns, walk, DEFAULT_IGNORES};

/// 变更路径列表上限：超过该数量时置 `truncated_changes = true` 并清空列表，交由节点 A 全量失效缓存。
const MAX_CHANGED_PATHS: usize = 1000;
/// 双向内存管道缓冲大小。
const DUPLEX_BUF_SIZE: usize = 64 * 1024;
/// 子进程输出单次读取块大小。
const OUTPUT_CHUNK_SIZE: usize = 16 * 1024;

/// 在 `scope` 下校验并启动远端命令执行流；审计日志写在 `data_dir/logs` 下。
pub async fn open_exec(
    scope: &Scope,
    data_dir: PathBuf,
    spec: RemoteExecSpec,
) -> Result<Box<dyn Duplex>, ApiError> {
    if spec.argv.is_empty() {
        return Err(ApiError::new("invalid", "argv must not be empty"));
    }
    let watch_enabled = !spec.watch_root.trim().is_empty();
    let (cwd, watch_root) = if watch_enabled {
        let cwd = scope.resolve(&spec.cwd, false)?;
        if !cwd.is_dir() {
            return Err(ApiError::new(
                "invalid",
                format!("cwd is not a directory: {}", cwd.display()),
            ));
        }
        let watch_root = scope.resolve(&spec.watch_root, false)?;
        if !watch_root.is_dir() {
            return Err(ApiError::new(
                "invalid",
                format!("watch_root is not a directory: {}", watch_root.display()),
            ));
        }
        (cwd, Some(watch_root))
    } else {
        // 运维 / 跨设备 CLI 执行模式（`watch_root` 为空）：已通过 controller 权限校验，
        // 允许在不依赖已注册项目目录的节点上执行诊断命令或 `berth terminal`，跳过目录快照。
        let cwd = if spec.cwd.trim().is_empty() {
            dirs::home_dir()
                .or_else(|| std::env::current_dir().ok())
                .unwrap_or_else(|| PathBuf::from("/"))
        } else {
            PathBuf::from(&spec.cwd)
        };
        if !cwd.is_dir() {
            return Err(ApiError::new(
                "invalid",
                format!("cwd is not a directory: {}", cwd.display()),
            ));
        }
        (cwd, None)
    };

    // 仅在启用目录追踪时采集 watch_root 轻量快照（路径 -> (size, mtime_ns)）。
    let before_snap = match watch_root.clone() {
        Some(root) => tokio::task::spawn_blocking(move || snapshot_watch_root(&root))
            .await
            .unwrap_or_default(),
        None => HashMap::new(),
    };

    let program = resolve_exec_program(&spec.argv[0]);
    let mut cmd = Command::new(&program);
    cmd.args(&spec.argv[1..])
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in &spec.env {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    {
        // 独立进程组，便于收到 Signal 帧时通过 killpg 终止整棵子进程树。
        cmd.process_group(0);
    }

    let child = cmd.spawn().map_err(|err| {
        let kind = match err.kind() {
            std::io::ErrorKind::NotFound => "not_found",
            std::io::ErrorKind::PermissionDenied => "forbidden",
            _ => "internal",
        };
        ApiError::new(kind, format!("spawn {}: {err}", spec.argv[0]))
    })?;

    let (tunnel_side, exec_side) = tokio::io::duplex(DUPLEX_BUF_SIZE);
    let started_at = Instant::now();
    tokio::spawn(run_exec_session(
        exec_side,
        child,
        cwd,
        watch_root,
        before_snap,
        spec.argv,
        data_dir,
        started_at,
    ));

    Ok(Box::new(tunnel_side) as Box<dyn Duplex>)
}

#[allow(clippy::too_many_arguments)]
async fn run_exec_session(
    exec_side: tokio::io::DuplexStream,
    mut child: tokio::process::Child,
    cwd: PathBuf,
    watch_root: Option<PathBuf>,
    before_snap: HashMap<String, (u64, i64)>,
    argv: Vec<String>,
    data_dir: PathBuf,
    started_at: Instant,
) {
    let (mut frame_reader, mut frame_writer) = tokio::io::split(exec_side);
    let mut child_stdin = child.stdin.take();
    let child_stdout = child.stdout.take();
    let child_stderr = child.stderr.take();
    let child_pid = child.id();

    let (out_tx, mut out_rx) = mpsc::channel::<ExecFrame>(64);
    let (kill_tx, mut kill_rx) = mpsc::channel::<()>(4);

    // 统一串行写帧任务，保证 Stdout/Stderr/Exit 按帧边界有序写出。
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if exec_frame::write_frame(&mut frame_writer, &frame)
                .await
                .is_err()
            {
                break;
            }
        }
        let _ = frame_writer.shutdown().await;
    });

    let stdout_task = tokio::spawn(pump(child_stdout, out_tx.clone(), ExecFrame::Stdout));
    let stderr_task = tokio::spawn(pump(child_stderr, out_tx.clone(), ExecFrame::Stderr));

    // 读取客户端上行 ExecFrame（Stdin / StdinEof / Signal / Resize）。
    let reader_task = tokio::spawn(async move {
        loop {
            match exec_frame::read_frame(&mut frame_reader).await {
                Ok(Some(ExecFrame::Stdin(bytes))) => {
                    if let Some(stdin) = child_stdin.as_mut() {
                        if stdin.write_all(&bytes).await.is_err() {
                            child_stdin = None;
                        } else {
                            let _ = stdin.flush().await;
                        }
                    }
                }
                Ok(Some(ExecFrame::StdinEof)) => {
                    child_stdin = None;
                }
                Ok(Some(ExecFrame::Signal(sig))) => {
                    send_signal_to_child(child_pid, sig, &kill_tx);
                }
                Ok(Some(ExecFrame::Resize { .. })) => {
                    // 管道模式下无 PTY，忽略窗口尺寸调整。
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => {
                    // 客户端关闭隧道或异常断开：关闭 stdin 并终止仍在运行的子进程。
                    drop(child_stdin.take());
                    send_signal_to_child(child_pid, SIGNAL_SIGTERM, &kill_tx);
                    break;
                }
            }
        }
    });

    // 等待子进程结束，同时响应来自非 Unix 或回退路径的强制终止信号。
    let status = loop {
        tokio::select! {
            res = child.wait() => break res,
            Some(()) = kill_rx.recv() => {
                let _ = child.start_kill();
            }
        }
    };

    // 等输出读取任务排空缓冲区后再发送 Exit 帧。
    let _ = stdout_task.await;
    let _ = stderr_task.await;
    reader_task.abort();

    let (exit_code, signal) = match status {
        Ok(exit_status) => {
            #[cfg(unix)]
            let sig = {
                use std::os::unix::process::ExitStatusExt;
                exit_status.signal()
            };
            #[cfg(not(unix))]
            let sig: Option<i32> = None;

            let code = exit_status
                .code()
                .unwrap_or_else(|| sig.map_or(-1, |s| 128 + s));
            (code, sig)
        }
        Err(_) => (-1, None),
    };

    // 仅在启用目录追踪时扫描 watch_root 并对比差异。
    let (changed_paths, truncated_changes) = match watch_root {
        Some(root) => {
            let after_snap = tokio::task::spawn_blocking(move || snapshot_watch_root(&root))
                .await
                .unwrap_or_default();
            diff_snapshots(&before_snap, &after_snap)
        }
        None => (Vec::new(), false),
    };

    // 追加审计日志。
    let duration_ms = started_at.elapsed().as_millis() as u64;
    let audit_data_dir = data_dir;
    let audit_cwd = cwd.to_string_lossy().into_owned();
    let _ = tokio::task::spawn_blocking(move || {
        append_audit_log(&audit_data_dir, &audit_cwd, &argv, exit_code, duration_ms);
    })
    .await;

    let _ = out_tx
        .send(ExecFrame::Exit(RemoteExecExit {
            exit_code,
            signal,
            changed_paths,
            truncated_changes,
        }))
        .await;
    drop(out_tx);
    let _ = writer_task.await;
}

/// 当远端命令为 `berth` 时优先解析本机已安装的 `berth` 可执行路径，
/// 避免 systemd / 无头服务最小化 `PATH` 下找不到 `~/.local/bin/berth`。
fn resolve_exec_program(raw: &str) -> String {
    if raw != "berth" {
        return raw.to_owned();
    }
    if let Ok(exe) = std::env::current_exe() {
        let is_berth_cli = exe
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == "berth" || n == "berth.exe");
        if is_berth_cli && exe.is_file() {
            return exe.to_string_lossy().into_owned();
        }
    }
    if let Some(home) = dirs::home_dir() {
        for candidate in crate::client::BERTH_CANDIDATES {
            let expanded = if let Some(rest) = candidate.strip_prefix("$HOME/") {
                home.join(rest)
            } else {
                PathBuf::from(candidate)
            };
            if expanded.is_file() {
                return expanded.to_string_lossy().into_owned();
            }
        }
    }
    raw.to_owned()
}

/// 把子进程的一路输出逐块转成帧，读完或对端不收时结束。
async fn pump(
    output: Option<impl tokio::io::AsyncRead + Unpin>,
    tx: mpsc::Sender<ExecFrame>,
    frame: fn(Vec<u8>) -> ExecFrame,
) {
    let Some(mut output) = output else {
        return;
    };
    let mut buf = vec![0u8; OUTPUT_CHUNK_SIZE];
    while let Ok(n @ 1..) = output.read(&mut buf).await {
        if tx.send(frame(buf[..n].to_vec())).await.is_err() {
            break;
        }
    }
}

/// 向子进程组（Unix）或子进程（Windows）发送信号。
fn send_signal_to_child(child_pid: Option<u32>, sig: u8, kill_tx: &mpsc::Sender<()>) {
    #[cfg(unix)]
    {
        if let Some(pid) = child_pid {
            let rustix_sig = match sig {
                SIGNAL_SIGINT => rustix::process::Signal::INT,
                SIGNAL_SIGTERM => rustix::process::Signal::TERM,
                SIGNAL_SIGKILL => rustix::process::Signal::KILL,
                _ => rustix::process::Signal::TERM,
            };
            if let Some(pgid) = rustix::process::Pid::from_raw(pid as i32) {
                if rustix::process::kill_process_group(pgid, rustix_sig).is_ok() {
                    return;
                }
            }
        }
        let _ = kill_tx.try_send(());
    }
    #[cfg(not(unix))]
    {
        let _ = (child_pid, sig);
        let _ = kill_tx.try_send(());
    }
}

/// 对 `watch_root` 采集轻量元数据快照（相对路径 -> `(size, mtime_ns)`），跳过重型忽略目录。
fn snapshot_watch_root(root: &Path) -> HashMap<String, (u64, i64)> {
    let ignores: HashSet<&str> = DEFAULT_IGNORES.iter().copied().collect();
    let mut map = HashMap::new();
    walk(root, &ignores, |rel, _, meta| {
        map.insert(rel.to_owned(), (meta.len(), mtime_ns(meta)));
        true
    });
    map
}

/// 对比执行前后快照，返回 `(changed_paths, truncated_changes)`。
fn diff_snapshots(
    before: &HashMap<String, (u64, i64)>,
    after: &HashMap<String, (u64, i64)>,
) -> (Vec<String>, bool) {
    let mut changed = Vec::new();
    for (path, after_meta) in after {
        if before.get(path) != Some(after_meta) {
            changed.push(path.clone());
            if changed.len() > MAX_CHANGED_PATHS {
                return (Vec::new(), true);
            }
        }
    }
    for path in before.keys() {
        if !after.contains_key(path) {
            changed.push(path.clone());
            if changed.len() > MAX_CHANGED_PATHS {
                return (Vec::new(), true);
            }
        }
    }
    changed.sort();
    (changed, false)
}

/// 追加一条结构化执行审计记录到 `<data_dir>/logs/remote-exec-audit.jsonl`。
fn append_audit_log(
    data_dir: &Path,
    cwd: &str,
    argv: &[String],
    exit_code: i32,
    duration_ms: u64,
) {
    let logs_dir = data_dir.join("logs");
    if fs::create_dir_all(&logs_dir).is_err() {
        return;
    }
    let log_path = logs_dir.join("remote-exec-audit.jsonl");
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let record = json!({
        "timestamp": timestamp,
        "cwd": cwd,
        "argv": argv,
        "exit_code": exit_code,
        "duration_ms": duration_ms,
    });
    if let Ok(line) = serde_json::to_string(&record) {
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) {
            let _ = writeln!(file, "{line}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exec_runs_command_tracks_changes_and_writes_audit_log() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("proj");
        let data = dir.path().join("data");
        fs::create_dir(&proj).unwrap();
        fs::create_dir(&data).unwrap();
        let scope = Scope::new([proj.clone()]);
        let proj_str = fs::canonicalize(&proj).unwrap().to_string_lossy().to_string();

        let spec = RemoteExecSpec {
            cwd: proj_str.clone(),
            argv: vec![
                "sh".into(),
                "-c".into(),
                "read line; echo \"got:$line\"; echo \"err-msg\" >&2; echo created > new_file.txt".into(),
            ],
            env: vec![],
            pty_size: None,
            watch_root: proj_str.clone(),
        };

        let mut duplex = open_exec(&scope, data.clone(), spec)
            .await
            .unwrap();
        exec_frame::write_frame(&mut duplex, &ExecFrame::Stdin(b"hello-world\n".to_vec()))
            .await
            .unwrap();
        exec_frame::write_frame(&mut duplex, &ExecFrame::StdinEof)
            .await
            .unwrap();

        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit_info = None;
        while let Some(frame) = exec_frame::read_frame(&mut duplex).await.unwrap() {
            match frame {
                ExecFrame::Stdout(b) => stdout.extend_from_slice(&b),
                ExecFrame::Stderr(b) => stderr.extend_from_slice(&b),
                ExecFrame::Exit(exit) => exit_info = Some(exit),
                _ => {}
            }
        }

        assert_eq!(String::from_utf8_lossy(&stdout), "got:hello-world\n");
        assert_eq!(String::from_utf8_lossy(&stderr), "err-msg\n");
        let exit = exit_info.expect("expected Exit frame");
        assert_eq!(exit.exit_code, 0);
        assert!(!exit.truncated_changes);
        assert!(exit.changed_paths.contains(&"new_file.txt".to_string()));

        // 验证审计日志已追加写入
        let audit_path = data.join("logs/remote-exec-audit.jsonl");
        let content = fs::read_to_string(audit_path).unwrap();
        let line = content.lines().next().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(parsed["exit_code"], 0);
        assert_eq!(parsed["cwd"], proj_str);
        assert!(parsed["duration_ms"].is_number());
    }

    #[tokio::test]
    async fn exec_rejects_paths_outside_scope_and_forwards_signal() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("proj");
        let outside = dir.path().join("outside");
        let data = dir.path().join("data");
        fs::create_dir(&proj).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::create_dir(&data).unwrap();
        let scope = Scope::new([proj.clone()]);
        let proj_str = fs::canonicalize(&proj).unwrap().to_string_lossy().to_string();
        let outside_str = fs::canonicalize(&outside)
            .unwrap()
            .to_string_lossy()
            .to_string();

        // 越界 cwd 被拒绝
        let err = open_exec(
            &scope,
            data.clone(),
            RemoteExecSpec {
                cwd: outside_str,
                argv: vec!["true".into()],
                env: vec![],
                pty_size: None,
                watch_root: proj_str.clone(),
            },
        )
        .await
        .err()
        .expect("should reject outside cwd");
        assert_eq!(err.kind, "forbidden");

        // 发送 Signal 帧中止长时间运行的子进程
        let mut duplex = open_exec(
            &scope,
            data,
            RemoteExecSpec {
                cwd: proj_str.clone(),
                argv: vec!["sleep".into(), "30".into()],
                env: vec![],
                pty_size: None,
                watch_root: proj_str,
            },
        )
        .await
        .unwrap();
        exec_frame::write_frame(&mut duplex, &ExecFrame::Signal(SIGNAL_SIGTERM))
            .await
            .unwrap();

        let mut exit_info = None;
        let finished = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while let Some(frame) = exec_frame::read_frame(&mut duplex).await.unwrap() {
                if let ExecFrame::Exit(exit) = frame {
                    exit_info = Some(exit);
                    break;
                }
            }
        })
        .await;
        assert!(finished.is_ok(), "timed out waiting for signaled child");
        let exit = exit_info.expect("expected Exit frame");
        assert_ne!(exit.exit_code, 0);
    }

    #[test]
    fn diff_snapshots_truncates_over_limit() {
        let before = HashMap::new();
        let mut after = HashMap::new();
        for i in 0..=MAX_CHANGED_PATHS {
            after.insert(format!("f_{i}.txt"), (1, 1));
        }
        let (paths, truncated) = diff_snapshots(&before, &after);
        assert!(truncated);
        assert!(paths.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn open_exec_allows_empty_watch_root_for_controller_ops_and_audits() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        // 即使节点尚未注册任何项目，controller 运维命令仍可执行并留存审计日志
        let empty_scope = Scope::new(Vec::<PathBuf>::new());
        let mut duplex = open_exec(
            &empty_scope,
            data.clone(),
            RemoteExecSpec {
                cwd: String::new(),
                argv: vec!["sh".into(), "-c".into(), "printf 'ops-ok'".into()],
                env: vec![],
                pty_size: None,
                watch_root: String::new(),
            },
        )
        .await
        .unwrap();

        let mut stdout = Vec::new();
        let mut exit_info = None;
        while let Some(frame) = exec_frame::read_frame(&mut duplex).await.unwrap() {
            match frame {
                ExecFrame::Stdout(bytes) => stdout.extend_from_slice(&bytes),
                ExecFrame::Exit(exit) => {
                    exit_info = Some(exit);
                    break;
                }
                _ => {}
            }
        }
        assert_eq!(String::from_utf8(stdout).unwrap(), "ops-ok");
        let exit = exit_info.expect("expected exit frame");
        assert_eq!(exit.exit_code, 0);
        assert!(exit.changed_paths.is_empty());
        assert!(!exit.truncated_changes);

        let audit = fs::read_to_string(data.join("logs/remote-exec-audit.jsonl")).unwrap();
        assert!(audit.contains("ops-ok"));
    }
}
