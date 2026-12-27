//! `ui.inspect`：用户眼前的界面——窗口截图与最近操作的时间线，供 `berth doctor` 判断现象。
//!
//! 时间线只在页面内存里，截图只在本机的会话目录里；两样都只交给控制 socket 上的本机调用方。

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berth_control_proto::ErrorKind;
use sea_orm::EntityTrait;
use serde_json::{json, Value};

use super::handlers::{self, BrowserActionHandler};
use super::{content, ControlContext};
use berth_project_core::entities::device;
use crate::platform::paths;
use crate::workspace_state::extract::{private_dir, prune};

/// 留几张旧截图：改完再截一张，前一张还在，可以对比。
const MAX_SCREENSHOTS: usize = 10;

/// `screenshot: false` 只要时间线：不截图，也就不会挤掉留着对比的旧截图。
pub(super) async fn ui_inspect(context: &ControlContext, params: &Value) -> Result<Value, (ErrorKind, String)> {
    if params["screenshot"] == false {
        let (page, error) = ask_ui(context).await?;
        return Ok(json!({ "logsDir": paths::berth_logs_root(), "page": page, "pageError": error }));
    }
    inspect(context, handlers::window_capture(), &paths::screenshots_dir()).await
}

/// 页面给的界面状态；它自己报错时第二项是原因，都没有就是没回话。
async fn ask_ui(context: &ControlContext) -> Result<(Option<Value>, Option<String>), (ErrorKind, String)> {
    Ok(match content::ask_page(content::deps(context)?, "ui").await {
        Some(Ok(page)) => (Some(page), None),
        Some(Err(error)) => (None, Some(error)),
        None => (None, None),
    })
}

async fn inspect(
    context: &ControlContext,
    capture: Option<&BrowserActionHandler>,
    dir: &Path,
) -> Result<Value, (ErrorKind, String)> {
    let (page, page_error) = ask_ui(context).await?;
    // 页面不回话（卡死、白屏）时更要截图。
    let elsewhere = page.as_ref().is_some_and(|page| page["desktop"] != true);
    let screenshot = match capture {
        None => Err("this Berth has no desktop window".to_owned()),
        Some(_) if elsewhere => {
            Err("the user was last working in a browser, not in the desktop window".to_owned())
        }
        Some(capture) => take(dir, |path| capture(json!({ "path": path }))).await.map(|(_, path)| path),
    };
    Ok(json!({
        "logsDir": paths::berth_logs_root(),
        "sourceDir": source_dir(),
        "page": page,
        "pageError": page_error,
        "screenshot": screenshot.as_ref().ok(),
        "screenshotError": screenshot.as_ref().err(),
    }))
}

/// `host.state`：宿主此刻的内部状态。各块自己说明取不到的原因，一处卡住不影响其他几处。
pub(super) async fn host_state(context: &ControlContext) -> Result<Value, (ErrorKind, String)> {
    let db = &content::deps(context)?.db.conn;
    let pool = db.get_sqlite_connection_pool();
    let database = json!({
        "open": pool.size(),
        "idle": pool.num_idle(),
        "max": pool.options().get_max_connections(),
    });
    // 数据库也可能正卡着：名字拿不到就只有编号。
    let names = tokio::time::timeout(Duration::from_millis(500), device::Entity::find().all(db)).await;
    let names: HashMap<i64, String> =
        names.ok().and_then(Result::ok).into_iter().flatten().map(|row| (row.id.into(), row.name)).collect();
    // 看锁最多各等半秒，不占运行时线程。
    let state = tokio::task::spawn_blocking(move || {
        let part = |result: Result<Value, String>| result.unwrap_or_else(|error| json!({ "error": error }));
        let devices = crate::devices::connections().map(|mut devices| {
            for device in &mut devices {
                device["name"] = json!(device["deviceId"].as_i64().and_then(|id| names.get(&id)));
            }
            json!(devices)
        });
        json!({
            "pid": std::process::id(),
            "version": env!("CARGO_PKG_VERSION"),
            "commands": crate::call_steps::running(),
            "watches": part(crate::workspace_state::watched()),
            "dataWatches": part(crate::data_watch::watched().map(|dirs| json!(dirs))),
            "watchLimit": std::fs::read_to_string("/proc/sys/fs/inotify/max_user_watches")
                .ok()
                .and_then(|text| text.trim().parse::<u64>().ok()),
            "pages": part(crate::remote::pages().map(|pages| json!(pages))),
            "devices": part(devices),
            "database": database,
            "threads": crate::rt::machine_state(),
        })
    });
    state.await.map_err(|error| (ErrorKind::Internal, error.to_string()))
}

/// 开发实例从哪份源码跑起来：改代码要改这一份。开发壳从仓库里启动，工作目录就在仓库里；正式版没有。
fn source_dir() -> Option<PathBuf> {
    if !crate::instance::is_dev() {
        return None;
    }
    repo_of(&std::env::current_dir().ok()?)
}

