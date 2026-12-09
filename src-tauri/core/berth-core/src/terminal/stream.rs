//! 每个 attachment 独立的异步 Actor：串行处理本客户端的输入、resize 与 daemon 输出流。

use std::sync::Arc;

use berth_term_sdk::berth::{
    Pane, PaneOutputChunk, PaneOutputStream, PaneProcessState, Terminal, TerminalSizeSpec,
};
use chrono::Utc;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use super::binding::bound_pane;
use super::lifecycle::{
    clear_runtime_index_inner, mark_exited, remove_subscriber, update_record_sequence,
    ResolvedTerminal, TerminalSessionManagerInner,
};
use super::model::TerminalOperationError;
use super::snapshot::{runtime_sequence_is_snapshot_covered, terminal_sequence_from_runtime};
use super::terminal_manager::TerminalSessionManager;
use super::terminal_manager::{operation_error_for_terminal, short_id, terminal_error_from_sdk};
use super::validation::clamp_grid;
use crate::terminal::error::{TerminalError, TerminalErrorCode};
use crate::terminal::packet::{
    encode_local_resize_ack_packet, encode_local_snapshot_packet, encode_local_terminal_packet,
    TerminalPacketSink, LOCAL_INPUT_ECHO_WINDOW, LOCAL_OUTPUT_BATCH_MAX_BYTES,
    LOCAL_OUTPUT_BATCH_MAX_EVENTS, LOCAL_OUTPUT_PACKET, LOCAL_RESYNC_PACKET,
};
use crate::terminal::protocol::{
    AttachPace, SubscriberControl, TerminalAttachment, TerminalSnapshot, TerminalStatus,
    TerminalStreamEvent,
};

const STREAM_CHUNK_CHANNEL_CAPACITY: usize = 64;

#[derive(Debug)]
pub(super) enum AttachCommand {
    Write {
        input_sequence: u64,
        text: String,
        reply: oneshot::Sender<Result<u64, TerminalOperationError>>,
    },
    Key {
        input_sequence: u64,
        key: String,
        reply: oneshot::Sender<Result<u64, TerminalOperationError>>,
    },
    Resize {
        input_sequence: u64,
        cols: u16,
        rows: u16,
        reply: oneshot::Sender<Result<TerminalSnapshot, TerminalOperationError>>,
    },
}

pub(super) struct AttachActorContext {
    pub(super) inner: Arc<TerminalSessionManagerInner>,
    pub(super) terminal_id: String,
    pub(super) client_id: String,
    pub(super) backend: String,
    pub(super) terminal: Terminal,
    pub(super) resolved: ResolvedTerminal,
    pub(super) pane: Pane,
    pub(super) stream: PaneOutputStream,
    /// `since_seq` 续传探测阶段已提前拉出的连续输出块，需先于后续实时流推送。
    pub(super) initial_chunks: Vec<PaneOutputChunk>,
    pub(super) cutoff: u64,
    pub(super) accepted_input_sequence: u64,
    pub(super) pace: AttachPace,
    pub(super) stop: Arc<CancellationToken>,
    pub(super) cmd_rx: mpsc::Receiver<AttachCommand>,
    pub(super) data_tx: mpsc::Sender<TerminalStreamEvent>,
    pub(super) control_tx: watch::Sender<SubscriberControl>,
}

