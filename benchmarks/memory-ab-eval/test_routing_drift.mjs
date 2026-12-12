#!/usr/bin/env node

/**
 * Standalone Routing-Drift Reproduction Test
 *
 * Per Tech Lead (reviewer) Step 2 specification:
 *   - Primary 3-arm benchmark scores use explicitly fixed logical domains and
 *     reflect specified-routing performance only.
 *   - This standalone script reproduces and quantifies CWD-driven routing drift
 *     by running the exact same task prompts across multiple working directories
 *     against production `resolveDomain` (cortex-md) and `resolvePeerContext`
 *     (OpenViking). Results are reported separately and NEVER mixed into the
 *     fixed-domain primary comparison.
 */

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeFileSync, mkdirSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const CORTEX_PLUGIN_SCRIPTS = join(HOME, ".gemini", "config", "plugins", "cortex-md-memory", "scripts");
const OV_PLUGIN_SCRIPTS = join(HOME, ".gemini", "config", "plugins", "openviking-memory", "scripts");

const TEST_CASES = [
  {
    task_id: "cs-01",
    expected_domain: "maintainance",
    prompt: "Summarize cortex-md storage source-of-truth design and its 5 deterministic algorithms.",
  },
  {
    task_id: "cs-04",
    expected_domain: "strategy-tester",
    prompt: "Where should a heavy-dependency strategy-tester batch job exceeding Lambda limits run?",
  },
  {
    task_id: "cs-05",
    expected_domain: "arrow",
    prompt: "Contrast Apache Arrow PR #55885 stale auto-close vs PR #55991 Vouch allowlist.",
  },
];

const CWD_MATRIX = [
  { label: "chore_worker_worktree", cwd: join(HOME, "orca", "workspaces", "chore", "aspidochelone") },
  { label: "strategy_tester_worktree", cwd: join(HOME, "orca", "workspaces", "strategy-tester", "main") },
  { label: "arrow_worktree", cwd: join(HOME, "orca", "workspaces", "arrow", "main") },
  { label: "maintainance_bot_home", cwd: join(HOME, ".orca", "bots", "chore-manager") },
  { label: "neutral_tmp_dir", cwd: "/tmp" },
];

async function main() {
  const { resolveDomain } = await import(pathToFileURL(join(CORTEX_PLUGIN_SCRIPTS, "ab-recall.mjs")).href);
  const { resolvePeerContext } = await import(pathToFileURL(join(OV_PLUGIN_SCRIPTS, "peer.mjs")).href);

  const rows = [];
  let cortexDrifts = 0;
  let ovDrifts = 0;

  for (const tc of TEST_CASES) {
    for (const c of CWD_MATRIX) {
      const ctx = {
        cwd: c.cwd,
        workingDirectory: c.cwd,
        promptText: tc.prompt,
        disableOrcaDbLookup: true,
      };
      const cortexResolved = resolveDomain(ctx) || "global";
      const ovPeerObj = resolvePeerContext(ctx);
      const ovResolved = ovPeerObj?.peerId || "global";

      const cortexDrifted = cortexResolved !== tc.expected_domain;
      const ovDrifted = ovResolved !== tc.expected_domain;
      if (cortexDrifted) cortexDrifts += 1;
      if (ovDrifted) ovDrifts += 1;

      rows.push({
        task_id: tc.task_id,
        expected_domain: tc.expected_domain,
        cwd_label: c.label,
        cwd: c.cwd,
        cortex_resolved: cortexResolved,
        cortex_drifted: cortexDrifted,
        ov_resolved: ovResolved,
        ov_source: ovPeerObj?.source || null,
        ov_drifted: ovDrifted,
      });
    }
  }

  const total = rows.length;
  const result = {
    generated_at: new Date().toISOString(),
    synthetic_case: true,
    notice:
      "SYNTHETIC PROBE MATRIX (not production traffic telemetry). Standalone CWD routing-drift reproduction; NOT mixed into fixed-domain primary benchmark comparison.",
    total_probes: total,
    cortex_drift_count: cortexDrifts,
    cortex_drift_rate: Math.round((cortexDrifts / total) * 10000) / 10000,
    ov_drift_count: ovDrifts,
    ov_drift_rate: Math.round((ovDrifts / total) * 10000) / 10000,
    probes: rows,
  };

  const outDir = join(__dirname, "out");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "routing-drift-results.json"), JSON.stringify(result, null, 2) + "\n", "utf-8");
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(`[test_routing_drift] FATAL: ${err?.message || err}`);
  process.exit(1);
});
