//! 组网共用插件在本机的缓存：权威副本在守望节点，`tools/<id>/` 只是它的一份拷贝。
//!
//! `plugins.json` 条目里的 `hub`（包的 `sha256`）说明这个插件由守望节点管；没有它的是本机自管的，
//! 这里不动。由宿主的后台同步写入与失效（`berth_project_core::hub_plugins::sync`）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use serde_json::Value;

use crate::archive::{self, PluginArchive};
use crate::error::ToolCoreError;
use crate::paths::{berth_home_dir, tools_root};
use crate::plugins::{
    move_dir, plugin_record, read_staged_id, read_state, require_installed, staging_path,
    tracked_by_git, update_entry,
};
use crate::repository::{load_tool_asset, tool_asset_file_path};

const HUB_KEY: &str = "hub";
/// 接管本机自管的插件前，原目录移到这里（`$BERTH_HOME` 下）。
const BACKUP_DIR: &str = "backups/plugins";
/// 不在 git 里的插件，停笔这么久才算改完。
const SETTLED: Duration = Duration::from_secs(60);

/// 由守望节点管的插件 id。
pub fn shared_ids() -> Vec<String> {
    let Ok(state) = read_state() else {
        return Vec::new();
    };
    state["plugins"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, entry)| entry[HUB_KEY].is_string())
        .map(|(id, _)| id.clone())
        .collect()
}

pub fn is_shared(id: &str) -> bool {
    shared_ids().iter().any(|shared| shared == id)
}

/// 插件目录是不是 git 仓库里的源码（开发时把目录指向仓库）：那里由 git 管，同步不往里写。
pub fn loads_from_source() -> bool {
    !source_ids().is_empty()
}

/// 直接用 git 仓库里源码的插件：由 git 管，不能在这里更新或移除。
pub fn source_ids() -> std::collections::HashSet<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(tools_root())
        .args(["ls-files", "--", "*/tool.json"])
        .output();
    let Ok(output) = output.map(|output| output.stdout) else {
        return Default::default();
    };
    String::from_utf8_lossy(&output)
        .lines()
        .filter_map(|path| path.strip_suffix("/tool.json").map(str::to_owned))
        .collect()
}

fn record(id: &str, sha256: &str, enabled: bool) -> Result<(), ToolCoreError> {
    update_entry(id, |entry| {
        entry.insert(HUB_KEY.into(), sha256.into());
        entry.insert("enabled".into(), enabled.into());
        true
    })
}

/// 本机已经是这一版时对齐启用状态，返回 `Some(有没有改动)`；要下载时返回 `None`。
/// 自管的插件内容恰好相同就直接归守望节点管，不重新下载。
pub fn keep_current(
    id: &str,
    sha256: &str,
    enabled: bool,
) -> Result<Option<bool>, ToolCoreError> {
    let manifest = tool_asset_file_path(id)?;
    let Some(dir) = manifest.parent().filter(|_| manifest.is_file()) else {
        return Ok(None);
    };
    // 单个插件链接到源码仓库：同样由 git 管。
    if tracked_by_git(dir) {
        return Ok(Some(false));
    }
    let state = read_state()?;
    let entry = &state["plugins"][id];
    let known = match entry[HUB_KEY].as_str() {
        Some(known) => known == sha256,
        None => archive::pack(dir).is_ok_and(|local| local.sha256 == sha256),
    };
    if !known {
        return Ok(None);
    }
    if entry[HUB_KEY].is_string() && plugin_record(id).enabled == enabled {
        return Ok(Some(false));
    }
    record(id, sha256, enabled)?;
    Ok(Some(true))
}

/// 本机这份插件打成的 `tar`：换新版时，与它相同的块不用下载。
pub fn packed(id: &str) -> Result<Vec<u8>, ToolCoreError> {
    archive::tar(&archive::pack(&require_installed(id)?)?.bytes)
}

/// 用守望节点上的包（已核对 `sha256`）换掉本机这份；先在 staging 里解开、校验，失败时旧的不动。
/// 换掉的是自管的、或在本机改过还没传上去的，先移到备份目录，返回备份位置。插件的设置与数据在 `state/<id>`，不受影响。
pub fn install(
    id: &str,
    sha256: &str,
    enabled: bool,
    bytes: &[u8],
) -> Result<Option<PathBuf>, ToolCoreError> {
    let staged = staging_path("hub")?;
    let result = verify_staged(id, bytes, &staged).and_then(|()| replace(id, &staged));
    let _ = std::fs::remove_dir_all(&staged);
    let backup = result?;
    record(id, sha256, enabled)?;
    Ok(backup)
}

