use crate::tokenizer::{is_cjk, tokenize_fts_terms};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";
pub const DEFAULT_OPENROUTER_MODEL: &str = "qwen/qwen3-embedding-8b";
pub const DEFAULT_OPENROUTER_DIMS: usize = 512;
pub const DEFAULT_EMBED_BATCH_SIZE: usize = 64;
pub const DEFAULT_MAX_EMBED_CHARS: usize = 16_000;
const OPENROUTER_REFERER: &str = "https://github.com/jingyi-zhao-01/cortex-md";
const OPENROUTER_TITLE: &str = "cortex-md";

pub trait Embedder: Send + Sync {
    fn name(&self) -> &str;
    fn dims(&self) -> usize;
    fn embed(&self, text: &str) -> Vec<f32>;

    /// Whether this embedder makes remote network calls (used to guard latency-sensitive
    /// recalls with a hard wall-clock timeout).
    fn is_remote(&self) -> bool {
        false
    }

    /// Embeds a single recall query within an optional timeout, returning `Err(reason)` on
    /// timeout or remote HTTP/network failure so callers can gracefully degrade to BM25.
    fn try_embed_query(&self, text: &str, timeout: Option<Duration>) -> Result<Vec<f32>, String> {
        let _ = timeout;
        Ok(self.embed(text))
    }

    fn embed_batch(&self, texts: &[String]) -> Vec<Vec<f32>> {
        texts.iter().map(|t| self.embed(t)).collect()
    }

    fn preferred_batch_size(&self) -> usize {
        128
    }
}

/// Optional `<dataDir>/config.json` embedding configuration.
/// API keys are NEVER stored in `config.json`; they are always read from environment variables.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbedConfig {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub dimensions: Option<usize>,
    #[serde(default)]
    pub batch_size: Option<usize>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreConfig {
    #[serde(default)]
    pub embed: Option<EmbedConfig>,
}

pub fn load_store_config(data_dir: &Path) -> StoreConfig {
    let path = data_dir.join("config.json");
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => StoreConfig::default(),
    }
}

/// Deterministic, zero-dependency local feature-hashing embedder.
/// Projects CJK bigrams/unigrams, code/ASCII tokens, and char trigrams into an
/// L2-normalized `dims`-dimensional vector using signed FNV-1a hashing.
pub struct LocalHashEmbedder {
    dims: usize,
    model_name: String,
}

impl LocalHashEmbedder {
    pub fn new(dims: usize) -> Self {
        let dims = dims.max(16);
        Self {
            dims,
            model_name: format!("local-hash-{dims}"),
        }
    }
}

impl Default for LocalHashEmbedder {
    fn default() -> Self {
        Self::new(256)
    }
}

#[inline]
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[inline]
fn add_feature(vec: &mut [f32], dims: usize, tag: u8, feature: &str, weight: f32) {
    let mut hash: u64 = 0xcbf29ce484222325;
    hash ^= tag as u64;
    hash = hash.wrapping_mul(0x100000001b3);
    for &b in feature.as_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let idx = (hash as usize) % dims;
    let sign = if (hash >> 63) == 0 { 1.0f32 } else { -1.0f32 };
    vec[idx] += sign * weight;
}

/// Normalizes a vector in-place to unit L2 length if its norm is positive and finite.
#[inline]
pub fn l2_normalize(vec: &mut [f32]) {
    let norm_sq: f32 = vec.iter().map(|&x| x * x).sum();
    if norm_sq > 0.0 && norm_sq.is_finite() {
        let inv_norm = 1.0 / norm_sq.sqrt();
        for x in vec.iter_mut() {
            *x *= inv_norm;
        }
    }
}

/// Safely truncates text to at most `max_chars` Unicode scalar values.
fn truncate_embed_input(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return " ".to_string();
    }
    if trimmed.len() <= max_chars {
        return trimmed.to_string();
    }
    match trimmed.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => trimmed[..byte_idx].to_string(),
        None => trimmed.to_string(),
    }
}

impl Embedder for LocalHashEmbedder {
    fn name(&self) -> &str {
        &self.model_name
    }

