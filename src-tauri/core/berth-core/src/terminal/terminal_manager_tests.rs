use super::super::remote::{agent_title, readable_terminal_title, resolve_process_name};
use super::super::snapshot::{
    normalize_snapshot_line_endings_for_xterm, runtime_sequence_is_snapshot_covered,
    terminal_sequence_from_runtime,
};
use super::{inventory_event, CreateTerminalRequest, TerminalError, TerminalSessionManager};
#[cfg(unix)]
use crate::terminal::error::TerminalErrorCode;
#[cfg(unix)]
use crate::terminal::manager::lifecycle::SubscriberHandle;
use crate::terminal::manager::lifecycle::{
    cleanup_temp_files, sync_runtime_index, LiveTerminal, TerminalTarget,
};
#[cfg(unix)]
use crate::terminal::manager::TerminalOperationError;
#[cfg(unix)]
use crate::terminal::protocol::SubscriberControl;
use std::env;
#[cfg(unix)]
use std::sync::Arc;
#[cfg(unix)]
use std::time::Duration;
#[cfg(unix)]
use berth_term_proto::{
    encode_frame, FrameDecoder, HandshakeRequest, PaneRespawnRequest, PaneTargetRef, Request,
    Response,
};
#[cfg(unix)]
use berth_term_sdk::berth::PaneProcessState;
use berth_term_sdk::berth::{default_endpoint_path, PaneId, RuntimeBinding, Terminal};
#[cfg(unix)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(unix)]
use tokio::net::UnixStream;
#[cfg(unix)]
use tokio_util::sync::CancellationToken;

#[test]
fn readable_terminal_title_prefers_shell_and_cwd_over_uuid_window_name() {
    assert_eq!(
        readable_terminal_title(
            "123e4567-e89b-12d3-a456-426614174000",
            Some("123e4567-e89b-12d3-a456-426614174000"),
            "/bin/zsh",
            "/workspace/demo-app",
            Some("/bin/zsh"),
        ),
        "zsh · demo-app"
    );
    assert_eq!(
        readable_terminal_title(
            "123e4567-e89b-12d3-a456-426614174000",
            Some("logs"),
            "/bin/zsh",
            "/tmp",
            None,
        ),
        "logs"
    );
}

#[test]
fn agent_title_keeps_task_name_and_drops_shell_prompt() {
    assert_eq!(agent_title(Some("✳ 修复登录: 超时")), Some("✳ 修复登录: 超时"));
    assert_eq!(agent_title(Some("me@host: ~/demo")), None);
    assert_eq!(agent_title(Some(" ")), None);
    assert_eq!(agent_title(None), None);
}

#[test]
fn resolve_process_name_detects_agent_launch_scripts() {
    let launch = |script: &str| {
        vec![
            "/opt/berth/berth-cli".to_string(),
            "tools".to_string(),
            "launch".to_string(),
            script.to_string(),
            "--berth-launch-inputs".to_string(),
            "{}".to_string(),
        ]
    };
    // 名字来自插件 tool.json 的 identity.name；这里没有安装该插件，回落工具 id。
    let demo_cmd = launch("/home/user/.berth/tools/berth-test-no-such-agent/launch.js");
    assert_eq!(
        resolve_process_name(Some(&demo_cmd), "/bin/bash"),
        "berth-test-no-such-agent"
    );

    let plain_py = vec![
        "python3".to_string(),
        "server.py".to_string(),
    ];
    assert_eq!(resolve_process_name(Some(&plain_py), "/bin/bash"), "server.py");

    let plain_sh = vec!["/bin/bash".to_string()];
    assert_eq!(resolve_process_name(Some(&plain_sh), "/bin/bash"), "bash");
}
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static ENV_LOCK: Mutex<()> = Mutex::new(());

/// 这个锁只用来串行化环境变量，一个用例 panic 不该让后面每个拿锁的用例都变成 PoisonError。
fn env_lock() -> std::sync::MutexGuard<'static, ()> {
    ENV_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
const GENERATION_GUARD: &str = "sdk.pane.generation_guard";

#[test]
fn terminal_owned_temp_paths_clean_files_and_directories() {
    let root = tempfile::tempdir().expect("temp root");
    let file = root.path().join("owned-file");
    let directory = root.path().join("owned-session");
    std::fs::write(&file, "temporary").expect("write temp file");
    std::fs::create_dir(&directory).expect("create temp directory");
    std::fs::write(directory.join("secret.json"), "temporary").expect("write nested file");

    let mut paths = vec![file.clone(), directory.clone()];
    cleanup_temp_files(&mut paths);

    assert!(paths.is_empty());
    assert!(!file.exists());
    assert!(!directory.exists());
}

#[test]
fn terminal_output_sequence_is_converted_to_berth_stream_sequence() {
    assert_eq!(terminal_sequence_from_runtime(0), 1);
    assert_eq!(terminal_sequence_from_runtime(41), 42);
}

#[test]
fn snapshot_watermark_keeps_the_first_post_snapshot_event() {
    let snapshot_watermark = 7;
    assert!(runtime_sequence_is_snapshot_covered(6, snapshot_watermark));
    assert!(!runtime_sequence_is_snapshot_covered(7, snapshot_watermark));
    assert_eq!(terminal_sequence_from_runtime(snapshot_watermark), 8);
}

#[test]
fn terminal_snapshot_rows_are_normalized_for_xterm() {
    let snapshot = b"first\nsecond\n\x1b[32mthird\x1b[0m\n".to_vec();

    assert_eq!(
        normalize_snapshot_line_endings_for_xterm(snapshot),
        b"first\r\nsecond\r\n\x1b[32mthird\x1b[0m\r\n"
    );
}

#[test]
fn terminal_snapshot_normalization_preserves_existing_crlf() {
    let snapshot = b"first\r\nsecond\nthird\r\n".to_vec();

    assert_eq!(
        normalize_snapshot_line_endings_for_xterm(snapshot),
        b"first\r\nsecond\r\nthird\r\n"
    );
}

struct EnvironmentGuard {
    tmpdir: Option<std::ffi::OsString>,
    terminald: Option<std::ffi::OsString>,
}

impl EnvironmentGuard {
    fn set(tmpdir: &std::path::Path, terminald: PathBuf) -> Self {
        let guard = Self {
            tmpdir: env::var_os("BERTH_TMPDIR"),
            terminald: env::var_os("BERTH_TERMINALD_PATH"),
        };
        env::set_var("BERTH_TMPDIR", tmpdir);
        env::set_var("BERTH_TERMINALD_PATH", terminald);
        guard
    }
}

