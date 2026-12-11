/**
 * Pluggable embedding providers with zero-dependency local fallback.
 */

import { tokenizeText } from './tokenizer.mjs';

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

/**
 * Fast deterministic 32-bit FNV-1a hash with configurable seed.
 *
 * @param {string} str
 * @param {number} seed
 * @returns {number} unsigned 32-bit integer
 */
function hash32(str, seed = 2166136261) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * L2-normalize a Float32Array in place and return it.
 *
 * @param {Float32Array} vec
 * @returns {Float32Array}
 */
function normalizeInPlace(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  if (sumSq > 0) {
    const invNorm = 1 / Math.sqrt(sumSq);
    for (let i = 0; i < vec.length; i++) {
      vec[i] *= invNorm;
    }
  }
  return vec;
}

/**
 * Compute cosine similarity between two numeric vectors (Float32Array or Array).
 *
 * @param {Float32Array | number[] | null | undefined} vecA
 * @param {Float32Array | number[] | null | undefined} vecB
 * @returns {number}
 */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Deterministic, zero-dependency local feature-hashing embedder.
 * Projects CJK bigrams + unigrams + English/code tokens + ASCII character trigrams
 * into an L2-normalized Float32Array using signed count-sketch projection.
 */
export class LocalHashEmbedder {
  /**
   * @param {{ dims?: number, name?: string }} [options]
   */
  constructor({ dims = 256, name = 'local-hash-v1' } = {}) {
    this.dims = dims;
    this.name = name;
  }

  /**
   * @param {string} text
   * @returns {Float32Array}
   */
  embed(text) {
    const vec = new Float32Array(this.dims);
    if (!text || typeof text !== 'string') {
      return vec;
    }

    /** @type {Map<string, { count: number, weight: number }>} */
    const features = new Map();
    const recordFeature = (feat, weight) => {
      const existing = features.get(feat);
      if (existing) {
        existing.count += 1;
      } else {
        features.set(feat, { count: 1, weight });
      }
    };

    // 1. CJK unigrams + bigrams
    for (const match of text.matchAll(CJK_RUN_RE)) {
      const run = match[0];
      for (let i = 0; i < run.length; i++) {
        recordFeature(`c1:${run[i]}`, 1.0);
        if (i + 1 < run.length) {
          recordFeature(`c2:${run.slice(i, i + 2)}`, 2.4);
        }
      }
    }

    // 2. Normalized tokens (English, code identifiers, sub-tokens)
    const tokens = tokenizeText(text);
    for (const tok of tokens) {
      // Skip pure CJK tokens here since already weighted above
      if (/^[a-z0-9_]+$/.test(tok)) {
        recordFeature(`w:${tok}`, 2.0);
        if (tok.length >= 3) {
          const padded = `^${tok}$`;
          for (let i = 0; i <= padded.length - 3; i++) {
            recordFeature(`t3:${padded.slice(i, i + 3)}`, 0.4);
          }
        }
      }
    }

    // Sublinear TF weighting (1 + log(tf)) prevents repetitive body text from
    // drowning out high-signal title/abstract/CJK terms.
    for (const [feat, info] of features.entries()) {
      const h1 = hash32(feat, 2166136261);
      const h2 = hash32(feat, 0x9e3779b9);
      const idx = h1 % this.dims;
      const sign = (h2 & 1) === 0 ? 1 : -1;
      const tfWeight = (1 + Math.log(info.count)) * info.weight;
      vec[idx] += sign * tfWeight;
    }

    return normalizeInPlace(vec);
  }

  /**
   * @param {string[]} texts
   * @returns {Float32Array[]}
   */
  embedBatch(texts) {
    return texts.map((t) => this.embed(t));
  }
}

/**
 * OpenAI-compatible HTTP embeddings provider (OpenAI / OpenRouter / Ollama)
 * with timeout and automatic fallback to LocalHashEmbedder on failure.
 */
export class OpenAICompatEmbedder {
  /**
   * @param {{
   *   baseUrl: string,
   *   apiKey?: string,
   *   model?: string,
   *   dims?: number,
   *   timeoutMs?: number,
   *   fallback?: LocalHashEmbedder
   * }} options
   */
  constructor({
    baseUrl,
    apiKey = '',
    model = 'text-embedding-3-small',
    dims = 256,
    timeoutMs = 10000,
    fallback = null,
  } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.dims = dims;
    this.timeoutMs = timeoutMs;
    this.name = `openai-compat:${model}`;
    this.fallback = fallback || new LocalHashEmbedder({ dims });
  }

  /**
   * @param {string} text
   * @returns {Promise<Float32Array>}
   */
  async embed(text) {
    const [vec] = await this.embedBatch([text]);
    return vec;
  }

  /**
   * @param {string[]} texts
   * @returns {Promise<Float32Array[]>}
   */
  async embedBatch(texts) {
    if (!Array.isArray(texts) || texts.length === 0) {
      return [];
    }
    if (!this.baseUrl) {
      return this.fallback.embedBatch(texts);
    }

    try {
      const headers = { 'content-type': 'application/json' };
      if (this.apiKey) {
        headers.authorization = `Bearer ${this.apiKey}`;
      }

      const res = await fetch(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model,
          input: texts.map((t) => (typeof t === 'string' && t.length > 0 ? t : ' ')),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        throw new Error(`Embeddings HTTP ${res.status}`);
      }

      const payload = await res.json();
      if (!payload || !Array.isArray(payload.data) || payload.data.length !== texts.length) {
        throw new Error('Invalid embeddings response shape');
      }

      const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors = sorted.map((item) => {
        const arr = Float32Array.from(item.embedding);
        if (arr.length > 0) {
          this.dims = arr.length;
        }
        return normalizeInPlace(arr);
      });
      return vectors;
    } catch {
      return this.fallback.embedBatch(texts);
    }
  }
}

/**
 * Create an embedder from options or environment variables.
 * Uses OpenAICompatEmbedder if CORTEX_MD_EMBED_URL / LOCAL_CONTEXT_EMBED_URL (or options.baseUrl) is set,
 * otherwise returns LocalHashEmbedder.
 *
 * @param {{ baseUrl?: string, apiKey?: string, model?: string, dims?: number, timeoutMs?: number }} [options]
 */
export function createEmbedder(options = {}) {
  const baseUrl =
    options.baseUrl ?? process.env.CORTEX_MD_EMBED_URL ?? process.env.LOCAL_CONTEXT_EMBED_URL ?? '';
  if (baseUrl) {
    return new OpenAICompatEmbedder({
      baseUrl,
      apiKey:
        options.apiKey ?? process.env.CORTEX_MD_EMBED_KEY ?? process.env.LOCAL_CONTEXT_EMBED_KEY ?? '',
      model:
        options.model ??
        process.env.CORTEX_MD_EMBED_MODEL ??
        process.env.LOCAL_CONTEXT_EMBED_MODEL ??
        'text-embedding-3-small',
      dims: options.dims ?? 256,
      timeoutMs: options.timeoutMs ?? 10000,
    });
  }
  return new LocalHashEmbedder({ dims: options.dims ?? 256 });
}
