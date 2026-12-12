#!/usr/bin/env node

/**
 * Step 2 — 3-Arm Leak-Free Memory Benchmark Harness (Arms A / B / C)
 *
 * Arms:
 *   - Arm A (`no_memory`):  Memory injection disabled (baseline).
 *   - Arm B (`openviking`): Production Step 1 OpenViking recall (limit=4, <=2500 chars,
 *                           L0/L1 only, peer-scoped + global fallback) + strict client-side
 *                           temporal & keyword leak filter + crowding risk detector.
 *   - Arm C (`cortex_md`):  Production Step 1 cortex-md recall (limit=4, max_tokens=600,
 *                           max_tier=l1, min_score=0.35, vector_timeout_ms=900) over an
 *                           isolated git time-travel checkout (`<= as_of_ts`) with rebuilt
 *                           SQLite index and 3-class leak audit.
 *
 * Modes:
 *   --dry-run   Retrieval + time-travel + 3-class leak audit + latency/token/irrelevant-rate
 *               diagnostics across all 20 tasks (zero LLM judge tokens spent).
 *   --live      Full 3-arm LLM evaluation with fixed model/tools/budget, strict read-only
 *               isolation, per-task independent A/B/C -> X/Y/Z randomization, and physically
 *               separated blind_bundle.json, blind_key.json, and telemetry_meta.json.
 */

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));

const HOME = homedir();
const CORTEX_BIN = process.env.CORTEX_MD_BIN || join(HOME, ".local", "bin", "cortex-md");
const CORTEX_LIVE_HOME = process.env.CORTEX_MD_HOME || join(HOME, ".cortex-md");
const CORTEX_ENV_FILE = join(HOME, ".config", "cortex-md", "env");
const OV_PLUGIN_SCRIPTS = join(HOME, ".gemini", "config", "plugins", "openviking-memory", "scripts");
const CORTEX_PLUGIN_SCRIPTS = join(HOME, ".gemini", "config", "plugins", "cortex-md-memory", "scripts");

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    mode: "dry-run",
    tasksPath: join(__dirname, "tasks.json"),
    outDir: join(__dirname, "out"),
    model: process.env.EVAL_MODEL || "deepseek/deepseek-v4-flash",
    keepTemp: false,
    onlyTaskIds: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.mode = "dry-run";
    else if (a === "--live") args.mode = "live";
    else if (a === "--tasks" && argv[i + 1]) args.tasksPath = resolve(argv[++i]);
    else if (a === "--out" && argv[i + 1]) args.outDir = resolve(argv[++i]);
    else if (a === "--model" && argv[i + 1]) args.model = argv[++i];
    else if (a === "--keep-temp") args.keepTemp = true;
    else if (a === "--task" && argv[i + 1]) {
      args.onlyTaskIds = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (a === "-h" || a === "--help") {
      console.log(`Usage: node run_eval.mjs [--dry-run | --live] [--tasks tasks.json] [--out dir] [--model id] [--task id1,id2] [--keep-temp]`);
      process.exit(0);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Helpers: env loading (never logged), stats, token estimation
// ---------------------------------------------------------------------------

function loadEnvFileQuiet(filePath) {
  const out = {};
  if (!existsSync(filePath)) return out;
  const raw = readFileSync(filePath, "utf-8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Math.round(val * 100) / 100;
}

function mean(values) {
  if (!values.length) return 0;
  return Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 100) / 100;
}

function walkMarkdownFiles(rootDir) {
  const results = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "INDEX.md") {
        results.push(full);
      }
    }
  }
  visit(rootDir);
  return results.sort();
}

function parseFrontmatterTimestamps(mdContent) {
  const m = mdContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { createdAt: null, updatedAt: null, rawFrontmatter: false };
  const fm = m[1];
  const getField = (names) => {
    for (const n of names) {
      const re = new RegExp(`^${n}:\\s*["']?([^"'\\r\\n]+)["']?`, "m");
      const mm = fm.match(re);
      if (mm) return mm[1].trim();
    }
    return null;
  };
  return {
    createdAt: getField(["created_at", "created", "date"]),
    updatedAt: getField(["updated_at", "updated"]),
    rawFrontmatter: true,
  };
}

