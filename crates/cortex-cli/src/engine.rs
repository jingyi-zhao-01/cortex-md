use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use cortex_algo::{
    rank_and_assemble, resolve_domain, AccessEvent, AccessEventType, AliasesConfig,
    AssembleRequest, CandidateDoc, DomainContext, RankedHit, Tier, TierTokens,
};
use cortex_store::markdown::{format_iso_utc, NoteInput};
use cortex_store::{
    resolve_dispatch, AccessKind, ContextStore, Dispatch, DocHitStats, Embedder, HitStatsQuery,
    SearchHit, StoredDoc,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::backend::{
    format_relevant_context, ContextBackend, HitsParams, ReadResponse, RecallItem, RecallParams,
    RecallResponse, WriteParams, WriteResponse,
};
use crate::observability::{compute_audit, now_epoch_ms, AuditReport, LocalLogger, RecallLogEvent};
use crate::{read_process_rss_kb, read_process_vm_hwm_kb};

pub const DEFAULT_VECTOR_TIMEOUT_MS: u64 = 900;

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RecallFileConfig {
    #[serde(default)]
    pub min_score: Option<f64>,
    #[serde(default)]
    pub vector_timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_tier: Option<String>,
}

fn resolve_vector_timeout_ms(file_cfg: &RecallFileConfig) -> u64 {
    if let Ok(raw) = env::var("CORTEX_MD_VECTOR_TIMEOUT_MS") {
        if let Ok(ms) = raw.trim().parse::<u64>() {
            return ms;
        }
    }
    file_cfg
        .vector_timeout_ms
        .unwrap_or(DEFAULT_VECTOR_TIMEOUT_MS)
}

fn resolve_max_tier(param: Option<&str>, file_cfg: &RecallFileConfig) -> Result<Tier, String> {
    if let Some(raw) = param {
        if !raw.trim().is_empty() {
            return Tier::parse_max_tier(raw);
        }
    }
    if let Ok(raw) = env::var("CORTEX_MD_MAX_TIER") {
        if !raw.trim().is_empty() {
            return Tier::parse_max_tier(&raw);
        }
    }
    if let Some(ref raw) = file_cfg.max_tier {
        if !raw.trim().is_empty() {
            return Ok(Tier::parse_max_tier(raw).unwrap_or(Tier::L2));
        }
    }
    Ok(Tier::L2)
}

#[derive(Debug, Clone, Default, Deserialize)]
struct PartialRecallConfigFile {
    #[serde(default)]
    recall: Option<RecallFileConfig>,
}

pub fn load_recall_config(data_dir: &Path) -> RecallFileConfig {
    let path = data_dir.join("config.json");
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return RecallFileConfig::default(),
    };
    serde_json::from_str::<PartialRecallConfigFile>(&raw)
        .ok()
        .and_then(|c| c.recall)
        .unwrap_or_default()
}

/// Production `ContextBackend` backed by `cortex-store` (SQLite FTS5 + vectors + Markdown)
/// and `cortex-algo` (RRF + Domain Prior + ACT-R + MMR + MCKP), with zero-bloat JSONL observability.
pub struct EngineBackend {
    data_dir: PathBuf,
    source: String,
    store: Mutex<ContextStore>,
    logger: LocalLogger,
    read_only: bool,
}

struct QueryVector(Vec<f32>);
impl Embedder for QueryVector {
    fn name(&self) -> &str {
        "openrouter:qwen/qwen3-embedding-8b@512"
    }
    fn dims(&self) -> usize {
        self.0.len()
    }
    fn embed(&self, _: &str) -> Vec<f32> {
        self.0.clone()
    }
}
impl EngineBackend {
    fn dispatch(&self) -> Dispatch {
        if self.source == "mcp" {
            resolve_dispatch(&self.data_dir)
        } else {
            Dispatch::Unlinked
        }
    }

    pub fn open_read_only(dir: &Path, vector: Option<Vec<f32>>) -> Result<Self, String> {
        let embedder: Box<dyn Embedder> = match vector {
            Some(v)
                if v.len() == 512
                    && v.iter().all(|x| x.is_finite())
                    && v.iter().any(|x| *x != 0.) =>
            {
                Box::new(QueryVector(v))
            }
            Some(_) => return Err("expected nonzero finite 512-dimensional query".into()),
            None => Box::<cortex_store::LocalHashEmbedder>::default(),
        };
        Ok(Self {
            data_dir: dir.into(),
            source: "readonly".into(),
            store: Mutex::new(ContextStore::open_read_only(dir, embedder)?),
            logger: LocalLogger::new(dir),
            read_only: true,
        })
    }
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, String> {
        Self::open_with_source(data_dir, "cli")
    }

