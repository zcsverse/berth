//! 给终端 Agent 准备「能直接当文本读」的文件路径（`content.list`、`berth.find`）。
//!
//! 本来就是文本的文件给原路径；PDF（pdftotext）、Office、
//! 画板、网页、面板和未保存的修改写成一份文字版，放在 [`paths::reading_copies_dir`]；
//! 文件类先解析成 [`Document`]，写法只在 [`crate::reading`] 一处。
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
use tokio::sync::Semaphore;

use crate::platform::paths;
use crate::reading::{self, drawing, office, truncate_text, Block, Document, Section, Summary, MAX_TEXT_BYTES, TRUNCATED_SUFFIX};

const EXTRACTOR_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_EXTRACTOR_STDERR_BYTES: u64 = 16 * 1024;
const MAX_OFFICE_BYTES: u64 = 256 * 1024 * 1024;
/// 一次只解析一份 Office 文件：最坏的坏文件一份就要近 1 GB。解析停不下来，超时后仍占着名额到跑完。
static OFFICE_READER: Semaphore = Semaphore::const_new(1);
/// 探测未知二进制文件的前缀字节数。
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
/// 文字版目录的上限（正在列出的不淘汰）。
const MAX_COPIES: usize = 64;
const MAX_COPIES_BYTES: u64 = 64 * 1024 * 1024;