impl Drop for EnvironmentGuard {
    fn drop(&mut self) {
        match self.tmpdir.take() {
            Some(value) => env::set_var("BERTH_TMPDIR", value),
            None => env::remove_var("BERTH_TMPDIR"),
        }
        match self.terminald.take() {
            Some(value) => env::set_var("BERTH_TERMINALD_PATH", value),
            None => env::remove_var("BERTH_TERMINALD_PATH"),
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn fallible_list_distinguishes_unavailable_runtime_from_empty_inventory() {
    let _lock = env_lock();
    let temp = tempfile::tempdir().expect("tempdir");
    let _env = EnvironmentGuard::set(temp.path(), temp.path().join("missing-terminald"));
    let manager = TerminalSessionManager::new();

    assert!(matches!(
        manager.try_list().await,
        Err(TerminalError::RuntimeUnavailable(_))
    ));
    assert!(manager.list().await.is_empty());
}

#[test]
fn missing_session_is_a_stale_terminal_target() {
    let error = super::terminal_error_from_sdk(
        berth_term_sdk::berth::TerminalError::protocol(
            berth_term_sdk::berth::ProtocolError::SessionNotFound("synthetic-session".into()),
        ),
        Some("synthetic-terminal"),
    );
    assert!(matches!(error, TerminalError::NotFound(id) if id == "synthetic-terminal"));
}

/// 创建 / 扫描时 pane 已消失（进程秒退）是「已退出」，不是「运行时不可达」；
/// 只有 Transport 错误才表示 daemon 连不上。
#[test]
fn missing_pane_without_id_is_exited_not_runtime_unavailable() {
    let pane_gone = || {
        berth_term_sdk::berth::TerminalError::from(
            berth_term_proto::TerminalError::PaneNotFound {
                session_name: berth_term_proto::SessionName::new("berth-terminal-gone")
                    .expect("valid session"),
                pane_id: berth_term_proto::PaneId::new(7),
            },
        )
    };
    assert!(matches!(
        super::terminal_error_from_sdk(pane_gone(), None),
        TerminalError::Exited(_)
    ));
    assert!(matches!(
        super::terminal_error_from_sdk(pane_gone(), Some("synthetic-terminal")),
        TerminalError::NotFound(id) if id == "synthetic-terminal"
    ));
}

/// 进程秒退时创建路径读详情会撞上绑定失效，应报「已退出」而非「实例过期」；
/// daemon 换实例仍是过期。
#[test]
fn create_reports_immediate_exit_instead_of_expired_instance() {
    let invalid = |reason| {
        berth_term_sdk::berth::TerminalError::protocol(
            berth_term_sdk::berth::ProtocolError::PaneBindingInvalid { reason },
        )
    };
    use berth_term_sdk::berth::PaneBindingFailure;
    for reason in [PaneBindingFailure::StalePane, PaneBindingFailure::StaleGeneration] {
        assert!(matches!(
            super::create_error_from_sdk(invalid(reason)),
            TerminalError::Exited(_)
        ));
    }
    assert!(matches!(
        super::create_error_from_sdk(invalid(PaneBindingFailure::StaleDaemon)),
        TerminalError::InstanceExpired(_)
    ));
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn current_binding_distinguishes_missing_daemon_from_missing_target() {
    let root = tempfile::tempdir().expect("isolated socket root");
    let manager = TerminalSessionManager::with_test_endpoint(root.path().join("absent.sock"));
    assert!(matches!(
        manager.current_binding("synthetic-terminal").await,
        Err(TerminalError::RuntimeUnavailable(_))
    ));
}

/// daemon 不可达时 attach / snapshot 也不能报「终端不存在」，否则 GUI 会把标签当失效清掉。
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn resolve_keeps_missing_daemon_distinct_from_missing_terminal() {
    let root = tempfile::tempdir().expect("isolated socket root");
    let manager = TerminalSessionManager::with_test_endpoint(root.path().join("absent.sock"));
    assert!(matches!(
        manager.attach("synthetic-terminal", "view").await,
        Err(TerminalError::RuntimeUnavailable(_))
    ));
    assert!(matches!(
        manager.snapshot("synthetic-terminal").await,
        Err(TerminalError::RuntimeUnavailable(_))
    ));
}

fn terminal_request(cwd: &std::path::Path, terminal_id: &str) -> CreateTerminalRequest {
    CreateTerminalRequest {
        terminal_id: Some(terminal_id.to_string()),
        cwd: cwd.to_string_lossy().into_owned(),
        shell: Some("/bin/sh".to_string()),
        initial_command: None,
        executable: None,
        args: Vec::new(),
        folder_id: Some(1),
        rows: 24,
        cols: 80,
        client_id: Some("test-window".to_string()),
        extra_env: None,
        temp_files: Vec::new(),
        keep_on_failed_exit: false,
    }
}

async fn project_manager(root: &Path) -> TerminalSessionManager {
    use berth_project_core::instance::DataInstance;
    use berth_project_core::open::open_or_upgrade;
    use berth_project_core::service::folder_service;

    let instance = DataInstance::create_if_missing(root.join("catalog"), "berth.db");
    let (conn, state) = open_or_upgrade(&instance).await;
    assert!(state.is_ready(), "synthetic project database: {state:?}");
    let conn = conn.expect("ready database");
    let folder = folder_service::add_folder(&conn, &root.to_string_lossy())
        .await
        .expect("seed project");
    assert_eq!(folder.id, 1, "synthetic catalog has one project");
    let manager = TerminalSessionManager::new();
    manager
        .configure_project_database(&instance, conn, Ok(root.join("gui.sock")))
        .expect("bind project database");
    manager
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn launch_environment_invalid_gui_endpoint_rejects_create_without_starting_daemon() {
    use berth_project_core::instance::DataInstance;
    use berth_project_core::open::open_or_upgrade;

    let root = tempfile::tempdir().expect("synthetic instance root");
    let instance = DataInstance::create_if_missing(root.path().join("data"), "berth.db");
    let (conn, state) = open_or_upgrade(&instance).await;
    assert!(state.is_ready());
    let manager = TerminalSessionManager::with_test_endpoint(root.path().join("absent.sock"));
    manager
        .configure_project_database(
            &instance,
            conn.expect("isolated database"),
            Err("synthetic invalid GUI endpoint".to_owned()),
        )
        .expect("endpoint failure must not fail host initialization");
    let error = manager
        .create(terminal_request(root.path(), "invalid-environment"))
        .await
        .expect_err("invalid instance environment must reject creation");
    assert!(matches!(error, TerminalError::SpawnFailed(message) if message == "synthetic invalid GUI endpoint"));
    // 拒绝发生在连接 daemon 之前：测试 endpoint 上没有 daemon 起来。
    assert!(!root.path().join("absent.sock").exists());
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn gui_project_owner_rejects_cloned_catalog_on_shared_daemon() {
    use sea_orm::ConnectionTrait;
    use berth_project_core::instance::DataInstance;
    use berth_project_core::open::open_or_upgrade;
    use berth_project_core::service::catalog::{list_catalog, CatalogScope};
    use berth_project_core::service::folder_service;

    let _env_lock = env_lock();
    let root = tempfile::tempdir().expect("synthetic instance root");
    let daemon = super::super::runtime::resolve_terminald_binary()
        .expect("owner regression requires the test berth-cli binary");
    let _environment = EnvironmentGuard::set(root.path(), daemon);
    let instance = DataInstance::create_if_missing(root.path().join("owner"), "berth.db");
    let (conn, state) = open_or_upgrade(&instance).await;
    assert!(state.is_ready(), "owner database: {state:?}");
    let conn = conn.expect("owner database");
    let folder = folder_service::add_folder(&conn, &root.path().to_string_lossy())
        .await
        .expect("seed owner project");
    conn.execute_unprepared("PRAGMA wal_checkpoint(TRUNCATE)")
        .await
        .expect("checkpoint before cloning");
    conn.close()
        .await
        .expect("close owner database before cloning");

    // 真正克隆合成库：folder.id、运行 UUID 与 cwd 相同，仅 DB 完整路径不同。
    let cloned_instance = DataInstance::create_if_missing(root.path().join("clone"), "berth.db");
    std::fs::create_dir_all(cloned_instance.data_dir()).expect("clone directory");
    std::fs::copy(instance.db_path(), cloned_instance.db_path()).expect("clone synthetic DB");
    let (conn, state) = open_or_upgrade(&instance).await;
    assert!(state.is_ready());
    let conn = conn.expect("reopen owner database");
    let (cloned_conn, state) = open_or_upgrade(&cloned_instance).await;
    assert!(state.is_ready());
    let cloned_conn = cloned_conn.expect("cloned database");
    let owner_catalog = list_catalog(&conn, CatalogScope::All)
        .await
        .expect("owner catalog");
    let clone_catalog = list_catalog(&cloned_conn, CatalogScope::All)
        .await
        .expect("clone catalog");
    assert_eq!(owner_catalog[0].id, clone_catalog[0].id);
    assert_eq!(owner_catalog[0].path, clone_catalog[0].path);
    assert_eq!(
        owner_catalog[0].project_runtime_id,
        clone_catalog[0].project_runtime_id
    );

    let manager = TerminalSessionManager::new();
    manager
        .configure_project_database(&instance, conn.clone(), Ok(root.path().join("gui.sock")))
        .expect("owner manager");
    let clone_manager = TerminalSessionManager::new();
    clone_manager
        .configure_project_database(
            &cloned_instance,
            cloned_conn,
            Ok(root.path().join("clone-gui.sock")),
        )
        .expect("clone manager");
    let mut request = terminal_request(root.path(), "same-terminal-id");
    request.folder_id = Some(folder.id);
    manager.create(request).await.expect("owner terminal");
    let original = manager
        .current_binding("same-terminal-id")
        .await
        .expect("owner binding");
    assert!(clone_manager
        .try_list()
        .await
        .expect("clone inventory")
        .is_empty());
    assert!(matches!(
        clone_manager.current_binding("same-terminal-id").await,
        Err(TerminalError::NotFound(_))
    ));

    // 路径别名使用同一个 namespace，不以调用方提供的目录拼写分叉。
    let alias = root.path().join("owner-alias");
    std::os::unix::fs::symlink(instance.data_dir(), &alias).expect("synthetic DB alias");
    let alias_manager = TerminalSessionManager::new();
    alias_manager
        .configure_project_database(
            &DataInstance::existing_only(&alias, "berth.db"),
            conn,
            Ok(root.path().join("gui.sock")),
        )
        .expect("alias manager");
    assert_eq!(
        alias_manager
            .current_binding("same-terminal-id")
            .await
            .unwrap(),
        original
    );

    let mut request = terminal_request(root.path(), "same-terminal-id");
    request.folder_id = Some(folder.id);
    clone_manager
        .create(request)
        .await
        .expect("independent clone terminal");
    let cloned = clone_manager
        .current_binding("same-terminal-id")
        .await
        .expect("clone binding");
    assert_ne!(original.session, cloned.session);
    assert_eq!(
        manager.current_binding("same-terminal-id").await.unwrap(),
        original
    );
    clone_manager
        .terminate_and_remove_folder(folder.id)
        .await
        .expect("close clone project");
    assert_eq!(
        manager.current_binding("same-terminal-id").await.unwrap(),
        original
    );
    manager
        .terminate_and_remove_folder(folder.id)
        .await
        .expect("close owner project");
    kill_test_daemon().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn gui_project_owner_keeps_legacy_unresolved_and_never_reuses_or_closes_it() {
    use super::super::model::TerminalOwnership;
    use berth_term_sdk::berth::{EnsureSession, SessionName};

    let _env_lock = env_lock();
    let root = tempfile::tempdir().expect("synthetic instance root");
    let daemon = super::super::runtime::resolve_terminald_binary()
        .expect("owner regression requires the test berth-cli binary");
    let _environment = EnvironmentGuard::set(root.path(), daemon.clone());
    let manager = project_manager(root.path()).await;
    let terminal = Terminal::builder()
        .unix_socket(default_endpoint_path().expect("isolated endpoint"))
        .daemon_binary(daemon)
        .connect_or_start()
        .await
        .expect("isolated test daemon");
    let legacy_name = SessionName::new("1").expect("numeric legacy session");
    terminal
        .ensure_session(
            EnsureSession::named(legacy_name.clone())
                .create_or_reuse()
                .detached(true)
                .working_directory(root.path().to_string_lossy().into_owned())
                .window_name("legacy-terminal")
                .argv(vec!["/bin/sh".to_owned()]),
        )
        .await
        .expect("synthetic legacy terminal");
    let descriptor = manager
        .describe("legacy-terminal")
        .await
        .expect("legacy stays visible");
    assert_eq!(descriptor.folder_id, None);
    assert_eq!(descriptor.ownership, TerminalOwnership::LegacyUnresolved);
    assert!(manager.sessions_for_folder(1).await.is_empty());
    assert!(manager.sessions_started_under(root.path()).await.is_empty());
    let legacy_binding = manager
        .current_binding("legacy-terminal")
        .await
        .expect("explicit legacy binding");

    manager
        .create(terminal_request(root.path(), "new-project-terminal"))
        .await
        .expect("new owned project terminal");
    let project_binding = manager
        .current_binding("new-project-terminal")
        .await
        .expect("project binding");
    assert_ne!(project_binding.session, legacy_name);
    assert_eq!(manager.sessions_for_folder(1).await.len(), 1);
    assert_eq!(
        terminal
            .session(legacy_name.clone())
            .await
            .unwrap()
            .windows()
            .await
            .unwrap()
            .len(),
        1
    );

    manager
        .terminate_and_remove_folder(1)
        .await
        .expect("close owned project only");
    assert!(terminal.has_session(legacy_name.clone()).await.unwrap());
    assert_eq!(
        manager.current_binding("legacy-terminal").await.unwrap(),
        legacy_binding
    );
    assert_eq!(
        manager.describe("legacy-terminal").await.unwrap().ownership,
        TerminalOwnership::LegacyUnresolved
    );
    kill_test_daemon().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn gui_duplicate_terminal_ids_are_skipped_without_rebinding() {
    use berth_term_sdk::berth::{EnsureSession, SessionName};

    let _env_lock = env_lock();
    let root = tempfile::tempdir().expect("synthetic instance root");
    let daemon = super::super::runtime::resolve_terminald_binary()
        .expect("duplicate-id regression requires the test berth-cli binary");
    let _environment = EnvironmentGuard::set(root.path(), daemon);
    let manager = project_manager(root.path()).await;
    manager
        .create(terminal_request(root.path(), "duplicate-id"))
        .await
        .expect("project terminal");
    let original = manager
        .current_binding("duplicate-id")
        .await
        .expect("explicit captured binding");
    let terminal = Terminal::builder()
        .unix_socket(default_endpoint_path().expect("isolated endpoint"))
        .connect()
        .await
        .expect("isolated test daemon");
    terminal
        .ensure_session(
            EnsureSession::named(SessionName::new("berth-terminal-independent").unwrap())
                .create_or_reuse()
                .detached(true)
                .working_directory(root.path().to_string_lossy().into_owned())
                .window_name("duplicate-id")
                .argv(vec!["/bin/sh".to_owned()]),
        )
        .await
        .expect("same-named independent window");

    // 重名窗口整组跳过：清单照常返回但不含它，冷启动不建记录，也不换绑已捕获的记录。
    let cold_manager = project_manager(root.path()).await;
    assert!(!cold_manager
        .try_list()
        .await
        .unwrap()
        .iter()
        .any(|descriptor| descriptor.terminal_id == "duplicate-id"));
    assert!(matches!(
        cold_manager.describe("duplicate-id").await,
        Err(TerminalError::NotFound(_))
    ));
    assert!(matches!(
        cold_manager.current_binding("duplicate-id").await,
        Err(TerminalError::NotFound(_))
    ));
    assert!(cold_manager.inner.sessions.lock().unwrap().is_empty());
    assert!(!manager
        .try_list()
        .await
        .unwrap()
        .iter()
        .any(|descriptor| descriptor.terminal_id == "duplicate-id"));
    assert_eq!(
        manager.current_binding("duplicate-id").await.unwrap(),
        original
    );
    kill_test_daemon().await;
}

fn is_test_daemon_binary(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[tokio::test(flavor = "current_thread")]
async fn folder_id_reuses_one_terminal_session_and_folder_close_kills_all_windows() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;

    let first = manager
        .create(terminal_request(socket_root.path(), "terminal-one"))
        .await
        .expect("create first terminal");
    let second = manager
        .create(terminal_request(socket_root.path(), "terminal-two"))
        .await
        .expect("create second terminal");

    assert_eq!(first.folder_id, Some(1));
    assert_eq!(second.folder_id, Some(1));
    let listed = manager.sessions_for_folder(1).await;
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].backend_instance_id, listed[1].backend_instance_id);

    manager
        .terminate("terminal-one")
        .await
        .expect("close one terminal window");
    assert_eq!(manager.sessions_for_folder(1).await.len(), 1);

    kill_test_daemon().await;
    assert!(matches!(
        manager.describe("terminal-two").await,
        Err(TerminalError::NotFound(id)) if id == "terminal-two"
    ));

    let restarted = manager
        .create(terminal_request(socket_root.path(), "terminal-two"))
        .await
        .expect("recreate terminal after daemon loss");
    assert_eq!(restarted.folder_id, Some(1));

    manager
        .terminate_and_remove_folder(1)
        .await
        .expect("close the complete folder session");
    assert!(manager.sessions_for_folder(1).await.is_empty());

    kill_test_daemon().await;
}

/// 升级安装包会换掉守护进程的程序文件：协议没变就继续用它，已有终端不能断。
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "current_thread")]
async fn replacing_the_daemon_binary_keeps_running_terminals() {
    let _env_lock = env_lock();
    let built = env::current_exe()
        .ok()
        .and_then(|current| Some(current.parent()?.parent()?.join("berth")))
        .filter(|path| is_test_daemon_binary(path));
    let Some(built) = built else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    // 与编译产物同盘才能硬链接，不必复制几百 MB。
    let install = tempfile::tempdir_in(built.parent().expect("target dir")).expect("install dir");
    let daemon = install.path().join("berth-cli");
    std::fs::hard_link(&built, &daemon).expect("install daemon");
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon.clone());
    let manager = project_manager(socket_root.path()).await;
    manager
        .create(terminal_request(socket_root.path(), "before-upgrade"))
        .await
        .expect("create terminal before upgrade");

    std::fs::remove_file(&daemon).expect("remove old binary");
    std::fs::hard_link(&built, &daemon).expect("install new binary");
    manager
        .create(terminal_request(socket_root.path(), "after-upgrade"))
        .await
        .expect("create terminal after upgrade");
    let listed = manager.sessions_for_folder(1).await;
    kill_test_daemon().await;

    let mut ids: Vec<_> = listed.iter().map(|terminal| terminal.terminal_id.as_str()).collect();
    ids.sort_unstable();
    assert_eq!(ids, ["after-upgrade", "before-upgrade"]);
}

/// 指定的目录不存在时，界面侧的端点也不能落到各实例共用的临时目录。
#[cfg(unix)]
#[test]
fn missing_tmpdir_never_uses_a_shared_endpoint() {
    let _env_lock = env_lock();
    let temp = tempfile::tempdir().expect("tempdir");
    let missing = temp.path().join("missing");
    let _environment = EnvironmentGuard::set(&missing, temp.path().join("no-daemon"));
    assert!(super::default_endpoint().starts_with(&missing));
}

#[tokio::test(flavor = "current_thread")]
async fn active_pane_inventory_refresh_keeps_snapshot_on_original_binding() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;
    let terminal_id = "active-refresh";

    manager
        .create(terminal_request(socket_root.path(), terminal_id))
        .await
        .expect("create terminal");
    // 会话只认 Agent 自己上报的，换了会话跟着变。
    assert_eq!(manager.describe(terminal_id).await.expect("describe").session_id, None);
    for session in ["s-1", "s-2"] {
        let resolved = manager.resolve_terminal(terminal_id).await.expect("resolve");
        let terminal = manager.connect_terminal(false, Some(terminal_id)).await.expect("connect");
        let pane = super::pane_for_binding(&terminal, &resolved).await.expect("pane");
        pane.set_agent_session(format!("claude {session} 1")).await.expect("report session");
        assert_eq!(manager.describe(terminal_id).await.expect("describe").session_id.as_deref(), Some(session));
    }
    let (descriptor, target, original_binding, sequence) = {
        let sessions = manager.inner.sessions.lock().expect("index lock");
        let record = sessions.get(terminal_id).expect("created record");
        (
            record.descriptor.clone(),
            record.target.clone(),
            record.binding.clone(),
            record.sequence,
        )
    };

    // 模拟 daemon 报告另一个 active pane 后产生的 inventory 候选。候选 pane id 刻意不存在，
    // 生产 snapshot 仍必须使用已捕获的 pane id。
    let mut scanned_descriptor = descriptor;
    scanned_descriptor.title = "active candidate".to_owned();
    let scanned_target = TerminalTarget {
        pane_index: target.pane_index.saturating_add(1),
        ..target
    };
    let scanned_binding = RuntimeBinding::new(
        original_binding.daemon_instance.clone(),
        original_binding.session.clone(),
        PaneId::new(original_binding.pane_id.as_u32().saturating_add(1)),
        original_binding.generation,
    );
    sync_runtime_index(
        &manager.inner,
        &[LiveTerminal {
            session_id: None,
            descriptor: scanned_descriptor,
            target: scanned_target,
            binding: scanned_binding,
            sequence: sequence.saturating_add(1),
        }],
    );

    {
        let sessions = manager.inner.sessions.lock().expect("index lock");
        assert_eq!(
            sessions.get(terminal_id).expect("retained record").binding,
            original_binding
        );
    }

    // 中间版本已有 epoch、却没有原子代际守卫：旧绑定必须明确报不支持，
    // 不能为了让旧测试通过而退回不安全的 pane id 操作。
    let supports_guard = if original_binding.daemon_instance.is_some() {
        test_daemon_supports_generation_guard().await
    } else {
        false
    };
    if original_binding.daemon_instance.is_some() && !supports_guard {
        assert!(matches!(
            manager.snapshot(terminal_id).await,
            Err(TerminalError::SpawnFailed(message))
                if message.contains(GENERATION_GUARD)
                    && !message.contains("daemon.instance=")
        ));
    } else {
        let snapshot = manager.snapshot(terminal_id).await.expect(
            "snapshot must still address the captured pane after inventory sees another active pane",
        );
        assert_eq!(snapshot.terminal_id, terminal_id);
        manager
            .terminate(terminal_id)
            .await
            .expect("close terminal");
    }
    kill_test_daemon().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_folder_terminals_get_distinct_terminal_windows() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;
    let first_cwd = socket_root.path().to_path_buf();
    let second_cwd = first_cwd.clone();

    let first_manager = manager.clone();
    let second_manager = manager.clone();
    let first = tokio::spawn(async move {
        first_manager
            .create(terminal_request(&first_cwd, "concurrent-one"))
            .await
    });
    let second = tokio::spawn(async move {
        second_manager
            .create(terminal_request(&second_cwd, "concurrent-two"))
            .await
    });
    let (first, second) = tokio::join!(first, second);
    first
        .expect("first concurrent terminal task")
        .expect("create first concurrent terminal");
    second
        .expect("second concurrent terminal task")
        .expect("create second concurrent terminal");

    assert_eq!(manager.sessions_for_folder(1).await.len(), 2);

    manager
        .terminate_and_remove_folder(1)
        .await
        .expect("close concurrent folder session");
    kill_test_daemon().await;
}

#[tokio::test(flavor = "current_thread")]
async fn closing_after_window_reindex_resolves_the_bound_pane_first() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;

    manager
        .create(terminal_request(socket_root.path(), "reindex-first"))
        .await
        .expect("create first terminal");
    manager
        .create(terminal_request(socket_root.path(), "reindex-second"))
        .await
        .expect("create second terminal");

    // 关闭第一个窗口会让 daemon 重排第二个窗口。两次关闭之间不扫描 inventory：
    // 第二条记录仍保留原窗口 slot，因此 close 路径必须使用已捕获的 pane id，
    // 不能依赖这个过期 slot。
    manager
        .terminate("reindex-first")
        .await
        .expect("close first terminal");
    manager
        .terminate("reindex-second")
        .await
        .expect("close reindexed terminal");
    assert!(matches!(
        manager.describe("reindex-second").await,
        Err(TerminalError::NotFound(id)) if id == "reindex-second"
    ));

    kill_test_daemon().await;
}

#[tokio::test(flavor = "current_thread")]
async fn restarted_daemon_epoch_rejects_captured_binding_without_rebinding() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let terminal_id = "epoch-restart";

