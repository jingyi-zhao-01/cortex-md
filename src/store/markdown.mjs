/**
 * Markdown source-of-truth parser and canonical renderer for cortex-md.
 * Zero external dependencies (no external YAML library).
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { estimateTokens } from './tokenizer.mjs';

const VALID_CATEGORIES = new Set([
  'preference',
  'architecture',
  'entity',
  'experience',
  'decision',
  'event',
]);

/**
 * Normalize a relative file path to POSIX format without leading ./ or /.
 *
 * @param {string} relPath
 * @returns {string}
 */
function normalizeRelPath(relPath) {
  if (!relPath || typeof relPath !== 'string') return '';
  return relPath
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * Infer domain from POSIX relative path.
 * - "global/..." -> "global"
 * - "domains/<name>/..." -> "<name>"
 * - otherwise -> "global"
 *
 * @param {string} relPath
 * @returns {string}
 */
function inferDomainFromPath(relPath) {
  const norm = normalizeRelPath(relPath);
  if (norm.startsWith('domains/')) {
    const parts = norm.split('/');
    if (parts.length >= 2 && parts[1]) {
      return parts[1];
    }
  }
  return 'global';
}

/**
 * Unquote a YAML scalar value.
 *
 * @param {string} raw
 * @returns {string}
 */
function unquoteScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Parse an inline YAML array like `[a, "b, c", 'd']`.
 *
 * @param {string} raw
 * @returns {string[]}
 */
function parseInlineArray(raw) {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];

  const items = [];
  let cur = '';
  let quote = null;
  let escape = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const val = unquoteScalar(cur);
      if (val) items.push(val);
      cur = '';
      continue;
    }
    cur += ch;
  }

  const tail = unquoteScalar(cur);
  if (tail) items.push(tail);
  return items;
}

/**
 * Parse YAML-like frontmatter block at the top of a Markdown file.
 *
 * @param {string} text
 * @returns {{ meta: Record<string, any>, body: string }}
 */
function extractFrontmatter(text) {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { meta: {}, body: normalized };
  }

  const endIdx = normalized.indexOf('\n---', 3);
  if (endIdx === -1) {
    return { meta: {}, body: normalized };
  }

  const afterFence = endIdx + 4;
  // Ensure closing --- is on its own line
  if (afterFence < normalized.length && normalized[afterFence] !== '\n') {
    return { meta: {}, body: normalized };
  }

  const fmBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(afterFence).replace(/^\n+/, '');
  const meta = {};

  const lines = fmBlock.split('\n');
  let currentListKey = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // Multi-line YAML list item
    if (currentListKey && /^\s*-\s+/.test(line)) {
      const itemVal = unquoteScalar(line.replace(/^\s*-\s+/, ''));
      if (itemVal) {
        meta[currentListKey].push(itemVal);
      }
      continue;
    }

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      currentListKey = null;
      continue;
    }

    const key = line.slice(0, colonIdx).trim();
    const rawVal = line.slice(colonIdx + 1).trim();
    currentListKey = null;

    if (!key) continue;

    if (rawVal === '') {
      // Could be start of a multi-line list (e.g. tags:\n  - foo)
      meta[key] = [];
      currentListKey = key;
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      meta[key] = parseInlineArray(rawVal);
    } else {
      meta[key] = unquoteScalar(rawVal);
    }
  }

  return { meta, body };
}

/**
 * Parse a timestamp value (ISO string, numeric string, or number) to epoch ms.
 *
 * @param {any} val
 * @param {number} fallbackMs
 * @returns {number}
 */
function parseTimestampMs(val, fallbackMs) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.trunc(val);
  }
  if (typeof val === 'string' && val.trim()) {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return Math.trunc(fallbackMs);
}

/**
 * Extract named `## Section` blocks from Markdown body.
 *
 * @param {string} body
 * @returns {{ overview: string | null, details: string | null, firstH1: string | null }}
 */
