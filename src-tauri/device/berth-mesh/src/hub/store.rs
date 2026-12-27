//! 守望节点 Hub 持久化存储：管理入网令牌与已注册设备，并与 [`PeerAllowlist`] 保持强一致。
//!
//! 数据权威来源为 `<data_dir>/hub_state.json`（Unix 下权限严格为 `0600`）。
//! 内存中的 [`PeerAllowlist`] 与 `HubState` 副本均为该文件的派生视图：
//! - 任何本进程内的写操作都会原子落盘并立即刷新 [`PeerAllowlist`]；
//! - 每次读写前检查文件修改时间（mtime），外部 CLI（如 `berth hub token create/revoke`）修改文件后
//!   运行中的 Hub 会自动重载最新状态并同步白名单，无需重启服务。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{MeshError, NodeId, PeerAllowlist};

pub use crate::sync_store::HUB_STATE_FILE;

/// 判定设备在线的默认心跳超时窗口（秒）。
pub const DEFAULT_ONLINE_TTL_SECS: u64 = 90;

/// 网关登录会话默认有效期（7 天）。
const GATEWAY_SESSION_TTL_SECS: u64 = 7 * 24 * 3600;

/// 网关密码 PBKDF2-HMAC-SHA256 迭代次数。
const GATEWAY_PBKDF2_ITERS: u32 = 100_000;

/// 入网令牌持久化记录（仅保存 SHA-256 摘要，不存明文）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinTokenRecord {
    /// 令牌短标识（供列表展示与吊销使用，例如 `tok_a1b2c3d4e5f6`）。
    pub id: String,
    /// 可选备注名。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// 明文令牌的 SHA-256 小写十六进制摘要。
    pub token_hash: String,
    /// 创建时间（Unix 秒）。
    pub created_at: u64,
    /// 可选过期时间（Unix 秒）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    /// 是否已被吊销。
    pub revoked: bool,
    /// 已被用于入网的次数。
    #[serde(default)]
    pub used_count: u64,
    /// 旧令牌不带此字段，保留原有多次入网语义。
    #[serde(default)]
    pub single_use: bool,
}

impl JoinTokenRecord {
    /// 列表、摘要和实际入网使用同一有效性判断。
    pub fn is_active_at(&self, now: u64) -> bool {
        !self.revoked
            && (!self.single_use || self.used_count == 0)
            && self.expires_at.is_none_or(|exp| now < exp)
    }
}

/// 新签发的入网令牌（含一次性展示的明文 `token`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedJoinToken {
    /// 令牌元信息记录。
    pub record: JoinTokenRecord,
    /// 明文入网令牌（仅签发时返回一次，磁盘不存明文）。
    pub token: String,
}

/// 已注册设备持久化记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubDeviceRecord {
    /// 设备 `NodeId` 字符串形式（主键）。
    pub node_id: String,
    /// 设备名称。
    pub name: String,
    /// 操作系统标识。
    pub os: String,
    /// CPU 架构标识。
    pub arch: String,
    /// Berth 版本号。
    pub version: String,
    /// 长期设备凭据的 SHA-256 小写十六进制摘要。
    pub credential_hash: String,
    /// 首次入网时间（Unix 秒）。
    pub joined_at: u64,
    /// 最近一次活跃/心跳时间（Unix 秒）。
    pub last_seen: u64,
    /// 是否已吊销。
    #[serde(default)]
    pub revoked: bool,
    /// 管理端：能操作同网其他设备（终端、命令、文件、运维）。默认不是，由 `berth hub device controller` 授予。
    #[serde(default)]
    pub controller: bool,
}

/// 入网请求所需的设备元信息。
#[derive(Debug, Clone)]
pub struct DeviceRegistration {
    /// 设备公钥标识。
    pub node_id: NodeId,
    /// 设备名称。
    pub name: String,
    /// 操作系统标识。
    pub os: String,
    /// CPU 架构标识。
    pub arch: String,
    /// Berth 版本号。
    pub version: String,
}

/// 网关访问密码加盐哈希记录（磁盘不存明文密码）。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct GatewayPasswordRecord {
    salt_b64: String,
    hash_b64: String,
    iterations: u32,
}

