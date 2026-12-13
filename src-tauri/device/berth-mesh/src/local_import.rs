//! 本地轻资产一次性安全迁移到 Hub（`knowledge/`、`memory/`、`experts/`）。
//!
//! 安全与幂等契约：
//! - 仅以只读方式扫描 `<source_dir>` 下的 `knowledge/`、`memory/`、`experts/` 三个目录，绝不修改或删除任何本地原文件；
//! - 严格排除 `spaces/`、`skills/`、`plugins/`、`state/`、`backups/`、`logs/`、`run/`、`credentials/`、隐藏文件（含 `.env`）、
//!   符号链接、疑似密钥文件、二进制文件以及超过 1 MiB 的大文件；
//! - 按相对路径确定性生成稳定 ID（`local_<kind>_<hash>`），基于 `contentHash` 严格幂等（内容未变化自动跳过，0 冗余写入）；
//! - `dry_run = true` 时仅返回盘点报告，不向 Hub 发起任何写操作。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::protocol::{SyncItemHeader, SyncKind};
use crate::sync_client::{HubSyncClientError, HubSyncEngine, HubSyncWriteResult};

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

/// 允许导入的文本/Markdown/配置扩展名白名单（小写）。
const ALLOWED_EXTENSIONS: &[&str] = &["md", "markdown", "txt", "json", "yaml", "yml", "toml"];

/// 疑似密钥或数据库文件的扩展名黑名单（小写）。
const FORBIDDEN_EXTENSIONS: &[&str] = &[
    "key", "pem", "p12", "pfx", "kdbx", "sqlite", "db", "wal", "shm", "env",
];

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
    /// Hub 上已存在但内容指纹已变化，将更新。
    Update,
    /// Hub 上已存在且内容指纹一致，跳过（0 写入）。
    Skip,
}

/// 单条迁移盘点条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportEntry {
    /// 目标 Hub 同步类型（`knowledge` / `memory` / `expert`）。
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
    /// 更新条数。
    pub updated: usize,
    /// 幂等跳过条数。
    pub skipped: usize,
}

/// 本地轻资产一次性迁移报告。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportReport {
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
    /// 将更新或已更新条数。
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

struct ScannedAsset {
    kind: SyncKind,
    id: String,
    rel_path: String,
    title: String,
    folder: Option<String>,
    ext: String,
    bytes: u64,
    content_hash: String,
    content: String,
}

/// 扫描 `<source_dir>` 下的轻资产（`knowledge/`、`memory/`、`experts/`）并按需幂等导入到 Hub。
///
/// - `dry_run = true`：仅盘点并对照当前目录计算增删改计划，绝不向 Hub 写入；
/// - `dry_run = false`：先追平 Hub 目录，再逐条按需 `put_item`，内容未变化自动跳过；
/// - 全程只读本地文件，绝不删除或修改任何本地原文件。
pub async fn import_local_light_assets(
    source_dir: &Path,
    engine: &HubSyncEngine,
    dry_run: bool,
) -> Result<LocalImportReport, HubSyncClientError> {
    if !dry_run {
        let status = engine.status();
        if !status.configured {
            return Err(HubSyncClientError::NotConfigured);
        }
        if !status.online {
            engine.sync_once().await?;
        }
    } else if engine.status().configured {
        // dry-run 尽量先尝试追平以便精确报告 skip/update，离线时静默用本地目录比对。
        let _ = engine.sync_once().await;
    }

    let (scanned, excluded) = scan_light_assets(source_dir);

    let existing_by_key: HashMap<(SyncKind, String), SyncItemHeader> = engine
        .list_catalog(None)
        .into_iter()
        .map(|h| ((h.kind.clone(), h.id.clone()), h))
        .collect();

    let mut report = LocalImportReport {
        dry_run,
        source_dir: source_dir.to_string_lossy().into_owned(),
        total_files: 0,
        total_bytes: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        excluded,
        by_kind: BTreeMap::new(),
        entries: Vec::with_capacity(scanned.len()),
    };

    for asset in scanned {
        let existing = existing_by_key.get(&(asset.kind.clone(), asset.id.clone()));
        let (action, base_rev) = match existing {
            Some(prev) => {
                let same_hash = prev
                    .meta
                    .get("contentHash")
                    .and_then(Value::as_str)
                    .is_some_and(|h| h == asset.content_hash);
                if same_hash {
                    (LocalImportAction::Skip, prev.revision)
                } else {
                    (LocalImportAction::Update, prev.revision)
                }
            }
            None => (LocalImportAction::Create, 0),
        };

        if !dry_run && action != LocalImportAction::Skip {
            let (meta, body) = build_asset_payload(&asset);
            match engine
                .put_item(asset.kind.clone(), &asset.id, base_rev, meta, body)
                .await?
            {
                HubSyncWriteResult::Applied { .. } => {}
                HubSyncWriteResult::Conflict { conflict } => {
                    return Err(HubSyncClientError::Mesh(crate::MeshError::Hub(format!(
                        "导入 {} 时发生版本冲突（当前远端版本 v{}）",
                        asset.rel_path, conflict.current_rev
                    ))));
                }
            }
        }

        report.total_files += 1;
        report.total_bytes = report.total_bytes.saturating_add(asset.bytes);
        let kind_stats = report
            .by_kind
            .entry(asset.kind.as_str().to_owned())
            .or_default();
        kind_stats.files += 1;
        kind_stats.bytes = kind_stats.bytes.saturating_add(asset.bytes);

        match action {
            LocalImportAction::Create => {
                report.created += 1;
                kind_stats.created += 1;
            }
            LocalImportAction::Update => {
                report.updated += 1;
                kind_stats.updated += 1;
            }
            LocalImportAction::Skip => {
                report.skipped += 1;
                kind_stats.skipped += 1;
            }
        }

        report.entries.push(LocalImportEntry {
            kind: asset.kind,
            id: asset.id,
            rel_path: asset.rel_path,
            bytes: asset.bytes,
            action,
        });
    }

    Ok(report)
}

