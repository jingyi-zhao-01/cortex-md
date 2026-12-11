/**
 * ContextStore facade combining Markdown source-of-truth, SQLite WAL/FTS5/Vector DB,
 * pluggable embeddings, and atomic multi-agent inbox.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { ContextDatabase } from './db.mjs';
import {
  LocalHashEmbedder,
  OpenAICompatEmbedder,
  cosineSimilarity,
  createEmbedder,
} from './embeddings.mjs';
import {
  listInboxNotes,
  promoteInboxNote,
  writeFileAtomic,
  writeInboxNote,
} from './inbox.mjs';
import {
  parseMemoryMarkdown,
  renderDomainIndex,
  renderMemoryMarkdown,
} from './markdown.mjs';
import {
  estimateTokens,
  prepareFtsQuery,
  prepareFtsText,
  tokenizeText,
} from './tokenizer.mjs';

/**
 * Recursively collect Markdown files under `rootDir`, skipping dotfiles,
 * dot-directories, and auto-generated `INDEX.md` files.
 *
 * @param {string} rootDir
 * @param {string} baseDataDir
 * @returns {Array<{ relPath: string, fullPath: string }>}
 */
function walkMarkdownFiles(rootDir, baseDataDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }

  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        if (!entry.name.endsWith('.md')) continue;
        if (entry.name === 'INDEX.md') continue;
        const relPath = path.relative(baseDataDir, fullPath).replace(/\\/g, '/');
        results.push({ relPath, fullPath });
      }
    }
  }

  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

/**
 * Build the text representation used to generate a document's embedding vector.
 *
 * @param {object} doc
 * @returns {string}
 */
function buildEmbeddingText(doc) {
  const parts = [doc.title, doc.l0, doc.l1];
  if (Array.isArray(doc.tags) && doc.tags.length > 0) {
    parts.push(doc.tags.join(' '));
  }
  if (doc.l2) {
    parts.push(doc.l2.slice(0, 1200));
  }
  return parts.filter(Boolean).join('\n');
}

/**
 * Sanitize a slug for direct note filenames.
 *
 * @param {string} title
 * @returns {string}
 */
function slugifyDirect(title) {
  const cleaned = String(title || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff\u3400-\u4dbf]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'note';
}

export class ContextStore {
  /**
   * @param {{ dataDir?: string, embedder?: LocalHashEmbedder | OpenAICompatEmbedder }} [options]
   */
  constructor({ dataDir, embedder } = {}) {
    this.dataDir = path.resolve(
      dataDir ||
        process.env.CORTEX_MD_HOME ||
        process.env.LOCAL_CONTEXT_HOME ||
        process.env.LOCAL_CONTEXT_DIR ||
        path.join(os.homedir(), '.cortex-md')
    );
    this.embedder = embedder || createEmbedder();
    this.dbPath = path.join(this.dataDir, '.index', 'context.sqlite');
    this.db = null;
  }

  /**
   * Ensure directory structure exists and open the SQLite database.
   */
  init() {
    fs.mkdirSync(path.join(this.dataDir, 'global'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'domains'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, '.index'), { recursive: true });

    if (!this.db || this.db.closed) {
      this.db = new ContextDatabase(this.dbPath);
    }
    return this;
  }

  _ensureInit() {
    if (!this.db || this.db.closed) {
      this.init();
    }
  }