/// 网关已登录会话记录（磁盘仅存 SHA-256 摘要）。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct GatewaySessionRecord {
    token_hash: String,
    created_at: u64,
    expires_at: u64,
}

/// 持久化到 `hub_state.json` 的根数据结构。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct HubState {
    #[serde(default)]
    tokens: Vec<JoinTokenRecord>,
    #[serde(default)]
    devices: Vec<HubDeviceRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gateway_password: Option<GatewayPasswordRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    gateway_sessions: Vec<GatewaySessionRecord>,
}

/// 本地注册表的只读摘要。设备在线数仅反映最近心跳，不代表 Hub 正在运行。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct HubSummary {
    /// 未撤销的设备总数。
    pub total_devices: usize,
    /// 心跳仍在有效期内的设备数。
    pub online_devices: usize,
    /// 当前仍可用于入网的令牌数。
    pub active_tokens: usize,
}

impl HubState {
    fn active_token_count(&self, now: u64) -> usize {
        self.tokens.iter().filter(|t| t.is_active_at(now)).count()
    }
}

fn heartbeat_active(now: u64, last_seen: u64, ttl: u64) -> bool {
    now.saturating_sub(last_seen) <= ttl
}

struct StoreInner {
    state_path: PathBuf,
    /// 内存缓存：由 `state_path` 派生，通过 `last_mtime` 感知外部 CLI 变更并在写入时同步更新。
    state: HubState,
    last_mtime: Option<SystemTime>,
    /// 始终保留在白名单中的 Hub 自身 NodeId（使 Hub 网关可连上内嵌中继）。
    reserved_hub_node_id: Option<NodeId>,
}

/// Hub 令牌与设备注册表（线程安全、磁盘持久化、自动同步 [`PeerAllowlist`]）。
#[derive(Clone)]
pub struct HubStore {
    inner: Arc<Mutex<StoreInner>>,
    allowlist: PeerAllowlist,
    online_ttl_secs: u64,
}

impl std::fmt::Debug for HubStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HubStore")
            .field("online_ttl_secs", &self.online_ttl_secs)
            .finish()
    }
}

impl HubStore {
    /// 诊断时不创建目录、不修正文件权限，也不把设备凭据或令牌摘要暴露给调用方。
    pub fn read_summary(data_dir: &Path) -> Result<Option<HubSummary>, MeshError> {
        let path = data_dir.join(HUB_STATE_FILE);
        let state = match fs::read_to_string(&path) {
            Ok(raw) => parse_state(&raw)?,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        let now = unix_now_secs();
        let devices = state.devices.iter().filter(|device| !device.revoked);
        Ok(Some(HubSummary {
            total_devices: devices.clone().count(),
            online_devices: devices
                .filter(|d| heartbeat_active(now, d.last_seen, DEFAULT_ONLINE_TTL_SECS))
                .count(),
            active_tokens: state.active_token_count(now),
        }))
    }

    /// 打开或初始化位于 `data_dir` 的 Hub 状态存储，并将所有已授权设备同步到 `allowlist`。
    pub fn open(data_dir: impl AsRef<Path>, allowlist: PeerAllowlist) -> Result<Self, MeshError> {
        let data_dir = data_dir.as_ref();
        fs::create_dir_all(data_dir)?;
        let state_path = data_dir.join(HUB_STATE_FILE);

        let (state, last_mtime) = load_state_file(&state_path)?;
        sync_allowlist(&allowlist, &state, None);

        Ok(Self {
            inner: Arc::new(Mutex::new(StoreInner {
                state_path,
                state,
                last_mtime,
                reserved_hub_node_id: None,
            })),
            allowlist,
            online_ttl_secs: DEFAULT_ONLINE_TTL_SECS,
        })
    }

    /// 注册 Hub 自身 `NodeId` 到白名单保留项，确保刷新白名单时不会误删 Hub 自身。
    pub fn set_hub_node_id(&self, hub_node_id: NodeId) {
        let mut inner = self.inner.lock().expect("hub store lock");
        inner.reserved_hub_node_id = Some(hub_node_id);
        self.allowlist.allow(hub_node_id);
    }

    /// 返回绑定的动态白名单句柄。
    pub fn allowlist(&self) -> &PeerAllowlist {
        &self.allowlist
    }

    /// 返回当前在线判定超时窗口（秒）。
    pub fn online_ttl_secs(&self) -> u64 {
        self.online_ttl_secs
    }

    /// 签发可复用令牌，保留已有程序调用语义。
    pub fn create_token(
        &self,
        label: Option<String>,
        ttl_secs: Option<u64>,
    ) -> Result<CreatedJoinToken, MeshError> {
        self.issue_token(label, ttl_secs, false)
    }

    /// 签发一次性入网码。凭据和消费记录在同一次原子写入中持久化。
    pub fn create_invite(
        &self,
        label: Option<String>,
        ttl_secs: u64,
    ) -> Result<CreatedJoinToken, MeshError> {
        if ttl_secs == 0 {
            return Err(MeshError::Hub("入网码有效期必须大于零".into()));
        }
        self.issue_token(label, Some(ttl_secs), true)
    }

    fn issue_token(
        &self,
        label: Option<String>,
        ttl_secs: Option<u64>,
        single_use: bool,
    ) -> Result<CreatedJoinToken, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let now = unix_now_secs();
        let token = generate_secret_string("bht_")?;
        let token_hash = sha256_hex(token.as_bytes());
        let id = format!("tok_{}", &token_hash[..12]);
        let record = JoinTokenRecord {
            id,
            label: label.filter(|s| !s.trim().is_empty()),
            token_hash,
            created_at: now,
            expires_at: ttl_secs.map(|ttl| now.saturating_add(ttl)),
            revoked: false,
            used_count: 0,
            single_use,
        };

        inner.state.tokens.push(record.clone());
        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);