/// 一份文字版。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct TextCopy {
    pub path: PathBuf,
    pub summary: Summary,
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
    let is_pdf = has_extension(path, &["pdf"]);
    let is_drawing = drawing::is_drawing(path);
    if !is_pdf && !is_drawing && !office::is_office(path) {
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
    let document = if is_pdf {
        match extract_with_pdftotext(path).await {
            Ok(text) => {
                let mut document = pdf_document(&text);
                if let Some(document) = document.as_mut() {
                    let path = path.to_owned();
                    if crate::rt::spawn_blocking(move || has_ink(&path)).await.unwrap_or(false) {
                        document.notes.push(INK_NOTE.into());
                    }
                }
                Ok(document)
            }
            Err(reason) => Err(reason),
        }
    } else if is_drawing {
        match read_drawing(path).await {
            Some(document) => Ok(Some(document)),
            // 空文件、写坏的画板：照普通文件给原文。
            None => return classify(path).await,
        }
    } else {
        read_office(path).await.map(Some)
    };
    let result = match document {
        Ok(Some(document)) => {
            let title = path.file_name().unwrap_or_default().to_string_lossy();
            match readable_document(&title, &path.to_string_lossy(), document) {
                copy @ Readable::Copy(_) => copy,
                failed => return failed,
            }
        }
        Ok(None) if is_pdf => Readable::None("scanned PDF without a text layer".into()),
        Ok(None) => Readable::None("the document has no text".into()),
        // 失败不缓存：装好工具后再取应当成功。
        Err(reason) => return Readable::None(reason),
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

/// 把解析好的内容写成文字版。`key` 标识来源，决定文件名。
pub(crate) fn readable_document(title: &str, key: &str, document: Document) -> Readable {
    let (text, summary) = reading::write(document, MAX_TEXT_BYTES);
    match write_copy(title, key, "txt", &text) {
        Ok(path) => Readable::Copy(TextCopy { path, summary }),
        Err(error) => Readable::None(format!("cannot write the text copy: {error}")),
    }
}

/// 为什么这个路径读不了；能读时为 `None`。
pub(crate) async fn unreadable(path: &Path) -> Option<String> {
    let checked = async {
        // 先看类型再打开：打开管道会一直等。
        let meta = tokio::fs::metadata(path).await?;
        if meta.is_file() {
            tokio::fs::File::open(path).await?;
        }
        Ok::<_, std::io::Error>(meta)
    };
    match checked.await {
        Ok(meta) if meta.is_dir() => Some("this is a directory, not a file".into()),
        Ok(meta) if !meta.is_file() => Some("this is not a regular file".into()),
        Ok(_) => None,
        Err(error) => Some(match error.kind() {
            std::io::ErrorKind::NotFound => "the file does not exist".into(),
            std::io::ErrorKind::PermissionDenied => "no permission to read it".into(),
            _ => error.to_string(),
        }),
    }
}

/// 为磁盘上没有的正文（未保存修改、网页、面板）准备文字版，原样写出，行号与编辑器里一致。
pub(crate) fn readable_text(title: &str, key: &str, ext: &str, text: String, cut: bool) -> Readable {
    if text.trim().is_empty() {
        return Readable::None("no text".into());
    }
    let (text, over) = truncate_text(text, MAX_TEXT_BYTES);
    let text = if cut && !over { text + TRUNCATED_SUFFIX } else { text };
    match write_copy(title, key, ext, &text) {
        Ok(path) => Readable::Copy(TextCopy { path, summary: Summary { truncated: cut || over, ..Summary::default() } }),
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

const INK_NOTE: &str = "The user has handwriting or pen marks on this PDF, and they are not in this text. To see them, render the page and look at the image: `pdftoppm -r 110 -png -f PAGE -l PAGE ORIGINAL OUT`.";

/// 文件里有没有手写批注。分块找，不把整份文件读进内存。
// ponytail: 只认明文写出的批注（Berth 就这样存），压缩进对象流的认不出；擦掉的笔迹留在旧版本里时会多提示一次。
fn has_ink(path: &Path) -> bool {
    use std::io::Read;
    const MARKS: [&[u8]; 2] = [b"/Subtype /Ink", b"/Subtype/Ink"];
    const KEEP: usize = 12;
    let Ok(mut file) = std::fs::File::open(path) else { return false };
    let mut buffer = vec![0; 256 * 1024];
    let mut kept = 0;
    while let Ok(read @ 1..) = file.read(&mut buffer[kept..]) {
        let end = kept + read;
        if MARKS.iter().any(|mark| buffer[..end].windows(mark.len()).any(|part| part == *mark)) {
            return true;
        }
        // 标记可能跨两块，留下结尾接着找。
        kept = end.min(KEEP);
        buffer.copy_within(end - kept..end, 0);
    }
    false
}

/// pdftotext 用换页符分页，一页一段；整份都没有文字时为 `None`。
fn pdf_document(text: &str) -> Option<Document> {
    if text.trim().is_empty() {
        return None;
    }
    let pages: Vec<&str> = text.strip_suffix('\u{c}').unwrap_or(text).split('\u{c}').collect();
    let blank: Vec<usize> =
        pages.iter().enumerate().filter(|(_, page)| page.trim().is_empty()).map(|(index, _)| index + 1).collect();
    // 取到上限就停，后面还有几页不知道。
    let truncated = text.len() > MAX_TEXT_BYTES;
    Some(Document {
        about: format!(
            "PDF, {}{} page{}",
            if truncated { "at least " } else { "" },
            pages.len(),
            if pages.len() == 1 { "" } else { "s" }
        ),
        notes: (!blank.is_empty())
            .then(|| format!("No text on page{} {} (scanned or blank).", if blank.len() == 1 { "" } else { "s" }, ranges(&blank)))
            .into_iter()
            .collect(),
        // 分栏正文要按阅读顺序，选中的文字才定位得到，所以不默认用 `-layout`。
        origin: "Table cells are listed one per line; `pdftotext -layout -f PAGE -l PAGE ORIGINAL -` keeps the columns.".into(),
        truncated,
        sections: pages
            .iter()
            .enumerate()
            .map(|(index, page)| Section {
                at: Some(format!("Page {}", index + 1)),
                blocks: vec![Block::Text((*page).to_owned())],
            })
            .collect(),
    })
}

/// `[1, 3, 4, 5]` → `1, 3-5`；数字已从小到大排好。
fn ranges(numbers: &[usize]) -> String {
    let runs = numbers.chunk_by(|a, b| a + 1 == *b);
    let shown: Vec<String> = runs
        .map(|run| if run.len() == 1 { run[0].to_string() } else { format!("{}-{}", run[0], run[run.len() - 1]) })
        .collect();
    shown.join(", ")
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

async fn read_drawing(path: &Path) -> Option<Document> {
    let path = path.to_owned();
    crate::rt::spawn_blocking(move || drawing::parse(&std::fs::read_to_string(path).ok()?)).await.ok()?
}

async fn read_office(path: &Path) -> Result<Document, String> {
    let path = path.to_owned();
    let work = async {
        let permit = OFFICE_READER.acquire().await.map_err(|error| error.to_string())?;
        crate::rt::spawn_blocking(move || {
            let _permit = permit;
            let failed = |error: std::io::Error| format!("cannot be read: {error}");
            if std::fs::metadata(&path).map_err(failed)?.len() > MAX_OFFICE_BYTES {
                return Err("the file is too large to read".into());
            }
            office::parse(&path, std::fs::read(&path).map_err(failed)?, MAX_TEXT_BYTES)
        })
        .await
        .map_err(|error| format!("cannot be read: {error}"))?
    };
    tokio::time::timeout(EXTRACTOR_TIMEOUT, work)
        .await
        .unwrap_or_else(|_| Err(format!("reading it took more than {} seconds", EXTRACTOR_TIMEOUT.as_secs())))
}

async fn extract_with_pdftotext(path: &Path) -> Result<String, String> {
    let Some(binary) = locate_binary("pdftotext") else {
        return Err("pdftotext is not installed, so its text is not available".into());
    };

    run_text_extractor(Command::new(binary).arg(path).arg("-"), "pdftotext").await
}

async fn run_text_extractor(command: &mut Command, name: &str) -> Result<String, String> {
    let mut child = match command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return Err(format!("Unable to run {name}: {error}")),
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err(format!("{name} did not provide a stdout pipe"));
    };
    let stderr = child.stderr.take();
    let mut stdout_task = tokio::spawn(async move {
        let mut bytes = Vec::new();
        stdout
            .take((MAX_TEXT_BYTES + 1) as u64)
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
            return Err(format!("{name} output read failed: {error}"));
        }
        Ok(Err(error)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stderr_task.await;
            return Err(format!("{name} output task failed: {error}"));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stdout_task.await;
            let _ = stderr_task.await;
            return Err(format!("{name} timed out after {} seconds", EXTRACTOR_TIMEOUT.as_secs()));
        }
    };
    let output_truncated = stdout.len() > MAX_TEXT_BYTES;
    if output_truncated {
        let _ = child.kill().await;
    }
    let status = match tokio::time::timeout(EXTRACTOR_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(error)) => {
            let _ = stderr_task.await;
            return Err(format!("{name} wait failed: {error}"));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = stderr_task.await;
            return Err(format!("{name} timed out while finishing"));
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
        return Err(detail);
    }

    // 多取的那一点让 `reading::write` 看出超限，截断和注明都在那里。
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

fn locate_binary(name: &str) -> Option<PathBuf> {
    which::which(name).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 不靠插件也不靠外部程序；读不了的说原因，不把原文件当文本给出去。
    #[tokio::test]
    async fn office_files_are_read_by_berth_itself() {
        use crate::office::{create, CreateSpec};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.docx");
        create(&path, &CreateSpec::Docx { title: Some("合同".into()), blocks: vec![] }).unwrap();
        let Readable::Copy(copy) = readable_file(&path).await else { panic!("Office files have a text version") };
        let text = std::fs::read_to_string(&copy.path).unwrap();
        assert_eq!((copy.summary.titles, text.lines().nth(copy.summary.sections[0])), (vec!["合同".into()], Some("/body/p[1] # 合同")));
        std::fs::write(&path, "not a document").unwrap();
        assert!(matches!(readable_file(&path).await, Readable::None(why) if why.contains("damaged")));
    }

    #[test]
    fn pages_without_text_are_named() {
        let document = pdf_document("a\nb\n\u{c} \n\u{c}c\u{c}\u{c}\n\u{c}\u{c}d\u{c}").unwrap();
        assert_eq!(document.about, "PDF, 7 pages");
        assert_eq!(document.notes, ["No text on pages 2, 4-6 (scanned or blank)."]);
        let (text, summary) = reading::write(document, 1_000);
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(summary.sections.len(), 7);
        assert!(summary.sections.iter().enumerate().all(|(i, line)| lines[line - 1] == format!("--- Page {} ---", i + 1)));
        assert!(pdf_document("a\u{c}").unwrap().notes.is_empty());
        assert_eq!(pdf_document("\u{c}\n\u{c}"), None);
    }

    #[test]
    fn handwriting_is_found_even_across_read_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.pdf");
        for (before, mark, found) in [
            (10, "/Subtype /Ink", true),
            (256 * 1024 - 5, "/Subtype /Ink", true),
            (256 * 1024 - 12, "/Subtype/Ink", true),
            (10, "/Subtype /Link", false),
        ] {
            std::fs::write(&path, format!("{}{mark} >>", " ".repeat(before))).unwrap();
            assert_eq!(has_ink(&path), found, "{before} {mark}");
        }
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
        assert!(cut.summary.truncated && std::fs::read_to_string(cut.path).unwrap().ends_with(TRUNCATED_SUFFIX));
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
        let board = file("a.excalidraw", br#"{"elements":[{"id":"a","type":"rectangle","x":1,"y":2,"width":3,"height":4}]}"#);
        let Readable::Copy(copy) = readable_file(&board).await else { panic!("drawings are converted") };
        assert!(std::fs::read_to_string(copy.path).unwrap().contains("#0 rectangle [1,2,3,4]"));
        assert_eq!(readable_file(&file("bad.excalidraw", b"{")).await, Readable::Original);
        // 坏 PDF 也不能把原文件当文本给出去。
        assert!(matches!(readable_file(&file("a.pdf", b"%PDF-1.4 broken")).await, Readable::None(_)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn every_unreadable_path_has_its_own_reason() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.md");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(unreadable(&file).await, None);
        assert_eq!(unreadable(dir.path()).await.as_deref(), Some("this is a directory, not a file"));
        assert_eq!(unreadable(&dir.path().join("gone")).await.as_deref(), Some("the file does not exist"));
        assert_eq!(unreadable(Path::new("/dev/null")).await.as_deref(), Some("this is not a regular file"));
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        // root 不受权限位限制。
        if std::fs::File::open(&file).is_err() {
            assert_eq!(unreadable(&file).await.as_deref(), Some("no permission to read it"));
        }
    }

    /// `scripts/reading-eval/run.py` 用它把样本转成文字版：输入、输出目录由环境变量给出。
    #[tokio::test]
    #[ignore = "由 scripts/reading-eval/run.py 调用"]
    async fn write_reading_eval_texts() {
        let dir = |name| PathBuf::from(std::env::var_os(name).unwrap());
        let (samples, out) = (dir("READING_EVAL_SAMPLES"), dir("READING_EVAL_OUT"));
        for sample in std::fs::read_dir(samples).unwrap() {
            let sample = sample.unwrap().path();
            let Readable::Copy(copy) = readable_file(&sample).await else { panic!("no text for {sample:?}") };
            std::fs::copy(copy.path, out.join(sample.file_name().unwrap()).with_extension("txt")).unwrap();
        }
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
