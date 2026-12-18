//! 核心命令路由表：命令名 → async handler。入参是参数对象（键为 camelCase），出参与错误按 serde
//! 序列化；线上形状沿用原 Tauri IPC，前端与远程页面都依赖它，不改。桌面与远程访问先查这里。
//!
//! 新命令在所属领域的 `routes` 里用 [`routes!`] 登记一行即可，桌面与远程同时可用。

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

use crate::Core;

pub use crate::remote::{HeaderMap, InvokeBody, InvokeResponseBody};

/// 成功响应（JSON 或原始字节）或错误值（JSON）。
pub type Reply = Result<InvokeResponseBody, Value>;
pub type Pending = Pin<Box<dyn Future<Output = Reply> + Send>>;
pub type Handler = fn(Arc<Core>, Caller, InvokeBody, HeaderMap) -> Pending;

/// 发起命令的窗口：桌面是调用的 webview（label 与可见性），远程页面一律以主窗口身份执行。
/// 只有「仅主窗口」「按窗口归属」的命令会看它，命令参数与线上契约不因此改变。
#[derive(Clone)]
pub struct Caller {
    pub window: String,
    visible: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Caller {
    pub const MAIN: &'static str = "main";

    pub fn new(window: impl Into<String>, visible: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self {
            window: window.into(),
            visible: Arc::new(visible),
        }
    }

    /// 远程页面与无头宿主：主窗口，总在显示。
    pub fn main() -> Self {
        Self::new(Self::MAIN, || true)
    }

    pub fn is_main(&self) -> bool {
        self.window == Self::MAIN
    }

    /// 桌面上按需查询（Linux 上要等主线程回话），只在命令确实要看时调。
    pub fn visible(&self) -> bool {
        (self.visible)()
    }
}
pub type Table = HashMap<&'static str, Handler>;

static ROUTES: LazyLock<Table> = LazyLock::new(|| {
    let mut table = Table::new();
    crate::commands::routes(&mut table);
    crate::control::routes(&mut table);
    crate::devices::routes(&mut table);
    crate::git::routes(&mut table);
    crate::knowledge::routes(&mut table);
    crate::remote::routes(&mut table);
    table
});

pub fn find(cmd: &str) -> Option<Handler> {
    ROUTES.get(cmd).copied()
}

/// 执行一条核心命令（支持 JSON 或原始字节体 + 请求头）；不认识的命令返回 `None`，由宿主回退到自己的命令。
pub fn dispatch_request(
    core: &Arc<Core>,
    caller: Caller,
    cmd: &str,
    body: InvokeBody,
    headers: HeaderMap,
) -> Option<Pending> {
    find(cmd).map(|handler| handler(core.clone(), caller, body, headers))
}

/// 便捷入口：以 JSON 参数执行一条核心命令；不认识的命令返回 `None`，由宿主回退到自己的命令。
pub fn dispatch(core: &Arc<Core>, caller: Caller, cmd: &str, args: Value) -> Option<Pending> {
    dispatch_request(core, caller, cmd, InvokeBody::Json(args), HeaderMap::new())
}

pub fn names() -> impl Iterator<Item = &'static str> {
    ROUTES.keys().copied()
}

/// 参数对象；没带参数（`null`）按空对象处理。
pub fn args<T: DeserializeOwned>(cmd: &str, args: Value) -> Result<T, Value> {
    let args = if args.is_null() {
        Value::Object(Default::default())
    } else {
        args
    };
    serde_json::from_value(args)
        .map_err(|error| Value::String(format!("invalid args for command `{cmd}`: {error}")))
}

pub fn reply<T: Serialize, E: Serialize>(result: Result<T, E>) -> Reply {
    match result {
        Ok(value) => serde_json::to_string(&value)
            .map(InvokeResponseBody::Json)
            .map_err(|error| Value::String(error.to_string())),
        Err(error) => Err(serde_json::to_value(error).unwrap_or(Value::Null)),
    }
}

