//! 入站 Mesh 守护：同一数据目录同时只有一份，独占 mesh 身份（[`LOCK`] 文件锁保证）。
//! 平时由宿主（GUI / 无头宿主）持有；宿主起不来的机器（只装了 CLI）由 `berth node serve` 兜底。
//!
//! 负责统一管理：
//! - 从 `<data_dir>/mesh_membership.json` 与 `mesh_identity.key` 启动 [`MeshEndpoint`]；
//! - 维护动态 [`PeerAllowlist`]（始终保留 `hub_node_id`，便于手机网关主动接入），以及其中的管理端：
//!   只有管理端能对本机发操作类请求（见 `berth_node::api::Request::read_only`）；
//!   被吊销或失去管理端身份的设备，同步后立即断开它的连接；
//! - 周期上报 `POST /hub/heartbeat` 并热同步 `GET /hub/peers` 到白名单；
//! - 运行 [`IrohNodeListener`] 接收授权入站流并派发给调用方处理器；
//! - 暴露 [`MeshInboundHandle`]，供同进程出站连接复用同一 [`MeshEndpoint`] 并在退网/关闭时优雅停机。

use std::collections::HashMap;
use std::fs::File;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use iroh::endpoint::Connection;
use iroh::RelayUrl;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::protocol::HeartbeatRequest;
use crate::{
    AcceptedLink, HubClient, IrohNodeListener, MeshEndpoint, MeshEndpointConfig, MeshError,
    MeshMembership, NodeId, NodeIdentity, PeerAllowlist, CLOSE_CODE_UNAUTHORIZED,
};

/// 后台心跳与白名单同步周期。
const SYNC_INTERVAL: Duration = Duration::from_secs(30);
/// 持有 mesh 身份的锁文件（`<data_dir>` 下）：两个进程以同一身份同时在线，中继只认后连上的那个。
const LOCK: &str = "mesh_inbound.lock";

/// 同网权限：谁能连进来、谁是管理端，连同当前开着的入站连接。两份名单都由守望节点同步而来。
#[derive(Clone, Default)]
struct Access {
    allowlist: PeerAllowlist,
    controllers: PeerAllowlist,
    conns: Arc<Mutex<HashMap<NodeId, Vec<Connection>>>>,
}

impl Access {
    fn track(&self, peer: NodeId, conn: Connection) {
        let mut conns = self.conns.lock().expect("mesh conns");
        for list in conns.values_mut() {
            list.retain(|conn| conn.close_reason().is_none());
        }
        conns.retain(|_, list| !list.is_empty());
        conns.entry(peer).or_default().push(conn);
    }

    /// 换上新名单；不再允许连入、或不再是管理端的设备，关闭它现有的连接。
    /// 失去管理端身份的设备重连后，会话按新权限处理（`berth_node::server::Peer`）。
    fn replace(&self, allowed: Vec<NodeId>, controllers: Vec<NodeId>) {
        let was_controller = self.controllers.snapshot();
        self.allowlist.replace(allowed);
        self.controllers.replace(controllers);
        let mut conns = self.conns.lock().expect("mesh conns");
        conns.retain(|peer, list| {
            let keep = self.allowlist.contains(peer)
                && (!was_controller.contains(peer) || self.controllers.contains(peer));
            if !keep {
                for conn in list.iter() {
                    conn.close(CLOSE_CODE_UNAUTHORIZED.into(), b"access changed");
                }
            }
            keep
        });
    }
}

/// 运行中的入站 Mesh 守护句柄。
///
/// 停止或 drop 时会通知后台同步任务与监听器退出；调用 [`Self::shutdown`] 可等待资源与底层端点优雅关闭。
pub struct MeshInboundHandle {
    node_id: NodeId,
    relay_url: Option<RelayUrl>,
    endpoint: MeshEndpoint,
    allowlist: PeerAllowlist,
    stop_tx: watch::Sender<bool>,
    sync_task: JoinHandle<()>,
    listen_task: JoinHandle<()>,
    /// 身份锁；关闭端点后释放，放锁前不让别的进程以同一身份上线。
    lock: Mutex<Option<File>>,
}

impl std::fmt::Debug for MeshInboundHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MeshInboundHandle")
            .field("node_id", &self.node_id.to_string())
            .field("relay_url", &self.relay_url)
            .finish()
    }
}

