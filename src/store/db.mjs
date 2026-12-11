/**
 * SQLite WAL + FTS5 + Float32 vector index backed by Node.js 24+ built-in `node:sqlite`.
 * Zero external npm dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cosineSimilarity } from './embeddings.mjs';
import { prepareFtsQuery, prepareFtsText } from './tokenizer.mjs';

/**
 * Encode a Float32Array as a Uint8Array view for SQLite BLOB storage.
 *
 * @param {Float32Array | number[] | null | undefined} vec
 * @returns {Uint8Array | null}
 */
function encodeEmbedding(vec) {
  if (!vec || vec.length === 0) return null;
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

/**
 * Decode a SQLite BLOB (Uint8Array / Buffer) into an aligned Float32Array.
 *
 * @param {Uint8Array | null | undefined} blob
 * @returns {Float32Array | null}
 */
function decodeEmbedding(blob) {
  if (!blob || blob.byteLength === 0 || blob.byteLength % 4 !== 0) {
    return null;
  }
  // Always copy into an aligned ArrayBuffer to avoid offset alignment RangeError
  const aligned = new ArrayBuffer(blob.byteLength);
  new Uint8Array(aligned).set(blob);
  return new Float32Array(aligned);
}

/**
 * Convert a SQLite row from `docs` into the canonical ContextStore document record.
 *
 * @param {Record<string, any>} row
 */
function rowToDoc(row) {
  return {
    id: row.id,
    uri: row.uri,
    domain: row.domain,
    category: row.category,
    title: row.title,
    l0: row.l0,
    l1: row.l1,
    l2: row.l2,
    tags: JSON.parse(row.tags_json || '[]'),
    tokens: JSON.parse(row.tokens_json || '{"uri":0,"l0":0,"l1":0,"l2":0}'),
    embedding: decodeEmbedding(row.embedding),
    contentHash: row.content_hash,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export class ContextDatabase {
  /**
   * @param {string} dbPath Path to SQLite file or ':memory:'
   */
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath && dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.closed = false;

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS docs (
        id TEXT PRIMARY KEY,
        uri TEXT NOT NULL,
        domain TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        l0 TEXT NOT NULL,
        l1 TEXT NOT NULL,
        l2 TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        tokens_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        embed_model TEXT,
        embedding BLOB,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_docs_domain ON docs(domain);
      CREATE INDEX IF NOT EXISTS idx_docs_category ON docs(category);

      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        id UNINDEXED,
        domain UNINDEXED,
        title_tok,
        l0_tok,
        l1_tok,
        l2_tok,
        tags_tok,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS access_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        ts_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_access_log_doc_ts ON access_log(doc_id, ts_ms);
    `);

    // Prepared statements for hot paths
    this._stmtUpsertDoc = this.db.prepare(`
      INSERT INTO docs (
        id, uri, domain, category, title, l0, l1, l2,
        tags_json, tokens_json, content_hash, embed_model, embedding,
        created_at_ms, updated_at_ms
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        uri = excluded.uri,
        domain = excluded.domain,
        category = excluded.category,
        title = excluded.title,
        l0 = excluded.l0,
        l1 = excluded.l1,
        l2 = excluded.l2,
        tags_json = excluded.tags_json,
        tokens_json = excluded.tokens_json,
        content_hash = excluded.content_hash,
        embed_model = excluded.embed_model,
        embedding = excluded.embedding,
        created_at_ms = excluded.created_at_ms,
        updated_at_ms = excluded.updated_at_ms
    `);
    this._stmtDeleteFts = this.db.prepare('DELETE FROM docs_fts WHERE id = ?');
    this._stmtInsertFts = this.db.prepare(`
      INSERT INTO docs_fts (id, domain, title_tok, l0_tok, l1_tok, l2_tok, tags_tok)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this._stmtDeleteDoc = this.db.prepare('DELETE FROM docs WHERE id = ?');
    this._stmtGetDoc = this.db.prepare('SELECT * FROM docs WHERE id = ?');
    this._stmtInsertAccess = this.db.prepare(
      'INSERT INTO access_log (doc_id, event_type, ts_ms) VALUES (?, ?, ?)'
    );
  }

  /**
   * Run a synchronous function inside a SQLite transaction.
   *
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  _transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error if transaction already aborted
      }
      throw err;
    }
  }

  /**
   * Transactional upsert of a document into `docs` and `docs_fts`.
   *
   * @param {object} doc
   */
  upsertDoc(doc) {
    const tags = Array.isArray(doc.tags) ? doc.tags : [];
    const tokens = doc.tokens || { uri: 0, l0: 0, l1: 0, l2: 0 };
    const blob = encodeEmbedding(doc.embedding);
    const embedModel = doc.embedModel ?? null;

    this._transaction(() => {
      this._stmtUpsertDoc.run(
        doc.id,
        doc.uri,
        doc.domain,
        doc.category,
        doc.title,
        doc.l0,
        doc.l1,
        doc.l2,
        JSON.stringify(tags),
        JSON.stringify(tokens),
        doc.contentHash,
        embedModel,
        blob,
        doc.createdAtMs,
        doc.updatedAtMs
      );
      this._stmtDeleteFts.run(doc.id);
      this._stmtInsertFts.run(
        doc.id,
        doc.domain,
        prepareFtsText(doc.title),
        prepareFtsText(doc.l0),
        prepareFtsText(doc.l1),
        prepareFtsText(doc.l2),
        prepareFtsText(tags.join(' '))
      );
    });
  }

  /**
   * Remove any indexed documents whose IDs are not present in `validIdsSet`.
   *
   * @param {Set<string> | Iterable<string>} validIdsSet
   * @returns {number} Number of deleted documents
   */
  deleteMissing(validIdsSet) {
    const valid = validIdsSet instanceof Set ? validIdsSet : new Set(validIdsSet);
    const rows = this.db.prepare('SELECT id FROM docs').all();
    const toDelete = [];
    for (const row of rows) {
      if (!valid.has(row.id)) {
        toDelete.push(row.id);
      }
    }
    if (toDelete.length === 0) return 0;

    this._transaction(() => {
      for (const id of toDelete) {
        this._stmtDeleteDoc.run(id);
        this._stmtDeleteFts.run(id);
      }
    });
    return toDelete.length;
  }

  /**
   * Fetch a single document record by ID.
   *
   * @param {string} id
   */
  getDocById(id) {
    const row = this._stmtGetDoc.get(id);
    return row ? rowToDoc(row) : null;
  }

  /**
   * Fetch all indexed documents, optionally filtered by domain.
   *
   * @param {{ domain?: string | null }} [options]
   */
  getAllDocs({ domain = null } = {}) {
    const rows = domain
      ? this.db.prepare('SELECT * FROM docs WHERE domain = ? ORDER BY id ASC').all(domain)
      : this.db.prepare('SELECT * FROM docs ORDER BY id ASC').all();
    return rows.map(rowToDoc);
  }

  /**
   * Return a Map of `id -> { contentHash, embedModel }` for incremental sync.
   *
   * @returns {Map<string, { contentHash: string, embedModel: string | null }>}
   */
  getDocHashes() {
    const rows = this.db.prepare('SELECT id, content_hash, embed_model FROM docs').all();
    const map = new Map();
    for (const row of rows) {
      map.set(row.id, {
        contentHash: row.content_hash,
        embedModel: row.embed_model ?? null,
      });
    }
    return map;
  }

  /**
   * Full-text BM25 search via SQLite FTS5.
   * Returns `[{ id, score }]` sorted descending (higher score = better match).
   *
   * @param {string} query
   * @param {{ limit?: number, domain?: string | null }} [options]
   * @returns {Array<{ id: string, score: number }>}
   */
  searchBM25(query, { limit = 30, domain = null } = {}) {
    const ftsQuery = prepareFtsQuery(query);
    if (!ftsQuery) {
      return [];
    }

    const safeLimit = Math.max(1, Math.trunc(limit));
    // Column order in docs_fts: id(0), domain(1), title_tok(2), l0_tok(3), l1_tok(4), l2_tok(5), tags_tok(6)
    const sql = domain
      ? `
        SELECT id, bm25(docs_fts, 0.0, 0.0, 3.0, 2.0, 1.5, 1.0, 2.5) AS rank
        FROM docs_fts
        WHERE docs_fts MATCH ? AND domain = ?
        ORDER BY rank ASC
        LIMIT ?
      `
      : `
        SELECT id, bm25(docs_fts, 0.0, 0.0, 3.0, 2.0, 1.5, 1.0, 2.5) AS rank
        FROM docs_fts
        WHERE docs_fts MATCH ?
        ORDER BY rank ASC
        LIMIT ?
      `;

    const rows = domain
      ? this.db.prepare(sql).all(ftsQuery, domain, safeLimit)
      : this.db.prepare(sql).all(ftsQuery, safeLimit);

    return rows.map((row) => ({
      id: row.id,
      // FTS5 bm25() returns negative scores where more negative = better match
      score: row.rank < 0 ? -row.rank : 0,
    }));
  }

  /**
   * Exact Float32 cosine similarity scan over indexed documents.
   * Returns `[{ id, score }]` sorted descending.
   *
   * @param {Float32Array | number[]} queryEmbedding
   * @param {{ limit?: number, domain?: string | null }} [options]
   * @returns {Array<{ id: string, score: number }>}
   */
  searchVector(queryEmbedding, { limit = 30, domain = null } = {}) {
    if (!queryEmbedding || queryEmbedding.length === 0) {
      return [];
    }

    const safeLimit = Math.max(1, Math.trunc(limit));
    const rows = domain
      ? this.db
          .prepare('SELECT id, embedding FROM docs WHERE domain = ? AND embedding IS NOT NULL')
          .all(domain)
      : this.db.prepare('SELECT id, embedding FROM docs WHERE embedding IS NOT NULL').all();

    const scored = [];
    for (const row of rows) {
      const vec = decodeEmbedding(row.embedding);
      if (!vec || vec.length !== queryEmbedding.length) continue;
      const score = cosineSimilarity(queryEmbedding, vec);
      if (Number.isFinite(score)) {
        scored.push({ id: row.id, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, safeLimit);
  }

  /**
   * Record access events ('expose' or 'read') for one or more document IDs.
   *
   * @param {string | string[]} docIds
   * @param {'expose' | 'read'} eventType
   * @param {number} [tsMs]
   */
  recordAccess(docIds, eventType, tsMs = Date.now()) {
    if (eventType !== 'expose' && eventType !== 'read') {
      throw new Error(`Invalid eventType: ${eventType}. Expected 'expose' or 'read'.`);
    }
    const ids = Array.isArray(docIds) ? docIds : [docIds];
    const validIds = ids.filter((id) => typeof id === 'string' && id.length > 0);
    if (validIds.length === 0) return;

    const ts = Math.trunc(tsMs);
    this._transaction(() => {
      for (const id of validIds) {
        this._stmtInsertAccess.run(id, eventType, ts);
      }
    });
  }

  /**
   * Fetch access history for a list of document IDs.
   *
   * @param {string[]} docIds
   * @returns {Map<string, Array<{ eventType: 'expose' | 'read', tsMs: number }>>}
   */
  getAccessMap(docIds) {
    const map = new Map();
    if (!Array.isArray(docIds) || docIds.length === 0) {
      return map;
    }

    const uniqueIds = [...new Set(docIds.filter((id) => typeof id === 'string' && id.length > 0))];
    for (const id of uniqueIds) {
      map.set(id, []);
    }
    if (uniqueIds.length === 0) {
      return map;
    }

    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT doc_id, event_type, ts_ms FROM access_log WHERE doc_id IN (${placeholders}) ORDER BY ts_ms ASC, id ASC`
      )
      .all(...uniqueIds);

    for (const row of rows) {
      const list = map.get(row.doc_id);
      if (list) {
        list.push({
          eventType: row.event_type,
          tsMs: row.ts_ms,
        });
      }
    }

    return map;
  }

  /**
   * Return aggregate statistics for the database.
   */
  getStats() {
    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM docs').get();
    const domainRows = this.db
      .prepare('SELECT domain, COUNT(*) AS count FROM docs GROUP BY domain ORDER BY domain ASC')
      .all();
    const categoryRows = this.db
      .prepare('SELECT category, COUNT(*) AS count FROM docs GROUP BY category ORDER BY category ASC')
      .all();
    const accessRows = this.db
      .prepare('SELECT event_type, COUNT(*) AS count FROM access_log GROUP BY event_type')
      .all();

    const byDomain = {};
    for (const r of domainRows) {
      byDomain[r.domain] = r.count;
    }
    const byCategory = {};
    for (const r of categoryRows) {
      byCategory[r.category] = r.count;
    }

    let expose = 0;
    let read = 0;
    for (const r of accessRows) {
      if (r.event_type === 'expose') expose = r.count;
      else if (r.event_type === 'read') read = r.count;
    }

    let dbSizeBytes = 0;
    if (this.dbPath && this.dbPath !== ':memory:') {
      try {
        dbSizeBytes = fs.statSync(this.dbPath).size;
      } catch {
        dbSizeBytes = 0;
      }
    }

    return {
      totalDocs: totalRow ? totalRow.count : 0,
      byDomain,
      byCategory,
      accessLog: {
        total: expose + read,
        expose,
        read,
      },
      dbSizeBytes,
    };
  }

  /**
   * Close the underlying SQLite connection safely.
   */
  close() {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
