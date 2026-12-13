#!/usr/bin/env node
const helpers = existsSync(new URL("./dispatch-domain.mjs", import.meta.url)) ? "./" : "../";
const { dispatchDir, dispatchScope } = await import(helpers + "dispatch-domain.mjs");
const { inScope } = await import(helpers + "recall-scope.mjs");

/**
 * Antigravity PreInvocation hook for cortex-md A/B testing.
 *
 * Modes:
 *   - Default (hook): reads Antigravity PreInvocation JSON from stdin, checks
 *     deterministic A/B bucket via ab-router.mjs, and either:
 *       * Bucket B ("cortex-md"): calls `cortex-md recall --json`, injects
 *         compact `<relevant-context>` block, logs telemetry.
 *       * Bucket A ("openviking") + shadow: spawns detached `--shadow` child
 *         and outputs `{}` immediately in <10ms.
 *       * Bucket A ("openviking") without shadow: outputs `{}` immediately.
 *   - Shadow worker (`--shadow`): reads `{ conversationId, domain, query, config, mode }`
 *     from stdin, runs `cortex-md recall --json`, logs `{ bucket: "cortex-md-shadow", ... }`.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, readSync, statSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  appendAbEvent,
  decideBucket,
  estimateTokens,
  getAbConfigPath,
  getAbLogPath,
  getCortexHome,
  loadAbConfig,
} from "./ab-router.mjs";

const execFileAsync = promisify(execFile);

let _DatabaseSync = null;
try {
  ({ DatabaseSync: _DatabaseSync } = await import("node:sqlite"));
} catch {
  _DatabaseSync = null;
}

const MAX_QUERY_CHARS = 1000;
const MIN_QUERY_CHARS = 4;
const DEFAULT_MAX_TOKENS = 600;
const DEFAULT_LIMIT = 4;
const DEFAULT_MAX_TIER = "l1";
const CONTEXT_READ_TIP = "Tip: Call context_read(id) for full L2 details on L0/L1/uri entries.";

// ---------------------------------------------------------------------------
// Query sanitization (aligned with Antigravity / Orca PreInvocation inputs)
// ---------------------------------------------------------------------------

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;
const METADATA_TAG_RES = [
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g,
  /<relevant-memories>[\s\S]*?<\/relevant-memories>/gi,
  /<relevant-context>[\s\S]*?<\/relevant-context>/gi,
];
const QUOTED_ROOM_HISTORY_RE = /<quoted_room_history>[\s\S]*?<\/quoted_room_history>/gi;
const ORIGINAL_HUMAN_RE = /Original human instruction(?:\s*\([^)]*\))?:\s*/gi;
const WORKER_PREAMBLE_RE = /You are working inside Orca,\s*a multi-agent IDE\.\s*You are a dispatched worker\./i;
const WORKER_TASK_SPLIT_RE = /(?:^|\n)---\s*\n+=== TASK ===\s*\n/i;
const WORKER_TASK_FALLBACK_RE = /(?:^|\n)=== TASK ===\s*\n/i;
const ORCA_FENCED_BLOCK_RE = /\[(?:Orca(?::|\s+rules\s+update)|Your\s+(?:SOUL|MEMORY)\.md)[^\n]*\]\r?\n<<<\r?\n[\s\S]*?\r?\n>>>\s*/gi;
const ORCA_RULES_UPDATE_BLOCK_RE = /\[Orca rules update:[^\]]*\][\s\S]*?(?:(?:ORCA_CHAT_SCRATCH_DIR[^\n]*|orca-chat-visuals\/SKILL\.md[^\n]*)\n?|(?=\n(?:You are responding in the shared group|Original human instruction|\[Your (?:SOUL|MEMORY)\.md|\[Orca:)))/i;
const ORCA_SOUL_OR_MEMORY_PREAMBLE_RE = /\[Your\s+(?:SOUL|MEMORY)\.md\s+(?:was updated|changed)[^\]]*\][\s\S]*?(?=\n(?:You are responding in the shared group|Original human instruction|\[Orca(?::|\s+rules\s+update)|\[Your\s+(?:SOUL|MEMORY)\.md|---)\b)/gi;
const SHARED_GROUP_HEADER_RE = /^You are responding in the shared group\s+"[^"]+"\s+as\s+"[^"]+"\.[^\n]*(?:\n(?!\s*\n)[^\n]*)*\s*/i;
const SAVED_HISTORY_RE = /^The saved chat history below provides context for the new user message that follows it\.[\s\S]*?(?:New user message:|```)\s*/i;
const ORCA_LEADING_TAG_RE = /^\[(?:Orca(?::|\s+rules\s+update)|Your\s+(?:SOUL|MEMORY)\.md)[^\]]*\]\s*/i;
const ORCA_RESTART_ONLY_RE = /^Orca restarted\.\s+Resume the original unfinished user task\b[^\n]*$/i;
const ORCA_TIDY_UP_RE = /^Tidy-up:\s+tidy your memory using your chats since your last tidy-up\b/i;
const ORCA_FIRST_RUN_RE = /^## First run\s*\n+-\s*You are new\.\s+When Orca tells you that you were just created\b/i;
const INTERNAL_ORCA_MAIL_RE = /^─{3,}\s*From:\s+/i;
const SLASH_COMMAND_RE = /^\/[a-z][a-z0-9_-]*(?:\s|$)/i;
const LEADING_MENTION_RE = /^(?:@(?:[a-z0-9_.\-\[\]\u4e00-\u9fa5]+)[,，:：\s]*)+/i;
const MEMORY_INTENT_RE =
  /上次|之前|记得|历史|以前|曾经|原来|怎么修|什么方案|什么原因|什么规则|决定|规则|约定|规范|偏好|为什么|为何|哪次|什么时候|回顾|复盘|记忆|memory|memories|last\s+time|before|remember|recall|history|previously|how\s+did\s+we|what\s+did\s+we|why\s+did\s+we|decision|rule|convention|preference/i;
const SHORT_CONTEXT_FOLLOWUP_RE =
  /^(?:(?:请|麻烦|那|那就|先|直接|快|帮忙|帮我)?(?:继续|开始|执行|处理|清理|合并|提交|推送|发布|测试|验证|检查|看看|看下|看一下|试一下|试试|改一下|修一下|弄一下|跑一下|同意|可以|好的|行|收到)(?:吧|一下|呗|呀|哈|呢|了)?|(?:你|你们)?(?:怎么看|觉得呢|觉得怎么样|有(?:什么)?(?:看法|想法|意见|建议))|(?:do|run|fix|clean|merge|ship|try|check|push|deploy)\s+(?:it|this|that)(?:\s+(?:now|please|pls))?|what\s+do\s+you\s+think|how\s+about\s+(?:it|this|that)|any\s+(?:thoughts|ideas|updates?)|sounds?\s+good|looks?\s+good(?:\s+to\s+me)?|go\s+ahead(?:\s+and\s+do\s+it)?)$/i;

const TRIVIAL_ACKS = new Set([
  "1", "2", "3", "4", "5", "0",
  "ok", "okay", "k", "kk", "yes", "no", "y", "n", "yep", "yup", "nope", "nah",
  "done", "do it", "go", "go ahead", "go for it", "continue", "proceed", "carry on",
  "thanks", "thank you", "thx", "ty", "lgtm", "looks good", "sounds good",
  "sure", "got it", "understood", "noted", "ack", "roger", "agreed", "agree",
  "approved", "approve", "ship it", "merge it", "clean up", "cleanup",
  "wdyt", "thoughts", "any thoughts", "what do you think",
  "好", "好的", "好滴", "好哒", "好呀", "好嘞", "收到", "行", "行吧", "嗯", "嗯嗯",
  "可以", "同意", "赞同", "没问题", "了解", "明白", "知道了", "清楚了",
  "谢谢", "感谢", "多谢", "辛苦", "辛苦了", "完成", "完成了", "搞定", "搞定了",
  "继续", "开始", "开始吧", "执行", "执行吧", "做吧", "干吧", "上吧", "来吧", "走起",
  "清理", "清理吧", "删吧", "合并", "合并吧", "提交", "提交吧",
  "是的", "是", "对", "对的", "没错", "不是", "不用", "算了", "先不用", "暂停",
  "你怎么看", "你觉得呢", "你觉得怎么样", "怎么看", "有什么看法", "有什么建议",
  "看下", "看一下", "看看", "查一下", "检查一下", "试一下", "试试",
]);

export function stripLeadingMentions(text) {
  return String(text || "").replace(LEADING_MENTION_RE, "").trim();
}

export function hasMemoryIntent(text) {
  return MEMORY_INTENT_RE.test(String(text || ""));
}

export function isInternalOrcaMail(text) {
  return INTERNAL_ORCA_MAIL_RE.test(String(text || "").trim());
}

export function isSlashCommand(text) {
  return SLASH_COMMAND_RE.test(String(text || "").trim());
}

export function isTrivialQuery(text) {
  const normalized = stripLeadingMentions(text)
    .trim()
    .toLowerCase()
    .replace(/[\s.!?,。！？，、~～…]+$/g, "")
    .replace(/^[\s.!?,。！？，、~～…]+/g, "")
    .replace(/\s+/g, " ");
  if (!normalized) return true;
  if (hasMemoryIntent(normalized)) return false;
  if (TRIVIAL_ACKS.has(normalized)) return true;
  if (/^[\d\s\p{P}\p{S}]+$/u.test(normalized)) return true;
  if (normalized.length <= 24 && SHORT_CONTEXT_FOLLOWUP_RE.test(normalized)) return true;
  return false;
}

export function sanitizeUserText(rawText) {
  if (typeof rawText !== "string" || !rawText) return "";

  let text;
  const matches = [...rawText.matchAll(USER_REQUEST_RE)];
  if (matches.length > 0) {
    text = matches.map((m) => m[1]).join("\n\n");
  } else {
    text = rawText;
  }

  for (const re of METADATA_TAG_RES) {
    text = text.replace(re, "");
  }
  text = text.replace(QUOTED_ROOM_HISTORY_RE, "");

  const humanMatches = [...text.matchAll(ORIGINAL_HUMAN_RE)];
  if (humanMatches.length > 0) {
    const last = humanMatches[humanMatches.length - 1];
    text = text.slice(last.index + last[0].length);
  } else if (WORKER_PREAMBLE_RE.test(text)) {
    const splitMatch = text.match(WORKER_TASK_SPLIT_RE) || text.match(WORKER_TASK_FALLBACK_RE);
    if (splitMatch && typeof splitMatch.index === "number") {
      text = text.slice(splitMatch.index + splitMatch[0].length);
    }
  }

  text = text.replace(ORCA_FENCED_BLOCK_RE, "");
  text = text.replace(ORCA_RULES_UPDATE_BLOCK_RE, "");
  text = text.replace(ORCA_SOUL_OR_MEMORY_PREAMBLE_RE, "");
  text = text.trim();
  text = text.replace(SAVED_HISTORY_RE, "");
  text = text.trim();
  text = text.replace(SHARED_GROUP_HEADER_RE, "");
  text = text.trim();
  while (ORCA_LEADING_TAG_RE.test(text)) {
    text = text.replace(ORCA_LEADING_TAG_RE, "").trimStart();
  }
  text = text.trim();

  if (
    ORCA_RESTART_ONLY_RE.test(text) ||
    ORCA_TIDY_UP_RE.test(text) ||
    ORCA_FIRST_RUN_RE.test(text)
  ) {
    return "";
  }
  return text;
}

// ---------------------------------------------------------------------------
// Domain resolution via ~/.cortex-md/aliases.json
// ---------------------------------------------------------------------------

function normalizeSlug(raw) {
  if (typeof raw !== "string") return null;
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || null;
}

function expandHome(filePath, homeDir) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const expanded = filePath.trim().replace(/^~(?=$|[\\/])/, homeDir);
  return resolvePath(expanded);
}

function isPathInside(targetPath, parentDir) {
  const normTarget = resolvePath(targetPath);
  const normParent = resolvePath(parentDir);
  if (normTarget === normParent) return true;
  const prefix = normParent.endsWith(sep) ? normParent : normParent + sep;
  return normTarget.startsWith(prefix);
}

function splitRelativeSegments(targetPath, baseDir) {
  const normTarget = resolvePath(targetPath);
  const normBase = resolvePath(baseDir);
  const prefix = normBase.endsWith(sep) ? normBase : normBase + sep;
  if (!normTarget.startsWith(prefix)) return null;
  return normTarget.slice(prefix.length).split(/[\\/]+/).filter(Boolean);
}

function loadDomainAliases(aliasesPath, homeDir = homedir()) {
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(aliasesPath, "utf-8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const root =
    parsed.aliases && typeof parsed.aliases === "object" && !Array.isArray(parsed.aliases)
      ? parsed.aliases
      : parsed;

  const entries = [];
  for (const [domain, spec] of Object.entries(root)) {
    const canonical = normalizeSlug(domain);
    if (!canonical || !spec || typeof spec !== "object") continue;

    const toSet = (arr) => {
      const set = new Set();
      if (!Array.isArray(arr)) return set;
      for (const item of arr) {
        if (typeof item !== "string" || !item.trim()) continue;
        set.add(item.trim().toLowerCase());
        const slug = normalizeSlug(item);
        if (slug) set.add(slug);
      }
      return set;
    };

    const rawPrefixes = [];
    if (typeof spec.cwdPrefix === "string" && spec.cwdPrefix.trim()) rawPrefixes.push(spec.cwdPrefix.trim());
    if (Array.isArray(spec.cwdPrefix)) rawPrefixes.push(...spec.cwdPrefix);
    if (Array.isArray(spec.cwdPrefixes)) rawPrefixes.push(...spec.cwdPrefixes);

    entries.push({
      domain: canonical,
      repos: toSet(spec.repos),
      groupIds: toSet(spec.groupIds),
      groups: toSet(spec.groups),
      bots: toSet(spec.bots),
      cwdPrefixes: rawPrefixes.map((p) => expandHome(p, homeDir)).filter(Boolean),
    });
  }
  return entries;
}

function matchAlias(aliases, field, rawValue) {
  if (!rawValue || typeof rawValue !== "string") return null;
  const lower = rawValue.trim().toLowerCase();
  const slug = normalizeSlug(rawValue);
  for (const entry of aliases) {
    const set = entry[field];
    if (!set || set.size === 0) continue;
    if (set.has(lower) || (slug && set.has(slug))) return entry.domain;
  }
  return null;
}

function findGitRepoName(candidatePath, homeDir) {
  const botsBase = join(homeDir, ".orca", "bots");
  if (isPathInside(candidatePath, botsBase)) return null;
  let current = resolvePath(candidatePath);
  const normHome = resolvePath(homeDir);
  while (true) {
    if (isPathInside(current, botsBase) || current === normHome) return null;
    if (existsSync(join(current, ".git"))) return basename(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolveOrcaGroupFromDb({ conversationId, orcaSessionId, homeDir, orcaConfigDir }) {
  if (!_DatabaseSync) return null;
  const cfgDir = orcaConfigDir || dispatchDir(homeDir);
  if (!cfgDir || !cfgDir.startsWith("/")) return null;
  const orchDbPath = join(cfgDir, "orchestration.db");
  if (!existsSync(orchDbPath)) return null;

  let memberSessionId =
    typeof orcaSessionId === "string" && orcaSessionId.startsWith("bot-group-member-")
      ? orcaSessionId
      : null;

  if (!memberSessionId && typeof conversationId === "string" && conversationId.trim()) {
    const sessDbPath = join(cfgDir, "agent-session-domain.db");
    if (existsSync(sessDbPath)) {
      let db = null;
      try {
        db = new _DatabaseSync(sessDbPath, { readOnly: true, timeout: 50 });
        db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=50");
        const rows = db
          .prepare("SELECT session_id FROM agent_session_records WHERE adopted_native_id = ? LIMIT 2")
          .all(conversationId.trim());
        if (rows.length !== 1) return null;
        const [row] = rows;
        if (typeof row?.session_id === "string" && row.session_id.startsWith("bot-group-member-")) {
          memberSessionId = row.session_id;
        }
      } catch {
        // Fail open if SQLite is locked or schema differs
      } finally {
        try { db?.close(); } catch { /* ignore */ }
      }
    }
  }

  if (!memberSessionId) return null;

  let db = null;
  try {
    db = new _DatabaseSync(orchDbPath, { readOnly: true, timeout: 50 });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=50");
    const rows = db.prepare("SELECT id, record FROM bot_groups").all();
    const parsed = [];
    for (const row of rows) {
      try {
        const rec = JSON.parse(row.record);
        if (rec && typeof rec === "object") {
          parsed.push({ id: row.id || rec.id || null, rec });
        }
      } catch {
        // ignore malformed JSON
      }
    }

    for (const { id, rec } of parsed) {
      if (Array.isArray(rec.members) && rec.members.some((m) => m && m.sessionId === memberSessionId)) {
        return {
          groupId: id,
          folder: typeof rec.folder === "string" ? rec.folder : null,
          name: typeof rec.name === "string" ? rec.name : null,
          matchedBy: "session",
        };
      }
    }
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return null;
}

export function resolveDomain(ctx, opts) {
  return resolveScope(ctx, opts).domain;
}

export function resolveScope(ctx = {}, opts = {}) {
  const homeDir = opts.homeDir || homedir();
  const aliasesPath = opts.aliasesPath || join(getCortexHome(), "aliases.json");
  const dispatch = dispatchScope(aliasesPath, ctx.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID, ctx.orcaSessionId);
  return dispatch ?? {domain: fallbackDomain(ctx, opts, homeDir, aliasesPath)};
}

function fallbackDomain(ctx, opts, homeDir, aliasesPath) {
  const aliases = loadDomainAliases(aliasesPath, homeDir);

  const rawPaths = [];
  if (typeof ctx.cwd === "string" && ctx.cwd.trim()) rawPaths.push(ctx.cwd);
  if (typeof ctx.workingDirectory === "string" && ctx.workingDirectory.trim()) rawPaths.push(ctx.workingDirectory);
  if (typeof ctx.workspacePath === "string" && ctx.workspacePath.trim()) rawPaths.push(ctx.workspacePath);
  if (Array.isArray(ctx.workspacePaths)) {
    for (const p of ctx.workspacePaths) {
      if (typeof p === "string" && p.trim()) rawPaths.push(p);
    }
  }
  const candidatePaths = [...new Set(rawPaths.map((p) => expandHome(p, homeDir)).filter(Boolean))];

  // 0. Explicit cwdPrefix match
  let bestPrefixDomain = null;
  let bestPrefixLen = -1;
  for (const p of candidatePaths) {
    for (const entry of aliases) {
      for (const prefix of entry.cwdPrefixes) {
        if (isPathInside(p, prefix) && prefix.length > bestPrefixLen) {
          bestPrefixDomain = entry.domain;
          bestPrefixLen = prefix.length;
        }
      }
    }
  }
  if (bestPrefixDomain) return bestPrefixDomain;

  // 1. Orca workspace / project path
  const workspacesBase = join(homeDir, "orca", "workspaces");
  const projectsBase = join(homeDir, "orca", "projects");
  for (const p of candidatePaths) {
    const segs = splitRelativeSegments(p, workspacesBase) || splitRelativeSegments(p, projectsBase);
    if (segs && segs.length >= 1) {
      const rawProj = segs[0];
      return matchAlias(aliases, "repos", rawProj) || normalizeSlug(rawProj);
    }
  }

  // 2. Git repo root from cwd
  for (const p of candidatePaths) {
    const repo = findGitRepoName(p, homeDir);
    if (repo) {
      return matchAlias(aliases, "repos", repo) || normalizeSlug(repo);
    }
  }

  // 3. Structured group membership only.
  if (opts.disableOrcaDbLookup !== true && ctx.disableOrcaDbLookup !== true) {
    const envOrcaSessionId =
      ctx.orcaSessionId !== undefined
        ? ctx.orcaSessionId
        : !ctx.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID === ctx.conversationId
          ? process.env.ORCA_AGENT_SESSION_ID || null
          : null;
    const orcaGroup = resolveOrcaGroupFromDb({
      conversationId: ctx.conversationId || null,
      orcaSessionId: envOrcaSessionId,
      homeDir,
      orcaConfigDir: opts.orcaConfigDir || ctx.orcaConfigDir,
    });
    if (orcaGroup) {
      const folderStripped = orcaGroup.folder ? orcaGroup.folder.replace(/^group-/i, "") : null;
      const resolved =
        (orcaGroup.groupId &&
          (matchAlias(aliases, "groupIds", orcaGroup.groupId) ||
            matchAlias(aliases, "groups", orcaGroup.groupId))) ||
        (orcaGroup.folder && matchAlias(aliases, "groups", orcaGroup.folder)) ||
        (folderStripped && matchAlias(aliases, "groups", folderStripped)) ||
        (orcaGroup.name && matchAlias(aliases, "groups", orcaGroup.name)) ||
        normalizeSlug(folderStripped || orcaGroup.name || orcaGroup.groupId);
      if (resolved) return resolved;
    }
  }

  // 4. Bot home
  const botsBase = join(homeDir, ".orca", "bots");
  for (const p of candidatePaths) {
    const segs = splitRelativeSegments(p, botsBase);
    if (segs && segs.length >= 1) {
      return matchAlias(aliases, "bots", segs[0]) || normalizeSlug(segs[0]);
    }
  }
  return "global";
}

// ---------------------------------------------------------------------------
// Helpers: stdin, stdout, rss_kb tail, formatting, cortex-md execution
// ---------------------------------------------------------------------------

function output(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

function readLatestDaemonRssKb(cortexHome) {
  const eventsPath = join(cortexHome, ".index", "events.jsonl");
  try {
    const st = statSync(eventsPath);
    if (st.size === 0) return null;
    const bytesToRead = Math.min(st.size, 4096);
    const fd = openSync(eventsPath, "r");
    try {
      const buf = Buffer.alloc(bytesToRead);
      readSync(fd, buf, 0, bytesToRead, st.size - bytesToRead);
      const lines = buf.toString("utf-8").trim().split("\n").reverse();
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed.rss_kb === "number") return parsed.rss_kb;
        } catch {
          // ignore partial leading line
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // ignore
  }
  return null;
}

export function stripL2Details(rawText) {
  if (typeof rawText !== "string" || !rawText) return "";
  let text = rawText.replace(/\r\n/g, "\n");
  // Strictly strip any L2 `## Details` / `### Details` section onward
  text = text.replace(/(?:^|\n)\s*(?:---\s*\n\s*)?#{2,3}\s*Details\b[\s\S]*$/i, "");
  // Strip leading `## Overview` boilerplate heading if present
  text = text.replace(/^\s*#{2,3}\s*Overview\s*\n+/i, "");
  // Compact excessive blank lines for concise L1 injection
  text = text.replace(/\n{2,}/g, "\n").trim();
  return text;
}

function fitLineToBudget(baseLines, prefix, bodyText, buildCandidate, effectiveMaxTokens) {
  const fullLine = prefix + bodyText;
  if (estimateTokens(buildCandidate([...baseLines, fullLine])) <= effectiveMaxTokens) {
    return { line: fullLine, truncated: false };
  }

  // Try truncating bodyText while preserving prefix (URI/ID).
  const prefixOnly = prefix.trimEnd();
  if (prefixOnly && estimateTokens(buildCandidate([...baseLines, prefixOnly + " …"])) <= effectiveMaxTokens) {
    let lo = 0;
    let hi = bodyText.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      let sliceEnd = mid;
      const prevCode = bodyText.charCodeAt(sliceEnd - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) sliceEnd -= 1;
      const candidateLine = prefix + bodyText.slice(0, sliceEnd).trimEnd() + "…";
      if (estimateTokens(buildCandidate([...baseLines, candidateLine])) <= effectiveMaxTokens) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    if (lo > 0) {
      let sliceEnd = lo;
      const prevCode = bodyText.charCodeAt(sliceEnd - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) sliceEnd -= 1;
      const truncatedBody = bodyText.slice(0, sliceEnd).trimEnd();
      if (baseLines.length === 0 || truncatedBody.length >= 12) {
        return { line: prefix + truncatedBody + "…", truncated: true };
      }
    }
    return null;
  }

  // Only for the very first item: if even prefix + "…" overflows, truncate the full line.
  if (baseLines.length === 0) {
    let lo = 0;
    let hi = fullLine.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      let sliceEnd = mid;
      const prevCode = fullLine.charCodeAt(sliceEnd - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) sliceEnd -= 1;
      const candidateLine = fullLine.slice(0, sliceEnd).trimEnd() + "…";
      if (estimateTokens(buildCandidate([candidateLine])) <= effectiveMaxTokens) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    if (lo > 0) {
      let sliceEnd = lo;
      const prevCode = fullLine.charCodeAt(sliceEnd - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) sliceEnd -= 1;
      return { line: fullLine.slice(0, sliceEnd).trimEnd() + "…", truncated: true };
    }
  }

  return null;
}

export function formatCortexContext(
  rawContextText,
  { domain, taskId, hits, usedTokens, items = null, maxTokens = DEFAULT_MAX_TOKENS, maxTier = DEFAULT_MAX_TIER } = {},
) {
  const effectiveMaxTokens =
    Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? Math.floor(Number(maxTokens)) : DEFAULT_MAX_TOKENS;
  const enforceL1Only = String(maxTier || DEFAULT_MAX_TIER).trim().toLowerCase() !== "l2";
  const openChrome = `<!-- ab:cortex-md -->\n<relevant-context>\n`;
  const closeChrome = `\n${CONTEXT_READ_TIP}\n</relevant-context>`;
  const domainLabel = domain || "global";

  const makeHeader = (n, tok) => `[cortex-md | A/B=B | domain=${domainLabel} | ${n} items | ${tok} tok]`;
  const buildProvisional = (candidateLines) =>
    `${openChrome}${makeHeader(candidateLines.length, effectiveMaxTokens)}\n${candidateLines.join("\n")}${closeChrome}`;

  const chromeTokens = estimateTokens(`${openChrome}${makeHeader(99, effectiveMaxTokens)}\n${closeChrome}`);
  if (effectiveMaxTokens - chromeTokens < 16) return "";

  const lines = [];

  if (Array.isArray(items)) {
    for (const item of items) {
      if (!inScope(item, domainLabel, taskId)) continue;
      const category = item.category || "memory";
      const rawTier = String(item.tier || "l1").toLowerCase();
      const tier = enforceL1Only && rawTier === "l2" ? "l1" : rawTier;
      const uri = item.uri || "";
      const id = item.id || uri.replace(/\.md$/i, "");
      const prefix = `- [${category}|${tier}] (${uri}) [id=${id}] `;
      const bodyRaw = enforceL1Only ? stripL2Details(item.text || "") : String(item.text || "").trim();
      const bodyCompact = bodyRaw.replace(/\n+/g, " | ").replace(/[ \t]{2,}/g, " ").trim();

      const fitted = fitLineToBudget(lines, prefix, bodyCompact, buildProvisional, effectiveMaxTokens);
      if (!fitted) break;
      lines.push(fitted.line);
      if (fitted.truncated) break;
    }
  } else {
    if (taskId != null) return ""; // Raw text has no structured task provenance.
    let text = String(rawContextText || "").trim();
    if (!text || (typeof hits === "number" && hits <= 0)) return "";
    text = text.replace(/^<!--\s*ab:cortex-md\s*-->\s*/i, "");
    text = text.replace(/^<relevant-context>\s*/i, "").replace(/\s*<\/relevant-context>\s*$/i, "");
    text = text.replace(/^\[cortex-md\s*\|[^\]]*\]\s*\n?/i, "");
    text = text.replace(/(?:^|\n)Tip:\s*Call\s+context_read\(id\)[^\n]*$/im, "").trim();

    // Split into entry blocks starting with `- [`
    const rawEntries = text.split(/\n(?=-\s*\[)/).map((s) => s.trim()).filter(Boolean);
    for (let entry of rawEntries) {
      if (enforceL1Only) {
        entry = stripL2Details(entry);
        entry = entry.replace(/^(\-\s*\[[^|\]]+)\|l2\]/i, "$1|l1]");
      }
      entry = entry.replace(/\n+/g, " | ").replace(/[ \t]{2,}/g, " ").trim();
      if (!entry) continue;

      const idTagMatch = entry.match(/^(\-\s*\[[^\]]+\]\s*\([^)]*\)\s*\[id=[^\]]+\]\s*)/);
      const fields = idTagMatch?.[1].match(/\(([^)]*)\)\s*\[id=([^\]]+)\]/);
      if (!fields || !inScope({ uri: fields[1], id: fields[2] }, domainLabel)) continue;
      const prefix = idTagMatch[1];
      const bodyCompact = prefix ? entry.slice(prefix.length) : entry;

      const fitted = fitLineToBudget(lines, prefix, bodyCompact, buildProvisional, effectiveMaxTokens);
      if (!fitted) break;
      lines.push(fitted.line);
      if (fitted.truncated) break;
    }
  }

  if (lines.length === 0) return "";
  const body = lines.join("\n");
  const provisional = buildProvisional(lines);
  const actualTokens = Math.min(effectiveMaxTokens, estimateTokens(provisional));
  const finalText = `${openChrome}${makeHeader(lines.length, actualTokens)}\n${body}${closeChrome}`;
  if (estimateTokens(finalText) <= effectiveMaxTokens) return finalText;

  // Final safety clamp in case digit-width rounding ever bumps the token count.
  let lo = 0;
  let hi = body.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidateBody = body.slice(0, mid).trimEnd() + "…";
    const candidate = `${openChrome}${makeHeader(lines.length, effectiveMaxTokens)}\n${candidateBody}${closeChrome}`;
    if (estimateTokens(candidate) <= effectiveMaxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo <= 0) return "";
  const trimmedBody = body.slice(0, lo).trimEnd() + "…";
  const clampedTokens = Math.min(
    effectiveMaxTokens,
    estimateTokens(`${openChrome}${makeHeader(lines.length, effectiveMaxTokens)}\n${trimmedBody}${closeChrome}`),
  );
  return `${openChrome}${makeHeader(lines.length, clampedTokens)}\n${trimmedBody}${closeChrome}`;
}

