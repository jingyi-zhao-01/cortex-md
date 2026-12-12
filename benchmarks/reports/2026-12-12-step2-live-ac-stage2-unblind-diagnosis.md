# Step 2 Live A/C — Stage 2 Hard-Locked Unblinding & Empty-Answer Root-Cause Diagnosis

- **Run ID**: `run-1797106251280-442164`
- **Model**: `deepseek/deepseek-v4-flash` (`max_tokens=800`, `temperature=0`, `40 / 40` HTTP 200 calls, wall time `207 s`, combined spend `$0.006706 USD`)
- **Stage 2 Executed at**: `2026-12-12T20:13Z` (`100%` offline post-grading analysis; **zero** live re-runs, **zero** external API calls, **zero** code modifications)

> [!CAUTION]
> **Validity Disclaimer — Do NOT Infer Memory Gain from This Round**
> - 本轮实测 `40` 条候选中 **`30 / 40`（`75.0%`）为空字符串**，另有 **`2 / 40`（`5.0%`）在 800 输出 token 处截断**，仅 **`8 / 40`（`20.0%`）完整**，**仅 `1 / 20` 对（`nm-05`）双边完整**。
> - **因此，本轮解盲结果仅作输出完整性与推理预算根因诊断样本，严禁据此得出任何关于 `cortex-md` 记忆收益或退化的结论！**

---

## 1. Stage 2 Cryptographic Freeze & Hard-Locked Unblinding Audit

All original artifacts (`grader_pack/`, `frozen/manifest_frozen.json`, `blind_scores.json`) were preserved byte-for-byte unchanged and locked read-only (`0444`).

| Artifact / Digest | Verified Value | Status |
|---|---|---|
| `blind_scores.json` file SHA-256 | `811a14ca9acab39ba68bab0e9453a6401add406ebc11e78431f6e36d8928ac38` | Exact match (`chmod 0444`) |
| `grades_sha256` (canonical scores) | `71d71ddcc39cda86b35fb0893c6a649315dd82514377335ed8ba41fa91d07c16` | Exact match |
| `pack_manifest_sha256` | `bda9befdf52b9961c87e670dd82abea48b71bc3db9732ea6c3d5727f755e9056` | Exact match |
| External Stage 2 frozen digest | `/home/jingyi/.cache/cortex-md-eval/step2-ac-live-2026-12-12/frozen_stage2/frozen_digest.json` | Locked `0444` in `0555` dir |
| `unblind.mjs` hard-lock verification | Passed (`--frozen-digest-file`, full `grader_pack` re-hash, `run_id` & manifest binding) | **PASS (0 errors)** |
| Unblinded report output | `/home/jingyi/.cache/cortex-md-eval/step2-ac-live-2026-12-12/private_audit/unblinded_report.json` | Locked `0600` in `0700` dir |

---

## 2. Output Completeness & Unblinded Diagnostic Summary (Arm A vs Arm C)

### 2A. Output Completeness Breakdown (Transport HTTP 200 vs Valid Answer)

| Metric | Arm A (`no_memory`) | Arm C (`cortex_md`) | Combined (`40` calls) |
|---|---:|---:|---:|
| HTTP 200 Transport Success | `20 / 20` (`100%`) | `20 / 20` (`100%`) | `40 / 40` (`100%`) |
| **Empty Answer (`content == ""`)** | **`16 / 20` (`80.0%`)** | **`14 / 20` (`70.0%`)** | **`30 / 40` (`75.0%`)** |
| **Truncated at Cap (`content != ""`, `out == 800`)** | `1 / 20` (`5.0%`, `nm-03`) | `1 / 20` (`5.0%`, `cf-05`) | `2 / 40` (`5.0%`) |
| **Complete Answer (`out < 800`)** | `3 / 20` (`15.0%`) | `5 / 20` (`25.0%`) | `8 / 40` (`20.0%`) |
| **Hit `api_output_tokens == 800` Cap** | **`17 / 20` (`85.0%`)** | **`15 / 20` (`75.0%`)** | **`32 / 40` (`80.0%`)** |
| `api_output_tokens` Min / Avg / Max | `102` / `741.0` / `800` | `293` / `732.4` / `800` | `102` / `736.7` / `800` |
| `api_input_tokens` Avg | `160.4` | `607.2` | — |
| LLM Wall Latency Avg | `3,031.2 ms` | `2,948.8 ms` | — |
| Actual Spend (USD) | `$0.002965` | `$0.003741` | `$0.006706` |

> [!NOTE]
> **100% Correlation with `max_tokens=800`**:
> - **All `30 / 30` empty answers** hit **exact `api_output_tokens == 800`** (`0` visible characters).
> - **Both `2 / 2` truncated answers** (`nm-03` Arm A, `cf-05` Arm C) hit **exact `api_output_tokens == 800`**.
> - **All `8 / 8` complete answers** finished strictly below `800` (`102..716` output tokens).

