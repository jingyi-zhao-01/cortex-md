import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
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
  rankAndAssemble,
} from '../src/algo/index.mjs';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const NOW = Date.UTC(2026, 11, 11, 8, 0, 0);

describe('tokens.mjs', () => {
  it('estimateTokens handles empty, Latin/code, CJK, and mixed strings', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('   \n\t '), 0);
    assert.equal(estimateTokens(null), 0);

    // Latin/code ~4 chars/token
    const latin = 'const maxTokenBudget = 1600;'; // 28 chars -> ~7 tokens
    const latinToks = estimateTokens(latin);
    assert.ok(Number.isInteger(latinToks) && latinToks >= 5 && latinToks <= 10);

    // CJK ~1.4 chars/token (~0.71 tokens/char)
    const cjk = '这是一个用于测试中文令牌估算器的句子'; // 17 CJK chars -> ~13 tokens
    const cjkToks = estimateTokens(cjk);
    assert.ok(Number.isInteger(cjkToks) && cjkToks >= 10 && cjkToks <= 17);

    // CJK should yield higher tokens-per-char than Latin of same character length
    const latin17 = 'abcdefghijklmnopq'; // 17 chars -> ~5 tokens
    assert.ok(cjkToks > estimateTokens(latin17));
  });

  it('tokenizeForSimilarity splits camelCase, snake_case, and extracts CJK bigrams', () => {
    const tokens = tokenizeForSimilarity('getUserProfile max_token_budget 内存检索优化');
    assert.ok(tokens.has('getuserprofile'));
    assert.ok(tokens.has('get'));
    assert.ok(tokens.has('user'));
    assert.ok(tokens.has('profile'));
    assert.ok(tokens.has('max_token_budget'));
    assert.ok(tokens.has('max'));
    assert.ok(tokens.has('token'));
    assert.ok(tokens.has('budget'));
    assert.ok(tokens.has('内存'));
    assert.ok(tokens.has('存检'));
    assert.ok(tokens.has('检索'));
    assert.ok(tokens.has('索优'));
    assert.ok(tokens.has('优化'));
  });
});

describe('rrf.mjs', () => {
  it('combines bm25 and vector lists with consensus boost and normalizedScore in (0, 1]', () => {
    const fused = reciprocalRankFusion({
      bm25: [
        { id: 'docA', score: 10 },
        { id: 'docB', score: 8 },
        { id: 'docC', score: 5 },
      ],
      vector: [
        { id: 'docB', score: 0.95 },
        { id: 'docC', score: 0.88 },
        { id: 'docD', score: 0.80 },
      ],
    });

    // docB is rank 2 in bm25 + rank 1 in vector -> highest RRF score
    assert.equal(fused[0].id, 'docB');
    assert.equal(fused[0].normalizedScore, 1.0);
    assert.deepEqual(fused[0].ranks, { bm25: 2, vector: 1 });
    assert.deepEqual(fused[0].rawScores, { bm25: 8, vector: 0.95 });

    for (const item of fused) {
      assert.ok(item.normalizedScore > 0 && item.normalizedScore <= 1.0);
    }
  });

  it('respects custom weights and sorts unsorted input lists', () => {
    const fused = reciprocalRankFusion(
      {
        bm25: [
          { id: 'a', score: 1 },
          { id: 'b', score: 9 },
        ],
        vector: [{ id: 'a', score: 0.99 }],
      },
      { k: 60, weights: { bm25: 2.0, vector: 0.5 } }
    );

    // b is rank 1 in bm25: 2.0 / 61 = 0.032786...
    // a is rank 2 in bm25 + rank 1 in vector: 2.0/62 + 0.5/61 = 0.04045...
    assert.equal(fused[0].id, 'a');
    assert.equal(fused[1].id, 'b');
    assert.equal(fused[1].ranks.bm25, 1);
  });

  it('supports single-list fallback and deterministic tie-breaking', () => {
    const single = reciprocalRankFusion({
      bm25: [
        { id: 'only1', score: 5.0 },
        { id: 'only2', score: 3.0 },
      ],
      vector: [],
    });
    assert.equal(single.length, 2);
    assert.equal(single[0].id, 'only1');
    assert.equal(single[0].normalizedScore, 1.0);

    // Exact tie: docZ rank 1 in bm25, docA rank 1 in vector (equal weights) -> lexicographical id wins
    const tied = reciprocalRankFusion({
      bm25: [{ id: 'docZ', score: 10 }],
      vector: [{ id: 'docA', score: 10 }],
    });
    assert.equal(tied[0].id, 'docA');
    assert.equal(tied[1].id, 'docZ');
    assert.equal(tied[0].rrfScore, tied[1].rrfScore);
  });
});

