//! 跨设备组网运维共享层：供 `berth terminal --device`、`berth mesh` 与 `berth mcp` 共用。
//!
//! 统一复用 `berth-mesh`（Hub 发现 + iroh/relay 加密通道）与 `berth-node`（`Stats` / `SelfUpdate` /
//! `ExecOpen` + 实时 `controller` 权限守门），不在 CLI 与 MCP 之间复制两套逻辑。

mod exec;
mod host;
mod reuse;
mod update;

use std::future::Future;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use berth_mesh::protocol::{PeerInfo, PeersResponse};
use berth_mesh::{
    iroh_connector_with_relay, HubClient, MeshEndpoint, MeshEndpointConfig, MeshMembership,
    NodeId, NodeIdentity, RelayUrl,
};
use berth_node::api::{ApiError, Push, RemoteExecSpec, Request};
use berth_node::client::Client;
use berth_node::stats::Stats;
use serde::Serialize;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::task::JoinSet;

use crate::{CliError, EXIT_OPERATION_TIMEOUT};

pub(crate) use exec::{
    run_remote_exec, run_remote_terminal_cli, run_remote_terminal_reusing, DEFAULT_EXEC_TIMEOUT_SECS,
};
pub(crate) use update::{run_remote_update, UpdateTarget};

/// 远端节点建连与单次控制面 RPC 超时时间。
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// `berth mesh status` 探测单台远端节点资源概览的超时时间（并发探测，离线/旧节点优雅降级）。
pub(crate) const STATS_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// 组网设备列表快照。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct MeshDevicesSnapshot {
    pub joined: bool,
    pub data_dir: PathBuf,
    pub local_node_id: Option<String>,
    pub local_device_name: Option<String>,
    pub local_role: String,
    pub hub_host: bool,
    pub hub_url: Option<String>,
    pub relay_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_error: Option<String>,
    pub devices: Vec<MeshDeviceEntry>,
}

/// 单台组网设备的规范化展示结构。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct MeshDeviceEntry {
    pub node_id: String,
    pub name: String,
    pub online: bool,
    pub os: String,
    pub arch: String,
    pub version: String,
    pub role: &'static str,
    pub controller: bool,
    pub last_seen: u64,
    pub is_self: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stats: Option<StatsSummary>,
}

/// 节点基础资源概览（取自 `berth_node::stats::Stats`）。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct StatsSummary {
    pub cpu_percent: f32,
    pub cpu_cores: usize,
    pub memory_used: u64,
    pub memory_total: u64,
    pub disk_used: u64,
    pub disk_total: u64,
    pub uptime_secs: u64,
}

impl StatsSummary {
    pub(crate) fn from_stats(stats: &Stats) -> Self {
        let (disk_used, disk_total) = stats.disks.iter().fold((0u64, 0u64), |(u, t), d| {
            (u.saturating_add(d.used), t.saturating_add(d.total))
        });
        Self {
            cpu_percent: stats.cpu.percent,
            cpu_cores: stats.cpu.cores,
            memory_used: stats.memory.used,
            memory_total: stats.memory.total,
            disk_used,
            disk_total,
            uptime_secs: stats.uptime,
        }
    }

    pub(crate) fn format_compact(&self) -> String {
        let gib = |b: u64| b as f64 / (1024.0 * 1024.0 * 1024.0);
        let disk_pct = if self.disk_total > 0 {
            (self.disk_used as f64 / self.disk_total as f64) * 100.0
        } else {
            0.0
        };
        format!(
            "cpu={:.1}%({}c) mem={:.1}/{:.1}GiB disk={:.0}%",
            self.cpu_percent,
            self.cpu_cores,
            gib(self.memory_used),
            gib(self.memory_total),
            disk_pct
        )
    }
}

