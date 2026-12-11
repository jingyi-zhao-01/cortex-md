import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parseArgs, runCli, HELP_TEXT } from '../src/cli.mjs';
import { createEngine } from '../src/engine.mjs';
import { createMcpHandler, startStdioMcpServer, TOOLS } from '../src/mcp/server.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../src/cli.mjs');

function createMockStore(overrides = {}) {
  const calls = {
    init: 0,
    sync: 0,
    searchBM25: [],
    searchVector: [],
    getDocsWithAccess: [],
    getDoc: [],
    getDomainIndex: [],
    recordExposure: [],
    recordRead: [],
    writeNote: [],
    listInbox: 0,
    loadAliases: 0,
    getStats: 0,
    close: 0,
  };

  const docs = new Map([
    [
      'infra/sqlite-wal',
      {
        id: 'infra/sqlite-wal',
        uri: 'ctx://infra/sqlite-wal',
        domain: 'infra',
        category: 'decision',
        title: 'SQLite WAL Mode',
        l0: 'Enable WAL mode for concurrent local readers.',
        overview: 'WAL mode avoids reader/writer lock contention.',
        details: 'Run PRAGMA journal_mode=WAL; and PRAGMA busy_timeout=5000;',
        accesses: [],
      },
    ],
    [
      'global/conventions',
      {
        id: 'global/conventions',
        uri: 'ctx://global/conventions',
        domain: 'global',
        category: 'preference',
        title: 'Zero Dependency ESM',
        l0: 'Use Node 24 built-ins only with ESM modules.',
        overview: 'Avoid third-party packages for local tooling.',
        details: 'Prefer node:sqlite, node:test, and native fetch.',
        accesses: [],
      },
    ],
  ]);

  const store = {
    calls,
    docs,
    async init() {
      calls.init += 1;
    },
    async sync() {
      calls.sync += 1;
      return { added: 1, updated: 0, deleted: 0, unchanged: 1, total: 2, durationMs: 4 };
    },
    searchBM25(query, opts) {
      calls.searchBM25.push({ query, opts });
      return [
        { id: 'infra/sqlite-wal', score: 12.5 },
        { id: 'global/conventions', score: 6.1 },
      ];
    },
    async searchVector(query, opts) {
      calls.searchVector.push({ query, opts });
      return [
        { id: 'infra/sqlite-wal', score: 0.91 },
        { id: 'global/conventions', score: 0.72 },
      ];
    },
    getDoc(id) {
      calls.getDoc.push(id);
      return docs.get(id) || null;
    },
    getDocsWithAccess(ids) {
      calls.getDocsWithAccess.push(ids);
      const result = new Map();
      for (const id of ids) {
        if (docs.has(id)) result.set(id, docs.get(id));
      }
      return result;
    },
    getDomainIndex(domain) {
      calls.getDomainIndex.push(domain);
      if (domain === 'global') return '# Global Index\n- Zero Dependency ESM';
      if (domain === 'infra') return '# Infra Index\n- SQLite WAL Mode';
      return '';
    },
    recordExposure(ids) {
      calls.recordExposure.push(ids);
    },
    recordRead(id) {
      calls.recordRead.push(id);
    },
    writeNote(note, opts) {
      calls.writeNote.push({ note, opts });
      return {
        id: `${note.domain}/new-note`,
        path: opts?.direct
          ? `/tmp/domains/${note.domain}/new-note.md`
          : `/tmp/inbox/new-note.md`,
        filename: 'new-note.md',
      };
    },
    listInbox() {
      calls.listInbox += 1;
      return ['2026-12-11-a.md', '2026-12-11-b.md'];
    },
    loadAliases() {
      calls.loadAliases += 1;
      return {
        aliases: {
          '/home/dev/infra': { domain: 'infra', relatedDomains: ['ops'] },
        },
      };
    },
    getStats() {
      calls.getStats += 1;
      return {
        totalDocs: 2,
        domains: { global: 1, infra: 1 },
        dbSizeBytes: 16384,
      };
    },
    close() {
      calls.close += 1;
    },
    ...overrides,
  };

  return store;
}

