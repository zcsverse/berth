//! `berth remote`：无头服务器远程访问配置与管理 CLI，与桌面端共享同一 SQLite 与 `keyring_store` 数据源。
//! - `berth remote setup`：选网卡、设密码、可选注册系统常驻服务并输出访问地址
//! - `berth remote status`：查看配置与监听地址，自检端口连通性及 Linux `linger` 状态
//! - `berth remote pair`：签发 5 分钟一次性配对链接
//! - `berth remote devices`：列出已登录的 Web 会话
//! - `berth remote revoke`：按会话 ID 或 `--all` 撤销 Web 会话（运行中的宿主在 ≤ 2 秒内踢断）

use std::io::{self, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use berth_core::platform::paths;
use berth_core::remote::listen::{
    self, build_access_urls, enumerate_interfaces, parse_address, InterfaceKind,
    RemoteAccessSettings,
};
use berth_project_core::instance::{default_data_dir, BuildInstance};
use clap::Subcommand;

use crate::CliError;

#[derive(Subcommand, Debug)]
pub(crate) enum RemoteCommand {
    /// 交互式（或通过参数）配置远程访问监听地址与密码，并可选注册常驻服务。
    Setup {
        /// 直接指定监听地址（如 `100.64.0.1` 或 `0.0.0.0:7420`），可重复传入。
        #[arg(long)]
        bind: Vec<String>,
        /// 直接指定访问密码（不传则交互输入）。
        #[arg(long)]
        password: Option<String>,
        /// 不提示安装/启动常驻系统服务。
        #[arg(long)]
        no_service: bool,
    },
    /// 检查远程访问配置、监听连通性与系统常驻状态。
    Status,
    /// 生成一次性配对链接（5 分钟有效、用后即焚）。
    Pair {
        /// 可选设备备注名。
        #[arg(long)]
        device: Option<String>,
    },
    /// 列出所有已登录的 Web 设备会话。
    Devices,
    /// 撤销指定 Web 设备会话或全部会话。
    Revoke {
        /// 要撤销的会话 ID。
        session_id: Option<String>,
        /// 撤销全部已登录设备。
        #[arg(long)]
        all: bool,
    },
}

pub(crate) fn run(command: RemoteCommand) -> Result<(), CliError> {
    if let Err(error) = paths::reject_known_legacy_operator_envs() {
        return Err(CliError::user(error));
    }
    berth_core::instance::set(match paths::env_var("INSTANCE").as_deref() {
        Some("dev") => BuildInstance::Dev,
        _ => BuildInstance::Release,
    });
    let data_dir =
        paths::resolve_effective_data_dir(&default_data_dir(berth_core::instance::current()));
    std::env::set_var("BERTH_DATA_DIR", &data_dir);

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| CliError::user(format!("tokio runtime: {e}")))?;

    runtime.block_on(async move {
        let db = berth_core::db::open(&data_dir, env!("CARGO_PKG_VERSION"))
            .await
            .map_err(|e| CliError::user(format!("open database: {e}")))?;
        match command {
            RemoteCommand::Setup {
                bind,
                password,
                no_service,
            } => run_setup(&db, bind, password, no_service).await,
            RemoteCommand::Status => run_status(&db).await,
            RemoteCommand::Pair { device } => run_pair(&db, device).await,
            RemoteCommand::Devices => run_devices(&db).await,
            RemoteCommand::Revoke { session_id, all } => run_revoke(&db, session_id, all).await,
        }
    })
}

