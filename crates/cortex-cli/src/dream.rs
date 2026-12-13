use std::collections::hash_map::DefaultHasher;
use std::collections::BTreeMap;
use std::collections::HashSet;
use std::env;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Command as ProcessCommand;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cortex_store::markdown::{format_iso_utc, render_memory_markdown, NoteInput};
use cortex_store::{ContextStore, DocAccessSummary, HitStatsQuery, StoredDoc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::observability::{now_epoch_ms, LocalLogger};
use crate::transcripts::{
    commit_scanned_cursors, init_cursors_for_sources, redact_secrets, scan_transcript_sources,
    TranscriptDigest, TranscriptSourceConfig, DEFAULT_LOOKBACK_HOURS,
    DEFAULT_MAX_CHARS_PER_SESSION, DEFAULT_MAX_SESSIONS_PER_RUN,
};

pub const DEFAULT_DREAM_PROVIDER: &str = "openrouter";
pub const DEFAULT_OPENROUTER_CHAT_URL: &str = "https://openrouter.ai/api/v1/chat/completions";
pub const DEFAULT_DREAM_MODEL: &str = "deepseek/deepseek-v4-flash";
pub const DEFAULT_MAX_INBOX: usize = 50;
pub const DEFAULT_MIN_NOISE_EXPOSES: usize = 10;
pub const DEFAULT_UNUSED_EXPERIENCE_DAYS: u64 = 60;
const OPENROUTER_REFERER: &str = "https://github.com/jingyi-zhao-01/cortex-md";
const OPENROUTER_TITLE: &str = "cortex-md";
const MAX_INDEX_SUMMARY_CHARS: usize = 12_000;

static ATOMIC_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamFileConfig {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub lookback_hours: Option<u64>,
    #[serde(default)]
    pub max_sessions_per_run: Option<usize>,
    #[serde(default)]
    pub max_chars_per_session: Option<usize>,
    #[serde(default)]
    pub sources: Vec<TranscriptSourceConfig>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct PartialConfigFile {
    #[serde(default)]
    dream: Option<DreamFileConfig>,
}

#[derive(Debug, Clone)]
pub struct ResolvedLlmConfig {
    pub provider: String,
    pub url: String,
    pub model: String,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DreamOptions {
    pub dry_run: bool,
    pub model: Option<String>,
    pub max_inbox: usize,
    pub min_noise_exposes: usize,
    pub unused_experience_days: Option<u64>,
    pub skip_transcripts: bool,
    pub init_cursors: bool,
}

impl Default for DreamOptions {
    fn default() -> Self {
        Self {
            dry_run: false,
            model: None,
            max_inbox: DEFAULT_MAX_INBOX,
            min_noise_exposes: DEFAULT_MIN_NOISE_EXPOSES,
            unused_experience_days: None,
            skip_transcripts: false,
            init_cursors: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromoteAction {
    #[serde(default)]
    pub inbox_filename: String,
    #[serde(default)]
    pub source_session: Option<String>,
    #[serde(default = "default_global_domain")]
    pub domain: String,
    #[serde(default = "default_note_category")]
    pub category: String,
    pub title: String,
    pub l0: String,
    #[serde(default)]
    pub overview: String,
    #[serde(default)]
    pub details: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MergeAction {
    #[serde(default)]
    pub inbox_filename: String,
    #[serde(default)]
    pub source_session: Option<String>,
    pub target_id: String,
    #[serde(default)]
    pub updated_l0: Option<String>,
    #[serde(default)]
    pub updated_overview: Option<String>,
    #[serde(default)]
    pub append_details: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefineAction {
    #[serde(default)]
    pub inbox_filename: String,
    #[serde(default)]
    pub source_session: Option<String>,
    pub target_id: String,
    #[serde(default)]
    pub updated_l0: Option<String>,
    #[serde(default)]
    pub updated_overview: Option<String>,
    #[serde(default)]
    pub updated_details: Option<String>,
    #[serde(default)]
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DropAction {
    #[serde(default)]
    pub inbox_filename: String,
    #[serde(default)]
    pub source_session: Option<String>,
    #[serde(default)]
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum DreamAction {
    Promote(PromoteAction),
    Merge(MergeAction),
    Refine(RefineAction),
    Drop(DropAction),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoisyCandidate {
    pub id: String,
    pub uri: String,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub exposes: usize,
    pub reads: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DreamReport {
    pub ok: bool,
    pub action: String,
    pub dry_run: bool,
    pub data_dir: String,
    pub model: String,
    pub inbox_scanned: usize,
    pub skipped_task_inbox: usize,
    #[serde(default)]
    pub transcripts_scanned: usize,
    #[serde(default)]
    pub redacted_secrets: usize,
    pub noisy_candidates: Vec<NoisyCandidate>,
    pub planned_actions: Vec<DreamAction>,
    pub promoted: usize,
    pub merged: usize,
    #[serde(default)]
    pub refined: usize,
    pub dropped: usize,
    pub archived_noisy: usize,
    pub synced: bool,
    pub git_committed: bool,
    pub warnings: Vec<String>,
    pub duration_ms: f64,
}

fn default_global_domain() -> String {
    "global".to_string()
}

fn default_note_category() -> String {
    "note".to_string()
}

pub trait DreamLlmClient {
    fn complete_json(&self, system_prompt: &str, user_prompt: &str) -> Result<String, String>;
}

pub struct UreqLlmClient {
    config: ResolvedLlmConfig,
}

impl UreqLlmClient {
    pub fn new(config: ResolvedLlmConfig) -> Self {
        Self { config }
    }
}

impl DreamLlmClient for UreqLlmClient {
    fn complete_json(&self, system_prompt: &str, user_prompt: &str) -> Result<String, String> {
        let api_key = self
            .config
            .api_key
            .as_deref()
            .filter(|k| !k.trim().is_empty());
        if self.config.provider.eq_ignore_ascii_case("openrouter") && api_key.is_none() {
            return Err(
                "Missing LLM API key: set CORTEX_MD_LLM_KEY or OPENROUTER_API_KEY".to_string(),
            );
        }

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(15))
            .timeout_read(Duration::from_secs(90))
            .timeout_write(Duration::from_secs(30))
            .build();

        let mut req = agent
            .post(&self.config.url)
            .set("Content-Type", "application/json");
        if let Some(key) = api_key {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        if self.config.provider.eq_ignore_ascii_case("openrouter") {
            req = req
                .set("HTTP-Referer", OPENROUTER_REFERER)
                .set("X-Title", OPENROUTER_TITLE);
        }

        let mut body = json!({
            "model": self.config.model,
            "temperature": 0.1,
            "max_tokens": 8192,
            "response_format": { "type": "json_object" },
            "messages": [
                { "role": "system", "content": system_prompt },
                { "role": "user", "content": user_prompt }
            ]
        });
        if self.config.provider.eq_ignore_ascii_case("openrouter") {
            body["reasoning"] = json!({ "enabled": false });
        }

        let resp = req.send_json(body).map_err(|e| match e {
            ureq::Error::Status(code, r) => {
                let text = r.into_string().unwrap_or_default();
                let preview: String = text.chars().take(240).collect();
                format!("LLM HTTP {code} error: {preview}")
            }
            ureq::Error::Transport(t) => format!("LLM transport error: {t}"),
        })?;

        let parsed: Value = resp
            .into_json()
            .map_err(|e| format!("Failed to decode LLM JSON response: {e}"))?;

        if let Some(err_obj) = parsed.get("error") {
            let msg = err_obj
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("unknown provider error");
            return Err(format!("LLM provider error: {msg}"));
        }

        parsed
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .and_then(|choice| choice.get("message"))
            .and_then(|msg| msg.get("content"))
            .and_then(|content| content.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .ok_or_else(|| "LLM response missing non-empty choices[0].message.content".to_string())
    }
}

pub fn load_dream_config(data_dir: &Path) -> DreamFileConfig {
    let path = data_dir.join("config.json");
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return DreamFileConfig::default(),
    };
    serde_json::from_str::<PartialConfigFile>(&raw)
        .ok()
        .and_then(|c| c.dream)
        .unwrap_or_default()
}

pub fn resolve_llm_config(data_dir: &Path, cli_model: Option<&str>) -> ResolvedLlmConfig {
    let file_cfg = load_dream_config(data_dir);
    let provider = file_cfg
        .provider
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_DREAM_PROVIDER.to_string());

    let env_url = env::var("CORTEX_MD_LLM_URL")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let env_model = env::var("CORTEX_MD_LLM_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let api_key = env::var("CORTEX_MD_LLM_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            env::var("OPENROUTER_API_KEY")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });

    let url = env_url
        .or_else(|| file_cfg.url.filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| DEFAULT_OPENROUTER_CHAT_URL.to_string());

    let model = cli_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(env_model)
        .or_else(|| file_cfg.model.filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| DEFAULT_DREAM_MODEL.to_string());

    ResolvedLlmConfig {
        provider,
        url,
        model,
        api_key,
    }
}

fn is_protected_category(category: &str) -> bool {
    matches!(
        category.trim().to_ascii_lowercase().as_str(),
        "entity" | "preference" | "architecture"
    )
}

fn is_auto_archivable_noisy_category(category: &str) -> bool {
    matches!(
        category.trim().to_ascii_lowercase().as_str(),
        "case" | "event"
    )
}

fn is_safe_relative_path(rel: &str) -> bool {
    let p = Path::new(rel);
    if p.is_absolute() {
        return false;
    }
    let mut has_normal = false;
    for comp in p.components() {
        match comp {
            Component::Normal(_) => has_normal = true,
            Component::CurDir => {}
            _ => return false,
        }
    }
    has_normal
}

fn is_safe_filename(name: &str) -> bool {
    !name.is_empty() && !name.contains('/') && !name.contains('\\') && name != "." && name != ".."
}

fn find_noisy_candidates(
    data_dir: &Path,
    summaries: &[DocAccessSummary],
    min_noise_exposes: usize,
) -> Vec<NoisyCandidate> {
    let mut out: Vec<NoisyCandidate> = summaries
        .iter()
        .filter(|doc| {
            doc.exposes >= min_noise_exposes
                && doc.reads == 0
                && is_auto_archivable_noisy_category(&doc.category)
                && !is_protected_category(&doc.category)
                && is_safe_relative_path(&doc.uri)
                && data_dir.join(&doc.uri).is_file()
        })
        .map(|doc| NoisyCandidate {
            id: doc.id.clone(),
            uri: doc.uri.clone(),
            domain: doc.domain.clone(),
            category: doc.category.clone(),
            title: doc.title.clone(),
            exposes: doc.exposes,
            reads: doc.reads,
        })
        .collect();
    out.sort_by(|a, b| b.exposes.cmp(&a.exposes).then_with(|| a.id.cmp(&b.id)));
    out
}

fn find_stale_unused_experiences(
    store: &ContextStore,
    data_dir: &Path,
    unused_experience_days: Option<u64>,
    now_ms: i64,
) -> Result<Vec<NoisyCandidate>, String> {
    let Some(days) = unused_experience_days.filter(|&d| d > 0) else {
        return Ok(Vec::new());
    };
    let cutoff_ms = now_ms - (days as i64).saturating_mul(86_400_000);
    let unused = store.get_hit_stats(&HitStatsQuery {
        category: Some("experience".to_string()),
        domain: None,
        unused_only: true,
        limit: None,
    })?;
    Ok(unused
        .into_iter()
        .filter(|doc| {
            doc.exposes == 0
                && doc.reads == 0
                && doc.updated_at_ms <= cutoff_ms
                && is_safe_relative_path(&doc.uri)
                && data_dir.join(&doc.uri).is_file()
        })
        .map(|doc| NoisyCandidate {
            id: doc.id,
            uri: doc.uri,
            domain: doc.domain,
            category: doc.category,
            title: doc.title,
            exposes: doc.exposes,
            reads: doc.reads,
        })
        .collect())
}

fn collect_top_experiences_for_inbox(
    store: &ContextStore,
    inbox: &[(String, StoredDoc)],
) -> BTreeMap<String, Vec<Value>> {
    let mut domains: HashSet<String> = inbox.iter().map(|(_, d)| d.domain.clone()).collect();
    domains.insert("global".to_string());
    let mut sorted_domains: Vec<String> = domains.into_iter().collect();
    sorted_domains.sort();

    let mut out = BTreeMap::new();
    for dom in sorted_domains {
        let Ok(stats) = store.get_hit_stats(&HitStatsQuery {
            category: Some("experience".to_string()),
            domain: Some(dom.clone()),
            unused_only: false,
            limit: Some(15),
        }) else {
            continue;
        };
        if stats.is_empty() {
            continue;
        }
        let mut entries = Vec::with_capacity(stats.len());
        for s in stats {
            let (l0, overview) = store
                .get_doc(&s.id)
                .ok()
                .flatten()
                .map(|d| (d.l0, d.l1))
                .unwrap_or_default();
            entries.push(json!({
                "id": s.id,
                "title": s.title,
                "hits": s.exposes,
                "reads": s.reads,
                "l0": l0,
                "overview": overview,
            }));
        }
        out.insert(dom, entries);
    }
    out
}

fn collect_domain_indices(store: &ContextStore) -> Result<Vec<(String, String)>, String> {
    // Materialized indexes from older versions can still contain task titles.
    let domains = store
        .get_hit_stats(&HitStatsQuery::default())?
        .into_iter()
        .map(|row| row.domain)
        .collect::<std::collections::BTreeSet<_>>();
    domains
        .into_iter()
        .map(|d| store.get_domain_index(&d).map(|index| (d, index)))
        .collect()
}

fn category_subdir(category: &str) -> &'static str {
    match category.trim().to_ascii_lowercase().as_str() {
        "preference" | "preferences" => "preferences",
        "entity" | "entities" | "architecture" => "entities",
        "case" | "cases" | "event" => "cases",
        _ => "experiences",
    }
}

fn canonical_category(category: &str) -> String {
    match category.trim().to_ascii_lowercase().as_str() {
        "preference" | "preferences" => "preference".to_string(),
        "entity" | "entities" => "entity".to_string(),
        "architecture" => "architecture".to_string(),
        "case" | "cases" => "case".to_string(),
        "event" => "event".to_string(),
        "decision" => "decision".to_string(),
        _ => "experience".to_string(),
    }
}

fn slugify_title(s: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "memory".to_string()
    } else {
        trimmed
    }
}

fn sanitize_domain(domain: &str) -> String {
    let d = domain.trim();
    if d.is_empty()
        || d.eq_ignore_ascii_case("global")
        || d.contains('/')
        || d.contains('\\')
        || d.contains("..")
    {
        "global".to_string()
    } else {
        d.to_string()
    }
}

fn write_promoted_note(
    data_dir: &Path,
    note: &NoteInput,
    now_ms: i64,
    now_iso: &str,
) -> Result<(PathBuf, usize), String> {
    let domain = sanitize_domain(&note.domain);
    let cat_dir = category_subdir(&note.category);
    let target_dir = if domain == "global" {
        data_dir.join("global").join(cat_dir)
    } else {
        data_dir.join("domains").join(&domain).join(cat_dir)
    };

    let (title, c1) = redact_secrets(&note.title);
    let (l0, c2) = redact_secrets(&note.l0);
    let (overview, c3) = redact_secrets(&note.overview);
    let (details, c4) = redact_secrets(&note.details);
    let mut extra_redacted = c1 + c2 + c3 + c4;
    let mut clean_tags = Vec::with_capacity(note.tags.len());
    for t in &note.tags {
        let (rt, ct) = redact_secrets(t);
        extra_redacted += ct;
        clean_tags.push(rt);
    }

    let clean_note = NoteInput {
        domain: domain.clone(),
        category: canonical_category(&note.category),
        title,
        l0,
        overview,
        details,
        tags: clean_tags,
        author: note.author.clone(),
    };

    let pid = std::process::id();
    let seq = ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
    let slug = slugify_title(&clean_note.title);
    let id = format!("{now_ms}-{pid}-{seq}-{slug}");
    let filename = format!("{id}.md");
    let rendered = render_memory_markdown(&id, &clean_note, now_iso);
    let (final_md, c5) = redact_secrets(&rendered);
    extra_redacted += c5;
    let path = atomic_write_file(&target_dir, &filename, &final_md)?;
    Ok((path, extra_redacted))
}

fn collect_existing_memories_summary(store: &ContextStore) -> Vec<Value> {
    let Ok(stats) = store.get_hit_stats(&HitStatsQuery {
        category: None,
        domain: None,
        unused_only: false,
        limit: Some(80),
    }) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(stats.len());
    for s in stats {
        let l0 = store
            .get_doc(&s.id)
            .ok()
            .flatten()
            .map(|d| d.l0)
            .unwrap_or_default();
        out.push(json!({
            "id": s.id,
            "domain": s.domain,
            "category": s.category,
            "title": s.title,
            "l0": l0,
        }));
    }
    out
}

fn build_dream_prompts(
    inbox: &[(String, StoredDoc)],
    transcripts: &[TranscriptDigest],
    indices: &[(String, String)],
    existing_memories: &[Value],
    top_experiences: &BTreeMap<String, Vec<Value>>,
) -> (String, String, usize) {
    let system_prompt = "\
You are the offline memory consolidation engine for cortex-md.\n\
Review staged inbox_notes and recent transcript_digests against existing_memories, existing_domain_indices, and top_experiences_by_domain, and return ONLY valid JSON.\n\
Output schema:\n\
{\n\
  \"actions\": [\n\
    {\n\
      \"action\": \"promote\",\n\
      \"inbox_filename\": \"<exact inbox filename, or empty string if from transcript_digests>\",\n\
      \"source_session\": \"<optional session_id when from transcript_digests>\",\n\
      \"domain\": \"global|<domain>\",\n\
      \"category\": \"preference|entity|experience|case\",\n\
      \"title\": \"<concise title>\",\n\
      \"l0\": \"<single high-signal sentence under 25 words>\",\n\
      \"overview\": \"<2-4 sentence summary of when and why this applies>\",\n\
      \"details\": \"<full actionable markdown details>\",\n\
      \"tags\": [\"tag1\", \"tag2\"]\n\
    },\n\
    {\n\
      \"action\": \"merge\",\n\
      \"inbox_filename\": \"<exact inbox filename, or empty string if from transcript_digests>\",\n\
      \"source_session\": \"<optional session_id>\",\n\
      \"target_id\": \"<exact existing doc id from existing_memories or INDEX.md>\",\n\
      \"updated_l0\": \"<optional improved L0>\",\n\
      \"updated_overview\": \"<optional improved L1 overview>\",\n\
      \"append_details\": \"<new facts to append to Details>\"\n\
    },\n\
    {\n\
      \"action\": \"refine\",\n\
      \"inbox_filename\": \"<exact inbox filename, or empty string if from transcript_digests>\",\n\
      \"source_session\": \"<optional session_id>\",\n\
      \"target_id\": \"<exact existing doc id from existing_memories or INDEX.md>\",\n\
      \"updated_l0\": \"<refined single-sentence L0 reflecting the latest truth>\",\n\
      \"updated_overview\": \"<refined L1 overview replacing outdated facts>\",\n\
      \"updated_details\": \"<refined full L2 details replacing outdated facts cleanly>\",\n\
      \"reason\": \"<brief reason for refining in place>\"\n\
    },\n\
    {\n\
      \"action\": \"drop\",\n\
      \"inbox_filename\": \"<exact inbox filename>\",\n\
      \"reason\": \"<brief reason>\"\n\
    }\n\
  ]\n\
}\n\
CRITICAL RULES:\n\
1. ANTI-NOISE: Ignore chitchat, greetings, short acks, Orca boilerplate, ephemeral status checks, and failed/dead-end intermediate debugging attempts. If a transcript_digest contains only noise or ephemeral chatter, emit NO action for it (return {\"actions\": []} if nothing is durable).\n\
2. CONFLICT RESOLUTION / UPDATE: Whenever a new fact in inbox_notes or transcript_digests contradicts, supersedes, or updates an existing memory in existing_memories or existing_domain_indices (e.g. switched stack/tool, changed port/config, updated policy), you MUST emit \"refine\" targeting that EXACT existing \"target_id\" and rewrite updated_l0, updated_overview, and updated_details so the stale/old value is completely replaced. NEVER create a duplicate \"promote\" for an already-tracked topic!\n\
3. DEDUPLICATION: If multiple transcript_digests or inbox_notes restate the same preference, fact, or architecture decision, consolidate them into ONE single \"promote\" (or ONE \"refine\"/\"merge\" if an existing doc already covers it).\n\
4. INBOX COVERAGE: Emit exactly one action per inbox_filename in inbox_notes (promote, merge, refine, or drop).\n\
5. HIERARCHICAL CATEGORIES: Always choose one of: \"preference\", \"entity\", \"experience\", \"case\". Use \"global\" for cross-project user preferences/general rules, or a specific project domain name when project-scoped.\n\
6. ZERO SECRETS: Never output API keys, tokens, passwords, Bearer credentials, or private keys. If a transcript contains [REDACTED_SECRET] alongside a durable engineering decision or configuration, STILL promote the durable decision while omitting all secrets and placeholders.\n\
7. Respond with strict JSON only.";

    let mut redacted_count = 0usize;
    let inbox_json: Vec<Value> = inbox
        .iter()
        .map(|(filename, doc)| {
            let (title, c1) = redact_secrets(&doc.title);
            let (l0, c2) = redact_secrets(&doc.l0);
            let (l1, c3) = redact_secrets(&doc.l1);
            let (l2, c4) = redact_secrets(&doc.l2);
            redacted_count += c1 + c2 + c3 + c4;
            json!({
                "inbox_filename": filename,
                "domain": doc.domain,
                "category": doc.category,
                "title": title,
                "l0": l0,
                "overview": l1,
                "details": l2,
                "tags": doc.tags,
            })
        })
        .collect();

    let transcripts_json: Vec<Value> = transcripts
        .iter()
        .map(|t| {
            json!({
                "session_id": t.session_id,
                "source_kind": t.source_kind,
                "user_turns": t.user_turns,
                "digest": t.digest_text,
            })
        })
        .collect();

    let mut index_summary = String::new();
    for (domain, content) in indices {
        if index_summary.len() >= MAX_INDEX_SUMMARY_CHARS {
            break;
        }
        let header = format!("### Domain: {domain}\n");
        index_summary.push_str(&header);
        let remaining = MAX_INDEX_SUMMARY_CHARS.saturating_sub(index_summary.len());
        let snippet: String = content.chars().take(remaining).collect();
        index_summary.push_str(&snippet);
        index_summary.push_str("\n\n");
    }

    let user_prompt = json!({
        "inbox_notes": inbox_json,
        "transcript_digests": transcripts_json,
        "existing_memories": existing_memories,
        "top_experiences_by_domain": top_experiences,
        "existing_domain_indices": index_summary,
    })
    .to_string();

    (system_prompt.to_string(), user_prompt, redacted_count)
}

/// Extracts a JSON payload from an LLM response, stripping optional Markdown code fences
/// (such as ```` ```json ... ``` ````) and surrounding prose if present.
pub fn extract_json_payload(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(fence_start) = trimmed.find("```") {
        let after_fence = &trimmed[fence_start + 3..];
        let body_start = after_fence.find('\n').map(|i| i + 1).unwrap_or(0);
        let after_header = &after_fence[body_start..];
        if let Some(fence_end) = after_header.find("```") {
            return after_header[..fence_end].trim();
        }
    }
    if let (Some(obj_start), Some(obj_end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if obj_end >= obj_start {
            return trimmed[obj_start..=obj_end].trim();
        }
    }
    if let (Some(arr_start), Some(arr_end)) = (trimmed.find('['), trimmed.rfind(']')) {
        if arr_end >= arr_start {
            return trimmed[arr_start..=arr_end].trim();
        }
    }
    trimmed
}

/// Parses LLM consolidation actions from JSON (supporting `{"actions": [...]}`,
/// `{"promote": [...], "merge": [...], "drop": [...]}`, or a bare `[...]` array,
/// optionally wrapped in Markdown ```` ```json ```` fences).
pub fn parse_dream_actions(raw: &str) -> Result<Vec<DreamAction>, String> {
    let payload = extract_json_payload(raw);
    let value: Value = serde_json::from_str(payload)
        .map_err(|e| format!("Failed to parse dream LLM JSON output: {e}"))?;

    if let Some(arr) = value.as_array() {
        return parse_action_array(arr);
    }

    let obj = value
        .as_object()
        .ok_or_else(|| "Dream LLM output must be a JSON object or array".to_string())?;

    if let Some(arr) = obj.get("actions").and_then(|v| v.as_array()) {
        return parse_action_array(arr);
    }

    let mut actions = Vec::new();
    let mut found_bucket = false;

    if let Some(promotes) = obj.get("promote").and_then(|v| v.as_array()) {
        found_bucket = true;
        for item in promotes {
            if item.get("target_id").is_some() {
                continue;
            }
            let p: PromoteAction = serde_json::from_value(item.clone())
                .map_err(|e| format!("Invalid promote action: {e}"))?;
            actions.push(DreamAction::Promote(p));
        }
    }
    if let Some(merges) = obj.get("merge").and_then(|v| v.as_array()) {
        found_bucket = true;
        for item in merges {
            let m: MergeAction = serde_json::from_value(item.clone())
                .map_err(|e| format!("Invalid merge action: {e}"))?;
            actions.push(DreamAction::Merge(m));
        }
    }
    if let Some(refines) = obj.get("refine").and_then(|v| v.as_array()) {
        found_bucket = true;
        for item in refines {
            let r: RefineAction = serde_json::from_value(item.clone())
                .map_err(|e| format!("Invalid refine action: {e}"))?;
            actions.push(DreamAction::Refine(r));
        }
    }
    if let Some(drops) = obj.get("drop").and_then(|v| v.as_array()) {
        found_bucket = true;
        for item in drops {
            if item.get("target_id").is_some() {
                continue;
            }
            let d: DropAction = serde_json::from_value(item.clone())
                .map_err(|e| format!("Invalid drop action: {e}"))?;
            actions.push(DreamAction::Drop(d));
        }
    }

    if found_bucket {
        Ok(actions)
    } else {
        Err(
            "Dream LLM JSON missing 'actions' array or promote/merge/refine/drop buckets"
                .to_string(),
        )
    }
}

fn parse_action_array(arr: &[Value]) -> Result<Vec<DreamAction>, String> {
    let mut actions = Vec::with_capacity(arr.len());
    for item in arr {
        // Unsupported destructive verbs must never execute or suppress valid siblings.
        if matches!(
            item["action"].as_str(),
            Some("update" | "archive" | "delete")
        ) {
            continue;
        }
        if matches!(item["action"].as_str(), Some("promote" | "drop"))
            && item.get("target_id").is_some()
        {
            continue;
        }
        let act: DreamAction = serde_json::from_value(item.clone())
            .map_err(|e| format!("Invalid dream action entry: {e}"))?;
        actions.push(act);
    }
    Ok(actions)
}

fn thread_id_hash() -> u64 {
    let mut hasher = DefaultHasher::new();
    std::thread::current().id().hash(&mut hasher);
    hasher.finish()
}

fn now_epoch_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn atomic_write_file(dir: &Path, filename: &str, content: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create directory {}: {e}", dir.display()))?;

    let pid = std::process::id();
    let tid = thread_id_hash();
    let nanos = now_epoch_nanos();
    let seq = ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".tmp-{pid}-{tid:x}-{nanos}-{seq}");
    let tmp_path = dir.join(&tmp_name);
    let final_path = dir.join(filename);

    let write_res = (|| -> Result<(), String> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {e}", tmp_path.display()))?;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("Failed to write temp file {}: {e}", tmp_path.display()))?;
        f.flush()
            .map_err(|e| format!("Failed to flush temp file {}: {e}", tmp_path.display()))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(e) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to atomically rename {} -> {}: {e}",
            tmp_path.display(),
            final_path.display()
        ));
    }

    Ok(final_path)
}

fn archive_file_preserving_rel(data_dir: &Path, rel_path: &str) -> Result<PathBuf, String> {
    if !is_safe_relative_path(rel_path) {
        return Err(format!("Unsafe relative path for archiving: {rel_path}"));
    }
    let src = data_dir.join(rel_path);
    if !src.is_file() {
        return Err(format!(
            "Source file not found for archiving: {}",
            src.display()
        ));
    }
    let dst = data_dir.join(".archive").join(rel_path);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create archive dir {}: {e}", parent.display()))?;
    }
    if fs::rename(&src, &dst).is_err() {
        let content = fs::read(&src)
            .map_err(|e| format!("Failed to read {} for archiving: {e}", src.display()))?;
        fs::write(&dst, content)
            .map_err(|e| format!("Failed to write archive {}: {e}", dst.display()))?;
        fs::remove_file(&src)
            .map_err(|e| format!("Failed to remove archived source {}: {e}", src.display()))?;
    }
    Ok(dst)
}

fn archive_inbox_file(data_dir: &Path, inbox_filename: &str) -> Result<PathBuf, String> {
    if !is_safe_filename(inbox_filename) {
        return Err(format!("Invalid inbox filename: {inbox_filename}"));
    }
    let rel = format!("inbox/{inbox_filename}");
    archive_file_preserving_rel(data_dir, &rel)
}

fn apply_merge_to_doc(
    target_doc: &StoredDoc,
    merge: &MergeAction,
    now_iso: &str,
) -> (String, usize) {
    let l0 = merge
        .updated_l0
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&target_doc.l0)
        .to_string();
    let overview = merge
        .updated_overview
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&target_doc.l1)
        .to_string();

    let append = merge.append_details.trim();
    let details = if append.is_empty() {
        target_doc.l2.clone()
    } else if target_doc.l2.trim().is_empty() {
        append.to_string()
    } else {
        format!("{}\n\n{}", target_doc.l2.trim_end(), append)
    };

    let (l0, c1) = redact_secrets(&l0);
    let (overview, c2) = redact_secrets(&overview);
    let (details, c3) = redact_secrets(&details);

    let note = NoteInput {
        domain: target_doc.domain.clone(),
        category: target_doc.category.clone(),
        title: target_doc.title.clone(),
        l0,
        overview,
        details,
        tags: target_doc.tags.clone(),
        author: "dream".to_string(),
    };

    let rendered = render_memory_markdown(&target_doc.id, &note, now_iso);
    let created_iso = format_iso_utc(target_doc.created_at_ms);
    let replaced = rendered.replacen(
        &format!("created_at: {now_iso}"),
        &format!("created_at: {created_iso}"),
        1,
    );
    let (final_md, c4) = redact_secrets(&replaced);
    (final_md, c1 + c2 + c3 + c4)
}

fn apply_refine_to_doc(
    target_doc: &StoredDoc,
    refine: &RefineAction,
    now_iso: &str,
) -> (String, usize) {
    let l0 = refine
        .updated_l0
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&target_doc.l0)
        .to_string();
    let overview = refine
        .updated_overview
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&target_doc.l1)
        .to_string();
    let details = refine
        .updated_details
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&target_doc.l2)
        .to_string();

    let (l0, c1) = redact_secrets(&l0);
    let (overview, c2) = redact_secrets(&overview);
    let (details, c3) = redact_secrets(&details);

    let note = NoteInput {
        domain: target_doc.domain.clone(),
        category: target_doc.category.clone(),
        title: target_doc.title.clone(),
        l0,
        overview,
        details,
        tags: target_doc.tags.clone(),
        author: "dream".to_string(),
    };

    let rendered = render_memory_markdown(&target_doc.id, &note, now_iso);
    let created_iso = format_iso_utc(target_doc.created_at_ms);
    let replaced = rendered.replacen(
        &format!("created_at: {now_iso}"),
        &format!("created_at: {created_iso}"),
        1,
    );
    let (final_md, c4) = redact_secrets(&replaced);
    (final_md, c1 + c2 + c3 + c4)
}

