#[cfg(windows)]
mod common;

#[cfg(windows)]
mod windows {
    use super::common;

    use berth_term_sdk::{
        EnsureSession, EnsureSessionPolicy, PaneOutputChunk, PaneOutputStart, PaneOutputStream,
        ProcessSpec, TerminalError,
    };
    use common::windows_smoke::{
        cmd_echo_text, cmd_interactive_command, session_name, wait_for_output_marker,
        wait_for_pane_absent, wait_for_snapshot_text_after_revision, wait_for_stable_snapshot,
        Harness, TestResult, LIVE_DAEMON_LOCK,
    };
    use tokio::time::{timeout, Instant};

    const BURST_OUTPUT_BUDGET: usize = 512 * 1024;
    const BURST_STREAM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);

    #[tokio::test]
    async fn rust_app_autostarts_and_drives_a_session_windows() -> TestResult {
        let _lock = LIVE_DAEMON_LOCK.lock().await;
        let harness = Harness::start("rustapp").await?;
        let terminal = harness.terminal();
        let session = terminal
            .ensure_session(
                EnsureSession::named(session_name("sdkwinrustapp"))
                    .create_only()
                    .detached(true)
                    .command(cmd_interactive_command()),
            )
            .await?;

        let pane = session.pane(0, 0);
        let marker = "RMUX_FULL_WINDOWS_RUST_APP_OK";
        let mut output = pane.output_stream_starting_at(PaneOutputStart::Now).await?;
        pane.send_text(cmd_echo_text(marker)).await?;
        wait_for_output_marker(&mut output, marker.as_bytes()).await?;
        drop(output);
        common::wait_for_text(&pane, marker).await?;
        assert!(pane.snapshot().await?.visible_text().contains(marker));

        harness.finish().await
    }

    #[tokio::test]
    async fn ci_runner_streams_immediate_burst_output_and_exit_windows() -> TestResult {
        let _lock = LIVE_DAEMON_LOCK.lock().await;
        let harness = Harness::start("burst").await?;
        let terminal = harness.terminal();
        let session = terminal
            .ensure_session(
                EnsureSession::named(session_name("sdkwinburst"))
                    .create_only()
                    .detached(true)
                    .command(cmd_interactive_command()),
            )
            .await?;
        let pane = session.pane(0, 0);
        let mut stream = pane.output_stream_starting_at(PaneOutputStart::Now).await?;

        let burst_command = concat!(
            "echo RMUX_BURST_START & ",
            "(for /L %i in (1,1,300) do @echo line-%i) & ",
            "echo RMUX_BURST_END & ",
            "exit 7\r",
        );
        pane.send_text(burst_command).await?;
        let output_bytes = collect_stream_until_eof(&mut stream, BURST_OUTPUT_BUDGET).await?;
        let output = String::from_utf8_lossy(&output_bytes);

        assert!(
            output.contains("RMUX_BURST_START"),
            "missing burst start: {output:?}"
        );
        assert!(
            output.contains("line-300"),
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
    async fn interactive_cmd_waits_for_prompt_and_recovers_after_child_command_windows(
    ) -> TestResult {
        let _lock = LIVE_DAEMON_LOCK.lock().await;
        let harness = Harness::start("prompt").await?;
        let terminal = harness.terminal();
        let session = terminal
            .ensure_session(
                EnsureSession::named(session_name("sdkwinprompt"))
                    .create_only()
                    .detached(true)
                    .command(cmd_interactive_command()),
            )
            .await?;
        let pane = session.pane(0, 0);
        pane.send_text(cmd_echo_text("ready")).await?;
        common::wait_for_text(&pane, "ready")
            .await
            .map_err(|error| format!("ready marker was not observed: {error}"))?;
        let started = "child-command-started";
        pane.send_text(cmd_echo_text(started)).await?;
        common::wait_for_text(&pane, started)
            .await
            .map_err(|error| format!("child command marker was not observed: {error}"))?;
        pane.send_text(cmd_echo_text("prompt-recovered")).await?;
        common::wait_for_text(&pane, "prompt-recovered")
            .await
            .map_err(|error| {
                format!("post-command prompt recovery marker was not observed: {error}")
            })?;

        harness.finish().await
    }

    #[tokio::test]
    async fn dashboard_snapshot_updates_are_revision_gated_windows() -> TestResult {
        let _lock = LIVE_DAEMON_LOCK.lock().await;
        let harness = Harness::start("dashboard").await?;
        let terminal = harness.terminal();
        let session = terminal
            .ensure_session(
                EnsureSession::named(session_name("skdwindash"))
                    .create_only()
                    .detached(true)
                    .command(cmd_interactive_command()),
            )
            .await?;
        let pane = session.pane(0, 0);
        let baseline = pane.snapshot().await?;
        let marker = "RMUX_FULL_WINDOWS_DASHBOARD";

        pane.send_text(cmd_echo_text(marker)).await?;
        let changed =
            wait_for_snapshot_text_after_revision(&pane, baseline.revision, marker).await?;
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
    async fn failure_cleanup_uses_existing_typed_diagnostics_windows() -> TestResult {
        let _lock = LIVE_DAEMON_LOCK.lock().await;
        let mut harness = Harness::start("failure").await?;
        let terminal = harness.terminal();
        let _keeper = keepalive_session(terminal, "sdkwinfailurekeep").await?;
        let session = terminal
            .ensure_session(
                EnsureSession::named(session_name("sdkwinfailure"))
                    .create_only()
                    .detached(true)
                    .command(cmd_interactive_command()),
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
        harness.disarm_after_shutdown().await?;
        Ok(())
    }

    #[tokio::test]
    async fn warm_reconnect_keeps_existing_runtime_windows() -> TestResult {
        let _lock = LIVE_DAEMON_LOCK.lock().await;
        let harness = Harness::start("warm").await?;
        let terminal = harness.terminal();
        let session_name = session_name("sdkwinwarm");
        terminal
            .ensure_session(
                EnsureSession::named(session_name.clone())
                    .policy(EnsureSessionPolicy::CreateOrReuse)
                    .detached(true)
                    .process(ProcessSpec {
                        command: Some(cmd_interactive_command()),
                        process_command: None,
                        environment: None,
                    }),
            )
            .await?;

        let warm = common::windows_smoke::builder(harness.pipe_name())
            .connect_or_start()
            .await?;
        assert!(warm.list_sessions().await?.contains(&session_name));
        assert!(warm.session(session_name).await?.exists().await?);

        warm.shutdown().await?;
        harness.disarm_after_shutdown().await
    }

    async fn collect_stream_until_eof(
        stream: &mut PaneOutputStream,
        max_bytes: usize,
    ) -> TestResult<Vec<u8>> {
        let deadline = Instant::now() + BURST_STREAM_TIMEOUT;
        let mut collected = Vec::new();
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(burst_timeout_error(&collected).into());
            }
            let next = match timeout(remaining, stream.next()).await {
                Ok(next) => next?,
                Err(_) => return Err(burst_timeout_error(&collected).into()),
            };
            match next {
                Some(PaneOutputChunk::Bytes { bytes, .. }) if bytes.is_empty() => {
                    return Ok(collected);
                }
                Some(PaneOutputChunk::Bytes { bytes, .. }) => {
                    let remaining_capacity = max_bytes.saturating_sub(collected.len());
                    if remaining_capacity < bytes.len() {
                        return Err(format!(
                            "stream output exceeded test budget of {max_bytes} bytes"
                        )
                        .into());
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

    fn burst_timeout_error(collected: &[u8]) -> String {
        let tail_start = collected.len().saturating_sub(512);
        let tail = String::from_utf8_lossy(&collected[tail_start..]);
        format!(
            "pane output stream did not emit EOF after collecting {} bytes; tail: {tail:?}",
            collected.len()
        )
    }

    async fn keepalive_session(
        terminal: &berth_term_sdk::Terminal,
        name: &str,
    ) -> berth_term_sdk::Result<berth_term_sdk::Session> {
        terminal
            .ensure_session(
                EnsureSession::named(session_name(name))
                    .create_only()
                    .detached(true)
                    .command(cmd_interactive_command()),
            )
            .await
    }
}

#[cfg(not(windows))]
#[test]
fn windows_smoke_tests_are_windows_only() {}
