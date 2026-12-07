//! 终端 attachment 建立、actor 启动与订阅登记。

use std::sync::Arc;

use berth_term_sdk::berth::PaneOutputStart;
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

use super::binding::pane_for_binding;
use super::lifecycle::{remove_subscriber, SubscriberHandle};
use super::snapshot::snapshot_for_pane;
use super::stream::{forward_attachment_to_sink, run_attach_actor, AttachActorContext};
use super::terminal_manager::{terminal_error_from_sdk, TerminalSessionManager};
use crate::terminal::error::TerminalError;
use crate::terminal::packet::TerminalPacketSink;
use crate::terminal::protocol::{
    AttachPace, SubscriberControl, TerminalAttachment, TerminalResume, TerminalSnapshot,
};

const ATTACH_COMMAND_QUEUE_CAPACITY: usize = 64;

impl TerminalSessionManager {
    /// 附着到实时 pane：建立独立连接、拉取初始快照并启动本 attachment 独立的异步 actor。
    pub async fn attach(
        &self,
        terminal_id: &str,
        client_id: &str,
    ) -> Result<TerminalAttachment, TerminalError> {
        let resolved = self.resolve_terminal(terminal_id).await?;
        let terminal = self.connect_terminal(false, Some(terminal_id)).await?;
        let pane = pane_for_binding(&terminal, &resolved)
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        let stream = pane
            .output_stream_starting_at(PaneOutputStart::Now)
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
        let backend = self.inner.backend_instance_id.clone();
        let snapshot = snapshot_for_pane(&pane, terminal_id.to_string(), backend.clone())
            .await
            .map_err(|error| terminal_error_from_sdk(error, Some(terminal_id)))?;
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
        let attachment = self.attach(&terminal_id, &client_id).await?;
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
