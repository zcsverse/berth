use base64::{engine::general_purpose::STANDARD, Engine as _};

use crate::app_error::AppCommandError;

/// Write a binary blob to an absolute path on disk.
///
/// Callers: the desktop "download generated image" flow (path from the system
/// save dialog) and PDF ink write-back. Web mode downloads via `<a download>`.
///
/// 请求体是原始字节，目标路径在 `x-berth-path` 头（URL 编码），省掉 base64 的三成体积与
/// JSON 解析。旧版页面 / 对端仍发 JSON `{ path, dataBase64 }`，照收。
/// Parent directory must already exist.
#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn save_binary_file(request: tauri::ipc::Request<'_>) -> Result<(), AppCommandError> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| AppCommandError::invalid_input(format!("Missing {name} header")))
    };
    let decode_path = |value: &str| {
        urlencoding::decode(value)
            .map(|path| path.into_owned())
            .map_err(|_| AppCommandError::invalid_input("Invalid path header"))
    };
    let (path, bytes) = match request.body() {
        // 只传尾段：路径故意不放 `x-berth-path`，不认识这种请求的旧宿主缺头报错、页面改传整份，
        // 不会把尾段当整份写下。
        tauri::ipc::InvokeBody::Raw(data) if request.headers().contains_key("x-berth-splice-path") => {
            let path = decode_path(header("x-berth-splice-path")?)?;
            let at = header("x-berth-splice-at")?
                .parse::<u64>()
                .map_err(|_| AppCommandError::invalid_input("Invalid x-berth-splice-at header"))?;
            let sha256 = header("x-berth-sha256")?.to_owned();
            let tail = data.clone();
            return tokio::task::spawn_blocking(move || {
                splice_file(std::path::Path::new(&path), at, &tail, &sha256)
            })
            .await
            .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))?;
        }
        tauri::ipc::InvokeBody::Raw(data) => (decode_path(header("x-berth-path")?)?, data.clone()),
        tauri::ipc::InvokeBody::Json(value) => {
            let field = |name: &str| {
                value
                    .get(name)
                    .and_then(|field| field.as_str())
                    .ok_or_else(|| AppCommandError::invalid_input(format!("Missing {name}")))
            };
            let bytes = STANDARD.decode(field("dataBase64")?.as_bytes()).map_err(|e| {
                AppCommandError::invalid_input(format!("invalid base64 payload: {e}"))
            })?;
            (field("path")?.to_owned(), bytes)
        }
    };
    write_blocking(path, bytes).await
}

/// Write a UTF-8 text payload to a user-chosen path on disk.
///
/// Used by the frontend's "export conversation as Markdown / HTML" flow on
/// desktop. The renderer first invokes `tauri-plugin-dialog`'s `save()`
/// to obtain a destination path from the system save dialog, then calls
/// this command with the text contents. Web mode bypasses this command
/// entirely and uses an `<a download>` Blob link.
///
/// Mirrors `save_binary_file`'s contract: `path` must be an absolute
/// filesystem path returned by the OS dialog, and the parent directory
/// is guaranteed to exist by the dialog. I/O failures (including macOS
/// TCC denials at write time) surface through `AppCommandError::io`,
/// which maps `PermissionDenied` so the caller can disambiguate.
#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn save_text_file(path: String, contents: String) -> Result<(), AppCommandError> {
    write_blocking(path, contents.into_bytes()).await
}

/// 整份写盘放到阻塞线程池，大文件不占住异步 worker。原子替换：写到一半进程被杀
/// （如宿主重启）不会留下半截文件。
#[cfg(feature = "tauri-runtime")]
async fn write_blocking(path: String, bytes: Vec<u8>) -> Result<(), AppCommandError> {
    tokio::task::spawn_blocking(move || {
        super::workspace_files::atomic_write(std::path::Path::new(&path), &bytes)
    })
    .await
    .map_err(|error| AppCommandError::task_execution_failed(error.to_string()))?
}

/// 文件前 `at` 字节保留，其后换成 `tail`。拼出的整份与页面算的 SHA-256 不符（文件被别处改过、
/// 新内容并非在原文件之后续写）就不动文件并报错，页面改传整份。网络上只传尾段，落盘仍整份原子替换。
#[cfg(feature = "tauri-runtime")]
fn splice_file(
    path: &std::path::Path,
    at: u64,
    tail: &[u8],
    sha256: &str,
) -> Result<(), AppCommandError> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mismatch = || AppCommandError::invalid_input("Spliced content does not match");
    let file = std::fs::File::open(path).map_err(AppCommandError::io)?;
    if at > file.metadata().map_err(AppCommandError::io)?.len() {
        return Err(mismatch());
    }
    let mut bytes = Vec::with_capacity(at as usize + tail.len());
    file.take(at)
        .read_to_end(&mut bytes)
        .map_err(AppCommandError::io)?;
    bytes.extend_from_slice(tail);
    if !format!("{:x}", Sha256::digest(&bytes)).eq_ignore_ascii_case(sha256) {
        return Err(mismatch());
    }
    super::workspace_files::atomic_write(path, &bytes)
}

#[cfg(all(test, feature = "tauri-runtime"))]
mod tests {
    use super::*;

    #[test]
    fn splice_file_keeps_prefix_and_rejects_mismatch() {
        use sha2::{Digest, Sha256};
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("a.pdf");
        std::fs::write(&path, b"HEADold-tail").expect("seed");
        let sha = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));

        splice_file(&path, 4, b"new", &sha(b"HEADnew")).expect("splice");
        assert_eq!(std::fs::read(&path).expect("read"), b"HEADnew");

        // 前缀对不上：不动文件
        let err = splice_file(&path, 4, b"x", &sha(b"OTHRx")).expect_err("mismatch");
        assert!(matches!(err.code, crate::app_error::AppErrorCode::InvalidInput));
        assert_eq!(std::fs::read(&path).expect("read"), b"HEADnew");
        // 保留长度超过文件
        splice_file(&path, 99, b"x", &sha(b"x")).expect_err("past end");
        assert_eq!(std::fs::read(&path).expect("read"), b"HEADnew");
    }

    #[tokio::test]
    async fn save_text_file_writes_utf8_payload() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("out.md");
        let contents = "# Title\n\n中文内容 emoji 🎉\n".to_string();
        save_text_file(path.to_string_lossy().into_owned(), contents.clone())
            .await
            .expect("write");
        let read = std::fs::read_to_string(&path).expect("read");
        assert_eq!(read, contents);
    }

    #[tokio::test]
    async fn save_text_file_overwrites_existing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("out.md");
        std::fs::write(&path, "old").expect("seed");
        save_text_file(path.to_string_lossy().into_owned(), "new".into())
            .await
            .expect("overwrite");
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "new");
    }

    #[tokio::test]
    async fn save_text_file_surfaces_io_error_on_missing_parent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bad = dir.path().join("does/not/exist/out.md");
        let err = save_text_file(bad.to_string_lossy().into_owned(), "x".into())
            .await
            .expect_err("must fail");
        assert!(matches!(err.code, crate::app_error::AppErrorCode::NotFound));
    }
}
