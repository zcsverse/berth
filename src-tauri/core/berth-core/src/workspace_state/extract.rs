//! 给终端 Agent 准备「能直接当文本读」的文件路径（`content.list`）。
//!
//! 本来就是文本的文件给原路径；PDF（pdftotext）、Office（启用插件的 `org.berth.extract`）、
//! 网页、面板和未保存的修改写成一份文字版，放在 [`paths::reading_copies_dir`]。
//! 文字版只是缓存：文件类从源文件派生，源的大小或修改时间一变就重抽；其余每次用现取的正文比对，
//! 变了才重写。目录超过上限时淘汰最久没用的。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::platform::paths;

/// 单份文字版的正文上限；超过时截断并注明。
const MAX_DOCUMENT_CONTENT_CHARS: usize = 16 * 1024 * 1024;
const OFFICE_MAX_LINES: &str = "100000";
const EXTRACTOR_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_EXTRACTOR_STDERR_BYTES: u64 = 16 * 1024;
/// 探测未知二进制文件的前缀字节数。
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
/// 文字版目录的上限（正在列出的不淘汰）。
const MAX_COPIES: usize = 64;
const MAX_COPIES_BYTES: u64 = 64 * 1024 * 1024;

/// 一份文字版。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct TextCopy {
    pub path: PathBuf,
    pub truncated: bool,
    /// PDF 每页标记行（`--- Page N ---`）的行号，从 1 开始。
    pub pages: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Readable {
    /// 原文件就是文本。
    Original,
    Copy(TextCopy),
    /// 没有可读文字，附原因。
    None(String),
}

/// 源文件 → （大小、修改时间、结果）。大小或修改时间不同，或文字版已被淘汰，就重新抽取。
type Prepared = HashMap<PathBuf, (u64, SystemTime, Readable)>;
static PREPARED: Mutex<Option<Prepared>> = Mutex::new(None);

/// 为一个磁盘文件准备可读路径。
pub(crate) async fn readable_file(path: &Path) -> Readable {
    use berth_tool_core::file_tools;
    let is_pdf = has_extension(path, &["pdf"]);
    if !is_pdf && file_tools::provider_for(file_tools::EXTRACT, path).is_none() {
        return classify(path).await;
    }
    let version = tokio::fs::metadata(path)
        .await
        .ok()
        .and_then(|meta| Some((meta.len(), meta.modified().ok()?)));
    if let Some((len, modified)) = version {
        let prepared = PREPARED.lock().expect("text copy cache lock");
        if let Some((_, _, hit)) = prepared
            .as_ref()
            .and_then(|map| map.get(path))
            .filter(|(old_len, old_modified, _)| (*old_len, *old_modified) == (len, modified))
        {
            match hit {
                Readable::Copy(copy) if !touch(&copy.path) => {}
                _ => return hit.clone(),
            }
        }
    }
    let (text, truncated, note) = if is_pdf {
        extract_with_pdftotext(path).await
    } else {
        extract_with_plugin(path).await
    };
    let Some(text) = text else {
        // 失败不缓存：装好工具后再取应当成功。
        return Readable::None(note.unwrap_or_else(|| "no text could be extracted".into()));
    };
    let result = if text.trim().is_empty() {
        Readable::None(if is_pdf {
            "scanned PDF without a text layer".into()
        } else {
            "the document has no text".into()
        })
    } else {
        // officecli 按行数截断时，末尾自带一行说明。
        let truncated = truncated
            || (!is_pdf && text.trim_end().lines().last().is_some_and(|line| line.starts_with("... (showed")));
        let (text, pages) = if is_pdf { mark_pages(&text) } else { (text, Vec::new()) };
        let title = path.file_name().unwrap_or_default().to_string_lossy();
        match write_copy(&title, &path.to_string_lossy(), "txt", &text) {
            Ok(path) => Readable::Copy(TextCopy { path, truncated, pages }),
            Err(error) => return Readable::None(format!("cannot write the text copy: {error}")),
        }
    };
    if let Some((len, modified)) = version {
        PREPARED
            .lock()
            .expect("text copy cache lock")
            .get_or_insert_with(HashMap::new)
            .insert(path.to_owned(), (len, modified, result.clone()));
    }
    result
}

