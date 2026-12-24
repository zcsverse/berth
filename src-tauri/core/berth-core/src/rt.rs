//! 后台任务派发：在 tokio 运行时里直接 spawn；不在时（桌面主线程上的同步代码）用宿主登记的运行时。

use std::future::Future;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Mutex, OnceLock, TryLockError};
use std::time::{Duration, Instant};

use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use tracing::Instrument;

use crate::call_steps::Steps;

static HANDLE: OnceLock<Handle> = OnceLock::new();

/// 宿主启动时登记它的 tokio 运行时（桌面是 berth-desktop-host 建的多线程 runtime）。只认第一次。
pub fn set_handle(handle: Handle) {
    let _ = HANDLE.set(handle);
}

/// 派发的任务沿用当前的日志范围：命令引出的后台活报错时，日志里看得出是哪次调用引出的。
pub fn spawn<F>(future: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    let future = future.in_current_span();
    match Handle::try_current() {
        Ok(handle) => handle.spawn(future),
        Err(_) => HANDLE
            .get()
            .expect("berth-core: no tokio runtime registered (rt::set_handle)")
            .spawn(future),
    }
}

/// 阻塞的活：同 `tokio::task::spawn_blocking`，另外日志带上是哪次调用，耗时按派发处的代码位置记到这次调用上。
#[track_caller]
pub fn spawn_blocking<F, R>(work: F) -> JoinHandle<R>
where
    F: FnOnce() -> R + Send + 'static,
    R: Send + 'static,
{
    let at = std::panic::Location::caller();
    let span = tracing::Span::current();
    let doing = Steps::current().map(|steps| steps.begin(format!("{}:{}", at.file(), at.line())));
    tokio::task::spawn_blocking(move || {
        let _doing = doing;
        span.in_scope(work)
    })
}

/// 给诊断看一眼锁里的东西。锁一直被占着就说明白，不跟着卡住：那往往正是要找的问题。
pub(crate) fn peek<T, R>(lock: &Mutex<T>, look: impl FnOnce(&T) -> R) -> Result<R, String> {
    const PATIENCE: Duration = Duration::from_millis(500);
    let started = Instant::now();
    loop {
        match lock.try_lock() {
            Ok(guard) => return Ok(look(&guard)),
            Err(TryLockError::Poisoned(guard)) => return Ok(look(&guard.into_inner())),
            Err(TryLockError::WouldBlock) if started.elapsed() < PATIENCE => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(TryLockError::WouldBlock) => {
                return Err(format!("its lock was held for over {}ms, so something is stuck in it", PATIENCE.as_millis()));
            }
        }
    }
}

const STALL_PROBE_INTERVAL: Duration = Duration::from_secs(1);
/// 比慢命令的 1 秒短：一批命令一起变慢时，才分得出是线程被占住，还是各自在等别的。
const STALL_THRESHOLD: Duration = Duration::from_millis(500);

/// 在运行时之外的线程上定期派一个小任务，迟迟跑不到就记日志。命令一起变慢时，
/// 慢命令日志只看得到结果；这里在卡住的当时记下各线程停在哪、机器有多忙。
pub fn watch_stalls(handle: Handle) {
    let spawned = std::thread::Builder::new()
        .name("berth-rt-stall".into())
        .spawn(move || loop {
            std::thread::sleep(STALL_PROBE_INTERVAL);
            if !probe(&handle, STALL_THRESHOLD, |message| {
                // 只进日志文件：编译时机器一忙就会有，不刷终端
                tracing::warn!(target: crate::logging::REMOTE_PAGE_TARGET, "[runtime] {message}")
            }) {
                return;
            }
        });
    if let Err(error) = spawned {
        tracing::warn!("[runtime] stall watcher: {error}");
    }
}

/// 探一次；运行时已关闭返回 `false`。
fn probe(handle: &Handle, threshold: Duration, report: impl Fn(String)) -> bool {
    let (tx, rx) = mpsc::channel();
    let started = Instant::now();
    handle.spawn(async move {
        // 经过定时器：IO / 时间驱动卡住也算卡住。
        tokio::time::sleep(Duration::from_millis(1)).await;
        let _ = tx.send(());
    });
    match rx.recv_timeout(threshold) {
        Ok(()) => true,
        Err(RecvTimeoutError::Disconnected) => false,
        Err(RecvTimeoutError::Timeout) => {
            report(format!(
                "stalled for {}ms; {}",
                started.elapsed().as_millis(),
                machine_state()
            ));
            let alive = rx.recv().is_ok();
            if alive {
                report(format!(
                    "recovered after {}ms",
                    started.elapsed().as_millis()
                ));
            }
            alive
        }
    }
}

/// 本进程各线程的「名字 状态 内核等待点」计数，加上系统的 CPU / IO / 内存压力。
#[cfg(target_os = "linux")]
pub(crate) fn machine_state() -> String {
    let read = |path: std::path::PathBuf| std::fs::read_to_string(path).unwrap_or_default();
    let mut threads = std::collections::BTreeMap::<String, usize>::new();
    for task in std::fs::read_dir("/proc/self/task")
        .into_iter()
        .flatten()
        .flatten()
    {
        let dir = task.path();
        // `pid (名字) 状态 …`，名字里可能有括号，从最后一个右括号往后取。
        let stat = read(dir.join("stat"));
        let state = stat
            .rsplit(") ")
            .next()
            .and_then(|rest| rest.chars().next())
            .unwrap_or('?');
        let thread = format!(
            "{} {state} {}",
            read(dir.join("comm")).trim(),
            read(dir.join("wchan")).trim()
        );
        *threads.entry(thread).or_default() += 1;
    }
    let threads: Vec<String> = threads
        .iter()
        .map(|(thread, count)| format!("{count}×{thread}"))
        .collect();
    let pressure: Vec<String> = ["cpu", "io", "memory"]
        .iter()
        .map(|kind| {
            let text = read(format!("/proc/pressure/{kind}").into());
            format!("{kind}: {}", text.lines().next().unwrap_or("?"))
        })
        .collect();
    format!(
        "threads [{}]; pressure [{}]",
        threads.join(", "),
        pressure.join(", ")
    )
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn machine_state() -> String {
    "no thread details on this platform".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_held_lock_is_reported_instead_of_waited_for() {
        let lock = Mutex::new(7);
        assert_eq!(peek(&lock, |value| *value), Ok(7));
        let _held = lock.lock().unwrap();
        assert!(std::thread::scope(|scope| scope.spawn(|| peek(&lock, |value| *value)).join().unwrap()).is_err());
    }

    #[test]
    fn a_blocked_runtime_is_reported_while_stuck_and_after() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let handle = runtime.handle().clone();
        let reports = Mutex::new(Vec::new());
        let report = |message| reports.lock().unwrap().push(message);

        assert!(probe(&handle, Duration::from_secs(5), report));
        assert!(reports.lock().unwrap().is_empty());

        let (blocked_tx, blocked_rx) = mpsc::channel();
        runtime.spawn(async move {
            blocked_tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(400));
        });
        blocked_rx.recv().unwrap();
        assert!(probe(&handle, Duration::from_millis(50), report));
        {
            let reports = reports.lock().unwrap();
            assert_eq!(reports.len(), 2, "{reports:?}");
            assert!(reports[0].starts_with("stalled"));
            #[cfg(target_os = "linux")]
            assert!(reports[0].contains("hrtimer_nanosleep") || reports[0].contains(" S "));
            assert!(reports[1].starts_with("recovered"));
        }

        runtime.shutdown_background();
        assert!(!probe(&handle, Duration::from_secs(5), report));
    }
}
