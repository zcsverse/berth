//! 监听与路由：`/p/<服务商>/<协议>/<上游路径>` → 宿主解析出的上游地址 + `<上游路径>`。
//! 只认本机：绑定 loopback，`Host` 必须是本机地址（防 DNS rebinding），带 `Origin` 的
//! 浏览器请求一律拒绝（防网页借本机令牌调用）。

use std::convert::Infallible;
use std::future::Future;
use std::sync::Arc;

use bytes::Bytes;
use http::{header, HeaderMap, Request, Response, StatusCode};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;

use crate::{forward, plain, Credential, ProxyBody, UpstreamClient};

/// 请求体上限。补全请求带图片也在几十 MiB 内；超出视为异常，避免撑爆宿主进程。
const MAX_REQUEST_BODY_BYTES: usize = 64 * 1024 * 1024;
/// OTLP 遥测单包上限（正常事件几 KB，单次指标批次在 1 MiB 内）。
const MAX_TELEMETRY_BODY_BYTES: usize = 4 * 1024 * 1024;

/// 交给宿主处理的本机 OTLP 遥测上报（只收纯统计数字，不转发上游）。
pub struct TelemetryRequest {
    /// 去掉 `/otel` 前缀后的路径，如 `/v1/logs`、`/v1/metrics`。
    pub path: String,
    /// 调用方出示的本机令牌。
    pub token: String,
    /// `Content-Type`（如 `application/json` 或 `application/x-protobuf`）。
    pub content_type: String,
    /// 可选请求头 `x-berth-provider`（作为 OTLP resource attributes 的回退）。
    pub provider_header: Option<String>,
    /// 可选请求头 `x-berth-agent`（作为 OTLP resource attributes 的回退）。
    pub agent_header: Option<String>,
    /// 原始请求体字节。
    pub body: Bytes,
}

/// 交给宿主解析的一次路由。
pub struct RouteRequest {
    /// 路径里的服务商标识（宿主决定是 id 还是别的）。
    pub provider: String,
    /// 路径里的协议段（`chat` / `claude` / `gemini` …），宿主据此选端点。
    pub protocol: String,
    /// 调用方出示的假令牌。
    pub token: String,
    /// 请求体 JSON 的 `model`（只读），宿主可据此选分组 Key。
    pub model: Option<String>,
}

/// 宿主解析结果：上游根地址（`<上游路径>` 直接拼在其后）与真 key。
pub struct Route {
    pub upstream_base: String,
    pub key: String,
}

pub enum Denied {
    /// 服务商不存在、是官方档案，或协议没有端点。
    UnknownProvider,
    /// 令牌无效，或无权使用该服务商。
    InvalidToken,
}

/// 代理透传 2xx 响应完成后的旁路观测快照（只含协议/模型/首字延迟与含 usage 的片段）。
pub struct ProxyUsageTap {
    pub provider: String,
    pub protocol: String,
    pub request_model: Option<String>,
    pub status: u16,
    pub content_type: String,
    pub ttft_ms: i64,
    pub body: Vec<u8>,
}

pub trait Resolver: Send + Sync + 'static {
    fn resolve(&self, request: RouteRequest) -> impl Future<Output = Result<Route, Denied>> + Send;

    /// 可选：接收 `/otel/*` 标准 OTLP 遥测包。未实现时返回 `UnknownProvider`。
    fn ingest_telemetry(
        &self,
        _request: TelemetryRequest,
    ) -> impl Future<Output = Result<(), Denied>> + Send {
        async { Err(Denied::UnknownProvider) }
    }

    /// 可选：代理转发 2xx 响应结束后的旁路用量回调（仅未带 `~` 标记的路由触发）。
    fn on_proxy_response(&self, _tap: ProxyUsageTap) {}
}

/// 在 `listener` 上服务直到出错。`listener` 须绑定在 loopback 地址上。
pub async fn serve<R: Resolver>(
    listener: TcpListener,
    client: UpstreamClient,
    resolver: Arc<R>,
) -> std::io::Result<()> {
    let port = listener.local_addr()?.port();
    loop {
        let Ok((socket, _)) = listener.accept().await else {
            continue;
        };
        let client = client.clone();
        let resolver = resolver.clone();
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let client = client.clone();
                let resolver = resolver.clone();
                async move { Ok::<_, Infallible>(handle(&client, resolver, port, request).await) }
            });
            let _ = http1::Builder::new()
                .preserve_header_case(true)
                .auto_date_header(false)
                .serve_connection(TokioIo::new(socket), service)
                .await;
        });
    }
}