/// 独立 tokio task 驱动单个 `(terminal_id, client_id)` 的输出流与有序输入/resize。
pub(super) async fn run_attach_actor(ctx: AttachActorContext) {
    let AttachActorContext {
        inner,
        terminal_id,
        client_id,
        backend,
        terminal,
        resolved,
        pane,
        mut stream,
        initial_chunks,
        cutoff,
        mut accepted_input_sequence,
        pace,
        stop,
        mut cmd_rx,
        data_tx,
        control_tx,
    } = ctx;

    // `PaneOutputStream::next()` 内部推进 daemon cursor，不是 cancel-safe 的。
    // 用轻量子 task 持续拉取再经有界 mpsc 交给 actor，避免在 select! 里中途取消丢失字节。
    let (chunk_tx, mut chunk_rx) = mpsc::channel(STREAM_CHUNK_CHANNEL_CAPACITY);
    let reader_stop = stop.clone();
    tokio::spawn(async move {
        for chunk in initial_chunks {
            let sent = tokio::select! {
                biased;
                _ = reader_stop.cancelled() => false,
                res = chunk_tx.send(Ok(Some(chunk))) => res.is_ok(),
            };
            if !sent {
                return;
            }
        }
        loop {
            let chunk = tokio::select! {
                biased;
                _ = reader_stop.cancelled() => break,
                chunk = stream.next() => chunk,
            };
            let is_terminal = matches!(chunk, Ok(None) | Err(_));
            let sent = tokio::select! {
                biased;
                _ = reader_stop.cancelled() => false,
                res = chunk_tx.send(chunk) => res.is_ok(),
            };
            if !sent || is_terminal {
                break;
            }
        }
    });

    let mut latest_sequence = cutoff;

    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            Some(cmd) = cmd_rx.recv() => {
                let fatal = handle_attach_command(
                    cmd,
                    &inner,
                    &terminal_id,
                    &client_id,
                    &backend,
                    &terminal,
                    &resolved,
                    &pane,
                    &pace,
                    &mut accepted_input_sequence,
                    &mut latest_sequence,
                    &data_tx,
                )
                .await;
                if fatal {
                    let _ = control_tx.send_replace(SubscriberControl::ResyncRequired {
                        sequence: latest_sequence,
                    });
                    break;
                }
            }
            chunk = chunk_rx.recv() => {
                let Some(chunk) = chunk else {
                    break;
                };
                match chunk {
                    Ok(Some(PaneOutputChunk::Bytes { sequence, bytes })) => {
                        // Berth terminal 用空输出块表示 pane EOF，不是可见数据。
                        if bytes.is_empty() {
                            continue;
                        }
                        if runtime_sequence_is_snapshot_covered(sequence, cutoff) {
                            continue;
                        }
                        let sequence = terminal_sequence_from_runtime(sequence);
                        latest_sequence = latest_sequence.max(sequence);
                        let event = TerminalStreamEvent::Output {
                            terminal_id: terminal_id.clone(),
                            sequence,
                            data: bytes,
                        };
                        update_record_sequence(&inner, sequence, &terminal_id);
                        let sent = tokio::select! {
                            biased;
                            _ = stop.cancelled() => false,
                            res = data_tx.send(event) => res.is_ok(),
                        };
                        if !sent {
                            break;
                        }
                    }
                    Ok(Some(PaneOutputChunk::Lag(lag))) => {
                        let sequence = terminal_sequence_from_runtime(lag.newest_sequence);
                        update_record_sequence(&inner, sequence, &terminal_id);
                        let _ = control_tx
                            .send_replace(SubscriberControl::ResyncRequired { sequence });
                        let _ = data_tx
                            .send(TerminalStreamEvent::HistoryTruncated {
                                terminal_id: terminal_id.clone(),
                                sequence,
                            })
                            .await;
                        break;
                    }
                    Ok(Some(_)) => {
                        let _ = control_tx
                            .send_replace(SubscriberControl::ResyncRequired { sequence: cutoff });
                        break;
                    }
                    Ok(None) => {
                        let snapshot = pane.info().await.ok();
                        let (status, exit_code) = snapshot
                            .as_ref()
                            .and_then(|info| info.panes.first())
                            .map(|pane| match &pane.process {
                                PaneProcessState::Exited => (
                                    TerminalStatus::Exited,
                                    pane.exit_state.as_ref().and_then(|state| state.shell_code()),
                                ),
                                _ => (TerminalStatus::Running, None),
                            })
                            .unwrap_or((TerminalStatus::Exited, None));
                        if status == TerminalStatus::Exited {
                            let latest = snapshot
                                .as_ref()
                                .and_then(|info| info.panes.first())
                                .map(|pane| pane.output_sequence)
                                .unwrap_or(cutoff);
                            let sequence = latest.saturating_add(1);
                            let exited_at = Utc::now();
                            let _ = data_tx
                                .send(TerminalStreamEvent::StatusChanged {
                                    terminal_id: terminal_id.clone(),
                                    sequence,
                                    status,
                                    exit_code,
                                    exited_at: Some(exited_at),
                                })
                                .await;
                            mark_exited(&inner, &terminal_id, exit_code, sequence, exited_at);
                        } else {
                            // 输出流已结束但进程状态还没更新：让页面重新同步拿到真实状态，不停在旧画面。
                            let _ = control_tx.send_replace(SubscriberControl::ResyncRequired {
                                sequence: latest_sequence,
                            });
                        }
                        break;
                    }
                    Err(error) => {
                        let _ = control_tx
                            .send_replace(SubscriberControl::ResyncRequired { sequence: cutoff });
                        if matches!(
                            &error,
                            berth_term_sdk::berth::TerminalError::Transport { .. }
                        ) {
                            clear_runtime_index_inner(&inner);
                        }
                        tracing::debug!(
                            error = %error,
                            terminal = %short_id(&terminal_id),
                            "terminal pane output stream stopped"
                        );
                        break;
                    }
                }
            }
        }
    }

    stop.cancel();
    remove_subscriber(&inner, &terminal_id, &client_id, &stop);
}

