//! 守望节点 Hub 轻量同步权威存储（SQLite）。
//!
//! 未入网设备的知识与待办也直接存在这里（`<data_dir>/hub/hub_sync.db`），与本机运行 Hub 时默认打开的是同一文件。
//!
//! 负责持久化共享资源：
//! - 数据权威文件为 `<data_dir>/hub_sync.db`（Unix 下权限严格为 `0600`）；
//! - 每次有效写入或软删除在单个 ACID 事务内同时递增条目 `revision` 与 Hub 全局 `seq`；
//! - 严格校验 `base_rev` 乐观锁（新建必须为 `0`），版本冲突返回 [`SyncConflict`]，绝不静默覆盖；
//! - 大条目的正文只放块清单（[`ChunkManifest`]），内容按哈希存在 `sync_chunks`，各条目共用；没人引用的由 [`HubSyncStore::sweep_chunks`] 清掉；
//! - [`HubSyncStore::sync_changes`] 查询路径不读取 `body` 列；[`HubSyncStore::get_item`] 命中 `if_none_match_rev` 时亦不读取 `body` 列。

use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;

use crate::protocol::{
    ChunkManifest, GetItemOutcome, ImportSyncItem, SyncChangesResponse, SyncConflict, SyncItem, SyncItemHeader,
    SyncKind, WriteItemOutcome, DEFAULT_SYNC_CHANGES_LIMIT, MAX_SYNC_CHANGES_LIMIT,
    MAX_SYNC_META_BYTES,
};
use crate::MeshError;

/// Hub 同步数据库文件名（位于 Hub 数据目录内）。
pub const HUB_SYNC_DB_FILE: &str = "hub_sync.db";

/// 本机 Hub 默认数据目录、也是未入网本机库所在目录，相对实例数据目录。
pub const HUB_DATA_SUBDIR: &str = "hub";

/// 状态文件名（位于 Hub 数据目录内）；目录里有它，说明这是本机 Hub 的数据目录。
pub const HUB_STATE_FILE: &str = "hub_state.json";

/// 磁盘可用空间少于它就不再收内容块（2 GB）。
const MIN_FREE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// 单个资源 `id` 最大字节长度。
const MAX_SYNC_ID_LEN: usize = 256;

/// 同步存储校验失败错误（可映射为 HTTP 400）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SyncValidationError {
    /// 资源 ID 非法（为空、超长或包含非法字符）。
    #[error("非法同步资源 id: {0}")]
    InvalidId(String),
    /// `meta` 体积超出轻量元数据限制。
    #[error("meta 体积超限（实际 {actual} 字节，上限 {max} 字节）")]
    MetaTooLarge {
        /// 实际序列化字节数。
        actual: usize,
        /// 允许的最大字节数。
        max: usize,
    },
    /// 分块条目的块清单不合规矩。
    #[error("{0}")]
    InvalidChunks(String),
}

/// Hub 轻量同步存储操作错误。
#[derive(Debug, thiserror::Error)]
pub enum SyncStoreError {
    /// 参数校验失败（调用方应返回 HTTP 400）。
    #[error("{0}")]
    Validation(#[from] SyncValidationError),
    /// 底层存储或序列化错误（调用方应返回 HTTP 500）。
    #[error("{0}")]
    Internal(#[from] MeshError),
}

/// Hub 轻量同步权威存储句柄（线程安全、SQLite 持久化）。
#[derive(Clone)]
pub struct HubSyncStore {
    data_dir: PathBuf,
    conn: Arc<Mutex<Connection>>,
}

impl std::fmt::Debug for HubSyncStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HubSyncStore").finish_non_exhaustive()
    }
}

impl HubSyncStore {
    /// 打开或初始化位于 `data_dir` 的 Hub 轻量同步数据库。
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, MeshError> {
        let data_dir = data_dir.as_ref();
        fs::create_dir_all(data_dir)?;
        let db_path = data_dir.join(HUB_SYNC_DB_FILE);

        prepare_private_db(&db_path)?;
        let conn = Connection::open(&db_path)
            .map_err(|err| MeshError::Hub(format!("打开 hub_sync.db 失败: {err}")))?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA journal_size_limit = 1048576;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS sync_meta (
                key TEXT PRIMARY KEY NOT NULL,
                value INTEGER NOT NULL
            );
            INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('global_seq', 0);

            CREATE TABLE IF NOT EXISTS sync_items (
                kind TEXT NOT NULL,
                id TEXT NOT NULL,
                revision INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                meta TEXT NOT NULL,
                body TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                updated_by TEXT NOT NULL,
                deleted INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (kind, id)
            );
            CREATE INDEX IF NOT EXISTS idx_sync_items_seq ON sync_items (seq);
            CREATE INDEX IF NOT EXISTS idx_sync_items_kind_seq ON sync_items (kind, seq);

            CREATE TABLE IF NOT EXISTS sync_chunks (
                hash TEXT PRIMARY KEY NOT NULL,
                data BLOB NOT NULL,
                used_at INTEGER NOT NULL
            );

            -- 0.45 写的 Skill、MCP 没报大小；补上后，新设备首次下载能把大的排到最后、一次一条。
            UPDATE sync_items SET meta = json_set(meta, '$.sizeBytes', length(body))
             WHERE kind IN ('skill', 'mcp') AND deleted = 0
               AND json_type(meta) = 'object' AND json_type(meta, '$.sizeBytes') IS NULL;
            ",
        )
        .map_err(|err| MeshError::Hub(format!("初始化 hub_sync.db 表结构失败: {err}")))?;

