#!/usr/bin/env node

/**
 * Stage 2 — Hard-Locked Unblinding & Paired Metrics Merger (`unblind.mjs`)
 *
 * Refuses to open/merge `blind_key.json` or `telemetry_meta.json` unless a
 * complete, schema-valid `blind_scores.json` file exists covering EVERY task
 * in `blind_bundle.json` and ALL 3 anonymized candidates (`X`, `Y`, `Z`).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIM_RANGES = {
  correctness: [0, 3],
  constraints: [0, 3],
  evidence: [0, 2],
  misdirection: [-2, 0],
};

export function validateBlindScores(bundle, scoresDoc) {
  const errors = [];
  if (!scoresDoc || typeof scoresDoc !== "object") {
    return { valid: false, errors: ["blind_scores.json must be a JSON object"] };
  }
  if (typeof scoresDoc.reviewer !== "string" || !scoresDoc.reviewer.trim()) {
    errors.push("Missing non-empty `reviewer` string");
  }
  if (typeof scoresDoc.scored_at !== "string" || Number.isNaN(Date.parse(scoresDoc.scored_at))) {
    errors.push("Missing valid ISO timestamp `scored_at`");
  }
  if (!scoresDoc.scores || typeof scoresDoc.scores !== "object") {
    errors.push("Missing `scores` map keyed by task_id");
    return { valid: false, errors };
  }

  for (const task of bundle.tasks || []) {
    const taskScores = scoresDoc.scores[task.task_id];
    if (!taskScores || typeof taskScores !== "object") {
      errors.push(`Missing scores for task_id=${task.task_id}`);
      continue;
    }
    for (const label of ["X", "Y", "Z"]) {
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

export function mergeUnblinded({ bundle, keyDoc, telemetryDoc, scoresDoc }) {
  const check = validateBlindScores(bundle, scoresDoc);
  if (!check.valid) {
    throw new Error(`UNBLIND_LOCKED: blind scores incomplete or invalid:\n- ${check.errors.join("\n- ")}`);
  }

  const keyByTask = new Map((keyDoc.keys || []).map((k) => [k.task_id, k.mapping]));
  const telByTask = new Map((telemetryDoc.tasks || []).map((t) => [t.task_id, t]));

  const perTask = [];
  const byCategory = {};
  const pairedAC = { wins: 0, ties: 0, losses: 0, qualityDeltas: [], memTokenReductionPcts: [] };
  let totalCostUsd = 0;

  for (const task of bundle.tasks) {
    const mapping = keyByTask.get(task.task_id);
    if (!mapping) throw new Error(`Missing key mapping for task_id=${task.task_id}`);
    const tel = telByTask.get(task.task_id) || { arms: {} };
    const taskScores = scoresDoc.scores[task.task_id];

    const armScores = {};
    for (const label of ["X", "Y", "Z"]) {
      const armName = mapping[label];
      armScores[armName] = {
        blind_label: label,
        ...taskScores[label],
        total: scoreTotal(taskScores[label]),
      };
    }

    const scoreA = armScores.arm_a_no_memory?.total ?? 0;
    const scoreC = armScores.arm_c_cortex_md?.total ?? 0;
    const deltaCA = scoreC - scoreA;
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

    const tokA = tel.arms?.arm_a_no_memory?.api_total_tokens ?? null;
    const tokC = tel.arms?.arm_c_cortex_md?.api_total_tokens ?? null;
    let tokenReductionPct = null;
    if (task.memory_needed && typeof tokA === "number" && tokA > 0 && typeof tokC === "number") {
      tokenReductionPct = Math.round(((tokA - tokC) / tokA) * 10000) / 10000;
      pairedAC.memTokenReductionPcts.push(tokenReductionPct);
    }

    for (const armTel of Object.values(tel.arms || {})) {
      if (typeof armTel?.cost_usd === "number") totalCostUsd += armTel.cost_usd;
    }

    perTask.push({
      task_id: task.task_id,
      category: task.category,
      memory_needed: task.memory_needed,
      strict_paired_ac: true,
      ov_comparison_group: "non_strict_ov_observation",
      scores: armScores,
      paired_c_vs_a_quality_delta: deltaCA,
      paired_c_vs_a_token_reduction_pct: tokenReductionPct,
      telemetry: tel.arms || {},
    });
  }

  const avg = (arr) => (arr.length ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 10000) / 10000 : null);

  return {
    unblinded_at: new Date().toISOString(),
    reviewer: scoresDoc.reviewer,
    scored_at: scoresDoc.scored_at,
    pilot_notice: bundle.pilot_notice,
    strict_paired_ac_summary: {
      wins: pairedAC.wins,
      ties: pairedAC.ties,
      losses: pairedAC.losses,
      avg_quality_delta_c_vs_a: avg(pairedAC.qualityDeltas),
      avg_memory_needed_token_reduction_pct: avg(pairedAC.memTokenReductionPcts),
    },
    by_category_c_vs_a: byCategory,
    total_run_cost_usd: Math.round(totalCostUsd * 1e6) / 1e6,
    tasks: perTask,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--bundle") args.bundle = resolve(argv[++i]);
    else if (argv[i] === "--key") args.key = resolve(argv[++i]);
    else if (argv[i] === "--telemetry") args.telemetry = resolve(argv[++i]);
    else if (argv[i] === "--scores") args.scores = resolve(argv[++i]);
    else if (argv[i] === "--out") args.out = resolve(argv[++i]);
  }
  return args;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv);
  for (const req of ["bundle", "key", "telemetry", "scores", "out"]) {
    if (!args[req]) {
      console.error(`Usage: node unblind.mjs --bundle <f> --key <f> --telemetry <f> --scores <f> --out <f>`);
      process.exit(2);
    }
  }
  if (!existsSync(args.scores)) {
    console.error(`UNBLIND_LOCKED: blind score file does not exist: ${args.scores}`);
    process.exit(1);
  }
  const report = mergeUnblinded({
    bundle: JSON.parse(readFileSync(args.bundle, "utf-8")),
    keyDoc: JSON.parse(readFileSync(args.key, "utf-8")),
    telemetryDoc: JSON.parse(readFileSync(args.telemetry, "utf-8")),
    scoresDoc: JSON.parse(readFileSync(args.scores, "utf-8")),
  });
  writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n", "utf-8");
  console.log(JSON.stringify({ ok: true, out: args.out, strict_paired_ac_summary: report.strict_paired_ac_summary }, null, 2));
}