fn repo_of(cwd: &Path) -> Option<PathBuf> {
    cwd.ancestors().find(|dir| dir.join("src-tauri/Cargo.toml").is_file()).map(Path::to_owned)
}

/// 截一张图存进私有目录，返回里的 `path` 是它；只留最近几张。
pub(super) async fn picture<F>(capture: impl FnOnce(PathBuf) -> F) -> Result<Value, String>
where
    F: Future<Output = Result<Value, String>>,
{
    take(&paths::screenshots_dir(), capture).await.map(|(mut done, path)| {
        done["path"] = json!(path);
        done
    })
}

async fn take<F>(dir: &Path, capture: impl FnOnce(PathBuf) -> F) -> Result<(Value, PathBuf), String>
where
    F: Future<Output = Result<Value, String>>,
{
    private_dir(dir).map_err(|error| error.to_string())?;
    let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    let path = dir.join(format!("berth-{at}.png"));
    let done = capture(path.clone()).await;
    prune(dir, std::slice::from_ref(&path), MAX_SCREENSHOTS, u64::MAX);
    done.map(|done| (done, path))
}

#[cfg(test)]
mod tests {
    use super::content::tests::{context, LOCK};
    use super::*;
    use std::sync::Arc;

    fn camera() -> BrowserActionHandler {
        Arc::new(|params| {
            Box::pin(async move {
                std::fs::write(params["path"].as_str().unwrap(), "png").map_err(|e| e.to_string())?;
                Ok(json!({}))
            })
        })
    }

    #[tokio::test]
    async fn the_page_is_asked_for_ui_and_old_screenshots_are_removed() {
        let _lock = LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("shots");
        let ctx = context(|query| (query["what"] == "ui").then(|| json!({ "desktop": true })));
        let mut last = PathBuf::new();
        for _ in 0..MAX_SCREENSHOTS + 3 {
            let seen = inspect(&ctx, Some(&camera()), &dir).await.unwrap();
            assert_eq!(seen["page"]["desktop"], true);
            last = PathBuf::from(seen["screenshot"].as_str().unwrap());
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        assert!(last.is_file());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), MAX_SCREENSHOTS);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o700);
        }
    }

    #[tokio::test]
    async fn state_shows_what_is_watched_and_every_part_answers() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("app");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let path = root.to_string_lossy().into_owned();
        let emitter = crate::event_bridge::EventEmitter::host(|_, _| {});
        crate::workspace_state::start_workspace_state_stream_core(emitter, path.clone(), true).await.unwrap();
        let mut ctx = context(|_| None);
        // 连接池的数字要真的数据库才有
        ctx.deps.as_mut().unwrap().db = Arc::new(crate::db::test_helpers::fresh_in_memory_db().await);
        let state = host_state(&ctx).await.unwrap();
        crate::workspace_state::stop_workspace_state_stream_core(path.clone(), true).await.unwrap();
        let projects = state["watches"]["projects"].as_array().unwrap();
        let project = projects.iter().find(|project| project["root"] == path.as_str()).unwrap_or_else(|| panic!("{state}"));
        assert!(project["directories"].as_u64().unwrap() >= 1, "{project}");
        assert_eq!((&project["users"], &project["fullUsers"], &project["following"]), (&json!(1), &json!(1), &json!(true)));
        for part in ["commands", "dataWatches", "pages", "devices"] {
            assert!(state[part].is_array(), "{part}: {}", state[part]);
        }
        assert!(state["database"]["max"].as_u64().unwrap() >= 1);
    }

    #[test]
    fn source_dir_is_the_repo_the_shell_was_started_from() {
        let temp = tempfile::tempdir().unwrap();
        let electron = temp.path().join("electron");
        std::fs::create_dir_all(&electron).unwrap();
        assert_eq!(repo_of(&electron), None);
        std::fs::create_dir(temp.path().join("src-tauri")).unwrap();
        std::fs::write(temp.path().join("src-tauri/Cargo.toml"), "").unwrap();
        assert_eq!(repo_of(&electron).as_deref(), Some(temp.path()));
        // 单元测试没声明实例，按正式版算。
        assert_eq!(source_dir(), None);
    }

    #[tokio::test]
    async fn no_screenshot_is_explained_and_the_rest_is_still_given() {
        let _lock = LOCK.lock().await;
        let temp = tempfile::tempdir().unwrap();
        let phone = context(|_| Some(json!({ "desktop": false, "timeline": [1] })));
        for capture in [None, Some(camera())] {
            let seen = inspect(&phone, capture.as_ref(), temp.path()).await.unwrap();
            assert!(seen["screenshot"].is_null() && seen["screenshotError"].is_string(), "{seen}");
            assert_eq!(seen["page"]["timeline"], json!([1]));
        }
        // 页面卡死不回话：照样截图。
        let frozen = context(|_| None);
        let seen = inspect(&frozen, Some(&camera()), temp.path()).await.unwrap();
        assert!(seen["page"].is_null() && seen["screenshot"].is_string(), "{seen}");
    }
}
