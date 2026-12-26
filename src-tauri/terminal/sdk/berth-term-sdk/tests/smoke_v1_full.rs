#![cfg(unix)]

mod common;

use std::error::Error;
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use berth_term_sdk::{
    bootstrap::discovery::SDK_DAEMON_BINARY_ENV, EnsureSession, EnsureSessionPolicy,
    PaneOutputChunk, PaneOutputStart, PaneOutputStream, ProcessSpec, SessionName, Terminal,
    TerminalClientBuilder, TerminalError,
};
use tokio::time::{sleep, timeout, Instant};

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

const ROOT_PREFIX: &str = "berth-term-sdk-v1-full-";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
const OUTPUT_BUDGET: usize = 64 * 1024;

static LIVE_DAEMON_LOCK: common::unix_smoke::LiveDaemonLock =
    common::unix_smoke::LiveDaemonLock::new();
static UNIQUE_ID: AtomicUsize = AtomicUsize::new(0);

#[tokio::test]
async fn rust_app_autostarts_and_drives_a_session() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let harness = Harness::start("rust-app").await?;
    let terminal = harness.terminal();
    let session = terminal
        .ensure_session(
            EnsureSession::named(session_name("sdkfullrustapp"))
                .create_only()
                .detached(true),
        )
        .await?;
    assert!(session.exists().await?);

    let pane = session.pane(0, 0);
    let marker = "RMUX_FULL_RUST_APP_OK";
    let mut output = pane.output_stream_starting_at(PaneOutputStart::Now).await?;
    pane.send_text(format!("printf '{marker}\\n'\n")).await?;
    wait_for_output_marker(&mut output, marker.as_bytes()).await?;
    drop(output);
    common::wait_for_text(&pane, marker).await?;
    assert!(
        pane.snapshot().await?.visible_text().contains(marker),
        "driven pane did not expose marker in the rendered snapshot"
    );

    harness.finish().await
}

#[tokio::test]
async fn ci_runner_streams_immediate_burst_output_without_keepalive() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let harness = Harness::start("ci-burst").await?;
    let terminal = harness.terminal();
    let session = terminal
        .ensure_session(
            EnsureSession::named(session_name("sdkfullburst"))
                .create_only()
                .detached(true),
        )
        .await?;
    let pane = session.pane(0, 0);
    let mut stream = pane.output_stream_starting_at(PaneOutputStart::Now).await?;

    pane.send_text(
        "printf 'RMUX_BURST_START\\n'; \
         i=1; while [ \"$i\" -le 1000 ]; do printf 'line-%04d\\n' \"$i\"; i=$((i + 1)); done; \
         printf 'RMUX_BURST_END\\n'; \
         exit 7\n",
    )
    .await?;
    let output_bytes = collect_stream_until_eof(&mut stream, OUTPUT_BUDGET).await?;
    let output = String::from_utf8_lossy(&output_bytes);

    assert!(
        output.contains("RMUX_BURST_START"),
        "missing burst start: {output:?}"
    );
    assert!(
        output.contains("line-1000"),
        "missing burst tail: {output:?}"
    );
    assert!(
        output.contains("RMUX_BURST_END"),
        "missing burst end: {output:?}"
    );
    wait_for_pane_absent(&pane).await?;

    harness.finish().await
}

#[tokio::test]
async fn interactive_repl_waits_for_prompt_and_interrupts() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let python =
        python3().ok_or("python3 is required for the interactive REPL acceptance smoke")?;

    let harness = Harness::start("python-repl").await?;
    let terminal = harness.terminal();
    let _keeper = keepalive_session(terminal, "sdkfullpykeep").await?;
    let script = "\
import signal
import sys
import time

def stop(*_):
    print('interrupted', flush=True)
    sys.exit(130)

signal.signal(signal.SIGINT, stop)
print('ready', flush=True)
while True:
    time.sleep(1)
";
    let session = terminal
        .ensure_session(
            EnsureSession::named(session_name("sdkfullpy"))
                .create_only()
                .detached(true)
                .process(ProcessSpec {
                    command: Some(vec![python, "-c".to_owned(), script.to_owned()]),
                    process_command: None,
                    environment: None,
                }),
        )
        .await?;
    let pane = session.pane(0, 0);
    common::wait_for_text(&pane, "ready").await?;
    let mut output = pane.output_stream_starting_at(PaneOutputStart::Now).await?;
    pane.send_key("C-c").await?;
    wait_for_output_marker(&mut output, b"interrupted").await?;
    drop(output);

    wait_for_pane_absent(&pane).await?;

    harness.finish().await
}