/// 为磁盘上没有的正文（未保存修改、网页、面板）准备文字版。`key` 标识来源，决定文件名。
pub(crate) fn readable_text(title: &str, key: &str, ext: &str, text: String, cut: bool) -> Readable {
    if text.trim().is_empty() {
        return Readable::None("no text".into());
    }
    let (text, over) = truncate_text(text, MAX_DOCUMENT_CONTENT_CHARS);
    let text = if cut && !over { text + TRUNCATED_SUFFIX } else { text };
    match write_copy(title, key, ext, &text) {
        Ok(path) => Readable::Copy(TextCopy { path, truncated: cut || over, pages: Vec::new() }),
        Err(error) => Readable::None(format!("cannot write the text copy: {error}")),
    }
}

fn has_extension(path: &Path, wanted: &[&str]) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| wanted.iter().any(|item| ext.eq_ignore_ascii_case(item)))
}

/// 文本还是二进制：看开头有没有 NUL。
async fn classify(path: &Path) -> Readable {
    if has_extension(path, &["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "heic", "tiff"]) {
        return Readable::None("image".into());
    }
    let sniff = async {
        let mut bytes = Vec::new();
        let file = tokio::fs::File::open(path).await?;
        file.take(BINARY_SNIFF_BYTES as u64).read_to_end(&mut bytes).await?;
        Ok::<_, std::io::Error>(bytes)
    };
    match sniff.await {
        Ok(bytes) if bytes.contains(&0) => Readable::None("binary file without a text version".into()),
        Ok(_) => Readable::Original,
        Err(error) => Readable::None(format!("cannot be read: {error}")),
    }
}

/// pdftotext 用换页符分页；换成独占一行的页标记，行号才能和页码对上。
fn mark_pages(text: &str) -> (String, Vec<usize>) {
    let body = text.strip_suffix('\u{c}').unwrap_or(text);
    let (mut out, mut pages, mut line) = (String::with_capacity(body.len()), Vec::new(), 1);
    for (index, page) in body.split('\u{c}').enumerate() {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
            line += 1;
        }
        pages.push(line);
        out.push_str(&format!("--- Page {} ---\n", index + 1));
        out.push_str(page);
        line += 1 + page.matches('\n').count();
    }
    (out, pages)
}

/// 刷新修改时间（淘汰时按它排先后）；文件已不在时返回 false。
fn touch(path: &Path) -> bool {
    std::fs::File::options()
        .append(true)
        .open(path)
        .map(|file| {
            let _ = file.set_modified(SystemTime::now());
        })
        .is_ok()
}

