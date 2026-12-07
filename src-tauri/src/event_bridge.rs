//! 事件发射在 `berth-core`；这里只补桌面的发射器（Tauri `app.emit`）。

pub use berth_core::event_bridge::*;

/// 桌面宿主（CEF 或无界面 MockRuntime）的发射器：发给 webview，远程页面经 `listen_any` 收到。
#[cfg(feature = "tauri-runtime")]
pub fn tauri<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> EventEmitter {
    use tauri::Emitter;
    EventEmitter::host(move |event, value| {
        let _ = app.emit(event, value);
    })
}