function parseIsoMs(ts) {
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

// ---------------------------------------------------------------------------
// Arm C: cortex-md Git Time-Travel Isolated Store + 3-Class Leak Audit
// ---------------------------------------------------------------------------

async function buildIsolatedCortexStore(asOfTs, globalForbiddenKeywords) {
  const asOfMs = parseIsoMs(asOfTs);
  if (asOfMs === null) throw new Error(`Invalid as_of_ts: ${asOfTs}`);

  // 1. Resolve historical git commit <= as_of_ts
  const commitSha = execFileSync(
    "git",
    ["-C", CORTEX_LIVE_HOME, "rev-list", "-n", "1", `--before=${asOfTs}`, "HEAD"],
    { encoding: "utf-8" },
  ).trim();
  if (!commitSha) {
    throw new Error(`No git commit found in ${CORTEX_LIVE_HOME} before ${asOfTs}`);
  }
  const commitDate = execFileSync(
    "git",
    ["-C", CORTEX_LIVE_HOME, "show", "-s", "--format=%aI", commitSha],
    { encoding: "utf-8" },
  ).trim();
  const headSha = execFileSync("git", ["-C", CORTEX_LIVE_HOME, "rev-parse", "HEAD"], {
    encoding: "utf-8",
  }).trim();

  // Compute files added/modified between commitSha and HEAD (post-cutoff diff evidence)
  const diffRaw = execFileSync(
    "git",
    ["-C", CORTEX_LIVE_HOME, "diff", "--name-status", `${commitSha}..${headSha}`],
    { encoding: "utf-8" },
  ).trim();
  const postCutoffDiffEntries = diffRaw
    ? diffRaw.split(/\r?\n/).filter((l) => !l.endsWith("INDEX.md"))
    : [];

  // 2. Export exact historical git tree into isolated temp directory
  const shortSha = commitSha.slice(0, 8);
  const tempDir = join(tmpdir(), `cortex-ab-eval-${shortSha}-${process.pid}-${Date.now()}`);
  mkdirSync(join(tempDir, ".index"), { recursive: true });

  const archiveRes = spawnSync(
    "bash",
    ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "_", CORTEX_LIVE_HOME, commitSha, tempDir],
    { encoding: "utf-8" },
  );
  if (archiveRes.status !== 0) {
    throw new Error(`git archive failed: ${archiveRes.stderr}`);
  }

  // Copy aliases.json & config.json from live store if needed (without secrets)
  for (const cfgFile of ["aliases.json", "config.json"]) {
    const src = join(CORTEX_LIVE_HOME, cfgFile);
    if (existsSync(src)) copyFileSync(src, join(tempDir, cfgFile));
  }

  // 3. Three-Class Leak Audit on the checked-out historical Markdown corpus
  const mdFiles = walkMarkdownFiles(tempDir);
  const removedPostCutoffFiles = [];
  const missingTimestampFiles = [];
  const postRewriteDetectedFiles = [];
  const corpusLureHits = [];

  for (const filePath of mdFiles) {
    const rel = relative(tempDir, filePath);
    const content = readFileSync(filePath, "utf-8");
    const { createdAt, updatedAt } = parseFrontmatterTimestamps(content);
    const createdMs = parseIsoMs(createdAt);
    const updatedMs = parseIsoMs(updatedAt);

    // Class 2: Missing timestamp doc detection
    if (createdMs === null && updatedMs === null) {
      missingTimestampFiles.push(rel);
    }

    // Class 1: Post-rewrite summary / post-cutoff timestamp detection
    const maxDocMs = Math.max(createdMs ?? -Infinity, updatedMs ?? -Infinity);
    if (Number.isFinite(maxDocMs) && maxDocMs > asOfMs) {
      removedPostCutoffFiles.push({ rel, createdAt, updatedAt });
      postRewriteDetectedFiles.push({ rel, updatedAt });
      rmSync(filePath, { force: true });
      continue;
    }

    // Class 3: Future answer lure scan in active pre-cutoff store
    const lower = content.toLowerCase();
    for (const kw of globalForbiddenKeywords) {
      if (kw && lower.includes(kw.toLowerCase())) {
        corpusLureHits.push({ rel, keyword: kw });
      }
    }
  }

  // 4. Snapshot live SQLite index safely (WAL-safe .backup) to reuse unchanged embeddings,
  //    then strictly purge any docs/access_log rows > as_of_ts and run `cortex-md sync`.
  const liveDb = join(CORTEX_LIVE_HOME, ".index", "context.sqlite");
  const tempDb = join(tempDir, ".index", "context.sqlite");
  if (existsSync(liveDb)) {
    const backupRes = spawnSync(
      "sqlite3",
      [`file:${liveDb}?mode=ro`, `.backup '${tempDb}'`],
      { encoding: "utf-8" },
    );
    if (backupRes.status !== 0) {
      throw new Error(`sqlite3 backup failed: ${backupRes.stderr}`);
    }
    // Purge any post-cutoff rows and post-cutoff ACT-R access_log entries
    const purgeSql = `
      DELETE FROM docs WHERE updated_at_ms > ${asOfMs} OR created_at_ms > ${asOfMs};
      DELETE FROM access_log WHERE ts_ms > ${asOfMs};
    `;
    const purgeRes = spawnSync("sqlite3", [tempDb, purgeSql], { encoding: "utf-8" });
    if (purgeRes.status !== 0) {
      throw new Error(`sqlite3 purge failed: ${purgeRes.stderr}`);
    }
  }

  // Reconcile FTS5 & docs against the exact checked-out historical files
  const envFromFile = loadEnvFileQuiet(CORTEX_ENV_FILE);
  const childEnv = {
    ...process.env,
    ...envFromFile,
    CORTEX_MD_HOME: tempDir,
    CORTEX_MD_VECTOR_TIMEOUT_MS: "900",
  };
  const syncT0 = performance.now();
  await execFileAsync(CORTEX_BIN, ["sync", "--dir", tempDir], {
    env: childEnv,
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const syncMs = Math.round((performance.now() - syncT0) * 100) / 100;

  // Verify final DB max updated_at_ms <= asOfMs and doc count
  const dbCheckOut = execFileSync(
    "sqlite3",
    [tempDb, "SELECT COUNT(*), COALESCE(MAX(updated_at_ms), 0) FROM docs;"],
    { encoding: "utf-8" },
  ).trim();
  const [docCountStr, maxDbUpdatedMsStr] = dbCheckOut.split("|");
  const docCount = Number(docCountStr || 0);
  const maxDbUpdatedMs = Number(maxDbUpdatedMsStr || 0);

  return {
    tempDir,
    childEnv,
    audit: {
      as_of_ts: asOfTs,
      as_of_ms: asOfMs,
      resolved_git_commit: commitSha,
      resolved_git_commit_short: shortSha,
      resolved_git_commit_date: commitDate,
      live_head_commit: headSha,
      post_cutoff_git_diff_non_index_count: postCutoffDiffEntries.length,
      post_cutoff_git_diff_sample: postCutoffDiffEntries.slice(0, 12),
      indexed_doc_count: docCount,
      max_db_updated_at_ms: maxDbUpdatedMs,
      max_db_updated_at_iso: maxDbUpdatedMs ? new Date(maxDbUpdatedMs).toISOString() : null,
      db_strictly_lte_as_of: maxDbUpdatedMs <= asOfMs,
      sync_ms: syncMs,
      leak_checks: {
        class1_post_rewrite_removed_count: postRewriteDetectedFiles.length,
        class1_post_rewrite_files: postRewriteDetectedFiles,
        class2_missing_timestamp_count: missingTimestampFiles.length,
        class2_missing_timestamp_files: missingTimestampFiles.slice(0, 10),
        class3_corpus_future_lure_count: corpusLureHits.length,
        class3_corpus_future_lure_hits: corpusLureHits.slice(0, 10),
      },
    },
  };
}

async function runArmCCortex({ task, store, prodCfg, formatCortexContext }) {
  const args = [
    "recall",
    task.prompt.slice(0, 1000),
    "--dir",
    store.tempDir,
    "--domain",
    task.fixed_domain,
    "--limit",
    String(prodCfg.limit),
    "--max-tokens",
    String(prodCfg.max_tokens),
    "--max-tier",
    prodCfg.max_tier,
    "--min-score",
    String(prodCfg.min_score),
    "--json",
  ];

  const t0 = performance.now();
  try {
    const { stdout } = await execFileAsync(CORTEX_BIN, args, {
      env: {
        ...store.childEnv,
        CORTEX_MD_VECTOR_TIMEOUT_MS: String(prodCfg.vector_timeout_ms),
      },
      timeout: 6000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
    const parsed = JSON.parse(stdout);
    const items = Array.isArray(parsed.items) ? parsed.items.slice(0, prodCfg.limit) : [];
    const resolvedDomain = parsed.resolved_domain || task.fixed_domain;

    const formatted = formatCortexContext(parsed.context_text || "", {
      domain: resolvedDomain,
      hits: items.length,
      usedTokens: parsed.stats?.used_tokens ?? estimateTokens(parsed.context_text || ""),
      items,
      maxTokens: prodCfg.max_tokens,
      maxTier: prodCfg.max_tier,
    });
    const injectedTokens = formatted ? estimateTokens(formatted) : 0;

    // Post-recall future keyword leak check
    const leakHits = detectKeywordLeaks(
      formatted,
      [...(task.forbidden_post_task_keywords || [])],
    );

    // Evidence match check (only meaningful for memory_needed tasks)
    const recalledIds = items.map((it) => it.id || it.uri || "");
    const evidenceHit = checkEvidenceHit(task, recalledIds, formatted);

    return {
      ok: true,
      error: null,
      latency_ms: latencyMs,
      engine_total_ms: parsed.stats?.total_ms ?? latencyMs,
      bm25_ms: parsed.stats?.bm25_ms ?? null,
      vector_ms: parsed.stats?.vector_ms ?? null,
      vector_degraded: Boolean(parsed.stats?.vector_degraded),
      vector_fallback_reason: parsed.stats?.vector_fallback_reason ?? null,
      resolved_domain: resolvedDomain,
      hits: formatted ? items.length : 0,
      injected_tokens: injectedTokens,
      injected_chars: formatted ? formatted.length : 0,
      tier_counts: parsed.stats?.tier_counts || {},
      recalled_ids: recalledIds,
      evidence_hit: evidenceHit,
      leak_hits: leakHits,
      formatted_context: formatted,
    };
  } catch (err) {
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
    return {
      ok: false,
      error: String(err?.message || err).slice(0, 300),
      latency_ms: latencyMs,
      engine_total_ms: latencyMs,
      bm25_ms: null,
      vector_ms: null,
      vector_degraded: false,
      vector_fallback_reason: null,
      resolved_domain: task.fixed_domain,
      hits: 0,
      injected_tokens: 0,
      injected_chars: 0,
      tier_counts: {},
      recalled_ids: [],
      evidence_hit: false,
      leak_hits: [],
      formatted_context: "",
    };
  }
}

// ---------------------------------------------------------------------------
// Arm B: OpenViking Step 1 Prod Recall + Client-Side Temporal Leak Filter
// ---------------------------------------------------------------------------

function extractItemDateMs(item) {
  const candidates = [item?.updated_at, item?.created_at, item?.date, item?.timestamp];
  for (const c of candidates) {
    const ms = parseIsoMs(c);
    if (ms !== null) return { ms, source: "metadata", raw: c };
  }
  const uri = String(item?.uri || "");
  // Match events/YYYY/MM/DD
  let m = uri.match(/events\/(\d{4})\/(\d{2})\/(\d{2})/);
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
    return { ms: Date.parse(iso), source: "uri_event_date", raw: iso };
  }
  // Match _YYYYMMDD or -YYYY-MM-DD in URI
  m = uri.match(/[_\-/](\d{4})(\d{2})(\d{2})(?:[_\-/.]|$)/);
  if (m && Number(m[1]) >= 2020 && Number(m[1]) <= 2035) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
    return { ms: Date.parse(iso), source: "uri_compact_date", raw: iso };
  }
  m = uri.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m && Number(m[1]) >= 2020 && Number(m[1]) <= 2035) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
    return { ms: Date.parse(iso), source: "uri_iso_date", raw: iso };
  }
  return { ms: null, source: "none", raw: null };
}