/// 原始字节响应（如 PDF 区间读取）：成功返回 `InvokeResponseBody::Raw`，失败返回 JSON 错误。
pub fn reply_raw<E: Serialize>(result: Result<Vec<u8>, E>) -> Reply {
    match result {
        Ok(bytes) => Ok(InvokeResponseBody::Raw(bytes)),
        Err(error) => Err(serde_json::to_value(error).unwrap_or(Value::Null)),
    }
}

/// 登记一条命令路由；重名直接 panic，防止后登记的路由静默覆盖前者。
pub fn register(table: &mut Table, name: &'static str, handler: Handler) {
    assert!(
        table.insert(name, handler).is_none(),
        "duplicate core command route: `{name}`"
    );
}

/// 登记命令：`name(core, arg: Type, ...) => 表达式（Future<Output = Result<T, E>>，E 可序列化）;`。
/// 参数名转 camelCase 取值（沿用原 Tauri IPC 的线上约定）；`core` 是 `Arc<Core>`，不用时照写。要看调用窗口的写
/// `name(core | caller, ...)`，`caller` 是 [`Caller`]。
#[macro_export]
macro_rules! routes {
    ($table:ident; $( $name:ident ( $core:ident $(| $caller:ident)? $(, $arg:ident : $ty:ty)* $(,)? ) => $body:expr ;)*) => {
        $(
            $crate::router::register(
                $table,
                stringify!($name),
                |core: ::std::sync::Arc<$crate::Core>,
                 caller: $crate::router::Caller,
                 body: $crate::router::InvokeBody,
                 _headers: $crate::router::HeaderMap|
                 -> $crate::router::Pending {
                    Box::pin(async move {
                        let args = match body {
                            $crate::router::InvokeBody::Json(args) => args,
                            $crate::router::InvokeBody::Raw(_) => {
                                return Err(::serde_json::Value::String(format!(
                                    "{} expects JSON arguments",
                                    stringify!($name)
                                )));
                            }
                        };
                        #[derive(::serde::Deserialize)]
                        #[serde(rename_all = "camelCase")]
                        struct Args { $($arg: $ty,)* }
                        let Args { $($arg,)* } = $crate::router::args::<Args>(stringify!($name), args)?;
                        #[allow(unused_variables)]
                        let $core = core;
                        let _ = &caller;
                        $(let $caller = caller;)?
                        $crate::router::reply($body.await)
                    })
                },
            );
        )*
    };
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    async fn core(dir: &std::path::Path) -> Arc<Core> {
        Arc::new(Core::new(
            crate::db::open(dir, "test").await.unwrap(),
            dir.to_path_buf(),
            crate::event_bridge::EventEmitter::Noop,
            crate::terminal::manager::TerminalManager::new(),
        ))
    }

    #[tokio::test]
    async fn routes_take_tauri_shaped_args_and_return_serde_errors() {
        let data = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(repo.path())
            .status()
            .unwrap();
        std::fs::write(repo.path().join("a.txt"), "a").unwrap();
        let core = core(data.path()).await;
        let path = repo.path().to_string_lossy().to_string();

        let ok = dispatch(&core, Caller::main(), "git_status", json!({"path": path, "showAllUntracked": true}))
            .unwrap()
            .await
            .unwrap();
        let InvokeResponseBody::Json(ok) = ok else {
            panic!("expected json response");
        };
        assert_eq!(serde_json::from_str::<Value>(&ok).unwrap(), json!([{"status": "??", "file": "a.txt"}]));

        let not_repo = dispatch(&core, Caller::main(), "git_status", json!({"path": data.path()}))
            .unwrap()
            .await
            .unwrap_err();
        assert_eq!(not_repo["code"], "not_a_git_repository");

        let missing = dispatch(&core, Caller::main(), "git_status", Value::Null).unwrap().await.unwrap_err();
        assert!(missing.as_str().unwrap().contains("missing field `path`"));

        assert!(dispatch(&core, Caller::main(), "start_file_drag", json!({})).is_none());
    }

    #[test]
    #[should_panic(expected = "duplicate core command route: `dup_cmd`")]
    fn duplicate_route_panics() {
        let mut table = Table::new();
        let noop: Handler = |_core, _caller, _body, _headers| {
            Box::pin(async { Ok(InvokeResponseBody::Json("null".to_owned())) })
        };
        register(&mut table, "dup_cmd", noop);
        register(&mut table, "dup_cmd", noop);
    }

    /// 完整性防回归：确保每个核心域的关键命令（含 Raw 路由）都已挂入全局路由表，
    /// 防止后续重构漏挂 `xxx::routes(table)`。
    #[test]
    fn core_routes_cover_all_domains() {
        let registered: std::collections::HashSet<&'static str> = names().collect();
        let required = [
            // terminal（含 Raw 写入）
            "terminal_create",
            "terminal_list_sessions",
            "terminal_get_session",
            "terminal_send_key",
            "terminal_send_line",
            "terminal_detach",
            "terminal_resize_attached",
            "terminal_set_attached_visible",
            "terminal_terminate",
            "terminal_remove_record",
            "terminal_capture_history",
            "terminal_write_attached_raw",
            // file_io（文本 + Raw 二进制）
            "save_text_file",
            "save_binary_file",
            // pdf_preview（含 Raw 区间返回）
            "open_local_pdf_source",
            "read_local_pdf_range",
            "close_local_pdf_source",
            // model_provider / usage
            "list_model_providers",
            "read_account_usage",
            // git / knowledge
            "git_status",
            "capture_web_source",
            // folder_commands / folders / conversations / workspace_files / workspace_state
            "list_folder_commands",
            "get_folder",
            "list_all_conversations",
            "get_home_directory",
            "start_workspace_state_stream",
            // current_document / control / devices / remote
            "set_current_document_context",
            "set_current_workspace_terminal",
            "device_fetch",
            "device_fetch_cancel",
            "get_remote_access",
            // system_settings / primary_tabs / logging / quick_messages
            "get_system_language_settings",
            "list_primary_tabs",
            "get_log_settings",
            "quick_messages_list",
        ];
        for cmd in required {
            assert!(
                registered.contains(cmd) && find(cmd).is_some(),
                "missing expected core route `{cmd}`"
            );
        }
    }

    /// 正式版里 BERTH_HOME 与应用数据目录是两个地方（dev 里两者相同，测不出来）：
    /// Hub 轻资产必须读写 BERTH_HOME，误用 `core.data_dir` 时这里会列不出专家。
    #[tokio::test]
    async fn hub_asset_routes_use_berth_home_not_data_dir() {
        let lock = berth_tool_core::paths::TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        let data = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join("experts")).unwrap();
        std::fs::write(home.path().join("experts").join("probe.json"), r#"{"name":"probe"}"#).unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());

        let core = core(data.path()).await;
        let reply = dispatch(&core, Caller::main(), "hub_sync_list_local_assets", Value::Null)
            .unwrap()
            .await;
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }

        let InvokeResponseBody::Json(body) = reply.unwrap() else {
            panic!("expected json response");
        };
        let assets: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(assets["experts"][0]["id"], "probe");
    }

    #[tokio::test]
    async fn device_fetch_routes_dispatch_from_core_router() {
        let data = tempfile::tempdir().unwrap();
        let core = core(data.path()).await;

        // 缺少 berth-device 请求头时返回结构化参数错误，而不是未找到路由
        let err = dispatch_request(
            &core,
            Caller::main(),
            "device_fetch",
            InvokeBody::Raw(Vec::new()),
            HeaderMap::new(),
        )
        .expect("device_fetch route registered")
        .await
        .expect_err("missing berth-device header should error");
        assert_eq!(err["code"], "invalid_input");

        // device_fetch_cancel 安全返回 null
        let ok = dispatch(
            &core,
            Caller::main(),
            "device_fetch_cancel",
            json!({ "token": "nonexistent-token" }),
        )
        .expect("device_fetch_cancel route registered")
        .await
        .expect("device_fetch_cancel should succeed");
        assert!(matches!(ok, InvokeResponseBody::Json(ref s) if s == "null"));
    }
}
