//! 给 xterm 重绘 pane 用的快照：捕获内容、备用屏、终端模式与光标，拼成一段可直接回放的字节。
//! GUI 接入终端与远端节点接入终端共用这一份。

use berth_term_proto::TerminalError as ProtocolError;

use crate::error::TerminalError;
use crate::handles::{Pane, PaneCapture, PaneCaptureBuilder};
use crate::snapshot::PaneSnapshot;
use crate::types::TerminalSizeSpec;

const SNAPSHOT_STABILITY_ATTEMPTS: usize = 3;

/// 可回放的 pane 画面。
#[derive(Debug, Clone)]
pub struct PanePaint {
    /// 回放到刚 reset 的 xterm 上即得到当前画面。
    pub ansi: Vec<u8>,
    /// 捕获与输出环水位在 daemon 同一临界区内取得：之后的直播输出从这里接上。
    pub output_sequence: u64,
    /// 画面尺寸（结构化快照给出时以它为准）。
    pub size: TerminalSizeSpec,
    /// daemon 当前保留的总历史行数（不含可见区）。
    pub history_total_lines: u64,
    /// 本次快照已包含的历史行数；小于 `history_total_lines` 时可按页懒加载更早历史。
    pub history_included_lines: u64,
}

/// 按页捕获的历史 scrollback 片段（用于首屏优先附着后的向上滚动懒加载）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaneHistoryPage {
    /// 已规范化换行且带 `\x1b[0m` 样式重置前缀的 ANSI 历史行（不含末尾多余换行）。
    pub ansi: Vec<u8>,
    /// 捕获时的 daemon 输出环水位。
    pub output_sequence: u64,
    /// 本页实际返回的历史行数。
    pub lines_returned: u64,
    /// daemon 当前保留的总历史行数。
    pub total_history_lines: u64,
    /// 下一页向上拉取应传入的 `before_offset`。
    pub next_before_offset: u64,
    /// 是否仍有更早的历史行未加载。
    pub has_more: bool,
}

impl Pane {
    /// 完整重绘：画面 + 终端模式 + 光标。`history` 为真时带上 daemon 保留的全部历史
    /// （接入 / 重同步）；为假时只有可视区（远端接入，历史按需拉）。
    pub async fn paint(
        &self,
        size: TerminalSizeSpec,
        history: bool,
    ) -> Result<PanePaint, TerminalError> {
        let (screen, cursor) = capture_with_cursor_witness(self, size, history).await?;
        let size = cursor
            .as_ref()
            .filter(|snapshot| snapshot.cols > 0 && snapshot.rows > 0)
            .map(|snapshot| TerminalSizeSpec::new(snapshot.cols, snapshot.rows))
            .unwrap_or(size);
        let mut ansi = screen.ansi;
        if let Some(snapshot) = cursor.as_ref() {
            append_cursor_restore(&mut ansi, snapshot);
        }
        Ok(PanePaint {
            ansi,
            output_sequence: screen.output_sequence,
            size,
            history_total_lines: screen.history_total_lines,
            history_included_lines: screen.history_included_lines,
        })
    }

    /// 按页向前捕获历史 scrollback：`before_offset` 为距离可见区顶部已加载的历史行数，
    /// `limit` 为本次最多拉取的行数。返回的 ANSI 带 `\x1b[0m` 重置前缀，保证拼接不串色。
    pub async fn capture_history_page(
        &self,
        before_offset: u64,
        limit: u32,
    ) -> Result<PaneHistoryPage, TerminalError> {
        let modes = query_terminal_modes(self).await?;
        let history_size = modes.history_size;
        let Some((start_line, end_line, take)) =
            compute_history_page_range(history_size, before_offset, limit)
        else {
            return Ok(PaneHistoryPage {
                ansi: Vec::new(),
                output_sequence: 0,
                lines_returned: 0,
                total_history_lines: history_size,
                next_before_offset: before_offset.min(history_size),
                has_more: false,
            });
        };
        let capture = styled_capture(self.capture_pane().start(start_line).end(end_line))
            .join_wrapped(true)
            .await?;
        let ansi = format_history_page_ansi(capture.stdout);
        let next_before_offset = before_offset.saturating_add(take).min(history_size);
        Ok(PaneHistoryPage {
            ansi,
            output_sequence: capture.output_sequence,
            lines_returned: take,
            total_history_lines: history_size,
            next_before_offset,
            has_more: next_before_offset < history_size,
        })
    }

