//! 插件包归档：把一个插件目录打成 `tar.gz`，供组网共用（存在守望节点，各设备下载后校验）。
//!
//! 同样的文件总是打出同样的字节（按路径排序、不带时间与属主），`sha256` 相同即内容相同。

use std::collections::BTreeSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::SystemTime;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::error::ToolCoreError;
use crate::plugins::read_staged_id;

/// 打好的插件包。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginArchive {
    pub id: String,
    /// `tool.json` 的 `version`。
    pub version: Option<String>,
    /// `tool.json` 的 `engines.berth`：设备据此在下载前判断自己能不能用。
    pub berth: Option<String>,
    /// `bytes` 的 SHA-256（小写十六进制）。
    pub sha256: String,
    pub bytes: Vec<u8>,
}

impl PluginArchive {
    /// 同步条目的正文。
    pub fn body(&self) -> Value {
        json!({ "archive": STANDARD.encode(&self.bytes) })
    }
}

/// 解开后的总大小上限：插件包本身不超过 6 MB，解出来远大于此的不是正常的包。
const MAX_UNPACKED_BYTES: u64 = 256 * 1024 * 1024;

/// 同步条目的正文 → 包的字节，并核对 `sha256`。
pub fn decode(body: &Value, sha256: &str) -> Result<Vec<u8>, ToolCoreError> {
    let bytes = body["archive"]
        .as_str()
        .and_then(|text| STANDARD.decode(text).ok())
        .ok_or_else(|| ToolCoreError::invalid_input("plugin archive is not valid base64"))?;
    let actual = format!("{:x}", Sha256::digest(&bytes));
    if actual != sha256 {
        return Err(ToolCoreError::invalid_input(format!(
            "plugin archive is damaged: expected sha256 {sha256}, got {actual}"
        )));
    }
    Ok(bytes)
}

/// 包去掉压缩后的 `tar`。大插件按它分块传：压缩过的内容改一处，后面全都不一样，块没法复用。
pub fn tar(bytes: &[u8]) -> Result<Vec<u8>, ToolCoreError> {
    let mut tar = Vec::new();
    flate2::read::GzDecoder::new(bytes).take(MAX_UNPACKED_BYTES).read_to_end(&mut tar)?;
    Ok(tar)
}

/// 把包（`tar.gz`，或分块传来的 [`tar`]）解到一个新目录。只收普通文件和包内的相对路径，其余（链接、绝对路径、`..`）整包拒绝。
pub(crate) fn unpack(bytes: &[u8], dir: &Path) -> Result<(), ToolCoreError> {
    const GZIP: &[u8] = &[0x1f, 0x8b];
    let reader: Box<dyn Read> = match bytes.starts_with(GZIP) {
        true => Box::new(flate2::read::GzDecoder::new(bytes).take(MAX_UNPACKED_BYTES)),
        false => Box::new(bytes),
    };
    std::fs::create_dir_all(dir)?;
    for entry in tar::Archive::new(reader).entries()? {
        let mut entry = entry?;
        let relative = entry.path()?.into_owned();
        let plain = relative
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)));
        if !plain || !entry.header().entry_type().is_file() {
            return Err(ToolCoreError::invalid_input(format!(
                "plugin archive contains an unsafe entry '{}'",
                relative.display()
            )));
        }
        let path = dir.join(&relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::io::copy(&mut entry, &mut std::fs::File::create_new(&path)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if entry.header().mode()? & 0o111 != 0 { 0o755 } else { 0o644 };
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode))?;
        }
    }
    Ok(())
}

/// 一个插件该带走哪些文件（相对路径，已排序）。在 git 里的包按 git 的忽略规则取（含没提交的改动），
/// 其余取整个目录；页面插件带构建好的 `page/`、不带 `src/`，与发布到插件仓库的内容一致。
pub fn package_files(dir: &Path) -> Result<BTreeSet<PathBuf>, ToolCoreError> {
    let mut files = match git_files(dir) {
        Some(files) => files,
        None => {
            let mut files = BTreeSet::new();
            walk(dir, Path::new(""), &mut files)?;
            files
        }
    };
    if dir.join("src/vite.config.mjs").is_file() {
        files.retain(|path| !path.starts_with("src"));
        walk(dir, Path::new("page"), &mut files)?;
    }
    Ok(files)
}