function createMockAlgo(overrides = {}) {
  const calls = {
    resolveDomain: [],
    rankAndAssemble: [],
  };

  const algo = {
    calls,
    resolveDomain(ctx, aliasesConfig) {
      calls.resolveDomain.push({ ctx, aliasesConfig });
      if (ctx.domain) {
        return { domain: ctx.domain, relatedDomains: ['global'], source: 'explicit' };
      }
      if (ctx.cwd && aliasesConfig?.aliases?.[ctx.cwd]) {
        const entry = aliasesConfig.aliases[ctx.cwd];
        return {
          domain: entry.domain,
          relatedDomains: entry.relatedDomains || [],
          source: 'cwd-alias',
        };
      }
      return { domain: 'global', relatedDomains: [], source: 'default' };
    },
    rankAndAssemble(args) {
      calls.rankAndAssemble.push(args);
      const items = [];
      for (const [id, doc] of args.docsById.entries()) {
        items.push({
          id,
          uri: doc.uri || `ctx://${id}`,
          domain: doc.domain,
          category: doc.category,
          title: doc.title,
          tier: 'L0',
          text: doc.l0,
          tokens: 18,
          utility: 0.9,
          scores: { rrf: 0.85, actr: 0.4 },
        });
      }
      return {
        items: items.slice(0, args.limit),
        stats: { totalTokens: items.length * 18, candidateCount: args.docsById.size },
      };
    },
    ...overrides,
  };

  return algo;
}

function makeBufferStream() {
  let text = '';
  return {
    stream: {
      write(chunk) {
        text += String(chunk);
        return true;
      },
    },
    getText() {
      return text;
    },
  };
}

