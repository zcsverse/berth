//! 一次命令调用里花时间的步骤：后台线程上的活、外部程序、等网络。只在内存里：慢的调用由宿主写进日志
//! （`berth doctor` 的 trace 按调用编号取出来），正在执行的由 [`running`] 给出（state）。不记参数与内容。

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

/// 写进日志的步骤数，最慢的在前。
const MAX_STEPS: usize = 8;

tokio::task_local! {
    static STEPS: Steps;
}

/// 在执行的调用；结束的在下一条开始或有人来问时清掉。
static RUNNING: Mutex<Vec<Weak<Call>>> = Mutex::new(Vec::new());

struct Call {
    id: Option<String>,
    command: String,
    /// 一个命令承载多个方法时，具体是哪个。
    method: OnceLock<String>,
    from: Option<String>,
    started: Instant,
    /// 已经回应了；后台线程上可能还有它派出去的活没完。
    returned: AtomicBool,
    /// 步骤名 → 次数与总耗时。同时进行的步骤各算各的，加起来可以超过整次调用。
    done: Mutex<BTreeMap<String, (u32, Duration)>>,
    /// 正在进行的步骤。
    doing: Mutex<HashMap<u64, (String, Instant)>>,
}

#[derive(Clone)]
pub(crate) struct Steps(Arc<Call>);

/// 一个进行中的步骤：放手（做完或被取消）时记账。
pub(crate) struct Doing {
    call: Arc<Call>,
    key: u64,
}

impl Drop for Doing {
    fn drop(&mut self) {
        let ended = lock(&self.call.doing).remove(&self.key);
        if let Some((name, started)) = ended {
            let mut done = lock(&self.call.done);
            let (count, total) = done.entry(name).or_default();
            *count += 1;
            *total += started.elapsed();
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Steps {
    pub(crate) fn new(id: Option<String>, command: String, from: Option<String>) -> Self {
        Self(Arc::new(Call {
            id,
            command,
            method: OnceLock::new(),
            from,
            started: Instant::now(),
            returned: AtomicBool::new(false),
            done: Mutex::default(),
            doing: Mutex::default(),
        }))
    }

    /// 当前调用的；不在调用里为空。
    pub(crate) fn current() -> Option<Self> {
        STEPS.try_with(Clone::clone).ok()
    }

    pub(crate) fn begin(&self, name: String) -> Doing {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let key = NEXT.fetch_add(1, Ordering::Relaxed);
        lock(&self.0.doing).insert(key, (name, Instant::now()));
        Doing { call: self.0.clone(), key }
    }

    /// 执行这次调用：期间的步骤都记到它上面，执行完之前 [`running`] 里看得到。
    pub(crate) async fn collect<F: Future>(&self, run: F) -> F::Output {
        struct Returned<'a>(&'a Call);
        impl Drop for Returned<'_> {
            fn drop(&mut self) {
                self.0.returned.store(true, Ordering::Release);
            }
        }
        {
            let mut running = lock(&RUNNING);
            running.retain(|call| call.strong_count() > 0);
            running.push(Arc::downgrade(&self.0));
        }
        let _returned = Returned(&self.0);
        STEPS.scope(self.clone(), run).await
    }

    /// `git status 3× 1200ms; commands/office.rs:143 1× 80ms`。
    pub(crate) fn summary(&self) -> String {
        self.0.summary()
    }
}

impl Call {
    fn summary(&self) -> String {
        let steps = lock(&self.done);
        let mut steps: Vec<_> = steps.iter().collect();
        steps.sort_by_key(|(_, (_, total))| std::cmp::Reverse(*total));
        let steps = steps.iter().take(MAX_STEPS);
        steps
            .map(|(name, (count, total))| format!("{name} {count}× {}ms", total.as_millis()))
            .collect::<Vec<_>>()
            .join("; ")
    }