fn maybe_git_commit(
    data_dir: &Path,
    consolidated_count: usize,
    archived_noisy: usize,
) -> Result<bool, String> {
    if !data_dir.join(".git").exists() {
        return Ok(false);
    }
    let status = ProcessCommand::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|e| format!("Failed to run git status: {e}"))?;
    if !status.status.success() {
        return Err(format!(
            "git status failed: {}",
            String::from_utf8_lossy(&status.stderr).trim()
        ));
    }
    if String::from_utf8_lossy(&status.stdout).trim().is_empty() {
        return Ok(false);
    }

    let add = ProcessCommand::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["add", "-A"])
        .output()
        .map_err(|e| format!("Failed to run git add: {e}"))?;
    if !add.status.success() {
        return Err(format!(
            "git add failed: {}",
            String::from_utf8_lossy(&add.stderr).trim()
        ));
    }

    let msg =
        format!("dream: consolidate {consolidated_count} inbox, archive {archived_noisy} noisy");
    let commit = ProcessCommand::new("git")
        .arg("-C")
        .arg(data_dir)
        .args(["commit", "-m", &msg])
        .output()
        .map_err(|e| format!("Failed to run git commit: {e}"))?;
    if !commit.status.success() {
        return Err(format!(
            "git commit failed: {}",
            String::from_utf8_lossy(&commit.stderr).trim()
        ));
    }
    Ok(true)
}

