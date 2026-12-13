//! `berth remote-exec` 薄入口子命令：将本地 `stdin`/`stdout`/`stderr` 与信号实时桥接到
//! 节点 A 本机回环执行代理（`BERTH_REMOTE_ENV_ADDR`），并以远端真实退出码退出进程。

use std::env;

use berth_node::exec_frame::{self, ExecFrame, SIGNAL_SIGINT};
#[cfg(unix)]
use berth_node::exec_frame::SIGNAL_SIGTERM;
use berth_remote_env::exec::local_ipc::{
    connect_local_exec, LocalExecHandshake, ENV_REMOTE_ENV_ADDR, ENV_REMOTE_ENV_LEASE,
    ENV_REMOTE_ENV_TOKEN,
};
use berth_remote_env::path_map::filter_env;
use clap::Args;
use tokio::io::{self, AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::CliError;

/// 标准输入单次转发块大小（16 KiB）。
const STDIN_CHUNK_SIZE: usize = 16 * 1024;

/// `berth remote-exec` 命令行参数。
#[derive(Debug, Args)]
pub(crate) struct RemoteExecArgs {
    /// 指定远端工具或 shell 名（由 PATH shim 传入，如 `bash`、`rg`、`git`、`fd`）。
    #[arg(long = "as")]
    pub tool: Option<String>,

    /// 透传给远端工具的原始参数。
    #[arg(last = true, allow_hyphen_values = true)]
    pub args: Vec<String>,
}

/// 同步入口：构建轻量化 Tokio 运行时并执行远程命令转发。
pub(crate) fn run(args: RemoteExecArgs) -> Result<(), CliError> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|err| CliError::user(format!("failed to start async runtime: {err}")))?;
    let result = runtime.block_on(run_async(args));
    // tokio stdin 在阻塞线程里读，abort 取消不掉；交互终端下没有输入时 drop 运行时会一直等它，
    // 远端已退出也不返回（SIGTERM 又被转发接管，杀不掉）。不等后台任务直接收尾。
    runtime.shutdown_background();
    result
}

async fn run_async(args: RemoteExecArgs) -> Result<(), CliError> {
    let addr = read_required_env(ENV_REMOTE_ENV_ADDR)?;
    let token = read_required_env(ENV_REMOTE_ENV_TOKEN)?;
    let lease_id = read_required_env(ENV_REMOTE_ENV_LEASE)?;

    let mut argv = Vec::with_capacity(args.args.len() + 1);
    if let Some(tool) = args.tool {
        if tool.is_empty() {
            return Err(CliError::user("--as tool name must not be empty"));
        }
        argv.push(tool);
        argv.extend(args.args);
    } else if !args.args.is_empty() {
        argv.extend(args.args);
    } else {
        return Err(CliError::user(
            "usage: berth remote-exec [--as <tool>] [-- <args>...]",
        ));
    }

    let cwd = env::current_dir()
        .map_err(|err| CliError::user(format!("failed to read current directory: {err}")))?
        .to_string_lossy()
        .into_owned();
    let env_vars = filter_env(env::vars());

    let handshake = LocalExecHandshake {
        token,
        lease_id,
        cwd,
        argv,
        env: env_vars,
        pty_size: None,
    };

    let stream = connect_local_exec(&addr, &handshake)
        .await
        .map_err(|err| CliError::user(format!("remote-exec connect failed: {err}")))?;

    let (mut net_read, mut net_write) = stream.into_split();
    let (tx, mut rx) = mpsc::channel::<ExecFrame>(64);

    // 串行写帧任务：把 stdin 与信号帧按帧边界有序写入本机回环代理。
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if exec_frame::write_frame(&mut net_write, &frame)
                .await
                .is_err()
            {
                break;
            }
        }
    });

    // 本机 stdin 转发任务。
    let stdin_tx = tx.clone();
    let stdin_task = tokio::spawn(async move {
        let mut stdin = io::stdin();
        let mut buf = vec![0u8; STDIN_CHUNK_SIZE];
        loop {
            match stdin.read(&mut buf).await {
                Ok(0) => {
                    let _ = stdin_tx.send(ExecFrame::StdinEof).await;
                    break;
                }
                Ok(n) => {
                    if stdin_tx
                        .send(ExecFrame::Stdin(buf[..n].to_vec()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // 信号监听任务：捕获本地 Ctrl+C / SIGTERM 并转发至节点 B 进程组。
    let signal_tx = tx.clone();
    let signal_task = tokio::spawn(async move {
        forward_signals(signal_tx).await;
    });

    // 读取远端 stdout / stderr / exit 帧并实时输出到本机标准流。
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    let mut exit_status: Option<(i32, Option<i32>)> = None;

    while let Some(frame) = exec_frame::read_frame(&mut net_read)
        .await
        .map_err(|err| CliError::user(format!("remote-exec stream error: {err}")))?
    {
        match frame {
            ExecFrame::Stdout(bytes) => {
                if !bytes.is_empty() {
                    let _ = stdout.write_all(&bytes).await;
                    let _ = stdout.flush().await;
                }
            }
            ExecFrame::Stderr(bytes) => {
                if !bytes.is_empty() {
                    let _ = stderr.write_all(&bytes).await;
                    let _ = stderr.flush().await;
                }
            }
            ExecFrame::Exit(exit) => {
                exit_status = Some((exit.exit_code, exit.signal));
                break;
            }
            _ => {}
        }
    }

    let _ = stdout.flush().await;
    let _ = stderr.flush().await;
    stdin_task.abort();
    signal_task.abort();
    drop(tx);
    let _ = writer_task.await;

    match exit_status {
        Some((0, None)) => Ok(()),
        Some((code, sig)) => Err(CliError::silent(normalize_exit_code(code, sig))),
        None => Err(CliError::user(
            "remote-exec connection closed before process exit",
        )),
    }
}

fn read_required_env(name: &str) -> Result<String, CliError> {
    env::var(name)
        .ok()
        .filter(|val| !val.trim().is_empty())
        .ok_or_else(|| CliError::user(format!("missing required environment variable: {name}")))
}

/// 将远端退出码或信号编号规范化为本机进程 `u8` 退出码（非零失败绝不折算成 0）。
fn normalize_exit_code(code: i32, signal: Option<i32>) -> u8 {
    if code != 0 {
        let byte = (code & 0xff) as u8;
        return if byte == 0 { 1 } else { byte };
    }
    if let Some(sig) = signal {
        let byte = (128i32.saturating_add(sig) & 0xff) as u8;
        return if byte == 0 { 1 } else { byte };
    }
    0
}

#[cfg(unix)]
async fn forward_signals(tx: mpsc::Sender<ExecFrame>) {
    use tokio::signal::unix::{signal, SignalKind};
    let mut sigint = match signal(SignalKind::interrupt()) {
        Ok(s) => s,
        Err(_) => return,
    };
    let mut sigterm = match signal(SignalKind::terminate()) {
        Ok(s) => s,
        Err(_) => return,
    };
    loop {
        tokio::select! {
            _ = sigint.recv() => {
                if tx.send(ExecFrame::Signal(SIGNAL_SIGINT)).await.is_err() {
                    break;
                }
            }
            _ = sigterm.recv() => {
                if tx.send(ExecFrame::Signal(SIGNAL_SIGTERM)).await.is_err() {
                    break;
                }
            }
        }
    }
}

#[cfg(not(unix))]
async fn forward_signals(tx: mpsc::Sender<ExecFrame>) {
    while tokio::signal::ctrl_c().await.is_ok() {
        if tx.send(ExecFrame::Signal(SIGNAL_SIGINT)).await.is_err() {
            break;
        }
    }
}