export async function runCortexRecall({ query, domain, taskId, config, observation, cortexHome = getCortexHome() }) {
  const CORTEX_BIN = process.env.CORTEX_MD_BIN || join(homedir(), ".local", "bin", "cortex-md");
  const RECALL_TIMEOUT_MS = Number(process.env.CORTEX_AB_TIMEOUT_MS) || 6000;
  const maxTokens = Number.isFinite(Number(config?.maxTokens)) ? Number(config.maxTokens) : DEFAULT_MAX_TOKENS;
  const limit = Number.isFinite(Number(config?.limit)) ? Number(config.limit) : DEFAULT_LIMIT;
  const maxTier =
    typeof config?.maxTier === "string" && config.maxTier.trim()
      ? config.maxTier.trim().toLowerCase()
      : DEFAULT_MAX_TIER;
  const rawMinScore = config?.minScore !== undefined ? Number(config.minScore) : 0.35;
  const minScore = Number.isFinite(rawMinScore) && rawMinScore >= 0 ? rawMinScore : 0.35;

  const baseArgs = [
    "recall",
    query.slice(0, MAX_QUERY_CHARS),
    "--dir",
    cortexHome,
    "--max-tokens",
    String(maxTokens),
    "--limit",
    String(limit),
    "--min-score",
    String(minScore),
    "--json",
  ];
  if (domain) {
    baseArgs.push("--domain", domain);
  }

  if (taskId != null) baseArgs.push("--task-id", taskId);

  if (observation) {
    const index = baseArgs.indexOf("--domain", 2);
    observation.request = index === -1 ? "global" : baseArgs[index + 1];
  }
  const argsWithTier = maxTier ? [...baseArgs, "--max-tier", maxTier] : baseArgs;

  const t0 = performance.now();
  const { stdout } = await execFileAsync(CORTEX_BIN, argsWithTier, {
    timeout: RECALL_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
  const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
  const parsed = JSON.parse(stdout);

  const items = Array.isArray(parsed.items) ? parsed.items.slice(0, limit) : [];
  if (observation) observation.raw = parsed.resolved_domain;
  const resolvedDomain = parsed.resolved_domain || domain || "global";
  const filteredLowScore =
    typeof parsed.stats?.filtered_low_score === "number" ? parsed.stats.filtered_low_score : 0;
  const tierCounts = parsed.stats?.tier_counts || {};
  const formatted = formatCortexContext(parsed.context_text || "", {
    domain: domain || "global",
    taskId,
    hits: items.length,
    usedTokens:
      items.length === 0
        ? 0
        : typeof parsed.stats?.used_tokens === "number"
          ? parsed.stats.used_tokens
          : estimateTokens(parsed.context_text || ""),
    items,
    maxTokens,
    maxTier,
  });
  const hits = formatted ? items.length : 0;
  const usedTokens = formatted ? estimateTokens(formatted) : 0;
  const rssKb = readLatestDaemonRssKb(cortexHome);

  return {
    formatted,
    resolvedDomain,
    hits,
    filteredLowScore,
    usedTokens,
    tierCounts,
    latencyMs,
    rssKb,
  };
}

// ---------------------------------------------------------------------------
// Detached shadow worker mode (`--shadow`)
// ---------------------------------------------------------------------------

async function runShadowWorker() {
  let payload;
  try {
    payload = await readStdinJson();
  } catch {
    return;
  }
  if (!payload || !payload.query) return;

  const logPath = getAbLogPath();
  const t0 = performance.now();
  try {
    const res = await runCortexRecall({
      query: payload.query,
      domain: payload.domain || null,
      taskId: payload.taskId,
      config: payload.config || {},
    });
    appendAbEvent(
      {
        conversationId: payload.conversationId || null,
        bucket: "cortex-md-shadow",
        mode: payload.mode || "shadow",
        domain: res.resolvedDomain,
        queryLen: payload.query.length,
        latencyMs: res.latencyMs,
        hits: res.hits,
        filteredLowScore: res.filteredLowScore,
        injectedChars: res.formatted.length,
        injectedTokens: res.usedTokens,
        tierCounts: res.tierCounts,
        rssKb: res.rssKb,
        ok: true,
      },
      logPath,
    );
  } catch (err) {
    appendAbEvent(
      {
        conversationId: payload.conversationId || null,
        bucket: "cortex-md-shadow",
        mode: payload.mode || "shadow",
        domain: payload.domain || "global",
        queryLen: payload.query.length,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
        hits: 0,
        injectedChars: 0,
        injectedTokens: 0,
        tierCounts: {},
        rssKb: null,
        ok: false,
        error: err?.code ?? "recall_failed",
      },
      logPath,
    );
  }
}

function spawnShadowWorker(payload) {
  try {
    const scriptPath = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [scriptPath, "--shadow"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: process.env,
    });
    child.stdin.end(JSON.stringify(payload));
    child.unref();
  } catch {
    // Never block or break the hook on shadow spawn failure
  }
}

// ---------------------------------------------------------------------------
// Main hook entry
// ---------------------------------------------------------------------------

async function main() {
  if (process.argv.includes("--shadow")) {
    await runShadowWorker();
    return;
  }

  let input;
  try {
    input = await readStdinJson();
    if (!input || typeof input !== "object") {
      output({});
      return;
    }
  } catch {
    output({});
    return;
  }

  const enableRoutingReadShadow = process.env.CORTEX_MD_ENABLE_ROUTING_READ_SHADOW === "1";
  if (!enableRoutingReadShadow) return foreground(input);
  const observation = { conversation: input.conversationId };
  try {
    return await foreground(input, observation);
  } finally {
    try {
      const { observe } = await import("./routing-read-shadow.mjs");
      observe(observation, _DatabaseSync, getCortexHome());
    } catch { /* Observation must never alter hook output or A/B logging. */ }
  }
}

async function foreground(input, observation) {
  // Skip tool-loop invocations (only run on initial user turn invocationNum === 0)
  if (input.invocationNum !== undefined && input.invocationNum !== null && input.invocationNum !== 0) {
    output({});
    return;
  }

  const conversationId = input.conversationId || input.session_id || null;
  const config = loadAbConfig(getAbConfigPath());
  const decision = decideBucket({ conversationId, config });

  if (observation) observation.yielded = decision.bucket === "openviking";
  if (decision.bucket !== "cortex-md" && !decision.shadow) {
    output({});
    return;
  }

  const rawInput = String(input.lastUserInput || input.prompt || "");
  if (isInternalOrcaMail(rawInput)) {
    output({});
    return;
  }

  const userPrompt = stripLeadingMentions(sanitizeUserText(rawInput)).trim();
  if (
    !userPrompt ||
    isInternalOrcaMail(userPrompt) ||
    isSlashCommand(userPrompt) ||
    isTrivialQuery(userPrompt) ||
    (userPrompt.length < MIN_QUERY_CHARS && !hasMemoryIntent(userPrompt))
  ) {
    output({});
    return;
  }

  const {domain, taskId} = resolveScope({
    cwd: input.cwd,
    workingDirectory: input.workingDirectory,
    workspacePath: input.workspacePath,
    workspacePaths: input.workspacePaths,
    conversationId,
  });

  // Shadow mode on Group A: fire-and-forget detached child, return {} immediately
  if (decision.bucket !== "cortex-md" && decision.shadow) {
    spawnShadowWorker({
      conversationId,
      domain,
      taskId,
      query: userPrompt.slice(0, MAX_QUERY_CHARS),
      config,
      mode: decision.mode,
    });
    output({});
    return;
  }

  // Bucket B: live cortex-md recall + injection
  const logPath = getAbLogPath();
  const t0 = performance.now();
  try {
    const res = await runCortexRecall({
      query: userPrompt,
      domain,
      taskId,
      config,
      observation,
    });
    if (observation) observation.success = true;

    appendAbEvent(
      {
        conversationId,
        bucket: "cortex-md",
        mode: decision.mode,
        domain: res.resolvedDomain,
        queryLen: userPrompt.length,
        latencyMs: res.latencyMs,
        hits: res.hits,
        filteredLowScore: res.filteredLowScore,
        injectedChars: res.formatted.length,
        injectedTokens: res.usedTokens,
        tierCounts: res.tierCounts,
        rssKb: res.rssKb,
        ok: true,
      },
      logPath,
    );

    if (!res.formatted) {
      output({});
      return;
    }

    output({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: res.formatted,
          },
        },
      ],
    });
  } catch (err) {
    appendAbEvent(
      {
        conversationId,
        bucket: "cortex-md",
        mode: decision.mode,
        domain: domain || "global",
        queryLen: userPrompt.length,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
        hits: 0,
        injectedChars: 0,
        injectedTokens: 0,
        tierCounts: {},
        rssKb: null,
        ok: false,
        error: err?.code ?? "recall_failed",
      },
      logPath,
    );
    // Fail-open so a cortex-md error never breaks a user turn
    output({});
  }
}

const IS_MAIN =
  process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_MAIN) {
  main().catch(() => {
    output({});
  });
}
