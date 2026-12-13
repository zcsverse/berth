//! `berth hub`：公网守望节点子命令（星型控制面 + 白名单中继管理）。
//! - `berth hub start`：启动星型控制面 API 与受白名单保护的内嵌 `iroh-relay`
//! - `berth hub token create | list | revoke`：管理入网令牌
//! - `berth hub devices`：查看已入网设备、在线状态与管理端
//! - `berth hub controller <设备> [--off]`：授予 / 取消管理端（只有管理端能操作同网其他设备）
//! - `berth hub revoke <设备>`：把设备移出组网（同网设备下次同步时断开它）
//! - `berth hub status`：查看 Hub 数据目录、设备与令牌摘要

use std::net::SocketAddr;
use std::path::PathBuf;

use berth_mesh::hub::{HubConfig, HubServer, HubStore};
use berth_mesh::{
    import_local_light_assets, HubSyncCacheConfig, HubSyncEngine, PeerAllowlist, RelayUrl,
};
use berth_project_core::instance::{default_data_dir, BuildInstance};
use clap::Subcommand;

use crate::CliError;

#[derive(Subcommand, Debug)]
pub(crate) enum HubCommand {
    /// 启动 Berth 守望节点 Hub（星型控制面 + 受白名单保护的内嵌 iroh-relay）。
    Start {
        /// 控制面 HTTP/HTTPS 监听地址。
        #[arg(long, default_value = "0.0.0.0:7443")]
        bind: String,
        /// 内嵌 iroh-relay 监听地址。
        #[arg(long, default_value = "0.0.0.0:3340")]
        relay_bind: String,
        /// 对外通告的中继 URL（例如 `https://relay.example.com`）；省略时使用内嵌中继实际地址。
        #[arg(long)]
        relay_url: Option<String>,
        /// Hub 数据目录（默认位于 Berth 数据目录下的 `hub/`）。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 控制面 TLS 证书 PEM 文件路径（须与 `--tls-key` 成对使用）。
        #[arg(long)]
        tls_cert: Option<PathBuf>,
        /// 控制面 TLS 私钥 PEM 文件路径（须与 `--tls-cert` 成对使用）。
        #[arg(long)]
        tls_key: Option<PathBuf>,
        /// 手机免 VPN 网关访问密码（亦可经环境变量 `BERTH_HUB_GATEWAY_PASSWORD` 传入）。
        #[arg(long)]
        gateway_password: Option<String>,
    },
    /// 管理手机免 VPN 网关访问密码。
    Password {
        #[command(subcommand)]
        command: PasswordCommand,
    },
    /// 管理设备入网令牌（签发、列出、吊销）。
    Token {
        #[command(subcommand)]
        command: TokenCommand,
    },
    /// 列出已入网设备及其在线状态。
    Devices {
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
    /// 授予（或用 `--off` 取消）管理端：只有管理端能操作同网其他设备（终端、命令、文件、运维）。
    Controller {
        /// 设备名、完整 NodeId 或其唯一前缀。
        device: String,
        /// 取消管理端。
        #[arg(long)]
        off: bool,
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// 把设备移出组网；之后要重新用入网令牌加入，且回到普通设备。
    Revoke {
        /// 设备名、完整 NodeId 或其唯一前缀。
        device: String,
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// 查看守望节点 Hub 状态摘要。
    Status {
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
    /// 盘点或幂等导入本机轻资产（knowledge/、memory/、experts/）到已加入的 Hub（绝不删改原文件）。
    ImportLocal {
        /// 仅盘点并输出报告，不执行任何 Hub 写入。
        #[arg(long)]
        dry_run: bool,
        /// 本机 Berth 数据目录（默认使用当前实例数据目录，含入网凭据与轻资产子目录）。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 可选：指定要扫描的轻资产根目录（省略时使用 `--data-dir`）。
        #[arg(long)]
        source_dir: Option<PathBuf>,
        /// 以 JSON 格式输出完整报告。
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Debug)]
pub(crate) enum PasswordCommand {
    /// 设置或更新手机免 VPN 网关访问密码（加盐哈希落盘于 0600 状态文件）。
    Set {
        /// 新的访问密码。
        password: String,
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
}

#[derive(Subcommand, Debug)]
pub(crate) enum TokenCommand {
    /// 签发新的设备入网令牌。
    Create {
        /// 可选令牌备注名。
        #[arg(long)]
        label: Option<String>,
        /// 可选有效期（秒）；省略表示永不过期。
        #[arg(long)]
        ttl: Option<u64>,
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
    /// 列出全部入网令牌元信息。
    List {
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
    /// 按令牌 ID 吊销入网令牌。
    Revoke {
        /// 令牌 ID（例如 `tok_...`）。
        id: String,
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
}

pub(crate) fn run(command: HubCommand) -> Result<(), CliError> {
    match command {
        HubCommand::Start {
            bind,
            relay_bind,
            relay_url,
            data_dir,
            tls_cert,
            tls_key,
            gateway_password,
        } => {
            let api_bind: SocketAddr = bind
                .parse()
                .map_err(|e| CliError::user(format!("invalid --bind `{bind}`: {e}")))?;
            let relay_bind: SocketAddr = relay_bind
                .parse()
                .map_err(|e| CliError::user(format!("invalid --relay-bind `{relay_bind}`: {e}")))?;
            let public_relay_url = match relay_url {
                Some(raw) => Some(
                    raw.parse::<RelayUrl>()
                        .map_err(|e| CliError::user(format!("invalid --relay-url `{raw}`: {e}")))?,
                ),
                None => None,
            };
            let data_dir = resolve_hub_data_dir(data_dir)?;
            let mut config = HubConfig::new(api_bind, relay_bind, data_dir.clone());
            config.public_relay_url = public_relay_url;
            config.tls_cert = tls_cert;
            config.tls_key = tls_key;
            config.gateway_password = gateway_password
                .or_else(|| std::env::var("BERTH_HUB_GATEWAY_PASSWORD").ok())
                .filter(|s| !s.is_empty());

            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            runtime.block_on(async move {
                let server = HubServer::start(config)
                    .await
                    .map_err(|e| CliError::user(format!("start berth hub: {e}")))?;
                println!("berth hub listening:");
                println!("  node_id:  {}", server.hub_node_id());
                println!("  api:      {}", server.api_addr());
                println!("  relay:    {}", server.relay_url());
                println!("  data_dir: {}", data_dir.display());
                wait_shutdown_signal().await;
                server
                    .shutdown()
                    .await
                    .map_err(|e| CliError::user(format!("shutdown berth hub: {e}")))?;
                Ok(())
            })
        }
        HubCommand::Password { command } => match command {
            PasswordCommand::Set { password, data_dir } => {
                let data_dir = resolve_hub_data_dir(data_dir)?;
                let store = open_store(&data_dir)?;
                store
                    .set_gateway_password(&password)
                    .map_err(|e| CliError::user(format!("set gateway password: {e}")))?;
                println!("gateway password updated");
                Ok(())
            }
        },
        HubCommand::Token { command } => run_token_command(command),
        HubCommand::Devices { data_dir, json } => {
            let data_dir = resolve_hub_data_dir(data_dir)?;
            let store = open_store(&data_dir)?;
            let devices = store
                .list_devices()
                .map_err(|e| CliError::user(format!("list devices: {e}")))?;
            if json {
                let rows: Vec<_> = devices
                    .iter()
                    .map(|d| {
                        serde_json::json!({
                            "node_id": d.node_id,
                            "name": d.name,
                            "os": d.os,
                            "arch": d.arch,
                            "version": d.version,
                            "online": store.is_online(d.last_seen),
                            "controller": d.controller,
                            "joined_at": d.joined_at,
                            "last_seen": d.last_seen,
                        })
                    })
                    .collect();
                println!(
                    "{}",
                    serde_json::to_string_pretty(&rows).expect("serialize devices")
                );
            } else if devices.is_empty() {
                println!("(no devices)");
            } else {
                for d in &devices {
                    let state = if store.is_online(d.last_seen) {
                        "online"
                    } else {
                        "offline"
                    };
                    let role = if d.controller { "controller" } else { "member" };
                    println!(
                        "{}\t{}\t{}\t{}\t{}/{}\tv{}",
                        d.node_id, d.name, state, role, d.os, d.arch, d.version
                    );
                }
            }
            Ok(())
        }
        HubCommand::Controller {
            device,
            off,
            data_dir,
        } => {
            let store = open_store(&resolve_hub_data_dir(data_dir)?)?;
            let (node_id, name) = find_device(&store, &device)?;
            store
                .set_controller(&node_id, !off)
                .map_err(|e| CliError::user(format!("set controller: {e}")))?;
            let role = if off { "member" } else { "controller" };
            println!("{name} ({node_id}) is now {role}; devices pick it up within 30s");
            Ok(())
        }
        HubCommand::Revoke { device, data_dir } => {
            let store = open_store(&resolve_hub_data_dir(data_dir)?)?;
            let (node_id, name) = find_device(&store, &device)?;
            store
                .revoke_device(&node_id)
                .map_err(|e| CliError::user(format!("revoke device: {e}")))?;
            println!("revoked {name} ({node_id}); devices drop it within 30s");
            Ok(())
        }
        HubCommand::Status { data_dir, json } => {
            let data_dir = resolve_hub_data_dir(data_dir)?;
            let store = open_store(&data_dir)?;
            let devices = store
                .list_devices()
                .map_err(|e| CliError::user(format!("list devices: {e}")))?;
            let online = devices
                .iter()
                .filter(|d| store.is_online(d.last_seen))
                .count();
            let active_tokens = store
                .active_token_count()
                .map_err(|e| CliError::user(format!("count tokens: {e}")))?;

            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "data_dir": data_dir,
                        "total_devices": devices.len(),
                        "online_devices": online,
                        "active_tokens": active_tokens,
                    }))
                    .expect("serialize status")
                );
            } else {
                println!("data_dir:       {}", data_dir.display());
                println!("total_devices:  {}", devices.len());
                println!("online_devices: {}", online);
                println!("active_tokens:  {}", active_tokens);
            }
            Ok(())
        }
        HubCommand::ImportLocal {
            dry_run,
            data_dir,
            source_dir,
            json,
        } => {
            let client_data_dir = resolve_client_data_dir(data_dir)?;
            let scan_dir = source_dir.unwrap_or_else(|| client_data_dir.clone());
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            runtime.block_on(async move {
                let engine = HubSyncEngine::open(&client_data_dir, HubSyncCacheConfig::default())
                    .map_err(|e| CliError::user(format!("open hub sync engine: {e}")))?;
                // 先按现有游标追平远端目录，确保幂等比对基于最新状态；未配置时仅在 dry-run 下盘点。
                if engine.status().configured {
                    let _ = engine.sync_once().await;
                }
                let report = import_local_light_assets(&scan_dir, &engine, dry_run)
                    .await
                    .map_err(|e| CliError::user(format!("import local assets: {e}")))?;

                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).expect("serialize import report")
                    );
                } else {
                    let mode = if report.dry_run { "dry-run" } else { "applied" };
                    println!("mode:        {mode}");
                    println!("source_dir:  {}", report.source_dir);
                    println!("total_files: {}", report.total_files);
                    println!("total_bytes: {}", report.total_bytes);
                    println!(
                        "summary:     created={} updated={} skipped={} excluded={}",
                        report.created, report.updated, report.skipped, report.excluded
                    );
                    for (kind, stat) in &report.by_kind {
                        println!(
                            "  {kind}: files={} bytes={} created={} updated={} skipped={}",
                            stat.files, stat.bytes, stat.created, stat.updated, stat.skipped
                        );
                    }
                }
                Ok(())
            })
        }
    }
}

