//! 守望节点 Hub 星型控制面与手机免 VPN HTTPS 网关服务。

use std::net::SocketAddr;
use std::path::Path;
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use berth_node::api::Lane;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Bytes, Frame, Incoming};
use hyper::client::conn::http1 as client_http1;
use hyper::header::{
    HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CACHE_CONTROL, CONNECTION, CONTENT_TYPE,
    COOKIE, ETAG, IF_NONE_MATCH, LOCATION, SET_COOKIE, UPGRADE,
};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as AutoConnBuilder;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;

use crate::hub::gateway::GatewayPool;
use crate::pace::PacedBody;
use crate::hub::store::{DeviceRegistration, HubStore};
use crate::hub::sync_store::{HubSyncStore, SyncStoreError};
use crate::protocol::{
    DeleteSyncItemRequest, is_chunk_hash, unpack_chunk, GetItemOutcome, ImportSyncItem, PutSyncItemRequest, SetControllerRequest,
    SyncAccess, SyncItemHeader, SyncKind, WriteItemOutcome, MAX_CHUNK_BYTES, MAX_STORED_CHUNK_BYTES, MAX_SYNC_BODY_BYTES, SYNC_BATCH_LIMIT,
};
pub use crate::protocol::{
    HeartbeatRequest, HeartbeatResponse, HubStatusResponse, JoinRequest, JoinResponse, PeerInfo,
    PeersResponse,
};
use crate::{MeshError, NodeId};

/// 单块内容的路径前缀，后接哈希。
const CHUNKS_PATH: &str = "/hub/sync/chunks/";

/// 控制面单次请求体最大字节数（64 KiB）。
const MAX_BODY_BYTES: usize = 64 * 1024;

/// 网关登录会话 Cookie 名称。
const GATEWAY_COOKIE_NAME: &str = "berth_hub_session";

/// 网关当前选中的目标设备 Cookie 名称（供根绝对路径 `/_next/*`、`/__berth/*`、`/workspace` 透明反代路由）。
const GATEWAY_DEVICE_COOKIE_NAME: &str = "berth_hub_device";

type RespBody = BoxBody<Bytes, hyper::Error>;

#[derive(Serialize)]
struct ErrorBody<'a> {
    error: &'a str,
}

#[derive(Deserialize)]
struct LoginRequest {
    password: String,
}

/// SSE 实时推送广播通道容量。
const SYNC_EVENT_CHANNEL_CAPACITY: usize = 1024;

/// SSE 保活心跳间隔（秒）。
const SSE_KEEPALIVE_SECS: u64 = 25;

/// SSE 定时复验设备凭据间隔（秒），确保独立 CLI 进程写磁盘撤权后远早于 30s 断开旧流。
const SSE_AUTH_RECHECK_SECS: u64 = 5;

/// 仅用于生成当前请求的响应，不将请求中的主机保存为全局配置或用于 Hub 拨号。
#[derive(Clone)]
pub(super) enum RelayAdvertisement {
    Fixed(String),
    HubHost(u16),
}

impl RelayAdvertisement {
    fn for_request<B>(&self, req: &Request<B>) -> Option<String> {
        let port = match self {
            Self::Fixed(url) => return Some(url.clone()),
            Self::HubHost(port) => port,
        };
        let mut hosts = req.headers().get_all(hyper::header::HOST).iter();
        let header = hosts.next().map(|h| h.to_str()).transpose().ok()?;
        if hosts.next().is_some() {
            return None;
        }
        let authority = match (req.uri().authority(), header) {
            (Some(a), Some(h)) if !a.as_str().eq_ignore_ascii_case(h) => return None,
            (Some(a), _) => a.clone(),
            (None, h) => h?.parse::<hyper::http::uri::Authority>().ok()?,
        };
        let host = authority.host();
        // 拒绝 userinfo；主机后若有内容，必须恰好是 `:<非 0 端口>`。
        let suffix = authority.as_str().strip_prefix(host)?;
        let port_ok = suffix.is_empty()
            || matches!(authority.port_u16(), Some(p) if p != 0 && suffix == format!(":{p}"));
        if authority.as_str().contains('@') || host.contains("..") || !port_ok {
            return None;
        }
        // 内嵌中继使用 HTTP，控制面的 TLS 和端口不适用于它。
        let url = reqwest::Url::parse(&format!("http://{host}:{port}/")).ok()?;
        let parsed = url.host_str()?;
        // Url 会规范化主机（百分号解码、数字 IPv4 补全），与原文不一致即视为非法。
        if !parsed.eq_ignore_ascii_case(host) || matches!(parsed, "0.0.0.0" | "[::]") {
            return None;
        }
        Some(url.to_string())
    }
}

#[derive(Clone)]
struct ApiState {
    store: HubStore,
    sync_store: HubSyncStore,
    sync_events: broadcast::Sender<SyncItemHeader>,
    revoked_nodes: broadcast::Sender<String>,
    shutdown_watch: watch::Receiver<bool>,
    gateway: Arc<GatewayPool>,
    hub_node_id: NodeId,
    api_addr: SocketAddr,
    relay: RelayAdvertisement,
    tls_enabled: bool,
}

/// 控制面与网关 HTTP/HTTPS 服务运行句柄。
pub(crate) struct HubApiHandle {
    pub(crate) local_addr: SocketAddr,
    revoked_nodes: broadcast::Sender<String>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    shutdown_watch_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl HubApiHandle {
    /// 通知全部活跃 SSE 订阅流：指定设备已被吊销，立即断开其推送连接。
    pub(crate) fn notify_device_revoked(&self, node_id: &str) {
        let _ = self.revoked_nodes.send(node_id.to_owned());
    }

    pub(crate) async fn shutdown(mut self) {
        let _ = self.shutdown_watch_tx.send(true);
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = self.task.await;
    }
}

/// 启动 Hub 控制面与手机网关 HTTP/HTTPS 监听器。
pub(super) async fn spawn_api_server(
    bind_addr: SocketAddr,
    store: HubStore,
    sync_store: HubSyncStore,
    gateway: Arc<GatewayPool>,
    hub_node_id: NodeId,
    relay: RelayAdvertisement,
    tls: Option<(&Path, &Path)>,
) -> Result<HubApiHandle, MeshError> {
    let tls_enabled = tls.is_some();
    let tls_acceptor = match tls {
        Some((cert_path, key_path)) => Some(build_tls_acceptor(cert_path, key_path)?),
        None => None,
    };

    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let (sync_events, _) = broadcast::channel(SYNC_EVENT_CHANNEL_CAPACITY);
    let (revoked_nodes, _) = broadcast::channel(128);
    let (shutdown_watch_tx, shutdown_watch) = watch::channel(false);
    let state = Arc::new(ApiState {
        store,
        sync_store,
        sync_events,
        revoked_nodes: revoked_nodes.clone(),
        shutdown_watch,
        gateway,
        hub_node_id,
        api_addr: local_addr,
        relay,
        tls_enabled,
    });
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel();

    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let (stream, _) = match accepted {
                        Ok(pair) => pair,
                        Err(err) => {
                            tracing::debug!("Hub 控制面 accept 失败: {err}");
                            continue;
                        }
                    };
                    let state = state.clone();
                    let tls_acceptor = tls_acceptor.clone();
                    tokio::spawn(async move {
                        let service = service_fn(move |req| {
                            let state = state.clone();
                            async move { Ok::<_, std::convert::Infallible>(handle_request(state, req).await) }
                        });
                        let builder = AutoConnBuilder::new(TokioExecutor::new());
                        if let Some(acceptor) = tls_acceptor {
                            match acceptor.accept(stream).await {
                                Ok(tls_stream) => {
                                    let _ = builder
                                        .serve_connection_with_upgrades(TokioIo::new(tls_stream), service)
                                        .await;
                                }
                                Err(err) => {
                                    tracing::debug!("Hub 控制面 TLS 握手失败: {err}");
                                }
                            }
                        } else {
                            let _ = builder
                                .serve_connection_with_upgrades(TokioIo::new(stream), service)
                                .await;
                        }
                    });
                }
            }
        }
    });

    Ok(HubApiHandle {
        local_addr,
        revoked_nodes,
        shutdown_tx: Some(shutdown_tx),
        shutdown_watch_tx,
        task,
    })
}

