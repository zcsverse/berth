//! 终端输出包（TV2）的编码与去处：桌面 IPC Channel 与远程浏览器共用同一格式。

/// 终端输出包的去处：桌面窗口的 IPC Channel，或远程浏览器的流式连接（`crate::remote`）。
/// 返回 false 表示对端已断开，推流随即结束并 detach。
pub trait TerminalPacketSink: Send + 'static {
    fn send_packet(&mut self, packet: Vec<u8>) -> impl std::future::Future<Output = bool> + Send;

    /// 两个输出包之间的最小合包间隔；本地桌面按平台区分，远端不受宿主 WebKitGTK 限制。
    fn min_output_interval(&self) -> std::time::Duration {
        LOCAL_OUTPUT_MIN_INTERVAL
    }
}

pub const LOCAL_OUTPUT_PACKET: u8 = 1;
pub const LOCAL_RESYNC_PACKET: u8 = 2;
pub const LOCAL_SNAPSHOT_PACKET: u8 = 3;
pub const LOCAL_RESIZE_ACK_PACKET: u8 = 4;
pub const LOCAL_PACKET_HEADER: [u8; 3] = [b'T', b'V', 2];
pub const LOCAL_PACKET_HEADER_BYTES: usize = 20;
pub const LOCAL_OUTPUT_BATCH_MAX_BYTES: usize = 64 * 1024;
pub const LOCAL_OUTPUT_BATCH_MAX_EVENTS: usize = 32;
/// 本地桌面可见终端两个输出包之间的最短间隔：Linux（WebKitGTK）下 33ms（约 30 FPS）
/// 避免每帧过密占用主线程；其他平台 16ms（约 60 FPS）。
#[cfg(target_os = "linux")]
pub const LOCAL_OUTPUT_MIN_INTERVAL: std::time::Duration =
    std::time::Duration::from_millis(33);
#[cfg(not(target_os = "linux"))]
pub const LOCAL_OUTPUT_MIN_INTERVAL: std::time::Duration =
    std::time::Duration::from_millis(16);
/// 用户输入后这段时间内的输出（回显）不等节拍。
pub const LOCAL_INPUT_ECHO_WINDOW: std::time::Duration =
    std::time::Duration::from_millis(100);

pub fn encode_local_terminal_packet(
    kind: u8,
    sequence_start: u64,
    sequence_end: u64,
    data: &[u8],
) -> Vec<u8> {
    let mut packet = Vec::with_capacity(LOCAL_PACKET_HEADER_BYTES + data.len());
    packet.extend_from_slice(&LOCAL_PACKET_HEADER);
    packet.push(kind);
    packet.extend_from_slice(&sequence_start.to_be_bytes());
    packet.extend_from_slice(&sequence_end.to_be_bytes());
    packet.extend_from_slice(data);
    packet
}

/// 编码流内 Snapshot 帧（kind = 3）：`u32 BE meta_len + JSON 元数据 + 原始 ANSI 字节`，无 base64 膨胀。
pub fn encode_local_snapshot_packet(
    snapshot: &crate::terminal::protocol::TerminalSnapshot,
) -> Result<Vec<u8>, serde_json::Error> {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SnapshotMeta<'a> {
        terminal_id: &'a str,
        backend_instance_id: &'a str,
        rows: u16,
        cols: u16,
        history_truncated: bool,
        status: crate::terminal::protocol::TerminalStatus,
        exit_code: Option<i32>,
        exited_at: Option<chrono::DateTime<chrono::Utc>>,
        last_known_cwd: Option<&'a str>,
    }

    let meta = serde_json::to_vec(&SnapshotMeta {
        terminal_id: &snapshot.terminal_id,
        backend_instance_id: &snapshot.backend_instance_id,
        rows: snapshot.rows,
        cols: snapshot.cols,
        history_truncated: snapshot.history_truncated,
        status: snapshot.status,
        exit_code: snapshot.exit_code,
        exited_at: snapshot.exited_at,
        last_known_cwd: snapshot.last_known_cwd.as_deref(),
    })?;
    let payload_len = 4 + meta.len() + snapshot.ansi.len();
    let mut packet = Vec::with_capacity(LOCAL_PACKET_HEADER_BYTES + payload_len);
    packet.extend_from_slice(&LOCAL_PACKET_HEADER);
    packet.push(LOCAL_SNAPSHOT_PACKET);
    packet.extend_from_slice(&snapshot.sequence.to_be_bytes());
    packet.extend_from_slice(&snapshot.sequence.to_be_bytes());
    packet.extend_from_slice(&(meta.len() as u32).to_be_bytes());
    packet.extend_from_slice(&meta);
    packet.extend_from_slice(&snapshot.ansi);
    Ok(packet)
}

/// 编码流内 ResizeAck 帧（kind = 4）：4 字节大端 `rows + cols`。
pub fn encode_local_resize_ack_packet(sequence: u64, rows: u16, cols: u16) -> Vec<u8> {
    let mut payload = [0u8; 4];
    payload[0..2].copy_from_slice(&rows.to_be_bytes());
    payload[2..4].copy_from_slice(&cols.to_be_bytes());
    encode_local_terminal_packet(LOCAL_RESIZE_ACK_PACKET, sequence, sequence, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_encoding_has_magic_version_kind_sequence_range_and_raw_payload() {
        assert_eq!(
            encode_local_terminal_packet(LOCAL_OUTPUT_PACKET, 40, 42, &[0xe4, 0xb8, 0xad]),
            [
                b'T',
                b'V',
                2,
                LOCAL_OUTPUT_PACKET,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                40,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                42,
                0xe4,
                0xb8,
                0xad,
            ]
        );
    }
}
