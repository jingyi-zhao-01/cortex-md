/**
 * Atomic multi-agent inbox staging and promotion layer.
 * Uses temp-file + renameSync so concurrent agents never collide or leave partial files.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseMemoryMarkdown, renderMemoryMarkdown } from './markdown.mjs';

/**
 * Create a filesystem-safe slug from an arbitrary title (ASCII + CJK).
 *
 * @param {string} title
 * @returns {string}
 */
function slugify(title) {
  const cleaned = String(title || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff\u3400-\u4dbf]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'note';
}

/**
 * Format YYYY-MM-DD in UTC for deterministic filename prefixes.
 *
 * @param {number} tsMs
 * @returns {string}
 */
function formatDatePrefix(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/**
 * Atomically write text to `destPath` using a unique sibling temp file + renameSync.
 *
 * @param {string} destPath
 * @param {string} content
 */
export function writeFileAtomic(destPath, content) {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Atomically write a new note into `<dataDir>/inbox/`.
 *
 * @param {string} dataDir
 * @param {{
 *   domain?: string,
 *   category?: string,
 *   title: string,
 *   l0?: string,
 *   overview?: string,
 *   details?: string,
 *   tags?: string[],
 *   author?: string,
 * }} note
 * @returns {{ id: string, path: string, filename: string }}
 */
export function writeInboxNote(
  dataDir,
  {
    domain = 'global',
    category = 'event',
    title,
    l0 = '',
    overview = '',
    details = '',
    tags = [],
    author = '',
  }
) {
  const inboxDir = path.join(dataDir, 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });

  const nowMs = Date.now();
  const datePrefix = formatDatePrefix(nowMs);
  const slug = slugify(title);
  const shortUuid = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  const filename = `${datePrefix}-${slug}-${shortUuid}.md`;
  const id = `inbox/${filename}`;
  const finalPath = path.join(inboxDir, filename);

  const resolvedTitle = title || 'Untitled Note';
  const resolvedL0 =
    l0 ||
    (overview || details || resolvedTitle)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);

  const content = renderMemoryMarkdown({
    id,
    domain,
    category,
    title: resolvedTitle,
    l0: resolvedL0,
    l1: overview,
    l2: details,
    tags,
    author,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });

  writeFileAtomic(finalPath, content);

  return {
    id,
    path: finalPath,
    filename,
  };
}

/**
 * List all pending Markdown notes in `<dataDir>/inbox/`, parsed via `parseMemoryMarkdown`.
 *
 * @param {string} dataDir
 */
export function listInboxNotes(dataDir) {
  const inboxDir = path.join(dataDir, 'inbox');
  if (!fs.existsSync(inboxDir)) {
    return [];
  }

  const entries = fs.readdirSync(inboxDir, { withFileTypes: true });
  const notes = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue;

    const fullPath = path.join(inboxDir, entry.name);
    let stat;
    let raw;
    try {
      stat = fs.statSync(fullPath);
      raw = fs.readFileSync(fullPath, 'utf8');
    } catch {
      // File may have been concurrently promoted/removed
      continue;
    }

    const parsed = parseMemoryMarkdown(raw, {
      relPath: `inbox/${entry.name}`,
      mtimeMs: stat.mtimeMs,
    });
    notes.push({
      ...parsed,
      filename: entry.name,
      path: fullPath,
    });
  }

  notes.sort((a, b) => a.createdAtMs - b.createdAtMs || a.filename.localeCompare(b.filename));
  return notes;
}

/**
 * Promote a note from `<dataDir>/inbox/<filename>` into `global/` or `domains/<domain>/` atomically.
 *
 * @param {string} dataDir
 * @param {string} filename
 * @param {{ targetDomain?: string, targetRelPath?: string }} [options]
 * @returns {{ id: string, path: string, domain: string, filename: string }}
 */
export function promoteInboxNote(dataDir, filename, { targetDomain, targetRelPath } = {}) {
  if (!filename || typeof filename !== 'string' || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    throw new Error(`Invalid inbox filename: ${filename}`);
  }

  const inboxDir = path.join(dataDir, 'inbox');
  const srcPath = path.join(inboxDir, filename);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Inbox note not found: ${filename}`);
  }

  const stat = fs.statSync(srcPath);
  const raw = fs.readFileSync(srcPath, 'utf8');
  const parsed = parseMemoryMarkdown(raw, {
    relPath: `inbox/${filename}`,
    mtimeMs: stat.mtimeMs,
  });

  let destRelPath;
  let finalDomain;

  if (targetRelPath) {
    const cleanRel = targetRelPath
      .replace(/\\/g, '/')
      .replace(/^(\.\/)+/, '')
      .replace(/^\/+/, '');
    if (cleanRel.includes('..')) {
      throw new Error(`Invalid targetRelPath: ${targetRelPath}`);
    }
    destRelPath = cleanRel.endsWith('.md') ? cleanRel : `${cleanRel}.md`;
    if (targetDomain) {
      finalDomain = targetDomain;
    } else if (destRelPath.startsWith('domains/')) {
      finalDomain = destRelPath.split('/')[1] || 'global';
    } else {
      finalDomain = 'global';
    }
  } else {
    finalDomain = (targetDomain || parsed.domain || 'global').trim() || 'global';
    destRelPath =
      finalDomain === 'global'
        ? `global/${filename}`
        : `domains/${finalDomain}/${filename}`;
  }

  const resolvedDataDir = path.resolve(dataDir);
  const destPath = path.resolve(resolvedDataDir, destRelPath);
  if (!destPath.startsWith(resolvedDataDir + path.sep)) {
    throw new Error(`Target path escapes dataDir: ${destRelPath}`);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  // Update frontmatter id & domain cleanly, write atomically to destination, then remove inbox file
  const updatedContent = renderMemoryMarkdown({
    ...parsed,
    id: destRelPath,
    domain: finalDomain,
    updatedAtMs: Date.now(),
  });

  writeFileAtomic(destPath, updatedContent);
  fs.unlinkSync(srcPath);

  return {
    id: destRelPath,
    path: destPath,
    domain: finalDomain,
    filename: path.posix.basename(destRelPath),
  };
}
