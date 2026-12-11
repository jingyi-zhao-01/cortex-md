/**
 * Multiple-Choice Knapsack Problem (MCKP) solver for L0/L1/L2 context tier budget optimization,
 * plus a sequential floor-then-rank-upgrade baseline for comparative benchmarking.
 * Zero external dependencies, deterministic Node.js ESM.
 */

import { estimateTokens } from './tokens.mjs';

export const DEFAULT_TIER_GAIN = Object.freeze({
  uri: 0.20,
  l0: 0.55,
  l1: 0.85,
  l2: 1.00,
});

const TIER_ORDER = ['uri', 'l0', 'l1', 'l2'];

/**
 * Build non-dominated, deduplicated tier options for a single candidate.
 *
 * @param {object} candidate
 * @param {{
 *   tierGains: Record<string, number>,
 *   categoryCeilings: Record<string, string>,
 *   separatorTokens: number,
 *   allowSkip: boolean,
 *   maxTokens: number
 * }} config
 * @returns {Array<{ tier: string, text: string, tokens: number, utility: number }>}
 */
function buildCandidateOptions(
  candidate,
  { tierGains, categoryCeilings, separatorTokens, allowSkip, maxTokens }
) {
  const score = typeof candidate?.score === 'number' && Number.isFinite(candidate.score)
    ? Math.max(0, candidate.score)
    : 1.0;

  const category = typeof candidate?.category === 'string' ? candidate.category.toLowerCase() : '';
  const ceilingTier = categoryCeilings?.[category] ?? categoryCeilings?.[candidate?.category];
  const ceilingIdx = ceilingTier ? TIER_ORDER.indexOf(ceilingTier) : TIER_ORDER.length - 1;
  const maxTierIdx = ceilingIdx >= 0 ? ceilingIdx : TIER_ORDER.length - 1;

  const rawOptions = [];
  const seenTexts = new Set();

  for (let t = 0; t <= maxTierIdx; t++) {
    const tier = TIER_ORDER[t];
    let text = '';
    if (tier === 'uri') {
      text = candidate?.uri || candidate?.id || '';
    } else {
      text = typeof candidate?.[tier] === 'string' ? candidate[tier] : '';
    }

    const trimmed = text.trim();
    if (!trimmed) continue;

    // Deduplicate identical tier content (keep the lower tier so we don't pay for redundant upgrades)
    if (seenTexts.has(trimmed)) continue;
    seenTexts.add(trimmed);

    const baseTokens =
      candidate?.tokens && typeof candidate.tokens[tier] === 'number' && Number.isFinite(candidate.tokens[tier])
        ? Math.max(0, Math.round(candidate.tokens[tier]))
        : estimateTokens(trimmed);

    const totalTokens = baseTokens + Math.max(0, separatorTokens);
    if (totalTokens > maxTokens) continue;

    const gain = tierGains[tier] ?? DEFAULT_TIER_GAIN[tier] ?? 0;
    const utility = score * gain;

    rawOptions.push({
      tier,
      text: trimmed,
      tokens: totalTokens,
      utility,
    });
  }

  // Sort by tokens ascending, then utility descending
  rawOptions.sort((a, b) => a.tokens - b.tokens || b.utility - a.utility);

  // Dominance pruning: remove any option with >= tokens and <= utility than a previous option
  const pruned = [];
  for (const opt of rawOptions) {
    if (pruned.length === 0) {
      pruned.push(opt);
    } else {
      const prev = pruned[pruned.length - 1];
      if (opt.utility > prev.utility + 1e-12) {
        if (opt.tokens === prev.tokens) {
          pruned[pruned.length - 1] = opt;
        } else {
          pruned.push(opt);
        }
      }
    }
  }

  if (allowSkip || pruned.length === 0) {
    return [{ tier: 'skip', text: '', tokens: 0, utility: 0 }, ...pruned];
  }
  return pruned;
}