        Ok(Self {
            data_dir: data_dir.to_owned(),
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// 增量拉取轻量目录与状态（绝不读取或返回 `body`）。
    ///
    /// - `since_seq == 0`：返回当前所有未删除的有效快照（按 `seq` 升序）及最新 `latest_seq`；
    /// - `since_seq > 0`：返回 `seq > since_seq` 的所有变更（含 `deleted = true` 墓碑）及最新 `latest_seq`。
    pub fn sync_changes(
        &self,
        since_seq: u64,
        kind: Option<SyncKind>,
        limit: Option<usize>,
    ) -> Result<SyncChangesResponse, MeshError> {
        let effective_limit = limit
            .unwrap_or(DEFAULT_SYNC_CHANGES_LIMIT)
            .clamp(1, MAX_SYNC_CHANGES_LIMIT);
        let fetch_limit = (effective_limit + 1) as i64;

        let mut conn = self.conn.lock().expect("hub sync store lock");
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(sqlite_err("开启同步读事务"))?;

        let latest_seq = read_global_seq(&tx)?;
        let mut items = Vec::new();

        match (since_seq == 0, kind) {
            (true, None) => {
                let mut stmt = tx
                    .prepare(
                        "SELECT kind, id, revision, seq, meta, updated_at, updated_by, deleted
                         FROM sync_items
                         WHERE deleted = 0
                         ORDER BY seq ASC
                         LIMIT ?1",
                    )
                    .map_err(sqlite_err("准备快照查询"))?;
                let rows = stmt
                    .query_map(params![fetch_limit], row_to_header)
                    .map_err(sqlite_err("执行快照查询"))?;
                for row in rows {
                    items.push(row.map_err(sqlite_err("读取快照行"))??);
                }
            }
            (true, Some(k)) => {
                let mut stmt = tx
                    .prepare(
                        "SELECT kind, id, revision, seq, meta, updated_at, updated_by, deleted
                         FROM sync_items
                         WHERE deleted = 0 AND kind = ?1
                         ORDER BY seq ASC
                         LIMIT ?2",
                    )
                    .map_err(sqlite_err("准备按类型快照查询"))?;
                let rows = stmt
                    .query_map(params![k.as_str(), fetch_limit], row_to_header)
                    .map_err(sqlite_err("执行按类型快照查询"))?;
                for row in rows {
                    items.push(row.map_err(sqlite_err("读取按类型快照行"))??);
                }
            }
            (false, None) => {
                let mut stmt = tx
                    .prepare(
                        "SELECT kind, id, revision, seq, meta, updated_at, updated_by, deleted
                         FROM sync_items
                         WHERE seq > ?1
                         ORDER BY seq ASC
                         LIMIT ?2",
                    )
                    .map_err(sqlite_err("准备增量查询"))?;
                let rows = stmt
                    .query_map(params![since_seq as i64, fetch_limit], row_to_header)
                    .map_err(sqlite_err("执行增量查询"))?;
                for row in rows {
                    items.push(row.map_err(sqlite_err("读取增量行"))??);
                }
            }
            (false, Some(k)) => {
                let mut stmt = tx
                    .prepare(
                        "SELECT kind, id, revision, seq, meta, updated_at, updated_by, deleted
                         FROM sync_items
                         WHERE kind = ?1 AND seq > ?2
                         ORDER BY seq ASC
                         LIMIT ?3",
                    )
                    .map_err(sqlite_err("准备按类型增量查询"))?;
                let rows = stmt
                    .query_map(
                        params![k.as_str(), since_seq as i64, fetch_limit],
                        row_to_header,
                    )
                    .map_err(sqlite_err("执行按类型增量查询"))?;
                for row in rows {
                    items.push(row.map_err(sqlite_err("读取按类型增量行"))??);
                }
            }
        }

        let has_more = items.len() > effective_limit;
        if has_more {
            items.truncate(effective_limit);
        }

        Ok(SyncChangesResponse {
            items,
            latest_seq,
            has_more,
            can_configure: None,
            chunks: true,
        })
    }

    /// 读取某类全部未删除条目（含正文），按 `seq` 升序；供未入网本机库的全文查询使用。
    pub fn live_items(&self, kind: SyncKind) -> Result<Vec<SyncItem>, MeshError> {
        let conn = self.conn.lock().expect("hub sync store lock");
        let mut stmt = conn
            .prepare(
                "SELECT kind, id, revision, seq, meta, body, updated_at, updated_by, deleted
                 FROM sync_items
                 WHERE deleted = 0 AND kind = ?1
                 ORDER BY seq ASC",
            )
            .map_err(|err| MeshError::Hub(format!("准备全量读取失败: {err}")))?;
        let rows = stmt
            .query_map(params![kind.as_str()], row_to_item)
            .map_err(|err| MeshError::Hub(format!("执行全量读取失败: {err}")))?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row.map_err(|err| MeshError::Hub(format!("读取条目失败: {err}")))??);
        }
        Ok(items)
    }

