import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';

import {
  ContextDatabase,
  ContextStore,
  LocalHashEmbedder,
  OpenAICompatEmbedder,
  cosineSimilarity,
  createEmbedder,
  estimateTokens,
  listInboxNotes,
  parseMemoryMarkdown,
  prepareFtsQuery,
  prepareFtsText,
  promoteInboxNote,
  renderDomainIndex,
  renderMemoryMarkdown,
  writeInboxNote,
} from '../src/store/index.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-md-store-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tokenizer', () => {
  it('generates overlapping CJK bigrams and handles 1-char CJK runs', () => {
    const fts = prepareFtsText('量化期权定价算法');
    assert.ok(fts.includes('量化'));
    assert.ok(fts.includes('期权'));
    assert.ok(fts.includes('定价'));
    assert.ok(fts.includes('算法'));

    const single = prepareFtsText('中 test 文');
    assert.ok(single.includes('中'));
    assert.ok(single.includes('test'));
    assert.ok(single.includes('文'));
  });

  it('splits camelCase and snake_case identifiers while preserving originals', () => {
    const fts = prepareFtsText('getUserProfile max_retry_count XMLHttpRequest');
    const tokens = new Set(fts.split(/\s+/));
    assert.ok(tokens.has('getuserprofile'));
    assert.ok(tokens.has('get'));
    assert.ok(tokens.has('user'));
    assert.ok(tokens.has('profile'));
    assert.ok(tokens.has('max_retry_count'));
    assert.ok(tokens.has('max'));
    assert.ok(tokens.has('retry'));
    assert.ok(tokens.has('count'));
    assert.ok(tokens.has('xmlhttprequest'));
    assert.ok(tokens.has('xml'));
    assert.ok(tokens.has('http'));
    assert.ok(tokens.has('request'));
  });

  it('builds safe FTS5 queries from punctuation, operators, and symbols', () => {
    const hostile = [
      'foo:bar/baz -not *wild* "unclosed quote',
      'AND OR NOT NEAR (test) ^caret',
      '算法: "期权" -波动率*',
      '!!! ??? --- :::',
      '',
    ];

    const db = new ContextDatabase(':memory:');
    try {
      for (const q of hostile) {
        const ftsQ = prepareFtsQuery(q);
        // Should never throw when executed against FTS5
        const results = db.searchBM25(q);
        assert.ok(Array.isArray(results));
        if (q.trim() === '' || /^[^A-Za-z0-9\u4e00-\u9fff]+$/.test(q)) {
          assert.equal(ftsQ, '');
        }
      }
    } finally {
      db.close();
    }
  });

  it('estimates tokens with CJK awareness', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('   '), 0);
    const enTokens = estimateTokens('hello world testing token estimation');
    const zhTokens = estimateTokens('这是一个用于测试中文令牌数量估算的句子');
    assert.ok(enTokens > 0 && enTokens < 20);
    assert.ok(zhTokens >= 10 && zhTokens <= 25);
  });
});

