//! 终端 attachment 建立、actor 启动与订阅登记。

use std::sync::Arc;

use berth_term_sdk::berth::{PaneOutputChunk, PaneOutputStart};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

use super::binding::pane_for_binding;
use super::lifecycle::{remove_subscriber, SubscriberHandle};
use super::snapshot::{resume_snapshot_for_pane, snapshot_for_pane};
use super::stream::{forward_attachment_to_sink, run_attach_actor, AttachActorContext};
use super::terminal_manager::{terminal_error_from_sdk, TerminalSessionManager};
use crate::terminal::error::TerminalError;
use crate::terminal::packet::TerminalPacketSink;
use crate::terminal::protocol::{
    AttachPace, SubscriberControl, TerminalAttachOptions, TerminalAttachment, TerminalHistoryPage,
    TerminalResume, TerminalSnapshot,
};

const ATTACH_COMMAND_QUEUE_CAPACITY: usize = 64;
const DEFAULT_HISTORY_PAGE_LIMIT: u32 = 500;
const MAX_HISTORY_PAGE_LIMIT: u32 = 2000;

impl TerminalSessionManager {
    /// 附着到实时 pane：建立独立连接、拉取初始快照并启动本 attachment 独立的异步 actor。
    pub async fn attach(
        &self,
        terminal_id: &str,
        client_id: &str,
    ) -> Result<TerminalAttachment, TerminalError> {
        self.attach_with_options(terminal_id, client_id, TerminalAttachOptions::default())
            .await
    }

    /// 带可选首屏优先（`viewport_only`）与断点续传（`since_seq`）参数的附着入口。
    pub async fn attach_with_options(
        &self,
        terminal_id: &str,
        client_id: &str,
        options: TerminalAttachOptions,
    ) -> Result<TerminalAttachment, TerminalError> {
        let resolved = self.resolve_terminal(terminal_id).await?;
        let terminal = self.connect_terminal(false, Some(terminal_id)).await?;
        let pane = pane_for_binding(&terminal, &resolved)
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        let backend = self.inner.backend_instance_id.clone();

        // 优先尝试 `since_seq` 增量续传：要求未发生宿主实例重启且水位仍在输出环窗口内。
        let backend_matches = options
            .since_backend_instance_id
            .as_deref()
            .is_none_or(|expected| expected == backend);
        let mut resumed = None;
        if let Some(since_seq) = options.since_seq.filter(|_| backend_matches) {
            if let Ok(mut candidate) = pane
                .output_stream_starting_at(PaneOutputStart::FromSequence(since_seq))
                .await
            {
                if candidate.initial_missed_events() == 0 {
                    if let Ok(chunks) = candidate.poll_once().await {
                        let has_lag = chunks
                            .iter()
                            .any(|chunk| matches!(chunk, PaneOutputChunk::Lag(_)));
                        if !has_lag {
                            if let Ok(snapshot) = resume_snapshot_for_pane(
                                &pane,
                                terminal_id.to_string(),
                                backend.clone(),
                                since_seq,
                            )
                            .await
                            {
                                resumed = Some((candidate, chunks, snapshot));
                            }
                        }
                    }
                }
            }
        }

        let (stream, initial_chunks, snapshot) = if let Some(resumed) = resumed {
            resumed
        } else {
            let stream = pane
                .output_stream_starting_at(PaneOutputStart::Now)
                .await
                .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
            let snapshot = snapshot_for_pane(
                &pane,
                terminal_id.to_string(),
                backend.clone(),
                !options.viewport_only,
            )
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
            (stream, Vec::new(), snapshot)
        };
        let cutoff = snapshot.sequence;

        let (data_tx, data_rx) = mpsc::channel(self.inner.limits.subscriber_capacity.max(1));
        let (control_tx, control_rx) = watch::channel(SubscriberControl::Attached { sequence: cutoff });
        let (cmd_tx, cmd_rx) = mpsc::channel(ATTACH_COMMAND_QUEUE_CAPACITY);
        let stop = Arc::new(CancellationToken::new());
        let attachment_stop = Arc::clone(&stop);
        let pace = AttachPace::default();
        let handle = SubscriberHandle {
            stop: stop.clone(),
            control_tx: control_tx.clone(),
            pace: pace.clone(),
            cmd_tx,
        };

        let accepted_input_sequence = {
            let mut sessions = self.inner.sessions.lock().expect("terminal index lock");
            let record = sessions
                .get_mut(terminal_id)
                .ok_or_else(|| TerminalError::NotFound(terminal_id.to_string()))?;
            record.sequence = record.sequence.max(cutoff);
            if let Some(previous) = record.subscribers.remove(client_id) {
                previous.stop.cancel();
            }
            record.subscribers.insert(client_id.to_string(), handle);
            record.input_sequences.get(client_id).copied().unwrap_or(0)
        };

        tokio::spawn(run_attach_actor(AttachActorContext {
            inner: self.inner.clone(),
            terminal_id: terminal_id.to_string(),
            client_id: client_id.to_string(),
            backend,
            terminal,
            resolved,
            pane,
            stream,
            initial_chunks,
            cutoff,
            accepted_input_sequence,
            pace: pace.clone(),
            stop,
            cmd_rx,
            data_tx,
            control_tx,
        }));

        Ok(TerminalAttachment {
            snapshot,
            resume: TerminalResume::Snapshot,
            data_rx,
            control_rx,
            stop: attachment_stop,
            pace,
        })
    }

