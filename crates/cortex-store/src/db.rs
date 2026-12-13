use crate::embeddings::{cosine_similarity, decode_f32_le, encode_f32_le};
use crate::markdown::path_segments_for_fts;
use crate::tokenizer::{prepare_fts_query, prepare_fts_text};
use crate::{
    AccessKind, AccessRecord, DocAccessSummary, DocHitStats, HitStatsQuery, SearchHit, StoreStats,
    StoredDoc, StoredTierTokens,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

pub const DB_UPSERT_CHUNK_SIZE: usize = 1000;

pub type DocSyncMetaMap = HashMap<String, (String, String, Option<String>, String)>;

use std::sync::{
    atomic::{AtomicUsize, Ordering as AtomicOrdering},
    Arc,
};
pub struct ContextDb {
    denied: Arc<AtomicUsize>,
    conn: Connection,
}

impl ContextDb {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create db parent dir: {e}"))?;
            }
        }

        let conn = Connection::open(path).map_err(|e| format!("failed to open sqlite db: {e}"))?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA busy_timeout = 5000;
            PRAGMA synchronous = NORMAL;
            ",
        )
        .map_err(|e| format!("failed to configure sqlite pragmas: {e}"))?;

        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS docs (
                id TEXT PRIMARY KEY,
                uri TEXT NOT NULL,
                domain TEXT NOT NULL,
                category TEXT NOT NULL,
                title TEXT NOT NULL,
                l0 TEXT NOT NULL,
                l1 TEXT NOT NULL,
                l2 TEXT NOT NULL,
                tags_json TEXT NOT NULL,
                tokens_uri INTEGER NOT NULL,
                tokens_l0 INTEGER NOT NULL,
                tokens_l1 INTEGER NOT NULL,
                tokens_l2 INTEGER NOT NULL,
                content_hash TEXT NOT NULL,
                embed_model TEXT NOT NULL,
                embedding BLOB,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                task_id TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_docs_domain ON docs (domain);
            CREATE INDEX IF NOT EXISTS idx_docs_category ON docs (category);

            CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
                doc_id UNINDEXED,
                domain UNINDEXED,
                title,
                l0,
                l1,
                l2,
                tags,
                tokenize = 'unicode61'
            );

            CREATE TABLE IF NOT EXISTS access_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                doc_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                ts_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_access_log_doc_ts ON access_log (doc_id, ts_ms);
            ",
        )
        .map_err(|e| format!("failed to initialize sqlite schema: {e}"))?;

        // Legacy rows have unknown scope until sync reparses frontmatter. NULL means verified untagged.
        if !conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('docs') WHERE name='task_id')",
                [],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?
        {
            conn.execute_batch("ALTER TABLE docs ADD COLUMN task_id TEXT DEFAULT ''")
                .map_err(|e| format!("failed to migrate task scope: {e}"))?;
        }
        Ok(Self {
            conn,
            denied: Default::default(),
        })
    }

    pub fn denied(&self) -> usize {
        self.denied.load(AtomicOrdering::Relaxed)
    }

    pub fn open_read_only(path: &Path) -> Result<Self, String> {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
        // Connect the FTS virtual table before authorizing queries. SQLite internally
        // requests schema privileges when first connecting a virtual table.
        conn.execute_batch("PRAGMA query_only=ON; SELECT * FROM docs_fts LIMIT 0")
            .map_err(|e| e.to_string())?;
        let denied = Arc::new(AtomicUsize::new(0));
        let counter = denied.clone();
        conn.authorizer(Some(move |ctx: AuthContext<'_>| match ctx.action {
            AuthAction::Select
            | AuthAction::Read { .. }
            | AuthAction::Function { .. }
            | AuthAction::Pragma {
                pragma_name: "data_version",
                ..
            } => Authorization::Allow,
            _ => {
                counter.fetch_add(1, AtomicOrdering::Relaxed);
                Authorization::Deny
            }
        }));
        Ok(Self { conn, denied })
    }

    pub fn upsert_doc(&mut self, doc: &StoredDoc) -> Result<(), String> {
        self.upsert_docs_batch(std::slice::from_ref(doc))
    }

    pub fn upsert_docs_batch(&mut self, docs: &[StoredDoc]) -> Result<(), String> {
        if docs.is_empty() {
            return Ok(());
        }
        for chunk in docs.chunks(DB_UPSERT_CHUNK_SIZE) {
            let tx = self
                .conn
                .transaction()
                .map_err(|e| format!("failed to begin batch upsert tx: {e}"))?;
            {
                let mut select_rowid = tx
                    .prepare_cached("SELECT rowid FROM docs WHERE id = ?1")
                    .map_err(|e| format!("failed to prepare select rowid: {e}"))?;
                let mut upsert_doc = tx
                    .prepare_cached(
                        "INSERT OR REPLACE INTO docs (
                            id, uri, domain, category, title, l0, l1, l2, tags_json,
                            tokens_uri, tokens_l0, tokens_l1, tokens_l2,
                            content_hash, embed_model, embedding, created_at_ms, updated_at_ms, task_id
                         ) VALUES (
                            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
                            ?10, ?11, ?12, ?13,
                            ?14, ?15, ?16, ?17, ?18, ?19
                         )",
                    )
                    .map_err(|e| format!("failed to prepare upsert doc: {e}"))?;
                let mut check_fts_rowid = tx
                    .prepare_cached("SELECT 1 FROM docs_fts WHERE rowid = ?1 AND doc_id = ?2")
                    .map_err(|e| format!("failed to prepare check fts rowid: {e}"))?;
                let mut del_fts_rowid = tx
                    .prepare_cached("DELETE FROM docs_fts WHERE rowid = ?1")
                    .map_err(|e| format!("failed to prepare delete fts by rowid: {e}"))?;
                let mut del_fts_doc_id = tx
                    .prepare_cached("DELETE FROM docs_fts WHERE doc_id = ?1")
                    .map_err(|e| format!("failed to prepare delete fts by doc_id: {e}"))?;
                let mut check_fts_occupied = tx
                    .prepare_cached("SELECT 1 FROM docs_fts WHERE rowid = ?1")
                    .map_err(|e| format!("failed to prepare check fts occupied: {e}"))?;
                let mut ins_fts_rowid = tx
                    .prepare_cached(
                        "INSERT INTO docs_fts (rowid, doc_id, domain, title, l0, l1, l2, tags)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    )
                    .map_err(|e| format!("failed to prepare insert fts with rowid: {e}"))?;
                let mut ins_fts_auto = tx
                    .prepare_cached(
                        "INSERT INTO docs_fts (doc_id, domain, title, l0, l1, l2, tags)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    )
                    .map_err(|e| format!("failed to prepare insert fts auto: {e}"))?;

                for doc in chunk {
                    let old_rowid: Option<i64> = select_rowid
                        .query_row(params![doc.id], |r| r.get(0))
                        .optional()
                        .map_err(|e| {
                            format!("failed to query existing rowid for {}: {e}", doc.id)
                        })?;

                    if let Some(rid) = old_rowid {
                        let matched: Option<i64> = check_fts_rowid
                            .query_row(params![rid, doc.id], |r| r.get(0))
                            .optional()
                            .map_err(|e| {
                                format!("failed to check fts rowid for {}: {e}", doc.id)
                            })?;
                        if matched.is_some() {
                            del_fts_rowid.execute(params![rid]).map_err(|e| {
                                format!("failed to delete old fts rowid for {}: {e}", doc.id)
                            })?;
                        } else {
                            del_fts_doc_id.execute(params![doc.id]).map_err(|e| {
                                format!("failed to delete old fts row for {}: {e}", doc.id)
                            })?;
                        }
                    }

                    let tags_json = serde_json::to_string(&doc.tags)
                        .map_err(|e| format!("failed to serialize tags for {}: {e}", doc.id))?;
                    let emb_blob: Option<Vec<u8>> = doc.embedding.as_deref().map(encode_f32_le);

                    upsert_doc
                        .execute(params![
                            doc.id,
                            doc.uri,
                            doc.domain,
                            doc.category,
                            doc.title,
                            doc.l0,
                            doc.l1,
                            doc.l2,
                            tags_json,
                            doc.tokens.uri as i64,
                            doc.tokens.l0 as i64,
                            doc.tokens.l1 as i64,
                            doc.tokens.l2 as i64,
                            doc.content_hash,
                            doc.embed_model,
                            emb_blob,
                            doc.created_at_ms,
                            doc.updated_at_ms,
                            doc.task_id,
                        ])
                        .map_err(|e| format!("failed to upsert doc {}: {e}", doc.id))?;

                    let new_rowid = tx.last_insert_rowid();

                    let fts_title = prepare_fts_text(&doc.title);
                    let fts_l0 = prepare_fts_text(&doc.l0);
                    let fts_l1 = prepare_fts_text(&doc.l1);
                    let fts_l2 = prepare_fts_text(&doc.l2);
                    let path_seg = path_segments_for_fts(&doc.uri);
                    let tags_with_path = if path_seg.is_empty() {
                        doc.tags.join(" ")
                    } else if doc.tags.is_empty() {
                        path_seg
                    } else {
                        format!("{} {path_seg}", doc.tags.join(" "))
                    };
                    let fts_tags = prepare_fts_text(&tags_with_path);

                    let occupied: Option<i64> = check_fts_occupied
                        .query_row(params![new_rowid], |r| r.get(0))
                        .optional()
                        .map_err(|e| format!("failed to check fts slot for {}: {e}", doc.id))?;

                    if occupied.is_none() {
                        ins_fts_rowid
                            .execute(params![
                                new_rowid, doc.id, doc.domain, fts_title, fts_l0, fts_l1, fts_l2,
                                fts_tags
                            ])
                            .map_err(|e| format!("failed to insert fts row for {}: {e}", doc.id))?;
                    } else {
                        ins_fts_auto
                            .execute(params![
                                doc.id, doc.domain, fts_title, fts_l0, fts_l1, fts_l2, fts_tags
                            ])
                            .map_err(|e| format!("failed to insert fts row for {}: {e}", doc.id))?;
                    }
                }
            }
            tx.commit()
                .map_err(|e| format!("failed to commit batch upsert tx: {e}"))?;
        }
        Ok(())
    }

    pub fn delete_missing(&mut self, valid_ids: &HashSet<String>) -> Result<usize, String> {
        self.delete_missing_batch(valid_ids)
    }

    pub fn delete_missing_batch(&mut self, valid_ids: &HashSet<String>) -> Result<usize, String> {
        let existing_rows: Vec<(String, i64)> = {
            let mut stmt = self
                .conn
                .prepare("SELECT id, rowid FROM docs")
                .map_err(|e| format!("failed to prepare existing id query: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("failed to query existing ids: {e}"))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("failed to collect existing ids: {e}"))?
        };

        let to_delete: Vec<(String, i64)> = existing_rows
            .into_iter()
            .filter(|(id, _)| !valid_ids.contains(id))
            .collect();

        if to_delete.is_empty() {
            return Ok(0);
        }

        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("failed to begin delete_missing_batch tx: {e}"))?;

        {
            let mut del_doc = tx
                .prepare_cached("DELETE FROM docs WHERE id = ?1")
                .map_err(|e| format!("failed to prepare delete doc: {e}"))?;
            let mut check_fts_rowid = tx
                .prepare_cached("SELECT 1 FROM docs_fts WHERE rowid = ?1 AND doc_id = ?2")
                .map_err(|e| format!("failed to prepare check fts rowid: {e}"))?;
            let mut del_fts_rowid = tx
                .prepare_cached("DELETE FROM docs_fts WHERE rowid = ?1")
                .map_err(|e| format!("failed to prepare delete fts by rowid: {e}"))?;
            let mut del_fts_doc_id = tx
                .prepare_cached("DELETE FROM docs_fts WHERE doc_id = ?1")
                .map_err(|e| format!("failed to prepare delete fts: {e}"))?;
            let mut del_acc = tx
                .prepare_cached("DELETE FROM access_log WHERE doc_id = ?1")
                .map_err(|e| format!("failed to prepare delete access_log: {e}"))?;

            for (id, rid) in &to_delete {
                del_doc
                    .execute(params![id])
                    .map_err(|e| format!("failed to delete doc {id}: {e}"))?;
                let matched: Option<i64> = check_fts_rowid
                    .query_row(params![rid, id], |r| r.get(0))
                    .optional()
                    .map_err(|e| format!("failed to check fts rowid {id}: {e}"))?;
                if matched.is_some() {
                    del_fts_rowid
                        .execute(params![rid])
                        .map_err(|e| format!("failed to delete fts rowid {id}: {e}"))?;
                } else {
                    del_fts_doc_id
                        .execute(params![id])
                        .map_err(|e| format!("failed to delete fts {id}: {e}"))?;
                }
                del_acc
                    .execute(params![id])
                    .map_err(|e| format!("failed to delete access_log {id}: {e}"))?;
            }
        }

        tx.commit()
            .map_err(|e| format!("failed to commit delete_missing_batch tx: {e}"))?;
        Ok(to_delete.len())
    }

    pub fn get_doc_by_id(&self, id: &str) -> Result<Option<StoredDoc>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, uri, domain, category, title, l0, l1, l2, tags_json,
                        tokens_uri, tokens_l0, tokens_l1, tokens_l2,
                        content_hash, embed_model, embedding, created_at_ms, updated_at_ms, task_id
                 FROM docs WHERE id = ?1",
            )
            .map_err(|e| format!("failed to prepare get_doc_by_id: {e}"))?;

        stmt.query_row(params![id], row_to_stored_doc)
            .optional()
            .map_err(|e| format!("failed to fetch doc {id}: {e}"))
    }

    pub fn get_doc_by_id_or_uri(&self, key: &str) -> Result<Option<StoredDoc>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, uri, domain, category, title, l0, l1, l2, tags_json,
                        tokens_uri, tokens_l0, tokens_l1, tokens_l2,
                        content_hash, embed_model, embedding, created_at_ms, updated_at_ms, task_id
                 FROM docs WHERE id = ?1 OR uri = ?1 LIMIT 1",
            )
            .map_err(|e| format!("failed to prepare get_doc_by_id_or_uri: {e}"))?;

        stmt.query_row(params![key], row_to_stored_doc)
            .optional()
            .map_err(|e| format!("failed to fetch doc {key}: {e}"))
    }

    pub fn get_all_docs(&self, domain: Option<&str>) -> Result<Vec<StoredDoc>, String> {
        if let Some(d) = domain {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT id, uri, domain, category, title, l0, l1, l2, tags_json,
                            tokens_uri, tokens_l0, tokens_l1, tokens_l2,
                            content_hash, embed_model, embedding, created_at_ms, updated_at_ms, task_id
                     FROM docs WHERE domain = ?1 ORDER BY updated_at_ms DESC, id ASC",
                )
                .map_err(|e| format!("failed to prepare get_all_docs(domain): {e}"))?;
            let rows = stmt
                .query_map(params![d], row_to_stored_doc)
                .map_err(|e| format!("failed to query get_all_docs(domain): {e}"))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("failed to read get_all_docs(domain): {e}"))
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT id, uri, domain, category, title, l0, l1, l2, tags_json,
                            tokens_uri, tokens_l0, tokens_l1, tokens_l2,
                            content_hash, embed_model, embedding, created_at_ms, updated_at_ms, task_id
                     FROM docs ORDER BY updated_at_ms DESC, id ASC",
                )
                .map_err(|e| format!("failed to prepare get_all_docs: {e}"))?;
            let rows = stmt
                .query_map([], row_to_stored_doc)
                .map_err(|e| format!("failed to query get_all_docs: {e}"))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("failed to read get_all_docs: {e}"))
        }
    }

    pub fn get_doc_hashes(&self) -> Result<HashMap<String, (String, String)>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, content_hash, embed_model FROM docs")
            .map_err(|e| format!("failed to prepare get_doc_hashes: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (r.get::<_, String>(1)?, r.get::<_, String>(2)?),
                ))
            })
            .map_err(|e| format!("failed to query get_doc_hashes: {e}"))?;
        let mut map = HashMap::new();
        for row in rows {
            let (id, pair) = row.map_err(|e| format!("failed to read doc hash row: {e}"))?;
            map.insert(id, pair);
        }
        Ok(map)
    }

    /// Returns `id -> (content_hash, embed_model, task_id, uri)` for incremental & move-aware sync.
    pub fn get_doc_meta_for_sync(&self) -> Result<DocSyncMetaMap, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, content_hash, embed_model, task_id, uri FROM docs")
            .map_err(|e| format!("failed to prepare get_doc_meta_for_sync: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                    ),
                ))
            })
            .map_err(|e| format!("failed to query get_doc_meta_for_sync: {e}"))?;
        let mut map = HashMap::new();
        for row in rows {
            let (id, meta) = row.map_err(|e| format!("failed to read doc meta row: {e}"))?;
            map.insert(id, meta);
        }
        Ok(map)
    }

    // Only repair metadata for unchanged content. A concurrent writer may already have replaced it.
    pub(crate) fn backfill_tasks(
        &mut self,
        rows: &[(String, String, Option<String>)],
    ) -> Result<(), String> {
        let tx = self.conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut update = tx
                .prepare("UPDATE docs SET task_id=?3 WHERE id=?1 AND content_hash=?2")
                .map_err(|e| e.to_string())?;
            for (id, hash, task) in rows {
                update
                    .execute(params![id, hash, task])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// Fetches the stored embedding vector for a single doc ID (used for move-aware sync reuse).
    pub fn get_doc_embedding(&self, id: &str) -> Result<Option<Vec<f32>>, String> {
        let blob: Option<Option<Vec<u8>>> = self
            .conn
            .query_row(
                "SELECT embedding FROM docs WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("failed to fetch embedding for {id}: {e}"))?;
        Ok(blob.flatten().map(|b| decode_f32_le(&b)))
    }

    /// Migrates `access_log` rows from old doc IDs to new doc IDs when files are moved/renamed.
    pub fn migrate_access_log(&mut self, migrations: &[(String, String)]) -> Result<usize, String> {
        if migrations.is_empty() {
            return Ok(0);
        }
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("failed to begin migrate_access_log tx: {e}"))?;
        let mut total_migrated = 0usize;
        {
            let mut stmt = tx
                .prepare_cached("UPDATE access_log SET doc_id = ?2 WHERE doc_id = ?1")
                .map_err(|e| format!("failed to prepare migrate_access_log: {e}"))?;
            for (old_id, new_id) in migrations {
                if old_id == new_id {
                    continue;
                }
                let changed = stmt.execute(params![old_id, new_id]).map_err(|e| {
                    format!("failed to migrate access_log {old_id} -> {new_id}: {e}")
                })?;
                total_migrated += changed;
            }
        }
        tx.commit()
            .map_err(|e| format!("failed to commit migrate_access_log tx: {e}"))?;
        Ok(total_migrated)
    }

    /// Lightweight query loading index metadata for all docs without `l1`, `l2`, or `embedding` BLOBs.
    pub fn get_all_index_docs(&self) -> Result<Vec<StoredDoc>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, uri, domain, category, title, l0, tags_json, created_at_ms, updated_at_ms, task_id
                 FROM docs WHERE task_id IS NULL ORDER BY updated_at_ms DESC, id ASC",
            )
            .map_err(|e| format!("failed to prepare get_all_index_docs: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                let tags_json: String = row.get(6)?;
                let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
                Ok(StoredDoc {
                    id: row.get(0)?,
                    uri: row.get(1)?,
                    domain: row.get(2)?,
                    category: row.get(3)?,
                    title: row.get(4)?,
                    l0: row.get(5)?,
                    l1: String::new(),
                    l2: String::new(),
                    tags,
                    tokens: StoredTierTokens::default(),
                    content_hash: String::new(),
                    embed_model: String::new(),
                    embedding: None,
                    created_at_ms: row.get(7)?,
                    updated_at_ms: row.get(8)?,
                    task_id: row.get(9)?,
                    accesses: Vec::new(),
                })
            })
            .map_err(|e| format!("failed to query get_all_index_docs: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to read get_all_index_docs: {e}"))
    }

    /// Returns `doc_id -> (exposes, reads)` across all rows in `access_log`.
    pub fn get_all_hit_counts(&self) -> Result<HashMap<String, (usize, usize)>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT doc_id,
                        SUM(CASE WHEN event_type = 'expose' THEN 1 ELSE 0 END) AS exposes,
                        SUM(CASE WHEN event_type = 'read' THEN 1 ELSE 0 END) AS reads
                 FROM access_log
                 GROUP BY doc_id",
            )
            .map_err(|e| format!("failed to prepare get_all_hit_counts: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (
                        r.get::<_, i64>(1)?.max(0) as usize,
                        r.get::<_, i64>(2)?.max(0) as usize,
                    ),
                ))
            })
            .map_err(|e| format!("failed to query get_all_hit_counts: {e}"))?;
        let mut map = HashMap::new();
        for row in rows {
            let (id, counts) = row.map_err(|e| format!("failed to read hit count row: {e}"))?;
            map.insert(id, counts);
        }
        Ok(map)
    }

    /// Returns per-doc hit statistics using LEFT JOIN so 0-hit docs are included when requested.
    pub fn get_hit_stats(&self, query: &HitStatsQuery) -> Result<Vec<DocHitStats>, String> {
        let mut sql = String::from(
            "SELECT d.id, d.uri, d.domain, d.category, d.title,
                    COALESCE(SUM(CASE WHEN a.event_type = 'expose' THEN 1 ELSE 0 END), 0) AS exposes,
                    COALESCE(SUM(CASE WHEN a.event_type = 'read' THEN 1 ELSE 0 END), 0) AS reads,
                    MAX(CASE WHEN a.event_type = 'expose' THEN a.ts_ms END) AS last_expose_ms,
                    MAX(CASE WHEN a.event_type = 'read' THEN a.ts_ms END) AS last_read_ms,
                    d.updated_at_ms
             FROM docs d
             LEFT JOIN access_log a ON a.doc_id = d.id
             WHERE d.task_id IS NULL AND (?1 IS NULL OR d.category = ?1)
               AND (?2 IS NULL OR d.domain = ?2)
             GROUP BY d.id, d.uri, d.domain, d.category, d.title, d.updated_at_ms",
        );

        if query.unused_only {
            sql.push_str(" HAVING exposes = 0 ORDER BY d.updated_at_ms ASC, d.id ASC");
        } else {
            sql.push_str(" ORDER BY exposes DESC, reads DESC, d.updated_at_ms DESC, d.id ASC");
        }

        if let Some(lim) = query.limit.filter(|&l| l > 0) {
            sql.push_str(&format!(" LIMIT {lim}"));
        }

        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| format!("failed to prepare get_hit_stats: {e}"))?;

        let rows = stmt
            .query_map(
                params![query.category.as_deref(), query.domain.as_deref()],
                |r| {
                    let exposes = r.get::<_, i64>(5)?.max(0) as usize;
                    let reads = r.get::<_, i64>(6)?.max(0) as usize;
                    let ctr = if exposes > 0 {
                        reads as f64 / exposes as f64
                    } else {
                        0.0
                    };
                    Ok(DocHitStats {
                        id: r.get(0)?,
                        uri: r.get(1)?,
                        domain: r.get(2)?,
                        category: r.get(3)?,
                        title: r.get(4)?,
                        exposes,
                        reads,
                        ctr,
                        last_expose_ms: r.get(7)?,
                        last_read_ms: r.get(8)?,
                        updated_at_ms: r.get(9)?,
                    })
                },
            )
            .map_err(|e| format!("failed to query get_hit_stats: {e}"))?;

        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to read get_hit_stats rows: {e}"))
    }

    /// Lightweight query for rendering domain `INDEX.md` without loading `l1`, `l2`, or `embedding` BLOBs.
    pub fn get_domain_index_docs(&self, domain: &str) -> Result<Vec<StoredDoc>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, uri, domain, category, title, l0, tags_json, created_at_ms, updated_at_ms, task_id
                 FROM docs WHERE task_id IS NULL AND domain = ?1 ORDER BY updated_at_ms DESC, id ASC",
            )
            .map_err(|e| format!("failed to prepare get_domain_index_docs: {e}"))?;
        let rows = stmt
            .query_map(params![domain], |row| {
                let tags_json: String = row.get(6)?;
                let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
                Ok(StoredDoc {
                    id: row.get(0)?,
                    uri: row.get(1)?,
                    domain: row.get(2)?,
                    category: row.get(3)?,
                    title: row.get(4)?,
                    l0: row.get(5)?,
                    l1: String::new(),
                    l2: String::new(),
                    tags,
                    tokens: StoredTierTokens::default(),
                    content_hash: String::new(),
                    embed_model: String::new(),
                    embedding: None,
                    created_at_ms: row.get(7)?,
                    updated_at_ms: row.get(8)?,
                    task_id: row.get(9)?,
                    accesses: Vec::new(),
                })
            })
            .map_err(|e| format!("failed to query get_domain_index_docs: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to read get_domain_index_docs: {e}"))
    }

    pub fn search_bm25(
        &self,
        query: &str,
        limit: usize,
        domain: Option<&str>,
    ) -> Result<Vec<SearchHit>, String> {
        self.search_bm25_for_task(query, limit, domain, None)
    }

    pub fn search_bm25_for_task(
        &self,
        query: &str,
        limit: usize,
        domain: Option<&str>,
        task_id: Option<&str>,
    ) -> Result<Vec<SearchHit>, String> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let fts_query = prepare_fts_query(query);
        if fts_query.is_empty() {
            return Ok(Vec::new());
        }

        let mut hits = Vec::new();
        let mut stmt = self
            .conn
            .prepare(
                "SELECT doc_id, bm25(docs_fts, 0.0, 0.0, 4.0, 3.0, 2.0, 1.0, 2.5) AS rank
                 FROM docs_fts
                 WHERE docs_fts MATCH ?1 AND domain IN (?2, 'global')
                   AND EXISTS (SELECT 1 FROM docs d WHERE d.id = docs_fts.doc_id AND d.domain = docs_fts.domain
                     AND (d.task_id IS NULL OR (d.domain != 'global' AND d.task_id = ?4)))
                 ORDER BY rank ASC
                 LIMIT ?3",
            )
            .map_err(|e| format!("failed to prepare search_bm25(domain): {e}"))?;
        let rows = stmt
            .query_map(params![fts_query, domain, limit as i64, task_id], |r| {
                let id: String = r.get(0)?;
                let rank: f64 = r.get(1)?;
                Ok(SearchHit {
                    id,
                    score: (-rank).max(0.0),
                })
            })
            .map_err(|e| format!("failed to execute search_bm25(domain): {e}"))?;
        for row in rows {
            hits.push(row.map_err(|e| format!("failed to read bm25 hit: {e}"))?);
        }

        Ok(hits)
    }

    pub fn search_vector(
        &self,
        query_vec: &[f32],
        limit: usize,
        domain: Option<&str>,
    ) -> Result<Vec<SearchHit>, String> {
        self.search_vector_for_task(query_vec, limit, domain, None)
    }

    pub fn search_vector_for_task(
        &self,
        query_vec: &[f32],
        limit: usize,
        domain: Option<&str>,
        task_id: Option<&str>,
    ) -> Result<Vec<SearchHit>, String> {
        if limit == 0 || query_vec.is_empty() {
            return Ok(Vec::new());
        }

        let mut buf: Vec<f32> = Vec::with_capacity(query_vec.len());
        let mut hits: Vec<SearchHit> = Vec::new();

        let mut score_row = |id: String, blob: &[u8]| {
            if blob.len() != query_vec.len() * 4 {
                return;
            }
            buf.clear();
            for &chunk in blob.as_chunks::<4>().0 {
                buf.push(f32::from_le_bytes(chunk));
            }
            let score = cosine_similarity(query_vec, &buf);
            if score.is_finite() {
                hits.push(SearchHit { id, score });
            }
        };

        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, embedding FROM docs WHERE embedding IS NOT NULL AND domain IN (?1, 'global')
                  AND (task_id IS NULL OR (domain != 'global' AND task_id = ?2))",
            )
            .map_err(|e| format!("failed to prepare search_vector(domain): {e}"))?;
        let mut rows = stmt
            .query(params![domain, task_id])
            .map_err(|e| format!("failed to query search_vector(domain): {e}"))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| format!("failed to iterate search_vector(domain): {e}"))?
        {
            let id: String = row
                .get(0)
                .map_err(|e| format!("failed to read vector id: {e}"))?;
            let blob = row
                .get_ref(1)
                .map_err(|e| format!("failed to read vector blob: {e}"))?
                .as_blob()
                .map_err(|e| format!("invalid vector blob: {e}"))?;
            score_row(id, blob);
        }

        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(Ordering::Equal)
                .then_with(|| a.id.cmp(&b.id))
        });
        hits.truncate(limit);
        Ok(hits)
    }

    pub fn record_access(
        &mut self,
        doc_ids: &[String],
        kind: AccessKind,
        ts_ms: i64,
    ) -> Result<(), String> {
        if doc_ids.is_empty() {
            return Ok(());
        }
        let kind_str = match kind {
            AccessKind::Expose => "expose",
            AccessKind::Read => "read",
        };
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("failed to begin record_access tx: {e}"))?;
        {
            let mut stmt = tx
                .prepare("INSERT INTO access_log (doc_id, event_type, ts_ms) VALUES (?1, ?2, ?3)")
                .map_err(|e| format!("failed to prepare record_access: {e}"))?;
            for id in doc_ids {
                stmt.execute(params![id, kind_str, ts_ms])
                    .map_err(|e| format!("failed to insert access_log for {id}: {e}"))?;
            }
        }
        tx.commit()
            .map_err(|e| format!("failed to commit record_access tx: {e}"))
    }

    pub fn get_access_map(
        &self,
        doc_ids: &[String],
    ) -> Result<HashMap<String, Vec<AccessRecord>>, String> {
        let mut map: HashMap<String, Vec<AccessRecord>> = HashMap::new();
        if doc_ids.is_empty() {
            return Ok(map);
        }

        let mut stmt = self
            .conn
            .prepare(
                "SELECT event_type, ts_ms FROM access_log WHERE doc_id = ?1 ORDER BY ts_ms ASC, id ASC",
            )
            .map_err(|e| format!("failed to prepare get_access_map: {e}"))?;

        for id in doc_ids {
            if map.contains_key(id) {
                continue;
            }
            let rows = stmt
                .query_map(params![id], |r| {
                    let kind_str: String = r.get(0)?;
                    let ts_ms: i64 = r.get(1)?;
                    let event_type = if kind_str == "read" {
                        AccessKind::Read
                    } else {
                        AccessKind::Expose
                    };
                    Ok(AccessRecord { event_type, ts_ms })
                })
                .map_err(|e| format!("failed to query access_log for {id}: {e}"))?;
            let records = rows
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("failed to read access_log for {id}: {e}"))?;
            map.insert(id.clone(), records);
        }

        Ok(map)
    }

    pub fn get_stats(&self, inbox_count: usize, db_path: &Path) -> Result<StoreStats, String> {
        let total_docs: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM docs", [], |r| r.get(0))
            .map_err(|e| format!("failed to count docs: {e}"))?;

        let mut by_domain = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT domain, COUNT(*) FROM docs GROUP BY domain")
                .map_err(|e| format!("failed to prepare by_domain stats: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("failed to query by_domain stats: {e}"))?;
            for row in rows {
                let (k, v) = row.map_err(|e| format!("failed to read by_domain row: {e}"))?;
                by_domain.insert(k, v.max(0) as usize);
            }
        }

        let mut by_category = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT category, COUNT(*) FROM docs GROUP BY category")
                .map_err(|e| format!("failed to prepare by_category stats: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("failed to query by_category stats: {e}"))?;
            for row in rows {
                let (k, v) = row.map_err(|e| format!("failed to read by_category row: {e}"))?;
                by_category.insert(k, v.max(0) as usize);
            }
        }

        let mut expose_events = 0usize;
        let mut read_events = 0usize;
        {
            let mut stmt = self
                .conn
                .prepare("SELECT event_type, COUNT(*) FROM access_log GROUP BY event_type")
                .map_err(|e| format!("failed to prepare access_log stats: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("failed to query access_log stats: {e}"))?;
            for row in rows {
                let (k, v) = row.map_err(|e| format!("failed to read access_log row: {e}"))?;
                match k.as_str() {
                    "expose" => expose_events = v.max(0) as usize,
                    "read" => read_events = v.max(0) as usize,
                    _ => {}
                }
            }
        }

        let db_bytes = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);

        Ok(StoreStats {
            total_docs: total_docs.max(0) as usize,
            by_domain,
            by_category,
            expose_events,
            read_events,
            inbox_count,
            db_bytes,
        })
    }

    pub fn get_doc_access_summary(
        &self,
        since_ms: Option<i64>,
    ) -> Result<Vec<DocAccessSummary>, String> {
        let mut out = Vec::new();
        if let Some(cutoff) = since_ms {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT d.id, d.uri, d.domain, d.category, d.title,
                            SUM(CASE WHEN a.event_type = 'expose' THEN 1 ELSE 0 END) AS exposes,
                            SUM(CASE WHEN a.event_type = 'read' THEN 1 ELSE 0 END) AS reads
                     FROM docs d
                     INNER JOIN access_log a ON a.doc_id = d.id AND a.ts_ms >= ?1
                     WHERE d.task_id IS NULL
                     GROUP BY d.id, d.uri, d.domain, d.category, d.title
                     ORDER BY exposes DESC, reads DESC, d.id ASC",
                )
                .map_err(|e| format!("failed to prepare get_doc_access_summary(since): {e}"))?;
            let rows = stmt
                .query_map(params![cutoff], |r| {
                    Ok(DocAccessSummary {
                        id: r.get(0)?,
                        uri: r.get(1)?,
                        domain: r.get(2)?,
                        category: r.get(3)?,
                        title: r.get(4)?,
                        exposes: r.get::<_, i64>(5)?.max(0) as usize,
                        reads: r.get::<_, i64>(6)?.max(0) as usize,
                    })
                })
                .map_err(|e| format!("failed to query get_doc_access_summary(since): {e}"))?;
            for row in rows {
                out.push(row.map_err(|e| format!("failed to read doc_access_summary row: {e}"))?);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT d.id, d.uri, d.domain, d.category, d.title,
                            SUM(CASE WHEN a.event_type = 'expose' THEN 1 ELSE 0 END) AS exposes,
                            SUM(CASE WHEN a.event_type = 'read' THEN 1 ELSE 0 END) AS reads
                     FROM docs d
                     INNER JOIN access_log a ON a.doc_id = d.id
                     WHERE d.task_id IS NULL
                     GROUP BY d.id, d.uri, d.domain, d.category, d.title
                     ORDER BY exposes DESC, reads DESC, d.id ASC",
                )
                .map_err(|e| format!("failed to prepare get_doc_access_summary: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(DocAccessSummary {
                        id: r.get(0)?,
                        uri: r.get(1)?,
                        domain: r.get(2)?,
                        category: r.get(3)?,
                        title: r.get(4)?,
                        exposes: r.get::<_, i64>(5)?.max(0) as usize,
                        reads: r.get::<_, i64>(6)?.max(0) as usize,
                    })
                })
                .map_err(|e| format!("failed to query get_doc_access_summary: {e}"))?;
            for row in rows {
                out.push(row.map_err(|e| format!("failed to read doc_access_summary row: {e}"))?);
            }
        }
        Ok(out)
    }
}