describe('markdown parser and renderer', () => {
  it('parses frontmatter + Overview/Details sections and round-trips cleanly', () => {
    const createdMs = Date.parse('2026-05-01T10:00:00.000Z');
    const updatedMs = Date.parse('2026-05-02T12:30:00.000Z');
    const original = {
      id: 'domains/backend/arch.md',
      domain: 'backend',
      category: 'architecture',
      title: 'Worker Engine: Event Loop',
      l0: 'Event-driven worker engine using deterministic task replay.',
      l1: 'The worker engine processes events sequentially through lifecycle hooks.',
      l2: 'Detailed architecture:\n- TaskQueue scheduler\n- Retry policy\n- Metrics tracker',
      tags: ['worker', 'event-loop', '检索算法'],
      createdAtMs: createdMs,
      updatedAtMs: updatedMs,
    };

    const rendered = renderMemoryMarkdown(original);
    const parsed = parseMemoryMarkdown(rendered, { relPath: original.id });

    assert.equal(parsed.id, original.id);
    assert.equal(parsed.uri, `ctx://${original.id}`);
    assert.equal(parsed.domain, original.domain);
    assert.equal(parsed.category, original.category);
    assert.equal(parsed.title, original.title);
    assert.equal(parsed.l0, original.l0);
    assert.equal(parsed.l1, original.l1);
    assert.equal(parsed.l2, original.l2);
    assert.deepEqual(parsed.tags, original.tags);
    assert.equal(parsed.createdAtMs, createdMs);
    assert.equal(parsed.updatedAtMs, updatedMs);
    assert.equal(parsed.embedding, null);
    assert.match(parsed.contentHash, /^[0-9a-f]{64}$/);
    assert.ok(parsed.tokens.uri > 0);
    assert.ok(parsed.tokens.l0 > 0);
    assert.ok(parsed.tokens.l1 > 0);
    assert.ok(parsed.tokens.l2 > 0);
  });

  it('supports multi-line YAML tag lists', () => {
    const raw = `---
title: Multi-line Tags
category: decision
tags:
  - alpha
  - beta-gamma
---

## Overview
Short summary.

## Details
Full details here.
`;
    const parsed = parseMemoryMarkdown(raw, { relPath: 'domains/trading/decision.md' });
    assert.equal(parsed.domain, 'trading');
    assert.equal(parsed.category, 'decision');
    assert.deepEqual(parsed.tags, ['alpha', 'beta-gamma']);
  });

  it('falls back gracefully for plain Markdown files without frontmatter or sections', () => {
    const plain = `# SQLite WAL Notes

SQLite WAL mode allows concurrent readers alongside a single writer. This improves latency for multi-agent setups significantly.

More details about busy_timeout and checkpointing behavior.
`;
    const parsed = parseMemoryMarkdown(plain, {
      relPath: 'global/sqlite-wal.md',
      mtimeMs: 1700000000000,
    });
    assert.equal(parsed.id, 'global/sqlite-wal.md');
    assert.equal(parsed.uri, 'ctx://global/sqlite-wal.md');
    assert.equal(parsed.domain, 'global');
    assert.equal(parsed.title, 'SQLite WAL Notes');
    assert.ok(parsed.l0.length > 0 && parsed.l0.length <= 180);
    assert.ok(parsed.l0.includes('SQLite WAL mode'));
    assert.ok(parsed.l1.length > 0 && parsed.l1.length <= 500);
    assert.ok(parsed.l2.includes('More details about busy_timeout'));
    assert.equal(parsed.createdAtMs, 1700000000000);
  });

  it('derives title from filename when plain Markdown has no H1', () => {
    const parsed = parseMemoryMarkdown('Just a quick note without heading.', {
      relPath: 'domains/ops/deploy-checklist.md',
    });
    assert.equal(parsed.domain, 'ops');
    assert.equal(parsed.title, 'deploy checklist');
  });

  it('renders clean compact domain INDEX.md', () => {
    const idx = renderDomainIndex('trading', [
      {
        id: 'domains/trading/b.md',
        uri: 'ctx://domains/trading/b.md',
        category: 'event',
        title: 'B Doc',
        l0: 'Second doc summary',
      },
      {
        id: 'domains/trading/a.md',
        uri: 'ctx://domains/trading/a.md',
        category: 'architecture',
        title: 'A Doc',
        l0: 'First doc summary',
      },
    ]);
    assert.ok(idx.includes('# Domain Index: trading'));
    const posA = idx.indexOf('ctx://domains/trading/a.md');
    const posB = idx.indexOf('ctx://domains/trading/b.md');
    assert.ok(posA > 0 && posB > posA, 'docs should be sorted deterministically by id');
  });
});

describe('embeddings', () => {
  it('LocalHashEmbedder produces deterministic L2-normalized vectors with meaningful similarity', () => {
    const emb = new LocalHashEmbedder({ dims: 256 });
    const v1 = emb.embed('期权隐含波动率曲面建模算法');
    const v2 = emb.embed('期权波动率定价算法与希腊字母');
    const v3 = emb.embed('Docker Kubernetes pod networking ingress');

    assert.ok(v1 instanceof Float32Array);
    assert.equal(v1.length, 256);

    // Deterministic
    assert.deepEqual(v1, emb.embed('期权隐含波动率曲面建模算法'));

    // L2-normalized (norm ~= 1.0)
    let normSq = 0;
    for (let i = 0; i < v1.length; i++) normSq += v1[i] * v1[i];
    assert.ok(Math.abs(Math.sqrt(normSq) - 1) < 1e-4);

    // Semantic similarity ordering
    const simRelated = cosineSimilarity(v1, v2);
    const simUnrelated = cosineSimilarity(v1, v3);
    assert.ok(
      simRelated > simUnrelated + 0.15,
      `expected related (${simRelated}) > unrelated (${simUnrelated})`
    );
  });

  it('OpenAICompatEmbedder falls back cleanly to LocalHashEmbedder on network error', async () => {
    const emb = new OpenAICompatEmbedder({
      baseUrl: 'http://127.0.0.1:1', // unreachable port
      model: 'test-model',
      dims: 128,
      timeoutMs: 200,
    });
    const vec = await emb.embed('fallback test');
    assert.ok(vec instanceof Float32Array);
    assert.equal(vec.length, 128);
  });

  it('createEmbedder returns LocalHashEmbedder when env URL is unset', () => {
    const prev = process.env.LOCAL_CONTEXT_EMBED_URL;
    delete process.env.LOCAL_CONTEXT_EMBED_URL;
    try {
      const emb = createEmbedder();
      assert.ok(emb instanceof LocalHashEmbedder);
    } finally {
      if (prev !== undefined) process.env.LOCAL_CONTEXT_EMBED_URL = prev;
    }
  });
});