#[tokio::test]
async fn dashboard_snapshot_updates_are_revision_gated() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let harness = Harness::start("dashboard").await?;
    let terminal = harness.terminal();
    let marker = "RMUX_FULL_DASHBOARD_REDRAW";
    let session = terminal
        .ensure_session(
            EnsureSession::named(session_name("sdkfulldash"))
                .create_only()
                .detached(true)
                .process(ProcessSpec {
                    command: Some(vec![
                        "sh".to_owned(),
                        "-c".to_owned(),
                        format!("sleep 1; printf '{marker}\\n'; sleep 2"),
                    ]),
                    process_command: None,
                    environment: None,
                }),
        )
        .await?;
    let pane = session.pane(0, 0);
    let baseline = pane.snapshot().await?;

    let changed = wait_for_snapshot_text_after_revision(&pane, baseline.revision, marker).await?;
    assert!(changed.revision > baseline.revision);
    assert_ne!(changed.visible_text(), baseline.visible_text());

    let changed = wait_for_stable_snapshot(&pane, changed.revision).await?;
    let idle = pane.snapshot().await?;
    assert_eq!(
        idle.revision, changed.revision,
        "snapshot revision advanced without a visible pane transition"
    );
    assert_eq!(idle.visible_text(), changed.visible_text());

    harness.finish().await
}

#[tokio::test]
async fn failure_cleanup_uses_existing_typed_diagnostics() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let mut harness = Harness::start("failure-cleanup").await?;
    let terminal = harness.terminal();
    let _keeper = keepalive_session(terminal, "sdkfullfailurekeep").await?;
    let session_name = session_name("sdkfullfailure");
    let session = terminal
        .ensure_session(
            EnsureSession::named(session_name.clone())
                .create_only()
                .detached(true),
        )
        .await?;
    let pane = session.pane(0, 0);
    assert!(session.kill().await?);

    let stale_error = pane
        .send_text("after kill")
        .await
        .expect_err("stale pane send_text must fail");
    assert!(
        matches!(
            stale_error,
            TerminalError::Protocol { .. } | TerminalError::Transport { .. }
        ),
        "expected existing protocol/transport diagnostic for stale pane, got {stale_error:?}"
    );

    let socket_path = harness.socket_path().to_path_buf();
    let terminal = harness.take_terminal()?;
    terminal.shutdown().await?;
    let transport_error = pane
        .info()
        .await
        .expect_err("pane info after daemon shutdown must fail");
    assert!(
        matches!(transport_error, TerminalError::Transport { .. }),
        "expected transport diagnostic after daemon shutdown, got {transport_error:?}"
    );
    wait_for_path_absent(&socket_path).await?;
    harness.disarm_after_shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn warm_reconnect_keeps_existing_runtime() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let harness = Harness::start("warm-reconnect").await?;
    let terminal = harness.terminal();
    let session_name = session_name("sdkfullwarm");
    terminal
        .ensure_session(
            EnsureSession::named(session_name.clone())
                .policy(EnsureSessionPolicy::CreateOrReuse)
                .detached(true),
        )
        .await?;
    let original_pid = wait_for_daemon_pid(harness.socket_path()).await?;

    let warm = TerminalClientBuilder::new()
        .unix_socket(harness.socket_path())
        .default_timeout(DEFAULT_TIMEOUT)
        .connect_or_start()
        .await?;
    assert_eq!(
        wait_for_daemon_pid(harness.socket_path()).await?,
        original_pid
    );
    assert!(warm.list_sessions().await?.contains(&session_name));
    assert!(warm.session(session_name).await?.exists().await?);
    drop(warm);

    harness.finish().await
}

#[tokio::test]
async fn sdk_autostarted_daemon_detaches_and_survives_terminal_signals() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let harness = Harness::start("daemon-signals").await?;
    let terminal = harness.terminal();
    let session_name = session_name("sdkfullsignals");
    terminal
        .ensure_session(
            EnsureSession::named(session_name.clone())
                .create_only()
                .detached(true),
        )
        .await?;

    let daemon_pid = wait_for_daemon_pid(harness.socket_path()).await?;
    let daemon_pgid = process_group_id(daemon_pid)?;
    let current_pgid = process_group_id(std::process::id())?;
    assert_ne!(
        daemon_pgid, current_pgid,
        "SDK auto-started daemon must not share the caller process group"
    );

    for signal in ["HUP", "QUIT", "USR1", "USR2"] {
        send_signal(daemon_pid, signal)?;
        sleep(Duration::from_millis(100)).await;
        assert_eq!(
            wait_for_daemon_pid(harness.socket_path()).await?,
            daemon_pid,
            "daemon exited after SIG{signal}"
        );
        assert!(
            terminal.list_sessions().await?.contains(&session_name),
            "daemon stopped serving sessions after SIG{signal}"
        );
    }

    harness.finish().await
}

