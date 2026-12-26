//! Subscriber construction and per-binary initialization.
//!
//! Initialization is split into phases because the subscriber must be live as
//! early as possible (to capture startup diagnostics) but the persisted level
//! needs the database and the live-tail emitter needs `AppState`:
//!
//! 1. **Phase 1** — [`init_desktop`] / [`init_mcp`], called
//!    as the first statement in each binary's entry point. Resolves the logs
//!    dir from env (pure, no DB), installs the subscriber + [`crate::logging::
//!    hub::LogHub`], and returns a [`LogGuard`] the caller holds for the
//!    process lifetime so buffered file lines flush on a graceful exit.
//! 2. **Phase 2** — [`apply_persisted_level`], once the DB is open: overrides
//!    the default level from the `logging.level` KV value (unless `BERTH_LOG` /
//!    `RUST_LOG` is set, which wins).
//! 3. **Phase 3** — `LogHub::set_emitter`, once `AppState` exists: starts
//!    `logs://appended` delivery to the viewer.

use std::io::{self, Write};
use std::path::{Path, PathBuf};

use tracing_appender::non_blocking::{NonBlocking, WorkerGuard};
use tracing_appender::rolling::Rotation;
use tracing_subscriber::filter::filter_fn;
use tracing_subscriber::{fmt, prelude::*, reload, EnvFilter, Registry};

use crate::logging::hub::LogHub;
use crate::logging::layer::BufferEmitLayer;
use crate::logging::{LogLevel, LogSettings, LOGGING_LEVEL_KEY};

/// Reload handle stored in [`LogHub`]. The wrapped `EnvFilter` is applied as a
/// global filter on the registry, so swapping it changes the level for all
/// three sinks (stderr, file, buffer) at once. The second type parameter is
/// `Registry` because the reload layer is the first layer added — boxing later
/// layers is therefore unnecessary.
pub type ReloadHandle = reload::Handle<EnvFilter, Registry>;

/// Holds the non-blocking appender's `WorkerGuard`. Bind it in `main` (or the
/// desktop `run()`); dropping it flushes and shuts down the writer thread.
#[must_use = "hold the guard for the process lifetime so buffered logs flush on exit"]
pub struct LogGuard {
    _guard: Option<WorkerGuard>,
}

/// Standing per-target backstops appended to EVERY constructed filter — the
/// default/configured level, a persisted level, AND an explicit `RUST_LOG` /
/// `BERTH_LOG` override. Two entries, both appended last so they win over a
/// broader global level:
///
/// - `kill_tree=warn` — the `kill_tree` crate emits one DEBUG line per inspected
///   PID (~1500 on macOS, mostly EPERM on SIP-protected processes) on every
///   `kill_tree()` call. Under a global `debug` level that firehose grew a
///   server's log file to 217GB. We never want it: real kill failures are
///   already surfaced at our own call sites via `error!`. Pinned here so even
///   `RUST_LOG=debug` can't re-open it.
/// - `berth_lib::logging=off` — the logging stack must not log about itself
///   (cross-thread feedback-loop backstop; the layer's thread-local guard
///   handles the same-thread case).
const TARGET_BACKSTOPS: &str = "kill_tree=warn,berth_lib::logging=off";

/// Directive string for an explicit env-override level `s`, with the standing
/// [`TARGET_BACKSTOPS`] appended. Extracted so the backstop application on the
/// env-override path is unit-testable without installing a global subscriber.
fn env_override_directives(s: &str) -> String {
    format!("{s},{TARGET_BACKSTOPS}")
}