async fn run_setup(
    db: &berth_core::db::AppDatabase,
    bind: Vec<String>,
    password: Option<String>,
    no_service: bool,
) -> Result<(), CliError> {
    let conn = &db.conn;
    let mut settings = listen::load(conn)
        .await
        .map_err(|e| CliError::user(e.message))?;

    let addresses = if !bind.is_empty() {
        for addr in &bind {
            if parse_address(addr).is_none() {
                return Err(CliError::user(format!("Invalid bind address: {addr}")));
            }
        }
        bind
    } else {
        let interfaces = enumerate_interfaces();
        println!("Available network interfaces:");
        for (idx, iface) in interfaces.iter().enumerate() {
            let tag = match iface.kind {
                InterfaceKind::Tailscale => "Tailscale",
                InterfaceKind::Lan => "LAN",
                InterfaceKind::All => "All",
            };
            println!("  [{}] [{}] {} ({})", idx + 1, tag, iface.ip, iface.name);
        }
        let default_choice = if interfaces.is_empty() {
            "0.0.0.0".to_owned()
        } else {
            interfaces[0].ip.clone()
        };
        let input = prompt(&format!(
            "Select interface number or enter ip[:port] [default: 1 ({default_choice})]: "
        ))?;
        let trimmed = input.trim();
        let chosen = if trimmed.is_empty() {
            default_choice
        } else if let Ok(index) = trimmed.parse::<usize>() {
            interfaces
                .get(index.saturating_sub(1))
                .map(|i| i.ip.clone())
                .ok_or_else(|| CliError::user("Selection out of range"))?
        } else {
            if parse_address(trimmed).is_none() {
                return Err(CliError::user(format!("Invalid address: {trimmed}")));
            }
            trimmed.to_owned()
        };
        vec![chosen]
    };

    let next_password = match password {
        Some(pw) => {
            if pw.trim().is_empty() {
                return Err(CliError::user("Password cannot be empty"));
            }
            Some(pw)
        }
        None => {
            let existing = listen::has_password()
                .await
                .map_err(|e| CliError::user(e.message))?;
            let label = if existing {
                "Remote access password (leave empty to keep existing): "
            } else {
                "Remote access password: "
            };
            let entered = prompt_password(label)?;
            if entered.is_empty() {
                if !existing {
                    return Err(CliError::user("Password is required"));
                }
                None
            } else {
                Some(entered)
            }
        }
    };

    if let Some(pw) = next_password {
        listen::set_password(Some(pw))
            .await
            .map_err(|e| CliError::user(e.message))?;
    }

    settings.enabled = true;
    settings.addresses = addresses;
    listen::save_settings(conn, &settings)
        .await
        .map_err(|e| CliError::user(e.message))?;

    let listening: Vec<String> = settings
        .addresses
        .iter()
        .filter_map(|a| parse_address(a).map(|s| s.to_string()))
        .collect();
    let tls_enabled = !settings.cert_path.is_empty() && !settings.key_path.is_empty();
    let urls = build_access_urls(&listening, &[], tls_enabled);

    println!("\nRemote access configured:");
    for url in &urls {
        println!("  {url}");
    }
    if !tls_enabled
        && listening
            .iter()
            .filter_map(|a| a.parse::<SocketAddr>().ok())
            .any(|a| listen::is_public_or_wildcard(&a))
    {
        println!("  Warning: listening on wildcard/public address without TLS (HTTP).");
    }

    if !no_service {
        let answer = prompt("\nInstall and start background service (`berth service install`)? [Y/n]: ")?;
        let trimmed = answer.trim().to_ascii_lowercase();
        if trimmed.is_empty() || trimmed == "y" || trimmed == "yes" {
            crate::service::install()?;
        }
    }

    Ok(())
}

async fn run_status(db: &berth_core::db::AppDatabase) -> Result<(), CliError> {
    let conn = &db.conn;
    let settings = listen::load(conn)
        .await
        .map_err(|e| CliError::user(e.message))?;
    let has_pw = listen::has_password()
        .await
        .map_err(|e| CliError::user(e.message))?;
    let sessions = listen::list_sessions(conn)
        .await
        .map_err(|e| CliError::user(e.message))?;
    let tls_enabled = !settings.cert_path.is_empty() && !settings.key_path.is_empty();

    println!("Enabled:      {}", settings.enabled);
    println!("Password:     {}", if has_pw { "set" } else { "unset" });
    println!("Protocol:     {}", if tls_enabled { "HTTPS" } else { "HTTP" });
    println!("Default port: {}", listen::default_port());
    println!("Sessions:     {} active", sessions.len());

    if settings.addresses.is_empty() {
        println!("Addresses:    (none)");
    } else {
        println!("Addresses:");
        for raw in &settings.addresses {
            if let Some(addr) = parse_address(raw) {
                let probe_addr = if addr.ip().is_unspecified() {
                    SocketAddr::from(([127, 0, 0, 1], addr.port()))
                } else {
                    addr
                };
                let reachable =
                    TcpStream::connect_timeout(&probe_addr, Duration::from_millis(400)).is_ok();
                let scheme = if tls_enabled { "https" } else { "http" };
                println!(
                    "  {scheme}://{addr}/  [{}]",
                    if reachable { "listening" } else { "not reachable" }
                );
            } else {
                println!("  {raw}  [invalid]");
            }
        }
    }

    if let Some(linger) = crate::service::check_linger_enabled() {
        println!(
            "User linger:  {}",
            if linger {
                "enabled"
            } else {
                "disabled (run `sudo loginctl enable-linger $USER`)"
            }
        );
    }
    Ok(())
}

