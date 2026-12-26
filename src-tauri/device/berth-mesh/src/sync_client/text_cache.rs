//! 知识和待办正文是 Hub 的只读副本。目录按版本引用正文，未命中由同步循环补齐。
//! 仅缓存文本类型；其他资源仍走按需 LRU，不在这里落盘。

use super::{enforce_owner_only_permissions, ItemKey, SessionIdentity};
use crate::protocol::{SyncItem, SyncItemHeader, SyncKind};
use rusqlite::{params, Connection};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

struct CachedText {
    revision: u64,
    body: Value,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct TextCache {
    // 正文不复制到目录 JSON。内存索引供本地全文查询，冷启动只恢复目录对应版本。
    bodies: HashMap<ItemKey, CachedText>,
    pub(super) bytes: usize,
    db: Option<Connection>,
    scope: String,
}

impl TextCache {
    pub(super) fn open(
        catalog_path: &Path,
        session: Option<&SessionIdentity>,
        catalog: &HashMap<ItemKey, SyncItemHeader>,
    ) -> Self {
        let path = catalog_path.with_file_name("hub_sync_text.db");
        if session.is_none() && !path.exists() {
            return Self::default();
        }
        let scope = session
            .map(|s| format!("{}:{}:{}", s.hub_url, s.node_id, s.credential_digest))
            .unwrap_or_default();
        let mut cache = Self {
            scope,
            ..Default::default()
        };
        if let Err(err) = cache.restore(&path, catalog) {
            tracing::warn!("[hub_sync] 正文缓存初始化失败，使用内存缓存: {err}");
        }
        cache
    }

    fn restore(
        &mut self,
        path: &Path,
        catalog: &HashMap<ItemKey, SyncItemHeader>,
    ) -> rusqlite::Result<()> {
        let conn = Connection::open(path)?;
        enforce_owner_only_permissions(path)
            .map_err(|_| rusqlite::Error::InvalidPath(path.to_owned()))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA journal_size_limit=1048576;
             PRAGMA synchronous=NORMAL;
             PRAGMA secure_delete=ON;
             CREATE TABLE IF NOT EXISTS texts(
                scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
                body TEXT NOT NULL, PRIMARY KEY(scope,kind,id)
             ) WITHOUT ROWID;"
        )?;
        conn.execute("DELETE FROM texts WHERE scope != ?1", [&self.scope])?;
        {
            let mut stmt =
                conn.prepare("SELECT kind,id,revision,body FROM texts WHERE scope=?1")?;
            let mut rows = stmt.query([&self.scope])?;
            while let Some(row) = rows.next()? {
                let Ok(kind) = row.get::<_, String>(0)?.parse::<SyncKind>() else {
                    continue;
                };
                let key = ItemKey::new(kind, row.get::<_, String>(1)?);
                let rev = row.get(2)?;
                if catalog
                    .get(&key)
                    .is_some_and(|h| !h.deleted && h.kind.is_text() && h.revision == rev)
                {
                    let raw: String = row.get(3)?;
                    if let Ok(body) = serde_json::from_str(&raw) {
                        self.bytes += raw.len();
                        self.bodies.insert(
                            key,
                            CachedText {
                                revision: rev,
                                body,
                                bytes: raw.len(),
                            },
                        );
                    }
                }
            }
        }
        self.db = Some(conn);
        Ok(())
    }

    pub(super) fn len(&self) -> usize {
        self.bodies.len()
    }

    pub(super) fn has(&self, key: &ItemKey, revision: u64) -> bool {
        self.bodies
            .get(key)
            .is_some_and(|entry| entry.revision == revision)
    }

    pub(super) fn get(&self, key: &ItemKey, header: &SyncItemHeader) -> Option<SyncItem> {
        let entry = self.bodies.get(key)?;
        (!header.deleted && entry.revision == header.revision)
            .then(|| header.with_body(entry.body.clone()))
    }

    pub(super) fn put(&mut self, items: Vec<SyncItem>) {
        let raw: Vec<_> = items.iter().map(|i| i.body.to_string()).collect();
        if let Err(err) = self.persist(&items, &raw) {
            tracing::warn!("[hub_sync] 正文落盘失败，重启时重新拉取: {err}");
        }
        for (item, text) in items.into_iter().zip(raw) {
            let key = ItemKey::new(item.kind, item.id);
            self.evict(&key);
            self.bytes += text.len();
            self.bodies.insert(
                key,
                CachedText {
                    revision: item.revision,
                    body: item.body,
                    bytes: text.len(),
                },
            );
        }
    }

    fn persist(&mut self, items: &[SyncItem], raw: &[String]) -> rusqlite::Result<()> {
        let Some(conn) = self.db.as_mut() else {
            return Ok(());
        };
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO texts(scope,kind,id,revision,body) VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(scope,kind,id) DO UPDATE SET revision=excluded.revision,body=excluded.body
                 WHERE excluded.revision>=texts.revision"
            )?;
            for (item, text) in items.iter().zip(raw) {
                stmt.execute(params![
                    self.scope,
                    item.kind.as_str(),
                    item.id,
                    item.revision,
                    text
                ])?;
            }
        }
        tx.commit()
    }

    pub(super) fn evict(&mut self, key: &ItemKey) {
        if let Some(entry) = self.bodies.remove(key) {
            self.bytes = self.bytes.saturating_sub(entry.bytes);
        }
    }

    pub(super) fn remove(&mut self, key: &ItemKey) {
        self.evict(key);
        if let Some(conn) = &self.db {
            if let Err(err) = conn.execute(
                "DELETE FROM texts WHERE scope=?1 AND kind=?2 AND id=?3",
                params![self.scope, key.kind.as_str(), key.id],
            ) {
                tracing::warn!("[hub_sync] 删除持久正文失败: {err}");
            }
        }
    }

    pub(super) fn clear(&mut self) {
        self.bodies.clear();
        self.bytes = 0;
        if let Some(conn) = &self.db {
            if let Err(err) = conn.execute("DELETE FROM texts WHERE scope=?1", [&self.scope]) {
                tracing::warn!("[hub_sync] 清理持久正文失败: {err}");
            }
        }
    }
}
