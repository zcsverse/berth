//! 客户端入网凭据持久化（[`MeshMembership`]）与守望节点控制面客户端（[`HubClient`]）。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::protocol::{
    HeartbeatRequest, HeartbeatResponse, JoinRequest, JoinResponse, PeersResponse,
};
use crate::{MeshError, NodeId, NodeIdentity};

/// 本机节点身份文件名（存放在数据目录内，Unix 权限 `0600`）。
pub const MESH_IDENTITY_FILE: &str = "mesh_identity.key";

/// 本机入网凭据文件名（存放在数据目录内，Unix 权限 `0600`）。
pub const MESH_MEMBERSHIP_FILE: &str = "mesh_membership.json";

/// 设备表中标识 Mesh 目标的 URI 前缀。
pub const MESH_TARGET_PREFIX: &str = "mesh://";

/// 解析 `mesh://<node_id>` 格式的设备目标；非 Mesh 目标或非法 NodeId 返回 `None`。
pub fn parse_mesh_target(target: &str) -> Option<NodeId> {
    let raw = target.trim().strip_prefix(MESH_TARGET_PREFIX)?.trim();
    if raw.is_empty() {
        return None;
    }
    raw.parse::<NodeId>().ok()
}

/// 将 [`NodeId`] 格式化为设备表使用的 `mesh://<node_id>` 目标字符串。
pub fn format_mesh_target(node_id: &NodeId) -> String {
    format!("{MESH_TARGET_PREFIX}{node_id}")
}

/// 本机已入网的守望节点成员凭据（持久化于 `<data_dir>/mesh_membership.json`，Unix 权限 `0600`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MeshMembership {
    /// 守望节点 Hub 控制面基地址（如 `https://hub.example.com:7443` 或 `http://127.0.0.1:7443`）。
    pub hub_url: String,
    /// 守望节点通告的自建 `iroh-relay` 地址。
    pub relay_url: String,
    /// Hub 签发的长期设备凭据（供 `/hub/heartbeat` 与 `/hub/peers` 鉴权）。
    pub device_credential: String,
    /// 本机节点 `NodeId` 字符串形式。
    pub node_id: String,
    /// 本机在组网中的显示名称。
    pub device_name: String,
    /// 守望节点自身的 `NodeId`（用于入站白名单放行网关流量）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_node_id: Option<String>,
}

impl MeshMembership {
    /// 返回数据目录下本机节点私钥文件路径。
    pub fn identity_path(data_dir: impl AsRef<Path>) -> PathBuf {
        data_dir.as_ref().join(MESH_IDENTITY_FILE)
    }

    /// 返回数据目录下入网成员文件路径。
    pub fn membership_path(data_dir: impl AsRef<Path>) -> PathBuf {
        data_dir.as_ref().join(MESH_MEMBERSHIP_FILE)
    }

    /// 从数据目录读取入网成员信息；未入网（文件不存在）返回 `Ok(None)`。
    pub fn load(data_dir: impl AsRef<Path>) -> Result<Option<Self>, MeshError> {
        let path = Self::membership_path(data_dir);
        if !path.exists() {
            return Ok(None);
        }
        enforce_owner_only_permissions(&path)?;
        let raw = fs::read_to_string(&path)?;
        let membership: Self = serde_json::from_str(&raw)
            .map_err(|err| MeshError::Hub(format!("解析 mesh_membership.json 失败: {err}")))?;
        Ok(Some(membership))
    }

    /// 原子保存入网成员信息到 `<data_dir>/mesh_membership.json`，Unix 下权限严格为 `0600`。
    pub fn save(&self, data_dir: impl AsRef<Path>) -> Result<(), MeshError> {
        let data_dir = data_dir.as_ref();
        fs::create_dir_all(data_dir)?;
        let path = Self::membership_path(data_dir);
        let payload = serde_json::to_vec_pretty(self)
            .map_err(|err| MeshError::Hub(format!("序列化 mesh_membership.json 失败: {err}")))?;

        let tmp_path = data_dir.join(format!(".{MESH_MEMBERSHIP_FILE}.tmp.{}", std::process::id()));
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

        fs::rename(&tmp_path, &path)?;
        enforce_owner_only_permissions(&path)?;
        Ok(())
    }

    /// 退出组网：删除本机 `mesh_membership.json`（保留 `mesh_identity.key` 以便重入网保持同一 NodeId）。
    pub fn remove(data_dir: impl AsRef<Path>) -> Result<bool, MeshError> {
        let path = Self::membership_path(data_dir);
        if !path.exists() {
            return Ok(false);
        }
        fs::remove_file(&path)?;
        Ok(true)
    }

    /// 解析保存的 `relay_url` 为 [`iroh::RelayUrl`]。
    pub fn parsed_relay_url(&self) -> Result<iroh::RelayUrl, MeshError> {
        self.relay_url
            .parse()
            .map_err(|err| MeshError::Hub(format!("非法 relay_url `{}`: {err}", self.relay_url)))
    }
}

/// 守望节点 Hub 控制面 HTTP/HTTPS 客户端。
#[derive(Debug, Clone)]
pub struct HubClient {
    base_url: String,
    http: reqwest::Client,
}

