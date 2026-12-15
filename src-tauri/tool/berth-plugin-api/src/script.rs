//! 脚本环境：内嵌 QuickJS 运行包内 ES 模块。插件只能经 `__berth_call` 调宿主（[`Host::call`]）；
//! 模块只能 import 包内文件（不支持 npm 包与裸模块名）。

use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use rquickjs::loader::{ImportAttributes, Loader, Resolver};
use rquickjs::{Context, Ctx, Function, Module, Runtime, Value as JsValue};
use serde_json::{json, Value};

use crate::rpc::Host;

const PRELUDE: &str = include_str!("prelude.js");
const BOOTSTRAP: &str = "berth:bootstrap";
/// 运行被取消时的错误文本（调用方据此回 `cancelled`）。
pub const CANCELLED: &str = "cancelled";
/// 插件脚本默认内存上限（128 MiB），防止单个异常插件把桌面宿主进程 OOM 拖垮。
const DEFAULT_MEMORY_LIMIT: usize = 128 * 1024 * 1024;
/// 插件脚本默认调用栈上限（1 MiB），防止无限递归栈溢出。
const DEFAULT_MAX_STACK_SIZE: usize = 1024 * 1024;
/// 插件脚本默认 JS 执行超时（30 秒），防止无取消句柄的脚本死循环永久占死线程。
const DEFAULT_SCRIPT_TIMEOUT: Duration = Duration::from_secs(30);

static OUTPUT_SINK: OnceLock<fn(i32, &str)> = OnceLock::new();

/// 注册插件脚本 `console.log`/`stderr` 的输出接收器（例如桌面宿主重定向到 tracing 日志，避免污染握手 stdout）。
/// 未注册时默认保持 CLI 行为，直接写进程 stdout/stderr。
pub fn set_output_sink(sink: fn(i32, &str)) {
    let _ = OUTPUT_SINK.set(sink);
}

/// Agent 启动记录的环境变量（JSON）：`berth group hook` 读它。
pub const LAUNCH_RECORD_ENV: &str = "BERTH_LAUNCH_RECORD";

/// 运行一段引导模块（宿主写的 ES 模块源码），它把结果 JSON 写进 `globalThis.__berth_result`。
/// `globals` 是额外注入的字符串全局（如启动数据）。返回解析后的结果；脚本抛错时返回错误文本。
pub fn run(host: Host, bootstrap: &str, globals: &[(&str, String)]) -> Result<Value, String> {
    run_with_limits(
        host,
        bootstrap,
        globals,
        DEFAULT_MEMORY_LIMIT,
        DEFAULT_MAX_STACK_SIZE,
        DEFAULT_SCRIPT_TIMEOUT,
    )
}