pub fn run_dream(data_dir: &Path, opts: &DreamOptions) -> Result<DreamReport, String> {
    let llm_cfg = resolve_llm_config(data_dir, opts.model.as_deref());
    let model_name = llm_cfg.model.clone();
    let client = UreqLlmClient::new(llm_cfg);
    let mut store = ContextStore::open(data_dir)?;
    run_dream_with_client(&mut store, opts, &model_name, &client)
}

fn has_inbox_source(inbox_filename: &str) -> bool {
    let trimmed = inbox_filename.trim();
    !trimmed.is_empty() && trimmed.ends_with(".md")
}

// Recheck disk as well as the index in case a note was tagged after sync.
fn general_file(dir: &Path, uri: &str) -> bool {
    is_safe_relative_path(uri)
        && fs::read_to_string(dir.join(uri)).is_ok_and(|raw| {
            cortex_store::markdown::parse_memory_markdown(&raw, uri, 0)
                .task_id
                .is_none()
        })
}

fn general_action(
    store: &ContextStore,
    inbox: &[(String, StoredDoc)],
    action: &DreamAction,
) -> bool {
    let (source, target) = match action {
        DreamAction::Promote(p) => (&p.inbox_filename, None),
        DreamAction::Drop(d) => (&d.inbox_filename, None),
        DreamAction::Merge(m) => (&m.inbox_filename, Some(&m.target_id)),
        DreamAction::Refine(r) => (&r.inbox_filename, Some(&r.target_id)),
    };
    (source.is_empty()
        || (is_safe_filename(source)
            && inbox.iter().any(|(name, _)| name == source)
            && general_file(store.data_dir(), &format!("inbox/{source}"))))
        && target.is_none_or(|id| {
            store.get_doc(id).ok().flatten().is_some_and(|doc| {
                doc.task_id.is_none() && general_file(store.data_dir(), &doc.uri)
            })
        })
}