impl HubClient {
    /// 构造指向指定 `hub_url` 的控制面客户端。
    pub fn new(hub_url: impl AsRef<str>) -> Result<Self, MeshError> {
        let base_url = hub_url.as_ref().trim().trim_end_matches('/').to_owned();
        if !base_url.starts_with("http://") && !base_url.starts_with("https://") {
            return Err(MeshError::Hub(format!(
                "hub_url 必须以 http:// 或 https:// 开头: `{base_url}`"
            )));
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|err| MeshError::Hub(format!("初始化 HTTP 客户端失败: {err}")))?;
        Ok(Self { base_url, http })
    }

    /// 返回归一化后的 Hub 基地址。
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// 调用 `POST /hub/join` 注册本机设备。
    pub async fn join(&self, req: &JoinRequest) -> Result<JoinResponse, MeshError> {
        let url = format!("{}/hub/join", self.base_url);
        let resp = self
            .http
            .post(&url)
            .json(req)
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("连接 Hub 失败: {err}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(MeshError::Hub(format!(
                "Hub 拒绝入网（HTTP {status}）: {}",
                extract_error_message(&text)
            )));
        }
        resp.json::<JoinResponse>()
            .await
            .map_err(|err| MeshError::Hub(format!("解析 /hub/join 响应失败: {err}")))
    }

    /// 调用 `POST /hub/heartbeat` 上报设备存活。
    pub async fn heartbeat(
        &self,
        credential: &str,
        req: &HeartbeatRequest,
    ) -> Result<HeartbeatResponse, MeshError> {
        let url = format!("{}/hub/heartbeat", self.base_url);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(credential)
            .json(req)
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("发送心跳失败: {err}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(MeshError::Hub(format!(
                "心跳被拒绝（HTTP {status}）: {}",
                extract_error_message(&text)
            )));
        }
        resp.json::<HeartbeatResponse>()
            .await
            .map_err(|err| MeshError::Hub(format!("解析 /hub/heartbeat 响应失败: {err}")))
    }

    /// 调用 `GET /hub/peers` 获取同网全部已授权设备及在线状态。
    pub async fn peers(&self, credential: &str) -> Result<PeersResponse, MeshError> {
        let url = format!("{}/hub/peers", self.base_url);
        let resp = self
            .http
            .get(&url)
            .bearer_auth(credential)
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("拉取同网设备失败: {err}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(MeshError::Hub(format!(
                "拉取同网设备被拒绝（HTTP {status}）: {}",
                extract_error_message(&text)
            )));
        }
        resp.json::<PeersResponse>()
            .await
            .map_err(|err| MeshError::Hub(format!("解析 /hub/peers 响应失败: {err}")))
    }
}

/// 一键入网：加载/创建本机 [`NodeIdentity`]、调用 `POST /hub/join` 并持久化 [`MeshMembership`]。
pub async fn join_hub(
    data_dir: impl AsRef<Path>,
    hub_url: &str,
    token: &str,
    device_name: &str,
    version: &str,
) -> Result<(NodeIdentity, MeshMembership), MeshError> {
    let data_dir = data_dir.as_ref();
    let identity = NodeIdentity::load_or_create(MeshMembership::identity_path(data_dir))?;
    let client = HubClient::new(hub_url)?;
    let trimmed_name = device_name.trim();
    let final_name = if trimmed_name.is_empty() {
        identity.node_id().fmt_short().to_string()
    } else {
        trimmed_name.to_owned()
    };

    let joined = client
        .join(&JoinRequest {
            token: token.trim().to_owned(),
            node_id: identity.node_id().to_string(),
            name: final_name.clone(),
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            version: version.to_owned(),
        })
        .await?;

    let membership = MeshMembership {
        hub_url: client.base_url().to_owned(),
        relay_url: joined.relay_url,
        device_credential: joined.credential,
        node_id: joined.node_id,
        device_name: final_name,
        hub_node_id: joined.hub_node_id,
    };
    membership.save(data_dir)?;
    Ok((identity, membership))
}

fn extract_error_message(body: &str) -> String {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["error"].as_str().map(str::to_owned))
        .unwrap_or_else(|| body.trim().to_owned())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn membership_persists_with_0600_and_parses_mesh_targets() {
        let dir = tempfile::tempdir().expect("tempdir");
        let id = NodeIdentity::generate().node_id();
        let target = format_mesh_target(&id);
        assert_eq!(parse_mesh_target(&target), Some(id));
        assert_eq!(parse_mesh_target("user@example.com"), None);
        assert_eq!(parse_mesh_target("mesh://not-a-node-id"), None);

        let membership = MeshMembership {
            hub_url: "https://hub.example.com:7443".into(),
            relay_url: "https://relay.example.com".into(),
            device_credential: "bhc_secret_value".into(),
            node_id: id.to_string(),
            device_name: "workstation".into(),
            hub_node_id: None,
        };
        membership.save(dir.path()).expect("save membership");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(MeshMembership::membership_path(dir.path()))
                .expect("stat")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let loaded = MeshMembership::load(dir.path())
            .expect("load")
            .expect("exists");
        assert_eq!(loaded, membership);

        assert!(MeshMembership::remove(dir.path()).expect("remove"));
        assert!(MeshMembership::load(dir.path()).expect("load none").is_none());
    }
}
