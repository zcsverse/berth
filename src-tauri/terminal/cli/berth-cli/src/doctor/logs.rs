//! 最近的报错：把只有编号、地址不同的归为一条并计数。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{DateTime, Local, NaiveTime, TimeDelta, Utc};
use regex::Regex;
use serde_json::Value;

use super::Section;
use crate::CliError;

const RECENT: TimeDelta = TimeDelta::hours(24);
/// 给了时刻就看前后这么久：用户说的时间只到分钟，起因又常在现象之前。
pub(super) const NEAR: TimeDelta = TimeDelta::minutes(5);
/// 没给时刻时每个文件只看末尾这么多。
const TAIL_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ERRORS: usize = 5;
/// 查到报错之后怎么接着查。
const TRACE_HINT: &str = "what happened around an error: trace, with `at` set to its time";
const MAX_CHARS: usize = 160;

/// 出事的时刻。
pub(crate) type Moment = DateTime<Utc>;

/// `14:32`、`14:32:05`（本地时间，取最近的一次）或 RFC 3339。
pub(crate) fn parse_at(text: &str, now: DateTime<Local>) -> Result<Moment, CliError> {
    let text = text.trim();
    if let Ok(at) = DateTime::parse_from_rfc3339(text) {
        return Ok(at.with_timezone(&Utc));
    }
    let time = NaiveTime::parse_from_str(text, "%H:%M:%S").or_else(|_| NaiveTime::parse_from_str(text, "%H:%M"));
    let latest = time.ok().and_then(|time| {
        [0, 1]
            .into_iter()
            .filter_map(|days| (now.date_naive() - TimeDelta::days(days)).and_time(time).and_local_timezone(Local).earliest())
            .find(|at| *at <= now)
    });
    latest
        .map(|at| at.with_timezone(&Utc))
        .ok_or_else(|| CliError::user(format!("cannot read the time `{text}`; use 14:32 or 2026-12-23T14:32:00+08:00")))
}

pub(super) fn section(dir: &Path, at: Option<Moment>) -> Section {
    let mut section = Section::default();
    let since = at.map_or_else(|| Utc::now() - RECENT, |at| at - NEAR);
    let files = files_since(dir, since);
    if files.is_empty() {
        section.note(format!("nothing logged since {} ({})", since.format("%Y-%m-%dT%H:%M:%SZ"), dir.display()));
        return section;
    }
    summarize(entries(files, at).filter_map(|entry| parse(&entry)), &mut section);
    if section == Section::default() {
        let when = at.map_or("in the last day".to_owned(), |at| {
            format!("within {} minutes of {}", NEAR.num_minutes(), at.format("%Y-%m-%dT%H:%M:%SZ"))
        });
        section.note(format!("no errors or warnings {when}"));
    }
    section.note(format!("log files: {}", dir.display()));
    section
}

/// 一行日志：时间、级别、完整内容。
pub(super) struct Entry {
    pub(super) time: String,
    pub(super) level: String,
    pub(super) message: String,
    /// 宿主日志整行的 JSON；界面日志是空的。
    pub(super) json: Value,
}

/// 最近一天（或 `at` 前后）的全部日志行。
pub(super) fn recent(dir: &Path, at: Option<Moment>) -> impl Iterator<Item = Entry> {
    let since = at.map_or_else(|| Utc::now() - RECENT, |at| at - NEAR);
    entries(files_since(dir, since), at)
        .filter(move |entry| moment(&entry.time).is_some_and(|time| time >= since))
}

pub(super) fn moment(time: &str) -> Option<Moment> {
    DateTime::parse_from_rfc3339(time).ok().map(|time| time.to_utc())
}

fn entries(files: Vec<PathBuf>, at: Option<Moment>) -> impl Iterator<Item = Entry> {
    // 没给时刻只看末尾；给了就整份找，那一刻可能早就不在末尾了。
    let limit = if at.is_some() { u64::MAX } else { TAIL_BYTES };
    files
        .into_iter()
        .filter_map(move |path| lines(&path, limit).ok())
        .flatten()
        .filter_map(|line| split(&line))
        .filter(move |entry| {
            at.is_none_or(|at| moment(&entry.time).is_some_and(|time| (time - at).abs() <= NEAR))
        })
}