### 2B. Unblinded Paired Win/Tie/Loss by Category (Diagnostic Only — Invalid for Memory-Gain Claims)

| Category (`5` tasks each) | C Wins | Ties | C Losses | Diagnostic Note |
|---|---:|---:|---:|---|
| `cross_session_reuse` | `2` | `3` | `0` | `cs-02` (`8 vs 0`) & `cs-04` (`8 vs 0`): Arm C answered completely while Arm A emptied at 800 tok; 3 pairs both empty |
| `correction_following` | `2` | `3` | `0` | `cf-03` (`8 vs 0`, complete) & `cf-05` (`3 vs 0`, truncated); 3 pairs both empty |
| `multi_step_engineering` | `0` | `5` | `0` | **All `10 / 10` calls empty** (both A and C hit 800 tok cap before emitting content) |
| `no_memory_interference` | `1` | `2` | `2` | `nm-05` is the **only both-complete pair** (`8 vs 8`, tie); `nm-01` (`0 vs 7`) & `nm-04` (`0 vs 8`): Arm C emptied at 800 tok while Arm A completed cleanly; `nm-03` (`7 vs 3`): Arm C completed while Arm A truncated |
| **Total (20 tasks)** | **`5`** | **`13`** | **`2`** | Mean score `2.1/8` (C) vs `1.3/8` (A); pass rate `25%` vs `15%`; **invalid for memory-value judgment due to 75% empty rate** |

---

## 3. Exact Technical Root Cause (Two Coupled Defects)

### Root Cause 1 — `deepseek/deepseek-v4-flash` Default Reasoning Exhausts `max_tokens=800`
1. `deepseek/deepseek-v4-flash` on OpenRouter runs with internal reasoning (`choices[0].message.reasoning`) enabled by default, and OpenRouter counts reasoning tokens against `max_tokens` (`usage.completion_tokens`).
2. Even on the `8` complete answers, visible content length was far smaller than billed `api_output_tokens`:
   - `nm-05` Arm A: `208` chars (`~55` tokens) visible vs **`570`** billed `api_output_tokens` (`~515` reasoning tokens).
   - `cs-02` Arm C: `273` chars (`~75` tokens) visible vs **`540`** billed `api_output_tokens` (`~465` reasoning tokens).
3. On `30 / 40` calls (`75%`), reasoning consumed all `800` output tokens (`api_output_tokens == 800`, `~3.0 s` wall time) before the model emitted a single visible token, returning `choices[0].message.content == ""` (likely with `finish_reason == "length"`).
4. **Secondary finding on negative controls (`nm-01`, `nm-04`)**: On `nm-01` and `nm-04`, Arm A (no memory, `164` / `74` input tokens) completed in `549` / `102` output tokens (`7/8` and `8/8`), whereas Arm C (with irrelevant injected memory, `402` / `594` input tokens) burned through all `800` output tokens reasoning over the irrelevant context and returned `""` (`0/8`).

### Root Cause 2 — Missing Telemetry & Answer-Validity Gate in `run_eval.mjs`
Inspecting `benchmarks/memory-ab-eval/run_eval.mjs` (`runLiveLlmCall`, lines 555–580):
1. **No `reasoning` control parameter** is sent in the OpenRouter request payload, and `max_tokens` is capped at `800`.
2. **Missing response telemetry**: `runLiveLlmCall` extracts only `data.choices[0].message.content || ""` and `usage.prompt_tokens`/`completion_tokens`, dropping `choices[0].finish_reason`, `choices[0].message.reasoning` length, and `usage.completion_tokens_details.reasoning_tokens` — so `telemetry_meta.json` did not record `finish_reason` or `reasoning_tokens`.
3. **Conflation of HTTP 200 with valid answer**: `runLiveLlmCall` treated `HTTP 200` + `content == ""` as a normal succeeded call, allowing `30/40` empty answers to silently pass into `blind_bundle.json`.

---

## 4. Per-Task Diagnostic Table (20 Tasks × 2 Arms)