describe('createEngine (mocked store + algo)', () => {
  it('initializes directory and creates aliases.json skeleton if absent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lce-init-test-'));
    try {
      const store = createMockStore();
      const algo = createMockAlgo();
      const engine = createEngine({ dataDir: tmpDir, store, algo });

      const res = await engine.init();
      assert.equal(res.initialized, true);
      assert.equal(res.aliasesCreated, true);
      assert.equal(store.calls.init, 1);

      const aliasesFile = path.join(tmpDir, 'aliases.json');
      assert.equal(fs.existsSync(aliasesFile), true);
      const parsed = JSON.parse(fs.readFileSync(aliasesFile, 'utf8'));
      assert.deepEqual(parsed.aliases, {});

      // Second init should not overwrite existing aliases.json
      const res2 = await engine.init();
      assert.equal(res2.aliasesCreated, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recalls ranked context, deduplicates candidates, records exposure, and formats <relevant-context>', async () => {
    const store = createMockStore();
    const algo = createMockAlgo();
    const engine = createEngine({ store, algo, autoSync: true });

    const res = await engine.recall({
      query: 'sqlite wal',
      cwd: '/home/dev/infra',
      maxTokens: 1200,
      limit: 5,
    });

    assert.equal(store.calls.sync, 1);
    assert.equal(store.calls.searchBM25[0].opts.limit, 20);
    assert.equal(store.calls.searchVector[0].opts.limit, 20);
    assert.deepEqual(store.calls.getDocsWithAccess[0], ['infra/sqlite-wal', 'global/conventions']);
    assert.equal(res.resolvedDomain.domain, 'infra');
    assert.equal(res.items.length, 2);
    assert.deepEqual(store.calls.recordExposure, [['infra/sqlite-wal', 'global/conventions']]);
    assert.match(res.contextText, /<relevant-context domain="infra" count="2">/);
    assert.match(res.contextText, /\[decision\|L0\] \(ctx:\/\/infra\/sqlite-wal\)/);
    assert.match(res.contextText, /Tip: Call context_read\(id\) for full L2 details/);
    assert.equal(typeof res.latencyMs, 'number');
  });

  it('handles plain-object getDocsWithAccess defensively and respects recordExposure=false', async () => {
    const store = createMockStore({
      getDocsWithAccess(ids) {
        const obj = {};
        for (const id of ids) {
          if (store.docs.has(id)) obj[id] = store.docs.get(id);
        }
        return obj;
      },
    });
    const algo = createMockAlgo();
    const engine = createEngine({ store, algo, autoSync: false });

    const res = await engine.recall({
      query: 'sqlite',
      domain: 'infra',
      recordExposure: false,
    });

    assert.equal(store.calls.sync, 0);
    assert.equal(store.calls.recordExposure.length, 0);
    assert.equal(algo.calls.rankAndAssemble[0].docsById instanceof Map, true);
    assert.equal(res.items.length, 2);
  });

  it('reads full L2 doc, strips ctx:// prefix, and reinforces ACT-R via recordRead', async () => {
    const store = createMockStore();
    const algo = createMockAlgo();
    const engine = createEngine({ store, algo });

    const res = await engine.read({ id: 'ctx://infra/sqlite-wal' });
    assert.equal(store.calls.getDoc[0], 'infra/sqlite-wal');
    assert.deepEqual(store.calls.recordRead, ['infra/sqlite-wal']);
    assert.equal(res.doc.title, 'SQLite WAL Mode');
    assert.match(res.l2Text, /# SQLite WAL Mode/);
    assert.match(res.l2Text, /PRAGMA journal_mode=WAL/);

    const missing = await engine.read({ id: 'ctx://infra/does-not-exist' });
    assert.equal(missing.doc, null);
    assert.equal(missing.l2Text, null);
    assert.equal(store.calls.recordRead.length, 1);
  });

  it('returns global index and combines domain index when requested', async () => {
    const store = createMockStore();
    const engine = createEngine({ store, algo: createMockAlgo() });

    const globalOnly = await engine.index();
    assert.equal(globalOnly.domain, 'global');
    assert.match(globalOnly.text, /# Global Index/);
    assert.equal(globalOnly.domainIndex, null);

    const withInfra = await engine.index({ domain: 'infra' });
    assert.equal(withInfra.domain, 'infra');
    assert.match(withInfra.text, /# Global Index/);
    assert.match(withInfra.text, /# Infra Index/);
  });

  it('writes notes to inbox by default and syncs when direct=true', async () => {
    const store = createMockStore();
    const engine = createEngine({ store, algo: createMockAlgo() });

    const inboxRes = await engine.write({
      title: 'Inbox Note',
      l0: 'Short summary',
      tags: 'a, b',
    });
    assert.equal(inboxRes.direct, false);
    assert.equal(inboxRes.synced, false);
    assert.equal(store.calls.sync, 0);
    assert.deepEqual(store.calls.writeNote[0].note.tags, ['a', 'b']);

    const directRes = await engine.write({
      domain: 'infra',
      category: 'decision',
      title: 'Direct Note',
      l0: 'Committed directly',
      direct: true,
    });
    assert.equal(directRes.direct, true);
    assert.equal(directRes.synced, true);
    assert.equal(store.calls.sync, 1);
  });

  it('returns stats including inboxCount and closes cleanly', async () => {
    const store = createMockStore();
    const engine = createEngine({ store, algo: createMockAlgo() });

    const stats = await engine.stats();
    assert.equal(stats.totalDocs, 2);
    assert.equal(stats.inboxCount, 2);

    await engine.close();
    assert.equal(store.calls.close, 1);
  });
});

describe('MCP JSON-RPC handler & stdio server', () => {
  it('handles initialize, notifications/initialized, ping, and tools/list', async () => {
    const engine = createEngine({ store: createMockStore(), algo: createMockAlgo() });
    const handle = createMcpHandler(engine);

    const initRes = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' } },
    });
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.protocolVersion, '2024-11-05');
    assert.equal(initRes.result.serverInfo.name, 'cortex-md');
    assert.deepEqual(initRes.result.capabilities, { tools: {} });

    const notifRes = await handle({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notifRes, null);

    const pingRes = await handle({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(pingRes.result, {});

    const listRes = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.equal(listRes.result.tools.length, 5);
    assert.deepEqual(
      listRes.result.tools.map((t) => t.name),
      TOOLS.map((t) => t.name),
    );
  });

  it('dispatches tools/call for all 5 tools', async () => {
    const store = createMockStore();
    const engine = createEngine({ store, algo: createMockAlgo() });
    const handle = createMcpHandler(engine);

    // 1. context_recall
    const recallRes = await handle({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'context_recall',
        arguments: { query: 'sqlite wal', domain: 'infra', max_tokens: 800, limit: 3 },
      },
    });
    assert.equal(recallRes.result.isError, undefined);
    assert.match(recallRes.result.content[0].text, /<relevant-context domain="infra"/);

    // 2. context_read
    const readRes = await handle({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'context_read', arguments: { id: 'ctx://infra/sqlite-wal' } },
    });
    assert.match(readRes.result.content[0].text, /# SQLite WAL Mode/);
    assert.deepEqual(store.calls.recordRead, ['infra/sqlite-wal']);

    // context_read not found
    const readMissing = await handle({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'context_read', arguments: { id: 'ctx://missing/doc' } },
    });
    assert.equal(readMissing.result.isError, true);
    assert.match(readMissing.result.content[0].text, /Document not found/);

    // 3. context_index
    const indexRes = await handle({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'context_index', arguments: { domain: 'infra' } },
    });
    assert.match(indexRes.result.content[0].text, /# Infra Index/);

    // 4. context_write
    const writeRes = await handle({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'context_write',
        arguments: {
          title: 'MCP Written Note',
          l0: 'Written through MCP tool',
          domain: 'infra',
          tags: ['mcp'],
          direct: true,
        },
      },
    });
    const writtenPayload = JSON.parse(writeRes.result.content[0].text);
    assert.equal(writtenPayload.direct, true);
    assert.equal(writtenPayload.synced, true);

    // 5. context_stats
    const statsRes = await handle({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'context_stats', arguments: {} },
    });
    const statsPayload = JSON.parse(statsRes.result.content[0].text);
    assert.equal(statsPayload.totalDocs, 2);
    assert.equal(statsPayload.inboxCount, 2);
  });

  it('handles unknown tools, invalid params, and unknown methods cleanly', async () => {
    const engine = createEngine({ store: createMockStore(), algo: createMockAlgo() });
    const handle = createMcpHandler(engine);

    const unknownTool = await handle({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });
    assert.equal(unknownTool.result.isError, true);
    assert.match(unknownTool.result.content[0].text, /Unknown tool/);

    const missingQuery = await handle({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'context_recall', arguments: {} },
    });
    assert.equal(missingQuery.error.code, -32602);

    const badMaxTokens = await handle({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'context_recall', arguments: { query: 'test', max_tokens: -5 } },
    });
    assert.equal(badMaxTokens.error.code, -32602);

    const missingWriteL0 = await handle({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'context_write', arguments: { title: 'Only Title' } },
    });
    assert.equal(missingWriteL0.error.code, -32602);

    const unknownMethod = await handle({
      jsonrpc: '2.0',
      id: 24,
      method: 'resources/list',
    });
    assert.equal(unknownMethod.error.code, -32601);
  });

  it('supports both newline-delimited JSON and Content-Length framing on stdio', async () => {
    const engine = createEngine({ store: createMockStore(), algo: createMockAlgo() });
    const input = new PassThrough();
    const output = new PassThrough();

    let outText = '';
    output.on('data', (chunk) => {
      outText += chunk.toString('utf8');
    });

    const server = startStdioMcpServer(engine, { input, output });

    // 1. Newline-delimited JSON
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);

    // 2. Content-Length framed JSON (split across two chunks)
    const clBody = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const clFrame = `Content-Length: ${Buffer.byteLength(clBody, 'utf8')}\r\n\r\n${clBody}`;
    input.write(clFrame.slice(0, 15));
    input.write(clFrame.slice(15));

    // 3. Invalid JSON -> Parse error (-32700)
    input.write('{bad json\n');

    await server.flush();
    server.stop();

    assert.match(outText, /\{"jsonrpc":"2\.0","id":1,"result":\{\}\}\n/);
    assert.match(outText, /Content-Length: \d+\r\n\r\n\{"jsonrpc":"2\.0","id":2,"result":\{"tools":\[/);
    assert.match(outText, /"code":-32700/);
  });
});

