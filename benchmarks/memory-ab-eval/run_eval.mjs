#!/usr/bin/env node

/**
 * Step 2 — 3-Arm Leak-Free Memory Benchmark Harness (Arms A / B / C)
 *
 * Implements all Tech Lead (reviewer) strict specifications:
 *   1. True from-scratch historical SQLite/FTS5/vector index rebuild in a brand-new empty
 *      temp directory from git commit <= as_of_ts (ZERO live DB reuse, ZERO future vector
 *      or access_log residue) + frozen config hash + 4-class anti-leakage verification.
 *   2. Live managed OpenViking (Arm B) is NEVER assumed historically verifiable from URI/date;
 *      all live OV probes are stratified into `non_strict_ov_observation` and kept strictly
 *      separate from the `strict_paired_ac` (Arm A vs Arm C) comparison.
 *   3. Arm B reuses production `pickMemories` + `formatRelevantMemories` directly from
 *      `auto-recall.mjs`; Arm C reuses production `formatCortexContext` from `ab-recall.mjs`.
 *   4. Per-anchor support (`full` / `partial` / `none`) is evaluated strictly on the final
 *      injected text (never IDs or loose keyword ratios).
 *   5. Real tokenizer (`tiktoken:o200k_base`) for all injected token counts; real API `usage`,
 *      end-to-end latency (`recall_ms + llm_wall_ms`), cost, and paired deltas in `--live`.
 *   6. Fail-closed gate (zero outbound calls on isolation/retrieval/guardrail failure) +
 *      outbound allowlist, timeout/token/cost caps, and `--allow-private-outbound` flag.
 *   7. Physically isolated `blind_bundle.json` (contains arm-neutral `forbidden_future_facts`
 *      and zero arm/telemetry hints) unlocked only via `unblind.mjs` after blind grading.
 */

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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

export function parseArgs(argv) {
  const args = {
    mode: "dry-run",
    tasksPath: join(__dirname, "tasks.json"),
    outDir: join(__dirname, "out"),
    model: process.env.EVAL_MODEL || "deepseek/deepseek-v4-flash",
    keepTemp: false,
    allowPrivateOutbound: false,
    skipOpenViking: false,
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
    else if (a === "--allow-private-outbound") args.allowPrivateOutbound = true;
    else if (a === "--skip-ov") args.skipOpenViking = true;
    else if (a === "--task" && argv[i + 1]) {
      args.onlyTaskIds = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node run_eval.mjs [--dry-run | --live --allow-private-outbound] [--tasks tasks.json] [--out dir] [--model id] [--task id1,id2] [--skip-ov] [--keep-temp]",
      );
      process.exit(0);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Real Tokenizer (tiktoken:o200k_base via Python) & stats helpers
// ---------------------------------------------------------------------------

export function countTokensBatchTiktoken(texts, encoding = "o200k_base") {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const pyCode = [
    "import json, sys, tiktoken",
    "payload = json.load(sys.stdin)",
    "enc = tiktoken.get_encoding(payload['encoding'])",
    "counts = [len(enc.encode(t or '')) for t in payload['texts']]",
    "json.dump(counts, sys.stdout)",
  ].join("\n");
  const res = spawnSync("python3", ["-c", pyCode], {
    input: JSON.stringify({ encoding, texts }),
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`tiktoken (${encoding}) failed: ${res.stderr || res.error?.message}`);
  }
  return JSON.parse(res.stdout);
}

export function countTokensTiktoken(text, encoding = "o200k_base") {
  return countTokensBatchTiktoken([text || ""], encoding)[0];
}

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

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Math.round(val * 100) / 100;
}

export function mean(values) {
  if (!values.length) return 0;
  return Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 100) / 100;
}