function finalizeResult(candidates, chosenOptions, maxTokens, solver) {
  const selected = [];
  const tierCounts = { uri: 0, l0: 0, l1: 0, l2: 0 };
  let usedTokens = 0;
  let totalUtility = 0;
  let skippedCount = 0;

  for (let i = 0; i < candidates.length; i++) {
    const opt = chosenOptions[i];
    if (!opt || opt.tier === 'skip') {
      skippedCount += 1;
      continue;
    }
    selected.push({
      candidate: candidates[i],
      tier: opt.tier,
      text: opt.text,
      tokens: opt.tokens,
      utility: opt.utility,
    });
    if (tierCounts[opt.tier] !== undefined) {
      tierCounts[opt.tier] += 1;
    }
    usedTokens += opt.tokens;
    totalUtility += opt.utility;
  }

  return {
    selected,
    stats: {
      maxTokens,
      usedTokens,
      totalUtility,
      tierCounts,
      skippedCount,
      solver,
    },
  };
}

/**
 * Optimize L0/L1/L2 tier selection under a strict token budget via MCKP.
 * Uses exact quantized DP when candidates.length * ceil(maxTokens / dpStep) <= 250_000,
 * and deterministic marginal-utility-per-token greedy fallback otherwise.
 *
 * @param {Array<object>} candidates
 * @param {{
 *   maxTokens?: number,
 *   tierGains?: Record<string, number>,
 *   categoryCeilings?: Record<string, string>,
 *   separatorTokens?: number,
 *   dpStep?: number,
 *   allowSkip?: boolean
 * }} [options]
 */
