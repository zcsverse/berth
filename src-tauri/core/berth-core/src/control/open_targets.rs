//! 系统外部打开路径与 `file://` URL 解析及统一入队。
//!
//! 服务三类入口：
//! - 冷启动 `std::env::args()`
//! - 热启动 `tauri_plugin_single_instance` 回调（`args` + `cwd`）
//! - macOS `tauri::RunEvent::Opened { urls }`
//!
//! 复用 [`super::pending`] 注册表与 [`super::handlers::WORKSPACE_OPEN_FILE_EVENT`]
//! 唤醒事件，确保冷启动与热启动下请求均不丢失。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::handlers::WORKSPACE_OPEN_FILE_EVENT;
use super::pending::{self, OpenTargetKind};
use crate::event_bridge::EventEmitter;

/// 外部打开请求的待领取超时预算：覆盖冷启动前端首次挂载的耗时。
const EXTERNAL_OPEN_TIMEOUT: Duration = Duration::from_secs(60);

/// 经文件系统核实后的待打开目标（规范绝对路径 + 文件/目录类型）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenTarget {
    pub path: String,
    pub kind: OpenTargetKind,
}

/// 解析命令行参数列表（跳过 `argv[0]`），提取有效路径候选。
///
/// 忽略以 `-` 开头的标志（如 `--headless`、`--credential-helper`、`--type=*`、
/// macOS `-psn_*`），遇到单独的 `--` 后将后续参数按普通路径处理。
pub fn parse_cli_args<I, S>(args: I, cwd: Option<&Path>) -> Vec<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    // 跳过 argv[0]（可执行文件自身路径）。
    let _ = iter.next();
    let mut after_double_dash = false;
    let mut paths = Vec::new();
    for raw in iter {
        let arg = raw.as_ref().trim();
        if arg.is_empty() {
            continue;
        }
        if !after_double_dash {
            if arg == "--" {
                after_double_dash = true;
                continue;
            }
            if arg.starts_with('-') {
                continue;
            }
        }
        if let Some(path) = parse_raw_target(arg, cwd) {
            paths.push(path);
        }
    }
    paths
}

/// 解析单条外部输入（普通路径、相对路径或 `file://` URL）为本地路径。
///
/// 忽略空串、非 `file://` 的 URI scheme（如 `berth://`、`https://`）以及无法解析的输入。
pub fn parse_raw_target(raw: &str, cwd: Option<&Path>) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(path) = parse_file_url(trimmed) {
        return Some(path);
    }

    // 过滤其他 URI scheme（如 berth://、http://、https://），同时放行 Windows 盘符路径（C:\... 或 C:/...）。
    if has_non_file_uri_scheme(trimmed) {
        return None;
    }

    let candidate = PathBuf::from(trimmed);
    if candidate.is_absolute() || is_windows_drive_path(trimmed) {
        Some(candidate)
    } else {
        cwd.map(|base| base.join(candidate))
    }
}

/// 解析命令行参数并核实文件系统存在性，按传入顺序去重返回文件/目录目标。
pub fn resolve_cli_args<I, S>(args: I, cwd: Option<&Path>) -> Vec<OpenTarget>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let candidates = parse_cli_args(args, cwd);
    resolve_targets(candidates)
}

/// 解析 URL 字符串列表（如 macOS `RunEvent::Opened` 传入的 `file://` URL），核实并返回有效目标。
pub fn resolve_url_strings<I, S>(urls: I) -> Vec<OpenTarget>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let candidates = urls
        .into_iter()
        .filter_map(|raw| parse_file_url(raw.as_ref().trim()));
    resolve_targets(candidates)
}

/// 核实路径存在性并分类为文件或目录，规范化路径后按顺序去重。
///
/// 不存在、无权限或非普通文件/目录的路径安全跳过，不中断其余目标处理。
pub fn resolve_targets(paths: impl IntoIterator<Item = PathBuf>) -> Vec<OpenTarget> {
    let mut seen = HashSet::new();
    let mut resolved = Vec::new();
    for candidate in paths {
        let meta = match std::fs::metadata(&candidate) {
            Ok(meta) => meta,
            Err(err) => {
                tracing::debug!(
                    "[open-targets] ignore inaccessible path '{}': {err}",
                    candidate.display()
                );
                continue;
            }
        };
        let kind = if meta.is_file() {
            OpenTargetKind::File
        } else if meta.is_dir() {
            OpenTargetKind::Folder
        } else {
            continue;
        };

        let normalized = normalize_existing_path(&candidate);
        let path_str = normalized.to_string_lossy().into_owned();
        if path_str.is_empty() || !seen.insert(path_str.clone()) {
            continue;
        }
        resolved.push(OpenTarget {
            path: path_str,
            kind,
        });
    }
    resolved
}