/// 把一次 attach 的输出推给 `sink`：合包节拍、隐藏停发与切回补同步、resync 与 ResizeAck 帧；
/// 对端断开或流结束后只拆除这一次 attach。
pub(super) async fn forward_attachment_to_sink<S: TerminalPacketSink>(
    manager: TerminalSessionManager,
    terminal_id: String,
    client_id: String,
    mut attachment: TerminalAttachment,
    mut sink: S,
) {
    let min_interval = sink.min_output_interval();
    let mut pending_event: Option<TerminalStreamEvent> = None;
    let mut last_output_sent: Option<std::time::Instant> = None;
    // 上一包被大小上限截断：队列有积压，不等节拍，免得大量输出被拖慢到溢出重同步。
    let mut backlogged = false;
    // 隐藏期间保留 daemon 订阅但停发输出包，仅记录脏序号；切回可见时补发快照或 resync。
    let mut hidden_dirty_sequence: Option<u64> = None;
    // 流内 Snapshot 发出后，跳过已被该快照覆盖的旧序号输出。
    let mut skip_until_sequence: u64 = 0;
    // actor 结束时控制通道随订阅一起关闭；之后只读完 data_rx 里剩余的输出与状态事件。
    let mut control_closed = false;
    loop {
        if !attachment.pace.is_hidden() {
            if let Some(dirty_sequence) = hidden_dirty_sequence.take() {
                match manager.snapshot(&terminal_id).await {
                    Ok(fresh) => match encode_local_snapshot_packet(&fresh) {
                        Ok(packet) => {
                            if !sink.send_packet(packet).await {
                                break;
                            }
                            skip_until_sequence = fresh.sequence;
                            last_output_sent = Some(std::time::Instant::now());
                            backlogged = false;
                            continue;
                        }
                        Err(error) => {
                            tracing::warn!(
                                terminal_id = %terminal_id,
                                %error,
                                "failed to encode inline snapshot packet; falling back to resync"
                            );
                        }
                    },
                    Err(error) => {
                        tracing::debug!(
                            terminal_id = %terminal_id,
                            %error,
                            "inline snapshot on visibility restore failed; falling back to resync"
                        );
                    }
                }
                let packet = resync_packet(dirty_sequence);
                let _ = sink.send_packet(packet).await;
                break;
            }
        }

        let event = if let Some(event) = pending_event.take() {
            event
        } else {
            tokio::select! {
                _ = attachment.pace.changed(), if hidden_dirty_sequence.is_some() => {
                    continue;
                }
                event = attachment.data_rx.recv() => {
                    let Some(event) = event else {
                        break;
                    };
                    event
                }
                changed = attachment.control_rx.changed(), if !control_closed => {
                    if changed.is_err() {
                        control_closed = true;
                        continue;
                    }
                    // 先取出值：读锁不能跨下面发送的 await。
                    let control = attachment.control_rx.borrow_and_update().clone();
                    if let SubscriberControl::ResyncRequired {
                        sequence,
                    } = control
                    {
                        let packet = resync_packet(sequence);
                        if !sink.send_packet(packet).await {
                            break;
                        }
                    }
                    continue;
                }
            }
        };

        match event {
            TerminalStreamEvent::Output { sequence, data, .. } => {
                if sequence <= skip_until_sequence {
                    continue;
                }
                if attachment.pace.is_hidden() {
                    let mut dirty =
                        hidden_dirty_sequence.map_or(sequence, |prev| prev.max(sequence));
                    let mut data_closed = false;
                    loop {
                        match attachment.data_rx.try_recv() {
                            Ok(TerminalStreamEvent::Output {
                                sequence: next_seq, ..
                            }) => {
                                dirty = dirty.max(next_seq);
                            }
                            Ok(other) => {
                                pending_event = Some(other);
                                break;
                            }
                            Err(mpsc::error::TryRecvError::Empty) => break,
                            Err(mpsc::error::TryRecvError::Disconnected) => {
                                data_closed = true;
                                break;
                            }
                        }
                    }
                    hidden_dirty_sequence = Some(dirty);
                    backlogged = false;
                    if data_closed {
                        break;
                    }
                    continue;
                }

                // 距上一包不足一个节拍：等到节拍再合包；用户输入或切换可见性时唤醒。
                if !backlogged && !attachment.pace.input_within(LOCAL_INPUT_ECHO_WINDOW) {
                    let wait = last_output_sent.and_then(|sent| {
                        (sent + min_interval).checked_duration_since(std::time::Instant::now())
                    });
                    if let Some(wait) = wait {
                        tokio::select! {
                            _ = tokio::time::sleep(wait) => {}
                            _ = attachment.pace.changed() => {}
                        }
                    }
                }
                if attachment.pace.is_hidden() {
                    hidden_dirty_sequence =
                        Some(hidden_dirty_sequence.map_or(sequence, |prev| prev.max(sequence)));
                    backlogged = false;
                    continue;
                }
                let max_events = LOCAL_OUTPUT_BATCH_MAX_EVENTS;
                let sequence_start = sequence;
                let mut sequence_end = sequence;
                let mut output = data;
                let mut event_count = 1;
                let mut data_closed = false;
                let mut sequence_gap = false;

                while output.len() < LOCAL_OUTPUT_BATCH_MAX_BYTES && event_count < max_events {
                    match attachment.data_rx.try_recv() {
                        Ok(next) => match next {
                            TerminalStreamEvent::Output {
                                sequence: next_sequence,
                                data: next_data,
                                terminal_id,
                            } => {
                                let contiguous = sequence_end.checked_add(1) == Some(next_sequence);
                                let within_limit =
                                    next_data.len() <= LOCAL_OUTPUT_BATCH_MAX_BYTES - output.len();
                                if !contiguous {
                                    sequence_gap = true;
                                    break;
                                }
                                if within_limit {
                                    sequence_end = next_sequence;
                                    output.extend_from_slice(&next_data);
                                    event_count += 1;
                                } else {
                                    pending_event = Some(TerminalStreamEvent::Output {
                                        terminal_id,
                                        sequence: next_sequence,
                                        data: next_data,
                                    });
                                    break;
                                }
                            }
                            other => {
                                pending_event = Some(other);
                                break;
                            }
                        },
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => {
                            data_closed = true;
                            break;
                        }
                    }
                }

                backlogged = output.len() >= LOCAL_OUTPUT_BATCH_MAX_BYTES
                    || event_count >= max_events
                    || matches!(pending_event, Some(TerminalStreamEvent::Output { .. }));
                let packet = encode_local_terminal_packet(
                    LOCAL_OUTPUT_PACKET,
                    sequence_start,
                    sequence_end,
                    &output,
                );
                if !sink.send_packet(packet).await {
                    break;
                }
                last_output_sent = Some(std::time::Instant::now());
                if sequence_gap {
                    let packet = resync_packet(sequence_end);
                    let _ = sink.send_packet(packet).await;
                    break;
                }
                if data_closed {
                    break;
                }
            }
            TerminalStreamEvent::ResizeAck {
                sequence,
                rows,
                cols,
                ..
            } => {
                let packet = encode_local_resize_ack_packet(sequence, rows, cols);
                if !sink.send_packet(packet).await {
                    break;
                }
            }
            ordered => {
                let Some(sequence) = ordered.sequence() else {
                    continue;
                };
                let packet = resync_packet(sequence);
                if !sink.send_packet(packet).await {
                    break;
                }
            }
        }
    }
    // 结束前补发未处理的 resync：actor 断流/出错、终端被移除时先置 `ResyncRequired` 再停止，
    // 循环可能先看到 `data_rx` 关闭而退出，页面会停在旧画面。
    let unseen_resync = {
        let control = attachment.control_rx.borrow();
        match *control {
            SubscriberControl::ResyncRequired { sequence } if control.has_changed() => {
                Some(sequence)
            }
            _ => None,
        }
    };
    if let Some(sequence) = unseen_resync {
        let packet = resync_packet(sequence);
        let _ = sink.send_packet(packet).await;
    }
    manager.detach_attachment(&terminal_id, &client_id, &attachment);
}