async fn run_pair(
    db: &berth_core::db::AppDatabase,
    device: Option<String>,
) -> Result<(), CliError> {
    let conn = &db.conn;
    let settings: RemoteAccessSettings = listen::load(conn)
        .await
        .map_err(|e| CliError::user(e.message))?;
    if !settings.enabled || settings.addresses.is_empty() {
        return Err(CliError::user(
            "Remote access is not configured. Run `berth remote setup` first.",
        ));
    }
    let listening: Vec<String> = settings
        .addresses
        .iter()
        .filter_map(|a| parse_address(a).map(|s| s.to_string()))
        .collect();
    let tls_enabled = !settings.cert_path.is_empty() && !settings.key_path.is_empty();
    let base_urls = build_access_urls(&listening, &[], tls_enabled);
    let pairing = listen::create_pairing(conn, device, &base_urls)
        .await
        .map_err(|e| CliError::user(e.message))?;

    println!("One-time pairing link (valid for 5 minutes, single use):");
    for url in &pairing.urls {
        println!("  {url}");
    }
    println!("Expires at: {}", pairing.expires_at);
    Ok(())
}

async fn run_devices(db: &berth_core::db::AppDatabase) -> Result<(), CliError> {
    let conn = &db.conn;
    let sessions = listen::list_sessions(conn)
        .await
        .map_err(|e| CliError::user(e.message))?;
    if sessions.is_empty() {
        println!("No active web sessions.");
        return Ok(());
    }
    println!("{:<38} {:<22} {:<16} LAST ACTIVE", "SESSION ID", "DEVICE", "IP");
    for s in sessions {
        println!(
            "{:<38} {:<22} {:<16} {}",
            s.id, s.device_name, s.remote_ip, s.last_active_at
        );
    }
    Ok(())
}

async fn run_revoke(
    db: &berth_core::db::AppDatabase,
    session_id: Option<String>,
    all: bool,
) -> Result<(), CliError> {
    let conn = &db.conn;
    if all {
        let count = listen::revoke_all_sessions(conn)
            .await
            .map_err(|e| CliError::user(e.message))?;
        println!("Revoked {count} session(s).");
        return Ok(());
    }
    let Some(id) = session_id else {
        return Err(CliError::user(
            "Specify a <session_id> or pass `--all` to revoke all sessions.",
        ));
    };
    let removed = listen::revoke_session(conn, &id)
        .await
        .map_err(|e| CliError::user(e.message))?;
    if removed {
        println!("Revoked session {id}.");
    } else {
        println!("Session {id} not found.");
    }
    Ok(())
}

fn prompt(message: &str) -> Result<String, CliError> {
    print!("{message}");
    io::stdout()
        .flush()
        .map_err(|e| CliError::user(format!("stdout flush: {e}")))?;
    let mut line = String::new();
    io::stdin()
        .read_line(&mut line)
        .map_err(|e| CliError::user(format!("stdin read: {e}")))?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

#[cfg(unix)]
fn prompt_password(message: &str) -> Result<String, CliError> {
    use std::os::fd::AsRawFd;

    print!("{message}");
    io::stdout()
        .flush()
        .map_err(|e| CliError::user(format!("stdout flush: {e}")))?;

    let fd = io::stdin().as_raw_fd();
    let mut term = std::mem::MaybeUninit::<libc::termios>::uninit();
    // SAFETY: 仅在标准输入为 TTY 时临时关闭 ECHO，读完立即恢复。
    let is_tty = unsafe { libc::tcgetattr(fd, term.as_mut_ptr()) } == 0;
    let orig = if is_tty {
        let orig = unsafe { term.assume_init() };
        let mut no_echo = orig;
        no_echo.c_lflag &= !libc::ECHO;
        unsafe {
            libc::tcsetattr(fd, libc::TCSANOW, &no_echo);
        }
        Some(orig)
    } else {
        None
    };

    let mut line = String::new();
    let read_res = io::stdin().read_line(&mut line);

    if let Some(orig) = orig {
        unsafe {
            libc::tcsetattr(fd, libc::TCSANOW, &orig);
        }
        println!();
    }

    read_res.map_err(|e| CliError::user(format!("stdin read: {e}")))?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

#[cfg(not(unix))]
fn prompt_password(message: &str) -> Result<String, CliError> {
    prompt(message)
}