    // E1：捕获 binding 后关闭临时 daemon，期间不扫描 inventory，旧记录保留在索引中。
    let stale_manager = project_manager(socket_root.path()).await;
    stale_manager
        .create(terminal_request(socket_root.path(), terminal_id))
        .await
        .expect("create terminal on first daemon");
    let captured = stale_manager
        .inner
        .sessions
        .lock()
        .expect("index lock")
        .get(terminal_id)
        .expect("captured record")
        .binding
        .clone();
    assert!(captured.daemon_instance.is_some(), "new daemon must advertise an epoch");
    kill_test_daemon().await;

    // E2：同一 endpoint 上重建同名终端，可能复用相同 session/slot/pane id。
    let fresh_manager = project_manager(socket_root.path()).await;
    fresh_manager
        .create(terminal_request(socket_root.path(), terminal_id))
        .await
        .expect("create same-named terminal on restarted daemon");
    let fresh = fresh_manager
        .inner
        .sessions
        .lock()
        .expect("index lock")
        .get(terminal_id)
        .expect("fresh record")
        .binding
        .clone();
    assert_ne!(captured.daemon_instance, fresh.daemon_instance);
    eprintln!(
        "E1 pane={} E2 pane={} (same pane id: {})",
        captured.pane_id.as_u32(),
        fresh.pane_id.as_u32(),
        captured.pane_id == fresh.pane_id
    );