fn run_with_limits(
    host: Host,
    bootstrap: &str,
    globals: &[(&str, String)],
    memory_limit: usize,
    max_stack_size: usize,
    timeout: Duration,
) -> Result<Value, String> {
    let runtime = Runtime::new().map_err(|error| error.to_string())?;
    runtime.set_memory_limit(memory_limit);
    runtime.set_max_stack_size(max_stack_size);
    let root = std::fs::canonicalize(&host.package)
        .map_err(|error| format!("{}: {error}", host.package.display()))?;
    runtime.set_loader(PackageResolver { root: root.clone() }, PackageLoader);
    // 取消与单段纯 JS 超时：QuickJS 执行中定期问一次，置位或单段纯 JS 连续耗时超预算即中断；
    // 宿主 IO（如 http.fetch / process.exec）返回后会重置单段计时，避免误杀合法的长耗时插件。
    let cancel = Arc::clone(&host.cancel);
    let interrupt = Arc::clone(&cancel);
    let timed_out = Arc::new(AtomicBool::new(false));
    let timed_out_flag = Arc::clone(&timed_out);
    let started = Instant::now();
    let js_slice_start_ms = Arc::new(AtomicU64::new(0));
    let js_slice_check = Arc::clone(&js_slice_start_ms);
    let timeout_ms = timeout.as_millis() as u64;
    runtime.set_interrupt_handler(Some(Box::new(move || {
        if interrupt.load(Ordering::Relaxed) {
            return true;
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if elapsed_ms.saturating_sub(js_slice_check.load(Ordering::Relaxed)) >= timeout_ms {
            timed_out_flag.store(true, Ordering::Relaxed);
            return true;
        }
        false
    })));
    let context = Context::full(&runtime).map_err(|error| error.to_string())?;
    let statics = json!({
        "pid": std::process::id(),
        "platform": crate::ns::env::platform(),
        "berthVersion": env!("CARGO_PKG_VERSION"),
        "vars": crate::ns::env::vars(),
        "storageDir": host.state_dir.to_string_lossy(),
    })
    .to_string();
    let host = Rc::new(host);
    context.with(|ctx| {
        let result = (|| -> rquickjs::Result<Option<String>> {
            let global = ctx.globals();
            let api = Rc::clone(&host);
            let js_slice_reset = Arc::clone(&js_slice_start_ms);
            global.set(
                "__berth_call",
                Function::new(ctx.clone(), move |method: String, params: String| -> String {
                    let params = serde_json::from_str(&params).unwrap_or(Value::Null);
                    let response = match api.call(&method, params) {
                        Ok(result) => json!({ "result": result }).to_string(),
                        Err(error) => json!({ "error": { "reason": error.reason.as_str(), "message": error.message, "data": error.data } }).to_string(),
                    };
                    // 宿主调用完成，重置当前纯 JS 连续执行计时起点。
                    js_slice_reset.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
                    response
                })?,
            )?;
            global.set(
                "__berth_write",
                Function::new(ctx.clone(), |fd: i32, text: String| {
                    if let Some(sink) = OUTPUT_SINK.get() {
                        sink(fd, &text);
                        return;
                    }
                    use std::io::Write;
                    let _ = if fd == 2 {
                        std::io::stderr().write_all(text.as_bytes())
                    } else {
                        std::io::stdout().write_all(text.as_bytes()).and_then(|_| std::io::stdout().flush())
                    };
                })?,
            )?;
            // Agent 启动记录（agent.js）：放进环境变量交给 Agent 子进程，它的 SessionStart hook 记进群的成员状态。
            global.set(
                "__berth_launch_record",
                Function::new(ctx.clone(), |text: String| {
                    std::env::set_var(LAUNCH_RECORD_ENV, text);
                })?,
            )?;
            // 启动清单（agent.js）：宿主直接落盘，不依赖 hook 和群组。
            global.set(
                "__berth_launch_manifest",
                Function::new(ctx.clone(), |text: String| crate::agent::write_manifest(&text))?,
            )?;
            global.set("__berth_static", statics.as_str())?;
            for (name, value) in globals {
                global.set(*name, value.as_str())?;
            }
            ctx.eval::<(), _>(PRELUDE)?;
            Module::evaluate(ctx.clone(), BOOTSTRAP, bootstrap)?.finish::<()>()?;
            global.get::<_, Option<String>>("__berth_result")
        })();
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.to_owned());
        }
        if timed_out.load(Ordering::Relaxed) {
            return Err(format!("script timed out after {}s", timeout.as_secs()));
        }
        match result {
            Ok(Some(text)) => serde_json::from_str(&text).map_err(|error| error.to_string()),
            Ok(None) => Ok(Value::Null),
            Err(rquickjs::Error::WouldBlock) => Err("script never finished (a Promise was left pending)".to_owned()),
            Err(rquickjs::Error::Exception) => Err(exception(&ctx)),
            Err(error) => Err(error.to_string()),
        }
    })
}

/// 抛出的异常 → 文本：Error 取 message（宿主错误带 reason）+ 栈。
fn exception(ctx: &Ctx<'_>) -> String {
    let value: JsValue = ctx.catch();
    let Some(object) = value.as_object() else {
        return value
            .as_string()
            .and_then(|text| text.to_string().ok())
            .unwrap_or_else(|| "script threw a non-Error value".to_owned());
    };
    let field = |name: &str| {
        object
            .get::<_, Option<String>>(name)
            .ok()
            .flatten()
            .filter(|text| !text.is_empty())
    };
    let mut text = field("message").unwrap_or_else(|| "script error".to_owned());
    if let Some(reason) = field("reason") {
        text = format!("{text} ({reason})");
    }
    if let Some(stack) = field("stack") {
        text = format!("{text}\n{}", stack.trim_end());
    }
    text
}

/// 包内模块名都是规范化后的绝对路径；只能解析到包目录以内。
struct PackageResolver {
    root: PathBuf,
}

impl Resolver for PackageResolver {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        let candidate = if Path::new(name).is_absolute() {
            PathBuf::from(name)
        } else if name.starts_with("./") || name.starts_with("../") {
            if base == BOOTSTRAP {
                return Err(resolve_error(
                    base,
                    name,
                    "relative import from the bootstrap",
                ));
            }
            Path::new(base)
                .parent()
                .unwrap_or(Path::new("/"))
                .join(name)
        } else {
            return Err(resolve_error(
                base,
                name,
                "only package files can be imported (no npm packages)",
            ));
        };
        let resolved = std::fs::canonicalize(&candidate)
            .map_err(|_| resolve_error(base, name, "file not found"))?;
        if !resolved.starts_with(&self.root) {
            return Err(resolve_error(base, name, "outside the plugin package"));
        }
        Ok(resolved.to_string_lossy().into_owned())
    }
}

fn resolve_error(base: &str, name: &str, why: &str) -> rquickjs::Error {
    rquickjs::Error::new_resolving_message(base, name, why)
}

struct PackageLoader;

impl Loader for PackageLoader {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js, rquickjs::module::Declared>> {
        let source = std::fs::read_to_string(name)
            .map_err(|error| rquickjs::Error::new_loading_message(name, error.to_string()))?;
        Module::declare(ctx.clone(), name, source)
    }
}

