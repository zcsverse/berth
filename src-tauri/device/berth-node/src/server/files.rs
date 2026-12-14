//! 节点的文件传输（收与发）：只碰已注册项目根之内的路径（符号链接解析后判断）。

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::api::{self, ApiError, Request};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(super) fn io_error(path: &Path, error: std::io::Error) -> ApiError {
    let kind = match error.kind() {
        std::io::ErrorKind::NotFound => "not_found",
        std::io::ErrorKind::PermissionDenied => "forbidden",
        std::io::ErrorKind::AlreadyExists => "conflict",
        std::io::ErrorKind::DirectoryNotEmpty | std::io::ErrorKind::NotADirectory => "invalid",
        _ => "internal",
    };
    ApiError::new(kind, format!("{}: {error}", path.display()))
}

/// 已注册项目根（规范化后），加上本机资料目录。
pub struct Scope {
    roots: Vec<PathBuf>,
    /// 资料目录：相对路径按它解析，知识库链接只写相对路径，由原件所在设备自己定位。
    knowledge: Option<PathBuf>,
}

impl Scope {
    /// 以这些项目根建范围（解析不了的根忽略）。
    pub fn new(roots: impl IntoIterator<Item = PathBuf>) -> Self {
        Self {
            roots: roots
                .into_iter()
                .filter_map(|root| fs::canonicalize(root).ok())
                .collect(),
            knowledge: None,
        }
    }

    /// 加入资料目录（不存在就建）：它在访问范围内，相对路径按它解析。
    pub fn with_knowledge_files(mut self, dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&dir);
        if let Ok(dir) = fs::canonicalize(dir) {
            self.roots.push(dir.clone());
            self.knowledge = Some(dir);
        }
        self
    }

    /// 解析路径并确认在某个项目根之内；`may_create` 时允许最后一级还不存在。
    pub fn resolve(&self, path: &str, may_create: bool) -> Result<PathBuf, ApiError> {
        let joined;
        let path = match (Path::new(path), &self.knowledge) {
            (path, _) if path.is_absolute() => path,
            (path, Some(knowledge)) => {
                joined = knowledge.join(path);
                &joined
            }
            (_, None) => return Err(ApiError::new("invalid", "path must be absolute")),
        };
        let resolved = match fs::canonicalize(path) {
            Ok(resolved) => resolved,
            Err(error) if may_create && error.kind() == std::io::ErrorKind::NotFound => {
                let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
                    return Err(ApiError::new("invalid", "path has no parent"));
                };
                fs::canonicalize(parent)
                    .map_err(|error| io_error(parent, error))?
                    .join(name)
            }
            Err(error) => return Err(io_error(path, error)),
        };
        if self.roots.iter().any(|root| resolved.starts_with(root)) {
            Ok(resolved)
        } else {
            Err(ApiError::new(
                "forbidden",
                format!("{} is outside the registered projects", path.display()),
            ))
        }
    }
}

fn file_version(meta: &fs::Metadata) -> String {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |elapsed| elapsed.as_nanos());
    format!("{mtime:x}-{:x}", meta.len())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_file(path: &Path) -> Result<String, ApiError> {
    let mut file = fs::File::open(path).map_err(|error| io_error(path, error))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).map_err(|error| io_error(path, error))?;
    Ok(hex(&hasher.finalize()))
}

/// 未完成的上传：同目录隐藏文件，按内容哈希命名，同一内容才续传。
fn part_path(dest: &Path, sha256: &str) -> Result<PathBuf, ApiError> {
    if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError::new("invalid", "sha256 must be 64 hex digits"));
    }
    Ok(dest.with_file_name(format!(
        ".{}.{}.berth-part",
        dest.file_name().unwrap_or_default().to_string_lossy(),
        &sha256[..16]
    )))
}

fn part_len(part: &Path) -> u64 {
    fs::metadata(part).map_or(0, |meta| meta.len())
}