/// Build the `EnvFilter` for the full settings: the global level followed by
/// each non-empty per-target override (`target=level`), then always appending
/// [`TARGET_BACKSTOPS`] (the `kill_tree` clamp + the logging module's own target
/// off). The backstops are appended last so they win. `parse_lossy` silently
/// drops any malformed target directive — the UI constrains the input to avoid
/// that.
pub fn build_env_filter(settings: &LogSettings) -> EnvFilter {
    let mut directives = settings.level.directive().to_string();
    for t in &settings.targets {
        // Validate server-side (don't trust the UI): only well-formed module
        // targets are interpolated, and the logging module can never be
        // overridden — it must stay `off` (the backstop appended below).
        let target = t.target.trim();
        if is_valid_target(target) {
            directives.push_str(&format!(",{}={}", target, t.level.directive()));
        }
    }
    directives.push(',');
    directives.push_str(TARGET_BACKSTOPS);
    EnvFilter::builder().parse_lossy(directives)
}

/// A well-formed tracing target: `ident(::ident)*`, `ident = [A-Za-z0-9_]+`
/// (mirrors the frontend grammar). Also rejects the logging module's own target
/// (and submodules) so a persisted or client-supplied override can't defeat the
/// recursion backstop.
fn is_valid_target(target: &str) -> bool {
    if target.is_empty()
        || target == "berth_lib::logging"
        || target.starts_with("berth_lib::logging::")
    {
        return false;
    }
    target
        .split("::")
        .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
}

/// Build a reload handle not attached to any installed subscriber, for tests
/// that construct a detached [`crate::logging::hub::LogHub`] without touching
/// the process-global subscriber.
#[cfg(any(test, feature = "test-utils"))]
pub fn detached_reload_handle() -> ReloadHandle {
    let (_layer, handle): (reload::Layer<EnvFilter, Registry>, ReloadHandle) =
        reload::Layer::new(build_env_filter(&LogSettings::default()));
    handle
}

/// Retention for rotated daily files. A disk-bound necessity (daily files would
/// otherwise accumulate forever), not a functional cap; generous default,
/// overridable via `BERTH_LOG_MAX_FILES`.
fn file_retention() -> usize {
    crate::platform::paths::env_var("LOG_MAX_FILES")
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(30)
}

/// The env-override directive, or `None`: the first non-empty (trimmed) value of
/// `BERTH_LOG` then `RUST_LOG`. Single source of truth for env-level precedence,
/// so the startup filter and the env-lock checks can't diverge — e.g. an empty
/// `BERTH_LOG` must not mask a valid `RUST_LOG` (a `var().or_else(var)` would
/// treat the empty `Ok("")` as present and skip `RUST_LOG`).
///
/// Legacy `CODEG_LOG` is no longer accepted as a successful config path; use
/// [`crate::platform::paths::reject_legacy_operator_env`] / startup bulk reject so a
/// CODEG-only deployment fails with a rename hint.
fn env_level_override() -> Option<String> {
    // Precedence: BERTH_LOG, then RUST_LOG. First non-empty (trimmed) value
    // wins so an empty higher-precedence override can't mask a valid
    // lower-precedence one.
    ["BERTH_LOG", "RUST_LOG"].iter().find_map(|key| {
        std::env::var(key)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    })
}

/// Whether an explicit `BERTH_LOG` / `RUST_LOG` is set (and non-empty). When
/// true the env var owns the live level: startup skips the persisted level and
/// the Settings UI locks the control (so it can't silently diverge).
pub fn env_level_is_set() -> bool {
    env_level_override().is_some()
}

/// Create the rotating file writer, returning `None` (degrading to stderr +
/// buffer only) if the directory or appender can't be initialized. Logging init
/// must never crash the app.
fn init_file_writer(dir: &Path, prefix: &str) -> Option<(NonBlocking, WorkerGuard)> {
    // Pre-subscriber bootstrap: the subscriber isn't installed yet, so these
    // diagnostics legitimately go straight to stderr rather than via tracing.
    if let Err(e) = std::fs::create_dir_all(dir) {
        eprintln!("[logging] could not create log dir {}: {e}", dir.display());
        return None;
    }
    let appender = match tracing_appender::rolling::Builder::new()
        .rotation(Rotation::DAILY)
        .filename_prefix(prefix)
        .filename_suffix("log")
        .max_log_files(file_retention())
        .build(dir)
    {
        Ok(appender) => appender,
        Err(e) => {
            eprintln!(
                "[logging] could not init log appender in {}: {e}",
                dir.display()
            );
            return None;
        }
    };
    Some(tracing_appender::non_blocking(DailyCap::new(
        appender,
        dir,
        prefix,
        MAX_DAY_BYTES,
    )))
}