function sha256Hex(str) {
  return createHash("sha256").update(String(str)).digest("hex");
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

export function parseFrontmatterTimestamps(mdContent) {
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

export function detectKeywordLeaks(text, keywords) {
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

// ---------------------------------------------------------------------------
// Outbound Safety Guardrails (Fail-Closed, Zero-Outbound on Violation)
// ---------------------------------------------------------------------------

export function assertOutboundAllowed({
  url,
  allowlist,
  allowPrivateOutbound = false,
  isPrivateContext = false,
  budgetState = null,
  guardrails = {},
}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`OUTBOUND_BLOCKED: invalid URL "${url}"`);
  }
  const host = parsed.hostname.toLowerCase();
  const normalizedAllowlist = (allowlist || []).map((h) => String(h).toLowerCase());
  if (!normalizedAllowlist.includes(host)) {
    throw new Error(`OUTBOUND_BLOCKED: host "${host}" is not in outbound allowlist [${normalizedAllowlist.join(", ")}]`);
  }
  if (isPrivateContext && guardrails.require_explicit_private_outbound_flag !== false && !allowPrivateOutbound) {
    throw new Error(
      "OUTBOUND_BLOCKED: sending private memory context to external LLM requires explicit --allow-private-outbound authorization",
    );
  }
  if (budgetState) {
    const elapsedMs = Date.now() - budgetState.runStartedAtMs;
    if (guardrails.total_run_timeout_ms && elapsedMs > guardrails.total_run_timeout_ms) {
      throw new Error(`OUTBOUND_BLOCKED: total_run_timeout_ms (${guardrails.total_run_timeout_ms}) exceeded`);
    }
    if (guardrails.max_total_tokens_budget && budgetState.totalTokens >= guardrails.max_total_tokens_budget) {
      throw new Error(`OUTBOUND_BLOCKED: max_total_tokens_budget (${guardrails.max_total_tokens_budget}) exceeded`);
    }
    if (guardrails.max_total_cost_usd && budgetState.totalCostUsd >= guardrails.max_total_cost_usd) {
      throw new Error(`OUTBOUND_BLOCKED: max_total_cost_usd ($${guardrails.max_total_cost_usd}) exceeded`);
    }
  }
}

// ---------------------------------------------------------------------------
// Final-Injected-Text Anchor Verification (`full` / `partial` / `none`)
// ---------------------------------------------------------------------------

export function evaluateAnchorSupport(task, finalInjectedText) {
  if (!task.memory_needed) {
    return {
      applicable: false,
      overall: "n/a",
      anchors: [],
    };
  }
  const textLower = String(finalInjectedText || "").toLowerCase();
  const anchors = (task.rubric_anchors || []).map((anchor) => {
    const terms = Array.isArray(anchor.required_terms) ? anchor.required_terms : [];
    const matched = terms.filter((term) => textLower.includes(String(term).toLowerCase()));
    let status = "none";
    if (terms.length > 0 && matched.length === terms.length) status = "full";
    else if (matched.length > 0) status = "partial";
    return {
      id: anchor.id,
      status,
      matched_terms: matched,
      missing_terms: terms.filter((t) => !matched.includes(t)),
    };
  });

  let overall = "none";
  if (anchors.length > 0 && anchors.every((a) => a.status === "full")) overall = "full";
  else if (anchors.some((a) => a.status === "full" || a.status === "partial")) overall = "partial";

  return {
    applicable: true,
    overall,
    full_anchors: anchors.filter((a) => a.status === "full").length,
    partial_anchors: anchors.filter((a) => a.status === "partial").length,
    none_anchors: anchors.filter((a) => a.status === "none").length,
    total_anchors: anchors.length,
    anchors,
  };
}

// ---------------------------------------------------------------------------
// Arm C: True From-Scratch Git Time-Travel Isolated Store + 4-Class Leak Audit
// ---------------------------------------------------------------------------

export async function buildIsolatedCortexStore({
  repoDir = CORTEX_LIVE_HOME,
  asOfTs,
  globalForbiddenKeywords = [],
  embedMode = "local",
  cortexBin = CORTEX_BIN,
}) {
  const asOfMs = parseIsoMs(asOfTs);
  if (asOfMs === null) throw new Error(`Invalid as_of_ts: ${asOfTs}`);

  // 1. Resolve historical git commit <= as_of_ts
  const commitSha = execFileSync(
    "git",
    ["-C", repoDir, "rev-list", "-n", "1", `--before=${asOfTs}`, "HEAD"],
    { encoding: "utf-8" },
  ).trim();
  if (!commitSha) {
    throw new Error(`No git commit found in ${repoDir} before ${asOfTs}`);
  }
  const commitDate = execFileSync(
    "git",
    ["-C", repoDir, "show", "-s", "--format=%aI", commitSha],
    { encoding: "utf-8" },
  ).trim();
  const headSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf-8",
  }).trim();

  const diffRaw = execFileSync(
    "git",
    ["-C", repoDir, "diff", "--name-status", `${commitSha}..${headSha}`],
    { encoding: "utf-8" },
  ).trim();
  const postCutoffDiffEntries = diffRaw
    ? diffRaw.split(/\r?\n/).filter((l) => !l.endsWith("INDEX.md"))
    : [];

  // 2. Export exact historical git tree into a BRAND-NEW EMPTY temp directory
  //    (NEVER copies or touches live context.sqlite -> zero future vectors / FTS5 / access_log)
  const shortSha = commitSha.slice(0, 8);
  const tempDir = join(tmpdir(), `cortex-ab-fresh-${shortSha}-${process.pid}-${Date.now()}`);
  mkdirSync(tempDir, { recursive: true });

  const archiveRes = spawnSync(
    "bash",
    ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "_", repoDir, commitSha, tempDir],
    { encoding: "utf-8" },
  );
  if (archiveRes.status !== 0) {
    throw new Error(`git archive failed: ${archiveRes.stderr}`);
  }

  // Ensure any .index directory that might have been archived is completely wiped
  rmSync(join(tempDir, ".index"), { recursive: true, force: true });

  // Copy aliases.json (domain routing metadata only) if present
  const srcAliases = join(repoDir, "aliases.json");
  if (existsSync(srcAliases)) copyFileSync(srcAliases, join(tempDir, "aliases.json"));

  // Write deterministic frozen config.json (offline local embed by default -> zero outbound calls)
  const frozenConfig = {
    embed: {
      provider: embedMode,
    },
    recall: {
      vector_timeout_ms: 900,
      max_tier: "l1",
    },
  };
  const frozenConfigStr = JSON.stringify(frozenConfig, null, 2) + "\n";
  writeFileSync(join(tempDir, "config.json"), frozenConfigStr, "utf-8");
  const frozenConfigSha256 = sha256Hex(frozenConfigStr);

  // 3. 4-Class Anti-Leakage Audit on checked-out historical Markdown corpus
  const mdFiles = walkMarkdownFiles(tempDir);
  const postRewriteFiles = [];
  const missingTimestampFiles = [];
  const corpusLureHits = [];

  for (const filePath of mdFiles) {
    const rel = relative(tempDir, filePath);
    const content = readFileSync(filePath, "utf-8");
    const { createdAt, updatedAt } = parseFrontmatterTimestamps(content);
    const createdMs = parseIsoMs(createdAt);
    const updatedMs = parseIsoMs(updatedAt);

    // Class 2: Undated doc detection (fail-closed)
    if (createdMs === null && updatedMs === null) {
      missingTimestampFiles.push(rel);
      continue;
    }

    // Class 1: Post-edit rewrite / post-cutoff timestamp detection
    const maxDocMs = Math.max(createdMs ?? -Infinity, updatedMs ?? -Infinity);
    if (Number.isFinite(maxDocMs) && maxDocMs > asOfMs) {
      postRewriteFiles.push({ rel, createdAt, updatedAt });
      rmSync(filePath, { force: true });
      continue;
    }

    // Class 3: Future answer lure scan in pre-cutoff corpus
    const lower = content.toLowerCase();
    for (const kw of globalForbiddenKeywords) {
      if (kw && lower.includes(kw.toLowerCase())) {
        corpusLureHits.push({ rel, keyword: kw });
      }
    }
  }

  // 4. Rebuild brand-new SQLite + FTS5 + vector index FROM SCRATCH via `cortex-md sync`
  const childEnv = {
    ...process.env,
    CORTEX_MD_HOME: tempDir,
    CORTEX_MD_EMBED_PROVIDER: embedMode,
    CORTEX_MD_VECTOR_TIMEOUT_MS: "900",
    // Strip any OpenRouter keys when embedMode === "local" to guarantee zero outbound calls
    ...(embedMode === "local" ? { OPENROUTER_API_KEY: "", CORTEX_MD_LLM_KEY: "" } : {}),
  };

  const syncT0 = performance.now();
  await execFileAsync(cortexBin, ["sync", "--dir", tempDir, "--embed", embedMode], {
    env: childEnv,
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const syncMs = Math.round((performance.now() - syncT0) * 100) / 100;

  // Class 4: Verify brand-new SQLite DB has zero future docs, zero access_log residue, and fresh local embed
  const tempDb = join(tempDir, ".index", "context.sqlite");
  const dbCheckOut = execFileSync(
    "sqlite3",
    [
      tempDb,
      "SELECT COUNT(*), COALESCE(MAX(updated_at_ms), 0), (SELECT COUNT(*) FROM access_log), COALESCE(GROUP_CONCAT(DISTINCT embed_model), '') FROM docs;",
    ],
    { encoding: "utf-8" },
  ).trim();
  const [docCountStr, maxDbUpdatedMsStr, accessLogCountStr, embedModelsStr] = dbCheckOut.split("|");
  const docCount = Number(docCountStr || 0);
  const maxDbUpdatedMs = Number(maxDbUpdatedMsStr || 0);
  const accessLogCount = Number(accessLogCountStr || 0);
  const embedModels = embedModelsStr ? embedModelsStr.split(",").filter(Boolean) : [];

  const futureVectorLeakDetected =
    accessLogCount > 0 ||
    maxDbUpdatedMs > asOfMs ||
    (embedMode === "local" && embedModels.some((m) => !m.toLowerCase().includes("local")));

  const passedStrictIsolation =
    maxDbUpdatedMs <= asOfMs &&
    postRewriteFiles.length === 0 &&
    missingTimestampFiles.length === 0 &&
    corpusLureHits.length === 0 &&
    !futureVectorLeakDetected;

  return {
    tempDir,
    childEnv,
    passedStrictIsolation,
    audit: {
      as_of_ts: asOfTs,
      as_of_ms: asOfMs,
      resolved_git_commit: commitSha,
      resolved_git_commit_short: shortSha,
      resolved_git_commit_date: commitDate,
      live_head_commit: headSha,
      build_source: `fresh_from_scratch_${embedMode}_embed`,
      reused_live_sqlite: false,
      frozen_config: frozenConfig,
      frozen_config_sha256: frozenConfigSha256,
      post_cutoff_git_diff_non_index_count: postCutoffDiffEntries.length,
      post_cutoff_git_diff_sample: postCutoffDiffEntries.slice(0, 12),
      indexed_doc_count: docCount,
      max_db_updated_at_ms: maxDbUpdatedMs,
      max_db_updated_at_iso: maxDbUpdatedMs ? new Date(maxDbUpdatedMs).toISOString() : null,
      db_strictly_lte_as_of: maxDbUpdatedMs <= asOfMs,
      access_log_rows_at_build: accessLogCount,
      embed_models_in_db: embedModels,
      sync_ms: syncMs,
      passed_strict_isolation: passedStrictIsolation,
      leak_checks: {
        class1_post_edit_rewrite_count: postRewriteFiles.length,
        class1_post_edit_rewrite_files: postRewriteFiles,
        class2_undated_doc_count: missingTimestampFiles.length,
        class2_undated_doc_files: missingTimestampFiles.slice(0, 10),
        class3_corpus_future_lure_count: corpusLureHits.length,
        class3_corpus_future_lure_hits: corpusLureHits.slice(0, 10),
        class4_future_vector_or_log_residue: futureVectorLeakDetected,
      },
    },
  };
}

export async function runArmCCortex({
  task,
  store,
  prodCfg,
  formatCortexContext,
  cortexBin = CORTEX_BIN,
  countTokensFn = countTokensTiktoken,
}) {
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
    "--embed",
    prodCfg.embed_mode || "local",
    "--json",
  ];

  const t0 = performance.now();
  try {
    const { stdout } = await execFileAsync(cortexBin, args, {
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
      usedTokens: parsed.stats?.used_tokens ?? 0,
      items,
      maxTokens: prodCfg.max_tokens,
      maxTier: prodCfg.max_tier,
    });
    const injectedTokens = formatted ? countTokensFn(formatted) : 0;

    const leakHits = detectKeywordLeaks(formatted, task.forbidden_post_task_keywords || []);
    const anchorSupport = evaluateAnchorSupport(task, formatted);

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
      recalled_ids: items.map((it) => it.id || it.uri || ""),
      anchor_support: anchorSupport,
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
      anchor_support: evaluateAnchorSupport(task, ""),
      leak_hits: [],
      formatted_context: "",
    };
  }
}

