use crate::app_error::AppCommandError;
use crate::remote::page_watches;
use crate::workspace_state::WorkspaceSnapshotResponse;

pub async fn stop_workspace_state_stream_core(
    root_path: String,
    wants_tree_git: bool,
) -> Result<(), AppCommandError> {
    crate::workspace_state::stop_workspace_state_stream_core(root_path, wants_tree_git).await
}

pub async fn get_workspace_snapshot_core(
    root_path: String,
    since_seq: Option<u64>,
    protocol_version: Option<u16>,
) -> Result<WorkspaceSnapshotResponse, AppCommandError> {
    // 不带版本的是旧客户端：只认整份与协议 1 的 delta。
    let accepts_patches = protocol_version.is_some_and(|version| version >= 2);
    crate::workspace_state::get_workspace_snapshot_core(root_path, since_seq, accepts_patches).await
}

pub async fn start_workspace_state_stream(
    emitter: crate::event_bridge::EventEmitter,
    root_path: String,
    wants_tree_git: Option<bool>,
    tree_hash: Option<String>,
    git_hash: Option<String>,
) -> Result<WorkspaceSnapshotResponse, AppCommandError> {
    // Default true: absent param means a legacy full subscriber.
    let full = wants_tree_git.unwrap_or(true);
    let snapshot = crate::workspace_state::start_workspace_state_stream_with_hashes_core(
        emitter,
        root_path.clone(),
        full,
        tree_hash,
        git_hash,
    )
    .await?;
    page_watches(|watches| watches.push((root_path, full)));
    Ok(snapshot)
}

pub async fn stop_workspace_state_stream(
    root_path: String,
    wants_tree_git: Option<bool>,
) -> Result<(), AppCommandError> {
    let watch = (root_path, wants_tree_git.unwrap_or(true));
    let held = page_watches(|watches| {
        watches.iter().position(|held| *held == watch).map(|at| watches.swap_remove(at)).is_some()
    });
    // 这一页的已经归还过了：再停会减掉别的页面的
    if held == Some(false) {
        return Ok(());
    }
    stop_workspace_state_stream_core(watch.0, watch.1).await
}

pub async fn get_workspace_snapshot(
    root_path: String,
    since_seq: Option<u64>,
    protocol_version: Option<u16>,
) -> Result<WorkspaceSnapshotResponse, AppCommandError> {
    // 断线太久、登记已被归还：同宿主重启一样报没有，页面会重新登记
    if page_watches(|watches| watches.iter().any(|(root, _)| *root == root_path)) == Some(false) {
        return Err(AppCommandError::not_found("Workspace stream is not registered for this page"));
    }
    get_workspace_snapshot_core(root_path, since_seq, protocol_version).await
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        start_workspace_state_stream(core, root_path: String, wants_tree_git: Option<bool>, tree_hash: Option<String>, git_hash: Option<String>) =>
            start_workspace_state_stream(core.emitter.clone(), root_path, wants_tree_git, tree_hash, git_hash);
        stop_workspace_state_stream(core, root_path: String, wants_tree_git: Option<bool>) => stop_workspace_state_stream(root_path, wants_tree_git);
        get_workspace_snapshot(core, root_path: String, since_seq: Option<u64>, protocol_version: Option<u16>) => get_workspace_snapshot(root_path, since_seq, protocol_version);
    }
}
