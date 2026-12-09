//! 远程访问的监听地址、访问密码、多设备会话、一次性配对与可选 HTTPS 证书：
//! 设置页或 `berth remote` 修改后立即生效，不用重启。
//! 未填证书路径时以纯 HTTP 监听；填了证书与私钥路径则走 HTTPS (TLS + h2) 且支持文件续期热加载。
//! 地址与证书路径随实例库、密码与盐随实例凭据（`keyring_store`）：dev 与正式版各一份。

use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use berth_project_core::entities::remote_session;
use berth_project_core::service::app_metadata_service;
use chrono::{Duration as ChronoDuration, Utc};
use rand::RngCore;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder, Set,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::{crypto, ServerConfig};
use tokio_rustls::TlsAcceptor;
use uuid::Uuid;

use super::{accept_loop, port, Remote};
use crate::app_error::AppCommandError;
use crate::platform::keyring_store;

const SETTINGS_KEY: &str = "remote_access_settings";
const PAIRINGS_KEY: &str = "remote_access_pairings";
/// 持久化会话有效期：365 天。
const SESSION_TTL_DAYS: i64 = 365;
/// 一次性配对令牌有效期：5 分钟。
const PAIRING_TTL_SECS: i64 = 5 * 60;

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessSettings {
    /// 远程访问主开关；兼容旧数据（无此字段时默认为 true）。
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// `ip` 或 `ip:port`（IPv6 写 `[ip]:port`），不写端口用本实例默认端口。
    #[serde(default)]
    pub addresses: Vec<String>,
    /// PEM 证书链与私钥的路径（可选，留空走纯 HTTP）。
    #[serde(default)]
    pub cert_path: String,
    #[serde(default)]
    pub key_path: String,
}

