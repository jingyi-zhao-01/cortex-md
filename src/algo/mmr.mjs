/**
 * Maximal Marginal Relevance (MMR) diversification with cosine and CJK+Latin Jaccard similarity.
 * Zero external dependencies, deterministic Node.js ESM.
 */

import { tokenizeForSimilarity } from './tokens.mjs';

/**
 * Compute cosine similarity between two numeric vectors (Float32Array or number[]).
 * Returns 0 for null, empty, mismatched lengths, or zero-norm vectors.
 *
 * @param {Float32Array | number[] | null | undefined} vecA
 * @param {Float32Array | number[] | null | undefined} vecB
 * @returns {number}
 */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  const len = vecA.length;
  if (len === 0 || len !== vecB.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }

  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, sim));
}

/**
 * Compute Jaccard similarity |A ∩ B| / |A ∪ B| between two Sets.
 * Returns 0 if either set is empty.
 *
 * @param {Set<string>} setA
 * @param {Set<string>} setB
 * @returns {number}
 */
export function jaccardSimilarity(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;

  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }

  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function hasValidEmbedding(c) {
  return (
    c &&
    c.embedding != null &&
    (Array.isArray(c.embedding) || ArrayBuffer.isView(c.embedding)) &&
    c.embedding.length > 0
  );
}

/**
 * Greedily select up to `limit` diverse, relevant candidates using Maximal Marginal Relevance.
 * Maximizes: lambda * normRel(d) - (1 - lambda) * max_{s in S} sim(d, s).
 *
 * @param {Array<{ id: string, score: number, text?: string, l0?: string, l1?: string, embedding?: Float32Array | number[] | null }>} candidates
 * @param {{
 *   limit?: number,
 *   lambda?: number,
 *   minRelevance?: number,
 *   similarityFn?: (a: any, b: any) => number
 * }} [options]
 * @returns {Array<object>}
 */
export function selectMMR(
  candidates,
  { limit = 10, lambda = 0.72, minRelevance = 0, similarityFn } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0 || limit <= 0) {
    return [];
  }

  const filtered = candidates.filter(
    (c) => c && typeof c.score === 'number' && Number.isFinite(c.score) && c.score >= minRelevance
  );
  if (filtered.length === 0) return [];

  // Compute normalized relevance in [0, 1]
  let maxScore = -Infinity;
  let minScore = Infinity;
  for (const c of filtered) {
    if (c.score > maxScore) maxScore = c.score;
    if (c.score < minScore) minScore = c.score;
  }

  const pool = filtered.map((candidate, idx) => {
    let normRel;
    if (maxScore === minScore) {
      normRel = maxScore > 0 ? 1 : 0;
    } else if (minScore >= 0 && maxScore > 0) {
      normRel = candidate.score / maxScore;
    } else {
      normRel = (candidate.score - minScore) / (maxScore - minScore);
    }

    const text =
      typeof candidate.text === 'string'
        ? candidate.text
        : [candidate.l0, candidate.l1].filter(Boolean).join(' ');

    return {
      idx,
      candidate,
      normRel,
      tokenSet: !similarityFn && !hasValidEmbedding(candidate) ? tokenizeForSimilarity(text) : null,
      text,
    };
  });

  const getTokenSet = (entry) => {
    if (!entry.tokenSet) {
      entry.tokenSet = tokenizeForSimilarity(entry.text);
    }
    return entry.tokenSet;
  };

  const computeSim = (a, b) => {
    if (typeof similarityFn === 'function') {
      return similarityFn(a.candidate, b.candidate);
    }
    if (
      hasValidEmbedding(a.candidate) &&
      hasValidEmbedding(b.candidate) &&
      a.candidate.embedding.length === b.candidate.embedding.length
    ) {
      return Math.max(0, cosineSimilarity(a.candidate.embedding, b.candidate.embedding));
    }
    return jaccardSimilarity(getTokenSet(a), getTokenSet(b));
  };

  const targetCount = Math.min(limit, pool.length);
  const selectedEntries = [];
  const selectedResults = [];
  const used = new Uint8Array(pool.length);

  // Track max similarity of each remaining item to the currently selected set
  const maxSims = new Float64Array(pool.length);

  for (let step = 0; step < targetCount; step++) {
    let bestIdx = -1;
    let bestMmr = -Infinity;
    let bestNormRel = -Infinity;
    let bestId = '';

    for (let i = 0; i < pool.length; i++) {
      if (used[i]) continue;
      const entry = pool[i];
      const maxSim = step === 0 ? 0 : maxSims[i];
      const mmrScore = lambda * entry.normRel - (1 - lambda) * maxSim;

      const id = String(entry.candidate.id ?? i);
      const isBetter =
        mmrScore > bestMmr + 1e-12 ||
        (Math.abs(mmrScore - bestMmr) <= 1e-12 &&
          (entry.normRel > bestNormRel + 1e-12 ||
            (Math.abs(entry.normRel - bestNormRel) <= 1e-12 && (bestIdx === -1 || id < bestId))));

      if (isBetter) {
        bestIdx = i;
        bestMmr = mmrScore;
        bestNormRel = entry.normRel;
        bestId = id;
      }
    }

    if (bestIdx === -1) break;

    used[bestIdx] = 1;
    const chosen = pool[bestIdx];
    const maxSimToSelected = step === 0 ? 0 : maxSims[bestIdx];

    selectedEntries.push(chosen);
    selectedResults.push({
      ...chosen.candidate,
      mmrScore: bestMmr,
      maxSimToSelected,
    });

    // Update maxSims for remaining candidates against the newly selected item
    for (let i = 0; i < pool.length; i++) {
      if (used[i]) continue;
      const sim = computeSim(pool[i], chosen);
      if (sim > maxSims[i]) {
        maxSims[i] = sim;
      }
    }
  }

  return selectedResults;
}