pub fn run_dream_with_client<C: DreamLlmClient>(
    store: &mut ContextStore,
    opts: &DreamOptions,
    model_name: &str,
    client: &C,
) -> Result<DreamReport, String> {
    let started = Instant::now();
    let data_dir = store.data_dir().to_path_buf();
    let logger = LocalLogger::new(&data_dir);
    let file_cfg = load_dream_config(&data_dir);

    // Optional cursor initialization mode: bookmark all existing transcripts without calling LLM.
    if opts.init_cursors {
        let bookmarked = init_cursors_for_sources(&data_dir, &file_cfg.sources)?;
        let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
        logger.log_dream(
            "init_cursors",
            false,
            0,
            bookmarked,
            0,
            0,
            0,
            0,
            0,
            0,
            duration_ms,
        );
        return Ok(DreamReport {
            ok: true,
            action: "init_cursors".to_string(),
            dry_run: false,
            data_dir: data_dir.display().to_string(),
            model: model_name.to_string(),
            inbox_scanned: 0,
            skipped_task_inbox: 0,
            transcripts_scanned: bookmarked,
            redacted_secrets: 0,
            noisy_candidates: Vec::new(),
            planned_actions: Vec::new(),
            promoted: 0,
            merged: 0,
            refined: 0,
            dropped: 0,
            archived_noisy: 0,
            synced: false,
            git_committed: false,
            warnings: Vec::new(),
            duration_ms,
        });
    }

    let mut inbox = store.list_inbox()?;
    let total = inbox.len();
    inbox.retain(|(_, doc)| doc.task_id.is_none());
    let skipped_task_inbox = total - inbox.len();
    if opts.max_inbox > 0 && inbox.len() > opts.max_inbox {
        inbox.truncate(opts.max_inbox);
    }
    let inbox_scanned = inbox.len();

    let transcript_scan = if opts.skip_transcripts || file_cfg.sources.is_empty() {
        Default::default()
    } else {
        let lookback_hours = file_cfg.lookback_hours.unwrap_or(DEFAULT_LOOKBACK_HOURS);
        let max_sessions = file_cfg
            .max_sessions_per_run
            .unwrap_or(DEFAULT_MAX_SESSIONS_PER_RUN);
        let max_chars = file_cfg
            .max_chars_per_session
            .unwrap_or(DEFAULT_MAX_CHARS_PER_SESSION);
        scan_transcript_sources(
            &data_dir,
            &file_cfg.sources,
            lookback_hours,
            max_sessions,
            max_chars,
        )
    };
    let transcripts_scanned = transcript_scan.digests.len();
    let mut redacted_secrets = transcript_scan.total_redacted_secrets;
    let mut warnings = transcript_scan.warnings.clone();

    let now_ms = now_epoch_ms();
    let access_summaries = store.get_doc_access_summary(None)?;
    let mut noisy_candidates =
        find_noisy_candidates(&data_dir, &access_summaries, opts.min_noise_exposes);
    let stale_unused =
        find_stale_unused_experiences(store, &data_dir, opts.unused_experience_days, now_ms)?;
    if !stale_unused.is_empty() {
        let seen_ids: HashSet<String> = noisy_candidates.iter().map(|c| c.id.clone()).collect();
        for c in stale_unused {
            if !seen_ids.contains(&c.id) {
                noisy_candidates.push(c);
            }
        }
    }

    noisy_candidates.retain(|c| general_file(&data_dir, &c.uri));
    // Zero-cost fast path: nothing in inbox, no qualifying transcripts, and no noisy candidates.
    if inbox.is_empty() && transcript_scan.digests.is_empty() && noisy_candidates.is_empty() {
        if !opts.dry_run && !transcript_scan.updated_cursors.is_empty() {
            if let Err(e) = commit_scanned_cursors(&data_dir, &transcript_scan.updated_cursors) {
                warnings.push(format!("Failed to persist dream cursors: {e}"));
            }
        }
        let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
        logger.log_dream(
            "noop",
            opts.dry_run,
            0,
            0,
            redacted_secrets,
            0,
            0,
            0,
            0,
            0,
            duration_ms,
        );
        return Ok(DreamReport {
            ok: true,
            action: "noop".to_string(),
            dry_run: opts.dry_run,
            data_dir: data_dir.display().to_string(),
            model: model_name.to_string(),
            inbox_scanned: 0,
            skipped_task_inbox,
            transcripts_scanned: 0,
            redacted_secrets,
            noisy_candidates: Vec::new(),
            planned_actions: Vec::new(),
            promoted: 0,
            merged: 0,
            refined: 0,
            dropped: 0,
            archived_noisy: 0,
            synced: false,
            git_committed: false,
            warnings,
            duration_ms,
        });
    }

    let planned_actions = if !inbox.is_empty() || !transcript_scan.digests.is_empty() {
        let indices = collect_domain_indices(store)?;
        let existing_memories = collect_existing_memories_summary(store);
        let top_experiences = collect_top_experiences_for_inbox(store, &inbox);
        let (system_prompt, user_prompt, prompt_redacted) = build_dream_prompts(
            &inbox,
            &transcript_scan.digests,
            &indices,
            &existing_memories,
            &top_experiences,
        );
        redacted_secrets += prompt_redacted;
        let raw_response = client.complete_json(&system_prompt, &user_prompt)?;
        let mut actions = parse_dream_actions(&raw_response)?;
        actions.retain(|act| {
            let allowed = general_action(store, &inbox, act);
            if !allowed {
                warnings.push("Skipped protected or unavailable dream source/target".into());
            }
            allowed
        });
        actions
    } else {
        Vec::new()
    };

    if opts.dry_run {
        let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
        let mut planned_promote = 0usize;
        let mut planned_merge = 0usize;
        let mut planned_refine = 0usize;
        let mut planned_drop = 0usize;
        for act in &planned_actions {
            match act {
                DreamAction::Promote(_) => planned_promote += 1,
                DreamAction::Merge(_) => planned_merge += 1,
                DreamAction::Refine(_) => planned_refine += 1,
                DreamAction::Drop(_) => planned_drop += 1,
            }
        }
        logger.log_dream(
            "dry_run",
            true,
            inbox_scanned,
            transcripts_scanned,
            redacted_secrets,
            planned_promote,
            planned_merge,
            planned_refine,
            planned_drop,
            noisy_candidates.len(),
            duration_ms,
        );
        return Ok(DreamReport {
            ok: true,
            action: "dry_run".to_string(),
            dry_run: true,
            data_dir: data_dir.display().to_string(),
            model: model_name.to_string(),
            inbox_scanned,
            skipped_task_inbox,
            transcripts_scanned,
            redacted_secrets,
            noisy_candidates,
            planned_actions,
            promoted: 0,
            merged: 0,
            refined: 0,
            dropped: 0,
            archived_noisy: 0,
            synced: false,
            git_committed: false,
            warnings,
            duration_ms,
        });
    }

    let mut promoted = 0usize;
    let mut merged = 0usize;
    let mut refined = 0usize;
    let mut dropped = 0usize;
    let mut archived_noisy = 0usize;
    let now_iso = format_iso_utc(now_ms);

    for action in &planned_actions {
        if !general_action(store, &inbox, action) {
            continue;
        }
        match action {
            DreamAction::Promote(p) => {
                let from_inbox = has_inbox_source(&p.inbox_filename);
                if from_inbox {
                    if !is_safe_filename(&p.inbox_filename) {
                        warnings.push(format!(
                            "Skipped unsafe inbox filename: {}",
                            p.inbox_filename
                        ));
                        continue;
                    }
                    let inbox_path = data_dir.join("inbox").join(&p.inbox_filename);
                    if !inbox_path.is_file() {
                        warnings.push(format!(
                            "Inbox file missing for promote: {}",
                            p.inbox_filename
                        ));
                        continue;
                    }
                }
                let note = NoteInput {
                    domain: p.domain.clone(),
                    category: p.category.clone(),
                    title: p.title.clone(),
                    l0: p.l0.clone(),
                    overview: p.overview.clone(),
                    details: p.details.clone(),
                    tags: p.tags.clone(),
                    author: "dream".to_string(),
                };
                match write_promoted_note(&data_dir, &note, now_ms, &now_iso) {
                    Ok((_, extra_redacted)) => {
                        redacted_secrets += extra_redacted;
                        if from_inbox {
                            if let Err(e) = archive_inbox_file(&data_dir, &p.inbox_filename) {
                                warnings.push(format!(
                                    "Promoted {} but failed to archive inbox file: {e}",
                                    p.inbox_filename
                                ));
                            }
                        }
                        promoted += 1;
                    }
                    Err(e) => warnings.push(format!(
                        "Failed to promote {}: {e}",
                        if from_inbox {
                            &p.inbox_filename
                        } else {
                            &p.title
                        }
                    )),
                }
            }
            DreamAction::Merge(m) => {
                let from_inbox = has_inbox_source(&m.inbox_filename);
                if from_inbox {
                    if !is_safe_filename(&m.inbox_filename) {
                        warnings.push(format!(
                            "Skipped unsafe inbox filename: {}",
                            m.inbox_filename
                        ));
                        continue;
                    }
                    let inbox_path = data_dir.join("inbox").join(&m.inbox_filename);
                    if !inbox_path.is_file() {
                        warnings.push(format!(
                            "Inbox file missing for merge: {}",
                            m.inbox_filename
                        ));
                        continue;
                    }
                }
                match store.get_doc(&m.target_id)? {
                    Some(target_doc) => {
                        if !is_safe_relative_path(&target_doc.uri) {
                            warnings.push(format!(
                                "Unsafe target path for merge {}: {}",
                                m.target_id, target_doc.uri
                            ));
                            continue;
                        }
                        let target_path = data_dir.join(&target_doc.uri);
                        let (Some(parent), Some(fname)) = (
                            target_path.parent(),
                            target_path.file_name().and_then(|s| s.to_str()),
                        ) else {
                            warnings.push(format!("Invalid target path for merge {}", m.target_id));
                            continue;
                        };
                        let (updated_md, extra_redacted) =
                            apply_merge_to_doc(&target_doc, m, &now_iso);
                        redacted_secrets += extra_redacted;
                        atomic_write_file(parent, fname, &updated_md)?;
                        if from_inbox {
                            if let Err(e) = archive_inbox_file(&data_dir, &m.inbox_filename) {
                                warnings.push(format!(
                                    "Merged {} into {} but failed to archive inbox file: {e}",
                                    m.inbox_filename, m.target_id
                                ));
                            }
                        }
                        merged += 1;
                    }
                    None => {
                        warnings.push(format!(
                            "Merge target '{}' not found for {}",
                            m.target_id,
                            if from_inbox {
                                &m.inbox_filename
                            } else {
                                "transcript"
                            }
                        ));
                    }
                }
            }
            DreamAction::Refine(r) => {
                let from_inbox = has_inbox_source(&r.inbox_filename);
                if from_inbox {
                    if !is_safe_filename(&r.inbox_filename) {
                        warnings.push(format!(
                            "Skipped unsafe inbox filename: {}",
                            r.inbox_filename
                        ));
                        continue;
                    }
                    let inbox_path = data_dir.join("inbox").join(&r.inbox_filename);
                    if !inbox_path.is_file() {
                        warnings.push(format!(
                            "Inbox file missing for refine: {}",
                            r.inbox_filename
                        ));
                        continue;
                    }
                }
                match store.get_doc(&r.target_id)? {
                    Some(target_doc) => {
                        if !is_safe_relative_path(&target_doc.uri) {
                            warnings.push(format!(
                                "Unsafe target path for refine {}: {}",
                                r.target_id, target_doc.uri
                            ));
                            continue;
                        }
                        let target_path = data_dir.join(&target_doc.uri);
                        let (Some(parent), Some(fname)) = (
                            target_path.parent(),
                            target_path.file_name().and_then(|s| s.to_str()),
                        ) else {
                            warnings
                                .push(format!("Invalid target path for refine {}", r.target_id));
                            continue;
                        };
                        let (updated_md, extra_redacted) =
                            apply_refine_to_doc(&target_doc, r, &now_iso);
                        redacted_secrets += extra_redacted;
                        atomic_write_file(parent, fname, &updated_md)?;
                        if from_inbox {
                            if let Err(e) = archive_inbox_file(&data_dir, &r.inbox_filename) {
                                warnings.push(format!(
                                    "Refined {} from {} but failed to archive inbox file: {e}",
                                    r.target_id, r.inbox_filename
                                ));
                            }
                        }
                        refined += 1;
                    }
                    None => {
                        warnings.push(format!(
                            "Refine target '{}' not found for {}",
                            r.target_id,
                            if from_inbox {
                                &r.inbox_filename
                            } else {
                                "transcript"
                            }
                        ));
                    }
                }
            }
            DreamAction::Drop(d) => {
                if has_inbox_source(&d.inbox_filename) {
                    match archive_inbox_file(&data_dir, &d.inbox_filename) {
                        Ok(_) => dropped += 1,
                        Err(e) => warnings.push(format!(
                            "Failed to archive dropped inbox file {}: {e}",
                            d.inbox_filename
                        )),
                    }
                } else {
                    dropped += 1;
                }
            }
        }
    }

    for candidate in &noisy_candidates {
        if !general_file(&data_dir, &candidate.uri) {
            continue;
        }
        match archive_file_preserving_rel(&data_dir, &candidate.uri) {
            Ok(_) => archived_noisy += 1,
            Err(e) => warnings.push(format!(
                "Failed to archive noisy candidate {}: {e}",
                candidate.uri
            )),
        }
    }

    // Persist transcript cursors ONLY after successful consolidation.
    if !transcript_scan.updated_cursors.is_empty() {
        if let Err(e) = commit_scanned_cursors(&data_dir, &transcript_scan.updated_cursors) {
            warnings.push(format!("Failed to persist dream cursors: {e}"));
        }
    }

    let _sync_report = store.sync()?;
    let consolidated = promoted + merged + refined + dropped;
    let git_committed = match maybe_git_commit(&data_dir, consolidated, archived_noisy) {
        Ok(committed) => committed,
        Err(e) => {
            warnings.push(format!("Git commit skipped: {e}"));
            false
        }
    };

    let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    logger.log_dream(
        "consolidated",
        false,
        inbox_scanned,
        transcripts_scanned,
        redacted_secrets,
        promoted,
        merged,
        refined,
        dropped,
        archived_noisy,
        duration_ms,
    );

    Ok(DreamReport {
        ok: true,
        action: "consolidated".to_string(),
        dry_run: false,
        data_dir: data_dir.display().to_string(),
        model: model_name.to_string(),
        inbox_scanned,
        skipped_task_inbox,
        transcripts_scanned,
        redacted_secrets,
        noisy_candidates,
        planned_actions,
        promoted,
        merged,
        refined,
        dropped,
        archived_noisy,
        synced: true,
        git_committed,
        warnings,
        duration_ms,
    })
}