/// 按设备名、完整 `node_id` 或唯一前缀匹配目标设备。
pub(crate) fn resolve_peer_target<'a>(
    peers: &'a [PeerInfo],
    query: &str,
) -> Result<&'a PeerInfo, CliError> {
    let query = query.trim();
    if query.is_empty() {
        return Err(CliError::user("device name or node_id must not be empty"));
    }
    let lower = query.to_ascii_lowercase();
    let pick = |list: Vec<&'a PeerInfo>, kind: &str| -> Result<Option<&'a PeerInfo>, CliError> {
        match list.as_slice() {
            [one] => Ok(Some(one)),
            [] => Ok(None),
            _ => Err(CliError::user(format!(
                "{kind} `{query}` is ambiguous; specify the full node_id"
            ))),
        }
    };
    if let Some(p) = pick(
        peers.iter().filter(|p| p.node_id == query || p.name == query).collect(),
        "device",
    )? {
        return Ok(p);
    }
    if let Some(p) = pick(
        peers.iter().filter(|p| p.name.to_ascii_lowercase() == lower).collect(),
        "device",
    )? {
        return Ok(p);
    }
    pick(peers.iter().filter(|p| p.node_id.starts_with(query)).collect(), "device prefix")?
        .ok_or_else(|| {
            CliError::not_found(format!(
                "mesh device `{query}` not found; run `berth mesh status` to list peers"
            ))
        })
}

/// 校验本机是否具备 `controller` 权限（前置快速拦截，远端服务端仍会做二次实时校验）。
pub(crate) fn ensure_local_is_controller(
    local_node_id: &str,
    peers: &[PeerInfo],
) -> Result<(), CliError> {
    if peers
        .iter()
        .find(|p| p.node_id == local_node_id)
        .and_then(|p| p.controller)
        .unwrap_or(false)
    {
        Ok(())
    } else {
        Err(CliError::rejected(
            "permission denied: this device is not a mesh controller (grant on Hub via `berth hub controller <device>`)",
        ))
    }
}

/// 检测本机是否同时运行或托管了 Hub 服务（用于 `berth mesh status` 角色标注）。
pub(crate) fn is_local_hub_host(hub_url: &str, data_dir: &Path) -> bool {
    let hub_dir = data_dir.join(berth_mesh::sync_store::HUB_DATA_SUBDIR);
    if hub_dir.join(berth_mesh::hub::HUB_IDENTITY_FILE).is_file()
        || hub_dir.join("hub.lock").is_file()
    {
        return true;
    }
    let lower = hub_url.to_ascii_lowercase();
    lower.contains("://127.0.0.1") || lower.contains("://localhost") || lower.contains("://[::1]")
}

/// 将 `berth-node` 返回的 `ApiError` 映射为对应退出码的 `CliError`。
pub(super) fn map_node_error(err: ApiError) -> CliError {
    if err.kind == "forbidden" || err.message.contains("device.notController") {
        return CliError::rejected(
            "permission denied by target device: this device is not a mesh controller",
        );
    }
    if err.kind == "timeout" {
        return CliError {
            exit_code: EXIT_OPERATION_TIMEOUT,
            message: err.message,
            json_message: None,
        };
    }
    CliError::user(format!("remote node error ({}): {}", err.kind, err.message))
}

/// 0.42.x 及更早的节点只肯在已登记的项目目录里执行，不认空目录：说清楚要升级，而不是转述路径错误。
/// 0.41.x 还没有远程升级，`berth mesh update` 也走不通，所以给在那台上都能用的办法。
fn exec_open_error(err: ApiError) -> CliError {
    if err.kind == "invalid" && err.message == "path must be absolute" {
        return CliError::user(
            "the device runs an older Berth that cannot be operated remotely; run `berth self-update` in a terminal on that device",
        );
    }
    map_node_error(err)
}

/// 加载 mesh 成员信息、向 Hub 拉取最新设备列表，并校验本机为 `controller`。
pub(super) async fn load_controller_context(
    data_dir: Option<PathBuf>,
) -> Result<(PathBuf, MeshMembership, PeersResponse), CliError> {
    let data_dir = crate::mesh::resolve_mesh_data_dir(data_dir)?;
    let membership = MeshMembership::load(&data_dir)
        .map_err(|e| CliError::user(format!("load mesh membership: {e}")))?
        .ok_or_else(|| {
            CliError::user(
                "this device has not joined a Berth mesh (run `berth mesh join <hub_url> --token <token>`)",
            )
        })?;
    let peers = HubClient::new(&membership.hub_url)
        .map_err(|e| CliError::user(format!("connect hub: {e}")))?
        .peers(&membership.device_credential)
        .await
        .map_err(|e| CliError::user(format!("query mesh peers from hub: {e}")))?;
    ensure_local_is_controller(&membership.node_id, &peers.peers)?;
    Ok((data_dir, membership, peers))
}

