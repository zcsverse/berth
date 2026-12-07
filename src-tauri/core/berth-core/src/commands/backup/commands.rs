//! 备份与恢复命令：引擎在 `core` / `restore`，这里取数据目录、事件发射器，并把操作登记到传输管理器
//! 以便取消。`dest_path` / `src_path` 由前端选好（桌面是系统对话框）。

use std::path::Path;

use serde::Deserialize;

use crate::app_error::AppCommandError;

use super::core::{
    create_backup_core, inspect_backup_core, scan_external_conflicts_core, BackupInputs,
    BackupOptions,
};
use super::external::ExternalConflict;
use super::manifest::{BackupManifest, BackupPreview};
use super::restore::{stage_restore_core, ExternalRestoreMode, StagedRestore};

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupOptionsDto {
    #[serde(default)]
    pub include_external_transcripts: bool,
    #[serde(default)]
    pub passphrase: Option<String>,
}

impl From<BackupOptionsDto> for BackupOptions {
    fn from(dto: BackupOptionsDto) -> Self {
        BackupOptions {
            include_external_transcripts: dto.include_external_transcripts,
            passphrase: dto.passphrase,
        }
    }
}

pub async fn backup_create(
    core: &crate::Core,
    options: BackupOptionsDto,
    dest_path: String,
) -> Result<BackupManifest, AppCommandError> {
    let db = &core.db;
    let transfer = &core.transfer;
    let data_dir = core.data_dir.clone();
    let (op_id, cancel) = transfer.register_transfer().await;
    let emitter = core.emitter.clone();
    let inputs = BackupInputs {
        conn: &db.conn,
        data_dir: &data_dir,
        uploads_root: crate::platform::paths::berth_uploads_root(),
        app_version: APP_VERSION,
        runtime_label: "desktop",
    };
    let result = create_backup_core(
        inputs,
        options.into(),
        Path::new(&dest_path),
        &emitter,
        &op_id,
        &cancel,
    )
    .await;
    transfer.finish_transfer(&op_id).await;
    result
}

pub async fn backup_inspect(
    src_path: String,
    passphrase: Option<String>,
) -> Result<BackupPreview, AppCommandError> {
    inspect_backup_core(Path::new(&src_path), passphrase.as_deref()).await
}

pub async fn backup_scan_external_conflicts(
    src_path: String,
    passphrase: Option<String>,
) -> Result<Vec<ExternalConflict>, AppCommandError> {
    scan_external_conflicts_core(Path::new(&src_path), passphrase.as_deref()).await
}

pub async fn backup_restore_stage(
    core: &crate::Core,
    src_path: String,
    passphrase: Option<String>,
    external_mode: Option<ExternalRestoreMode>,
) -> Result<StagedRestore, AppCommandError> {
    let db = &core.db;
    let transfer = &core.transfer;
    // `db` is taken so a restore can't race in-flight DB work; the swap
    // itself happens on next startup before any connection opens.
    let _ = &db;
    let data_dir = core.data_dir.clone();
    let (op_id, cancel) = transfer.register_transfer().await;
    let emitter = core.emitter.clone();
    let result = stage_restore_core(
        Path::new(&src_path),
        &data_dir,
        passphrase.as_deref(),
        external_mode.unwrap_or_default(),
        &emitter,
        &op_id,
        &cancel,
    )
    .await;
    transfer.finish_transfer(&op_id).await;
    result
}

pub async fn backup_cancel(
    core: &crate::Core,
    op_id: String,
) -> Result<bool, AppCommandError> {
    let transfer = &core.transfer;
    Ok(transfer.cancel(&op_id).await)
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        backup_create(core, options: BackupOptionsDto, dest_path: String) => backup_create(&core, options, dest_path);
        backup_inspect(core, src_path: String, passphrase: Option<String>) => backup_inspect(src_path, passphrase);
        backup_scan_external_conflicts(core, src_path: String, passphrase: Option<String>) => backup_scan_external_conflicts(src_path, passphrase);
        backup_restore_stage(core, src_path: String, passphrase: Option<String>, external_mode: Option<ExternalRestoreMode>) => backup_restore_stage(&core, src_path, passphrase, external_mode);
        backup_cancel(core, op_id: String) => backup_cancel(&core, op_id);
    }
}