    // 旧 terminal id 必须确定性拒绝，不能接管 E2 的同名终端。执行器在复用前发现缓存连接
    // 已断并重连，因此首次操作就读到 E2 的 epoch，而不是报 RuntimeUnavailable。
    assert!(matches!(
        stale_manager.snapshot(terminal_id).await,
        Err(TerminalError::InstanceExpired(_))
    ));
    assert!(matches!(
        stale_manager.snapshot(terminal_id).await,
        Err(TerminalError::InstanceExpired(_))
    ));
    assert!(matches!(
        stale_manager.terminate(terminal_id).await,
        Err(TerminalError::InstanceExpired(_))
    ));
    // E2 不受旧 binding 影响；仅在测试 daemon 支持代际守卫时验证可操作性。
    // epoch-only 中间版本必须明确拒绝，而不是为旧测试静默降级。
    if test_daemon_supports_generation_guard().await {
        fresh_manager
            .snapshot(terminal_id)
            .await
            .expect("fresh terminal stays addressable");
        fresh_manager
            .terminate(terminal_id)
            .await
            .expect("close fresh terminal");
    } else {
        assert!(matches!(
            fresh_manager.snapshot(terminal_id).await,
            Err(TerminalError::SpawnFailed(message)) if message.contains(GENERATION_GUARD)
        ));
    }
    kill_test_daemon().await;
}

