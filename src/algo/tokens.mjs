/**
 * CJK-aware token estimation and similarity tokenization.
 * Zero external dependencies, deterministic Node.js ESM.
 */

// CJK Unified Ideographs, Extension A, Compatibility Ideographs, Kana, Hangul, CJK Symbols & Fullwidth
const CJK_CHAR_RE =
  /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/g;

// Contiguous CJK script runs (excluding pure punctuation) for bigram extraction
const CJK_RUN_RE =
  /[\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;

// Latin / code identifiers (letters, digits, underscores)
const LATIN_WORD_RE = /[A-Za-z0-9_]+/g;

/**
 * Estimate LLM token count for mixed CJK + Latin/code text.
 * - CJK characters: ~1.4 chars/token (~0.71 tokens/char)
 * - Latin / code characters: ~4 chars/token
 * Always returns an integer >= 0.
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;

  const cjkMatches = trimmed.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = trimmed.length - cjkCount;

  const estimated = cjkCount / 1.4 + otherCount / 4;
  return Math.max(1, Math.ceil(estimated));
}

/**
 * Split a code/Latin identifier on camelCase, PascalCase, snake_case, and digit transitions.
 *
 * @param {string} word
 * @returns {string[]}
 */
function splitIdentifier(word) {
  const parts = [];
  // Split on underscores first
  for (const seg of word.split('_')) {
    if (!seg) continue;
    // Insert boundaries for camelCase / acronymCase / letter-digit transitions
    const subParts = seg
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(' ');
    for (const sp of subParts) {
      if (sp) parts.push(sp.toLowerCase());
    }
  }
  return parts;
}

/**
 * Produce a Set of normalized tokens for fast Jaccard similarity scoring.
 * Includes:
 * - Lowercased original Latin/code words AND camelCase/snake_case sub-tokens
 * - CJK overlapping bigrams (or single char for 1-char CJK runs)
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function tokenizeForSimilarity(text) {
  const tokens = new Set();
  if (typeof text !== 'string' || text.length === 0) return tokens;

  // 1. Latin / code words
  const latinMatches = text.match(LATIN_WORD_RE);
  if (latinMatches) {
    for (const raw of latinMatches) {
      const lower = raw.toLowerCase();
      if (lower.length >= 2) {
        tokens.add(lower);
      }
      const parts = splitIdentifier(raw);
      for (const part of parts) {
        if (part.length >= 2) {
          tokens.add(part);
        }
      }
    }
  }

  // 2. CJK bigrams
  const cjkRuns = text.match(CJK_RUN_RE);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.add(run.slice(i, i + 2));
        }
      }
    }
  }

  return tokens;
}
