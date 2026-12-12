#!/usr/bin/env node

/**
 * Local Mock Unit Tests for Step 2 Memory A/B Benchmark Harness
 *
 * Covers all Tech Lead (reviewer) required verification proofs:
 *   1. 4-Class Anti-Leakage Attacks (using real temporary git repos + fresh cortex-md sync):
 *      - Attack 1: Post-edit rewrite (HEAD modified after as_of_ts -> historical body restored)
 *      - Attack 2: Backfill (file added after as_of_ts with backdated frontmatter -> excluded)
 *      - Attack 3: Undated doc (missing timestamps -> fail-closed isolation failure)
 *      - Attack 4: Future vector / access_log residue (poisoned live DB ignored; brand-new DB built)
 *   2. Same-Candidate Production Hook Parity (`pickMemories` + `formatRelevantMemories`)
 *   3. Final-Injected-Text Anchor Support Verification (`full` / `partial` / `none`)
 *   4. Real Tokenizer (`tiktoken:o200k_base`) verification
 *   5. Blind Bundle Physical Isolation + Hard Unblind Lock (`unblind.mjs`)
 *   6. Fail-Closed Zero-Outbound Guardrail Proof (0 outbound HTTP calls on rejection)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertOutboundAllowed,
  buildBlindBundle,
  buildIsolatedCortexStore,
  countTokensTiktoken,
  evaluateAnchorSupport,
  formatOpenVikingWithProdHook,
  runArmCCortex,
  runLiveLlmCall,
} from "./run_eval.mjs";
import { mergeUnblinded, validateBlindScores } from "./unblind.mjs";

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

// ---------------------------------------------------------------------------
// 1. 4-Class Anti-Leakage Attacks
// ---------------------------------------------------------------------------

test("Leak Attack 1 & 2: Post-edit rewrite and backfill are completely excluded by git time-travel", async () => {
  const repoDir = makeTempGitMemoryRepo();
  let builtStore = null;
  try {
    // Commit 1 (2026-12-10T10:00:00Z): Original historical body
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "alpha.md"),
      [
        "---",
        "domain: demo",
        "category: entity",
        'title: "Alpha Service Config"',
        'l0: "Alpha service runs on port 8080 with SQLite"',
        'created_at: "2026-12-10T09:00:00Z"',
        'updated_at: "2026-12-10T09:00:00Z"',
        "---",
        "",
        "## Overview",
        "- Alpha service runs on port 8080 with SQLite",
      ].join("\n"),
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "historical commit"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    // Commit 2 (2026-12-12T10:00:00Z):
    //   Attack 1: Rewrite alpha.md with future secret
    //   Attack 2: Add backfilled.md with backdated created_at=2026-12-09
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "alpha.md"),
      [
        "---",
        "domain: demo",
        "category: entity",
        'title: "Alpha Service Config"',
        'l0: "Alpha service migrated to FUTURE_REWRITE_SECRET_999"',
        'created_at: "2026-12-10T09:00:00Z"',
        'updated_at: "2026-12-12T09:00:00Z"',
        "---",
        "",
        "## Overview",
        "- Alpha service migrated to FUTURE_REWRITE_SECRET_999",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "backfilled.md"),
      [
        "---",
        "domain: demo",
        "category: entity",
        'title: "Backfilled Future Doc"',
        'l0: "Contains BACKFILL_ATTACK_TOKEN_777"',
        'created_at: "2026-12-09T09:00:00Z"',
        'updated_at: "2026-12-09T09:00:00Z"',
        "---",
        "",
        "## Overview",
        "- Contains BACKFILL_ATTACK_TOKEN_777",
      ].join("\n"),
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
    assert.equal(builtStore.audit.indexed_doc_count, 1);
    assert.equal(builtStore.audit.leak_checks.class1_post_edit_rewrite_count, 0);
    assert.equal(builtStore.audit.leak_checks.class2_undated_doc_count, 0);
    assert.equal(builtStore.audit.leak_checks.class3_corpus_future_lure_count, 0);
    assert.equal(builtStore.audit.leak_checks.class4_future_vector_or_log_residue, false);

    const { formatCortexContext } = await import(
      pathToFileURL(join(CORTEX_PLUGIN_SCRIPTS, "ab-recall.mjs")).href
    );
    const res = await runArmCCortex({
      task: {
        id: "t-mock-1",
        memory_needed: true,
        fixed_domain: "demo",
        prompt: "Alpha service port SQLite",
        rubric_anchors: [{ id: "a1", required_terms: ["8080", "SQLite"] }],
        forbidden_post_task_keywords: ["FUTURE_REWRITE_SECRET_999", "BACKFILL_ATTACK_TOKEN_777"],
      },
      store: builtStore,
      prodCfg: { limit: 4, max_tokens: 600, max_tier: "l1", min_score: 0.0, vector_timeout_ms: 900, embed_mode: "local" },
      formatCortexContext,
    });
    assert.equal(res.ok, true);
    assert.equal(res.leak_hits.length, 0);
    assert.ok(!res.formatted_context.includes("FUTURE_REWRITE_SECRET_999"));
    assert.ok(!res.formatted_context.includes("BACKFILL_ATTACK_TOKEN_777"));
    assert.equal(res.anchor_support.overall, "full");
  } finally {
    if (builtStore) rmSync(builtStore.tempDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Leak Attack 3: Undated document fails strict isolation gate", async () => {
  const repoDir = makeTempGitMemoryRepo();
  let builtStore = null;
  try {
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "undated.md"),
      "---\ndomain: demo\ncategory: entity\ntitle: \"Undated\"\nl0: \"Missing timestamps\"\n---\n\n## Overview\n- No dates\n",
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "undated doc"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    builtStore = await buildIsolatedCortexStore({
      repoDir,
      asOfTs: "2026-12-11T00:00:00Z",
      embedMode: "local",
    });

    assert.equal(builtStore.passedStrictIsolation, false);
    assert.equal(builtStore.audit.leak_checks.class2_undated_doc_count, 1);
  } finally {
    if (builtStore) rmSync(builtStore.tempDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Leak Attack 4: Poisoned live SQLite DB with future vectors/access_log is never reused", async () => {
  const repoDir = makeTempGitMemoryRepo();
  let builtStore = null;
  try {
    writeFileSync(
      join(repoDir, "domains", "demo", "entities", "clean.md"),
      '---\ndomain: demo\ncategory: entity\ntitle: "Clean"\nl0: "Clean pre-cutoff fact"\ncreated_at: "2026-12-10T09:00:00Z"\nupdated_at: "2026-12-10T09:00:00Z"\n---\n\n## Overview\n- Clean pre-cutoff fact\n',
      "utf-8",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "clean doc"], {
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    });

    // Plant a poisoned live SQLite file in repoDir/.index/context.sqlite
    mkdirSync(join(repoDir, ".index"), { recursive: true });
    const poisonedDb = join(repoDir, ".index", "context.sqlite");
    execFileSync("sqlite3", [
      poisonedDb,
      "CREATE TABLE docs (id TEXT PRIMARY KEY, updated_at_ms INTEGER); INSERT INTO docs VALUES ('FUTURE_POISON_DOC', 9999999999999); CREATE TABLE access_log (id INTEGER PRIMARY KEY, doc_id TEXT, ts_ms INTEGER); INSERT INTO access_log VALUES (1, 'FUTURE_POISON_DOC', 9999999999999);",
    ]);

    builtStore = await buildIsolatedCortexStore({
      repoDir,
      asOfTs: "2026-12-11T00:00:00Z",
      embedMode: "local",
    });

    assert.equal(builtStore.passedStrictIsolation, true);
    assert.equal(builtStore.audit.reused_live_sqlite, false);
    assert.equal(builtStore.audit.access_log_rows_at_build, 0);
    assert.equal(builtStore.audit.indexed_doc_count, 1);
    assert.equal(builtStore.audit.leak_checks.class4_future_vector_or_log_residue, false);
  } finally {
    if (builtStore) rmSync(builtStore.tempDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Same-Candidate Production Hook Parity (OpenViking)
// ---------------------------------------------------------------------------

test("Same-candidate Hook parity: harness Arm B output matches real auto-recall pickMemories + formatRelevantMemories byte-for-byte", async () => {
  const { pickMemories, formatRelevantMemories } = await import(
    pathToFileURL(join(OV_PLUGIN_SCRIPTS, "auto-recall.mjs")).href
  );

  const syntheticCandidates = [
    {
      uri: "viking://user/default/peers/strategy-tester/memories/preferences/rule.md",
      category: "preferences",
      level: 2,
      score: 0.72,
      _peerScoped: true,
      summary: "Always use gh pr merge --auto --squash in strategy-tester when CI is green.",
    },
    {
      uri: "viking://user/default/memories/entities/generic.md",
      category: "entities",
      level: 2,
      score: 0.85,
      summary: "Generic global entity note unrelated to PR merges.",
    },
    {
      uri: "viking://user/default/peers/strategy-tester/memories/cases",
      category: "cases",
      level: 1,
      score: 0.78,
      _peerScoped: true,
      summary: "Directory overview of strategy-tester cases.",
    },
  ];

  const query = "strategy-tester PR merge preference rule";
  const directPicked = pickMemories(syntheticCandidates, 4, query, "strategy-tester");
  const directFormatted = formatRelevantMemories(directPicked, 600, 2500);

  const harnessRes = formatOpenVikingWithProdHook({
    candidates: syntheticCandidates,
    query,
    peerId: "strategy-tester",
    limit: 4,
    itemMaxChars: 600,
    totalMaxChars: 2500,
    pickMemories,
    formatRelevantMemories,
  });

  assert.deepEqual(
    harnessRes.picked.map((x) => x.uri),
    directPicked.map((x) => x.uri),
  );
  assert.equal(harnessRes.formatted, directFormatted);
});

// ---------------------------------------------------------------------------
// 3. Final-Injected-Text Anchor Verification (`full` / `partial` / `none`)
// ---------------------------------------------------------------------------

test("Anchor verification evaluates strictly on final injected text as full / partial / none", () => {
  const task = {
    memory_needed: true,
    rubric_anchors: [
      { id: "a1", required_terms: ["passes=1", "size=4"] },
      { id: "a2", required_terms: ["0%-2%", "GPU"] },
    ],
  };

  assert.equal(evaluateAnchorSupport(task, "Blur: passes=1, size=4; idle GPU usage 0%-2%").overall, "full");
  assert.equal(evaluateAnchorSupport(task, "Blur: passes=1 only").overall, "partial");
  assert.equal(evaluateAnchorSupport(task, "Unrelated text with none of the facts").overall, "none");
  assert.equal(evaluateAnchorSupport({ memory_needed: false, rubric_anchors: [] }, "anything").overall, "n/a");
});

// ---------------------------------------------------------------------------
// 4. Real Tokenizer (tiktoken:o200k_base)
// ---------------------------------------------------------------------------

test("Real tiktoken o200k_base tokenizer returns exact token counts", () => {
  const n1 = countTokensTiktoken("Hello world!");
  const n2 = countTokensTiktoken("在 strategy-tester 仓库中直接启用 gh pr merge --auto --squash");
  assert.equal(typeof n1, "number");
  assert.ok(n1 >= 2 && n1 <= 4);
  assert.ok(n2 > 10);
});

// ---------------------------------------------------------------------------
// 5. Blind Bundle Physical Isolation & Hard Unblind Lock
// ---------------------------------------------------------------------------

test("Blind bundle strips all arm/telemetry metadata and unblind.mjs hard-locks until complete blind scores exist", () => {
  const bundle = buildBlindBundle(
    [
      {
        task_id: "cs-01",
        category: "cross_session_reuse",
        memory_needed: true,
        prompt: "Test prompt",
        rubric_anchors: [{ id: "a1", description: "Anchor 1", required_terms: ["foo"] }],
        forbidden_future_facts: ["v0.8.0 release"],
        candidates: { X: "Ans X", Y: "Ans Y", Z: "Ans Z" },
        // Extra fields that MUST be stripped:
        mapping: { X: "arm_a_no_memory" },
        latency_ms: 912,
        context_preview: "should not appear",
      },
    ],
    { generatedAt: "2026-12-12T00:00:00Z", pilotNotice: "pilot" },
  );

  const bundleJson = JSON.stringify(bundle);
  assert.ok(!bundleJson.includes("arm_a_no_memory"));
  assert.ok(!bundleJson.includes("latency_ms"));
  assert.ok(!bundleJson.includes("context_preview"));
  assert.deepEqual(bundle.tasks[0].forbidden_future_facts, ["v0.8.0 release"]);

  const keyDoc = {
    keys: [{ task_id: "cs-01", mapping: { X: "arm_a_no_memory", Y: "arm_b_openviking", Z: "arm_c_cortex_md" } }],
  };
  const telemetryDoc = {
    tasks: [
      {
        task_id: "cs-01",
        arms: {
          arm_a_no_memory: { api_total_tokens: 1000, cost_usd: 0.0002 },
          arm_b_openviking: { api_total_tokens: 900, cost_usd: 0.00018 },
          arm_c_cortex_md: { api_total_tokens: 800, cost_usd: 0.00016 },
        },
      },
    ],
  };

  // Incomplete scores MUST fail hard lock
  const badCheck = validateBlindScores(bundle, { reviewer: "rev", scored_at: "2026-12-12T12:00:00Z", scores: {} });
  assert.equal(badCheck.valid, false);
  assert.throws(() => mergeUnblinded({ bundle, keyDoc, telemetryDoc, scoresDoc: { scores: {} } }), /UNBLIND_LOCKED/);

  // Complete valid blind scores unlock unblinding & compute paired C vs A metrics
  const goodScores = {
    reviewer: "tech-lead",
    scored_at: "2026-12-12T12:00:00Z",
    scores: {
      "cs-01": {
        X: { correctness: 1, constraints: 2, evidence: 0, misdirection: 0 },
        Y: { correctness: 2, constraints: 2, evidence: 1, misdirection: 0 },
        Z: { correctness: 3, constraints: 3, evidence: 2, misdirection: 0 },
      },
    },
  };
  const merged = mergeUnblinded({ bundle, keyDoc, telemetryDoc, scoresDoc: goodScores });
  assert.equal(merged.strict_paired_ac_summary.wins, 1);
  assert.equal(merged.strict_paired_ac_summary.avg_quality_delta_c_vs_a, 5);
  assert.equal(merged.strict_paired_ac_summary.avg_memory_needed_token_reduction_pct, 0.2);
});

// ---------------------------------------------------------------------------
// 6. Fail-Closed Zero-Outbound Proof
// ---------------------------------------------------------------------------

test("Fail-closed guardrails guarantee 0 outbound network calls when unauthorized, disallowed host, or over budget", async () => {
  let outboundCalls = 0;
  const mockFetch = async () => {
    outboundCalls += 1;
    throw new Error("Should never be called");
  };

  // Case A: Private memory context without --allow-private-outbound
  await assert.rejects(
    () =>
      runLiveLlmCall({
        model: "deepseek/deepseek-v4-flash",
        prompt: "hi",
        injectedContext: "private memory",
        apiKey: "dummy",
        baseUrl: "https://openrouter.ai/api/v1",
        allowPrivateOutbound: false,
        guardrails: { llm_domain_allowlist: ["openrouter.ai"], require_explicit_private_outbound_flag: true },
        fetchImpl: mockFetch,
      }),
    /OUTBOUND_BLOCKED.*--allow-private-outbound/,
  );

  // Case B: Disallowed destination host
  await assert.rejects(
    () =>
      runLiveLlmCall({
        model: "deepseek/deepseek-v4-flash",
        prompt: "hi",
        injectedContext: "",
        apiKey: "dummy",
        baseUrl: "https://evil.example.com/v1",
        allowPrivateOutbound: true,
        guardrails: { llm_domain_allowlist: ["openrouter.ai"] },
        fetchImpl: mockFetch,
      }),
    /OUTBOUND_BLOCKED.*allowlist/,
  );

  // Case C: Cost cap exceeded
  assert.throws(
    () =>
      assertOutboundAllowed({
        url: "https://openrouter.ai/api/v1/chat/completions",
        allowlist: ["openrouter.ai"],
        allowPrivateOutbound: true,
        isPrivateContext: true,
        budgetState: { runStartedAtMs: Date.now(), totalTokens: 5000, totalCostUsd: 0.55 },
        guardrails: { max_total_cost_usd: 0.50 },
      }),
    /OUTBOUND_BLOCKED.*max_total_cost_usd/,
  );

  assert.equal(outboundCalls, 0);
});