function extractSections(body) {
  const lines = body.split('\n');
  let firstH1 = null;
  let currentSection = null;
  const buffers = {
    overview: [],
    details: [],
  };
  let sawOverview = false;
  let sawDetails = false;

  for (const line of lines) {
    if (!firstH1) {
      const h1Match = line.match(/^#\s+(.+?)\s*$/);
      if (h1Match) {
        firstH1 = h1Match[1].trim();
        continue;
      }
    }

    const h2Match = line.match(/^##\s+(.+?)\s*$/);
    if (h2Match) {
      const heading = h2Match[1].trim().toLowerCase();
      if (heading === 'overview') {
        currentSection = 'overview';
        sawOverview = true;
      } else if (heading === 'details') {
        currentSection = 'details';
        sawDetails = true;
      } else {
        currentSection = null;
      }
      continue;
    }

    if (currentSection) {
      buffers[currentSection].push(line);
    }
  }

  return {
    overview: sawOverview ? buffers.overview.join('\n').trim() : null,
    details: sawDetails ? buffers.details.join('\n').trim() : null,
    firstH1,
  };
}

/**
 * Strip lightweight markdown formatting for clean L0 abstracts.
 *
 * @param {string} text
 * @returns {string}
 */
function stripInlineMarkdown(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Derive fallback L0 abstract (<= 180 chars) from first non-heading sentence.
 *
 * @param {string} body
 * @param {string} title
 * @returns {string}
 */
function deriveL0(body, title) {
  const lines = body.split('\n');
  const paragraphLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed.startsWith('<!--')) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    paragraphLines.push(trimmed.replace(/^[-*+]\s+/, ''));
  }

  const rawPara = stripInlineMarkdown(paragraphLines.join(' '));
  if (!rawPara) {
    return title.slice(0, 180);
  }

  // Extract first sentence (English or CJK sentence terminators)
  const sentMatch = rawPara.match(/^(.+?[。！？.!?])(?:\s|$)/);
  const sentence = sentMatch ? sentMatch[1].trim() : rawPara;
  if (sentence.length <= 180) {
    return sentence;
  }
  return `${sentence.slice(0, 177).trimEnd()}...`;
}

/**
 * Derive fallback L1 overview (<= 500 chars) from headings + first paragraph.
 *
 * @param {string} body
 * @returns {string}
 */
function deriveL1(body) {
  const lines = body.split('\n');
  const headings = [];
  const firstPara = [];
  let inFirstPara = false;
  let doneFirstPara = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#{1,3}\s+/.test(trimmed)) {
      headings.push(trimmed.replace(/^#{1,3}\s+/, '').trim());
      if (inFirstPara) doneFirstPara = true;
      continue;
    }
    if (!doneFirstPara) {
      if (!trimmed) {
        if (inFirstPara) doneFirstPara = true;
        continue;
      }
      if (!trimmed.startsWith('```') && !trimmed.startsWith('<!--')) {
        inFirstPara = true;
        firstPara.push(trimmed);
      }
    }
  }

  const parts = [];
  if (headings.length > 0) {
    parts.push(headings.join(' / '));
  }
  if (firstPara.length > 0) {
    parts.push(firstPara.join(' '));
  }

  const combined = parts.join('\n').trim();
  if (combined.length <= 500) {
    return combined;
  }
  return `${combined.slice(0, 497).trimEnd()}...`;
}

/**
 * Derive a readable title from a file's relative path.
 *
 * @param {string} relPath
 * @returns {string}
 */
function titleFromRelPath(relPath) {
  if (!relPath) return 'Untitled';
  const base = path.posix.basename(normalizeRelPath(relPath), '.md');
  return base.replace(/[-_]+/g, ' ').trim() || 'Untitled';
}

/**
 * Parse a memory Markdown document into the canonical ContextStore document record.
 *
 * @param {string} rawText
 * @param {{ relPath?: string, mtimeMs?: number }} [options]
 */
export function parseMemoryMarkdown(rawText, { relPath = '', mtimeMs } = {}) {
  const text = typeof rawText === 'string' ? rawText : '';
  const nowMs = typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) ? mtimeMs : Date.now();
  const { meta, body } = extractFrontmatter(text);
  const { overview, details, firstH1 } = extractSections(body);

  const normalizedRel = normalizeRelPath(relPath);
  const id = normalizedRel || normalizeRelPath(typeof meta.id === 'string' ? meta.id : '') || 'untitled.md';
  const uri = `ctx://${id}`;

  const domain =
    typeof meta.domain === 'string' && meta.domain.trim()
      ? meta.domain.trim()
      : inferDomainFromPath(id);

  const rawCategory = typeof meta.category === 'string' ? meta.category.trim().toLowerCase() : '';
  const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : rawCategory || 'entity';

  const title =
    (typeof meta.title === 'string' && meta.title.trim()) ||
    firstH1 ||
    titleFromRelPath(id);

  const l1 = overview !== null ? overview : deriveL1(body);
  const l2 = details !== null ? details : body.trim();
  const l0 =
    (typeof meta.l0 === 'string' && meta.l0.trim()) ||
    deriveL0(overview !== null ? overview : body, title);

  let tags = [];
  if (Array.isArray(meta.tags)) {
    tags = meta.tags.map((t) => String(t).trim()).filter(Boolean);
  } else if (typeof meta.tags === 'string' && meta.tags.trim()) {
    tags = meta.tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }

  const createdAtMs = parseTimestampMs(meta.created_at, nowMs);
  const updatedAtMs = parseTimestampMs(meta.updated_at, nowMs);

  const contentHash = crypto.createHash('sha256').update(text, 'utf8').digest('hex');

  const tokens = {
    uri: estimateTokens(uri),
    l0: estimateTokens(l0),
    l1: estimateTokens(l1),
    l2: estimateTokens(l2),
  };

  return {
    id,
    uri,
    domain,
    category,
    title,
    l0,
    l1,
    l2,
    tags,
    tokens,
    embedding: null,
    contentHash,
    createdAtMs,
    updatedAtMs,
  };
}