/// 返回已收到的字节数（断点）。目标已存在时拒绝：不静默覆盖对方的文件。
pub fn put_begin(scope: &Scope, path: &str, size: u64, sha256: &str) -> Result<u64, ApiError> {
    let dest = scope.resolve(path, true)?;
    if dest.exists() {
        return Err(ApiError::new("conflict", format!("{} already exists", dest.display())));
    }
    let part = part_path(&dest, sha256)?;
    let have = part_len(&part);
    if have > size {
        fs::remove_file(&part).map_err(|error| io_error(&part, error))?;
        return Ok(0);
    }
    Ok(have)
}

/// 追加一块；`offset` 必须等于已收到的字节数（重复的块按已收到处理，不重写）。
pub fn put_chunk(
    scope: &Scope,
    path: &str,
    sha256: &str,
    offset: u64,
    bytes: &[u8],
) -> Result<u64, ApiError> {
    let dest = scope.resolve(path, true)?;
    let part = part_path(&dest, sha256)?;
    let have = part_len(&part);
    if offset + bytes.len() as u64 <= have {
        return Ok(have);
    }
    if offset != have {
        return Err(ApiError {
            detail: Some(serde_json::json!({ "offset": have })),
            ..ApiError::new("invalid", format!("expected offset {have}, got {offset}"))
        });
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&part)
        .map_err(|error| io_error(&part, error))?;
    file.write_all(bytes).map_err(|error| io_error(&part, error))?;
    Ok(have + bytes.len() as u64)
}

/// 校验哈希后改名为目标；哈希不对删掉重来。
pub fn put_finish(scope: &Scope, path: &str, sha256: &str) -> Result<Value, ApiError> {
    let dest = scope.resolve(path, true)?;
    let part = part_path(&dest, sha256)?;
    let actual = sha256_file(&part)?;
    if !actual.eq_ignore_ascii_case(sha256) {
        let _ = fs::remove_file(&part);
        return Err(ApiError::new("invalid", "content hash mismatch; upload restarts"));
    }
    if dest.exists() {
        return Err(ApiError::new("conflict", format!("{} already exists", dest.display())));
    }
    fs::rename(&part, &dest).map_err(|error| io_error(&dest, error))?;
    let meta = fs::metadata(&dest).map_err(|error| io_error(&dest, error))?;
    Ok(json!({ "dir": false, "size": meta.len(), "version": file_version(&meta) }))
}

/// 下载开始：文件的大小与哈希。
pub fn get_begin(scope: &Scope, path: &str) -> Result<Value, ApiError> {
    let source = scope.resolve(path, false)?;
    let meta = fs::metadata(&source).map_err(|error| io_error(&source, error))?;
    if !meta.is_file() {
        return Err(ApiError::new("invalid", format!("{} is not a file", source.display())));
    }
    Ok(json!({ "size": meta.len(), "sha256": sha256_file(&source)? }))
}

/// 读一块，到文件尾为空。
pub fn get_chunk(scope: &Scope, path: &str, offset: u64, len: u64) -> Result<Vec<u8>, ApiError> {
    let source = scope.resolve(path, false)?;
    let mut file = fs::File::open(&source).map_err(|error| io_error(&source, error))?;
    file.seek(SeekFrom::Start(offset)).map_err(|error| io_error(&source, error))?;
    let mut bytes = Vec::new();
    file.take(len)
        .read_to_end(&mut bytes)
        .map_err(|error| io_error(&source, error))?;
    Ok(bytes)
}