    fn describe(&self) -> Option<Value> {
        let returned = self.returned.load(Ordering::Acquire);
        let mut doing: Vec<_> = lock(&self.doing).values().cloned().collect();
        if returned && doing.is_empty() {
            return None;
        }
        doing.sort_by_key(|(_, started)| *started);
        let doing: Vec<String> =
            doing.iter().map(|(name, started)| format!("{name} for {}ms", started.elapsed().as_millis())).collect();
        Some(json!({
            "id": self.id,
            "command": self.method.get().unwrap_or(&self.command),
            "from": self.from,
            "ms": self.started.elapsed().as_millis() as u64,
            "returned": returned,
            "doing": doing,
            "done": self.summary(),
        }))
    }
}

/// 一个命令承载多个方法的，说明这次是哪个：日志范围（`remote::call_buffered` 建）和 [`running`] 都用它。
pub(crate) fn set_method(method: &str) {
    tracing::Span::current().record("method", method);
    if let Some(steps) = Steps::current() {
        let _ = steps.0.method.set(method.to_owned());
    }
}

/// 正在执行的命令，等得最久的在前；已经回应、后台还有活的也在，标 `returned`。
pub(crate) fn running() -> Vec<Value> {
    let mut calls: Vec<Arc<Call>> = lock(&RUNNING).iter().filter_map(Weak::upgrade).collect();
    calls.sort_by_key(|call| call.started);
    calls.iter().filter_map(|call| call.describe()).collect()
}

/// 把一段等待记到当前调用上；不在调用里照常等。
pub(crate) async fn step<F: Future>(name: impl Into<String>, work: F) -> F::Output {
    let _doing = Steps::current().map(|steps| steps.begin(name.into()));
    work.await
}

/// 发 HTTP 请求等到对方开始回应要多久。只记主机名：地址的其余部分可能带参数。
pub(crate) trait TimedSend {
    fn timed_send(self) -> impl Future<Output = reqwest::Result<reqwest::Response>> + Send;
}

impl TimedSend for reqwest::RequestBuilder {
    async fn timed_send(self) -> reqwest::Result<reqwest::Response> {
        let (client, request) = self.build_split();
        let request = request?;
        let name = format!("http {}", request.url().host_str().unwrap_or("?"));
        step(name, client.execute(request)).await
    }
}

/// 外部程序跑完要多久，记到当前调用上。
pub trait TimedOutput {
    fn timed_output(&mut self) -> impl Future<Output = std::io::Result<std::process::Output>> + Send;
}

impl TimedOutput for tokio::process::Command {
    async fn timed_output(&mut self) -> std::io::Result<std::process::Output> {
        let name = program_name(self.as_std());
        step(name, self.output()).await
    }
}

/// 程序名；git 再带上子命令。其余参数可能是路径或内容，不记。
fn program_name(command: &std::process::Command) -> String {
    let program = std::path::Path::new(command.get_program());
    let name = program.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    if name != "git" {
        return name;
    }
    let mut args = command.get_args().map(|arg| arg.to_string_lossy());
    while let Some(arg) = args.next() {
        if arg == "-c" || arg == "-C" {
            args.next();
        } else if !arg.starts_with('-') {
            return format!("{name} {arg}");
        }
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn work_done_for_a_call_is_added_up_by_step_wherever_it_runs() {
        let steps = Steps::new(Some("8118d3a5:42".into()), "runtime_bridge_operation".into(), None);
        let mine = || running().into_iter().find(|call| call["id"] == "8118d3a5:42");
        assert!(mine().is_none(), "还没开始执行（断线重发的可能永远不执行）");
        steps
            .collect(async {
                set_method("task.list");
                let url = "http://kim:pw@127.0.0.1:1/private?key=kim";
                reqwest::Client::new().get(url).timed_send().await.unwrap_err();
                for _ in 0..2 {
                    let mut git = crate::platform::process::tokio_command("git");
                    git.args(["-c", "core.secret=/home/kim", "version"]).timed_output().await.unwrap();
                }
                let (release, wait) = std::sync::mpsc::channel::<()>();
                let work = crate::rt::spawn_blocking(move || wait.recv());
                let call = mine().unwrap();
                assert_eq!((&call["command"], &call["returned"]), (&"task.list".into(), &false.into()), "{call}");
                assert!(call["doing"][0].as_str().unwrap().contains("call_steps.rs:"), "{call}");
                assert!(call["done"].as_str().unwrap().contains("git version 2×"), "{call}");
                release.send(()).unwrap();
                work.await.unwrap().unwrap();
            })
            .await;
        let summary = steps.summary();
        assert!(summary.contains("git version 2× "), "{summary}");
        assert!(summary.contains("http 127.0.0.1 1× ") && !summary.contains("private"), "{summary}");
        assert!(summary.contains("call_steps.rs:") && !summary.contains("kim"), "{summary}");
        assert!(mine().is_none());
        // 中途取消的步骤也结束，不会一直挂在「正在做」里
        let cancelled = steps.collect(step("hang", std::future::pending::<()>()));
        assert!(tokio::time::timeout(Duration::from_millis(20), cancelled).await.is_err());
        assert!(mine().is_none() && steps.summary().contains("hang 1×"));
        // 不在调用里照常跑
        crate::rt::spawn_blocking(|| ()).await.unwrap();
        assert!(Steps::current().is_none());
    }

    #[test]
    fn logs_from_work_started_by_a_call_carry_its_span() {
        let _guard = tracing::subscriber::set_default(tracing_subscriber::registry());
        let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let names = runtime.block_on(tracing::Instrument::instrument(
            async {
                let name = || tracing::Span::current().metadata().map(|meta| meta.name());
                // 阻塞线程上没有这个测试的 subscriber，只看派发到本线程的
                crate::rt::spawn(async move { name() }).await.unwrap()
            },
            tracing::error_span!("call"),
        ));
        assert_eq!(names, Some("call"));
    }
}
