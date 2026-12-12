#!/usr/bin/env node

/**
 * Step 2 — Leak-Free Memory Benchmark Harness (Strict 2-Arm A/C + Optional Arm B Observation)
 *
 * Hardened Architecture:
 *   - Default `--dry-run` is 100% OFFLINE (zero outbound calls): local-hash-256 from-scratch
 *     rebuild from git commit <= as_of_ts, frozen historical aliases, Arm B disabled unless
 *     `--allow-ov-outbound` is explicitly passed, remote embed disabled unless `--allow-remote-embed`.
 *   - Per-task isolated SQLite copy during recall: zero exposure write-back to baseline store,
 *     guaranteeing 100% forward-vs-reverse task-order invariance.
 *   - Strict two-phase gate: Phase 1 runs 100% offline pre-flight across ALL tasks (1..N);
 *     Phase 2 (LLM outbound) is unreachable if ANY task (including #N) fails Phase 1.
 *   - Outbound guardrails: HTTPS-only + host allowlist + model allowlist + `redirect: "error"` +
 *     pre-request (input + max_output) cost/token reservation + unified global deadline +
 *     explicit `--allow-private-outbound`.
 *   - Physical output isolation:
 *       * `out/grader_pack/` (0755): ONLY `blind_bundle.json` + `rubric.md`
 *       * `out/private_audit/` (0700, files 0600): `blind_key.json`, `telemetry_meta.json`, results
 *   - Dynamic 2-arm (`X/Y`) and 3-arm (`X/Y/Z`) anonymization & unblinding support.
 */

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
const FROZEN_ALIASES_PATH = join(__dirname, "frozen_aliases.json");
const RUBRIC_PATH = join(__dirname, "rubric.md");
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
    allowOvOutbound: false,
    allowRemoteEmbed: false,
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
    else if (a === "--allow-ov-outbound") args.allowOvOutbound = true;
    else if (a === "--allow-remote-embed") args.allowRemoteEmbed = true;
    else if (a === "--skip-ov") args.allowOvOutbound = false;
    else if (a === "--task" && argv[i + 1]) {
      args.onlyTaskIds = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node run_eval.mjs [--dry-run | --live --allow-private-outbound] [--allow-ov-outbound] [--allow-remote-embed] [--tasks tasks.json] [--out dir] [--model id] [--task id1,id2] [--keep-temp]",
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

export function sha256Hex(str) {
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
    if (kw && lower.includes(String(kw).toLowerCase())) hits.push(kw);
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Outbound Safety Guardrails (HTTPS, Allowlist, Model, Cost Reservation, Deadline)
// ---------------------------------------------------------------------------

export function getModelPricing(model, guardrails = {}) {
  const map = guardrails.model_pricing_per_1m || {};
  if (model && map[model]) return map[model];
  return guardrails.default_model_pricing_per_1m || { input_usd: 0.15, output_usd: 0.6 };
}

export function assertOutboundAllowed({
  url,
  model = null,
  allowlist,
  modelAllowlist = null,
  allowPrivateOutbound = false,
  isPrivateContext = false,
  estimatedInputTokens = 0,
  maxOutputTokens = 0,
  budgetState = null,
  guardrails = {},
  allowInsecureLocalhostForTest = false,
}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`OUTBOUND_BLOCKED: invalid URL "${url}"`);
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalhostTest =
    allowInsecureLocalhostForTest && (host === "127.0.0.1" || host === "localhost") && parsed.protocol === "http:";

  if (guardrails.require_https !== false && parsed.protocol !== "https:" && !isLocalhostTest) {
    throw new Error(`OUTBOUND_BLOCKED: non-HTTPS protocol "${parsed.protocol}" rejected`);
  }

  const normalizedAllowlist = (allowlist || []).map((h) => String(h).toLowerCase());
  if (!normalizedAllowlist.includes(host) && !isLocalhostTest) {
    throw new Error(`OUTBOUND_BLOCKED: host "${host}" is not in allowlist [${normalizedAllowlist.join(", ")}]`);
  }

  const effectiveModelAllowlist = modelAllowlist || guardrails.llm_model_allowlist || null;
  if (model && Array.isArray(effectiveModelAllowlist) && effectiveModelAllowlist.length > 0) {
    if (!effectiveModelAllowlist.includes(model)) {
      throw new Error(`OUTBOUND_BLOCKED: model "${model}" is not in llm_model_allowlist [${effectiveModelAllowlist.join(", ")}]`);
    }
  }

  if (isPrivateContext && guardrails.require_explicit_private_outbound_flag !== false && !allowPrivateOutbound) {
    throw new Error(
      "OUTBOUND_BLOCKED: sending private memory context to external LLM requires explicit --allow-private-outbound authorization",
    );
  }

  if (budgetState) {
    const now = Date.now();
    const deadlineMs =
      budgetState.deadlineMs ??
      (guardrails.total_run_timeout_ms ? budgetState.runStartedAtMs + guardrails.total_run_timeout_ms : null);
    if (deadlineMs !== null && now >= deadlineMs) {
      throw new Error(`OUTBOUND_BLOCKED: global deadline (${guardrails.total_run_timeout_ms}ms) exceeded`);
    }

    const pricing = getModelPricing(model, guardrails);
    const reservedTokens = Math.max(0, estimatedInputTokens) + Math.max(0, maxOutputTokens);
    const reservedCostUsd =
      (Math.max(0, estimatedInputTokens) * pricing.input_usd + Math.max(0, maxOutputTokens) * pricing.output_usd) / 1e6;

    if (
      guardrails.max_total_tokens_budget &&
      budgetState.totalTokens + reservedTokens > guardrails.max_total_tokens_budget
    ) {
      throw new Error(
        `OUTBOUND_BLOCKED: projected tokens (${budgetState.totalTokens} + ${reservedTokens}) exceeds max_total_tokens_budget (${guardrails.max_total_tokens_budget})`,
      );
    }
    if (
      guardrails.max_total_cost_usd &&
      budgetState.totalCostUsd + reservedCostUsd > guardrails.max_total_cost_usd
    ) {
      throw new Error(
        `OUTBOUND_BLOCKED: projected cost ($${(budgetState.totalCostUsd + reservedCostUsd).toFixed(6)}) exceeds max_total_cost_usd ($${guardrails.max_total_cost_usd})`,
      );
    }
  }
}

export function assertRemoteEmbedAllowed({ embedMode, allowRemoteEmbed = false }) {
  if (embedMode !== "local" && !allowRemoteEmbed) {
    throw new Error(
      `OUTBOUND_BLOCKED: remote embed_mode="${embedMode}" requires explicit --allow-remote-embed authorization`,
    );
  }
}

export function assertOvOutboundAllowed({ allowOvOutbound = false }) {
  if (!allowOvOutbound) {
    throw new Error("OUTBOUND_BLOCKED: OpenViking remote recall requires explicit --allow-ov-outbound authorization");
  }
}

// ---------------------------------------------------------------------------
// Final-Injected-Text Anchor Support Proxy (`full` / `partial` / `none`)
// ---------------------------------------------------------------------------

export function evaluateAnchorSupport(task, finalInjectedText) {
  if (!task.memory_needed) {
    return { applicable: false, overall: "n/a", anchors: [] };
  }
  const textLower = String(finalInjectedText || "").toLowerCase();
  const anchors = (task.rubric_anchors || []).map((anchor) => {
    const groups = Array.isArray(anchor.required_terms) ? anchor.required_terms : [];
    const matched = [];
    const missing = [];
    for (const g of groups) {
      const synonyms = Array.isArray(g) ? g : [g];
      const hit = synonyms.find((syn) => syn && textLower.includes(String(syn).toLowerCase()));
      if (hit) matched.push(hit);
      else missing.push(synonyms.join("|"));
    }
    let status = "none";
    if (groups.length > 0 && matched.length === groups.length) status = "full";
    else if (matched.length > 0) status = "partial";
    return { id: anchor.id, status, matched_terms: matched, missing_terms: missing };
  });

  let overall = "none";
  if (anchors.length > 0 && anchors.every((a) => a.status === "full")) overall = "full";
  else if (anchors.some((a) => a.status === "full" || a.status === "partial")) overall = "partial";

  return {
    applicable: true,
    proxy_notice: "Lexical support on final injected text is a retrieval proxy only; final quality requires Stage 1 blind grading.",
    overall,
    full_anchors: anchors.filter((a) => a.status === "full").length,
    partial_anchors: anchors.filter((a) => a.status === "partial").length,
    none_anchors: anchors.filter((a) => a.status === "none").length,
    total_anchors: anchors.length,
    anchors,
  };
}

// ---------------------------------------------------------------------------
// Arm C: From-Scratch Historical Store + Frozen Aliases + Per-Task Isolated Copy
// ---------------------------------------------------------------------------

export async function buildIsolatedCortexStore({
  repoDir = CORTEX_LIVE_HOME,
  asOfTs,
  globalForbiddenKeywords = [],
  embedMode = "local",
  allowRemoteEmbed = false,
  cortexBin = CORTEX_BIN,
  frozenAliasesPath = FROZEN_ALIASES_PATH,
}) {
  assertRemoteEmbedAllowed({ embedMode, allowRemoteEmbed });

  const asOfMs = parseIsoMs(asOfTs);
  if (asOfMs === null) throw new Error(`Invalid as_of_ts: ${asOfTs}`);

  const commitSha = execFileSync(
    "git",
    ["-C", repoDir, "rev-list", "-n", "1", `--before=${asOfTs}`, "HEAD"],
    { encoding: "utf-8" },
  ).trim();
  if (!commitSha) throw new Error(`No git commit found in ${repoDir} before ${asOfTs}`);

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

  const shortSha = commitSha.slice(0, 8);
  const tempDir = join(tmpdir(), `cortex-ab-fresh-${shortSha}-${process.pid}-${Date.now()}-${randomInt(1000, 9999)}`);
  mkdirSync(tempDir, { recursive: true });

  const archiveRes = spawnSync(
    "bash",
    ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "_", repoDir, commitSha, tempDir],
    { encoding: "utf-8" },
  );
  if (archiveRes.status !== 0) throw new Error(`git archive failed: ${archiveRes.stderr}`);

  // Wipe any archived .index dir so DB is 100% built from scratch
  rmSync(join(tempDir, ".index"), { recursive: true, force: true });

  // Aliases: use git-archived historical aliases.json ONLY (or static frozen_aliases.json fallback);
  // NEVER read mutable live ~/.cortex-md/aliases.json!
  const archivedAliasesPath = join(tempDir, "aliases.json");
  let aliasesSource = "git_archive_historical";
  if (!existsSync(archivedAliasesPath)) {
    if (existsSync(frozenAliasesPath)) {
      copyFileSync(frozenAliasesPath, archivedAliasesPath);
      aliasesSource = "static_frozen_aliases_json";
    } else {
      writeFileSync(archivedAliasesPath, JSON.stringify({ aliases: {} }, null, 2) + "\n", "utf-8");
      aliasesSource = "empty_default";
    }
  }
  const aliasesSha256 = sha256Hex(readFileSync(archivedAliasesPath, "utf-8"));

  // Frozen deterministic config.json
  const frozenConfig = {
    embed: { provider: embedMode },
    recall: { vector_timeout_ms: 900, max_tier: "l1" },
  };
  const frozenConfigStr = JSON.stringify(frozenConfig, null, 2) + "\n";
  writeFileSync(join(tempDir, "config.json"), frozenConfigStr, "utf-8");
  const frozenConfigSha256 = sha256Hex(frozenConfigStr);

  // 4-Class Anti-Leakage Audit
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

    if (createdMs === null && updatedMs === null) {
      missingTimestampFiles.push(rel);
      continue;
    }
    const maxDocMs = Math.max(createdMs ?? -Infinity, updatedMs ?? -Infinity);
    if (Number.isFinite(maxDocMs) && maxDocMs > asOfMs) {
      postRewriteFiles.push({ rel, createdAt, updatedAt });
      rmSync(filePath, { force: true });
      continue;
    }
    const lower = content.toLowerCase();
    for (const kw of globalForbiddenKeywords) {
      if (kw && lower.includes(kw.toLowerCase())) {
        corpusLureHits.push({ rel, keyword: kw });
      }
    }
  }

  const childEnv = {
    ...process.env,
    CORTEX_MD_HOME: tempDir,
    CORTEX_MD_EMBED_PROVIDER: embedMode,
    CORTEX_MD_VECTOR_TIMEOUT_MS: "900",
    ...(embedMode === "local" ? { OPENROUTER_API_KEY: "", CORTEX_MD_LLM_KEY: "" } : {}),
  };

  const syncT0 = performance.now();
  await execFileAsync(cortexBin, ["sync", "--dir", tempDir, "--embed", embedMode], {
    env: childEnv,
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const syncMs = Math.round((performance.now() - syncT0) * 100) / 100;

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
      reused_live_aliases: false,
      aliases_source: aliasesSource,
      aliases_sha256: aliasesSha256,
      per_task_isolated_db_copy: true,
      frozen_config: frozenConfig,
      frozen_config_sha256: frozenConfigSha256,
      post_cutoff_git_diff_non_index_count: postCutoffDiffEntries.length,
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
        class2_undated_doc_count: missingTimestampFiles.length,
        class3_corpus_future_lure_count: corpusLureHits.length,
        class4_future_vector_or_log_residue: futureVectorLeakDetected,
      },
    },
  };
}

