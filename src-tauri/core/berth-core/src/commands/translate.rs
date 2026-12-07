//! 划词翻译命令。
//!
//! `translate_text`：翻译。`get/update_translate_settings`：默认引擎与接口配置。
//! API key 走 keyring，不进 app_metadata。

use crate::app_error::AppCommandError;
use crate::translate::settings::{
    load_translate_settings, save_translate_settings, TranslateSettings,
};
use crate::translate::{translate_text_core, TranslateTextRequest, TranslateTextResult};


pub async fn translate_text(
    core: &crate::Core,
    request: TranslateTextRequest,
) -> Result<TranslateTextResult, AppCommandError> {
    let stored = load_translate_settings(&core.db.conn, false).await.ok();
    translate_text_core(request, stored.as_ref()).await
}

pub async fn get_translate_settings(
    core: &crate::Core,
) -> Result<TranslateSettings, AppCommandError> {
    let db = &core.db;
    load_translate_settings(&db.conn, true).await
}

pub async fn update_translate_settings(
    core: &crate::Core,
    settings: TranslateSettings,
) -> Result<TranslateSettings, AppCommandError> {
    let db = &core.db;
    save_translate_settings(&db.conn, settings).await
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        translate_text(core, request: TranslateTextRequest) => translate_text(&core, request);
        get_translate_settings(core) => get_translate_settings(&core);
        update_translate_settings(core, settings: TranslateSettings) => update_translate_settings(&core, settings);
    }
}
