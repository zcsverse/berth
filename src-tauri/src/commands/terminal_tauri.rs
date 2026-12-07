//! 桌面专属终端命令：依赖 Tauri `Channel` 推流，其余终端命令在 `berth-core`。

use tauri::State;

use crate::app_error::AppCommandError;
use crate::terminal::manager::TerminalManager;
use crate::terminal::packet::TerminalPacketSink;

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn terminal_attach_channel(
    terminal_id: String,
    client_id: String,
    on_output: tauri::ipc::Channel<tauri::ipc::Response>,
    manager: State<'_, TerminalManager>,
) -> Result<crate::terminal::protocol::TerminalSnapshot, AppCommandError> {
    attach_terminal_to_sink(manager.inner(), terminal_id, client_id, ChannelSink(on_output)).await
}

/// 桌面 webview 的 Channel 作为终端输出的去处（trait 在核心，包一层才能实现）。
struct ChannelSink(tauri::ipc::Channel<tauri::ipc::Response>);

impl TerminalPacketSink for ChannelSink {
    async fn send_packet(&mut self, packet: Vec<u8>) -> bool {
        self.0.send(tauri::ipc::Response::new(packet)).is_ok()
    }
}

/// attach 并返回快照；输出包在后台推给 `sink`（见 [`TerminalManager::attach_to_sink`]）。
async fn attach_terminal_to_sink<S: TerminalPacketSink>(
    manager: &TerminalManager,
    terminal_id: String,
    client_id: String,
    sink: S,
) -> Result<crate::terminal::protocol::TerminalSnapshot, AppCommandError> {
    manager
        .attach_to_sink(terminal_id, client_id, sink)
        .await
        .map_err(AppCommandError::from)
}