impl MeshInboundHandle {
    /// 返回本机节点公钥标识。
    pub fn node_id(&self) -> NodeId {
        self.node_id
    }

    /// 返回当前配置的自定义中继地址。
    pub fn relay_url(&self) -> Option<&RelayUrl> {
        self.relay_url.as_ref()
    }

    /// 返回底层 [`MeshEndpoint`] 引用（同进程出站连接可直接复用，避免重复建端）。
    pub fn endpoint(&self) -> &MeshEndpoint {
        &self.endpoint
    }

    /// 返回当前动态入站白名单句柄。
    pub fn allowlist(&self) -> &PeerAllowlist {
        &self.allowlist
    }

    /// 停止后台心跳、监听循环并关闭底层 [`MeshEndpoint`]；仍持有句柄的出站拨号随之失败，由连接器重试。
    pub async fn shutdown(&self) {
        let _ = self.stop_tx.send(true);
        self.sync_task.abort();
        self.listen_task.abort();
        self.endpoint.clone().close().await;
        self.lock.lock().expect("mesh lock").take();
    }

    /// 进程退出前调用：让对端立刻知道连接已断。不通知的话对端要等超时，期间一直往旧端口发握手包，
    /// 本机重启后近 30 秒连不回来。关闭通知立即发出，对端应答通常在一个往返内；桌面宿主要在 1 秒内
    /// 退出，所以不久等。
    pub async fn shutdown_on_exit(&self) {
        let _ = tokio::time::timeout(Duration::from_millis(600), self.shutdown()).await;
    }
}

impl Drop for MeshInboundHandle {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(true);
        self.sync_task.abort();
        self.listen_task.abort();
    }
}

/// 共享入站 Mesh 守护入口。
pub struct MeshInboundDaemon;

impl MeshInboundDaemon {
    /// [`Self::start`] 的常用形式：每条入站连接交给节点会话中枢 `hub`。
    pub async fn start_hub(
        data_dir: impl AsRef<Path>,
        version: impl Into<String>,
        hub: std::sync::Arc<berth_node::server::Hub>,
    ) -> Result<Option<MeshInboundHandle>, MeshError> {
        Self::start(
            data_dir,
            version,
            move |accepted: AcceptedLink, controllers: PeerAllowlist| {
                let hub = hub.clone();
                async move {
                    let peer_id = accepted.peer_id();
                    let peer = berth_node::server::Peer::new(peer_id.to_string(), move || {
                        controllers.contains(&peer_id)
                    });
                    let berth_node::client::Link {
                        reader,
                        writer,
                        guard,
                        ..
                    } = accepted.into_link();
                    hub.serve_as(reader, writer, peer).await;
                    drop(guard);
                }
            },
        )
        .await
    }

    /// 若 `data_dir` 已存在有效 `mesh_membership.json`，启动入站守护并返回句柄；未入网返回 `Ok(None)`，
    /// 身份已被另一进程持有返回 [`MeshError::InboundBusy`]。
    ///
    /// 启动时会同步执行一次心跳与白名单拉取，确保刚入网或刚重启后即可被同网设备与手机网关访问。
    pub async fn start<F, Fut>(
        data_dir: impl AsRef<Path>,
        version: impl Into<String>,
        handler: F,
    ) -> Result<Option<MeshInboundHandle>, MeshError>
    where
        F: Fn(AcceptedLink, PeerAllowlist) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let data_dir = data_dir.as_ref();
        let Some(membership) = MeshMembership::load(data_dir)? else {
            return Ok(None);
        };
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(data_dir.join(LOCK))?;
        if lock.try_lock().is_err() {
            return Err(MeshError::InboundBusy);
        }
        let identity = NodeIdentity::load_or_create(MeshMembership::identity_path(data_dir))?;
        let node_id = identity.node_id();
        let relay_url = membership.parsed_relay_url().ok();

        let endpoint = MeshEndpoint::bind(
            MeshEndpointConfig::new(identity).with_relay_url(relay_url.clone()),
        )
        .await?;
        if relay_url.is_some() {
            let _ =
                tokio::time::timeout(Duration::from_secs(5), endpoint.endpoint().online()).await;
        }