    /// 这些块里还没有的；已有的记一次使用，接下来写条目时它们不会刚好被清掉。
    pub fn missing_chunks(&self, hashes: &[String]) -> Result<Vec<String>, MeshError> {
        let mut conn = self.conn.lock().expect("hub sync store lock");
        let tx = conn.transaction().map_err(sqlite_err("查询内容块"))?;
        let mut missing = Vec::new();
        for hash in hashes {
            let known = tx
                .execute("UPDATE sync_chunks SET used_at = ?2 WHERE hash = ?1", params![hash, unix_now_millis()])
                .map_err(sqlite_err("查询内容块"))?;
            if known == 0 {
                missing.push(hash.clone());
            }
        }
        tx.commit().map_err(sqlite_err("查询内容块"))?;
        Ok(missing)
    }

    /// 磁盘还放不放得下大条目。写满了整个 Hub 都会停，所以留出余地给知识、待办这些小的。
    pub fn has_room(&self) -> bool {
        free_bytes(&self.data_dir).is_none_or(|free| free >= MIN_FREE_BYTES)
    }

    /// 存一块；调用方已核对过内容与哈希一致。
    pub fn put_chunk(&self, hash: &str, stored: &[u8]) -> Result<(), MeshError> {
        let conn = self.conn.lock().expect("hub sync store lock");
        conn.execute(
            "INSERT INTO sync_chunks (hash, data, used_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (hash) DO UPDATE SET used_at = excluded.used_at",
            params![hash, stored, unix_now_millis()],
        )
        .map_err(sqlite_err("写入内容块"))?;
        Ok(())
    }

    /// 取一块（压缩过的字节）。
    pub fn get_chunk(&self, hash: &str) -> Result<Option<Vec<u8>>, MeshError> {
        let conn = self.conn.lock().expect("hub sync store lock");
        conn.query_row("SELECT data FROM sync_chunks WHERE hash = ?1", [hash], |row| row.get(0))
            .optional()
            .map_err(sqlite_err("读取内容块"))
    }

