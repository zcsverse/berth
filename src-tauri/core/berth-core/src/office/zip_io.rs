//! 安全的 OOXML ZIP 读写与原子写回层。
//!
//! 安全护栏：
//! - 限制条目数、单条目解压字节数、总解压字节数（防 ZIP 炸弹）；
//! - 识别 OLE2 魔数（受密码保护的加密 OOXML 或旧版 `.doc`/`.ppt`/`.xls`）；
//! - 局部修改写回时，未改动的媒体/样式/主题/关系等条目经 `raw_copy_file` 字节级原样拷贝；
//! - 写入同目录临时文件、二次校验 ZIP 完整性后原子 rename 替换目标文件。

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{Cursor, Read, Seek, Write};
use std::path::Path;

use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use super::OfficeError;

/// ZIP 防炸弹阈值：最多条目数。
pub const MAX_ZIP_ENTRIES: usize = 2048;
/// ZIP 防炸弹阈值：单条目最大解压字节数（50 MiB）。
pub const MAX_SINGLE_ENTRY_BYTES: u64 = 50 * 1024 * 1024;
/// ZIP 防炸弹阈值：整包最大解压字节数（200 MiB）。
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 200 * 1024 * 1024;

/// OLE2 Compound File 魔数（加密 OOXML 与旧版 `.doc`/`.ppt`/`.xls` 共用）。
const OLE2_MAGIC: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

/// 已校验通过的 OOXML ZIP 只读句柄。
pub struct SafeOoxmlZip {
    archive: ZipArchive<Cursor<Vec<u8>>>,
}

impl SafeOoxmlZip {
    /// 从磁盘文件打开并执行魔数、结构与防炸弹校验。
    pub fn open(path: &Path) -> Result<Self, OfficeError> {
        let bytes = std::fs::read(path).map_err(|e| OfficeError::Io(e.to_string()))?;
        Self::from_bytes(bytes)
    }

    /// 从内存字节打开并校验。
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self, OfficeError> {
        if bytes.len() >= OLE2_MAGIC.len() && bytes[..8] == OLE2_MAGIC {
            return Err(OfficeError::EncryptedOrLegacy(
                "file is encrypted (password-protected) or legacy binary Office format".into(),
            ));
        }
        let mut archive = ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| OfficeError::Corrupted(format!("invalid OOXML zip archive: {e}")))?;

        validate_archive_limits(&mut archive)?;
        Ok(Self { archive })
    }

    /// 列出压缩包内所有条目名。
    pub fn entry_names(&self) -> Vec<String> {
        self.archive.file_names().map(str::to_string).collect()
    }

    /// 读取指定条目的原始字节（受单条目解压上限保护）。
    pub fn read_entry_bytes(&mut self, name: &str) -> Result<Option<Vec<u8>>, OfficeError> {
        let mut file = match self.archive.by_name(name) {
            Ok(f) => f,
            Err(zip::result::ZipError::FileNotFound) => return Ok(None),
            Err(e) => return Err(OfficeError::Corrupted(format!("zip entry `{name}`: {e}"))),
        };
        let mut buf = Vec::new();
        let mut limited = (&mut file).take(MAX_SINGLE_ENTRY_BYTES + 1);
        limited
            .read_to_end(&mut buf)
            .map_err(|e| OfficeError::Corrupted(format!("reading zip entry `{name}`: {e}")))?;
        if buf.len() as u64 > MAX_SINGLE_ENTRY_BYTES {
            return Err(OfficeError::ZipLimitExceeded(format!(
                "entry `{name}` exceeds max uncompressed size ({MAX_SINGLE_ENTRY_BYTES} bytes)"
            )));
        }
        Ok(Some(buf))
    }

    /// 读取指定条目的 UTF-8 文本（如 XML 文件）。
    pub fn read_entry_utf8(&mut self, name: &str) -> Result<Option<String>, OfficeError> {
        let Some(bytes) = self.read_entry_bytes(name)? else {
            return Ok(None);
        };
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|e| OfficeError::Corrupted(format!("non-UTF-8 XML entry `{name}`: {e}")))
    }
}

/// 检查 ZIP 条目数与声明的解压体积上限。
fn validate_archive_limits<R: Read + Seek>(archive: &mut ZipArchive<R>) -> Result<(), OfficeError> {
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(OfficeError::ZipLimitExceeded(format!(
            "archive has {} entries, exceeding limit {MAX_ZIP_ENTRIES}",
            archive.len()
        )));
    }
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|e| OfficeError::Corrupted(format!("corrupted zip entry #{i}: {e}")))?;
        let size = entry.size();
        if size > MAX_SINGLE_ENTRY_BYTES {
            return Err(OfficeError::ZipLimitExceeded(format!(
                "entry `{}` declares {} bytes, exceeding single-entry limit {MAX_SINGLE_ENTRY_BYTES}",
                entry.name(),
                size
            )));
        }
        total = total.saturating_add(size);
        if total > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(OfficeError::ZipLimitExceeded(format!(
                "archive uncompressed size exceeds limit {MAX_TOTAL_UNCOMPRESSED_BYTES} bytes"
            )));
        }
    }
    Ok(())
}