/// 管理设备上改过的插件：版本比守望节点上有过的（`floor`）都高，就打成可以上传的包；没什么要传的返回 `None`。
///
/// 版本号是作者说“可以给别的设备用了”的那一下：源码仓库里还要提交过，不在 git 里的要停笔一会儿。
/// 还不能传的（没提交、页面没重新构建、检查不过、改了内容却没改版本号）报出原因。
/// `current` 是守望节点上现在这版的 `(version, sha256)`。
pub fn update_to_publish(
    id: &str,
    floor: &semver::Version,
    current: (Option<&str>, &str),
) -> Result<Option<PluginArchive>, ToolCoreError> {
    // 检查要用折叠过 `contributes` 的清单，所以走正规的加载入口。
    let Some(asset) = load_tool_asset(id)? else { return Ok(None) };
    let (dir, raw) = (require_installed(id)?, asset.raw());
    let Some(version) = raw["version"].as_str() else { return Ok(None) };
    if semver::Version::parse(version).is_ok_and(|version| version > *floor) {
        return package_new_version(&dir, raw, version);
    }
    if Some(version) == current.0 && differs(&dir, current.1)? {
        return Err(ToolCoreError::invalid_input(format!(
            "changed on this device, but the version is still {version}"
        )));
    }
    Ok(None)
}

fn package_new_version(dir: &Path, raw: &Value, version: &str) -> Result<Option<PluginArchive>, ToolCoreError> {
    let not_yet = |reason: &str| Err(ToolCoreError::invalid_input(format!("{version} {reason}")));
    if tracked_by_git(dir) {
        // 不抢用户那边 git 的索引锁。
        let output = Command::new("git")
            .arg("--no-optional-locks")
            .arg("-C")
            .arg(dir)
            .args(["status", "--porcelain", "--", "."])
            .output()?;
        if !output.status.success() || !output.stdout.is_empty() {
            return not_yet("is not committed yet");
        }
    } else {
        let edited = archive::newest(dir, &archive::package_files(dir)?);
        let quiet = edited.and_then(|at| SystemTime::now().duration_since(at).ok());
        if quiet.is_none_or(|quiet| quiet < SETTLED) {
            return Ok(None);
        }
    }
    if archive::page_is_stale(dir)? {
        return not_yet("has page sources newer than page/; build the page");
    }
    if let Some(finding) = crate::package::check_package(dir, raw).first() {
        return not_yet(&format!("did not pass the check: {}: {}", finding.location, finding.message));
    }
    archive::pack(dir).map(Some)
}

/// 本机内容与 `sha256` 那个包不同。打包要压缩，文件没动过就用上次的结果。
fn differs(dir: &Path, sha256: &str) -> Result<bool, ToolCoreError> {
    type Stamp = (usize, u64, Option<SystemTime>);
    static PACKED: LazyLock<Mutex<HashMap<PathBuf, (Stamp, String)>>> = LazyLock::new(Default::default);
    let files = archive::package_files(dir)?;
    let size = files.iter().filter_map(|file| dir.join(file).metadata().ok()).map(|meta| meta.len()).sum();
    let stamp = (files.len(), size, archive::newest(dir, &files));
    let known = PACKED.lock().unwrap_or_else(PoisonError::into_inner).get(dir).cloned();
    if let Some((_, packed)) = known.filter(|(at, _)| *at == stamp) {
        return Ok(packed != sha256);
    }
    let packed = archive::pack(dir)?.sha256;
    let differs = packed != sha256;
    PACKED.lock().unwrap_or_else(PoisonError::into_inner).insert(dir.to_owned(), (stamp, packed));
    Ok(differs)
}

fn verify_staged(id: &str, bytes: &[u8], staged: &Path) -> Result<(), ToolCoreError> {
    archive::unpack(bytes, staged)?;
    let actual = read_staged_id(staged)?;
    if actual != id {
        return Err(ToolCoreError::invalid_input(format!(
            "plugin archive declares id '{actual}', not '{id}'"
        )));
    }
    let raw: Value = serde_json::from_slice(&std::fs::read(staged.join("tool.json"))?)
        .map_err(|error| ToolCoreError::invalid_input(format!("tool.json: {error}")))?;
    match crate::manifest::incompatibility(&raw) {
        Some(reason) => Err(ToolCoreError::invalid_input(reason)),
        None => Ok(()),
    }
}

fn replace(id: &str, staged: &Path) -> Result<Option<PathBuf>, ToolCoreError> {
    let target = tools_root().join(id);
    std::fs::create_dir_all(tools_root())?;
    if target.symlink_metadata().is_err() {
        move_dir(staged, &target)?;
        return Ok(None);
    }
    let state = read_state()?;
    let recorded = state["plugins"][id][HUB_KEY].as_str();
    let disposable = recorded.is_some_and(|sha| archive::pack(&target).is_ok_and(|local| local.sha256 == sha));
    let previous = if disposable {
        staging_path("previous")?
    } else {
        let name = staging_path(id)?.file_name().unwrap_or_default().to_owned();
        let backups = berth_home_dir().join(BACKUP_DIR);
        std::fs::create_dir_all(&backups)?;
        backups.join(name)
    };
    move_dir(&target, &previous)?;
    if let Err(error) = move_dir(staged, &target) {
        let _ = move_dir(&previous, &target);
        return Err(error.into());
    }
    if disposable {
        let _ = std::fs::remove_dir_all(&previous);
        return Ok(None);
    }
    Ok(Some(previous))
}