fn build_tls_acceptor(cert_path: &Path, key_path: &Path) -> Result<TlsAcceptor, MeshError> {
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert_path)
        .map_err(|err| MeshError::Hub(format!("读取 TLS 证书失败: {err}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| MeshError::Hub(format!("解析 TLS 证书链失败: {err}")))?;
    if certs.is_empty() {
        return Err(MeshError::Hub("TLS 证书文件为空".into()));
    }
    let key = PrivateKeyDer::from_pem_file(key_path)
        .map_err(|err| MeshError::Hub(format!("读取 TLS 私钥失败: {err}")))?;

    // 复用 workspace 统一的 ring 加密后端，避免引入 aws-lc-rs/cmake。
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|err| MeshError::Hub(format!("初始化 TLS 版本失败: {err}")))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|err| MeshError::Hub(format!("加载 TLS 证书私钥失败: {err}")))?;
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];

    Ok(TlsAcceptor::from(Arc::new(cfg)))
}

async fn handle_request(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    let path = req.uri().path().to_owned();
    let relay_url = || state.relay.for_request(&req);
    match (req.method(), path.as_str()) {
        (&Method::POST, "/hub/join") => match relay_url() {
            Some(url) => handle_join(state, req, url).await,
            None => json_error(StatusCode::BAD_REQUEST, "invalid Hub host"),
        },
        (&Method::POST, "/hub/heartbeat") => handle_heartbeat(state, req).await,
        (&Method::GET, "/hub/peers") => match relay_url() {
            Some(url) => handle_peers(state, req, url).await,
            None => json_error(StatusCode::BAD_REQUEST, "invalid Hub host"),
        },
        (&Method::PUT, _) if path.starts_with(DEVICES_PATH) => {
            handle_set_controller(state, req, &path).await
        }
        (&Method::GET, "/hub/status") => match relay_url() {
            Some(url) => handle_status(state, url),
            None => json_error(StatusCode::BAD_REQUEST, "invalid Hub host"),
        },
        (&Method::GET, "/hub/sync/changes") => handle_sync_changes(state, req),
        (&Method::GET, "/hub/sync/events") => handle_sync_events(state, req),
        (&Method::POST, "/hub/sync/import") => handle_sync_import(state, req).await,
        (&Method::POST, "/hub/sync/read") => handle_sync_read(state, req).await,
        (&Method::POST, "/hub/sync/chunks/missing") => handle_missing_chunks(state, req).await,
        _ if path.starts_with(CHUNKS_PATH) => handle_chunk(state, req, &path).await,
        _ if path.starts_with("/hub/sync/items/") => handle_sync_item(state, req, &path).await,
        (&Method::POST, "/hub/login") => handle_gateway_login(state, req).await,
        (&Method::POST, "/hub/logout") => handle_gateway_logout(state, req),
        (&Method::GET, "/") => handle_gateway_index(state, &req, false),
        (&Method::GET, "/hub") => handle_gateway_index(state, &req, true),
        _ if path.starts_with("/d/") => handle_gateway_device_prefix(state, req).await,
        _ if path.starts_with("/hub/") => json_error(StatusCode::NOT_FOUND, "not found"),
        _ => handle_gateway_root_proxy(state, req).await,
    }
}

