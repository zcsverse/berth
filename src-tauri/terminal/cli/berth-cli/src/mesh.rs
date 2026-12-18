//! `berth mesh`：客户端一键入网、退网、状态查看与跨设备运维。
//! - `berth mesh join <hub_url> --token <token> [--name <name>]`：凭入网令牌注册到守望节点并持久化 `mesh_membership.json`
//! - `berth mesh leave`：退出组网（删除 `mesh_membership.json`，保留 `mesh_identity.key`）
//! - `berth mesh status`：查看本机 `NodeId`、角色（`controller`/`member`、是否 Hub 宿主机）、同网设备在线情况及基础资源概览
//! - `berth mesh exec --device <设备> [--timeout <秒>] -- <命令...>`：由 `controller` 在远端节点执行非交互诊断命令
//! - `berth mesh update [<设备> | --all]`：由 `controller` 远程触发节点平滑升级（`berth self-update`）

use std::path::PathBuf;

use berth_mesh::{join_hub, MeshMembership};
use berth_project_core::instance::{default_data_dir, BuildInstance};
use clap::Subcommand;

use crate::mesh_ops::{
    self, UpdateTarget, DEFAULT_EXEC_TIMEOUT_SECS,
};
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
    /// 查看本机入网状态、角色与同网设备列表（附基础资源概览）。
    Status {
        /// Berth 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
    /// 由管理端（controller）在目标在线节点执行非交互运维命令（带超时、输出截断与审计日志）。
    Exec {
        /// 目标设备名、完整 NodeId 或唯一前缀。
        #[arg(long)]
        device: String,
        /// 超时时间（秒，默认 30）。
        #[arg(long, default_value_t = DEFAULT_EXEC_TIMEOUT_SECS, value_parser = clap::value_parser!(u64).range(1..))]
        timeout: u64,
        /// Berth 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
        /// 要在远端执行的命令与参数（放在 `--` 之后）。
        #[arg(last = true, required = true, allow_hyphen_values = true)]
        cmd: Vec<String>,
    },
    /// 由管理端（controller）远程触发目标节点或全部在线节点执行 `berth self-update`。
    Update {
        /// 目标设备名、完整 NodeId 或唯一前缀（与 `--all` 二选一）。
        #[arg(conflicts_with = "all", required_unless_present = "all")]
        device: Option<String>,
        /// 升级全部在线远端节点。
        #[arg(long, conflicts_with = "device")]
        all: bool,
        /// 指定目标版本号（缺省为最新 Release）。
        #[arg(long)]
        version: Option<String>,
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
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            let snapshot = runtime.block_on(mesh_ops::fetch_mesh_devices(data_dir, true))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "joined": snapshot.joined,
                        "node_id": snapshot.local_node_id,
                        "device_name": snapshot.local_device_name,
                        "role": snapshot.local_role,
                        "hub_host": snapshot.hub_host,
                        "hub_url": snapshot.hub_url,
                        "relay_url": snapshot.relay_url,
                        "hub_error": snapshot.hub_error,
                        "peers": snapshot.devices,
                    }))
                    .expect("serialize status")
                );
                return Ok(());
            }

            if !snapshot.joined {
                println!("joined:   false");
                if let Some(id) = snapshot.local_node_id {
                    println!("node_id:  {id}");
                }
                if snapshot.hub_host {
                    println!("hub_host: true");
                }
                return Ok(());
            }

            println!("joined:    true");
            if let Some(id) = &snapshot.local_node_id {
                println!("node_id:   {id}");
            }
            if let Some(name) = &snapshot.local_device_name {
                println!("name:      {name}");
            }
            println!(
                "role:      {}{}",
                snapshot.local_role,
                if snapshot.hub_host { " (hub-host)" } else { "" }
            );
            if let Some(hub_url) = &snapshot.hub_url {
                println!("hub_url:   {hub_url}");
            }
            if let Some(relay_url) = &snapshot.relay_url {
                println!("relay_url: {relay_url}");
            }
            if let Some(err) = &snapshot.hub_error {
                println!("hub_error: {err}");
                return Ok(());
            }
            println!("peers:     {}", snapshot.devices.len());
            for d in &snapshot.devices {
                let state = if d.online { "online" } else { "offline" };
                let self_tag = if d.is_self { " (self)" } else { "" };
                let stats_text = d
                    .stats
                    .as_ref()
                    .map(|s| format!("\t{}", s.format_compact()))
                    .unwrap_or_default();
                println!(
                    "  {}\t{}{}\t{}\t{}\t{}/{}\tv{}{}",
                    d.node_id, d.name, self_tag, state, d.role, d.os, d.arch, d.version, stats_text
                );
            }
            Ok(())
        }
        MeshCommand::Exec {
            device,
            timeout,
            data_dir,
            json,
            cmd,
        } => {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            let output = runtime.block_on(mesh_ops::run_remote_exec(
                &device, cmd, timeout, data_dir,
            ))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&output).expect("serialize exec output")
                );
            } else {
                if !output.stdout.is_empty() {
                    print!("{}", output.stdout);
                    if !output.stdout.ends_with('\n') {
                        println!();
                    }
                }
                if !output.stderr.is_empty() {
                    eprint!("{}", output.stderr);
                    if !output.stderr.ends_with('\n') {
                        eprintln!();
                    }
                }
            }
            if output.exit_code == 0 {
                Ok(())
            } else {
                let code = (output.exit_code & 0xff) as u8;
                Err(CliError::silent(if code == 0 { 1 } else { code }))
            }
        }
        MeshCommand::Update {
            device,
            all,
            version,
            data_dir,
            json,
        } => {
            let target = if all {
                UpdateTarget::All
            } else {
                UpdateTarget::Single(device.expect("clap requires device or --all"))
            };
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            let results = runtime.block_on(mesh_ops::run_remote_update(target, version, data_dir))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&results).expect("serialize update results")
                );
            } else if results.is_empty() {
                println!("(no remote peer devices to update)");
            } else {
                for r in &results {
                    match r.status {
                        "updated" => {
                            println!(
                                "{}\t{}\tupdated{}",
                                r.device_name,
                                r.device_node_id,
                                r.output
                                    .as_deref()
                                    .filter(|s| !s.is_empty())
                                    .map(|s| format!("\t{s}"))
                                    .unwrap_or_default()
                            );
                        }
                        other => {
                            println!(
                                "{}\t{}\t{}\t{}",
                                r.device_name,
                                r.device_node_id,
                                other,
                                r.error.as_deref().unwrap_or("")
                            );
                        }
                    }
                }
            }
            let any_failed = results.iter().any(|r| r.status == "failed");
            if any_failed {
                Err(CliError::silent(1))
            } else {
                Ok(())
            }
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