#[tokio::test]
async fn sdk_daemon_recreates_removed_socket_on_sigusr1() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let harness = Harness::start("daemon-sigusr1-socket").await?;
    let terminal = harness.terminal();
    let session_name = session_name("sdkfullsigusr1socket");
    terminal
        .ensure_session(
            EnsureSession::named(session_name.clone())
                .create_only()
                .detached(true),
        )
        .await?;

    let daemon_pid = wait_for_daemon_pid(harness.socket_path()).await?;
    fs::remove_file(harness.socket_path())?;
    wait_for_path_absent(harness.socket_path()).await?;
    assert!(
        TerminalClientBuilder::new()
            .unix_socket(harness.socket_path())
            .default_timeout(Duration::from_millis(200))
            .connect()
            .await
            .is_err(),
        "a fresh SDK client unexpectedly connected after the daemon socket was removed"
    );

    send_signal(daemon_pid, "USR1")?;
    wait_for_socket_present(harness.socket_path()).await?;

    let reconnected = TerminalClientBuilder::new()
        .unix_socket(harness.socket_path())
        .default_timeout(DEFAULT_TIMEOUT)
        .connect()
        .await?;
    assert_eq!(
        wait_for_daemon_pid(harness.socket_path()).await?,
        daemon_pid,
        "SIGUSR1 must recreate the socket without replacing the daemon"
    );
    assert!(
        reconnected.list_sessions().await?.contains(&session_name),
        "session disappeared after SIGUSR1 socket recreation"
    );
    drop(reconnected);

    harness.finish().await
}

#[tokio::test]
async fn sdk_daemon_continues_stopped_initial_pane_process() -> TestResult {
    let _lock = LIVE_DAEMON_LOCK.lock().await;
    let harness = Harness::start("daemon-sigcont-pane").await?;
    let terminal = harness.terminal();
    let marker = "RMUX_STOPPED_PROCESS_CONTINUED";
    let session = terminal
        .ensure_session(
            EnsureSession::named(session_name("sdkfullsigcontpane"))
                .create_only()
                .detached(true)
                .process(ProcessSpec {
                    command: Some(vec![
                        "sh".to_owned(),
                        "-c".to_owned(),
                        format!("kill -STOP $$; printf '{marker}\\n'; sleep 1"),
                    ]),
                    process_command: None,
                    environment: None,
                }),
        )
        .await?;

    common::wait_for_text(&session.pane(0, 0), marker).await?;

    harness.finish().await
}

fn session_name(value: &str) -> SessionName {
    SessionName::new(value).expect("valid smoke session name")
}

fn python3() -> Option<String> {
    Command::new("python3")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()
        .filter(std::process::ExitStatus::success)
        .map(|_| "python3".to_owned())
}

async fn keepalive_session(
    terminal: &Terminal,
    name: &str,
) -> berth_term_sdk::Result<berth_term_sdk::Session> {
    terminal
        .ensure_session(
            EnsureSession::named(session_name(name))
                .create_only()
                .detached(true),
        )
        .await
}

async fn wait_for_output_marker(stream: &mut PaneOutputStream, marker: &[u8]) -> TestResult {
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("pane output stream did not emit expected marker".into());
        }
        match timeout(remaining, stream.next()).await?? {
            Some(PaneOutputChunk::Bytes { bytes, .. })
                if bytes.windows(marker.len()).any(|window| window == marker) =>
            {
                return Ok(());
            }
            Some(_) => {}
            None => return Err("pane output stream closed before expected marker".into()),
        }
    }
}

async fn collect_stream_until_eof(
    stream: &mut PaneOutputStream,
    max_bytes: usize,
) -> TestResult<Vec<u8>> {
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    let mut collected = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("pane output stream did not emit EOF".into());
        }
        match timeout(remaining, stream.next()).await?? {
            Some(PaneOutputChunk::Bytes { bytes, .. }) if bytes.is_empty() => {
                return Ok(collected);
            }
            Some(PaneOutputChunk::Bytes { bytes, .. }) => {
                let remaining_capacity = max_bytes.saturating_sub(collected.len());
                if remaining_capacity < bytes.len() {
                    return Err(
                        format!("stream output exceeded test budget of {max_bytes} bytes").into(),
                    );
                }
                collected.extend_from_slice(&bytes);
            }
            Some(PaneOutputChunk::Lag(notice)) => {
                return Err(format!("stream lagged during burst smoke: {notice:?}").into());
            }
            Some(other) => return Err(format!("unexpected stream chunk: {other:?}").into()),
            None => return Err("pane output stream closed before EOF".into()),
        }
    }
}