/// 建好只有本人能进的目录。它可能在公共的 /tmp 下：不跟随别人放的软链接，也不用别人的目录（改权限会失败）。
pub fn private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    if !std::fs::symlink_metadata(dir)?.is_dir() {
        return Err(std::io::Error::other(format!("{} is not a directory", dir.display())));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// 原子写入文字版并返回路径；内容没变就不重写。文件名 = 标题 + 来源短哈希，同一来源始终同名。
fn write_copy(title: &str, key: &str, ext: &str, text: &str) -> std::io::Result<PathBuf> {
    use std::io::Write;
    let dir = paths::reading_copies_dir();
    private_dir(&dir)?;
    let slug = title
        .split(|c: char| !c.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug: String = slug.chars().take(40).collect();
    let hash: String = Sha256::digest(key).iter().take(4).map(|byte| format!("{byte:02x}")).collect();
    let path = dir.join(format!("{slug}-{hash}.{ext}").trim_start_matches('-'));
    if std::fs::read(&path).is_ok_and(|old| old == text.as_bytes()) && touch(&path) {
        return Ok(path);
    }
    // NamedTempFile 在 Unix 上以 0600 创建，改名后权限不变。
    let mut file = tempfile::NamedTempFile::new_in(&dir)?;
    file.write_all(text.as_bytes())?;
    file.persist(&path).map_err(|error| error.error)?;
    Ok(path)
}

/// 目录超过上限时从最久没用的删起；`keep` 是这次要给出去的，不删。
pub(crate) fn prune_copies(keep: &[PathBuf]) {
    prune(&paths::reading_copies_dir(), keep, MAX_COPIES, MAX_COPIES_BYTES);
}

pub(crate) fn prune(dir: &Path, keep: &[PathBuf], max_files: usize, max_bytes: u64) {
    let mut files: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok().filter(|meta| meta.is_file())?;
            Some((keep.contains(&entry.path()), meta.modified().ok()?, meta.len(), entry.path()))
        })
        .collect();
    files.sort_by_key(|b| std::cmp::Reverse((b.0, b.1)));
    let mut total = 0;
    for (index, (kept, _, len, path)) in files.into_iter().enumerate() {
        total += len;
        if !kept && (index >= max_files || total > max_bytes) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// 在文字版里找选中的文字，返回起止行号。只比较字母数字（大写化同时拆开 ﬁ 这类连字），
/// 所以断行、连字符、Markdown 标记都不影响。`from`、`to` 是所在页的行范围，优先在里面找；
/// 找不到或有多处都返回 `None`，不猜。
pub(crate) fn locate(text: &str, wanted: &str, page: Option<(usize, usize)>) -> Option<(usize, usize)> {
    fn fold(text: &str) -> impl Iterator<Item = char> + '_ {
        text.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_uppercase)
    }
    let needle: String = fold(wanted).collect();
    if needle.is_empty() {
        return None;
    }
    let mut folded = String::with_capacity(text.len());
    let mut starts = Vec::new();
    for line in text.lines() {
        starts.push(folded.len());
        let is_mark = line.strip_prefix("--- Page ").is_some_and(|rest| rest.ends_with(" ---"));
        if !is_mark {
            folded.extend(fold(line));
        }
    }
    let line_at = |offset: usize| starts.partition_point(|start| *start <= offset);
    let hits: Vec<_> = folded
        .match_indices(&needle)
        .map(|(at, _)| (line_at(at), line_at(at + needle.len() - 1)))
        .collect();
    let on_page: Vec<_> = hits
        .iter()
        .filter(|(line, _)| page.is_some_and(|(from, to)| (from..to).contains(line)))
        .collect();
    match (on_page.as_slice(), hits.as_slice()) {
        ([hit], _) => Some(**hit),
        ([], [hit]) => Some(*hit),
        _ => None,
    }
}

const TRUNCATED_SUFFIX: &str = "\n[… truncated by Berth …]";

/// Return `(text, truncated)` while preserving valid UTF-8 boundaries.
fn truncate_text(mut text: String, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text, false);
    }
    if limit <= TRUNCATED_SUFFIX.len() {
        let mut end = limit;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        return (text, true);
    }
    let mut end = limit.saturating_sub(TRUNCATED_SUFFIX.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text.push_str(TRUNCATED_SUFFIX);
    (text, true)
}

/// Office 文本抽取由启用插件的 `org.berth.extract` 提供（`{file}` / `{maxLines}` 占位）。
async fn extract_with_plugin(path: &Path) -> (Option<String>, bool, Option<String>) {
    use berth_tool_core::file_tools;
    let Some(tool) = file_tools::provider_for(file_tools::EXTRACT, path) else {
        return (
            None,
            false,
            Some("no enabled plugin extracts text from this file type".into()),
        );
    };
    let Some(binary) = crate::commands::preview_tools::resolve_bin(&tool.install) else {
        return (
            None,
            false,
            Some(format!(
                "{} is not installed, so its text is not available",
                tool.name
            )),
        );
    };
    let file = path.to_string_lossy();
    run_text_extractor(
        Command::new(binary).args(file_tools::expand_argv(
            &tool.argv,
            &[("file", &file), ("maxLines", OFFICE_MAX_LINES)],
        )),
        &tool.name,
    )
    .await
}

async fn extract_with_pdftotext(path: &Path) -> (Option<String>, bool, Option<String>) {
    let Some(binary) = locate_binary("pdftotext") else {
        return (
            None,
            false,
            Some("pdftotext is not installed, so its text is not available".into()),
        );
    };

    run_text_extractor(Command::new(binary).arg(path).arg("-"), "pdftotext").await
}

