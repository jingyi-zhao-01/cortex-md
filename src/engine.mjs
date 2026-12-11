import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export function resolveDefaultDataDir() {
  return (
    process.env.CORTEX_MD_HOME ||
    process.env.LOCAL_CONTEXT_HOME ||
    process.env.LOCAL_CONTEXT_DIR ||
    path.join(os.homedir(), '.cortex-md')
  );
}

function normalizeDocsMap(rawDocs) {
  if (!rawDocs) return new Map();
  if (rawDocs instanceof Map) return rawDocs;
  if (Array.isArray(rawDocs)) {
    const map = new Map();
    for (const doc of rawDocs) {
      if (doc && typeof doc.id === 'string' && doc.id) {
        map.set(doc.id, doc);
      }
    }
    return map;
  }
  if (typeof rawDocs === 'object') {
    return new Map(Object.entries(rawDocs));
  }
  return new Map();
}

function formatDocL2(doc) {
  if (!doc) return null;
  if (typeof doc.raw === 'string' && doc.raw.trim()) return doc.raw;
  if (typeof doc.content === 'string' && doc.content.trim()) return doc.content;

  const parts = [];
  if (doc.title) parts.push(`# ${doc.title}`);
  if (doc.l0) parts.push(`> ${doc.l0}`);

  const overview =
    typeof doc.overview === 'string' && doc.overview.trim()
      ? doc.overview.trim()
      : typeof doc.l1 === 'string' && doc.l1.trim()
        ? doc.l1.trim()
        : '';
  if (overview) {
    parts.push(`## Overview\n\n${overview}`);
  }

  const details =
    typeof doc.details === 'string' && doc.details.trim()
      ? doc.details.trim()
      : typeof doc.l2 === 'string' && doc.l2.trim()
        ? doc.l2.trim()
        : typeof doc.body === 'string' && doc.body.trim()
          ? doc.body.trim()
          : '';
  if (details && details !== overview) {
    parts.push(`## Details\n\n${details}`);
  }

  if (parts.length > 0) {
    return parts.join('\n\n').trim();
  }
  return JSON.stringify(doc, null, 2);
}

