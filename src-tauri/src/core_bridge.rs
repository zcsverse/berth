//! 桌面接到 `berth-core`：Tauri invoke 先查核心路由表；远程访问服务的桌面外壳。

use std::sync::{Arc, OnceLock};

use berth_core::remote::{
    BrowserStreamSession, InvokeBody, InvokeError, InvokeResponse, InvokeResponseBody, Pending,
    Shell,
};
use berth_core::Core;
use tauri::http::HeaderMap;
use tauri::ipc::{self, CallbackFn, Invoke};
use tauri::webview::InvokeRequest;
use tauri::{Listener, Manager};

use crate::app_error::AppCommandError;

/// 桌面主窗口：远程浏览器的命令都以它的身份执行（同一套 ACL 与窗口作用域）。
const MAIN_WINDOW: &str = "main";

/// 允许调用核心路由表的桌面窗口白名单，与 `src-tauri/capabilities/default.json` 的 `windows` 保持一致。
/// `invoke_handler` 在 Tauri ACL 之前拦截核心命令，因此必须先校验调用窗口，防止未知/非信任
/// webview 绕过 ACL 直接访问 `berth-core`。
fn is_trusted_window(label: &str) -> bool {
    matches!(label, "main" | "import-sessions" | "pet" | "pet-panel")
        || label.starts_with("commit-")
        || label.starts_with("merge-")
        || label.starts_with("stash-")
        || label.starts_with("push-")
}

/// 包住 `generate_handler!` 的结果：核心路由表里的命令由核心执行，其余照旧。
pub fn invoke_handler<R: tauri::Runtime>(
    legacy: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let Some(handler) = berth_core::router::find(invoke.message.command()) else {
            return legacy(invoke);
        };
        let webview = invoke.message.webview();
        if !is_trusted_window(webview.label()) {
            tracing::warn!(
                "[core_bridge] rejected core command `{}` from untrusted webview `{}`",
                invoke.message.command(),
                webview.label()
            );
            invoke.resolver.reject(format!(
                "webview `{}` is not allowed to invoke `{}`",
                webview.label(),
                invoke.message.command()
            ));
            return true;
        }
        // 核心在 setup 里就绪，页面在那之后才发命令。
        let Some(core) = invoke
            .message
            .webview_ref()
            .try_state::<Arc<Core>>()
            .map(|core| core.inner().clone())
        else {
            invoke.resolver.reject("Berth core is not ready");
            return true;
        };
        let body = match invoke.message.payload().clone() {
            ipc::InvokeBody::Json(args) => InvokeBody::Json(args),
            ipc::InvokeBody::Raw(bytes) => InvokeBody::Raw(bytes),
        };
        let headers = invoke.message.headers().clone();
        let window = webview.window();
        let caller = berth_core::router::Caller::new(webview.label(), move || {
            window.is_visible().unwrap_or(false)
        });
        invoke.resolver.respond_async_serialized(async move {
            handler(core, caller, body, headers)
                .await
                .map(|body| match body {
                    InvokeResponseBody::Json(json) => ipc::InvokeResponseBody::Json(json),
                    InvokeResponseBody::Raw(bytes) => ipc::InvokeResponseBody::Raw(bytes),
                })
                .map_err(ipc::InvokeError)
        });
        true
    }
}

/// 从 Tauri 配置读取静态确定的应用源（与 `tauri::Manager::get_app_url` 对齐）：
/// dev 模式取 `build.dev_url`，正式版若配置了远程 `frontendDist` 则取其 URL。
fn configured_app_url<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<tauri::Url> {
    if tauri::is_dev() {
        return app.config().build.dev_url.clone();
    }
    match app.config().build.frontend_dist.as_ref() {
        Some(tauri::utils::config::FrontendDist::Url(url)) => Some(url.clone()),
        _ => None,
    }
}

/// 判断 URL 是否属于 Tauri 内嵌资源的应用协议源（CEF 为 `http(s)://tauri.localhost`，
/// MockRuntime / WKWebView 为 `tauri://localhost`）。
/// CEF 窗口刚创建时的 `data:` / `about:blank` 占位页必须返回 `false`，防止污染缓存。
fn is_app_protocol_url(url: &tauri::Url) -> bool {
    url.scheme() == "tauri"
        || (matches!(url.scheme(), "http" | "https")
            && url.host_str() == Some("tauri.localhost"))
}

/// 当前运行时对应的内嵌资源应用协议回退源：
/// `MockRuntime`（`--headless`）使用 `tauri://localhost`，CEF 三平台一致使用 `http://tauri.localhost/`。
fn fallback_app_protocol_url() -> tauri::Url {
    let raw = if *crate::HEADLESS {
        "tauri://localhost"
    } else {
        "http://tauri.localhost/"
    };
    tauri::Url::parse(raw).expect("static app protocol url is valid")
}