/// 单天日志文件上限（#20）。按份数的保留由 `max_log_files` 管，这里防的是某一天被刷屏撑大。
const MAX_DAY_BYTES: u64 = 20 * 1024 * 1024;

/// 往日日志合计上限（#31）。加上当天的宿主（20 MB）与渲染进程（10 MB），整个目录不超过约 100 MB。
const MAX_PAST_BYTES: u64 = 70 * 1024 * 1024;

/// 往日的 `<前缀>.YYYY-MM-DD.log`（含渲染进程写的）从最旧的删起，直到合计不超过 `cap`。
/// 今天及以后的、名字不带日期的（审计、panic）不碰；删不掉就留着，不影响写日志。
fn prune_past_logs(dir: &Path, today: chrono::NaiveDate, cap: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut past: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let (_, day) = name.strip_suffix(".log")?.rsplit_once('.')?;
            let day = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
            let bytes = entry.metadata().ok()?.len();
            (day < today).then(|| (day, bytes, entry.path()))
        })
        .collect();
    past.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    let mut total = 0;
    for (_, bytes, path) in past {
        total += bytes;
        if total > cap {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// 包住滚动文件：当天写满 `cap` 记一行说明后丢弃到次日（UTC，与 tracing-appender 换文件同一天界）。
/// 计数起点取当天文件已有大小，重启不清零。
struct DailyCap<W> {
    inner: W,
    dir: PathBuf,
    prefix: String,
    cap: u64,
    day: Option<chrono::NaiveDate>,
    bytes: u64,
}

impl<W: Write> DailyCap<W> {
    fn new(inner: W, dir: &Path, prefix: &str, cap: u64) -> Self {
        Self {
            inner,
            dir: dir.to_path_buf(),
            prefix: prefix.to_string(),
            cap,
            day: None,
            bytes: 0,
        }
    }
}

impl<W: Write> Write for DailyCap<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let now = chrono::Utc::now();
        let today = now.date_naive();
        if self.day != Some(today) {
            self.day = Some(today);
            prune_past_logs(&self.dir, today, MAX_PAST_BYTES);
            let file = format!("{}.{}.log", self.prefix, today.format("%Y-%m-%d"));
            self.bytes = std::fs::metadata(self.dir.join(file)).map_or(0, |m| m.len());
        }
        if self.bytes >= self.cap {
            return Ok(buf.len());
        }
        self.inner.write_all(buf)?;
        self.bytes += buf.len() as u64;
        if self.bytes >= self.cap {
            let note = format!(
                "{{\"timestamp\":\"{}\",\"level\":\"WARN\",\"fields\":{{\"message\":\"daily log cap reached, dropping until next day\"}},\"target\":\"berth_core::logging\"}}\n",
                now.to_rfc3339_opts(chrono::SecondsFormat::Micros, true)
            );
            self.inner.write_all(note.as_bytes())?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// 终端输出。远程页面的线路记录只进文件：一次断网每条线路各报几行，会淹没其他输出。
fn stderr_layer<S>() -> impl tracing_subscriber::Layer<S>
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    fmt::layer()
        .with_writer(std::io::stderr)
        .with_filter(filter_fn(shown_in_terminal))
}

/// 日志文件：每行一个 JSON，带代码位置和所在的调用（`spans`，由 `remote::call_buffered` 建）。
pub(crate) fn file_layer<S>() -> fmt::Layer<S, fmt::format::JsonFields, fmt::format::Format<fmt::format::Json>>
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    fmt::layer()
        .json()
        .with_current_span(false)
        .with_file(true)
        .with_line_number(true)
}

fn shown_in_terminal(meta: &tracing::Metadata<'_>) -> bool {
    meta.target() != crate::logging::REMOTE_PAGE_TARGET
}

/// Build and install the subscriber. `file_dir` is `None` for `berth-mcp`
/// (stderr only). Returns the reload handle and the appender guard.
fn build_subscriber(
    initial: LogLevel,
    file_dir: Option<&Path>,
    file_prefix: &str,
) -> (ReloadHandle, Option<WorkerGuard>) {
    // Explicit env wins at startup; otherwise the passed-in default. Phase 2
    // (apply_persisted_level) later overrides the default from the DB. Uses the
    // same `env_level_override` precedence as `env_level_is_set`, so a level
    // applied here is exactly the one the UI reports as env-locked.
    let initial_filter = match env_level_override() {
        // Even an explicit env override gets the standing target backstops, so
        // `RUST_LOG=debug` still can't re-open the kill_tree per-PID firehose.
        Some(s) => EnvFilter::builder().parse_lossy(env_override_directives(&s)),
        // Phase 1 has no DB yet, so no persisted per-target overrides; just the
        // default level. Phase 2 (apply_persisted_level) rebuilds with targets.
        None => build_env_filter(&LogSettings {
            level: initial,
            targets: Vec::new(),
        }),
    };
    let (filter_layer, reload_handle) = reload::Layer::new(initial_filter);

    // stderr fmt layer — MUST target stderr (not the default stdout): in
    // berth-mcp stdout is the JSON-RPC channel, and elsewhere the migrated
    // eprintln! all went to stderr.
    let file = file_dir.and_then(|dir| init_file_writer(dir, file_prefix));

    // The reloadable EnvFilter is added first, so it acts as a global filter
    // over every sibling layer; its reload handle's subscriber type is
    // therefore `Registry`. Building the optional file layer inline (per match
    // arm) lets the compiler infer each layer's subscriber type without boxing.
    let guard = match file {
        Some((non_blocking, guard)) => {
            Registry::default()
                .with(filter_layer)
                .with(stderr_layer())
                .with(BufferEmitLayer)
                .with(file_layer().with_writer(non_blocking))
                .init();
            Some(guard)
        }
        None => {
            Registry::default()
                .with(filter_layer)
                .with(stderr_layer())
                .with(BufferEmitLayer)
                .init();
            None
        }
    };

    (reload_handle, guard)
}

/// Phase 1 for the desktop `berth` binary: stderr + file (`berth.<date>.log`) +
/// buffer. Default level is env-or-`info`; [`apply_persisted_level`] refines it
/// once the DB is open.
pub fn init_desktop() -> LogGuard {
    init_with_file("berth")
}

fn init_with_file(prefix: &str) -> LogGuard {
    let dir = crate::platform::paths::berth_logs_root();
    let (reload, guard) = build_subscriber(LogLevel::default(), Some(&dir), prefix);
    LogHub::install(reload);
    install_panic_hook();
    LogGuard { _guard: guard }
}

/// 安装 panic hook：把 panic（线程、位置、消息、backtrace）记进日志后再交给原 hook。
///
/// Release 构建 `strip = true` 且 panic 默认只写 stderr，GUI / `berth serve` /
/// termd 的 stderr 都没人看，不记下来现场就丢了。已装 tracing subscriber 的进程
/// 走 `tracing::error!`（进滚动日志文件）；没装的（termd）追加写日志目录下的
/// `panic.log`。hook 内只做不会二次 panic 的事：不 `expect`、写失败直接忽略。
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let thread = thread.name().unwrap_or("<unnamed>");
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let message = panic_payload_str(info.payload());
        let backtrace = std::backtrace::Backtrace::force_capture();
        if tracing::dispatcher::has_been_set() {
            tracing::error!(
                target: "panic",
                thread,
                location = %location,
                "panic: {message}\n{backtrace}"
            );
        } else {
            append_panic_file(&format!(
                "[{}] pid={} thread={thread} at {location}: {message}\n{backtrace}\n",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0),
                std::process::id(),
            ));
        }
        previous(info);
    }));
}