/// 守望节点上删掉了：删本机缓存。
pub fn remove(id: &str) -> Result<(), ToolCoreError> {
    if let Ok(dir) = require_installed(id) {
        if tracked_by_git(&dir) {
            return detach(id);
        }
        std::fs::remove_dir_all(&dir)?;
    }
    update_entry(id, |_| false)
}

/// 改归本机自管（退网、换了守望节点）：文件留着，不再跟着守望节点变。
pub fn detach(id: &str) -> Result<(), ToolCoreError> {
    update_entry(id, |entry| {
        entry.remove(HUB_KEY);
        true
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{is_enabled, set_enabled, tests::with_home};
    use serde_json::json;

    fn package(dir: &Path, version: &str) -> crate::archive::PluginArchive {
        std::fs::create_dir_all(dir).unwrap();
        let berth = if version == "9" { ">=99" } else { ">=0.1" };
        let manifest = json!({"id": "demo", "version": version, "engines": {"berth": berth}});
        std::fs::write(dir.join("tool.json"), manifest.to_string()).unwrap();
        std::fs::write(dir.join("launch.js"), version).unwrap();
        archive::pack(dir).unwrap()
    }

    fn text(path: PathBuf) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    #[test]
    fn takes_over_with_a_backup_then_updates_and_removes() {
        with_home(|home| {
            let (v1, v2) = (package(&home.join("v1"), "1"), package(&home.join("v2"), "2"));
            let tool = home.join("tools/demo");
            package(&tool, "old");

            // 自管的旧插件：先备份再换。
            assert_eq!(keep_current("demo", &v1.sha256, true).unwrap(), None);
            let backup = install("demo", &v1.sha256, true, &v1.bytes).unwrap().unwrap();
            assert!(backup.starts_with(home.join("backups/plugins")));
            assert_eq!(text(backup.join("launch.js")), "old");
            assert_eq!(text(tool.join("launch.js")), "1");
            assert_eq!(shared_ids(), ["demo"]);
            assert_eq!(keep_current("demo", &v1.sha256, true).unwrap(), Some(false));

            // 归守望节点管之后本机不能单独改；启用状态跟着守望节点走。
            assert!(set_enabled("demo", false).is_err());
            assert!(crate::plugins::remove("demo").is_err());
            assert_eq!(keep_current("demo", &v1.sha256, false).unwrap(), Some(true));
            assert!(!is_enabled("demo"));

            // 更新换的是缓存，不留备份。
            assert_eq!(install("demo", &v2.sha256, true, &v2.bytes).unwrap(), None);
            assert_eq!(text(tool.join("launch.js")), "2");
            assert_eq!(std::fs::read_dir(home.join("backups/plugins")).unwrap().count(), 1);

            // 在本机改过、还没传上去的：换掉之前留一份。
            std::fs::write(tool.join("launch.js"), "mine").unwrap();
            let edited = install("demo", &v1.sha256, true, &v1.bytes).unwrap().unwrap();
            assert_eq!(text(edited.join("launch.js")), "mine");

            remove("demo").unwrap();
            assert!(!tool.exists() && shared_ids().is_empty());
            assert_eq!(std::fs::read_dir(home.join(".plugin-staging")).unwrap().count(), 0);
        });
    }

    #[test]
    fn a_bad_package_leaves_the_old_one_alone() {
        with_home(|home| {
            let tool = home.join("tools/demo");
            let old = package(&tool, "1");
            let newer = package(&home.join("v9"), "9");
            let error = install("demo", &newer.sha256, true, &newer.bytes).unwrap_err();
            assert!(error.to_string().contains(">=99"), "{error}");
            assert!(install("other", &old.sha256, true, &old.bytes).is_err());
            assert!(install("demo", "x", true, b"junk").is_err());
            assert_eq!(text(tool.join("launch.js")), "1");
            assert!(shared_ids().is_empty() && !home.join("backups").exists());

            // 内容相同的自管插件直接接管；退网后又归本机管。
            assert_eq!(keep_current("demo", &old.sha256, true).unwrap(), Some(true));
            assert_eq!(shared_ids(), ["demo"]);
            detach("demo").unwrap();
            set_enabled("demo", false).unwrap();
        });
    }

    #[test]
    fn unsafe_entries_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        for (name, kind) in [("../out", tar::EntryType::Regular), ("link", tar::EntryType::Symlink)] {
            let mut header = tar::Header::new_gnu();
            header.as_gnu_mut().unwrap().name[..name.len()].copy_from_slice(name.as_bytes());
            header.set_entry_type(kind);
            header.set_size(0);
            header.set_mode(0o644);
            header.set_cksum();
            let encoder = flate2::GzBuilder::new().write(Vec::new(), flate2::Compression::fast());
            let mut tar = tar::Builder::new(encoder);
            tar.append(&header, std::io::empty()).unwrap();
            let bytes = tar.into_inner().unwrap().finish().unwrap();
            let error = archive::unpack(&bytes, &dir.path().join("in")).unwrap_err();
            assert!(error.to_string().contains("unsafe entry"), "{error}");
        }
        assert!(!dir.path().join("out").exists());
    }

    #[test]
    fn only_a_finished_higher_version_is_published() {
        with_home(|home| {
            let tool = home.join("tools/demo");
            let git = |args: &[&str]| {
                let who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
                assert!(Command::new("git").arg("-C").arg(home.join("tools")).args(who).args(args)
                    .status().unwrap().success());
            };
            let write = |version: &str, code: &str| {
                std::fs::create_dir_all(&tool).unwrap();
                let view = json!({"id": "v", "title": "V", "location": "sidebar", "script": "ui/v.js"});
                let manifest = json!({
                    "protocol": "berth.tool/1", "id": "demo", "version": version, "contributes": {"view": [view]}
                });
                std::fs::write(tool.join("tool.json"), manifest.to_string()).unwrap();
                std::fs::create_dir_all(tool.join("ui")).unwrap();
                std::fs::write(tool.join("ui/v.js"), code).unwrap();
            };
            write("1.0.0", "1");
            let v1 = archive::pack(&tool).unwrap().sha256;
            let floor = |version: &str| semver::Version::parse(version).unwrap();
            let check = |at: &str, current: &str, sha: &str| {
                update_to_publish("demo", &floor(at), (Some(current), sha))
                    .map(|package| package.map(|package| package.version.unwrap()))
                    .map_err(|error| error.to_string())
            };
            assert_eq!(check("1.0.0", "1.0.0", &v1), Ok(None));
            // 改了内容没改版本号：不传，但要说出来。
            write("1.0.0", "22");
            assert!(check("1.0.0", "1.0.0", &v1).unwrap_err().contains("still 1.0.0"));

            // 不在 git 里：刚保存的先等等，停笔后再传。
            write("1.1.0", "22");
            assert_eq!(check("1.0.0", "1.0.0", &v1), Ok(None));
            let old = SystemTime::now() - SETTLED * 2;
            for file in ["tool.json", "ui/v.js"] {
                std::fs::File::options().write(true).open(tool.join(file)).unwrap().set_modified(old).unwrap();
            }
            assert_eq!(check("1.0.0", "1.0.0", &v1), Ok(Some("1.1.0".into())));
            // 守望节点上有过这一版、后来退回了：不顶回去。
            assert_eq!(check("1.1.0", "1.0.0", &v1), Ok(None));

            // 源码仓库：提交了才传。
            git(&["init", "--quiet"]);
            git(&["add", "-A"]);
            assert!(check("1.0.0", "1.0.0", &v1).unwrap_err().contains("not committed"));
            git(&["commit", "--quiet", "-m", "x"]);
            assert_eq!(check("1.0.0", "1.0.0", &v1), Ok(Some("1.1.0".into())));

            // 页面源码比构建产物新，说明页面没重新构建。
            std::fs::create_dir_all(tool.join("page")).unwrap();
            std::fs::create_dir_all(tool.join("src")).unwrap();
            std::fs::write(tool.join("page/index.html"), "x").unwrap();
            std::fs::File::options().write(true).open(tool.join("page/index.html")).unwrap()
                .set_modified(old).unwrap();
            std::fs::write(tool.join("src/vite.config.mjs"), "x").unwrap();
            git(&["add", "-A"]);
            git(&["commit", "--quiet", "-m", "x"]);
            assert!(check("1.0.0", "1.0.0", &v1).unwrap_err().contains("build the page"));
        });
    }

    #[test]
    fn source_checkouts_are_never_written() {
        with_home(|home| {
            assert!(!loads_from_source());
            let tool = home.join("tools/demo");
            package(&tool, "1");
            for args in [&["init", "--quiet"][..], &["add", "-A"]] {
                assert!(Command::new("git").arg("-C").arg(home.join("tools")).args(args)
                    .status().unwrap().success());
            }
            assert!(loads_from_source());
            assert_eq!(source_ids(), ["demo".to_owned()].into());
            assert_eq!(keep_current("demo", "other", true).unwrap(), Some(false));
        });
    }
}