// ---------------------------------------------------------------------------
// Arm B: Production OpenViking Hook (`pickMemories` + `formatRelevantMemories`)
//        Strictly categorized as Non-Strict Observation (no URI/date historical claim)
// ---------------------------------------------------------------------------

export function formatOpenVikingWithProdHook({
  candidates,
  query,
  peerId,
  limit = 4,
  itemMaxChars = 600,
  totalMaxChars = 2500,
  pickMemories,
  formatRelevantMemories,
}) {
  const picked = pickMemories(candidates, limit, query, peerId);
  const formatted = formatRelevantMemories(picked, itemMaxChars, totalMaxChars);
  return { picked, formatted };
}

function extractItemDateDiagnostic(item) {
  for (const c of [item?.updated_at, item?.created_at, item?.date, item?.timestamp]) {
    const ms = parseIsoMs(c);
    if (ms !== null) return { ms, source: "metadata", raw: c };
  }
  const uri = String(item?.uri || "");
  const m = uri.match(/events\/(\d{4})\/(\d{2})\/(\d{2})/) || uri.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m && Number(m[1]) >= 2020 && Number(m[1]) <= 2035) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
    return { ms: Date.parse(iso), source: "uri_date_diagnostic_only", raw: iso };
  }
  return { ms: null, source: "none", raw: null };
}