/// panic 载荷通常是 `&str`（字面量）或 `String`（带格式化参数），其余类型拿不到文本。
fn panic_payload_str(payload: &(dyn std::any::Any + Send)) -> &str {
    payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("<non-string panic payload>")
}

/// 无 subscriber 时的兜底：追加写 `<logs>/panic.log`，失败静默（不能在 hook 里再 panic）。
fn append_panic_file(line: &str) {
    use std::io::Write;
    let dir = crate::platform::paths::berth_logs_root();
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("panic.log"))
    {
        let _ = file.write_all(line.as_bytes());
    }
}

/// Install a **stderr-only** subscriber (no file / buffer / hub / emitter) for
/// process modes that run before — or instead of — the full logging stack:
/// `berth-mcp` and the `--credential-helper` subprocess. Without an installed
/// subscriber, `tracing` calls on those paths
/// are silently dropped (unlike the old `eprintln!`, which always hit stderr).
///
/// stderr (not stdout) is mandatory: in `berth-mcp` and the credential helper,
/// stdout is a protocol channel. No file appender: those modes are short-lived
/// or multi-process and must not clobber a shared rolling file. No hub: nothing
/// to buffer/emit, so `BufferEmitLayer` short-circuits.
pub fn init_stderr_only() -> LogGuard {
    let (_reload, guard) = build_subscriber(LogLevel::default(), None, "");
    LogGuard { _guard: guard }
}