    /// 只有可视区内容、不带模式与光标（GUI 改尺寸的确认快照，不用来重绘）。
    pub async fn paint_rows(&self, size: TerminalSizeSpec) -> Result<PanePaint, TerminalError> {
        let capture = capture_pane_for_snapshot(self, size, false).await?;
        Ok(PanePaint {
            ansi: normalize_snapshot_line_endings_for_xterm(capture.stdout),
            output_sequence: capture.output_sequence,
            size,
            history_total_lines: 0,
            history_included_lines: 0,
        })
    }
}

async fn capture_pane_for_snapshot(
    pane: &Pane,
    size: TerminalSizeSpec,
    include_history: bool,
) -> Result<PaneCapture, TerminalError> {
    let mut capture = pane.capture_pane();
    if include_history {
        // Berth terminal is the authoritative terminal state. Attach/resync snapshots
        // must include all history that Berth terminal still retains, not just the
        // visible rows; otherwise a later xterm reset silently turns a
        // recoverable stream gap into apparent scrollback loss. The `-S -
        // -E -` form is Berth terminal's absolute capture range and is resolved
        // atomically with `output_sequence`.
        capture = capture.start_absolute(0).end_absolute(0);
    } else {
        // 首屏优先模式：只捕获当前可见视口 + 上方至多 1 屏历史上下文，不设 end 以覆盖完整可见区。
        capture = capture.start(-(i64::from(size.rows.max(1))));
    }
    // 软换行按逻辑行回传：xterm 已切到快照列宽，会以同一宽度重新折行并标 isWrapped，
    // 之后改宽度才能正确重排；硬换行会把长行永久切碎。
    // 边界（恰好满列、满列后接宽字符）见 berth-term-engine `joined_snapshot_replays_*`。
    styled_capture(capture).join_wrapped(true).await
}

async fn capture_with_cursor_witness(
    pane: &Pane,
    size: TerminalSizeSpec,
    history: bool,
) -> Result<(ScreenCapture, Option<PaneSnapshot>), TerminalError> {
    // Older/remote daemons may not expose the structured snapshot endpoint.
    // In that case keep the existing capture behavior rather than making
    // attach unavailable just because cursor restoration is an enhancement.
    let mut before = match pane.snapshot().await {
        Ok(snapshot) => snapshot,
        Err(error) if is_expired_pane_binding(&error) => return Err(error),
        Err(_) => return Ok((capture_screen(pane, size, history).await?, None)),
    };
    let mut last_capture = None;

    for _ in 0..SNAPSHOT_STABILITY_ATTEMPTS {
        let capture = capture_screen(pane, size, history).await?;
        let after = match pane.snapshot().await {
            Ok(snapshot) => snapshot,
            Err(error) if is_expired_pane_binding(&error) => return Err(error),
            Err(_) => return Ok((capture, None)),
        };
        if before.revision != 0
            && before.revision == after.revision
            && after.cols > 0
            && after.rows > 0
        {
            return Ok((capture, Some(after)));
        }
        last_capture = Some(capture);
        before = after;
    }

    // A continuously updating TUI may never provide a quiet pair of
    // structured snapshots. Preserve attach availability and fall back to
    // the old bytes-only paint instead of applying a cursor from a different
    // revision to the captured grid.
    Ok((
        last_capture.expect("stability loop always captures at least once"),
        None,
    ))
}

/// Snapshot body ready for xterm: rows, then the modes the app has enabled.
struct ScreenCapture {
    ansi: Vec<u8>,
    output_sequence: u64,
    history_total_lines: u64,
    history_included_lines: u64,
}

/// Terminal state that `capture-pane` text does not carry: without it a
/// resync paints a full-screen app into the normal buffer and the wheel,
/// cursor keys and paste stop reaching the app (research D3).
const TERMINAL_MODES_FORMAT: &str = "#{alternate_on}|#{mouse_standard_flag}|#{mouse_button_flag}|#{mouse_all_flag}|#{mouse_sgr_flag}|#{mouse_utf8_flag}|#{bracket_paste_flag}|#{keypad_cursor_flag}|#{keypad_flag}|#{history_size}";

#[derive(Debug)]
struct TerminalModes {
    alternate: bool,
    history_size: u64,
    /// Re-enables every active mode on the freshly reset xterm.
    restore: Vec<u8>,
}