/// 项目文件请求：传输（`Put*` / `Get*`）与 VFS 原语（`Vfs*`）；其它请求回 `invalid`。
///
/// CLI 节点与宿主 mesh 入站都把领域请求之外的落到这里，新增文件类请求只在此登记。
pub fn request(scope: &Scope, request: Request, body: &[u8]) -> Result<(Value, Vec<u8>), ApiError> {
    use super::{answer, vfs};
    match request {
        Request::VfsStat { path } => answer(vfs::vfs_stat(scope, &path)),
        Request::VfsReaddir { path } => answer(vfs::vfs_readdir(scope, &path)),
        Request::VfsTreeSnapshot {
            root,
            ignores,
            max_entries,
        } => answer(vfs::vfs_tree_snapshot(scope, &root, &ignores, max_entries)),
        Request::VfsRead { path, offset, len } => {
            Ok((Value::Null, vfs::vfs_read(scope, &path, offset, len)?))
        }
        Request::VfsWrite {
            path,
            offset,
            truncate,
        } => answer(vfs::vfs_write(scope, &path, offset, truncate, body)),
        Request::VfsMutate { op } => answer(vfs::vfs_mutate(scope, op)),
        Request::PutBegin { path, size, sha256 } => answer(
            put_begin(scope, &path, size, &sha256).map(|offset| json!({ "offset": offset })),
        ),
        Request::PutChunk {
            path,
            sha256,
            offset,
        } => {
            if body.len() > api::MAX_PUT_CHUNK {
                return Err(ApiError::new("invalid", "chunk too large"));
            }
            answer(
                put_chunk(scope, &path, &sha256, offset, body)
                    .map(|offset| json!({ "offset": offset })),
            )
        }
        Request::PutFinish { path, sha256 } => answer(put_finish(scope, &path, &sha256)),
        Request::GetBegin { path } => answer(get_begin(scope, &path)),
        Request::GetChunk { path, offset, len } => {
            let len = len.min(api::MAX_PUT_CHUNK as u64);
            Ok((Value::Null, get_chunk(scope, &path, offset, len)?))
        }
        other => Err(ApiError::new(
            "invalid",
            format!("unexpected request {other:?}"),
        )),
    }
}