pub(crate) fn resolve_mesh_data_dir(explicit: Option<PathBuf>) -> Result<PathBuf, CliError> {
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

        let exec = Cli::try_parse_from([
            "berth",
            "mesh",
            "exec",
            "--device",
            "gpu-box",
            "--timeout",
            "15",
            "--",
            "uname",
            "-a",
        ])
        .expect("parse mesh exec");
        assert!(matches!(
            exec.command,
            Command::Mesh {
                command: MeshCommand::Exec {
                    ref device,
                    timeout: 15,
                    ref cmd,
                    ..
                }
            } if device == "gpu-box" && cmd == &vec!["uname".to_owned(), "-a".to_owned()]
        ));

        let update_one =
            Cli::try_parse_from(["berth", "mesh", "update", "gpu-box", "--version", "0.44.0"])
                .expect("parse mesh update single");
        assert!(matches!(
            update_one.command,
            Command::Mesh {
                command: MeshCommand::Update {
                    device: Some(ref d),
                    all: false,
                    version: Some(ref v),
                    ..
                }
            } if d == "gpu-box" && v == "0.44.0"
        ));

        let update_all = Cli::try_parse_from(["berth", "mesh", "update", "--all", "--json"])
            .expect("parse mesh update all");
        assert!(matches!(
            update_all.command,
            Command::Mesh {
                command: MeshCommand::Update {
                    device: None,
                    all: true,
                    json: true,
                    ..
                }
            }
        ));

        // 既不传 device 也不传 --all 时拒绝
        assert!(Cli::try_parse_from(["berth", "mesh", "update"]).is_err());
        // 同时传 device 与 --all 时拒绝
        assert!(Cli::try_parse_from(["berth", "mesh", "update", "gpu-box", "--all"]).is_err());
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