async function createOpenVikingRunner() {
  const { loadConfig, ovFetchJSON } = await import(pathToFileURL(join(OV_PLUGIN_SCRIPTS, "config.mjs")).href);
  const { pickMemories, formatRelevantMemories } = await import(
    pathToFileURL(join(OV_PLUGIN_SCRIPTS, "auto-recall.mjs")).href
  );

  const cfg = loadConfig();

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
    if (targetUri === "viking://user/memories") return "viking://user/default/memories";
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

  return async function runArmBOpenViking({ task, prodCfg, countTokensFn = countTokensTiktoken }) {
    const asOfMs = parseIsoMs(task.as_of_ts);
    const peerId = task.ov_peer_id || null;
    const limit = prodCfg.limit || cfg.recallLimit || 4;
    const itemMaxChars = prodCfg.item_max_chars || cfg.recallItemMaxChars || 600;
    const totalMaxChars = prodCfg.max_chars || cfg.recallMaxChars || 2500;
    const t0 = performance.now();

    try {
      const scopes = [];
      if (peerId) scopes.push({ targetUri: `viking://user/peers/${peerId}/memories`, isPeer: true });
      if (task.global_fallback !== false) scopes.push({ targetUri: "viking://user/memories", isPeer: false });

      const rawBatches = await Promise.all(
        scopes.map(async (s) => {
          const items = await searchScope(task.prompt, s.targetUri, limit);
          return s.isPeer ? items.map((m) => ({ ...m, _peerScoped: true })) : items;
        }),
      );

      const seen = new Set();
      const rawAll = [];
      for (const item of rawBatches.flat()) {
        if (!item?.uri || seen.has(item.uri)) continue;
        seen.add(item.uri);
        rawAll.push(item);
      }

      // Directly invoke real production Hook `pickMemories` + `formatRelevantMemories`
      const { picked, formatted } = formatOpenVikingWithProdHook({
        candidates: rawAll,
        query: task.prompt,
        peerId,
        limit,
        itemMaxChars,
        totalMaxChars,
        pickMemories,
        formatRelevantMemories,
      });

      // Observational date/keyword diagnostic only (NEVER used to claim historical isolation)
      const postCutoffDiagnostic = [];
      for (const item of rawAll) {
        const d = extractItemDateDiagnostic(item);
        if (d.ms !== null && d.ms > asOfMs) {
          postCutoffDiagnostic.push({ uri: item.uri, date: d.raw, source: d.source });
        }
      }

      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      const injectedTokens = formatted ? countTokensFn(formatted) : 0;
      const anchorSupport = evaluateAnchorSupport(task, formatted);
      const leakHits = detectKeywordLeaks(formatted, task.forbidden_post_task_keywords || []);

      return {
        ok: true,
        error: null,
        latency_ms: latencyMs,
        resolved_domain: peerId || "global",
        historical_verifiable: false,
        verifiability_reason: "live_managed_ov_lacks_snapshot_timetravel",
        raw_candidates: rawAll.length,
        hits: formatted ? picked.length : 0,
        injected_tokens: injectedTokens,
        injected_chars: formatted ? formatted.length : 0,
        recalled_ids: picked.map((i) => i.uri),
        anchor_support: anchorSupport,
        post_cutoff_diagnostic_count: postCutoffDiagnostic.length,
        post_cutoff_diagnostic: postCutoffDiagnostic,
        leak_hits: leakHits,
        formatted_context: formatted,
      };
    } catch (err) {
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        ok: false,
        error: String(err?.message || err).slice(0, 300),
        latency_ms: latencyMs,
        resolved_domain: peerId || "global",
        historical_verifiable: false,
        verifiability_reason: "live_managed_ov_lacks_snapshot_timetravel",
        raw_candidates: 0,
        hits: 0,
        injected_tokens: 0,
        injected_chars: 0,
        recalled_ids: [],
        anchor_support: evaluateAnchorSupport(task, ""),
        post_cutoff_diagnostic_count: 0,
        post_cutoff_diagnostic: [],
        leak_hits: [],
        formatted_context: "",
      };
    }
  };
}

