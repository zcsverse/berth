//! `berth mesh`：客户端一键入网、退网与状态查看。
//! - `berth mesh join <hub_url> --token <token> [--name <name>]`：凭入网令牌注册到守望节点并持久化 `mesh_membership.json`
//! - `berth mesh leave`：退出组网（删除 `mesh_membership.json`，保留 `mesh_identity.key`）
//! - `berth mesh status`：查看本机 `NodeId`、Hub 地址、中继地址及同网设备在线情况

use std::path::PathBuf;

use berth_mesh::{join_hub, HubClient, MeshMembership, NodeIdentity};
use berth_project_core::instance::{default_data_dir, BuildInstance};
use clap::Subcommand;

use crate::CliError;

#[derive(Subcommand, Debug)]
pub(crate) enum MeshCommand {
    /// 凭守望节点入网令牌一键加入 Berth 组网。
    Join {
        /// 守望节点 Hub 地址（例如 `https://hub.example.com:7443`）。
        hub_url: String,
        /// 由 `berth hub token create` 签发的入网令牌。
        #[arg(long)]
        token: String,
        /// 本机在组网中的显示名（省略时默认取主机名）。
        #[arg(long)]
        name: Option<String>,
        /// Berth 数据目录（省略时使用默认实例数据目录）。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
    /// 退出当前组网（清除本机入网凭据，保留节点私钥）；知识与待办先写回本机库。
    Leave {
        /// Berth 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 仍有正文未同步到本机时也退出（这些条目本机不保留）。
        #[arg(long)]
        force: bool,
    },
    /// 查看本机入网状态与同网设备列表。
    Status {
        /// Berth 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
}

pub(crate) fn run(command: MeshCommand) -> Result<(), CliError> {
    match command {
        MeshCommand::Join {
            hub_url,
            token,
            name,
            data_dir,
            json,
        } => {
            let data_dir = resolve_mesh_data_dir(data_dir)?;
            let device_name = name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(default_device_name);

            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            let (_, membership) = runtime
                .block_on(join_hub(
                    &data_dir,
                    &hub_url,
                    &token,
                    &device_name,
                    env!("CARGO_PKG_VERSION"),
                ))
                .map_err(|e| CliError::user(format!("mesh join failed: {e}")))?;

            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "joined": true,
                        "node_id": membership.node_id,
                        "device_name": membership.device_name,
                        "hub_url": membership.hub_url,
                        "relay_url": membership.relay_url,
                    }))
                    .expect("serialize join output")
                );
            } else {
                println!("joined:    {}", membership.hub_url);
                println!("node_id:   {}", membership.node_id);
                println!("name:      {}", membership.device_name);
                println!("relay_url: {}", membership.relay_url);
            }
            Ok(())
        }
        MeshCommand::Leave { data_dir, force } => {
            let data_dir = resolve_mesh_data_dir(data_dir)?;
            let engine = berth_mesh::HubSyncEngine::open(&data_dir, Default::default())
                .map_err(|e| CliError::user(format!("mesh leave failed: {e}")))?;
            let written = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?
                .block_on(engine.write_back_before_leave(force))
                .map_err(|e| match e {
                    berth_mesh::HubSyncClientError::MissingBodies(n) => CliError::user(format!(
                        "{n} notes or to-dos have not synced to this device; rerun with --force to leave without them"
                    )),
                    other => CliError::user(format!("mesh leave failed: {other}")),
                })?;
            if written > 0 {
                println!("kept {written} notes and to-dos on this device");
            }
            let removed = MeshMembership::remove(&data_dir)
                .map_err(|e| CliError::user(format!("mesh leave failed: {e}")))?;
            if removed {
                println!("left mesh");
            } else {
                println!("not joined");
            }
            Ok(())
        }
        MeshCommand::Status { data_dir, json } => {
            let data_dir = resolve_mesh_data_dir(data_dir)?;
            let membership = MeshMembership::load(&data_dir)
                .map_err(|e| CliError::user(format!("load mesh membership: {e}")))?;
            let Some(membership) = membership else {
                let local_node_id = NodeIdentity::load(MeshMembership::identity_path(&data_dir))
                    .ok()
                    .map(|id| id.node_id().to_string());
                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&serde_json::json!({
                            "joined": false,
                            "node_id": local_node_id,
                            "peers": [],
                        }))
                        .expect("serialize status")
                    );
                } else {
                    println!("joined: false");
                    if let Some(id) = local_node_id {
                        println!("node_id: {id}");
                    }
                }
                return Ok(());
            };

            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            let peers_result = runtime.block_on(async {
                let client = HubClient::new(&membership.hub_url)?;
                client.peers(&membership.device_credential).await
            });

            match peers_result {
                Ok(resp) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&serde_json::json!({
                                "joined": true,
                                "node_id": membership.node_id,
                                "device_name": membership.device_name,
                                "hub_url": membership.hub_url,
                                "relay_url": resp.relay_url,
                                "peers": resp.peers,
                            }))
                            .expect("serialize status")
                        );
                    } else {
                        println!("joined:    true");
                        println!("node_id:   {}", membership.node_id);
                        println!("name:      {}", membership.device_name);
                        println!("hub_url:   {}", membership.hub_url);
                        println!("relay_url: {}", resp.relay_url);
                        println!("peers:     {}", resp.peers.len());
                        for p in &resp.peers {
                            let state = if p.online { "online" } else { "offline" };
                            println!("  {}\t{}\t{}", p.node_id, p.name, state);
                        }
                    }
                }
                Err(err) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&serde_json::json!({
                                "joined": true,
                                "node_id": membership.node_id,
                                "device_name": membership.device_name,
                                "hub_url": membership.hub_url,
                                "relay_url": membership.relay_url,
                                "hub_error": err.to_string(),
                                "peers": [],
                            }))
                            .expect("serialize status")
                        );
                    } else {
                        println!("joined:    true");
                        println!("node_id:   {}", membership.node_id);
                        println!("hub_url:   {}", membership.hub_url);
                        println!("relay_url: {}", membership.relay_url);
                        println!("hub_error: {err}");
                    }
                }
            }
            Ok(())
        }
    }
}