/// Phase 1 for `berth-mcp`. See [`init_stderr_only`].
pub fn init_mcp() -> LogGuard {
    init_stderr_only()
}

/// Phase 2: override the default level from the persisted `logging.level` KV
/// value, unless an explicit `BERTH_LOG` / `RUST_LOG` is set (env wins). No-op
/// when no hub is installed (mcp) or the value is absent/unparseable.
pub async fn apply_persisted_level(conn: &sea_orm::DatabaseConnection) {
    if env_level_is_set() {
        return;
    }
    let Some(hub) = crate::logging::hub::log_hub() else {
        return;
    };
    if let Ok(Some(raw)) =
        berth_project_core::service::app_metadata_service::get_value(conn, LOGGING_LEVEL_KEY).await
    {
        if let Ok(settings) = serde_json::from_str::<LogSettings>(&raw) {
            hub.apply_settings(&settings);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_line_reports_go_to_the_file_but_not_the_terminal() {
        use std::sync::{Arc, Mutex};

        #[derive(Clone, Default)]
        struct Sink(Arc<Mutex<Vec<u8>>>);
        impl Write for Sink {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().write(buf)
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let text = |sink: &Sink| String::from_utf8(sink.0.lock().unwrap().clone()).unwrap();

        let (terminal, file) = (Sink::default(), Sink::default());
        let (terminal_writer, file_writer) = (terminal.clone(), file.clone());
        let subscriber = Registry::default()
            .with(
                fmt::layer()
                    .with_writer(move || terminal_writer.clone())
                    .with_filter(filter_fn(shown_in_terminal)),
            )
            .with(file_layer().with_writer(move || file_writer.clone()));
        tracing::subscriber::with_default(subscriber, || {
            tracing::warn!(target: crate::logging::REMOTE_PAGE_TARGET, "line dropped");
            tracing::warn!("certificate broken");
        });

        assert!(!text(&terminal).contains("line dropped"));
        assert!(text(&terminal).contains("certificate broken"));
        assert!(text(&file).contains("line dropped") && text(&file).contains("certificate broken"));
    }

    #[test]
    fn a_new_day_drops_the_oldest_logs_over_the_total_cap() {
        let dir = tempfile::tempdir().unwrap();
        let today = chrono::Utc::now().date_naive();
        let day = |ago: i64| (today - chrono::Duration::days(ago)).format("%Y-%m-%d");
        let file = |name: String, mb: u64| {
            let file = std::fs::File::create(dir.path().join(&name)).unwrap();
            file.set_len(mb * 1024 * 1024).unwrap();
            name
        };
        let mut kept = vec![
            file(format!("berth.{}.log", day(0)), 15),
            file(format!("berth.{}.log", day(1)), 40),
            file(format!("renderer.{}.log", day(2)), 20),
            file("remote-exec-audit.jsonl".into(), 90),
            file("panic.log".into(), 1),
        ];
        file(format!("berth.{}.log", day(3)), 20);
        file(format!("renderer.{}.log", day(4)), 1);

        DailyCap::new(Vec::new(), dir.path(), "berth", 100).write_all(b"x").unwrap();

        let mut left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        kept.sort();
        assert_eq!(left, kept);
    }

    #[test]
    fn daily_cap_stops_writing_after_cap_with_one_note() {
        let dir = std::env::temp_dir().join("berth-daily-cap-test-nonexistent");
        let mut w = DailyCap::new(Vec::new(), &dir, "berth", 100);
        for _ in 0..3 {
            w.write_all(&[b'a'; 60]).unwrap();
        }
        let out = String::from_utf8(w.inner).unwrap();
        // 前两次写入完整落盘，越线时补一行说明，第三次丢弃
        let (kept, rest) = out.split_at(120);
        assert_eq!(kept, "a".repeat(120));
        assert!(rest.starts_with("{\"timestamp\""), "{rest}");
        assert!(rest.contains("daily log cap reached"));
        assert_eq!(rest.lines().count(), 1);
        assert!(!rest.contains('\u{0}') && !rest.contains("aaa"));
    }
    use crate::logging::TargetDirective;

    #[test]
    fn build_env_filter_includes_per_target_directives() {
        let settings = LogSettings {
            level: LogLevel::Info,
            targets: vec![
                TargetDirective {
                    target: "berth_lib::commands::agents".into(),
                    level: LogLevel::Debug,
                },
                // Whitespace-only target is skipped, not emitted as a bare "=trace".
                TargetDirective {
                    target: "  ".into(),
                    level: LogLevel::Trace,
                },
                TargetDirective {
                    target: "berth_lib::web".into(),
                    level: LogLevel::Warn,
                },
            ],
        };
        let rendered = build_env_filter(&settings).to_string();
        assert!(
            rendered.contains("berth_lib::commands::agents=debug"),
            "missing acp override: {rendered}"
        );
        assert!(
            rendered.contains("berth_lib::web=warn"),
            "missing web override: {rendered}"
        );
        assert!(
            rendered.contains("berth_lib::logging=off"),
            "missing backstop: {rendered}"
        );
        assert!(
            !rendered.contains("=trace"),
            "empty-target row should be skipped: {rendered}"
        );
    }

    #[test]
    fn build_env_filter_rejects_invalid_and_logging_targets() {
        let settings = LogSettings {
            level: LogLevel::Info,
            targets: vec![
                TargetDirective {
                    target: "bad-target!".into(), // invalid chars → dropped
                    level: LogLevel::Trace,
                },
                TargetDirective {
                    target: "berth_lib::logging".into(), // backstop override attempt → dropped
                    level: LogLevel::Trace,
                },
                TargetDirective {
                    target: "berth_lib::commands::agents".into(),
                    level: LogLevel::Debug,
                },
            ],
        };
        let rendered = build_env_filter(&settings).to_string();
        assert!(
            rendered.contains("berth_lib::commands::agents=debug"),
            "{rendered}"
        );
        assert!(!rendered.contains("bad-target"), "{rendered}");
        // The logging module stays off; the override attempt is dropped.
        assert!(rendered.contains("berth_lib::logging=off"), "{rendered}");
        assert!(!rendered.contains("berth_lib::logging=trace"), "{rendered}");
    }

    #[test]
    fn build_env_filter_pins_noisy_third_party_targets() {
        // Every constructed filter clamps `kill_tree` to warn — its per-PID
        // DEBUG firehose once grew a server log to 217GB — and keeps the
        // logging module's own target off.
        let rendered = build_env_filter(&LogSettings {
            level: LogLevel::Info,
            targets: Vec::new(),
        })
        .to_string();
        assert!(
            rendered.contains("kill_tree=warn"),
            "kill_tree must be pinned to warn: {rendered}"
        );
        assert!(
            rendered.contains("berth_lib::logging=off"),
            "logging backstop must remain: {rendered}"
        );
    }

    #[test]
    fn env_override_appends_backstops_so_debug_cannot_reopen_kill_tree() {
        // The explicit RUST_LOG/BERTH_LOG path bypasses build_env_filter, so it
        // must apply the same backstops itself — otherwise `RUST_LOG=debug`
        // re-opens the kill_tree per-PID firehose.
        assert_eq!(
            env_override_directives("debug"),
            "debug,kill_tree=warn,berth_lib::logging=off"
        );
        // And the parsed filter still carries the clamp under a global debug.
        let rendered = EnvFilter::builder()
            .parse_lossy(env_override_directives("debug"))
            .to_string();
        assert!(
            rendered.contains("kill_tree=warn"),
            "kill_tree clamp must survive a global debug override: {rendered}"
        );
    }

    #[test]
    fn panic_payload_str_reads_str_and_string() {
        let s: Box<dyn std::any::Any + Send> = Box::new("boom");
        assert_eq!(panic_payload_str(s.as_ref()), "boom");
        let s: Box<dyn std::any::Any + Send> = Box::new(format!("boom {}", 1));
        assert_eq!(panic_payload_str(s.as_ref()), "boom 1");
        let s: Box<dyn std::any::Any + Send> = Box::new(42_u8);
        assert_eq!(panic_payload_str(s.as_ref()), "<non-string panic payload>");
    }

    #[test]
    fn is_valid_target_grammar() {
        assert!(is_valid_target("berth_lib::commands::agents"));
        assert!(is_valid_target("berth_lib::commands::agents::delegation"));
        assert!(is_valid_target("a"));
        assert!(!is_valid_target(""));
        assert!(!is_valid_target("bad-target"));
        assert!(!is_valid_target("::leading"));
        assert!(!is_valid_target("trailing::"));
        assert!(!is_valid_target("a:::b"));
        assert!(!is_valid_target("has space"));
        assert!(!is_valid_target("berth_lib::logging"));
        assert!(!is_valid_target("berth_lib::logging::hub"));
    }

    #[test]
    fn env_level_override_precedence() {
        // Both unset → no override.
        temp_env::with_vars(
            [
                ("BERTH_LOG", None::<&str>),
                ("RUST_LOG", None::<&str>),
                ("CODEG_LOG", None::<&str>),
            ],
            || {
                assert_eq!(env_level_override(), None);
                assert!(!env_level_is_set());
            },
        );
        // Empty BERTH_LOG must NOT mask a valid RUST_LOG.
        temp_env::with_vars(
            [
                ("BERTH_LOG", Some("")),
                ("RUST_LOG", Some("debug")),
                ("CODEG_LOG", None::<&str>),
            ],
            || {
                assert_eq!(env_level_override().as_deref(), Some("debug"));
                assert!(env_level_is_set());
            },
        );
        // Both empty / whitespace-only → no override.
        temp_env::with_vars(
            [
                ("BERTH_LOG", Some("  ")),
                ("RUST_LOG", Some("")),
                ("CODEG_LOG", None::<&str>),
            ],
            || {
                assert_eq!(env_level_override(), None);
                assert!(!env_level_is_set());
            },
        );
        // BERTH_LOG wins when both are non-empty.
        temp_env::with_vars(
            [
                ("BERTH_LOG", Some("trace")),
                ("RUST_LOG", Some("debug")),
                ("CODEG_LOG", None::<&str>),
            ],
            || {
                assert_eq!(env_level_override().as_deref(), Some("trace"));
            },
        );
        // Legacy CODEG_LOG alone is ignored (hard-cut; no dual-read).
        temp_env::with_vars(
            [
                ("BERTH_LOG", None::<&str>),
                ("RUST_LOG", None::<&str>),
                ("CODEG_LOG", Some("debug")),
            ],
            || {
                assert_eq!(env_level_override(), None);
                assert!(!env_level_is_set());
            },
        );
    }
}
