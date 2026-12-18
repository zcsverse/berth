//! 远程单机 / 批量 `berth self-update` 触发。

use std::path::PathBuf;
use std::time::Duration;

use berth_mesh::protocol::PeerInfo;
use berth_node::api::Request;
use serde::Serialize;

use super::{
    load_controller_context, map_node_error, resolve_peer_target, MeshPeerSession,
};
use crate::CliError;

/// `berth mesh update` 等待远端执行 `berth self-update` 的超时时间。
const UPDATE_RPC_TIMEOUT: Duration = Duration::from_secs(130);

/// 远端升级目标。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UpdateTarget {
    Single(String),
    All,
}

/// 单台设备的远程升级结果。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct RemoteUpdateResult {
    pub device_name: String,
    pub device_node_id: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RemoteUpdateResult {
    fn from_peer(
        peer: &PeerInfo,
        status: &'static str,
        output: Option<String>,
        error: Option<String>,
    ) -> Self {
        Self {
            device_name: peer.name.clone(),
            device_node_id: peer.node_id.clone(),
            status,
            output,
            error,
        }
    }
}

/// 由 `controller` 远程触发单台或全部在线节点执行 `berth self-update`。
pub(crate) async fn run_remote_update(
    target: UpdateTarget,
    version: Option<String>,
    data_dir: Option<PathBuf>,
) -> Result<Vec<RemoteUpdateResult>, CliError> {
    let (data_dir, membership, resp) = load_controller_context(data_dir).await?;

    let targets: Vec<PeerInfo> = match target {
        UpdateTarget::Single(query) => vec![resolve_peer_target(&resp.peers, &query)?.clone()],
        UpdateTarget::All => resp
            .peers
            .iter()
            .filter(|p| p.node_id != membership.node_id)
            .cloned()
            .collect(),
    };

    let mut results = Vec::with_capacity(targets.len());
    for peer in &targets {
        if !peer.online {
            results.push(RemoteUpdateResult::from_peer(
                peer,
                "skipped_offline",
                None,
                Some("device is offline".to_owned()),
            ));
            continue;
        }
        let session = match MeshPeerSession::connect(&data_dir, &resp.relay_url, peer).await {
            Ok(s) => s,
            Err(err) => {
                results.push(RemoteUpdateResult::from_peer(
                    peer,
                    "failed",
                    None,
                    Some(err.message),
                ));
                continue;
            }
        };
        let reply = session
            .client
            .request(
                &Request::SelfUpdate {
                    version: version.clone(),
                },
                &[],
                UPDATE_RPC_TIMEOUT,
            )
            .await
            .map_err(map_node_error);
        session.close().await;

        let entry = match reply {
            Ok((val, _)) => RemoteUpdateResult::from_peer(
                peer,
                "updated",
                val.get("output").and_then(|v| v.as_str()).map(str::to_owned),
                None,
            ),
            Err(err) => {
                let status = if err.message.contains("device.desktopInstall") {
                    "desktop_managed"
                } else {
                    "failed"
                };
                RemoteUpdateResult::from_peer(peer, status, None, Some(err.message))
            }
        };
        results.push(entry);
    }
    Ok(results)
}
