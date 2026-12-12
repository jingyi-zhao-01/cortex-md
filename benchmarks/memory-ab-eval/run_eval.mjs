#!/usr/bin/env node

/**
 * Step 2 — Leak-Free Memory Benchmark Harness (Strict 2-Arm A/C + Isolated Arm B Observation)
 *
 * Rev.4 Hardening:
 *   1. Offline `tiktoken` vocab pre-check: locates `o200k_base` cache file and verifies exact
 *      SHA-256 (`446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d`) BEFORE
 *      spawning Python / loading `tiktoken` — never triggers automatic network downloads.
 *   2. Unified global deadline enforced from process start (Phase 1 store build -> every
 *      recall -> Phase 2 LLM calls & socket timeout).
 *   3. Conservative input token upper bound + `max_output_tokens` in integer micro-USD (ceil)
 *      so real API cost never exceeds budget cap.
 *   4. Physical `--grader-dir` / `--private-dir` separation + full-pack `pack_manifest.json`
 *      SHA-256 binding (`blind_bundle.json` + `rubric.md`).
 *   5. Complete Arm B isolation: strict A/C `grader_pack/` ALWAYS contains ONLY Arm A & Arm C
 *      (`X/Y`); optional Arm B writes strictly to its own `arm_b_observation/` directory tree.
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

export const O200K_CACHE_KEY = "fb374d419588a4632f3f557e76b4b70aebbca790";
export const O200K_EXPECTED_SHA256 = "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d";

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const args = {
    mode: "dry-run",
    tasksPath: join(__dirname, "tasks.json"),
    outDir: join(__dirname, "out"),
    graderDir: null,
    privateDir: null,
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
    else if (a === "--grader-dir" && argv[i + 1]) args.graderDir = resolve(argv[++i]);
    else if (a === "--private-dir" && argv[i + 1]) args.privateDir = resolve(argv[++i]);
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
        "Usage: node run_eval.mjs [--dry-run | --live --allow-private-outbound] [--grader-dir dir] [--private-dir dir] [--allow-ov-outbound] [--allow-remote-embed] [--tasks tasks.json] [--out dir] [--model id] [--task id1,id2] [--keep-temp]",
      );
      process.exit(0);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Offline Tiktoken Vocab Pre-Check (NEVER triggers automatic network download)
// ---------------------------------------------------------------------------

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function verifyOfflineTiktokenVocab({ encoding = "o200k_base", cacheDir = null } = {}) {
  if (encoding !== "o200k_base") {
    throw new Error(`OFFLINE_TIKTOKEN_VOCAB_INVALID: unsupported encoding "${encoding}" (expected o200k_base)`);
  }

  const explicitDir = cacheDir || process.env.TIKTOKEN_CACHE_DIR || null;
  const candidateDirs = explicitDir
    ? [explicitDir]
    : [
        process.env.DATA_GYM_CACHE_DIR,
        join(__dirname, ".tiktoken-cache"),
        join(HOME, ".cache", "tiktoken"),
        join(tmpdir(), "data-gym-cache"),
      ].filter(Boolean);

  let foundPath = null;
  let actualSha = null;
  for (const dir of candidateDirs) {
    const p = join(dir, O200K_CACHE_KEY);
    if (existsSync(p)) {
      foundPath = p;
      actualSha = sha256Hex(readFileSync(p));
      if (actualSha === O200K_EXPECTED_SHA256) {
        return { ok: true, cacheDir: dir, filePath: p, sha256: actualSha };
      }
      throw new Error(
        `OFFLINE_TIKTOKEN_VOCAB_INVALID: corrupted o200k_base vocab at "${p}" (sha256=${actualSha} != expected=${O200K_EXPECTED_SHA256}); refusing to load tiktoken`,
      );
    }
  }

  throw new Error(
    `OFFLINE_TIKTOKEN_VOCAB_INVALID: o200k_base vocab (${O200K_CACHE_KEY}) missing in [${candidateDirs.join(", ")}]; pre-seed offline cache and set TIKTOKEN_CACHE_DIR — refusing to trigger tiktoken network download`,
  );
}

export function countTokensBatchTiktoken(texts, encoding = "o200k_base", { cacheDir = null } = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const verified = verifyOfflineTiktokenVocab({ encoding, cacheDir });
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
    env: {
      ...process.env,
      TIKTOKEN_CACHE_DIR: verified.cacheDir,
      DATA_GYM_CACHE_DIR: verified.cacheDir,
    },
  });
  if (res.status !== 0) {
    throw new Error(`tiktoken (${encoding}) failed: ${res.stderr || res.error?.message}`);
  }
  return JSON.parse(res.stdout);
}

export function countTokensTiktoken(text, encoding = "o200k_base", opts = {}) {
  return countTokensBatchTiktoken([text || ""], encoding, opts)[0];
}

// ---------------------------------------------------------------------------
// Conservative Input Token Upper Bound & Integer Micro-USD Cost Reservation
// ---------------------------------------------------------------------------

export function computeConservativeInputTokenUpperBound(text, o200kCount) {
  const s = String(text || "");
  const utf8Bytes = Buffer.byteLength(s, "utf8");
  const cjkChars = (s.match(/[\u3000-\u9fff\uf900-\ufaff]/g) || []).length;
  const asciiChars = Math.max(0, s.length - cjkChars);
  const framingOverhead = 64;
  return Math.ceil(Math.max(o200kCount * 1.25, utf8Bytes / 2, cjkChars * 2 + asciiChars / 3)) + framingOverhead;
}

export function computeConservativeReservedMicroUsd({ conservativeInputTokens, maxOutputTokens, pricing }) {
  // pricing is USD per 1,000,000 tokens -> exact micro-USD per token!
  const rawMicroUsd =
    Math.max(0, conservativeInputTokens) * pricing.input_usd + Math.max(0, maxOutputTokens) * pricing.output_usd;
  return Math.ceil(rawMicroUsd);
}

// ---------------------------------------------------------------------------
// Helpers: env, stats, frontmatter, leak scan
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
// Unified Global Deadline & Outbound Safety Guardrails
// ---------------------------------------------------------------------------

export function assertWithinDeadline(budgetState, stage = "pipeline") {
  if (budgetState?.deadlineMs && Date.now() >= budgetState.deadlineMs) {
    throw new Error(`GLOBAL_DEADLINE_EXCEEDED: unified deadline expired at stage="${stage}"`);
  }
}

export function getModelPricing(model, guardrails = {}) {
  const builtinRef = {
    "deepseek/deepseek-v4-flash": { input_usd: 0.07, output_usd: 0.14 },
    "deepseek/deepseek-v4.1-flash": { input_usd: 0.05, output_usd: 0.48 },
  };
  const map = guardrails.model_pricing_per_1m || {};
  if (model && map[model]) return map[model];
  if (model && builtinRef[model]) return builtinRef[model];
  return guardrails.default_model_pricing_per_1m || { input_usd: 0.15, output_usd: 0.6 };
}

export function assertOutboundAllowed({
  url,
  model = null,
  allowlist,
  modelAllowlist = null,
  allowPrivateOutbound = false,
  isPrivateContext = false,
  conservativeInputTokens = 0,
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
      throw new Error(
        `OUTBOUND_BLOCKED: model "${model}" is not in llm_model_allowlist [${effectiveModelAllowlist.join(", ")}]`,
      );
    }
  }

  if (isPrivateContext && guardrails.require_explicit_private_outbound_flag !== false && !allowPrivateOutbound) {
    throw new Error(
      "OUTBOUND_BLOCKED: sending private memory context to external LLM requires explicit --allow-private-outbound authorization",
    );
  }

  if (budgetState) {
    assertWithinDeadline(budgetState, "outbound_check");

    const pricing = getModelPricing(model, guardrails);
    const reservedTokens = Math.max(0, conservativeInputTokens) + Math.max(0, maxOutputTokens);
    const reservedMicroUsd = computeConservativeReservedMicroUsd({
      conservativeInputTokens,
      maxOutputTokens,
      pricing,
    });
    const spentMicroUsd = budgetState.totalCostMicroUsd ?? Math.ceil((budgetState.totalCostUsd || 0) * 1e6);

    if (
      guardrails.max_total_tokens_budget &&
      budgetState.totalTokens + reservedTokens > guardrails.max_total_tokens_budget
    ) {
      throw new Error(
        `OUTBOUND_BLOCKED: conservative projected tokens (${budgetState.totalTokens} + ${reservedTokens}) exceeds max_total_tokens_budget (${guardrails.max_total_tokens_budget})`,
      );
    }
    if (guardrails.max_total_cost_usd) {
      const maxMicroUsd = Math.floor(guardrails.max_total_cost_usd * 1e6);
      if (spentMicroUsd + reservedMicroUsd > maxMicroUsd) {
        throw new Error(
          `OUTBOUND_BLOCKED: conservative projected cost ($${((spentMicroUsd + reservedMicroUsd) / 1e6).toFixed(6)}) exceeds max_total_cost_usd ($${guardrails.max_total_cost_usd})`,
        );
      }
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
  if (!task.memory_needed) return { applicable: false, overall: "n/a", anchors: [] };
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
  budgetState = null,
}) {
  assertWithinDeadline(budgetState, "build_isolated_store");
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
  const headSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();

  const diffRaw = execFileSync(
    "git",
    ["-C", repoDir, "diff", "--name-status", `${commitSha}..${headSha}`],
    { encoding: "utf-8" },
  ).trim();
  const postCutoffDiffEntries = diffRaw ? diffRaw.split(/\r?\n/).filter((l) => !l.endsWith("INDEX.md")) : [];

  const shortSha = commitSha.slice(0, 8);
  const tempDir = join(tmpdir(), `cortex-ab-fresh-${shortSha}-${process.pid}-${Date.now()}-${randomInt(1000, 9999)}`);
  mkdirSync(tempDir, { recursive: true });

  const archiveRes = spawnSync(
    "bash",
    ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "_", repoDir, commitSha, tempDir],
    { encoding: "utf-8" },
  );
  if (archiveRes.status !== 0) throw new Error(`git archive failed: ${archiveRes.stderr}`);

  rmSync(join(tempDir, ".index"), { recursive: true, force: true });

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

  const frozenConfig = {
    embed: { provider: embedMode },
    recall: { vector_timeout_ms: 900, max_tier: "l1" },
  };
  const frozenConfigStr = JSON.stringify(frozenConfig, null, 2) + "\n";
  writeFileSync(join(tempDir, "config.json"), frozenConfigStr, "utf-8");
  const frozenConfigSha256 = sha256Hex(frozenConfigStr);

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
      if (kw && lower.includes(kw.toLowerCase())) corpusLureHits.push({ rel, keyword: kw });
    }
  }

  const childEnv = {
    ...process.env,
    CORTEX_MD_HOME: tempDir,
    CORTEX_MD_EMBED_PROVIDER: embedMode,
    CORTEX_MD_VECTOR_TIMEOUT_MS: "900",
    ...(embedMode === "local" ? { OPENROUTER_API_KEY: "", CORTEX_MD_LLM_KEY: "" } : {}),
  };

  assertWithinDeadline(budgetState, "sync_isolated_store");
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
  budgetState = null,
}) {
  assertWithinDeadline(budgetState, `arm_c_recall:${task.id}`);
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
      error: "recall_failed",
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
// Arm B: Production OpenViking Hook (Strictly Isolated Observation Path)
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

  return async function runArmBOpenViking({ task, prodCfg, countTokensFn = countTokensTiktoken, budgetState = null }) {
    assertWithinDeadline(budgetState, `arm_b_recall:${task.id}`);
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
        if (d.ms !== null && d.ms > asOfMs) postCutoffDiagnostic.push({ uri: item.uri, date: d.raw, source: d.source });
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
        error: "recall_failed",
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
// Live LLM Execution (Conservative Cost Bound + Unified Deadline + No Redirect)
// ---------------------------------------------------------------------------

const PROBE_PROMPT = "Reply with the single word OK.";
function buildSystemPrompt(injectedContext) {
  return [
    "You are answering a benchmark task in strict read-only isolated mode.",
    "Do NOT assume any external write actions. Be concise, accurate, and grounded.",
    injectedContext ? `\nInjected Memory Context:\n${injectedContext}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function planAC(entries, model, guardrails, countTokensFn) {
  const prompts = [buildSystemPrompt("") + "\n" + PROBE_PROMPT];
  for (const { task, armA, armC } of entries) {
    for (const arm of [armA, armC]) prompts.push(buildSystemPrompt(arm.formatted_context) + "\n" + task.prompt);
  }
  const counts = countTokensFn === countTokensTiktoken
    ? countTokensBatchTiktoken(prompts) : prompts.map(text => countTokensFn(text));
  const inputs = prompts.map((text, i) => computeConservativeInputTokenUpperBound(text, counts[i]));
  const maxOutputTokens = guardrails.max_output_tokens ?? 1600;
  const pricing = getModelPricing(model, guardrails);
  return {
    calls: prompts.length,
    proxy_input: counts.reduce((a, b) => a + b, 0),
    conservative_input: inputs.reduce((a, b) => a + b, 0),
    reserved_output: prompts.length * maxOutputTokens,
    reserved_micro_usd: inputs.reduce((sum, conservativeInputTokens) => sum +
      computeConservativeReservedMicroUsd({ conservativeInputTokens, maxOutputTokens, pricing }), 0),
  };
}

const PINNED_MODEL = "deepseek/deepseek-v4-flash";
const PINNED_ENDPOINT = "cohere/zdr/fp8";
const FINISH_REASONS = new Set(["stop", "length", "tool_calls", "content_filter", "error", "COMPLETE", "MAX_TOKENS"]);
const HTTP_ERRORS = {
  400: "bad_request", 401: "unauthorized", 402: "payment_required", 403: "forbidden",
  404: "not_found", 408: "request_timeout", 429: "rate_limited", 500: "server_error",
  502: "bad_gateway", 503: "unavailable", 504: "gateway_timeout",
};

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function inspectCompletion(httpStatus, data) {
  if (!Number.isInteger(httpStatus)) httpStatus = null;
  const httpOk = httpStatus >= 200 && httpStatus < 300;
  const modelMatches = data?.model === PINNED_MODEL;
  const providerMatches = typeof data?.provider === "string" && /^cohere$/i.test(data.provider);
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const content = message?.content;
  const reasoningTokens = data?.usage?.completion_tokens_details?.reasoning_tokens ?? null;
  const reasoningPresent = Boolean(message?.reasoning || message?.reasoning_content || message?.reasoning_details?.length);
  const invalidReason = httpStatus === null ? "request_failed"
    : !httpOk ? "http_error"
    : data?.error != null || choice?.error != null ? "api_error"
    : choice?.finish_reason !== "stop" ? "finish_reason"
    : typeof content !== "string" || !content.trim() ? "empty_content"
    : message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length) ? "tool_calls"
    : message.refusal != null && message.refusal !== "" ? "refusal"
    : !modelMatches ? "model_mismatch"
    : !providerMatches ? "provider_mismatch"
    : typeof reasoningTokens !== "number" || !Number.isFinite(reasoningTokens) || reasoningTokens !== 0 ? "invalid_reasoning_tokens"
    : reasoningPresent ? "reasoning_output"
    : null;
  return {
    http_ok: httpOk,
    http_status: httpStatus,
    ...(invalidReason && { error_message: invalidReason === "http_error"
      ? HTTP_ERRORS[httpStatus] ?? "unknown_error" : invalidReason }),
    finish_reason: FINISH_REASONS.has(choice?.finish_reason) ? choice.finish_reason : null,
    native_finish_reason: FINISH_REASONS.has(choice?.native_finish_reason) ? choice.native_finish_reason : null,
    completion_tokens: tokenCount(data?.usage?.completion_tokens),
    reasoning_tokens: tokenCount(reasoningTokens),
    reasoning_present: reasoningPresent,
    visible_content_chars: typeof content === "string" ? content.length : 0,
    response_model: modelMatches ? PINNED_MODEL : null,
    response_provider: providerMatches ? data.provider : null,
    valid_answer: invalidReason === null,
    invalid_reason: invalidReason,
  };
}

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
  const endpointTag = guardrails.provider_only ?? PINNED_ENDPOINT;
  const systemPrompt = buildSystemPrompt(injectedContext);
  const fullPromptText = `${systemPrompt}\n${prompt}`;
  const maxOutputTokens = guardrails.max_output_tokens ?? 1600;
  const o200kProxyTokens = countTokensFn(fullPromptText);
  const conservativeInputTokens = computeConservativeInputTokenUpperBound(fullPromptText, o200kProxyTokens);
  const endpoint = `${baseUrl.replace(/\/$/, "")}/chat/completions`;

  assertOutboundAllowed({
    url: endpoint,
    model,
    allowlist: guardrails.llm_domain_allowlist || ["openrouter.ai"],
    modelAllowlist: guardrails.llm_model_allowlist || null,
    allowPrivateOutbound,
    isPrivateContext: Boolean(injectedContext),
    conservativeInputTokens,
    maxOutputTokens,
    budgetState,
    guardrails,
    allowInsecureLocalhostForTest,
  });

  if (model !== PINNED_MODEL || endpointTag !== PINNED_ENDPOINT || maxOutputTokens !== 1600)
    throw new Error("OUTBOUND_BLOCKED: unexpected route or output budget");

  const perReqTimeoutMs = guardrails.per_request_timeout_ms || 30000;
  let effectiveTimeoutMs = perReqTimeoutMs;
  if (budgetState?.deadlineMs) {
    const remaining = budgetState.deadlineMs - Date.now();
    if (remaining <= 0) throw new Error("GLOBAL_DEADLINE_EXCEEDED: expired before LLM request");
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
        reasoning: { enabled: false },
        provider: { only: [endpointTag], allow_fallbacks: false, zdr: true, require_parameters: true },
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
    const data = await res.json().catch(() => null);
    const telemetry = inspectCompletion(res.status, data);
    const usage = data?.usage;
    const inputTokens = tokenCount(usage?.prompt_tokens);
    const outputTokens = telemetry.completion_tokens;
    const metered = inputTokens !== null && outputTokens !== null;
    const totalTokens = metered ? inputTokens + outputTokens : null;
    const pricing = getModelPricing(model, guardrails);
    const actualMicroUsd = metered ? Math.ceil(inputTokens * pricing.input_usd + outputTokens * pricing.output_usd) : null;
    const costUsd = metered ? actualMicroUsd / 1e6 : null;

    // Missing usage never releases the reservation or fabricates billed counts.
    if (budgetState) {
      budgetState.totalTokens += totalTokens ?? (conservativeInputTokens + maxOutputTokens);
      budgetState.totalCostMicroUsd = (budgetState.totalCostMicroUsd || 0) + (actualMicroUsd ??
        computeConservativeReservedMicroUsd({ conservativeInputTokens, maxOutputTokens, pricing }));
      budgetState.totalCostUsd = budgetState.totalCostMicroUsd / 1e6;
    }

    return {
      telemetry,
      answer: telemetry.valid_answer ? data.choices[0].message.content : "",
      wall_ms: wallMs,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      cost_micro_usd: actualMicroUsd,
      cost_usd: costUsd,
      tool_calls: Array.isArray(data?.choices?.[0]?.message?.tool_calls) ? data.choices[0].message.tool_calls.length : 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Strict 2-Arm A/C Pack + Independent Arm B Observation Pack + Full-Pack Manifest
// ---------------------------------------------------------------------------

const BLIND_LABELS = ["X", "Y", "Z"];

export function shuffleArmsForTask(armKeys) {
  if (!Array.isArray(armKeys) || armKeys.length < 1 || armKeys.length > 3) {
    throw new Error(`shuffleArmsForTask requires 1..3 arms, got ${armKeys?.length}`);
  }
  const arms = [...armKeys];
  for (let i = arms.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [arms[i], arms[j]] = [arms[j], arms[i]];
  }
  const mapping = {};
  for (let i = 0; i < arms.length; i++) mapping[BLIND_LABELS[i]] = arms[i];
  return mapping;
}

export function buildBlindBundle(entries, { runId, generatedAt, pilotNotice, armLabels, packType = "strict_paired_ac" }) {
  const labels = armLabels || Object.keys(entries[0]?.candidates || { X: "", Y: "" });
  return {
    bundle_version: "2.4.0",
    run_id: runId || null,
    pack_type: packType,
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

export function writeSeparatedArtifacts({
  graderDir,
  privateDir,
  mode,
  summary,
  blindBundle,
  blindKey,
  telemetryMeta,
  rubricPath = RUBRIC_PATH,
}) {
  if (blindBundle) mkdirSync(graderDir, { recursive: true });
  mkdirSync(privateDir, { recursive: true });
  chmodSync(privateDir, 0o700);

  const summaryFile = join(privateDir, `${mode}-results.json`);
  writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  chmodSync(summaryFile, 0o600);

  let bundlePath = null;
  let bundleSha256 = null;
  let manifestPath = null;
  let packManifestSha256 = null;
  let keyPath = null;
  let telemetryPath = null;

  if (blindBundle) {
    const bundleText = JSON.stringify(blindBundle, null, 2) + "\n";
    bundlePath = join(graderDir, "blind_bundle.json");
    writeFileSync(bundlePath, bundleText, "utf-8");
    bundleSha256 = sha256Hex(bundleText);

    const manifestFiles = { "blind_bundle.json": bundleSha256 };
    if (existsSync(rubricPath)) {
      const dstRubric = join(graderDir, "rubric.md");
      copyFileSync(rubricPath, dstRubric);
      manifestFiles["rubric.md"] = sha256Hex(readFileSync(dstRubric));
    }

    const manifestObj = {
      manifest_version: "1.1.0",
      run_id: blindBundle.run_id || null,
      generated_at: blindBundle.generated_at,
      pack_type: blindBundle.pack_type,
      files: manifestFiles,
    };
    const manifestText = JSON.stringify(manifestObj, null, 2) + "\n";
    manifestPath = join(graderDir, "pack_manifest.json");
    writeFileSync(manifestPath, manifestText, "utf-8");
    packManifestSha256 = sha256Hex(manifestText);

    keyPath = join(privateDir, "blind_key.json");
    writeFileSync(
      keyPath,
      JSON.stringify({ ...blindKey, blind_bundle_sha256: bundleSha256, pack_manifest_sha256: packManifestSha256 }, null, 2) +
        "\n",
      { encoding: "utf-8", mode: 0o600 },
    );
    chmodSync(keyPath, 0o600);

    telemetryPath = join(privateDir, "telemetry_meta.json");
    writeFileSync(
      telemetryPath,
      JSON.stringify(
        { ...telemetryMeta, blind_bundle_sha256: bundleSha256, pack_manifest_sha256: packManifestSha256 },
        null,
        2,
      ) + "\n",
      { encoding: "utf-8", mode: 0o600 },
    );
    chmodSync(telemetryPath, 0o600);
  }

  return {
    graderDir,
    privateDir,
    summaryFile,
    bundlePath,
    bundleSha256,
    manifestPath,
    packManifestSha256,
    keyPath,
    telemetryPath,
  };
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
// Two-Phase Pipeline (Unified Deadline From Start + Completely Isolated Arm B)
// ---------------------------------------------------------------------------

export async function runBenchmarkPipeline({
  suite,
  tasks,
  mode = "dry-run",
  outDir,
  graderDir = null,
  privateDir = null,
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
  deadlineMsOverride = null,
}) {
  const guardrails = suite.outbound_guardrails || {};
  const runStartedAtMs = Date.now();
  const budgetState = {
    runStartedAtMs,
    deadlineMs:
      deadlineMsOverride ??
      (guardrails.total_run_timeout_ms ? runStartedAtMs + guardrails.total_run_timeout_ms : null),
    totalTokens: 0,
    totalCostMicroUsd: 0,
    totalCostUsd: 0,
  };

  // Enforce unified global deadline IMMEDIATELY at process start (before Phase 1)
  assertWithinDeadline(budgetState, "pipeline_start");

  // Pre-verify offline tiktoken vocab BEFORE any work if default tokenizer is used
  if (countTokensFn === countTokensTiktoken) {
    verifyOfflineTiktokenVocab({ encoding: "o200k_base" });
  }

  const armCCfg = suite.production_recall_config.arm_c_cortex_md;
  const embedMode = armCCfg.embed_mode || "local";

  assertRemoteEmbedAllowed({ embedMode, allowRemoteEmbed });
  if (allowOvOutbound && !armBRunner) assertOvOutboundAllowed({ allowOvOutbound });
  if (mode === "live") {
    assertOutboundAllowed({
      url: `${llmBaseUrl.replace(/\/$/, "")}/chat/completions`,
      model,
      allowlist: guardrails.llm_domain_allowlist || ["openrouter.ai"],
      modelAllowlist: guardrails.llm_model_allowlist || null,
      allowPrivateOutbound,
      isPrivateContext: true,
      budgetState,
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
      assertWithinDeadline(budgetState, `phase1_store:${task.id}`);
      if (!storesByCutoff.has(task.as_of_ts)) {
        const store = await buildIsolatedCortexStore({
          repoDir,
          asOfTs: task.as_of_ts,
          globalForbiddenKeywords: suite.global_forbidden_future_facts || [],
          embedMode,
          allowRemoteEmbed,
          budgetState,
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
      assertWithinDeadline(budgetState, `phase1_recall:${task.id}`);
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
        budgetState,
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
          budgetState,
        });
        if (!armB.ok) {
          throw new Error(
            `PHASE1_PREFLIGHT_FAILED: Arm B observation retrieval failed on task=${task.id} (${armB.error}); refusing to run with empty context`,
          );
        }
      }

      preflightEntries.push({ task, armA, armB, armC });
    }

    // =========================================================================
    // PHASE 2: LLM Execution — Strict A/C Pack (X/Y) ALWAYS separate from Arm B
    // =========================================================================
    const acArmKeys = ["arm_a_no_memory", "arm_c_cortex_md"];
    const acLabels = ["X", "Y"];

    const acRecords = [];
    const acBlindEntries = [];
    const acBlindKeys = [];
    const effectiveGraderDir = graderDir || join(outDir, "grader_pack");
    const effectivePrivateDir = privateDir || join(outDir, "private_audit");

    const runId = `run-${Date.now()}-${randomInt(100000, 999999)}`;
    const plan = planAC(preflightEntries, model, guardrails, countTokensFn);
    const acTelemetry = tasks.map(task => ({
      task_id: task.id,
      category: task.category,
      memory_needed: task.memory_needed,
      strict_paired_ac: true,
      model,
      arms: Object.fromEntries(acArmKeys.map(k => [k, { status: "not_requested", http_status: null }])),
    }));
    let validAnswers = 0;
    const audit = { run_id: runId, model, tasks: acTelemetry };
    const requiredPairs = 20;

    function abortRun(reason) {
      writeFileSync(join(effectivePrivateDir, "telemetry_meta.json"),
        JSON.stringify({ ...audit, valid_answers: validAnswers, aborted: reason }, null, 2) + "\n",
        { mode: 0o600, flag: "wx" });
      throw new Error(`DELIVERY_BLOCKED: ${reason}, valid answers ${validAnswers}/${requiredPairs * 2}`);
    }

    async function checkedCall(target, prompt, injectedContext, probe = false) {
      let result;
      try {
        result = await runLiveLlmCall({
          model, prompt, injectedContext, apiKey: llmApiKey, baseUrl: llmBaseUrl,
          allowPrivateOutbound, guardrails, budgetState, fetchImpl, countTokensFn, allowInsecureLocalhostForTest,
        });
      } catch {
        Object.assign(target, inspectCompletion(null, null), { status: "failed" });
        if (probe) target.passed = false;
        abortRun(probe ? "probe_failed" : "request_failed");
      }
      Object.assign(target, result.telemetry, {
        status: "requested", llm_wall_ms: result.wall_ms, api_input_tokens: result.input_tokens,
        api_output_tokens: result.output_tokens, api_total_tokens: result.total_tokens,
        cost_usd: result.cost_usd, tool_calls: result.tool_calls,
      });
      if (probe) target.passed = target.valid_answer;
      if (!target.valid_answer) abortRun(probe ? "probe_failed" : "invalid_answer");
      return result;
    }

    if (mode === "live") {
      if (tasks.length !== requiredPairs || new Set(tasks.map(t => t.id)).size !== requiredPairs)
        throw new Error("DELIVERY_BLOCKED: full distinct task set required");
      if (existsSync(effectiveGraderDir) || existsSync(effectivePrivateDir) ||
          resolve(effectiveGraderDir) === resolve(effectivePrivateDir) ||
          resolve(effectiveGraderDir).startsWith(resolve(effectivePrivateDir) + "/") ||
          resolve(effectivePrivateDir).startsWith(resolve(effectiveGraderDir) + "/"))
        throw new Error("DELIVERY_BLOCKED: fresh separate output directories required");
      mkdirSync(dirname(effectivePrivateDir), { recursive: true });
      mkdirSync(effectivePrivateDir, { mode: 0o700 });
      audit.probe = {};
      await checkedCall(audit.probe, PROBE_PROMPT, "", true);
    }

    const bRecords = [];
    const bBlindEntries = [];
    const bBlindKeys = [];
    const bTelemetry = [];

    for (const { task, armA, armB, armC } of preflightEntries) {
      if (mode !== "live") assertWithinDeadline(budgetState, `phase2_task:${task.id}`);
      const acArmsMap = { arm_a_no_memory: armA, arm_c_cortex_md: armC };

      if (mode === "live") {
        // Strict A/C paired calls
        const acLlm = {};
        for (const armName of acArmKeys) {
          const arm = acArmsMap[armName];
          const target = acTelemetry[acRecords.length].arms[armName];
          const result = await checkedCall(target, task.prompt, arm.formatted_context);
          validAnswers++;
          acLlm[armName] = result;
          Object.assign(target, {
            recall_latency_ms: arm.latency_ms,
            end_to_end_ms: Math.round((arm.latency_ms + result.wall_ms) * 100) / 100,
            injected_tokens_o200k_proxy: arm.injected_tokens,
            hits: arm.hits,
            vector_degraded: Boolean(arm.vector_degraded),
          });
        }
        const permAC = shuffleArmsForTask(acArmKeys);
        acBlindEntries.push({
          task_id: task.id,
          category: task.category,
          memory_needed: task.memory_needed,
          prompt: task.prompt,
          rubric_anchors: task.rubric_anchors,
          forbidden_future_facts: task.forbidden_future_facts,
          candidates: { X: acLlm[permAC.X].answer, Y: acLlm[permAC.Y].answer },
        });
        acBlindKeys.push({ task_id: task.id, mapping: permAC });
        // Completely separate Arm B observation pack (NEVER mixed into A/C grader_pack)
        if (armB) {
          const bLlm = await runLiveLlmCall({
            model,
            prompt: task.prompt,
            injectedContext: armB.formatted_context,
            apiKey: llmApiKey,
            baseUrl: llmBaseUrl,
            allowPrivateOutbound,
            guardrails,
            budgetState,
            fetchImpl,
            countTokensFn,
            allowInsecureLocalhostForTest,
          });
          if (!bLlm.telemetry.valid_answer) {
            audit.observation_failure = { task_id: task.id, ...bLlm.telemetry };
            abortRun("invalid_answer");
          }
          bBlindEntries.push({
            task_id: task.id,
            category: task.category,
            memory_needed: task.memory_needed,
            prompt: task.prompt,
            rubric_anchors: task.rubric_anchors,
            forbidden_future_facts: task.forbidden_future_facts,
            candidates: { X: bLlm.answer },
          });
          bBlindKeys.push({ task_id: task.id, mapping: { X: "arm_b_openviking" } });
          bTelemetry.push({
            task_id: task.id,
            category: task.category,
            memory_needed: task.memory_needed,
            ov_comparison_group: "non_strict_ov_observation",
            model,
            arms: {
              arm_b_openviking: {
                ...bLlm.telemetry,
                recall_latency_ms: armB.latency_ms,
                llm_wall_ms: bLlm.wall_ms,
                end_to_end_ms: Math.round((armB.latency_ms + bLlm.wall_ms) * 100) / 100,
                injected_tokens_o200k_proxy: armB.injected_tokens,
                hits: armB.hits,
                api_input_tokens: bLlm.input_tokens,
                api_output_tokens: bLlm.output_tokens,
                api_total_tokens: bLlm.total_tokens,
                cost_usd: bLlm.cost_usd,
                tool_calls: bLlm.tool_calls,
              },
            },
          });
        }
      }

      const compactAC = {};
      for (const [k, v] of Object.entries(acArmsMap)) {
        const copy = { ...v };
        delete copy.formatted_context;
        compactAC[k] = copy;
      }
      acRecords.push({
        id: task.id,
        category: task.category,
        memory_needed: task.memory_needed,
        as_of_ts: task.as_of_ts,
        fixed_domain: task.fixed_domain,
        strict_paired_ac: true,
        arms: compactAC,
      });

      if (armB) {
        const copyB = { ...armB };
        delete copyB.formatted_context;
        bRecords.push({
          id: task.id,
          category: task.category,
          memory_needed: task.memory_needed,
          as_of_ts: task.as_of_ts,
          ov_peer_id: task.ov_peer_id,
          ov_comparison_group: "non_strict_ov_observation",
          arms: { arm_b_openviking: copyB },
        });
      }
    }

    if (mode === "live" && (validAnswers !== requiredPairs * 2 || acBlindEntries.length !== requiredPairs ||
        !acTelemetry.every(t => acArmKeys.every(k => t.arms[k].valid_answer)))) abortRun("incomplete_pairs");
    const generatedAt = new Date().toISOString();
    const acSummary = {
      ac_plan: plan,
      valid_answers: validAnswers,
      run_id: runId,
      generated_at: generatedAt,
      mode,
      offline_only: mode === "dry-run" && !allowOvOutbound && embedMode === "local",
      pack_type: "strict_paired_ac",
      active_arms: acArmKeys,
      arm_labels: acLabels,
      tokenizer: suite.tokenizer,
      tokenizer_note: suite.tokenizer_note,
      pilot_notice: suite.pilot_notice,
      task_count: acRecords.length,
      comparison_stratification: {
        strict_paired_ac_count: acRecords.length,
        strict_paired_ov_count: 0,
        arm_b_isolated_observation_enabled: Boolean(runArmB),
      },
      time_travel_audits: Object.fromEntries([...storesByCutoff.entries()].map(([ts, st]) => [ts, st.audit])),
      arms: {
        arm_a_no_memory: summarizeArm(acRecords, "arm_a_no_memory"),
        arm_c_cortex_md: summarizeArm(acRecords, "arm_c_cortex_md"),
      },
      tasks: acRecords,
    };

    const acFiles = writeSeparatedArtifacts({
      graderDir: effectiveGraderDir,
      privateDir: effectivePrivateDir,
      mode,
      summary: acSummary,
      blindBundle:
        mode === "live"
          ? buildBlindBundle(acBlindEntries, { runId, generatedAt, pilotNotice: suite.pilot_notice, armLabels: acLabels, packType: "strict_paired_ac" })
          : null,
      blindKey: mode === "live" ? { run_id: runId, generated_at: generatedAt, pack_type: "strict_paired_ac", arm_labels: acLabels, keys: acBlindKeys } : null,
      telemetryMeta: mode === "live" ? { run_id: runId, generated_at: generatedAt, pack_type: "strict_paired_ac", model, tasks: acTelemetry, probe: audit.probe, valid_answers: validAnswers } : null,
    });

    // Separate Arm B observation directory tree (never touches A/C grader_pack or private_audit)
    let armBFiles = null;
    if (runArmB) {
      const bRoot = join(outDir, "arm_b_observation");
      const bSummary = {
        run_id: runId,
        generated_at: generatedAt,
        mode,
        pack_type: "non_strict_ov_observation",
        active_arms: ["arm_b_openviking"],
        arm_labels: ["X"],
        task_count: bRecords.length,
        arms: { arm_b_openviking: summarizeArm(bRecords, "arm_b_openviking") },
        tasks: bRecords,
      };
      armBFiles = writeSeparatedArtifacts({
        graderDir: join(bRoot, "grader_pack"),
        privateDir: join(bRoot, "private_audit"),
        mode,
        summary: bSummary,
        blindBundle:
          mode === "live"
            ? buildBlindBundle(bBlindEntries, { runId, generatedAt, pilotNotice: suite.pilot_notice, armLabels: ["X"], packType: "non_strict_ov_observation" })
            : null,
        blindKey: mode === "live" ? { run_id: runId, generated_at: generatedAt, pack_type: "non_strict_ov_observation", arm_labels: ["X"], keys: bBlindKeys } : null,
        telemetryMeta: mode === "live" ? { run_id: runId, generated_at: generatedAt, pack_type: "non_strict_ov_observation", model, tasks: bTelemetry } : null,
      });
    }

    return { summary: acSummary, files: acFiles, armBFiles, budgetState };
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

  const envSecrets = args.mode === "live" ? loadEnvFileQuiet(CORTEX_ENV_FILE) : {};
  const llmApiKey =
    process.env.CORTEX_MD_LLM_KEY || process.env.OPENROUTER_API_KEY || envSecrets.OPENROUTER_API_KEY || "";
  const llmBaseUrl = process.env.CORTEX_MD_LLM_URL || "https://openrouter.ai/api/v1";
  if (args.mode === "live" && !llmApiKey) {
    throw new Error("--live requires OPENROUTER_API_KEY or CORTEX_MD_LLM_KEY");
  }

  const { summary, files, armBFiles } = await runBenchmarkPipeline({
    suite,
    tasks,
    mode: args.mode,
    outDir: args.outDir,
    graderDir: args.graderDir,
    privateDir: args.privateDir,
    model: args.model,
    allowPrivateOutbound: args.allowPrivateOutbound,
    allowOvOutbound: args.allowOvOutbound,
    allowRemoteEmbed: args.allowRemoteEmbed,
    keepTemp: args.keepTemp,
    llmApiKey,
    llmBaseUrl,
  });

  if (args.mode === "live") {
    console.log(JSON.stringify({ valid_answers: summary.valid_answers }));
    return;
  }
  console.log(
    JSON.stringify(
      {
        mode: summary.mode,
        offline_only: summary.offline_only,
        active_arms: summary.active_arms,
        tokenizer: summary.tokenizer,
        private_summary_file: files.summaryFile,
        arm_b_observation_dir: armBFiles ? dirname(armBFiles.graderDir) : null,
        comparison_stratification: summary.comparison_stratification,
        arm_c: summary.arms.arm_c_cortex_md,
        ac_plan: summary.ac_plan,
      },
      null,
      2,
    ),
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(() => {
    console.error("[run_eval] evaluation_failed");
    process.exit(1);
  });
}
