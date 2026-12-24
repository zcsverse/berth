//! 从旧的空间笔记和个人待办只读导入。来源身份固定，重跑不覆盖 Hub 修改或复活已删除记录。
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use berth_mesh::protocol::{ImportSyncItem, SyncKind, MAX_SYNC_META_BYTES};
use berth_mesh::{HubSyncClientError, HubSyncEngine, HubSyncWriteResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{space, tasks::fsutil};

/// 单个允许导入的轻资产文件最大字节数（1 MiB）。
pub const MAX_LOCAL_IMPORT_FILE_BYTES: u64 = 1024 * 1024;

/// 严格排除的目录名清单（顶层及任意嵌套子目录均排除）。
const EXCLUDED_DIRS: &[&str] = &[
    "spaces",
    "skills",
    "plugins",
    "state",
    "backups",
    "logs",
    "run",
    "credentials",
    "node_modules",
];

/// 知识库根下不是笔记的目录：待入库清单与旧版写的目录。
const NOT_NOTE_DIRS: &[&str] = &["待入库", "记录", "交接", "想法", "专家"];

/// 疑似敏感文件名的关键词黑名单（小写子串匹配）。
const FORBIDDEN_NAME_KEYWORDS: &[&str] = &[
    "secret",
    "credential",
    "token",
    "apikey",
    "api_key",
    "private",
    "keychain",
    "password",
];

/// 单个候选文件的迁移计划动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalImportAction {
    /// Hub 上尚不存在，将新建。
    Create,
    /// Hub 上已有记录或墓碑，跳过（0 写入）。
    Skip,
}

/// 单条迁移盘点条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportEntry {
    /// 目标 Hub 同步类型（`knowledge` / `todo`）。
    pub kind: SyncKind,
    /// 按相对路径确定性生成的稳定 ID。
    pub id: String,
    /// 相对于源数据目录的 POSIX 路径（如 `knowledge/arch/sync.md`）。
    pub rel_path: String,
    /// 文件字节数。
    pub bytes: u64,
    /// 本次迁移计划或执行动作。
    pub action: LocalImportAction,
}

/// 按类型汇总的盘点统计。
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KindImportStats {
    /// 纳入迁移的文件数。
    pub files: usize,
    /// 纳入迁移的总字节数。
    pub bytes: u64,
    /// 新增条数。
    pub created: usize,
    /// 兼容旧报告，始终为零。
    pub updated: usize,
    /// 幂等跳过条数。
    pub skipped: usize,
}

/// 本地轻资产一次性迁移报告。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportReport {
    /// 绑定本次确认的目标 Hub 和文件清单，防止确认期间切换网络或新增文件。
    pub preview: String,
    /// 是否为仅盘点不写入的 `--dry-run` 模式。
    pub dry_run: bool,
    /// 扫描的源数据目录路径。
    pub source_dir: String,
    /// 纳入迁移的文件总数。
    pub total_files: usize,
    /// 纳入迁移的总字节数。
    pub total_bytes: u64,
    /// 将新增或已新增条数。
    pub created: usize,
    /// 兼容旧报告，始终为零。
    pub updated: usize,
    /// 幂等跳过条数。
    pub skipped: usize,
    /// 被安全规则排除的文件/条目数（隐藏、密钥、二进制、超大、非法扩展名等）。
    pub excluded: usize,
    /// 按类型汇总的统计。
    pub by_kind: BTreeMap<String, KindImportStats>,
    /// 逐条盘点明细。
    pub entries: Vec<LocalImportEntry>,
}

/// 只遍历明确的正文目录。禁止跟随源目录内的软链接，尤其不能从 spaces 泄漏其他项目文件。
fn scan(root: &Path, node: &str) -> (Vec<(LocalImportEntry, ImportSyncItem)>, usize) {
    let mut files = Vec::new();
    let mut excluded = 0;
    let mut roots = vec![root.join("knowledge"), root.join(space::PERSONAL_DIR)];
    let spaces = root.join(space::SPACES_DIR);
    if spaces.is_dir() && !spaces.is_symlink() {
        if let Ok(entries) = fs::read_dir(spaces) {
            for entry in entries.flatten() {
                if entry.file_type().is_ok_and(|t| t.is_dir())
                    && entry.file_name().to_string_lossy().parse::<u32>().is_ok()
                {
                    roots.push(entry.path().join("knowledge"));
                }
            }
        }
    }
    for dir in roots {
        if !dir.exists() {
            continue;
        }
        let todo = dir == root.join(space::PERSONAL_DIR);
        let entries = walkdir::WalkDir::new(&dir)
            .follow_root_links(false)
            .max_depth(if todo { 1 } else { usize::MAX })
            .sort_by_file_name()
            .into_iter()
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy().to_ascii_lowercase();
                // 与旧知识库同一口径：库根的 README.md、待入库和旧版目录不是笔记。
                if !todo && e.depth() == 1 {
                    let skip = if e.file_type().is_dir() {
                        NOT_NOTE_DIRS.contains(&name.as_str())
                    } else {
                        name == "readme.md"
                    };
                    if skip {
                        return false;
                    }
                }
                !e.file_type().is_dir()
                    || (!name.starts_with('.') && !EXCLUDED_DIRS.contains(&name.as_str()))
            });
        for entry in entries {
            let Ok(entry) = entry else {
                excluded += 1;
                continue;
            };
            if entry.file_type().is_dir() {
                continue;
            }
            if entry.file_type().is_file() {
                if let Some(pair) = prepare(root, entry.path(), todo, node) {
                    files.push(pair);
                    continue;
                }
            }
            excluded += 1;
        }
    }
    files.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
    (files, excluded)
}