/// 空闲终端没有输出可等，detach 后 worker 也必须立刻退出：远程页面每次重连都会重新 attach，
/// 留下的线程和 termd 连接会一路累积到句柄耗尽（os error 24）。
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn detaching_an_idle_terminal_stops_its_stream_worker() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;
    let terminal_id = "detach-idle";
    let mut request = terminal_request(socket_root.path(), terminal_id);
    request.executable = Some("/bin/sh".to_owned());
    request.args = vec!["-c".to_owned(), "exec sleep 600".to_owned()];
    manager.create(request).await.expect("create terminal");

    let mut attachment = manager.attach(terminal_id, "view").await.expect("attach");
    manager.detach(terminal_id, "view").expect("detach");
    // worker 退出时丢弃发送端，接收端才会读到结束。
    tokio::time::timeout(Duration::from_secs(3), async {
        while attachment.data_rx.recv().await.is_some() {}
    })
    .await
    .expect("idle stream worker exits after detach");

    manager
        .terminate(terminal_id)
        .await
        .expect("close test pane");
    kill_test_daemon().await;
}

/// 切回 tab / 溢出后 resync 时，GUI 用同一个 client id 重新 attach。旧 attachment 的
/// 清理（旧 worker 退出、旧连接的 detach）不能删掉新 attachment 的订阅，否则新连接
/// 收不到输出，下一次 resize / 输入返回 transport_disconnected，终端停在旧画面。
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn reattaching_the_same_client_survives_cleanup_of_the_previous_attachment() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;
    let terminal_id = "reattach-same-client";
    let mut request = terminal_request(socket_root.path(), terminal_id);
    request.executable = Some("/bin/sh".to_owned());
    // 持续输出，模拟正在工作的 Agent。
    request.args = vec![
        "-c".to_owned(),
        "while :; do printf 'TICK\\n'; sleep 0.02; done".to_owned(),
    ];
    manager.create(request).await.expect("create terminal");

    let previous = manager
        .attach(terminal_id, "view")
        .await
        .expect("first attach");
    let mut current = manager
        .attach(terminal_id, "view")
        .await
        .expect("re-attach");
    // 旧连接的转发任务结束时只拆自己这一次 attach。
    manager.detach_attachment(terminal_id, "view", &previous);
    drop(previous);
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert_eq!(
        manager
            .write_attached(terminal_id, "view", 1, b"x")
            .await
            .expect("new attachment still accepts input"),
        1
    );
    let resized = manager
        .resize_attached(terminal_id, "view", 2, 90, 30)
        .await
        .expect("new attachment still accepts resize");
    assert_eq!((resized.cols, resized.rows), (90, 30));
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            while current.data_rx.try_recv().is_ok() {}
            tokio::time::sleep(Duration::from_millis(100)).await;
            if let Some(crate::terminal::protocol::TerminalStreamEvent::Output { .. }) =
                current.data_rx.recv().await
            {
                break;
            }
        }
    })
    .await
    .expect("new attachment keeps receiving live output");

    manager
        .terminate(terminal_id)
        .await
        .expect("close test pane");
    kill_test_daemon().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn attach_snapshot_restores_a_full_screen_app_and_its_modes() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;
    let terminal_id = "full-screen-app";
    let mut request = terminal_request(socket_root.path(), terminal_id);
    request.executable = Some("/bin/sh".to_owned());
    // 像 Cline：先在普通屏留一行，再进入全屏并打开任意鼠标 / SGR / 粘贴包裹 / DECCKM。
    request.args = vec![
        "-c".to_owned(),
        "printf 'NORMAL-LINE\\n'; \
         printf '\\033[?1049h\\033[?1003h\\033[?1006h\\033[?2004h\\033[?1h\\033[5;3HALT-SCREEN'; \
         sleep 30"
            .to_owned(),
    ];
    manager.create(request).await.expect("create terminal");
    tokio::time::sleep(Duration::from_millis(500)).await;

    let attachment = manager.attach(terminal_id, "view").await.expect("attach");
    let ansi = String::from_utf8_lossy(&attachment.snapshot.ansi).into_owned();
    let enter = ansi
        .find("\x1b[?1049h")
        .expect("snapshot enters the alternate screen");
    let normal = ansi.find("NORMAL-LINE").expect("normal screen is kept");
    let alt = ansi
        .find("\x1b[5;1H")
        .expect("alternate rows are placed by row");
    assert!(normal < enter && enter < alt, "{ansi:?}");
    assert!(ansi[alt..].starts_with("\x1b[5;1H  ALT-SCREEN"), "{ansi:?}");
    for mode in ["\x1b[?1003h", "\x1b[?1006h", "\x1b[?2004h", "\x1b[?1h"] {
        assert!(ansi[alt..].contains(mode), "missing {mode:?} in {ansi:?}");
    }

    manager.detach_attachment(terminal_id, "view", &attachment);
    manager
        .terminate(terminal_id)
        .await
        .expect("close test pane");
    kill_test_daemon().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn gui_attach_round_trip_and_detach_preserve_bound_pane() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let endpoint = default_endpoint_path().expect("isolated endpoint");
    eprintln!("isolated round-trip endpoint: {}", endpoint.display());
    let manager = project_manager(socket_root.path()).await;
    let terminal_id = "attach-round-trip";
    let mut request = terminal_request(socket_root.path(), terminal_id);
    request.executable = Some("/bin/sh".to_owned());
    request.args = vec![
        "-c".to_owned(),
        "printf 'T4_READY\\n'; while IFS= read -r input; do printf 'T4_REPLY_%s\\n' \"$input\"; done"
            .to_owned(),
    ];
    manager.create(request).await.expect("create terminal");
    let binding = manager
        .inner
        .sessions
        .lock()
        .expect("index lock")
        .get(terminal_id)
        .expect("created record")
        .binding
        .clone();
    let terminal = Terminal::builder()
        .unix_socket(endpoint)
        .connect()
        .await
        .expect("connect independent client");
    assert_eq!(
        terminal.daemon_instance().await.expect("read daemon epoch"),
        binding.daemon_instance
    );
    eprintln!(
        "round-trip daemon: epoch={}, generation_guard={}",
        binding.daemon_instance.is_some(),
        test_daemon_supports_generation_guard().await
    );
    let pane = terminal
        .pane_by_id(binding.session.clone(), binding.pane_id)
        .await
        .expect("resolve same pane from independent client");

    // 等到测试进程已经输出，再验证首次 snapshot，不依赖 shell 启动时序。
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if pane
                .snapshot()
                .await
                .expect("initial pane snapshot")
                .visible_text()
                .contains("T4_READY")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("test process becomes ready");

    for (client_id, input) in [("first-view", "FIRST"), ("reopened-view", "SECOND")] {
        let mut attachment = manager
            .attach(terminal_id, client_id)
            .await
            .expect("attach view");
        assert!(String::from_utf8_lossy(&attachment.snapshot.ansi).contains("T4_READY"));
        if input == "SECOND" {
            assert!(String::from_utf8_lossy(&attachment.snapshot.ansi)
                .contains("T4_REPLY_DETACHED_FIRST"));
        }
        assert_eq!(
            manager
                .write_attached(terminal_id, client_id, 1, format!("{input}\n").as_bytes())
                .await
                .expect("write attached input"),
            1
        );
        let expected = format!("T4_REPLY_{input}");
        let mut output = Vec::new();
        let mut sequence = attachment.snapshot.sequence;
        tokio::time::timeout(Duration::from_secs(3), async {
            while !String::from_utf8_lossy(&output).contains(&expected) {
                let event = attachment.data_rx.recv().await.expect("live output event");
                if let crate::terminal::protocol::TerminalStreamEvent::Output {
                    sequence: next,
                    data,
                    ..
                } = event
                {
                    assert!(next > sequence, "output follows the snapshot boundary");
                    sequence = next;
                    output.extend(data);
                }
            }
        })
        .await
        .expect("attached input produces live process output");
        let resized = manager
            .resize_attached(terminal_id, client_id, 2, 96, 30)
            .await
            .expect("resize attached pane");
        assert_eq!((resized.cols, resized.rows), (96, 30));
        manager.detach(terminal_id, client_id).expect("detach view");
        drop(attachment);

        // GUI 释放订阅后，独立客户端仍能操作原 pane，重连也能读到这段输出。
        pane.send_text(format!("DETACHED_{input}\n"))
            .await
            .expect("independent client writes after GUI detach");
        let expected = format!("T4_REPLY_DETACHED_{input}");
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if pane
                    .snapshot()
                    .await
                    .expect("snapshot after detach")
                    .visible_text()
                    .contains(&expected)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("detached pane still executes input");
        let info = pane
            .info()
            .await
            .expect("pane survives detach")
            .panes
            .remove(0);
        assert_eq!(info.id, binding.pane_id);
        assert_eq!(info.generation, binding.generation);
        assert!(matches!(info.process, PaneProcessState::Running { .. }));
    }
    assert_eq!(
        manager
            .inner
            .sessions
            .lock()
            .expect("index lock")
            .get(terminal_id)
            .expect("record survives detach")
            .binding,
        binding
    );
    manager
        .terminate(terminal_id)
        .await
        .expect("close test pane");
    kill_test_daemon().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn respawned_pane_rejects_stale_gui_operations_without_touching_new_process() {
    let _env_lock = env_lock();
    let daemon = env::var_os("BERTH_TERMINALD_PATH")
        .map(PathBuf::from)
        .filter(|path| is_test_daemon_binary(path))
        .or_else(|| {
            let current = env::current_exe().ok()?;
            let debug_dir = current.parent()?.parent()?;
            let candidate = debug_dir.join("berth");
            is_test_daemon_binary(&candidate).then_some(candidate)
        });
    let Some(daemon) = daemon else {
        eprintln!("skipping terminal integration test: berth-cli is not built");
        return;
    };
    let socket_root = tempfile::tempdir().expect("socket root");
    let _environment = EnvironmentGuard::set(socket_root.path(), daemon);
    let manager = project_manager(socket_root.path()).await;
    let terminal_id = "respawned-pane";
    let client_id = "resize-client";
    manager
        .create(terminal_request(socket_root.path(), terminal_id))
        .await
        .expect("create terminal");
    assert!(test_daemon_supports_generation_guard().await);
    let binding = manager
        .inner
        .sessions
        .lock()
        .expect("index lock")
        .get(terminal_id)
        .expect("created record")
        .binding
        .clone();
    assert!(binding.daemon_instance.is_some());
    let mut attachment = manager
        .attach(terminal_id, "stream-client")
        .await
        .expect("attach before respawn");

    // 单独注册 resize 客户端（仅驱动命令队列，不跑输出流），避免输出流退出与 resize 代际断言竞争。
    let resolved_for_resize = manager
        .resolve_terminal(terminal_id)
        .await
        .expect("resolve resize client");
    let resize_terminal = manager
        .connect_terminal(false, Some(terminal_id))
        .await
        .expect("connect resize client");
    let resize_pane = super::super::binding::pane_for_binding(&resize_terminal, &resolved_for_resize)
        .await
        .expect("bind resize pane");
    let (control_tx, _) = tokio::sync::watch::channel(SubscriberControl::Attached { sequence: 0 });
    let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
    // 不跑输出流：ResizeAck 发往已丢弃接收端的通道，发送失败被忽略。
    let (resize_data_tx, _) = tokio::sync::mpsc::channel(1);
    let resize_stop = Arc::new(CancellationToken::new());
    let resize_pace = crate::terminal::protocol::AttachPace::default();
    let actor_inner = manager.inner.clone();
    let actor_backend = manager.inner.backend_instance_id.clone();
    let actor_stop = resize_stop.clone();
    let actor_pace = resize_pace.clone();
    tokio::spawn(async move {
        let mut accepted = 0u64;
        let mut latest = 0u64;
        loop {
            tokio::select! {
                biased;
                _ = actor_stop.cancelled() => break,
                Some(cmd) = cmd_rx.recv() => {
                    let fatal = super::super::stream::handle_attach_command(
                        cmd,
                        &actor_inner,
                        terminal_id,
                        client_id,
                        &actor_backend,
                        &resize_terminal,
                        &resolved_for_resize,
                        &resize_pane,
                        &actor_pace,
                        &mut accepted,
                        &mut latest,
                        &resize_data_tx,
                    )
                    .await;
                    if fatal {
                        break;
                    }
                }
            }
        }
    });
    manager
        .inner
        .sessions
        .lock()
        .expect("index lock")
        .get_mut(terminal_id)
        .expect("created record")
        .subscribers
        .insert(
            client_id.to_owned(),
            SubscriberHandle {
                stop: resize_stop,
                control_tx,
                pace: resize_pace,
                cmd_tx,
            },
        );

    // 独立协议连接模拟 CLI 在同一个 daemon 内 respawn 已被 GUI 捕获的 PaneId。
    let mut stream = UnixStream::connect(default_endpoint_path().expect("isolated endpoint"))
        .await
        .expect("connect to isolated daemon");
    let mut decoder = FrameDecoder::new();
    assert!(matches!(
        test_protocol_request(
            &mut stream,
            &mut decoder,
            Request::Handshake(HandshakeRequest::current())
        )
        .await,
        Response::Handshake(_)
    ));
    assert!(matches!(
        test_protocol_request(
            &mut stream,
            &mut decoder,
            Request::PaneRespawn(Box::new(PaneRespawnRequest {
                target: PaneTargetRef::by_id(binding.session.clone(), binding.pane_id),
                kill: true,
                start_directory: None,
                environment: None,
                command: Some(vec![
                    "printf 'T4_NEW_GENERATION_MARKER\\n'; exec cat".to_owned()
                ]),
                process_command: None,
                keep_alive_on_exit: None,
            })),
        )
        .await,
        Response::RespawnPane(_)
    ));

    let terminal = Terminal::builder()
        .unix_socket(default_endpoint_path().expect("isolated endpoint"))
        .connect()
        .await
        .expect("connect to new process");
    let pane = terminal
        .pane_by_id(binding.session.clone(), binding.pane_id)
        .await
        .expect("same pane id survives respawn");
    let after_respawn = pane.info().await.expect("new pane info").panes.remove(0);
    assert_eq!(after_respawn.id, binding.pane_id);
    assert!(after_respawn.generation > binding.generation);
    assert!(matches!(
        after_respawn.process,
        PaneProcessState::Running { .. }
    ));

    assert!(matches!(
        manager.snapshot(terminal_id).await,
        Err(TerminalError::InstanceExpired(_))
    ));
    assert!(matches!(
        manager
            .send_text_then_key(terminal_id, "T4_OLD_INPUT_MARKER", "Enter")
            .await,
        Err(TerminalOperationError::Protocol(
            TerminalErrorCode::TerminalInstanceExpired
        ))
    ));
    assert!(matches!(
        manager
            .resize_attached(terminal_id, client_id, 1, 120, 40)
            .await,
        Err(TerminalOperationError::Protocol(
            TerminalErrorCode::TerminalInstanceExpired
        ))
    ));
    assert!(matches!(
        manager.terminate(terminal_id).await,
        Err(TerminalError::InstanceExpired(_))
    ));
    assert!(matches!(
        manager.attach(terminal_id, "late-client").await,
        Err(TerminalError::InstanceExpired(_))
    ));

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if matches!(
                &*attachment.control_rx.borrow_and_update(),
                SubscriberControl::ResyncRequired { .. }
            ) {
                break;
            }
            attachment
                .control_rx
                .changed()
                .await
                .expect("stream worker reports stale binding");
        }
    })
    .await
    .expect("old output stream requests resync");
    while let Ok(event) = attachment.data_rx.try_recv() {
        if let crate::terminal::protocol::TerminalStreamEvent::Output { data, .. } = event {
            assert!(!String::from_utf8_lossy(&data).contains("T4_NEW_GENERATION_MARKER"));
        }
    }

    let snapshot = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let snapshot = pane.snapshot().await.expect("new process snapshot");
            if snapshot.visible_text().contains("T4_NEW_GENERATION_MARKER") {
                break snapshot;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("new process output appears");
    assert!(!snapshot.visible_text().contains("T4_OLD_INPUT_MARKER"));
    let after_rejections = pane
        .info()
        .await
        .expect("new pane remains alive")
        .panes
        .remove(0);
    assert_eq!(after_rejections.id, binding.pane_id);
    assert_eq!(after_rejections.generation, after_respawn.generation);
    assert_eq!(after_rejections.size, after_respawn.size);
    assert!(matches!(
        after_rejections.process,
        PaneProcessState::Running { .. }
    ));
    kill_test_daemon().await;
}