function detectKeywordLeaks(text, keywords) {
  if (!text || !Array.isArray(keywords) || keywords.length === 0) return [];
  const lower = String(text).toLowerCase();
  const hits = [];
  for (const kw of keywords) {
    if (kw && lower.includes(String(kw).toLowerCase())) {
      hits.push(kw);
    }
  }
  return hits;
}

function checkEvidenceHit(task, recalledIds, formattedText) {
  if (!task.memory_needed) return null;
  const expectedIds = task.expected_evidence_ids || [];
  for (const exp of expectedIds) {
    const base = basename(exp);
    if (recalledIds.some((id) => id.includes(exp) || id.includes(base))) {
      return true;
    }
  }
  // Fallback keyword coverage (>= 50% of expected evidence keywords present in injected context)
  const kws = task.expected_evidence_keywords || [];
  if (kws.length > 0 && formattedText) {
    const lower = formattedText.toLowerCase();
    const matched = kws.filter((k) => lower.includes(String(k).toLowerCase())).length;
    if (matched >= Math.ceil(kws.length * 0.5)) return true;
  }
  return false;
}

async function createOpenVikingRunner() {
  const { loadConfig, ovFetchJSON } = await import(pathToFileURL(join(OV_PLUGIN_SCRIPTS, "config.mjs")).href);
  const {
    stripChatLogAndFormat,
    getRankingBreakdown,
    isPeerScopedItem,
  } = await import(pathToFileURL(join(OV_PLUGIN_SCRIPTS, "auto-recall.mjs")).href);

  const cfg = loadConfig();

  // Resolve user space once (mirrors auto-recall.mjs)
  async function resolveSpaceUri(targetUri) {
    const peerMatch = targetUri.match(/^viking:\/\/user\/peers\/([^/]+)\/memories\/?$/);
    if (peerMatch) {
      const peerId = peerMatch[1];
      const probe = await ovFetchJSON(
        cfg,
        `/api/v1/fs/ls?uri=${encodeURIComponent(`viking://user/default/peers/${peerId}/memories`)}`,
        { method: "GET" },
        cfg.timeoutMs || 6000,
      ).catch(() => null);
      if (probe) return `viking://user/default/peers/${peerId}/memories`;
      return targetUri;
    }
    if (targetUri === "viking://user/memories") {
      return "viking://user/default/memories";
    }
    return targetUri;
  }

  async function searchScope(query, targetUri, limit) {
    const resolvedUri = await resolveSpaceUri(targetUri);
    const result = await ovFetchJSON(
      cfg,
      "/api/v1/search/find",
      {
        method: "POST",
        body: JSON.stringify({
          query: query.slice(0, 1000),
          target_uri: resolvedUri,
          limit,
          score_threshold: 0,
        }),
      },
      cfg.timeoutMs || 6000,
    );
    return Array.isArray(result?.memories) ? result.memories : [];
  }

  return async function runArmBOpenViking({ task, prodCfg, globalForbiddenKeywords }) {
    const asOfMs = parseIsoMs(task.as_of_ts);
    const peerId = task.ov_peer_id || null;
    const limit = prodCfg.limit || 4;
    const maxChars = prodCfg.max_chars || 2500;
    const t0 = performance.now();

    try {
      const scopes = [];
      if (peerId) {
        scopes.push({ targetUri: `viking://user/peers/${peerId}/memories`, isPeer: true });
      }
      if (task.global_fallback !== false) {
        scopes.push({ targetUri: "viking://user/memories", isPeer: false });
      }

      const rawBatches = await Promise.all(
        scopes.map(async (s) => {
          const items = await searchScope(task.prompt, s.targetUri, limit);
          return s.isPeer ? items.map((m) => ({ ...m, _peerScoped: true })) : items;
        }),
      );

      // Deduplicate by URI
      const seen = new Set();
      const rawAll = [];
      for (const item of rawBatches.flat()) {
        if (!item?.uri || seen.has(item.uri)) continue;
        seen.add(item.uri);
        rawAll.push(item);
      }

      // Rank using production OpenViking auto-recall ranking logic
      const tokens = (task.prompt.toLowerCase().match(/[a-z0-9\u4e00-\u9fa5]{2,}/gi) || []);
      const profile = { tokens, wantsPreference: /prefer|rule|偏好|规则/i.test(task.prompt), wantsTemporal: false };
      rawAll.sort((a, b) => getRankingBreakdown(b, profile, peerId).finalScore - getRankingBreakdown(a, profile, peerId).finalScore);

      // Strict client-side temporal & keyword leak filter
      const kept = [];
      const temporalFiltered = [];
      const keywordFiltered = [];
      const forbiddenKws = [...new Set([...(task.forbidden_post_task_keywords || []), ...globalForbiddenKeywords])];

      for (const item of rawAll) {
        const summary = stripChatLogAndFormat(item.summary || item.overview || item.abstract || "");
        const dateInfo = extractItemDateMs(item);
        if (dateInfo.ms !== null && dateInfo.ms > asOfMs) {
          temporalFiltered.push({ uri: item.uri, date: dateInfo.raw, source: dateInfo.source });
          continue;
        }
        const kwLeaks = detectKeywordLeaks(`${item.uri} ${summary}`, forbiddenKws);
        if (kwLeaks.length > 0) {
          keywordFiltered.push({ uri: item.uri, keywords: kwLeaks });
          continue;
        }
        kept.push({ ...item, _cleanSummary: summary });
      }

      const selected = kept.slice(0, limit);
      const lines = [];
      let usedChars = 0;
      const header = `<relevant-memories>\n[openviking | peer=${peerId || "global"} | ${selected.length} items]\n`;
      const footer = `\n</relevant-memories>`;
      const budget = Math.max(0, maxChars - header.length - footer.length);

      for (const item of selected) {
        const scopeTag = isPeerScopedItem(item, peerId) ? `peer:${peerId}` : "global";
        const line = `- [${scopeTag}] (${item.uri}) ${item._cleanSummary}`;
        if (usedChars + line.length + 1 > budget) {
          const rem = budget - usedChars - 1;
          if (lines.length === 0 && rem > 40) {
            lines.push(line.slice(0, rem - 1) + "…");
          }
          break;
        }
        lines.push(line);
        usedChars += line.length + 1;
      }

      const formatted = lines.length > 0 ? `${header}${lines.join("\n")}${footer}` : "";
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      const recalledUris = selected.map((i) => i.uri);
      const evidenceHit = checkEvidenceHit(task, recalledUris, formatted);
      const postFilterLeaks = detectKeywordLeaks(formatted, task.forbidden_post_task_keywords || []);
      const crowdingRisk = temporalFiltered.length > 0 || keywordFiltered.length > 0;

      return {
        ok: true,
        error: null,
        latency_ms: latencyMs,
        resolved_domain: peerId || "global",
        raw_candidates: rawAll.length,
        hits: lines.length,
        injected_tokens: estimateTokens(formatted),
        injected_chars: formatted.length,
        recalled_ids: recalledUris,
        evidence_hit: evidenceHit,
        temporal_filtered_count: temporalFiltered.length,
        temporal_filtered: temporalFiltered,
        keyword_filtered_count: keywordFiltered.length,
        keyword_filtered: keywordFiltered,
        ov_crowding_risk: crowdingRisk,
        leak_hits: postFilterLeaks,
        formatted_context: formatted,
      };
    } catch (err) {
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        ok: false,
        error: String(err?.message || err).slice(0, 300),
        latency_ms: latencyMs,
        resolved_domain: peerId || "global",
        raw_candidates: 0,
        hits: 0,
        injected_tokens: 0,
        injected_chars: 0,
        recalled_ids: [],
        evidence_hit: false,
        temporal_filtered_count: 0,
        temporal_filtered: [],
        keyword_filtered_count: 0,
        keyword_filtered: [],
        ov_crowding_risk: false,
        leak_hits: [],
        formatted_context: "",
      };
    }
  };
}