describe('domain.mjs', () => {
  it('computes domain priors with and without currentDomain', () => {
    assert.deepEqual(computeDomainPrior('backend', 'backend'), {
      prior: DEFAULT_DOMAIN_WEIGHTS.current,
      relation: 'current',
    });
    assert.deepEqual(
      computeDomainPrior('frontend', 'backend', { relatedDomains: ['frontend'] }),
      { prior: DEFAULT_DOMAIN_WEIGHTS.related, relation: 'related' }
    );
    assert.deepEqual(computeDomainPrior('global', 'backend'), {
      prior: DEFAULT_DOMAIN_WEIGHTS.global,
      relation: 'global',
    });
    assert.deepEqual(computeDomainPrior('unrelated', 'backend'), {
      prior: DEFAULT_DOMAIN_WEIGHTS.other,
      relation: 'other',
    });

    // No currentDomain
    assert.deepEqual(computeDomainPrior('global', null), { prior: 1.0, relation: 'global' });
    assert.deepEqual(computeDomainPrior('frontend', null), { prior: 0.85, relation: 'other' });
  });

  it('resolves domains by priority: explicit > repo > bot > group > cwd > default', () => {
    const aliasesConfig = {
      aliases: {
        backend: {
          repos: ['acme/backend', 'api-core'],
          bots: ['api-bot'],
          groups: ['platform-team'],
          cwdPrefixes: ['/workspace/projects/backend'],
          related: ['frontend', 'ops'],
        },
        frontend: {
          repos: ['acme/frontend'],
          cwdPrefixes: ['/workspace/projects'],
          related: ['backend'],
        },
      },
    };

    // Explicit domain wins and populates relatedDomains
    assert.deepEqual(
      resolveDomain({ domain: 'backend', repo: 'acme/frontend' }, aliasesConfig),
      {
        domain: 'backend',
        relatedDomains: ['frontend', 'ops'],
        source: 'explicit',
      }
    );

    // Repo match
    assert.deepEqual(resolveDomain({ repo: 'backend' }, aliasesConfig), {
      domain: 'backend',
      relatedDomains: ['frontend', 'ops'],
      source: 'repo',
    });

    // Bot match
    assert.deepEqual(resolveDomain({ bot: 'api-bot' }, aliasesConfig), {
      domain: 'backend',
      relatedDomains: ['frontend', 'ops'],
      source: 'bot',
    });

    // Group match
    assert.deepEqual(resolveDomain({ group: 'platform-team' }, aliasesConfig), {
      domain: 'backend',
      relatedDomains: ['frontend', 'ops'],
      source: 'group',
    });

    // CWD longest prefix match beats shorter parent prefix
    assert.deepEqual(
      resolveDomain({ cwd: '/workspace/projects/backend/src' }, aliasesConfig),
      {
        domain: 'backend',
        relatedDomains: ['frontend', 'ops'],
        source: 'cwd',
      }
    );

    // Fallback default
    assert.deepEqual(resolveDomain({ cwd: '/tmp/unknown' }, aliasesConfig), {
      domain: 'global',
      relatedDomains: [],
      source: 'default',
    });
  });
});