async fn handle_join(
    state: Arc<ApiState>,
    req: Request<Incoming>,
    relay_url: String,
) -> Response<RespBody> {
    let header_token = extract_bearer_token(&req);
    let body = match read_body_limited(req).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let payload: JoinRequest = match serde_json::from_slice(&body) {
        Ok(p) => p,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, &format!("invalid json: {err}")),
    };

    let token = if !payload.token.trim().is_empty() {
        payload.token.trim().to_owned()
    } else if let Some(bearer) = header_token {
        bearer
    } else {
        return json_error(StatusCode::UNAUTHORIZED, "missing join token");
    };

    let node_id: NodeId = match payload.node_id.trim().parse() {
        Ok(id) => id,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid node_id"),
    };

    let name = if payload.name.trim().is_empty() {
        node_id.fmt_short().to_string()
    } else {
        payload.name.trim().to_owned()
    };

    match state.store.join_device(
        &token,
        DeviceRegistration {
            node_id,
            name,
            os: payload.os,
            arch: payload.arch,
            version: payload.version,
        },
    ) {
        Ok(Some(credential)) => json_ok(
            StatusCode::OK,
            &JoinResponse {
                node_id: node_id.to_string(),
                credential,
                relay_url,
                hub_node_id: Some(state.hub_node_id.to_string()),
            },
        ),
        Ok(None) => json_error(StatusCode::UNAUTHORIZED, "invalid or revoked join token"),
        Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn handle_heartbeat(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    let Some(credential) = extract_bearer_token(&req) else {
        return json_error(StatusCode::UNAUTHORIZED, "missing device credential");
    };
    let body = match read_body_limited(req).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let payload: HeartbeatRequest = if body.is_empty() {
        HeartbeatRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(p) => p,
            Err(err) => {
                return json_error(StatusCode::BAD_REQUEST, &format!("invalid json: {err}"))
            }
        }
    };

    match state.store.record_heartbeat(
        &credential,
        payload.node_id.as_deref(),
        payload.name,
        payload.version,
    ) {
        Ok(Some(server_time)) => json_ok(
            StatusCode::OK,
            &HeartbeatResponse {
                ok: true,
                server_time,
            },
        ),
        Ok(None) => json_error(StatusCode::UNAUTHORIZED, "invalid device credential"),
        Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn handle_peers(
    state: Arc<ApiState>,
    req: Request<Incoming>,
    relay_url: String,
) -> Response<RespBody> {
    let Some(credential) = extract_bearer_token(&req) else {
        return json_error(StatusCode::UNAUTHORIZED, "missing device credential");
    };
    match state.store.authenticate_device(&credential) {
        Ok(Some(_)) => {}
        Ok(None) => return json_error(StatusCode::UNAUTHORIZED, "invalid device credential"),
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }

    let devices = match state.store.list_devices() {
        Ok(list) => list,
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    };

    let peers = devices
        .into_iter()
        .map(|dev| PeerInfo {
            online: state.store.is_online(dev.last_seen),
            node_id: dev.node_id,
            name: dev.name,
            os: dev.os,
            arch: dev.arch,
            version: dev.version,
            last_seen: dev.last_seen,
            relay_url: relay_url.clone(),
            controller: Some(dev.controller),
        })
        .collect();

    json_ok(
        StatusCode::OK,
        &PeersResponse {
            peers,
            relay_url,
            assignable_roles: true,
        },
    )
}

const DEVICES_PATH: &str = "/hub/devices/";

/// `PUT /hub/devices/<node_id>/controller`：管理端设置其他设备的角色。
/// 改不了自己：最后一台管理端把自己撤掉后，就只能到守望节点上用命令行恢复。
async fn handle_set_controller(
    state: Arc<ApiState>,
    req: Request<Incoming>,
    path: &str,
) -> Response<RespBody> {
    let caller = match authenticate_sync_request(&state, &req) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let Some(target) = path
        .strip_prefix(DEVICES_PATH)
        .and_then(|rest| rest.strip_suffix("/controller"))
    else {
        return json_error(StatusCode::NOT_FOUND, "not found");
    };
    match state.store.is_controller(&caller) {
        Ok(true) => {}
        Ok(false) => {
            return json_error(StatusCode::FORBIDDEN, "only a managing device can change roles")
        }
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
    if target == caller {
        return json_error(StatusCode::FORBIDDEN, "a device cannot change its own role");
    }
    let target = target.to_owned();
    let body = match read_body_limited(req).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let payload: SetControllerRequest = match serde_json::from_slice(&body) {
        Ok(payload) => payload,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, &format!("invalid json: {err}")),
    };
    match state.store.set_controller(&target, payload.controller) {
        Ok(true) => json_ok(StatusCode::OK, &payload),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "device not found"),
        Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

fn handle_status(state: Arc<ApiState>, relay_url: String) -> Response<RespBody> {
    let devices = match state.store.list_devices() {
        Ok(list) => list,
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    };
    let active_tokens = match state.store.active_token_count() {
        Ok(count) => count,
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    };
    let online_devices = devices
        .iter()
        .filter(|d| state.store.is_online(d.last_seen))
        .count();

    json_ok(
        StatusCode::OK,
        &HubStatusResponse {
            running: true,
            api_addr: state.api_addr.to_string(),
            relay_url,
            total_devices: devices.len(),
            online_devices,
            active_tokens,
            plugin_store: true,
        },
    )
}

// ─── Hub 轻量同步 API 与 SSE 实时推送 ───────────────────────────────────

/// 校验长期设备凭据并返回认证主体的 `node_id`；未认证或已吊销返回 401。
fn authenticate_sync_request(
    state: &ApiState,
    req: &Request<Incoming>,
) -> Result<String, Response<RespBody>> {
    let Some(credential) = extract_bearer_token(req) else {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "missing device credential",
        ));
    };
    match state.store.authenticate_device(&credential) {
        Ok(Some(node_id)) => Ok(node_id),
        Ok(None) => Err(json_error(
            StatusCode::UNAUTHORIZED,
            "invalid device credential",
        )),
        Err(err) => Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &err.to_string(),
        )),
    }
}