async fn wait_for_snapshot_text_after_revision(
    pane: &berth_term_sdk::Pane,
    previous_revision: u64,
    marker: &str,
) -> TestResult<berth_term_sdk::PaneSnapshot> {
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    loop {
        let snapshot = pane.snapshot().await?;
        if snapshot.revision > previous_revision && snapshot.visible_text().contains(marker) {
            return Ok(snapshot);
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "snapshot did not advance past revision {previous_revision} with marker {marker:?}"
            )
            .into());
        }
        sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_for_stable_snapshot(
    pane: &berth_term_sdk::Pane,
    minimum_revision: u64,
) -> TestResult<berth_term_sdk::PaneSnapshot> {
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    let mut previous = pane.snapshot().await?;
    loop {
        sleep(Duration::from_millis(100)).await;
        let current = pane.snapshot().await?;
        if current.revision >= minimum_revision
            && current.revision == previous.revision
            && current.visible_text() == previous.visible_text()
        {
            return Ok(current);
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "snapshot did not stabilize after revision {minimum_revision}; last revision was {}",
                current.revision
            )
            .into());
        }
        previous = current;
    }
}

async fn wait_for_path_absent(path: &Path) -> TestResult {
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    loop {
        if !path.exists() {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("path remained after shutdown: {}", path.display()).into());
        }
        sleep(Duration::from_millis(25)).await;
    }
}

async fn wait_for_socket_present(path: &Path) -> TestResult {
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    loop {
        if path.exists() {
            assert_socket(path)?;
            if UnixStream::connect(path).is_ok() {
                return Ok(());
            }
        }
        if Instant::now() >= deadline {
            return Err(format!("socket was not recreated: {}", path.display()).into());
        }
        sleep(Duration::from_millis(25)).await;
    }
}

async fn wait_for_pane_absent(pane: &berth_term_sdk::Pane) -> TestResult {
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    loop {
        if pane.id().await?.is_none() {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err("pane remained listed after expected process exit".into());
        }
        sleep(Duration::from_millis(25)).await;
    }
}

async fn wait_for_daemon_pid(socket_path: &Path) -> TestResult<u32> {
    let needle = socket_path.to_string_lossy().into_owned();
    let deadline = Instant::now() + DEFAULT_TIMEOUT;
    loop {
        if let Some(pid) = daemon_pid_for_socket(&needle)? {
            return Ok(pid);
        }
        if Instant::now() >= deadline {
            return Err(format!("daemon pid for {} was not visible", socket_path.display()).into());
        }
        sleep(Duration::from_millis(25)).await;
    }
}

fn daemon_pid_for_socket(socket_needle: &str) -> TestResult<Option<u32>> {
    let output = Command::new("ps")
        .args(["-axo", "pid=,command="])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        if !line.contains("--__internal-daemon") || !line.contains(socket_needle) {
            continue;
        }
        let Some(pid) = line.split_whitespace().next() else {
            continue;
        };
        if let Ok(pid) = pid.parse::<u32>() {
            return Ok(Some(pid));
        }
    }
    Ok(None)
}

fn process_group_id(pid: u32) -> TestResult<i32> {
    let output = Command::new("ps")
        .args(["-o", "pgid=", "-p", &pid.to_string()])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()?;
    if !output.status.success() {
        return Err(format!("ps could not inspect process group for pid {pid}").into());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .split_whitespace()
        .next()
        .ok_or_else(|| format!("ps did not print process group for pid {pid}").into())
        .and_then(|value| {
            value
                .parse::<i32>()
                .map_err(|error| format!("invalid process group {value:?}: {error}").into())
        })
}

fn send_signal(pid: u32, signal: &str) -> TestResult {
    let status = Command::new("kill")
        .arg(format!("-{signal}"))
        .arg(pid.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("kill -{signal} {pid} failed with {status}").into())
    }
}

struct Harness {
    root: PathBuf,
    socket_path: PathBuf,
    terminal: Option<Terminal>,
    armed: bool,
}

impl Harness {
    async fn start(label: &str) -> TestResult<Self> {
        let root = smoke_root(label)?;
        if root.exists() {
            fs::remove_dir_all(&root)?;
        }
        fs::create_dir_all(&root)?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        let socket_path = root.join("daemon.sock");
        let daemon_binary = berth_termd_binary()?.to_path_buf();
        let _daemon_binary_env = EnvGuard::set(SDK_DAEMON_BINARY_ENV, daemon_binary.as_os_str());
        let terminal = TerminalClientBuilder::new()
            .unix_socket(&socket_path)
            .default_timeout(DEFAULT_TIMEOUT)
            .connect_or_start()
            .await?;
        assert_socket(&socket_path)?;
        Ok(Self {
            root,
            socket_path,
            terminal: Some(terminal),
            armed: true,
        })
    }

