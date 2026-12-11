import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createEngine } from '../src/engine.mjs';
import {
  computeActivation,
  computeDomainPrior,
  optimizeTierBudget,
  reciprocalRankFusion,
  selectMMR,
  sequentialBaselineBudget,
} from '../src/algo/index.mjs';
import { renderMemoryMarkdown } from '../src/store/markdown.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../src/cli.mjs');

function makeTmpDir(prefix = 'cortex-md-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRawDoc(dataDir, relPath, doc) {
  const fullPath = path.join(dataDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  const content = renderMemoryMarkdown({ id: relPath, ...doc });
  fs.writeFileSync(fullPath, content, 'utf8');
  return fullPath;
}

describe('E2E integration (zero mocks)', () => {
  it('runs full lifecycle: init, multi-domain write, sync, domain prior, recency, MMR dedup, and strict MCKP budget', async () => {
    const tmpDir = makeTmpDir();
    const engine = createEngine({ dataDir: tmpDir });

    try {
      const initRes = await engine.init();
      assert.equal(initRes.initialized, true);
      assert.equal(initRes.aliasesCreated, true);

      // Configure related domains: backend <-> frontend
      fs.writeFileSync(
        path.join(tmpDir, 'aliases.json'),
        JSON.stringify(
          {
            aliases: {
              backend: {
                repos: ['acme/backend-api'],
                cwdPrefixes: ['/workspace/backend'],
                related: ['frontend'],
              },
              frontend: {
                repos: ['acme/web-app'],
                cwdPrefixes: ['/workspace/frontend'],
                related: ['backend'],
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      const nowMs = Date.now();
      const staleMs = nowMs - 90 * 86_400_000; // 90 days ago

      // 1. In-domain (backend) decision
      writeRawDoc(tmpDir, 'domains/backend/sqlite-wal-checkpoint.md', {
        domain: 'backend',
        category: 'decision',
        title: 'SQLite WAL Checkpoint Tuning',
        l0: 'Configure SQLite WAL mode with busy_timeout 5000ms and passive checkpoints for backend API.',
        l1: 'Backend services share a local SQLite WAL database. Enable busy_timeout=5000 and synchronous=NORMAL to eliminate SQLITE_BUSY errors under concurrent agent readers.',
        l2: 'Detailed WAL tuning runbook: set PRAGMA journal_mode=WAL, PRAGMA busy_timeout=5000, PRAGMA wal_autocheckpoint=1000. Monitor wal file growth during heavy sync bursts and run PASSIVE checkpointing after batch upserts.',
        tags: ['sqlite', 'wal', 'backend'],
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });

      // 2. Near-duplicate of #1 in same domain (should be demoted by MMR)
      writeRawDoc(tmpDir, 'domains/backend/sqlite-wal-checkpoint-dup.md', {
        domain: 'backend',
        category: 'decision',
        title: 'SQLite WAL Checkpoint Tuning Copy',
        l0: 'Configure SQLite WAL mode with busy_timeout 5000ms and passive checkpoints for backend API.',
        l1: 'Backend services share a local SQLite WAL database. Enable busy_timeout=5000 and synchronous=NORMAL to eliminate SQLITE_BUSY errors under concurrent agent readers.',
        l2: 'Detailed WAL tuning runbook copy: set PRAGMA journal_mode=WAL, PRAGMA busy_timeout=5000, PRAGMA wal_autocheckpoint=1000.',
        tags: ['sqlite', 'wal', 'backend'],
        createdAtMs: nowMs - 1000,
        updatedAtMs: nowMs - 1000,
      });

      // 3. Distinct relevant backend note (should beat near-duplicate via MMR)
      writeRawDoc(tmpDir, 'domains/backend/fts5-cjk-tokenizer.md', {
        domain: 'backend',
        category: 'architecture',
        title: 'SQLite FTS5 CJK Bigram Tokenizer',
        l0: 'Pre-tokenize CJK bigrams and split camelCase identifiers before FTS5 BM25 indexing.',
        l1: 'SQLite unicode61 does not segment Chinese/Japanese text. Generate overlapping 2-char CJK bigrams and split camelCase/snake_case tokens at index and query time.',
        l2: 'Implementation details: normalize whitespace, keep original compound identifiers alongside split parts, wrap terms in quotes to prevent FTS5 syntax errors on operators like AND/OR/NOT or punctuation.',
        tags: ['sqlite', 'fts5', 'tokenizer'],
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });

      // 4. Related domain (frontend) note
      writeRawDoc(tmpDir, 'domains/frontend/sqlite-wasm-cache.md', {
        domain: 'frontend',
        category: 'experience',
        title: 'Frontend SQLite Cache Integration',
        l0: 'Frontend uses worker-backed SQLite cache synced with backend checkpoint versions.',
        l1: 'Keep frontend schema aligned with backend SQLite WAL checkpoint metadata to avoid stale client reads.',
        l2: 'Worker pool caches recent query snapshots and invalidates on schema version mismatch.',
        tags: ['sqlite', 'frontend'],
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });

      // 5. Global note
      writeRawDoc(tmpDir, 'global/sqlite-conventions.md', {
        domain: 'global',
        category: 'preference',
        title: 'Global SQLite Conventions',
        l0: 'Always use parameterized prepared statements for SQLite queries across all services.',
        l1: 'Never interpolate user input into SQLite queries; use DatabaseSync prepared statements and explicit transactions.',
        l2: 'Wrap multi-statement writes in BEGIN IMMEDIATE / COMMIT with ROLLBACK on error.',
        tags: ['sqlite', 'conventions'],
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });

      // 6. Unrelated domain (ops) note with identical query keywords
      writeRawDoc(tmpDir, 'domains/ops/sqlite-backup-cron.md', {
        domain: 'ops',
        category: 'decision',
        title: 'Ops SQLite WAL Backup Cron',
        l0: 'Configure SQLite WAL backup snapshots nightly via ops cron.',
        l1: 'Ops runs nightly SQLite WAL vacuum into archive storage.',
        l2: 'Backup script copies snapshot after WAL checkpoint completes.',
        tags: ['sqlite', 'wal', 'ops'],
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });

      // 7. Recent vs stale event pair in backend
      writeRawDoc(tmpDir, 'domains/backend/incident-recent.md', {
        domain: 'backend',
        category: 'event',
        title: 'Recent SQLite Lock Incident',
        l0: 'Resolved transient SQLite WAL lock spike during parallel sync.',
        l1: 'Observed brief lock contention when 16 agents synced simultaneously; fixed by busy_timeout=5000.',
        l2: 'Full timeline of recent WAL lock spike and verification under load.',
        tags: ['sqlite', 'wal', 'incident'],
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });

      writeRawDoc(tmpDir, 'domains/backend/incident-stale.md', {
        domain: 'backend',
        category: 'event',
        title: 'Stale SQLite Lock Incident',
        l0: 'Resolved transient SQLite WAL lock spike during parallel sync.',
        l1: 'Observed brief lock contention when 16 agents synced simultaneously; fixed by busy_timeout=5000.',
        l2: 'Old timeline from 90 days ago before WAL tuning was deployed.',
        tags: ['sqlite', 'wal', 'incident'],
        createdAtMs: staleMs,
        updatedAtMs: staleMs,
      });

      const syncRes = await engine.sync();
      assert.equal(syncRes.added, 8);
      assert.equal(syncRes.total, 8);

      // Recall with tight token budget (maxTokens = 260) in backend domain via cwd alias
      const maxTokens = 260;
      const recallRes = await engine.recall({
        query: 'sqlite wal checkpoint busy_timeout fts5',
        cwd: '/workspace/backend/src',
        maxTokens,
        limit: 6,
      });

      assert.equal(recallRes.resolvedDomain.domain, 'backend');
      assert.deepEqual(recallRes.resolvedDomain.relatedDomains, ['frontend']);
      assert.ok(recallRes.items.length >= 2, 'should recall multiple relevant items');
      assert.ok(
        recallRes.stats.usedTokens <= maxTokens,
        `usedTokens (${recallRes.stats.usedTokens}) must be <= maxTokens (${maxTokens})`,
      );
      assert.match(recallRes.contextText, /<relevant-context domain="backend"/);

      // Domain prior check: top item should be from backend, and backend/frontend/global should have expected priors
      assert.equal(recallRes.items[0].domain, 'backend');
      for (const item of recallRes.items) {
        if (item.domain === 'backend') assert.equal(item.scores.domainPrior, 1.0);
        if (item.domain === 'frontend') assert.equal(item.scores.domainPrior, 0.9);
        if (item.domain === 'global') assert.equal(item.scores.domainPrior, 0.8);
        if (item.domain === 'ops') assert.equal(item.scores.domainPrior, 0.2);
      }

      // MMR dedup check: whichever copy of the near-duplicate pair wins #0,
      // the second copy must be demoted behind the distinct FTS5 doc (or skipped).
      const ids = recallRes.items.map((i) => i.id);
      const origIdx = ids.indexOf('domains/backend/sqlite-wal-checkpoint.md');
      const dupIdx = ids.indexOf('domains/backend/sqlite-wal-checkpoint-dup.md');
      const ftsIdx = ids.indexOf('domains/backend/fts5-cjk-tokenizer.md');
      assert.ok(origIdx >= 0 || dupIdx >= 0, 'at least one WAL doc should be recalled');
      assert.ok(ftsIdx >= 0, 'distinct FTS5 doc should be recalled');
      if (origIdx !== -1 && dupIdx !== -1) {
        const secondCopyIdx = Math.max(origIdx, dupIdx);
        assert.ok(
          ftsIdx < secondCopyIdx,
          `MMR should rank distinct FTS5 doc (${ftsIdx}) ahead of second near-duplicate copy (${secondCopyIdx})`,
        );
      }

      // Recency check on recent vs stale events
      const eventRecall = await engine.recall({
        query: 'transient sqlite wal lock spike parallel sync',
        domain: 'backend',
        maxTokens: 800,
        limit: 8,
        recordExposure: false,
      });
      const recentItem = eventRecall.items.find((i) => i.id === 'domains/backend/incident-recent.md');
      const staleItem = eventRecall.items.find((i) => i.id === 'domains/backend/incident-stale.md');
      assert.ok(recentItem, 'recent incident should be recalled');
      if (staleItem) {
        assert.ok(
          recentItem.scores.activation > staleItem.scores.activation,
          `recent event activation (${recentItem.scores.activation}) should exceed stale event (${staleItem.scores.activation})`,
        );
      }
    } finally {
      await engine.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reinforces ACT-R activation after L2 read drill-down on subsequent recall', async () => {
    const tmpDir = makeTmpDir();
    const engine = createEngine({ dataDir: tmpDir });

    try {
      await engine.init();
      const written = await engine.write({
        domain: 'backend',
        category: 'architecture',
        title: 'Distributed Lock Lease Protocol',
        l0: 'Use monotonic lease tokens with 30s TTL for distributed worker coordination.',
        overview: 'Workers renew leases every 10 seconds and fence stale writes using monotonic epochs.',
        details: 'Detailed fencing token algorithm: compare incoming epoch against persisted high-water mark before committing state transitions.',
        tags: ['locking', 'lease', 'distributed'],
        direct: true,
      });

      const firstRecall = await engine.recall({
        query: 'distributed lock lease protocol',
        domain: 'backend',
        maxTokens: 1200,
        limit: 5,
      });
      const firstHit = firstRecall.items.find((i) => i.id === written.id);
      assert.ok(firstHit, 'written doc should be recalled');
      const initialActivation = firstHit.scores.activation;

      // Verify exposure was recorded
      const statsAfterExpose = await engine.stats();
      assert.ok(statsAfterExpose.accessLog.expose >= 1);
      assert.equal(statsAfterExpose.accessLog.read, 0);

      // Drill down via L2 read twice (including ctx:// prefix support)
      const read1 = await engine.read({ id: `ctx://${written.id}` });
      assert.ok(read1.doc);
      assert.match(read1.l2Text, /Distributed Lock Lease Protocol/);
      assert.match(read1.l2Text, /fencing token algorithm/);

      const read2 = await engine.read({ id: written.id });
      assert.ok(read2.doc);

      const statsAfterRead = await engine.stats();
      assert.equal(statsAfterRead.accessLog.read, 2);

      // Subsequent recall should show strictly higher ACT-R activation
      const secondRecall = await engine.recall({
        query: 'distributed lock lease protocol',
        domain: 'backend',
        maxTokens: 1200,
        limit: 5,
        recordExposure: false,
      });
      const secondHit = secondRecall.items.find((i) => i.id === written.id);
      assert.ok(secondHit);
      assert.ok(
        secondHit.scores.activation > initialActivation,
        `activation after reads (${secondHit.scores.activation}) should exceed initial (${initialActivation})`,
      );
    } finally {
      await engine.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs a real spawned MCP stdio server end-to-end (initialize, tools/list, tools/call)', async () => {
    const tmpDir = makeTmpDir();
    const child = spawn(process.execPath, [CLI_PATH, 'mcp', '--dir', tmpDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    const pending = new Map();
    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      }
    });

    const rpc = (id, method, params) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP RPC timeout for ${method} (stderr: ${stderrBuf})`));
        }, 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      // 1. initialize
      const initRes = await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });
      assert.equal(initRes.result.protocolVersion, '2025-03-26');
      assert.ok(initRes.result.serverInfo.name);

      // Notification (no response expected)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      // 2. tools/list
      const listRes = await rpc(2, 'tools/list', {});
      const toolNames = listRes.result.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'context_index',
        'context_read',
        'context_recall',
        'context_stats',
        'context_write',
      ]);

      // 3. context_write (direct: true)
      const writeRes = await rpc(3, 'tools/call', {
        name: 'context_write',
        arguments: {
          domain: 'backend',
          category: 'decision',
          title: 'MCP Stdio Transport',
          l0: 'Zero-dependency JSON-RPC 2.0 stdio transport supports NDJSON and Content-Length.',
          overview: 'MCP server runs over stdin/stdout with sequential request queue.',
          details: 'Handles initialize, ping, tools/list, and tools/call with strict param validation.',
          tags: ['mcp', 'stdio'],
          direct: true,
        },
      });
      assert.ok(!writeRes.result.isError);
      const written = JSON.parse(writeRes.result.content[0].text);
      assert.equal(written.direct, true);
      assert.equal(written.synced, true);
      assert.ok(written.id.startsWith('domains/backend/'));

      // 4. context_write (inbox default)
      const inboxRes = await rpc(4, 'tools/call', {
        name: 'context_write',
        arguments: {
          domain: 'backend',
          title: 'Pending Observation',
          l0: 'Observation queued for offline consolidation.',
        },
      });
      assert.ok(!inboxRes.result.isError);
      const inboxWritten = JSON.parse(inboxRes.result.content[0].text);
      assert.equal(inboxWritten.direct, false);

      // 5. context_recall
      const recallRes = await rpc(5, 'tools/call', {
        name: 'context_recall',
        arguments: {
          query: 'MCP stdio JSON-RPC transport',
          domain: 'backend',
          max_tokens: 1000,
          limit: 5,
        },
      });
      assert.ok(!recallRes.result.isError);
      assert.match(recallRes.result.content[0].text, /<relevant-context domain="backend"/);
      assert.match(recallRes.result.content[0].text, /MCP Stdio Transport/);

      // 6. context_read
      const readRes = await rpc(6, 'tools/call', {
        name: 'context_read',
        arguments: { id: `ctx://${written.id}` },
      });
      assert.ok(!readRes.result.isError);
      assert.match(readRes.result.content[0].text, /strict param validation/);

      // 7. context_index
      const indexRes = await rpc(7, 'tools/call', {
        name: 'context_index',
        arguments: { domain: 'backend' },
      });
      assert.ok(!indexRes.result.isError);
      assert.match(indexRes.result.content[0].text, /MCP Stdio Transport/);

      // 8. context_stats
      const statsRes = await rpc(8, 'tools/call', {
        name: 'context_stats',
        arguments: {},
      });
      assert.ok(!statsRes.result.isError);
      const stats = JSON.parse(statsRes.result.content[0].text);
      assert.equal(stats.totalDocs, 1);
      assert.equal(stats.inboxCount, 1);
      assert.ok(stats.accessLog.expose >= 1);
      assert.equal(stats.accessLog.read, 1);

      // Clean exit on stdin close
      const exitCode = await new Promise((resolve) => {
        child.once('close', (code) => resolve(code));
        child.stdin.end();
      });
      assert.equal(exitCode, 0, `MCP server exited with ${exitCode}; stderr=${stderrBuf}`);
    } finally {
      if (child.exitCode === null) child.kill();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes real CLI subcommands cleanly against a temp directory', async () => {
    const tmpDir = makeTmpDir();
    const cli = (args) => execFileAsync(process.execPath, [CLI_PATH, ...args, '--dir', tmpDir]);

    try {
      const initOut = await cli(['init', '--json']);
      const initJson = JSON.parse(initOut.stdout);
      assert.equal(initJson.initialized, true);

      const writeOut = await cli([
        'write',
        '--title',
        'CLI Smoke Architecture',
        '--l0',
        'CLI commands wrap createEngine with human and JSON outputs.',
        '--domain',
        'backend',
        '--category',
        'architecture',
        '--overview',
        'Supports init, sync, recall, read, index, write, stats, and mcp.',
        '--details',
        'Zero external CLI parsing dependencies using a strict flag parser.',
        '--tags',
        'cli,smoke',
        '--direct',
        '--json',
      ]);
      const writeJson = JSON.parse(writeOut.stdout);
      assert.equal(writeJson.direct, true);
      assert.ok(writeJson.id);

      const syncOut = await cli(['sync', '--json']);
      const syncJson = JSON.parse(syncOut.stdout);
      assert.equal(syncJson.total, 1);

      const recallOut = await cli([
        'recall',
        'CLI commands JSON outputs',
        '--domain',
        'backend',
        '--max-tokens',
        '800',
        '--json',
      ]);
      const recallJson = JSON.parse(recallOut.stdout);
      assert.equal(recallJson.resolvedDomain.domain, 'backend');
      assert.equal(recallJson.items.length, 1);
      assert.equal(recallJson.items[0].id, writeJson.id);

      const readOut = await cli(['read', `ctx://${writeJson.id}`]);
      assert.match(readOut.stdout, /Zero external CLI parsing dependencies/);

      const indexOut = await cli(['index', '--domain', 'backend']);
      assert.match(indexOut.stdout, /CLI Smoke Architecture/);

      const statsOut = await cli(['stats', '--json']);
      const statsJson = JSON.parse(statsOut.stdout);
      assert.equal(statsJson.totalDocs, 1);
      assert.equal(statsJson.inboxCount, 0);
      assert.equal(statsJson.accessLog.read, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('meets real 200-doc E2E latency and MCKP utility/density benchmarks', async () => {
    const tmpDir = makeTmpDir();
    const engine = createEngine({ dataDir: tmpDir, autoSync: false });

    try {
      await engine.init();

      const domains = ['backend', 'frontend', 'global', 'ops'];
      const categories = ['decision', 'architecture', 'experience', 'preference', 'event'];
      const topics = [
        'sqlite wal checkpointing concurrency',
        'grpc streaming backpressure flow control',
        'redis cache invalidation ttl jitter',
        'postgres query planner index scan',
        'kubernetes pod eviction graceful shutdown',
        'oauth token rotation pkce verification',
        'graphql dataloader batching n+1 prevention',
        'observability tracing span sampling',
      ];
      const nowMs = Date.now();

      for (let i = 0; i < 200; i++) {
        const domain = domains[i % domains.length];
        const category = categories[i % categories.length];
        const topic = topics[i % topics.length];
        const isVerbose = i % 3 === 0;
        const relPath =
          domain === 'global'
            ? `global/doc-${String(i).padStart(3, '0')}.md`
            : `domains/${domain}/doc-${String(i).padStart(3, '0')}.md`;

        const l0 = `Note ${i}: ${topic} best practice for ${domain} services.`;
        const l1 = isVerbose
          ? `Overview ${i}: Detailed architectural analysis of ${topic} in ${domain}. `.repeat(6)
          : `Overview ${i}: Concise guideline for ${topic} in ${domain}.`;
        const l2 = isVerbose
          ? `Deep runbook ${i}: Step-by-step configuration, failure modes, and telemetry metrics for ${topic} across ${domain} nodes. `.repeat(18)
          : `Details ${i}: Apply ${topic} defaults and verify health metrics.`;

        writeRawDoc(tmpDir, relPath, {
          domain,
          category,
          title: `${topic} #${i}`,
          l0,
          l1,
          l2,
          tags: [domain, category, ...topic.split(' ').slice(0, 2)],
          createdAtMs: nowMs - (i % 60) * 86_400_000,
          updatedAtMs: nowMs - (i % 30) * 86_400_000,
        });
      }

      // Measure real full sync of 200 Markdown docs
      const syncStart = performance.now();
      const syncRes = await engine.sync();
      const syncMs = Number((performance.now() - syncStart).toFixed(2));
      assert.equal(syncRes.added, 200);
      assert.equal(syncRes.total, 200);

      // Warm up one recall, then average 10 real recalls
      const query = 'sqlite wal checkpointing concurrency backend';
      const budgetTokens = 500;
      await engine.recall({ query, domain: 'backend', maxTokens: budgetTokens, limit: 15, recordExposure: false });

      const runs = 10;
      const t0 = performance.now();
      let lastRecall;
      for (let r = 0; r < runs; r++) {
        lastRecall = await engine.recall({
          query,
          domain: 'backend',
          maxTokens: budgetTokens,
          limit: 15,
          recordExposure: false,
        });
      }
      const recallMs = Number(((performance.now() - t0) / runs).toFixed(2));

      assert.ok(lastRecall.items.length > 0);
      assert.ok(lastRecall.stats.usedTokens <= budgetTokens);
      assert.ok(recallMs < 50, `Expected real 200-doc E2E recall < 50ms, got ${recallMs}ms`);

      // Compare MCKP vs sequentialBaselineBudget on the exact same real MMR candidate pool
      const { ContextStore } = await import('../src/store/index.mjs');
      const inspectStore = new ContextStore({ dataDir: tmpDir });
      try {
        inspectStore.init();
        const bm25Hits = inspectStore.searchBM25(query, { limit: 60 });
        const vectorHits = await inspectStore.searchVector(query, { limit: 60 });
        const ids = [...new Set([...bm25Hits.map((h) => h.id), ...vectorHits.map((h) => h.id)])];
        const docs = inspectStore.getDocsWithAccess(ids);
        const docsById = new Map(docs.map((d) => [d.id, d]));

        const fused = reciprocalRankFusion({ bm25: bm25Hits, vector: vectorHits });
        const scored = fused
          .map((hit) => {
            const doc = docsById.get(hit.id);
            if (!doc) return null;
            const dom = computeDomainPrior(doc.domain, 'backend');
            const act = computeActivation(doc, { nowMs });
            return { ...doc, score: hit.normalizedScore * dom.prior * act.multiplier };
          })
          .filter(Boolean)
          .sort((a, b) => b.score - a.score);

        const mmrPool = selectMMR(scored, { limit: 15, lambda: 0.72 });
        const mckpRes = optimizeTierBudget(mmrPool, { maxTokens: budgetTokens });
        const baseRes = sequentialBaselineBudget(mmrPool, { maxTokens: budgetTokens });

        const mckpDensity =
          mckpRes.stats.usedTokens > 0 ? (mckpRes.stats.totalUtility / mckpRes.stats.usedTokens) * 100 : 0;
        const baseDensity =
          baseRes.stats.usedTokens > 0 ? (baseRes.stats.totalUtility / baseRes.stats.usedTokens) * 100 : 0;
        const utilityGainPct =
          baseRes.stats.totalUtility > 0
            ? ((mckpRes.stats.totalUtility - baseRes.stats.totalUtility) / baseRes.stats.totalUtility) * 100
            : 0;

        console.log(
          `[E2E BENCH 200 docs] sync=${syncMs}ms | recall=${recallMs}ms | ` +
            `MCKP util=${mckpRes.stats.totalUtility.toFixed(3)} (${mckpRes.stats.usedTokens}/${budgetTokens} tok, density=${mckpDensity.toFixed(3)}/100tok) vs ` +
            `Baseline util=${baseRes.stats.totalUtility.toFixed(3)} (${baseRes.stats.usedTokens}/${budgetTokens} tok, density=${baseDensity.toFixed(3)}/100tok) ` +
            `(+${utilityGainPct.toFixed(1)}% utility)`,
        );

        assert.ok(mckpRes.stats.usedTokens <= budgetTokens);
        assert.ok(
          mckpRes.stats.totalUtility >= baseRes.stats.totalUtility - 1e-9,
          `MCKP utility (${mckpRes.stats.totalUtility}) must be >= sequential baseline (${baseRes.stats.totalUtility})`,
        );
      } finally {
        inspectStore.close();
      }
    } finally {
      await engine.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
