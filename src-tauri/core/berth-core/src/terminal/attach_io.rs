//! 终端输入、按键、resize 与重同步入口：
//! - 管理通道（`send_text_then_key` / `send_key`）按需短连接直调 daemon，互不阻塞；
//! - 已附着路径（`write_attached` / `send_attached_key` / `resize_attached`）路由给对应 `AttachActor`，顺序由 mpsc 保证，无锁。

use tokio::sync::{mpsc, oneshot};

use super::binding::pane_for_binding;
use super::model::TerminalOperationError;
use super::stream::AttachCommand;
use super::terminal_manager::{
    operation_error_for_terminal, terminal_error_from_sdk, TerminalSessionManager,
};
use super::validation::input_text;
use crate::terminal::error::TerminalErrorCode;
use crate::terminal::protocol::{AttachPace, TerminalSnapshot};

impl TerminalSessionManager {
    /// 不经 attach 向终端发送文本并回车（管理通道，供任务 / Agent 调用）。
    pub async fn send_text_then_key(
        &self,
        terminal_id: &str,
        text: &str,
        key: &str,
    ) -> Result<(), TerminalOperationError> {
        let resolved = self
            .resolve_terminal(terminal_id)
            .await
            .map_err(operation_error_for_terminal)?;
        let terminal = self
            .connect_terminal(false, Some(terminal_id))
            .await
            .map_err(operation_error_for_terminal)?;
        async {
            let pane = pane_for_binding(&terminal, &resolved).await?;
            pane.send_text(text.to_string()).await?;
            pane.send_key(key.to_string()).await
        }
        .await
        .map_err(|error| operation_error_for_terminal(terminal_error_from_sdk(error, Some(terminal_id))))
    }

    /// 不经 attach 向终端 pane 发送一个 tmux 按键名（管理通道）。
    pub async fn send_key(
        &self,
        terminal_id: &str,
        key: &str,
    ) -> Result<(), TerminalOperationError> {
        let resolved = self
            .resolve_terminal(terminal_id)
            .await
            .map_err(operation_error_for_terminal)?;
        let terminal = self
            .connect_terminal(false, Some(terminal_id))
            .await
            .map_err(operation_error_for_terminal)?;
        async {
            pane_for_binding(&terminal, &resolved)
                .await?
                .send_key(key.to_string())
                .await
        }
        .await
        .map_err(|error| operation_error_for_terminal(terminal_error_from_sdk(error, Some(terminal_id))))
    }

    fn attached_command_sender(
        &self,
        terminal_id: &str,
        client_id: &str,
    ) -> Result<mpsc::Sender<AttachCommand>, TerminalOperationError> {
        let sessions = self.inner.sessions.lock().expect("terminal index lock");
        let record = sessions
            .get(terminal_id)
            .ok_or(TerminalErrorCode::TerminalNotFound)?;
        let subscriber = record
            .subscribers
            .get(client_id)
            .ok_or(TerminalErrorCode::TerminalTransportDisconnected)?;
        Ok(subscriber.cmd_tx.clone())
    }

    fn attached_pace(
        &self,
        terminal_id: &str,
        client_id: &str,
    ) -> Result<AttachPace, TerminalOperationError> {
        let sessions = self.inner.sessions.lock().expect("terminal index lock");
        let record = sessions
            .get(terminal_id)
            .ok_or(TerminalErrorCode::TerminalNotFound)?;
        let subscriber = record
            .subscribers
            .get(client_id)
            .ok_or(TerminalErrorCode::TerminalTransportDisconnected)?;
        Ok(subscriber.pace.clone())
    }

    /// 页面报告这一次 attach 的终端是否在显示：隐藏时宿主放慢发包，转为可见立即补发。
    pub fn set_attached_visible(
        &self,
        terminal_id: &str,
        client_id: &str,
        visible: bool,
    ) -> Result<(), TerminalOperationError> {
        let pace = self.attached_pace(terminal_id, client_id)?;
        pace.set_visible(visible);
        Ok(())
    }

    /// 向已附着终端有序写入字节，顺序与幂等去重由本 attachment 的 actor 保证。
    pub async fn write_attached(
        &self,
        terminal_id: &str,
        client_id: &str,
        input_sequence: u64,
        data: &[u8],
    ) -> Result<u64, TerminalOperationError> {
        let cmd_tx = self.attached_command_sender(terminal_id, client_id)?;
        let (reply, rx) = oneshot::channel();
        dispatch_attach_command(
            &cmd_tx,
            AttachCommand::Write {
                input_sequence,
                text: input_text(data),
                reply,
            },
        )?;
        rx.await
            .unwrap_or_else(|_| Err(TerminalErrorCode::TerminalTransportDisconnected.into()))
    }

    /// 向已附着终端有序发送命名按键。
    pub async fn send_attached_key(
        &self,
        terminal_id: &str,
        client_id: &str,
        input_sequence: u64,
        key: &str,
    ) -> Result<u64, TerminalOperationError> {
        let cmd_tx = self.attached_command_sender(terminal_id, client_id)?;
        let (reply, rx) = oneshot::channel();
        dispatch_attach_command(
            &cmd_tx,
            AttachCommand::Key {
                input_sequence,
                key: key.to_string(),
                reply,
            },
        )?;
        rx.await
            .unwrap_or_else(|_| Err(TerminalErrorCode::TerminalTransportDisconnected.into()))
    }

    /// 有序调整已附着终端的窗口尺寸并返回当前快照。
    pub async fn resize_attached(
        &self,
        terminal_id: &str,
        client_id: &str,
        input_sequence: u64,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSnapshot, TerminalOperationError> {
        let cmd_tx = self.attached_command_sender(terminal_id, client_id)?;
        let (reply, rx) = oneshot::channel();
        dispatch_attach_command(
            &cmd_tx,
            AttachCommand::Resize {
                input_sequence,
                cols,
                rows,
                reply,
            },
        )?;
        rx.await
            .unwrap_or_else(|_| Err(TerminalErrorCode::TerminalTransportDisconnected.into()))
    }

    /// 返回该客户端已确认的最大输入序号。
    pub fn accepted_input_sequence(
        &self,
        terminal_id: &str,
        client_id: &str,
    ) -> Result<u64, TerminalOperationError> {
        let sessions = self.inner.sessions.lock().expect("terminal index lock");
        let record = sessions
            .get(terminal_id)
            .ok_or(TerminalErrorCode::TerminalNotFound)?;
        Ok(record.input_sequences.get(client_id).copied().unwrap_or(0))
    }
}

fn dispatch_attach_command(
    cmd_tx: &mpsc::Sender<AttachCommand>,
    cmd: AttachCommand,
) -> Result<(), TerminalOperationError> {
    cmd_tx.try_send(cmd).map_err(|error| match error {
        mpsc::error::TrySendError::Full(_) => TerminalErrorCode::InputBackpressure.into(),
        mpsc::error::TrySendError::Closed(_) => {
            TerminalErrorCode::TerminalTransportDisconnected.into()
        }
    })
}