/// 到一台设备的会话。命令行每次新建；常驻的 MCP 用完留一会儿（[`reuse`]）。
pub(super) struct MeshPeerSession {
    /// 宿主没在运行时自己开的端点；借宿主连接时没有。
    endpoint: Option<MeshEndpoint>,
    pub(super) client: Arc<Client>,
    /// 上一条执行流的编号：每次执行换一个，上一次迟到的输出不会混进来。
    last_stream: u64,
    pub(super) pushes: UnboundedReceiver<(Push, Vec<u8>)>,
}

impl MeshPeerSession {
    pub(super) async fn connect(
        data_dir: &Path,
        relay_url: &str,
        target: &PeerInfo,
    ) -> Result<Self, CliError> {
        if !target.online {
            return Err(CliError::user(format!(
                "device `{}` ({}) is offline",
                target.name, target.node_id
            )));
        }
        let target_id = NodeId::from_str(&target.node_id).map_err(|e| {
            CliError::user(format!("invalid target node_id `{}`: {e}", target.node_id))
        })?;
        let identity = NodeIdentity::load(MeshMembership::identity_path(data_dir))
            .map_err(|e| CliError::user(format!("load mesh identity: {e}")))?;

        let relay_raw = target.relay_url.trim();
        let parsed_relay = RelayUrl::from_str(if relay_raw.is_empty() {
            relay_url.trim()
        } else {
            relay_raw
        })
        .ok();

        let dial = berth_control_proto::MeshDialParams {
            self_node_id: identity.node_id().to_string(),
            node_id: target_id.to_string(),
        };
        let (endpoint, connector) = match host::connector(dial).await {
            Some(connector) => (None, connector),
            None => {
                let endpoint = MeshEndpoint::bind(
                    MeshEndpointConfig::new(identity).with_relay_url(parsed_relay.clone()),
                )
                .await
                .map_err(|e| CliError::user(format!("bind mesh endpoint: {e}")))?;
                let connector =
                    iroh_connector_with_relay(endpoint.endpoint().clone(), target_id, parsed_relay);
                (Some(endpoint), connector)
            }
        };
        let (client, pushes) = Client::start(connector);
        let client = Arc::new(client);

        let mut status_rx = client.status();
        let ready = tokio::time::timeout(CONNECT_TIMEOUT, async {
            while !status_rx.borrow().is_online() {
                status_rx
                    .changed()
                    .await
                    .map_err(|_| "mesh client closed before connecting".to_owned())?;
            }
            Ok::<(), String>(())
        })
        .await;

        let error = match ready {
            Ok(Ok(())) => return Ok(Self { endpoint, client, last_stream: 0, pushes }),
            Ok(Err(message)) => message,
            Err(_) => {
                format!("timed out connecting to device `{}` ({})", target.name, target.node_id)
            }
        };
        if let Some(endpoint) = endpoint {
            endpoint.close().await;
        }
        Err(CliError::user(error))
    }

    /// 打开一次执行，返回它的流编号。
    pub(super) async fn open_exec(
        &mut self,
        argv: Vec<String>,
        pty_size: Option<(u16, u16)>,
    ) -> Result<u64, CliError> {
        self.last_stream += 1;
        let stream = self.last_stream;
        let spec = RemoteExecSpec {
            cwd: String::new(),
            argv,
            env: Vec::new(),
            pty_size,
            watch_root: String::new(),
        };
        self.client
            .request(&Request::ExecOpen { stream, spec }, &[], CONNECT_TIMEOUT)
            .await
            .map_err(exec_open_error)?;
        Ok(stream)
    }

    pub(super) async fn stats(&self, timeout: Duration) -> Result<Stats, CliError> {
        let (val, _) = self
            .client
            .request(&Request::Stats, &[], timeout)
            .await
            .map_err(map_node_error)?;
        serde_json::from_value(val).map_err(|e| CliError::user(format!("decode remote stats: {e}")))
    }

