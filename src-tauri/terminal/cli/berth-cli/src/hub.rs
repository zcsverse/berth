//! `berth hub`：公网守望节点子命令（星型控制面 + 白名单中继管理）。
//! - `berth hub start`：启动星型控制面 API 与受白名单保护的内嵌 `iroh-relay`
//! - `berth hub token create | list | revoke`：管理入网令牌
//! - `berth hub devices`：查看已入网设备、在线状态与管理端
//! - `berth hub controller <设备> [--off]`：授予 / 取消管理端（只有管理端能操作同网其他设备）
//! - `berth hub revoke <设备>`：把设备移出组网（同网设备下次同步时断开它）
//! - `berth hub status`：查看本地 Hub 进程状态、数据目录、设备与令牌摘要

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use berth_mesh::hub::{HubConfig, HubServer, HubStore, HUB_IDENTITY_FILE};
use berth_mesh::{
    HubSyncCacheConfig, HubSyncEngine, PeerAllowlist, RelayUrl,
};
use berth_project_core::instance::{default_data_dir, BuildInstance};
use berth_project_core::local_import::import_local_light_assets;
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
        /// 对外通告的中继 URL；默认通配监听时取 Hub 请求主机与中继 HTTP 端口，反代或端口映射时请显式指定。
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
    /// 授予（或用 `--off` 取消）管理端：只有管理端能操作同网其他设备（终端、命令、文件、运维）和修改共享配置（服务商、插件、专家等）。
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
    /// 只读查看本机 Hub 进程与注册表摘要，不代表外网可达；旧版无进程锁时状态未知。
    Status {
        /// Hub 数据目录。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 以 JSON 格式输出。
        #[arg(long)]
        json: bool,
    },
    /// 盘点或一次性导入本机知识和个人待办到已加入的 Hub（绝不删改原文件）。
    ImportLocal {
        /// 仅盘点并输出报告，不执行任何 Hub 写入。
        #[arg(long)]
        dry_run: bool,
        /// 确认将扫描范围内的知识和个人待办发布到当前 Hub；未指定时只盘点。
        #[arg(long, conflicts_with = "dry_run")]
        confirm: bool,
        /// 本机 Berth 数据目录（默认使用当前实例数据目录，含入网凭据与同步缓存）。
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// 可选：指定要扫描的根目录（默认当前实例数据目录）。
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
        /// 入网码有效期（秒），默认 10 分钟。
        #[arg(long, value_parser = clap::value_parser!(u64).range(1..))]
        ttl: Option<u64>,
        /// 明确允许同一码供多台设备使用，默认只可入网一次。
        #[arg(long)]
        reusable: bool,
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
            let infer_relay = public_relay_url.is_none() && relay_bind.ip().is_unspecified();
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
                let mut process_lock = lock_hub(&data_dir)?;
                let server = HubServer::start(config)
                    .await
                    .map_err(|e| CliError::user(format!("start berth hub: {e}")))?;
                writeln!(process_lock, "{}", std::process::id())
                    .map_err(|e| CliError::user(format!("mark hub ready: {e}")))?;
                println!("berth hub listening:");
                println!("  node_id:  {}", server.hub_node_id());
                println!("  api:      {}", server.api_addr());
                if infer_relay {
                    println!("  relay:    http://<Hub host>:{}/", server.relay_addr().port());
                } else {
                    println!("  relay:    {}", server.relay_url());
                }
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
            let data_dir = resolve_hub_query_data_dir(data_dir)?;
            ensure_hub_query_state_exists(&data_dir)?;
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
            let data_dir = resolve_hub_query_data_dir(data_dir)?;
            let process_state = hub_process_state(&data_dir)
                .map_err(|e| CliError::user(format!("inspect hub process: {e}")))?;
            let summary = HubStore::read_summary(&data_dir)
                .map_err(|e| CliError::user(format!("read hub state: {e}")))?;
            // 首次启动尚无令牌和设备时，只有身份文件，注册表还未落盘。
            if summary.is_none()
                && !matches!(process_state, "starting" | "running")
                && !data_dir.join(HUB_IDENTITY_FILE).is_file()
            {
                return Err(no_hub_state_error(&data_dir));
            }
            let summary = summary.unwrap_or_default();

            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "data_dir": data_dir,
                        "process_state": process_state,
                        "total_devices": summary.total_devices,
                        "online_devices": summary.online_devices,
                        "active_tokens": summary.active_tokens,
                    }))
                    .expect("serialize status")
                );
            } else {
                println!("data_dir:       {}", data_dir.display());
                println!("process_state:  {process_state}");
                println!("total_devices:  {}", summary.total_devices);
                println!("online_devices: {}", summary.online_devices);
                println!("active_tokens:  {}", summary.active_tokens);
            }
            Ok(())
        }
        HubCommand::ImportLocal {
            dry_run,
            confirm,
            data_dir,
            source_dir,
            json,
        } => {
            let client_data_dir = resolve_client_data_dir(data_dir)?;
            let dry_run = dry_run || !confirm;
            let scan_dir = source_dir.unwrap_or_else(|| client_data_dir.clone());
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

            runtime.block_on(async move {
                let engine = HubSyncEngine::open(&client_data_dir, HubSyncCacheConfig::default())
                    .map_err(|e| CliError::user(format!("open hub sync engine: {e}")))?;
                let report = import_local_light_assets(&scan_dir, &engine, dry_run, None)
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
            reusable,
            data_dir,
            json,
        } => {
            let data_dir = resolve_hub_data_dir(data_dir)?;
            let store = open_store(&data_dir)?;
            let ttl = ttl.unwrap_or(600);
            let created = if reusable {
                store.create_token(label, Some(ttl))
            } else {
                store.create_invite(label, ttl)
            }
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
                        "single_use": created.record.single_use,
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
                    let status = if t.single_use && t.used_count > 0 {
                        "used"
                    } else if t.revoked {
                        "revoked"
                    } else if !t.is_active_at(berth_mesh::hub::unix_now_secs()) {
                        "expired"
                    } else {
                        "active"
                    };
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

// 同目录只能由一个 Hub 持有。退出或崩溃时系统释放锁，不根据遗留 PID 判断存活。
const HUB_LOCK: &str = "hub.lock";

fn lock_hub(data_dir: &Path) -> Result<File, CliError> {
    fs::create_dir_all(data_dir)
        .map_err(|e| CliError::user(format!("create hub directory: {e}")))?;
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts
        .open(data_dir.join(HUB_LOCK))
        .map_err(|e| CliError::user(format!("open hub lock: {e}")))?;
    file.try_lock().map_err(|err| match err {
        TryLockError::WouldBlock => CliError::user(format!(
            "hub already running in {}",
            data_dir.display()
        )),
        TryLockError::Error(e) => CliError::user(format!("lock hub: {e}")),
    })?;
    file.set_len(0)
        .map_err(|e| CliError::user(format!("clear hub lock: {e}")))?;
    Ok(file)
}

fn hub_process_state(data_dir: &Path) -> io::Result<&'static str> {
    let file = match File::open(data_dir.join(HUB_LOCK)) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok("unknown"),
        Err(e) => return Err(e),
    };
    match file.try_lock_shared() {
        Ok(()) => Ok("stopped"),
        Err(TryLockError::WouldBlock) if file.metadata()?.len() == 0 => Ok("starting"),
        Err(TryLockError::WouldBlock) => Ok("running"),
        Err(TryLockError::Error(e)) => Err(e),
    }
}

fn open_store(data_dir: &std::path::Path) -> Result<HubStore, CliError> {
    HubStore::open(data_dir, PeerAllowlist::new())
        .map_err(|e| CliError::user(format!("open hub store: {e}")))
}

/// CLI/MCP 复用桌面端的缓存；独立运行时短暂追平，热缓存离线也能读。
pub(crate) async fn refresh_text_cache(engine: &HubSyncEngine) -> Result<(), String> {
    // 未入网直接读本机库，没有缓存可追。
    if engine.status().local {
        return Ok(());
    }
    let cold = engine.status().last_seq == 0;
    if !cold && crate::gui_client::resolve_gui_endpoint(None)
        .is_ok_and(|endpoint| endpoint.into_path().exists())
    {
        return Ok(());
    }
    let budget = std::time::Duration::from_millis(if cold { 8000 } else { 300 });
    let result = tokio::time::timeout(budget, async {
        engine.sync_once().await?;
        engine.sync_texts().await
    }).await;
    if engine.status().unauthorized {
        return Err("Hub access revoked".into());
    }
    if cold {
        result.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn resolve_client_data_dir(explicit: Option<PathBuf>) -> Result<PathBuf, CliError> {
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

fn no_hub_state_error(data_dir: &Path) -> CliError {
    CliError::not_found(format!(
        "no hub state in {} (if your Hub uses a custom directory, pass `--data-dir <path>`)",
        data_dir.display()
    ))
}

/// 只读检查指定目录是否存在 Hub 进程或已初始化的状态/身份文件，避免 `open_store` 凭空创建空目录。
fn ensure_hub_query_state_exists(data_dir: &Path) -> Result<(), CliError> {
    let running = matches!(
        hub_process_state(data_dir)
            .map_err(|e| CliError::user(format!("inspect hub process: {e}")))?,
        "starting" | "running"
    );
    let has_summary = HubStore::read_summary(data_dir)
        .map_err(|e| CliError::user(format!("read hub state: {e}")))?
        .is_some();
    if !running && !has_summary && !data_dir.join(HUB_IDENTITY_FILE).is_file() {
        return Err(no_hub_state_error(data_dir));
    }
    Ok(())
}

/// 专用于 `berth hub status` / `berth hub devices` 的数据目录解析：
/// 1. 显式传入 `--data-dir` 最高优先；
/// 2. 默认目录已有运行中进程或状态/身份文件时直接返回默认目录；
/// 3. 否则尝试自动发现本机运行中 Hub 的自定义 `--data-dir`（进程参数 / systemd unit）；
/// 4. 仍未发现则回落默认目录。
fn resolve_hub_query_data_dir(explicit: Option<PathBuf>) -> Result<PathBuf, CliError> {
    if let Some(dir) = explicit {
        return Ok(dir);
    }
    let default_dir = resolve_hub_data_dir(None)?;
    Ok(resolve_hub_query_data_dir_with_discover(
        None,
        default_dir,
        discover_running_hub_data_dir,
    ))
}

fn resolve_hub_query_data_dir_with_discover(
    explicit: Option<PathBuf>,
    default_dir: PathBuf,
    discover: impl FnOnce() -> Option<PathBuf>,
) -> PathBuf {
    if let Some(dir) = explicit {
        return dir;
    }
    if ensure_hub_query_state_exists(&default_dir).is_ok() {
        return default_dir;
    }
    discover().unwrap_or(default_dir)
}

/// 自动发现本机运行中 Hub 使用的自定义 `--data-dir`（优先 `/proc`，回退 systemd unit）。
fn discover_running_hub_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        if let Some(dir) = discover_hub_data_dir_from_proc() {
            return Some(dir);
        }
        for scope_args in [&["--user"][..], &[][..]] {
            if let Some(info) = crate::systemd_exec::show_unit_exec(scope_args, "berth-hub.service")
            {
                if let Some(dir) = extract_hub_data_dir_from_args(&info.argv) {
                    return Some(dir);
                }
            }
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

#[cfg(target_os = "linux")]
fn discover_hub_data_dir_from_proc() -> Option<PathBuf> {
    let self_pid = std::process::id();
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if pid == self_pid {
            continue;
        }
        let Ok(raw) = fs::read(entry.path().join("cmdline")) else {
            continue;
        };
        let args: Vec<String> = raw
            .split(|&b| b == 0)
            .filter(|part| !part.is_empty())
            .map(|part| String::from_utf8_lossy(part).into_owned())
            .collect();
        if let Some(dir) = extract_hub_data_dir_from_args(&args) {
            return Some(dir);
        }
    }
    None
}

/// 从 `berth hub start ...` 命令行参数数组中提取 `--data-dir` 路径。
#[cfg(any(target_os = "linux", test))]
fn extract_hub_data_dir_from_args(args: &[String]) -> Option<PathBuf> {
    let bin = Path::new(args.first()?)
        .file_name()?
        .to_str()?
        .to_ascii_lowercase();
    if bin != "berth" && bin != "berth.exe" && !bin.starts_with("berth-headless") {
        return None;
    }

    // 定位 `hub start` 子命令位置，遇到 `--` 即停止。
    let rest = args.get(1..)?;
    let before_sep = rest.split(|a| a == "--").next().unwrap_or(rest);
    let pos = before_sep.windows(2).position(|w| w[0] == "hub" && w[1] == "start")?;

    let mut found = None;
    let mut iter = before_sep[pos + 2..].iter();
    while let Some(arg) = iter.next() {
        if arg == "--data-dir" {
            if let Some(val) = iter.next().filter(|v| !v.is_empty()) {
                found = Some(PathBuf::from(val));
            }
        } else if let Some(val) = arg.strip_prefix("--data-dir=").filter(|v| !v.is_empty()) {
            found = Some(PathBuf::from(val));
        }
    }
    found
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
        Ok(base.join(berth_mesh::sync_store::HUB_DATA_SUBDIR))
    }
    #[cfg(not(feature = "serve"))]
    {
        let instance = match std::env::var("BERTH_INSTANCE").as_deref() {
            Ok("dev") => BuildInstance::Dev,
            _ => BuildInstance::Release,
        };
        Ok(default_data_dir(instance).join(berth_mesh::sync_store::HUB_DATA_SUBDIR))
    }
}

pub(crate) async fn wait_shutdown_signal() {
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
    fn hub_status_does_not_create_uninitialized_data() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("not-a-hub");
        let err = run(HubCommand::Status {
            data_dir: Some(data_dir.clone()),
            json: true,
        })
        .unwrap_err();
        assert_eq!(err.exit_code, crate::EXIT_TARGET_NOT_FOUND);
        assert!(!data_dir.exists());
    }

    #[test]
    fn hub_status_checks_the_directory_lock_not_a_stale_pid() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let dir = first.path();
        assert_eq!(hub_process_state(dir).unwrap(), "unknown");
        let mut holder = lock_hub(dir).unwrap();
        assert_eq!(hub_process_state(dir).unwrap(), "starting");
        writeln!(holder, "{}", std::process::id()).unwrap();
        assert_eq!(hub_process_state(dir).unwrap(), "running");
        assert!(lock_hub(dir).is_err());
        assert_eq!(hub_process_state(dir).unwrap(), "running");
        let _independent = lock_hub(second.path()).unwrap();
        drop(holder);
        assert_eq!(hub_process_state(dir).unwrap(), "stopped");
        let _restart = lock_hub(dir).unwrap();
        assert_eq!(hub_process_state(dir).unwrap(), "starting");
    }

    #[test]
    fn hub_cli_token_lifecycle_and_status() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().to_path_buf();

        run(HubCommand::Token {
            command: TokenCommand::Create {
                label: Some("test-node".into()),
                ttl: None,
                reusable: false,
                data_dir: Some(data_dir.clone()),
                json: true,
            },
        })
        .expect("token create");

        let store = open_store(&data_dir).expect("open store");
        let tokens = store.list_tokens().expect("list tokens");
        assert_eq!(tokens.len(), 1);
        assert_eq!(tokens[0].label.as_deref(), Some("test-node"));
        assert!(tokens[0].single_use);
        assert_eq!(tokens[0].expires_at, Some(tokens[0].created_at + 600));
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

    #[test]
    fn hub_status_and_devices_error_hint_custom_data_dir() {
        let root = tempfile::tempdir().unwrap();
        let missing_dir = root.path().join("missing-hub");

        let status_err = run(HubCommand::Status {
            data_dir: Some(missing_dir.clone()),
            json: false,
        })
        .unwrap_err();
        assert_eq!(status_err.exit_code, crate::EXIT_TARGET_NOT_FOUND);
        assert!(status_err.message.contains("--data-dir"));
        assert!(!missing_dir.exists());

        let devices_err = run(HubCommand::Devices {
            data_dir: Some(missing_dir.clone()),
            json: false,
        })
        .unwrap_err();
        assert_eq!(devices_err.exit_code, crate::EXIT_TARGET_NOT_FOUND);
        assert!(devices_err.message.contains("--data-dir"));
        assert!(!missing_dir.exists());
    }

    #[test]
    fn resolve_hub_query_data_dir_priority_and_discovery() {
        let root = tempfile::tempdir().unwrap();
        let default_empty = root.path().join("default-empty");
        let default_with_state = root.path().join("default-active");
        let discovered_custom = root.path().join("custom-hub");
        let explicit_dir = root.path().join("explicit-hub");

        // 1. 显式传入 --data-dir 时始终最高优先（不触发自动发现）
        let mut called = false;
        let resolved = resolve_hub_query_data_dir_with_discover(
            Some(explicit_dir.clone()),
            default_empty.clone(),
            || {
                called = true;
                Some(discovered_custom.clone())
            },
        );
        assert_eq!(resolved, explicit_dir);
        assert!(!called);

        // 2. 默认目录已有身份文件/状态时直接返回默认目录（不触发自动发现）
        fs::create_dir_all(&default_with_state).unwrap();
        fs::write(default_with_state.join(HUB_IDENTITY_FILE), b"id").unwrap();
        let resolved = resolve_hub_query_data_dir_with_discover(
            None,
            default_with_state.clone(),
            || {
                called = true;
                Some(discovered_custom.clone())
            },
        );
        assert_eq!(resolved, default_with_state);
        assert!(!called);

        // 3. 默认目录无状态时，自动发现运行中 Hub 的自定义目录
        let resolved = resolve_hub_query_data_dir_with_discover(
            None,
            default_empty.clone(),
            || Some(discovered_custom.clone()),
        );
        assert_eq!(resolved, discovered_custom);

        // 4. 默认目录无状态且未发现任何运行中 Hub 时回落默认目录
        let resolved = resolve_hub_query_data_dir_with_discover(
            None,
            default_empty.clone(),
            || None,
        );
        assert_eq!(resolved, default_empty);
    }

    #[test]
    fn extract_hub_data_dir_from_args_handles_both_flag_forms() {
        let args_separate: Vec<String> = [
            "/usr/local/bin/berth",
            "hub",
            "start",
            "--bind",
            "0.0.0.0:7443",
            "--data-dir",
            "/srv/berth-hub",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        assert_eq!(
            extract_hub_data_dir_from_args(&args_separate),
            Some(PathBuf::from("/srv/berth-hub"))
        );

        let args_equals: Vec<String> = [
            "berth",
            "hub",
            "start",
            "--data-dir=/var/lib/berth/hub-custom",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        assert_eq!(
            extract_hub_data_dir_from_args(&args_equals),
            Some(PathBuf::from("/var/lib/berth/hub-custom"))
        );

        // 非 hub start 进程或非 berth 二进制不匹配
        let other_cmd: Vec<String> = ["berth", "hub", "status", "--data-dir", "/srv/hub"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(extract_hub_data_dir_from_args(&other_cmd), None);

        let other_bin: Vec<String> = ["berth-termd", "hub", "start", "--data-dir", "/srv/hub"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(extract_hub_data_dir_from_args(&other_bin), None);
    }

    #[test]
    fn extract_hub_data_dir_from_systemd_exec_handles_structured_and_plain() {
        let structured = "\
ExecStart={ path=/usr/local/bin/berth ; argv[]=/usr/local/bin/berth hub start --bind 0.0.0.0:7443 --data-dir /srv/custom-hub ; ignore_errors=no }
";
        let info = crate::systemd_exec::parse_systemd_show(structured);
        assert_eq!(
            extract_hub_data_dir_from_args(&info.argv),
            Some(PathBuf::from("/srv/custom-hub"))
        );

        let plain_override = "\
ExecStart=/usr/bin/berth hub start --data-dir /old/dir
ExecStart=
ExecStart=\"/opt/berth/berth\" hub start --data-dir=\"/var/lib/my hub\"
";
        let info = crate::systemd_exec::parse_systemd_show(plain_override);
        assert_eq!(
            extract_hub_data_dir_from_args(&info.argv),
            Some(PathBuf::from("/var/lib/my hub"))
        );
    }
}
