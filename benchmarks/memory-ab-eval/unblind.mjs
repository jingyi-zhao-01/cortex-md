#!/usr/bin/env node

/**
 * Stage 2 — Full-Pack Manifest & Immutable Grades Hard-Locked Unblinder (`unblind.mjs`)
 *
 * Hard Security Lock (evaluated STRICTLY BEFORE opening `blind_key.json`):
 *   1. Key path confinement inside authorized `--private-dir` (no path traversal / symlink escape).
 *   2. Verifies `pack_manifest.json` SHA-256 === `scoresDoc.pack_manifest_sha256`.
 *   3. Re-hashes EVERY file listed in `pack_manifest.json` (`blind_bundle.json`, `rubric.md`, ...)
 *      on disk — tampering even 1 byte of `rubric.md` aborts with 0 reads of `blind_key.json`.
 *   4. Verifies `scoresDoc.locked === true`, `scoresDoc.blind_bundle_sha256`, and immutable
 *      `scoresDoc.grades_sha256 === computeGradesSha256(scoresDoc.scores)`.
 *   5. Verifies every task & candidate label (`X`, `X/Y`, or `X/Y/Z`) has valid integer scores.
 *   6. ONLY THEN reads `blind_key.json` and computes paired accuracy, win/tie/loss, and token reduction.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DIM_RANGES = {
  correctness: [0, 3],
  constraints: [0, 3],
  evidence: [0, 2],
  misdirection: [-2, 0],
};

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonicalize(value[k]);
    return out;
  }
  return value;
}

export function computeGradesSha256(scoresMap) {
  return sha256Buffer(Buffer.from(JSON.stringify(canonicalize(scoresMap || {})), "utf-8"));
}

export function getBundleLabels(bundle) {
  if (Array.isArray(bundle?.arm_labels) && bundle.arm_labels.length >= 1) return bundle.arm_labels;
  const first = bundle?.tasks?.[0]?.candidates;
  if (first && typeof first === "object") return Object.keys(first);
  return ["X", "Y"];
}

export function assertPathInsideDir(targetPath, allowedDir) {
  const normAllowed = existsSync(allowedDir) ? realpathSync(allowedDir) : resolve(allowedDir);
  const normTarget = existsSync(targetPath) ? realpathSync(targetPath) : resolve(targetPath);
  const prefix = normAllowed.endsWith(sep) ? normAllowed : normAllowed + sep;
  if (normTarget !== normAllowed && !normTarget.startsWith(prefix)) {
    throw new Error(
      `UNBLIND_PATH_DENIED: key path "${targetPath}" escapes authorized private directory "${allowedDir}"`,
    );
  }
}

export function verifyGraderPackManifest({ graderDir, readFileFn = readFileSync }) {
  const manifestPath = join(graderDir, "pack_manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`UNBLIND_LOCKED: missing pack_manifest.json in "${graderDir}"`);
  }
  const manifestBuf = readFileFn(manifestPath);
  const packManifestSha256 = sha256Buffer(manifestBuf);
  const manifest = JSON.parse(manifestBuf.toString("utf-8"));

  if (!manifest?.files || typeof manifest.files !== "object" || !manifest.files["blind_bundle.json"]) {
    throw new Error("UNBLIND_LOCKED: pack_manifest.json missing files['blind_bundle.json']");
  }

  for (const [relFile, expectedSha] of Object.entries(manifest.files)) {
    const fullPath = join(graderDir, relFile);
    assertPathInsideDir(fullPath, graderDir);
    if (!existsSync(fullPath)) {
      throw new Error(`UNBLIND_LOCKED: manifest file missing on disk: ${relFile}`);
    }
    const actualSha = sha256Buffer(readFileFn(fullPath));
    if (actualSha !== expectedSha) {
      throw new Error(
        `UNBLIND_LOCKED: grader_pack file tampered: "${relFile}" sha256="${actualSha}" != manifest="${expectedSha}"`,
      );
    }
  }

  return {
    manifestPath,
    packManifestSha256,
    bundleSha256: manifest.files["blind_bundle.json"],
    manifest,
  };
}

export function validateBlindScores(bundle, scoresDoc, { expectedBundleSha256 = null, expectedPackManifestSha256 = null } = {}) {
  const errors = [];
  if (!scoresDoc || typeof scoresDoc !== "object") {
    return { valid: false, errors: ["blind_scores.json must be a JSON object"] };
  }
  if (scoresDoc.locked !== true) {
    errors.push("Score file is not finalized: `locked` must be boolean `true`");
  }
  if (typeof scoresDoc.reviewer !== "string" || !scoresDoc.reviewer.trim()) {
    errors.push("Missing non-empty `reviewer` string");
  }
  if (typeof scoresDoc.scored_at !== "string" || Number.isNaN(Date.parse(scoresDoc.scored_at))) {
    errors.push("Missing valid ISO timestamp `scored_at`");
  }
  if (expectedPackManifestSha256 && scoresDoc.pack_manifest_sha256 !== expectedPackManifestSha256) {
    errors.push(
      `Pack manifest digest mismatch: scores.pack_manifest_sha256="${scoresDoc.pack_manifest_sha256}" != actual="${expectedPackManifestSha256}"`,
    );
  }
  if (expectedBundleSha256 && scoresDoc.blind_bundle_sha256 !== expectedBundleSha256) {
    errors.push(
      `Bundle digest mismatch: scores.blind_bundle_sha256="${scoresDoc.blind_bundle_sha256}" != actual="${expectedBundleSha256}"`,
    );
  }
  const actualGradesSha = computeGradesSha256(scoresDoc.scores);
  if (scoresDoc.grades_sha256 !== actualGradesSha) {
    errors.push(
      `Immutable grades digest mismatch: scores.grades_sha256="${scoresDoc.grades_sha256}" != actual="${actualGradesSha}"`,
    );
  }
  if (!scoresDoc.scores || typeof scoresDoc.scores !== "object") {
    errors.push("Missing `scores` map keyed by task_id");
    return { valid: false, errors };
  }

  const labels = getBundleLabels(bundle);
  for (const task of bundle.tasks || []) {
    const taskScores = scoresDoc.scores[task.task_id];
    if (!taskScores || typeof taskScores !== "object") {
      errors.push(`Missing scores for task_id=${task.task_id}`);
      continue;
    }
    for (const label of labels) {
      const s = taskScores[label];
      if (!s || typeof s !== "object") {
        errors.push(`Missing candidate ${label} score for task_id=${task.task_id}`);
        continue;
      }
      for (const [dim, [minV, maxV]] of Object.entries(DIM_RANGES)) {
        const val = s[dim];
        if (!Number.isInteger(val) || val < minV || val > maxV) {
          errors.push(
            `Invalid ${dim}=${val} for ${task.task_id}.${label} (must be integer in [${minV}, ${maxV}])`,
          );
        }
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function scoreTotal(s) {
  return s.correctness + s.constraints + s.evidence + s.misdirection;
}

export function mergeUnblinded({
  bundle,
  keyDoc,
  telemetryDoc,
  scoresDoc,
  expectedBundleSha256 = null,
  expectedPackManifestSha256 = null,
  accuracyPassThreshold = 6,
}) {
  const check = validateBlindScores(bundle, scoresDoc, { expectedBundleSha256, expectedPackManifestSha256 });
  if (!check.valid) {
    throw new Error(`UNBLIND_LOCKED: blind scores incomplete or invalid:\n- ${check.errors.join("\n- ")}`);
  }

  const labels = getBundleLabels(bundle);
  const keyByTask = new Map((keyDoc.keys || []).map((k) => [k.task_id, k.mapping]));
  const telByTask = new Map((telemetryDoc.tasks || []).map((t) => [t.task_id, t]));

  const perTask = [];
  const byCategory = {};
  const armTotals = {};
  const armPassCounts = {};
  const armTaskCounts = {};
  const pairedAC = {
    wins: 0,
    ties: 0,
    losses: 0,
    qualityDeltas: [],
    memTokenReductionPcts: [],
    sumMemTokensA: 0,
    sumMemTokensC: 0,
  };
  let totalCostUsd = 0;

  for (const task of bundle.tasks) {
    const mapping = keyByTask.get(task.task_id);
    if (!mapping) throw new Error(`Missing key mapping for task_id=${task.task_id}`);
    const tel = telByTask.get(task.task_id) || { arms: {} };
    const taskScores = scoresDoc.scores[task.task_id];

    const armScores = {};
    for (const label of labels) {
      const armName = mapping[label];
      if (!armName) throw new Error(`Missing mapping for ${task.task_id}.${label}`);
      const total = scoreTotal(taskScores[label]);
      const passed = total >= accuracyPassThreshold;
      armScores[armName] = {
        blind_label: label,
        ...taskScores[label],
        total,
        normalized_accuracy: Math.round((Math.max(0, total) / 8) * 10000) / 10000,
        passed,
      };
      armTotals[armName] = (armTotals[armName] || 0) + total;
      armPassCounts[armName] = (armPassCounts[armName] || 0) + (passed ? 1 : 0);
      armTaskCounts[armName] = (armTaskCounts[armName] || 0) + 1;
    }

    const hasAC = Boolean(armScores.arm_a_no_memory && armScores.arm_c_cortex_md);
    let deltaCA = null;
    if (hasAC) {
      deltaCA = armScores.arm_c_cortex_md.total - armScores.arm_a_no_memory.total;
      pairedAC.qualityDeltas.push(deltaCA);
      if (deltaCA > 0) pairedAC.wins += 1;
      else if (deltaCA < 0) pairedAC.losses += 1;
      else pairedAC.ties += 1;

      if (!byCategory[task.category]) {
        byCategory[task.category] = { wins_c_vs_a: 0, ties_c_vs_a: 0, losses_c_vs_a: 0, count: 0 };
      }
      byCategory[task.category].count += 1;
      if (deltaCA > 0) byCategory[task.category].wins_c_vs_a += 1;
      else if (deltaCA < 0) byCategory[task.category].losses_c_vs_a += 1;
      else byCategory[task.category].ties_c_vs_a += 1;
    }

    const tokA = tel.arms?.arm_a_no_memory?.api_total_tokens ?? null;
    const tokC = tel.arms?.arm_c_cortex_md?.api_total_tokens ?? null;
    let tokenReductionPct = null;
    if (hasAC && task.memory_needed && typeof tokA === "number" && tokA > 0 && typeof tokC === "number") {
      tokenReductionPct = Math.round(((tokA - tokC) / tokA) * 10000) / 10000;
      pairedAC.memTokenReductionPcts.push(tokenReductionPct);
      pairedAC.sumMemTokensA += tokA;
      pairedAC.sumMemTokensC += tokC;
    }

    for (const armTel of Object.values(tel.arms || {})) {
      if (typeof armTel?.cost_usd === "number") totalCostUsd += armTel.cost_usd;
    }

    perTask.push({
      task_id: task.task_id,
      category: task.category,
      memory_needed: task.memory_needed,
      pack_type: bundle.pack_type || "strict_paired_ac",
      scores: armScores,
      paired_c_vs_a_quality_delta: deltaCA,
      paired_c_vs_a_token_reduction_pct: tokenReductionPct,
      telemetry: tel.arms || {},
    });
  }

  const avg = (arr) => (arr.length ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 10000) / 10000 : null);
  const aggregateMemTokenReductionPct =
    pairedAC.sumMemTokensA > 0
      ? Math.round(((pairedAC.sumMemTokensA - pairedAC.sumMemTokensC) / pairedAC.sumMemTokensA) * 10000) / 10000
      : null;

  const accuracyByArm = {};
  for (const armName of Object.keys(armTaskCounts)) {
    const n = armTaskCounts[armName];
    accuracyByArm[armName] = {
      tasks: n,
      pass_count: armPassCounts[armName],
      pass_rate: Math.round((armPassCounts[armName] / n) * 10000) / 10000,
      mean_score_out_of_8: Math.round((armTotals[armName] / n) * 10000) / 10000,
      normalized_accuracy: Math.round((armTotals[armName] / (n * 8)) * 10000) / 10000,
    };
  }

  const accA = accuracyByArm.arm_a_no_memory?.normalized_accuracy ?? 0;
  const accC = accuracyByArm.arm_c_cortex_md?.normalized_accuracy ?? 0;

  return {
    unblinded_at: new Date().toISOString(),
    reviewer: scoresDoc.reviewer,
    scored_at: scoresDoc.scored_at,
    pack_type: bundle.pack_type || "strict_paired_ac",
    arm_count: labels.length,
    arm_labels: labels,
    pack_manifest_sha256: expectedPackManifestSha256 || scoresDoc.pack_manifest_sha256,
    blind_bundle_sha256: expectedBundleSha256 || scoresDoc.blind_bundle_sha256,
    grades_sha256: scoresDoc.grades_sha256,
    pilot_notice: bundle.pilot_notice,
    accuracy_by_arm: accuracyByArm,
    strict_paired_ac_summary: {
      wins: pairedAC.wins,
      ties: pairedAC.ties,
      losses: pairedAC.losses,
      avg_quality_delta_c_vs_a: avg(pairedAC.qualityDeltas),
      accuracy_delta_c_vs_a: Math.round((accC - accA) * 10000) / 10000,
      sum_memory_needed_tokens_a: pairedAC.sumMemTokensA,
      sum_memory_needed_tokens_c: pairedAC.sumMemTokensC,
      aggregate_memory_needed_token_reduction_pct: aggregateMemTokenReductionPct,
      mean_per_task_memory_needed_token_reduction_pct: avg(pairedAC.memTokenReductionPcts),
    },
    by_category_c_vs_a: byCategory,
    total_run_cost_usd: Math.round(totalCostUsd * 1e6) / 1e6,
    tasks: perTask,
  };
}

/**
 * File-level hard-locked entrypoint: verifies key path confinement, full-pack
 * `pack_manifest.json` + all grader_pack file hashes (including `rubric.md`),
 * `locked: true`, and `grades_sha256` STRICTLY BEFORE reading `blind_key.json`.
 */
