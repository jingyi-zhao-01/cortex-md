/**
 * Unified pure algorithmic orchestrator for cortex-md.
 * Pipeline: RRF fusion -> Domain Prior x ACT-R Activation -> MMR diversification -> MCKP tier budget optimization.
 * Zero external dependencies, deterministic Node.js ESM.
 */

import { performance } from 'node:perf_hooks';
import { estimateTokens, tokenizeForSimilarity } from './tokens.mjs';
import { reciprocalRankFusion } from './rrf.mjs';
import { DEFAULT_DOMAIN_WEIGHTS, computeDomainPrior, resolveDomain } from './domain.mjs';
import { DEFAULT_HALF_LIFE_DAYS, computeActivation } from './activation.mjs';
import { cosineSimilarity, jaccardSimilarity, selectMMR } from './mmr.mjs';
import {
  DEFAULT_TIER_GAIN,
  optimizeTierBudget,
  sequentialBaselineBudget,
} from './mckp.mjs';

export {
  estimateTokens,
  tokenizeForSimilarity,
  reciprocalRankFusion,
  DEFAULT_DOMAIN_WEIGHTS,
  computeDomainPrior,
  resolveDomain,
  DEFAULT_HALF_LIFE_DAYS,
  computeActivation,
  cosineSimilarity,
  jaccardSimilarity,
  selectMMR,
  DEFAULT_TIER_GAIN,
  optimizeTierBudget,
  sequentialBaselineBudget,
};

function getDoc(docsById, id) {
  if (!docsById) return undefined;
  if (docsById instanceof Map) return docsById.get(id);
  return Object.prototype.hasOwnProperty.call(docsById, id) ? docsById[id] : undefined;
}

/**
 * End-to-end pure ranking and budget-aware context assembly pipeline.
 *
 * @param {{
 *   bm25Hits?: Array<{ id: string, score: number }>,
 *   vectorHits?: Array<{ id: string, score: number }>,
 *   docsById: Map<string, object> | Record<string, object>,
 *   currentDomain?: string | null,
 *   relatedDomains?: string[],
 *   nowMs?: number,
 *   limit?: number,
 *   maxTokens?: number,
 *   lambda?: number,
 *   rrfK?: number,
 *   rrfWeights?: Record<string, number>,
 *   categoryCeilings?: Record<string, string>
 * }} params
 * @returns {{
 *   items: Array<{
 *     id: string,
 *     uri: string,
 *     domain: string,
 *     category: string,
 *     title: string,
 *     tier: string,
 *     text: string,
 *     tokens: number,
 *     utility: number,
 *     scores: { rrf: number, domainPrior: number, activation: number, final: number, mmr: number }
 *   }>,
 *   stats: {
 *     maxTokens: number,
 *     usedTokens: number,
 *     totalUtility: number,
 *     tierCounts: Record<string, number>,
 *     skippedCount: number,
 *     solver: string,
 *     fusedCount: number,
 *     mmrCount: number,
 *     selectedCount: number,
 *     elapsedMs: number
 *   }
 * }}
 */
export function rankAndAssemble({
  bm25Hits = [],
  vectorHits = [],
  docsById,
  currentDomain = null,
  relatedDomains = [],
  nowMs = Date.now(),
  limit = 12,
  maxTokens = 1600,
  lambda = 0.72,
  rrfK = 60,
  rrfWeights = { bm25: 1.0, vector: 1.0 },
  categoryCeilings = {},
} = {}) {
  const t0 = performance.now();

  // 1. Reciprocal Rank Fusion
  const fused = reciprocalRankFusion(
    { bm25: bm25Hits, vector: vectorHits },
    { k: rrfK, weights: rrfWeights }
  );

  // 2. Domain Prior x ACT-R Activation
  const scoredCandidates = [];
  for (const hit of fused) {
    const doc = getDoc(docsById, hit.id);
    if (!doc) continue;

    const domainRes = computeDomainPrior(doc.domain, currentDomain, { relatedDomains });
    const actRes = computeActivation(doc, { nowMs });
    const finalScore = hit.normalizedScore * domainRes.prior * actRes.multiplier;

    scoredCandidates.push({
      ...doc,
      score: finalScore,
      text: [doc.l0, doc.l1].filter(Boolean).join(' '),
      _scores: {
        rrf: hit.normalizedScore,
        domainPrior: domainRes.prior,
        activation: actRes.multiplier,
        final: finalScore,
      },
    });
  }

  // Deterministic pre-sort by final score descending, id ascending
  scoredCandidates.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 1e-12) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // 3. MMR diversification
  const mmrSelected = selectMMR(scoredCandidates, { limit, lambda });

  // 4. MCKP L0/L1/L2 tier budget optimization
  const budgetRes = optimizeTierBudget(mmrSelected, {
    maxTokens,
    categoryCeilings,
  });

  // 5. Assemble final output items
  const items = budgetRes.selected.map(({ candidate, tier, text, tokens, utility }) => ({
    id: candidate.id,
    uri: candidate.uri,
    domain: candidate.domain,
    category: candidate.category,
    title: candidate.title,
    tier,
    text,
    tokens,
    utility,
    scores: {
      rrf: candidate._scores.rrf,
      domainPrior: candidate._scores.domainPrior,
      activation: candidate._scores.activation,
      final: candidate._scores.final,
      mmr: candidate.mmrScore,
    },
  }));

  const elapsedMs = performance.now() - t0;

  return {
    items,
    stats: {
      ...budgetRes.stats,
      fusedCount: fused.length,
      mmrCount: mmrSelected.length,
      selectedCount: items.length,
      elapsedMs,
    },
  };
}
