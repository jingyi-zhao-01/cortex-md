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
- `test_eval_harness.mjs` — 100% offline mock unit & integration tests (**`10` offline tests** covering offline `tiktoken` SHA-256 pre-check, 4-class leak attacks, enhanced 6-recall forward/reverse order invariance, real local HTTP mock server E2E with Arm B isolation and 1-byte `rubric.md` tamper lock, unified global deadline + conservative micro-USD cost bound + 302 redirect rejection, production Hook parity, integration last-task/OV-failure 0-request proofs, external immutable frozen digest + `run_id`/manifest binding checks, loopback payload and response validity, and probe failure / 40-answer delivery).
- `test_routing_drift.mjs` — Standalone **synthetic** CWD routing-drift probe matrix.

## Step 2 release rules

The offline dry-run computes the 41-call reservation without contacting a provider. After fresh owner authorization and full Phase 1 isolation checks, a synthetic prompt with no task or memory data goes first. All calls use `deepseek/deepseek-v4-flash`, OpenRouter endpoint `only: ["cohere/zdr/fp8"]`, `allow_fallbacks: false`, `zdr: true`, `require_parameters: true`, `reasoning: { enabled: false }`, temperature zero and Chat Completions `max_tokens: 1600`. The probe and every task response must report the exact pinned model, the provider name `Cohere` (exact ASCII match ignoring case), numeric `usage.completion_tokens_details.reasoning_tokens === 0` and no reasoning output. Missing or mismatched fields stop the run. Probe failure sends zero private requests.

A valid response requires HTTP success, no embedded error, `finish_reason === "stop"`, nonblank string content, no tool calls and no refusal. Graders assess correctness. Missing reasoning counts are recorded as null and fail validation. Only the aggregate valid count is public before unblinding. A failure stops all requests, records diagnostics and pending `not_requested` slots in `private_audit/telemetry_meta.json`, and withholds the grader pack. Private call records include integer `http_status` or null if no response arrived. Only failures include `error_message`, drawn from fixed codes. The loopback tests check socket failures, embedded errors, status mapping and sensitive text in files and console output. Verify OpenRouter account and guardrail settings exclude Safety Retention before relying on zero retention.

Use fresh, separate, nonexistent output directories. Only 40 valid answers in 20 distinct complete pairs release a pack. No partial live runs, retries, provider switching or reuse of prior results. See the [authorization brief](../reports/2026-12-12-step2-live-ac-authorization-brief.md).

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
#    Wrap with external hard timeout (`timeout -k 10 300s`) and enforce OpenRouter API key cap <= $0.50!
#    (Software cost reservation is an estimate only, NOT a provider hard limit.)
timeout -k 10 300s node benchmarks/memory-ab-eval/run_eval.mjs --live --allow-private-outbound \
  --grader-dir /path/to/grader_pack --private-dir /path/to/private_audit \
  --model deepseek/deepseek-v4-flash

# 5. Stage 2 full-pack manifest + external frozen digest hard-locked unblinding
node benchmarks/memory-ab-eval/unblind.mjs \
  --bundle /path/to/grader_pack/blind_bundle.json \
  --key /path/to/private_audit/blind_key.json \
  --telemetry /path/to/private_audit/telemetry_meta.json \
  --private-dir /path/to/private_audit \
  --frozen-digest-file /path/to/immutable_frozen_digest.json \
  --scores /path/to/blind_scores.json \
  --out /path/to/private_audit/unblinded_report.json
```