/// 添加项目时浏览目录：只列子目录名，限家目录之内。
pub fn dirs(path: Option<&str>) -> Result<Value, ApiError> {
    // 无 HOME 的服务进程（如 systemd 系统服务）回退到账户表里的家目录。
    let home = dirs::home_dir()
        .and_then(|home| fs::canonicalize(home).ok())
        .ok_or_else(|| ApiError::new("unavailable", "HOME is not set"))?;
    let dir = match path {
        Some(path) => fs::canonicalize(path)
            .map_err(|error| ApiError::new("not_found", format!("{path}: {error}")))?,
        None => home.clone(),
    };
    if !dir.starts_with(&home) {
        return Err(ApiError::new("forbidden", "only directories under home can be browsed"));
    }
    let mut names: Vec<String> = fs::read_dir(&dir)
        .map_err(|error| ApiError::new("forbidden", format!("{}: {error}", dir.display())))?
        .filter_map(Result::ok)
        .filter(|item| item.path().is_dir())
        .map(|item| item.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.'))
        .collect();
    names.sort();
    Ok(json!({ "path": dir, "home": home, "dirs": names }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> (tempfile::TempDir, Scope, String) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj");
        fs::create_dir(&root).unwrap();
        let scope = Scope::new([root.clone()]);
        let root = fs::canonicalize(root).unwrap().display().to_string();
        (dir, scope, root)
    }

    #[test]
    fn paths_outside_projects_are_refused() {
        let (dir, scope, root) = scope();
        fs::write(dir.path().join("secret"), "x").unwrap();
        let outside = dir.path().join("secret").display().to_string();
        assert_eq!(scope.resolve(&outside, false).unwrap_err().kind, "forbidden");
        let escape = format!("{root}/../secret");
        assert_eq!(scope.resolve(&escape, false).unwrap_err().kind, "forbidden");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path().join("secret"), format!("{root}/link")).unwrap();
            assert_eq!(scope.resolve(&format!("{root}/link"), false).unwrap_err().kind, "forbidden");
        }
        assert_eq!(scope.resolve("relative", false).unwrap_err().kind, "invalid");
    }

    #[test]
    fn relative_paths_resolve_inside_knowledge_files() {
        let (dir, scope, _root) = scope();
        let files = dir.path().join("files");
        let scope = scope.with_knowledge_files(files.clone());
        fs::create_dir(files.join("论文")).unwrap();
        fs::write(files.join("论文/a.pdf"), "pdf").unwrap();
        assert_eq!(
            scope.resolve("论文/a.pdf", false).unwrap(),
            fs::canonicalize(files.join("论文/a.pdf")).unwrap()
        );
        fs::write(dir.path().join("secret"), "x").unwrap();
        assert_eq!(scope.resolve("../secret", false).unwrap_err().kind, "forbidden");
    }

    /// 宿主 mesh 入站只经 `request` 兜底：VFS 请求必须在这里被接住，不能回 `invalid`。
    #[test]
    fn request_routes_vfs_primitives() {
        let (_dir, scope, root) = scope();
        let (stat, _) = request(&scope, Request::VfsStat { path: root }, &[]).unwrap();
        assert_eq!(stat["kind"], "dir");
    }

    #[test]
    fn download_reads_chunks_inside_projects_only() {
        let (dir, scope, root) = scope();
        let file = format!("{root}/a.bin");
        fs::write(&file, b"hello world").unwrap();
        let info = get_begin(&scope, &file).unwrap();
        assert_eq!(info["size"], 11);
        assert_eq!(info["sha256"], hex(&Sha256::digest(b"hello world")));
        assert_eq!(get_chunk(&scope, &file, 6, 100).unwrap(), b"world");
        assert_eq!(get_chunk(&scope, &file, 11, 100).unwrap(), b"");
        assert_eq!(get_begin(&scope, &root).unwrap_err().kind, "invalid");

        fs::write(dir.path().join("secret"), "x").unwrap();
        let outside = dir.path().join("secret").display().to_string();
        assert_eq!(get_begin(&scope, &outside).unwrap_err().kind, "forbidden");
        assert_eq!(get_chunk(&scope, &outside, 0, 1).unwrap_err().kind, "forbidden");
    }

    #[test]
    fn upload_resumes_from_received_bytes_and_checks_hash() {
        let (_dir, scope, root) = scope();
        let dest = format!("{root}/drop.bin");
        let content: Vec<u8> = (0..10_000u32).map(|i| (i * 7) as u8).collect();
        let sha = hex(&Sha256::digest(&content));
        assert_eq!(put_begin(&scope, &dest, content.len() as u64, &sha).unwrap(), 0);
        put_chunk(&scope, &dest, &sha, 0, &content[..4000]).unwrap();
        // 断线后重来：从 4000 续上，重复的块不重写。
        assert_eq!(put_begin(&scope, &dest, content.len() as u64, &sha).unwrap(), 4000);
        assert_eq!(put_chunk(&scope, &dest, &sha, 0, &content[..4000]).unwrap(), 4000);
        assert_eq!(
            put_chunk(&scope, &dest, &sha, 6000, &content[6000..]).unwrap_err().kind,
            "invalid"
        );
        put_chunk(&scope, &dest, &sha, 4000, &content[4000..]).unwrap();
        put_finish(&scope, &dest, &sha).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), content);
        assert_eq!(sha256_file(Path::new(&dest)).unwrap(), sha);
        assert_eq!(put_begin(&scope, &dest, 1, &sha).unwrap_err().kind, "conflict");

        let other = format!("{root}/bad.bin");
        let wrong = hex(&Sha256::digest(b"something else"));
        put_begin(&scope, &other, 3, &wrong).unwrap();
        put_chunk(&scope, &other, &wrong, 0, b"abc").unwrap();
        assert_eq!(put_finish(&scope, &other, &wrong).unwrap_err().kind, "invalid");
        assert!(!Path::new(&other).exists());
    }
}