fn row_to_stored_doc(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredDoc> {
    let tags_json: String = row.get(8)?;
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    let emb_blob: Option<Vec<u8>> = row.get(15)?;
    let embedding = emb_blob.map(|b| decode_f32_le(&b));

    Ok(StoredDoc {
        id: row.get(0)?,
        uri: row.get(1)?,
        domain: row.get(2)?,
        category: row.get(3)?,
        title: row.get(4)?,
        l0: row.get(5)?,
        l1: row.get(6)?,
        l2: row.get(7)?,
        tags,
        tokens: StoredTierTokens {
            uri: row.get::<_, i64>(9)?.max(0) as usize,
            l0: row.get::<_, i64>(10)?.max(0) as usize,
            l1: row.get::<_, i64>(11)?.max(0) as usize,
            l2: row.get::<_, i64>(12)?.max(0) as usize,
        },
        content_hash: row.get(13)?,
        embed_model: row.get(14)?,
        embedding,
        created_at_ms: row.get(16)?,
        updated_at_ms: row.get(17)?,
        task_id: row.get(18)?,
        accesses: Vec::new(),
    })
}

#[cfg(test)]
#[test]
fn read_only_denies_even_equal_count_writes() {
    let path = std::env::temp_dir().join(format!("deny-{}.sqlite", std::process::id()));
    let db = ContextDb::open(&path).unwrap();
    db.conn
        .execute_batch("INSERT INTO access_log VALUES (1,'a','exposure',1)")
        .unwrap();
    drop(db);
    let db = ContextDb::open_read_only(&path).unwrap();
    for sql in [
        "INSERT INTO access_log VALUES(2,'a','exposure',2)",
        "UPDATE access_log SET ts_ms=2",
        "DELETE FROM access_log",
    ] {
        assert!(db.conn.execute_batch(sql).is_err());
    }
    assert_eq!(db.denied(), 3);
    drop(db);
    fs::remove_file(path).unwrap();
}