/**
 * Creates a disposable per-task copy of `.index/context.sqlite` + symlinks to
 * read-only historical markdown directories so `cortex-md recall` NEVER mutates
 * the baseline store's `access_log` / ACT-R exposure state across tasks.
 */
function createPerTaskIsolatedDir(baseTempDir, taskId) {
  const safeId = String(taskId).replace(/[^a-z0-9_-]/gi, "_");
  const taskDir = join(tmpdir(), `cortex-ab-task-${safeId}-${process.pid}-${Date.now()}-${randomInt(1000, 9999)}`);
  mkdirSync(join(taskDir, ".index"), { recursive: true });
  copyFileSync(join(baseTempDir, ".index", "context.sqlite"), join(taskDir, ".index", "context.sqlite"));
  copyFileSync(join(baseTempDir, "config.json"), join(taskDir, "config.json"));
  copyFileSync(join(baseTempDir, "aliases.json"), join(taskDir, "aliases.json"));
  for (const sub of ["domains", "global"]) {
    const src = join(baseTempDir, sub);
    if (existsSync(src)) symlinkSync(src, join(taskDir, sub));
  }
  return taskDir;
}

export async function runArmCCortex({
  task,
  store,
  prodCfg,
  formatCortexContext,
  cortexBin = CORTEX_BIN,
  countTokensFn = countTokensTiktoken,
  allowRemoteEmbed = false,
}) {
  const embedMode = prodCfg.embed_mode || "local";
  assertRemoteEmbedAllowed({ embedMode, allowRemoteEmbed });

  const taskDir = createPerTaskIsolatedDir(store.tempDir, task.id);
  const args = [
    "recall",
    task.prompt.slice(0, 1000),
    "--dir",
    taskDir,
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
    embedMode,
    "--json",
  ];

  const t0 = performance.now();
  try {
    const { stdout } = await execFileAsync(cortexBin, args, {
      env: {
        ...store.childEnv,
        CORTEX_MD_HOME: taskDir,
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
      anchor_support: evaluateAnchorSupport(task, formatted),
      leak_hits: detectKeywordLeaks(formatted, task.forbidden_post_task_keywords || []),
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
  } finally {
    try {
      rmSync(taskDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Arm B: Production OpenViking Hook (Independent Non-Strict Observation)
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

async function createOpenVikingRunner({ allowOvOutbound = false }) {
  assertOvOutboundAllowed({ allowOvOutbound });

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

      const postCutoffDiagnostic = [];
      for (const item of rawAll) {
        const d = extractItemDateDiagnostic(item);
        if (d.ms !== null && d.ms > asOfMs) {
          postCutoffDiagnostic.push({ uri: item.uri, date: d.raw, source: d.source });
        }
      }

      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        ok: true,
        error: null,
        latency_ms: latencyMs,
        resolved_domain: peerId || "global",
        historical_verifiable: false,
        verifiability_reason: "live_managed_ov_lacks_snapshot_timetravel",
        raw_candidates: rawAll.length,
        hits: formatted ? picked.length : 0,
        injected_tokens: formatted ? countTokensFn(formatted) : 0,
        injected_chars: formatted ? formatted.length : 0,
        recalled_ids: picked.map((i) => i.uri),
        anchor_support: evaluateAnchorSupport(task, formatted),
        post_cutoff_diagnostic_count: postCutoffDiagnostic.length,
        post_cutoff_diagnostic: postCutoffDiagnostic,
        leak_hits: detectKeywordLeaks(formatted, task.forbidden_post_task_keywords || []),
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
// Live LLM execution (HTTPS + no-redirect + cost reservation + global deadline)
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
  countTokensFn = countTokensTiktoken,
  allowInsecureLocalhostForTest = false,
}) {
  const systemPrompt = [
    "You are answering a benchmark task in strict read-only isolated mode.",
    "Do NOT assume any external write actions. Be concise, accurate, and grounded.",
    injectedContext ? `\nInjected Memory Context:\n${injectedContext}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const maxOutputTokens = guardrails.max_output_tokens || 800;
  const estimatedInputTokens = countTokensFn(`${systemPrompt}\n${prompt}`);
  const endpoint = `${baseUrl.replace(/\/$/, "")}/chat/completions`;

  assertOutboundAllowed({
    url: endpoint,
    model,
    allowlist: guardrails.llm_domain_allowlist || ["openrouter.ai"],
    modelAllowlist: guardrails.llm_model_allowlist || null,
    allowPrivateOutbound,
    isPrivateContext: Boolean(injectedContext),
    estimatedInputTokens,
    maxOutputTokens,
    budgetState,
    guardrails,
    allowInsecureLocalhostForTest,
  });

  const perReqTimeoutMs = guardrails.per_request_timeout_ms || 30000;
  let effectiveTimeoutMs = perReqTimeoutMs;
  if (budgetState?.deadlineMs) {
    const remaining = budgetState.deadlineMs - Date.now();
    if (remaining <= 0) {
      throw new Error("OUTBOUND_BLOCKED: global deadline expired before request");
    }
    effectiveTimeoutMs = Math.min(perReqTimeoutMs, remaining);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

  const t0 = performance.now();
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: maxOutputTokens,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
      }),
    });
    const wallMs = Math.round((performance.now() - t0) * 100) / 100;
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`OUTBOUND_BLOCKED: HTTP redirect (${res.status}) rejected`);
    }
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
    const pricing = getModelPricing(model, guardrails);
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

// ---------------------------------------------------------------------------
// Dynamic 2-Arm (X/Y) & 3-Arm (X/Y/Z) Anonymization & Physical Output Isolation
// ---------------------------------------------------------------------------

const BLIND_LABELS = ["X", "Y", "Z"];

export function shuffleArmsForTask(armKeys) {
  if (!Array.isArray(armKeys) || armKeys.length < 2 || armKeys.length > 3) {
    throw new Error(`shuffleArmsForTask requires 2 or 3 arms, got ${armKeys?.length}`);
  }
  const arms = [...armKeys];
  for (let i = arms.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [arms[i], arms[j]] = [arms[j], arms[i]];
  }
  const mapping = {};
  for (let i = 0; i < arms.length; i++) {
    mapping[BLIND_LABELS[i]] = arms[i];
  }
  return mapping;
}

export function buildBlindBundle(entries, { generatedAt, pilotNotice, armLabels }) {
  const labels = armLabels || Object.keys(entries[0]?.candidates || { X: "", Y: "" });
  return {
    bundle_version: "2.2.0",
    generated_at: generatedAt,
    pilot_notice: pilotNotice,
    arm_count: labels.length,
    arm_labels: labels,
    blind_notice:
      "STRICTLY BLINDED: Contains ZERO arm identifiers, ZERO key mappings, ZERO context previews, and ZERO latency/token/cost telemetry.",
    tasks: entries.map((e) => {
      const cleanCandidates = {};
      for (const lbl of labels) cleanCandidates[lbl] = e.candidates[lbl];
      return {
        task_id: e.task_id,
        category: e.category,
        memory_needed: e.memory_needed,
        prompt: e.prompt,
        rubric_anchors: e.rubric_anchors,
        forbidden_future_facts: e.forbidden_future_facts,
        candidates: cleanCandidates,
      };
    }),
  };
}

export function writeSeparatedArtifacts({ outDir, mode, summary, blindBundle, blindKey, telemetryMeta, rubricPath = RUBRIC_PATH }) {
  const graderDir = join(outDir, "grader_pack");
  const privateDir = join(outDir, "private_audit");
  mkdirSync(graderDir, { recursive: true });
  mkdirSync(privateDir, { recursive: true });
  chmodSync(privateDir, 0o700);

  const summaryFile = join(privateDir, `${mode}-results.json`);
  writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  chmodSync(summaryFile, 0o600);

  let bundlePath = null;
  let bundleSha256 = null;
  let keyPath = null;
  let telemetryPath = null;

  if (blindBundle) {
    const bundleText = JSON.stringify(blindBundle, null, 2) + "\n";
    bundlePath = join(graderDir, "blind_bundle.json");
    writeFileSync(bundlePath, bundleText, "utf-8");
    bundleSha256 = sha256Hex(bundleText);
    if (existsSync(rubricPath)) {
      copyFileSync(rubricPath, join(graderDir, "rubric.md"));
    }

    keyPath = join(privateDir, "blind_key.json");
    writeFileSync(
      keyPath,
      JSON.stringify({ ...blindKey, blind_bundle_sha256: bundleSha256 }, null, 2) + "\n",
      { encoding: "utf-8", mode: 0o600 },
    );
    chmodSync(keyPath, 0o600);

    telemetryPath = join(privateDir, "telemetry_meta.json");
    writeFileSync(
      telemetryPath,
      JSON.stringify({ ...telemetryMeta, blind_bundle_sha256: bundleSha256 }, null, 2) + "\n",
      { encoding: "utf-8", mode: 0o600 },
    );
    chmodSync(telemetryPath, 0o600);
  }

  return { graderDir, privateDir, summaryFile, bundlePath, bundleSha256, keyPath, telemetryPath };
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
      injected_text_anchor_proxy_full: memNeeded.filter((a) => a.anchor_support?.overall === "full").length,
      injected_text_anchor_proxy_partial: memNeeded.filter((a) => a.anchor_support?.overall === "partial").length,
      injected_text_anchor_proxy_none: memNeeded.filter((a) => a.anchor_support?.overall === "none").length,
      proxy_note: "Lexical support on final injected text is a retrieval proxy only, not a replacement for blind grading.",
      injected_tokens_median: median(tokensMem),
      injected_tokens_avg: mean(tokensMem),
    },
    negative_controls_5: {
      count: noMem.length,
      non_empty_injection_count: noMem.filter((a) => a.hits > 0).length,
      non_empty_injection_rate: noMem.length
        ? Math.round((noMem.filter((a) => a.hits > 0).length / noMem.length) * 10000) / 10000
        : 0,
      note: "Non-empty injection rate only; actual distraction requires Stage 1 blind grading and does NOT block baseline.",
      injected_tokens_median: median(tokensNoMem),
      injected_tokens_avg: mean(tokensNoMem),
    },
    vector_degradation_count: all.filter((a) => a.vector_degraded === true).length,
    leak_violations: all.reduce((s, a) => s + (a.leak_hits?.length || 0), 0),
    ov_post_cutoff_diagnostic_total: all.reduce((s, a) => s + (a.post_cutoff_diagnostic_count || 0), 0),
  };
}

// ---------------------------------------------------------------------------
// Two-Phase Pipeline (Testable with dependency injection for offline mock tests)
// ---------------------------------------------------------------------------

export async function runBenchmarkPipeline({
  suite,
  tasks,
  mode = "dry-run",
  outDir,
  model = "deepseek/deepseek-v4-flash",
  allowPrivateOutbound = false,
  allowOvOutbound = false,
  allowRemoteEmbed = false,
  keepTemp = false,
  repoDir = CORTEX_LIVE_HOME,
  llmApiKey = "",
  llmBaseUrl = "https://openrouter.ai/api/v1",
  fetchImpl = fetch,
  allowInsecureLocalhostForTest = false,
  armCRunner = null,
  armBRunner = null,
  formatCortexContextFn = null,
  countTokensFn = countTokensTiktoken,
}) {
  const guardrails = suite.outbound_guardrails || {};
  const armCCfg = suite.production_recall_config.arm_c_cortex_md;
  const embedMode = armCCfg.embed_mode || "local";

  assertRemoteEmbedAllowed({ embedMode, allowRemoteEmbed });
  if (allowOvOutbound && !armBRunner) {
    assertOvOutboundAllowed({ allowOvOutbound });
  }
  if (mode === "live") {
    assertOutboundAllowed({
      url: `${llmBaseUrl.replace(/\/$/, "")}/chat/completions`,
      model,
      allowlist: guardrails.llm_domain_allowlist || ["openrouter.ai"],
      modelAllowlist: guardrails.llm_model_allowlist || null,
      allowPrivateOutbound,
      isPrivateContext: true,
      guardrails,
      allowInsecureLocalhostForTest,
    });
  }

  const formatCortexContext =
    formatCortexContextFn ||
    (await import(pathToFileURL(join(CORTEX_PLUGIN_SCRIPTS, "ab-recall.mjs")).href)).formatCortexContext;
  const runArmB = allowOvOutbound ? armBRunner || (await createOpenVikingRunner({ allowOvOutbound })) : null;
  const runArmC = armCRunner || runArmCCortex;

  const storesByCutoff = new Map();
  try {
    // =========================================================================
    // PHASE 1: 100% Pre-Flight across ALL tasks (1..N) BEFORE ANY LLM OUTBOUND
    // =========================================================================
    for (const task of tasks) {
      if (!storesByCutoff.has(task.as_of_ts)) {
        const store = await buildIsolatedCortexStore({
          repoDir,
          asOfTs: task.as_of_ts,
          globalForbiddenKeywords: suite.global_forbidden_future_facts || [],
          embedMode,
          allowRemoteEmbed,
        });
        if (!store.passedStrictIsolation) {
          throw new Error(
            `PHASE1_PREFLIGHT_FAILED: strict isolation failed for as_of_ts=${task.as_of_ts}; aborting with 0 LLM outbound calls`,
          );
        }
        storesByCutoff.set(task.as_of_ts, store);
      }
    }

    const preflightEntries = [];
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

      const armC = await runArmC({
        task,
        store,
        prodCfg: armCCfg,
        formatCortexContext,
        countTokensFn,
        allowRemoteEmbed,
      });

      if (!armC.ok || armC.leak_hits.length > 0) {
        throw new Error(
          `PHASE1_PREFLIGHT_FAILED: Arm C failed on task=${task.id} (ok=${armC.ok}, leaks=${armC.leak_hits.length}); aborting with 0 LLM outbound calls`,
        );
      }

      let armB = null;
      if (runArmB) {
        armB = await runArmB({
          task,
          prodCfg: suite.production_recall_config.arm_b_openviking,
          countTokensFn,
        });
        // Fail-closed for Arm B observation: NEVER silently substitute empty context on failure
        if (!armB.ok) {
          throw new Error(
            `PHASE1_PREFLIGHT_FAILED: Arm B observation retrieval failed on task=${task.id} (${armB.error}); refusing to run with empty context`,
          );
        }
      }

      preflightEntries.push({ task, armA, armB, armC });
    }

    // =========================================================================
    // PHASE 2: LLM Execution (ONLY reached after 100% of Phase 1 passed)
    // =========================================================================
    const runStartedAtMs = Date.now();
    const budgetState = {
      runStartedAtMs,
      deadlineMs: guardrails.total_run_timeout_ms ? runStartedAtMs + guardrails.total_run_timeout_ms : null,
      totalTokens: 0,
      totalCostUsd: 0,
    };

    const activeArmKeys = runArmB
      ? ["arm_a_no_memory", "arm_b_openviking", "arm_c_cortex_md"]
      : ["arm_a_no_memory", "arm_c_cortex_md"];
    const armLabels = BLIND_LABELS.slice(0, activeArmKeys.length);

    const records = [];
    const blindEntries = [];
    const blindKeyEntries = [];
    const telemetryEntries = [];

    for (const { task, armA, armB, armC } of preflightEntries) {
      const armsMap = {
        arm_a_no_memory: armA,
        ...(armB ? { arm_b_openviking: armB } : {}),
        arm_c_cortex_md: armC,
      };

      if (mode === "live") {
        const llmResults = {};
        for (const armName of activeArmKeys) {
          llmResults[armName] = await runLiveLlmCall({
            model,
            prompt: task.prompt,
            injectedContext: armsMap[armName].formatted_context,
            apiKey: llmApiKey,
            baseUrl: llmBaseUrl,
            allowPrivateOutbound,
            guardrails,
            budgetState,
            fetchImpl,
            countTokensFn,
            allowInsecureLocalhostForTest,
          });
        }
        const perm = shuffleArmsForTask(activeArmKeys);
        const candidates = {};
        for (const lbl of armLabels) {
          candidates[lbl] = llmResults[perm[lbl]].answer;
        }
        blindEntries.push({
          task_id: task.id,
          category: task.category,
          memory_needed: task.memory_needed,
          prompt: task.prompt,
          rubric_anchors: task.rubric_anchors,
          forbidden_future_facts: task.forbidden_future_facts,
          candidates,
        });
        blindKeyEntries.push({ task_id: task.id, mapping: perm });
        telemetryEntries.push({
          task_id: task.id,
          category: task.category,
          memory_needed: task.memory_needed,
          strict_paired_ac: true,
          ov_comparison_group: runArmB ? "non_strict_ov_observation" : "disabled_offline",
          model,
          arms: Object.fromEntries(
            activeArmKeys.map((k) => [
              k,
              {
                recall_latency_ms: armsMap[k].latency_ms,
                llm_wall_ms: llmResults[k].wall_ms,
                end_to_end_ms: Math.round((armsMap[k].latency_ms + llmResults[k].wall_ms) * 100) / 100,
                injected_tokens_o200k_proxy: armsMap[k].injected_tokens,
                hits: armsMap[k].hits,
                vector_degraded: Boolean(armsMap[k].vector_degraded),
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

      const compactArms = {};
      for (const [k, v] of Object.entries(armsMap)) {
        const copy = { ...v, context_preview: (v.formatted_context || "").slice(0, 220) };
        delete copy.formatted_context;
        compactArms[k] = copy;
      }

      records.push({
        id: task.id,
        category: task.category,
        memory_needed: task.memory_needed,
        as_of_ts: task.as_of_ts,
        fixed_domain: task.fixed_domain,
        ov_peer_id: task.ov_peer_id,
        strict_paired_ac: true,
        ov_comparison_group: runArmB ? "non_strict_ov_observation" : "disabled_offline",
        arms: compactArms,
      });
    }

    const generatedAt = new Date().toISOString();
    const summary = {
      generated_at: generatedAt,
      mode,
      offline_only: mode === "dry-run" && !allowOvOutbound && embedMode === "local",
      active_arms: activeArmKeys,
      arm_labels: armLabels,
      tokenizer: suite.tokenizer,
      tokenizer_note: suite.tokenizer_note,
      pilot_notice: suite.pilot_notice,
      task_count: records.length,
      comparison_stratification: {
        strict_paired_ac_count: records.length,
        strict_paired_ov_count: 0,
        non_strict_ov_observation_count: runArmB ? records.length : 0,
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

    const blindBundle =
      mode === "live"
        ? buildBlindBundle(blindEntries, { generatedAt, pilotNotice: suite.pilot_notice, armLabels })
        : null;
    const blindKey = mode === "live" ? { generated_at: generatedAt, arm_labels: armLabels, keys: blindKeyEntries } : null;
    const telemetryMeta = mode === "live" ? { generated_at: generatedAt, model, tasks: telemetryEntries } : null;

    const files = writeSeparatedArtifacts({
      outDir,
      mode,
      summary,
      blindBundle,
      blindKey,
      telemetryMeta,
    });

    return { summary, files, budgetState };
  } finally {
    if (!keepTemp) {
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

async function main() {
  const args = parseArgs(process.argv);
  const suite = JSON.parse(readFileSync(args.tasksPath, "utf-8"));
  const tasks = args.onlyTaskIds ? suite.tasks.filter((t) => args.onlyTaskIds.has(t.id)) : suite.tasks;
  if (tasks.length === 0) throw new Error("No tasks selected.");

  const envSecrets = loadEnvFileQuiet(CORTEX_ENV_FILE);
  const llmApiKey =
    process.env.CORTEX_MD_LLM_KEY || process.env.OPENROUTER_API_KEY || envSecrets.OPENROUTER_API_KEY || "";
  const llmBaseUrl = process.env.CORTEX_MD_LLM_URL || "https://openrouter.ai/api/v1";
  if (args.mode === "live" && !llmApiKey) {
    throw new Error("--live requires OPENROUTER_API_KEY or CORTEX_MD_LLM_KEY");
  }

  const { summary, files } = await runBenchmarkPipeline({
    suite,
    tasks,
    mode: args.mode,
    outDir: args.outDir,
    model: args.model,
    allowPrivateOutbound: args.allowPrivateOutbound,
    allowOvOutbound: args.allowOvOutbound,
    allowRemoteEmbed: args.allowRemoteEmbed,
    keepTemp: args.keepTemp,
    llmApiKey,
    llmBaseUrl,
  });

  console.log(
    JSON.stringify(
      {
        mode: summary.mode,
        offline_only: summary.offline_only,
        active_arms: summary.active_arms,
        tokenizer: summary.tokenizer,
        private_summary_file: files.summaryFile,
        comparison_stratification: summary.comparison_stratification,
        arm_c: summary.arms.arm_c_cortex_md,
        arm_b: summary.arms.arm_b_openviking || null,
      },
      null,
      2,
    ),
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`[run_eval] FATAL: ${err?.message || err}`);
    process.exit(1);
  });
}
