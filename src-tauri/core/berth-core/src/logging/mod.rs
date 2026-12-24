//! Application diagnostic logging built on `tracing`.
//!
//! One subscriber feeds three sinks: **stderr** (preserves the pre-tracing
//! `eprintln!` behavior for terminal users), a **daily-rotating JSON-lines
//! file** under [`crate::platform::paths::berth_logs_root`], and an **in-memory ring
//! buffer** ([`hub`]) that the Settings → Logs viewer reads and live-tails.
//!
//! - [`init`] wires the subscriber into each of the three binaries and owns
//!   the level-reload / persisted-level machinery.
//! - [`hub`] holds the process-global runtime state (ring buffer, reload
//!   handle, and the event emitter wired in once `AppState` exists).
//! - [`layer`] is the custom `tracing` layer that converts events into
//!   [`hub::LogRecord`]s.

pub mod hub;
pub mod init;
pub mod layer;
pub mod throttle;

use serde::{Deserialize, Serialize};

/// 前端页面上报的消息（主窗口控制台转发、远程页面 `/__berth/log`）里已知无害的，调用方降为 debug。
/// 两个入口共用这一份规则。
pub fn is_benign_page_message(text: &str) -> bool {
    const BENIGN: &[&str] = &[
        // 浏览器的良性提示，不是错误
        "ResizeObserver loop",
        // 页面重载时旧页面发起的 invoke 回调找不到接收方
        "Couldn't find callback id",
        // 页面重载打断在途 IPC，旧壳改用 postMessage
        "IPC custom protocol failed",
        // 开发期热更新；真正的错误另有一条
        "[Fast Refresh]",
    ];
    BENIGN.iter().any(|needle| text.contains(needle))
}

/// 从 `key=123ms` / `key=1` 样式的诊断串里提取无符号整数指标。
fn extract_metric_u64(text: &str, key: &str) -> Option<u64> {
    let prefix = format!("{key}=");
    let rest = text.split(&prefix).nth(1)?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// 判断远端页面经 `/__berth/log` 上报的消息是否属于正常的移动端/网络生命周期事件
/// （如 iOS Safari 息屏/切后台冻结 JS 线程后的唤醒重连、断连排队导致的假慢请求）。
/// 这类事件应路由到 `berth_core::remote::transport` 的 `debug` 层，避免把 `warn` 刷屏。
pub fn is_remote_lifecycle_page_log(text: &str) -> bool {
    if is_benign_page_message(text) {
        return true;
    }
    // 明确切到后台后的断连
    if text.contains(" drop ") && text.contains("visible=false") {
        return true;
    }
    // 移动端息屏/切后台唤醒：事件流静默重启、pong 超时重启、或定时器挂起宽限
    if text.starts_with("events restart: events silent")
        || text.starts_with("events restart: no pong")
        || text.starts_with("commands lag grace")
    {
        return true;
    }
    // 定时器明显被系统冻结（lag >= 5s）后唤醒触发的断连
    if text.contains(" drop ") && extract_metric_u64(text, "lag").is_some_and(|lag| lag >= 5_000) {
        return true;
    }
    // 因重连排队或大块数据传输导致的网络耗时：前端等重连/下载花了数秒，但宿主实际处理耗时 < 500ms
    if text.starts_with("slow ") {
        let reconnects = extract_metric_u64(text, "reconnects").unwrap_or(0);
        let host_ms = extract_metric_u64(text, "host").unwrap_or(u64::MAX);
        let down_bytes = extract_metric_u64(text, "down").unwrap_or(0);
        if host_ms < 500 && (reconnects > 0 || down_bytes >= 65_536) {
            return true;
        }
        // 大半时间在等断线恢复：断线本身已由 drop / reconnected 记过；宿主快、也没在等线路却慢的才留 warn
        let total = extract_metric_u64(text, "total").unwrap_or(0);
        let wait = extract_metric_u64(text, "wait").unwrap_or(0);
        if host_ms < 500 && wait * 2 >= total {
            return true;
        }
    }
    false
}

/// 远程页面连接、掉线、重连、慢命令的 target：照常写进日志文件，不在终端显示；
/// 由 `berth doctor --trace` 列出（解析在 berth-cli `doctor/remote.rs`）。
pub const REMOTE_PAGE_TARGET: &str = "berth_core::remote::page";

/// 页面上报的是线路状况（掉线、重连、备用连接、慢命令），不是页面自己的错误。
pub fn is_remote_line_page_log(text: &str) -> bool {
    if text.starts_with("slow ") {
        return true;
    }
    let mut words = text.split(' ');
    let line = words.next().unwrap_or_default();
    (matches!(line, "commands" | "events" | "events-ws") || line.starts_with("/__berth/"))
        && matches!(words.next(), Some("drop" | "hedge" | "reconnected" | "line"))
}

/// `app_metadata` KV key under which the persisted [`LogSettings`] live.
pub const LOGGING_LEVEL_KEY: &str = "logging.level";

/// Global side-channel announcing a log-level change so a Logs viewer open in
/// another window / WS client converges. Mirrors the `*-settings://changed`
/// constants in [`crate::event_bridge`]. Payload: [`LogSettings`].
pub const LOG_SETTINGS_CHANGED_EVENT: &str = "log-settings://changed";

/// Per-record append event consumed by the Logs viewer's live tail. Payload:
/// [`hub::LogRecord`]. The broadcaster gates on `receiver_count`, so this costs
/// nothing when no viewer is attached.
pub const LOG_APPENDED_EVENT: &str = "logs://appended";

/// Minimum severity captured by the subscriber.
///
/// `Off` disables capture entirely. Folding "enabled" into a dedicated variant
/// avoids a meaningless `enabled = false, level = Debug` two-axis state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Off,
    Error,
    Warn,
    #[default]
    Info,
    Debug,
    Trace,
}