        Ok(CreatedJoinToken { record, token })
    }

    /// 按令牌 ID 吊销入网令牌；找到并成功吊销返回 `Ok(true)`，未找到返回 `Ok(false)`。
    pub fn revoke_token(&self, id: &str) -> Result<bool, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let Some(entry) = inner.state.tokens.iter_mut().find(|t| t.id == id) else {
            return Ok(false);
        };
        entry.revoked = true;
        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);
        Ok(true)
    }

    /// 列出全部入网令牌元信息。
    pub fn list_tokens(&self) -> Result<Vec<JoinTokenRecord>, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        refresh_if_modified(&mut inner, &self.allowlist)?;
        Ok(inner.state.tokens.clone())
    }

    /// 统计当前未吊销且未过期的有效令牌数量。
    pub fn active_token_count(&self) -> Result<usize, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        refresh_if_modified(&mut inner, &self.allowlist)?;
        Ok(inner.state.active_token_count(unix_now_secs()))
    }

    /// 凭入网令牌注册（或重新注册）设备，成功时返回新签发的长期设备凭据并更新白名单。
    ///
    /// 若令牌不存在、已吊销或已过期，返回 `Ok(None)`（调用方应返回 HTTP 401）。
    pub fn join_device(
        &self,
        token: &str,
        reg: DeviceRegistration,
    ) -> Result<Option<String>, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let now = unix_now_secs();
        let candidate_hash = sha256_hex(token.trim().as_bytes());
        let Some(token_entry) = inner.state.tokens.iter_mut().find(|entry| {
            entry.is_active_at(now)
                && ct_eq(entry.token_hash.as_bytes(), candidate_hash.as_bytes())
        }) else {
            return Ok(None);
        };

        token_entry.used_count = token_entry.used_count.saturating_add(1);
        // 已消费的单次码在旧版读取时也不可用。
        if token_entry.single_use {
            token_entry.revoked = true;
        }

        let credential = generate_secret_string("bhc_")?;
        let credential_hash = sha256_hex(credential.as_bytes());
        let node_id_str = reg.node_id.to_string();

        if let Some(existing) = inner
            .state
            .devices
            .iter_mut()
            .find(|dev| dev.node_id == node_id_str)
        {
            existing.name = reg.name;
            existing.os = reg.os;
            existing.arch = reg.arch;
            existing.version = reg.version;
            existing.credential_hash = credential_hash;
            existing.last_seen = now;
            existing.revoked = false;
            // 重新入网（含被吊销后拿令牌回来）一律回到普通设备，管理端要重新授予。
            existing.controller = false;
        } else {
            inner.state.devices.push(HubDeviceRecord {
                node_id: node_id_str,
                name: reg.name,
                os: reg.os,
                arch: reg.arch,
                version: reg.version,
                credential_hash,
                joined_at: now,
                last_seen: now,
                revoked: false,
                controller: false,
            });
        }

        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);
        self.allowlist.allow(reg.node_id);

        Ok(Some(credential))
    }

    /// 校验长期设备凭据，成功返回对应的 `node_id` 字符串。
    pub fn authenticate_device(&self, credential: &str) -> Result<Option<String>, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        refresh_if_modified(&mut inner, &self.allowlist)?;

        let candidate_hash = sha256_hex(credential.trim().as_bytes());
        let found = inner.state.devices.iter().find(|dev| {
            !dev.revoked && ct_eq(dev.credential_hash.as_bytes(), candidate_hash.as_bytes())
        });
        Ok(found.map(|dev| dev.node_id.clone()))
    }

    /// 更新已鉴权设备的心跳时间及可选名称/版本。
    pub fn record_heartbeat(
        &self,
        credential: &str,
        expected_node_id: Option<&str>,
        name: Option<String>,
        version: Option<String>,
    ) -> Result<Option<u64>, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let candidate_hash = sha256_hex(credential.trim().as_bytes());
        let Some(dev) = inner.state.devices.iter_mut().find(|dev| {
            !dev.revoked && ct_eq(dev.credential_hash.as_bytes(), candidate_hash.as_bytes())
        }) else {
            return Ok(None);
        };

        if let Some(expected) = expected_node_id {
            if !expected.is_empty() && dev.node_id != expected {
                return Ok(None);
            }
        }

        let now = unix_now_secs();
        dev.last_seen = now;
        if let Some(name) = name.filter(|s| !s.trim().is_empty()) {
            dev.name = name;
        }
        if let Some(version) = version.filter(|s| !s.trim().is_empty()) {
            dev.version = version;
        }

        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);
        Ok(Some(now))
    }

    /// 吊销指定设备并从白名单中移除。
    pub fn revoke_device(&self, node_id: &str) -> Result<bool, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let Some(dev) = inner
            .state
            .devices
            .iter_mut()
            .find(|dev| dev.node_id == node_id)
        else {
            return Ok(false);
        };
        dev.revoked = true;
        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);
        if let Ok(parsed) = node_id.parse::<NodeId>() {
            self.allowlist.revoke(&parsed);
        }
        Ok(true)
    }

    /// 设置（或取消）管理端；设备不存在或已吊销返回 `Ok(false)`。
    pub fn set_controller(&self, node_id: &str, controller: bool) -> Result<bool, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;
        let Some(dev) = inner
            .state
            .devices
            .iter_mut()
            .find(|dev| dev.node_id == node_id && !dev.revoked)
        else {
            return Ok(false);
        };
        dev.controller = controller;
        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);
        Ok(true)
    }

    /// 这台设备是不是管理端；不存在或已吊销为否。
    pub fn is_controller(&self, node_id: &str) -> Result<bool, MeshError> {
        Ok(self
            .list_devices()?
            .iter()
            .any(|dev| dev.node_id == node_id && dev.controller))
    }

    /// 列出全部未吊销的已注册设备。
    pub fn list_devices(&self) -> Result<Vec<HubDeviceRecord>, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        refresh_if_modified(&mut inner, &self.allowlist)?;
        Ok(inner
            .state
            .devices
            .iter()
            .filter(|d| !d.revoked)
            .cloned()
            .collect())
    }

    /// 判断设备当前是否在线。
    pub fn is_online(&self, last_seen: u64) -> bool {
        heartbeat_active(unix_now_secs(), last_seen, self.online_ttl_secs)
    }

    /// 检查是否已配置手机网关访问密码（未配置时网关路由默认关闭）。
    pub fn has_gateway_password(&self) -> Result<bool, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        refresh_if_modified(&mut inner, &self.allowlist)?;
        Ok(inner.state.gateway_password.is_some())
    }

    /// 设置或更新手机网关访问密码（PBKDF2-HMAC-SHA256 加盐哈希落盘，同时清空既有网关会话）。
    pub fn set_gateway_password(&self, password: &str) -> Result<(), MeshError> {
        if password.is_empty() {
            return Err(MeshError::Hub("网关密码不能为空".into()));
        }
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let rng = SystemRandom::new();
        let mut salt = [0u8; 16];
        rng.fill(&mut salt)
            .map_err(|_| MeshError::Hub("安全随机数生成失败".into()))?;
        let mut hash = [0u8; 32];
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA256,
            NonZeroU32::new(GATEWAY_PBKDF2_ITERS).expect("non-zero iters"),
            &salt,
            password.as_bytes(),
            &mut hash,
        );

        inner.state.gateway_password = Some(GatewayPasswordRecord {
            salt_b64: URL_SAFE_NO_PAD.encode(salt),
            hash_b64: URL_SAFE_NO_PAD.encode(hash),
            iterations: GATEWAY_PBKDF2_ITERS,
        });
        inner.state.gateway_sessions.clear();
        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);
        Ok(())
    }

    /// 常数时间校验手机网关访问密码。
    pub fn verify_gateway_password(&self, password: &str) -> Result<bool, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        refresh_if_modified(&mut inner, &self.allowlist)?;

        let Some(rec) = &inner.state.gateway_password else {
            return Ok(false);
        };
        let Ok(salt) = URL_SAFE_NO_PAD.decode(&rec.salt_b64) else {
            return Ok(false);
        };
        let Ok(expected) = URL_SAFE_NO_PAD.decode(&rec.hash_b64) else {
            return Ok(false);
        };
        let Some(iters) = NonZeroU32::new(rec.iterations) else {
            return Ok(false);
        };
        Ok(pbkdf2::verify(
            pbkdf2::PBKDF2_HMAC_SHA256,
            iters,
            &salt,
            password.as_bytes(),
            &expected,
        )
        .is_ok())
    }

    /// 签发新的网关会话令牌（返回明文 Cookie 值，磁盘仅存 SHA-256 摘要）。
    pub fn create_gateway_session(&self) -> Result<String, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let now = unix_now_secs();
        inner.state.gateway_sessions.retain(|s| s.expires_at > now);

        let token = generate_secret_string("bhs_")?;
        inner.state.gateway_sessions.push(GatewaySessionRecord {
            token_hash: sha256_hex(token.as_bytes()),
            created_at: now,
            expires_at: now.saturating_add(GATEWAY_SESSION_TTL_SECS),
        });
        save_state_file(&inner.state_path, &inner.state)?;
        inner.last_mtime = file_mtime(&inner.state_path);
        Ok(token)
    }

    /// 校验网关会话 Cookie 令牌是否有效且未过期。
    pub fn verify_gateway_session(&self, token: &str) -> Result<bool, MeshError> {
        if token.trim().is_empty() {
            return Ok(false);
        }
        let mut inner = self.inner.lock().expect("hub store lock");
        refresh_if_modified(&mut inner, &self.allowlist)?;

        let now = unix_now_secs();
        let candidate = sha256_hex(token.trim().as_bytes());
        Ok(inner.state.gateway_sessions.iter().any(|s| {
            s.expires_at > now && ct_eq(s.token_hash.as_bytes(), candidate.as_bytes())
        }))
    }

    /// 注销指定网关会话令牌。
    pub fn revoke_gateway_session(&self, token: &str) -> Result<bool, MeshError> {
        let mut inner = self.inner.lock().expect("hub store lock");
        let _write = lock_for_update(&mut inner, &self.allowlist)?;

        let candidate = sha256_hex(token.trim().as_bytes());
        let before = inner.state.gateway_sessions.len();
        inner
            .state
            .gateway_sessions
            .retain(|s| !ct_eq(s.token_hash.as_bytes(), candidate.as_bytes()));
        if inner.state.gateway_sessions.len() != before {
            save_state_file(&inner.state_path, &inner.state)?;
            inner.last_mtime = file_mtime(&inner.state_path);
            return Ok(true);
        }
        Ok(false)
    }
}

