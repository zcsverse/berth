//! 客户端入网凭据持久化（[`MeshMembership`]）与守望节点控制面客户端（[`HubClient`]）。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use serde::{Deserialize, Serialize};

use crate::pace::{Pace, PacedBody};
use crate::protocol::{
    GetItemOutcome, HeartbeatRequest, HeartbeatResponse, HubStatusResponse, ImportSyncItem, JoinRequest, JoinResponse,
    PeersResponse, PutSyncItemRequest, SetControllerRequest, SyncChangesResponse, SyncConflict,
    SyncItem, SyncItemHeader, SyncKind, WriteItemOutcome, MAX_STORED_CHUNK_BYTES,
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
        let mut membership: Self = serde_json::from_str(&raw)
            .map_err(|err| MeshError::Hub(format!("解析 mesh_membership.json 失败: {err}")))?;
        // 旧 Hub 曾将监听通配地址下发并持久化。只修正内存副本，不触碰磁盘凭据。
        repair_wildcard_relay(&mut membership.relay_url, &membership.hub_url);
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

fn repair_wildcard_relay(relay: &mut String, hub_url: &str) {
    let Ok(mut url) = reqwest::Url::parse(relay) else { return };
    if !matches!(url.host_str(), Some("0.0.0.0" | "[::]")) {
        return;
    }
    let Ok(hub) = reqwest::Url::parse(hub_url) else { return };
    if let Some(host) = hub.host_str() {
        if url.set_host(Some(host)).is_ok() {
            *relay = url.to_string();
        }
    }
}

/// 一块在匀速发送之外还可以用多久。每块单独计时，线路再慢，传完的块也不用重来。
const CHUNK_TIMEOUT: Duration = Duration::from_secs(60);

/// 插件包按 MB 计，慢线路上 15 秒的默认超时传不完。
const PLUGIN_TRANSFER_TIMEOUT: Duration = Duration::from_secs(300);

/// 守望节点 Hub 控制面 HTTP/HTTPS 客户端。
#[derive(Debug, Clone)]
pub struct HubClient {
    base_url: String,
    http: reqwest::Client,
    stream_http: reqwest::Client,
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
        let stream_http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|err| MeshError::Hub(format!("初始化 SSE 客户端失败: {err}")))?;
        Ok(Self {
            base_url,
            http,
            stream_http,
        })
    }

    /// 返回归一化后的 Hub 基地址。
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// 调用 `GET /hub/status` 读取守望节点概况与能力。
    pub async fn status(&self) -> Result<HubStatusResponse, MeshError> {
        self.http
            .get(format!("{}/hub/status", self.base_url))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|err| MeshError::Hub(format!("读取守望节点状态失败: {err}")))?
            .json()
            .await
            .map_err(|err| MeshError::Hub(format!("解析 /hub/status 响应失败: {err}")))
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
        let mut joined = resp.json::<JoinResponse>()
            .await
            .map_err(|err| MeshError::Hub(format!("解析 /hub/join 响应失败: {err}")))?;
        repair_wildcard_relay(&mut joined.relay_url, &self.base_url);
        Ok(joined)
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
        let mut peers = resp.json::<PeersResponse>()
            .await
            .map_err(|err| MeshError::Hub(format!("解析 /hub/peers 响应失败: {err}")))?;
        repair_wildcard_relay(&mut peers.relay_url, &self.base_url);
        for peer in &mut peers.peers {
            repair_wildcard_relay(&mut peer.relay_url, &self.base_url);
        }
        Ok(peers)
    }

    /// 调用 `PUT /hub/devices/<node_id>/controller` 设置其他设备的角色（只有管理端可以，且不能改自己）。
    pub async fn set_controller(
        &self,
        credential: &str,
        node_id: &str,
        controller: bool,
    ) -> Result<(), MeshError> {
        let resp = self
            .http
            .put(format!("{}/hub/devices/{node_id}/controller", self.base_url))
            .bearer_auth(credential)
            .json(&SetControllerRequest { controller })
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("修改设备角色失败: {err}")))?;
        let status = resp.status();
        if status.is_success() {
            return Ok(());
        }
        let text = resp.text().await.unwrap_or_default();
        Err(classify_hub_http_error(status, "修改设备角色被拒绝", &text))
    }

    /// 调用 `GET /hub/sync/changes` 增量拉取轻量目录与状态（绝不返回 `body`）。
    pub async fn sync_changes(
        &self,
        credential: &str,
        since_seq: u64,
        kind: Option<SyncKind>,
        limit: Option<usize>,
    ) -> Result<SyncChangesResponse, MeshError> {
        let mut url = format!("{}/hub/sync/changes?since_seq={since_seq}", self.base_url);
        if let Some(ref k) = kind {
            url.push_str("&kind=");
            url.push_str(k.as_str());
        }
        if let Some(l) = limit {
            url.push_str(&format!("&limit={l}"));
        }

        let resp = self
            .http
            .get(&url)
            .bearer_auth(credential)
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("拉取同步目录失败: {err}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(classify_hub_http_error(
                status,
                "拉取同步目录被拒绝",
                &text,
            ));
        }
        resp.json::<SyncChangesResponse>()
            .await
            .map_err(|err| MeshError::Hub(format!("解析 /hub/sync/changes 响应失败: {err}")))
    }

    async fn sync_batch<T: Serialize + ?Sized, R: serde::de::DeserializeOwned>(
        &self,
        credential: &str,
        operation: &str,
        entries: &T,
    ) -> Result<Option<R>, MeshError> {
        let response = self
            .http
            .post(format!("{}/hub/sync/{operation}", self.base_url))
            .bearer_auth(credential)
            .json(entries)
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("批量同步请求失败: {err}")))?;
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            return Err(classify_hub_http_error(status, "批量同步被拒绝", &text));
        }
        response
            .json()
            .await
            .map(Some)
            .map_err(|err| MeshError::Hub(format!("批量同步响应解析失败: {err}")))
    }

    pub(crate) async fn read_texts(
        &self,
        credential: &str,
        keys: &[(SyncKind, String)],
    ) -> Result<Vec<Option<SyncItem>>, MeshError> {
        if let Some(items) = self.sync_batch(credential, "read", keys).await? {
            return Ok(items);
        }
        // 旧 Hub 仅有单条 API，保持同样的结果顺序。
        let mut items = Vec::with_capacity(keys.len());
        for (kind, id) in keys {
            items.push(
                match self.get_item(credential, kind.clone(), id, None).await? {
                    GetItemOutcome::Item(item) => Some(item),
                    _ => None,
                },
            );
        }
        Ok(items)
    }

    pub(crate) async fn import_items(
        &self,
        credential: &str,
        items: &[ImportSyncItem],
    ) -> Result<Vec<WriteItemOutcome>, MeshError> {
        if let Some(results) = self.sync_batch(credential, "import", items).await? {
            return Ok(results);
        }
        let mut results = Vec::with_capacity(items.len());
        for item in items {
            results.push(
                self.put_item(
                    credential,
                    item.kind.clone(),
                    &item.id,
                    0,
                    item.meta.clone(),
                    item.body.clone(),
                )
                .await?,
            );
        }
        Ok(results)
    }

    /// 调用 `GET /hub/sync/items/{kind}/{id}` 按需读取单条完整资源；版本一致时返回 [`GetItemOutcome::NotModified`]。
    pub async fn get_item(
        &self,
        credential: &str,
        kind: SyncKind,
        id: &str,
        if_none_match_rev: Option<u64>,
    ) -> Result<GetItemOutcome, MeshError> {
        let encoded_id = percent_encode_segment(id);
        let mut url = format!(
            "{}/hub/sync/items/{}/{}",
            self.base_url,
            kind.as_str(),
            encoded_id
        );
        if let Some(rev) = if_none_match_rev {
            url.push_str(&format!("?if_none_match_rev={rev}"));
        }

        let mut req = self.http.get(&url).bearer_auth(credential);
        if kind.is_bulky() {
            req = req.timeout(PLUGIN_TRANSFER_TIMEOUT);
        }
        if let Some(rev) = if_none_match_rev {
            req = req.header("If-None-Match", format!("\"{rev}\""));
        }

        let resp = req
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("按需读取同步条目失败: {err}")))?;
        match resp.status() {
            reqwest::StatusCode::OK => {
                let item = resp
                    .json::<SyncItem>()
                    .await
                    .map_err(|err| MeshError::Hub(format!("解析同步条目响应失败: {err}")))?;
                Ok(GetItemOutcome::Item(item))
            }
            reqwest::StatusCode::NOT_MODIFIED => Ok(GetItemOutcome::NotModified),
            reqwest::StatusCode::NOT_FOUND => Ok(GetItemOutcome::NotFound),
            status => {
                let text = resp.text().await.unwrap_or_default();
                Err(classify_hub_http_error(
                    status,
                    "按需读取同步条目被拒绝",
                    &text,
                ))
            }
        }
    }

    /// 调用 `PUT /hub/sync/items/{kind}/{id}` 乐观锁新建或更新单条资源。
    pub async fn put_item(
        &self,
        credential: &str,
        kind: SyncKind,
        id: &str,
        base_rev: u64,
        meta: serde_json::Value,
        body: serde_json::Value,
    ) -> Result<WriteItemOutcome, MeshError> {
        let encoded_id = percent_encode_segment(id);
        let url = format!(
            "{}/hub/sync/items/{}/{}",
            self.base_url,
            kind.as_str(),
            encoded_id
        );
        let mut req = self.http.put(&url).bearer_auth(credential);
        if kind.is_bulky() {
            req = req.timeout(PLUGIN_TRANSFER_TIMEOUT);
        }
        let resp = req
            .json(&PutSyncItemRequest {
                base_rev,
                meta,
                body,
            })
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("写入同步条目失败: {err}")))?;
        match resp.status() {
            reqwest::StatusCode::OK => {
                let header = resp
                    .json::<SyncItemHeader>()
                    .await
                    .map_err(|err| MeshError::Hub(format!("解析写入响应失败: {err}")))?;
                Ok(WriteItemOutcome::Applied(header))
            }
            reqwest::StatusCode::CONFLICT => {
                let conflict = resp
                    .json::<SyncConflict>()
                    .await
                    .map_err(|err| MeshError::Hub(format!("解析冲突响应失败: {err}")))?;
                Ok(WriteItemOutcome::Conflict(conflict))
            }
            status => {
                let text = resp.text().await.unwrap_or_default();
                Err(classify_hub_http_error(
                    status,
                    "写入同步条目被拒绝",
                    &text,
                ))
            }
        }
    }

    /// 这些块里守望节点还没有的。
    pub(crate) async fn missing_chunks(
        &self,
        credential: &str,
        hashes: &[&str],
    ) -> Result<Vec<String>, MeshError> {
        self.sync_batch(credential, "chunks/missing", hashes)
            .await?
            .ok_or_else(|| MeshError::Rejected("守望节点不支持分块".into()))
    }

    /// 按 `pace` 的速度传一块（已压缩）。
    pub(crate) async fn put_chunk(
        &self,
        credential: &str,
        hash: &str,
        stored: Bytes,
        pace: &Arc<Pace>,
    ) -> Result<(), MeshError> {
        let (size, live, start) = (stored.len(), pace.clone(), Instant::now());
        let body = reqwest::Body::wrap(PacedBody::new(stored, move || live.rate()));
        self.chunk_request(credential, self.http.put(self.chunk_url(hash)).body(body), pace.rate()).await?;
        pace.finished(size, start.elapsed());
        Ok(())
    }

    /// 取一块（压缩过的字节，未核对）；由守望节点按 `pace` 的速度发。
    pub(crate) async fn get_chunk(&self, credential: &str, hash: &str, pace: &Pace) -> Result<Bytes, MeshError> {
        let (rate, start) = (pace.rate(), Instant::now());
        let url = format!("{}?rate={}", self.chunk_url(hash), rate as u64);
        let response = self.chunk_request(credential, self.http.get(url), rate).await?;
        let bytes = response.bytes().await.map_err(|err| MeshError::Hub(format!("读取内容块失败: {err}")))?;
        pace.finished(bytes.len(), start.elapsed());
        Ok(bytes)
    }

    fn chunk_url(&self, hash: &str) -> String {
        format!("{}/hub/sync/chunks/{hash}", self.base_url)
    }

    async fn chunk_request(
        &self,
        credential: &str,
        request: reqwest::RequestBuilder,
        rate: f64,
    ) -> Result<reqwest::Response, MeshError> {
        let response = request
            .bearer_auth(credential)
            .timeout(CHUNK_TIMEOUT + Duration::from_secs_f64(MAX_STORED_CHUNK_BYTES as f64 / rate))
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("传输内容块失败: {err}")))?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let text = response.text().await.unwrap_or_default();
        Err(classify_hub_http_error(status, "传输内容块被拒绝", &text))
    }

    /// 调用 `DELETE /hub/sync/items/{kind}/{id}` 乐观锁软删除单条资源。
    pub async fn delete_item(
        &self,
        credential: &str,
        kind: SyncKind,
        id: &str,
        base_rev: u64,
    ) -> Result<WriteItemOutcome, MeshError> {
        let encoded_id = percent_encode_segment(id);
        let url = format!(
            "{}/hub/sync/items/{}/{}?base_rev={base_rev}",
            self.base_url,
            kind.as_str(),
            encoded_id
        );
        let resp = self
            .http
            .delete(&url)
            .bearer_auth(credential)
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("删除同步条目失败: {err}")))?;
        match resp.status() {
            reqwest::StatusCode::OK => {
                let header = resp
                    .json::<SyncItemHeader>()
                    .await
                    .map_err(|err| MeshError::Hub(format!("解析删除响应失败: {err}")))?;
                Ok(WriteItemOutcome::Applied(header))
            }
            reqwest::StatusCode::CONFLICT => {
                let conflict = resp
                    .json::<SyncConflict>()
                    .await
                    .map_err(|err| MeshError::Hub(format!("解析删除冲突响应失败: {err}")))?;
                Ok(WriteItemOutcome::Conflict(conflict))
            }
            status => {
                let text = resp.text().await.unwrap_or_default();
                Err(classify_hub_http_error(
                    status,
                    "删除同步条目被拒绝",
                    &text,
                ))
            }
        }
    }

    /// 订阅 `GET /hub/sync/events` SSE 轻量变更推送流（仅推送轻量头，不含 `body`）。
    pub async fn subscribe_sync_events(
        &self,
        credential: &str,
    ) -> Result<SyncEventStream, MeshError> {
        let url = format!("{}/hub/sync/events", self.base_url);
        let resp = self
            .stream_http
            .get(&url)
            .bearer_auth(credential)
            .header("Accept", "text/event-stream")
            .send()
            .await
            .map_err(|err| MeshError::Hub(format!("连接同步推送流失败: {err}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(classify_hub_http_error(
                status,
                "订阅同步推送流被拒绝",
                &text,
            ));
        }
        Ok(SyncEventStream {
            resp,
            buf: String::new(),
        })
    }
}

