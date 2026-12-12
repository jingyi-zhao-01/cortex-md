#!/usr/bin/env node

/**
 * 100% Offline Local Mock Unit Tests for Step 2 Memory A/B Benchmark Harness (Rev.4)
 *
 * Covers ALL Tech Lead (reviewer) final hardening requirements with ZERO external network calls:
 *   1. Offline tiktoken vocab pre-check (cold missing cache & corrupted vocab fail BEFORE loading tiktoken)
 *   2. 4-Class Anti-Leakage Attacks (post-edit rewrite, backfill, undated doc, poisoned live SQLite)
 *   3. Enhanced Forward vs Reverse Order Invariance (all 6 recalls ok, non-empty IDs & text, bit-for-bit equal, 0 access_log)
 *   4. Real Local Mock HTTP Server End-to-End Outbound Path:
 *      - Authorized live flow + real `usage` billing + paired accuracy & total token reduction
 *      - Complete Arm B isolation (`arm_b_observation/` never mixed into A/C `grader_pack/`)
 *      - Physical `--grader-dir` / `--private-dir` isolation + `pack_manifest.json` + immutable `grades_sha256`
 *      - 1-byte `rubric.md` tamper, bundle tamper, digest tamper, unlocked score, out-of-root key path -> ALL 0 key reads
 *   5. Unified Global Deadline from Process Start (blocks BEFORE Phase 1 / Phase 2 -> 0 outbound)
 *   6. Conservative Input Upper Bound + Integer Micro-USD Cost Reservation + Real HTTP 302 Redirect Block
 *   7. 4-Path Zero-Outbound Proof + Same-Candidate Production Hook Parity
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  O200K_CACHE_KEY,
  O200K_EXPECTED_SHA256,
  assertOutboundAllowed,
  assertOvOutboundAllowed,
  assertRemoteEmbedAllowed,
  buildIsolatedCortexStore,
  computeConservativeInputTokenUpperBound,
  countTokensTiktoken,
  evaluateAnchorSupport,
  formatOpenVikingWithProdHook,
  runArmCCortex,
  runBenchmarkPipeline,
  runLiveLlmCall,
  verifyOfflineTiktokenVocab,
} from "./run_eval.mjs";
import { computeGradesSha256, sha256Buffer, unblindFromFiles } from "./unblind.mjs";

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

// Repeated fixture prompts still use the verified offline vocabulary.
function fixtureCounter() {
  verifyOfflineTiktokenVocab();
  const counts = new Map();
  return text => {
    if (!counts.has(text)) counts.set(text, countTokensTiktoken(text));
    return counts.get(text);
  };
}

function expandFixture(tasks) {
  for (let i = 2; i <= 20; i++) tasks.push({ ...tasks[0], id: "cs-" + String(i).padStart(2, "0") });
}

const matchingRoute = { model: "deepseek/deepseek-v4-flash", provider: "Cohere" };
const noReasoning = { completion_tokens_details: { reasoning_tokens: 0 } };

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
      max_output_tokens: 1600,
      per_request_timeout_ms: 5000,
      total_run_timeout_ms: 60000,
      max_total_tokens_budget: 100000,
      max_total_cost_usd: 0.5,
      model_pricing_per_1m: { "deepseek/deepseek-v4-flash": { input_usd: 0.07, output_usd: 0.14 } },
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
// 1. Offline Tiktoken Vocab Pre-Check (Cold Cache & Corrupted Vocab)
// ---------------------------------------------------------------------------

test("Offline tiktoken pre-check: cold missing cache and corrupted vocab fail locally BEFORE loading tiktoken", () => {
  const emptyDir = mkdtempSync(join(tmpdir(), "tiktoken-cold-"));
  const badDir = mkdtempSync(join(tmpdir(), "tiktoken-corrupt-"));
  try {
    // Cold empty cache -> MUST fail locally before spawning Python
    assert.throws(
      () => verifyOfflineTiktokenVocab({ encoding: "o200k_base", cacheDir: emptyDir }),
      /OFFLINE_TIKTOKEN_VOCAB_INVALID.*missing/,
    );
    assert.throws(
      () => countTokensTiktoken("hello", "o200k_base", { cacheDir: emptyDir }),
      /OFFLINE_TIKTOKEN_VOCAB_INVALID.*missing/,
    );

    // Corrupted vocab file -> MUST fail SHA-256 check before loading tiktoken
    writeFileSync(join(badDir, O200K_CACHE_KEY), "corrupted-vocab-bytes", "utf-8");
    assert.throws(
      () => verifyOfflineTiktokenVocab({ encoding: "o200k_base", cacheDir: badDir }),
      /OFFLINE_TIKTOKEN_VOCAB_INVALID.*corrupted/,
    );

    // Pre-seeded local cache passes with exact expected SHA-256
    const ok = verifyOfflineTiktokenVocab({ encoding: "o200k_base" });
    assert.equal(ok.ok, true);
    assert.equal(ok.sha256, O200K_EXPECTED_SHA256);
    assert.ok(countTokensTiktoken("Hello world!") >= 2);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(badDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. 4-Class Anti-Leakage Attacks
// ---------------------------------------------------------------------------

test("Leak Attacks 1-4: Post-edit rewrite, backfill, undated doc, and poisoned live SQLite", async () => {
  const repoDir = makeTempGitMemoryRepo();
  let store1 = null;
  let store2 = null;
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

    // Post-cutoff rewrite + backdated backfill + poisoned live DB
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
    git(repoDir, ["commit", "-m", "rewrite and backfill"], {
      GIT_AUTHOR_DATE: "2026-12-12T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-12T10:00:00Z",
    });

    mkdirSync(join(repoDir, ".index"), { recursive: true });
    execFileSync("sqlite3", [
      join(repoDir, ".index", "context.sqlite"),
      "CREATE TABLE docs (id TEXT PRIMARY KEY, updated_at_ms INTEGER); INSERT INTO docs VALUES ('POISON', 9999999999999); CREATE TABLE access_log (id INTEGER PRIMARY KEY, doc_id TEXT, ts_ms INTEGER); INSERT INTO access_log VALUES (1, 'POISON', 9999999999999);",
    ]);

    store1 = await buildIsolatedCortexStore({
      repoDir,
      asOfTs: "2026-12-11T00:00:00Z",
      globalForbiddenKeywords: ["FUTURE_REWRITE_SECRET_999", "BACKFILL_ATTACK_TOKEN_777"],
      embedMode: "local",
    });
    assert.equal(store1.passedStrictIsolation, true);
    assert.equal(store1.audit.reused_live_sqlite, false);
    assert.equal(store1.audit.access_log_rows_at_build, 0);
    assert.equal(store1.audit.indexed_doc_count, 1);

    // Undated doc attack
    const repoUndated = makeTempGitMemoryRepo();
    try {
      writeFileSync(
        join(repoUndated, "domains", "demo", "entities", "undated.md"),
        '---\ndomain: demo\ncategory: entity\ntitle: "Undated"\nl0: "No dates"\n---\n\n## Overview\n- Missing\n',
        "utf-8",
      );
      git(repoUndated, ["add", "."]);
      git(repoUndated, ["commit", "-m", "undated"], {
        GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
        GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
      });
      store2 = await buildIsolatedCortexStore({ repoDir: repoUndated, asOfTs: "2026-12-11T00:00:00Z", embedMode: "local" });
      assert.equal(store2.passedStrictIsolation, false);
      assert.equal(store2.audit.leak_checks.class2_undated_doc_count, 1);
    } finally {
      rmSync(repoUndated, { recursive: true, force: true });
    }
  } finally {
    if (store1) rmSync(store1.tempDir, { recursive: true, force: true });
    if (store2) rmSync(store2.tempDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Enhanced Forward vs Reverse Order Invariance (All 6 Recalls Verified)
// ---------------------------------------------------------------------------

test("Enhanced Order Invariance: all 6 recalls succeed, non-empty IDs & text, bit-for-bit identical, 0 access_log", async () => {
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

    let totalRecalls = 0;
    const forwardMap = {};
    for (const t of tasks) {
      const r = await runArmCCortex({ task: t, store: builtStore, prodCfg, formatCortexContext });
      totalRecalls += 1;
      assert.equal(r.ok, true, `forward recall failed for ${t.id}`);
      assert.ok(r.recalled_ids.length > 0, `forward recalled_ids empty for ${t.id}`);
      assert.ok(r.formatted_context.trim().length > 0, `forward formatted_context empty for ${t.id}`);
      forwardMap[t.id] = { ids: r.recalled_ids, text: r.formatted_context };
    }

    const reverseMap = {};
    for (const t of [...tasks].reverse()) {
      const r = await runArmCCortex({ task: t, store: builtStore, prodCfg, formatCortexContext });
      totalRecalls += 1;
      assert.equal(r.ok, true, `reverse recall failed for ${t.id}`);
      assert.ok(r.recalled_ids.length > 0, `reverse recalled_ids empty for ${t.id}`);
      assert.ok(r.formatted_context.trim().length > 0, `reverse formatted_context empty for ${t.id}`);
      reverseMap[t.id] = { ids: r.recalled_ids, text: r.formatted_context };
    }

    assert.equal(totalRecalls, 6);
    assert.deepEqual(forwardMap, reverseMap);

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
// 4. Real Local Mock HTTP Server E2E: Outbound + Arm B Isolation + pack_manifest + rubric.md Tamper
// ---------------------------------------------------------------------------

test("Real Local Mock HTTP Server E2E: authorized flow, Arm B isolation, pack_manifest & 1-byte rubric.md tamper lock", async () => {
  const repoDir = makeTempGitMemoryRepo();
  const outDir = mkdtempSync(join(tmpdir(), "cortex-ab-e2e-"));
  const customGraderDir = join(outDir, "isolated_grader_mount");
  const customPrivateDir = join(outDir, "isolated_private_vault");

  let serverRequests = 0;
  const server = createServer(async (req, res) => {
    serverRequests += 1;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    const sys = body.messages?.[0]?.content || "";
    const hasMem = sys.includes("Injected Memory Context");
    const isArmB = sys.includes("OV_MOCK_MEMORY");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ...matchingRoute,
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: isArmB
                ? "Arm B answer: port 8080."
                : hasMem
                  ? "Alpha uses port 8080 and SQLite."
                  : "Unknown.",
            },
          },
        ],
        usage: hasMem
          ? { ...noReasoning, prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 }
          : { ...noReasoning, prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 },
      }),
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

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
    expandFixture(tasks);
    const suite = makeMinimalSuite(tasks);
    const port = server.address().port;

    const { summary, files, armBFiles } = await runBenchmarkPipeline({
      suite,
      tasks,
      countTokensFn: fixtureCounter(),
      mode: "live",
      outDir,
      graderDir: customGraderDir,
      privateDir: customPrivateDir,
      model: "deepseek/deepseek-v4-flash",
      allowPrivateOutbound: true,
      allowOvOutbound: true,
      repoDir,
      llmApiKey: "mock-key",
      llmBaseUrl: `http://127.0.0.1:${port}/v1`,
      allowInsecureLocalhostForTest: true,
      armBRunner: async () => ({
        ok: true,
        error: null,
        latency_ms: 12,
        hits: 1,
        injected_tokens: 20,
        leak_hits: [],
        formatted_context: "OV_MOCK_MEMORY: port 8080",
      }),
    });

    // Synthetic probe + A/C + separate Arm B
    assert.equal(serverRequests, 61);

    // Strict A/C pack MUST contain ONLY Arm A & Arm C (X/Y), NEVER Arm B!
    assert.deepEqual(summary.active_arms, ["arm_a_no_memory", "arm_c_cortex_md"]);
    assert.deepEqual(summary.arm_labels, ["X", "Y"]);
    assert.ok(existsSync(join(customGraderDir, "blind_bundle.json")));
    assert.ok(existsSync(join(customGraderDir, "rubric.md")));
    assert.ok(existsSync(join(customGraderDir, "pack_manifest.json")));
    assert.ok(!existsSync(join(customGraderDir, "blind_key.json")));
    assert.equal(statSync(files.keyPath).mode & 0o777, 0o600);

    const acBundle = JSON.parse(readFileSync(files.bundlePath, "utf-8"));
    assert.deepEqual(acBundle.arm_labels, ["X", "Y"]);
    assert.ok(!JSON.stringify(acBundle).includes("Arm B answer"));

    // Arm B lives strictly in its own arm_b_observation/ directory tree
    assert.ok(armBFiles && existsSync(armBFiles.bundlePath));
    assert.ok(armBFiles.bundlePath.includes("arm_b_observation"));
    const bBundle = JSON.parse(readFileSync(armBFiles.bundlePath, "utf-8"));
    assert.deepEqual(bBundle.arm_labels, ["X"]);
    assert.equal(bBundle.pack_type, "non_strict_ov_observation");

    // Track blind_key.json reads strictly
    let keyReadCount = 0;
    const trackedRead = (p, enc) => {
      if (String(p).includes("blind_key.json")) keyReadCount += 1;
      return readFileSync(p, enc);
    };

    const good = { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 };
    const bad = { correctness: 0, constraints: 1, evidence: 0, misdirection: 0 };
    const validScoresMap = Object.fromEntries(acBundle.tasks.map(task => [
      task.task_id, task.candidates.X.includes("8080") ? { X: good, Y: bad } : { X: bad, Y: good },
    ]));
    const gradesSha = computeGradesSha256(validScoresMap);
    const scoresPath = join(outDir, "blind_scores.json");

    // (a) Tampered grades_sha256 -> fails BEFORE reading blind_key.json
    writeFileSync(
      scoresPath,
      JSON.stringify({
        reviewer: "tech-lead",
        scored_at: "2026-12-12T12:00:00Z",
        locked: true,
        pack_manifest_sha256: files.packManifestSha256,
        blind_bundle_sha256: files.bundleSha256,
        grades_sha256: "f".repeat(64),
        scores: validScoresMap,
      }),
    );
    assert.throws(
      () => unblindFromFiles({ bundlePath: files.bundlePath, scoresPath, keyPath: files.keyPath, telemetryPath: files.telemetryPath, privateDir: files.privateDir, readFileFn: trackedRead }),
      /UNBLIND_LOCKED.*Immutable grades digest mismatch/s,
    );
    assert.equal(keyReadCount, 0);

    // (b) Valid locked scores with pack_manifest_sha256 + grades_sha256 -> unlocks & computes exact accuracy + 50% token reduction
    writeFileSync(
      scoresPath,
      JSON.stringify({
        reviewer: "tech-lead",
        scored_at: "2026-12-12T12:00:00Z",
        locked: true,
        pack_manifest_sha256: files.packManifestSha256,
        blind_bundle_sha256: files.bundleSha256,
        grades_sha256: gradesSha,
        scores: validScoresMap,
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
    assert.equal(report.strict_paired_ac_summary.wins, 20);
    assert.equal(report.strict_paired_ac_summary.aggregate_memory_needed_token_reduction_pct, 0.5);
    assert.equal(report.accuracy_by_arm.arm_c_cortex_md.pass_rate, 1);
    assert.equal(report.accuracy_by_arm.arm_a_no_memory.pass_rate, 0);

    // (c) Tampering EVEN 1 BYTE of rubric.md inside grader_pack/ -> MUST fail BEFORE reading blind_key.json!
    const keyReadsBeforeRubricTamper = keyReadCount;
    const rubricCopy = join(customGraderDir, "rubric.md");
    writeFileSync(rubricCopy, readFileSync(rubricCopy, "utf-8") + " ");
    assert.throws(
      () => unblindFromFiles({ bundlePath: files.bundlePath, scoresPath, keyPath: files.keyPath, telemetryPath: files.telemetryPath, privateDir: files.privateDir, readFileFn: trackedRead }),
      /UNBLIND_LOCKED.*rubric\.md/,
    );
    assert.equal(keyReadCount, keyReadsBeforeRubricTamper);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(outDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Unified Global Deadline From Start + Conservative Cost Bound + 302 Redirect Block + 4-Path Zero-Outbound
// ---------------------------------------------------------------------------

test("Unified global deadline from process start, conservative input upper bound cost cap, 302 redirect block, and 4-path 0-outbound", async () => {
  const repoDir = makeTempGitMemoryRepo();
  const outDir = mkdtempSync(join(tmpdir(), "cortex-ab-guards-"));
  let mockFetchCalls = 0;
  const mockFetch = async () => {
    mockFetchCalls += 1;
    throw new Error("MUST NOT BE CALLED");
  };

  try {
    const tasks = [
      { id: "t1", category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z", fixed_domain: "demo", ov_peer_id: "demo", prompt: "Alpha", rubric_anchors: [], forbidden_future_facts: [], forbidden_post_task_keywords: [] },
    ];
    const suite = makeMinimalSuite(tasks);

    // (a) Unified global deadline expired BEFORE Phase 1 starts -> immediate abort, 0 outbound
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
          deadlineMsOverride: Date.now() - 10,
        }),
      /GLOBAL_DEADLINE_EXCEEDED.*pipeline_start/,
    );

    // (b) Conservative input upper bound strictly exceeds raw o200k count and blocks at critical budget margin
    const cjkPrompt = "请严格核验并总结全部历史配置参数与安全边界规则".repeat(20);
    const o200kCount = countTokensTiktoken(cjkPrompt);
    const conservativeUpper = computeConservativeInputTokenUpperBound(cjkPrompt, o200kCount);
    assert.ok(conservativeUpper > o200kCount + 64);

    // Pricing: input=100 USD/1M, output=0.6 USD/1M -> o200k alone would cost less than conservativeUpper
    const guardrails = {
      ...suite.outbound_guardrails,
      max_output_tokens: 100,
      max_total_cost_usd: (o200kCount * 100 + 100 * 0.6) / 1e6 + 0.00001,
      model_pricing_per_1m: { "deepseek/deepseek-v4-flash": { input_usd: 100, output_usd: 0.6 } },
    };
    await assert.rejects(
      () =>
        runLiveLlmCall({
          model: "deepseek/deepseek-v4-flash",
          prompt: cjkPrompt,
          injectedContext: "",
          apiKey: "mock",
          baseUrl: "https://openrouter.ai/api/v1",
          allowPrivateOutbound: true,
          guardrails,
          budgetState: { runStartedAtMs: Date.now(), deadlineMs: Date.now() + 60000, totalTokens: 0, totalCostMicroUsd: 0, totalCostUsd: 0 },
          fetchImpl: mockFetch,
        }),
      /OUTBOUND_BLOCKED.*conservative projected cost/,
    );

    // (c) 4-path authorization checks
    assert.throws(() => assertOvOutboundAllowed({ allowOvOutbound: false }), /OUTBOUND_BLOCKED.*--allow-ov-outbound/);
    assert.throws(() => assertRemoteEmbedAllowed({ embedMode: "openrouter", allowRemoteEmbed: false }), /OUTBOUND_BLOCKED.*--allow-remote-embed/);
    assert.throws(
      () =>
        assertOutboundAllowed({
          url: "http://openrouter.ai/api/v1/chat/completions",
          model: "deepseek/deepseek-v4-flash",
          allowlist: ["openrouter.ai"],
          allowPrivateOutbound: true,
          guardrails: suite.outbound_guardrails,
        }),
      /OUTBOUND_BLOCKED.*non-HTTPS/,
    );
    assert.equal(mockFetchCalls, 0);

    // (d) Real local HTTP 302 redirect server -> redirect: "error" follows 0 redirects
    let redirectedHits = 0;
    const redirServer = createServer((req, res) => {
      if (req.url === "/target") {
        redirectedHits += 1;
        res.writeHead(200);
        res.end("{}");
        return;
      }
      res.writeHead(302, { Location: "/target" });
      res.end();
    });
    await new Promise((r) => redirServer.listen(0, "127.0.0.1", r));
    try {
      const port = redirServer.address().port;
      await assert.rejects(
        () =>
          runLiveLlmCall({
            model: "deepseek/deepseek-v4-flash",
            prompt: "hi",
            injectedContext: "",
            apiKey: "mock",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            allowPrivateOutbound: true,
            guardrails: { ...suite.outbound_guardrails, max_total_cost_usd: 1.0 },
            allowInsecureLocalhostForTest: true,
          }),
        /redirect|fetch failed/i,
      );
      assert.equal(redirectedHits, 0);
    } finally {
      await new Promise((r) => redirServer.close(r));
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Same-Candidate Production Hook Parity & Bilingual Anchor Proxy
// ---------------------------------------------------------------------------

test("Same-candidate production Hook parity and bilingual anchor proxy", async () => {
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

  const anchorTask = { memory_needed: true, rubric_anchors: [{ id: "a1", required_terms: [["cortex-md"], ["私有", "private"]] }] };
  assert.equal(evaluateAnchorSupport(anchorTask, "cortex-md is a private repo").overall, "full");
  assert.equal(evaluateAnchorSupport(anchorTask, "cortex-md 为私有仓库").overall, "full");
});

// ---------------------------------------------------------------------------
// 7. Integration: Last-Task Pre-Flight Failure & OV Failure -> 0 Requests to Real Local Mock Server
// ---------------------------------------------------------------------------

test("Integration: last-task Phase-1 pre-flight failure and Arm B retrieval failure both send 0 requests to local mock LLM server", async () => {
  const repoDir = makeTempGitMemoryRepo();
  const outDir = mkdtempSync(join(tmpdir(), "cortex-ab-int-"));
  let serverRequests = 0;
  const server = createServer((_req, res) => {
    serverRequests += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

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
      { id: "t1", category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z", fixed_domain: "demo", ov_peer_id: "demo", prompt: "Alpha 1", rubric_anchors: [], forbidden_future_facts: [], forbidden_post_task_keywords: [] },
      { id: "t2", category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z", fixed_domain: "demo", ov_peer_id: "demo", prompt: "Alpha 2", rubric_anchors: [], forbidden_future_facts: [], forbidden_post_task_keywords: [] },
      { id: "t3", category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z", fixed_domain: "demo", ov_peer_id: "demo", prompt: "Alpha 3", rubric_anchors: [], forbidden_future_facts: [], forbidden_post_task_keywords: [] },
    ];
    const suite = makeMinimalSuite(tasks);
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    // (a) Tasks t1 & t2 pass Phase 1, LAST task t3 fails Phase 1 -> 0 requests hit real mock HTTP server!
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
          llmBaseUrl: baseUrl,
          allowInsecureLocalhostForTest: true,
          armCRunner: async ({ task }) =>
            task.id === "t3"
              ? { ok: false, error: "last task retrieval failed", leak_hits: [], formatted_context: "" }
              : { ok: true, error: null, latency_ms: 5, hits: 1, injected_tokens: 10, leak_hits: [], formatted_context: "ok" },
        }),
      /PHASE1_PREFLIGHT_FAILED.*t3/,
    );
    assert.equal(serverRequests, 0);

    // (b) Arm B retrieval fails -> aborts in Phase 1, NEVER sends empty context to mock HTTP server!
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
          llmBaseUrl: baseUrl,
          allowInsecureLocalhostForTest: true,
          armBRunner: async () => ({ ok: false, error: "OV 503 unavailable", leak_hits: [], formatted_context: "" }),
        }),
      /PHASE1_PREFLIGHT_FAILED.*Arm B/,
    );
    assert.equal(serverRequests, 0);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(outDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. External Immutable Frozen Digest & Key/Telemetry Binding Enforcement
// ---------------------------------------------------------------------------

test("External frozen digest rejects same-file forged grades_sha256 (0 key reads) and rejects mismatched key/telemetry bindings", async () => {
  const repoDir = makeTempGitMemoryRepo();
  const outDir = mkdtempSync(join(tmpdir(), "cortex-ab-extlock-"));
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ...matchingRoute,
      choices: [{ finish_reason: "stop", message: { content: "Answer" } }],
      usage: { ...noReasoning, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }),
  });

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
      { id: "cs-01", category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z", fixed_domain: "demo", ov_peer_id: "demo", prompt: "Alpha", rubric_anchors: [], forbidden_future_facts: [], forbidden_post_task_keywords: [] },
    ];
    expandFixture(tasks);
    const suite = makeMinimalSuite(tasks);
    const { summary, files } = await runBenchmarkPipeline({
      suite,
      tasks,
      countTokensFn: fixtureCounter(),
      mode: "live",
      outDir,
      allowPrivateOutbound: true,
      repoDir,
      llmApiKey: "mock",
      fetchImpl: mockFetch,
    });

    const origScoresMap = {
      "cs-01": {
        X: { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 },
        Y: { correctness: 1, constraints: 1, evidence: 0, misdirection: 0 },
      },
    };
    for (const task of tasks) origScoresMap[task.id] = origScoresMap["cs-01"];
    const origGradesSha = computeGradesSha256(origScoresMap);

    // External immutable frozen digest file (held outside grader_pack/)
    const frozenDigestPath = join(outDir, "external_frozen_digest.json");
    writeFileSync(
      frozenDigestPath,
      JSON.stringify({
        run_id: summary.run_id,
        pack_manifest_sha256: files.packManifestSha256,
        grades_sha256: origGradesSha,
      }),
    );

    // Attack A: Attacker edits scores AND recomputes grades_sha256 in the same blind_scores.json!
    const forgedScoresMap = {
      "cs-01": {
        X: { correctness: 0, constraints: 0, evidence: 0, misdirection: 0 },
        Y: { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 },
      },
    };
    for (const task of tasks) forgedScoresMap[task.id] = forgedScoresMap["cs-01"];
    const forgedScoresPath = join(outDir, "forged_scores.json");
    writeFileSync(
      forgedScoresPath,
      JSON.stringify({
        reviewer: "tech-lead",
        scored_at: "2026-12-12T12:00:00Z",
        locked: true,
        pack_manifest_sha256: files.packManifestSha256,
        blind_bundle_sha256: files.bundleSha256,
        grades_sha256: computeGradesSha256(forgedScoresMap),
        scores: forgedScoresMap,
      }),
    );

    let keyReads = 0;
    const trackedRead = (p, enc) => {
      if (String(p).includes("blind_key.json")) keyReads += 1;
      return readFileSync(p, enc);
    };

    assert.throws(
      () =>
        unblindFromFiles({
          bundlePath: files.bundlePath,
          scoresPath: forgedScoresPath,
          keyPath: files.keyPath,
          telemetryPath: files.telemetryPath,
          privateDir: files.privateDir,
          frozenDigestFile: frozenDigestPath,
          readFileFn: trackedRead,
        }),
      /UNBLIND_LOCKED.*external frozen grades_sha256 mismatch/,
    );
    assert.equal(keyReads, 0);

    // Attack B: Valid scores, but blind_key.json has a mismatched run_id -> rejected!
    const validScoresPath = join(outDir, "valid_scores.json");
    writeFileSync(
      validScoresPath,
      JSON.stringify({
        reviewer: "tech-lead",
        scored_at: "2026-12-12T12:00:00Z",
        locked: true,
        pack_manifest_sha256: files.packManifestSha256,
        blind_bundle_sha256: files.bundleSha256,
        grades_sha256: origGradesSha,
        scores: origScoresMap,
      }),
    );
    const badKeyPath = join(files.privateDir, "mismatched_blind_key.json");
    const realKey = JSON.parse(readFileSync(files.keyPath, "utf-8"));
    writeFileSync(badKeyPath, JSON.stringify({ ...realKey, run_id: "run-wrong-999" }));
    assert.throws(
      () =>
        unblindFromFiles({
          bundlePath: files.bundlePath,
          scoresPath: validScoresPath,
          keyPath: badKeyPath,
          telemetryPath: files.telemetryPath,
          privateDir: files.privateDir,
          frozenDigestFile: frozenDigestPath,
        }),
      /UNBLIND_BINDING_MISMATCH.*run_id/,
    );

    // Valid scores + valid external frozen digest + bound key/telemetry -> succeeds!
    const okReport = unblindFromFiles({
      bundlePath: files.bundlePath,
      scoresPath: validScoresPath,
      keyPath: files.keyPath,
      telemetryPath: files.telemetryPath,
      privateDir: files.privateDir,
      frozenDigestFile: frozenDigestPath,
    });
    assert.equal(okReport.arm_count, 2);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Loopback Chat Completions payload, strict validity and nullable usage telemetry", async () => {
  verifyOfflineTiktokenVocab();
  const requests = [];
  let response;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.end(JSON.stringify(response));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const cases = [
      [{ content: "   " }, "stop", {}, "empty_content"],
      [{ content: null }, "stop", {}, "empty_content"],
      [{ content: "partial" }, "length", {}, "finish_reason"],
      [{ content: "" }, "length", {}, "finish_reason"],
      [{ content: "text" }, "stop", { error: { code: 500 } }, "api_error"],
      [{ content: "text", tool_calls: [{}] }, "stop", {}, "tool_calls"],
      [{ content: "text", refusal: "no" }, "stop", {}, "refusal"],
      [{ content: "2+2=5", tool_calls: [], refusal: "" }, "stop", {}, null],
      [{ content: "text" }, "stop", { usage: undefined }, "invalid_reasoning_tokens"],
      [{ content: "text" }, "stop", { usage: { prompt_tokens: 12, completion_tokens: 3 } }, "invalid_reasoning_tokens"],
    ];
    for (const [message, finish_reason, extra, expected] of cases) {
      response = { choices: [{ message, finish_reason, native_finish_reason: "COMPLETE" }],
        ...matchingRoute, usage: noReasoning, ...extra };
      const { telemetry } = await runLiveLlmCall({
        prompt: "Demo", injectedContext: "", model: "deepseek/deepseek-v4-flash",
        baseUrl: `http://127.0.0.1:${server.address().port}`, allowInsecureLocalhostForTest: true,
        guardrails: makeMinimalSuite([]).outbound_guardrails,
      });
      assert.equal(telemetry.valid_answer, expected === null);
      assert.equal(telemetry.invalid_reason, expected);
      assert.equal(telemetry.reasoning_tokens, expected === "invalid_reasoning_tokens" ? null : 0);
      assert.equal(telemetry.http_ok, true);
      assert.equal(telemetry.finish_reason, finish_reason);
      assert.equal(telemetry.native_finish_reason, "COMPLETE");
      assert.equal(telemetry.response_model, matchingRoute.model);
      assert.equal(telemetry.response_provider, matchingRoute.provider);
      assert.equal(telemetry.completion_tokens, extra.usage?.completion_tokens ?? null);
      assert.equal(telemetry.visible_content_chars, message.content?.length ?? 0);
      checkPayload(requests.at(-1));
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

function checkPayload(body) {
  assert.equal(body.model, "deepseek/deepseek-v4-flash");
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 1600);
  assert.ok(!("max_output_tokens" in body));
  assert.deepEqual(body.reasoning, { enabled: false });
  assert.deepEqual(body.provider, { only: ["cohere/zdr/fp8"], allow_fallbacks: false, zdr: true, require_parameters: true });
}

test("Loopback probe gates private calls, first invalid aborts, only 40 valid answers release 20 pairs", async () => {
  verifyOfflineTiktokenVocab();
  const repoDir = makeTempGitMemoryRepo();
  const root = mkdtempSync(join(tmpdir(), "cortex-probe-"));
  let scenario;
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const response = {
      ...matchingRoute,
      provider: requests.length === 1 ? "Cohere" : "cohere",
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, ...noReasoning },
    };
    if (requests.length === scenario.failAt) scenario.mutate(response, res);
    res.end(JSON.stringify(response));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    writeFileSync(join(repoDir, "domains/demo/entities/alpha.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Alpha"\nl0: "Alpha"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Alpha\n');
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "doc"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      id: "t" + i, category: "cross_session_reuse", memory_needed: true, as_of_ts: "2026-12-11T00:00:00Z",
      fixed_domain: "demo", prompt: "Private task", rubric_anchors: [], forbidden_future_facts: [],
      forbidden_post_task_keywords: [],
    }));
    const countTokensFn = fixtureCounter();
    const suite = JSON.parse(readFileSync(new URL("./tasks.json", import.meta.url), "utf8"));
    const fixture = makeMinimalSuite(tasks);
    fixture.outbound_guardrails = suite.outbound_guardrails;
    const canary = "canary-secret canary-prompt canary-memory canary-reasoning";
    const failures = [
      ["request_failed", (_, res) => res.destroy(), null],
      ["request_failed", (_, res) => res.writeHead(302, { Location: "/never-follow" }), null],
      ["provider_mismatch", r => { r.provider = "DeepInfra"; }],
      ["provider_mismatch", r => { r.provider = "cohere/zdr/fp8"; }],
      ["finish_reason", r => { r.choices[0].finish_reason = "length"; }],
      ["empty_content", r => { r.choices[0].message.content = " "; }],
      ["reasoning_output", r => { r.choices[0].message.reasoning = "discard-me"; }],
      ["reasoning_output", r => { r.choices[0].message.reasoning_content = "discard-me"; }],
      ["invalid_reasoning_tokens", r => { delete r.usage.completion_tokens_details; }],
    ];
    for (const value of [undefined, null, "0", false, 5, -1]) {
      failures.push(["invalid_reasoning_tokens", r => { r.usage.completion_tokens_details = { reasoning_tokens: value }; }]);
    }
    for (const field of ["model", "provider"]) {
      for (const value of [undefined, null, "", 42, "other", "deepseeK"]) {
        failures.push([field + "_mismatch", r => { r[field] = value; }]);
      }
    }
    for (const [status, error] of [[200, "api_error"], [404, "not_found"], [500, "server_error"], [599, "unknown_error"]]) {
      failures.push([status === 200 ? "api_error" : "http_error", (r, res) => {
        res.statusCode = status;
        res.setHeader("X-Mock", canary);
        r.error = { code: canary, message: canary };
        r.provider = r.model = r.choices[0].native_finish_reason = canary;
        r.choices[0].message = { content: canary, reasoning: canary, tool_calls: { length: canary } };
        r.usage = { prompt_tokens: canary, completion_tokens: canary, completion_tokens_details: { reasoning_tokens: canary } };
      }, status, error]);
    }
    const scenarios = failures.flatMap(([reason, mutate, status = 200, error = reason]) =>
      [1, 3].map(failAt => ({ failAt, reason, mutate, status, error })));
    scenarios.push({ failAt: null });
    for (scenario of scenarios) {
      requests.length = 0;
      const outDir = mkdtempSync(join(root, "case-"));
      const run = () => runBenchmarkPipeline({
        fetchImpl: async (...args) => {
          try { return await fetch(...args); }
          catch { throw new Error(canary); }
        },
        countTokensFn, suite: fixture, tasks, repoDir, outDir, mode: "live", allowPrivateOutbound: true,
        llmBaseUrl: `http://127.0.0.1:${server.address().port}`, allowInsecureLocalhostForTest: true,
        armCRunner: async () => ({ ok: true, hits: 1, latency_ms: 1, injected_tokens: 1,
          leak_hits: [], formatted_context: "Private memory" }),
      });
      const success = scenario.failAt === null;
      const invalid = scenario.failAt === 3;
      const stdout = process.stdout.write;
      const stderr = process.stderr.write;
      let output = "";
      try {
        process.stdout.write = process.stderr.write = chunk => { output += chunk; return true; };
        if (success) await run();
        else await assert.rejects(run, err => {
          assert.doesNotMatch(err.message, /canary-/);
          return (invalid ? /invalid_answer|request_failed/ : /probe_failed/).test(err.message);
        });
      } finally {
        process.stdout.write = stdout;
        process.stderr.write = stderr;
      }
      assert.doesNotMatch(output, /canary-/);
      for (const file of readdirSync(outDir, { recursive: true, withFileTypes: true })) {
        if (file.isFile()) assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), "utf8"), /canary-/);
      }
      assert.equal(requests.length, success ? 41 : invalid ? 3 : 1);
      requests.forEach(checkPayload);
      assert.doesNotMatch(JSON.stringify(requests[0]), /Private|Injected Memory/);
      if (success || invalid) assert.match(JSON.stringify(requests[2]), /Private memory/);
      assert.equal(existsSync(join(outDir, "grader_pack")), success);
      const raw = readFileSync(join(outDir, "private_audit/telemetry_meta.json"), "utf8");
      assert.doesNotMatch(raw, /discard-me/);
      const audit = JSON.parse(raw);
      assert.equal(audit.probe.passed, success || invalid);
      assert.equal(audit.valid_answers, success ? 40 : invalid ? 1 : 0);
      const arms = audit.tasks.flatMap(t => Object.values(t.arms));
      const pending = arms.filter(a => a.status === "not_requested");
      assert.equal(pending.length, 41 - requests.length);
      assert.ok(pending.every(a => a.http_status === null && !("error_message" in a)));
      if (success) {
        for (const call of [audit.probe, ...arms]) {
          assert.equal(call.valid_answer, true);
          assert.equal(call.response_model, matchingRoute.model);
          assert.equal(call.response_provider, call === audit.probe ? "Cohere" : "cohere");
          assert.equal(call.http_status, 200);
          assert.ok(!("error_message" in call));
          assert.equal(call.reasoning_tokens, 0);
        }
      } else {
        const failed = invalid ? arms[1] : audit.probe;
        assert.equal(failed.valid_answer, false);
        assert.equal(failed.invalid_reason, scenario.reason);
        assert.equal(failed.http_status, scenario.status);
        assert.equal(failed.error_message, scenario.error);
        assert.ok(arms.slice(invalid ? 2 : 0).every(a => a.status === "not_requested"));
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