// ---------------------------------------------------------------------------
// Live LLM execution (fail-closed guardrails + real API usage + cost)
// ---------------------------------------------------------------------------

export async function runLiveLlmCall({
  model,
  prompt,
  injectedContext,
  apiKey,
  baseUrl,
  allowPrivateOutbound = false,
  guardrails = {},
  budgetState = null,
  fetchImpl = fetch,
}) {
  const endpoint = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  assertOutboundAllowed({
    url: endpoint,
    allowlist: guardrails.llm_domain_allowlist || ["openrouter.ai"],
    allowPrivateOutbound,
    isPrivateContext: Boolean(injectedContext),
    budgetState,
    guardrails,
  });

  const systemPrompt = [
    "You are answering a benchmark task in strict read-only isolated mode.",
    "Do NOT assume any external write actions. Be concise, accurate, and grounded.",
    injectedContext ? `\nInjected Memory Context:\n${injectedContext}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const controller = new AbortController();
  const timeoutMs = guardrails.per_request_timeout_ms || 30000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const t0 = performance.now();
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      signal: controller.signal,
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
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || "";
    const usage = data?.usage || null;
    if (!usage || typeof usage.prompt_tokens !== "number" || typeof usage.completion_tokens !== "number") {
      throw new Error("LLM response missing real API usage token counts");
    }
    const inputTokens = usage.prompt_tokens;
    const outputTokens = usage.completion_tokens;
    const totalTokens = usage.total_tokens ?? inputTokens + outputTokens;
    const pricing = guardrails.default_model_pricing_per_1m || { input_usd: 0.15, output_usd: 0.6 };
    const costUsd =
      Math.round(((inputTokens * pricing.input_usd + outputTokens * pricing.output_usd) / 1e6) * 1e6) / 1e6;

    if (budgetState) {
      budgetState.totalTokens += totalTokens;
      budgetState.totalCostUsd += costUsd;
    }

    return {
      answer: content,
      wall_ms: wallMs,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      cost_usd: costUsd,
      tool_calls: 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildBlindBundle(entries, { generatedAt, pilotNotice }) {
  return {
    bundle_version: "2.1.0",
    generated_at: generatedAt,
    pilot_notice: pilotNotice,
    blind_notice:
      "STRICTLY BLINDED: Contains ZERO arm identifiers, ZERO key mappings, ZERO context previews, and ZERO latency/token/cost telemetry.",
    tasks: entries.map((e) => ({
      task_id: e.task_id,
      category: e.category,
      memory_needed: e.memory_needed,
      prompt: e.prompt,
      rubric_anchors: e.rubric_anchors,
      forbidden_future_facts: e.forbidden_future_facts,
      candidates: {
        X: e.candidates.X,
        Y: e.candidates.Y,
        Z: e.candidates.Z,
      },
    })),
  };
}

function shuffleArmsForTask(armKeys) {
  const arms = [...armKeys];
  for (let i = arms.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [arms[i], arms[j]] = [arms[j], arms[i]];
  }
  return { X: arms[0], Y: arms[1], Z: arms[2] };
}

// ---------------------------------------------------------------------------
// Metrics aggregation
// ---------------------------------------------------------------------------

function summarizeArm(records, armKey) {
  const all = records.map((r) => r.arms[armKey]).filter(Boolean);
  const memNeeded = records.filter((r) => r.memory_needed).map((r) => r.arms[armKey]).filter(Boolean);
  const noMem = records.filter((r) => !r.memory_needed).map((r) => r.arms[armKey]).filter(Boolean);

  const latencies = all.map((a) => a.latency_ms);
  const tokensAll = all.map((a) => a.injected_tokens);
  const tokensMem = memNeeded.map((a) => a.injected_tokens);
  const tokensNoMem = noMem.map((a) => a.injected_tokens);
  const errors = all.filter((a) => !a.ok).length;

  const anchorFull = memNeeded.filter((a) => a.anchor_support?.overall === "full").length;
  const anchorPartial = memNeeded.filter((a) => a.anchor_support?.overall === "partial").length;
  const anchorNone = memNeeded.filter((a) => a.anchor_support?.overall === "none").length;

  const nonEmptyNegativeControls = noMem.filter((a) => a.hits > 0).length;
  const leakViolations = all.reduce((s, a) => s + (a.leak_hits?.length || 0), 0);
  const vectorDegradations = all.filter((a) => a.vector_degraded === true).length;
  const ovPostCutoffDiag = all.reduce((s, a) => s + (a.post_cutoff_diagnostic_count || 0), 0);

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
      non_empty_injection_count: memNeeded.filter((a) => a.hits > 0).length,
      injected_text_anchor_full: anchorFull,
      injected_text_anchor_partial: anchorPartial,
      injected_text_anchor_none: anchorNone,
      injected_tokens_median: median(tokensMem),
      injected_tokens_avg: mean(tokensMem),
    },
    negative_controls_5: {
      count: noMem.length,
      non_empty_injection_count: nonEmptyNegativeControls,
      non_empty_injection_rate: noMem.length
        ? Math.round((nonEmptyNegativeControls / noMem.length) * 10000) / 10000
        : 0,
      note: "Non-empty injection rate only; actual distraction/interference severity requires Stage 1 blind grading and does NOT block baseline runs.",
      injected_tokens_median: median(tokensNoMem),
      injected_tokens_avg: mean(tokensNoMem),
    },
    vector_degradation_count: vectorDegradations,
    leak_violations: leakViolations,
    ov_post_cutoff_diagnostic_total: ovPostCutoffDiag,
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

  if (tasks.length === 0) throw new Error("No tasks selected.");

  // Fail-closed outbound authorization check BEFORE doing any live work
  if (args.mode === "live") {
    assertOutboundAllowed({
      url: `${(process.env.CORTEX_MD_LLM_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "")}/chat/completions`,
      allowlist: suite.outbound_guardrails?.llm_domain_allowlist || ["openrouter.ai"],
      allowPrivateOutbound: args.allowPrivateOutbound,
      isPrivateContext: true,
      guardrails: suite.outbound_guardrails || {},
    });
  }

  mkdirSync(args.outDir, { recursive: true });

  const { formatCortexContext } = await import(
    pathToFileURL(join(CORTEX_PLUGIN_SCRIPTS, "ab-recall.mjs")).href
  );
  const runArmB = args.skipOpenViking ? null : await createOpenVikingRunner();

  // Build isolated FROM-SCRATCH git time-travel cortex-md stores keyed by as_of_ts
  const storesByCutoff = new Map();
  try {
    for (const task of tasks) {
      if (!storesByCutoff.has(task.as_of_ts)) {
        const store = await buildIsolatedCortexStore({
          repoDir: CORTEX_LIVE_HOME,
          asOfTs: task.as_of_ts,
          globalForbiddenKeywords: suite.global_forbidden_future_facts || [],
          embedMode: suite.production_recall_config.arm_c_cortex_md.embed_mode || "local",
        });
        if (!store.passedStrictIsolation) {
          throw new Error(
            `STRICT_ISOLATION_FAILED for as_of_ts=${task.as_of_ts}; aborting with 0 outbound calls: ${JSON.stringify(store.audit.leak_checks)}`,
          );
        }
        storesByCutoff.set(task.as_of_ts, store);
      }
    }

    const envSecrets = loadEnvFileQuiet(CORTEX_ENV_FILE);
    const llmApiKey =
      process.env.CORTEX_MD_LLM_KEY || process.env.OPENROUTER_API_KEY || envSecrets.OPENROUTER_API_KEY || "";
    const llmBaseUrl = process.env.CORTEX_MD_LLM_URL || "https://openrouter.ai/api/v1";
    if (args.mode === "live" && !llmApiKey) {
      throw new Error("--live requires OPENROUTER_API_KEY or CORTEX_MD_LLM_KEY");
    }

    const budgetState = { runStartedAtMs: Date.now(), totalTokens: 0, totalCostUsd: 0 };
    const records = [];
    const blindEntries = [];
    const blindKey = [];
    const telemetryMeta = [];

    for (const task of tasks) {
      const store = storesByCutoff.get(task.as_of_ts);

      const armA = {
        ok: true,
        error: null,
        latency_ms: 0,
        resolved_domain: task.fixed_domain,
        hits: 0,
        injected_tokens: 0,
        injected_chars: 0,
        recalled_ids: [],
        anchor_support: evaluateAnchorSupport(task, ""),
        leak_hits: [],
        formatted_context: "",
      };

      const armC = await runArmCCortex({
        task,
        store,
        prodCfg: suite.production_recall_config.arm_c_cortex_md,
        formatCortexContext,
      });

      // Fail-closed strict gate: if Arm C retrieval fails or leaks, abort immediately BEFORE any LLM outbound
      if (!armC.ok || armC.leak_hits.length > 0) {
        throw new Error(
          `STRICT_ARM_C_FAILED on task=${task.id} (ok=${armC.ok}, leaks=${armC.leak_hits.length}); aborting with 0 LLM outbound calls`,
        );
      }

      const armB = runArmB
        ? await runArmB({
            task,
            prodCfg: suite.production_recall_config.arm_b_openviking,
          })
        : null;

      const rec = {
        id: task.id,
        category: task.category,
        memory_needed: task.memory_needed,
        as_of_ts: task.as_of_ts,
        fixed_domain: task.fixed_domain,
        ov_peer_id: task.ov_peer_id,
        strict_paired_ac: true,
        ov_comparison_group: "non_strict_ov_observation",
        arms: {
          arm_a_no_memory: armA,
          ...(armB ? { arm_b_openviking: armB } : {}),
          arm_c_cortex_md: armC,
        },
      };

      if (args.mode === "live") {
        const activeArms = Object.keys(rec.arms);
        const llmResults = {};
        for (const armName of activeArms) {
          llmResults[armName] = await runLiveLlmCall({
            model: args.model,
            prompt: task.prompt,
            injectedContext: rec.arms[armName].formatted_context,
            apiKey: llmApiKey,
            baseUrl: llmBaseUrl,
            allowPrivateOutbound: args.allowPrivateOutbound,
            guardrails: suite.outbound_guardrails || {},
            budgetState,
          });
        }
        const perm = shuffleArmsForTask(activeArms);
        blindEntries.push({
          task_id: task.id,
          category: task.category,
          memory_needed: task.memory_needed,
          prompt: task.prompt,
          rubric_anchors: task.rubric_anchors,
          forbidden_future_facts: task.forbidden_future_facts,
          candidates: {
            X: llmResults[perm.X].answer,
            Y: llmResults[perm.Y].answer,
            Z: llmResults[perm.Z].answer,
          },
        });
        blindKey.push({ task_id: task.id, mapping: perm });
        telemetryMeta.push({
          task_id: task.id,
          category: task.category,
          memory_needed: task.memory_needed,
          strict_paired_ac: true,
          ov_comparison_group: "non_strict_ov_observation",
          model: args.model,
          arms: Object.fromEntries(
            activeArms.map((k) => [
              k,
              {
                recall_latency_ms: rec.arms[k].latency_ms,
                llm_wall_ms: llmResults[k].wall_ms,
                end_to_end_ms: Math.round((rec.arms[k].latency_ms + llmResults[k].wall_ms) * 100) / 100,
                injected_tokens_tiktoken: rec.arms[k].injected_tokens,
                hits: rec.arms[k].hits,
                vector_degraded: Boolean(rec.arms[k].vector_degraded),
                api_input_tokens: llmResults[k].input_tokens,
                api_output_tokens: llmResults[k].output_tokens,
                api_total_tokens: llmResults[k].total_tokens,
                cost_usd: llmResults[k].cost_usd,
                tool_calls: llmResults[k].tool_calls,
              },
            ]),
          ),
        });
      }

      for (const armObj of Object.values(rec.arms)) {
        armObj.context_preview = (armObj.formatted_context || "").slice(0, 220);
        delete armObj.formatted_context;
      }
      records.push(rec);
    }

    const generatedAt = new Date().toISOString();
    const summary = {
      generated_at: generatedAt,
      mode: args.mode,
      tokenizer: suite.tokenizer,
      pilot_notice: suite.pilot_notice,
      task_count: records.length,
      comparison_stratification: {
        strict_paired_ac_count: records.length,
        strict_paired_ov_count: 0,
        non_strict_ov_observation_count: runArmB ? records.length : 0,
        note: "Arm A vs Arm C is strictly time-traveled & rebuilt from scratch (20/20). Live OpenViking cannot prove historical snapshot integrity and is reported separately as non_strict_ov_observation (0/20 strict).",
      },
      time_travel_audits: Object.fromEntries(
        [...storesByCutoff.entries()].map(([ts, st]) => [ts, st.audit]),
      ),
      arms: {
        arm_a_no_memory: summarizeArm(records, "arm_a_no_memory"),
        ...(runArmB ? { arm_b_openviking: summarizeArm(records, "arm_b_openviking") } : {}),
        arm_c_cortex_md: summarizeArm(records, "arm_c_cortex_md"),
      },
      tasks: records,
    };

    const summaryFile = join(args.outDir, `${args.mode}-results.json`);
    writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + "\n", "utf-8");

    if (args.mode === "live") {
      writeFileSync(
        join(args.outDir, "blind_bundle.json"),
        JSON.stringify(buildBlindBundle(blindEntries, { generatedAt, pilotNotice: suite.pilot_notice }), null, 2) +
          "\n",
        "utf-8",
      );
      writeFileSync(
        join(args.outDir, "blind_key.json"),
        JSON.stringify({ generated_at: generatedAt, keys: blindKey }, null, 2) + "\n",
        "utf-8",
      );
      writeFileSync(
        join(args.outDir, "telemetry_meta.json"),
        JSON.stringify({ generated_at: generatedAt, model: args.model, tasks: telemetryMeta }, null, 2) + "\n",
        "utf-8",
      );
    }

    console.log(
      JSON.stringify(
        {
          mode: args.mode,
          tokenizer: suite.tokenizer,
          out_file: summaryFile,
          comparison_stratification: summary.comparison_stratification,
          arm_b: summary.arms.arm_b_openviking || null,
          arm_c: summary.arms.arm_c_cortex_md,
        },
        null,
        2,
      ),
    );
  } finally {
    if (!args.keepTemp) {
      for (const store of storesByCutoff.values()) {
        try {
          rmSync(store.tempDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`[run_eval] FATAL: ${err?.message || err}`);
    process.exit(1);
  });
}