#[cfg(unix)]
async fn test_protocol_request(
    stream: &mut UnixStream,
    decoder: &mut FrameDecoder,
    request: Request,
) -> Response {
    stream
        .write_all(&encode_frame(&request).expect("encode protocol request"))
        .await
        .expect("send protocol request");
    let mut buffer = [0_u8; 8192];
    loop {
        if let Some(response) = decoder.next_frame::<Response>().expect("decode response") {
            return response;
        }
        let read = stream
            .read(&mut buffer)
            .await
            .expect("read protocol response");
        assert_ne!(read, 0, "daemon closed connection before response");
        decoder.push_bytes(&buffer[..read]);
    }
}

async fn test_daemon_supports_generation_guard() -> bool {
    Terminal::builder()
        .unix_socket(default_endpoint_path().expect("isolated test endpoint"))
        .connect()
        .await
        .expect("connect to test daemon")
        .capabilities()
        .await
        .expect("read test daemon capabilities")
        .iter()
        .any(|capability| capability == GENERATION_GUARD)
}

async fn kill_test_daemon() {
    let Ok(endpoint) = default_endpoint_path() else {
        return;
    };
    if let Ok(client) = Terminal::builder().unix_socket(endpoint).connect().await {
        let _ = client.shutdown().await;
    }
}