fn default_device_name() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "berth-node".to_owned())
}

fn resolve_mesh_data_dir(explicit: Option<PathBuf>) -> Result<PathBuf, CliError> {
    if let Some(dir) = explicit {
        return Ok(dir);
    }
    #[cfg(feature = "serve")]
    {
        use berth_core::platform::paths;
        if let Err(error) = paths::reject_known_legacy_operator_envs() {
            return Err(CliError::user(error));
        }
        let instance = match paths::env_var("INSTANCE").as_deref() {
            Some("dev") => BuildInstance::Dev,
            _ => BuildInstance::Release,
        };
        Ok(paths::resolve_effective_data_dir(&default_data_dir(
            instance,
        )))
    }
    #[cfg(not(feature = "serve"))]
    {
        let instance = match std::env::var("BERTH_INSTANCE").as_deref() {
            Ok("dev") => BuildInstance::Dev,
            _ => BuildInstance::Release,
        };
        Ok(default_data_dir(instance))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Cli, Command};
    use berth_mesh::hub::{HubConfig, HubServer};
    use clap::Parser;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};

    #[test]
    fn cli_parses_all_mesh_subcommands() {
        let join = Cli::try_parse_from([
            "berth",
            "mesh",
            "join",
            "https://hub.example.com:7443",
            "--token",
            "bht_abc",
            "--name",
            "studio",
        ])
        .expect("parse mesh join");
        assert!(matches!(
            join.command,
            Command::Mesh {
                command: MeshCommand::Join { .. }
            }
        ));

        let status = Cli::try_parse_from(["berth", "mesh", "status", "--json"])
            .expect("parse mesh status");
        assert!(matches!(
            status.command,
            Command::Mesh {
                command: MeshCommand::Status { json: true, .. }
            }
        ));

        let leave = Cli::try_parse_from(["berth", "mesh", "leave"]).expect("parse mesh leave");
        assert!(matches!(
            leave.command,
            Command::Mesh {
                command: MeshCommand::Leave { .. }
            }
        ));
    }

    #[test]
    fn mesh_cli_join_status_leave_roundtrip() {
        let hub_dir = tempfile::tempdir().expect("hub tempdir");
        let client_dir = tempfile::tempdir().expect("client tempdir");

        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let (hub, hub_url, token) = rt.block_on(async {
            let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
            let hub = HubServer::start(HubConfig::new(addr, addr, hub_dir.path().to_path_buf()))
                .await
                .expect("start hub");
            let token = hub
                .store()
                .create_token(Some("cli-test".into()), Some(600))
                .expect("create token")
                .token;
            let url = format!("http://{}", hub.api_addr());
            (hub, url, token)
        });

        run(MeshCommand::Join {
            hub_url,
            token,
            name: Some("cli-node".into()),
            data_dir: Some(client_dir.path().to_path_buf()),
            json: true,
        })
        .expect("mesh join");

        let loaded = MeshMembership::load(client_dir.path())
            .expect("load membership")
            .expect("should exist");
        assert_eq!(loaded.device_name, "cli-node");

        run(MeshCommand::Status {
            data_dir: Some(client_dir.path().to_path_buf()),
            json: true,
        })
        .expect("mesh status");

        run(MeshCommand::Leave {
            data_dir: Some(client_dir.path().to_path_buf()),
            force: false,
        })
        .expect("mesh leave");

        assert!(MeshMembership::load(client_dir.path())
            .expect("load none")
            .is_none());

        rt.block_on(async move {
            let _ = hub.shutdown().await;
        });
    }
}
