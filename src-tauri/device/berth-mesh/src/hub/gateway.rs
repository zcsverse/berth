//! 手机免 VPN 网关的 `iroh` → `berth-node` 隧道连接池。
//!
//! 为每个目标内网设备复用一条 `berth_node::client::Client` 加密连接，
//! 将每次 HTTP / SSE / WebSocket 代理请求映射为一条独立的 `Request::Connect` / `Send` / `Shut` 隧道流，
//! 并对外暴露标准 `tokio::io::DuplexStream` 供 HTTP/1.1 与 WebSocket 透明透传。

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use berth_node::api::{Lane, Push, Request};
use berth_node::client::Client;
use iroh::RelayUrl;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

use crate::{iroh_connector_with_relay, MeshEndpoint, MeshError, NodeId};

const TUNNEL_TIMEOUT: Duration = Duration::from_secs(15);
const TUNNEL_CHUNK: usize = 16 * 1024;

enum TunnelIncoming {
    Data { offset: u64, bytes: Vec<u8> },
    Closed { offset: u64 },
}

struct PeerTunnelClient {
    client: Arc<Client>,
    next_stream: AtomicU64,
    streams: Arc<Mutex<HashMap<u64, UnboundedSender<TunnelIncoming>>>>,
}

impl PeerTunnelClient {
    fn connect(hub_endpoint: &MeshEndpoint, target: NodeId, relay_url: RelayUrl) -> Arc<Self> {
        let connector =
            iroh_connector_with_relay(hub_endpoint.endpoint().clone(), target, Some(relay_url));
        let (client, mut pushes) = Client::start(connector);
        let streams: Arc<Mutex<HashMap<u64, UnboundedSender<TunnelIncoming>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let dispatch_streams = streams.clone();
        tokio::spawn(async move {
            while let Some((push, bytes)) = pushes.recv().await {
                match push {
                    Push::Data { stream, offset } => {
                        let tx = dispatch_streams
                            .lock()
                            .expect("tunnel streams lock")
                            .get(&stream)
                            .cloned();
                        if let Some(tx) = tx {
                            let _ = tx.send(TunnelIncoming::Data { offset, bytes });
                        }
                    }
                    Push::Closed { stream, offset } => {
                        let tx = dispatch_streams
                            .lock()
                            .expect("tunnel streams lock")
                            .remove(&stream);
                        if let Some(tx) = tx {
                            let _ = tx.send(TunnelIncoming::Closed { offset });
                        }
                    }
                }
            }
        });

        Arc::new(Self {
            client: Arc::new(client),
            next_stream: AtomicU64::new(1),
            streams,
        })
    }

    async fn open_stream(&self, lane: Lane) -> Result<DuplexStream, MeshError> {
        let stream_id = self.next_stream.fetch_add(1, Ordering::Relaxed);
        let (in_tx, mut in_rx) = unbounded_channel::<TunnelIncoming>();
        self.streams
            .lock()
            .expect("tunnel streams lock")
            .insert(stream_id, in_tx);

        if let Err(err) = self
            .client
            .request(
                &Request::Connect {
                    stream: stream_id,
                    lane,
                },
                &[],
                TUNNEL_TIMEOUT,
            )
            .await
        {
            self.streams
                .lock()
                .expect("tunnel streams lock")
                .remove(&stream_id);
            return Err(MeshError::Hub(format!("打开设备隧道失败: {err}")));
        }

        let (gateway_side, bridge_side) = tokio::io::duplex(64 * 1024);
        let (mut bridge_read, mut bridge_write) = tokio::io::split(bridge_side);

        // 下行桥接：将远端 Push::Data 按 offset 严格排序后写入本地 duplex 写端。
        tokio::spawn(async move {
            let mut next_offset = 0u64;
            let mut pending: BTreeMap<u64, Vec<u8>> = BTreeMap::new();
            let mut close_at: Option<u64> = None;

            while let Some(item) = in_rx.recv().await {
                match item {
                    TunnelIncoming::Data { offset, bytes } => {
                        pending.insert(offset, bytes);
                    }
                    TunnelIncoming::Closed { offset } => {
                        close_at = Some(offset);
                    }
                }
                while let Some(chunk) = pending.remove(&next_offset) {
                    next_offset += chunk.len() as u64;
                    if bridge_write.write_all(&chunk).await.is_err() {
                        return;
                    }
                }
                if close_at.is_some_and(|end| next_offset >= end) {
                    break;
                }
            }
            let _ = bridge_write.shutdown().await;
        });

        // 上行桥接：从本地 duplex 读端读取字节并通过 Request::Send 发往目标设备，结束时发 Request::Shut。
        let client = self.client.clone();
        let streams = self.streams.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; TUNNEL_CHUNK];
            let mut offset = 0u64;
            loop {
                match bridge_read.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let res = client
                            .request(
                                &Request::Send {
                                    stream: stream_id,
                                    lane,
                                    offset,
                                },
                                &buf[..n],
                                TUNNEL_TIMEOUT,
                            )
                            .await;
                        if res.is_err() {
                            break;
                        }
                        offset += n as u64;
                    }
                }
            }
            let _ = client
                .request(&Request::Shut { stream: stream_id }, &[], TUNNEL_TIMEOUT)
                .await;
            streams
                .lock()
                .expect("tunnel streams lock")
                .remove(&stream_id);
        });

        Ok(gateway_side)
    }
}

/// Hub 网关设备连接池。
///
/// 缓存派生关系：`clients` 按目标 `NodeId` 懒加载派生，由 Hub 自身 [`MeshEndpoint`] 经自建中继拨号；
/// 当目标设备被吊销（[`Self::evict`]）或 [`HubServer`] 关闭时显式失效。
pub(crate) struct GatewayPool {
    hub_endpoint: MeshEndpoint,
    relay_url: RelayUrl,
    clients: Mutex<HashMap<NodeId, Arc<PeerTunnelClient>>>,
}

impl GatewayPool {
    pub(crate) fn new(hub_endpoint: MeshEndpoint, relay_url: RelayUrl) -> Self {
        Self {
            hub_endpoint,
            relay_url,
            clients: Mutex::new(HashMap::new()),
        }
    }

    /// 打开一条通往目标设备 `remote.sock` 的双向字节流。
    pub(crate) async fn open_tunnel(
        &self,
        target: NodeId,
        lane: Lane,
    ) -> Result<DuplexStream, MeshError> {
        let peer = {
            let mut map = self.clients.lock().expect("gateway pool lock");
            map.entry(target)
                .or_insert_with(|| {
                    PeerTunnelClient::connect(&self.hub_endpoint, target, self.relay_url.clone())
                })
                .clone()
        };
        peer.open_stream(lane).await
    }

    /// 移除已吊销设备的复用连接。
    pub(crate) fn evict(&self, target: &NodeId) {
        self.clients.lock().expect("gateway pool lock").remove(target);
    }

    /// 优雅关闭 Hub 自身 `MeshEndpoint` 并释放全部缓存连接。
    pub(crate) async fn shutdown(self) {
        self.clients.lock().expect("gateway pool lock").clear();
        self.hub_endpoint.close().await;
    }
}