fn sync_allowlist(allowlist: &PeerAllowlist, state: &HubState, reserved_hub: Option<NodeId>) {
    let mut nodes: Vec<NodeId> = state
        .devices
        .iter()
        .filter(|d| !d.revoked)
        .filter_map(|d| d.node_id.parse::<NodeId>().ok())
        .collect();
    if let Some(hub_id) = reserved_hub {
        nodes.push(hub_id);
    }
    allowlist.replace(nodes);
}

/// CLI 与服务进程共同写注册表。锁独立文件，避免原子替换 JSON 后锁住旧 inode。
/// 持锁后从磁盘重读，避免同一时间戳内的心跳、授权和入网互相覆盖。
fn lock_for_update(inner: &mut StoreInner, allowlist: &PeerAllowlist) -> Result<fs::File, MeshError> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(inner.state_path.with_file_name("hub_state.lock"))?;
    file.lock()?;
    let (state, mtime) = load_state_file(&inner.state_path)?;
    inner.state = state;
    inner.last_mtime = mtime;
    sync_allowlist(allowlist, &inner.state, inner.reserved_hub_node_id);
    Ok(file)
}

fn refresh_if_modified(
    inner: &mut StoreInner,
    allowlist: &PeerAllowlist,
) -> Result<(), MeshError> {
    let current_mtime = file_mtime(&inner.state_path);
    if current_mtime != inner.last_mtime {
        let (state, mtime) = load_state_file(&inner.state_path)?;
        inner.state = state;
        inner.last_mtime = mtime;
        sync_allowlist(allowlist, &inner.state, inner.reserved_hub_node_id);
    }
    Ok(())
}