/// 应用主界面的本地源 URL（单一权威来源，供 `TauriShell` 鉴权与浏览器 Tab 防自嵌套共用）。
pub fn app_local_url<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Url {
    configured_app_url(app).unwrap_or_else(fallback_app_protocol_url)
}

/// 启动远程访问服务（核心）。
pub async fn host_remote<R: tauri::Runtime>(app: tauri::AppHandle<R>)
where
    R::WebviewDispatcher: tauri_runtime_cef::AsCefWebviewDispatcher,
    R::RuntimeWebviewAttributes: tauri_runtime_cef::AsCefWebviewAttributes,
{
    let core = app.state::<Arc<Core>>().inner().clone();
    let shell = Arc::new(TauriShell {
        app,
        main_url: OnceLock::new(),
    });
    berth_core::remote::host(core, shell).await;
}

struct TauriShell<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    /// 主窗口本地应用源，只用来让 IPC 按本地来源鉴权，确定后只取一次。`webview.url()` 在 Linux 上
    /// 同步等主线程回话：每条命令都取的话，主线程一忙，命令就跟着停住；且 CEF 启动初期可能是
    /// `data:` / `about:blank` 占位页，占位页不得写入缓存。
    main_url: OnceLock<tauri::Url>,
}

impl<R: tauri::Runtime> TauriShell<R> {
    fn resolve_main_url(&self, webview: &tauri::Webview<R>) -> tauri::Url {
        if let Some(url) = self.main_url.get() {
            return url.clone();
        }
        // dev 模式或配置了远程 frontendDist 时，直接以 Tauri 配置为准，不触碰 webview.url()。
        if let Some(url) = configured_app_url(&self.app) {
            return self.main_url.get_or_init(|| url).clone();
        }
        // 正式版内嵌资源：只有 webview 已切到真实应用协议源时才缓存，避免缓存 CEF 初始占位页。
        if let Ok(url) = webview.url() {
            if is_app_protocol_url(&url) {
                return self.main_url.get_or_init(|| url).clone();
            }
        }
        fallback_app_protocol_url()
    }
}

fn failure(message: String) -> InvokeResponse {
    InvokeResponse::Err(InvokeError(serde_json::Value::String(message)))
}