    fn dims(&self) -> usize {
        self.dims
    }

    fn embed(&self, text: &str) -> Vec<f32> {
        let mut vec = vec![0.0f32; self.dims];
        if text.trim().is_empty() {
            return vec;
        }

        // 1. CJK unigrams & bigrams directly from character runs.
        let chars: Vec<char> = text.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if is_cjk(chars[i]) {
                let start = i;
                while i < chars.len() && is_cjk(chars[i]) {
                    i += 1;
                }
                let run = &chars[start..i];
                let mut buf = [0u8; 8];
                for &ch in run {
                    let s = ch.encode_utf8(&mut buf[..4]);
                    add_feature(&mut vec, self.dims, b'u', s, 1.0);
                }
                for win in run.windows(2) {
                    let mut bg = String::with_capacity(8);
                    bg.push(win[0]);
                    bg.push(win[1]);
                    add_feature(&mut vec, self.dims, b'b', &bg, 2.0);
                }
            } else {
                i += 1;
            }
        }

        // 2. Normalized FTS tokens (ASCII, snake_case/camelCase parts, CJK bigrams).
        let tokens = tokenize_fts_terms(text);
        for tok in &tokens {
            add_feature(&mut vec, self.dims, b't', tok, 1.5);
            // 3. Character trigrams for ASCII tokens of length >= 3.
            if tok.is_ascii() && tok.len() >= 3 {
                let bytes = tok.as_bytes();
                for w in bytes.windows(3) {
                    let h = fnv1a_64(w);
                    let idx = (h as usize) % self.dims;
                    let sign = if (h >> 63) == 0 { 1.0f32 } else { -1.0f32 };
                    vec[idx] += sign * 0.5;
                }
            }
        }

        l2_normalize(&mut vec);
        vec
    }
}

#[derive(Debug, Clone)]
pub struct OpenAiCompatOptions {
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub provider_label: String,
    pub dimensions: Option<usize>,
    pub batch_size: usize,
    pub max_chars: usize,
    pub referer: Option<String>,
    pub title: Option<String>,
}

/// Optional OpenAI-compatible HTTP `/embeddings` client using synchronous `ureq`.
/// Supports batched requests, Matryoshka `dimensions` (with automatic 400 fallback +
/// local truncation/renormalization), exponential backoff retries on 429/5xx/timeouts,
/// and clean fallback to `LocalHashEmbedder` on unrecoverable errors.
pub struct OpenAiCompatEmbedder {
    endpoint: String,
    api_key: Option<String>,
    model: String,
    model_name: String,
    requested_dims: Option<usize>,
    send_dimensions_param: AtomicBool,
    dims: AtomicUsize,
    batch_size: usize,
    max_chars: usize,
    referer: Option<String>,
    title: Option<String>,
    agent: ureq::Agent,
    fallback: LocalHashEmbedder,
}

enum RemoteBatchError {
    DimensionsUnsupported,
    Retryable(String),
    Fatal(String),
}

impl OpenAiCompatEmbedder {
    pub fn new(base_url: String, api_key: Option<String>, model: String) -> Self {
        let is_openrouter = base_url.to_ascii_lowercase().contains("openrouter.ai");
        Self::with_options(OpenAiCompatOptions {
            base_url,
            api_key,
            model,
            provider_label: if is_openrouter {
                "openrouter".to_string()
            } else {
                "openai-compat".to_string()
            },
            dimensions: None,
            batch_size: DEFAULT_EMBED_BATCH_SIZE,
            max_chars: DEFAULT_MAX_EMBED_CHARS,
            referer: if is_openrouter {
                Some(OPENROUTER_REFERER.to_string())
            } else {
                None
            },
            title: if is_openrouter {
                Some(OPENROUTER_TITLE.to_string())
            } else {
                None
            },
        })
    }

