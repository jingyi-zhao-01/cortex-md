use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::read_process_rss_kb;

fn default_max_tokens() -> usize {
    2000
}

fn default_limit() -> usize {
    8
}

fn default_lambda() -> f64 {
    0.7
}

fn default_record_exposure() -> bool {
    true
}

fn default_domain() -> String {
    "global".to_string()
}

fn default_category() -> String {
    "memory".to_string()
}

fn default_author() -> String {
    "agent".to_string()
}

pub const DEFAULT_HITS_TOP: usize = 30;

fn default_hits_top() -> usize {
    DEFAULT_HITS_TOP
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HitsParams {
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub unused: bool,
    #[serde(default = "default_hits_top")]
    pub top: usize,
}

impl Default for HitsParams {
    fn default() -> Self {
        Self {
            category: None,
            domain: None,
            unused: false,
            top: DEFAULT_HITS_TOP,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecallParams {
    pub task_id: Option<String>,
    pub query: String,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub bot: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: usize,
    #[serde(default = "default_limit")]
    pub limit: usize,
    #[serde(default = "default_lambda")]
    pub lambda: f64,
    #[serde(default)]
    pub min_score: Option<f64>,
    #[serde(default)]
    pub max_tier: Option<String>,
    #[serde(default = "default_record_exposure")]
    pub record_exposure: bool,
}

impl Default for RecallParams {
    fn default() -> Self {
        Self {
            query: String::new(),
            task_id: None,
            domain: None,
            cwd: None,
            repo: None,
            bot: None,
            group: None,
            max_tokens: default_max_tokens(),
            limit: default_limit(),
            lambda: default_lambda(),
            min_score: None,
            max_tier: None,
            record_exposure: default_record_exposure(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecallItem {
    pub id: String,
    pub uri: String,
    pub task_id: Option<String>,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub tier: String,
    pub text: String,
    pub tokens: usize,
    pub utility: f64,
    pub final_score: f64,
    #[serde(default)]
    pub raw_bm25_score: f64,
    #[serde(default)]
    pub raw_vector_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecallResponse {
    pub context_text: String,
    pub items: Vec<RecallItem>,
    pub resolved_domain: Option<String>,
    pub stats: Value,
    pub latency_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReadResponse {
    pub id: String,
    pub uri: String,
    pub title: String,
    pub domain: String,
    pub category: String,
    pub l2_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WriteParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default = "default_domain")]
    pub domain: String,
    #[serde(default = "default_category")]
    pub category: String,
    pub title: String,
    pub l0: String,
    #[serde(default)]
    pub overview: String,
    #[serde(default)]
    pub details: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub direct: bool,
    #[serde(default = "default_author")]
    pub author: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WriteResponse {
    pub id: String,
    pub path: String,
    pub filename: String,
    pub synced: bool,
}

pub trait ContextBackend: Send + Sync {
    fn init(&self) -> Result<Value, String>;
    fn sync(&self) -> Result<Value, String>;
    fn recall(&self, params: RecallParams) -> Result<RecallResponse, String>;
    fn read(&self, id: &str) -> Result<ReadResponse, String>;
    fn index(&self, domain: Option<&str>) -> Result<String, String>;
    fn write(&self, params: WriteParams) -> Result<WriteResponse, String>;
    fn stats(&self) -> Result<Value, String>;
    fn audit(&self, _since_hours: Option<f64>) -> Result<Value, String> {
        Ok(json!({
            "backend": "mock",
            "rss_kb": read_process_rss_kb(),
        }))
    }
    fn hits(&self, _params: HitsParams) -> Result<Value, String> {
        Ok(json!({
            "items": [],
            "count": 0,
            "unused_only": false,
        }))
    }
}

/// Renders recalled context items into a compact `<relevant-context>` block.
pub fn format_relevant_context(items: &[RecallItem]) -> String {
    let mut out = String::from("<relevant-context>\n");
    if items.is_empty() {
        out.push_str("(no matching context entries)\n");
    } else {
        for item in items {
            out.push_str(&format!(
                "- [{}|{}] ({}) [id={}] {}\n",
                item.category, item.tier, item.uri, item.id, item.text
            ));
        }
        out.push_str("Tip: Call context_read(id) for full L2 details on L0/L1/uri entries.\n");
    }
    out.push_str("</relevant-context>");
    out
}

#[derive(Debug, Clone)]
struct MockEntry {
    id: String,
    uri: String,
    domain: String,
    category: String,
    title: String,
    l0: String,
    overview: String,
    details: String,
    tags: Vec<String>,
    author: String,
    exposures: u64,
}

impl MockEntry {
    fn l2_text(&self) -> String {
        let mut s = format!("# {}\n\n{}\n", self.title, self.l0);
        if !self.overview.is_empty() {
            s.push_str(&format!("\n## Overview\n{}\n", self.overview));
        }
        if !self.details.is_empty() {
            s.push_str(&format!("\n## Details\n{}\n", self.details));
        }
        if !self.tags.is_empty() {
            s.push_str(&format!("\nTags: {}\n", self.tags.join(", ")));
        }
        if !self.author.is_empty() {
            s.push_str(&format!("Author: {}\n", self.author));
        }
        s
    }

    fn l1_text(&self) -> String {
        if self.overview.is_empty() {
            format!("{}: {}", self.title, self.l0)
        } else {
            format!("{}: {} | {}", self.title, self.l0, self.overview)
        }
    }

    fn l0_text(&self) -> String {
        format!("{}: {}", self.title, self.l0)
    }
}

#[derive(Debug, Default)]
struct MockState {
    initialized: bool,
    next_seq: u64,
    entries: Vec<MockEntry>,
}

/// Thread-safe in-memory backend used for standalone testing and as the fallback
/// before Stage 2 plugs in the real `EngineBackend`.
pub struct MockBackend {
    data_dir: PathBuf,
    state: Mutex<MockState>,
}

impl Default for MockBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl MockBackend {
    pub fn new() -> Self {
        Self::with_data_dir(PathBuf::from(".cortex-md"))
    }

    pub fn with_data_dir(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            state: Mutex::new(MockState::default()),
        }
    }

    fn slugify(input: &str) -> String {
        let mut slug = String::new();
        let mut prev_dash = false;
        for ch in input.chars() {
            if ch.is_ascii_alphanumeric() {
                slug.push(ch.to_ascii_lowercase());
                prev_dash = false;
            } else if !prev_dash && !slug.is_empty() {
                slug.push('-');
                prev_dash = true;
            }
        }
        let trimmed = slug.trim_matches('-').to_string();
        if trimmed.is_empty() {
            "entry".to_string()
        } else {
            trimmed.chars().take(40).collect()
        }
    }

    fn tokenize(text: &str) -> HashSet<String> {
        text.split(|c: char| !c.is_alphanumeric())
            .filter(|t| !t.is_empty())
            .map(|t| t.to_ascii_lowercase())
            .collect()
    }

    fn estimate_tokens(text: &str) -> usize {
        (text.len() / 4).max(1)
    }
}

impl ContextBackend for MockBackend {
    fn init(&self) -> Result<Value, String> {
        let mut state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;
        state.initialized = true;
        Ok(json!({
            "ok": true,
            "data_dir": self.data_dir.display().to_string(),
            "backend": "mock",
            "initialized": true
        }))
    }

    fn sync(&self) -> Result<Value, String> {
        let state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;
        Ok(json!({
            "ok": true,
            "data_dir": self.data_dir.display().to_string(),
            "indexed": state.entries.len(),
            "backend": "mock"
        }))
    }

    fn recall(&self, params: RecallParams) -> Result<RecallResponse, String> {
        let started = Instant::now();
        let mut state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;

        let resolved_domain = params
            .domain
            .clone()
            .or_else(|| params.repo.clone())
            .or_else(|| params.group.clone())
            .or_else(|| params.bot.clone());

        let query_tokens = Self::tokenize(&params.query);
        let limit = if params.limit == 0 {
            default_limit()
        } else {
            params.limit
        };
        let max_tokens = if params.max_tokens == 0 {
            default_max_tokens()
        } else {
            params.max_tokens
        };

        let min_score = params.min_score.unwrap_or(0.0).max(0.0);
        let mut filtered_low_score = 0usize;
        let mut scored: Vec<(usize, f64, f64, f64)> = Vec::new();
        for (idx, entry) in state.entries.iter().enumerate() {
            if entry.domain != "global" && Some(entry.domain.as_str()) != resolved_domain.as_deref()
            {
                continue;
            }

            let haystack = format!(
                "{} {} {} {} {}",
                entry.title,
                entry.l0,
                entry.overview,
                entry.details,
                entry.tags.join(" ")
            );
            let doc_tokens = Self::tokenize(&haystack);
            let overlap = if query_tokens.is_empty() {
                1.0
            } else {
                let hits = query_tokens.intersection(&doc_tokens).count();
                hits as f64 / query_tokens.len() as f64
            };

            if !query_tokens.is_empty() && overlap == 0.0 {
                continue;
            }
            if min_score > 0.0 && !query_tokens.is_empty() && overlap < min_score {
                filtered_low_score += 1;
                continue;
            }

            let domain_boost = match resolved_domain.as_deref() {
                Some(d) if entry.domain == d => 0.15,
                _ => 0.0,
            };
            let utility = 1.0 / (1.0 + (entry.exposures as f64) * 0.05);
            let final_score = overlap * params.lambda.clamp(0.0, 1.0)
                + utility * (1.0 - params.lambda.clamp(0.0, 1.0))
                + domain_boost;

            scored.push((idx, utility, final_score, overlap));
        }

        scored.sort_by(|a, b| b.2.total_cmp(&a.2));
        scored.truncate(limit);

        let max_tier_rank: u8 = match params.max_tier.as_deref() {
            None => 4,
            Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
                "uri" => 1,
                "l0" => 2,
                "l1" => 3,
                "l2" => 4,
                other => {
                    return Err(format!(
                        "Invalid max_tier '{other}': expected one of l0, l1, l2 (or uri)"
                    ));
                }
            },
        };

        let mut items = Vec::new();
        let mut used_tokens = 0usize;

        for (idx, utility, final_score, overlap) in scored {
            let entry = &mut state.entries[idx];
            let l2 = entry.l2_text();
            let l1 = entry.l1_text();
            let l0 = entry.l0_text();

            let l2_tok = Self::estimate_tokens(&l2);
            let l1_tok = Self::estimate_tokens(&l1);
            let l0_tok = Self::estimate_tokens(&l0);

            let (tier, text, tokens) = if max_tier_rank >= 4 && used_tokens + l2_tok <= max_tokens {
                ("L2".to_string(), l2, l2_tok)
            } else if max_tier_rank >= 3 && used_tokens + l1_tok <= max_tokens {
                ("L1".to_string(), l1, l1_tok)
            } else if max_tier_rank >= 2 && used_tokens + l0_tok <= max_tokens {
                ("L0".to_string(), l0, l0_tok)
            } else {
                let uri_tok = Self::estimate_tokens(&entry.uri);
                if used_tokens + uri_tok <= max_tokens || items.is_empty() {
                    ("uri".to_string(), entry.title.clone(), uri_tok)
                } else {
                    break;
                }
            };

            used_tokens += tokens;
            if params.record_exposure {
                entry.exposures += 1;
            }

            items.push(RecallItem {
                id: entry.id.clone(),
                uri: entry.uri.clone(),
                task_id: None,
                domain: entry.domain.clone(),
                category: entry.category.clone(),
                title: entry.title.clone(),
                tier,
                text,
                tokens,
                utility,
                final_score,
                raw_bm25_score: overlap,
                raw_vector_score: 0.0,
            });
        }

        let context_text = format_relevant_context(&items);
        let latency_ms = started.elapsed().as_secs_f64() * 1000.0;
        let stats = json!({
            "candidates": state.entries.len(),
            "returned": items.len(),
            "used_tokens": used_tokens,
            "max_tokens": max_tokens,
            "min_score": min_score,
            "filtered_low_score": filtered_low_score,
            "backend": "mock"
        });

        Ok(RecallResponse {
            context_text,
            items,
            resolved_domain,
            stats,
            latency_ms,
        })
    }

    fn read(&self, id: &str) -> Result<ReadResponse, String> {
        let state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;
        let entry = state
            .entries
            .iter()
            .find(|e| e.id == id || e.uri == id)
            .ok_or_else(|| format!("Entry not found: {id}"))?;

        Ok(ReadResponse {
            id: entry.id.clone(),
            uri: entry.uri.clone(),
            title: entry.title.clone(),
            domain: entry.domain.clone(),
            category: entry.category.clone(),
            l2_text: entry.l2_text(),
        })
    }

    fn index(&self, domain: Option<&str>) -> Result<String, String> {
        let state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;
        let mut lines = vec!["# Cortex Index".to_string()];
        let mut count = 0usize;
        for entry in &state.entries {
            if let Some(d) = domain {
                if entry.domain != d {
                    continue;
                }
            }
            lines.push(format!(
                "- [{}] ({}) {} — {}",
                entry.id, entry.uri, entry.title, entry.l0
            ));
            count += 1;
        }
        if count == 0 {
            lines.push("(empty)".to_string());
        }
        Ok(lines.join("\n"))
    }

    fn write(&self, params: WriteParams) -> Result<WriteResponse, String> {
        if params.task_id.is_some() || params.scope.is_some() {
            return Err("Mock backend does not support scoped writes".into());
        }
        if params.title.trim().is_empty() {
            return Err("title must not be empty".to_string());
        }
        if params.l0.trim().is_empty() {
            return Err("l0 summary must not be empty".to_string());
        }

        let mut state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;
        state.next_seq += 1;
        let seq = state.next_seq;

        let domain = if params.domain.trim().is_empty() {
            default_domain()
        } else {
            params.domain.trim().to_string()
        };
        let category = if params.category.trim().is_empty() {
            default_category()
        } else {
            params.category.trim().to_string()
        };
        let slug = Self::slugify(&params.title);
        let id = format!("{slug}-{seq:04}");
        let filename = format!("{id}.md");
        let subdir = if params.direct {
            format!("{domain}/{category}")
        } else {
            format!("staging/{domain}/{category}")
        };
        let path = self
            .data_dir
            .join(&subdir)
            .join(&filename)
            .display()
            .to_string();
        let uri = format!("cortex://{domain}/{category}/{id}");

        let entry = MockEntry {
            id: id.clone(),
            uri,
            domain,
            category,
            title: params.title,
            l0: params.l0,
            overview: params.overview,
            details: params.details,
            tags: params.tags,
            author: if params.author.trim().is_empty() {
                default_author()
            } else {
                params.author
            },
            exposures: 0,
        };
        state.entries.push(entry);

        Ok(WriteResponse {
            id,
            path,
            filename,
            synced: true,
        })
    }

    fn stats(&self) -> Result<Value, String> {
        let state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;
        let mut by_domain: BTreeMap<String, usize> = BTreeMap::new();
        let mut total_exposures = 0u64;
        for entry in &state.entries {
            *by_domain.entry(entry.domain.clone()).or_insert(0) += 1;
            total_exposures += entry.exposures;
        }
        Ok(json!({
            "backend": "mock",
            "data_dir": self.data_dir.display().to_string(),
            "initialized": state.initialized,
            "total_entries": state.entries.len(),
            "domains": by_domain,
            "total_exposures": total_exposures,
            "rss_kb": read_process_rss_kb()
        }))
    }

    fn hits(&self, params: HitsParams) -> Result<Value, String> {
        let state = self.state.lock().map_err(|e| format!("Lock error: {e}"))?;
        let mut filtered: Vec<&MockEntry> = state
            .entries
            .iter()
            .filter(|e| {
                if let Some(ref cat) = params.category {
                    if e.category != *cat {
                        return false;
                    }
                }
                if let Some(ref dom) = params.domain {
                    if e.domain != *dom {
                        return false;
                    }
                }
                !(params.unused && e.exposures > 0)
            })
            .collect();
        filtered.sort_by(|a, b| b.exposures.cmp(&a.exposures).then_with(|| a.id.cmp(&b.id)));
        if params.top > 0 {
            filtered.truncate(params.top);
        }
        let items: Vec<Value> = filtered
            .into_iter()
            .map(|e| {
                json!({
                    "id": e.id,
                    "uri": e.uri,
                    "domain": e.domain,
                    "category": e.category,
                    "title": e.title,
                    "exposes": e.exposures,
                    "reads": 0,
                    "ctr": 0.0,
                    "last_expose_ms": Value::Null,
                    "last_read_ms": Value::Null,
                    "updated_at_ms": 0,
                })
            })
            .collect();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mock_backend_write_recall_read_index_stats() {
        let backend = MockBackend::new();
        let init = backend.init().unwrap();
        assert_eq!(init["ok"], true);

        let w = backend
            .write(WriteParams {
                scope: None,
                task_id: None,
                domain: "rust".into(),
                category: "pattern".into(),
                title: "Zero Tokio Socket".into(),
                l0: "Use std::os::unix::net::UnixListener for tiny RSS.".into(),
                overview: "Spawns lightweight OS threads per client.".into(),
                details: "Auto-exits after idle timeout.".into(),
                tags: vec!["rust".into(), "daemon".into()],
                direct: true,
                author: "tester".into(),
            })
            .unwrap();
        assert!(w.synced);
        assert!(w.id.starts_with("zero-tokio-socket-"));

        let rec = backend
            .recall(RecallParams {
                query: "unix socket daemon".into(),
                domain: Some("rust".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rec.items.len(), 1);
        assert!(rec.context_text.contains("<relevant-context>"));
        assert!(rec.context_text.contains("[pattern|L2]"));
        assert!(rec
            .context_text
            .contains("Tip: Call context_read(id) for full L2 details on L0/L1/uri entries."));

        let read = backend.read(&w.id).unwrap();
        assert_eq!(read.title, "Zero Tokio Socket");
        assert!(read.l2_text.contains("Auto-exits after idle timeout."));

        let idx = backend.index(Some("rust")).unwrap();
        assert!(idx.contains(&w.id));

        let stats = backend.stats().unwrap();
        assert_eq!(stats["total_entries"], 1);
        assert_eq!(stats["total_exposures"], 1);
    }
}