/// 将已核实的外部目标登记进 [`pending`] 注册表，并在 `emitter` 可用时发送唤醒事件。
///
/// 即使 `emitter` 尚未就绪（或前端尚未挂载），登记的条目也会保留在 `pending` 注册表中，
/// 由前端 `WorkspaceOpenFileListener` 挂载完成后通过 `claim` 领取。
pub fn enqueue_targets(emitter: Option<&EventEmitter>, targets: &[OpenTarget]) -> usize {
    #[derive(serde::Serialize)]
    struct Payload<'a> {
        request_id: u64,
        path: &'a str,
        kind: OpenTargetKind,
        line: Option<u32>,
    }

    let mut enqueued = 0;
    for target in targets {
        match pending::register_with_kind(
            &target.path,
            target.kind,
            None,
            EXTERNAL_OPEN_TIMEOUT,
            false,
        ) {
            Ok(registered) => {
                enqueued += 1;
                if let Some(emitter) = emitter {
                    crate::event_bridge::emit_event(
                        emitter,
                        WORKSPACE_OPEN_FILE_EVENT,
                        &Payload {
                            request_id: registered.id,
                            path: &target.path,
                            kind: target.kind,
                            line: None,
                        },
                    );
                }
            }
            Err(()) => {
                tracing::warn!(
                    "[open-targets] pending queue is full; dropped '{}'",
                    target.path
                );
                break;
            }
        }
    }
    enqueued
}

/// 解析 `file://` URL 为本地路径，支持百分比 UTF-8 解码、`localhost` 主机名与 Windows 盘符。
fn parse_file_url(raw: &str) -> Option<PathBuf> {
    let rest = raw
        .strip_prefix("file://")
        .or_else(|| raw.strip_prefix("FILE://"))
        .or_else(|| {
            if raw.len() >= 7 && raw[..7].eq_ignore_ascii_case("file://") {
                Some(&raw[7..])
            } else {
                None
            }
        })?;

    // 去掉 query 与 fragment。
    let without_suffix = rest.split(['?', '#']).next().unwrap_or(rest);

    // 剥离 authority（空或 localhost）；UNC 主机保留为 `//host/path`。
    let raw_path = if without_suffix.starts_with('/') {
        without_suffix.to_owned()
    } else {
        let (host, tail) = match without_suffix.find('/') {
            Some(idx) => (&without_suffix[..idx], &without_suffix[idx..]),
            None => (without_suffix, ""),
        };
        if host.eq_ignore_ascii_case("localhost") {
            tail.to_owned()
        } else if !host.is_empty() {
            format!("//{host}{tail}")
        } else {
            return None;
        }
    };

    let decoded = percent_decode_utf8(&raw_path)?;
    if decoded.is_empty() || decoded.contains('\0') {
        return None;
    }

    // Windows 盘符 URL 形式：`file:///C:/Users/foo.md` -> `C:/Users/foo.md`。
    let normalized = strip_leading_slash_for_windows_drive(&decoded);
    Some(PathBuf::from(normalized))
}