async fn run_text_extractor(
    command: &mut Command,
    name: &str,
) -> (Option<String>, bool, Option<String>) {
    let mut child = match command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return (None, false, Some(format!("Unable to run {name}: {error}"))),
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return (
            None,
            false,
            Some(format!("{name} did not provide a stdout pipe")),
        );
    };
    let stderr = child.stderr.take();
    let mut stdout_task = tokio::spawn(async move {
        let mut bytes = Vec::new();
        stdout
            .take((MAX_DOCUMENT_CONTENT_CHARS + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map(|_| bytes)
    });
    let stderr_task = tokio::spawn(async move {
        let Some(stderr) = stderr else {
            return Ok(Vec::new());
        };
        let mut bytes = Vec::new();
        stderr
            .take(MAX_EXTRACTOR_STDERR_BYTES)
            .read_to_end(&mut bytes)
            .await
            .map(|_| bytes)
    });

    let stdout = match tokio::time::timeout(EXTRACTOR_TIMEOUT, &mut stdout_task).await {
        Ok(Ok(Ok(bytes))) => bytes,
        Ok(Ok(Err(error))) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!("{name} output read failed: {error}")),
            );
        }
        Ok(Err(error)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!("{name} output task failed: {error}")),
            );
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stdout_task.await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!(
                    "{name} timed out after {} seconds",
                    EXTRACTOR_TIMEOUT.as_secs()
                )),
            );
        }
    };
    let output_truncated = stdout.len() > MAX_DOCUMENT_CONTENT_CHARS;
    if output_truncated {
        let _ = child.kill().await;
    }
    let status = match tokio::time::timeout(EXTRACTOR_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(error)) => {
            let _ = stderr_task.await;
            return (None, false, Some(format!("{name} wait failed: {error}")));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = stderr_task.await;
            return (
                None,
                false,
                Some(format!("{name} timed out while finishing")),
            );
        }
    };
    let stderr = stderr_task
        .await
        .ok()
        .and_then(Result::ok)
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
        .unwrap_or_default();

    if !status.success() && !output_truncated {
        let detail = if stderr.is_empty() {
            format!("{name} failed with status {status}")
        } else {
            format!("{name} failed: {stderr}")
        };
        return (None, false, Some(detail));
    }

    let text = String::from_utf8_lossy(&stdout).into_owned();
    let (text, truncated) = truncate_text(text, MAX_DOCUMENT_CONTENT_CHARS);
    let note = output_truncated.then(|| format!("{name} output exceeded the context limit"));
    (Some(text), truncated || output_truncated, note)
}