fn handle_sync_changes(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    let caller = match authenticate_sync_request(&state, &req) {
        Ok(node_id) => node_id,
        Err(resp) => return resp,
    };

    let query = req.uri().query().unwrap_or_default();
    let mut since_seq = 0u64;
    let mut kind: Option<SyncKind> = None;
    let mut limit: Option<usize> = None;

    for (k, v) in parse_query_pairs(query) {
        match k.as_str() {
            "since_seq" => match v.parse::<u64>() {
                Ok(parsed) => since_seq = parsed,
                Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid since_seq"),
            },
            "kind" => {
                if !v.is_empty() {
                    match SyncKind::from_str(&v) {
                        Ok(parsed) => kind = Some(parsed),
                        Err(err) => return json_error(StatusCode::BAD_REQUEST, &err),
                    }
                }
            }
            "limit" => match v.parse::<usize>() {
                Ok(parsed) if parsed > 0 => limit = Some(parsed),
                _ => return json_error(StatusCode::BAD_REQUEST, "invalid limit"),
            },
            _ => {}
        }
    }

    match state.sync_store.sync_changes(since_seq, kind, limit) {
        Ok(mut resp) => {
            resp.can_configure = state.store.is_controller(&caller).ok();
            json_ok(StatusCode::OK, &resp)
        }
        Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

fn handle_sync_events(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    let Some(credential) = extract_bearer_token(&req) else {
        return json_error(StatusCode::UNAUTHORIZED, "missing device credential");
    };
    let caller_node_id = match state.store.authenticate_device(&credential) {
        Ok(Some(id)) => id,
        Ok(None) => return json_error(StatusCode::UNAUTHORIZED, "invalid device credential"),
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    };

    let store = state.store.clone();
    let mut rx = state.sync_events.subscribe();
    let mut revoked_rx = state.revoked_nodes.subscribe();
    let mut shutdown_rx = state.shutdown_watch.clone();
    let (tx, body_rx) = mpsc::channel::<Bytes>(128);
    // 应答前就记下角色：客户端先订阅再追平，之后的变化要么追平时读到，要么由这条流推送。
    let mut controller = store.is_controller(&caller_node_id).ok();

    // 立即写入首条注释帧，使客户端在首个事件到来前就能收到 200 OK 响应头。
    let _ = tx.try_send(Bytes::from_static(b": connected\n\n"));

    tokio::spawn(async move {
        let mut keepalive = tokio::time::interval(Duration::from_secs(SSE_KEEPALIVE_SECS));
        keepalive.tick().await;
        let mut auth_recheck = tokio::time::interval(Duration::from_secs(SSE_AUTH_RECHECK_SECS));
        auth_recheck.tick().await;
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                revoked = revoked_rx.recv() => {
                    match revoked {
                        Ok(revoked_node_id) if revoked_node_id == caller_node_id => {
                            // 设备已被吊销：立即关闭该 SSE 连接，禁止继续接收实时变更。
                            break;
                        }
                        Ok(_) => continue,
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            // 广播通道溢出时主动复验凭据，避免漏掉吊销通知。
                            if matches!(store.authenticate_device(&credential), Ok(None)) {
                                break;
                            }
                            continue;
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = auth_recheck.tick() => {
                    // 定时通过磁盘 mtime 感知独立 CLI 进程的撤权操作，无需依赖进程内通知。
                    if matches!(store.authenticate_device(&credential), Ok(None)) {
                        break;
                    }
                    // 角色变了：让这台设备重新追平一次目录，响应里带着新角色。
                    let now = store.is_controller(&caller_node_id).ok();
                    if now.is_some() && now != controller {
                        controller = now;
                        let frame = Bytes::from_static(b"event: lagged\ndata: {\"skipped\":0}\n\n");
                        if tx.send(frame).await.is_err() {
                            break;
                        }
                    }
                }
                _ = keepalive.tick() => {
                    if tx.send(Bytes::from_static(b": keep-alive\n\n")).await.is_err() {
                        break;
                    }
                }
                event = rx.recv() => {
                    // 推送任意新变更前复验凭据，避免独立 CLI 撤权后的窗口期继续泄漏新事件。
                    if matches!(store.authenticate_device(&credential), Ok(None)) {
                        break;
                    }
                    match event {
                        Ok(header) => {
                            let Ok(json) = serde_json::to_string(&header) else {
                                continue;
                            };
                            let frame = format!("id: {}\nevent: change\ndata: {json}\n\n", header.seq);
                            if tx.send(Bytes::from(frame)).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            let frame = format!("event: lagged\ndata: {{\"skipped\":{skipped}}}\n\n");
                            if tx.send(Bytes::from(frame)).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(CACHE_CONTROL, "no-cache")
        .body(ChannelBody { rx: body_rx }.boxed())
        .expect("build sse response")
}

async fn handle_sync_import(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    let caller = match authenticate_sync_request(&state, &req) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let body = match read_body_with_limit(req, MAX_SYNC_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let Ok(items) = serde_json::from_slice::<Vec<ImportSyncItem>>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid import batch");
    };
    if items.is_empty() || items.len() > SYNC_BATCH_LIMIT {
        return json_error(StatusCode::BAD_REQUEST, "invalid import batch size");
    }
    if items.iter().any(|item| item.kind.is_plugin()) {
        return json_error(StatusCode::FORBIDDEN, "plugins cannot be imported in a batch");
    }
    // 有一条没权限就整批拒绝，不留下写了一半的批次。
    for item in &items {
        if let Err(resp) = authorize_write(&state, &item.kind, &item.id, false, &caller) {
            return resp;
        }
    }
    match state.sync_store.import_items(items, &caller) {
        Ok(results) => {
            // 导入是连续 seq 的单次提交。只推末条，其他设备按现有缺口补差机制一次追平整批。
            if let Some(last) = results.iter().rev().find_map(|result| match result {
                WriteItemOutcome::Applied(header) => Some(header),
                WriteItemOutcome::Conflict(_) => None,
            }) {
                let _ = state.sync_events.send(last.clone());
            }
            json_ok(StatusCode::OK, &results)
        }
        Err(SyncStoreError::Validation(err)) => {
            json_error(StatusCode::BAD_REQUEST, &err.to_string())
        }
        Err(SyncStoreError::Internal(err)) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string())
        }
    }
}

async fn handle_sync_read(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    if let Err(resp) = authenticate_sync_request(&state, &req) {
        return resp;
    }
    let body = match read_body_limited(req).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let Ok(keys) = serde_json::from_slice::<Vec<(SyncKind, String)>>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid text keys");
    };
    // 没升级的设备把停用的 `knowledge` 和待办放在同一批里要，拒掉会连待办也读不到。
    let readable = |kind: &SyncKind| kind.is_text() || *kind == SyncKind::Knowledge;
    if keys.len() > SYNC_BATCH_LIMIT || keys.iter().any(|(kind, _)| !readable(kind)) {
        return json_error(StatusCode::BAD_REQUEST, "invalid text batch");
    }
    // 结果按请求顺序返回，超出体积预算则只返回前缀，客户端继续请求剩余项。
    let mut items = Vec::with_capacity(keys.len());
    let mut bytes = 2;
    for (kind, id) in keys {
        let item = match state.sync_store.get_item(kind, &id, None) {
            Ok(GetItemOutcome::Item(item)) => Some(item),
            Ok(_) => None,
            Err(SyncStoreError::Validation(err)) => {
                return json_error(StatusCode::BAD_REQUEST, &err.to_string())
            }
            Err(SyncStoreError::Internal(err)) => {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string())
            }
        };
        bytes += serde_json::to_vec(&item).map_or(MAX_SYNC_BODY_BYTES, |raw| raw.len() + 1);
        if !items.is_empty() && bytes > MAX_SYNC_BODY_BYTES {
            break;
        }
        items.push(item);
    }
    json_ok(StatusCode::OK, &items)
}

/// 请求方问哪些块还没有，只传缺的。
async fn handle_missing_chunks(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    if let Err(resp) = authenticate_sync_request(&state, &req) {
        return resp;
    }
    let body = match read_body_with_limit(req, MAX_CHUNK_BYTES).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    match serde_json::from_slice::<Vec<String>>(&body) {
        Ok(hashes) if hashes.iter().all(|hash| is_chunk_hash(hash)) => {
            match state.sync_store.missing_chunks(&hashes) {
                Ok(missing) => json_ok(StatusCode::OK, &missing),
                Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
            }
        }
        _ => json_error(StatusCode::BAD_REQUEST, "invalid chunk list"),
    }
}

/// 存取一块。块本身没有归属：谁能让它生效由引用它的条目把关（[`authorize_write`]），没人引用的会被清掉。
async fn handle_chunk(state: Arc<ApiState>, req: Request<Incoming>, path: &str) -> Response<RespBody> {
    if let Err(resp) = authenticate_sync_request(&state, &req) {
        return resp;
    }
    let hash = &path[CHUNKS_PATH.len()..];
    if !is_chunk_hash(hash) {
        return json_error(StatusCode::BAD_REQUEST, "invalid chunk hash");
    }
    match *req.method() {
        Method::GET => match state.sync_store.get_chunk(hash) {
            Ok(Some(stored)) => {
                // 对方要多快就多快地发：下载占满线路，对方的终端也会卡。
                let query = parse_query_pairs(req.uri().query().unwrap_or_default());
                let rate = query.iter().find(|(key, _)| key == "rate").and_then(|(_, rate)| rate.parse().ok());
                let rate = rate.unwrap_or(f64::INFINITY);
                let body = PacedBody::new(stored, move || rate);
                Response::builder()
                    .header(CONTENT_TYPE, "application/octet-stream")
                    .body(body.map_err(|never| match never {}).boxed())
                    .expect("build chunk response")
            }
            Ok(None) => json_error(StatusCode::NOT_FOUND, "chunk not found"),
            Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
        },
        Method::PUT => {
            if !state.sync_store.has_room() {
                return json_error(StatusCode::INSUFFICIENT_STORAGE, "the Hub is low on disk space");
            }
            let stored = match read_body_with_limit(req, MAX_STORED_CHUNK_BYTES).await {
                Ok(bytes) => bytes,
                Err(resp) => return resp,
            };
            if unpack_chunk(&stored, hash).is_none() {
                return json_error(StatusCode::BAD_REQUEST, "chunk does not match its hash");
            }
            match state.sync_store.put_chunk(hash, &stored) {
                Ok(()) => json_ok(StatusCode::OK, &serde_json::json!({})),
                Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
            }
        }
        _ => json_error(StatusCode::METHOD_NOT_ALLOWED, "method not allowed"),
    }
}

async fn handle_sync_item(
    state: Arc<ApiState>,
    req: Request<Incoming>,
    path: &str,
) -> Response<RespBody> {
    let caller_node_id = match authenticate_sync_request(&state, &req) {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let (kind, id) = match parse_sync_item_path(path) {
        Ok(pair) => pair,
        Err(resp) => return resp,
    };

    if *req.method() != Method::GET {
        let deleting = *req.method() == Method::DELETE;
        if let Err(resp) = authorize_write(&state, &kind, &id, deleting, &caller_node_id) {
            return resp;
        }
    }

    match *req.method() {
        Method::GET => handle_sync_get_item(state, req, kind, &id),
        Method::PUT => handle_sync_put_item(state, req, kind, &id, &caller_node_id).await,
        Method::DELETE => handle_sync_delete_item(state, req, kind, &id, &caller_node_id).await,
        _ => json_error(StatusCode::METHOD_NOT_ALLOWED, "method not allowed"),
    }
}

/// 按 [`SyncKind::write_access`] 判断这台设备能不能写这一条；单条写、删与批量导入共用。
fn authorize_write(
    state: &ApiState,
    kind: &SyncKind,
    id: &str,
    deleting: bool,
    caller_node_id: &str,
) -> Result<(), Response<RespBody>> {
    let is_controller = || {
        state
            .store
            .is_controller(caller_node_id)
            .map_err(|err| json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()))
    };
    let (allowed, reason) = match kind.write_access() {
        SyncAccess::Content => (true, ""),
        SyncAccess::Config => (
            is_controller()?,
            "only a managing device can change shared settings",
        ),
        SyncAccess::Report => {
            let own = id
                .strip_prefix(caller_node_id)
                .is_some_and(|rest| rest.starts_with(':'));
            (
                own || (deleting && is_controller()?),
                "a device can only report its own state",
            )
        }
        SyncAccess::HubOnly => (false, "this item is maintained by the Hub"),
    };
    if allowed {
        Ok(())
    } else {
        Err(json_error(StatusCode::FORBIDDEN, reason))
    }
}

fn handle_sync_get_item(
    state: Arc<ApiState>,
    req: Request<Incoming>,
    kind: SyncKind,
    id: &str,
) -> Response<RespBody> {
    let mut if_none_match_rev: Option<u64> = None;

    if let Some(query) = req.uri().query() {
        for (k, v) in parse_query_pairs(query) {
            if k == "if_none_match_rev" && !v.is_empty() {
                match v.parse::<u64>() {
                    Ok(rev) => if_none_match_rev = Some(rev),
                    Err(_) => {
                        return json_error(StatusCode::BAD_REQUEST, "invalid if_none_match_rev")
                    }
                }
            }
        }
    }

    if if_none_match_rev.is_none() {
        if let Some(raw) = req.headers().get(IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
            let trimmed = raw.trim().trim_start_matches("W/").trim_matches('"');
            if let Ok(rev) = trimmed.parse::<u64>() {
                if_none_match_rev = Some(rev);
            }
        }
    }

    match state.sync_store.get_item(kind, id, if_none_match_rev) {
        Ok(GetItemOutcome::Item(item)) => {
            let etag = format!("\"{}\"", item.revision);
            let mut resp = json_ok(StatusCode::OK, &item);
            if let Ok(val) = HeaderValue::from_str(&etag) {
                resp.headers_mut().insert(ETAG, val);
            }
            resp
        }
        Ok(GetItemOutcome::NotModified) => Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .body(full_body(Bytes::new()))
            .expect("build 304 response"),
        Ok(GetItemOutcome::NotFound) => json_error(StatusCode::NOT_FOUND, "sync item not found"),
        Err(SyncStoreError::Validation(err)) => json_error(StatusCode::BAD_REQUEST, &err.to_string()),
        Err(SyncStoreError::Internal(err)) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string())
        }
    }
}

async fn handle_sync_put_item(
    state: Arc<ApiState>,
    req: Request<Incoming>,
    kind: SyncKind,
    id: &str,
    caller_node_id: &str,
) -> Response<RespBody> {
    let body = match read_body_with_limit(req, MAX_SYNC_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let payload: PutSyncItemRequest = match serde_json::from_slice(&body) {
        Ok(p) => p,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, &format!("invalid json: {err}")),
    };

    match state.sync_store.put_item(
        kind,
        id,
        payload.base_rev,
        payload.meta,
        payload.body,
        caller_node_id,
    ) {
        Ok(WriteItemOutcome::Applied(header)) => {
            let _ = state.sync_events.send(header.clone());
            json_ok(StatusCode::OK, &header)
        }
        Ok(WriteItemOutcome::Conflict(conflict)) => json_ok(StatusCode::CONFLICT, &conflict),
        Err(SyncStoreError::Validation(err)) => json_error(StatusCode::BAD_REQUEST, &err.to_string()),
        Err(SyncStoreError::Internal(err)) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string())
        }
    }
}

async fn handle_sync_delete_item(
    state: Arc<ApiState>,
    req: Request<Incoming>,
    kind: SyncKind,
    id: &str,
    caller_node_id: &str,
) -> Response<RespBody> {
    let mut query_base_rev: Option<u64> = None;
    if let Some(query) = req.uri().query() {
        for (k, v) in parse_query_pairs(query) {
            if k == "base_rev" && !v.is_empty() {
                match v.parse::<u64>() {
                    Ok(rev) => query_base_rev = Some(rev),
                    Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid base_rev"),
                }
            }
        }
    }

    let base_rev = if let Some(rev) = query_base_rev {
        rev
    } else {
        let body = match read_body_limited(req).await {
            Ok(bytes) => bytes,
            Err(resp) => return resp,
        };
        if body.is_empty() {
            return json_error(StatusCode::BAD_REQUEST, "missing base_rev");
        }
        match serde_json::from_slice::<DeleteSyncItemRequest>(&body) {
            Ok(p) => p.base_rev,
            Err(err) => return json_error(StatusCode::BAD_REQUEST, &format!("invalid json: {err}")),
        }
    };

    match state
        .sync_store
        .delete_item(kind, id, base_rev, caller_node_id)
    {
        Ok(WriteItemOutcome::Applied(header)) => {
            let _ = state.sync_events.send(header.clone());
            json_ok(StatusCode::OK, &header)
        }
        Ok(WriteItemOutcome::Conflict(conflict)) => json_ok(StatusCode::CONFLICT, &conflict),
        Err(SyncStoreError::Validation(err)) => json_error(StatusCode::BAD_REQUEST, &err.to_string()),
        Err(SyncStoreError::Internal(err)) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string())
        }
    }
}