    /// attach 并返回快照；输出包在后台推给 `sink`，直到对端断开或流结束后 detach。
    pub async fn attach_to_sink<S: TerminalPacketSink>(
        &self,
        terminal_id: String,
        client_id: String,
        sink: S,
    ) -> Result<TerminalSnapshot, TerminalError> {
        self.attach_to_sink_with_options(
            terminal_id,
            client_id,
            sink,
            TerminalAttachOptions::default(),
        )
        .await
    }

    /// 带可选附着参数的 `attach_to_sink` 变体。
    pub async fn attach_to_sink_with_options<S: TerminalPacketSink>(
        &self,
        terminal_id: String,
        client_id: String,
        sink: S,
        options: TerminalAttachOptions,
    ) -> Result<TerminalSnapshot, TerminalError> {
        let attachment = self
            .attach_with_options(&terminal_id, &client_id, options)
            .await?;
        let snapshot = attachment.snapshot.clone();
        let fut = forward_attachment_to_sink(
            self.clone_ref(),
            terminal_id,
            client_id,
            attachment,
            sink,
        );
        crate::rt::spawn(fut);
        Ok(snapshot)
    }

    /// 按页向前查询终端历史 scrollback（供首屏优先附着后向上滚动按需加载）。
    pub async fn capture_history_page(
        &self,
        terminal_id: &str,
        before_offset: u64,
        limit: Option<u32>,
    ) -> Result<TerminalHistoryPage, TerminalError> {
        let resolved = self.resolve_terminal(terminal_id).await?;
        let terminal = self.connect_terminal(false, Some(terminal_id)).await?;
        let pane = pane_for_binding(&terminal, &resolved)
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        let page_limit = limit
            .unwrap_or(DEFAULT_HISTORY_PAGE_LIMIT)
            .clamp(1, MAX_HISTORY_PAGE_LIMIT);
        let page = pane
            .capture_history_page(before_offset, page_limit)
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        Ok(TerminalHistoryPage {
            terminal_id: terminal_id.to_string(),
            ansi: page.ansi,
            lines_returned: page.lines_returned,
            total_history_lines: page.total_history_lines,
            next_before_offset: page.next_before_offset,
            has_more: page.has_more,
        })
    }

    /// 只拆除这一次 attach：同一 client 已经重新 attach 时，新订阅保持不动。
    pub fn detach_attachment(
        &self,
        terminal_id: &str,
        client_id: &str,
        attachment: &TerminalAttachment,
    ) {
        attachment.stop.cancel();
        remove_subscriber(&self.inner, terminal_id, client_id, &attachment.stop);
    }

    /// 断开客户端订阅，不关闭终端窗口或子进程。
    pub fn detach(&self, terminal_id: &str, client_id: &str) -> Result<(), TerminalError> {
        let mut sessions = self.inner.sessions.lock().expect("terminal index lock");
        let record = sessions
            .get_mut(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.to_string()))?;
        if let Some(subscriber) = record.subscribers.remove(client_id) {
            subscriber.stop.cancel();
        }
        Ok(())
    }
}