#[async_trait::async_trait]
impl<R: tauri::Runtime> Shell for TauriShell<R>
where
    R::WebviewDispatcher: tauri_runtime_cef::AsCefWebviewDispatcher,
    R::RuntimeWebviewAttributes: tauri_runtime_cef::AsCefWebviewAttributes,
{
    /// 交给主窗口 webview 的 `on_message`：与 webview 自己的 IPC 一样在主线程分发，走 Tauri 的
    /// 命令分发与 ACL，同步命令的线程语义不变。
    fn invoke(&self, cmd: &str, body: InvokeBody, headers: HeaderMap) -> Pending {
        let ready = |response: InvokeResponse| -> Pending { Box::pin(async move { response }) };
        let Some(webview) = self.app.get_webview(MAIN_WINDOW) else {
            return ready(failure(
                "The Berth desktop main window is not open on the host.".into(),
            ));
        };
        let url = self.resolve_main_url(&webview);
        let request = InvokeRequest {
            cmd: cmd.to_owned(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url,
            body: match body {
                InvokeBody::Json(value) => ipc::InvokeBody::Json(value),
                InvokeBody::Raw(bytes) => ipc::InvokeBody::Raw(bytes),
            },
            headers,
            invoke_key: self.app.invoke_key().to_owned(),
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        let dispatched = self.app.run_on_main_thread(move || {
            webview.on_message(
                request,
                Box::new(move |_webview, _cmd, response, _callback, _error| {
                    let _ = tx.send(response);
                }),
            );
        });
        if let Err(error) = dispatched {
            return ready(failure(error.to_string()));
        }
        Box::pin(async move {
            match rx.await {
                Ok(ipc::InvokeResponse::Ok(ipc::InvokeResponseBody::Json(json))) => {
                    InvokeResponse::Ok(InvokeResponseBody::Json(json))
                }
                Ok(ipc::InvokeResponse::Ok(ipc::InvokeResponseBody::Raw(bytes))) => {
                    InvokeResponse::Ok(InvokeResponseBody::Raw(bytes))
                }
                Ok(ipc::InvokeResponse::Err(ipc::InvokeError(value))) => {
                    InvokeResponse::Err(InvokeError(value))
                }
                Err(_) => failure("The command was dropped without a response.".into()),
            }
        })
    }

    fn listen(&self, event: &str, deliver: Box<dyn Fn(&str) + Send + Sync>) {
        self.app
            .listen_any(event.to_owned(), move |event| deliver(event.payload()));
    }

    /// dev 转发 devUrl（Next dev server）；正式版读内嵌资源（自动补 `.html` / `index.html`）。
    async fn asset(
        &self,
        path: &str,
        query: &str,
        headers: &HeaderMap,
    ) -> Result<(String, Vec<u8>), String> {
        if tauri::is_dev() {
            let base = self
                .app
                .config()
                .build
                .dev_url
                .clone()
                .ok_or_else(|| "devUrl is not configured".to_owned())?;
            return berth_core::remote::assets::from_dev_server(base.as_str(), path, query, headers)
                .await;
        }
        let asset = self
            .app
            .asset_resolver()
            .get(path.to_owned())
            .ok_or_else(|| format!("{path} not found"))?;
        Ok((asset.mime_type, asset.bytes))
    }

    fn dev(&self) -> bool {
        tauri::is_dev()
    }

    fn headless(&self) -> bool {
        *crate::HEADLESS
    }

    fn start_browser_stream(
        &self,
        tab_id: String,
        url: Option<String>,
        width: f64,
        height: f64,
        dpr: f64,
    ) -> Option<BrowserStreamSession> {
        crate::commands::browser::start_browser_stream(
            self.app.clone(),
            tab_id,
            url,
            width,
            height,
            dpr,
        )
    }
}

/// 把页面的一个请求发给对方 GUI（`src/lib/transport/device.ts`）：原始字节体，路由信息在头里。
/// 响应 `[u32 头长][{status, headers}][体]`。
#[tauri::command]
pub async fn device_fetch(request: ipc::Request<'_>) -> Result<ipc::Response, AppCommandError> {
    let body = match request.body() {
        ipc::InvokeBody::Raw(data) => data.clone(),
        ipc::InvokeBody::Json(_) => Vec::new(),
    };
    berth_core::devices::fetch(request.headers(), body)
        .await
        .map(ipc::Response::new)
}

/// 页面中止了一个 [`device_fetch`]。
#[tauri::command]
pub fn device_fetch_cancel(token: String) {
    berth_core::devices::fetch_cancel(token);
}

/// 桌面 `http://berth-plugin.localhost/<插件>/<路径>`（CEF 三平台一致）。
/// 与主窗口不同源，页面 iframe 可以带 allow-same-origin 而碰不到宿主。
pub fn page_protocol(request: tauri::http::Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    let path = request.uri().path().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let response = match berth_core::tool::plugin_page::page_asset(&path, "'self'") {
            Ok(asset) => {
                let mut builder = tauri::http::Response::builder()
                    .header("Content-Type", asset.mime)
                    .header("Cache-Control", "no-cache");
                if let Some(csp) = asset.csp {
                    builder = builder.header("Content-Security-Policy", csp);
                }
                builder.body(asset.bytes)
            }
            Err(error) => tauri::http::Response::builder()
                .status(404)
                .header("Content-Type", "text/plain; charset=utf-8")
                .body(error.into_bytes()),
        };
        if let Ok(response) = response {
            responder.respond(response);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{is_app_protocol_url, is_trusted_window};

    #[test]
    fn trusted_window_allowlist_matches_capabilities() {
        assert!(is_trusted_window("main"));
        assert!(is_trusted_window("commit-123"));
        assert!(is_trusted_window("merge-456"));
        assert!(is_trusted_window("stash-1"));
        assert!(is_trusted_window("push-1"));
        assert!(is_trusted_window("import-sessions"));
        assert!(is_trusted_window("pet"));
        assert!(is_trusted_window("pet-panel"));

        assert!(!is_trusted_window("untrusted"));
        assert!(!is_trusted_window("plugin-frame"));
        assert!(!is_trusted_window("main-evil"));
        assert!(!is_trusted_window(""));
    }

    #[test]
    fn app_protocol_url_rejects_placeholders_and_remote_origins() {
        let ok = |raw: &str| is_app_protocol_url(&tauri::Url::parse(raw).unwrap());

        assert!(ok("http://tauri.localhost/workspace"));
        assert!(ok("https://tauri.localhost/workspace"));
        assert!(ok("tauri://localhost/workspace"));

        assert!(!ok("about:blank"));
        assert!(!ok("data:text/html;charset=utf-8,<html></html>"));
        assert!(!ok("http://localhost:3000/workspace"));
        assert!(!ok("https://example.com/"));
        assert!(!ok("http://tauri.localhost.evil.com/"));
    }
}