async fn query_terminal_modes(pane: &Pane) -> Result<TerminalModes, TerminalError> {
    match pane.display(TERMINAL_MODES_FORMAT).await {
        Ok(line) => Ok(parse_terminal_modes(line.as_deref().unwrap_or(""))),
        Err(error) if is_expired_pane_binding(&error) => Err(error),
        Err(_) => Ok(parse_terminal_modes("")),
    }
}

fn parse_terminal_modes(line: &str) -> TerminalModes {
    let fields: Vec<&str> = line.split('|').collect();
    let on = |index: usize| fields.get(index).is_some_and(|value| *value == "1");
    let mut restore = Vec::new();
    // xterm tracks one mouse level; the widest active one wins.
    if on(3) {
        restore.extend_from_slice(b"\x1b[?1003h");
    } else if on(2) {
        restore.extend_from_slice(b"\x1b[?1002h");
    } else if on(1) {
        restore.extend_from_slice(b"\x1b[?1000h");
    }
    if on(4) {
        restore.extend_from_slice(b"\x1b[?1006h");
    }
    if on(5) {
        restore.extend_from_slice(b"\x1b[?1005h");
    }
    // Daemons that cannot answer keep the previous default: paste stays wrapped.
    if fields.get(6).is_none_or(|value| *value != "0") {
        restore.extend_from_slice(b"\x1b[?2004h");
    }
    if on(7) {
        restore.extend_from_slice(b"\x1b[?1h");
    }
    if on(8) {
        restore.extend_from_slice(b"\x1b=");
    }
    TerminalModes {
        alternate: on(0),
        history_size: fields
            .get(9)
            .and_then(|value| value.parse().ok())
            .unwrap_or(0),
        restore,
    }
}

/// What a freshly reset xterm must replay to show the pane as it is now.
async fn capture_screen(
    pane: &Pane,
    size: TerminalSizeSpec,
    history: bool,
) -> Result<ScreenCapture, TerminalError> {
    let modes = query_terminal_modes(pane).await?;
    if modes.alternate {
        for _ in 0..SNAPSHOT_STABILITY_ATTEMPTS {
            if let Some(screen) = capture_alternate_screen(pane, size, &modes, history).await? {
                return Ok(screen);
            }
        }
        // Output keeps racing the captures: paint the main grid as before.
    }

    let capture = capture_pane_for_snapshot(pane, size, history).await?;
    let mut ansi = normalize_snapshot_line_endings_for_xterm(capture.stdout);
    // capture-pane terminates every rendered row, including the final
    // row. That last separator is a real LF/CRLF movement when replayed
    // by xterm: it scrolls the captured grid once and leaves the visible
    // rows one line below their Berth terminal positions. It is a row delimiter in
    // the capture format, not terminal output that belongs in the paint.
    strip_final_snapshot_line_separator(&mut ansi);
    ansi.extend_from_slice(&modes.restore);
    let history_included_lines = if history {
        modes.history_size
    } else {
        modes.history_size.min(u64::from(size.rows.max(1)))
    };
    Ok(ScreenCapture {
        ansi,
        output_sequence: capture.output_sequence,
        history_total_lines: modes.history_size,
        history_included_lines,
    })
}

/// `None` when output landed between the captures.
async fn capture_alternate_screen(
    pane: &Pane,
    size: TerminalSizeSpec,
    modes: &TerminalModes,
    history: bool,
) -> Result<Option<ScreenCapture>, TerminalError> {
    // tmux layout: the main grid holds the normal history plus the alternate
    // rows; `-a` holds the normal rows saved on entry. Replay the normal
    // screen first so leaving the app restores it, then switch and put each
    // alternate row in place (the app owns that layout; never re-wrap it).
    let rows = i64::from(size.rows.max(1));
    let visible = styled_capture(pane.capture_pane().start(0).end(rows - 1))
        .join_wrapped(false)
        .await?;
    let saved = styled_capture(pane.capture_pane().alternate(true).quiet(true))
        .join_wrapped(true)
        .await?;
    let mut normal = Vec::new();
    if history && modes.history_size > 0 {
        let history = styled_capture(pane.capture_pane().start_absolute(0).end(-1))
            .join_wrapped(true)
            .await?;
        if history.output_sequence != visible.output_sequence {
            return Ok(None);
        }
        normal = history.stdout;
    }
    if saved.output_sequence != visible.output_sequence {
        return Ok(None);
    }
    normal.extend_from_slice(&saved.stdout);
    let mut ansi = normalize_snapshot_line_endings_for_xterm(normal);
    strip_final_snapshot_line_separator(&mut ansi);
    ansi.extend_from_slice(b"\x1b[0m\x1b[?1049h");
    for (row, line) in visible
        .stdout
        .split(|byte| *byte == b'\n')
        .take(size.rows.max(1).into())
        .enumerate()
    {
        ansi.extend_from_slice(format!("\x1b[{};1H", row + 1).as_bytes());
        ansi.extend_from_slice(line);
    }
    ansi.extend_from_slice(&modes.restore);
    Ok(Some(ScreenCapture {
        ansi,
        output_sequence: visible.output_sequence,
        history_total_lines: modes.history_size,
        history_included_lines: if history { modes.history_size } else { 0 },
    }))
}

