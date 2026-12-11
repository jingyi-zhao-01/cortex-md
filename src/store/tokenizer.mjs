/**
 * CJK-aware + code-identifier-aware tokenizer and FTS5 query builder.
 * Zero external dependencies.
 */

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const WORD_RE = /[A-Za-z0-9_]+/g;

/**
 * Split a code identifier (camelCase, PascalCase, snake_case, numbers) into
 * lowercase sub-tokens while also preserving the original identifier.
 *
 * @param {string} word
 * @returns {string[]}
 */
function splitCodeIdentifier(word) {
  const lower = word.toLowerCase();
  const out = [lower];

  // Split on underscores first, then camelCase/PascalCase/digit boundaries.
  const parts = word
    .split(/_+/)
    .filter(Boolean)
    .flatMap((segment) =>
      segment
        // FooBar -> Foo Bar, XMLParser -> XML Parser, foo2Bar -> foo 2 Bar
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Za-z])([0-9])/g, '$1 $2')
        .replace(/([0-9])([A-Za-z])/g, '$1 $2')
        .split(/\s+/)
        .filter(Boolean)
    )
    .map((p) => p.toLowerCase());

  if (parts.length > 1) {
    for (const p of parts) {
      if (p !== lower) {
        out.push(p);
      }
    }
  }

  return out;
}

/**
 * Extract CJK overlapping bigrams (or single char for 1-char runs).
 *
 * @param {string} run
 * @returns {string[]}
 */
function cjkBigrams(run) {
  if (run.length <= 1) {
    return run.length === 1 ? [run] : [];
  }
  const bigrams = [];
  for (let i = 0; i < run.length - 1; i++) {
    bigrams.push(run.slice(i, i + 2));
  }
  return bigrams;
}

/**
 * Tokenize arbitrary text into an array of normalized search tokens:
 * - CJK runs -> overlapping bigrams (1-char runs -> single char)
 * - ASCII/code words -> lowercased original + camelCase/snake_case sub-tokens
 *
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeText(text) {
  if (!text || typeof text !== 'string') {
    return [];
  }

  const tokens = [];

  for (const match of text.matchAll(CJK_RUN_RE)) {
    const bigrams = cjkBigrams(match[0]);
    for (const b of bigrams) {
      tokens.push(b);
    }
  }

  for (const match of text.matchAll(WORD_RE)) {
    const parts = splitCodeIdentifier(match[0]);
    for (const p of parts) {
      tokens.push(p);
    }
  }

  return tokens;
}

/**
 * Prepare text for indexing into SQLite FTS5 (unicode61).
 *
 * @param {string} text
 * @returns {string}
 */
export function prepareFtsText(text) {
  return tokenizeText(text).join(' ');
}

/**
 * Convert an arbitrary user query (CJK + English + code symbols + punctuation)
 * into a safe SQLite FTS5 MATCH expression. Never throws syntax errors.
 *
 * @param {string} rawQuery
 * @returns {string}
 */
export function prepareFtsQuery(rawQuery) {
  if (!rawQuery || typeof rawQuery !== 'string') {
    return '';
  }

  const rawTokens = tokenizeText(rawQuery);
  if (rawTokens.length === 0) {
    return '';
  }

  const seen = new Set();
  const quoted = [];
  for (const tok of rawTokens) {
    if (!tok || seen.has(tok)) continue;
    seen.add(tok);
    // Double-quoting in FTS5 neutralizes operators (AND, OR, NOT, NEAR, *, :, etc.)
    const safe = tok.replace(/"/g, '""');
    quoted.push(`"${safe}"`);
  }

  return quoted.join(' OR ');
}

/**
 * CJK-aware integer token estimator.
 * Approximates modern BPE tokenizers (~0.75 tokens per CJK char, ~0.25 tokens per ASCII/other char).
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text || typeof text !== 'string') {
    return 0;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }

  const cjkMatches = trimmed.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = trimmed.length - cjkCount;

  const est = Math.ceil(cjkCount * 0.75 + nonCjkCount / 4);
  return Math.max(1, est);
}