fn file_mtime(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).ok().and_then(|m| m.modified().ok())
}

fn load_state_file(path: &Path) -> Result<(HubState, Option<SystemTime>), MeshError> {
    if !path.exists() {
        return Ok((HubState::default(), None));
    }
    enforce_owner_only_permissions(path)?;
    let raw = fs::read_to_string(path)?;
    let state = parse_state(&raw)?;
    Ok((state, file_mtime(path)))
}

fn parse_state(raw: &str) -> Result<HubState, MeshError> {
    serde_json::from_str(raw)
        .map_err(|err| MeshError::Hub(format!("解析 Hub 状态文件失败: {err}")))
}

fn save_state_file(path: &Path, state: &HubState) -> Result<(), MeshError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let payload = serde_json::to_vec_pretty(state)
        .map_err(|err| MeshError::Hub(format!("序列化 Hub 状态失败: {err}")))?;

    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("hub_state"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);

    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;
    file.write_all(&payload)?;
    file.sync_all()?;
    enforce_owner_only_permissions(&tmp_path)?;

    fs::rename(&tmp_path, path)?;
    enforce_owner_only_permissions(path)?;
    Ok(())
}

fn enforce_owner_only_permissions(path: &Path) -> Result<(), MeshError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn generate_secret_string(prefix: &str) -> Result<String, MeshError> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 32];
    rng.fill(&mut bytes)
        .map_err(|_| MeshError::Hub("安全随机数生成失败".into()))?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn sha256_hex(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 返回当前 Unix 时间戳（秒）。
pub fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NodeIdentity;

    #[test]
    fn store_persists_tokens_devices_and_syncs_allowlist() {
        let dir = tempfile::tempdir().expect("tempdir");
        let allowlist = PeerAllowlist::new();
        let store = HubStore::open(dir.path(), allowlist.clone()).expect("open store");

        let created = store
            .create_token(Some("mac-mini".into()), Some(3600))
            .expect("create token");
        assert!(created.token.starts_with("bht_"));

        let dev_id = NodeIdentity::generate().node_id();
        let cred = store
            .join_device(
                &created.token,
                DeviceRegistration {
                    node_id: dev_id,
                    name: "mac-mini".into(),
                    os: "macos".into(),
                    arch: "aarch64".into(),
                    version: "0.40.5".into(),
                },
            )
            .expect("join")
            .expect("valid token");
        assert!(allowlist.contains(&dev_id));
        assert_eq!(
            store.authenticate_device(&cred).expect("auth"),
            Some(dev_id.to_string())
        );

        // 重启后重新加载，白名单应自动恢复。
        let reloaded_allowlist = PeerAllowlist::new();
        let reloaded = HubStore::open(dir.path(), reloaded_allowlist.clone()).expect("reopen");
        assert!(reloaded_allowlist.contains(&dev_id));
        assert_eq!(reloaded.list_devices().expect("devices").len(), 1);
        assert_eq!(
            HubStore::read_summary(dir.path()).unwrap().unwrap(),
            HubSummary {
                total_devices: 1,
                online_devices: 1,
                active_tokens: reloaded.active_token_count().unwrap(),
            }
        );

        // 吊销令牌后不可再用该令牌入网。
        assert!(reloaded.revoke_token(&created.record.id).expect("revoke"));
        let second_id = NodeIdentity::generate().node_id();
        let denied = reloaded
            .join_device(
                &created.token,
                DeviceRegistration {
                    node_id: second_id,
                    name: "rogue".into(),
                    os: "linux".into(),
                    arch: "x86_64".into(),
                    version: "0.40.5".into(),
                },
            )
            .expect("join attempt");
        assert!(denied.is_none());
        assert!(!reloaded_allowlist.contains(&second_id));
        let summary = HubStore::read_summary(dir.path()).unwrap().unwrap();
        assert_eq!(summary.active_tokens, 0);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join(HUB_STATE_FILE))
                .expect("stat state file")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn diagnostic_summary_does_not_rewrite_or_initialize_state() {
        let dir = tempfile::tempdir().unwrap();
        assert!(HubStore::read_summary(dir.path()).unwrap().is_none());
        let path = dir.path().join(HUB_STATE_FILE);
        assert!(!path.exists());
        fs::write(&path, b"{}").unwrap();
        assert_eq!(
            HubStore::read_summary(dir.path()).unwrap(),
            Some(HubSummary::default())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
            assert!(HubStore::read_summary(dir.path()).unwrap().is_some());
            assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o400);
        }
    }

    #[test]
    fn single_use_is_atomic_across_independent_stores_and_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let open = || HubStore::open(dir.path(), PeerAllowlist::new()).unwrap();
        let issued = open().create_invite(None, 600).unwrap();
        assert!(!issued.record.is_active_at(issued.record.created_at + 600));
        assert!(open().create_invite(None, 0).is_err());
        let gate = std::sync::Barrier::new(2);
        let join = || {
            let store = open();
            let reg = DeviceRegistration {
                node_id: NodeIdentity::generate().node_id(),
                name: "test".into(),
                os: "linux".into(),
                arch: "x86_64".into(),
                version: "test".into(),
            };
            gate.wait();
            store.join_device(&issued.token, reg).unwrap().is_some()
        };
        std::thread::scope(|s| {
            let other = s.spawn(join);
            assert_ne!(join(), other.join().unwrap());
        });
        let store = open();
        assert_eq!(store.active_token_count().unwrap(), 0);
        assert_eq!(store.list_devices().unwrap().len(), 1);
        assert_eq!(store.list_tokens().unwrap()[0].used_count, 1);
    }

    #[test]
    fn controller_is_granted_explicitly_and_lost_on_rejoin_or_revoke() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = HubStore::open(dir.path(), PeerAllowlist::new()).expect("open store");
        let token = store.create_token(None, None).expect("token").token;
        let id = NodeIdentity::generate().node_id();
        let join = || {
            store
                .join_device(
                    &token,
                    DeviceRegistration {
                        node_id: id,
                        name: "mac".into(),
                        os: "macos".into(),
                        arch: "aarch64".into(),
                        version: "0.42.0".into(),
                    },
                )
                .expect("join")
                .expect("valid token")
        };
        let controller = || store.list_devices().expect("devices").iter().any(|d| d.controller);

        join();
        assert!(!controller(), "新入网默认不是管理端");
        assert!(store.set_controller(&id.to_string(), true).expect("grant"));
        assert!(controller());
        join();
        assert!(!controller(), "重新入网要重新授予");

        assert!(store.set_controller(&id.to_string(), true).expect("grant"));
        assert!(store.revoke_device(&id.to_string()).expect("revoke"));
        assert!(!store.set_controller(&id.to_string(), true).expect("grant revoked"));
    }
}