/// 字符串 → JS 字符串字面量（import 路径拼进引导模块用）。
pub(crate) fn js_string(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn host(dir: &Path, permissions: &[&str]) -> Host {
        Host {
            plugin_id: "demo".into(),
            package: dir.to_path_buf(),
            permissions: permissions
                .iter()
                .map(|item| (*item).to_owned())
                .collect::<BTreeSet<_>>(),
            state_dir: dir.join("state"),
            project: Box::new(|| Value::Null),
            sessions: Default::default(),
            cancel: Default::default(),
        }
    }

    fn import_default(dir: &Path, file: &str, source: &str) -> String {
        let path = dir.join(file);
        std::fs::write(&path, source).unwrap();
        format!(
            "import f from {};\nglobalThis.__berth_result = JSON.stringify(await f());",
            js_string(&std::fs::canonicalize(path).unwrap().to_string_lossy())
        )
    }

    #[test]
    fn module_calls_host_and_imports_package_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("lib.js"),
            "export const twice = (x) => x * 2;",
        )
        .unwrap();
        let bootstrap = import_default(
            dir.path(),
            "main.js",
            r#"import { twice } from "./lib.js";
               export default async () => {
                 const toml = await berth.data.parseToml("n = 21");
                 return { n: twice(toml.n), platform: typeof berth.env.platform };
               }"#,
        );
        let result = run(host(dir.path(), &[]), &bootstrap, &[]).unwrap();
        assert_eq!(result, json!({"n": 42, "platform": "string"}));
    }

    #[test]
    fn missing_permission_rejects_with_denied() {
        let dir = tempfile::tempdir().unwrap();
        let bootstrap = import_default(
            dir.path(),
            "main.js",
            r#"export default async () => {
                 try { await berth.fs.readText("/etc/hostname"); return "read" }
                 catch (error) { return error.reason }
               }"#,
        );
        assert_eq!(
            run(host(dir.path(), &[]), &bootstrap, &[]).unwrap(),
            json!("denied")
        );
    }

    #[test]
    fn page_namespaces_reject_unsupported_and_npm_imports_fail() {
        let dir = tempfile::tempdir().unwrap();
        let bootstrap = import_default(
            dir.path(),
            "main.js",
            r#"export default () => berth.ui.notify("x").catch((error) => error.reason)"#,
        );
        assert_eq!(
            run(host(dir.path(), &[]), &bootstrap, &[]).unwrap(),
            json!("unsupported")
        );
        let bootstrap = import_default(
            dir.path(),
            "npm.js",
            r#"import x from "lodash"; export default () => x"#,
        );
        assert!(run(host(dir.path(), &[]), &bootstrap, &[])
            .unwrap_err()
            .contains("no npm packages"));
    }

    #[test]
    fn cancel_interrupts_a_busy_script() {
        let dir = tempfile::tempdir().unwrap();
        let bootstrap = import_default(dir.path(), "main.js", "export default () => { while (true) {} }");
        let host = host(dir.path(), &[]);
        let flag = std::sync::Arc::clone(&host.cancel);
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            flag.store(true, std::sync::atomic::Ordering::Relaxed);
        });
        let started = std::time::Instant::now();
        assert_eq!(run(host, &bootstrap, &[]).unwrap_err(), CANCELLED);
        assert!(started.elapsed() < std::time::Duration::from_millis(300));
    }

    #[test]
    fn thrown_errors_come_back_as_text() {
        let dir = tempfile::tempdir().unwrap();
        let bootstrap = import_default(
            dir.path(),
            "main.js",
            r#"export default () => { throw new Error("boom") }"#,
        );
        assert!(run(host(dir.path(), &[]), &bootstrap, &[])
            .unwrap_err()
            .starts_with("boom"));
    }

    #[test]
    fn timeout_interrupts_infinite_loop_without_external_cancel() {
        let dir = tempfile::tempdir().unwrap();
        let bootstrap = import_default(
            dir.path(),
            "loop.js",
            "export default () => { while (true) {} }",
        );
        let started = Instant::now();
        let err = run_with_limits(
            host(dir.path(), &[]),
            &bootstrap,
            &[],
            DEFAULT_MEMORY_LIMIT,
            DEFAULT_MAX_STACK_SIZE,
            Duration::from_millis(80),
        )
        .unwrap_err();
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn memory_limit_rejects_runaway_allocation() {
        let dir = tempfile::tempdir().unwrap();
        let bootstrap = import_default(
            dir.path(),
            "oom.js",
            r#"export default () => { const a = []; while (true) { a.push("x".repeat(1024 * 256)); } }"#,
        );
        let err = run_with_limits(
            host(dir.path(), &[]),
            &bootstrap,
            &[],
            4 * 1024 * 1024,
            DEFAULT_MAX_STACK_SIZE,
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn host_io_longer_than_js_timeout_is_not_killed() {
        let dir = tempfile::tempdir().unwrap();
        let bootstrap = import_default(
            dir.path(),
            "slow_io.js",
            r#"export default async () => {
                const res = await berth.process.exec("sleep", ["0.15"]);
                return res.code;
            }"#,
        );
        let result = run_with_limits(
            host(dir.path(), &["process"]),
            &bootstrap,
            &[],
            DEFAULT_MEMORY_LIMIT,
            DEFAULT_MAX_STACK_SIZE,
            Duration::from_millis(80),
        )
        .unwrap();
        assert_eq!(result, json!(0));
    }
}
