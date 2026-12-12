#!/usr/bin/env node

/**
 * 100% Offline Local Mock Unit Tests for Step 2 Memory A/B Benchmark Harness
 *
 * Covers ALL 5 Tech Lead (reviewer) verification requirements with ZERO real external calls:
 *   - 4-Class Anti-Leakage Attacks (post-edit rewrite, backfill, undated doc, poisoned live DB)
 *   - Fix 1: Dynamic 2-arm (A/C, X/Y) end-to-end mock pipeline -> blind score -> lock -> unblind
 *            + Arm B retrieval failure fail-closed (never sends empty context)
 *   - Fix 2: Frozen historical aliases + per-task isolated DB copy (0 exposure write-back)
 *            + forward vs reverse task-order exact invariance
 *   - Fix 3: Strict two-phase gate + 4-path zero-outbound assertions:
 *            (1) last task fails Phase 1 -> 0 Phase-2 LLM outbound
 *            (2) unauthorized OV -> 0 outbound
 *            (3) unauthorized remote embed -> 0 outbound
 *            (4) unauthorized LLM private outbound -> 0 outbound
 *   - Fix 4: HTTPS-only, host/model allowlist, real HTTP 302 redirect rejection (0 followed),
 *            input+max_output critical budget reservation (0 outbound), unified global deadline
 *   - Fix 5: Physical grader_pack/ vs private_audit/ (0600) isolation + SHA-256-bound lock
 *            (tampered bundle, tampered digest, unlocked score, unauthorized key path -> all
 *            fail BEFORE reading blind_key.json) + accurate paired accuracy & token reduction
 *   - Same-candidate production OpenViking Hook parity (`pickMemories` + `formatRelevantMemories`)
 *   - Bilingual synonym-group anchor proxy & real `tiktoken:o200k_base`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertOutboundAllowed,
  assertOvOutboundAllowed,
  assertRemoteEmbedAllowed,
  buildIsolatedCortexStore,
  countTokensTiktoken,
  evaluateAnchorSupport,
  formatOpenVikingWithProdHook,
  runArmCCortex,
  runBenchmarkPipeline,
  runLiveLlmCall,
} from "./run_eval.mjs";
import { sha256Buffer, unblindFromFiles } from "./unblind.mjs";

const OV_PLUGIN_SCRIPTS = join(homedir(), ".gemini", "config", "plugins", "openviking-memory", "scripts");
const CORTEX_PLUGIN_SCRIPTS = join(homedir(), ".gemini", "config", "plugins", "cortex-md-memory", "scripts");

function git(dir, args, envExtra = {}) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...envExtra,
    },
  });
}

function makeTempGitMemoryRepo() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mock-repo-"));
  git(dir, ["init", "-b", "main"]);
  mkdirSync(join(dir, "domains", "demo", "entities"), { recursive: true });
  return dir;
}

function makeMinimalSuite(tasks) {
  return {
    schema_version: "2.2.0",
    pilot_notice: "offline mock pilot",
    tokenizer: "tiktoken:o200k_base",
    tokenizer_note: "proxy",
    outbound_guardrails: {
      require_explicit_private_outbound_flag: true,
      require_explicit_ov_outbound_flag: true,
      require_explicit_remote_embed_flag: true,
      require_https: true,
      forbid_redirects: true,
      llm_domain_allowlist: ["openrouter.ai"],
      llm_model_allowlist: ["deepseek/deepseek-v4-flash"],
      max_output_tokens: 800,
      per_request_timeout_ms: 5000,
      total_run_timeout_ms: 60000,
      max_total_tokens_budget: 100000,
      max_total_cost_usd: 0.5,
      model_pricing_per_1m: { "deepseek/deepseek-v4-flash": { input_usd: 0.15, output_usd: 0.6 } },
    },
    production_recall_config: {
      arm_a_no_memory: { enabled: false },
      arm_b_openviking: { limit: 4, item_max_chars: 600, max_chars: 2500 },
      arm_c_cortex_md: { limit: 4, max_tokens: 600, max_tier: "l1", min_score: 0.0, vector_timeout_ms: 900, embed_mode: "local" },
    },
    global_forbidden_future_facts: ["FUTURE_REWRITE_SECRET_999", "BACKFILL_ATTACK_TOKEN_777"],
    tasks,
  };
}

// ---------------------------------------------------------------------------
// 1. 4-Class Anti-Leakage Attacks
// ---------------------------------------------------------------------------

test("Leak Attack 1 & 2: Post-edit rewrite and backfill are excluded by git time-travel", async () => {
  const repoDir = makeTempGitMemoryRepo();
  let builtStore = null;
  try {
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "alpha.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Alpha Config"\nl0: "Alpha service runs on port 8080 with SQLite"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Alpha service runs on port 8080 with SQLite\n',
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "historical"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "alpha.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Alpha Config"\nl0: "Migrated to FUTURE_REWRITE_SECRET_999"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-12T09:00:00Z"\n---\n\n## Overview\n- Migrated to FUTURE_REWRITE_SECRET_999\n',
      "utf-8",
    );
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "backfilled.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Backfilled"\nl0: "Contains BACKFILL_ATTACK_TOKEN_777"\ncreated_at: "2026-12-09T09:00:00Z"\nupdated_at: "2026-12-09T09:00:00Z"\n---\n\n## Overview\n- Contains BACKFILL_ATTACK_TOKEN_777\n',
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "post-cutoff rewrite and backfill"], {
      GIT_AUTHOR_DATE: "2026-12-12T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-12T10:00:00Z",
    });

    builtStore = await buildIsolatedCortexStore({
      repoDir,
      asOfTs: "2026-12-11T00:00:00Z",
      globalForbiddenKeywords: ["FUTURE_REWRITE_SECRET_999", "BACKFILL_ATTACK_TOKEN_777"],
      embedMode: "local",
    });

    assert.equal(builtStore.passedStrictIsolation, true);
    assert.equal(builtStore.audit.reused_live_sqlite, false);
    assert.equal(builtStore.audit.reused_live_aliases, false);
    assert.equal(builtStore.audit.indexed_doc_count, 1);

    const { formatCortexContext } = await import(pathToFileURL(join(CORTEX_PLUGIN_SCRIPTS, "ab-recall.mjs")).href);
    const res = await runArmCCortex({
      task: {
        id: "t-mock-1",
        memory_needed: true,
        fixed_domain: "demo",
        prompt: "Alpha service port SQLite",
        rubric_anchors: [{ id: "a1", required_terms: [["8080"], ["SQLite"]] }],
        forbidden_post_task_keywords: ["FUTURE_REWRITE_SECRET_999", "BACKFILL_ATTACK_TOKEN_777"],
      },
      store: builtStore,
      prodCfg: { limit: 4, max_tokens: 600, max_tier: "l1", min_score: 0.0, vector_timeout_ms: 900, embed_mode: "local" },
      formatCortexContext,
    });
    assert.equal(res.ok, true);
    assert.equal(res.leak_hits.length, 0);
    assert.equal(res.anchor_support.overall, "full");
  } finally {
    if (builtStore) rmSync(builtStore.tempDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Leak Attack 3 & 4: Undated doc fails isolation; poisoned live SQLite is never reused", async () => {
  const repoDir = makeTempGitMemoryRepo();
  let store1 = null;
  let store2 = null;
  try {
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "undated.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Undated"\nl0: "No dates"\n---\n\n## Overview\n- Missing\n',
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "undated"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    store1 = await buildIsolatedCortexStore({ repoDir, asOfTs: "2026-12-11T00:00:00Z", embedMode: "local" });
    assert.equal(store1.passedStrictIsolation, false);
    assert.equal(store1.audit.leak_checks.class2_undated_doc_count, 1);

    // Replace with dated file and plant poisoned live DB
    rmSync(join(repoDir, "domains", "demo", "entities", "undated.md"));
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "clean.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Clean"\nl0: "Clean fact"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Clean fact\n',
      "utf-8",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "clean"], {
      GIT_AUTHOR_DATE: "2026-12-10T11:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T11:00:00Z",
    });

    mkdirSync(join(repoDir, ".index"), { recursive: true });
    execFileSync("sqlite3", [
      join(repoDir, ".index", "context.sqlite"),
      "CREATE TABLE docs (id TEXT PRIMARY KEY, updated_at_ms INTEGER); INSERT INTO docs VALUES ('POISON', 9999999999999); CREATE TABLE access_log (id INTEGER PRIMARY KEY, doc_id TEXT, ts_ms INTEGER); INSERT INTO access_log VALUES (1, 'POISON', 9999999999999);",
    ]);

    store2 = await buildIsolatedCortexStore({ repoDir, asOfTs: "2026-12-11T00:00:00Z", embedMode: "local" });
    assert.equal(store2.passedStrictIsolation, true);
    assert.equal(store2.audit.access_log_rows_at_build, 0);
    assert.equal(store2.audit.indexed_doc_count, 1);
  } finally {
    if (store1) rmSync(store1.tempDir, { recursive: true, force: true });
    if (store2) rmSync(store2.tempDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Fix 2: Forward vs Reverse Order Invariance + Zero Exposure Write-Back
// ---------------------------------------------------------------------------

test("Fix 2: Forward vs reverse task order yields bit-for-bit identical recalls and 0 baseline access_log writes", async () => {
  const repoDir = makeTempGitMemoryRepo();
  let builtStore = null;
  try {
    for (const [name, body] of [
      ["doc1.md", '---\ndomain: demo\ncategory: entity\ntitle: "Alpha Port"\nl0: "Alpha uses port 8080"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Alpha uses port 8080\n'],
      ["doc2.md", '---\ndomain: demo\ncategory: entity\ntitle: "Beta Cache"\nl0: "Beta uses Redis LRU"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Beta uses Redis LRU\n'],
      ["doc3.md", '---\ndomain: demo\ncategory: entity\ntitle: "Gamma Queue"\nl0: "Gamma uses NATS JetStream"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Gamma uses NATS JetStream\n'],
    ]) {
      writeFileSync(join(repoDir, "domains", "demo", "entities", name), body, "utf-8");
    }
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "three docs"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    builtStore = await buildIsolatedCortexStore({ repoDir, asOfTs: "2026-12-11T00:00:00Z", embedMode: "local" });
    const { formatCortexContext } = await import(pathToFileURL(join(CORTEX_PLUGIN_SCRIPTS, "ab-recall.mjs")).href);
    const prodCfg = { limit: 4, max_tokens: 600, max_tier: "l1", min_score: 0.0, vector_timeout_ms: 900, embed_mode: "local" };

    const tasks = [
      { id: "t1", memory_needed: true, fixed_domain: "demo", prompt: "Alpha port 8080", rubric_anchors: [], forbidden_post_task_keywords: [] },
      { id: "t2", memory_needed: true, fixed_domain: "demo", prompt: "Beta Redis LRU cache", rubric_anchors: [], forbidden_post_task_keywords: [] },
      { id: "t3", memory_needed: true, fixed_domain: "demo", prompt: "Gamma NATS JetStream queue", rubric_anchors: [], forbidden_post_task_keywords: [] },
    ];

    const forwardMap = {};
    for (const t of tasks) {
      const r = await runArmCCortex({ task: t, store: builtStore, prodCfg, formatCortexContext });
      forwardMap[t.id] = { ids: r.recalled_ids, text: r.formatted_context };
    }

    const reverseMap = {};
    for (const t of [...tasks].reverse()) {
      const r = await runArmCCortex({ task: t, store: builtStore, prodCfg, formatCortexContext });
      reverseMap[t.id] = { ids: r.recalled_ids, text: r.formatted_context };
    }

    assert.deepEqual(forwardMap, reverseMap);

    // Baseline store access_log must still be 0 (zero exposure mutation!)
    const logCount = Number(
      execFileSync("sqlite3", [join(builtStore.tempDir, ".index", "context.sqlite"), "SELECT COUNT(*) FROM access_log;"], {
        encoding: "utf-8",
      }).trim(),
    );
    assert.equal(logCount, 0);
  } finally {
    if (builtStore) rmSync(builtStore.tempDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Fix 1 & Fix 5: Full 2-Arm (A/C, X/Y) End-to-End Offline Mock Flow + SHA256 Lock
// ---------------------------------------------------------------------------

test("Fix 1 & 5: 2-Arm A/C offline end-to-end (generate -> grader_pack/private_audit -> lock -> tamper checks -> unblind)", async () => {
  const repoDir = makeTempGitMemoryRepo();
  const outDir = mkdtempSync(join(tmpdir(), "cortex-ab-out-"));
  try {
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "alpha.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Alpha"\nl0: "Alpha port 8080 SQLite"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Alpha port 8080 SQLite\n',
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "doc"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    const tasks = [
      {
        id: "cs-01",
        category: "cross_session_reuse",
        memory_needed: true,
        as_of_ts: "2026-12-11T00:00:00Z",
        fixed_domain: "demo",
        ov_peer_id: "demo",
        prompt: "What port and DB does Alpha use?",
        rubric_anchors: [{ id: "a1", description: "port 8080 SQLite", required_terms: [["8080"], ["SQLite"]] }],
        forbidden_future_facts: ["v0.8.0"],
        forbidden_post_task_keywords: [],
      },
    ];
    const suite = makeMinimalSuite(tasks);

    // Offline mock fetch: gives Arm C shorter token usage and grounded answer
    const mockFetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const hasMem = body.messages[0].content.includes("Injected Memory Context");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: hasMem ? "Alpha uses port 8080 and SQLite." : "Unknown." } }],
          usage: hasMem
            ? { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 }
            : { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 },
        }),
      };
    };

    const { summary, files } = await runBenchmarkPipeline({
      suite,
      tasks,
      mode: "live",
      outDir,
      model: "deepseek/deepseek-v4-flash",
      allowPrivateOutbound: true,
      allowOvOutbound: false,
      repoDir,
      llmApiKey: "mock-key",
      fetchImpl: mockFetch,
    });

    // Verify 2-arm labels X/Y and physical separation
    assert.deepEqual(summary.active_arms, ["arm_a_no_memory", "arm_c_cortex_md"]);
    assert.deepEqual(summary.arm_labels, ["X", "Y"]);
    assert.ok(existsSync(join(outDir, "grader_pack", "blind_bundle.json")));
    assert.ok(existsSync(join(outDir, "grader_pack", "rubric.md")));
    assert.ok(!existsSync(join(outDir, "grader_pack", "blind_key.json")));
    assert.equal(statSync(files.keyPath).mode & 0o777, 0o600);

    const bundleRaw = readFileSync(files.bundlePath);
    const bundleSha = sha256Buffer(bundleRaw);
    const bundle = JSON.parse(bundleRaw.toString("utf-8"));
    assert.deepEqual(Object.keys(bundle.tasks[0].candidates), ["X", "Y"]);

    // Instrument readFileFn to PROVE blind_key.json is NEVER read on any lock/tamper failure!
    let keyReadCount = 0;
    const trackedRead = (p, enc) => {
      if (String(p).includes("blind_key.json")) keyReadCount += 1;
      return readFileSync(p, enc);
    };

    const scoresPath = join(outDir, "blind_scores.json");

    // (a) Unlocked score (`locked: false`) -> MUST fail BEFORE reading blind_key.json
    writeFileSync(
      scoresPath,
      JSON.stringify({
        reviewer: "tech-lead",
        scored_at: "2026-12-12T12:00:00Z",
        locked: false,
        blind_bundle_sha256: bundleSha,
        scores: {
          "cs-01": {
            X: { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 },
            Y: { correctness: 1, constraints: 1, evidence: 0, misdirection: 0 },
          },
        },
      }),
    );
    assert.throws(
      () => unblindFromFiles({ bundlePath: files.bundlePath, scoresPath, keyPath: files.keyPath, telemetryPath: files.telemetryPath, privateDir: files.privateDir, readFileFn: trackedRead }),
      /UNBLIND_LOCKED/,
    );
    assert.equal(keyReadCount, 0);

    // (b) Tampered digest in blind_scores.json -> MUST fail BEFORE reading blind_key.json
    writeFileSync(
      scoresPath,
      JSON.stringify({
        reviewer: "tech-lead",
        scored_at: "2026-12-12T12:00:00Z",
        locked: true,
        blind_bundle_sha256: "0".repeat(64),
        scores: {
          "cs-01": {
            X: { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 },
            Y: { correctness: 1, constraints: 1, evidence: 0, misdirection: 0 },
          },
        },
      }),
    );
    assert.throws(
      () => unblindFromFiles({ bundlePath: files.bundlePath, scoresPath, keyPath: files.keyPath, telemetryPath: files.telemetryPath, privateDir: files.privateDir, readFileFn: trackedRead }),
      /UNBLIND_LOCKED.*digest mismatch/s,
    );
    assert.equal(keyReadCount, 0);

    // (c) Unauthorized key path outside private_audit/ -> MUST fail BEFORE reading blind_key.json
    assert.throws(
      () =>
        unblindFromFiles({
          bundlePath: files.bundlePath,
          scoresPath,
          keyPath: join(outDir, "grader_pack", "blind_key.json"),
          telemetryPath: files.telemetryPath,
          privateDir: files.privateDir,
          readFileFn: trackedRead,
        }),
      /UNBLIND_PATH_DENIED/,
    );
    assert.equal(keyReadCount, 0);

    // (d) Valid locked scores matching exact SHA-256 -> unlocks & computes exact accuracy & 50% token reduction
    const goodIsX = bundle.tasks[0].candidates.X.includes("8080");
    writeFileSync(
      scoresPath,
      JSON.stringify({
        reviewer: "tech-lead",
        scored_at: "2026-12-12T12:00:00Z",
        locked: true,
        blind_bundle_sha256: bundleSha,
        scores: {
          "cs-01": {
            X: goodIsX ? { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 } : { correctness: 0, constraints: 1, evidence: 0, misdirection: 0 },
            Y: goodIsX ? { correctness: 0, constraints: 1, evidence: 0, misdirection: 0 } : { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 },
          },
        },
      }),
    );
    const report = unblindFromFiles({
      bundlePath: files.bundlePath,
      scoresPath,
      keyPath: files.keyPath,
      telemetryPath: files.telemetryPath,
      privateDir: files.privateDir,
      readFileFn: trackedRead,
    });
    assert.equal(keyReadCount, 1);
    assert.equal(report.arm_count, 2);
    assert.equal(report.strict_paired_ac_summary.wins, 1);
    assert.equal(report.strict_paired_ac_summary.aggregate_memory_needed_token_reduction_pct, 0.5);
    assert.equal(report.accuracy_by_arm.arm_c_cortex_md.pass_rate, 1);
    assert.equal(report.accuracy_by_arm.arm_a_no_memory.pass_rate, 0);

    // (e) Tampering with blind_bundle.json AFTER scoring -> MUST fail BEFORE reading blind_key.json
    const keyReadsBeforeTamper = keyReadCount;
    writeFileSync(files.bundlePath, bundleRaw.toString("utf-8") + " ");
    assert.throws(
      () => unblindFromFiles({ bundlePath: files.bundlePath, scoresPath, keyPath: files.keyPath, telemetryPath: files.telemetryPath, privateDir: files.privateDir, readFileFn: trackedRead }),
      /UNBLIND_LOCKED.*digest mismatch/s,
    );
    assert.equal(keyReadCount, keyReadsBeforeTamper);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Fix 3 & Fix 1: 4-Path Zero-Outbound Proof + Last-Task Pre-Flight Failure + Arm B Failure
// ---------------------------------------------------------------------------

test("Fix 3: All 4 outbound paths guarantee 0 outbound calls on pre-flight or authorization failure", async () => {
  const repoDir = makeTempGitMemoryRepo();
  const outDir = mkdtempSync(join(tmpdir(), "cortex-ab-zero-"));
  let llmOutboundCalls = 0;
  const mockFetch = async () => {
    llmOutboundCalls += 1;
    throw new Error("MUST NOT BE CALLED");
  };

  try {
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "alpha.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Alpha"\nl0: "Alpha port 8080"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Alpha port 8080\n',
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "doc"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    const tasks = [
      { id: "t1", category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z", fixed_domain: "demo", ov_peer_id: "demo", prompt: "Alpha", rubric_anchors: [], forbidden_future_facts: [], forbidden_post_task_keywords: [] },
      { id: "t2", category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z", fixed_domain: "demo", ov_peer_id: "demo", prompt: "Alpha", rubric_anchors: [], forbidden_future_facts: [], forbidden_post_task_keywords: [] },
    ];
    const suite = makeMinimalSuite(tasks);

    // Path 1: LAST task (t2) fails Phase 1 pre-flight -> 0 Phase-2 LLM outbound calls!
    await assert.rejects(
      () =>
        runBenchmarkPipeline({
          suite,
          tasks,
          mode: "live",
          outDir,
          allowPrivateOutbound: true,
          repoDir,
          llmApiKey: "mock",
          fetchImpl: mockFetch,
          armCRunner: async ({ task }) =>
            task.id === "t2"
              ? { ok: false, error: "simulated last-task retrieval failure", leak_hits: [], formatted_context: "" }
              : { ok: true, error: null, latency_ms: 5, hits: 1, injected_tokens: 10, leak_hits: [], formatted_context: "ok" },
        }),
      /PHASE1_PREFLIGHT_FAILED.*t2/,
    );
    assert.equal(llmOutboundCalls, 0);

    // Arm B failure fail-closed: NEVER sends empty context to LLM!
    await assert.rejects(
      () =>
        runBenchmarkPipeline({
          suite,
          tasks,
          mode: "live",
          outDir,
          allowPrivateOutbound: true,
          allowOvOutbound: true,
          repoDir,
          llmApiKey: "mock",
          fetchImpl: mockFetch,
          armBRunner: async () => ({ ok: false, error: "OV 503", leak_hits: [], formatted_context: "" }),
        }),
      /PHASE1_PREFLIGHT_FAILED.*Arm B/,
    );
    assert.equal(llmOutboundCalls, 0);

    // Path 2: Unauthorized OV outbound
    assert.throws(() => assertOvOutboundAllowed({ allowOvOutbound: false }), /OUTBOUND_BLOCKED.*--allow-ov-outbound/);

    // Path 3: Unauthorized remote embedding
    assert.throws(() => assertRemoteEmbedAllowed({ embedMode: "openrouter", allowRemoteEmbed: false }), /OUTBOUND_BLOCKED.*--allow-remote-embed/);

    // Path 4: Unauthorized LLM private outbound
    await assert.rejects(
      () =>
        runLiveLlmCall({
          model: "deepseek/deepseek-v4-flash",
          prompt: "hi",
          injectedContext: "private",
          apiKey: "mock",
          baseUrl: "https://openrouter.ai/api/v1",
          allowPrivateOutbound: false,
          guardrails: suite.outbound_guardrails,
          fetchImpl: mockFetch,
        }),
      /OUTBOUND_BLOCKED.*--allow-private-outbound/,
    );
    assert.equal(llmOutboundCalls, 0);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Fix 4: HTTPS, Model Allowlist, Real HTTP Redirect Block, Input+MaxOutput Cost Reservation, Global Deadline
// ---------------------------------------------------------------------------

test("Fix 4: Critical cost reservation, real 302 redirect block, non-HTTPS/model rejection, and global deadline all yield 0 unwanted outbound", async () => {
  let mockFetchCalls = 0;
  const mockFetch = async () => {
    mockFetchCalls += 1;
    throw new Error("MUST NOT BE CALLED");
  };

  const guardrails = {
    require_https: true,
    require_explicit_private_outbound_flag: true,
    llm_domain_allowlist: ["openrouter.ai"],
    llm_model_allowlist: ["deepseek/deepseek-v4-flash"],
    max_output_tokens: 800,
    per_request_timeout_ms: 5000,
    total_run_timeout_ms: 60000,
    max_total_cost_usd: 0.001,
    model_pricing_per_1m: { "deepseek/deepseek-v4-flash": { input_usd: 0.15, output_usd: 0.6 } },
  };

  // Critical margin: current spent = 0.0007, max_output reservation alone = 800 * 0.6 / 1e6 = 0.00048 -> 0.00118 > 0.001!
  await assert.rejects(
    () =>
      runLiveLlmCall({
        model: "deepseek/deepseek-v4-flash",
        prompt: "short prompt",
        injectedContext: "",
        apiKey: "mock",
        baseUrl: "https://openrouter.ai/api/v1",
        allowPrivateOutbound: true,
        guardrails,
        budgetState: { runStartedAtMs: Date.now(), deadlineMs: Date.now() + 60000, totalTokens: 0, totalCostUsd: 0.0007 },
        fetchImpl: mockFetch,
      }),
    /OUTBOUND_BLOCKED.*projected cost/,
  );

  // Non-HTTPS rejected
  assert.throws(
    () =>
      assertOutboundAllowed({
        url: "http://openrouter.ai/api/v1/chat/completions",
        model: "deepseek/deepseek-v4-flash",
        allowlist: ["openrouter.ai"],
        allowPrivateOutbound: true,
        guardrails,
      }),
    /OUTBOUND_BLOCKED.*non-HTTPS/,
  );

  // Disallowed model rejected
  assert.throws(
    () =>
      assertOutboundAllowed({
        url: "https://openrouter.ai/api/v1/chat/completions",
        model: "unauthorized/model-x",
        allowlist: ["openrouter.ai"],
        allowPrivateOutbound: true,
        guardrails,
      }),
    /OUTBOUND_BLOCKED.*llm_model_allowlist/,
  );

  // Expired unified global deadline rejected
  assert.throws(
    () =>
      assertOutboundAllowed({
        url: "https://openrouter.ai/api/v1/chat/completions",
        model: "deepseek/deepseek-v4-flash",
        allowlist: ["openrouter.ai"],
        allowPrivateOutbound: true,
        budgetState: { runStartedAtMs: Date.now() - 70000, deadlineMs: Date.now() - 10, totalTokens: 0, totalCostUsd: 0 },
        guardrails,
      }),
    /OUTBOUND_BLOCKED.*global deadline/,
  );

  assert.equal(mockFetchCalls, 0);

  // Real local HTTP server returning 302 -> redirect: "error" MUST reject with 0 calls to /redirected!
  let redirectedTargetHits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/redirected") {
      redirectedTargetHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(302, { Location: "/redirected" });
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = server.address().port;
    await assert.rejects(
      () =>
        runLiveLlmCall({
          model: "deepseek/deepseek-v4-flash",
          prompt: "hi",
          injectedContext: "",
          apiKey: "mock",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          allowPrivateOutbound: true,
          guardrails: { ...guardrails, max_total_cost_usd: 1.0 },
          allowInsecureLocalhostForTest: true,
        }),
      /redirect|fetch failed/i,
    );
    assert.equal(redirectedTargetHits, 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---------------------------------------------------------------------------
// 6. Same-Candidate Hook Parity, Bilingual Anchor Proxy & Real Tokenizer
// ---------------------------------------------------------------------------

test("Same-candidate production Hook parity, bilingual synonym anchor proxy, and tiktoken o200k_base", async () => {
  const { pickMemories, formatRelevantMemories } = await import(
    pathToFileURL(join(OV_PLUGIN_SCRIPTS, "auto-recall.mjs")).href
  );
  const candidates = [
    { uri: "viking://user/default/peers/demo/memories/a.md", category: "preferences", level: 2, score: 0.7, _peerScoped: true, summary: "Use gh pr merge --auto --squash." },
    { uri: "viking://user/default/memories/b.md", category: "entities", level: 2, score: 0.9, summary: "Unrelated global note." },
  ];
  const direct = formatRelevantMemories(pickMemories(candidates, 4, "pr merge preference", "demo"), 600, 2500);
  const harness = formatOpenVikingWithProdHook({
    candidates,
    query: "pr merge preference",
    peerId: "demo",
    limit: 4,
    itemMaxChars: 600,
    totalMaxChars: 2500,
    pickMemories,
    formatRelevantMemories,
  });
  assert.equal(harness.formatted, direct);

  // Bilingual synonym-group anchor check
  const anchorTask = {
    memory_needed: true,
    rubric_anchors: [{ id: "a1", required_terms: [["cortex-md"], ["私有", "private"]] }],
  };
  assert.equal(evaluateAnchorSupport(anchorTask, "cortex-md is a private repo").overall, "full");
  assert.equal(evaluateAnchorSupport(anchorTask, "cortex-md 为私有仓库").overall, "full");
  assert.equal(evaluateAnchorSupport(anchorTask, "cortex-md only").overall, "partial");

  assert.ok(countTokensTiktoken("Hello world!") >= 2);
});