describe('activation.mjs', () => {
  it('decays event much faster than preference', () => {
    const age30d = NOW - 30 * DAY_MS;
    const pref = computeActivation(
      { category: 'preference', updatedAtMs: age30d, accesses: [] },
      { nowMs: NOW }
    );
    const ev = computeActivation(
      { category: 'event', updatedAtMs: age30d, accesses: [] },
      { nowMs: NOW }
    );

    assert.ok(DEFAULT_HALF_LIFE_DAYS.preference > DEFAULT_HALF_LIFE_DAYS.event);
    assert.ok(pref.recencyScore > 0.85, `expected pref recency > 0.85, got ${pref.recencyScore}`);
    assert.ok(ev.recencyScore < 0.30, `expected event recency < 0.30, got ${ev.recencyScore}`);
    assert.ok(pref.multiplier > ev.multiplier);
  });

  it('reinforces documents with L2 read events via ACT-R base-level activation', () => {
    const baseDoc = { category: 'architecture', updatedAtMs: NOW - 60 * DAY_MS, accesses: [] };
    const readDoc = {
      ...baseDoc,
      accesses: [
        { eventType: 'read', tsMs: NOW - 2 * HOUR_MS },
        { eventType: 'read', tsMs: NOW - 24 * HOUR_MS },
        { eventType: 'read', tsMs: NOW - 72 * HOUR_MS },
      ],
    };

    const baseRes = computeActivation(baseDoc, { nowMs: NOW });
    const readRes = computeActivation(readDoc, { nowMs: NOW });

    assert.equal(readRes.readCount, 3);
    assert.ok(readRes.reinforcement > 0);
    assert.ok(readRes.multiplier > baseRes.multiplier);
  });

  it('gently penalizes repeated unclicked L0 exposures without exceeding bounds', () => {
    const fresh = computeActivation(
      { category: 'experience', updatedAtMs: NOW, accesses: [] },
      { nowMs: NOW }
    );
    const noisy = computeActivation(
      {
        category: 'experience',
        updatedAtMs: NOW,
        accesses: Array.from({ length: 12 }, (_, i) => ({
          eventType: 'expose',
          tsMs: NOW - (i + 1) * HOUR_MS,
        })),
      },
      { nowMs: NOW }
    );
    const engaged = computeActivation(
      {
        category: 'experience',
        updatedAtMs: NOW,
        accesses: [
          ...Array.from({ length: 5 }, (_, i) => ({ eventType: 'expose', tsMs: NOW - i * HOUR_MS })),
          ...Array.from({ length: 5 }, (_, i) => ({ eventType: 'read', tsMs: NOW - i * HOUR_MS })),
        ],
      },
      { nowMs: NOW }
    );

    assert.equal(fresh.multiplier, 1.0);
    assert.equal(noisy.exposeCount, 12);
    assert.equal(noisy.readCount, 0);
    assert.ok(noisy.exposureFatigue > 0);
    assert.ok(noisy.multiplier < fresh.multiplier);
    assert.ok(noisy.multiplier >= 0.25);

    // High drill-down ratio cancels exposure fatigue and boosts via read reinforcement
    assert.equal(engaged.exposureFatigue, 0);
    assert.ok(engaged.multiplier > fresh.multiplier);
    assert.ok(engaged.multiplier <= 1.6);
  });
});

describe('mmr.mjs', () => {
  it('computes cosineSimilarity and jaccardSimilarity accurately', () => {
    assert.equal(cosineSimilarity([1, 0, 0], [1, 0, 0]), 1);
    assert.equal(cosineSimilarity([1, 0, 0], [0, 1, 0]), 0);
    assert.ok(Math.abs(cosineSimilarity(new Float32Array([1, 2]), new Float32Array([2, 4])) - 1) < 1e-12);
    assert.equal(cosineSimilarity([], []), 0);

    assert.equal(jaccardSimilarity(new Set(['a', 'b']), new Set(['a', 'b'])), 1);
    assert.equal(jaccardSimilarity(new Set(['a', 'b']), new Set(['b', 'c'])), 1 / 3);
    assert.equal(jaccardSimilarity(new Set(), new Set(['a'])), 0);
  });

  it('demotes near-duplicate English and CJK memories in favor of distinct relevant ones', () => {
    const candidates = [
      {
        id: 'en-1',
        score: 1.0,
        text: 'SQLite WAL mode improves concurrent read performance for local context indexing',
      },
      {
        id: 'en-dup',
        score: 0.98,
        text: 'SQLite WAL mode improves concurrent read performance for local context indexing fast',
      },
      {
        id: 'cjk-1',
        score: 0.92,
        text: '策略回测引擎使用向量化内存列存储加速历史行情计算与因子评估',
      },
      {
        id: 'cjk-dup',
        score: 0.91,
        text: '策略回测引擎使用向量化内存列存储加速历史行情计算与因子评估模块',
      },
      {
        id: 'distinct-en',
        score: 0.85,
        text: 'Deploy pipeline requires deterministic lockfile checks before container build',
      },
    ];

    const selected = selectMMR(candidates, { limit: 3, lambda: 0.65 });
    const ids = selected.map((s) => s.id);

    assert.equal(ids[0], 'en-1');
    assert.ok(ids.includes('cjk-1'), `expected cjk-1 in top 3, got ${ids}`);
    assert.ok(ids.includes('distinct-en'), `expected distinct-en in top 3, got ${ids}`);
    assert.ok(!ids.includes('en-dup'), `near-duplicate en-dup should be demoted, got ${ids}`);
    assert.ok(!ids.includes('cjk-dup'), `near-duplicate cjk-dup should be demoted, got ${ids}`);
  });

  it('uses cosine similarity when embeddings are present', () => {
    const candidates = [
      { id: 'v1', score: 1.0, embedding: new Float32Array([1, 0, 0]), text: 'alpha' },
      { id: 'v2-dup', score: 0.97, embedding: new Float32Array([0.99, 0.1, 0]), text: 'completely different words' },
      { id: 'v3-orth', score: 0.88, embedding: new Float32Array([0, 1, 0]), text: 'alpha' },
    ];

    const selected = selectMMR(candidates, { limit: 2, lambda: 0.6 });
    assert.deepEqual(
      selected.map((s) => s.id),
      ['v1', 'v3-orth']
    );
  });
});