fn strip_leading_slash_for_windows_drive(path: &str) -> &str {
    let bytes = path.as_bytes();
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && (bytes.len() == 3 || bytes[3] == b'/' || bytes[3] == b'\\')
    {
        &path[1..]
    } else {
        path
    }
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn has_non_file_uri_scheme(input: &str) -> bool {
    let Some(idx) = input.find("://") else {
        return false;
    };
    let scheme = &input[..idx];
    !scheme.is_empty()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        && !scheme.eq_ignore_ascii_case("file")
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn from_hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn normalize_existing_path(path: &Path) -> PathBuf {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    strip_windows_verbatim_prefix(canonical)
}

fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(stripped) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{stripped}"));
        }
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_cli_args_ignores_flags_and_resolves_relative_paths() {
        let cwd = Path::new("/workspace/demo");
        let args = [
            "/usr/bin/berth-gui",
            "--headless",
            "--credential-helper",
            "--type=renderer",
            "-psn_0_12345",
            "berth://open?x=1",
            "https://example.com/doc.pdf",
            "notes/readme.md",
            "/abs/paper.pdf",
            "--",
            "-weird-file.txt",
        ];

        let parsed = parse_cli_args(args, Some(cwd));
        assert_eq!(
            parsed,
            vec![
                PathBuf::from("/workspace/demo/notes/readme.md"),
                PathBuf::from("/abs/paper.pdf"),
                PathBuf::from("/workspace/demo/-weird-file.txt"),
            ]
        );
    }

    #[test]
    fn parse_file_url_decodes_utf8_spaces_and_windows_drive() {
        assert_eq!(
            parse_raw_target("file:///Users/alice/My%20Docs/%E6%B5%8B%E8%AF%95.md", None),
            Some(PathBuf::from("/Users/alice/My Docs/测试.md"))
        );
        assert_eq!(
            parse_raw_target("file://localhost/tmp/hello%20world.pdf?page=2#top", None),
            Some(PathBuf::from("/tmp/hello world.pdf"))
        );
        assert_eq!(
            parse_raw_target("file:///C:/Users/alice/demo%20file.txt", None),
            Some(PathBuf::from("C:/Users/alice/demo file.txt"))
        );
        assert_eq!(
            parse_raw_target(r"C:\Users\alice\readme.md", Some(Path::new("/ignored"))),
            Some(PathBuf::from(r"C:\Users\alice\readme.md"))
        );
    }

    #[test]
    fn resolve_targets_distinguishes_files_folders_and_deduplicates_in_order() {
        let temp = tempfile::tempdir().expect("tempdir");
        let dir = temp.path().join("project");
        std::fs::create_dir(&dir).expect("create dir");
        let file_a = temp.path().join("a.md");
        let file_b = dir.join("b.pdf");
        std::fs::write(&file_a, "# hi").expect("write a");
        std::fs::write(&file_b, "%PDF-1.4").expect("write b");

        let missing = temp.path().join("does-not-exist.txt");
        let targets = resolve_targets([
            file_a.clone(),
            missing,
            dir.clone(),
            file_b.clone(),
            file_a.clone(),
        ]);

        assert_eq!(targets.len(), 3);
        assert_eq!(targets[0].kind, OpenTargetKind::File);
        assert!(targets[0].path.ends_with("a.md"));
        assert_eq!(targets[1].kind, OpenTargetKind::Folder);
        assert!(targets[1].path.ends_with("project"));
        assert_eq!(targets[2].kind, OpenTargetKind::File);
        assert!(targets[2].path.ends_with("b.pdf"));
    }

    #[test]
    fn enqueue_targets_registers_pending_entries_for_files_and_folders() {
        // 登记表是进程级的，与 pending 的测试共用一把锁。
        let _guard = pending::tests::isolated();
        let temp = tempfile::tempdir().expect("tempdir");
        let dir = temp.path().join("ws-folder");
        std::fs::create_dir(&dir).expect("create dir");
        let file = temp.path().join("doc.md");
        std::fs::write(&file, "hello").expect("write file");

        let targets = resolve_targets([file, dir]);
        assert_eq!(targets.len(), 2);

        let count = enqueue_targets(None, &targets);
        assert_eq!(count, 2);

        let claimed = pending::claim();
        let file_entry = claimed
            .iter()
            .find(|c| c.path == targets[0].path)
            .expect("file entry claimed");
        let folder_entry = claimed
            .iter()
            .find(|c| c.path == targets[1].path)
            .expect("folder entry claimed");

        assert_eq!(file_entry.kind, OpenTargetKind::File);
        assert_eq!(folder_entry.kind, OpenTargetKind::Folder);
        assert!(file_entry.request_id < folder_entry.request_id);

        // 清理测试登记条目，避免影响同一进程中的其他单测。
        pending::complete(
            file_entry.request_id,
            pending::OpenFileOutcome::Opened {
                path: targets[0].path.clone(),
                line: None,
            },
        );
        pending::complete(
            folder_entry.request_id,
            pending::OpenFileOutcome::Opened {
                path: targets[1].path.clone(),
                line: None,
            },
        );
    }
}