        let access = Access::default();
        let allowlist = access.allowlist.clone();
        let hub_node_id = membership
            .hub_node_id
            .as_deref()
            .and_then(|s| s.parse::<NodeId>().ok());
        // 守望节点代手机网关接入，按管理端对待。
        if let Some(hub_id) = hub_node_id {
            allowlist.allow(hub_id);
            access.controllers.allow(hub_id);
        }

        let version = version.into();
        // 首次立即尝试同步一次心跳与白名单（网络暂不可达时不阻断启动）。
        sync_once(&membership, &version, &access, hub_node_id).await;

        let (stop_tx, mut stop_rx_sync) = watch::channel(false);
        let mut stop_rx_listen = stop_tx.subscribe();

        let sync_access = access.clone();
        let sync_membership = membership.clone();
        let sync_version = version;
        let sync_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(SYNC_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // 首次 tick 立即触发，跳过它以与启动时的首次同步错开一个周期。
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = stop_rx_sync.changed() => break,
                    _ = ticker.tick() => {
                        sync_once(&sync_membership, &sync_version, &sync_access, hub_node_id).await;
                    }
                }
            }
        });

        let listener = IrohNodeListener::new(endpoint.endpoint().clone(), allowlist.clone());
        let handler = Arc::new(handler);
        let listen_task = tokio::spawn(async move {
            loop {
                let conn = tokio::select! {
                    _ = stop_rx_listen.changed() => break,
                    res = listener.accept_connection() => match res {
                        Ok(Some(conn)) => conn,
                        Ok(None) => break,
                        Err(err) => {
                            tracing::debug!("Mesh 入站监听异常: {err}");
                            continue;
                        }
                    }
                };
                let handler = handler.clone();
                let access = access.clone();
                tokio::spawn(async move {
                    let peer_id = conn.remote_id();
                    access.track(peer_id, conn.clone());
                    if let Ok((send, recv)) = conn.accept_bi().await {
                        let link = crate::link_from_connection(conn, send, recv);
                        handler(AcceptedLink::from_parts(peer_id, link), access.controllers.clone())
                            .await;
                    }
                });
            }
        });

        Ok(Some(MeshInboundHandle {
            node_id,
            relay_url,
            endpoint,
            allowlist,
            stop_tx,
            sync_task,
            listen_task,
            lock: Mutex::new(Some(lock)),
        }))
    }
}

async fn sync_once(
    membership: &MeshMembership,
    version: &str,
    access: &Access,
    hub_node_id: Option<NodeId>,
) {
    let Ok(client) = HubClient::new(&membership.hub_url) else {
        return;
    };
    let _ = client
        .heartbeat(
            &membership.device_credential,
            &HeartbeatRequest {
                node_id: Some(membership.node_id.clone()),
                name: Some(membership.device_name.clone()),
                version: Some(version.to_owned()),
            },
        )
        .await;
    if let Ok(resp) = client.peers(&membership.device_credential).await {
        let parsed = || {
            resp.peers
                .iter()
                .filter_map(|p| {
                    Some((p.node_id.parse::<NodeId>().ok()?, p.controller == Some(true)))
                })
        };
        let mut allowed: Vec<NodeId> = parsed().map(|(id, _)| id).collect();
        let mut controllers: Vec<NodeId> =
            parsed().filter(|(_, controller)| *controller).map(|(id, _)| id).collect();
        if let Some(hub_id) = hub_node_id {
            allowed.push(hub_id);
            controllers.push(hub_id);
        }
        access.replace(allowed, controllers);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn second_daemon_on_same_data_dir_is_refused_until_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        MeshMembership {
            // 不可达的 Hub：同步静默失败，不影响启动。
            hub_url: "http://127.0.0.1:9".into(),
            relay_url: String::new(),
            device_credential: "cred".into(),
            node_id: String::new(),
            device_name: "box".into(),
            hub_node_id: None,
        }
        .save(dir.path())
        .unwrap();
        let start = || MeshInboundDaemon::start(dir.path(), "test", |_, _| async {});

        let first = start().await.unwrap().expect("joined");
        assert!(matches!(start().await, Err(MeshError::InboundBusy)));
        first.shutdown().await;
        let again = start().await.unwrap().expect("lock released after shutdown");
        again.shutdown().await;
    }
}
