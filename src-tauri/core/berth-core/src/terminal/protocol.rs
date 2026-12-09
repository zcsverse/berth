use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalStatus {
    Running,
    Exited,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    pub terminal_id: String,
    pub backend_instance_id: String,
    pub sequence: u64,
    pub rows: u16,
    pub cols: u16,
    #[serde(rename = "ansiBase64", with = "base64_bytes")]
    pub ansi: Vec<u8>,
    pub history_truncated: bool,
    pub status: TerminalStatus,
    pub exit_code: Option<i32>,
    pub exited_at: Option<DateTime<Utc>>,
    pub last_known_cwd: Option<String>,
    /// daemon 当前保留的总历史行数（不含可见视口）；老版本宿主不返回此字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_total_lines: Option<u64>,
    /// 本次快照已包含的历史行数；小于 `history_total_lines` 时前端可按页懒加载更早历史。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_included_lines: Option<u64>,
    /// 命中 `since_seq` 断点续传时设为客户端传入的水位；此时 `ansi` 为空，仅回放增量字节流。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resumed_from_seq: Option<u64>,
}

/// `terminal_attach_channel` 的向后兼容附加选项：老客户端不传时保持完整快照行为。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TerminalAttachOptions {
    /// 首屏优先模式：仅下发当前可见视口与 1 屏上下文，历史 scrollback 按需分页加载。
    pub viewport_only: bool,
    /// 断点续传水位：仍在服务端输出环内时仅补发缺失字节流，溢出则自动回退快照。
    pub since_seq: Option<u64>,
    /// 客户端上次附着的 `backend_instance_id`，用于校验未发生宿主重启。
    pub since_backend_instance_id: Option<String>,
}

/// 历史 scrollback 按页查询结果（`terminal_capture_history`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalHistoryPage {
    pub terminal_id: String,
    #[serde(rename = "ansiBase64", with = "base64_bytes")]
    pub ansi: Vec<u8>,
    pub lines_returned: u64,
    pub total_history_lines: u64,
    pub next_before_offset: u64,
    pub has_more: bool,
}

mod base64_bytes {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let encoded = String::deserialize(deserializer)?;
        STANDARD.decode(encoded).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TerminalStreamEvent {
    Output {
        terminal_id: String,
        sequence: u64,
        data: Vec<u8>,
    },
    StatusChanged {
        terminal_id: String,
        sequence: u64,
        status: TerminalStatus,
        exit_code: Option<i32>,
        exited_at: Option<DateTime<Utc>>,
    },
    HistoryTruncated {
        terminal_id: String,
        sequence: u64,
    },
    Removed {
        terminal_id: String,
        sequence: u64,
    },
    ResizeAck {
        terminal_id: String,
        sequence: u64,
        rows: u16,
        cols: u16,
    },
}

impl TerminalStreamEvent {
    pub fn sequence(&self) -> Option<u64> {
        match self {
            Self::Output { sequence, .. }
            | Self::StatusChanged { sequence, .. }
            | Self::HistoryTruncated { sequence, .. }
            | Self::Removed { sequence, .. }
            | Self::ResizeAck { sequence, .. } => Some(*sequence),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubscriberControl {
    Attached { sequence: u64 },
    ResyncRequired { sequence: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalResume {
    Snapshot,
    Replay {
        events: Vec<TerminalStreamEvent>,
        through_sequence: u64,
    },
}

/// 这一次 attach 的发包节奏依据：最近一次用户输入的时刻，以及页面是否正在显示这个终端。
/// 宿主据此让输入后的回显立即发给页面，可见终端按节拍合包，隐藏终端放慢；
/// 输入到达或终端变为可见时唤醒正在等节拍的发送循环。
#[derive(Debug, Clone, Default)]
pub struct AttachPace(Arc<AttachPaceInner>);

#[derive(Debug, Default)]
struct AttachPaceInner {
    /// 进程内单调毫秒 + 1；0 表示还没有输入。
    at_ms: AtomicU64,
    /// 页面报告这个终端没有显示；默认可见，没上报过的页面行为不变。
    hidden: AtomicBool,
    notify: tokio::sync::Notify,
}

fn monotonic_ms() -> u64 {
    static BASE: OnceLock<Instant> = OnceLock::new();
    BASE.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1
}

impl AttachPace {
    pub fn mark_input(&self) {
        self.0.at_ms.store(monotonic_ms(), Ordering::Relaxed);
        self.0.notify.notify_waiters();
    }

    /// `window` 内收到过输入。
    pub fn input_within(&self, window: Duration) -> bool {
        let at = self.0.at_ms.load(Ordering::Relaxed);
        at != 0 && monotonic_ms().saturating_sub(at) <= window.as_millis() as u64
    }

    pub fn set_visible(&self, visible: bool) {
        let was_hidden = self.0.hidden.swap(!visible, Ordering::Relaxed);
        // 可见性发生翻转时唤醒发送循环：切回可见立即补发，切隐藏立即停发。
        if was_hidden == visible {
            self.0.notify.notify_waiters();
        }
    }

    pub fn is_hidden(&self) -> bool {
        self.0.hidden.load(Ordering::Relaxed)
    }

    /// 等到下一次输入或转为可见。
    pub async fn changed(&self) {
        self.0.notify.notified().await
    }
}

pub struct TerminalAttachment {
    pub snapshot: TerminalSnapshot,
    pub resume: TerminalResume,
    pub data_rx: tokio::sync::mpsc::Receiver<TerminalStreamEvent>,
    pub control_rx: tokio::sync::watch::Receiver<SubscriberControl>,
    /// 这一次 attach 的身份（也是它的 worker 停止信号），见 `detach_attachment`。
    pub stop: Arc<CancellationToken>,
    pub pace: AttachPace,
}

#[cfg(test)]
mod tests {
    use super::{TerminalSnapshot, TerminalStatus};

    #[test]
    fn snapshot_keeps_raw_bytes_but_serializes_base64_at_json_boundary() {
        let snapshot = TerminalSnapshot {
            terminal_id: "terminal-1".into(),
            backend_instance_id: "backend-1".into(),
            sequence: 7,
            rows: 24,
            cols: 80,
            ansi: vec![0, 0x1b, 0xff],
            history_truncated: false,
            status: TerminalStatus::Running,
            exit_code: None,
            exited_at: None,
            last_known_cwd: Some("/tmp".into()),
            history_total_lines: None,
            history_included_lines: None,
            resumed_from_seq: None,
        };

        let value = serde_json::to_value(&snapshot).expect("serialize snapshot");
        assert_eq!(value["ansiBase64"], "ABv/");
        assert!(value.get("ansi").is_none());

        let decoded: TerminalSnapshot =
            serde_json::from_value(value).expect("deserialize snapshot");
        assert_eq!(decoded.ansi, snapshot.ansi);
    }
}