  /**
   * Incrementally synchronize Markdown files under `global/` and `domains/`
   * into the SQLite index and regenerate per-domain `INDEX.md` files.
   *
   * @returns {Promise<{ added: number, updated: number, deleted: number, unchanged: number, total: number, durationMs: number }>}
   */
  async sync() {
    const startMs = performance.now();
    this._ensureInit();

    const files = [
      ...walkMarkdownFiles(path.join(this.dataDir, 'global'), this.dataDir),
      ...walkMarkdownFiles(path.join(this.dataDir, 'domains'), this.dataDir),
    ];

    const existingHashes = this.db.getDocHashes();
    const validIds = new Set();

    let added = 0;
    let updated = 0;
    let unchanged = 0;

    const toIndex = [];

    for (const { relPath, fullPath } of files) {
      validIds.add(relPath);

      let raw;
      let stat;
      try {
        stat = fs.statSync(fullPath);
        raw = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }

      const hash = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      const prev = existingHashes.get(relPath);

      if (prev && prev.contentHash === hash && prev.embedModel === this.embedder.name) {
        unchanged++;
        continue;
      }

      if (prev) {
        updated++;
      } else {
        added++;
      }

      const parsed = parseMemoryMarkdown(raw, { relPath, mtimeMs: stat.mtimeMs });
      toIndex.push(parsed);
    }

    if (toIndex.length > 0) {
      const embedTexts = toIndex.map(buildEmbeddingText);
      const vectors = await this.embedder.embedBatch(embedTexts);
      for (let i = 0; i < toIndex.length; i++) {
        toIndex[i].embedding = vectors[i] ?? null;
        toIndex[i].embedModel = this.embedder.name;
        this.db.upsertDoc(toIndex[i]);
      }
    }

    const deleted = this.db.deleteMissing(validIds);

    this._regenerateDomainIndexes();

    const durationMs = Number((performance.now() - startMs).toFixed(2));
    return {
      added,
      updated,
      deleted,
      unchanged,
      total: validIds.size,
      durationMs,
    };
  }

  /**
   * Regenerate `INDEX.md` for `global` and every domain directory.
   */
  _regenerateDomainIndexes() {
    const allDocs = this.db.getAllDocs();
    const byDomain = new Map();
    byDomain.set('global', []);

    // Include existing domain directories even if currently empty
    const domainsRoot = path.join(this.dataDir, 'domains');
    if (fs.existsSync(domainsRoot)) {
      for (const entry of fs.readdirSync(domainsRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          byDomain.set(entry.name, []);
        }
      }
    }

    for (const doc of allDocs) {
      if (!byDomain.has(doc.domain)) {
        byDomain.set(doc.domain, []);
      }
      byDomain.get(doc.domain).push(doc);
    }

    for (const [domain, docs] of byDomain.entries()) {
      const indexPath =
        domain === 'global'
          ? path.join(this.dataDir, 'global', 'INDEX.md')
          : path.join(this.dataDir, 'domains', domain, 'INDEX.md');
      const rendered = renderDomainIndex(domain, docs);

      let existing = null;
      try {
        existing = fs.readFileSync(indexPath, 'utf8');
      } catch {
        existing = null;
      }

      if (existing !== rendered) {
        writeFileAtomic(indexPath, rendered);
      }
    }
  }

  /**
   * BM25 full-text search via SQLite FTS5.
   *
   * @param {string} query
   * @param {{ limit?: number, domain?: string | null }} [opts]
   */
  searchBM25(query, opts) {
    this._ensureInit();
    return this.db.searchBM25(query, opts);
  }

  /**
   * Semantic vector search: embeds query string (or uses provided Float32Array)
   * then performs cosine similarity scan over indexed documents.
   *
   * @param {string | Float32Array | number[]} query
   * @param {{ limit?: number, domain?: string | null }} [opts]
   */
  async searchVector(query, opts) {
    this._ensureInit();
    let vec;
    if (query instanceof Float32Array || Array.isArray(query)) {
      vec = query;
    } else if (typeof query === 'string' && query.trim()) {
      vec = await this.embedder.embed(query);
    } else {
      return [];
    }
    return this.db.searchVector(vec, opts);
  }

  /**
   * Get a single indexed document by ID.
   *
   * @param {string} id
   */
  getDoc(id) {
    this._ensureInit();
    return this.db.getDocById(id);
  }

  /**
   * Get multiple indexed documents with their `accesses` history attached.
   *
   * @param {string[]} ids
   */
  getDocsWithAccess(ids) {
    this._ensureInit();
    if (!Array.isArray(ids) || ids.length === 0) {
      return [];
    }
    const accessMap = this.db.getAccessMap(ids);
    const docs = [];
    for (const id of ids) {
      const doc = this.db.getDocById(id);
      if (doc) {
        doc.accesses = accessMap.get(id) ?? [];
        docs.push(doc);
      }
    }
    return docs;
  }