/// 打包一个插件目录。
pub fn pack(dir: &Path) -> Result<PluginArchive, ToolCoreError> {
    let id = read_staged_id(dir)?;
    let encoder = flate2::GzBuilder::new().write(Vec::new(), flate2::Compression::best());
    let mut tar = tar::Builder::new(encoder);
    for relative in &package_files(dir)? {
        append(&mut tar, dir, relative)?;
    }
    let bytes = tar.into_inner()?.finish()?;

    let manifest: Value = serde_json::from_slice(&std::fs::read(dir.join("tool.json"))?)
        .map_err(|error| ToolCoreError::invalid_input(format!("tool.json: {error}")))?;
    let text = |pointer: &str| {
        manifest
            .pointer(pointer)
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    Ok(PluginArchive {
        id,
        version: text("/version"),
        berth: text("/engines/berth"),
        sha256: format!("{:x}", Sha256::digest(&bytes)),
        bytes,
    })
}

fn append(
    tar: &mut tar::Builder<impl Write>,
    dir: &Path,
    relative: &Path,
) -> Result<(), ToolCoreError> {
    let path = dir.join(relative);
    let metadata = std::fs::symlink_metadata(&path)?;
    if !metadata.is_file() {
        return Err(ToolCoreError::invalid_input(format!(
            "'{}' is not a regular file; plugins cannot contain links",
            relative.display()
        )));
    }
    let content = std::fs::read(&path)?;
    let mut header = tar::Header::new_gnu();
    header.set_size(content.len() as u64);
    header.set_mode(if executable(&metadata) { 0o755 } else { 0o644 });
    header.set_mtime(0);
    // tar 里一律用 `/` 分隔，Windows 打的包别处也能解。
    let name = relative
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    tar.append_data(&mut header, name, content.as_slice())?;
    Ok(())
}

#[cfg(unix)]
fn executable(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn executable(_: &std::fs::Metadata) -> bool {
    false
}

/// 页面源码在上次构建之后又改过：这时打的包里还是旧页面。
pub(crate) fn page_is_stale(dir: &Path) -> Result<bool, ToolCoreError> {
    let newest = |folder: &str| {
        let mut files = BTreeSet::new();
        walk(dir, Path::new(folder), &mut files)?;
        Ok::<_, ToolCoreError>(newest(dir, &files))
    };
    Ok(dir.join("src/vite.config.mjs").is_file() && newest("src")? > newest("page")?)
}

/// 这些文件里最近一次修改的时间。
pub(crate) fn newest(dir: &Path, files: &BTreeSet<PathBuf>) -> Option<SystemTime> {
    files.iter().filter_map(|file| dir.join(file).metadata().ok()?.modified().ok()).max()
}

/// git 里的包：已跟踪和未忽略的文件。不在 git 里、或 `tool.json` 本身被忽略时返回 `None`。
fn git_files(dir: &Path) -> Option<BTreeSet<PathBuf>> {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .output()
        .ok()
        .filter(|output| output.status.success())?;
    let files: BTreeSet<PathBuf> = String::from_utf8(output.stdout)
        .ok()?
        .split('\0')
        .filter(|name| !name.is_empty())
        .map(PathBuf::from)
        // 已跟踪但刚在工作区删掉的文件
        .filter(|path| dir.join(path).symlink_metadata().is_ok())
        .collect();
    files.contains(Path::new("tool.json")).then_some(files)
}

fn walk(root: &Path, relative: &Path, files: &mut BTreeSet<PathBuf>) -> Result<(), ToolCoreError> {
    for entry in std::fs::read_dir(root.join(relative))? {
        let entry = entry?;
        let name = entry.file_name();
        // 字节码缓存是运行时留下的，不是插件的内容。
        if name == ".git" || name == "node_modules" || name == "__pycache__" {
            continue;
        }
        let path = relative.join(&name);
        if entry.file_type()?.is_dir() {
            walk(root, &path, files)?;
        } else {
            files.insert(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, content: &str) {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    fn names(archive: &PluginArchive) -> Vec<String> {
        tar::Archive::new(flate2::read::GzDecoder::new(archive.bytes.as_slice()))
            .entries()
            .unwrap()
            .map(|entry| entry.unwrap().path().unwrap().to_string_lossy().into_owned())
            .collect()
    }

    const MANIFEST: &str = r#"{"id":"demo","version":"1.2.0","engines":{"berth":">=0.40"}}"#;

    #[test]
    fn same_files_pack_to_the_same_bytes() {
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        for (dir, order) in [(&a, ["x/2.js", "x/1.js"]), (&b, ["x/1.js", "x/2.js"])] {
            write(dir.path(), "tool.json", MANIFEST);
            for name in order {
                write(dir.path(), name, name);
            }
            write(dir.path(), "node_modules/dep/index.js", "x");
        }
        let packed = pack(a.path()).unwrap();
        assert_eq!(packed, pack(b.path()).unwrap());
        assert_eq!(names(&packed), ["tool.json", "x/1.js", "x/2.js"]);
        assert_eq!(packed.version.as_deref(), Some("1.2.0"));
        assert_eq!(packed.berth.as_deref(), Some(">=0.40"));

        write(b.path(), "x/1.js", "changed");
        assert_ne!(packed.sha256, pack(b.path()).unwrap().sha256);
    }

    /// 源码仓库里的包：带上没提交的改动，不带忽略的文件；页面插件带构建产物、不带源码。
    #[test]
    fn packs_what_would_be_published_from_a_source_checkout() {
        let repo = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            assert!(Command::new("git").arg("-C").arg(repo.path()).args(args).status().unwrap().success());
        };
        git(&["init", "--quiet"]);
        write(repo.path(), ".gitignore", "/demo/page/\n.env\n");
        let dir = repo.path().join("demo");
        write(&dir, "tool.json", MANIFEST);
        write(&dir, "gone.js", "x");
        write(&dir, "src/main.ts", "x");
        git(&["add", "-A"]);
        std::fs::remove_file(dir.join("gone.js")).unwrap();
        write(&dir, "new.js", "x");
        write(&dir, ".env", "KEY=1");
        assert_eq!(names(&pack(&dir).unwrap()), ["new.js", "src/main.ts", "tool.json"]);

        write(&dir, "src/vite.config.mjs", "x");
        assert!(pack(&dir).is_err(), "没构建页面不能打包");
        write(&dir, "page/index.html", "x");
        assert_eq!(names(&pack(&dir).unwrap()), ["new.js", "page/index.html", "tool.json"]);
    }

    #[cfg(unix)]
    #[test]
    fn links_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "tool.json", MANIFEST);
        std::os::unix::fs::symlink("/etc/passwd", dir.path().join("link")).unwrap();
        assert!(pack(dir.path()).unwrap_err().to_string().contains("link"));
    }
}
