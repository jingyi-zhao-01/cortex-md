#!/usr/bin/env node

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

const CORTEX_BIN = process.env.CORTEX_MD_BIN || join(homedir(), ".local", "bin", "cortex-md");
const RECALL_TIMEOUT_MS = Number(process.env.CORTEX_AB_TIMEOUT_MS) || 6000;
const MAX_QUERY_CHARS = 1000;
const MIN_QUERY_CHARS = 4;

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

const TRIVIAL_ACKS = new Set([
  "1", "2", "3", "0",
  "ok", "okay", "k", "kk", "yes", "no", "y", "n", "yep", "yup", "nope",
  "done", "thanks", "thank you", "thx", "ty", "lgtm", "sure", "got it",
  "sounds good", "go", "go ahead", "continue", "proceed", "ack", "roger",
  "好", "好的", "收到", "行", "嗯", "嗯嗯", "可以", "没问题", "了解", "明白",
  "谢谢", "完成", "继续", "是的", "对", "好滴", "好哒", "辛苦了",
]);

export function isInternalOrcaMail(text) {
  return INTERNAL_ORCA_MAIL_RE.test(String(text || "").trim());
}

export function isSlashCommand(text) {
  return SLASH_COMMAND_RE.test(String(text || "").trim());
}

export function isTrivialQuery(text) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[\s.!?,。！？，、~～…]+$/g, "")
    .replace(/^[\s.!?,。！？，、~～…]+/g, "")
    .replace(/\s+/g, " ");
  if (!normalized) return true;
  if (TRIVIAL_ACKS.has(normalized)) return true;
  if (/^[\d\s\p{P}\p{S}]+$/u.test(normalized)) return true;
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

const SHARED_GROUP_RE = /shared\s+group\s+"([^"]+)"(?:\s+as\s+"([^"]+)")?/i;
const PROMPT_AS_BOT_RE = /\bresponding\b[^\n]*?\bas\s+"([^"]+)"/i;
const GENERIC_AS_BOT_RE = /(?:^|[\s,(])as\s+"([^"]+)"/i;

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

export function resolveDomain(ctx = {}, opts = {}) {
  const homeDir = opts.homeDir || homedir();
  const aliasesPath = opts.aliasesPath || join(getCortexHome(), "aliases.json");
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

  // 3. Shared group / bot signals in prompt
  const promptText = String(ctx.promptText || "");
  let group = null;
  let bot = null;
  const sharedMatch = promptText.match(SHARED_GROUP_RE);
  if (sharedMatch) {
    group = sharedMatch[1]?.trim() || null;
    if (sharedMatch[2]) bot = sharedMatch[2].trim() || null;
  }
  if (!bot) {
    const m = promptText.match(PROMPT_AS_BOT_RE) || promptText.match(GENERIC_AS_BOT_RE);
    if (m) bot = m[1]?.trim() || null;
  }

  if (group) {
    return matchAlias(aliases, "groups", group) || normalizeSlug(group);
  }

  // 4. Bot home (~/.orca/bots/<bot>) or prompt bot name
  const botsBase = join(homeDir, ".orca", "bots");
  for (const p of candidatePaths) {
    const segs = splitRelativeSegments(p, botsBase);
    if (segs && segs.length >= 1) {
      return matchAlias(aliases, "bots", segs[0]) || normalizeSlug(segs[0]);
    }
  }
  if (bot) {
    return matchAlias(aliases, "bots", bot) || normalizeSlug(bot);
  }

  return null;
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

export function formatCortexContext(rawContextText, { domain, hits, usedTokens }) {
  const text = String(rawContextText || "").trim();
  if (!text || hits <= 0) return "";

  const headerLine = `[cortex-md | A/B=B | domain=${domain || "global"} | ${hits} items | ${usedTokens} tok]`;
  if (text.startsWith("<relevant-context>")) {
    const inner = text.slice("<relevant-context>".length);
    return `<!-- ab:cortex-md -->\n<relevant-context>\n${headerLine}${inner.startsWith("\n") ? inner : "\n" + inner}`;
  }
  return `<!-- ab:cortex-md -->\n<relevant-context>\n${headerLine}\n${text}\n</relevant-context>`;
}

export async function runCortexRecall({ query, domain, config, cortexHome = getCortexHome() }) {
  const maxTokens = Number.isFinite(Number(config?.maxTokens)) ? Number(config.maxTokens) : 1200;
  const limit = Number.isFinite(Number(config?.limit)) ? Number(config.limit) : 8;
  const rawMinScore = config?.minScore !== undefined ? Number(config.minScore) : 0.35;
  const minScore = Number.isFinite(rawMinScore) && rawMinScore >= 0 ? rawMinScore : 0.35;

  const args = [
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
    args.push("--domain", domain);
  }

  const t0 = performance.now();
  const { stdout } = await execFileAsync(CORTEX_BIN, args, {
    timeout: RECALL_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
  const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
  const parsed = JSON.parse(stdout);

  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const hits = items.length;
  const resolvedDomain = parsed.resolved_domain || domain || "global";
  const usedTokens =
    hits === 0
      ? 0
      : typeof parsed.stats?.used_tokens === "number"
        ? parsed.stats.used_tokens
        : estimateTokens(parsed.context_text || "");
  const filteredLowScore =
    typeof parsed.stats?.filtered_low_score === "number" ? parsed.stats.filtered_low_score : 0;
  const tierCounts = parsed.stats?.tier_counts || {};
  const formatted = formatCortexContext(parsed.context_text || "", {
    domain: resolvedDomain,
    hits,
    usedTokens,
  });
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
        error: String(err?.message || err).slice(0, 160),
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

  // Skip tool-loop invocations (only run on initial user turn invocationNum === 0)
  if (input.invocationNum !== undefined && input.invocationNum !== null && input.invocationNum !== 0) {
    output({});
    return;
  }

  const conversationId = input.conversationId || input.session_id || null;
  const config = loadAbConfig(getAbConfigPath());
  const decision = decideBucket({ conversationId, config });

  if (decision.bucket !== "cortex-md" && !decision.shadow) {
    output({});
    return;
  }

  const rawInput = String(input.lastUserInput || input.prompt || "");
  if (isInternalOrcaMail(rawInput)) {
    output({});
    return;
  }

  const userPrompt = sanitizeUserText(rawInput).trim();
  if (
    !userPrompt ||
    userPrompt.length < MIN_QUERY_CHARS ||
    isInternalOrcaMail(userPrompt) ||
    isSlashCommand(userPrompt) ||
    isTrivialQuery(userPrompt)
  ) {
    output({});
    return;
  }

  const domain = resolveDomain({
    cwd: input.cwd,
    workingDirectory: input.workingDirectory,
    workspacePath: input.workspacePath,
    workspacePaths: input.workspacePaths,
    promptText: rawInput,
  });

  // Shadow mode on Group A: fire-and-forget detached child, return {} immediately
  if (decision.bucket !== "cortex-md" && decision.shadow) {
    spawnShadowWorker({
      conversationId,
      domain,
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
      config,
    });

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
        error: String(err?.message || err).slice(0, 160),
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