/**
 * Quote a YAML scalar string safely when needed.
 *
 * @param {string} value
 * @returns {string}
 */
function formatYamlScalar(value) {
  const s = String(value ?? '');
  if (
    s === '' ||
    /[:#\[\]{}&*!|>'"%@`,\n\r\t]/.test(s) ||
    /^\s|\s$/.test(s) ||
    /^(true|false|null|yes|no|~)$/i.test(s)
  ) {
    const escaped = s
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
    return `"${escaped}"`;
  }
  return s;
}

/**
 * Render a document record to canonical frontmatter + ## Overview + ## Details Markdown.
 *
 * @param {object} doc
 * @returns {string}
 */
export function renderMemoryMarkdown(doc) {
  const lines = ['---'];
  if (doc.id) lines.push(`id: ${formatYamlScalar(doc.id)}`);
  lines.push(`domain: ${formatYamlScalar(doc.domain || 'global')}`);
  lines.push(`category: ${formatYamlScalar(doc.category || 'entity')}`);
  lines.push(`title: ${formatYamlScalar(doc.title || 'Untitled')}`);
  lines.push(`l0: ${formatYamlScalar(doc.l0 || '')}`);

  const tags = Array.isArray(doc.tags) ? doc.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  if (tags.length > 0) {
    lines.push(`tags: [${tags.map(formatYamlScalar).join(', ')}]`);
  } else {
    lines.push('tags: []');
  }

  if (doc.author) {
    lines.push(`author: ${formatYamlScalar(doc.author)}`);
  }

  const createdMs = typeof doc.createdAtMs === 'number' ? doc.createdAtMs : Date.now();
  const updatedMs = typeof doc.updatedAtMs === 'number' ? doc.updatedAtMs : createdMs;
  lines.push(`created_at: ${new Date(createdMs).toISOString()}`);
  lines.push(`updated_at: ${new Date(updatedMs).toISOString()}`);
  lines.push('---');
  lines.push('');
  lines.push(`# ${doc.title || 'Untitled'}`);
  lines.push('');
  lines.push('## Overview');
  lines.push('');
  if (doc.l1) {
    lines.push(String(doc.l1).trim());
    lines.push('');
  }
  lines.push('## Details');
  lines.push('');
  if (doc.l2) {
    lines.push(String(doc.l2).trim());
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Render a compact L0 INDEX.md for a domain.
 *
 * @param {string} domain
 * @param {Array<{ uri: string, id: string, category: string, title: string, l0: string }>} docs
 * @returns {string}
 */
export function renderDomainIndex(domain, docs = []) {
  const sorted = [...docs].sort((a, b) => a.id.localeCompare(b.id));
  const lines = [
    `# Domain Index: ${domain}`,
    '',
    '<!-- Auto-generated by cortex-md. Do not edit manually. -->',
    '',
  ];

  if (sorted.length === 0) {
    lines.push('_No documents indexed._');
    lines.push('');
    return lines.join('\n');
  }

  for (const doc of sorted) {
    const cleanL0 = String(doc.l0 || '').replace(/\s+/g, ' ').trim();
    const cleanTitle = String(doc.title || doc.id).replace(/\s+/g, ' ').trim();
    lines.push(`- \`${doc.uri}\` [${doc.category}] **${cleanTitle}** — ${cleanL0}`);
  }
  lines.push('');
  return lines.join('\n');
}