/// 局部无损写回 OOXML ZIP：
/// - `overrides` 中的条目以新内容覆盖（若原包不存在则追加）；
/// - `removals` 中的条目从输出包移除；
/// - 其余条目经 `raw_copy_file` 字节级原样拷贝（图片、样式、主题、批注、页眉页脚 100% 保真）；
/// - 写同目录临时文件、二次校验 ZIP 可打开后再原子替换目标文件。
pub fn rewrite_zip_atomic(
    path: &Path,
    overrides: &BTreeMap<String, Vec<u8>>,
    removals: &BTreeSet<String>,
) -> Result<(), OfficeError> {
    let original_bytes = std::fs::read(path).map_err(|e| OfficeError::Io(e.to_string()))?;
    let mut src = ZipArchive::new(Cursor::new(original_bytes))
        .map_err(|e| OfficeError::Corrupted(format!("invalid source OOXML zip: {e}")))?;
    validate_archive_limits(&mut src)?;

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| OfficeError::Io(format!("create temp file: {e}")))?;

    {
        let mut writer = ZipWriter::new(tmp.as_file_mut());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let mut written = BTreeSet::new();

        for i in 0..src.len() {
            let entry = src
                .by_index_raw(i)
                .map_err(|e| OfficeError::Corrupted(format!("zip raw entry #{i}: {e}")))?;
            let name = entry.name().to_string();
            if removals.contains(&name) {
                continue;
            }
            if let Some(new_bytes) = overrides.get(&name) {
                drop(entry);
                writer
                    .start_file(&name, opts)
                    .map_err(|e| OfficeError::Io(format!("zip start `{name}`: {e}")))?;
                writer
                    .write_all(new_bytes)
                    .map_err(|e| OfficeError::Io(format!("zip write `{name}`: {e}")))?;
                written.insert(name);
            } else {
                writer
                    .raw_copy_file(entry)
                    .map_err(|e| OfficeError::Io(format!("zip raw_copy `{name}`: {e}")))?;
                written.insert(name);
            }
        }

        // 追加新增条目（如新增幻灯片）
        for (name, new_bytes) in overrides {
            if !written.contains(name) && !removals.contains(name) {
                writer
                    .start_file(name, opts)
                    .map_err(|e| OfficeError::Io(format!("zip start new `{name}`: {e}")))?;
                writer
                    .write_all(new_bytes)
                    .map_err(|e| OfficeError::Io(format!("zip write new `{name}`: {e}")))?;
            }
        }

        writer
            .finish()
            .map_err(|e| OfficeError::Io(format!("zip finish: {e}")))?;
    }

    verify_and_persist(tmp, path)
}

/// 原子创建全新 OOXML ZIP 文件。
pub fn write_new_zip_atomic(
    path: &Path,
    entries: &BTreeMap<String, Vec<u8>>,
) -> Result<(), OfficeError> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if !parent.exists() {
        std::fs::create_dir_all(parent).map_err(|e| OfficeError::Io(e.to_string()))?;
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| OfficeError::Io(format!("create temp file: {e}")))?;

    {
        let mut writer = ZipWriter::new(tmp.as_file_mut());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, bytes) in entries {
            writer
                .start_file(name, opts)
                .map_err(|e| OfficeError::Io(format!("zip start `{name}`: {e}")))?;
            writer
                .write_all(bytes)
                .map_err(|e| OfficeError::Io(format!("zip write `{name}`: {e}")))?;
        }
        writer
            .finish()
            .map_err(|e| OfficeError::Io(format!("zip finish: {e}")))?;
    }

    verify_and_persist(tmp, path)
}

/// 原子写回完整 OOXML 二进制字节（先经 `SafeOoxmlZip` 结构与防炸弹校验，再经同目录临时文件原子替换）。
pub fn write_raw_zip_atomic(path: &Path, bytes: &[u8]) -> Result<(), OfficeError> {
    SafeOoxmlZip::from_bytes(bytes.to_vec())?;

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| OfficeError::Io(format!("create temp file: {e}")))?;
    tmp.as_file_mut()
        .write_all(bytes)
        .map_err(|e| OfficeError::Io(format!("write temp file: {e}")))?;

    verify_and_persist(tmp, path)
}

fn verify_and_persist(tmp: tempfile::NamedTempFile, target: &Path) -> Result<(), OfficeError> {
    tmp.as_file()
        .sync_all()
        .map_err(|e| OfficeError::Io(format!("sync temp file: {e}")))?;

    // 二次校验写出的 ZIP 完整性，绝不把损坏文件替换到原路径。
    let verify_file = File::open(tmp.path())
        .map_err(|e| OfficeError::Io(format!("reopen temp zip for verify: {e}")))?;
    let mut verify_zip = ZipArchive::new(verify_file)
        .map_err(|e| OfficeError::Corrupted(format!("written zip failed verification: {e}")))?;
    validate_archive_limits(&mut verify_zip)?;
    drop(verify_zip);

    tmp.persist(target)
        .map_err(|e| OfficeError::Io(format!("atomic replace failed: {}", e.error)))?;
    Ok(())
}
