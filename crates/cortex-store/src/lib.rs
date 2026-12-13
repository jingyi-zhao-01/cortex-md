pub mod db;
mod dispatch;
pub use dispatch::{resolve_dispatch, Dispatch};
pub mod embeddings;
pub mod inbox;
pub mod markdown;
pub mod tokenizer;

use crate::db::{ContextDb, DB_UPSERT_CHUNK_SIZE};
use crate::embeddings::{create_embedder_for_dir, create_embedder_with_override};
use crate::inbox::{
    atomic_write_file, list_inbox_notes, promote_inbox_note, write_direct_note, write_inbox_note,
    WriteReceipt,
};
use crate::markdown::{
    embed_path_prefix, parse_memory_markdown, render_directory_index, NoteInput,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub use crate::embeddings::{
    cosine_similarity, create_embedder_from_env, decode_f32_le, encode_f32_le, l2_normalize,
    load_store_config, EmbedConfig, Embedder, LocalHashEmbedder, OpenAiCompatEmbedder,
    OpenAiCompatOptions, StoreConfig,
};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredTierTokens {
    pub uri: usize,
    pub l0: usize,
    pub l1: usize,
    pub l2: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessKind {
    Expose,
    Read,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessRecord {
    pub event_type: AccessKind,
    pub ts_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredDoc {
    pub id: String,
    pub uri: String,
    pub task_id: Option<String>,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub l0: String,
    pub l1: String,
    pub l2: String,
    pub tags: Vec<String>,
    pub tokens: StoredTierTokens,
    pub content_hash: String,
    pub embed_model: String,
    pub embedding: Option<Vec<f32>>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub accesses: Vec<AccessRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub id: String,
    pub score: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncReport {
    pub added: usize,
    pub updated: usize,
    #[serde(default)]
    pub moved: usize,
    pub deleted: usize,
    pub unchanged: usize,
    pub total: usize,
    pub duration_ms: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StoreStats {
    pub total_docs: usize,
    pub by_domain: HashMap<String, usize>,
    pub by_category: HashMap<String, usize>,
    pub expose_events: usize,
    pub read_events: usize,
    pub inbox_count: usize,
    pub db_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocAccessSummary {
    pub id: String,
    pub uri: String,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub exposes: usize,
    pub reads: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocHitStats {
    pub id: String,
    pub uri: String,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub exposes: usize,
    pub reads: usize,
    pub ctr: f64,
    pub last_expose_ms: Option<i64>,
    pub last_read_ms: Option<i64>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HitStatsQuery {
    pub category: Option<String>,
    pub domain: Option<String>,
    pub unused_only: bool,
    pub limit: Option<usize>,
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn collect_markdown_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("failed to read directory {}: {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("failed to read dir entry: {e}"))?;
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            collect_markdown_files(root, &path, out)?;
        } else if path.is_file() && name.ends_with(".md") && name != "INDEX.md" {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| format!("failed to compute relative path: {e}"))?;
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            out.push((rel_str, path));
        }
    }
    Ok(())
}

fn collect_index_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("failed to read directory {}: {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("failed to read dir entry: {e}"))?;
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            collect_index_files(root, &path, out)?;
        } else if path.is_file() && name == "INDEX.md" {
            let parent = path.parent().unwrap_or(root);
            let rel_dir = parent
                .strip_prefix(root)
                .map_err(|e| format!("failed to compute relative dir: {e}"))?;
            let rel_str = rel_dir.to_string_lossy().replace('\\', "/");
            out.push((rel_str, path));
        }
    }
    Ok(())
}

fn format_embed_input(doc: &StoredDoc) -> String {
    let prefix = embed_path_prefix(&doc.domain, &doc.uri);
    format!(
        "[{prefix}]\n{}\n{}\n{}\n{}",
        doc.title,
        doc.l0,
        doc.l1,
        doc.tags.join(" ")
    )
}

fn dir_heading_from_rel(dir_rel: &str) -> &str {
    if dir_rel == "global" {
        "global"
    } else if let Some(rest) = dir_rel.strip_prefix("domains/") {
        rest
    } else {
        dir_rel
    }
}

fn is_index_root(dir_rel: &str) -> bool {
    if dir_rel == "global" {
        return true;
    }
    if let Some(rest) = dir_rel.strip_prefix("domains/") {
        return !rest.is_empty() && !rest.contains('/');
    }
    false
}

fn resolve_index_scope(scope: &str) -> Result<String, String> {
    let trimmed = scope.trim().trim_matches('/');
    let rel = if trimmed.is_empty() || trimmed == "global" {
        "global".to_string()
    } else if trimmed.starts_with("global/") || trimmed.starts_with("domains/") {
        trimmed.to_string()
    } else {
        format!("domains/{trimmed}")
    };

    let p = Path::new(&rel);
    if p.is_absolute() {
        return Err(format!("Invalid index scope: {scope}"));
    }
    for comp in p.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return Err(format!("Invalid index scope: {scope}")),
        }
    }
    Ok(rel)
}

pub struct ContextStore {
    data_dir: PathBuf,
    db_path: PathBuf,
    db: ContextDb,
    embedder: Arc<dyn Embedder>,
}

impl ContextStore {
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, String> {
        let data_dir = data_dir.as_ref();
        let embedder = create_embedder_for_dir(data_dir);
        Self::open_with_embedder(data_dir, embedder)
    }

    pub fn open_with_embed_override(
        data_dir: impl AsRef<Path>,
        provider_override: Option<&str>,
    ) -> Result<Self, String> {
        let data_dir = data_dir.as_ref();
        let embedder = create_embedder_with_override(data_dir, provider_override);
        Self::open_with_embedder(data_dir, embedder)
    }

    pub fn open_with_embedder(
        data_dir: impl AsRef<Path>,
        embedder: Box<dyn Embedder>,
    ) -> Result<Self, String> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let db_path = data_dir.join(".index").join("context.sqlite");
        let db = ContextDb::open(&db_path)?;
        Ok(Self {
            data_dir,
            db_path,
            db,
            embedder: Arc::from(embedder),
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn open_read_only(data_dir: &Path, embedder: Box<dyn Embedder>) -> Result<Self, String> {
        let db_path = data_dir.join(".index/context.sqlite");
        let db = ContextDb::open_read_only(&db_path)?;
        Ok(Self {
            data_dir: data_dir.into(),
            db_path,
            db,
            embedder: Arc::from(embedder),
        })
    }
    pub fn denied(&self) -> usize {
        self.db.denied()
    }

    pub fn embedder_name(&self) -> &str {
        self.embedder.name()
    }

    pub fn embedder_dims(&self) -> usize {
        self.embedder.dims()
    }

    pub fn init(&self) -> Result<(), String> {
        for sub in ["global", "domains", "inbox", ".index"] {
            fs::create_dir_all(self.data_dir.join(sub))
                .map_err(|e| format!("failed to create {sub} directory: {e}"))?;
        }
        Ok(())
    }

    pub fn sync(&mut self) -> Result<SyncReport, String> {
        let started = Instant::now();
        let mut discovered: Vec<(String, PathBuf)> = Vec::new();
        collect_markdown_files(
            &self.data_dir,
            &self.data_dir.join("global"),
            &mut discovered,
        )?;
        collect_markdown_files(
            &self.data_dir,
            &self.data_dir.join("domains"),
            &mut discovered,
        )?;
        discovered.sort_by(|a, b| a.0.cmp(&b.0));

        let existing_meta = self.db.get_doc_meta_for_sync()?;
        let embed_model_name = self.embedder.name().to_string();
        let embed_batch_size = self.embedder.preferred_batch_size().clamp(1, 256);

        let mut parsed_docs: Vec<StoredDoc> = Vec::with_capacity(discovered.len());
        let mut valid_ids: HashSet<String> = HashSet::with_capacity(discovered.len());

        for (rel_path, abs_path) in discovered {
            let raw = fs::read_to_string(&abs_path)
                .map_err(|e| format!("failed to read {}: {e}", abs_path.display()))?;
            let mtime_ms = fs::metadata(&abs_path)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or_else(now_epoch_ms);

            let doc = parse_memory_markdown(&raw, &rel_path, mtime_ms);
            valid_ids.insert(doc.id.clone());
            parsed_docs.push(doc);
        }

        // Index deleted docs by (content_hash, embed_model) so moved/renamed files reuse
        // their cached embedding vector and migrate their historical access_log rows.
        let mut deleted_by_hash: HashMap<(String, String), Vec<String>> = HashMap::new();
        for (old_id, (old_hash, old_model, _, _)) in &existing_meta {
            if !valid_ids.contains(old_id) {
                deleted_by_hash
                    .entry((old_hash.clone(), old_model.clone()))
                    .or_default()
                    .push(old_id.clone());
            }
        }
        for ids in deleted_by_hash.values_mut() {
            ids.sort();
            ids.reverse();
        }

        let mut pending_embed_docs: Vec<StoredDoc> = Vec::with_capacity(embed_batch_size);
        let mut pending_embed_texts: Vec<String> = Vec::with_capacity(embed_batch_size);
        let mut pending_db_docs: Vec<StoredDoc> = Vec::with_capacity(DB_UPSERT_CHUNK_SIZE);
        let mut task_backfill = Vec::new();
        let mut migrated_access_ids: Vec<(String, String)> = Vec::new();

        let mut added = 0usize;
        let mut updated = 0usize;
        let mut moved = 0usize;
        let mut unchanged = 0usize;

        for mut doc in parsed_docs {
            match existing_meta.get(&doc.id) {
                Some((prev_hash, prev_model, prev_task, prev_uri))
                    if prev_hash == &doc.content_hash
                        && prev_model == &embed_model_name
                        && prev_uri == &doc.uri =>
                {
                    if prev_task != &doc.task_id {
                        task_backfill.push((doc.id, doc.content_hash, doc.task_id));
                    }
                    unchanged += 1;
                }
                Some((prev_hash, prev_model, _, _))
                    if prev_hash == &doc.content_hash && prev_model == &embed_model_name =>
                {
                    // Same id & content, only path/uri changed: reuse embedding, refresh DB/FTS.
                    if let Some(vec) = self.db.get_doc_embedding(&doc.id)? {
                        doc.embed_model = embed_model_name.clone();
                        doc.embedding = Some(vec);
                        pending_db_docs.push(doc);
                        moved += 1;
                    } else {
                        updated += 1;
                        let embed_input = format_embed_input(&doc);
                        doc.embed_model = embed_model_name.clone();
                        pending_embed_docs.push(doc);
                        pending_embed_texts.push(embed_input);
                    }
                }
                Some(_) => {
                    updated += 1;
                    let embed_input = format_embed_input(&doc);
                    doc.embed_model = embed_model_name.clone();
                    pending_embed_docs.push(doc);
                    pending_embed_texts.push(embed_input);
                }
                None => {
                    let key = (doc.content_hash.clone(), embed_model_name.clone());
                    let matched_old_id = deleted_by_hash.get_mut(&key).and_then(|v| v.pop());
                    if let Some(old_id) = matched_old_id {
                        if let Some(vec) = self.db.get_doc_embedding(&old_id)? {
                            doc.embed_model = embed_model_name.clone();
                            doc.embedding = Some(vec);
                            migrated_access_ids.push((old_id, doc.id.clone()));
                            pending_db_docs.push(doc);
                            moved += 1;
                        } else {
                            added += 1;
                            migrated_access_ids.push((old_id, doc.id.clone()));
                            let embed_input = format_embed_input(&doc);
                            doc.embed_model = embed_model_name.clone();
                            pending_embed_docs.push(doc);
                            pending_embed_texts.push(embed_input);
                        }
                    } else {
                        added += 1;
                        let embed_input = format_embed_input(&doc);
                        doc.embed_model = embed_model_name.clone();
                        pending_embed_docs.push(doc);
                        pending_embed_texts.push(embed_input);
                    }
                }
            }

            if pending_embed_docs.len() >= embed_batch_size {
                let vectors = self.embedder.embed_batch(&pending_embed_texts);
                for (mut d, vec) in pending_embed_docs.drain(..).zip(vectors) {
                    d.embedding = Some(vec);
                    pending_db_docs.push(d);
                }
                pending_embed_texts.clear();
            }

            if pending_db_docs.len() >= DB_UPSERT_CHUNK_SIZE {
                self.db.upsert_docs_batch(&pending_db_docs)?;
                pending_db_docs.clear();
            }
        }

        if !pending_embed_docs.is_empty() {
            let vectors = self.embedder.embed_batch(&pending_embed_texts);
            for (mut d, vec) in pending_embed_docs.drain(..).zip(vectors) {
                d.embedding = Some(vec);
                pending_db_docs.push(d);
            }
            pending_embed_texts.clear();
        }

        if !pending_db_docs.is_empty() {
            self.db.upsert_docs_batch(&pending_db_docs)?;
            pending_db_docs.clear();
        }

        if !task_backfill.is_empty() {
            self.db.backfill_tasks(&task_backfill)?;
        }

        // Migrate access_log BEFORE deleting old rows so hit history is preserved across moves.
        if !migrated_access_ids.is_empty() {
            self.db.migrate_access_log(&migrated_access_ids)?;
        }

        let raw_deleted = self.db.delete_missing_batch(&valid_ids)?;
        let deleted = raw_deleted.saturating_sub(moved);

        self.regenerate_hierarchical_indices()?;

        let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
        Ok(SyncReport {
            added,
            updated,
            moved,
            deleted,
            unchanged,
            total: valid_ids.len(),
            duration_ms,
        })
    }

    fn regenerate_hierarchical_indices(&self) -> Result<(), String> {
        let all_docs = self.db.get_all_index_docs()?;
        let hit_counts = self.db.get_all_hit_counts()?;

        let mut dir_docs: HashMap<String, Vec<StoredDoc>> = HashMap::new();
        let mut dir_total_counts: HashMap<String, usize> = HashMap::new();
        let mut dir_children: HashMap<String, HashSet<String>> = HashMap::new();
        let mut active_dirs: HashSet<String> = HashSet::new();

        for doc in all_docs {
            let Some((parent_dir, _)) = doc.uri.rsplit_once('/') else {
                continue;
            };
            let parent_dir = parent_dir.to_string();
            dir_docs.entry(parent_dir.clone()).or_default().push(doc);

            let mut cur = parent_dir;
            loop {
                active_dirs.insert(cur.clone());
                *dir_total_counts.entry(cur.clone()).or_insert(0) += 1;

                if is_index_root(&cur) {
                    break;
                }
                let Some((up, child_name)) = cur.rsplit_once('/') else {
                    break;
                };
                if up.is_empty() || up == "domains" {
                    break;
                }
                dir_children
                    .entry(up.to_string())
                    .or_default()
                    .insert(child_name.to_string());
                cur = up.to_string();
            }
        }

        for dir_rel in &active_dirs {
            let abs_dir = self.data_dir.join(dir_rel);
            if !abs_dir.is_dir() {
                continue;
            }
            let subdirs: Vec<(String, usize)> = dir_children
                .get(dir_rel)
                .map(|children| {
                    children
                        .iter()
                        .map(|child| {
                            let child_rel = format!("{dir_rel}/{child}");
                            let count = dir_total_counts.get(&child_rel).copied().unwrap_or(0);
                            (child.clone(), count)
                        })
                        .collect()
                })
                .unwrap_or_default();
            let direct_docs = dir_docs.get(dir_rel).map(Vec::as_slice).unwrap_or(&[]);
            let heading = dir_heading_from_rel(dir_rel);
            let rendered =
                render_directory_index(heading, dir_rel, &subdirs, direct_docs, &hit_counts);
            let index_path = abs_dir.join("INDEX.md");
            let needs_write = match fs::read_to_string(&index_path) {
                Ok(existing) => existing != rendered,
                Err(_) => true,
            };
            if needs_write {
                atomic_write_file(&abs_dir, "INDEX.md", &rendered)?;
            }
        }

        // Remove stale INDEX.md files from directories that no longer have docs/children.
        let mut existing_indices: Vec<(String, PathBuf)> = Vec::new();
        collect_index_files(
            &self.data_dir,
            &self.data_dir.join("global"),
            &mut existing_indices,
        )?;
        collect_index_files(
            &self.data_dir,
            &self.data_dir.join("domains"),
            &mut existing_indices,
        )?;
        for (rel_dir, abs_index) in existing_indices {
            if !active_dirs.contains(&rel_dir) {
                let _ = fs::remove_file(abs_index);
            }
        }

        Ok(())
    }

    /// Search global plus the selected project. None searches global only.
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
        self.db.search_bm25_for_task(query, limit, domain, task_id)
    }

    /// Same scope as search_bm25, applied before the candidate limit.
    pub fn search_vector(
        &self,
        query: &str,
        limit: usize,
        domain: Option<&str>,
    ) -> Result<Vec<SearchHit>, String> {
        let qvec = self.embedder.embed(query);
        self.db.search_vector(&qvec, limit, domain)
    }

    /// Runs vector retrieval with a hard wall-clock timeout for remote embedders.
    /// Returns `Err(reason)` on timeout or remote HTTP/network failure instead of
    /// silently falling back to an incompatible local hash vector.
    pub fn search_vector_with_timeout(
        &self,
        query: &str,
        limit: usize,
        domain: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<Vec<SearchHit>, String> {
        self.search_vector_for_task(query, limit, domain, None, timeout)
    }

    pub fn search_vector_for_task(
        &self,
        query: &str,
        limit: usize,
        domain: Option<&str>,
        task_id: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<Vec<SearchHit>, String> {
        let qvec = match (timeout, self.embedder.is_remote()) {
            (Some(dur), true) => {
                let embedder = Arc::clone(&self.embedder);
                let query_owned = query.to_string();
                let (tx, rx) = mpsc::channel();
                thread::spawn(move || {
                    let res = embedder.try_embed_query(&query_owned, Some(dur));
                    let _ = tx.send(res);
                });
                match rx.recv_timeout(dur) {
                    Ok(Ok(v)) => v,
                    Ok(Err(e)) => return Err(e),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        return Err(format!("timeout after {}ms", dur.as_millis()));
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Err("embedding worker thread disconnected".to_string());
                    }
                }
            }
            (t, _) => self.embedder.try_embed_query(query, t)?,
        };
        self.db
            .search_vector_for_task(&qvec, limit, domain, task_id)
    }

    pub fn get_doc(&self, id: &str) -> Result<Option<StoredDoc>, String> {
        self.db.get_doc_by_id_or_uri(id)
    }

    pub fn get_doc_access_summary(
        &self,
        since_ms: Option<i64>,
    ) -> Result<Vec<DocAccessSummary>, String> {
        self.db.get_doc_access_summary(since_ms)
    }

    pub fn get_hit_stats(&self, query: &HitStatsQuery) -> Result<Vec<DocHitStats>, String> {
        self.db.get_hit_stats(query)
    }

    pub fn get_docs_with_access(&self, ids: &[String]) -> Result<Vec<StoredDoc>, String> {
        let mut access_map = self.db.get_access_map(ids)?;
        let mut docs = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(mut doc) = self.db.get_doc_by_id(id)? {
                doc.accesses = access_map.remove(id).unwrap_or_default();
                docs.push(doc);
            }
        }
        Ok(docs)
    }

    pub fn get_domain_index(&self, scope: &str) -> Result<String, String> {
        let rel_dir = resolve_index_scope(scope)?;
        // Legacy INDEX.md may contain task titles. Render the general view from scoped rows.
        let prefix = format!("{rel_dir}/");
        let all_docs = self.db.get_all_index_docs()?;
        let hit_counts = self.db.get_all_hit_counts()?;

        let mut direct_docs: Vec<StoredDoc> = Vec::new();
        let mut child_counts: HashMap<String, usize> = HashMap::new();

        for doc in all_docs {
            if let Some(rest) = doc.uri.strip_prefix(&prefix) {
                if let Some((child_dir, _)) = rest.split_once('/') {
                    *child_counts.entry(child_dir.to_string()).or_insert(0) += 1;
                } else {
                    direct_docs.push(doc);
                }
            }
        }

        let subdirs: Vec<(String, usize)> = child_counts.into_iter().collect();
        let heading = dir_heading_from_rel(&rel_dir);
        Ok(render_directory_index(
            heading,
            &rel_dir,
            &subdirs,
            &direct_docs,
            &hit_counts,
        ))
    }

    pub fn record_exposure(&mut self, ids: &[String]) -> Result<(), String> {
        self.db
            .record_access(ids, AccessKind::Expose, now_epoch_ms())
    }

    pub fn record_read(&mut self, id: &str) -> Result<(), String> {
        self.db
            .record_access(&[id.to_string()], AccessKind::Read, now_epoch_ms())
    }

    pub fn write_note(&self, note: &NoteInput, direct: bool) -> Result<WriteReceipt, String> {
        if direct {
            write_direct_note(&self.data_dir, note)
        } else {
            write_inbox_note(&self.data_dir, note)
        }
    }

    pub fn write_task_note(
        &self,
        note: &NoteInput,
        direct: bool,
        claimed: Option<&str>,
    ) -> Result<WriteReceipt, String> {
        let task = match resolve_dispatch(&self.data_dir) {
            Dispatch::Active { domain, task } if domain == note.domain => task,
            _ => return Err("No unique active dispatch verified for this project".into()),
        };
        if claimed.is_some_and(|id| id != task) {
            return Err("task_id conflicts with active dispatch".into());
        }
        inbox::write_note(&self.data_dir, note, direct, Some(&task))
    }

    pub fn list_inbox(&self) -> Result<Vec<(String, StoredDoc)>, String> {
        list_inbox_notes(&self.data_dir)
    }

    pub fn promote_inbox(
        &self,
        filename: &str,
        target_domain: Option<&str>,
    ) -> Result<WriteReceipt, String> {
        promote_inbox_note(&self.data_dir, filename, target_domain)
    }

    pub fn load_aliases_json(&self) -> serde_json::Value {
        let path = self.data_dir.join("aliases.json");
        match fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({})),
            Err(_) => serde_json::json!({}),
        }
    }

    pub fn get_stats(&self) -> Result<StoreStats, String> {
        let inbox_count = self.list_inbox().map(|v| v.len()).unwrap_or(0);
        self.db.get_stats(inbox_count, &self.db_path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::render_memory_markdown;
    use crate::tokenizer::{estimate_tokens, prepare_fts_query, prepare_fts_text};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::thread;

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let pid = std::process::id();
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path =
                std::env::temp_dir().join(format!("cortex-store-test-{label}-{pid}-{nanos}-{seq}"));
            fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn test_tokenizer_cjk_and_code_identifiers() {
        let fts =
            prepare_fts_text("量化算法与期权定价 camelCaseParser snake_case_token HTTPServer2");
        assert!(fts.contains("算法"), "expected CJK bigram 算法 in `{fts}`");
        assert!(fts.contains("期权"), "expected CJK bigram 期权 in `{fts}`");
        assert!(fts.contains("camelcaseparser"));
        assert!(fts.contains("camel"));
        assert!(fts.contains("case"));
        assert!(fts.contains("parser"));
        assert!(fts.contains("snake_case_token"));
        assert!(fts.contains("snake"));
        assert!(fts.contains("token"));
        assert!(fts.contains("http"));
        assert!(fts.contains("server"));

        // Single CJK char run is preserved.
        assert_eq!(prepare_fts_text("树"), "树");

        // Arbitrary punctuation/operators must never break FTS5 syntax.
        let q = prepare_fts_query(r#""算法" OR foo:bar/baz-qux* (NOT) 期权?"#);
        assert!(q.contains("\"算法\""));
        assert!(q.contains("\"期权\""));
        assert!(q.contains("\"foo\""));
        assert!(q.contains("\"bar\""));

        // Token estimation is CJK-aware.
        assert_eq!(estimate_tokens("   "), 0);
        assert!(estimate_tokens("算法期权记忆") >= 6);
        assert!(estimate_tokens("hello world rust") >= 4);
    }

    #[test]
    fn test_markdown_frontmatter_and_plain_fallback() {
        let note = NoteInput {
            domain: "quant".to_string(),
            category: "research".to_string(),
            title: "Options Pricing: Black-Scholes".to_string(),
            l0: "Closed-form European option pricing formula.".to_string(),
            overview: "Covers Black-Scholes PDE, Greeks, and implied volatility.".to_string(),
            details: "Full derivation of d1, d2, delta, gamma, and vega.".to_string(),
            tags: vec!["options".to_string(), "期权".to_string()],
            author: "tester".to_string(),
        };

        let rendered = render_memory_markdown("opt-bs-01", &note, "2026-12-11T00:00:00Z");
        let parsed = parse_memory_markdown(&rendered, "domains/quant/opt-bs-01.md", 12345);

        assert_eq!(parsed.id, "opt-bs-01");
        assert_eq!(parsed.domain, "quant");
        assert_eq!(parsed.category, "research");
        assert_eq!(parsed.title, "Options Pricing: Black-Scholes");
        assert_eq!(parsed.l0, "Closed-form European option pricing formula.");
        assert!(parsed.l1.contains("Black-Scholes PDE"));
        assert!(parsed.l2.contains("Full derivation"));
        assert_eq!(parsed.tags, vec!["options", "期权"]);
        assert_eq!(parsed.content_hash.len(), 64);
        assert!(parsed.tokens.l0 > 0 && parsed.tokens.l1 > 0 && parsed.tokens.l2 > 0);

        // Plain markdown fallback (no frontmatter, no Overview/Details).
        let plain = "# Plain Rust Notes\n\nRust ownership guarantees memory safety without GC. More details follow here.\n\n## Lifetimes\nBorrow checker rules.\n";
        let plain_doc = parse_memory_markdown(plain, "global/rust-notes.md", 99999);
        assert_eq!(plain_doc.domain, "global");
        assert_eq!(plain_doc.title, "Plain Rust Notes");
        assert_eq!(
            plain_doc.l0,
            "Rust ownership guarantees memory safety without GC."
        );
        assert!(plain_doc.l0.chars().count() <= 180);
        assert!(plain_doc.l1.chars().count() <= 500);
        assert!(plain_doc.l1.contains("Plain Rust Notes"));
        assert!(plain_doc.l2.contains("Borrow checker rules."));
        assert_eq!(plain_doc.created_at_ms, 99999);

        // Filename stem fallback when no H1.
        let no_h1 = "Just a short memo without heading.";
        let stem_doc = parse_memory_markdown(no_h1, "domains/ops/deploy-checklist.md", 555);
        assert_eq!(stem_doc.domain, "ops");
        assert_eq!(stem_doc.title, "deploy-checklist");
    }

    #[test]
    fn test_incremental_sync_and_index_exclusion() {
        let tmp = TempDirGuard::new("inc-sync");
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(256)))
                .expect("open store");
        store.init().expect("init store");

        let g1 = tmp.path().join("global").join("alpha.md");
        let d1 = tmp.path().join("domains").join("algo").join("beta.md");
        fs::create_dir_all(d1.parent().unwrap()).unwrap();
        fs::write(&g1, "# Alpha\n\nFirst global note about memory.\n").unwrap();
        fs::write(&d1, "# Beta\n\nSecond domain note about sorting.\n").unwrap();

        // First sync: 2 added.
        let r1 = store.sync().expect("sync 1");
        assert_eq!(r1.added, 2);
        assert_eq!(r1.updated, 0);
        assert_eq!(r1.deleted, 0);
        assert_eq!(r1.unchanged, 0);
        assert_eq!(r1.total, 2);

        // Verify INDEX.md files were generated and NOT indexed as docs.
        assert!(tmp.path().join("global").join("INDEX.md").is_file());
        assert!(tmp
            .path()
            .join("domains")
            .join("algo")
            .join("INDEX.md")
            .is_file());
        let g_idx = store.get_domain_index("global").expect("global index");
        assert!(g_idx.contains("Alpha"));
        let algo_idx = store.get_domain_index("algo").expect("algo index");
        assert!(algo_idx.contains("Beta"));

        // Second sync without changes: 0 added, 0 updated, 0 deleted, 2 unchanged.
        let r2 = store.sync().expect("sync 2");
        assert_eq!(r2.added, 0);
        assert_eq!(r2.updated, 0);
        assert_eq!(r2.deleted, 0);
        assert_eq!(r2.unchanged, 2);
        assert_eq!(r2.total, 2);

        // Edit 1 file -> 1 updated, 1 unchanged.
        fs::write(&g1, "# Alpha\n\nUpdated global note content.\n").unwrap();
        let r3 = store.sync().expect("sync 3");
        assert_eq!(r3.added, 0);
        assert_eq!(r3.updated, 1);
        assert_eq!(r3.deleted, 0);
        assert_eq!(r3.unchanged, 1);
        assert_eq!(r3.total, 2);

        // Delete 1 file -> 1 deleted, 1 unchanged.
        fs::remove_file(&d1).unwrap();
        let r4 = store.sync().expect("sync 4");
        assert_eq!(r4.added, 0);
        assert_eq!(r4.updated, 0);
        assert_eq!(r4.deleted, 1);
        assert_eq!(r4.unchanged, 1);
        assert_eq!(r4.total, 1);
    }

    #[test]
    fn test_bm25_cjk_code_and_vector_search() {
        let tmp = TempDirGuard::new("search");
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(256)))
                .expect("open store");
        store.init().expect("init");

        let notes = [
            NoteInput {
                domain: "quant".into(),
                category: "research".into(),
                title: "期权定价与波动率曲面".into(),
                l0: "深入解析欧式期权定价模型和隐含波动率校准。".into(),
                overview: "使用 Black-Scholes 与局部波动率模型进行期权定价。".into(),
                details: "核心函数 computeImpliedVol 和 implied_vol_surface。".into(),
                tags: vec!["期权".into(), "quant".into()],
                author: "alice".into(),
            },
            NoteInput {
                domain: "cs".into(),
                category: "algo".into(),
                title: "动态规划算法总结".into(),
                l0: "常见背包问题与区间DP算法模板。".into(),
                overview: "涵盖最长递增子序列与图论最短路算法。".into(),
                details: "实现函数 runDynamicProgramming 和 shortest_path_dijkstra。".into(),
                tags: vec!["算法".into(), "dp".into()],
                author: "bob".into(),
            },
            NoteInput {
                domain: "global".into(),
                category: "system".into(),
                title: "长期记忆存储架构".into(),
                l0: "基于 SQLite WAL 与 FTS5 的本地记忆引擎。".into(),
                overview: "支持增量同步、BM25 检索与向量余弦检索。".into(),
                details: "使用 contextStoreManager 与 fts_index_builder。".into(),
                tags: vec!["记忆".into(), "sqlite".into()],
                author: "carol".into(),
            },
        ];

        for n in &notes {
            store.write_note(n, true).expect("write direct note");
        }
        let report = store.sync().expect("sync");
        assert_eq!(report.total, 3);

        // CJK 2-char search: "算法"
        let h_algo = store.search_bm25("算法", 5, Some("cs")).expect("bm25 算法");
        assert!(!h_algo.is_empty(), "expected hit for 算法");
        let top_algo = store.get_doc(&h_algo[0].id).unwrap().unwrap();
        assert_eq!(top_algo.domain, "cs");

        // CJK 2-char search: "期权"
        let h_opt = store
            .search_bm25("期权", 5, Some("quant"))
            .expect("bm25 期权");
        assert!(!h_opt.is_empty(), "expected hit for 期权");
        let top_opt = store.get_doc(&h_opt[0].id).unwrap().unwrap();
        assert_eq!(top_opt.domain, "quant");

        // camelCase & snake_case identifier search
        let h_camel = store
            .search_bm25("computeImpliedVol", 5, Some("quant"))
            .expect("bm25 camelCase");
        assert!(!h_camel.is_empty());
        assert_eq!(
            store.get_doc(&h_camel[0].id).unwrap().unwrap().domain,
            "quant"
        );

        let h_snake = store
            .search_bm25("shortest_path_dijkstra", 5, Some("cs"))
            .expect("bm25 snake_case");
        assert!(!h_snake.is_empty());
        assert_eq!(store.get_doc(&h_snake[0].id).unwrap().unwrap().domain, "cs");

        // FTS5 special characters must not error
        let _ = store
            .search_bm25(r#"期权: "test"* -foo/bar (AND OR)"#, 5, None)
            .expect("special chars should not fail");

        // Exact Float32 vector cosine search
        let v_hits = store
            .search_vector("欧式期权定价与波动率", 5, Some("quant"))
            .expect("vector search");
        assert!(!v_hits.is_empty());
        assert_eq!(
            store.get_doc(&v_hits[0].id).unwrap().unwrap().domain,
            "quant"
        );
        assert!(v_hits[0].score > 0.0);

        let global = store.search_vector("算法", 5, None).unwrap();
        assert_eq!(global.len(), 1);
        assert_eq!(
            store.get_doc(&global[0].id).unwrap().unwrap().domain,
            "global"
        );
        assert!(store
            .search_bm25("computeImpliedVol", 5, None)
            .unwrap()
            .is_empty());

        // Domain filter
        let v_cs = store
            .search_vector("算法", 5, Some("cs"))
            .expect("vector search domain");
        assert_eq!(v_cs.len(), 2);
        assert_eq!(
            store.get_doc(&v_cs[1].id).unwrap().unwrap().domain,
            "global"
        );
        assert_eq!(store.get_doc(&v_cs[0].id).unwrap().unwrap().domain, "cs");

        // f32 encode/decode round-trip
        let sample = vec![0.125f32, -1.5, 0.0, std::f32::consts::PI];
        assert_eq!(decode_f32_le(&encode_f32_le(&sample)), sample);
    }

    #[test]
    fn test_concurrent_20_thread_inbox_writes_and_promote() {
        let tmp = TempDirGuard::new("inbox-stress");
        let data_dir = Arc::new(tmp.path().to_path_buf());
        let mut handles = Vec::new();

        for i in 0..20 {
            let dir = Arc::clone(&data_dir);
            handles.push(thread::spawn(move || {
                let note = NoteInput {
                    domain: "global".into(),
                    category: "memo".into(),
                    title: format!("Concurrent Note {i}"),
                    l0: format!("Summary for concurrent note {i}."),
                    overview: format!("Overview body {i}"),
                    details: format!("Detailed payload from thread {i}"),
                    tags: vec!["stress".into(), format!("t{i}")],
                    author: format!("worker-{i}"),
                };
                write_inbox_note(&dir, &note).expect("atomic inbox write")
            }));
        }

        let mut ids = HashSet::new();
        let mut filenames = HashSet::new();
        for h in handles {
            let receipt = h.join().expect("thread panicked");
            assert!(receipt.path.is_file());
            assert!(ids.insert(receipt.id), "duplicate note id detected!");
            assert!(
                filenames.insert(receipt.filename),
                "duplicate filename detected!"
            );
        }

        let listed = list_inbox_notes(tmp.path()).expect("list inbox");
        assert_eq!(listed.len(), 20);

        // Promote one note to a custom domain and verify inbox shrinks to 19.
        let first_file = listed[0].0.clone();
        let promoted =
            promote_inbox_note(tmp.path(), &first_file, Some("promoted_domain")).expect("promote");
        assert!(promoted.path.is_file());
        assert_eq!(list_inbox_notes(tmp.path()).unwrap().len(), 19);
    }

    #[test]
    fn test_wal_concurrent_readers_and_writer() {
        let tmp = TempDirGuard::new("wal-concurrency");
        let db_path = Arc::new(tmp.path().join(".index").join("context.sqlite"));
        let embedder = LocalHashEmbedder::new(64);

        // Seed initial docs.
        {
            let mut db = ContextDb::open(db_path.as_ref()).expect("open seed db");
            for i in 0..10 {
                let mut doc = parse_memory_markdown(
                    &format!("# Seed {i}\n\nSeed document {i} about WAL concurrency.\n"),
                    &format!("global/seed-{i}.md"),
                    1000 + i,
                );
                doc.embedding = Some(embedder.embed(&doc.l2));
                doc.embed_model = embedder.name().to_string();
                db.upsert_doc(&doc).expect("seed upsert");
            }
        }

        let mut handles = Vec::new();

        // 4 concurrent reader connections.
        for r in 0..4 {
            let p = Arc::clone(&db_path);
            handles.push(thread::spawn(move || {
                let db = ContextDb::open(p.as_ref()).expect("open reader db");
                let emb = LocalHashEmbedder::new(64);
                let qvec = emb.embed("WAL concurrency");
                for _ in 0..25 {
                    let bm = db.search_bm25("WAL", 5, None).expect("reader bm25");
                    assert!(!bm.is_empty(), "reader {r} expected bm25 hits");
                    let vh = db.search_vector(&qvec, 5, None).expect("reader vector");
                    assert!(!vh.is_empty(), "reader {r} expected vector hits");
                }
            }));
        }

        // 1 concurrent writer connection.
        {
            let p = Arc::clone(&db_path);
            handles.push(thread::spawn(move || {
                let mut db = ContextDb::open(p.as_ref()).expect("open writer db");
                let emb = LocalHashEmbedder::new(64);
                for i in 10..40 {
                    let mut doc = parse_memory_markdown(
                        &format!("# Live {i}\n\nLive WAL write {i} concurrency test.\n"),
                        &format!("global/live-{i}.md"),
                        2000 + i,
                    );
                    doc.embedding = Some(emb.embed(&doc.l2));
                    doc.embed_model = emb.name().to_string();
                    db.upsert_doc(&doc).expect("writer upsert");
                    db.record_access(&[doc.id.clone()], AccessKind::Expose, 3000 + i)
                        .expect("writer access");
                }
            }));
        }

        for h in handles {
            h.join().expect("WAL worker thread panicked");
        }

        let db = ContextDb::open(db_path.as_ref()).expect("verify db");
        assert_eq!(db.get_all_docs(None).unwrap().len(), 40);
    }

    #[test]
    fn tagged_inbox_promotion_preserves_scope() {
        let tmp = TempDirGuard::new("tagged-inbox");
        let path = tmp.path().join("inbox/note.md");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let raw = "---\ndomain: strategy-tester\ntask_id: job_alpha\n---\nshadow only";
        fs::write(&path, raw).unwrap();
        assert!(promote_inbox_note(tmp.path(), "note.md", Some("arrow")).is_err());
        let note = promote_inbox_note(tmp.path(), "note.md", None).unwrap();
        assert_eq!(fs::read_to_string(note.path).unwrap(), raw);
    }

    #[test]
    fn test_access_logging_aliases_and_stats() {
        let tmp = TempDirGuard::new("stats-aliases");
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(256)))
                .expect("open store");
        store.init().expect("init");

        // Missing aliases.json returns {}.
        assert_eq!(store.load_aliases_json(), serde_json::json!({}));
        fs::write(
            tmp.path().join("aliases.json"),
            r#"{"q":"quant","ai":"ml"}"#,
        )
        .unwrap();
        assert_eq!(store.load_aliases_json()["q"], "quant");

        let r1 = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "decision".into(),
                    title: "Use SQLite WAL".into(),
                    l0: "Use WAL mode for multi-reader concurrency.".into(),
                    overview: "WAL avoids reader/writer lock contention.".into(),
                    details: "Configure busy_timeout = 5000ms.".into(),
                    tags: vec!["sqlite".into()],
                    author: "dev".into(),
                },
                true,
            )
            .expect("write direct");
        store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "memo".into(),
                    title: "Inbox Item".into(),
                    l0: "Pending triage.".into(),
                    overview: "Staged in inbox.".into(),
                    details: "Needs review.".into(),
                    tags: vec![],
                    author: "dev".into(),
                },
                false,
            )
            .expect("write inbox");

        store.sync().expect("sync");
        store
            .record_exposure(std::slice::from_ref(&r1.id))
            .expect("expose");
        store.record_read(&r1.id).expect("read");

        let docs = store
            .get_docs_with_access(std::slice::from_ref(&r1.id))
            .expect("get_docs_with_access");
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0].accesses.len(), 2);
        assert_eq!(docs[0].accesses[0].event_type, AccessKind::Expose);
        assert_eq!(docs[0].accesses[1].event_type, AccessKind::Read);

        let stats = store.get_stats().expect("stats");
        assert_eq!(stats.total_docs, 1);
        assert_eq!(stats.inbox_count, 1);
        assert_eq!(stats.expose_events, 1);
        assert_eq!(stats.read_events, 1);
        assert!(stats.db_bytes > 0);
    }

    #[test]
    fn test_benchmark_200_docs() {
        let tmp = TempDirGuard::new("bench-200");
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(256)))
                .expect("open store");
        store.init().expect("init");

        let domains = ["global", "quant", "infra", "ml", "rust"];
        for i in 0..200 {
            let domain = domains[i % domains.len()];
            let note = NoteInput {
                domain: domain.to_string(),
                category: if i % 2 == 0 { "research" } else { "engineering" }.to_string(),
                title: format!("Benchmark Doc {i}: 算法与期权系统设计"),
                l0: format!("文档 {i} 摘要：讨论分布式记忆检索、期权定价与 camelCaseEngine_{i}。"),
                overview: format!(
                    "Overview for document {i}. Covers SQLite WAL indexing, FTS5 BM25 tokenization, \
                     float32 cosine similarity, and 量化算法性能优化."
                ),
                details: format!(
                    "Detailed technical notes for document {i}.\n\
                     Function: evaluatePortfolioRisk_{i} and compute_implied_vol_{i}.\n\
                     This benchmark entry exercises Markdown parsing, SHA-256 hashing, \
                     256-dim local feature hashing embeddings, and SQLite FTS5 indexing."
                ),
                tags: vec![
                    domain.to_string(),
                    "benchmark".to_string(),
                    if i % 3 == 0 { "算法" } else { "期权" }.to_string(),
                ],
                author: "bench".to_string(),
            };
            store.write_note(&note, true).expect("write bench note");
        }

        let sync_report = store.sync().expect("bench sync");
        assert_eq!(sync_report.total, 200);
        assert_eq!(sync_report.added, 200);

        let t_bm25 = Instant::now();
        let bm25_hits = store
            .search_bm25("算法 期权 evaluatePortfolioRisk", 10, None)
            .expect("bench bm25");
        let bm25_ms = t_bm25.elapsed().as_secs_f64() * 1000.0;
        assert!(!bm25_hits.is_empty());

        let t_vec = Instant::now();
        let vec_hits = store
            .search_vector("量化算法与期权定价性能优化", 10, None)
            .expect("bench vector");
        let vector_ms = t_vec.elapsed().as_secs_f64() * 1000.0;
        assert!(!vec_hits.is_empty());

        println!(
            "[BENCHMARK 200 docs] sync_ms={:.3} bm25_ms={:.3} vector_ms={:.3}",
            sync_report.duration_ms, bm25_ms, vector_ms
        );
    }

    #[test]
    fn test_config_json_and_embed_model_reembed() {
        let tmp = TempDirGuard::new("config-reembed");
        fs::create_dir_all(tmp.path().join("global")).unwrap();
        fs::write(
            tmp.path().join("config.json"),
            r#"{"embed":{"provider":"openrouter","model":"qwen/qwen3-embedding-8b","dimensions":512}}"#,
        )
        .unwrap();

        let cfg = load_store_config(tmp.path());
        let embed_cfg = cfg.embed.expect("embed config parsed");
        assert_eq!(embed_cfg.provider.as_deref(), Some("openrouter"));
        assert_eq!(embed_cfg.model.as_deref(), Some("qwen/qwen3-embedding-8b"));
        assert_eq!(embed_cfg.dimensions, Some(512));

        // Explicit local override forces LocalHashEmbedder even with openrouter config.json.
        let store_local = ContextStore::open_with_embed_override(tmp.path(), Some("local"))
            .expect("open local override");
        assert_eq!(store_local.embedder_name(), "local-hash-256");

        // OpenRouter preset builds model identifier with @dims suffix.
        let store_or = ContextStore::open_with_embed_override(tmp.path(), Some("openrouter"))
            .expect("open openrouter override");
        assert_eq!(
            store_or.embedder_name(),
            "openrouter:qwen/qwen3-embedding-8b@512"
        );
        assert_eq!(store_or.embedder_dims(), 512);

        // Changing embedder dimensions automatically triggers incremental re-embedding on sync.
        let note_path = tmp.path().join("global").join("doc1.md");
        fs::write(
            &note_path,
            "# Reembed Test\n\nInitial content for dimension check.\n",
        )
        .unwrap();

        let mut s1 =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(128)))
                .expect("open 128");
        let r1 = s1.sync().expect("sync 128");
        assert_eq!(r1.added, 1);
        let d1 = s1.get_doc("global/doc1").unwrap().unwrap();
        assert_eq!(d1.embed_model, "local-hash-128");
        assert_eq!(d1.embedding.as_ref().unwrap().len(), 128);

        let mut s2 =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(256)))
                .expect("open 256");
        let r2 = s2.sync().expect("sync 256");
        assert_eq!(r2.updated, 1);
        assert_eq!(r2.unchanged, 0);
        let d2 = s2.get_doc("global/doc1").unwrap().unwrap();
        assert_eq!(d2.embed_model, "local-hash-256");
        assert_eq!(d2.embedding.as_ref().unwrap().len(), 256);
    }

    #[test]
    fn test_benchmark_10k_docs_sync() {
        let tmp = TempDirGuard::new("bench-10k");
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(256)))
                .expect("open store");
        store.init().expect("init");

        let domains = ["global", "quant", "infra", "ml", "rust"];
        for d in &domains[1..] {
            fs::create_dir_all(tmp.path().join("domains").join(d)).unwrap();
        }

        let total_docs = 10_000usize;
        for i in 0..total_docs {
            let domain = domains[i % domains.len()];
            let dir = if domain == "global" {
                tmp.path().join("global")
            } else {
                tmp.path().join("domains").join(domain)
            };
            let content = format!(
                "---\nid: doc-{i:05}\ndomain: {domain}\ncategory: note\ntitle: \"Bench Doc {i}\"\nl0: \"Summary for doc {i} covering SQLite WAL, FTS5, and rustMemoryPool_{i}.\"\ntags: [{domain}, bench]\n---\n\n# Bench Doc {i}\n\n## Overview\n\nOverview text for document {i} discussing batch SQLite transactions and vector search.\n\n## Details\n\nDetailed notes for doc {i}: handleBatchSync_{i} and memory_arena_alloc_{i}.\n"
            );
            fs::write(dir.join(format!("doc-{i:05}.md")), content).unwrap();
        }

        let sync_report = store.sync().expect("10k sync");
        assert_eq!(sync_report.total, total_docs);
        assert_eq!(sync_report.added, total_docs);
        assert_eq!(sync_report.updated, 0);
        assert_eq!(sync_report.deleted, 0);

        let noop_report = store.sync().expect("10k noop sync");
        assert_eq!(noop_report.total, total_docs);
        assert_eq!(noop_report.added, 0);
        assert_eq!(noop_report.updated, 0);
        assert_eq!(noop_report.unchanged, total_docs);

        #[cfg(target_os = "linux")]
        let rss_info = fs::read_to_string("/proc/self/status")
            .ok()
            .map(|s| {
                let mut rss = String::new();
                let mut hwm = String::new();
                for line in s.lines() {
                    if line.starts_with("VmRSS:") {
                        rss = line.trim().to_string();
                    } else if line.starts_with("VmHWM:") {
                        hwm = line.trim().to_string();
                    }
                }
                format!("{rss} | {hwm}")
            })
            .unwrap_or_default();
        #[cfg(not(target_os = "linux"))]
        let rss_info = String::new();

        println!(
            "[BENCHMARK 10000 docs] sync_ms={:.1} ({:.3} ms/doc) noop_sync_ms={:.1} {}",
            sync_report.duration_ms,
            sync_report.duration_ms / total_docs as f64,
            noop_report.duration_ms,
            rss_info
        );

        #[cfg(not(debug_assertions))]
        assert!(
            sync_report.duration_ms < 5000.0,
            "10k-doc release sync took {:.1}ms (expected < 5000ms)",
            sync_report.duration_ms
        );
    }

    #[test]
    fn test_hierarchical_index_hits_and_stale_cleanup() {
        let tmp = TempDirGuard::new("hier-index");
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(128)))
                .expect("open store");
        store.init().expect("init");

        let pref_dir = tmp.path().join("global/preferences/hyprland");
        let ent_dir = tmp.path().join("domains/strategy-tester/entities/aws");
        fs::create_dir_all(&pref_dir).unwrap();
        fs::create_dir_all(&ent_dir).unwrap();

        let p1 = pref_dir.join("blur.md");
        fs::write(
            &p1,
            "---\ndomain: global\ncategory: preference\ntitle: \"Hyprland Blur\"\nl0: \"Lightweight blur config.\"\n---\n\n## Overview\nUse lightweight blur.\n",
        )
        .unwrap();
        let e1 = ent_dir.join("iam-role.md");
        fs::write(
            &e1,
            "---\ndomain: strategy-tester\ncategory: entity\ntitle: \"OIDC Deploy Role\"\nl0: \"AWS IAM role for CI deploys.\"\n---\n\n## Overview\nOIDC role.\n",
        )
        .unwrap();

        let r1 = store.sync().expect("sync 1");
        assert_eq!(r1.total, 2);

        // Record hits/reads and re-sync so INDEX.md reflects [hits: N | reads: M]
        for _ in 0..3 {
            store
                .record_exposure(&["global/preferences/hyprland/blur".to_string()])
                .unwrap();
        }
        store
            .record_read("global/preferences/hyprland/blur")
            .unwrap();
        store.sync().expect("sync 2");

        // Verify nested INDEX.md files exist and show subdirectories + hit counts
        let global_idx = store.get_domain_index("global").expect("global idx");
        assert!(global_idx.contains("## Subdirectories"));
        assert!(global_idx.contains("**[preferences/](preferences/INDEX.md)** — 1 doc"));

        let pref_idx = store
            .get_domain_index("global/preferences")
            .expect("global/preferences idx");
        assert!(pref_idx.contains("**[hyprland/](hyprland/INDEX.md)** — 1 doc"));

        let hypr_idx = store
            .get_domain_index("global/preferences/hyprland")
            .expect("hyprland idx");
        assert!(hypr_idx.contains("[hits: 3 | reads: 1]"));
        assert!(hypr_idx.contains("**[Hyprland Blur](blur.md)**"));

        let aws_idx = store
            .get_domain_index("domains/strategy-tester/entities/aws")
            .expect("aws idx");
        assert!(aws_idx.contains("**[OIDC Deploy Role](iam-role.md)**"));
        assert!(aws_idx.contains("[hits: 0 | reads: 0]"));

        // Verify directory-path FTS5 weighting finds doc by folder name ("hyprland", "aws")
        let bm25_hypr = store.search_bm25("hyprland", 5, None).unwrap();
        assert_eq!(bm25_hypr[0].id, "global/preferences/hyprland/blur");
        let bm25_aws = store
            .search_bm25("aws", 5, Some("strategy-tester"))
            .unwrap();
        assert_eq!(
            bm25_aws[0].id,
            "domains/strategy-tester/entities/aws/iam-role"
        );

        // Verify stale INDEX.md cleanup when folder becomes empty
        fs::remove_file(&p1).unwrap();
        store.sync().expect("sync 3");
        assert!(!pref_dir.join("INDEX.md").exists());
        assert!(!tmp.path().join("global/preferences/INDEX.md").exists());
        assert!(!tmp.path().join("global/INDEX.md").exists());
    }

    #[test]
    fn test_move_aware_sync_reuses_embedding_and_migrates_access_log() {
        use std::sync::atomic::AtomicUsize;

        struct CountingEmbedder {
            inner: LocalHashEmbedder,
            calls: Arc<AtomicUsize>,
        }
        impl Embedder for CountingEmbedder {
            fn name(&self) -> &str {
                self.inner.name()
            }
            fn dims(&self) -> usize {
                self.inner.dims()
            }
            fn embed(&self, text: &str) -> Vec<f32> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                self.inner.embed(text)
            }
            fn embed_batch(&self, texts: &[String]) -> Vec<Vec<f32>> {
                self.calls.fetch_add(texts.len(), Ordering::SeqCst);
                self.inner.embed_batch(texts)
            }
        }

        let tmp = TempDirGuard::new("move-aware");
        let calls = Arc::new(AtomicUsize::new(0));
        let embedder = CountingEmbedder {
            inner: LocalHashEmbedder::new(128),
            calls: Arc::clone(&calls),
        };
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(embedder)).expect("open");
        store.init().expect("init");

        let old_path = tmp.path().join("global/experience-rust-tip.md");
        fs::write(
            &old_path,
            "---\ndomain: global\ncategory: experience\ntitle: \"Rust Tip\"\nl0: \"Use cargo clippy.\"\n---\n\n## Overview\nAlways run clippy.\n",
        )
        .unwrap();

        let r1 = store.sync().expect("sync 1");
        assert_eq!(r1.added, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Record 4 exposes + 2 reads on old id
        for _ in 0..4 {
            store
                .record_exposure(&["global/experience-rust-tip".to_string()])
                .unwrap();
        }
        store.record_read("global/experience-rust-tip").unwrap();
        store.record_read("global/experience-rust-tip").unwrap();

        // Move file to nested topic directory without modifying bytes
        let new_dir = tmp.path().join("global/experiences/coding");
        fs::create_dir_all(&new_dir).unwrap();
        let new_path = new_dir.join("rust-tip.md");
        fs::rename(&old_path, &new_path).unwrap();

        let r2 = store.sync().expect("sync 2");
        assert_eq!(r2.moved, 1);
        assert_eq!(r2.added, 0);
        assert_eq!(r2.deleted, 0);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "moved file must reuse cached embedding with 0 embedder calls"
        );

        // Verify access_log migrated to new id
        let stats = store
            .get_hit_stats(&HitStatsQuery {
                category: Some("experience".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].id, "global/experiences/coding/rust-tip");
        assert_eq!(stats[0].exposes, 4);
        assert_eq!(stats[0].reads, 2);
        assert!((stats[0].ctr - 0.5).abs() < 1e-6);
    }

    #[test]
    fn test_get_hit_stats_unused_and_category_filter() {
        let tmp = TempDirGuard::new("hit-stats");
        let mut store =
            ContextStore::open_with_embedder(tmp.path(), Box::new(LocalHashEmbedder::new(128)))
                .expect("open");
        store.init().expect("init");

        fs::write(
            tmp.path().join("global/exp-hot.md"),
            "---\ndomain: global\ncategory: experience\ntitle: \"Hot Exp\"\nl0: \"Used often.\"\nupdated_at: \"2026-12-10T00:00:00Z\"\n---\n",
        )
        .unwrap();
        fs::write(
            tmp.path().join("global/exp-cold-old.md"),
            "---\ndomain: global\ncategory: experience\ntitle: \"Cold Old Exp\"\nl0: \"Never used old.\"\nupdated_at: \"2026-01-01T00:00:00Z\"\n---\n",
        )
        .unwrap();
        fs::write(
            tmp.path().join("global/exp-cold-new.md"),
            "---\ndomain: global\ncategory: experience\ntitle: \"Cold New Exp\"\nl0: \"Never used new.\"\nupdated_at: \"2026-11-01T00:00:00Z\"\n---\n",
        )
        .unwrap();
        fs::write(
            tmp.path().join("global/ent-1.md"),
            "---\ndomain: global\ncategory: entity\ntitle: \"Entity 1\"\nl0: \"Some entity.\"\nupdated_at: \"2026-05-01T00:00:00Z\"\n---\n",
        )
        .unwrap();

        store.sync().unwrap();
        store
            .record_exposure(&["global/exp-hot".to_string()])
            .unwrap();
        store
            .record_exposure(&["global/exp-hot".to_string()])
            .unwrap();
        store.record_read("global/exp-hot").unwrap();

        // Category = experience, default order (exposes DESC)
        let exp_all = store
            .get_hit_stats(&HitStatsQuery {
                category: Some("experience".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(exp_all.len(), 3);
        assert_eq!(exp_all[0].id, "global/exp-hot");
        assert_eq!(exp_all[0].exposes, 2);
        assert_eq!(exp_all[0].reads, 1);

        // Unused experiences ordered oldest updated_at_ms ASC
        let exp_unused = store
            .get_hit_stats(&HitStatsQuery {
                category: Some("experience".into()),
                unused_only: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(exp_unused.len(), 2);
        assert_eq!(exp_unused[0].id, "global/exp-cold-old");
        assert_eq!(exp_unused[1].id, "global/exp-cold-new");
        assert_eq!(exp_unused[0].exposes, 0);
    }
}