async fn handle<R: Resolver>(
    client: &UpstreamClient,
    resolver: Arc<R>,
    port: u16,
    request: Request<Incoming>,
) -> Response<ProxyBody> {
    if request.headers().contains_key(header::ORIGIN) {
        return plain(StatusCode::FORBIDDEN, "browser requests are not accepted");
    }
    if !is_local_host(request.headers(), port) {
        return plain(StatusCode::FORBIDDEN, "unexpected host");
    }
    if let Some(otel_path) = request.uri().path().strip_prefix("/otel") {
        let otel_path = otel_path.to_owned();
        let query = request.uri().query().map(str::to_owned);
        let Some(token) = presented_token(request.headers(), query.as_deref()) else {
            return plain(StatusCode::UNAUTHORIZED, "missing berth token");
        };
        let content_type = request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/json")
            .to_owned();
        let provider_header = request
            .headers()
            .get("x-berth-provider")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let agent_header = request
            .headers()
            .get("x-berth-agent")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let body: Bytes = match Limited::new(request.into_body(), MAX_TELEMETRY_BODY_BYTES)
            .collect()
            .await
        {
            Ok(collected) => collected.to_bytes(),
            Err(_) => return plain(StatusCode::PAYLOAD_TOO_LARGE, "telemetry body too large"),
        };
        return match resolver
            .ingest_telemetry(TelemetryRequest {
                path: otel_path,
                token,
                content_type,
                provider_header,
                agent_header,
                body,
            })
            .await
        {
            Ok(()) => plain(StatusCode::OK, "{}"),
            Err(Denied::UnknownProvider) => {
                plain(StatusCode::NOT_FOUND, "telemetry endpoint not enabled")
            }
            Err(Denied::InvalidToken) => plain(StatusCode::UNAUTHORIZED, "invalid berth token"),
        };
    }
    let Some((tap, provider, protocol, rest)) = split_route(request.uri().path()) else {
        return plain(
            StatusCode::NOT_FOUND,
            "expected /p/<provider>/<protocol>/<path>",
        );
    };
    let (raw_provider, protocol, rest) = (provider.to_owned(), protocol.to_owned(), rest.to_owned());
    // 旧版本把标记写在段尾（`<id>~`）：升级时仍在跑的会话还拿着这种地址。
    let (provider, should_tap) = match raw_provider.strip_suffix('~') {
        Some(stripped) if !stripped.is_empty() => (stripped.to_owned(), false),
        _ => (raw_provider, tap),
    };
    let query = request.uri().query().map(str::to_owned);
    let Some(token) = presented_token(request.headers(), query.as_deref()) else {
        return plain(StatusCode::UNAUTHORIZED, "missing berth token");
    };
    let (parts, body) = request.into_parts();
    let body: Bytes = match Limited::new(body, MAX_REQUEST_BODY_BYTES).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => return plain(StatusCode::PAYLOAD_TOO_LARGE, "request body too large"),
    };
    let model = serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|value| value.get("model")?.as_str().map(str::to_owned));
    let route = match resolver
        .resolve(RouteRequest {
            provider: provider.clone(),
            protocol: protocol.clone(),
            token: token.clone(),
            model: model.clone(),
        })
        .await
    {
        Ok(route) => route,
        Err(Denied::UnknownProvider) => {
            return plain(StatusCode::NOT_FOUND, "unknown provider or protocol")
        }
        Err(Denied::InvalidToken) => return plain(StatusCode::UNAUTHORIZED, "invalid berth token"),
    };
    let credential = Credential {
        token: &token,
        key: &route.key,
    };
    let url = upstream_url(&route.upstream_base, &rest, query.as_deref(), credential);
    let on_done = should_tap.then(|| {
        let resolver = resolver.clone();
        let provider = provider.clone();
        let protocol = protocol.clone();
        let request_model = model.clone();
        Box::new(move |status: u16, content_type: String, ttft_ms: i64, body: Vec<u8>| {
            resolver.on_proxy_response(ProxyUsageTap {
                provider,
                protocol,
                request_model,
                status,
                content_type,
                ttft_ms,
                body,
            });
        }) as Box<dyn FnOnce(u16, String, i64, Vec<u8>) + Send + Sync + 'static>
    });
    forward(client, parts, body, &url, credential, on_done).await
}

fn is_local_host(headers: &HeaderMap, port: u16) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|name| host.eq_ignore_ascii_case(&format!("{name}:{port}")))
}