    /// 能不能留着下次用：自己开的端点不留，占着身份会和随后启动的宿主互相挤下线。
    fn reusable(&self) -> bool {
        self.endpoint.is_none() && self.client.status().borrow().is_online()
    }

    pub(super) async fn close(self) {
        if let Some(endpoint) = self.endpoint {
            endpoint.close().await;
        }
    }
}

/// 并发探测多个远端节点并按原索引回填结果，单节点带固定超时保护。
async fn probe_concurrently<T, F, Fut>(
    targets: Vec<(usize, T)>,
    timeout: Duration,
    probe: F,
) -> Vec<(usize, Option<StatsSummary>)>
where
    T: Send + 'static,
    F: Fn(T) -> Fut + Copy + Send + 'static,
    Fut: Future<Output = Option<StatsSummary>> + Send + 'static,
{
    let mut set = JoinSet::new();
    for (idx, item) in targets {
        set.spawn(async move {
            let res = tokio::time::timeout(timeout, probe(item))
                .await
                .ok()
                .flatten();
            (idx, res)
        });
    }
    let mut out = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok(pair) = joined {
            out.push(pair);
        }
    }
    out
}

/// 获取组网设备列表与角色摘要。
/// 当 `probe_stats = true` 时，对多台在线远端节点并发探测 `stats`（单节点 3s 超时）。
pub(crate) async fn fetch_mesh_devices(
    data_dir: Option<PathBuf>,
    probe_stats: bool,
) -> Result<MeshDevicesSnapshot, CliError> {
    let data_dir = crate::mesh::resolve_mesh_data_dir(data_dir)?;
    let Some(membership) = MeshMembership::load(&data_dir)
        .map_err(|e| CliError::user(format!("load mesh membership: {e}")))?
    else {
        let local_node_id = NodeIdentity::load(MeshMembership::identity_path(&data_dir))
            .ok()
            .map(|id| id.node_id().to_string());
        return Ok(MeshDevicesSnapshot {
            joined: false,
            hub_host: is_local_hub_host("", &data_dir),
            data_dir,
            local_node_id,
            local_device_name: None,
            local_role: "standalone".to_owned(),
            hub_url: None,
            relay_url: None,
            hub_error: None,
            devices: Vec::new(),
        });
    };

    let hub_host = is_local_hub_host(&membership.hub_url, &data_dir);
    let resp = match async {
        HubClient::new(&membership.hub_url)?
            .peers(&membership.device_credential)
            .await
    }
    .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return Ok(MeshDevicesSnapshot {
                joined: true,
                data_dir,
                local_node_id: Some(membership.node_id),
                local_device_name: Some(membership.device_name),
                local_role: "unknown".to_owned(),
                hub_host,
                hub_url: Some(membership.hub_url),
                relay_url: Some(membership.relay_url),
                hub_error: Some(err.to_string()),
                devices: Vec::new(),
            });
        }
    };

    let local_controller = resp
        .peers
        .iter()
        .find(|p| p.node_id == membership.node_id)
        .and_then(|p| p.controller)
        .unwrap_or(false);

    let mut devices = Vec::with_capacity(resp.peers.len());
    let mut remote_targets = Vec::new();
    for (idx, peer) in resp.peers.iter().enumerate() {
        let is_self = peer.node_id == membership.node_id;
        let controller = peer.controller.unwrap_or(false);
        let stats = if probe_stats && peer.online && is_self {
            berth_node::stats::collect()
                .ok()
                .map(|s| StatsSummary::from_stats(&s))
        } else {
            if probe_stats && peer.online {
                remote_targets.push((idx, (data_dir.clone(), resp.relay_url.clone(), peer.clone())));
            }
            None
        };
        devices.push(MeshDeviceEntry {
            node_id: peer.node_id.clone(),
            name: peer.name.clone(),
            online: peer.online,
            os: peer.os.clone(),
            arch: peer.arch.clone(),
            version: peer.version.clone(),
            role: if controller { "controller" } else { "member" },
            controller,
            last_seen: peer.last_seen,
            is_self,
            stats,
        });
    }

    for (idx, stats) in probe_concurrently(
        remote_targets,
        STATS_PROBE_TIMEOUT,
        |(dir, relay, peer)| async move {
            let session = MeshPeerSession::connect(&dir, &relay, &peer).await.ok()?;
            let stats = session.stats(STATS_PROBE_TIMEOUT).await.ok();
            session.close().await;
            stats.map(|s| StatsSummary::from_stats(&s))
        },
    )
    .await
    {
        devices[idx].stats = stats;
    }

    Ok(MeshDevicesSnapshot {
        joined: true,
        data_dir,
        local_node_id: Some(membership.node_id),
        local_device_name: Some(membership.device_name),
        local_role: if local_controller { "controller" } else { "member" }.to_owned(),
        hub_host,
        hub_url: Some(membership.hub_url),
        relay_url: Some(resp.relay_url),
        hub_error: None,
        devices,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_peer(node_id: &str, name: &str, online: bool, controller: Option<bool>) -> PeerInfo {
        PeerInfo {
            node_id: node_id.to_owned(),
            name: name.to_owned(),
            os: "linux".to_owned(),
            arch: "x86_64".to_owned(),
            version: "0.43.3".to_owned(),
            online,
            last_seen: 1_700_000_000,
            relay_url: "https://relay.example.com".to_owned(),
            controller,
        }
    }

    #[test]
    fn resolve_peer_target_matches_name_exact_ci_and_unique_prefix() {
        let peers = vec![
            sample_peer("aaa111222", "macmini", true, Some(true)),
            sample_peer("aaa999888", "gpu-box", true, Some(false)),
            sample_peer("bbb123456", "nas", false, Some(false)),
        ];
        assert_eq!(resolve_peer_target(&peers, "macmini").unwrap().node_id, "aaa111222");
        assert_eq!(resolve_peer_target(&peers, "MacMini").unwrap().node_id, "aaa111222");
        assert_eq!(resolve_peer_target(&peers, "bbb123").unwrap().node_id, "bbb123456");
        assert_eq!(resolve_peer_target(&peers, "aaa").unwrap_err().exit_code, crate::EXIT_USER_ERROR);
        assert_eq!(
            resolve_peer_target(&peers, "unknown-box").unwrap_err().exit_code,
            crate::EXIT_TARGET_NOT_FOUND
        );
    }

    #[test]
    fn ensure_local_is_controller_rejects_non_controllers() {
        let peers = vec![
            sample_peer("node-ctrl", "studio", true, Some(true)),
            sample_peer("node-member", "worker", true, Some(false)),
            sample_peer("node-legacy", "old", true, None),
        ];
        assert!(ensure_local_is_controller("node-ctrl", &peers).is_ok());
        assert_eq!(
            ensure_local_is_controller("node-member", &peers).unwrap_err().exit_code,
            crate::EXIT_REJECTED
        );
        assert_eq!(
            ensure_local_is_controller("node-legacy", &peers).unwrap_err().exit_code,
            crate::EXIT_REJECTED
        );
    }

    #[tokio::test]
    async fn probe_concurrently_runs_in_parallel_and_enforces_per_node_timeout() {
        let started = std::time::Instant::now();
        // 3 个模拟节点：0/1 正常 40ms 返回，2 挂起超过 120ms 超时被裁剪为 None
        let results = probe_concurrently(
            vec![(0, 40u64), (1, 40u64), (2, 500u64)],
            Duration::from_millis(120),
            |delay_ms| async move {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                Some(StatsSummary {
                    cpu_percent: delay_ms as f32,
                    cpu_cores: 4,
                    memory_used: 0,
                    memory_total: 0,
                    disk_used: 0,
                    disk_total: 0,
                    uptime_secs: 0,
                })
            },
        )
        .await;
        // 并发总耗时应接近单节点超时（120ms），远小于串行总和（40+40+120=200ms 以上）
        assert!(started.elapsed() < Duration::from_millis(350));
        let mut by_idx = [None, None, None];
        for (idx, val) in results {
            by_idx[idx] = val;
        }
        assert!(by_idx[0].is_some());
        assert!(by_idx[1].is_some());
        assert!(by_idx[2].is_none());
    }
}