/// 在 actor 内串行执行单条输入或 resize 命令；返回 `true` 表示底层绑定/连接已失效，需结束本次 attach。
#[allow(clippy::too_many_arguments)]
pub(super) async fn handle_attach_command(
    cmd: AttachCommand,
    inner: &Arc<TerminalSessionManagerInner>,
    terminal_id: &str,
    client_id: &str,
    backend: &str,
    terminal: &Terminal,
    resolved: &ResolvedTerminal,
    pane: &Pane,
    pace: &AttachPace,
    accepted_input_sequence: &mut u64,
    latest_sequence: &mut u64,
    data_tx: &mpsc::Sender<TerminalStreamEvent>,
) -> bool {
    match cmd {
        AttachCommand::Write {
            input_sequence,
            text,
            reply,
        } => {
            let (result, fatal) = handle_input_command(
                inner,
                terminal_id,
                client_id,
                pane,
                pace,
                accepted_input_sequence,
                input_sequence,
                AttachedInput::Text(text),
            )
            .await;
            let _ = reply.send(result);
            fatal
        }
        AttachCommand::Key {
            input_sequence,
            key,
            reply,
        } => {
            let (result, fatal) = handle_input_command(
                inner,
                terminal_id,
                client_id,
                pane,
                pace,
                accepted_input_sequence,
                input_sequence,
                AttachedInput::Key(key),
            )
            .await;
            let _ = reply.send(result);
            fatal
        }
        AttachCommand::Resize {
            input_sequence,
            cols,
            rows,
            reply,
        } => {
            let (rows, cols) = clamp_grid(rows, cols);
            // 重复请求（页面重试）已生效：直接回执，不向 daemon 再拍快照。
            if input_sequence <= *accepted_input_sequence {
                let _ = reply.send(Ok(resize_ack_snapshot(
                    terminal_id,
                    backend,
                    *latest_sequence,
                    rows,
                    cols,
                )));
                return false;
            }
            if input_sequence != accepted_input_sequence.saturating_add(1) {
                let _ = reply.send(Err(TerminalErrorCode::InputOutOfOrder.into()));
                return false;
            }

            let size = TerminalSizeSpec::new(cols, rows);
            // 只调尺寸不拍快照，ResizeAck 放进输出流，保证之前的字节先到达页面。
            let resize_only = if pane.is_generation_guarded() {
                pane.resize_guarded_window(size).await
            } else {
                match bound_pane(terminal, resolved).await {
                    Ok(bound) => {
                        bound
                            .session
                            .window(bound.window_index())
                            .resize(Some(size.cols), Some(size.rows))
                            .await
                    }
                    Err(error) => Err(error),
                }
            };
            match resize_only {
                Ok(()) => {
                    *accepted_input_sequence = input_sequence;
                    record_accepted_input(inner, terminal_id, client_id, input_sequence);
                    let _ = data_tx
                        .send(TerminalStreamEvent::ResizeAck {
                            terminal_id: terminal_id.to_string(),
                            sequence: *latest_sequence,
                            rows,
                            cols,
                        })
                        .await;
                    let _ = reply.send(Ok(resize_ack_snapshot(
                        terminal_id,
                        backend,
                        *latest_sequence,
                        rows,
                        cols,
                    )));
                    false
                }
                Err(error) => {
                    let terminal_error = terminal_error_from_sdk(error, Some(terminal_id));
                    let fatal = is_fatal_attachment_error(&terminal_error);
                    let _ = reply.send(Err(operation_error_for_terminal(terminal_error)));
                    fatal
                }
            }
        }
    }
}