/// Hub 实时推送流事件。
#[derive(Debug, Clone, PartialEq)]
pub enum SyncStreamEvent {
    /// 单条轻量变更通知（绝不含 `body`）。
    Change(SyncItemHeader),
    /// 服务端广播缓冲溢出，客户端应按本地 `last_seq` 主动调用 `sync_changes` 补齐。
    Lagged {
        /// 被跳过的事件数量。
        skipped: u64,
    },
}

/// `GET /hub/sync/events` SSE 实时变更订阅流句柄。
pub struct SyncEventStream {
    resp: reqwest::Response,
    buf: String,
}

impl std::fmt::Debug for SyncEventStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncEventStream").finish_non_exhaustive()
    }
}

impl SyncEventStream {
    /// 读取下一条同步推送事件；连接正常结束返回 `Ok(None)`。
    pub async fn next(&mut self) -> Result<Option<SyncStreamEvent>, MeshError> {
        loop {
            if let Some(event) = self.try_take_buffered_event()? {
                return Ok(Some(event));
            }
            match self
                .resp
                .chunk()
                .await
                .map_err(|err| MeshError::Hub(format!("读取同步推送流失败: {err}")))?
            {
                Some(chunk) => {
                    let text = std::str::from_utf8(&chunk).map_err(|err| {
                        MeshError::Hub(format!("同步推送流包含非法 UTF-8 字节: {err}"))
                    })?;
                    self.buf.push_str(&text.replace("\r\n", "\n"));
                }
                None => return Ok(None),
            }
        }
    }

