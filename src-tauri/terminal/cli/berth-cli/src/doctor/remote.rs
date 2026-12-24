//! 宿主日志里远程页面上报的线路记录（berth-core `remote/mod.rs`）：
//! `[remote] page <id> <来源>: <线路> reconnected gen=1 after 3250ms …`、`… slow <命令> total=… host=…`。

use std::sync::LazyLock;

use regex::Regex;

static PAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\[remote\] page ([0-9a-f]{1,8})(?: connected from .+|(?: (.+?))?: (.*))$").expect("valid regex")
});
static LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:slow (?P<slow>\S+) |(?:commands|events|events-ws|/__berth/\S+) (?:drop|hedge|line|reconnected)\b)")
        .expect("valid regex")
});

/// 线路记录是哪个页面的；页面自己的报错不是线路记录。
pub(super) fn line_page(message: &str) -> Option<String> {
    let found = PAGE.captures(message)?;
    if found.get(3).is_some_and(|body| !LINE.is_match(body.as_str())) {
        return None;
    }
    Some(found[1].to_owned())
}

/// 页面上报的一次慢命令，各段毫秒数。
pub(super) struct Slow {
    /// 与宿主日志、页面时间线同一个编号；旧页面不带。
    pub(super) id: Option<String>,
    pub(super) page: String,
    pub(super) from: Option<String>,
    pub(super) command: String,
    pub(super) total: u64,
    pub(super) host: Option<u64>,
    pub(super) reconnecting: u64,
    pub(super) page_busy: u64,
}

pub(super) fn slow(message: &str) -> Option<Slow> {
    let found = PAGE.captures(message)?;
    let command = LINE.captures(found.get(3)?.as_str())?.name("slow")?.as_str();
    let page = found[1].to_owned();
    let call = metric(message, "call");
    Some(Slow {
        id: (call > 0).then(|| format!("{page}:{call}")),
        page,
        from: found.get(2).map(|from| from.as_str().to_owned()),
        command: command.to_owned(),
        total: metric(message, "total"),
        host: (!message.contains(" host=?")).then(|| metric(message, "host")),
        reconnecting: metric(message, "wait"),
        page_busy: metric(message, "lag"),
    })
}

fn metric(text: &str, key: &str) -> u64 {
    text.split(' ')
        .filter_map(|part| part.strip_prefix(key)?.strip_prefix('='))
        .find_map(|value| value.trim_end_matches("ms").parse().ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_errors_and_failed_commands_are_not_line_records() {
        for message in [
            "[remote] page 32a83a90 100.64.0.13 macOS Safari: error /workspace Mozilla/5.0\nnull is not an object",
            "[remote] plugin_views failed: boom",
            "[remote] reload certificate: denied",
        ] {
            assert_eq!(line_page(message), None, "{message}");
        }
        for message in [
            "[remote] page 466422b6: commands line offline gen=1",
            "[remote] page 466422b6 connected from via mini.local macOS Electron",
            "[remote] page 466422b6 via mini.local macOS Electron: /__berth/term reconnected gen=3 after 9000ms connect=29ms",
        ] {
            assert_eq!(line_page(message).as_deref(), Some("466422b6"), "{message}");
            assert!(slow(message).is_none());
        }
    }
}