    pub fn with_options(opts: OpenAiCompatOptions) -> Self {
        let trimmed = opts.base_url.trim_end_matches('/');
        let endpoint = if trimmed.ends_with("/embeddings") {
            trimmed.to_string()
        } else {
            format!("{trimmed}/embeddings")
        };
        let requested_dims = opts.dimensions.filter(|&d| d > 0);
        let provider = if opts.provider_label.trim().is_empty() {
            "openai-compat".to_string()
        } else {
            opts.provider_label.trim().to_string()
        };
        let model_name = match requested_dims {
            Some(d) => format!("{provider}:{}@{d}", opts.model),
            None => format!("{provider}:{}", opts.model),
        };
        let initial_dims = requested_dims.unwrap_or(256);
        let batch_size = opts.batch_size.clamp(1, 256);
        let max_chars = opts.max_chars.max(256);

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build();

        Self {
            endpoint,
            api_key: opts.api_key.filter(|k| !k.trim().is_empty()),
            model: opts.model,
            model_name,
            requested_dims,
            send_dimensions_param: AtomicBool::new(requested_dims.is_some()),
            dims: AtomicUsize::new(initial_dims),
            batch_size,
            max_chars,
            referer: opts.referer.filter(|s| !s.trim().is_empty()),
            title: opts.title.filter(|s| !s.trim().is_empty()),
            agent,
            fallback: LocalHashEmbedder::new(initial_dims),
        }
    }

    fn log_warning(&self, msg: &str) {
        if let Ok(level) = std::env::var("CORTEX_MD_LOG") {
            if !level.trim().is_empty() {
                eprintln!(
                    "[cortex-md][warn] embedder={} endpoint={} {}",
                    self.model_name, self.endpoint, msg
                );
            }
        }
    }

    fn send_batch_request(
        &self,
        inputs: &[String],
        include_dimensions: bool,
    ) -> Result<Vec<Vec<f32>>, RemoteBatchError> {
        self.send_batch_request_with_timeout(inputs, include_dimensions, None)
    }

    fn send_batch_request_with_timeout(
        &self,
        inputs: &[String],
        include_dimensions: bool,
        timeout: Option<Duration>,
    ) -> Result<Vec<Vec<f32>>, RemoteBatchError> {
        let mut req = self
            .agent
            .post(&self.endpoint)
            .set("Content-Type", "application/json");
        if let Some(dur) = timeout {
            req = req.timeout(dur);
        }
        if let Some(ref key) = self.api_key {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        if let Some(ref referer) = self.referer {
            req = req.set("HTTP-Referer", referer);
        }
        if let Some(ref title) = self.title {
            req = req.set("X-Title", title);
        }

        let mut payload = serde_json::json!({
            "model": self.model,
            "input": inputs,
        });
        if include_dimensions {
            if let Some(d) = self.requested_dims {
                payload["dimensions"] = serde_json::json!(d);
            }
        }

        let resp = match req.send_json(payload) {
            Ok(r) => r,
            Err(ureq::Error::Status(status, response)) => {
                let err_snippet = response
                    .into_string()
                    .unwrap_or_default()
                    .chars()
                    .take(240)
                    .collect::<String>();
                if status == 400 && include_dimensions {
                    return Err(RemoteBatchError::DimensionsUnsupported);
                }
                if status == 429 || status >= 500 {
                    return Err(RemoteBatchError::Retryable(format!(
                        "HTTP {status}: {err_snippet}"
                    )));
                }
                return Err(RemoteBatchError::Fatal(format!(
                    "HTTP {status}: {err_snippet}"
                )));
            }
            Err(ureq::Error::Transport(t)) => {
                return Err(RemoteBatchError::Retryable(format!("transport error: {t}")));
            }
        };

        let body: serde_json::Value = resp
            .into_json()
            .map_err(|e| RemoteBatchError::Retryable(format!("invalid json response: {e}")))?;
        let data = body.get("data").and_then(|v| v.as_array()).ok_or_else(|| {
            RemoteBatchError::Fatal("missing 'data' array in response".to_string())
        })?;

        if data.len() != inputs.len() {
            return Err(RemoteBatchError::Fatal(format!(
                "response vector count {} != batch size {}",
                data.len(),
                inputs.len()
            )));
        }

        let mut indexed: Vec<(usize, Vec<f32>)> = Vec::with_capacity(data.len());
        for (fallback_idx, item) in data.iter().enumerate() {
            let idx = item
                .get("index")
                .and_then(|v| v.as_u64())
                .map(|v| v as usize)
                .unwrap_or(fallback_idx);
            let arr = item
                .get("embedding")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    RemoteBatchError::Fatal("missing 'embedding' array in item".to_string())
                })?;
            if arr.is_empty() {
                return Err(RemoteBatchError::Fatal(
                    "empty embedding vector returned".to_string(),
                ));
            }
            let mut vec = Vec::with_capacity(arr.len());
            for v in arr {
                let f = v.as_f64().ok_or_else(|| {
                    RemoteBatchError::Fatal("non-numeric embedding value".to_string())
                })?;
                vec.push(f as f32);
            }
            if let Some(target_dims) = self.requested_dims {
                if vec.len() > target_dims {
                    vec.truncate(target_dims);
                }
            }
            l2_normalize(&mut vec);
            indexed.push((idx, vec));
        }