impl LogLevel {
    /// The `EnvFilter` directive string for this level (`"off"`..`"trace"`).
    pub fn directive(self) -> &'static str {
        match self {
            LogLevel::Off => "off",
            LogLevel::Error => "error",
            LogLevel::Warn => "warn",
            LogLevel::Info => "info",
            LogLevel::Debug => "debug",
            LogLevel::Trace => "trace",
        }
    }

    /// Severity rank for "record is at least this severe" filtering in
    /// `get_recent_logs`. Higher = more severe. Consistent with
    /// [`hub::level_rank`] (which ranks tracing's uppercase level strings).
    pub fn rank(self) -> u8 {
        match self {
            LogLevel::Off => 0,
            LogLevel::Trace => 1,
            LogLevel::Debug => 2,
            LogLevel::Info => 3,
            LogLevel::Warn => 4,
            LogLevel::Error => 5,
        }
    }
}

/// A per-target level override, e.g. `berth_lib::acp` at `Debug` while the
/// global level stays `Info`. `target` is a `tracing` target (a Rust module
/// path); it maps directly to an `EnvFilter` directive `target=level`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TargetDirective {
    pub target: String,
    pub level: LogLevel,
}

/// Persisted logging configuration. Stored as a JSON object (not a bare
/// string) under [`LOGGING_LEVEL_KEY`] so the shape can grow without a
/// migration.
///
/// `targets` is omitted from the serialized form when empty (`skip_serializing_if`)
/// and defaults on read (`serde(default)`), so a pre-existing `{"level":"info"}`
/// value still deserializes and the common case still serializes to that exact
/// shape — no migration needed.
///
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LogSettings {
    pub level: LogLevel,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub targets: Vec<TargetDirective>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_reports_are_told_apart_from_page_errors() {
        for line in [
            "slow launchbar total=5300ms wait=0ms host=11ms",
            "/__berth/term drop close 1006 gen=1 silent=9762ms lag=0ms visible=true attempts=0",
            "events-ws hedge won gen=2 connect=348ms old=stalled",
            "commands reconnected gen=7 after 7574ms attempts=0",
            "commands line offline gen=6",
        ] {
            assert!(is_remote_line_page_log(line), "{line}");
        }
        for error in ["error /workspace Mozilla/5.0 null is not an object", "commands failed", ""] {
            assert!(!is_remote_line_page_log(error), "{error}");
        }
    }

    #[test]
    fn remote_lifecycle_page_logs_are_separated_from_actionable_warnings() {
        // 正常移动端息屏/唤醒/重连排队：分流到 transport debug 层
        assert!(is_remote_lifecycle_page_log(
            "events restart: events silent gen=1 attempts=0"
        ));
        assert!(is_remote_lifecycle_page_log(
            "events restart: no pong gen=2 attempts=0"
        ));
        assert!(is_remote_lifecycle_page_log("commands lag grace lag=20405ms"));
        assert!(is_remote_lifecycle_page_log(
            "/__berth/term drop close 1006 gen=1 silent=494003ms lag=492417ms visible=true"
        ));
        assert!(is_remote_lifecycle_page_log(
            "slow get_git_head total=8485ms host=3ms up=40B down=0B lag=0ms reconnects=1"
        ));
        assert!(is_remote_lifecycle_page_log(
            "slow read_local_pdf_range total=3576ms host=0ms up=77B down=262144B lag=0ms reconnects=0"
        ));
        assert!(is_remote_lifecycle_page_log(
            "slow launchbar total=5300ms wait=5200ms host=11ms up=2B down=10B lag=0ms reconnects=0"
        ));

        // 真正需要关注的告警：必须保留 warn
        assert!(!is_remote_lifecycle_page_log(
            "slow read_account_usage total=6720ms host=6637ms up=15B down=2113B lag=0ms reconnects=0"
        ));
        assert!(!is_remote_lifecycle_page_log(
            "slow read_local_pdf_range total=4500ms host=3200ms up=77B down=262144B lag=0ms reconnects=0"
        ));
        assert!(!is_remote_lifecycle_page_log(
            "slow heavy_cmd total=4200ms host=3800ms up=10B down=10B lag=0ms reconnects=1"
        ));
        // 没在等断线、宿主也快，却慢：线路排队 / 重传，要查
        assert!(!is_remote_lifecycle_page_log(
            "slow terminal_list_sessions total=5944ms wait=0ms host=0ms up=2B down=7072B lag=0ms reconnects=0"
        ));
        // 宿主收了连接却不回首帧
        assert!(!is_remote_lifecycle_page_log(
            "/__berth/term drop no hello gen=2 silent=10001ms lag=0ms visible=true attempts=1"
        ));
        assert!(!is_remote_lifecycle_page_log(
            "rejection /workspace TypeError: Cannot read properties of undefined"
        ));
        assert!(!is_remote_lifecycle_page_log(
            "/__berth/term drop close 1006 gen=1 silent=0ms lag=0ms visible=true"
        ));
    }
}