impl Default for RemoteAccessSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            addresses: Vec::new(),
            cert_path: String::new(),
            key_path: String::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterfaceKind {
    Tailscale,
    Lan,
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfaceInfo {
    pub ip: String,
    pub name: String,
    pub kind: InterfaceKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionInfo {
    pub id: String,
    pub device_name: String,
    pub remote_ip: String,
    pub created_at: String,
    pub last_active_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePairingInfo {
    pub token: String,
    pub expires_at: String,
    pub urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindError {
    pub address: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessStatus {
    pub settings: RemoteAccessSettings,
    pub default_port: u16,
    pub has_password: bool,
    /// 当前是否以 HTTPS（自定义证书）监听。
    pub tls_enabled: bool,
    /// 正在监听的 `ip:port`。
    pub listening: Vec<String>,
    /// 证书签给的主机名：浏览器要用它打开，按 IP 打开会证书不符。
    pub hostnames: Vec<String>,
    pub errors: Vec<BindError>,
    /// 当前宿主是否为无头模式（无桌面窗口/更新器/系统弹窗），前端据此隐藏无头不支持的桌面入口。
    pub is_headless: bool,
    /// 本机探测到的可用网卡地址列表（Tailscale / LAN / 0.0.0.0）。
    pub interfaces: Vec<NetworkInterfaceInfo>,
    /// 当以纯 HTTP 监听公网 IP 或 `0.0.0.0` 时为 true。
    pub public_http_warning: bool,
    /// 已登录的 Web 设备会话列表。
    pub sessions: Vec<RemoteSessionInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPairing {
    token_hash: String,
    device_name: String,
    expires_at: String,
}

#[derive(Default)]
struct Bound {
    tasks: Vec<JoinHandle<()>>,
    listening: Vec<String>,
    errors: Vec<BindError>,
    tls_enabled: bool,
}

/// 由 `remote::host` 返回给宿主保管；设置命令经它读状态、改设置、管理会话与配对。
pub struct Listeners {
    remote: Arc<Remote>,
    conn: DatabaseConnection,
    bound: tokio::sync::Mutex<Bound>,
}

impl Listeners {
    pub(super) fn new(remote: Arc<Remote>, conn: DatabaseConnection) -> Self {
        Self {
            remote,
            conn,
            bound: tokio::sync::Mutex::default(),
        }
    }

    pub(super) fn has_connected_client(&self) -> bool {
        self.remote.has_connected_client()
    }

    pub async fn status(&self) -> Result<RemoteAccessStatus, AppCommandError> {
        let settings = load(&self.conn).await?;
        let has_pw = password().await?.is_some();
        let sessions = list_sessions(&self.conn).await.unwrap_or_default();
        let bound = self.bound.lock().await;
        let tls_enabled = bound.tls_enabled;
        let listening = bound.listening.clone();
        let errors = bound.errors.clone();
        drop(bound);
        let public_http_warning = !tls_enabled
            && listening
                .iter()
                .filter_map(|addr| addr.parse::<SocketAddr>().ok())
                .any(|addr| is_public_or_wildcard(&addr));
        Ok(RemoteAccessStatus {
            hostnames: if settings.cert_path.is_empty() {
                Vec::new()
            } else {
                hostnames(Path::new(&settings.cert_path))
            },
            settings,
            default_port: port(),
            has_password: has_pw,
            tls_enabled,
            listening,
            errors,
            is_headless: self.remote.shell.headless(),
            interfaces: enumerate_interfaces(),
            public_http_warning,
            sessions,
        })
    }

    /// `password`：`None` 不改，空串清除。
    pub async fn update(
        &self,
        mut settings: RemoteAccessSettings,
        password: Option<String>,
    ) -> Result<RemoteAccessStatus, AppCommandError> {
        settings.addresses = settings
            .addresses
            .iter()
            .map(|address| address.trim().to_owned())
            .filter(|address| !address.is_empty())
            .collect();
        for address in &settings.addresses {
            parse_address(address).ok_or_else(|| {
                AppCommandError::invalid_input(format!("Invalid address: {address}"))
            })?;
        }
        settings.cert_path = settings.cert_path.trim().to_owned();
        settings.key_path = settings.key_path.trim().to_owned();
        if !settings.cert_path.is_empty() || !settings.key_path.is_empty() {
            Tls::load(&settings.cert_path, &settings.key_path).map_err(|error| {
                AppCommandError::invalid_input(format!("Invalid certificate: {error}"))
            })?;
        }
        let password_changed = password.is_some();
        if let Some(password) = password {
            set_password(Some(password).filter(|value| !value.is_empty())).await?;
            // 改密或清密后，作废全部既有 Web 会话并立即断开对应连接。
            let _ = revoke_all_sessions(&self.conn).await;
            self.remote.revoke_all_clients();
        }
        save_settings(&self.conn, &settings).await?;
        if password_changed {
            self.remote.refresh_sessions(&self.conn).await;
        }
        self.apply(&settings).await;
        self.status().await
    }

    /// 创建一次性配对令牌（5 分钟有效，用后即焚）。
    pub async fn create_pairing(
        &self,
        device_name: Option<String>,
    ) -> Result<RemotePairingInfo, AppCommandError> {
        let status = self.status().await?;
        let urls = build_access_urls(&status.listening, &status.hostnames, status.tls_enabled);
        create_pairing(&self.conn, device_name, &urls).await
    }

    /// 列出已登录的 Web 会话。
    pub async fn list_sessions(&self) -> Result<Vec<RemoteSessionInfo>, AppCommandError> {
        list_sessions(&self.conn).await
    }

    /// 撤销指定 Web 会话，并立即断开其活跃 SSE/WS 连接。
    pub async fn revoke_session(&self, session_id: &str) -> Result<bool, AppCommandError> {
        let removed = revoke_session(&self.conn, session_id).await?;
        self.remote.refresh_sessions(&self.conn).await;
        self.remote.disconnect_session(session_id);
        Ok(removed)
    }

    /// 撤销全部 Web 会话，并立即断开所有浏览器客户端连接。
    pub async fn revoke_all_sessions(&self) -> Result<u64, AppCommandError> {
        let count = revoke_all_sessions(&self.conn).await?;
        self.remote.refresh_sessions(&self.conn).await;
        self.remote.revoke_all_clients();
        Ok(count)
    }

    /// 关掉现有监听再按设置重新绑定；已建立的连接不受影响，页面断开后自然结束。
    pub(super) async fn apply(&self, settings: &RemoteAccessSettings) {
        let mut bound = self.bound.lock().await;
        for task in bound.tasks.drain(..) {
            task.abort();
            // 等任务真正结束、listener 释放，同一地址才能马上重绑。
            let _ = task.await;
        }
        bound.listening.clear();
        bound.errors.clear();
        bound.tls_enabled = false;
        *CERT_HOSTNAMES.write().unwrap_or_else(|e| e.into_inner()) = if settings.cert_path.is_empty() {
            Vec::new()
        } else {
            hostnames(Path::new(&settings.cert_path))
        };

        let salt = keyring_store::run_blocking(keyring_store::get_or_create_remote_access_salt)
            .await
            .and_then(|result| result)
            .map_err(|error| tracing::warn!("[remote] salt: {error}"))
            .ok();
        *self.remote.salt.write().expect("remote salt") = salt.clone();

        let session = match password().await {
            Ok(Some(password)) => salt.as_deref().map(|salt| hash(salt, &password)),
            Ok(None) => None,
            Err(error) => {
                tracing::warn!("[remote] read password: {error}");
                None
            }
        };
        let has_session = session.is_some();
        *self.remote.session.write().expect("remote session") = session;
        self.remote.refresh_sessions(&self.conn).await;

        if !settings.enabled {
            tracing::info!("[remote] remote access disabled by setting");
            return;
        }
        if !has_session {
            tracing::info!("[remote] no password; remote access disabled");
            return;
        }

        let tls = if settings.cert_path.is_empty() && settings.key_path.is_empty() {
            None
        } else {
            match Tls::load(&settings.cert_path, &settings.key_path) {
                Ok(tls) => Some(Arc::new(tls)),
                Err(error) => {
                    tracing::warn!("[remote] invalid certificate ({error}); remote access disabled");
                    bound.errors.push(BindError {
                        address: "tls".to_owned(),
                        message: error,
                    });
                    return;
                }
            }
        };
        bound.tls_enabled = tls.is_some();
        let scheme = if tls.is_some() { "https" } else { "http" };

        let addrs: BTreeSet<SocketAddr> = settings
            .addresses
            .iter()
            .filter_map(|address| parse_address(address))
            .collect();
        for addr in addrs {
            match tokio::net::TcpListener::bind(addr).await {
                Ok(listener) => {
                    tracing::info!("[remote] listening on {scheme}://{addr}/");
                    bound.listening.push(addr.to_string());
                    bound.tasks.push(tokio::spawn(accept_loop(
                        listener,
                        self.remote.clone(),
                        tls.clone(),
                    )));
                }
                Err(error) => {
                    tracing::info!("[remote] {addr} unavailable ({error})");
                    bound.errors.push(BindError {
                        address: addr.to_string(),
                        message: error.to_string(),
                    });
                }
            }
        }
    }
}

/// 证书与私钥：文件改过（续期）就在下一次握手前重新读。
pub(super) struct Tls {
    cert: PathBuf,
    key: PathBuf,
    current: Mutex<(Option<SystemTime>, TlsAcceptor)>,
}

impl Tls {
    fn load(cert: &str, key: &str) -> Result<Self, String> {
        if cert.is_empty() || key.is_empty() {
            return Err("certificate and key paths are required".into());
        }
        let (cert, key) = (PathBuf::from(cert), PathBuf::from(key));
        let acceptor = acceptor(&cert, &key)?;
        Ok(Self {
            current: Mutex::new((modified(&cert, &key), acceptor)),
            cert,
            key,
        })
    }

    pub(super) fn acceptor(&self) -> TlsAcceptor {
        let mut current = self.current.lock().expect("remote tls");
        let stamp = modified(&self.cert, &self.key);
        if stamp != current.0 {
            // 续期写到一半读到的坏文件：沿用旧证书，下次握手再试。
            match acceptor(&self.cert, &self.key) {
                Ok(acceptor) => *current = (stamp, acceptor),
                Err(error) => tracing::warn!("[remote] reload certificate: {error}"),
            }
        }
        current.1.clone()
    }
}

pub fn default_port() -> u16 {
    port()
}

/// 组合可访问 URL 列表（证书模式优先使用证书主机名，纯 HTTP 模式使用监听地址）。
pub fn build_access_urls(
    listening: &[String],
    hostnames: &[String],
    tls_enabled: bool,
) -> Vec<String> {
    let scheme = if tls_enabled { "https" } else { "http" };
    let mut seen = BTreeSet::new();
    let mut urls = Vec::new();
    for addr in listening {
        let port = addr
            .rsplit_once(':')
            .map(|(_, port)| port)
            .unwrap_or_default();
        if tls_enabled && !hostnames.is_empty() {
            for host in hostnames {
                let url = format!("{scheme}://{host}:{port}/");
                if seen.insert(url.clone()) {
                    urls.push(url);
                }
            }
        } else {
            let url = format!("{scheme}://{addr}/");
            if seen.insert(url.clone()) {
                urls.push(url);
            }
        }
    }
    urls
}

/// 枚举本机可用 IPv4 网卡地址并分类（Tailscale/Headscale `100.64.0.0/10`、LAN、以及 `0.0.0.0`）。
pub fn enumerate_interfaces() -> Vec<NetworkInterfaceInfo> {
    let mut list = platform_interfaces();
    list.sort_by_key(|item| match item.kind {
        InterfaceKind::Tailscale => (0, item.ip.clone()),
        InterfaceKind::Lan => (1, item.ip.clone()),
        InterfaceKind::All => (2, item.ip.clone()),
    });
    list.dedup_by(|a, b| a.ip == b.ip);
    list.push(NetworkInterfaceInfo {
        ip: "0.0.0.0".to_owned(),
        name: "all".to_owned(),
        kind: InterfaceKind::All,
    });
    list
}

/// 判断 IPv4 是否属于 RFC 6598 CGNAT（Tailscale / Headscale 使用的 `100.64.0.0/10`）。
pub fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 100 && (octets[1] & 0b1100_0000) == 64
}

/// 判断监听地址是否为 `0.0.0.0`/`::` 或公网地址（非回环、非 RFC1918 私网、非 Tailscale、非链路本地）。
pub fn is_public_or_wildcard(addr: &SocketAddr) -> bool {
    match addr.ip() {
        IpAddr::V4(ip) => {
            if ip.is_unspecified() {
                return true;
            }
            !(ip.is_loopback() || ip.is_private() || ip.is_link_local() || is_tailscale_ipv4(ip))
        }
        IpAddr::V6(ip) => {
            if ip.is_unspecified() {
                return true;
            }
            if ip.is_loopback() {
                return false;
            }
            let segments = ip.segments();
            // fc00::/7 唯一本地地址或 fe80::/10 链路本地地址视为非公网
            !((segments[0] & 0xfe00) == 0xfc00 || (segments[0] & 0xffc0) == 0xfe80)
        }
    }
}

#[cfg(unix)]
fn platform_interfaces() -> Vec<NetworkInterfaceInfo> {
    use std::ffi::CStr;

    let mut result = Vec::new();
    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: 标准 POSIX `getifaddrs`，配对调用 `freeifaddrs`。
    if unsafe { libc::getifaddrs(&mut ifap) } != 0 || ifap.is_null() {
        return result;
    }
    let mut current = ifap;
    while !current.is_null() {
        // SAFETY: 链表节点在 `freeifaddrs` 前均有效。
        let ifa = unsafe { &*current };
        current = ifa.ifa_next;
        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        // 只保留已启用且运行中的接口。
        if (ifa.ifa_flags as i32 & libc::IFF_UP) == 0 {
            continue;
        }
        // SAFETY: 检查 sa_family 后再转换为 sockaddr_in。
        let family = unsafe { (*ifa.ifa_addr).sa_family } as i32;
        if family != libc::AF_INET {
            continue;
        }
        let sockaddr = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(u32::from_be(sockaddr.sin_addr.s_addr));
        if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() {
            continue;
        }
        let name = unsafe { CStr::from_ptr(ifa.ifa_name) }
            .to_string_lossy()
            .into_owned();
        if is_virtual_container_iface(&name) {
            continue;
        }
        let kind = if is_tailscale_ipv4(ip) {
            InterfaceKind::Tailscale
        } else {
            InterfaceKind::Lan
        };
        result.push(NetworkInterfaceInfo {
            ip: ip.to_string(),
            name,
            kind,
        });
    }
    // SAFETY: 释放上面 `getifaddrs` 分配的链表。
    unsafe { libc::freeifaddrs(ifap) };
    result
}

#[cfg(not(unix))]
fn platform_interfaces() -> Vec<NetworkInterfaceInfo> {
    Vec::new()
}

/// 过滤容器 / 虚拟机常见虚拟网桥与虚拟网卡前缀，仅保留 Tailscale/WireGuard 等隧道及真实局域网网卡。
#[cfg_attr(not(unix), allow(dead_code))]
fn is_virtual_container_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    const IGNORED_PREFIXES: &[&str] = &[
        "docker",
        "br-",
        "veth",
        "virbr",
        "cni",
        "flannel",
        "podman",
        "kube-",
    ];
    IGNORED_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

/// 当前证书里的主机名：派生自设置的 `cert_path`，每次 `apply` 重算；证书续期换名要重新应用设置。
static CERT_HOSTNAMES: std::sync::RwLock<Vec<String>> = std::sync::RwLock::new(Vec::new());

pub(super) fn cert_hostnames() -> Vec<String> {
    CERT_HOSTNAMES.read().unwrap_or_else(|e| e.into_inner()).clone()
}

fn hostnames(cert: &Path) -> Vec<String> {
    let Some(Ok(leaf)) = CertificateDer::pem_file_iter(cert)
        .ok()
        .and_then(|mut certs| certs.next())
    else {
        return Vec::new();
    };
    let Ok(parsed) = webpki::EndEntityCert::try_from(&leaf) else {
        return Vec::new();
    };
    parsed
        .valid_dns_names()
        .filter(|name| !name.starts_with('*'))
        .map(str::to_owned)
        .collect()
}

fn modified(cert: &Path, key: &Path) -> Option<SystemTime> {
    let time = |path: &Path| std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
    time(cert).max(time(key))
}

fn acceptor(cert: &Path, key: &Path) -> Result<TlsAcceptor, String> {
    let chain = CertificateDer::pem_file_iter(cert)
        .and_then(|certs| certs.collect::<Result<Vec<_>, _>>())
        .map_err(|error| format!("{}: {error}", cert.display()))?;
    let key =
        PrivateKeyDer::from_pem_file(key).map_err(|error| format!("{}: {error}", key.display()))?;
    // 依赖树里 ring 与 aws-lc 两个 provider 都在，不指定时 rustls 无法自选。
    let mut config =
        ServerConfig::builder_with_provider(Arc::new(crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|error| error.to_string())?
            .with_no_client_auth()
            .with_single_cert(chain, key)
            .map_err(|error| error.to_string())?;
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

pub async fn load(conn: &DatabaseConnection) -> Result<RemoteAccessSettings, AppCommandError> {
    let Some(raw) = app_metadata_service::get_value(conn, SETTINGS_KEY).await? else {
        return Ok(RemoteAccessSettings::default());
    };
    serde_json::from_str(&raw).map_err(|e| {
        AppCommandError::configuration_invalid("Failed to parse remote access settings")
            .with_detail(e.to_string())
    })
}

pub async fn save_settings(
    conn: &DatabaseConnection,
    settings: &RemoteAccessSettings,
) -> Result<(), AppCommandError> {
    let raw = serde_json::to_string(settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize remote access settings")
            .with_detail(e.to_string())
    })?;
    app_metadata_service::upsert_value(conn, SETTINGS_KEY, &raw).await?;
    Ok(())
}

pub async fn set_password(password: Option<String>) -> Result<(), AppCommandError> {
    keyring_store::run_blocking(move || {
        keyring_store::set_remote_access_password(password.as_deref())
    })
    .await
    .and_then(|result| result)
    .map_err(AppCommandError::io_error)
}

pub async fn has_password() -> Result<bool, AppCommandError> {
    Ok(password().await?.is_some())
}

async fn password() -> Result<Option<String>, AppCommandError> {
    keyring_store::run_blocking(keyring_store::get_remote_access_password)
        .await
        .and_then(|result| result)
        .map_err(AppCommandError::io_error)
}

pub fn hash_session_token(salt: &str, raw_token: &str) -> String {
    format!("{:x}", Sha256::digest(format!("session\n{salt}\n{raw_token}")))
}

fn hash_pairing_token(raw_token: &str) -> String {
    format!("{:x}", Sha256::digest(format!("pair\n{raw_token}")))
}

fn hash(salt: &str, password: &str) -> String {
    format!("{:x}", Sha256::digest(format!("{salt}\n{password}")))
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// 登录时校验：用同一个盐算出的哈希与当前密码哈希相同即通过。
pub(super) async fn check_password(input: &str, expected_hash: &str) -> bool {
    let Ok(Ok(salt)) =
        keyring_store::run_blocking(keyring_store::get_or_create_remote_access_salt).await
    else {
        return false;
    };
    hash(&salt, input) == expected_hash
}

/// 为新登录或配对设备创建独立持久化会话，返回 `(明文 Cookie 令牌, 会话摘要)`。
pub async fn create_session(
    conn: &DatabaseConnection,
    device_name: &str,
    remote_ip: &str,
) -> Result<(String, RemoteSessionInfo), AppCommandError> {
    let salt = keyring_store::run_blocking(keyring_store::get_or_create_remote_access_salt)
        .await
        .and_then(|result| result)
        .map_err(AppCommandError::io_error)?;
    let raw_token = random_token();
    let token_hash = hash_session_token(&salt, &raw_token);
    let now = Utc::now();
    let expires_at = now + ChronoDuration::days(SESSION_TTL_DAYS);
    let id = Uuid::new_v4().to_string();
    let model = remote_session::ActiveModel {
        id: Set(id.clone()),
        device_name: Set(device_name.to_owned()),
        token_hash: Set(token_hash),
        remote_ip: Set(remote_ip.to_owned()),
        created_at: Set(now),
        last_active_at: Set(now),
        expires_at: Set(expires_at),
    }
    .insert(conn)
    .await
    .map_err(|e| AppCommandError::io_error(format!("insert remote session: {e}")))?;

    Ok((raw_token, session_info(model)))
}

/// 列出所有未过期的远程 Web 会话（按最近活跃倒序），顺便清理已过期记录。
pub async fn list_sessions(
    conn: &DatabaseConnection,
) -> Result<Vec<RemoteSessionInfo>, AppCommandError> {
    let now = Utc::now();
    let _ = remote_session::Entity::delete_many()
        .filter(remote_session::Column::ExpiresAt.lte(now))
        .exec(conn)
        .await;
    let rows = remote_session::Entity::find()
        .filter(remote_session::Column::ExpiresAt.gt(now))
        .order_by_desc(remote_session::Column::LastActiveAt)
        .all(conn)
        .await
        .map_err(|e| AppCommandError::io_error(format!("list remote sessions: {e}")))?;
    Ok(rows.into_iter().map(session_info).collect())
}

/// 读取所有未过期会话的 `token_hash -> session_id` 映射，供热路径内存鉴权。
pub async fn active_session_hashes(
    conn: &DatabaseConnection,
) -> Result<HashMap<String, String>, AppCommandError> {
    let now = Utc::now();
    let rows = remote_session::Entity::find()
        .filter(remote_session::Column::ExpiresAt.gt(now))
        .all(conn)
        .await
        .map_err(|e| AppCommandError::io_error(format!("load remote session hashes: {e}")))?;
    Ok(rows
        .into_iter()
        .map(|row| (row.token_hash, row.id))
        .collect())
}

/// 更新会话的最近活跃时间。
pub async fn touch_session(conn: &DatabaseConnection, session_id: &str) {
    let Ok(Some(row)) = remote_session::Entity::find_by_id(session_id.to_owned())
        .one(conn)
        .await
    else {
        return;
    };
    let mut active: remote_session::ActiveModel = row.into();
    active.last_active_at = Set(Utc::now());
    let _ = active.update(conn).await;
}

/// 撤销指定会话。
pub async fn revoke_session(
    conn: &DatabaseConnection,
    session_id: &str,
) -> Result<bool, AppCommandError> {
    let result = remote_session::Entity::delete_by_id(session_id.to_owned())
        .exec(conn)
        .await
        .map_err(|e| AppCommandError::io_error(format!("revoke remote session: {e}")))?;
    Ok(result.rows_affected > 0)
}

/// 撤销全部会话。
pub async fn revoke_all_sessions(conn: &DatabaseConnection) -> Result<u64, AppCommandError> {
    let result = remote_session::Entity::delete_many()
        .exec(conn)
        .await
        .map_err(|e| AppCommandError::io_error(format!("revoke all remote sessions: {e}")))?;
    Ok(result.rows_affected)
}

/// 生成一次性配对令牌（5 分钟有效、用后即焚），持久化到 `app_metadata` 以支持 CLI 跨进程签发。
pub async fn create_pairing(
    conn: &DatabaseConnection,
    device_name: Option<String>,
    base_urls: &[String],
) -> Result<RemotePairingInfo, AppCommandError> {
    let now = Utc::now();
    let expires = now + ChronoDuration::seconds(PAIRING_TTL_SECS);
    let token = random_token();
    let token_hash = hash_pairing_token(&token);
    let mut entries = load_pairings(conn).await;
    entries.retain(|entry| {
        chrono::DateTime::parse_from_rfc3339(&entry.expires_at)
            .map(|dt| dt.with_timezone(&Utc) > now)
            .unwrap_or(false)
    });
    entries.push(StoredPairing {
        token_hash,
        device_name: device_name
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_default(),
        expires_at: expires.to_rfc3339(),
    });
    save_pairings(conn, &entries).await?;
    let urls = base_urls
        .iter()
        .map(|base| {
            let trimmed = base.trim_end_matches('/');
            format!("{trimmed}/__berth/pair?token={token}")
        })
        .collect();
    Ok(RemotePairingInfo {
        token,
        expires_at: expires.to_rfc3339(),
        urls,
    })
}

/// 校验并立即销毁一次性配对令牌；合法时返回配对备注设备名（可能为空串）。
pub async fn consume_pairing(
    conn: &DatabaseConnection,
    raw_token: &str,
) -> Result<Option<String>, AppCommandError> {
    if raw_token.trim().is_empty() {
        return Ok(None);
    }
    let now = Utc::now();
    let target_hash = hash_pairing_token(raw_token.trim());
    let mut entries = load_pairings(conn).await;
    let mut matched = None;
    let mut remaining = Vec::with_capacity(entries.len());
    for entry in entries.drain(..) {
        let valid = chrono::DateTime::parse_from_rfc3339(&entry.expires_at)
            .map(|dt| dt.with_timezone(&Utc) > now)
            .unwrap_or(false);
        if !valid {
            continue;
        }
        if matched.is_none() && entry.token_hash == target_hash {
            matched = Some(entry.device_name);
            continue;
        }
        remaining.push(entry);
    }
    if matched.is_some() {
        save_pairings(conn, &remaining).await?;
    }
    Ok(matched)
}

async fn load_pairings(conn: &DatabaseConnection) -> Vec<StoredPairing> {
    let Ok(Some(raw)) = app_metadata_service::get_value(conn, PAIRINGS_KEY).await else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

async fn save_pairings(
    conn: &DatabaseConnection,
    entries: &[StoredPairing],
) -> Result<(), AppCommandError> {
    let raw = serde_json::to_string(entries).map_err(|e| {
        AppCommandError::io_error(format!("serialize remote pairings: {e}"))
    })?;
    app_metadata_service::upsert_value(conn, PAIRINGS_KEY, &raw).await?;
    Ok(())
}

fn session_info(model: remote_session::Model) -> RemoteSessionInfo {
    RemoteSessionInfo {
        id: model.id,
        device_name: model.device_name,
        remote_ip: model.remote_ip,
        created_at: model.created_at.to_rfc3339(),
        last_active_at: model.last_active_at.to_rfc3339(),
        expires_at: model.expires_at.to_rfc3339(),
    }
}

pub fn parse_address(address: &str) -> Option<SocketAddr> {
    address
        .parse::<SocketAddr>()
        .ok()
        .or_else(|| Some(SocketAddr::new(address.parse::<IpAddr>().ok()?, port())))
        .filter(|addr| addr.port() != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn address_port_is_optional() {
        assert_eq!(
            parse_address("100.0.0.1"),
            Some(SocketAddr::new("100.0.0.1".parse().unwrap(), port()))
        );
        assert_eq!(
            parse_address("100.0.0.1:8080").map(|a| a.port()),
            Some(8080)
        );
        assert_eq!(parse_address("[::1]:8080").map(|a| a.port()), Some(8080));
        assert_eq!(parse_address("100.0.0.1:0"), None);
        assert_eq!(parse_address("berth.local"), None);
    }

    #[test]
    fn hash_depends_on_salt_and_password() {
        assert_ne!(hash("a", "pw"), hash("b", "pw"));
        assert_ne!(hash("a", "pw"), hash("a", "pw2"));
        assert_eq!(hash("a", "pw"), hash("a", "pw"));
    }

    #[test]
    fn settings_deserialize_backward_compatible_without_enabled() {
        let parsed: RemoteAccessSettings =
            serde_json::from_str(r#"{"addresses":["100.64.0.1"],"certPath":"","keyPath":""}"#)
                .unwrap();
        assert!(parsed.enabled);
        assert_eq!(parsed.addresses, vec!["100.64.0.1"]);
        assert!(parsed.cert_path.is_empty());
    }

    #[test]
    fn tailscale_and_public_classification() {
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 127, 255, 254)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(100, 63, 255, 255)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(192, 168, 1, 10)));

        assert!(is_public_or_wildcard(&"0.0.0.0:7420".parse().unwrap()));
        assert!(is_public_or_wildcard(&"8.8.8.8:7420".parse().unwrap()));
        assert!(!is_public_or_wildcard(&"100.100.1.2:7420".parse().unwrap()));
        assert!(!is_public_or_wildcard(&"192.168.1.5:7420".parse().unwrap()));
        assert!(!is_public_or_wildcard(&"127.0.0.1:7420".parse().unwrap()));
    }

    #[test]
    fn access_urls_switch_between_http_and_https() {
        let http = build_access_urls(&["100.64.0.1:7420".to_owned()], &[], false);
        assert_eq!(http, vec!["http://100.64.0.1:7420/"]);

        let https = build_access_urls(
            &["100.64.0.1:7420".to_owned()],
            &["box.ts.net".to_owned()],
            true,
        );
        assert_eq!(https, vec!["https://box.ts.net:7420/"]);
    }

    #[test]
    fn filters_container_virtual_bridges_and_keeps_real_and_vpn_ifaces() {
        for ignored in [
            "docker0",
            "br-3bf364eb2951",
            "veth9a8b7c",
            "virbr0",
            "cni0",
            "flannel.1",
            "podman0",
            "kube-ipvs0",
        ] {
            assert!(is_virtual_container_iface(ignored), "should filter {ignored}");
        }
        for kept in ["tailscale0", "utun4", "wg0", "ztks1234", "eth0", "enp3s0", "wlan0"] {
            assert!(!is_virtual_container_iface(kept), "should keep {kept}");
        }
    }
}