enum AttachedInput {
    Text(String),
    Key(String),
}

#[allow(clippy::too_many_arguments)]
async fn handle_input_command(
    inner: &Arc<TerminalSessionManagerInner>,
    terminal_id: &str,
    client_id: &str,
    pane: &Pane,
    pace: &AttachPace,
    accepted_input_sequence: &mut u64,
    input_sequence: u64,
    input: AttachedInput,
) -> (Result<u64, TerminalOperationError>, bool) {
    if input_sequence <= *accepted_input_sequence {
        return (Ok(*accepted_input_sequence), false);
    }
    if input_sequence != accepted_input_sequence.saturating_add(1) {
        return (Err(TerminalErrorCode::InputOutOfOrder.into()), false);
    }

    // 在写入 PTY 前标记：紧随其后的回显不等合包节拍，立即发给页面。
    pace.mark_input();

    let send_result = match input {
        AttachedInput::Text(text) => pane.send_text(text).await,
        AttachedInput::Key(key) => pane.send_key(key).await,
    };

    match send_result {
        Ok(()) => {
            *accepted_input_sequence = input_sequence;
            record_accepted_input(inner, terminal_id, client_id, input_sequence);
            (Ok(input_sequence), false)
        }
        Err(error) => {
            let terminal_error = terminal_error_from_sdk(error, Some(terminal_id));
            let fatal = is_fatal_attachment_error(&terminal_error);
            if fatal {
                tracing::warn!(
                    terminal_id,
                    client_id,
                    error = %terminal_error,
                    "attached terminal input failed; fencing attachment"
                );
            }
            (Err(operation_error_for_terminal(terminal_error)), fatal)
        }
    }
}