fn parse_sync_item_path(path: &str) -> Result<(SyncKind, String), Response<RespBody>> {
    let rest = path
        .strip_prefix("/hub/sync/items/")
        .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "not found"))?;
    let Some((kind_raw, id_raw)) = rest.split_once('/') else {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "expected /hub/sync/items/<kind>/<id>",
        ));
    };
    if id_raw.contains('/') || id_raw.is_empty() {
        return Err(json_error(StatusCode::BAD_REQUEST, "invalid sync item id"));
    }
    let kind = SyncKind::from_str(kind_raw)
        .map_err(|err| json_error(StatusCode::BAD_REQUEST, &err))?;
    let id = percent_decode(id_raw)
        .ok_or_else(|| json_error(StatusCode::BAD_REQUEST, "invalid percent-encoded id"))?;
    Ok((kind, id))
}

fn parse_query_pairs(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((k, v)) => (
                percent_decode(k).unwrap_or_else(|| k.to_owned()),
                percent_decode(v).unwrap_or_else(|| v.to_owned()),
            ),
            None => (
                percent_decode(part).unwrap_or_else(|| part.to_owned()),
                String::new(),
            ),
        })
        .collect()
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

struct ChannelBody {
    rx: mpsc::Receiver<Bytes>,
}

impl Body for ChannelBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => Poll::Ready(Some(Ok(Frame::data(chunk)))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

// ─── 手机免 VPN HTTPS 网关 ──────────────────────────────────────────────

fn gateway_disabled_response(state: &ApiState) -> Option<Response<RespBody>> {
    match state.store.has_gateway_password() {
        Ok(true) => None,
        Ok(false) => Some(json_error(StatusCode::FORBIDDEN, "gateway disabled")),
        Err(err) => Some(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &err.to_string(),
        )),
    }
}