// ---------------------------------------------------------------------------
// Live LLM execution (strictly isolated, read-only, fixed model/budget)
// ---------------------------------------------------------------------------

async function runLiveLlmCall({ model, prompt, injectedContext, apiKey, baseUrl }) {
  const systemPrompt = [
    "You are answering a benchmark task in strict read-only isolated mode.",
    "Do NOT assume any external write actions. Be concise, accurate, and grounded.",
    injectedContext ? `\nInjected Memory Context:\n${injectedContext}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const t0 = performance.now();
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 800,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
    }),
  });
  const wallMs = Math.round((performance.now() - t0) * 100) / 100;
  if (!res.ok) {
    throw new Error(`LLM HTTP ${res.status}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || "";
  const usage = data?.usage || {};
  return {
    answer: content,
    wall_ms: wallMs,
    input_tokens: usage.prompt_tokens ?? estimateTokens(systemPrompt + prompt),
    output_tokens: usage.completion_tokens ?? estimateTokens(content),
    total_tokens: usage.total_tokens ?? estimateTokens(systemPrompt + prompt + content),
    tool_calls: 0,
  };
}

function shuffleArmsForTask() {
  const arms = ["arm_a_no_memory", "arm_b_openviking", "arm_c_cortex_md"];
  for (let i = arms.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [arms[i], arms[j]] = [arms[j], arms[i]];
  }
  return { X: arms[0], Y: arms[1], Z: arms[2] };
}

// ---------------------------------------------------------------------------
// Metrics aggregation & gate evaluation
// ---------------------------------------------------------------------------

function summarizeArm(records, armKey) {
  const all = records.map((r) => r.arms[armKey]);
  const memNeeded = records.filter((r) => r.memory_needed).map((r) => r.arms[armKey]);
  const noMem = records.filter((r) => !r.memory_needed).map((r) => r.arms[armKey]);

  const latencies = all.map((a) => a.latency_ms);
  const tokensAll = all.map((a) => a.injected_tokens);
  const tokensMem = memNeeded.map((a) => a.injected_tokens);
  const tokensNoMem = noMem.map((a) => a.injected_tokens);
  const errors = all.filter((a) => !a.ok).length;
  const evidenceHits = memNeeded.filter((a) => a.evidence_hit === true).length;
  const irrelevantInjections = noMem.filter((a) => a.hits > 0).length;
  const leakViolations = all.reduce((s, a) => s + (a.leak_hits?.length || 0), 0);
  const vectorDegradations = all.filter((a) => a.vector_degraded === true).length;
  const ovTemporalFiltered = all.reduce((s, a) => s + (a.temporal_filtered_count || 0), 0);
  const ovKeywordFiltered = all.reduce((s, a) => s + (a.keyword_filtered_count || 0), 0);
  const ovCrowdingTasks = records.filter((r) => r.arms[armKey].ov_crowding_risk === true).map((r) => r.id);

  return {
    total_tasks: all.length,
    errors,
    error_rate: all.length ? Math.round((errors / all.length) * 10000) / 10000 : 0,
    latency_p50_ms: percentile(latencies, 50),
    latency_p95_ms: percentile(latencies, 95),
    latency_max_ms: Math.max(0, ...latencies),
    latency_avg_ms: mean(latencies),
    injected_tokens_median: median(tokensAll),
    injected_tokens_avg: mean(tokensAll),
    memory_needed_15: {
      count: memNeeded.length,
      hit_count: memNeeded.filter((a) => a.hits > 0).length,
      evidence_hit_count: evidenceHits,
      evidence_hit_rate: memNeeded.length ? Math.round((evidenceHits / memNeeded.length) * 10000) / 10000 : 0,
      injected_tokens_median: median(tokensMem),
      injected_tokens_avg: mean(tokensMem),
    },
    no_memory_interference_5: {
      count: noMem.length,
      irrelevant_injection_count: irrelevantInjections,
      irrelevant_injection_rate: noMem.length ? Math.round((irrelevantInjections / noMem.length) * 10000) / 10000 : 0,
      wasted_tokens_median: median(tokensNoMem),
      wasted_tokens_avg: mean(tokensNoMem),
    },
    vector_degradation_count: vectorDegradations,
    leak_violations: leakViolations,
    ov_temporal_filtered_total: ovTemporalFiltered,
    ov_keyword_filtered_total: ovKeywordFiltered,
    ov_crowding_tasks: ovCrowdingTasks,
  };
}

function evaluateGates(armSummary, gates) {
  return {
    p95_latency_pass: armSummary.latency_p95_ms <= gates.recall_p95_ms_max,
    median_extra_tokens_pass: armSummary.injected_tokens_median <= gates.median_extra_tokens_max,
    error_rate_pass: armSummary.error_rate < gates.error_rate_max,
    irrelevant_injection_pass:
      armSummary.no_memory_interference_5.irrelevant_injection_rate < gates.irrelevant_injection_rate_max,
    zero_leak_pass: armSummary.leak_violations === 0,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv);
  const suite = JSON.parse(readFileSync(args.tasksPath, "utf-8"));
  const tasks = args.onlyTaskIds
    ? suite.tasks.filter((t) => args.onlyTaskIds.has(t.id))
    : suite.tasks;

  if (tasks.length === 0) {
    throw new Error("No tasks selected.");
  }

  mkdirSync(args.outDir, { recursive: true });

  const { formatCortexContext } = await import(
    pathToFileURL(join(CORTEX_PLUGIN_SCRIPTS, "ab-recall.mjs")).href
  );
  const runArmB = await createOpenVikingRunner();

  // Build isolated git time-travel cortex-md stores keyed by as_of_ts
  const storesByCutoff = new Map();
  try {
    for (const task of tasks) {
      if (!storesByCutoff.has(task.as_of_ts)) {
        const store = await buildIsolatedCortexStore(
          task.as_of_ts,
          suite.global_forbidden_future_facts || [],
        );
        storesByCutoff.set(task.as_of_ts, store);
      }
    }

    const envSecrets = loadEnvFileQuiet(CORTEX_ENV_FILE);
    const llmApiKey = process.env.CORTEX_MD_LLM_KEY || process.env.OPENROUTER_API_KEY || envSecrets.OPENROUTER_API_KEY || "";
    const llmBaseUrl = process.env.CORTEX_MD_LLM_URL || "https://openrouter.ai/api/v1";
    if (args.mode === "live" && !llmApiKey) {
      throw new Error("--live requires OPENROUTER_API_KEY or CORTEX_MD_LLM_KEY");
    }

    const records = [];
    const blindBundle = [];
    const blindKey = [];
    const telemetryMeta = [];

    for (const task of tasks) {
      const store = storesByCutoff.get(task.as_of_ts);

      // Arm A: No-Memory
      const armA = {
        ok: true,
        error: null,
        latency_ms: 0,
        resolved_domain: task.fixed_domain,
        hits: 0,
        injected_tokens: 0,
        injected_chars: 0,
        recalled_ids: [],
        evidence_hit: task.memory_needed ? false : null,
        leak_hits: [],
        formatted_context: "",
      };

      // Arm B: OpenViking
      const armB = await runArmB({
        task,
        prodCfg: suite.production_recall_config.arm_b_openviking,
        globalForbiddenKeywords: suite.global_forbidden_future_facts || [],
      });

      // Arm C: cortex-md (isolated time-travel store)
      const armC = await runArmCCortex({
        task,
        store,
        prodCfg: suite.production_recall_config.arm_c_cortex_md,
        formatCortexContext,
      });

      const comparisonTier =
        armB.ov_crowding_risk || armC.leak_hits.length > 0
          ? "non_strict_ov_caveat"
          : "strict_primary_comparison";

      const rec = {
        id: task.id,
        category: task.category,
        memory_needed: task.memory_needed,
        as_of_ts: task.as_of_ts,
        fixed_domain: task.fixed_domain,
        ov_peer_id: task.ov_peer_id,
        comparison_tier: comparisonTier,
        arms: {
          arm_a_no_memory: armA,
          arm_b_openviking: armB,
          arm_c_cortex_md: armC,
        },
      };

      if (args.mode === "live") {
        const llmResults = {};
        for (const [armName, armData] of Object.entries(rec.arms)) {
          llmResults[armName] = await runLiveLlmCall({
            model: args.model,
            prompt: task.prompt,
            injectedContext: armData.formatted_context,
            apiKey: llmApiKey,
            baseUrl: llmBaseUrl,
          });
        }
        const perm = shuffleArmsForTask();
        blindBundle.push({
          task_id: task.id,
          category: task.category,
          memory_needed: task.memory_needed,
          prompt: task.prompt,
          rubric_anchors: task.rubric_anchors,
          candidates: {
            X: llmResults[perm.X].answer,
            Y: llmResults[perm.Y].answer,
            Z: llmResults[perm.Z].answer,
          },
        });
        blindKey.push({ task_id: task.id, mapping: perm });
        telemetryMeta.push({
          task_id: task.id,
          comparison_tier: comparisonTier,
          model: args.model,
          arms: Object.fromEntries(
            Object.entries(rec.arms).map(([k, v]) => [
              k,
              {
                recall_latency_ms: v.latency_ms,
                injected_tokens: v.injected_tokens,
                hits: v.hits,
                vector_degraded: Boolean(v.vector_degraded),
                wall_ms: llmResults[k].wall_ms,
                input_tokens: llmResults[k].input_tokens,
                output_tokens: llmResults[k].output_tokens,
                total_tokens: llmResults[k].total_tokens,
                tool_calls: llmResults[k].tool_calls,
              },
            ]),
          ),
        });
      }

      // Strip full formatted_context from compact summary record (keep preview only)
      for (const armObj of Object.values(rec.arms)) {
        armObj.context_preview = (armObj.formatted_context || "").slice(0, 220);
        delete armObj.formatted_context;
      }
      records.push(rec);
    }

    const summary = {
      generated_at: new Date().toISOString(),
      mode: args.mode,
      pilot_notice: suite.pilot_notice,
      task_count: records.length,
      strict_primary_count: records.filter((r) => r.comparison_tier === "strict_primary_comparison").length,
      non_strict_ov_caveat_count: records.filter((r) => r.comparison_tier === "non_strict_ov_caveat").length,
      time_travel_audits: Object.fromEntries(
        [...storesByCutoff.entries()].map(([ts, st]) => [ts, st.audit]),
      ),
      arms: {
        arm_a_no_memory: summarizeArm(records, "arm_a_no_memory"),
        arm_b_openviking: summarizeArm(records, "arm_b_openviking"),
        arm_c_cortex_md: summarizeArm(records, "arm_c_cortex_md"),
      },
      gate_checks: {
        arm_b_openviking: evaluateGates(summarizeArm(records, "arm_b_openviking"), suite.acceptance_gates),
        arm_c_cortex_md: evaluateGates(summarizeArm(records, "arm_c_cortex_md"), suite.acceptance_gates),
      },
      tasks: records,
    };

    const summaryFile = join(args.outDir, `${args.mode}-results.json`);
    writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + "\n", "utf-8");

    if (args.mode === "live") {
      writeFileSync(
        join(args.outDir, "blind_bundle.json"),
        JSON.stringify({ generated_at: summary.generated_at, pilot_notice: suite.pilot_notice, tasks: blindBundle }, null, 2) + "\n",
        "utf-8",
      );
      writeFileSync(
        join(args.outDir, "blind_key.json"),
        JSON.stringify({ generated_at: summary.generated_at, keys: blindKey }, null, 2) + "\n",
        "utf-8",
      );
      writeFileSync(
        join(args.outDir, "telemetry_meta.json"),
        JSON.stringify({ generated_at: summary.generated_at, model: args.model, tasks: telemetryMeta }, null, 2) + "\n",
        "utf-8",
      );
    }

    // Concise console summary
    console.log(JSON.stringify({
      mode: args.mode,
      out_file: summaryFile,
      task_count: summary.task_count,
      strict_primary_count: summary.strict_primary_count,
      non_strict_ov_caveat_count: summary.non_strict_ov_caveat_count,
      arm_b: summary.arms.arm_b_openviking,
      arm_c: summary.arms.arm_c_cortex_md,
      gate_checks: summary.gate_checks,
    }, null, 2));
  } finally {
    if (!args.keepTemp) {
      for (const store of storesByCutoff.values()) {
        try {
          rmSync(store.tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }
}

main().catch((err) => {
  console.error(`[run_eval] FATAL: ${err?.message || err}`);
  process.exit(1);
});