    fn try_take_buffered_event(&mut self) -> Result<Option<SyncStreamEvent>, MeshError> {
        while let Some(sep) = self.buf.find("\n\n") {
            let frame = self.buf[..sep].to_owned();
            self.buf.drain(..sep + 2);

            let mut event_name: Option<String> = None;
            let mut data_lines: Vec<&str> = Vec::new();
            for line in frame.lines() {
                if line.is_empty() || line.starts_with(':') {
                    continue;
                }
                if let Some(ev) = line.strip_prefix("event:") {
                    event_name = Some(ev.trim().to_owned());
                } else if let Some(data) = line.strip_prefix("data:") {
                    data_lines.push(data.strip_prefix(' ').unwrap_or(data));
                }
            }

            if data_lines.is_empty() {
                continue;
            }
            let payload = data_lines.join("\n");
            match event_name.as_deref() {
                None | Some("change") => {
                    let header: SyncItemHeader =
                        serde_json::from_str(&payload).map_err(|err| {
                            MeshError::Hub(format!("解析同步推送变更事件失败: {err}"))
                        })?;
                    return Ok(Some(SyncStreamEvent::Change(header)));
                }
                Some("lagged") => {
                    let skipped = serde_json::from_str::<serde_json::Value>(&payload)
                        .ok()
                        .and_then(|v| v["skipped"].as_u64())
                        .unwrap_or(0);
                    return Ok(Some(SyncStreamEvent::Lagged { skipped }));
                }
                Some(_) => continue,
            }
        }
        Ok(None)
    }
}