  /**
   * Read the auto-generated `INDEX.md` content for a domain.
   *
   * @param {string} [domain='global']
   * @returns {string | null}
   */
  getDomainIndex(domain = 'global') {
    const indexPath =
      domain === 'global'
        ? path.join(this.dataDir, 'global', 'INDEX.md')
        : path.join(this.dataDir, 'domains', domain, 'INDEX.md');
    try {
      return fs.readFileSync(indexPath, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Record 'expose' access events for one or more document IDs.
   *
   * @param {string | string[]} ids
   * @param {number} [tsMs]
   */
  recordExposure(ids, tsMs = Date.now()) {
    this._ensureInit();
    this.db.recordAccess(ids, 'expose', tsMs);
  }

  /**
   * Record a 'read' access event for a document ID.
   *
   * @param {string} id
   * @param {number} [tsMs]
   */
  recordRead(id, tsMs = Date.now()) {
    this._ensureInit();
    this.db.recordAccess([id], 'read', tsMs);
  }

  /**
   * Write a note either to the atomic multi-agent `inbox/` (default) or directly
   * into `global/` / `domains/<domain>/` when `{ direct: true }`.
   *
   * @param {object} note
   * @param {{ direct?: boolean }} [options]
   */
  async writeNote(note, { direct = false } = {}) {
    this._ensureInit();
    if (!direct) {
      return writeInboxNote(this.dataDir, note);
    }

    const domain = (note.domain || 'global').trim() || 'global';
    const category = (note.category || 'event').trim() || 'event';
    const title = note.title || 'Untitled Note';
    const nowMs = Date.now();
    const datePrefix = new Date(nowMs).toISOString().slice(0, 10);
    const shortUuid = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    const filename = note.filename || `${datePrefix}-${slugifyDirect(title)}-${shortUuid}.md`;

    const relPath =
      domain === 'global'
        ? `global/${filename}`
        : `domains/${domain}/${filename}`;
    const destPath = path.join(this.dataDir, relPath);

    const overview = note.overview ?? note.l1 ?? '';
    const details = note.details ?? note.l2 ?? '';
    const l0 =
      note.l0 ||
      (overview || details || title).replace(/\s+/g, ' ').trim().slice(0, 180);

    const content = renderMemoryMarkdown({
      id: relPath,
      domain,
      category,
      title,
      l0,
      l1: overview,
      l2: details,
      tags: note.tags || [],
      author: note.author || '',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });

    writeFileAtomic(destPath, content);

    const parsed = parseMemoryMarkdown(content, { relPath, mtimeMs: nowMs });
    parsed.embedding = await this.embedder.embed(buildEmbeddingText(parsed));
    parsed.embedModel = this.embedder.name;
    this.db.upsertDoc(parsed);
    this._regenerateDomainIndexes();

    return {
      id: relPath,
      path: destPath,
      filename,
    };
  }

  /**
   * List pending inbox notes.
   */
  listInbox() {
    return listInboxNotes(this.dataDir);
  }

  /**
   * Promote an inbox note into `global/` or `domains/<domain>/`.
   *
   * @param {string} filename
   * @param {{ targetDomain?: string, targetRelPath?: string }} [opts]
   */
  promoteInbox(filename, opts) {
    return promoteInboxNote(this.dataDir, filename, opts);
  }

  /**
   * Load optional `<dataDir>/aliases.json` domain alias mapping.
   *
   * @returns {Record<string, any>}
   */
  loadAliases() {
    const aliasesPath = path.join(this.dataDir, 'aliases.json');
    if (!fs.existsSync(aliasesPath)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(aliasesPath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  /**
   * Return store statistics from SQLite.
   */
  getStats() {
    this._ensureInit();
    return this.db.getStats();
  }

  /**
   * Close the underlying database connection.
   */
  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

export {
  ContextDatabase,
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
  tokenizeText,
  writeFileAtomic,
  writeInboxNote,
};
