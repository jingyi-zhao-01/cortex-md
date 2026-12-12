# Step 2 — Leak-Free Memory A/B Benchmark (`benchmarks/memory-ab-eval/`)

> [!NOTE]
> - **20 题仅作试点 (Pilot Study Only)**；**固定域成绩仅代表指定路由下的效果**。
> - **Default `--dry-run` is 100% OFFLINE (0 outbound calls)**: uses `local-hash-256` from-scratch rebuild (controlled offline pilot proxy, NOT production remote embedding latency) and disables OpenViking unless `--allow-ov-outbound` is explicitly passed.
> - **Strict Paired Primary Group**: Arm A (`no_memory`) vs Arm C (`cortex_md`) (`2-arm X/Y`, `20/20`). Live OpenViking (`Arm B`) is an independent non-strict observation path (`0/20` strict).

## Files

- `tasks.json` — 20 tasks (`5+5+5+5`), `as_of_ts`, bilingual synonym-group `rubric_anchors`, `forbidden_future_facts`, and strict `outbound_guardrails`.
- `frozen_aliases.json` — Historical `9ffbe7ab` domain aliases snapshot (live `~/.cortex-md/aliases.json` is never read).
- `rubric.md` — Two-stage blind grading protocol and SHA-256-bound `blind_scores.json` schema (`locked: true` + `blind_bundle_sha256`).
- `run_eval.mjs` — Strict two-phase runner (Phase 1 100% pre-flight across all tasks -> Phase 2 guarded LLM calls), per-task isolated SQLite copy (zero exposure write-back), dynamic `2-arm (X/Y)` & `3-arm (X/Y/Z)` anonymization, and physical `grader_pack/` vs `private_audit/` (`0600`) output separation.
- `unblind.mjs` — SHA-256-bound hard-locked unblinder; verifies `locked: true`, `blind_bundle_sha256`, completeness, and key path confinement BEFORE reading `blind_key.json`.
- `test_eval_harness.mjs` — 100% offline mock unit tests (`7` suites covering 4-class leak attacks, forward/reverse order invariance, 2-arm end-to-end lock/tamper checks, 4-path zero-outbound proofs, HTTP 302 redirect rejection, cost reservation, global deadline, and production Hook parity).
- `test_routing_drift.mjs` — Standalone **synthetic** CWD routing-drift probe matrix.

## Usage

```bash
# 0. Ensure offline o200k_base tiktoken vocab is pre-seeded (never auto-downloads)
export TIKTOKEN_CACHE_DIR="${TIKTOKEN_CACHE_DIR:-$HOME/.cache/tiktoken}"

# 1. Run 100% offline mock unit tests (0 external network calls)
node --test benchmarks/memory-ab-eval/test_eval_harness.mjs

# 2. Run 100% offline 20-task dry-run (strict 2-arm A/C, 0 external calls)
node benchmarks/memory-ab-eval/run_eval.mjs --dry-run

# 3. Run standalone synthetic CWD routing-drift probe
node benchmarks/memory-ab-eval/test_routing_drift.mjs

# 4. Run live strict 2-arm A/C ONLY after reviewer sign-off + owner outbound authorization
#    (In formal blind runs, separate --grader-dir and --private-dir by OS account/permissions)
node benchmarks/memory-ab-eval/run_eval.mjs --live --allow-private-outbound \
  --grader-dir /path/to/grader_pack --private-dir /path/to/private_audit \
  --model deepseek/deepseek-v4-flash

# 5. Stage 2 full-pack manifest + grades_sha256 hard-locked unblinding
node benchmarks/memory-ab-eval/unblind.mjs \
  --bundle /path/to/grader_pack/blind_bundle.json \
  --key /path/to/private_audit/blind_key.json \
  --telemetry /path/to/private_audit/telemetry_meta.json \
  --private-dir /path/to/private_audit \
  --scores /path/to/blind_scores.json \
  --out /path/to/private_audit/unblinded_report.json
```