fn percent_encode_segment(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let safe = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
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

fn classify_hub_http_error(status: reqwest::StatusCode, action: &str, body: &str) -> MeshError {
    let msg = format!("{action}（HTTP {status}）: {}", extract_error_message(body));
    if status == reqwest::StatusCode::UNAUTHORIZED {
        MeshError::Unauthorized(msg)
    } else if status.is_client_error() {
        MeshError::Rejected(msg)
    } else {
        MeshError::Hub(msg)
    }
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

        let mut legacy = membership;
        legacy.relay_url = "http://0.0.0.0:3340".into();
        legacy.save(dir.path()).unwrap();
        let path = MeshMembership::membership_path(dir.path());
        let before = fs::read(&path).unwrap();
        let repaired = MeshMembership::load(dir.path()).unwrap().unwrap();
        assert_eq!(repaired.relay_url, "http://hub.example.com:3340/");
        assert_eq!(fs::read(path).unwrap(), before);
        let mut v6 = "http://[::]:3340/".to_string();
        repair_wildcard_relay(&mut v6, "https://[2001:db8::7]:7443");
        assert_eq!(v6, "http://[2001:db8::7]:3340/");

        assert!(MeshMembership::remove(dir.path()).expect("remove"));
        assert!(MeshMembership::load(dir.path()).expect("load none").is_none());
    }
}