/// `/p/<provider>/<protocol>[/<rest>]` → (是否旁路记账, provider, protocol, `/<rest>` 或空串)；
/// `/p-notap/…` 同形，由 Agent 自己上报用量，代理不记账。
fn split_route(path: &str) -> Option<(bool, &str, &str, &str)> {
    let (tap, route) = match path.strip_prefix("/p-notap/") {
        Some(route) => (false, route),
        None => (true, path.strip_prefix("/p/")?),
    };
    let (provider, route) = route.split_once('/')?;
    let (protocol, rest) = match route.find('/') {
        Some(index) => route.split_at(index),
        None => (route, ""),
    };
    (!provider.is_empty() && !protocol.is_empty()).then_some((tap, provider, protocol, rest))
}

/// 调用方出示的令牌：`Authorization: Bearer`、`x-api-key`、`x-goog-api-key`、`?key=`；
/// 都没有时，任意请求头或查询参数里的 `berth-tk-…`（Brave 的 `X-Subscription-Token`、
/// SerpAPI 的 `?api_key=` 等，令牌放在服务商文档要求 key 放的地方即可）。
fn presented_token(headers: &HeaderMap, query: Option<&str>) -> Option<String> {
    let header_value = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let bearer = header_value("authorization").and_then(|value| {
        let (scheme, token) = value.split_once(' ')?;
        scheme.eq_ignore_ascii_case("bearer").then_some(token)
    });
    bearer
        .or_else(|| header_value("x-api-key"))
        .or_else(|| header_value("x-goog-api-key"))
        .or_else(|| query?.split('&').find_map(|pair| pair.strip_prefix("key=")))
        .or_else(|| {
            headers
                .values()
                .filter_map(|value| value.to_str().ok())
                .chain(query.into_iter().flat_map(|query| query.split('&')))
                .find_map(berth_token_in)
        })
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
}

/// 文本里的 `berth-tk-<字母数字>`（令牌形态见宿主的 `token()`）。
fn berth_token_in(text: &str) -> Option<&str> {
    let start = text.find(TOKEN_PREFIX)?;
    let tail = &text[start..];
    let end = TOKEN_PREFIX.len()
        + tail[TOKEN_PREFIX.len()..]
            .find(|c: char| !c.is_ascii_alphanumeric())
            .unwrap_or(tail.len() - TOKEN_PREFIX.len());
    (end > TOKEN_PREFIX.len()).then(|| &tail[..end])
}

const TOKEN_PREFIX: &str = "berth-tk-";