fn styled_capture(capture: PaneCaptureBuilder<'_>) -> PaneCaptureBuilder<'_> {
    capture
        .escape_ansi(true)
        .preserve_trailing_spaces(true)
        .do_not_trim_spaces(true)
}

/// Appends only state that is not represented by `capture-pane` text.
///
/// The explicit position is intentionally emitted after all captured rows.
/// It is what makes the subsequent live byte stream start at Berth terminal's real
/// cursor instead of at the final blank row. The reset also prevents the
/// final cell's SGR state from leaking into the first live event.
fn is_expired_pane_binding(error: &TerminalError) -> bool {
    matches!(
        error,
        TerminalError::Protocol {
            source: ProtocolError::PaneBindingInvalid { .. },
            ..
        }
    )
}

fn append_cursor_restore(bytes: &mut Vec<u8>, snapshot: &PaneSnapshot) {
    let rows = snapshot.rows.max(1);
    let cols = snapshot.cols.max(1);
    let row = snapshot.cursor.row.min(rows.saturating_sub(1)) + 1;
    let col = snapshot.cursor.col.min(cols.saturating_sub(1)) + 1;

    bytes.extend_from_slice(b"\x1b[0m");
    if (1..=6).contains(&snapshot.cursor.style) {
        bytes.extend_from_slice(format!("\x1b[{} q", snapshot.cursor.style).as_bytes());
    }
    bytes.extend_from_slice(format!("\x1b[{row};{col}H").as_bytes());
    bytes.extend_from_slice(if snapshot.cursor.visible {
        b"\x1b[?25h"
    } else {
        b"\x1b[?25l"
    });
}

/// Berth terminal `capture-pane -p` separates screen rows with LF only. LF is a vertical
/// movement in a VT terminal and does not return the cursor to column zero, so
/// snapshots need CRLF row separators before xterm paints them.
pub fn normalize_snapshot_line_endings_for_xterm(bytes: Vec<u8>) -> Vec<u8> {
    let bare_lf_count = bytes
        .iter()
        .enumerate()
        .filter(|(index, byte)| **byte == b'\n' && (*index == 0 || bytes[*index - 1] != b'\r'))
        .count();
    if bare_lf_count == 0 {
        return bytes;
    }

    let mut normalized = Vec::with_capacity(bytes.len().saturating_add(bare_lf_count));
    let mut previous = None;
    for byte in bytes {
        if byte == b'\n' && previous != Some(b'\r') {
            normalized.push(b'\r');
        }
        normalized.push(byte);
        previous = Some(byte);
    }
    normalized
}

/// 计算历史分页对应的 tmux `capture-pane` 相对行号区间 `(start, end, take)`。
/// `before_offset` 为已加载的距可见区顶部的历史行数；区间为空时返回 `None`。
fn compute_history_page_range(
    history_size: u64,
    before_offset: u64,
    limit: u32,
) -> Option<(i64, i64, u64)> {
    if limit == 0 || before_offset >= history_size {
        return None;
    }
    let available = history_size - before_offset;
    let take = available.min(u64::from(limit));
    let end_abs = before_offset.checked_add(1)?;
    let start_abs = before_offset.checked_add(take)?;
    let end_line = -i64::try_from(end_abs).ok()?;
    let start_line = -i64::try_from(start_abs).ok()?;
    Some((start_line, end_line, take))
}

/// 规范化历史页 ANSI：转换 CRLF、去掉末尾分隔符，并在非空内容前加 `\x1b[0m` 避免样式串色。
fn format_history_page_ansi(raw: Vec<u8>) -> Vec<u8> {
    let mut ansi = normalize_snapshot_line_endings_for_xterm(raw);
    strip_final_snapshot_line_separator(&mut ansi);
    if ansi.is_empty() {
        return ansi;
    }
    let mut prefixed = Vec::with_capacity(4 + ansi.len());
    prefixed.extend_from_slice(b"\x1b[0m");
    prefixed.extend_from_slice(&ansi);
    prefixed
}

/// Removes the row separator emitted after the final line of a painted
/// `capture-pane` snapshot.
fn strip_final_snapshot_line_separator(bytes: &mut Vec<u8>) {
    if bytes.ends_with(b"\r\n") {
        bytes.truncate(bytes.len().saturating_sub(2));
    } else if bytes.ends_with(b"\n") {
        bytes.truncate(bytes.len().saturating_sub(1));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        append_cursor_restore, compute_history_page_range, format_history_page_ansi,
        parse_terminal_modes, strip_final_snapshot_line_separator,
    };
    use crate::snapshot::{PaneCursor, PaneSnapshot};

    fn snapshot(rows: u16, cols: u16, cursor: PaneCursor) -> PaneSnapshot {
        PaneSnapshot {
            rows,
            cols,
            cursor,
            ..PaneSnapshot::default()
        }
    }

    #[test]
    fn full_screen_app_modes_are_restored_after_reset() {
        // Cline-like TUI: alternate screen, any-event SGR mouse, paste, DECCKM.
        let modes = parse_terminal_modes("1|1|1|1|1|0|1|1|0|42");
        assert!(modes.alternate);
        assert_eq!(modes.history_size, 42);
        assert_eq!(modes.restore, b"\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?1h");
    }

    #[test]
    fn modes_the_app_turned_off_stay_off() {
        let modes = parse_terminal_modes("0|0|0|0|0|0|0|0|0|0");
        assert!(!modes.alternate);
        assert!(modes.restore.is_empty());
    }

    #[test]
    fn unknown_modes_keep_the_previous_paste_default() {
        // Older daemons expand unknown variables to "" or cannot answer at all.
        for line in ["", "||||||||"] {
            let modes = parse_terminal_modes(line);
            assert!(!modes.alternate);
            assert_eq!(modes.restore, b"\x1b[?2004h");
        }
    }

    #[test]
    fn final_capture_separator_is_not_replayed_as_a_terminal_row() {
        let mut bytes = b"first\r\nsecond\r\n".to_vec();
        strip_final_snapshot_line_separator(&mut bytes);
        assert_eq!(bytes, b"first\r\nsecond");
    }

    #[test]
    fn final_capture_separator_preserves_trailing_spaces_in_the_last_row() {
        let mut bytes = b"last row  \r\n".to_vec();
        strip_final_snapshot_line_separator(&mut bytes);
        assert_eq!(bytes, b"last row  ");
    }

    #[test]
    fn cursor_restore_uses_authoritative_position_and_visibility() {
        let mut bytes = b"captured\r\n".to_vec();
        append_cursor_restore(
            &mut bytes,
            &snapshot(24, 80, PaneCursor::new(5, 7, false, 4)),
        );

        assert_eq!(bytes, b"captured\r\n\x1b[0m\x1b[4 q\x1b[6;8H\x1b[?25l");
    }

    #[test]
    fn cursor_restore_clamps_pathological_coordinates_to_the_grid() {
        let mut bytes = Vec::new();
        append_cursor_restore(
            &mut bytes,
            &snapshot(2, 3, PaneCursor::new(u16::MAX, u16::MAX, true, 0)),
        );

        assert_eq!(bytes, b"\x1b[0m\x1b[2;3H\x1b[?25h");
    }

    #[test]
    fn history_page_range_paginates_backwards_from_viewport() {
        // 共 5000 行历史，首屏已包含最近 24 行，向前拉 500 行应为 [-524 ..= -25]
        assert_eq!(compute_history_page_range(5000, 24, 500), Some((-524, -25, 500)));
        // 最后一页不足 500 行时按实际剩余截断
        assert_eq!(compute_history_page_range(100, 80, 500), Some((-100, -81, 20)));
        // 已到顶或 limit 为 0 返回 None
        assert_eq!(compute_history_page_range(100, 100, 500), None);
        assert_eq!(compute_history_page_range(100, 0, 0), None);
    }

    #[test]
    fn history_page_ansi_normalizes_crlf_and_prefixes_sgr_reset() {
        assert_eq!(
            format_history_page_ansi(b"\x1b[31mred\nnext\n".to_vec()),
            b"\x1b[0m\x1b[31mred\r\nnext"
        );
        assert!(format_history_page_ansi(Vec::new()).is_empty());
    }
}