/// `attach_to_sink`：发给页面的 TV2 输出包。用真实 daemon + 记录型 sink 固定转发行为
/// （合包序号、隐藏停发与切回补同步、ResizeAck 顺序、resync、退出与页面断开）。
#[cfg(unix)]
mod sink_tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;
    use crate::terminal::packet::{
        TerminalPacketSink, LOCAL_OUTPUT_PACKET, LOCAL_RESIZE_ACK_PACKET, LOCAL_RESYNC_PACKET,
        LOCAL_SNAPSHOT_PACKET,
    };
    use crate::terminal::protocol::TerminalSnapshot;

    const CLIENT: &str = "view";
    const WAIT: Duration = Duration::from_secs(3);
    const TICK_SCRIPT: &str = "while :; do echo TICK; sleep 0.02; done";

    struct RecordingSink {
        packets: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
        /// 置 false 模拟页面断开：之后的 `send_packet` 返回 false。
        open: Arc<AtomicBool>,
    }

    impl TerminalPacketSink for RecordingSink {
        async fn send_packet(&mut self, packet: Vec<u8>) -> bool {
            self.open.load(Ordering::SeqCst) && self.packets.send(packet).is_ok()
        }

        fn min_output_interval(&self) -> Duration {
            Duration::from_millis(16)
        }
    }

    #[derive(Debug)]
    struct Packet {
        kind: u8,
        start: u64,
        end: u64,
        payload: Vec<u8>,
    }

    fn decode(packet: &[u8]) -> Packet {
        assert!(
            packet.len() >= 20 && packet[..3] == [b'T', b'V', 2],
            "TV2 header: {packet:?}"
        );
        Packet {
            kind: packet[3],
            start: u64::from_be_bytes(packet[4..12].try_into().expect("start")),
            end: u64::from_be_bytes(packet[12..20].try_into().expect("end")),
            payload: packet[20..].to_vec(),
        }
    }

    #[derive(Debug)]
    enum Received {
        Packet(Packet),
        /// 转发结束：sink 已被丢弃。
        Closed,
        Timeout,
    }

    struct Harness {
        manager: TerminalSessionManager,
        terminal_id: &'static str,
        packets: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
        open: Arc<AtomicBool>,
        snapshot: TerminalSnapshot,
        _environment: EnvironmentGuard,
        _socket_root: tempfile::TempDir,
    }

    impl Harness {
        /// 用 `/bin/sh -c <script>` 建终端并 attach 到记录型 sink；未构建 daemon 时返回 None（跳过）。
        async fn start(terminal_id: &'static str, script: &str) -> Option<Self> {
            let daemon = env::var_os("BERTH_TERMINALD_PATH")
                .map(PathBuf::from)
                .filter(|path| is_test_daemon_binary(path))
                .or_else(|| {
                    let current = env::current_exe().ok()?;
                    let candidate = current.parent()?.parent()?.join("berth");
                    is_test_daemon_binary(&candidate).then_some(candidate)
                });
            let Some(daemon) = daemon else {
                eprintln!("skipping terminal integration test: berth-cli is not built");
                return None;
            };
            let socket_root = tempfile::tempdir().expect("socket root");
            let environment = EnvironmentGuard::set(socket_root.path(), daemon);
            let manager = project_manager(socket_root.path()).await;
            let mut request = terminal_request(socket_root.path(), terminal_id);
            request.executable = Some("/bin/sh".to_owned());
            request.args = vec!["-c".to_owned(), script.to_owned()];
            manager.create(request).await.expect("create terminal");

            let (tx, packets) = tokio::sync::mpsc::unbounded_channel();
            let open = Arc::new(AtomicBool::new(true));
            let sink = RecordingSink {
                packets: tx,
                open: open.clone(),
            };
            let snapshot = manager
                .attach_to_sink(terminal_id.to_owned(), CLIENT.to_owned(), sink)
                .await
                .expect("attach to sink");
            Some(Self {
                manager,
                terminal_id,
                packets,
                open,
                snapshot,
                _environment: environment,
                _socket_root: socket_root,
            })
        }

        async fn recv(&mut self, within: Duration) -> Received {
            match tokio::time::timeout(within, self.packets.recv()).await {
                Ok(Some(packet)) => Received::Packet(decode(&packet)),
                Ok(None) => Received::Closed,
                Err(_) => Received::Timeout,
            }
        }

        async fn expect_packet(&mut self, what: &str) -> Packet {
            match self.recv(WAIT).await {
                Received::Packet(packet) => packet,
                other => panic!("expected {what}, got {other:?}"),
            }
        }

        /// 丢掉 `within` 内到达的包（切换状态前已在途的输出）。
        async fn drain(&mut self, within: Duration) {
            let deadline = tokio::time::Instant::now() + within;
            while let Ok(Some(_)) = tokio::time::timeout_at(deadline, self.packets.recv()).await {}
        }

        async fn finish(self) {
            let _ = self.manager.terminate(self.terminal_id).await;
            kill_test_daemon().await;
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn output_packets_have_contiguous_sequences_and_carry_the_output() {
        let _env_lock = env_lock();
        let script = "read x; i=1; while [ $i -le 200 ]; do echo MARK-$i; i=$((i+1)); done; exec sleep 600";
        let Some(mut h) = Harness::start("sink-contiguous", script).await else {
            return;
        };
        h.manager
            .write_attached(h.terminal_id, CLIENT, 1, b"go\r")
            .await
            .expect("send input");

        let mut text = Vec::new();
        let mut previous_end = h.snapshot.sequence;
        while !String::from_utf8_lossy(&text).contains("MARK-200") {
            let packet = h.expect_packet("output").await;
            assert_eq!(packet.kind, LOCAL_OUTPUT_PACKET, "only output packets: {packet:?}");
            assert_eq!(packet.start, previous_end + 1, "sequence continues from the last packet");
            assert!(packet.end >= packet.start);
            previous_end = packet.end;
            text.extend_from_slice(&packet.payload);
        }
        h.finish().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn hidden_attach_stops_output_and_restores_with_an_inline_snapshot() {
        let _env_lock = env_lock();
        let Some(mut h) = Harness::start("sink-hidden", TICK_SCRIPT).await else {
            return;
        };
        assert_eq!(h.expect_packet("live output").await.kind, LOCAL_OUTPUT_PACKET);

        h.manager
            .set_attached_visible(h.terminal_id, CLIENT, false)
            .expect("hide");
        h.drain(Duration::from_millis(150)).await;
        assert!(
            matches!(h.recv(Duration::from_millis(500)).await, Received::Timeout),
            "hidden attach sends no packets"
        );

        h.manager
            .set_attached_visible(h.terminal_id, CLIENT, true)
            .expect("show");
        let snapshot = h.expect_packet("inline snapshot").await;
        assert_eq!(snapshot.kind, LOCAL_SNAPSHOT_PACKET);
        assert_eq!(snapshot.start, snapshot.end);
        let meta_len = u32::from_be_bytes(snapshot.payload[..4].try_into().expect("meta len")) as usize;
        let meta: serde_json::Value =
            serde_json::from_slice(&snapshot.payload[4..4 + meta_len]).expect("snapshot meta json");
        assert_eq!(meta["terminalId"], h.terminal_id);

        let output = h.expect_packet("output after snapshot").await;
        assert_eq!(output.kind, LOCAL_OUTPUT_PACKET);
        assert!(output.start > snapshot.start, "output already in the snapshot is skipped");
        h.finish().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn resize_ack_follows_all_earlier_output() {
        let _env_lock = env_lock();
        let Some(mut h) = Harness::start("sink-resize-ack", TICK_SCRIPT).await else {
            return;
        };
        assert_eq!(h.expect_packet("live output").await.kind, LOCAL_OUTPUT_PACKET);

        let resized = h
            .manager
            .resize_attached(h.terminal_id, CLIENT, 1, 100, 30)
            .await
            .expect("resize");
        assert!(resized.ansi.is_empty(), "resize returns no snapshot bytes");
        assert_eq!((resized.cols, resized.rows), (100, 30));

        let mut earlier_output_end = 0;
        let ack = loop {
            let packet = h.expect_packet("resize ack").await;
            match packet.kind {
                LOCAL_OUTPUT_PACKET => earlier_output_end = packet.end,
                LOCAL_RESIZE_ACK_PACKET => break packet,
                other => panic!("unexpected packet kind {other}"),
            }
        };
        assert_eq!(ack.payload, [0, 30, 0, 100], "rows then cols, big endian");
        assert!(earlier_output_end <= ack.start, "output before the ack is not newer than it");
        let next = h.expect_packet("output after ack").await;
        assert_eq!(next.kind, LOCAL_OUTPUT_PACKET);
        assert!(next.start > ack.start, "output after the ack is newer than it");
        h.finish().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn terminated_terminal_resyncs_the_page_before_the_stream_ends() {
        let _env_lock = env_lock();
        let Some(mut h) = Harness::start("sink-terminated", "exec sleep 600").await else {
            return;
        };
        h.manager.terminate(h.terminal_id).await.expect("terminate");
        let mut kinds = Vec::new();
        loop {
            match h.recv(WAIT).await {
                Received::Packet(packet) => kinds.push(packet.kind),
                Received::Closed => break,
                Received::Timeout => panic!("stream did not end; packets: {kinds:?}"),
            }
        }
        assert_eq!(kinds.last(), Some(&LOCAL_RESYNC_PACKET), "packets: {kinds:?}");
        h.finish().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn dropped_runtime_index_resyncs_the_page_before_the_stream_ends() {
        let _env_lock = env_lock();
        let Some(mut h) = Harness::start("sink-index-dropped", "exec sleep 600").await else {
            return;
        };
        // 宿主丢弃终端记录（列表刷新清理、关文件夹、断流等都经这里），终端本身仍在运行。
        h.manager.clear_runtime_index();
        let mut kinds = Vec::new();
        loop {
            match h.recv(WAIT).await {
                Received::Packet(packet) => kinds.push(packet.kind),
                Received::Closed => break,
                Received::Timeout => panic!("stream did not end; packets: {kinds:?}"),
            }
        }
        assert_eq!(kinds.last(), Some(&LOCAL_RESYNC_PACKET), "packets: {kinds:?}");
        h.finish().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn exited_process_sends_resync_and_ends_the_stream() {
        let _env_lock = env_lock();
        let Some(mut h) = Harness::start("sink-exit", "read x; exit 3").await else {
            return;
        };
        h.manager
            .write_attached(h.terminal_id, CLIENT, 1, b"go\r")
            .await
            .expect("send input");
        let mut kinds = Vec::new();
        loop {
            match h.recv(WAIT).await {
                Received::Packet(packet) => kinds.push(packet.kind),
                Received::Closed => break,
                Received::Timeout => panic!("stream did not end; packets: {kinds:?}"),
            }
        }
        assert_eq!(kinds.last(), Some(&LOCAL_RESYNC_PACKET), "packets: {kinds:?}");
        h.finish().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn closed_page_detaches_the_attachment() {
        let _env_lock = env_lock();
        let Some(mut h) = Harness::start("sink-page-closed", TICK_SCRIPT).await else {
            return;
        };
        assert_eq!(h.expect_packet("live output").await.kind, LOCAL_OUTPUT_PACKET);
        h.open.store(false, Ordering::SeqCst);

        let detached = tokio::time::timeout(WAIT, async {
            loop {
                if h.manager.write_attached(h.terminal_id, CLIENT, 1, b"x").await.is_err() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        assert!(detached.is_ok(), "input is rejected once the page is gone");
        h.finish().await;
    }
}

/// 前端不轮询：termd 不通知的变化（目录、前台命令、Agent 状态）也要发出事件，没变不发。
#[test]
fn inventory_event_covers_changes_termd_does_not_report() {
    use super::{TerminalDescriptor, TerminalStatus};
    let one: TerminalDescriptor = serde_json::from_value(serde_json::json!({
        "terminalId": "t1", "backendInstanceId": "b", "folderId": null, "title": "zsh",
        "initialCwd": "/tmp", "shell": "/bin/zsh", "status": "running", "processId": 1,
        "createdAt": "2026-01-01T00:00:00Z", "exitedAt": null, "cwd": "/tmp",
    }))
    .unwrap();
    let known = [one.clone()];
    assert_eq!(inventory_event(&known, &known, false), None);

    let moved = [TerminalDescriptor { cwd: Some("/srv".into()), ..one.clone() }];
    assert_eq!(inventory_event(&known, &moved, false), Some("agent://changed"));

    let exited = [TerminalDescriptor { status: TerminalStatus::Exited, ..one }];
    assert_eq!(inventory_event(&known, &exited, false), Some("terminal://inventory-changed"));
    assert_eq!(inventory_event(&known, &[], false), Some("terminal://inventory-changed"));
    assert_eq!(inventory_event(&known, &known, true), Some("terminal://inventory-changed"));
}