fn locate_binary(name: &str) -> Option<PathBuf> {
    which::which(name).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Office 抽取走启用插件的 `org.berth.extract`：占位符替换后运行 `install.bin`；
    /// 停用后返回说明而不是报错。Unix-only（fixture 是 sh 脚本）。
    #[cfg(unix)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn office_extraction_uses_the_enabled_plugin() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let package = home.path().join("tools/fixture");
        let bin = home.path().join("fixture-extract");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(&bin, "#!/bin/sh\necho \"$1|$2\"\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(
            package.join("tool.json"),
            serde_json::json!({
                "id": "fixture",
                "identity": { "name": "Fixture" },
                "extensions": {
                    "org.berth.extract": { "extensions": ["docx"], "argv": ["{file}", "{maxLines}"] },
                    "org.berth.install": { "bin": "berth-fixture-not-on-path", "paths": { "unix": [bin.to_string_lossy()] } }
                }
            })
            .to_string(),
        )
        .unwrap();
        let doc = home.path().join("a.docx");
        std::fs::write(&doc, b"x").unwrap();

        let lock = berth_tool_core::paths::TEST_ENV_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());
        let text = match readable_file(&doc).await {
            Readable::Copy(copy) => std::fs::read_to_string(copy.path).unwrap(),
            other => panic!("{other:?}"),
        };
        std::fs::write(
            home.path().join("plugins.json"),
            r#"{"version":1,"plugins":{"fixture":{"enabled":false}}}"#,
        )
        .unwrap();
        std::fs::write(&doc, b"\0binary").unwrap();
        let disabled = readable_file(&doc).await;
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }

        assert_eq!(
            text.trim(),
            format!("{}|{OFFICE_MAX_LINES}", doc.display())
        );
        assert!(matches!(disabled, Readable::None(note) if note.contains("binary")));
    }

    #[test]
    fn truncation_preserves_utf8() {
        let (text, truncated) = truncate_text("界".repeat(10), 5);
        assert!(truncated);
        assert!(text.is_char_boundary(text.len()));
    }

    #[test]
    fn pages_are_marked_on_their_own_lines() {
        let (text, pages) = mark_pages("a\nb\n\u{c}c\u{c}\u{c}");
        assert_eq!(text, "--- Page 1 ---\na\nb\n--- Page 2 ---\nc\n--- Page 3 ---\n");
        assert_eq!(pages, [1, 4, 6]);
        let lines: Vec<_> = text.lines().collect();
        assert!(pages.iter().enumerate().all(|(i, line)| lines[line - 1] == format!("--- Page {} ---", i + 1)));
    }

    #[test]
    fn selections_are_located_across_line_breaks_and_hyphens() {
        let text = "--- Page 1 ---\nThe model is ef\u{FB01}-\ncient and\nfast.\n--- Page 2 ---\nfast.\n选中的\n中文。\n";
        assert_eq!(locate(text, "efficient AND  fast", None), Some((2, 4)));
        assert_eq!(locate(text, "选中的中文", None), Some((7, 8)));
        // 两处相同：知道页码才定得下来，否则不猜。
        assert_eq!(locate(text, "fast", None), None);
        assert_eq!(locate(text, "fast", Some((5, 9))), Some((6, 6)));
        assert_eq!(locate(text, "absent", Some((5, 9))), None);
        assert_eq!(locate(text, " — ", None), None);
        // 页标记不是正文。
        assert_eq!(locate(text, "Page 2", None), None);
    }

    #[test]
    fn copies_are_private_stable_and_not_rewritten() {
        let write = |text: &str| match readable_text("My / Doc: v1", "panel:1", "md", text.into(), false) {
            Readable::Copy(copy) => copy.path,
            other => panic!("{other:?}"),
        };
        let path = write("one");
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("My-Doc-v1-") && name.ends_with(".md"), "{name}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            let meta = std::fs::metadata(&path).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);
            let dir = std::fs::metadata(path.parent().unwrap()).unwrap();
            assert_eq!(dir.permissions().mode() & 0o777, 0o700);
            write("one");
            assert_eq!(std::fs::metadata(&path).unwrap().ino(), meta.ino(), "same text must not be rewritten");
        }
        assert_eq!(write("two"), path);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "two");
        assert!(matches!(readable_text("t", "k", "md", " \n".into(), false), Readable::None(_)));
        // 页面已经截断过的正文，文件末尾也要写明。
        let Readable::Copy(cut) = readable_text("t", "cut", "md", "x".into(), true) else { panic!() };
        assert!(cut.truncated && std::fs::read_to_string(cut.path).unwrap().ends_with(TRUNCATED_SUFFIX));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_text_files_keep_their_own_path() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        assert_eq!(readable_file(&file("a.md", b"# hi")).await, Readable::Original);
        assert_eq!(readable_file(&file("a.PNG", b"\x89PNG")).await, Readable::None("image".into()));
        assert!(matches!(readable_file(&file("a.bin", b"a\0b")).await, Readable::None(_)));
        assert!(matches!(readable_file(&dir.path().join("gone.md")).await, Readable::None(_)));
        // 坏 PDF 也不能把原文件当文本给出去。
        assert!(matches!(readable_file(&file("a.pdf", b"%PDF-1.4 broken")).await, Readable::None(_)));
    }

    #[test]
    fn oldest_unlisted_copies_are_dropped_first() {
        let dir = tempfile::tempdir().unwrap();
        let paths: Vec<PathBuf> = (0..5).map(|n| dir.path().join(n.to_string())).collect();
        for (age, path) in paths.iter().enumerate() {
            std::fs::write(path, "1234567890").unwrap();
            let at = SystemTime::now() - Duration::from_secs(age as u64 * 60);
            std::fs::File::options().append(true).open(path).unwrap().set_modified(at).unwrap();
        }
        prune(dir.path(), &paths[4..], 3, 1_000);
        let left = |paths: &[PathBuf]| paths.iter().map(|path| path.exists()).collect::<Vec<_>>();
        assert_eq!(left(&paths), [true, true, false, false, true]);
        prune(dir.path(), &[], 9, 15);
        assert_eq!(left(&paths), [true, false, false, false, false]);
    }
}