describe('mckp.mjs', () => {
  it('strictly respects maxTokens and deduplicates empty/identical tiers', () => {
    const candidates = [
      {
        id: 'doc-1',
        uri: 'ctx://global/doc-1.md',
        category: 'architecture',
        score: 1.0,
        l0: 'Short summary',
        l1: 'Short summary', // identical to l0 -> should be pruned
        l2: '', // empty -> should be pruned
      },
      {
        id: 'doc-2',
        uri: 'ctx://global/doc-2.md',
        category: 'event',
        score: 0.9,
        l0: 'Event summary',
        l1: 'Event overview with extra context details',
        l2: 'Very long event details '.repeat(50),
      },
    ];

    const res = optimizeTierBudget(candidates, {
      maxTokens: 60,
      categoryCeilings: { event: 'l1' },
    });

    assert.ok(res.stats.usedTokens <= 60);
    const d1 = res.selected.find((x) => x.candidate.id === 'doc-1');
    const d2 = res.selected.find((x) => x.candidate.id === 'doc-2');
    assert.ok(d1 && (d1.tier === 'l0' || d1.tier === 'uri'));
    assert.notEqual(d1.tier, 'l1'); // deduplicated
    if (d2) {
      assert.notEqual(d2.tier, 'l2'); // category ceiling respected
    }
  });

  it('outperforms sequentialBaselineBudget in total utility and token density on mixed short+verbose corpus', () => {
    // Realistic corpus: top-2 items have huge verbose L2 docs, while ranks 3..12 are concise high-signal memories
    const corpus = [
      {
        id: 'verbose-top-1',
        uri: 'ctx://domains/st/verbose1.md',
        category: 'architecture',
        score: 1.0,
        l0: 'Core backtester architecture uses columnar ring buffers.',
        l1: 'Core backtester architecture uses columnar ring buffers for tick replay and zero-copy order book snapshots.',
        l2: 'Detailed specification of every ring buffer struct and memory alignment rule. '.repeat(14),
      },
      {
        id: 'verbose-top-2',
        uri: 'ctx://domains/st/verbose2.md',
        category: 'architecture',
        score: 0.95,
        l0: 'Execution simulator models partial fills and queue priority.',
        l1: 'Execution simulator models partial fills, queue priority, latency jitter, and exchange fee tiers.',
        l2: 'Exhaustive queue-priority transition matrix and historical calibration notes. '.repeat(13),
      },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `concise-${idx + 1}`,
        uri: `ctx://domains/st/concise-${idx + 1}.md`,
        category: 'decision',
        score: 0.88 - idx * 0.03,
        l0: `Decision ${idx + 1}: keep deterministic seed fixed for reproducible fills.`,
        l1: `Decision ${idx + 1}: keep deterministic seed fixed for reproducible fills; validate slippage bounds in CI.`,
        l2: `Decision ${idx + 1}: keep deterministic seed fixed for reproducible fills; validate slippage bounds in CI and log seed hash per run.`,
      })),
    ];

    const maxTokens = 500;
    const mckp = optimizeTierBudget(corpus, { maxTokens, tierGains: DEFAULT_TIER_GAIN });
    const baseline = sequentialBaselineBudget(corpus, { maxTokens, tierGains: DEFAULT_TIER_GAIN });

    assert.equal(mckp.stats.solver, 'dp');
    assert.ok(mckp.stats.usedTokens <= maxTokens);
    assert.ok(baseline.stats.usedTokens <= maxTokens);

    const mckpDensity = mckp.stats.totalUtility / Math.max(1, mckp.stats.usedTokens);
    const baseDensity = baseline.stats.totalUtility / Math.max(1, baseline.stats.usedTokens);

    assert.ok(
      mckp.stats.totalUtility > baseline.stats.totalUtility,
      `MCKP utility (${mckp.stats.totalUtility.toFixed(3)}) should beat baseline (${baseline.stats.totalUtility.toFixed(3)})`
    );
    assert.ok(
      mckpDensity > baseDensity,
      `MCKP density (${mckpDensity.toFixed(5)}) should beat baseline (${baseDensity.toFixed(5)})`
    );
  });

  it('uses deterministic greedy fallback when DP state space exceeds threshold', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({
      id: `doc-${i}`,
      uri: `ctx://global/doc-${i}.md`,
      category: 'entity',
      score: 1 - i * 0.005,
      l0: `Short abstract for item ${i}`,
      l1: `Medium overview for item ${i} with additional details`,
      l2: `Full body for item ${i} `.repeat(15),
    }));

    // 80 * ceil(20000 / 1) = 1_600_000 > 250_000 => greedy fallback
    const res = optimizeTierBudget(many, { maxTokens: 20_000, dpStep: 1 });
    assert.equal(res.stats.solver, 'greedy');
    assert.ok(res.stats.usedTokens <= 20_000);
    assert.ok(res.selected.length > 0);
  });
});