export function unblindFromFiles({
  bundlePath,
  scoresPath,
  keyPath,
  telemetryPath,
  privateDir = null,
  expectedManifestSha256 = null,
  expectedGradesSha256 = null,
  frozenDigestFile = null,
  readFileFn = readFileSync,
}) {
  if (!existsSync(bundlePath)) throw new Error(`Missing blind_bundle.json: ${bundlePath}`);
  if (!existsSync(scoresPath)) throw new Error(`UNBLIND_LOCKED: blind score file does not exist: ${scoresPath}`);

  const effectivePrivateDir = privateDir || dirname(telemetryPath);
  assertPathInsideDir(keyPath, effectivePrivateDir);

  // Load external immutable frozen digest record if provided
  let extManifestSha = expectedManifestSha256 || null;
  let extGradesSha = expectedGradesSha256 || null;
  let extRunId = null;
  if (frozenDigestFile) {
    if (!existsSync(frozenDigestFile)) {
      throw new Error(`UNBLIND_LOCKED: frozen digest file does not exist: ${frozenDigestFile}`);
    }
    const frozen = JSON.parse(readFileFn(frozenDigestFile, "utf-8"));
    if (frozen.pack_manifest_sha256) extManifestSha = extManifestSha || frozen.pack_manifest_sha256;
    if (frozen.grades_sha256) extGradesSha = extGradesSha || frozen.grades_sha256;
    if (frozen.run_id) extRunId = frozen.run_id;
  }

  // 1. Verify EVERY file in grader_pack/ via pack_manifest.json (catches rubric.md or bundle tampering!)
  const graderDir = dirname(bundlePath);
  const { packManifestSha256, bundleSha256, manifest } = verifyGraderPackManifest({ graderDir, readFileFn });

  if (extManifestSha && packManifestSha256 !== extManifestSha) {
    throw new Error(
      `UNBLIND_LOCKED: external frozen pack_manifest_sha256 mismatch (actual="${packManifestSha256}" != expected="${extManifestSha}")`,
    );
  }

  const bundle = JSON.parse(readFileFn(bundlePath, "utf-8"));
  const scoresDoc = JSON.parse(readFileFn(scoresPath, "utf-8"));

  if (extRunId && bundle.run_id && bundle.run_id !== extRunId) {
    throw new Error(`UNBLIND_LOCKED: bundle run_id="${bundle.run_id}" != external frozen run_id="${extRunId}"`);
  }
  if (manifest.run_id && bundle.run_id && manifest.run_id !== bundle.run_id) {
    throw new Error(`UNBLIND_LOCKED: manifest run_id="${manifest.run_id}" != bundle run_id="${bundle.run_id}"`);
  }

  // 2. Verify locked + manifest digest + bundle digest + immutable grades_sha256 BEFORE reading blind_key.json!
  const check = validateBlindScores(bundle, scoresDoc, {
    expectedBundleSha256: bundleSha256,
    expectedPackManifestSha256: packManifestSha256,
  });
  if (!check.valid) {
    throw new Error(`UNBLIND_LOCKED: refusing to read blind_key.json:\n- ${check.errors.join("\n- ")}`);
  }

  // Verify external frozen grades_sha256 (prevents same-file score + hash forgery!)
  if (extGradesSha && scoresDoc.grades_sha256 !== extGradesSha) {
    throw new Error(
      `UNBLIND_LOCKED: external frozen grades_sha256 mismatch (scores="${scoresDoc.grades_sha256}" != expected="${extGradesSha}")`,
    );
  }

  // 3. ONLY reached after all external & pack integrity checks pass
  const keyDoc = JSON.parse(readFileFn(keyPath, "utf-8"));
  const telemetryDoc = JSON.parse(readFileFn(telemetryPath, "utf-8"));

  // 4. Verify blind_key.json & telemetry_meta.json are strictly bound to THIS pack's manifest & run_id
  if (keyDoc.pack_manifest_sha256 && keyDoc.pack_manifest_sha256 !== packManifestSha256) {
    throw new Error(
      `UNBLIND_BINDING_MISMATCH: blind_key.json pack_manifest_sha256="${keyDoc.pack_manifest_sha256}" != pack="${packManifestSha256}"`,
    );
  }
  if (telemetryDoc.pack_manifest_sha256 && telemetryDoc.pack_manifest_sha256 !== packManifestSha256) {
    throw new Error(
      `UNBLIND_BINDING_MISMATCH: telemetry_meta.json pack_manifest_sha256="${telemetryDoc.pack_manifest_sha256}" != pack="${packManifestSha256}"`,
    );
  }
  if (bundle.run_id) {
    if (keyDoc.run_id !== bundle.run_id) {
      throw new Error(`UNBLIND_BINDING_MISMATCH: blind_key.json run_id="${keyDoc.run_id}" != bundle="${bundle.run_id}"`);
    }
    if (telemetryDoc.run_id !== bundle.run_id) {
      throw new Error(
        `UNBLIND_BINDING_MISMATCH: telemetry_meta.json run_id="${telemetryDoc.run_id}" != bundle="${bundle.run_id}"`,
      );
    }
  }

  return mergeUnblinded({
    bundle,
    keyDoc,
    telemetryDoc,
    scoresDoc,
    expectedBundleSha256: bundleSha256,
    expectedPackManifestSha256: packManifestSha256,
  });
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--bundle") args.bundle = resolve(argv[++i]);
    else if (argv[i] === "--key") args.key = resolve(argv[++i]);
    else if (argv[i] === "--telemetry") args.telemetry = resolve(argv[++i]);
    else if (argv[i] === "--scores") args.scores = resolve(argv[++i]);
    else if (argv[i] === "--private-dir") args.privateDir = resolve(argv[++i]);
    else if (argv[i] === "--expected-manifest-sha256") args.expectedManifestSha256 = argv[++i];
    else if (argv[i] === "--expected-grades-sha256") args.expectedGradesSha256 = argv[++i];
    else if (argv[i] === "--frozen-digest-file") args.frozenDigestFile = resolve(argv[++i]);
    else if (argv[i] === "--out") args.out = resolve(argv[++i]);
  }
  return args;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv);
  for (const req of ["bundle", "key", "telemetry", "scores", "out"]) {
    if (!args[req]) {
      console.error(
        "Usage: node unblind.mjs --bundle <f> --key <f> --telemetry <f> --scores <f> [--private-dir <d>] [--frozen-digest-file <f>] [--expected-manifest-sha256 <hex>] [--expected-grades-sha256 <hex>] --out <f>",
      );
      process.exit(2);
    }
  }
  const report = unblindFromFiles({
    bundlePath: args.bundle,
    scoresPath: args.scores,
    keyPath: args.key,
    telemetryPath: args.telemetry,
    privateDir: args.privateDir || null,
    expectedManifestSha256: args.expectedManifestSha256 || null,
    expectedGradesSha256: args.expectedGradesSha256 || null,
    frozenDigestFile: args.frozenDigestFile || null,
  });
  writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n", "utf-8");
  console.log(
    JSON.stringify(
      {
        ok: true,
        out: args.out,
        pack_type: report.pack_type,
        arm_count: report.arm_count,
        accuracy_by_arm: report.accuracy_by_arm,
        strict_paired_ac_summary: report.strict_paired_ac_summary,
      },
      null,
      2,
    ),
  );
}