pub fn format_dream_human(report: &DreamReport) -> String {
    if report.action == "noop" {
        return format!(
            "cortex-md dream: noop (0 inbox notes, 0 transcripts, 0 noisy candidates, {} task inbox skipped, {:.1} ms)\n",
            report.skipped_task_inbox,report.duration_ms
        );
    }
    if report.action == "init_cursors" {
        return format!(
            "cortex-md dream: initialized cursors for {} transcript files ({:.1} ms)\n",
            report.transcripts_scanned, report.duration_ms
        );
    }

    let mut out = String::new();
    let mode = if report.dry_run { "dry-run" } else { "applied" };
    out.push_str(&format!(
        "cortex-md dream ({mode}, model={}, {:.1} ms)\n",
        report.model, report.duration_ms
    ));
    out.push_str(&format!(
        "  inbox scanned: {} | task inbox skipped: {} | transcripts scanned: {} | redacted secrets: {} | planned actions: {}\n",
        report.inbox_scanned, report.skipped_task_inbox,
        report.transcripts_scanned,
        report.redacted_secrets,
        report.planned_actions.len()
    ));

    if report.dry_run {
        for act in &report.planned_actions {
            match act {
                DreamAction::Promote(p) => out.push_str(&format!(
                    "  [plan:promote] {} -> {}/{} ({})\n",
                    p.inbox_filename, p.domain, p.category, p.title
                )),
                DreamAction::Merge(m) => out.push_str(&format!(
                    "  [plan:merge]   {} -> {}\n",
                    m.inbox_filename, m.target_id
                )),
                DreamAction::Refine(r) => out.push_str(&format!(
                    "  [plan:refine]  {} -> {} ({})\n",
                    r.inbox_filename, r.target_id, r.reason
                )),
                DreamAction::Drop(d) => out.push_str(&format!(
                    "  [plan:drop]    {} -> .archive/inbox/ ({})\n",
                    d.inbox_filename, d.reason
                )),
            }
        }
        if !report.noisy_candidates.is_empty() {
            out.push_str(&format!(
                "  noisy candidates to archive ({}):\n",
                report.noisy_candidates.len()
            ));
            for n in &report.noisy_candidates {
                out.push_str(&format!(
                    "    - {} [{}] exposes={} reads={} ({})\n",
                    n.id, n.category, n.exposes, n.reads, n.uri
                ));
            }
        }
    } else {
        out.push_str(&format!(
            "  applied: promoted={}, merged={}, refined={}, dropped={}, archived_noisy={}\n",
            report.promoted, report.merged, report.refined, report.dropped, report.archived_noisy
        ));
        out.push_str(&format!(
            "  synced: {} | git_committed: {}\n",
            report.synced, report.git_committed
        ));
    }

    for w in &report.warnings {
        out.push_str(&format!("  warning: {w}\n"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use cortex_store::LocalHashEmbedder;
    use std::sync::atomic::AtomicUsize;

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let pid = std::process::id();
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = now_epoch_nanos();
            let path =
                env::temp_dir().join(format!("cortex-dream-test-{label}-{pid}-{nanos}-{seq}"));
            fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    struct MockLlmClient {
        response: String,
        calls: AtomicUsize,
    }

    impl MockLlmClient {
        fn new(response: impl Into<String>) -> Self {
            Self {
                response: response.into(),
                calls: AtomicUsize::new(0),
            }
        }

        fn call_count(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl DreamLlmClient for MockLlmClient {
        fn complete_json(
            &self,
            _system_prompt: &str,
            _user_prompt: &str,
        ) -> Result<String, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.response.clone())
        }
    }

    fn open_test_store(dir: &Path) -> ContextStore {
        let store = ContextStore::open_with_embedder(dir, Box::new(LocalHashEmbedder::default()))
            .expect("open test store");
        store.init().expect("init test store");
        store
    }

    #[test]
    fn test_dream_noop_fast_path_zero_http_calls() {
        let dir = TempDirGuard::new("noop");
        let mut store = open_test_store(&dir.path);
        store.sync().expect("initial sync");

        let client = MockLlmClient::new("{}");
        let report =
            run_dream_with_client(&mut store, &DreamOptions::default(), "mock-model", &client)
                .expect("dream noop should succeed");

        assert_eq!(report.action, "noop");
        assert_eq!(client.call_count(), 0, "noop must make 0 LLM calls");
        assert_eq!(report.inbox_scanned, 0);
        assert!(report.noisy_candidates.is_empty());

        let events = crate::observability::read_logs(&dir.path, 10, Some("dream"))
            .expect("read dream events");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["action"], "noop");
    }

    #[test]
    fn test_dream_parse_actions_fenced_json_and_buckets() {
        let fenced = r#"Here is the consolidation plan:
```json
{
  "actions": [
    {
      "action": "promote",
      "inbox_filename": "100-note.md",
      "domain": "backend",
      "category": "decision",
      "title": "Use SQLite WAL",
      "l0": "Enable SQLite WAL mode for concurrent reads.",
      "overview": "WAL prevents readers from blocking writers.",
      "details": "Run PRAGMA journal_mode=WAL on startup.",
      "tags": ["sqlite", "wal"]
    },
    {
      "action": "merge",
      "inbox_filename": "101-update.md",
      "target_id": "global/existing",
      "updated_l0": "Updated summary.",
      "append_details": "Extra detail line."
    },
    {
      "action": "drop",
      "inbox_filename": "102-scratch.md",
      "reason": "ephemeral scratch note"
    }
  ]
}
```
"#;
        let actions = parse_dream_actions(fenced).expect("parse fenced JSON actions");
        assert_eq!(actions.len(), 3);
        assert!(matches!(&actions[0], DreamAction::Promote(p) if p.domain == "backend"));
        assert!(matches!(&actions[1], DreamAction::Merge(m) if m.target_id == "global/existing"));
        assert!(matches!(&actions[2], DreamAction::Drop(d) if d.reason.contains("ephemeral")));

        let bucketed = r#"{
            "promote": [],
            "merge": [],
            "drop": [{"inbox_filename": "x.md", "reason": "dup"}]
        }"#;
        let bucket_actions = parse_dream_actions(bucketed).expect("parse bucketed JSON");
        assert_eq!(bucket_actions.len(), 1);
        assert!(matches!(&bucket_actions[0], DreamAction::Drop(d) if d.inbox_filename == "x.md"));
    }

    #[test]
    fn test_dream_dry_run_does_not_mutate_files() {
        let dir = TempDirGuard::new("dryrun");
        let mut store = open_test_store(&dir.path);

        let inbox_receipt = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "note".into(),
                    title: "Transient Debug Note".into(),
                    l0: "Temporary debug output.".into(),
                    overview: "Scratch.".into(),
                    details: "Logs.".into(),
                    tags: vec![],
                    author: "test".into(),
                },
                false,
            )
            .expect("write inbox note");

        let noisy_receipt = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "case".into(),
                    title: "Noisy Case".into(),
                    l0: "Frequently exposed but never read.".into(),
                    overview: "Overview.".into(),
                    details: "Details.".into(),
                    tags: vec![],
                    author: "test".into(),
                },
                true,
            )
            .expect("write noisy case");
        store.sync().expect("sync noisy case");

        for _ in 0..DEFAULT_MIN_NOISE_EXPOSES {
            store
                .record_exposure(std::slice::from_ref(&noisy_receipt.id))
                .expect("record exposure");
        }

        let mock_resp = json!({
            "actions": [{
                "action": "drop",
                "inbox_filename": inbox_receipt.filename,
                "reason": "transient"
            }]
        })
        .to_string();
        let client = MockLlmClient::new(mock_resp);
        let opts = DreamOptions {
            dry_run: true,
            ..Default::default()
        };
        let report = run_dream_with_client(&mut store, &opts, "mock-model", &client)
            .expect("dry run succeeds");

        assert_eq!(report.action, "dry_run");
        assert!(report.dry_run);
        assert_eq!(report.planned_actions.len(), 1);
        assert_eq!(report.noisy_candidates.len(), 1);
        assert_eq!(report.dropped, 0);
        assert_eq!(report.archived_noisy, 0);
        assert!(!report.synced);
        assert!(
            inbox_receipt.path.exists(),
            "dry-run must not move inbox file"
        );
        assert!(
            noisy_receipt.path.exists(),
            "dry-run must not archive noisy file"
        );
        assert!(
            !dir.path.join(".archive").exists(),
            "dry-run must not create .archive"
        );
    }

    #[test]
    fn test_dream_promote_merge_drop_and_archive_noisy_preserving_protected() {
        let dir = TempDirGuard::new("apply");
        let mut store = open_test_store(&dir.path);

        // Existing target doc for merge
        let existing = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "decision".into(),
                    title: "Canonical Decision".into(),
                    l0: "Old L0.".into(),
                    overview: "Old overview.".into(),
                    details: "Original details.".into(),
                    tags: vec!["core".into()],
                    author: "test".into(),
                },
                true,
            )
            .expect("write existing");

        // Noisy case note (should be archived)
        let noisy = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "case".into(),
                    title: "Stale Chatter".into(),
                    l0: "Never opened.".into(),
                    overview: "Noise.".into(),
                    details: "Noise details.".into(),
                    tags: vec![],
                    author: "test".into(),
                },
                true,
            )
            .expect("write noisy");

        // Protected preference & entity notes (must NEVER be auto-archived even with high exposes & 0 reads)
        let pref = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "preference".into(),
                    title: "User Rule".into(),
                    l0: "Always keep user preferences.".into(),
                    overview: "Core rule.".into(),
                    details: "Never archive.".into(),
                    tags: vec![],
                    author: "test".into(),
                },
                true,
            )
            .expect("write pref");
        let entity = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "entity".into(),
                    title: "Core Service Entity".into(),
                    l0: "Key infrastructure entity.".into(),
                    overview: "Entity overview.".into(),
                    details: "Never archive entities.".into(),
                    tags: vec![],
                    author: "test".into(),
                },
                true,
            )
            .expect("write entity");

        store.sync().expect("sync existing");

        for _ in 0..12 {
            store
                .record_exposure(&[noisy.id.clone(), pref.id.clone(), entity.id.clone()])
                .expect("record exposures");
        }

        // 3 inbox notes: one promote, one merge, one drop
        let inbox_promote = store
            .write_note(
                &NoteInput {
                    domain: "ops".into(),
                    category: "experience".into(),
                    title: "Systemd User Timers".into(),
                    l0: "Use user timers.".into(),
                    overview: "Overview.".into(),
                    details: "Details.".into(),
                    tags: vec!["systemd".into()],
                    author: "agent".into(),
                },
                false,
            )
            .expect("write promote inbox");
        let inbox_merge = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "decision".into(),
                    title: "Extra Decision Fact".into(),
                    l0: "Extra.".into(),
                    overview: "Extra.".into(),
                    details: "Appended fact.".into(),
                    tags: vec![],
                    author: "agent".into(),
                },
                false,
            )
            .expect("write merge inbox");
        let inbox_drop = store
            .write_note(
                &NoteInput {
                    domain: "global".into(),
                    category: "note".into(),
                    title: "Discard Me".into(),
                    l0: "Noise.".into(),
                    overview: "Noise.".into(),
                    details: "Noise.".into(),
                    tags: vec![],
                    author: "agent".into(),
                },
                false,
            )
            .expect("write drop inbox");

        let mock_resp = json!({
            "actions": [
                {
                    "action": "promote",
                    "inbox_filename": inbox_promote.filename,
                    "domain": "ops",
                    "category": "experience",
                    "title": "Systemd User Timers",
                    "l0": "Prefer rootless systemd user timers for local background tasks.",
                    "overview": "Keeps background jobs isolated to the user session.",
                    "details": "Install units in ~/.config/systemd/user/.",
                    "tags": ["systemd", "linux"]
                },
                {
                    "action": "merge",
                    "inbox_filename": inbox_merge.filename,
                    "target_id": existing.id,
                    "updated_l0": "Refined canonical decision.",
                    "append_details": "Added nightly consolidation context."
                },
                {
                    "action": "drop",
                    "inbox_filename": inbox_drop.filename,
                    "reason": "duplicate noise"
                }
            ]
        })
        .to_string();

        let client = MockLlmClient::new(mock_resp);
        let report =
            run_dream_with_client(&mut store, &DreamOptions::default(), "mock-model", &client)
                .expect("dream apply succeeds");

        assert_eq!(report.action, "consolidated");
        assert_eq!(report.promoted, 1);
        assert_eq!(report.merged, 1);
        assert_eq!(report.dropped, 1);
        assert_eq!(report.archived_noisy, 1);
        assert!(report.synced);
        assert!(
            report.warnings.is_empty(),
            "warnings: {:?}",
            report.warnings
        );

        // Verify safe archiving (nothing hard-deleted!)
        assert!(dir
            .path
            .join(".archive/inbox")
            .join(&inbox_promote.filename)
            .is_file());
        assert!(dir
            .path
            .join(".archive/inbox")
            .join(&inbox_merge.filename)
            .is_file());
        assert!(dir
            .path
            .join(".archive/inbox")
            .join(&inbox_drop.filename)
            .is_file());
        assert!(dir
            .path
            .join(".archive/global")
            .join(&noisy.filename)
            .is_file());
        assert!(
            !noisy.path.exists(),
            "noisy original should be moved to .archive"
        );
        assert!(
            pref.path.exists(),
            "preference note must NEVER be auto-archived"
        );
        assert!(
            entity.path.exists(),
            "entity note must NEVER be auto-archived"
        );

        // Verify promoted doc exists in hierarchical domains/ops/experiences/
        let ops_docs: Vec<_> = fs::read_dir(dir.path.join("domains/ops/experiences"))
            .expect("read domains/ops/experiences")
            .flatten()
            .filter(|e| e.file_name() != "INDEX.md")
            .collect();
        assert_eq!(ops_docs.len(), 1);

        // Verify merged doc updated cleanly
        let merged_doc = store
            .get_doc(&existing.id)
            .expect("get merged doc")
            .expect("merged doc present");
        assert_eq!(merged_doc.l0, "Refined canonical decision.");
        assert!(merged_doc.l2.contains("Original details."));
        assert!(merged_doc
            .l2
            .contains("Added nightly consolidation context."));
    }

    #[test]
    fn test_dream_refine_action_and_entity_protection() {
        let dir = TempDirGuard::new("refine-entity");
        let mut store = open_test_store(&dir.path);

        let exp = store
            .write_note(
                &NoteInput {
                    domain: "ops".into(),
                    category: "experience".into(),
                    title: "Deploy Checklist".into(),
                    l0: "Old deploy advice.".into(),
                    overview: "Old overview.".into(),
                    details: "Old manual steps.".into(),
                    tags: vec!["deploy".into()],
                    author: "test".into(),
                },
                true,
            )
            .expect("write exp");

        let entity = store
            .write_note(
                &NoteInput {
                    domain: "ops".into(),
                    category: "entity".into(),
                    title: "Production Cluster".into(),
                    l0: "Primary cluster metadata.".into(),
                    overview: "Cluster overview.".into(),
                    details: "Cluster details.".into(),
                    tags: vec!["k8s".into()],
                    author: "test".into(),
                },
                true,
            )
            .expect("write entity");

        let arch = store
            .write_note(
                &NoteInput {
                    domain: "ops".into(),
                    category: "architecture".into(),
                    title: "Storage Layout".into(),
                    l0: "SQLite WAL + Markdown.".into(),
                    overview: "Architecture overview.".into(),
                    details: "Architecture details.".into(),
                    tags: vec!["arch".into()],
                    author: "test".into(),
                },
                true,
            )
            .expect("write arch");

        store.sync().expect("sync initial");

        // High exposures with 0 reads on entity, architecture, and experience must NOT trigger noisy archival.
        for _ in 0..15 {
            store
                .record_exposure(&[entity.id.clone(), arch.id.clone(), exp.id.clone()])
                .expect("record exposures");
        }

        let inbox_refine = store
            .write_note(
                &NoteInput {
                    domain: "ops".into(),
                    category: "experience".into(),
                    title: "Updated Deploy Steps".into(),
                    l0: "Use automated CI release.".into(),
                    overview: "CI builds and tags automatically.".into(),
                    details: "Push conventional commit to main.".into(),
                    tags: vec!["deploy".into(), "ci".into()],
                    author: "agent".into(),
                },
                false,
            )
            .expect("write inbox refine");

        let mock_resp = json!({
            "actions": [
                {
                    "action": "refine",
                    "inbox_filename": inbox_refine.filename,
                    "target_id": exp.id,
                    "updated_l0": "Use automated CI release instead of manual deploys.",
                    "updated_overview": "Push a Conventional Commit to main and let GitHub Actions tag and build.",
                    "updated_details": "1. Run cargo test\n2. Push conventional commit\n3. Verify Actions release.",
                    "reason": "Replaces outdated manual deploy steps in place"
                }
            ]
        })
        .to_string();

        let parsed = parse_dream_actions(&mock_resp).expect("parse refine action");
        assert_eq!(parsed.len(), 1);
        assert!(matches!(&parsed[0], DreamAction::Refine(r) if r.target_id == exp.id));

        let client = MockLlmClient::new(mock_resp);
        let report =
            run_dream_with_client(&mut store, &DreamOptions::default(), "mock-model", &client)
                .expect("dream refine succeeds");

        assert_eq!(report.refined, 1);
        assert_eq!(report.promoted, 0);
        assert_eq!(report.merged, 0);
        assert_eq!(
            report.archived_noisy, 0,
            "entity, arch, and experience must be protected"
        );
        assert!(entity.path.exists());
        assert!(arch.path.exists());
        assert!(exp.path.exists());

        let refined_doc = store.get_doc(&exp.id).unwrap().unwrap();
        assert_eq!(
            refined_doc.l0,
            "Use automated CI release instead of manual deploys."
        );
        assert!(refined_doc.l1.contains("Conventional Commit"));
        assert!(refined_doc.l2.contains("Verify Actions release."));
        assert!(!refined_doc.l2.contains("Old manual steps."));
    }

    #[test]
    fn test_dream_transcript_consolidation_cursors_and_defense_in_depth_redaction() {
        let dir = TempDirGuard::new("transcript-consolidation");
        let transcripts_root = dir.path.join("mock-pi-sessions");
        fs::create_dir_all(&transcripts_root).unwrap();

        let session_lines = [
            json!({
                "type": "message",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "We migrated our billing API to Rust with Axum on port 9090. Note: never commit sk-or-v1-FAKE000000000000000000000000 anywhere."}]
                }
            })
            .to_string(),
            json!({
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "Recorded the migration to Rust + Axum on port 9090."}]
                }
            })
            .to_string(),
            json!({
                "type": "message",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "Also keep our CI pipeline running clippy with -D warnings on every PR before merging to main."}]
                }
            })
            .to_string(),
        ];
        fs::write(
            transcripts_root.join("session-1.jsonl"),
            session_lines.join("\n") + "\n",
        )
        .unwrap();

        let cfg = json!({
            "dream": {
                "provider": "openrouter",
                "model": "mock-model",
                "lookback_hours": 24,
                "max_sessions_per_run": 12,
                "max_chars_per_session": 6000,
                "sources": [
                    { "kind": "pi", "path": transcripts_root.to_string_lossy(), "enabled": true }
                ]
            }
        });
        fs::write(
            dir.path.join("config.json"),
            serde_json::to_string_pretty(&cfg).unwrap(),
        )
        .unwrap();

        let mut store = open_test_store(&dir.path);

        // Even if the LLM somehow emits a secret in its JSON output, defense-in-depth MUST redact it!
        let mock_resp = json!({
            "actions": [
                {
                    "action": "promote",
                    "inbox_filename": "",
                    "source_session": "pi:session-1",
                    "domain": "billing",
                    "category": "entity",
                    "title": "Billing API Rust Migration",
                    "l0": "Billing API runs on Rust Axum port 9090.",
                    "overview": "Migrated billing API to Rust with Axum.",
                    "details": "Port 9090. Accidental echo: ghp_FAKE999999999999999999999999",
                    "tags": ["rust", "axum"]
                }
            ]
        })
        .to_string();

        // 1. Dry-run MUST NOT persist cursors or write files
        let client = MockLlmClient::new(mock_resp.clone());
        let dry_report = run_dream_with_client(
            &mut store,
            &DreamOptions {
                dry_run: true,
                ..DreamOptions::default()
            },
            "mock-model",
            &client,
        )
        .expect("dry run succeeds");
        assert_eq!(dry_report.action, "dry_run");
        assert_eq!(dry_report.transcripts_scanned, 1);
        assert!(dry_report.redacted_secrets >= 1);
        assert!(!dir.path.join(".index/dream-cursors.json").exists());

        // 2. Live run writes into hierarchical domains/billing/entities/, redacts LLM echo, and persists cursors
        let client2 = MockLlmClient::new(mock_resp);
        let live_report =
            run_dream_with_client(&mut store, &DreamOptions::default(), "mock-model", &client2)
                .expect("live run succeeds");
        assert_eq!(live_report.action, "consolidated");
        assert_eq!(live_report.transcripts_scanned, 1);
        assert_eq!(live_report.promoted, 1);
        assert!(live_report.redacted_secrets >= 2);
        assert!(dir.path.join(".index/dream-cursors.json").is_file());

        let entities_dir = dir.path.join("domains/billing/entities");
        let md_files: Vec<_> = fs::read_dir(&entities_dir)
            .expect("read domains/billing/entities")
            .flatten()
            .filter(|e| e.file_name() != "INDEX.md")
            .collect();
        assert_eq!(md_files.len(), 1);
        let written = fs::read_to_string(md_files[0].path()).unwrap();
        assert!(!written.contains("sk-or-v1-FAKE"));
        assert!(!written.contains("ghp_FAKE"));
        assert!(written.contains("[REDACTED_SECRET]"));

        // 3. Second live run sees cursor already up-to-date -> zero-cost noop!
        let client3 = MockLlmClient::new("{\"actions\":[]}".to_string());
        let noop_report =
            run_dream_with_client(&mut store, &DreamOptions::default(), "mock-model", &client3)
                .expect("second run noop");
        assert_eq!(noop_report.action, "noop");
        assert_eq!(client3.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn dream_task_isolation() {
        struct Fake;
        impl DreamLlmClient for Fake {
            fn complete_json(&self, _: &str, user: &str) -> Result<String, String> {
                assert!(!user.contains("private"));
                assert!(user.contains("shared.md"));
                Ok(json!({"actions":[
                    {"action":"promote","inbox_filename":"private.md","title":"bad","l0":"bad"},
                    {"action":"promote","target_id":"privateexp","title":"bad","l0":"bad"},
                    {"action":"merge","inbox_filename":"private.md","target_id":"sharedexp","append_details":"bad"},
                    {"action":"drop","inbox_filename":"private.md"},
                    {"action":"merge","target_id":"privateexp","append_details":"bad"},
                    {"action":"refine","target_id":"privateexp","updated_l0":"bad"},
                    {"action":"update","target_id":"privateexp"},
                    {"action":"archive","target_id":"privatecase"},
                    {"action":"delete","target_id":"privatecase"},
                    {"action":"promote","inbox_filename":"shared.md","title":"ordinary","l0":"promotedmarker"},
                    {"action":"refine","target_id":"sharedexp","updated_l0":"revisedmarker"}
                ]}).to_string())
            }
        }
        let dir = TempDirGuard::new("binding");
        let mut store = open_test_store(&dir.path);
        let mut protected = Vec::new();
        for (folder, id, category) in [
            ("inbox", "private", "note"),
            ("inbox", "shared", "note"),
            (
                "domains/strategy-tester/experiences",
                "privateexp",
                "experience",
            ),
            (
                "domains/strategy-tester/experiences",
                "sharedexp",
                "experience",
            ),
            ("domains/strategy-tester/cases", "privatecase", "case"),
            ("domains/strategy-tester/cases", "noise", "case"),
        ] {
            let path = dir.path.join(folder).join(format!("{id}.md"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let tag = if id.starts_with("private") {
                "task_id: job_alpha\n"
            } else {
                ""
            };
            let body=format!("---\nid: {id}\ndomain: strategy-tester\ncategory: {category}\ntitle: {id}\n{tag}---\n{id}\n");
            fs::write(&path, &body).unwrap();
            if !tag.is_empty() {
                protected.push((path, body));
            }
        }
        store.sync().unwrap();
        store
            .record_exposure(&["privatecase".into(), "noise".into()])
            .unwrap();
        fs::write(
            dir.path.join("domains/strategy-tester/INDEX.md"),
            "private legacy",
        )
        .unwrap();
        for dry_run in [true, false] {
            let opts = DreamOptions {
                dry_run,
                skip_transcripts: true,
                min_noise_exposes: 1,
                ..Default::default()
            };
            let r = run_dream_with_client(&mut store, &opts, "fake", &Fake).unwrap();
            assert_eq!(
                (
                    r.skipped_task_inbox,
                    r.inbox_scanned,
                    r.planned_actions.len()
                ),
                (1, 1, 2)
            );
            assert_eq!(r.noisy_candidates.len(), 1);
            assert_eq!(r.noisy_candidates[0].id, "noise");
            if !dry_run {
                assert!(r.synced);
                assert_eq!((r.promoted, r.refined, r.archived_noisy), (1, 1, 1));
            }
            for (path, text) in &protected {
                assert_eq!(&fs::read_to_string(path).unwrap(), text);
            }
        }
        assert!(dir
            .path
            .join(".archive/domains/strategy-tester/cases/noise.md")
            .is_file());
        assert_eq!(
            store.get_doc("sharedexp").unwrap().unwrap().l0,
            "revisedmarker"
        );
        assert!(!store
            .search_bm25("promotedmarker", 10, None)
            .unwrap()
            .is_empty());
        for task in [None, Some("job_beta"), Some("job_alpha")] {
            let hits = store
                .search_bm25_for_task("privateexp", 10, Some("strategy-tester"), task)
                .unwrap();
            assert_eq!(
                hits.iter().any(|h| h.id == "privateexp"),
                task == Some("job_alpha")
            );
        }
    }
}