fn is_gateway_authenticated(state: &ApiState, req: &Request<Incoming>) -> bool {
    let Some(token) = extract_cookie(req, GATEWAY_COOKIE_NAME) else {
        return false;
    };
    state
        .store
        .verify_gateway_session(&token)
        .unwrap_or(false)
}

async fn handle_gateway_login(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    if let Some(resp) = gateway_disabled_response(&state) {
        return resp;
    }

    let content_type = req
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let body = match read_body_limited(req).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };

    let password = if content_type.contains("application/x-www-form-urlencoded") {
        parse_form_password(&body).unwrap_or_default()
    } else {
        serde_json::from_slice::<LoginRequest>(&body)
            .map(|p| p.password)
            .unwrap_or_default()
    };

    match state.store.verify_gateway_password(&password) {
        Ok(true) => {}
        Ok(false) => return json_error(StatusCode::UNAUTHORIZED, "invalid password"),
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }

    let session_token = match state.store.create_gateway_session() {
        Ok(t) => t,
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    };

    let cookie = build_cookie(GATEWAY_COOKIE_NAME, &session_token, state.tls_enabled, false);
    let mut resp = json_ok(StatusCode::OK, &serde_json::json!({ "ok": true }));
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().append(SET_COOKIE, val);
    }
    resp
}

fn handle_gateway_logout(state: Arc<ApiState>, req: Request<Incoming>) -> Response<RespBody> {
    if let Some(token) = extract_cookie(&req, GATEWAY_COOKIE_NAME) {
        let _ = state.store.revoke_gateway_session(&token);
    }
    let clear_session = build_cookie(GATEWAY_COOKIE_NAME, "", state.tls_enabled, true);
    let clear_device = build_cookie(GATEWAY_DEVICE_COOKIE_NAME, "", state.tls_enabled, true);
    let mut resp = json_ok(StatusCode::OK, &serde_json::json!({ "ok": true }));
    if let Ok(val) = HeaderValue::from_str(&clear_session) {
        resp.headers_mut().append(SET_COOKIE, val);
    }
    if let Ok(val) = HeaderValue::from_str(&clear_device) {
        resp.headers_mut().append(SET_COOKIE, val);
    }
    resp
}