fn record_accepted_input(
    inner: &Arc<TerminalSessionManagerInner>,
    terminal_id: &str,
    client_id: &str,
    input_sequence: u64,
) {
    if let Ok(mut sessions) = inner.sessions.lock() {
        if let Some(record) = sessions.get_mut(terminal_id) {
            record
                .input_sequences
                .insert(client_id.to_string(), input_sequence);
        }
    }
}

fn is_fatal_attachment_error(error: &TerminalError) -> bool {
    matches!(
        error,
        TerminalError::RuntimeUnavailable(_)
            | TerminalError::InstanceExpired(_)
            | TerminalError::NotFound(_)
    )
}

fn resync_packet(sequence: u64) -> Vec<u8> {
    encode_local_terminal_packet(LOCAL_RESYNC_PACKET, sequence, sequence, &[])
}

/// resize 回执：页面只用它判断是否生效，画面以输出流内的 ResizeAck 为准。
fn resize_ack_snapshot(
    terminal_id: &str,
    backend: &str,
    sequence: u64,
    rows: u16,
    cols: u16,
) -> TerminalSnapshot {
    TerminalSnapshot {
        terminal_id: terminal_id.to_string(),
        backend_instance_id: backend.to_string(),
        sequence,
        rows,
        cols,
        ansi: Vec::new(),
        history_truncated: true,
        status: TerminalStatus::Running,
        exit_code: None,
        exited_at: None,
        last_known_cwd: None,
        history_total_lines: None,
        history_included_lines: None,
        resumed_from_seq: None,
    }
}