    /// 清掉没有条目引用、且 `older_than` 之前就没再用过的块；返回清掉几块。
    /// 刚传上来、条目还没写的也没人引用，所以要留一段时间。
    pub fn sweep_chunks(&self, older_than: Duration) -> Result<usize, MeshError> {
        let before = unix_now_millis().saturating_sub(older_than.as_millis() as i64);
        let conn = self.conn.lock().expect("hub sync store lock");
        conn.execute(
            "DELETE FROM sync_chunks WHERE used_at <= ?1 AND hash NOT IN (
                SELECT json_extract(chunk.value, '$.hash')
                  FROM sync_items item, json_each(item.body, '$.chunked.chunks') chunk
                 WHERE instr(item.body, '\"chunked\"') > 0
                   AND json_extract(chunk.value, '$.hash') IS NOT NULL)",
            [before],
        )
        .map_err(sqlite_err("清理内容块"))
    }

    /// 按需读取单条资源完整内容；若 `if_none_match_rev` 与当前 `revision` 一致则返回 [`GetItemOutcome::NotModified`]。
    pub fn get_item(
        &self,
        kind: SyncKind,
        id: &str,
        if_none_match_rev: Option<u64>,
    ) -> Result<GetItemOutcome, SyncStoreError> {
        validate_sync_id(id)?;

        let mut conn = self.conn.lock().expect("hub sync store lock");
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(sqlite_err("开启按需读事务"))?;

        if let Some(expected_rev) = if_none_match_rev {
            let current_rev: Option<i64> = tx
                .query_row(
                    "SELECT revision FROM sync_items WHERE kind = ?1 AND id = ?2",
                    params![kind.as_str(), id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(sqlite_err("查询资源版本号"))?;
            match current_rev {
                None => return Ok(GetItemOutcome::NotFound),
                Some(rev) if rev as u64 == expected_rev => return Ok(GetItemOutcome::NotModified),
                Some(_) => {}
            }
        }

        let item = tx
            .query_row(
                "SELECT kind, id, revision, seq, meta, body, updated_at, updated_by, deleted
                 FROM sync_items
                 WHERE kind = ?1 AND id = ?2",
                params![kind.as_str(), id],
                row_to_item,
            )
            .optional()
            .map_err(sqlite_err("读取完整资源"))?;

        match item {
            Some(Ok(parsed)) => Ok(GetItemOutcome::Item(parsed)),
            Some(Err(err)) => Err(SyncStoreError::Internal(err)),
            None => Ok(GetItemOutcome::NotFound),
        }
    }

    /// 乐观锁写入（新建或更新）单条资源；同事务更新记录并递增 `revision` 与全局 `seq`。
    pub fn put_item(
        &self,
        kind: SyncKind,
        id: &str,
        base_rev: u64,
        meta: Value,
        body: Value,
        updated_by: &str,
    ) -> Result<WriteItemOutcome, SyncStoreError> {
        let mut conn = self.conn.lock().expect("hub sync store lock");
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sqlite_err("开启写入事务"))?;

        let result = Self::put_in_transaction(&tx, kind, id, base_rev, meta, body, updated_by)?;
        tx.commit().map_err(sqlite_err("提交写入事务"))?;
        Ok(result)
    }

    /// 同批导入只提交一次。版本冲突逐项返回，校验错误回滚整批。
    pub(crate) fn import_items(
        &self,
        items: Vec<ImportSyncItem>,
        updated_by: &str,
    ) -> Result<Vec<WriteItemOutcome>, SyncStoreError> {
        let mut conn = self.conn.lock().expect("hub sync store lock");
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sqlite_err("开启写入事务"))?;

        let mut results = Vec::with_capacity(items.len());
        for item in items {
            results.push(Self::put_in_transaction(
                &tx, item.kind, &item.id, 0, item.meta, item.body, updated_by,
            )?);
        }
        tx.commit().map_err(sqlite_err("提交导入事务"))?;
        Ok(results)
    }

    fn put_in_transaction(
        tx: &rusqlite::Transaction<'_>,
        kind: SyncKind,
        id: &str,
        base_rev: u64,
        meta: Value,
        body: Value,
        updated_by: &str,
    ) -> Result<WriteItemOutcome, SyncStoreError> {
        validate_sync_id(id)?;
        let meta_raw = serde_json::to_string(&meta)
            .map_err(|err| MeshError::Hub(format!("序列化 sync meta 失败: {err}")))?;
        if meta_raw.len() > MAX_SYNC_META_BYTES {
            return Err(SyncValidationError::MetaTooLarge {
                actual: meta_raw.len(),
                max: MAX_SYNC_META_BYTES,
            }
            .into());
        }
        if let Some(manifest) = ChunkManifest::from_body(&body).filter(|_| kind.is_bulky()) {
            require_chunks(tx, &manifest.map_err(SyncValidationError::InvalidChunks)?)?;
        }
        let body_raw = serde_json::to_string(&body)
            .map_err(|err| MeshError::Hub(format!("序列化 sync body 失败: {err}")))?;

        let existing: Option<(i64, String, i64)> = tx
            .query_row(
                "SELECT revision, meta, deleted FROM sync_items WHERE kind = ?1 AND id = ?2",
                params![kind.as_str(), id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(sqlite_err("检查乐观锁版本"))?;

        let current_rev = match existing {
            Some((rev, current_meta_raw, deleted)) => {
                let rev_u64 = rev as u64;
                if base_rev != rev_u64 {
                    let current_meta =
                        serde_json::from_str(&current_meta_raw).unwrap_or(Value::Null);
                    return Ok(WriteItemOutcome::Conflict(SyncConflict {
                        current_rev: rev_u64,
                        current_meta,
                        deleted: deleted != 0,
                    }));
                }
                rev_u64
            }
            None => {
                if base_rev != 0 {
                    return Ok(WriteItemOutcome::Conflict(SyncConflict {
                        current_rev: 0,
                        current_meta: Value::Null,
                        deleted: false,
                    }));
                }
                0
            }
        };

        if kind == SyncKind::Plugin {
            keep_previous_plugin(tx, id, Some(&body_raw))?;
        }
        let new_seq = next_global_seq(tx)?;
        let new_rev = current_rev.saturating_add(1);
        let updated_at = unix_now_millis();

        tx.execute(
            "INSERT OR REPLACE INTO sync_items
                (kind, id, revision, seq, meta, body, updated_at, updated_by, deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)",
            params![
                kind.as_str(),
                id,
                new_rev as i64,
                new_seq as i64,
                meta_raw,
                body_raw,
                updated_at,
                updated_by,
            ],
        )
        .map_err(sqlite_err("写入同步记录"))?;

        Ok(WriteItemOutcome::Applied(SyncItemHeader {
            kind,
            id: id.to_owned(),
            revision: new_rev,
            seq: new_seq,
            meta,
            updated_at,
            updated_by: updated_by.to_owned(),
            deleted: false,
        }))
    }

    /// 乐观锁软删除单条资源（写入墓碑标记，清空正文并递增 `revision` 与全局 `seq`）。
    pub fn delete_item(
        &self,
        kind: SyncKind,
        id: &str,
        base_rev: u64,
        updated_by: &str,
    ) -> Result<WriteItemOutcome, SyncStoreError> {
        validate_sync_id(id)?;

        let mut conn = self.conn.lock().expect("hub sync store lock");
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sqlite_err("开启软删除事务"))?;

        let existing: Option<(i64, String, i64)> = tx
            .query_row(
                "SELECT revision, meta, deleted FROM sync_items WHERE kind = ?1 AND id = ?2",
                params![kind.as_str(), id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(sqlite_err("查询待删除记录"))?;

        let Some((rev, current_meta_raw, deleted)) = existing else {
            return Ok(WriteItemOutcome::Conflict(SyncConflict {
                current_rev: 0,
                current_meta: Value::Null,
                deleted: false,
            }));
        };

        let current_rev = rev as u64;
        let current_meta: Value = serde_json::from_str(&current_meta_raw).unwrap_or(Value::Null);
        if base_rev != current_rev {
            return Ok(WriteItemOutcome::Conflict(SyncConflict {
                current_rev,
                current_meta,
                deleted: deleted != 0,
            }));
        }

        if kind == SyncKind::Plugin {
            keep_previous_plugin(&tx, id, None)?;
        }
        let new_seq = next_global_seq(&tx)?;
        let new_rev = current_rev.saturating_add(1);
        let updated_at = unix_now_millis();

        tx.execute(
            "UPDATE sync_items
             SET revision = ?3, seq = ?4, body = 'null', updated_at = ?5, updated_by = ?6, deleted = 1
             WHERE kind = ?1 AND id = ?2",
            params![
                kind.as_str(),
                id,
                new_rev as i64,
                new_seq as i64,
                updated_at,
                updated_by,
            ],
        )
        .map_err(sqlite_err("更新软删除墓碑"))?;

        tx.commit().map_err(sqlite_err("提交软删除事务"))?;

        Ok(WriteItemOutcome::Applied(SyncItemHeader {
            kind,
            id: id.to_owned(),
            revision: new_rev,
            seq: new_seq,
            meta: current_meta,
            updated_at,
            updated_by: updated_by.to_owned(),
            deleted: true,
        }))
    }
}

/// 覆盖或删除插件前，把当前版转存为 `plugin_previous`（同一事务，只留一版）。
/// 正文没变（只改了启用状态）或当前已是墓碑时不转存，免得把真正的上一版挤掉。
fn keep_previous_plugin(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    new_body: Option<&str>,
) -> Result<(), MeshError> {
    let replaced = tx
        .query_row(
            "SELECT 1 FROM sync_items
             WHERE kind = 'plugin' AND id = ?1 AND deleted = 0 AND body IS NOT ?2",
            params![id, new_body],
            |_| Ok(()),
        )
        .optional()
        .map_err(sqlite_err("检查插件当前版"))?
        .is_some();
    if !replaced {
        return Ok(());
    }
    let seq = next_global_seq(tx)?;
    tx.execute(
        "INSERT OR REPLACE INTO sync_items
            (kind, id, revision, seq, meta, body, updated_at, updated_by, deleted)
         SELECT 'plugin_previous', id,
            1 + COALESCE((SELECT revision FROM sync_items WHERE kind = 'plugin_previous' AND id = ?1), 0),
            ?2, meta, body, updated_at, updated_by, 0
         FROM sync_items WHERE kind = 'plugin' AND id = ?1",
        params![id, seq as i64],
    )
    .map_err(sqlite_err("转存插件上一版"))?;
    Ok(())
}

fn validate_sync_id(id: &str) -> Result<(), SyncValidationError> {
    if id.is_empty() {
        return Err(SyncValidationError::InvalidId("不能为空".into()));
    }
    if id.len() > MAX_SYNC_ID_LEN {
        return Err(SyncValidationError::InvalidId(format!(
            "长度超过上限 {MAX_SYNC_ID_LEN}"
        )));
    }
    if id.contains('/') || id.chars().any(|c| c.is_control()) {
        return Err(SyncValidationError::InvalidId(
            "不能包含 `/` 或控制字符".into(),
        ));
    }
    Ok(())
}

fn read_global_seq(tx: &rusqlite::Transaction<'_>) -> Result<u64, MeshError> {
    let seq: i64 = tx
        .query_row(
            "SELECT value FROM sync_meta WHERE key = 'global_seq'",
            [],
            |row| row.get(0),
        )
        .map_err(sqlite_err("读取 global_seq"))?;
    Ok(seq.max(0) as u64)
}

/// 目录所在磁盘的可用空间；读不到返回 `None`。
#[cfg(unix)]
fn free_bytes(dir: &Path) -> Option<u64> {
    let stat = rustix::fs::statvfs(dir).ok()?;
    Some(stat.f_bavail.saturating_mul(stat.f_frsize))
}

#[cfg(not(unix))]
fn free_bytes(_: &Path) -> Option<u64> {
    None
}

/// 条目引用的块都得在，否则别的设备下载不全。缺了是服务端的临时状态（刚好被清理），客户端重传即可。
fn require_chunks(tx: &rusqlite::Transaction<'_>, manifest: &ChunkManifest) -> Result<(), MeshError> {
    let mut known = tx
        .prepare("SELECT 1 FROM sync_chunks WHERE hash = ?1")
        .map_err(|err| MeshError::Hub(format!("核对内容块失败: {err}")))?;
    for chunk in &manifest.chunks {
        let exists = known.exists([&chunk.hash]);
        if !exists.map_err(|err| MeshError::Hub(format!("核对内容块失败: {err}")))? {
            return Err(MeshError::Hub("some chunks of this item are missing; upload them again".into()));
        }
    }
    Ok(())
}

fn next_global_seq(tx: &rusqlite::Transaction<'_>) -> Result<u64, MeshError> {
    tx.execute(
        "UPDATE sync_meta SET value = value + 1 WHERE key = 'global_seq'",
        [],
    )
    .map_err(sqlite_err("递增 global_seq"))?;
    read_global_seq(tx)
}

fn row_to_header(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<SyncItemHeader, MeshError>> {
    let kind_raw: String = row.get(0)?;
    let id: String = row.get(1)?;
    let revision: i64 = row.get(2)?;
    let seq: i64 = row.get(3)?;
    let meta_raw: String = row.get(4)?;
    let updated_at: i64 = row.get(5)?;
    let updated_by: String = row.get(6)?;
    let deleted: i64 = row.get(7)?;

    let parsed = (|| {
        let kind = SyncKind::from_str(&kind_raw).map_err(MeshError::Hub)?;
        let meta: Value = serde_json::from_str(&meta_raw)
            .map_err(|err| MeshError::Hub(format!("解析 sync meta JSON 失败: {err}")))?;
        Ok(SyncItemHeader {
            kind,
            id,
            revision: revision.max(0) as u64,
            seq: seq.max(0) as u64,
            meta,
            updated_at,
            updated_by,
            deleted: deleted != 0,
        })
    })();

    Ok(parsed)
}

fn row_to_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<SyncItem, MeshError>> {
    let kind_raw: String = row.get(0)?;
    let id: String = row.get(1)?;
    let revision: i64 = row.get(2)?;
    let seq: i64 = row.get(3)?;
    let meta_raw: String = row.get(4)?;
    let body_raw: String = row.get(5)?;
    let updated_at: i64 = row.get(6)?;
    let updated_by: String = row.get(7)?;
    let deleted: i64 = row.get(8)?;

    let parsed = (|| {
        let kind = SyncKind::from_str(&kind_raw).map_err(MeshError::Hub)?;
        let meta: Value = serde_json::from_str(&meta_raw)
            .map_err(|err| MeshError::Hub(format!("解析 sync meta JSON 失败: {err}")))?;
        let body: Value = serde_json::from_str(&body_raw)
            .map_err(|err| MeshError::Hub(format!("解析 sync body JSON 失败: {err}")))?;
        Ok(SyncItem {
            kind,
            id,
            revision: revision.max(0) as u64,
            seq: seq.max(0) as u64,
            meta,
            body,
            updated_at,
            updated_by,
            deleted: deleted != 0,
        })
    })();

    Ok(parsed)
}

fn sqlite_err(context: &'static str) -> impl FnOnce(rusqlite::Error) -> MeshError {
    move |err| MeshError::Hub(format!("{context}失败: {err}"))
}

/// 打开 SQLite 前把库收紧到只有属主可读写（里面有服务商密钥等明文）。`-wal` / `-shm` 由 SQLite 按主库的
/// 权限创建，所以主库要先于打开就以 `0600` 存在；以前按默认权限建的附属文件一并收紧。
pub(crate) fn prepare_private_db(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(path)?;
        for suffix in ["", "-wal", "-shm"] {
            let mut file = path.as_os_str().to_owned();
            file.push(suffix);
            match fs::set_permissions(&file, fs::Permissions::from_mode(0o600)) {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                result => result?,
            }
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// 返回当前 Unix 时间戳（毫秒）。
pub fn unix_now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[cfg(unix)]
    #[test]
    fn database_and_its_side_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mode = |name: &str| {
            fs::metadata(dir.path().join(name)).unwrap().permissions().mode() & 0o777
        };
        // 第一次打开和老库留下的宽松附属文件都要收紧。
        for _ in 0..2 {
            let store = HubSyncStore::open(dir.path()).unwrap();
            for name in ["hub_sync.db", "hub_sync.db-wal", "hub_sync.db-shm"] {
                assert_eq!(mode(name), 0o600, "{name}");
                fs::set_permissions(dir.path().join(name), fs::Permissions::from_mode(0o644)).unwrap();
            }
            std::mem::forget(store);
        }
    }

    #[test]
    fn wal_file_shrinks_back_after_a_large_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = HubSyncStore::open(dir.path()).expect("open sync store");
        let wal = dir.path().join(format!("{HUB_SYNC_DB_FILE}-wal"));
        let put = |id: &str, body: String| {
            store
                .put_item(SyncKind::Task, id, 0, json!({}), json!({ "markdown": body }), "node-a")
                .expect("put");
            fs::metadata(&wal).expect("wal").len()
        };

        // 超过自动检查点的 1000 页（约 4 MB），写完即检查点；下一次写从头用并截短
        assert!(put("large", "x".repeat(6 * 1024 * 1024)) > 4 * 1024 * 1024);
        assert!(put("small", "x".into()) <= 1024 * 1024);
    }

    #[test]
    fn put_get_not_modified_conflict_and_tombstone_lifecycle() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = HubSyncStore::open(dir.path()).expect("open sync store");

        // 新建：base_rev != 0 必须冲突拒绝。
        let rejected = store
            .put_item(
                SyncKind::Task,
                "task-1",
                1,
                json!({"title": "bad"}),
                json!({"markdown": "body"}),
                "node-a",
            )
            .expect("put conflict");
        assert_eq!(
            rejected,
            WriteItemOutcome::Conflict(SyncConflict {
                current_rev: 0,
                current_meta: Value::Null,
                deleted: false,
            })
        );

        // 正常新建（base_rev = 0）。
        let created = match store
            .put_item(
                SyncKind::Task,
                "task-1",
                0,
                json!({"title": "初始任务", "status": "open"}),
                json!({"detail": "长正文内容"}),
                "node-a",
            )
            .expect("create")
        {
            WriteItemOutcome::Applied(h) => h,
            other => panic!("expected Applied, got {other:?}"),
        };
        assert_eq!(created.revision, 1);
        assert_eq!(created.seq, 1);
        assert_eq!(created.updated_by, "node-a");
        assert!(!created.deleted);

        // 按需读取命中正文；携带匹配 revision 返回 NotModified。
        let fetched = store
            .get_item(SyncKind::Task, "task-1", None)
            .expect("get item");
        match fetched {
            GetItemOutcome::Item(item) => {
                assert_eq!(item.revision, 1);
                assert_eq!(item.body, json!({"detail": "长正文内容"}));
            }
            other => panic!("expected Item, got {other:?}"),
        }
        assert_eq!(
            store
                .get_item(SyncKind::Task, "task-1", Some(1))
                .expect("get not modified"),
            GetItemOutcome::NotModified
        );

        // 并发更新：基于过期版本 0 写入必须返回 Conflict，不覆盖版本 1。
        let conflict = store
            .put_item(
                SyncKind::Task,
                "task-1",
                0,
                json!({"title": "覆盖失败"}),
                json!({"detail": "nope"}),
                "node-b",
            )
            .expect("put stale");
        assert_eq!(
            conflict,
            WriteItemOutcome::Conflict(SyncConflict {
                current_rev: 1,
                current_meta: json!({"title": "初始任务", "status": "open"}),
                deleted: false,
            })
        );

        // 正常更新到 revision=2, seq=2。
        let updated = match store
            .put_item(
                SyncKind::Task,
                "task-1",
                1,
                json!({"title": "更新后任务", "status": "done"}),
                json!({"detail": "新正文"}),
                "node-b",
            )
            .expect("update")
        {
            WriteItemOutcome::Applied(h) => h,
            other => panic!("expected Applied, got {other:?}"),
        };
        assert_eq!(updated.revision, 2);
        assert_eq!(updated.seq, 2);
        assert_eq!(updated.updated_by, "node-b");

        // 写入另一类资源验证全局 seq 递增与 kind 过滤。
        let note = match store
            .put_item(
                SyncKind::Knowledge,
                "note-1",
                0,
                json!({"title": "共享笔记"}),
                json!({"content": "hello"}),
                "node-a",
            )
            .expect("create note")
        {
            WriteItemOutcome::Applied(h) => h,
            other => panic!("expected Applied, got {other:?}"),
        };
        assert_eq!(note.seq, 3);

        let only_notes = store
            .sync_changes(0, Some(SyncKind::Knowledge), None)
            .expect("sync knowledge");
        assert_eq!(only_notes.latest_seq, 3);
        assert_eq!(only_notes.items.len(), 1);
        assert_eq!(only_notes.items[0].id, "note-1");

        // 软删除墓碑：错误 base_rev 拒绝，正确 base_rev 置 deleted=true 且递增 revision/seq。
        let del_conflict = store
            .delete_item(SyncKind::Task, "task-1", 1, "node-a")
            .expect("delete conflict");
        assert!(matches!(del_conflict, WriteItemOutcome::Conflict(_)));

        let deleted = match store
            .delete_item(SyncKind::Task, "task-1", 2, "node-a")
            .expect("delete")
        {
            WriteItemOutcome::Applied(h) => h,
            other => panic!("expected Applied, got {other:?}"),
        };
        assert_eq!(deleted.revision, 3);
        assert_eq!(deleted.seq, 4);
        assert!(deleted.deleted);

        // since_seq=0 快照不包含已删除项；since_seq=2 增量流包含墓碑。
        let snapshot = store.sync_changes(0, None, None).expect("snapshot");
        assert_eq!(snapshot.latest_seq, 4);
        assert_eq!(snapshot.items.len(), 1);
        assert_eq!(snapshot.items[0].id, "note-1");

        let delta = store.sync_changes(2, None, None).expect("delta");
        assert_eq!(delta.latest_seq, 4);
        assert_eq!(delta.items.len(), 2);
        assert_eq!(delta.items[0].id, "note-1");
        assert_eq!(delta.items[1].id, "task-1");
        assert!(delta.items[1].deleted);

        // 重启后重新打开数据库，seq 与记录完整保留。
        drop(store);
        let reopened = HubSyncStore::open(dir.path()).expect("reopen");
        let after_reopen = reopened.sync_changes(0, None, None).expect("after reopen");
        assert_eq!(after_reopen.latest_seq, 4);
        assert_eq!(after_reopen.items.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn free_space_is_known() {
        let dir = tempfile::tempdir().unwrap();
        assert!(free_bytes(dir.path()).is_some_and(|free| free > 0));
        assert_eq!(free_bytes(&dir.path().join("missing")), None);
    }

    /// 旧版写的 Skill 没报大小：打开时补上，版本不变，已有的设备不会重新下载。
    #[test]
    fn items_from_older_devices_get_a_size() {
        let dir = tempfile::tempdir().unwrap();
        let skill = SyncKind::Custom("skill".into());
        {
            let store = HubSyncStore::open(dir.path()).unwrap();
            store.put_item(skill.clone(), "old", 0, json!({"name": "old"}), json!({"files": {"a": "bc"}}), "d").unwrap();
            store.put_item(skill.clone(), "new", 0, json!({"sizeBytes": 7}), json!({}), "d").unwrap();
        }
        let items = HubSyncStore::open(dir.path()).unwrap().sync_changes(0, Some(skill), None).unwrap().items;
        let size = |id: &str| items.iter().find(|item| item.id == id).unwrap().meta["sizeBytes"].clone();
        assert!(size("old").as_u64().unwrap() > 0);
        assert_eq!(size("new"), json!(7));
        assert!(items.iter().all(|item| item.revision == 1));
    }
}