export function optimizeTierBudget(
  candidates,
  {
    maxTokens = 1600,
    tierGains = DEFAULT_TIER_GAIN,
    categoryCeilings = {},
    separatorTokens = 4,
    dpStep = 4,
    allowSkip = true,
  } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0 || maxTokens <= 0) {
    return {
      selected: [],
      stats: {
        maxTokens: Math.max(0, maxTokens),
        usedTokens: 0,
        totalUtility: 0,
        tierCounts: { uri: 0, l0: 0, l1: 0, l2: 0 },
        skippedCount: Array.isArray(candidates) ? candidates.length : 0,
        solver: 'dp',
      },
    };
  }

  const mergedGains = { ...DEFAULT_TIER_GAIN, ...tierGains };
  const optionGroups = candidates.map((c) =>
    buildCandidateOptions(c, {
      tierGains: mergedGains,
      categoryCeilings,
      separatorTokens,
      allowSkip,
      maxTokens,
    })
  );

  const effStep = Math.max(1, Math.min(dpStep, maxTokens));
  const B_q = Math.ceil(maxTokens / effStep);
  const capQ = Math.floor(maxTokens / effStep);

  // Use exact quantized DP when state space is bounded
  if (candidates.length * B_q <= 250_000) {
    const solveDP = (groups) => {
      const n = groups.length;
      const width = capQ + 1;
      let dp = new Float64Array(width);
      dp.fill(-Infinity);
      dp[0] = 0;

      /** @type {Int8Array[]} */
      const choice = new Array(n);

      for (let i = 0; i < n; i++) {
        const opts = groups[i];
        const nextDp = new Float64Array(width);
        nextDp.fill(-Infinity);
        const rowChoice = new Int8Array(width);
        rowChoice.fill(-1);

        const qWeights = opts.map((o) => (o.tokens === 0 ? 0 : Math.ceil(o.tokens / effStep)));

        for (let b = 0; b <= capQ; b++) {
          let bestVal = -Infinity;
          let bestOpt = -1;
          for (let o = 0; o < opts.length; o++) {
            const wq = qWeights[o];
            if (b < wq) continue;
            const prev = dp[b - wq];
            if (prev === -Infinity) continue;
            const val = prev + opts[o].utility;
            if (val > bestVal + 1e-12) {
              bestVal = val;
              bestOpt = o;
            }
          }
          nextDp[b] = bestVal;
          rowChoice[b] = bestOpt;
        }

        dp = nextDp;
        choice[i] = rowChoice;
      }

      // Find optimal capacity state (tie-break by smallest budget used)
      let bestB = -1;
      let bestUtil = -Infinity;
      for (let b = 0; b <= capQ; b++) {
        if (dp[b] > bestUtil + 1e-12) {
          bestUtil = dp[b];
          bestB = b;
        }
      }

      if (bestB === -1 || bestUtil === -Infinity) {
        return null;
      }

      const chosen = new Array(n);
      let remB = bestB;
      for (let i = n - 1; i >= 0; i--) {
        const optIdx = choice[i][remB];
        const opt = groups[i][optIdx];
        chosen[i] = opt;
        const wq = opt.tokens === 0 ? 0 : Math.ceil(opt.tokens / effStep);
        remB -= wq;
      }
      return chosen;
    };

    let chosen = solveDP(optionGroups);

    // If allowSkip=false made the problem infeasible under maxTokens, relax gracefully to allowSkip=true
    if (!chosen && !allowSkip) {
      const relaxedGroups = optionGroups.map((opts) =>
        opts[0]?.tier === 'skip'
          ? opts
          : [{ tier: 'skip', text: '', tokens: 0, utility: 0 }, ...opts]
      );
      chosen = solveDP(relaxedGroups);
    }

    if (chosen) {
      // Exact-token slack polish: quantization rounds up weights, so check if any marginal upgrade fits exact slack
      let used = chosen.reduce((s, o) => s + o.tokens, 0);
      let improved = true;
      while (improved) {
        improved = false;
        const rem = maxTokens - used;
        let bestI = -1;
        let bestOpt = null;
        let bestDensity = -Infinity;
        let bestDeltaU = -Infinity;

        for (let i = 0; i < optionGroups.length; i++) {
          const cur = chosen[i];
          for (const opt of optionGroups[i]) {
            const dTokens = opt.tokens - cur.tokens;
            const dUtil = opt.utility - cur.utility;
            if (dUtil <= 1e-12 || dTokens > rem) continue;
            const density = dUtil / Math.max(1, dTokens);
            if (
              density > bestDensity + 1e-12 ||
              (Math.abs(density - bestDensity) <= 1e-12 && dUtil > bestDeltaU + 1e-12)
            ) {
              bestDensity = density;
              bestDeltaU = dUtil;
              bestI = i;
              bestOpt = opt;
            }
          }
        }

        if (bestI !== -1 && bestOpt) {
          used += bestOpt.tokens - chosen[bestI].tokens;
          chosen[bestI] = bestOpt;
          improved = true;
        }
      }

      return finalizeResult(candidates, chosen, maxTokens, 'dp');
    }
  }

  // Deterministic marginal-utility-per-token greedy solver fallback for large budgets
  const chosenIdx = new Int32Array(optionGroups.length);
  let usedTokens = 0;

  for (let i = 0; i < optionGroups.length; i++) {
    const base = optionGroups[i][0];
    if (usedTokens + base.tokens <= maxTokens) {
      chosenIdx[i] = 0;
      usedTokens += base.tokens;
    } else {
      // Fallback to skip if even base option doesn't fit
      optionGroups[i] = [{ tier: 'skip', text: '', tokens: 0, utility: 0 }, ...optionGroups[i]];
      chosenIdx[i] = 0;
    }
  }

  while (true) {
    const remaining = maxTokens - usedTokens;
    let bestI = -1;
    let bestNextIdx = -1;
    let bestDensity = -Infinity;
    let bestDeltaUtil = -Infinity;

    for (let i = 0; i < optionGroups.length; i++) {
      const opts = optionGroups[i];
      const cur = opts[chosenIdx[i]];
      for (let j = chosenIdx[i] + 1; j < opts.length; j++) {
        const cand = opts[j];
        const deltaTokens = cand.tokens - cur.tokens;
        const deltaUtil = cand.utility - cur.utility;
        if (deltaUtil <= 1e-12 || deltaTokens > remaining) continue;
        const density = deltaUtil / Math.max(1, deltaTokens);
        if (
          density > bestDensity + 1e-12 ||
          (Math.abs(density - bestDensity) <= 1e-12 && deltaUtil > bestDeltaUtil + 1e-12)
        ) {
          bestDensity = density;
          bestDeltaUtil = deltaUtil;
          bestI = i;
          bestNextIdx = j;
        }
      }
    }

    if (bestI === -1) break;
    const prev = optionGroups[bestI][chosenIdx[bestI]];
    const next = optionGroups[bestI][bestNextIdx];
    usedTokens += next.tokens - prev.tokens;
    chosenIdx[bestI] = bestNextIdx;
  }

  const chosen = optionGroups.map((opts, i) => opts[chosenIdx[i]]);
  return finalizeResult(candidates, chosen, maxTokens, 'greedy');
}

