//! Berth 业务核心：数据库、Git、终端、插件资产、设备与远程访问服务。桌面（berth-gui）与无头宿主
//! （berth-host）进程内链接同一份；本 crate 不依赖任何图形栈，由 Cargo.toml 保证。
//!
//! 命令经 [`router`] 按名字派发，入参 / 出参 JSON 与 Tauri IPC 一致：桌面的 invoke 与远程访问都先查
//! 这张表，查不到的才回到宿主自己的命令（桌面的 Tauri 命令；无头宿主报不支持）。

pub mod app_error;
pub mod backgrounds;
pub mod berth_agents;
pub mod berth_tasks;
pub mod commands;
pub mod control;
pub mod data_watch;
pub mod db;
pub mod devices;
pub mod event_bridge;
pub mod git;
#[cfg(unix)]
pub mod host_lock;
pub mod instance;
pub mod knowledge;
pub mod logging;
pub mod model_provider;
pub mod models;
pub mod office;
pub mod platform;
pub mod preview_watch;
pub mod remote;
pub mod router;
pub mod rt;
pub mod services;
pub mod sessions;
pub mod terminal;
pub mod tool;
pub mod versioned_file_responder;
pub mod workspace_state;

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

/// 核心命令的运行环境：宿主启动时建一次，之后只读共享。
pub struct Core {
    pub db: db::AppDatabase,
    /// 生效的数据目录（`BERTH_DATA_DIR`，已绝对化）：凭证助手、设备 socket 等都在它下面。
    pub data_dir: PathBuf,
    pub emitter: event_bridge::EventEmitter,
    pub terminals: terminal::manager::TerminalManager,
    /// 工作区资源租约（PDF 预览等按文件持有的只读句柄）。
    pub resources: Arc<workspace_state::resource::WorkspaceResourceLeaseStore>,
    /// 进行中的大文件传输（备份、上传），可取消。
    pub transfer: Arc<workspace_state::transfer::WorkspaceTransferManager>,
    /// 主窗口当前的文档 / 终端（CLI `berth` 经控制面查询）。
    pub current_document: Arc<workspace_state::current_document::CurrentDocumentContextStore>,
    pub current_terminal: control::CurrentTerminalSelection,
    /// 哪个前端拥有上面两份工作区状态（本机窗口或远程页面）。
    pub workspace_presence: control::WorkspacePresence,
    /// Hub 轻量同步引擎（单机未配置 Hub 时静默保持未启用只读态）。
    pub hub_sync: Arc<berth_mesh::HubSyncEngine>,
    /// 远程访问的监听状态，[`remote::host`] 启动后填入。
    remote: OnceLock<Arc<remote::listen::Listeners>>,
}

/// 插件脚本里的 `berth.knowledge` 来源读写走本进程的同步引擎。脚本跑在阻塞线程上，
/// 异步写入交给运行时执行、这里同步等结果。
fn register_knowledge_sources(engine: &Arc<berth_mesh::HubSyncEngine>, data_dir: &std::path::Path) {
    use berth_project_core::sources;
    fn wait<T: Send + 'static>(
        future: impl std::future::Future<Output = T> + Send + 'static,
    ) -> std::io::Result<T> {
        let handle = tokio::runtime::Handle::try_current().map_err(std::io::Error::other)?;
        let (tx, rx) = std::sync::mpsc::channel();
        handle.spawn(async move {
            let _ = tx.send(future.await);
        });
        rx.recv().map_err(std::io::Error::other)
    }
    let (find, add, list, get, update, delete) =
        (engine.clone(), engine.clone(), engine.clone(), engine.clone(), engine.clone(), engine.clone());
    berth_plugin_api::set_knowledge(berth_plugin_api::KnowledgeHost {
        find_source: Box::new(move |url| Ok(sources::find(&find, url))),
        add_source: Box::new(move |url, title, markdown, meta| {
            let (engine, url, title, markdown, meta) =
                (add.clone(), url.to_owned(), title.to_owned(), markdown.to_owned(), meta.cloned());
            wait(async move { sources::add(&engine, &url, &title, &markdown, meta.as_ref()).await })?
                .map_err(std::io::Error::other)
        }),
        list_sources: Box::new(move || {
            let engine = list.clone();
            wait(async move { sources::list(&engine).await })
        }),
        get_source: Box::new(move |id| {
            let (engine, id) = (get.clone(), id.to_owned());
            wait(async move { sources::get(&engine, &id).await })?.map_err(std::io::Error::other)
        }),
        update_source: Box::new(move |id, rev, title, markdown, meta| {
            let (engine, id, title, markdown, meta) = (
                update.clone(),
                id.to_owned(),
                title.map(str::to_owned),
                markdown.map(str::to_owned),
                meta.cloned(),
            );
            wait(async move {
                sources::update(&engine, &id, rev, title.as_deref(), markdown.as_deref(), meta.as_ref()).await
            })?
            .map_err(std::io::Error::other)
        }),
        delete_source: Box::new(move |id, rev| {
            let (engine, id) = (delete.clone(), id.to_owned());
            wait(async move { sources::delete(&engine, &id, rev).await })?.map_err(std::io::Error::other)
        }),
        file_link: {
            let data_dir = data_dir.to_owned();
            Box::new(move |path, page| Ok(sources::file_link(&data_dir, path, page)))
        },
    });
}

impl Core {
    pub fn new(
        db: db::AppDatabase,
        data_dir: PathBuf,
        emitter: event_bridge::EventEmitter,
        terminals: terminal::manager::TerminalManager,
    ) -> Self {
        // 桌面/远程宿主不把插件脚本 console.log 写往进程 stdout（避免污染握手管道或写满缓冲区阻塞）。
        berth_plugin_api::set_output_sink(|fd, text| {
            let trimmed = text.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                return;
            }
            if fd == 2 {
                tracing::warn!(target: "berth_plugin_script", "{trimmed}");
            } else {
                tracing::info!(target: "berth_plugin_script", "{trimmed}");
            }
        });
        let resources = Arc::new(workspace_state::resource::WorkspaceResourceLeaseStore::new());
        let transfer = Arc::new(
            workspace_state::transfer::WorkspaceTransferManager::new_with_resources_from_env(
                resources.clone(),
            ),
        );
        let hub_sync = Arc::new(berth_mesh::HubSyncEngine::open_resilient(
            &data_dir,
            berth_mesh::HubSyncCacheConfig::default(),
        ));
        register_knowledge_sources(&hub_sync, &data_dir);
        Self {
            db,
            data_dir,
            emitter,
            terminals,
            resources,
            transfer,
            current_document: Arc::new(
                workspace_state::current_document::CurrentDocumentContextStore::new(),
            ),
            current_terminal: Default::default(),
            workspace_presence: Default::default(),
            hub_sync,
            remote: OnceLock::new(),
        }
    }
}