/// 这个时刻之后还写过的日志文件。
fn files_since(dir: &Path, since: Moment) -> Vec<PathBuf> {
    let recent = |path: &Path| {
        path.metadata().and_then(|meta| meta.modified()).is_ok_and(|time| DateTime::<Utc>::from(time) >= since)
    };
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|path| path.extension().is_some_and(|ext| ext == "log") && recent(path))
        .collect();
    files.sort();
    files
}

/// 末尾 `limit` 字节里的行。
fn lines(path: &Path, limit: u64) -> std::io::Result<impl Iterator<Item = String>> {
    let mut file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(limit)))?;
    let lines = BufReader::new(file).split(b'\n').map_while(Result::ok);
    Ok(lines.map(|line| String::from_utf8_lossy(&line).into_owned()))
}

fn split(line: &str) -> Option<Entry> {
    let (time, level, message, json) = match serde_json::from_str::<Value>(line) {
        // 宿主日志：每行一个 JSON。
        Ok(entry) => {
            let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
            (text(&entry["timestamp"]), text(&entry["level"]), text(&entry["fields"]["message"]), entry)
        }
        // 界面日志：`时间 级别 内容`。
        Err(_) => {
            let mut parts = line.splitn(3, ' ').map(str::to_owned);
            (parts.next()?, parts.next()?, parts.next()?, Value::Null)
        }
    };
    Some(Entry { time, level, message, json })
}

/// 一行日志的（时间, 是不是错误, 内容）；提示级别以下的不要，远程线路的记录与慢命令的步骤归 trace。
fn parse(entry: &Entry) -> Option<(String, bool, String)> {
    if super::remote::line_page(&entry.message).is_some() || super::trace::is_slow_record(&entry.message) {
        return None;
    }
    let error = match entry.level.as_str() {
        "ERROR" => true,
        "WARN" | "WARNING" => false,
        _ => return None,
    };
    // 界面日志把换行写成字面的 `\n`；只留开头，后面多是调用栈。
    let message = entry.message.replace("\\n", " ").split_whitespace().collect::<Vec<_>>().join(" ");
    Some((entry.time.clone(), error, message.chars().take(MAX_CHARS).collect()))
}

