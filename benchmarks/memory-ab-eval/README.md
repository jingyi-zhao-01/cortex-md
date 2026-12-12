# Step 2 — 3-Arm Leak-Free Memory A/B Benchmark (`benchmarks/memory-ab-eval/`)

> [!NOTE]
> - **20 题仅作试点 (Pilot Study Only)**: 20 curated tasks (`5 + 5 + 5 + 5`).
> - **固定域成绩仅代表指定路由下的效果**: Primary scores lock `fixed_domain` / `ov_peer_id`. Synthetic CWD routing drift (`test_routing_drift.mjs`) is reported separately and not mixed into primary comparison.
> - **OpenViking 非严格观察组**: Live managed OpenViking cannot prove historical snapshot isolation; Arm A vs Arm C is the strict from-scratch paired comparison (`20/20`), while Arm B is reported separately as `non_strict_ov_observation`.

## Files

- `tasks.json` — 20 leak-free tasks (`5+5+5+5`) with `as_of_ts`, structured `rubric_anchors` (`required_terms`), `forbidden_future_facts`, and `outbound_guardrails`.
- `rubric.md` — Two-stage blind grading protocol and `blind_scores.json` schema.
- `run_eval.mjs` — 3-arm runner (`--dry-run` and fail-closed `--live --allow-private-outbound`) with from-scratch git time-travel SQLite/FTS5/local-vector rebuild, `tiktoken:o200k_base` token accounting, production Hook reuse (`pickMemories` + `formatRelevantMemories` + `formatCortexContext`), and final-injected-text `full`/`partial`/`none` anchor verification.
- `unblind.mjs` — Hard-locked Stage 2 unblinder; refuses to merge `blind_key.json` / `telemetry_meta.json` until a complete, schema-valid `blind_scores.json` exists.
- `test_eval_harness.mjs` — 8 local mock unit tests (4-class anti-leakage attacks, same-candidate production Hook parity, anchor verification, real `tiktoken`, blind bundle isolation + unblind lock, fail-closed zero-outbound proof).
- `test_routing_drift.mjs` — Standalone **synthetic** CWD routing-drift probe matrix.

## Usage

```bash
# 1. Run all local mock unit tests (zero outbound calls)
node --test benchmarks/memory-ab-eval/test_eval_harness.mjs

# 2. Run 20-task dry-run (from-scratch git time-travel rebuild, zero LLM calls)
node benchmarks/memory-ab-eval/run_eval.mjs --dry-run

# 3. Run standalone synthetic CWD routing-drift probe
node benchmarks/memory-ab-eval/test_routing_drift.mjs

# 4. Run live 3-arm evaluation ONLY after reviewer sign-off AND owner outbound authorization
node benchmarks/memory-ab-eval/run_eval.mjs --live --allow-private-outbound --model deepseek/deepseek-v4-flash

# 5. Stage 2 unblinding (hard-locked until blind_scores.json is complete)
node benchmarks/memory-ab-eval/unblind.mjs \
  --bundle benchmarks/memory-ab-eval/out/blind_bundle.json \
  --key benchmarks/memory-ab-eval/out/blind_key.json \
  --telemetry benchmarks/memory-ab-eval/out/telemetry_meta.json \
  --scores benchmarks/memory-ab-eval/out/blind_scores.json \
  --out benchmarks/memory-ab-eval/out/unblinded_report.json
```