/**
 * Sequential floor-then-rank-upgrade baseline (without token-density awareness).
 * 1. Floor pass: allocate each candidate in rank order its lowest available non-skip tier (preferring l0/uri) if it fits.
 * 2. Upgrade pass: upgrade candidates strictly in rank order as far as the remaining budget allows.
 *
 * @param {Array<object>} candidates
 * @param {{
 *   maxTokens?: number,
 *   tierGains?: Record<string, number>,
 *   categoryCeilings?: Record<string, string>,
 *   separatorTokens?: number
 * }} [options]
 */
export function sequentialBaselineBudget(
  candidates,
  {
    maxTokens = 1600,
    tierGains = DEFAULT_TIER_GAIN,
    categoryCeilings = {},
    separatorTokens = 4,
  } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0 || maxTokens <= 0) {
    return {
      selected: [],
      stats: {
        maxTokens: Math.max(0, maxTokens),
        usedTokens: 0,
        totalUtility: 0,
        tierCounts: { uri: 0, l0: 0, l1: 0, l2: 0 },
        skippedCount: Array.isArray(candidates) ? candidates.length : 0,
        solver: 'sequential-baseline',
      },
    };
  }

  const mergedGains = { ...DEFAULT_TIER_GAIN, ...tierGains };
  const optionGroups = candidates.map((c) =>
    buildCandidateOptions(c, {
      tierGains: mergedGains,
      categoryCeilings,
      separatorTokens,
      allowSkip: true,
      maxTokens,
    })
  );

  const chosen = optionGroups.map((opts) => opts[0]); // start at skip
  let usedTokens = 0;

  // Pass 1: floor allocation in rank order (prefer l0 if available, else lowest non-skip tier)
  for (let i = 0; i < optionGroups.length; i++) {
    const opts = optionGroups[i];
    if (opts.length <= 1) continue;
    const l0Opt = opts.find((o) => o.tier === 'l0');
    const floorOpt = l0Opt ?? opts[1];
    if (usedTokens + floorOpt.tokens <= maxTokens) {
      chosen[i] = floorOpt;
      usedTokens += floorOpt.tokens;
    } else if (opts[1] !== floorOpt && usedTokens + opts[1].tokens <= maxTokens) {
      chosen[i] = opts[1];
      usedTokens += opts[1].tokens;
    }
  }

  // Pass 2: upgrade strictly in rank order as high as remaining budget permits
  for (let i = 0; i < optionGroups.length; i++) {
    const opts = optionGroups[i];
    const cur = chosen[i];
    for (let j = opts.length - 1; j >= 1; j--) {
      const target = opts[j];
      if (target.utility <= cur.utility + 1e-12) continue;
      const delta = target.tokens - cur.tokens;
      if (usedTokens + delta <= maxTokens) {
        chosen[i] = target;
        usedTokens += delta;
        break;
      }
    }
  }

  return finalizeResult(candidates, chosen, maxTokens, 'sequential-baseline');
}