fn prepare(
    root: &Path,
    path: &Path,
    todo: bool,
    node: &str,
) -> Option<(LocalImportEntry, ImportSyncItem)> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if name.starts_with('.')
        || FORBIDDEN_NAME_KEYWORDS.iter().any(|k| name.contains(k))
        || !matches!(
            path.extension()?.to_str()?.to_ascii_lowercase().as_str(),
            "md" | "markdown" | "txt"
        )
        || (todo && !name.ends_with(".md"))
    {
        return None;
    }
    let text = String::from_utf8(fsutil::read_bounded(path, MAX_LOCAL_IMPORT_FILE_BYTES).ok()?).ok()?;
    if text.contains(char::from(0)) {
        return None;
    }
    let bytes = text.len() as u64;
    let rel_path = path
        .strip_prefix(root)
        .ok()?
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<Vec<_>>>()?
        .join("/");
    let stem = path.file_stem()?.to_str()?;
    let normalized = text.replace("\r\n", "\n");
    let (front, body) = split_frontmatter(&normalized);
    let props = front.and_then(|yaml| serde_yaml::from_str::<Value>(yaml).ok());
    let title = props
        .as_ref()
        .and_then(|v| v["title"].as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(stem);
    let (kind, mut meta, body) = if todo {
        let fields = props.as_ref()?.as_object()?;
        let kind = fields.get("type")?.as_str()?;
        if !crate::tasks::personal::KINDS.contains(&kind) {
            return None;
        }
        let log = fields.get("log").cloned().unwrap_or_else(|| json!([]));
        if !log.as_array()?.iter().all(Value::is_string) {
            return None;
        }
        (
            SyncKind::Todo,
            json!({"v":1,"title":title,"kind":kind,"due":fields.get("due"),"done":fields.get("done")}),
            json!({"markdown":body,"log":log}),
        )
    } else {
        let tags = props
            .as_ref()
            .and_then(|v| v["tags"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>();
        // 主题取笔记在知识库里的目录（如「概念」），库根下的笔记没有主题。
        let dirs = rel_path.split('/').collect::<Vec<_>>();
        let folder = dirs
            .iter()
            .position(|part| *part == "knowledge")
            .map(|at| dirs[at + 1..dirs.len() - 1].join("/"))
            .filter(|folder| !folder.is_empty());
        let mut meta = json!({"title":title,"tags":tags,"updatedAt":chrono::Utc::now().timestamp_millis()});
        if let Some(folder) = folder {
            meta["folder"] = json!(folder);
        }
        (SyncKind::Knowledge, meta, json!({"markdown":text}))
    };
    let origin = format!("{node}\u{0}{rel_path}");
    let id = format!(
        "local_{}_{:x}",
        kind.as_str(),
        Sha256::digest(origin.as_bytes())
    );
    meta["contentHash"] = json!(format!("{:x}", Sha256::digest(text.as_bytes())));
    if serde_json::to_vec(&meta).ok()?.len() > MAX_SYNC_META_BYTES {
        return None;
    }
    Some((
        LocalImportEntry {
            kind: kind.clone(),
            id: id.clone(),
            rel_path,
            bytes,
            action: LocalImportAction::Create,
        },
        ImportSyncItem {
            kind,
            id,
            meta,
            body,
        },
    ))
}

/// 默认盘点；写入只允许新建，不会将已经编辑或删除的 Hub 记录还原为本地备份。
pub async fn import_local_light_assets(
    source_dir: &Path,
    engine: &HubSyncEngine,
    dry_run: bool,
    expected_preview: Option<&str>,
) -> Result<LocalImportReport, HubSyncClientError> {
    if !dry_run {
        // 未入网时导入本机库（见 ADR-003）。
        let status = engine.sync_once().await?;
        if !status.configured && !status.local {
            return Err(HubSyncClientError::NotConfigured);
        }
    }
    let identity = engine.status();
    let node = identity.node_id.clone().unwrap_or_default();
    let dir = source_dir.to_owned();
    let (files, excluded) = tokio::task::spawn_blocking(move || scan(&dir, &node))
        .await
        .map_err(|e| berth_mesh::MeshError::Hub(e.to_string()))?;
    let mut digest = Sha256::new();
    digest.update(identity.hub_url.as_deref().unwrap_or_default());
    digest.update(identity.session_generation.to_le_bytes());
    for (entry, item) in &files {
        digest.update(&entry.id);
        digest.update(item.meta["contentHash"].as_str().unwrap_or_default());
    }
    let preview = format!("{:x}", digest.finalize());
    if expected_preview.is_some_and(|expected| expected != preview) {
        return Err(HubSyncClientError::SessionChanged);
    }
    let mut report = LocalImportReport {
        preview,
        dry_run,
        source_dir: source_dir.to_string_lossy().into_owned(),
        total_files: files.len(),
        total_bytes: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        excluded,
        by_kind: BTreeMap::new(),
        entries: Vec::with_capacity(files.len()),
    };
    let mut pending = vec![];
    let mut indexes = vec![];
    for (mut entry, item) in files {
        if engine
            .catalog_header(entry.kind.clone(), &entry.id)
            .is_some()
        {
            entry.action = LocalImportAction::Skip;
        } else if !dry_run {
            indexes.push(report.entries.len());
            pending.push(item);
        }
        report.entries.push(entry);
    }
    if !pending.is_empty() {
        let status = engine.status();
        if status.session_generation != identity.session_generation {
            return Err(HubSyncClientError::SessionChanged);
        }
        let results = engine.import_items(&pending).await?;
        if results.len() != indexes.len() {
            return Err(berth_mesh::MeshError::Hub("导入结果条数不匹配，请重试".into()).into());
        }
        for (idx, result) in indexes.into_iter().zip(results) {
            if matches!(result, HubSyncWriteResult::Conflict { .. }) {
                report.entries[idx].action = LocalImportAction::Skip;
            }
        }
    }
    for entry in &report.entries {
        report.total_bytes += entry.bytes;
        let stats = report
            .by_kind
            .entry(entry.kind.as_str().to_owned())
            .or_default();
        stats.files += 1;
        stats.bytes += entry.bytes;
        match entry.action {
            LocalImportAction::Create => {
                stats.created += 1;
                report.created += 1;
            }
            LocalImportAction::Skip => {
                stats.skipped += 1;
                report.skipped += 1;
            }
        }
    }
    Ok(report)
}

/// 返回 `(frontmatter, body)`；要求文件以 `---\n` 开头。
fn split_frontmatter(content: &str) -> (Option<&str>, &str) {
    let Some(rest) = content.strip_prefix("---\n") else {
        return (None, content);
    };
    let Some(end) = rest.find("\n---") else {
        return (None, content);
    };
    let body = &rest[end + 4..];
    (Some(&rest[..end]), body.strip_prefix('\n').unwrap_or(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scan_keeps_notes_distinct_and_preserves_todo_history() {
        let root = tempfile::tempdir().unwrap();
        for dir in [
            "spaces/1/knowledge",
            "spaces/2/knowledge",
            "spaces/2/tasks",
            "memory",
            "personal",
        ] {
            fs::create_dir_all(root.path().join(dir)).unwrap();
            fs::write(root.path().join(dir).join("note.md"), "same").unwrap();
        }
        let todo = "---\ntitle: 运动\ntype: 打卡\nlog: ['2026-01-01']\n---\n说明";
        fs::write(root.path().join("personal/note.md"), todo).unwrap();
        // 库根 README、待入库与旧版目录不是笔记；子目录里的 README 照常导入。
        fs::create_dir_all(root.path().join("spaces/1/knowledge/概念")).unwrap();
        fs::write(root.path().join("spaces/1/knowledge/概念/c.md"), "c").unwrap();
        for skipped in ["README.md", "待入库/a.md", "专家/b.md"] {
            let path = root.path().join("spaces/1/knowledge").join(skipped);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "skip").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.path().join("memory"), root.path().join("knowledge"))
            .unwrap();
        let files = scan(root.path(), "node").0;
        assert_eq!(files.len(), 4);
        let concept = files.iter().find(|f| f.0.rel_path.ends_with("概念/c.md")).unwrap();
        assert_eq!(concept.1.meta["folder"], "概念");
        let files: Vec<_> = files.into_iter().filter(|f| !f.0.rel_path.ends_with("概念/c.md")).collect();
        assert_eq!(
            files[0].1.body,
            json!({"markdown":"说明","log":["2026-01-01"]})
        );
        assert_ne!(files[1].1.id, files[2].1.id);
        let rescan = |node| scan(root.path(), node).0.into_iter().find(|f| f.0.rel_path == files[1].0.rel_path).unwrap().1.id;
        assert_eq!(files[1].1.id, rescan("node"));
        assert_ne!(files[1].1.id, rescan("other"));
        assert_eq!(
            fs::read_to_string(root.path().join("personal/note.md")).unwrap(),
            todo
        );
    }
}