        indexed.sort_by_key(|(idx, _)| *idx);
        let vectors: Vec<Vec<f32>> = indexed.into_iter().map(|(_, v)| v).collect();
        if let Some(first) = vectors.first() {
            self.dims.store(first.len(), Ordering::Relaxed);
        }
        Ok(vectors)
    }

    fn try_remote_embed_batch(&self, chunk: &[String]) -> Option<Vec<Vec<f32>>> {
        let inputs: Vec<String> = chunk
            .iter()
            .map(|t| truncate_embed_input(t, self.max_chars))
            .collect();

        let mut include_dims = self.send_dimensions_param.load(Ordering::Relaxed);
        let max_attempts = 3usize;

        for attempt in 0..max_attempts {
            match self.send_batch_request(&inputs, include_dims) {
                Ok(vecs) => return Some(vecs),
                Err(RemoteBatchError::DimensionsUnsupported) => {
                    self.send_dimensions_param.store(false, Ordering::Relaxed);
                    include_dims = false;
                    // Immediately retry without `"dimensions"` (doesn't waste a retry slot).
                    match self.send_batch_request(&inputs, false) {
                        Ok(vecs) => return Some(vecs),
                        Err(RemoteBatchError::Retryable(msg)) => {
                            if attempt + 1 < max_attempts {
                                let backoff_ms = 250u64 << attempt;
                                thread::sleep(Duration::from_millis(backoff_ms));
                            } else {
                                self.log_warning(&format!(
                                    "remote embedding failed after retries ({msg}); falling back to local hash"
                                ));
                                return None;
                            }
                        }
                        Err(RemoteBatchError::Fatal(msg)) => {
                            self.log_warning(&format!(
                                "remote embedding fatal error ({msg}); falling back to local hash"
                            ));
                            return None;
                        }
                        Err(RemoteBatchError::DimensionsUnsupported) => {
                            self.log_warning(
                                "remote embedding rejected dimensions parameter; falling back to local hash",
                            );
                            return None;
                        }
                    }
                }
                Err(RemoteBatchError::Retryable(msg)) => {
                    if attempt + 1 < max_attempts {
                        let backoff_ms = 250u64 << attempt;
                        thread::sleep(Duration::from_millis(backoff_ms));
                    } else {
                        self.log_warning(&format!(
                            "remote embedding failed after {max_attempts} attempts ({msg}); falling back to local hash"
                        ));
                        return None;
                    }
                }
                Err(RemoteBatchError::Fatal(msg)) => {
                    self.log_warning(&format!(
                        "remote embedding error ({msg}); falling back to local hash"
                    ));
                    return None;
                }
            }
        }
        None
    }
}

impl Embedder for OpenAiCompatEmbedder {
    fn name(&self) -> &str {
        &self.model_name
    }

    fn dims(&self) -> usize {
        self.dims.load(Ordering::Relaxed)
    }

    fn preferred_batch_size(&self) -> usize {
        self.batch_size
    }

    fn is_remote(&self) -> bool {
        true
    }