    fn terminal(&self) -> &Terminal {
        self.terminal.as_ref().expect("harness rmux is available")
    }

    fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    fn take_terminal(&mut self) -> TestResult<Terminal> {
        self.terminal
            .take()
            .ok_or_else(|| "harness rmux was already taken".into())
    }

    async fn finish(mut self) -> TestResult {
        let socket_path = self.socket_path.clone();
        if let Some(terminal) = self.terminal.take() {
            terminal.shutdown().await?;
            wait_for_path_absent(&socket_path).await?;
        }
        fs::remove_dir_all(&self.root)?;
        self.armed = false;
        Ok(())
    }

    async fn disarm_after_shutdown(mut self) -> TestResult {
        wait_for_path_absent(&self.socket_path).await?;
        fs::remove_dir_all(&self.root)?;
        self.armed = false;
        Ok(())
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if self.socket_path.exists() {
            let _ = Command::new(berth_termd_binary().unwrap_or_else(|_| Path::new("berth")))
                .arg("-S")
                .arg(&self.socket_path)
                .arg("kill-server")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn assert_socket(path: &Path) -> TestResult {
    let metadata = fs::symlink_metadata(path)?;
    assert!(
        metadata.file_type().is_socket(),
        "{} exists but is not a Unix socket",
        path.display()
    );
    Ok(())
}

fn smoke_root(label: &str) -> TestResult<PathBuf> {
    let id = UNIQUE_ID.fetch_add(1, Ordering::Relaxed);
    let root = PathBuf::from(format!(
        "/tmp/{ROOT_PREFIX}{}-{id}-{label}",
        std::process::id()
    ));
    if !is_tmp_smoke_root(&root) {
        return Err(format!("invalid smoke root {}", root.display()).into());
    }
    Ok(root)
}

fn is_tmp_smoke_root(root: &Path) -> bool {
    if !root.is_absolute() || !root.starts_with(Path::new("/tmp")) {
        return false;
    }
    if root
        .components()
        .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
    {
        return false;
    }

    match root.file_name().and_then(|name| name.to_str()) {
        Some(name) => name.starts_with(ROOT_PREFIX) && name.len() > ROOT_PREFIX.len(),
        None => false,
    }
}

fn berth_termd_binary() -> TestResult<&'static Path> {
    static BERTH_TERMINALD_BINARY: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    match BERTH_TERMINALD_BINARY
        .get_or_init(|| resolve_berth_termd_binary().map_err(|error| error.to_string()))
    {
        Ok(path) => Ok(path.as_path()),
        Err(error) => Err(std::io::Error::other(error.clone()).into()),
    }
}

fn resolve_berth_termd_binary() -> TestResult<PathBuf> {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berth_termd") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
    }

    let target_dir = target_dir()?;
    let candidate = target_dir.join("debug").join("berth");

    let status = Command::new(std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into()))
        .arg("build")
        .arg("--bin")
        .arg("berth")
        .arg("--package")
        .arg("berth-cli")
        .arg("--locked")
        .arg("--manifest-path")
        .arg(workspace_root().join("Cargo.toml"))
        .env("CARGO_TARGET_DIR", &target_dir)
        .status()?;
    if !status.success() {
        return Err(format!("failed to build berth binary for full SDK smoke: {status}").into());
    }
    if !candidate.is_file() {
        return Err(format!(
            "berth build succeeded but '{}' was not created",
            candidate.display()
        )
        .into());
    }

    Ok(candidate)
}

fn target_dir() -> TestResult<PathBuf> {
    if let Some(target_dir) = std::env::var_os("CARGO_TARGET_DIR") {
        return Ok(PathBuf::from(target_dir));
    }

    let current = std::env::current_exe()?;
    current
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| "test executable is not under a target directory".into())
}

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("berth-term-sdk manifest lives under terminal/sdk/berth-term-sdk")
        .to_path_buf()
}

struct EnvGuard {
    key: &'static str,
    previous: Option<OsString>,
}

impl EnvGuard {
    fn set(key: &'static str, value: &std::ffi::OsStr) -> Self {
        let previous = std::env::var_os(key);
        std::env::set_var(key, value);
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        match &self.previous {
            Some(value) => std::env::set_var(self.key, value),
            None => std::env::remove_var(self.key),
        }
    }
}