fn run_token_command(command: TokenCommand) -> Result<(), CliError> {
    match command {
        TokenCommand::Create {
            label,
            ttl,
            data_dir,
            json,
        } => {
            let data_dir = resolve_hub_data_dir(data_dir)?;
            let store = open_store(&data_dir)?;
            let created = store
                .create_token(label, ttl)
                .map_err(|e| CliError::user(format!("create token: {e}")))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "id": created.record.id,
                        "label": created.record.label,
                        "token": created.token,
                        "created_at": created.record.created_at,
                        "expires_at": created.record.expires_at,
                    }))
                    .expect("serialize created token")
                );
            } else {
                println!("id:    {}", created.record.id);
                if let Some(label) = &created.record.label {
                    println!("label: {label}");
                }
                if let Some(exp) = created.record.expires_at {
                    println!("expires_at: {exp}");
                }
                println!("token: {}", created.token);
            }
            Ok(())
        }
        TokenCommand::List { data_dir, json } => {
            let data_dir = resolve_hub_data_dir(data_dir)?;
            let store = open_store(&data_dir)?;
            let tokens = store
                .list_tokens()
                .map_err(|e| CliError::user(format!("list tokens: {e}")))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&tokens).expect("serialize tokens")
                );
            } else if tokens.is_empty() {
                println!("(no tokens)");
            } else {
                for t in &tokens {
                    let status = if t.revoked { "revoked" } else { "active" };
                    let label = t.label.as_deref().unwrap_or("-");
                    println!("{}\t{}\t{}\tused={}", t.id, status, label, t.used_count);
                }
            }
            Ok(())
        }
        TokenCommand::Revoke { id, data_dir } => {
            let data_dir = resolve_hub_data_dir(data_dir)?;
            let store = open_store(&data_dir)?;
            let revoked = store
                .revoke_token(&id)
                .map_err(|e| CliError::user(format!("revoke token: {e}")))?;
            if !revoked {
                return Err(CliError::not_found(format!("token not found: {id}")));
            }
            println!("revoked {id}");
            Ok(())
        }
    }
}