    fn try_embed_query(&self, text: &str, timeout: Option<Duration>) -> Result<Vec<f32>, String> {
        let inputs = [truncate_embed_input(text, self.max_chars)];
        let include_dims = self.send_dimensions_param.load(Ordering::Relaxed);
        let started = Instant::now();

        let res = match self.send_batch_request_with_timeout(&inputs, include_dims, timeout) {
            Ok(vecs) => Ok(vecs),
            Err(RemoteBatchError::DimensionsUnsupported) => {
                self.send_dimensions_param.store(false, Ordering::Relaxed);
                let remaining = timeout.map(|t| t.saturating_sub(started.elapsed()));
                if let Some(rem) = remaining {
                    if rem.is_zero() {
                        return Err(format!(
                            "timeout after {}ms",
                            timeout.unwrap_or_default().as_millis()
                        ));
                    }
                }
                self.send_batch_request_with_timeout(&inputs, false, remaining)
            }
            Err(e) => Err(e),
        };

        match res {
            Ok(vecs) => vecs
                .into_iter()
                .next()
                .ok_or_else(|| "empty embedding response".to_string()),
            Err(RemoteBatchError::Retryable(msg)) | Err(RemoteBatchError::Fatal(msg)) => {
                self.log_warning(&format!(
                    "recall vector embedding degraded ({msg}); falling back to BM25"
                ));
                Err(msg)
            }
            Err(RemoteBatchError::DimensionsUnsupported) => {
                Err("remote embedding rejected dimensions parameter".to_string())
            }
        }
    }

    fn embed(&self, text: &str) -> Vec<f32> {
        let single = [text.to_string()];
        self.embed_batch(&single)
            .into_iter()
            .next()
            .unwrap_or_else(|| self.fallback.embed(text))
    }

    fn embed_batch(&self, texts: &[String]) -> Vec<Vec<f32>> {
        if texts.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(texts.len());
        for chunk in texts.chunks(self.batch_size) {
            match self.try_remote_embed_batch(chunk) {
                Some(vecs) => out.extend(vecs),
                None => {
                    for t in chunk {
                        out.push(self.fallback.embed(t));
                    }
                }
            }
        }
        out
    }
}