fn handle_gateway_index(
    state: Arc<ApiState>,
    req: &Request<Incoming>,
    redirect_unauth: bool,
) -> Response<RespBody> {
    if let Some(resp) = gateway_disabled_response(&state) {
        return resp;
    }

    if !is_gateway_authenticated(&state, req) {
        return if redirect_unauth {
            redirect_response("/")
        } else {
            html_response(StatusCode::OK, LOGIN_PAGE_HTML)
        };
    }

    let devices = match state.store.list_devices() {
        Ok(list) => list,
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    };
    let mut items = String::new();
    for dev in devices {
        let dot = if state.store.is_online(dev.last_seen) {
            "#10b981"
        } else {
            "#71717a"
        };
        let name = html_escape(&dev.name);
        let id = html_escape(&dev.node_id);
        items.push_str(&format!(
            "<li><a href=\"/d/{id}/\"><span class=\"dot\" style=\"background:{dot}\"></span><span>{name}</span></a></li>"
        ));
    }
    let html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Berth</title><style>body{{margin:0;background:#09090b;color:#f4f4f5;font:14px/1.5 system-ui,sans-serif}}main{{max-width:560px;margin:24px auto;padding:0 16px}}header{{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}}ul{{list-style:none;padding:0;margin:0;border-top:1px solid #27272a}}li a{{display:flex;align-items:center;gap:10px;padding:12px 4px;border-bottom:1px solid #27272a;color:inherit;text-decoration:none}}.dot{{width:8px;height:8px;border-radius:50%;flex:none}}button{{background:#27272a;color:#f4f4f5;border:0;border-radius:6px;padding:6px 12px;cursor:pointer}}</style></head><body><main><header><strong>Berth</strong><button onclick=\"fetch('/hub/logout',{{method:'POST'}}).then(()=>location.reload())\">Logout</button></header><ul>{items}</ul></main></body></html>"
    );
    html_response(StatusCode::OK, &html)
}

/// 处理 `/d/<node_id>` 及 `/d/<node_id>/*`：
/// - 仅访问 `/d/<node_id>` 或 `/d/<node_id>/` 时，种下 `berth_hub_device` Cookie 并 302 重定向至 `/workspace`；
/// - 带具体子路径 `/d/<node_id>/<subpath>` 时直接透明反代并同步刷新 `berth_hub_device` Cookie。
async fn handle_gateway_device_prefix(
    state: Arc<ApiState>,
    req: Request<Incoming>,
) -> Response<RespBody> {
    if let Some(resp) = gateway_disabled_response(&state) {
        return resp;
    }
    if !is_gateway_authenticated(&state, &req) {
        // 与根路径反代一致：页面跳登录，接口与 WebSocket 回 401。
        let path = req.uri().path();
        let is_page = req.method() == Method::GET
            && !is_websocket_upgrade(&req)
            && !path.contains("/__berth/");
        return if is_page {
            redirect_response("/")
        } else {
            json_error(StatusCode::UNAUTHORIZED, "unauthorized")
        };
    }

    let raw_path = req.uri().path().to_owned();
    let rest = raw_path.strip_prefix("/d/").unwrap_or_default();
    let (node_id_str, tail_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let target_node_id = match resolve_registered_node(&state, node_id_str) {
        Ok(id) => id,
        Err((status, msg)) => return json_error(status, msg),
    };

    let device_cookie = build_cookie(
        GATEWAY_DEVICE_COOKIE_NAME,
        node_id_str,
        state.tls_enabled,
        false,
    );

    if tail_path == "/" && req.method() == Method::GET && !is_websocket_upgrade(&req) {
        let mut resp = redirect_response("/workspace");
        if let Ok(val) = HeaderValue::from_str(&device_cookie) {
            resp.headers_mut().append(SET_COOKIE, val);
        }
        return resp;
    }

    let upstream_pq = match req.uri().query() {
        Some(q) if !q.is_empty() => format!("{tail_path}?{q}"),
        _ => tail_path.to_owned(),
    };
    let mut resp = proxy_to_device(state, target_node_id, req, upstream_pq).await;
    if let Ok(val) = HeaderValue::from_str(&device_cookie) {
        resp.headers_mut().append(SET_COOKIE, val);
    }
    resp
}

/// 处理根绝对路径（`/workspace`、`/_next/*`、`/__berth/*` 含 WebSocket `/__berth/term` 等），
/// 按 `berth_hub_device` Cookie 透明反代至对应内网设备。
async fn handle_gateway_root_proxy(
    state: Arc<ApiState>,
    req: Request<Incoming>,
) -> Response<RespBody> {
    if let Some(resp) = gateway_disabled_response(&state) {
        return resp;
    }
    let path = req.uri().path().to_owned();
    let is_api_or_ws = path.starts_with("/__berth/") || is_websocket_upgrade(&req);

    if !is_gateway_authenticated(&state, &req) {
        return if is_api_or_ws {
            json_error(StatusCode::UNAUTHORIZED, "unauthorized")
        } else {
            redirect_response("/")
        };
    }

    let Some(node_id_str) = extract_cookie(&req, GATEWAY_DEVICE_COOKIE_NAME) else {
        return if is_api_or_ws {
            json_error(StatusCode::BAD_REQUEST, "no target device selected")
        } else {
            redirect_response("/hub")
        };
    };

    let target_node_id = match resolve_registered_node(&state, &node_id_str) {
        Ok(id) => id,
        Err(_) => {
            return if is_api_or_ws {
                json_error(StatusCode::BAD_REQUEST, "selected device unavailable")
            } else {
                redirect_response("/hub")
            };
        }
    };

    let upstream_pq = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_owned())
        .unwrap_or(path);
    proxy_to_device(state, target_node_id, req, upstream_pq).await
}

fn resolve_registered_node(
    state: &ApiState,
    node_id_str: &str,
) -> Result<NodeId, (StatusCode, &'static str)> {
    let Ok(target_node_id) = node_id_str.parse::<NodeId>() else {
        return Err((StatusCode::BAD_REQUEST, "invalid node_id"));
    };
    let registered = state
        .store
        .list_devices()
        .map(|list| list.iter().any(|d| d.node_id == node_id_str))
        .unwrap_or(false);
    if !registered {
        return Err((StatusCode::NOT_FOUND, "device not registered"));
    }
    Ok(target_node_id)
}

async fn proxy_to_device(
    state: Arc<ApiState>,
    target_node_id: NodeId,
    req: Request<Incoming>,
    upstream_pq: String,
) -> Response<RespBody> {
    if is_websocket_upgrade(&req) {
        proxy_websocket_via_tunnel(state, target_node_id, req, upstream_pq).await
    } else {
        proxy_http_via_tunnel(state, target_node_id, req, upstream_pq).await
    }
}

fn is_websocket_upgrade(req: &Request<Incoming>) -> bool {
    let has_upgrade = req
        .headers()
        .get(UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let has_conn = req
        .headers()
        .get(CONNECTION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("upgrade"));
    has_upgrade && has_conn
}

async fn proxy_http_via_tunnel(
    state: Arc<ApiState>,
    target_node_id: NodeId,
    mut req: Request<Incoming>,
    upstream_pq: String,
) -> Response<RespBody> {
    let lane = if upstream_pq.starts_with("/__berth/") {
        Lane::Normal
    } else {
        Lane::Bulk
    };
    let tunnel = match state.gateway.open_tunnel(target_node_id, lane).await {
        Ok(stream) => stream,
        Err(err) => return json_error(StatusCode::BAD_GATEWAY, &err.to_string()),
    };

    let (mut sender, conn) = match client_http1::handshake(TokioIo::new(tunnel)).await {
        Ok(pair) => pair,
        Err(err) => return json_error(StatusCode::BAD_GATEWAY, &format!("upstream handshake: {err}")),
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let Ok(uri) = upstream_pq.parse::<Uri>() else {
        return json_error(StatusCode::BAD_REQUEST, "invalid upstream uri");
    };
    *req.uri_mut() = uri;
    // 剔除 Hub 自身的会话与设备路由 Cookie，避免泄露到远端。
    strip_hub_cookies(req.headers_mut());
    if !req.headers().contains_key(hyper::header::HOST) {
        req.headers_mut()
            .insert(hyper::header::HOST, HeaderValue::from_static("localhost"));
    }

    match sender.send_request(req).await {
        Ok(mut resp) => {
            // 按 RFC 7230 剥离 hop-by-hop 的 Connection 头，避免上游 `Connection: close` 打断浏览器与 Hub 的 keep-alive。
            resp.headers_mut().remove(CONNECTION);
            resp.map(|body| body.boxed())
        }
        Err(err) => json_error(StatusCode::BAD_GATEWAY, &format!("upstream error: {err}")),
    }
}

async fn proxy_websocket_via_tunnel(
    state: Arc<ApiState>,
    target_node_id: NodeId,
    req: Request<Incoming>,
    upstream_pq: String,
) -> Response<RespBody> {
    let mut tunnel = match state
        .gateway
        .open_tunnel(target_node_id, Lane::Interactive)
        .await
    {
        Ok(stream) => stream,
        Err(err) => return json_error(StatusCode::BAD_GATEWAY, &err.to_string()),
    };

    // 将原始 HTTP/1.1 WebSocket Upgrade 请求写入隧道（剔除 Hub 会话与设备路由 Cookie）。
    let mut raw_req = format!("{} {} HTTP/1.1\r\n", req.method(), upstream_pq);
    let mut has_host = false;
    for (name, value) in req.headers() {
        if name == COOKIE {
            if let Ok(val_str) = value.to_str() {
                if let Some(filtered) = filter_hub_cookies(val_str) {
                    raw_req.push_str(&format!("cookie: {filtered}\r\n"));
                }
            }
            continue;
        }
        if name == hyper::header::HOST {
            has_host = true;
        }
        if let Ok(val_str) = value.to_str() {
            raw_req.push_str(&format!("{name}: {val_str}\r\n"));
        }
    }
    if !has_host {
        raw_req.push_str("host: localhost\r\n");
    }
    raw_req.push_str("\r\n");

    if let Err(err) = tunnel.write_all(raw_req.as_bytes()).await {
        return json_error(StatusCode::BAD_GATEWAY, &format!("ws write failed: {err}"));
    }
    if let Err(err) = tunnel.flush().await {
        return json_error(StatusCode::BAD_GATEWAY, &format!("ws flush failed: {err}"));
    }

    // 读取远端 HTTP 响应头直到 `\r\n\r\n`。
    let mut resp_buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    let header_end = loop {
        if let Some(pos) = find_header_end(&resp_buf) {
            break pos;
        }
        if resp_buf.len() > 16 * 1024 {
            return json_error(StatusCode::BAD_GATEWAY, "ws upstream header too large");
        }
        match tunnel.read(&mut tmp).await {
            Ok(0) => return json_error(StatusCode::BAD_GATEWAY, "ws upstream closed"),
            Ok(n) => resp_buf.extend_from_slice(&tmp[..n]),
            Err(err) => return json_error(StatusCode::BAD_GATEWAY, &format!("ws read failed: {err}")),
        }
    };

    let head_bytes = &resp_buf[..header_end];
    let leftover = resp_buf[header_end + 4..].to_vec();
    let head_str = String::from_utf8_lossy(head_bytes);
    let mut lines = head_str.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .and_then(|code| StatusCode::from_u16(code).ok())
        .unwrap_or(StatusCode::BAD_GATEWAY);

    let mut resp_builder = Response::builder().status(status_code);
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(k.trim().as_bytes()),
                HeaderValue::from_str(v.trim()),
            ) {
                resp_builder = resp_builder.header(name, val);
            }
        }
    }

    if status_code != StatusCode::SWITCHING_PROTOCOLS {
        return resp_builder
            .body(full_body(Bytes::from(leftover)))
            .unwrap_or_else(|_| json_error(StatusCode::BAD_GATEWAY, "invalid ws response"));
    }

    let on_upgrade = hyper::upgrade::on(req);
    tokio::spawn(async move {
        let Ok(upgraded) = on_upgrade.await else {
            return;
        };
        let mut client_io = TokioIo::new(upgraded);
        if !leftover.is_empty() && client_io.write_all(&leftover).await.is_err() {
            return;
        }
        let _ = tokio::io::copy_bidirectional(&mut client_io, &mut tunnel).await;
    });

    resp_builder
        .body(full_body(Bytes::new()))
        .unwrap_or_else(|_| json_error(StatusCode::BAD_GATEWAY, "build 101 failed"))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn build_cookie(name: &str, value: &str, secure: bool, clear: bool) -> String {
    let mut parts = format!("{name}={value}; Path=/; HttpOnly; SameSite=Lax");
    if clear {
        parts.push_str("; Max-Age=0");
    }
    if secure {
        parts.push_str("; Secure");
    }
    parts
}

fn filter_hub_cookies(raw: &str) -> Option<String> {
    let kept: Vec<&str> = raw
        .split(';')
        .map(str::trim)
        .filter(|pair| {
            let key = pair.split_once('=').map_or(*pair, |(k, _)| k.trim());
            !pair.is_empty() && key != GATEWAY_COOKIE_NAME && key != GATEWAY_DEVICE_COOKIE_NAME
        })
        .collect();
    (!kept.is_empty()).then(|| kept.join("; "))
}

fn strip_hub_cookies(headers: &mut HeaderMap) {
    let kept: Vec<String> = headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(filter_hub_cookies)
        .collect();
    headers.remove(COOKIE);
    if !kept.is_empty() {
        if let Ok(val) = HeaderValue::from_str(&kept.join("; ")) {
            headers.insert(COOKIE, val);
        }
    }
}

fn redirect_response(location: &str) -> Response<RespBody> {
    Response::builder()
        .status(StatusCode::FOUND)
        .header(LOCATION, location)
        .body(full_body(Bytes::new()))
        .expect("build redirect response")
}

fn extract_cookie(req: &Request<Incoming>, name: &str) -> Option<String> {
    for header in req.headers().get_all(COOKIE) {
        let Ok(raw) = header.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            if let Some((k, v)) = pair.trim().split_once('=') {
                if k.trim() == name {
                    return Some(v.trim().to_owned());
                }
            }
        }
    }
    None
}