/// 上游地址 = 根地址 + 剩余路径 + 查询（值恰为令牌的参数换成真 key，参数名与其余参数原样；
/// 档案没有 Key 时去掉该参数）。根地址已以版本段结尾（`…/v1`）而剩余路径又以同一段开头时只留一段：
/// 插件拿到的代理地址不带版本，按 OpenAI 惯例补 `/v1`，看不到上游自己带没带。
// ponytail: 真 key 不做百分号编码；各家 key 均为 URL 安全字符，遇到例外再编码。
fn upstream_url(base: &str, rest: &str, query: Option<&str>, credential: Credential<'_>) -> String {
    let base = base.trim_end_matches('/');
    let version = base.rsplit('/').next().filter(|tail| {
        tail.len() >= 2 && tail.starts_with('v') && tail[1..].starts_with(|c: char| c.is_ascii_digit())
    });
    let rest = match version.and_then(|version| rest.strip_prefix('/')?.strip_prefix(version)) {
        Some(tail) if tail.is_empty() || tail.starts_with('/') => tail,
        _ => rest,
    };
    let mut url = format!("{base}{rest}");
    if let Some(query) = query {
        let query: Vec<String> = query
            .split('&')
            .filter_map(|pair| match pair.split_once('=') {
                // 无 Key 的档案：令牌参数整个去掉。
                Some((_, value)) if value == credential.token && credential.key.is_empty() => None,
                Some((name, value)) if value == credential.token => {
                    Some(format!("{name}={}", credential.key))
                }
                _ => Some(pair.to_owned()),
            })
            .collect();
        if !query.is_empty() {
            url.push('?');
            url.push_str(&query.join("&"));
        }
    }
    url
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderValue;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(n, v)| {
                (
                    header::HeaderName::from_static(n),
                    HeaderValue::from_static(v),
                )
            })
            .collect()
    }

    #[test]
    fn splits_provider_protocol_and_rest() {
        assert_eq!(
            split_route("/p/68/chat/v1/chat/completions"),
            Some((true, "68", "chat", "/v1/chat/completions"))
        );
        assert_eq!(split_route("/p/68/claude"), Some((true, "68", "claude", "")));
        // 跳过记账的地址后面再拼分组，分组仍完整。
        let url = format!("{}~2/claude", crate::provider_base_url_no_tap(1, 68));
        assert_eq!(
            split_route(url.strip_prefix("http://127.0.0.1:1").unwrap()),
            Some((false, "68~2", "claude", ""))
        );
        assert_eq!(split_route("/p/68"), None);
        assert_eq!(split_route("/p//chat/x"), None);
        assert_eq!(split_route("/v1/chat"), None);
    }

    #[test]
    fn finds_token_wherever_the_client_put_it() {
        let token = |pairs, query| presented_token(&headers(pairs), query);
        assert_eq!(
            token(&[("authorization", "Bearer tk")], None).as_deref(),
            Some("tk")
        );
        assert_eq!(token(&[("x-api-key", "tk")], None).as_deref(), Some("tk"));
        assert_eq!(
            token(&[("x-goog-api-key", "tk")], None).as_deref(),
            Some("tk")
        );
        assert_eq!(token(&[], Some("alt=sse&key=tk")).as_deref(), Some("tk"));
        assert_eq!(token(&[("authorization", "Basic tk")], None), None);
        assert_eq!(token(&[], None), None);
        // 其他位置只认 `berth-tk-` 前缀的令牌。
        assert_eq!(
            token(&[("x-subscription-token", "berth-tk-ab12")], None).as_deref(),
            Some("berth-tk-ab12")
        );
        assert_eq!(
            token(&[], Some("q=x&api_key=berth-tk-ab12&n=1")).as_deref(),
            Some("berth-tk-ab12")
        );
        assert_eq!(token(&[("x-other", "tk")], Some("api_key=tk")), None);
        assert_eq!(token(&[("x-other", "berth-tk-")], None), None);
    }

    #[test]
    fn only_local_hosts_on_our_port_are_accepted() {
        assert!(is_local_host(
            &headers(&[("host", "127.0.0.1:15722")]),
            15722
        ));
        assert!(is_local_host(
            &headers(&[("host", "localhost:15722")]),
            15722
        ));
        assert!(!is_local_host(
            &headers(&[("host", "evil.example:15722")]),
            15722
        ));
        assert!(!is_local_host(&headers(&[("host", "127.0.0.1:80")]), 15722));
        assert!(!is_local_host(&headers(&[]), 15722));
    }

    #[test]
    fn swaps_only_the_token_query_pair() {
        let credential = Credential {
            token: "tk",
            key: "real",
        };
        assert_eq!(
            upstream_url(
                "https://g.example/",
                "/v1/m:stream",
                Some("alt=sse&key=tk"),
                credential
            ),
            "https://g.example/v1/m:stream?alt=sse&key=real"
        );
        assert_eq!(
            upstream_url(
                "https://serpapi.example",
                "/search",
                Some("q=cats&api_key=tk&engine=google"),
                credential
            ),
            "https://serpapi.example/search?q=cats&api_key=real&engine=google"
        );
        let keyless = Credential {
            token: "tk",
            key: "",
        };
        assert_eq!(
            upstream_url(
                "http://127.0.0.1:11434",
                "/api/tags",
                Some("key=tk"),
                keyless
            ),
            "http://127.0.0.1:11434/api/tags"
        );
        assert_eq!(
            upstream_url("http://h", "/x", Some("a=1&key=tk"), keyless),
            "http://h/x?a=1"
        );
        assert_eq!(
            upstream_url(
                "https://api.deepseek.com",
                "/chat/completions",
                None,
                credential
            ),
            "https://api.deepseek.com/chat/completions"
        );
    }

    #[test]
    fn versioned_base_does_not_double_the_version() {
        let credential = Credential { token: "tk", key: "real" };
        let url = |base, rest| upstream_url(base, rest, None, credential);
        assert_eq!(url("https://h/v1", "/v1/chat/completions"), "https://h/v1/chat/completions");
        assert_eq!(url("https://h/v1/", "/v1"), "https://h/v1");
        assert_eq!(url("https://h/v1", "/chat/completions"), "https://h/v1/chat/completions");
        // 不同版本、只是前缀相同的段都原样拼。
        assert_eq!(url("https://h/v1", "/v1beta/models"), "https://h/v1/v1beta/models");
        assert_eq!(url("https://h/v1beta", "/v1/models"), "https://h/v1beta/v1/models");
        assert_eq!(url("https://h/api", "/v1/models"), "https://h/api/v1/models");
    }
}