describe('ContextStore sync, search, inbox, and WAL concurrency', () => {
  it('performs incremental sync, prunes deletions, and excludes INDEX.md', async () => {
    const dataDir = makeTempDir();
    const store = new ContextStore({ dataDir });
    store.init();

    try {
      const f1 = path.join(dataDir, 'global', 'prefs.md');
      const f2 = path.join(dataDir, 'domains', 'quant', 'options-algo.md');
      fs.mkdirSync(path.dirname(f2), { recursive: true });

      fs.writeFileSync(
        f1,
        renderMemoryMarkdown({
          domain: 'global',
          category: 'preference',
          title: 'Coding Style Preferences',
          l0: 'Use camelCase for JS functions and snake_case for SQL columns.',
          l1: 'Prefer zero-dependency Node.js ESM modules with getUserProfile and max_retry_count.',
          l2: 'Always use strict equality and node:test for unit tests.',
          tags: ['style', 'nodejs'],
        })
      );
      fs.writeFileSync(
        f2,
        renderMemoryMarkdown({
          domain: 'quant',
          category: 'architecture',
          title: '期权定价算法架构',
          l0: '基于 Black-Scholes 与蒙特卡洛模拟的期权定价算法。',
          l1: '支持美式期权与欧式期权的快速估值与记忆缓存优化。',
          l2: '内部通过 impliedVolatilitySolver 与 delta_hedge_ratio 计算对冲参数。',
          tags: ['期权', '算法', 'quant'],
        })
      );

      // 1st sync: adds both
      const s1 = await store.sync();
      assert.equal(s1.added, 2);
      assert.equal(s1.updated, 0);
      assert.equal(s1.deleted, 0);
      assert.equal(s1.total, 2);

      // Verify INDEX.md was generated for both global and quant
      const globalIdx = store.getDomainIndex('global');
      const quantIdx = store.getDomainIndex('quant');
      assert.ok(globalIdx && globalIdx.includes('ctx://global/prefs.md'));
      assert.ok(quantIdx && quantIdx.includes('ctx://domains/quant/options-algo.md'));

      // 2nd sync: INDEX.md must NOT be indexed, and unchanged docs must not be re-indexed
      const s2 = await store.sync();
      assert.equal(s2.added, 0);
      assert.equal(s2.updated, 0);
      assert.equal(s2.deleted, 0);
      assert.equal(s2.unchanged, 2);
      assert.equal(s2.total, 2);
      assert.equal(store.getDoc('global/INDEX.md'), null);
      assert.equal(store.getDoc('domains/quant/INDEX.md'), null);

      // Edit 1 file -> only 1 updated
      fs.appendFileSync(f1, '\nExtra note appended.\n');
      const s3 = await store.sync();
      assert.equal(s3.added, 0);
      assert.equal(s3.updated, 1);
      assert.equal(s3.unchanged, 1);
      assert.equal(s3.deleted, 0);

      // Delete 1 file -> 1 deleted
      fs.unlinkSync(f1);
      const s4 = await store.sync();
      assert.equal(s4.added, 0);
      assert.equal(s4.updated, 0);
      assert.equal(s4.deleted, 1);
      assert.equal(s4.total, 1);
      assert.equal(store.getDoc('global/prefs.md'), null);
    } finally {
      store.close();
    }
  });

  it('supports CJK 2-char BM25 search, camelCase/snake_case search, and vector cosine search', async () => {
    const dataDir = makeTempDir();
    const store = new ContextStore({ dataDir });
    store.init();

    try {
      await store.writeNote(
        {
          domain: 'quant',
          category: 'architecture',
          title: '期权波动率算法设计',
          l0: '期权定价与波动率曲面拟合算法',
          overview: '采用 SVI 参数化模型与 impliedVolatilitySolver 求解隐含波动率。',
          details: '支持 delta_hedge_ratio 实时风控计算与记忆状态复用。',
          tags: ['期权', '算法'],
        },
        { direct: true }
      );
      await store.writeNote(
        {
          domain: 'infra',
          category: 'experience',
          title: 'Deployment Pipeline Notes',
          l0: 'Automated blue-green rollout with health checks',
          overview: 'Uses getDeploymentStatus and max_retry_count for safe rollbacks.',
          details: 'Verifies readiness probes before switching ingress traffic.',
          tags: ['devops', 'deploy'],
        },
        { direct: true }
      );

      // CJK 2-char word search
      const resAlgo = store.searchBM25('算法');
      assert.ok(resAlgo.length >= 1);
      assert.ok(resAlgo[0].id.startsWith('domains/quant/'));
      assert.ok(resAlgo[0].score > 0);

      const resOption = store.searchBM25('期权');
      assert.ok(resOption.length >= 1);
      assert.ok(resOption[0].id.startsWith('domains/quant/'));

      const resMem = store.searchBM25('记忆');
      assert.ok(resMem.length >= 1);
      assert.ok(resMem[0].id.startsWith('domains/quant/'));

      // camelCase & snake_case search
      const resCamel = store.searchBM25('Volatility');
      assert.ok(resCamel.length >= 1);
      assert.ok(resCamel[0].id.startsWith('domains/quant/'));

      const resSnake = store.searchBM25('retry');
      assert.ok(resSnake.length >= 1);
      assert.ok(resSnake[0].id.startsWith('domains/infra/'));

      const resFullSnake = store.searchBM25('max_retry_count');
      assert.ok(resFullSnake.length >= 1);
      assert.ok(resFullSnake[0].id.startsWith('domains/infra/'));

      // Domain filter
      const resFiltered = store.searchBM25('算法', { domain: 'infra' });
      assert.equal(resFiltered.length, 0);

      // Vector search (CJK & English)
      const vecZh = await store.searchVector('期权定价算法');
      assert.equal(vecZh.length, 2);
      assert.ok(vecZh[0].id.startsWith('domains/quant/'));
      assert.ok(vecZh[0].score > vecZh[1].score);

      const vecEn = await store.searchVector('blue-green deployment rollback');
      assert.equal(vecEn.length, 2);
      assert.ok(vecEn[0].id.startsWith('domains/infra/'));
      assert.ok(vecEn[0].score > vecEn[1].score);
    } finally {
      store.close();
    }
  });

  it('handles 20 concurrent multi-agent writeInboxNote calls with zero collisions and promotes cleanly', async () => {
    const dataDir = makeTempDir();
    const store = new ContextStore({ dataDir });
    store.init();

    try {
      const writes = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          Promise.resolve().then(() =>
            writeInboxNote(dataDir, {
              domain: i % 2 === 0 ? 'global' : 'agents',
              category: 'event',
              title: 'Concurrent Agent Observation',
              l0: `Observation #${i} from parallel worker`,
              overview: `Worker ${i} recorded an atomic inbox note.`,
              details: `Full payload for worker index ${i}.`,
              tags: ['concurrent', `worker-${i}`],
              author: `agent-${i}`,
            })
          )
        )
      );

      // All filenames must be unique
      const filenames = new Set(writes.map((w) => w.filename));
      assert.equal(filenames.size, 20);

      // No leftover .tmp-* files
      const rawFiles = fs.readdirSync(path.join(dataDir, 'inbox'));
      assert.equal(rawFiles.filter((f) => f.startsWith('.tmp-')).length, 0);
      assert.equal(rawFiles.length, 20);

      // All 20 readable via listInbox
      const listed = store.listInbox();
      assert.equal(listed.length, 20);

      // Promote one inbox note to a domain and sync
      const target = writes[0];
      const promoted = store.promoteInbox(target.filename, { targetDomain: 'promoted-domain' });
      assert.equal(promoted.domain, 'promoted-domain');
      assert.equal(promoted.id, `domains/promoted-domain/${target.filename}`);
      assert.equal(store.listInbox().length, 19);

      const syncRes = await store.sync();
      assert.equal(syncRes.added, 1);
      const doc = store.getDoc(promoted.id);
      assert.ok(doc);
      assert.equal(doc.domain, 'promoted-domain');
      assert.equal(doc.title, 'Concurrent Agent Observation');
    } finally {
      store.close();
    }
  });

  it('supports WAL concurrent read/write, access logging, aliases, and stats', async () => {
    const dataDir = makeTempDir();
    const store = new ContextStore({ dataDir });
    store.init();

    // Write aliases.json
    fs.writeFileSync(
      path.join(dataDir, 'aliases.json'),
      JSON.stringify({ be: 'backend', ops: 'operations' })
    );
    assert.deepEqual(store.loadAliases(), { be: 'backend', ops: 'operations' });

    const note = await store.writeNote(
      {
        domain: 'backend',
        category: 'decision',
        title: 'Use WAL Mode',
        l0: 'SQLite WAL enables concurrent reader connections.',
        overview: 'Verified with two simultaneous DatabaseSync handles.',
        details: 'WAL + busy_timeout=5000 prevents SQLITE_BUSY errors.',
        tags: ['sqlite', 'wal'],
      },
      { direct: true }
    );

    // Open a second concurrent reader/writer handle to the same WAL DB
    const db2 = new ContextDatabase(store.dbPath);
    try {
      const t1 = 1700000001000;
      const t2 = 1700000002000;
      store.recordExposure([note.id], t1);
      db2.recordAccess([note.id], 'read', t2);

      // Both handles should see both events and the doc
      const docFromDb2 = db2.getDocById(note.id);
      assert.ok(docFromDb2);
      assert.equal(docFromDb2.title, 'Use WAL Mode');

      const docsWithAccess = store.getDocsWithAccess([note.id]);
      assert.equal(docsWithAccess.length, 1);
      assert.deepEqual(docsWithAccess[0].accesses, [
        { eventType: 'expose', tsMs: t1 },
        { eventType: 'read', tsMs: t2 },
      ]);

      const stats = store.getStats();
      assert.equal(stats.totalDocs, 1);
      assert.equal(stats.byDomain['backend'], 1);
      assert.equal(stats.byCategory.decision, 1);
      assert.equal(stats.accessLog.total, 2);
      assert.equal(stats.accessLog.expose, 1);
      assert.equal(stats.accessLog.read, 1);
      assert.ok(stats.dbSizeBytes > 0);
    } finally {
      db2.close();
      store.close();
    }
  });

  it('meets < 15ms latency target for BM25 and vector scan on 200 synthetic docs', async () => {
    const dataDir = makeTempDir();
    const store = new ContextStore({ dataDir });
    store.init();

    try {
      const domains = ['quant', 'infra', 'frontend', 'ops'];
      const categories = ['architecture', 'decision', 'experience', 'entity', 'event'];

      for (let i = 0; i < 200; i++) {
        const domain = domains[i % domains.length];
        const category = categories[i % categories.length];
        const dir = path.join(dataDir, 'domains', domain);
        fs.mkdirSync(dir, { recursive: true });
        const content = renderMemoryMarkdown({
          domain,
          category,
          title: `Synthetic Doc ${i} ${i === 42 ? '期权波动率核心算法' : '模块设计'}`,
          l0: `Abstract for synthetic document ${i} covering ${domain} subsystem and cache_policy_${i}.`,
          l1: `Overview of document ${i} with camelCaseHandler${i} and snake_case_metric_${i}.`,
          l2: `Detailed body for doc ${i}. `.repeat(10),
          tags: [domain, category, i === 42 ? '期权' : `tag-${i % 10}`],
        });
        fs.writeFileSync(path.join(dir, `doc-${String(i).padStart(3, '0')}.md`), content);
      }

      const syncResult = await store.sync();
      assert.equal(syncResult.added, 200);
      assert.equal(syncResult.total, 200);

      // Warm up query path once, then measure BM25 + vector scan
      store.searchBM25('期权算法');
      await store.searchVector('期权波动率核心算法');

      const tBm25Start = performance.now();
      const bm25Hits = store.searchBM25('期权算法', { limit: 10 });
      const bm25Ms = performance.now() - tBm25Start;

      const tVecStart = performance.now();
      const vecHits = await store.searchVector('期权波动率核心算法', { limit: 10 });
      const vecMs = performance.now() - tVecStart;

      console.log(
        `[BENCH 200 docs] sync=${syncResult.durationMs.toFixed(2)}ms | bm25=${bm25Ms.toFixed(2)}ms | vector=${vecMs.toFixed(2)}ms`
      );

      assert.ok(bm25Hits.length >= 1);
      assert.equal(bm25Hits[0].id, 'domains/frontend/doc-042.md');
      assert.ok(vecHits.length >= 1);
      assert.equal(vecHits[0].id, 'domains/frontend/doc-042.md');

      assert.ok(bm25Ms < 15, `Expected BM25 < 15ms, got ${bm25Ms.toFixed(2)}ms`);
      assert.ok(vecMs < 15, `Expected vector scan < 15ms, got ${vecMs.toFixed(2)}ms`);
    } finally {
      store.close();
    }
  });
});