export function formatRelevantContext(items, resolvedDomain) {
  const domain = resolvedDomain?.domain || 'global';
  if (!Array.isArray(items) || items.length === 0) {
    return `<relevant-context domain="${domain}" count="0">\nNo relevant context entries found.\n</relevant-context>`;
  }

  const lines = [`<relevant-context domain="${domain}" count="${items.length}">`];
  for (const item of items) {
    const category = item.category || 'note';
    const tier = item.tier || 'L0';
    const uri = item.uri || `ctx://${item.id}`;
    const title = item.title ? `${item.title} — ` : '';
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    const body = title && text.startsWith(item.title) ? text : `${title}${text}`;
    lines.push(`- [${category}|${tier}] (${uri}) ${body}`.trimEnd());
  }
  lines.push('Tip: Call context_read(id) for full L2 details on L0/L1/uri entries.');
  lines.push('</relevant-context>');
  return lines.join('\n');
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return tags.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof tags === 'string') {
    return tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Create a cortex-md engine instance.
 * Lazily imports `./store/index.mjs` and `./algo/index.mjs` only when not injected.
 */
export function createEngine({ dataDir, store, algo, autoSync = true } = {}) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : resolveDefaultDataDir();
  const hasExplicitDataDir = Boolean(dataDir);
  let resolvedStore = store || null;
  let resolvedAlgo = algo || null;
  let synced = false;

  async function ensureStore() {
    if (!resolvedStore) {
      const storeMod = await import('./store/index.mjs');
      resolvedStore = new storeMod.ContextStore({ dataDir: resolvedDataDir });
    }
    return resolvedStore;
  }

  async function ensureAlgo() {
    if (!resolvedAlgo) {
      resolvedAlgo = await import('./algo/index.mjs');
    }
    return resolvedAlgo;
  }

  async function maybeAutoSync(s) {
    if (autoSync && !synced && typeof s.sync === 'function') {
      await s.sync();
      synced = true;
    }
  }

  return {
    dataDir: resolvedDataDir,

    async init() {
      let aliasesCreated = false;
      const shouldManageFs = !store || hasExplicitDataDir;
      if (shouldManageFs) {
        fs.mkdirSync(resolvedDataDir, { recursive: true });
        const aliasesPath = path.join(resolvedDataDir, 'aliases.json');
        if (!fs.existsSync(aliasesPath)) {
          const skeleton = {
            aliases: {},
            related: {},
          };
          fs.writeFileSync(aliasesPath, `${JSON.stringify(skeleton, null, 2)}\n`, 'utf8');
          aliasesCreated = true;
        }
      }

      const s = await ensureStore();
      if (typeof s.init === 'function') {
        await s.init();
      }
      return {
        dataDir: resolvedDataDir,
        initialized: true,
        aliasesCreated,
      };
    },

    async sync() {
      const s = await ensureStore();
      const result = await s.sync();
      synced = true;
      return result;
    },

    async recall({
      query,
      domain,
      cwd,
      repo,
      bot,
      group,
      maxTokens = 1600,
      limit = 10,
      lambda = 0.72,
      recordExposure = true,
      rrfK,
      rrfWeights,
      categoryCeilings,
    } = {}) {
      if (typeof query !== 'string' || !query.trim()) {
        throw new Error('recall requires a non-empty query string');
      }

      const t0 = performance.now();
      const [s, a] = await Promise.all([ensureStore(), ensureAlgo()]);
      await maybeAutoSync(s);

      const aliasesConfig =
        typeof s.loadAliases === 'function' ? (await s.loadAliases()) || { aliases: {} } : { aliases: {} };

      const resolvedDomain = a.resolveDomain(
        { domain, cwd, repo, bot, group },
        aliasesConfig,
      );

      const candidateLimit = Math.max(1, Number(limit) || 10) * 4;
      const [bm25Hits, vectorHits] = await Promise.all([
        Promise.resolve(s.searchBM25(query, { limit: candidateLimit })),
        Promise.resolve(s.searchVector(query, { limit: candidateLimit })),
      ]);

      const safeBm25 = Array.isArray(bm25Hits) ? bm25Hits : [];
      const safeVector = Array.isArray(vectorHits) ? vectorHits : [];

      const candidateIds = [
        ...new Set(
          [...safeBm25.map((h) => h.id), ...safeVector.map((h) => h.id)].filter(Boolean),
        ),
      ];

      const rawDocs =
        candidateIds.length > 0 ? await s.getDocsWithAccess(candidateIds) : new Map();
      const docsById = normalizeDocsMap(rawDocs);

      const rankArgs = {
        bm25Hits: safeBm25,
        vectorHits: safeVector,
        docsById,
        currentDomain: resolvedDomain?.domain || 'global',
        relatedDomains: resolvedDomain?.relatedDomains || [],
        nowMs: Date.now(),
        limit,
        maxTokens,
        lambda,
      };
      if (rrfK !== undefined) rankArgs.rrfK = rrfK;
      if (rrfWeights !== undefined) rankArgs.rrfWeights = rrfWeights;
      if (categoryCeilings !== undefined) rankArgs.categoryCeilings = categoryCeilings;

      const ranked = a.rankAndAssemble(rankArgs) || { items: [], stats: {} };
      const items = Array.isArray(ranked.items) ? ranked.items : [];
      const stats = ranked.stats || {};

      if (recordExposure && items.length > 0 && typeof s.recordExposure === 'function') {
        await s.recordExposure(items.map((item) => item.id));
      }

      const contextText = formatRelevantContext(items, resolvedDomain);
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;

      return {
        contextText,
        items,
        resolvedDomain,
        stats,
        latencyMs,
      };
    },

    async read({ id } = {}) {
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('read requires a non-empty id');
      }
      const cleanId = id.trim().replace(/^ctx:\/\//, '');
      const s = await ensureStore();
      const doc = await s.getDoc(cleanId);
      if (!doc) {
        return { doc: null, l2Text: null };
      }
      if (typeof s.recordRead === 'function') {
        await s.recordRead(cleanId);
      }
      return {
        doc,
        l2Text: formatDocL2(doc),
      };
    },

    async index({ domain } = {}) {
      const s = await ensureStore();
      const globalIndex = (await s.getDomainIndex('global')) || '';
      const targetDomain = domain && domain !== 'global' ? domain : null;
      const domainIndex = targetDomain ? (await s.getDomainIndex(targetDomain)) || '' : null;

      const sections = [];
      if (globalIndex.trim()) {
        sections.push(`<!-- domain: global -->\n${globalIndex.trim()}`);
      }
      if (targetDomain && domainIndex && domainIndex.trim()) {
        sections.push(`<!-- domain: ${targetDomain} -->\n${domainIndex.trim()}`);
      }

      return {
        domain: targetDomain || 'global',
        globalIndex,
        domainIndex,
        text: sections.join('\n\n'),
      };
    },

    async write({
      domain = 'global',
      category = 'note',
      title,
      l0,
      overview = '',
      details = '',
      tags = [],
      direct = false,
      author = '',
    } = {}) {
      if (typeof title !== 'string' || !title.trim()) {
        throw new Error('write requires a non-empty title');
      }
      if (typeof l0 !== 'string' || !l0.trim()) {
        throw new Error('write requires a non-empty l0 summary');
      }

      const s = await ensureStore();
      const note = {
        domain: domain || 'global',
        category: category || 'note',
        title: title.trim(),
        l0: l0.trim(),
        overview: typeof overview === 'string' ? overview : '',
        details: typeof details === 'string' ? details : '',
        tags: normalizeTags(tags),
        author: typeof author === 'string' ? author : '',
      };

      const written = await s.writeNote(note, { direct: Boolean(direct) });
      let syncResult = null;
      if (direct && typeof s.sync === 'function') {
        syncResult = await s.sync();
        synced = true;
      }

      return {
        ...written,
        direct: Boolean(direct),
        synced: Boolean(direct && syncResult !== null),
        ...(syncResult ? { syncResult } : {}),
      };
    },

    async stats() {
      const s = await ensureStore();
      const storeStats = (await s.getStats()) || {};
      let inboxCount = typeof storeStats.inboxCount === 'number' ? storeStats.inboxCount : 0;
      if (typeof s.listInbox === 'function') {
        const inbox = await s.listInbox();
        if (Array.isArray(inbox)) {
          inboxCount = inbox.length;
        }
      }
      return {
        ...storeStats,
        inboxCount,
      };
    },

    async close() {
      if (resolvedStore && typeof resolvedStore.close === 'function') {
        await resolvedStore.close();
      }
    },
  };
}
