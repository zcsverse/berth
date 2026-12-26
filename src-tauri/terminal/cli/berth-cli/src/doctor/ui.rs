//! 用户眼前的窗口：截图与最近操作。数据由宿主的 `ui.inspect` 给出，这里只排版。

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use chrono::{DateTime, FixedOffset, Utc};
use serde::{Deserialize, Serialize};

/// 文字输出里最多列几行操作，完整的在 `--json`。
const MAX_ACTIONS: usize = 40;
/// 顺利完成的命令这么久才列，快的由 trace 的 `find` 列。
const SLOW_MS: f64 = 1000.0;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Screen {
    logs_dir: Option<PathBuf>,
    /// 开发实例跑的是哪份源码；正式版和旧版没有。
    #[serde(skip_serializing_if = "Option::is_none")]
    source_dir: Option<PathBuf>,
    /// 只有本人能读的 PNG。
    screenshot: Option<PathBuf>,
    screenshot_error: Option<String>,
    page: Option<Page>,
    /// 页面回话了，但自己出错。
    #[serde(skip_serializing_if = "Option::is_none")]
    page_error: Option<String>,
    /// 问不到窗口的原因。
    error: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Page {
    desktop: bool,
    now: i64,
    utc_offset_minutes: i32,
    viewport: [f64; 2],
    visible: bool,
    /// 焦点所在的标签。
    view: String,
    /// 同时看得见的各栏；旧页面没有，只有 `view`。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    panes: Vec<Pane>,
    /// 侧栏的视图，收起时为空。
    sidebar: Option<String>,
    timeline: Vec<Action>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Pane {
    pane: String,
    shows: String,
    focused: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Action {
    pub(super) at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    until: Option<i64>,
    pub(super) kind: String,
    pub(super) text: String,
    /// 调用编号，与宿主日志里的一致；旧页面没有。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) call: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) failed: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) count: Option<u32>,
}

pub(super) async fn look(gui: Option<OsString>, screenshot: bool) -> Screen {
    let asked = tokio::task::spawn_blocking(move || crate::gui_client::ui_inspect(gui.as_ref(), screenshot)).await;
    let failed = |error: String| Screen { error: Some(error), ..Screen::default() };
    match asked {
        Ok(Ok(value)) => serde_json::from_value(value).unwrap_or_else(|error| failed(error.to_string())),
        Ok(Err(error)) if error.exit_code == crate::EXIT_INCOMPATIBLE => {
            failed("the running Berth is too old to show its window; update or restart it".to_owned())
        }
        Ok(Err(error)) => failed(error.message),
        Err(error) => failed(error.to_string()),
    }
}

fn clock(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default().format("%H:%M:%SZ").to_string()
}

pub(super) fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Action {
    fn render(&self) -> String {
        let mut out = one_line(&self.text);
        if let Some(count) = self.count {
            out += &format!(" ×{count}");
        }
        let ms = self.ms.unwrap_or_default();
        if self.pending {
            out += &format!(" STILL RUNNING after {ms}ms");
        } else if let Some(code) = &self.failed {
            out += &format!(" FAILED {} {ms}ms", one_line(code));
        } else if self.ms.is_some() {
            out += &format!(" {ms}ms");
        }
        if let Some(until) = self.until {
            out += &format!(" (until {})", clock(until));
        }
        out
    }

    fn is_routine(&self) -> bool {
        self.kind == "command" && !self.pending && self.failed.is_none() && self.ms.unwrap_or_default() < SLOW_MS
    }
}

/// 操作、报错、失败或慢的命令，各占一行。
fn actions(timeline: &[Action]) -> Vec<String> {
    timeline
        .iter()
        .filter(|action| !action.is_routine())
        .map(|action| format!("{} {} {}", clock(action.at), action.kind, action.render()))
        .collect()
}

impl Page {
    fn on_screen(&self) -> String {
        if self.panes.is_empty() {
            return format!("showing {}", one_line(&self.view));
        }
        let mut parts = vec![format!("sidebar: {}", one_line(self.sidebar.as_deref().unwrap_or("closed")))];
        parts.extend(self.panes.iter().map(|pane| {
            format!("{}: {}{}", one_line(&pane.pane), one_line(&pane.shows), if pane.focused { " (focused)" } else { "" })
        }));
        parts.join(" | ")
    }
}

impl Screen {
    pub(super) fn logs_dir(&self) -> Option<PathBuf> {
        self.logs_dir.clone()
    }

    /// 页面给的最近操作；拿不到时说明原因。
    pub(super) fn into_timeline(self) -> Result<Vec<Action>, String> {
        match (self.page, self.error.or(self.page_error)) {
            (Some(page), _) => Ok(page.timeline),
            (None, Some(error)) => Err(error),
            (None, None) => Err("the page did not answer".to_owned()),
        }
    }

    /// 从源码运行，插件却是别处的。
    pub(super) fn has_other_plugins(&self, dir: &Path) -> bool {
        self.source_dir.as_ref().is_some_and(|source| source.join("plugins") != dir)
    }

    pub(super) fn render(&self) -> String {
        let window = self.window();
        match &self.source_dir {
            Some(dir) => format!("source code of this Berth: {}\n\n{window}", dir.display()),
            None => window,
        }
    }

    fn window(&self) -> String {
        if let Some(error) = &self.error {
            return format!("window: not available\n  ! {error}");
        }
        let shot = match (&self.screenshot, &self.screenshot_error) {
            (Some(path), _) => format!("screenshot: {}", path.display()),
            (None, reason) => format!("no screenshot: {}", reason.as_deref().unwrap_or("unknown reason")),
        };
        let Some(page) = &self.page else {
            let reason = self.page_error.as_deref().unwrap_or("the page did not answer, so it may be frozen or closed");
            return format!("window: {reason}\n  {shot}");
        };
        let kind = if page.desktop { "desktop window" } else { "browser page" };
        let hidden = if page.visible { "" } else { ", in the background" };
        let offset = FixedOffset::east_opt(page.utc_offset_minutes * 60).unwrap_or(FixedOffset::east_opt(0).expect("zero offset"));
        let local = DateTime::<Utc>::from_timestamp_millis(page.now).unwrap_or_default().with_timezone(&offset);
        let mut out = format!(
            "window: {kind} {}×{}{hidden}\n  {}\n  {shot}\n  now {} = {}",
            page.viewport[0],
            page.viewport[1],
            page.on_screen(),
            local.format("%Y-%m-%d %H:%M:%S %:z"),
            clock(page.now),
        );

        let lines = actions(&page.timeline);
        let skipped = lines.len().saturating_sub(MAX_ACTIONS);
        out += "\n\nlast 10 minutes, oldest first (commands that went well within 1 s are left out):";
        if lines.is_empty() {
            out += "\n  nothing";
        }
        if skipped > 0 {
            out += &format!("\n  … {skipped} earlier lines in `berth doctor --json`");
        }
        lines.iter().skip(skipped).for_each(|line| out += &format!("\n  {line}"));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn screen(page: Value) -> Screen {
        serde_json::from_value(json!({ "logsDir": "/logs", "screenshot": "/run/a.png", "page": page })).unwrap()
    }

    #[test]
    fn one_call_shows_the_screenshot_and_what_happened() {
        let at = 1_798_000_000_000_i64;
        let command = |text: &str, ms: u32| json!({ "at": at, "kind": "command", "text": text, "ms": ms });
        let mut timeline = vec![json!({ "at": at, "kind": "click", "text": "button \"Save\"" })];
        timeline.extend((0..9).map(|n| command(&format!("fast_{n}"), n)));
        timeline.push(json!({ "at": at, "kind": "command", "text": "save_file", "ms": 20, "failed": "io_error" }));
        timeline.push(command("slow_one", 1447));
        timeline.push(json!({ "at": at, "kind": "command", "text": "load", "ms": 9000, "pending": true }));
        let text = screen(json!({
            "desktop": true, "now": at, "utcOffsetMinutes": 480, "viewport": [1200, 800], "visible": true, "view": "file a.md",
            "timeline": timeline,
        }))
        .render();
        for expected in [
            "screenshot: /run/a.png",
            "+08:00",
            "click button \"Save\"",
            "command slow_one 1447ms",
            "command save_file FAILED io_error 20ms",
            "command load STILL RUNNING after 9000ms",
        ] {
            assert!(text.contains(expected), "missing {expected}\n{text}");
        }
        assert!(!text.contains("fast_"), "{text}");
    }

    #[test]
    fn everything_on_screen_is_listed_and_an_older_page_still_works() {
        let page = json!({
            "desktop": true, "viewport": [1200, 800], "visible": true, "view": "terminal", "sidebar": "plugin:translate/study",
            "panes": [{ "pane": "main", "shows": "settings", "focused": false }, { "pane": "right panel", "shows": "terminal", "focused": true }],
        });
        let mut seen = screen(page.clone());
        let line = "sidebar: plugin:translate/study | main: settings | right panel: terminal (focused)";
        assert!(seen.render().contains(line), "{}", seen.render());
        assert!(!seen.render().contains("source code"));
        seen.source_dir = Some("/repo".into());
        assert!(seen.has_other_plugins(Path::new("/home/plugins")) && !seen.has_other_plugins(Path::new("/repo/plugins")));
        assert!(seen.render().starts_with("source code of this Berth: /repo\n"));

        let old = screen(json!({ "desktop": true, "visible": true, "view": "terminal" })).render();
        assert!(old.contains("showing terminal") && !old.contains("sidebar"), "{old}");
    }

    #[test]
    fn a_window_that_cannot_be_seen_is_explained() {
        let frozen: Screen = serde_json::from_value(json!({ "screenshot": null, "screenshotError": "the window is hidden", "page": null })).unwrap();
        let text = frozen.render();
        assert!(text.contains("did not answer") && text.contains("no screenshot: the window is hidden"), "{text}");
        let broken: Screen = serde_json::from_value(json!({ "page": null, "pageError": "TypeError: boom" })).unwrap();
        assert!(broken.render().starts_with("window: TypeError: boom"));
        let old = Screen { error: Some("too old".into()), ..Screen::default() };
        assert!(old.render().contains("! too old"));
    }
}