fn scan_light_assets(source_dir: &Path) -> (Vec<ScannedAsset>, usize) {
    let targets: [(&str, SyncKind); 3] = [
        ("knowledge", SyncKind::Knowledge),
        ("memory", SyncKind::Memory),
        ("experts", SyncKind::Expert),
    ];

    let mut out = Vec::new();
    let mut excluded = 0usize;

    for (subdir, kind) in targets {
        let root = source_dir.join(subdir);
        if !root.is_dir() {
            continue;
        }
        walk_asset_dir(source_dir, &root, &kind, &mut out, &mut excluded);
    }

    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    (out, excluded)
}

fn walk_asset_dir(
    source_dir: &Path,
    dir: &Path,
    kind: &SyncKind,
    out: &mut Vec<ScannedAsset>,
    excluded: &mut usize,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();

    for path in paths {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            *excluded += 1;
            continue;
        };
        // 严格排除隐藏文件/目录（含 `.env`、`.git` 等）。
        if name.starts_with('.') {
            *excluded += 1;
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            *excluded += 1;
            continue;
        };
        // 跳过符号链接，防止越界读取目录外文件。
        if meta.file_type().is_symlink() {
            *excluded += 1;
            continue;
        }
        if meta.is_dir() {
            let lower = name.to_ascii_lowercase();
            if EXCLUDED_DIRS.contains(&lower.as_str()) {
                *excluded += 1;
                continue;
            }
            walk_asset_dir(source_dir, &path, kind, out, excluded);
            continue;
        }
        if !meta.is_file() {
            *excluded += 1;
            continue;
        }

        if meta.len() > MAX_LOCAL_IMPORT_FILE_BYTES {
            *excluded += 1;
            continue;
        }
        if is_sensitive_or_disallowed_filename(name) {
            *excluded += 1;
            continue;
        }

        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !ALLOWED_EXTENSIONS.contains(&ext.as_str()) {
            *excluded += 1;
            continue;
        }

        let Ok(raw_bytes) = fs::read(&path) else {
            *excluded += 1;
            continue;
        };
        if raw_bytes.contains(&0) {
            *excluded += 1;
            continue;
        }
        let Ok(content) = String::from_utf8(raw_bytes) else {
            *excluded += 1;
            continue;
        };

        let rel = path
            .strip_prefix(source_dir)
            .unwrap_or(&path)
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect::<Vec<_>>()
            .join("/");
        let id = deterministic_local_asset_id(kind, &rel);
        let content_hash = stable_hash_hex(content.as_bytes());
        let title = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(name)
            .to_owned();
        let folder = rel
            .rsplit_once('/')
            .map(|(parent, _)| parent.to_owned())
            .filter(|s| !s.is_empty());

        out.push(ScannedAsset {
            kind: kind.clone(),
            id,
            rel_path: rel,
            title,
            folder,
            ext,
            bytes: meta.len(),
            content_hash,
            content,
        });
    }
}

fn is_sensitive_or_disallowed_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if FORBIDDEN_NAME_KEYWORDS
        .iter()
        .any(|kw| lower.contains(kw))
    {
        return true;
    }
    if let Some((_, ext)) = lower.rsplit_once('.') {
        if FORBIDDEN_EXTENSIONS.contains(&ext) {
            return true;
        }
    }
    false
}

/// 按类型与相对路径生成确定性稳定 ID（跨次执行完全一致）。
pub fn deterministic_local_asset_id(kind: &SyncKind, rel_path: &str) -> String {
    format!("local_{}_{}", kind.as_str(), stable_hash_hex(rel_path.as_bytes()))
}

fn build_asset_payload(asset: &ScannedAsset) -> (Value, Value) {
    let now = unix_now_millis();
    let excerpt = build_excerpt(&asset.content);
    let mut meta = json!({
        "title": asset.title,
        "relPath": asset.rel_path,
        "contentHash": asset.content_hash,
        "tags": [],
        "updatedAt": now,
    });
    if let Some(folder) = &asset.folder {
        meta["folder"] = Value::String(folder.clone());
    }
    if let Some(ex) = excerpt {
        meta["excerpt"] = Value::String(ex);
    }

    let body = if asset.ext == "json" {
        match serde_json::from_str::<Value>(&asset.content) {
            Ok(parsed) => json!({
                "relPath": asset.rel_path,
                "format": "json",
                "config": parsed,
                "raw": asset.content,
            }),
            Err(_) => json!({
                "relPath": asset.rel_path,
                "format": "text",
                "markdown": asset.content,
            }),
        }
    } else {
        json!({
            "relPath": asset.rel_path,
            "format": asset.ext,
            "markdown": asset.content,
        })
    };
    (meta, body)
}

fn build_excerpt(content: &str) -> Option<String> {
    let collapsed: String = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let truncated: String = collapsed.chars().take(180).collect();
    Some(truncated)
}

fn stable_hash_hex(bytes: &[u8]) -> String {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
    for (i, &b) in bytes.iter().enumerate() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 ^= (b as u64).wrapping_add((i as u64).wrapping_mul(31));
        h2 = h2.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h1:016x}{h2:016x}")
}

fn unix_now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
