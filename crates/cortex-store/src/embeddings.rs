use crate::tokenizer::{is_cjk, tokenize_fts_terms};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

pub trait Embedder: Send + Sync {
    fn name(&self) -> &str;
    fn dims(&self) -> usize;
    fn embed(&self, text: &str) -> Vec<f32>;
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

        // L2-normalize.
        let norm_sq: f32 = vec.iter().map(|&x| x * x).sum();
        if norm_sq > 0.0 {
            let inv_norm = 1.0 / norm_sq.sqrt();
            for x in &mut vec {
                *x *= inv_norm;
            }
        }

        vec
    }
}

/// Optional OpenAI-compatible HTTP `/embeddings` client using synchronous `ureq`.
/// Falls back cleanly to `LocalHashEmbedder` on any network, timeout, or HTTP error.
pub struct OpenAiCompatEmbedder {
    endpoint: String,
    api_key: Option<String>,
    model: String,
    model_name: String,
    dims: AtomicUsize,
    agent: ureq::Agent,
    fallback: LocalHashEmbedder,
}

impl OpenAiCompatEmbedder {
    pub fn new(base_url: String, api_key: Option<String>, model: String) -> Self {
        let trimmed = base_url.trim_end_matches('/');
        let endpoint = if trimmed.ends_with("/embeddings") {
            trimmed.to_string()
        } else {
            format!("{trimmed}/embeddings")
        };
        let model_name = format!("openai-compat:{model}");
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(3))
            .timeout(Duration::from_secs(5))
            .build();
        Self {
            endpoint,
            api_key,
            model,
            model_name,
            dims: AtomicUsize::new(256),
            agent,
            fallback: LocalHashEmbedder::new(256),
        }
    }

    fn try_remote_embed(&self, text: &str) -> Option<Vec<f32>> {
        let mut req = self
            .agent
            .post(&self.endpoint)
            .set("Content-Type", "application/json");
        if let Some(ref key) = self.api_key {
            if !key.is_empty() {
                req = req.set("Authorization", &format!("Bearer {key}"));
            }
        }

        let payload = serde_json::json!({
            "model": self.model,
            "input": text,
        });

        let resp = req.send_json(payload).ok()?;
        let body: serde_json::Value = resp.into_json().ok()?;
        let arr = body.get("data")?.get(0)?.get("embedding")?.as_array()?;
        if arr.is_empty() {
            return None;
        }
        let mut out = Vec::with_capacity(arr.len());
        for v in arr {
            out.push(v.as_f64()? as f32);
        }
        self.dims.store(out.len(), Ordering::Relaxed);
        Some(out)
    }
}

impl Embedder for OpenAiCompatEmbedder {
    fn name(&self) -> &str {
        &self.model_name
    }

    fn dims(&self) -> usize {
        self.dims.load(Ordering::Relaxed)
    }

    fn embed(&self, text: &str) -> Vec<f32> {
        self.try_remote_embed(text)
            .unwrap_or_else(|| self.fallback.embed(text))
    }
}

/// Creates an embedder from environment variables (`CORTEX_MD_EMBED_URL` or
/// `LOCAL_CONTEXT_EMBED_URL`, plus `*_KEY` and `*_MODEL`), defaulting to
/// `LocalHashEmbedder::new(256)`.
pub fn create_embedder_from_env() -> Box<dyn Embedder> {
    let url = std::env::var("CORTEX_MD_EMBED_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("LOCAL_CONTEXT_EMBED_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });

    if let Some(base_url) = url {
        let api_key = std::env::var("CORTEX_MD_EMBED_KEY")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("LOCAL_CONTEXT_EMBED_KEY")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            });
        let model = std::env::var("CORTEX_MD_EMBED_MODEL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("LOCAL_CONTEXT_EMBED_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or_else(|| "text-embedding-3-small".to_string());

        Box::new(OpenAiCompatEmbedder::new(base_url, api_key, model))
    } else {
        Box::new(LocalHashEmbedder::new(256))
    }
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
