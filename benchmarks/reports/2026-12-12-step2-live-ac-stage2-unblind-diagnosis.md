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

## 3. Evidence and limits of the diagnosis

All 32 anomalous outputs (30 empty and 2 truncated) hit `api_output_tokens == 800`. The eight complete answers fell below that ceiling. Reasoning exhausting the shared output budget is a **high-confidence hypothesis**. The historical log omitted both `finish_reason` and `reasoning_tokens`, so it cannot establish that reasoning caused every anomaly. The negative controls also cannot establish that injected context caused extra reasoning.

The old harness sent no reasoning control and accepted HTTP success with empty content. OpenRouter's generic flags cannot guarantee provider-side enforcement. Any re-run requires fresh owner authorization and must begin its outbound phase with an identical-config synthetic probe containing no private context.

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

## 5. Re-run requirements

Pin the same model and provider for the probe and both arms, disable fallback and reasoning, and send `max_tokens: 1600`. For the probe and every task response, require an exact returned `model` match, a matching `provider` slug (case-insensitive), explicit numeric `usage.completion_tokens_details.reasoning_tokens === 0` and no reasoning output. If the provider omits a required field or returns an invalid value, stop immediately and report the failure privately. A failed probe permits zero private requests. Keep response metadata in private audit files and discard reasoning text. Stop on the first failure. Only 40 valid answers across 20 complete pairs may enter a new blind pack. See the [fresh authorization brief](2026-12-12-step2-live-ac-authorization-brief.md).