    pub fn open_with_source(
        data_dir: impl AsRef<Path>,
        source: impl Into<String>,
    ) -> Result<Self, String> {
        Self::open_with_options(data_dir, source, None)
    }

    pub fn open_with_options(
        data_dir: impl AsRef<Path>,
        source: impl Into<String>,
        embed_provider: Option<&str>,
    ) -> Result<Self, String> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let store = ContextStore::open_with_embed_override(&data_dir, embed_provider)?;
        let logger = LocalLogger::new(&data_dir);
        Ok(Self {
            data_dir,
            source: source.into(),
            store: Mutex::new(store),
            logger,
            read_only: false,
        })
    }

    pub fn open_with_embedder(
        data_dir: impl AsRef<Path>,
        source: impl Into<String>,
        embedder: Box<dyn Embedder>,
    ) -> Result<Self, String> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let store = ContextStore::open_with_embedder(&data_dir, embedder)?;
        let logger = LocalLogger::new(&data_dir);
        Ok(Self {
            data_dir,
            source: source.into(),
            store: Mutex::new(store),
            logger,
            read_only: false,
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn logger(&self) -> &LocalLogger {
        &self.logger
    }

    pub fn audit_report(&self, since_hours: Option<f64>) -> Result<AuditReport, String> {
        let cutoff_ms = since_hours.map(|h| now_epoch_ms() - (h * 3_600_000.0) as i64);
        let access_summaries = {
            let store = self
                .store
                .lock()
                .map_err(|e| format!("Store lock error: {e}"))?;
            store.get_doc_access_summary(cutoff_ms)?
        };
        compute_audit(&self.data_dir, since_hours, &access_summaries)
    }

    pub fn hit_stats(&self, params: &HitsParams) -> Result<Vec<DocHitStats>, String> {
        let store = self
            .store
            .lock()
            .map_err(|e| format!("Store lock error: {e}"))?;
        store.get_hit_stats(&HitStatsQuery {
            category: params.category.clone(),
            domain: params.domain.clone(),
            unused_only: params.unused,
            limit: if params.top == 0 {
                None
            } else {
                Some(params.top)
            },
        })
    }
}

pub fn format_hits_human(items: &[DocHitStats], params: &HitsParams) -> String {
    let mut out = String::new();
    let mode = if params.unused {
        "unused (0 hits, oldest first)"
    } else {
        "top hits"
    };
    let mut filters = Vec::new();
    if let Some(ref cat) = params.category {
        filters.push(format!("category={cat}"));
    }
    if let Some(ref dom) = params.domain {
        filters.push(format!("domain={dom}"));
    }
    let filter_str = if filters.is_empty() {
        String::new()
    } else {
        format!(" [{}]", filters.join(", "))
    };
    out.push_str(&format!(
        "cortex-md hits ({mode}{filter_str}, showing {}):\n",
        items.len()
    ));
    if items.is_empty() {
        out.push_str("  (no matching documents)\n");
        return out;
    }
    out.push_str(&format!(
        "  {:>5}  {:>5}  {:>6}  {:<20}  {:<11}  {:<36}  {}\n",
        "HITS", "READS", "CTR", "LAST_HIT", "CATEGORY", "ID", "TITLE"
    ));
    for item in items {
        let ctr_str = format!("{:.0}%", item.ctr * 100.0);
        let last_ts = item.last_expose_ms.or(item.last_read_ms);
        let last_str = match last_ts {
            Some(ts) => format_iso_utc(ts),
            None => format!("upd:{}", &format_iso_utc(item.updated_at_ms)[..10]),
        };
        out.push_str(&format!(
            "  {:>5}  {:>5}  {:>6}  {:<20}  {:<11}  {:<36}  {}\n",
            item.exposes, item.reads, ctr_str, last_str, item.category, item.id, item.title
        ));
    }
    out
}

fn map_search_hits(hits: Vec<SearchHit>) -> Vec<RankedHit> {
    hits.into_iter()
        .map(|h| RankedHit {
            id: h.id,
            score: h.score,
        })
        .collect()
}

fn map_stored_doc(doc: StoredDoc) -> CandidateDoc {
    let accesses = doc
        .accesses
        .into_iter()
        .map(|a| AccessEvent {
            event_type: match a.event_type {
                AccessKind::Expose => AccessEventType::Expose,
                AccessKind::Read => AccessEventType::Read,
            },
            ts_ms: a.ts_ms,
        })
        .collect();

    CandidateDoc {
        id: doc.id,
        uri: doc.uri,
        task_id: doc.task_id,
        domain: doc.domain,
        category: doc.category,
        title: doc.title,
        l0: doc.l0,
        l1: doc.l1,
        l2: doc.l2,
        tokens: Some(TierTokens {
            uri: doc.tokens.uri,
            l0: doc.tokens.l0,
            l1: doc.tokens.l1,
            l2: doc.tokens.l2,
        }),
        embedding: doc.embedding,
        created_at_ms: doc.created_at_ms,
        updated_at_ms: doc.updated_at_ms,
        accesses,
    }
}

impl ContextBackend for EngineBackend {
    fn init(&self) -> Result<Value, String> {
        let store = self
            .store
            .lock()
            .map_err(|e| format!("Store lock error: {e}"))?;
        if let Err(e) = store.init() {
            self.logger.log_error("init", &e);
            return Err(e);
        }
        Ok(json!({
            "ok": true,
            "data_dir": self.data_dir.display().to_string(),
            "backend": "engine",
            "initialized": true,
            "rss_kb": read_process_rss_kb(),
        }))
    }

    fn sync(&self) -> Result<Value, String> {
        let mut store = self
            .store
            .lock()
            .map_err(|e| format!("Store lock error: {e}"))?;
        match store.sync() {
            Ok(report) => {
                self.logger.log_sync(
                    report.added,
                    report.updated,
                    report.deleted,
                    report.total,
                    report.duration_ms,
                );
                Ok(json!({
                    "ok": true,
                    "data_dir": self.data_dir.display().to_string(),
                    "backend": "engine",
                    "added": report.added,
                    "updated": report.updated,
                    "moved": report.moved,
                    "deleted": report.deleted,
                    "unchanged": report.unchanged,
                    "total": report.total,
                    "duration_ms": report.duration_ms,
                    "rss_kb": read_process_rss_kb(),
                }))
            }
            Err(e) => {
                self.logger.log_error("sync", &e);
                Err(e)
            }
        }
    }

    fn recall(&self, mut params: RecallParams) -> Result<RecallResponse, String> {
        let total_started = Instant::now();
        // Only a dedicated stdio process has a session identity. Never inherit a daemon launcher's task.
        if self.source != "cli" && !self.read_only {
            match self.dispatch() {
                Dispatch::Active { domain, task } => {
                    if params.domain.as_ref().is_some_and(|d| d != &domain) {
                        return Err("Domain conflicts with active dispatch".into());
                    }
                    if params.task_id.as_ref().is_some_and(|id| id != &task) {
                        return Err("task_id conflicts with active dispatch".into());
                    }
                    params.domain = Some(domain);
                    params.task_id = Some(task);
                }
                _ if params.task_id.is_some() => {
                    return Err("Task recall requires a verified per-session dispatch".into())
                }
                Dispatch::Conflict => params.domain = Some("global".into()),
                Dispatch::Unlinked => {}
            }
        }
        let task_id = params.task_id.as_deref();
        if task_id.is_some_and(|id| {
            id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        }) {
            return Err("Invalid task_id".into());
        }
        let candidate_pool = (params.limit.max(8) * 6).clamp(32, 200);
        let recall_cfg = load_recall_config(&self.data_dir);
        let effective_max_tier = resolve_max_tier(params.max_tier.as_deref(), &recall_cfg)?;
        let vector_timeout_ms = resolve_vector_timeout_ms(&recall_cfg);
        let vector_timeout =
            (vector_timeout_ms > 0).then(|| Duration::from_millis(vector_timeout_ms));

        let (
            resolved,
            bm25_hits,
            bm25_ms,
            vector_hits,
            vector_ms,
            vector_degraded,
            vector_fallback_reason,
            docs,
        ) = {
            let store = self
                .store
                .lock()
                .map_err(|e| format!("Store lock error: {e}"))?;

            let aliases_val = store.load_aliases_json();
            let aliases_cfg: AliasesConfig =
                serde_json::from_value(aliases_val).unwrap_or_default();
            let resolved = resolve_domain(
                &DomainContext {
                    domain: params.domain.clone(),
                    repo: params.repo.clone(),
                    bot: params.bot.clone(),
                    group: params.group.clone(),
                    cwd: params.cwd.clone(),
                },
                &aliases_cfg,
            );

            let scope = resolved.domain.as_deref();

            let t_bm25 = Instant::now();
            let bm25_raw =
                match store.search_bm25_for_task(&params.query, candidate_pool, scope, task_id) {
                    Ok(v) => v,
                    Err(e) => {
                        if !self.read_only {
                            self.logger.log_error("recall.bm25", &e);
                        }
                        return Err(e);
                    }
                };
            let bm25_ms = t_bm25.elapsed().as_secs_f64() * 1000.0;

            let t_vec = Instant::now();
            let (vector_raw, vector_degraded, vector_fallback_reason) = match store
                .search_vector_for_task(
                    &params.query,
                    candidate_pool,
                    scope,
                    task_id,
                    vector_timeout,
                ) {
                Ok(v) => (v, false, None),
                Err(reason) => (Vec::new(), true, Some(reason)),
            };
            let vector_ms = t_vec.elapsed().as_secs_f64() * 1000.0;

            let mut seen = HashSet::with_capacity(bm25_raw.len() + vector_raw.len());
            let mut ids = Vec::with_capacity(bm25_raw.len() + vector_raw.len());
            for h in &bm25_raw {
                if seen.insert(h.id.clone()) {
                    ids.push(h.id.clone());
                }
            }
            for h in &vector_raw {
                if seen.insert(h.id.clone()) {
                    ids.push(h.id.clone());
                }
            }

            let docs = match store.get_docs_with_access(&ids) {
                Ok(d) => d,
                Err(e) => {
                    if !self.read_only {
                        self.logger.log_error("recall.fetch", &e);
                    }
                    return Err(e);
                }
            };

            (
                resolved,
                map_search_hits(bm25_raw),
                bm25_ms,
                map_search_hits(vector_raw),
                vector_ms,
                vector_degraded,
                vector_fallback_reason,
                docs,
            )
        };

        let t_algo = Instant::now();
        let mut docs_by_id: HashMap<String, CandidateDoc> = HashMap::with_capacity(docs.len());
        for doc in docs {
            let mapped = map_stored_doc(doc);
            docs_by_id.insert(mapped.id.clone(), mapped);
        }

        let effective_min_score = params
            .min_score
            .or(recall_cfg.min_score)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);

        let assembled = rank_and_assemble(&AssembleRequest {
            bm25_hits: &bm25_hits,
            vector_hits: &vector_hits,
            docs_by_id: &docs_by_id,
            current_domain: resolved.domain.as_deref(),
            task_id,
            related_domains: &resolved.related_domains,
            now_ms: now_epoch_ms(),
            limit: params.limit,
            max_tokens: params.max_tokens,
            lambda: params.lambda,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: HashMap::new(),
            max_tier: Some(effective_max_tier),
            min_score: effective_min_score,
        });
        let algo_ms = t_algo.elapsed().as_secs_f64() * 1000.0;
        let filtered_low_score = assembled.filtered_below_min_score;

        let items: Vec<RecallItem> = assembled
            .items
            .into_iter()
            .map(|item| RecallItem {
                id: item.id,
                uri: item.uri,
                domain: item.domain,
                task_id: item.task_id,
                category: item.category,
                title: item.title,
                tier: item.tier.as_str().to_string(),
                text: item.text,
                tokens: item.tokens,
                utility: item.utility,
                final_score: item.final_score,
                raw_bm25_score: item.raw_bm25_score,
                raw_vector_score: item.raw_vector_score,
            })
            .collect();

        if !self.read_only && params.record_exposure && !items.is_empty() {
            let exposed_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
            if let Ok(mut store) = self.store.lock() {
                if let Err(e) = store.record_exposure(&exposed_ids) {
                    self.logger.log_error("recall.record_exposure", &e);
                }
            }
        }

        let tier_counts: BTreeMap<String, usize> = assembled
            .stats
            .tier_counts
            .into_iter()
            .map(|(tier, count)| (tier.as_str().to_string(), count))
            .collect();

        let total_ms = total_started.elapsed().as_secs_f64() * 1000.0;
        let context_text = format_relevant_context(&items);

        if !self.read_only {
            self.logger.log_recall(&RecallLogEvent {
                source: &self.source,
                domain: resolved.domain.as_deref(),
                query: &params.query,
                bm25_ms,
                vector_ms,
                vector_degraded,
                vector_fallback_reason: vector_fallback_reason.as_deref(),
                algo_ms,
                total_ms,
                hits: items.len(),
                filtered_low_score,
                used_tokens: assembled.stats.used_tokens,
                max_tokens: assembled.stats.max_tokens,
                tier_counts: &tier_counts,
            });
        }
        let store = self.store.lock().map_err(|_| "locked")?;
        if store.denied() != 0 {
            return Err("denied SQL operation".into());
        }
        let candidates = self.read_only.then(|| {
            bm25_hits
                .iter()
                .chain(&vector_hits)
                .enumerate()
                .filter_map(|(i, hit)| {
                    let d = docs_by_id.get(&hit.id)?;
                    Some(json!({
                        "source": if i < bm25_hits.len() { "bm25" } else { "vector" },
                        "id": d.id, "uri": d.uri, "domain": d.domain, "title": d.title,
                        "category": d.category, "l0": d.l0, "l1": d.l1,
                        "score": hit.score, "updated_at_ms": d.updated_at_ms
                    }))
                })
                .collect::<Vec<_>>()
        });
        Ok(RecallResponse {
            context_text,
            items,
            resolved_domain: resolved.domain,
            stats: json!({
                "used_tokens": assembled.stats.used_tokens,
                "max_tokens": assembled.stats.max_tokens,
                "max_tier": effective_max_tier.as_str(),
                "total_utility": assembled.stats.total_utility,
                "tier_counts": tier_counts,
                "skipped_count": assembled.stats.skipped_count,
                "min_score": effective_min_score,
                "filtered_low_score": filtered_low_score,
                "solver": assembled.stats.solver,
                "bm25_ms": bm25_ms,
                "vector_ms": vector_ms,
                "vector_timeout_ms": vector_timeout_ms,
                "vector_degraded": vector_degraded,
                "vector_fallback_reason": vector_fallback_reason,
                "algo_ms": algo_ms,
                "total_ms": total_ms,
                "domain_source": resolved.source,
                "engine_version": env!("CARGO_PKG_VERSION"),
                "embedder_model": store.embedder_name(),
                "embedder_dims": store.embedder_dims(),
                "vector_hits": vector_hits.len(),
                "bm25_hits": bm25_hits.len(),
                "candidates": candidates,
                "read_only": self.read_only,
                "denied_sql": store.denied(),
                "backend": "engine",
            }),
            latency_ms: total_ms,
        })
    }

    fn read(&self, id: &str) -> Result<ReadResponse, String> {
        let mut store = self
            .store
            .lock()
            .map_err(|e| format!("Store lock error: {e}"))?;
        let doc = match store.get_doc(id) {
            Ok(Some(d)) => d,
            Ok(None) => {
                let msg = format!("Context entry not found: {id}");
                self.logger.log_error("read", &msg);
                return Err(msg);
            }
            Err(e) => {
                self.logger.log_error("read", &e);
                return Err(e);
            }
        };

        if self.source != "cli" {
            let allowed = match self.dispatch() {
                Dispatch::Active { domain, task } => {
                    (domain == doc.domain && doc.task_id.as_ref().is_none_or(|id| id == &task))
                        || (doc.domain == "global" && doc.task_id.is_none())
                }
                Dispatch::Conflict => doc.domain == "global" && doc.task_id.is_none(),
                Dispatch::Unlinked => doc.task_id.is_none(),
            };
            if !allowed {
                return Err("Task entry is outside the active dispatch".into());
            }
        }
        if let Err(e) = store.record_read(&doc.id) {
            self.logger.log_error("read.record_read", &e);
        }
        self.logger.log_read(&doc.id);

        Ok(ReadResponse {
            id: doc.id,
            uri: doc.uri,
            title: doc.title,
            domain: doc.domain,
            category: doc.category,
            l2_text: doc.l2,
        })
    }

    fn index(&self, domain: Option<&str>) -> Result<String, String> {
        let store = self
            .store
            .lock()
            .map_err(|e| format!("Store lock error: {e}"))?;
        let target = domain.unwrap_or("global");
        let target = target.trim().trim_matches('/');
        let project = target
            .strip_prefix("domains/")
            .unwrap_or(target)
            .split('/')
            .next()
            .unwrap_or_default();
        match self.dispatch() {
            Dispatch::Active { domain, .. } if project != domain && project != "global" => {
                return Err("Domain conflicts with active dispatch".into())
            }
            Dispatch::Conflict if project != "global" => return Err("Invalid dispatch".into()),
            _ => {}
        }
        match store.get_domain_index(target) {
            Ok(text) => Ok(text),
            Err(e) => {
                self.logger.log_error("index", &e);
                Err(e)
            }
        }
    }

    fn write(&self, params: WriteParams) -> Result<WriteResponse, String> {
        let mut store = self
            .store
            .lock()
            .map_err(|e| format!("Store lock error: {e}"))?;
        let note = NoteInput {
            domain: params.domain.clone(),
            category: params.category.clone(),
            title: params.title,
            l0: params.l0,
            overview: params.overview,
            details: params.details,
            tags: params.tags,
            author: params.author,
        };
        let task = match params.scope.as_deref() {
            None => params.task_id.is_some(),
            Some("task") => true,
            Some("project")
                if params.task_id.is_none()
                    && !note.domain.trim().is_empty()
                    && note.domain.trim() != "global" =>
            {
                false
            }
            Some("global") if params.task_id.is_none() && note.domain == "global" => false,
            _ => return Err("Invalid or inconsistent write scope, domain or task_id".into()),
        };
        let result = if task {
            // A shared daemon inherits its launcher's environment, never the current caller's.
            if self.source != "mcp" {
                return Err("Task writes require per-session MCP stdio".into());
            }
            store.write_task_note(&note, params.direct, params.task_id.as_deref())
        } else {
            store.write_note(&note, params.direct)
        };
        let receipt = match result {
            Ok(r) => r,
            Err(e) => {
                self.logger.log_error("write", &e);
                return Err(e);
            }
        };
        let synced = if params.direct {
            match store.sync() {
                Ok(_) => true,
                Err(e) => {
                    self.logger.log_error("write.sync", &e);
                    return Err(e);
                }
            }
        } else {
            false
        };

        self.logger
            .log_write(&receipt.id, &params.domain, &params.category, params.direct);

        Ok(WriteResponse {
            id: receipt.id,
            path: receipt.path.display().to_string(),
            filename: receipt.filename,
            synced,
        })
    }

    fn stats(&self) -> Result<Value, String> {
        let (store_stats, access_summaries) = {
            let store = self
                .store
                .lock()
                .map_err(|e| format!("Store lock error: {e}"))?;
            let stats = match store.get_stats() {
                Ok(s) => s,
                Err(e) => {
                    self.logger.log_error("stats", &e);
                    return Err(e);
                }
            };
            let access = store.get_doc_access_summary(None).unwrap_or_default();
            (stats, access)
        };

        let audit = compute_audit(&self.data_dir, None, &access_summaries).ok();

        Ok(json!({
            "backend": "engine",
            "data_dir": self.data_dir.display().to_string(),
            "total_docs": store_stats.total_docs,
            "by_domain": store_stats.by_domain,
            "by_category": store_stats.by_category,
            "expose_events": store_stats.expose_events,
            "read_events": store_stats.read_events,
            "inbox_count": store_stats.inbox_count,
            "db_bytes": store_stats.db_bytes,
            "rss_kb": read_process_rss_kb(),
            "vm_hwm_kb": read_process_vm_hwm_kb(),
            "audit_summary": audit.map(|a| json!({
                "total_events": a.total_events,
                "recall_p50_ms": a.recall_latency.p50_ms,
                "recall_p95_ms": a.recall_latency.p95_ms,
                "vector_degraded_count": a.vector_degraded_count,
                "vector_degraded_rate": a.vector_degraded_rate,
                "overall_ctr": a.memory_snr.overall_ctr,
                "noisy_memories_count": a.memory_snr.noisy_memories.len(),
            })),
        }))
    }

    fn audit(&self, since_hours: Option<f64>) -> Result<Value, String> {
        let report = self.audit_report(since_hours)?;
        serde_json::to_value(&report).map_err(|e| format!("Failed to serialize audit report: {e}"))
    }

    fn hits(&self, mut params: HitsParams) -> Result<Value, String> {
        let scope = match self.dispatch() {
            Dispatch::Active { domain, .. } => Some(domain),
            Dispatch::Conflict => Some("global".into()),
            Dispatch::Unlinked => None,
        };
        if let Some(domain) = scope {
            if params
                .domain
                .as_ref()
                .is_some_and(|d| d != &domain && d != "global")
            {
                return Err("Domain conflicts with active dispatch".into());
            }
            params.domain.get_or_insert(domain);
        }
        let items = self.hit_stats(&params)?;
        Ok(json!({
            "items": items,
            "count": items.len(),
            "unused_only": params.unused,
            "category": params.category,
            "domain": params.domain,
            "top": params.top,
        }))
    }
}