fn non_empty_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn non_empty_opt(val: Option<&str>) -> Option<String> {
    val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Creates an embedder from environment variables only, defaulting to `LocalHashEmbedder::new(256)`.
pub fn create_embedder_from_env() -> Box<dyn Embedder> {
    create_embedder_resolved(None, None)
}

/// Creates an embedder by reading optional `<dataDir>/config.json` and applying environment
/// variable overrides (env vars always take precedence over `config.json`).
pub fn create_embedder_for_dir(data_dir: &Path) -> Box<dyn Embedder> {
    let cfg = load_store_config(data_dir);
    create_embedder_resolved(cfg.embed.as_ref(), None)
}

/// Creates an embedder using `<dataDir>/config.json`, environment variables, and an optional
/// explicit CLI provider override (e.g. `--embed openrouter` or `--embed local`).
pub fn create_embedder_with_override(
    data_dir: &Path,
    provider_override: Option<&str>,
) -> Box<dyn Embedder> {
    let cfg = load_store_config(data_dir);
    create_embedder_resolved(cfg.embed.as_ref(), provider_override)
}

fn create_embedder_resolved(
    file_cfg: Option<&EmbedConfig>,
    provider_override: Option<&str>,
) -> Box<dyn Embedder> {
    let env_provider = non_empty_env("CORTEX_MD_EMBED_PROVIDER");
    let cfg_provider = file_cfg.and_then(|c| non_empty_opt(c.provider.as_deref()));
    let provider = non_empty_opt(provider_override)
        .or(env_provider)
        .or(cfg_provider);

    let env_dims = non_empty_env("CORTEX_MD_EMBED_DIMS").and_then(|s| s.parse::<usize>().ok());
    let cfg_dims = file_cfg.and_then(|c| c.dimensions);
    let dims_opt = env_dims.or(cfg_dims);

    // Explicit local/hash provider always forces LocalHashEmbedder even if OPENROUTER_API_KEY is set.
    if let Some(ref p) = provider {
        let lower = p.to_ascii_lowercase();
        if lower == "local" || lower == "hash" {
            let local_dims = env_dims.filter(|&d| d >= 16).unwrap_or(256);
            return Box::new(LocalHashEmbedder::new(local_dims));
        }
    }

    let url = non_empty_env("CORTEX_MD_EMBED_URL")
        .or_else(|| non_empty_env("LOCAL_CONTEXT_EMBED_URL"))
        .or_else(|| file_cfg.and_then(|c| non_empty_opt(c.url.as_deref())));

    let model = non_empty_env("CORTEX_MD_EMBED_MODEL")
        .or_else(|| non_empty_env("LOCAL_CONTEXT_EMBED_MODEL"))
        .or_else(|| file_cfg.and_then(|c| non_empty_opt(c.model.as_deref())));

    let batch_size = non_empty_env("CORTEX_MD_EMBED_BATCH_SIZE")
        .and_then(|s| s.parse::<usize>().ok())
        .or_else(|| file_cfg.and_then(|c| c.batch_size))
        .unwrap_or(DEFAULT_EMBED_BATCH_SIZE);

    let embed_key =
        non_empty_env("CORTEX_MD_EMBED_KEY").or_else(|| non_empty_env("LOCAL_CONTEXT_EMBED_KEY"));
    let openrouter_key = non_empty_env("OPENROUTER_API_KEY");

    let is_openrouter_provider = provider
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case("openrouter"))
        .unwrap_or(false);
    let is_openrouter_url = url
        .as_deref()
        .map(|u| u.to_ascii_lowercase().contains("openrouter.ai"))
        .unwrap_or(false);
    let auto_openrouter_from_model =
        provider.is_none() && url.is_none() && model.is_some() && openrouter_key.is_some();

    if is_openrouter_provider || is_openrouter_url || auto_openrouter_from_model {
        let base_url = url.unwrap_or_else(|| DEFAULT_OPENROUTER_BASE_URL.to_string());
        let chosen_model = model.unwrap_or_else(|| DEFAULT_OPENROUTER_MODEL.to_string());
        let requested_dims = match dims_opt {
            Some(0) => None,
            Some(d) => Some(d),
            None => Some(DEFAULT_OPENROUTER_DIMS),
        };
        let api_key = embed_key.or(openrouter_key);
        return Box::new(OpenAiCompatEmbedder::with_options(OpenAiCompatOptions {
            base_url,
            api_key,
            model: chosen_model,
            provider_label: "openrouter".to_string(),
            dimensions: requested_dims,
            batch_size,
            max_chars: DEFAULT_MAX_EMBED_CHARS,
            referer: Some(OPENROUTER_REFERER.to_string()),
            title: Some(OPENROUTER_TITLE.to_string()),
        }));
    }

    if let Some(base_url) = url {
        let chosen_model = model.unwrap_or_else(|| "text-embedding-3-small".to_string());
        let requested_dims = dims_opt.filter(|&d| d > 0);
        return Box::new(OpenAiCompatEmbedder::with_options(OpenAiCompatOptions {
            base_url,
            api_key: embed_key,
            model: chosen_model,
            provider_label: "openai-compat".to_string(),
            dimensions: requested_dims,
            batch_size,
            max_chars: DEFAULT_MAX_EMBED_CHARS,
            referer: None,
            title: None,
        }));
    }

    Box::new(LocalHashEmbedder::new(256))
}

/// Computes exact cosine similarity between two `f32` slices using a tight loop
/// friendly to LLVM SIMD auto-vectorization.
#[inline]
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut norm_a = 0.0f32;
    let mut norm_b = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    let denom = (norm_a as f64).sqrt() * (norm_b as f64).sqrt();
    if denom == 0.0 || !denom.is_finite() {
        0.0
    } else {
        (dot as f64) / denom
    }
}

/// Encodes a slice of `f32` values into little-endian bytes for compact SQLite BLOB storage.
pub fn encode_f32_le(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 4);
    for &x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

/// Decodes little-endian bytes back into a `Vec<f32>`.
pub fn decode_f32_le(bytes: &[u8]) -> Vec<f32> {
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for &chunk in bytes.as_chunks::<4>().0 {
        out.push(f32::from_le_bytes(chunk));
    }
    out
}