/// 错误按内容归类计数；警告只报个数，内容由 trace 列。
fn summarize(entries: impl Iterator<Item = (String, bool, String)>, section: &mut Section) {
    static VARYING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b[0-9a-fA-F]{8,}\b|\d+").expect("valid regex"));
    #[derive(Default)]
    struct Group {
        count: usize,
        time: String,
        message: String,
    }
    let mut groups: HashMap<String, Group> = HashMap::new();
    let mut warnings = 0;
    for (time, error, message) in entries {
        if !error {
            warnings += 1;
            continue;
        }
        let group = groups.entry(VARYING.replace_all(&message, "#").into_owned()).or_default();
        group.count += 1;
        if time >= group.time {
            (group.time, group.message) = (time, message);
        }
    }
    let mut found: Vec<Group> = groups.into_values().collect();
    found.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| b.time.cmp(&a.time)));
    for group in found.iter().take(MAX_ERRORS) {
        let time = group.time.get(..19).unwrap_or(&group.time);
        section.problem(format!("{}× {} (last {time}Z)", group.count, group.message));
    }
    let rest: usize = found.iter().skip(MAX_ERRORS).map(|group| group.count).sum();
    if rest > 0 {
        section.problem(format!("{rest} other errors"));
    }
    let hint = (!found.is_empty()).then(|| TRACE_HINT.to_owned());
    let warned = (warnings > 0).then(|| format!("{warnings} warnings, listed by trace"));
    let next: Vec<String> = hint.into_iter().chain(warned).collect();
    if !next.is_empty() {
        section.note(next.join("; "));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_errors_are_counted_once() {
        let line = |time: &str, level: &str, message: &str| {
            serde_json::json!({ "timestamp": format!("2026-12-23T{time}.000000Z"), "level": level, "fields": { "message": message } }).to_string()
        };
        let text = [
            line("01:00:00", "ERROR", "page f5ad412b failed after 100ms"),
            line("02:00:00", "ERROR", "page 2b73fc70 failed after 2300ms"),
            line("02:00:00", "INFO", "fine"),
            line("03:00:00", "WARN", "slow"),
            "2026-12-23T04:00:00.000Z ERROR white screen\\n  at x".to_owned(),
            "cut off li".to_owned(),
        ]
        .join("\n");
        let mut section = Section::default();
        summarize(text.lines().filter_map(split).filter_map(|entry| parse(&entry)), &mut section);
        assert_eq!(section.problems.len(), 2, "{section:?}");
        assert_eq!(section.problems[0], "2× page 2b73fc70 failed after 2300ms (last 2026-12-23T02:00:00Z)");
        assert!(section.problems[1].starts_with("1× white screen"));
        assert_eq!(section.notes, [format!("{TRACE_HINT}; 1 warnings, listed by trace")]);
    }

    #[test]
    fn warnings_are_only_counted() {
        let mut section = Section::default();
        let text = "2026-12-23T04:00:00.000Z WARNING relay lost\n".repeat(900);
        summarize(text.lines().filter_map(split).filter_map(|entry| parse(&entry)), &mut section);
        assert_eq!(section, Section { notes: vec!["900 warnings, listed by trace".into()], ..Section::default() });
    }

    #[test]
    fn only_entries_near_the_given_time_are_kept_wherever_they_are_in_the_file() {
        let dir = tempfile::tempdir().unwrap();
        // 那一刻之后又写了远超「只看末尾」的量。
        let later = format!("2026-12-23T09:00:00.000Z ERROR later {}\n", "x".repeat(200)).repeat(12_000);
        assert!(later.len() as u64 > TAIL_BYTES);
        let text = format!("2026-12-23T03:50:00.000Z ERROR before\n2026-12-23T04:03:00.000Z ERROR wanted\n{later}");
        std::fs::write(dir.path().join("renderer.2026-12-23.log"), text).unwrap();
        let at = DateTime::parse_from_rfc3339("2026-12-23T04:00:00Z").unwrap().to_utc();
        let found = section(dir.path(), Some(at));
        assert_eq!(found.problems, ["1× wanted (last 2026-12-23T04:03:00Z)"]);
        let quiet = section(dir.path(), Some(at + TimeDelta::hours(2)));
        assert!(quiet.problems.is_empty() && quiet.notes[0].contains("within 5 minutes of 2026-12-23T06:00:00Z"), "{quiet:?}");
    }

    #[test]
    fn a_clock_time_means_the_latest_one() {
        let now = DateTime::parse_from_rfc3339("2026-12-23T12:00:00Z").unwrap().with_timezone(&Local);
        for minutes in [-1, 1] {
            let clock = now + TimeDelta::minutes(minutes);
            let at = parse_at(&clock.format("%H:%M").to_string(), now).unwrap();
            let ago = now.to_utc() - at;
            assert!(ago >= TimeDelta::zero() && ago < TimeDelta::hours(24), "{ago}");
        }
        assert!(parse_at("yesterday", now).is_err());
        assert_eq!(parse_at("2026-12-23T12:00:00+08:00", now).unwrap().format("%H:%M").to_string(), "04:00");
    }

    #[test]
    fn many_kinds_of_errors_stay_short() {
        let text: String = ["m", "n", "o", "p", "q", "r", "s"]
            .map(|word| format!("2026-12-23T04:00:00.000Z ERROR {}\n", word.repeat(900)))
            .concat();
        let mut section = Section::default();
        summarize(text.lines().filter_map(split).filter_map(|entry| parse(&entry)), &mut section);
        assert_eq!(section.problems.len(), MAX_ERRORS + 1);
        assert_eq!(section.problems.last().unwrap(), "2 other errors");
        assert!(section.problems[0].chars().count() < 260);
    }
}