/// 按设备名、完整 NodeId 或唯一前缀找已入网设备，返回 (NodeId, 名称)。
fn find_device(store: &HubStore, query: &str) -> Result<(String, String), CliError> {
    let devices = store
        .list_devices()
        .map_err(|e| CliError::user(format!("list devices: {e}")))?;
    let exact = devices
        .iter()
        .filter(|d| d.node_id == query || d.name == query)
        .collect::<Vec<_>>();
    let found = if exact.is_empty() {
        devices
            .iter()
            .filter(|d| d.node_id.starts_with(query))
            .collect()
    } else {
        exact
    };
    match found.as_slice() {
        [d] => Ok((d.node_id.clone(), d.name.clone())),
        [] => Err(CliError::user(format!(
            "no device matches `{query}`; see `berth hub devices`"
        ))),
        _ => Err(CliError::user(format!(
            "`{query}` matches several devices; use the full NodeId from `berth hub devices`"
        ))),
    }
}

fn open_store(data_dir: &std::path::Path) -> Result<HubStore, CliError> {
    HubStore::open(data_dir, PeerAllowlist::new())
        .map_err(|e| CliError::user(format!("open hub store: {e}")))
}

fn resolve_client_data_dir(explicit: Option<PathBuf>) -> Result<PathBuf, CliError> {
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

fn resolve_hub_data_dir(explicit: Option<PathBuf>) -> Result<PathBuf, CliError> {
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
        let base = paths::resolve_effective_data_dir(&default_data_dir(instance));
        Ok(base.join("hub"))
    }
    #[cfg(not(feature = "serve"))]
    {
        let instance = match std::env::var("BERTH_INSTANCE").as_deref() {
            Ok("dev") => BuildInstance::Dev,
            _ => BuildInstance::Release,
        };
        Ok(default_data_dir(instance).join("hub"))
    }
}

