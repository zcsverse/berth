//! 从旧的个人待办文件只读导入。来源身份固定，重跑不覆盖 Hub 修改或复活已删除记录。
use std::collections::BTreeMap;
use std::path::Path;

use berth_mesh::protocol::{ImportSyncItem, SyncKind, MAX_SYNC_META_BYTES};
use berth_mesh::{HubSyncClientError, HubSyncEngine, HubSyncWriteResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{space, tasks::fsutil};

/// 单个允许导入的轻资产文件最大字节数（1 MiB）。
pub const MAX_LOCAL_IMPORT_FILE_BYTES: u64 = 1024 * 1024;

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
    /// 目标 Hub 同步类型（`todo`）。
    pub kind: SyncKind,
    /// 按相对路径确定性生成的稳定 ID。
    pub id: String,
    /// 相对于源数据目录的 POSIX 路径（如 `personal/a.md`）。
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

/// 只看个人待办目录这一层，不跟随软链接。
fn scan(root: &Path, node: &str) -> (Vec<(LocalImportEntry, ImportSyncItem)>, usize) {
    let mut files = Vec::new();
    let mut excluded = 0;
    let dir = root.join(space::PERSONAL_DIR);
    if !dir.exists() {
        return (files, excluded);
    }
    let entries = walkdir::WalkDir::new(&dir)
        .follow_root_links(false)
        .min_depth(1)
        .max_depth(1)
        .sort_by_file_name();
    for entry in entries {
        match entry {
            Ok(entry) if entry.file_type().is_dir() => {}
            Ok(entry) if entry.file_type().is_file() => match prepare(root, entry.path(), node) {
                Some(pair) => files.push(pair),
                None => excluded += 1,
            },
            _ => excluded += 1,
        }
    }
    (files, excluded)
}

fn prepare(
    root: &Path,
    path: &Path,
    node: &str,
) -> Option<(LocalImportEntry, ImportSyncItem)> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if name.starts_with('.')
        || FORBIDDEN_NAME_KEYWORDS.iter().any(|k| name.contains(k))
        || !name.ends_with(".md")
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
    let fields = props.as_ref()?.as_object()?;
    let todo_kind = fields.get("type")?.as_str()?;
    if !crate::tasks::personal::KINDS.contains(&todo_kind) {
        return None;
    }
    let log = fields.get("log").cloned().unwrap_or_else(|| json!([]));
    if !log.as_array()?.iter().all(Value::is_string) {
        return None;
    }
    let kind = SyncKind::Todo;
    let mut meta = json!({"v":1,"title":title,"kind":todo_kind,"due":fields.get("due"),"done":fields.get("done")});
    let body = json!({"markdown":body,"log":log});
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
    /// 旧空间里的笔记不再导入，只导入个人待办。
    #[test]
    fn scan_takes_only_personal_todos_and_keeps_their_history() {
        let root = tempfile::tempdir().unwrap();
        for dir in ["knowledge", "spaces/1/knowledge", "memory", "personal"] {
            fs::create_dir_all(root.path().join(dir)).unwrap();
            fs::write(root.path().join(dir).join("note.md"), "# 笔记").unwrap();
        }
        let todo = "---\ntitle: 运动\ntype: 打卡\nlog: ['2026-01-01']\n---\n说明";
        fs::write(root.path().join("personal/run.md"), todo).unwrap();
        let (files, excluded) = scan(root.path(), "node");
        assert_eq!((files.len(), excluded), (1, 1));
        let (entry, item) = &files[0];
        assert_eq!(entry.rel_path, "personal/run.md");
        assert_eq!(item.body, json!({"markdown":"说明","log":["2026-01-01"]}));
        let id = |node| scan(root.path(), node).0[0].1.id.clone();
        assert_eq!(item.id, id("node"));
        assert_ne!(item.id, id("other"));
        assert_eq!(fs::read_to_string(root.path().join("personal/run.md")).unwrap(), todo);
    }
}