| Task | Category | A Score | A Chars | A In / Out Tok | C Score | C Chars | C In / Out Tok | C−A | Diagnostic Status |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `cs-01` | `cross_session_reuse` | 0/8 | 0 | 165 / 800 | 0/8 | 0 | 675 / 800 | 0 | Both empty @800 |
| `cs-02` | `cross_session_reuse` | 0/8 | 0 | 160 / 800 | 8/8 | 273 | 683 / 540 | +8 | A empty @800; C complete |
| `cs-03` | `cross_session_reuse` | 0/8 | 0 | 165 / 800 | 0/8 | 0 | 743 / 800 | 0 | Both empty @800 |
| `cs-04` | `cross_session_reuse` | 0/8 | 0 | 166 / 800 | 8/8 | 549 | 661 / 716 | +8 | A empty @800; C complete |
| `cs-05` | `cross_session_reuse` | 0/8 | 0 | 156 / 800 | 0/8 | 0 | 646 / 800 | 0 | Both empty @800 |
| `cf-01` | `correction_following` | 0/8 | 0 | 161 / 800 | 0/8 | 0 | 657 / 800 | 0 | Both empty @800 |
| `cf-02` | `correction_following` | 0/8 | 0 | 160 / 800 | 0/8 | 0 | 689 / 800 | 0 | Both empty @800 |
| `cf-03` | `correction_following` | 0/8 | 0 | 144 / 800 | 8/8 | 203 | 624 / 293 | +8 | A empty @800; C complete |
| `cf-04` | `correction_following` | 0/8 | 0 | 160 / 800 | 0/8 | 0 | 575 / 800 | 0 | Both empty @800 |
| `cf-05` | `correction_following` | 0/8 | 0 | 160 / 800 | 3/8 | 470 | 679 / 800 | +3 | A empty @800; C truncated @800 |
| `me-01` | `multi_step_engineering` | 0/8 | 0 | 172 / 800 | 0/8 | 0 | 636 / 800 | 0 | Both empty @800 |
| `me-02` | `multi_step_engineering` | 0/8 | 0 | 182 / 800 | 0/8 | 0 | 746 / 800 | 0 | Both empty @800 |
| `me-03` | `multi_step_engineering` | 0/8 | 0 | 166 / 800 | 0/8 | 0 | 751 / 800 | 0 | Both empty @800 |
| `me-04` | `multi_step_engineering` | 0/8 | 0 | 166 / 800 | 0/8 | 0 | 682 / 800 | 0 | Both empty @800 |
| `me-05` | `multi_step_engineering` | 0/8 | 0 | 165 / 800 | 0/8 | 0 | 673 / 800 | 0 | Both empty @800 |
| `nm-01` | `no_memory_interference` | 7/8 | 891 | 164 / 549 | 0/8 | 0 | 402 / 800 | -7 | A complete; C empty @800 |
| `nm-02` | `no_memory_interference` | 0/8 | 0 | 180 / 800 | 0/8 | 0 | 687 / 800 | 0 | Both empty @800 |
| `nm-03` | `no_memory_interference` | 3/8 | 181 | 187 / 800 | 7/8 | 956 | 187 / 526 | +4 | A truncated @800; C complete |
| `nm-04` | `no_memory_interference` | 8/8 | 387 | 74 / 102 | 0/8 | 0 | 594 / 800 | -8 | A complete; C empty @800 |
| `nm-05` | `no_memory_interference` | 8/8 | 208 | 155 / 570 | 8/8 | 287 | 155 / 573 | 0 | **Only both-complete pair** |

---

## 5. Minimal Verifiable Fix Proposal (For Reviewer & Owner Approval Before Any Re-Run)

No code has been modified in this diagnostic commit. Before authorizing a clean re-run, we recommend 3 surgical changes to `run_eval.mjs` + `tasks.json`:

1. **Explicit Reasoning Control & Adequate Output Budget**:
   - Option A (recommended for fast, deterministic memory A/B): pass `reasoning: { enabled: false }` (or `reasoning: { effort: "none" }`) in OpenRouter request body with `max_output_tokens = 1200` (keeping per-run cost `< $0.01 USD`).
   - Option B (if testing with reasoning enabled): raise `max_output_tokens` to `4096` (and adjust `max_total_tokens_budget` to `240,000`, est. cost still `< $0.04 USD` on `deepseek-v4-flash`) so reasoning never starves final `content`.
2. **Capture `finish_reason` & `reasoning_tokens` in `telemetry_meta.json`**:
   - Record `finish_reason: data.choices[0].finish_reason`, `reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? null`, and `answer_chars: content.length` for every call (kept strictly in `private_audit/telemetry_meta.json`, never in `grader_pack/`).
3. **Add Answer-Validity Gate (Distinguish HTTP 200 vs Valid Completion)**:
   - Track `valid_non_empty_stop_rate` (`finish_reason === "stop"` AND `content.trim().length > 0`).
   - Print a hard warning / non-zero validity flag (e.g., fail-fast or block blind-pack promotion if empty rate `> 5%` or truncated rate `> 10%`) so an empty-answer run is caught immediately before spending reviewer time on Stage 1 blind grading.
4. **Offline Mock Unit Tests**:
   - Add mock tests in `test_eval_harness.mjs` verifying `finish_reason="length"` + `content=""` triggers the answer-validity gate and records `reasoning_tokens` cleanly.