describe('CLI argument parser and command dispatch', () => {
  it('parses flags, equals syntax, booleans, and positionals', () => {
    const parsed = parseArgs([
      'recall',
      'sqlite',
      'wal',
      '--domain',
      'infra',
      '--max-tokens=900',
      '--limit',
      '5',
      '--json',
    ]);
    assert.equal(parsed.command, 'recall');
    assert.deepEqual(parsed.positionals, ['sqlite', 'wal']);
    assert.equal(parsed.flags.domain, 'infra');
    assert.equal(parsed.flags['max-tokens'], '900');
    assert.equal(parsed.flags.limit, '5');
    assert.equal(parsed.flags.json, true);

    assert.throws(() => parseArgs(['recall', '--domain']), /Missing value for --domain/);
    assert.throws(() => parseArgs(['recall', '--bogus']), /Unknown option/);
  });

  it('prints help for --help via runCli and executable subprocess', async () => {
    const out = makeBufferStream();
    const err = makeBufferStream();
    const code = await runCli(['--help'], { stdout: out.stream, stderr: err.stream });
    assert.equal(code, 0);
    assert.equal(out.getText(), HELP_TEXT);
    assert.equal(err.getText(), '');

    const sub = await execFileAsync(process.execPath, [CLI_PATH, '--help']);
    assert.match(sub.stdout, /cortex-md - Local-first algorithmic context engine/);
  });

  it('dispatches init, sync, recall, read, index, write, stats, and mcp commands', async () => {
    const store = createMockStore();
    const algo = createMockAlgo();
    const makeEngine = (opts) => createEngine({ ...opts, store, algo });

    // sync
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['sync'], {
        createEngineFn: makeEngine,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0);
      assert.match(out.getText(), /Synced 2 docs/);
    }

    // recall --json
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['recall', 'sqlite', 'wal', '--domain', 'infra', '--limit', '4', '--json'], {
        createEngineFn: makeEngine,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0);
      const payload = JSON.parse(out.getText());
      assert.equal(payload.resolvedDomain.domain, 'infra');
      assert.equal(payload.items.length, 2);
    }

    // read
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['read', 'ctx://infra/sqlite-wal'], {
        createEngineFn: makeEngine,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0);
      assert.match(out.getText(), /# SQLite WAL Mode/);
    }

    // index
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['index', '--domain', 'infra'], {
        createEngineFn: makeEngine,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0);
      assert.match(out.getText(), /# Infra Index/);
    }

    // write --direct
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(
        [
          'write',
          '--title',
          'CLI Note',
          '--l0',
          'Created via CLI',
          '--domain',
          'infra',
          '--tags',
          'cli,test',
          '--direct',
        ],
        {
          createEngineFn: makeEngine,
          stdout: out.stream,
          stderr: err.stream,
        },
      );
      assert.equal(code, 0);
      assert.match(out.getText(), /\(direct, synced\)/);
    }

    // stats --json
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['stats', '--json'], {
        createEngineFn: makeEngine,
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0);
      const stats = JSON.parse(out.getText());
      assert.equal(stats.inboxCount, 2);
    }

    // mcp
    {
      let mcpStarted = false;
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['mcp'], {
        createEngineFn: makeEngine,
        startMcpFn(eng) {
          assert.ok(eng);
          mcpStarted = true;
        },
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(code, 0);
      assert.equal(mcpStarted, true);
    }

    // error: missing required args & unknown command
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      assert.equal(
        await runCli(['recall'], { createEngineFn: makeEngine, stdout: out.stream, stderr: err.stream }),
        1,
      );
      assert.match(err.getText(), /recall requires a <query>/);
    }
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      assert.equal(
        await runCli(['unknown-cmd'], { createEngineFn: makeEngine, stdout: out.stream, stderr: err.stream }),
        1,
      );
      assert.match(err.getText(), /Unknown command/);
    }
  });
});