fn parse_form_password(body: &[u8]) -> Option<String> {
    let s = std::str::from_utf8(body).ok()?;
    for pair in s.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "password" {
                return Some(v.replace('+', " "));
            }
        }
    }
    None
}

fn html_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

const LOGIN_PAGE_HTML: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Berth</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#f4f4f5;font:14px/1.5 system-ui,sans-serif}form{display:flex;gap:8px;width:min(320px,90vw)}input{flex:1;height:36px;padding:0 10px;border-radius:6px;border:1px solid #27272a;background:#18181b;color:#f4f4f5}button{height:36px;padding:0 14px;border-radius:6px;border:0;background:#f4f4f5;color:#09090b;cursor:pointer}</style></head><body><form id=\"f\"><input id=\"p\" type=\"password\" autocomplete=\"current-password\" required><button type=\"submit\">Login</button></form><script>document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const r=await fetch('/hub/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:document.getElementById('p').value})});if(r.ok)location.reload();});</script></body></html>";

fn extract_bearer_token(req: &Request<Incoming>) -> Option<String> {
    let value = req.headers().get(AUTHORIZATION)?.to_str().ok()?.trim();
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))?
        .trim();
    (!token.is_empty()).then(|| token.to_owned())
}

async fn read_body_limited(req: Request<Incoming>) -> Result<Bytes, Response<RespBody>> {
    read_body_with_limit(req, MAX_BODY_BYTES).await
}

async fn read_body_with_limit(
    req: Request<Incoming>,
    max_bytes: usize,
) -> Result<Bytes, Response<RespBody>> {
    let mut body = req.into_body();
    let mut buf = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|err| {
            json_error(
                StatusCode::BAD_REQUEST,
                &format!("failed to read request body: {err}"),
            )
        })?;
        if let Some(chunk) = frame.data_ref() {
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "request body too large",
                ));
            }
            buf.extend_from_slice(chunk);
        }
    }
    Ok(Bytes::from(buf))
}

fn full_body(bytes: Bytes) -> RespBody {
    Full::new(bytes)
        .map_err(|never| match never {})
        .boxed()
}

fn html_response(status: StatusCode, html: &str) -> Response<RespBody> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .body(full_body(Bytes::from(html.as_bytes().to_vec())))
        .expect("build html response")
}

fn json_ok<T: Serialize>(status: StatusCode, value: &T) -> Response<RespBody> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(full_body(Bytes::from(body)))
        .expect("build json response")
}

fn json_error(status: StatusCode, message: &str) -> Response<RespBody> {
    let body = serde_json::to_vec(&ErrorBody { error: message })
        .unwrap_or_else(|_| b"{\"error\":\"internal error\"}".to_vec());
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(full_body(Bytes::from(body)))
        .expect("build error response")
}

#[cfg(test)]
mod relay_tests {
    use super::*;

    #[test]
    fn relay_advertisement_uses_only_valid_request_authority() {
        let relay = RelayAdvertisement::HubHost(3340);
        let request = |host: &str| {
            Request::builder()
                .header("host", host)
                .header("x-forwarded-host", "ignored.example.org")
                .body(())
                .unwrap()
        };
        assert_eq!(
            relay.for_request(&request("hub.example.org:7443")).as_deref(),
            Some("http://hub.example.org:3340/")
        );
        let h2 = Request::builder()
            .uri("https://[2001:db8::1]:7443/hub/status")
            .body(())
            .unwrap();
        assert_eq!(
            relay.for_request(&h2).as_deref(),
            Some("http://[2001:db8::1]:3340/")
        );
        let fixed = RelayAdvertisement::Fixed("https://relay.example.org/prefix/".into());
        assert_eq!(
            fixed.for_request(&h2).as_deref(),
            Some("https://relay.example.org/prefix/")
        );
        assert!(relay.for_request(&Request::new(())).is_none());
        let mut duplicate = request("hub.local");
        duplicate.headers_mut().append("host", HeaderValue::from_static("other"));
        assert!(relay.for_request(&duplicate).is_none());
        for invalid in [
            "0.0.0.0", "[::]:443", "0", "bad@host", "a..b", "bad/path", "host:65536",
            "host:x", "host:", "host:0", "x%2ey", "[::1]extra:80", "a b",
        ] {
            assert!(relay.for_request(&request(invalid)).is_none(), "{invalid}");
        }
    }
}