describe('index.mjs (rankAndAssemble end-to-end & latency)', () => {
  it('runs full pipeline end-to-end under 10ms on 30 candidates', () => {
    const docsById = new Map();
    const bm25Hits = [];
    const vectorHits = [];

    const categories = ['preference', 'architecture', 'entity', 'decision', 'experience', 'event'];
    const domains = ['backend', 'frontend', 'global', 'ops'];

    for (let i = 0; i < 30; i++) {
      const id = `domains/${domains[i % domains.length]}/doc-${i}.md`;
      const doc = {
        id,
        uri: `ctx://${id}`,
        domain: domains[i % domains.length],
        category: categories[i % categories.length],
        title: `Document ${i}`,
        l0: `Abstract ${i}: context note about module_${i} and 记忆检索系统`,
        l1: `Overview ${i}: explains how module_${i} integrates with worker queues and cache buffers`,
        l2: `Full details for document ${i} covering architecture, edge cases, and metrics. `.repeat(
          4 + (i % 6)
        ),
        createdAtMs: NOW - (i + 5) * DAY_MS,
        updatedAtMs: NOW - i * 3 * DAY_MS,
        accesses:
          i % 3 === 0
            ? [{ eventType: 'read', tsMs: NOW - 4 * HOUR_MS }]
            : [{ eventType: 'expose', tsMs: NOW - 2 * HOUR_MS }],
      };
      docsById.set(id, doc);
      bm25Hits.push({ id, score: 30 - i });
      vectorHits.push({ id, score: 0.99 - ((i * 7) % 30) * 0.02 });
    }

    // Warmup JIT once
    rankAndAssemble({
      bm25Hits,
      vectorHits,
      docsById,
      currentDomain: 'backend',
      relatedDomains: ['frontend'],
      nowMs: NOW,
      limit: 12,
      maxTokens: 1600,
    });

    const t0 = performance.now();
    const result = rankAndAssemble({
      bm25Hits,
      vectorHits,
      docsById,
      currentDomain: 'backend',
      relatedDomains: ['frontend'],
      nowMs: NOW,
      limit: 12,
      maxTokens: 1600,
    });
    const elapsed = performance.now() - t0;

    assert.ok(result.items.length > 0 && result.items.length <= 12);
    assert.ok(result.stats.usedTokens <= 1600);
    assert.equal(result.stats.fusedCount, 30);

    for (const item of result.items) {
      assert.ok(typeof item.id === 'string');
      assert.ok(typeof item.uri === 'string');
      assert.ok(['uri', 'l0', 'l1', 'l2'].includes(item.tier));
      assert.ok(typeof item.scores.rrf === 'number');
      assert.ok(typeof item.scores.domainPrior === 'number');
      assert.ok(typeof item.scores.activation === 'number');
      assert.ok(typeof item.scores.final === 'number');
      assert.ok(typeof item.scores.mmr === 'number');
    }

    assert.ok(elapsed < 10, `Expected < 10ms on 30 candidates, got ${elapsed.toFixed(2)}ms`);
  });
});
