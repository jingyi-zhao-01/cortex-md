# Step 2 — 3-Arm Leak-Free Memory A/B Benchmark (`benchmarks/memory-ab-eval/`)

> [!NOTE]
> - **20 题仅作试点 (Pilot Study Only)**: 20 curated tasks (`5 + 5 + 5 + 5`) designed to validate memory recall quality, guardrails, and negative interference before scaling.
> - **固定域成绩仅代表指定路由下的效果**: Every task explicitly pins `fixed_domain` / `ov_peer_id` + `global_fallback`. CWD-driven routing drift is reproduced separately via `test_routing_drift.mjs` and is never blended into the fixed-domain primary comparison.

## Files

- `tasks.json` — 20 curated leak-free forward-looking tasks (`5` cross-session context reuse, `5` historical correction/preference following, `5` complex multi-step engineering, `5` no-memory-needed interference) with `as_of_ts`, `expected_evidence_ids`, `rubric_anchors`, `forbidden_future_facts`, and `forbidden_post_task_keywords`.
- `rubric.md` — Two-stage blind grading protocol (Stage 1 blind scoring on `blind_bundle.json` -> Stage 2 unblinding with `blind_key.json` and `telemetry_meta.json`).
- `run_eval.mjs` — 3-arm benchmark runner (`--dry-run` for retrieval + time-travel + 3-class leak audit; `--live` for full fixed-model LLM evaluation with physical artifact separation).
- `test_routing_drift.mjs` — Standalone CWD routing-drift reproduction test across production `resolveDomain` (cortex-md) and `resolvePeerContext` (OpenViking).

## Strict Anti-Leakage Design

1. **Arm C (`cortex-md`)**: Checks out `~/.cortex-md` at the exact git commit `<= as_of_ts` (`9ffbe7a`, `2026-12-11T04:41:43-08:00`) via `git archive` into an isolated temp directory, purges any `docs` / `access_log` rows `> as_of_ts`, rebuilds the SQLite index via `cortex-md sync`, and runs a 3-class leak audit:
   - Class 1: Post-rewrite summary detection (`updated_at > as_of_ts` / historical git body restoration)
   - Class 2: Missing timestamp document detection
   - Class 3: Future answer lure keyword scan (corpus + recalled context)
2. **Arm B (`OpenViking`)**: Runs Step 1 production peer-scoped + global recall (`limit=4`, `<=2500 chars`, L0/L1 only) with strict client-side temporal & keyword filtering. Any task where raw OpenViking candidates contained post-cutoff items (candidate crowding risk) is automatically tagged `non_strict_ov_caveat` and separated from `strict_primary_comparison`.
3. **Arm A (`No-Memory`)**: Identical prompt/model/workspace with memory injection disabled (`0` hits, `0` tokens).

## Usage

```bash
# Dry-run retrieval + git time-travel + 3-class leak audit (zero LLM tokens)
node benchmarks/memory-ab-eval/run_eval.mjs --dry-run

# Standalone CWD routing-drift reproduction
node benchmarks/memory-ab-eval/test_routing_drift.mjs

# Live 3-arm evaluation (ONLY run after reviewer signs off on draft suite)
node benchmarks/memory-ab-eval/run_eval.mjs --live --model deepseek/deepseek-v4-flash
```