async fn wait_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(sig) = sigterm.as_mut() {
                    sig.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Cli, Command};
    use clap::Parser;

    #[test]
    fn cli_parses_all_hub_subcommands() {
        let start = Cli::try_parse_from([
            "berth",
            "hub",
            "start",
            "--bind",
            "127.0.0.1:7443",
            "--relay-bind",
            "127.0.0.1:3340",
            "--relay-url",
            "https://relay.example.com",
        ])
        .expect("parse hub start");
        assert!(matches!(
            start.command,
            Command::Hub {
                command: HubCommand::Start { .. }
            }
        ));

        let create = Cli::try_parse_from([
            "berth",
            "hub",
            "token",
            "create",
            "--label",
            "macbook",
            "--ttl",
            "3600",
            "--json",
        ])
        .expect("parse hub token create");
        assert!(matches!(
            create.command,
            Command::Hub {
                command: HubCommand::Token {
                    command: TokenCommand::Create {
                        ttl: Some(3600),
                        json: true,
                        ..
                    }
                }
            }
        ));

        let revoke = Cli::try_parse_from(["berth", "hub", "token", "revoke", "tok_1234567890ab"])
            .expect("parse hub token revoke");
        assert!(matches!(
            revoke.command,
            Command::Hub {
                command: HubCommand::Token {
                    command: TokenCommand::Revoke { .. }
                }
            }
        ));

        let devices = Cli::try_parse_from(["berth", "hub", "devices", "--json"])
            .expect("parse hub devices");
        assert!(matches!(
            devices.command,
            Command::Hub {
                command: HubCommand::Devices { json: true, .. }
            }
        ));

        let controller = Cli::try_parse_from(["berth", "hub", "controller", "macmini", "--off"])
            .expect("parse hub controller");
        assert!(matches!(
            controller.command,
            Command::Hub {
                command: HubCommand::Controller { off: true, .. }
            }
        ));
        let revoke =
            Cli::try_parse_from(["berth", "hub", "revoke", "macmini"]).expect("parse hub revoke");
        assert!(matches!(
            revoke.command,
            Command::Hub {
                command: HubCommand::Revoke { .. }
            }
        ));

        let status = Cli::try_parse_from(["berth", "hub", "status"]).expect("parse hub status");
        assert!(matches!(
            status.command,
            Command::Hub {
                command: HubCommand::Status { .. }
            }
        ));

        let pw = Cli::try_parse_from(["berth", "hub", "password", "set", "s3cr3t"])
            .expect("parse hub password set");
        assert!(matches!(
            pw.command,
            Command::Hub {
                command: HubCommand::Password {
                    command: PasswordCommand::Set { .. }
                }
            }
        ));
    }

    #[test]
    fn hub_cli_token_lifecycle_and_status() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().to_path_buf();

        run(HubCommand::Token {
            command: TokenCommand::Create {
                label: Some("test-node".into()),
                ttl: Some(600),
                data_dir: Some(data_dir.clone()),
                json: true,
            },
        })
        .expect("token create");

        let store = open_store(&data_dir).expect("open store");
        let tokens = store.list_tokens().expect("list tokens");
        assert_eq!(tokens.len(), 1);
        assert_eq!(tokens[0].label.as_deref(), Some("test-node"));
        let token_id = tokens[0].id.clone();

        run(HubCommand::Devices {
            data_dir: Some(data_dir.clone()),
            json: true,
        })
        .expect("hub devices");

        run(HubCommand::Status {
            data_dir: Some(data_dir.clone()),
            json: true,
        })
        .expect("hub status");

        run(HubCommand::Token {
            command: TokenCommand::Revoke {
                id: token_id.clone(),
                data_dir: Some(data_dir.clone()),
            },
        })
        .expect("token revoke");

        let tokens_after = store.list_tokens().expect("list tokens after revoke");
        assert!(tokens_after[0].revoked);

        // 吊销不存在的令牌返回 not_found 错误。
        let err = run(HubCommand::Token {
            command: TokenCommand::Revoke {
                id: "tok_nonexistent".into(),
                data_dir: Some(data_dir),
            },
        })
        .unwrap_err();
        assert_eq!(err.exit_code, crate::EXIT_TARGET_NOT_FOUND);
    }
}
