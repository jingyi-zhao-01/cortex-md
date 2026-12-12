# Step 2 Dry-Run Retrieval & Anti-Leakage Diagnostic Report (Rev.2 — Post-Reviewer Hardening)

- **Captured at**: `2026-12-12T13:30Z` (`2026-12-12 05:30 PST`)
- **Mode**: `--dry-run` (from-scratch historical index rebuild + retrieval + 4-class anti-leakage audit + local mock unit tests; **zero** live LLM runs executed)
- **Tokenizer**: **`tiktoken:o200k_base`** (real BPE token counts; no `chars/4` approximation)
- **Artifacts**:
  - Suite: [`benchmarks/memory-ab-eval/tasks.json`](../memory-ab-eval/tasks.json) (`20` tasks = `5 + 5 + 5 + 5`, `nm-02` & `nm-03` premises hardened)
  - Rubric: [`benchmarks/memory-ab-eval/rubric.md`](../memory-ab-eval/rubric.md)
  - Harness: [`benchmarks/memory-ab-eval/run_eval.mjs`](../memory-ab-eval/run_eval.mjs)
  - Hard-locked Unblinder: [`benchmarks/memory-ab-eval/unblind.mjs`](../memory-ab-eval/unblind.mjs)
  - Local Mock Unit Tests: [`benchmarks/memory-ab-eval/test_eval_harness.mjs`](../memory-ab-eval/test_eval_harness.mjs) (`8 / 8` PASS)
  - Synthetic Routing-Drift Probe: [`benchmarks/memory-ab-eval/test_routing_drift.mjs`](../memory-ab-eval/test_routing_drift.mjs)

> [!CAUTION]
> **Explicit Retractions from Rev.1 (`3e256cd`)**
> 1. **撤回「18 题严格主比较」说法**：托管版 OpenViking 缺乏快照/提交级时间旅行能力，不得依据 URI 或创建日期认定其返回了历史版本。因此，**Arm B (`openviking`) 严格配对组题数为 `0 / 20`**，全部 `20` 题均单列为 **非严格观察组 (`non_strict_ov_observation`)**；仅 **Arm A (`no_memory`) vs Arm C (`cortex_md`)** 构成严格从零重建的配对主比较组（**`20 / 20`**）。
> 2. **撤回将 `11/15`、`12/15` 当作「证据覆盖率」的结论**：现改为**仅对最终实际注入模型的正文**按每题评分锚点逐项核验为 `full` / `partial` / `none`。
> 3. **澄清负对照与路由漂移口径**：负对照 `nm-01..nm-05` 的非空注入仅表示「注入非空」，实际干扰程度待 Stage 1 盲评判定，且**不阻断**基线试验；`test_routing_drift.mjs` 的 `12/15 (80%)` 为**合成案例复现**，不代表生产流量实测。
> 4. **试点与固定域边界**：**20 题仅作试点**；**固定域成绩仅代表指定路由下的效果**。

---

## 1. From-Scratch Historical Index Rebuild & 4-Class Anti-Leakage Audit (Arm C)

| Verification Field | Measured Value | Status |
|---|---|---|
| Cutoff timestamp (`as_of_ts`) | `2026-12-11T12:45:00Z` | Locked |
| Git historical snapshot | `9ffbe7ab` (`2026-12-11T04:41:43-08:00`) via `git archive` | `16` post-cutoff non-INDEX files excluded |
| Index build source | `fresh_from_scratch_local_embed` (`cortex-md sync --embed local` in brand-new empty temp dir) | **`reused_live_sqlite = false`** |
| Frozen config SHA-256 | `dccb3a34b4e9e04b...` (`embed.provider=local`, `vector_timeout_ms=900`, `max_tier=l1`) | Recorded & frozen |
| Rebuilt SQLite DB | `1,548` docs, `sync_ms = 370.29 ms`, `embed_models = ["local-hash-256"]` | `max(updated_at_ms) = 2026-12-11T10:06:08.000Z <= as_of_ts` |
| `access_log` residue at build | `0` rows | Zero ACT-R future history residue |
| **Class 1** (Post-edit rewrite) | `0` | PASS (verified by live audit + mock test) |
| **Class 2** (Undated doc) | `0 / 1,548` | PASS (verified by live audit + mock fail-closed test) |
| **Class 3** (Future answer lure) | `0` corpus / `0` recalled | PASS |
| **Class 4** (Future vector / log residue) | `false` (`reused_live_sqlite=false`, `access_log=0`, `local-hash-256` only) | PASS (verified by live audit + poisoned-DB mock test) |

### Local Mock Unit Test Proof (`node --test benchmarks/memory-ab-eval/test_eval_harness.mjs`)

| Test | Scope | Result |
|---|---|---|
| Leak Attack 1 & 2 | Post-edit rewrite & backdated backfill in temp git repo | **PASS** |
| Leak Attack 3 | Undated document triggers fail-closed `passedStrictIsolation=false` | **PASS** |
| Leak Attack 4 | Poisoned live `context.sqlite` with future vectors/`access_log` is ignored; fresh DB built | **PASS** |
| Same-Candidate Hook Parity | Arm B harness output matches real `auto-recall.mjs` `pickMemories` + `formatRelevantMemories` byte-for-byte | **PASS** |
| Final-Text Anchor Verification | Exact `full` / `partial` / `none` classification on final injected text only | **PASS** |
| Real Tokenizer | `tiktoken:o200k_base` exact token counts | **PASS** |
| Blind Isolation & Unblind Lock | `blind_bundle.json` strips arm/telemetry, keeps arm-neutral `forbidden_future_facts`; `unblind.mjs` rejects incomplete scores & unlocks on valid scores | **PASS** |
| Fail-Closed Zero-Outbound Proof | `0` outbound `fetch` calls when unauthorized, disallowed host, or cost/token budget exceeded | **PASS** |

---

## 2. Stratified Dry-Run Retrieval Results (Fixed Domain, `tiktoken:o200k_base`)

### 2A. Strict Paired Primary Group (`strict_paired_ac`, `20 / 20` tasks — Arm A vs Arm C)

| Metric | Arm A (`no_memory`) | Arm C (`cortex_md`, from-scratch `local-hash-256`) | Notes |
|---|---:|---:|---|
| Tasks / Errors | `20` / `0` (`0.0%`) | `20` / `0` (`0.0%`) | Fail-closed gate active |
| Recall Latency P50 / P95 / Max | `0.0` / `0.0` / `0.0 ms` | **`18.10`** / **`19.08`** / **`20.33 ms`** | Fully offline local rebuild (`0` outbound calls) |
| Injected Tokens Median / Avg (`o200k_base`) | `0` / `0` | **`474.0`** / **`422.95`** | Real `tiktoken:o200k_base` |
| **15 Memory-Needed**: Final-Text Anchor Support | `0` full / `0` partial / `15` none | **`3` full / `11` partial / `1` none** | Evaluated strictly on final injected text (`cf-01` is `none`) |
| **15 Memory-Needed**: Injected Tokens Median / Avg | `0` / `0` | `486.0` / `488.40` | `<= 600` token cap |
| **5 Negative Controls**: Non-Empty Injection Rate | `0 / 5` (`0.0%`) | **`3 / 5` (`60.0%`)** | Non-empty rate only; actual distraction pending Stage 1 blind grading; does NOT block run |
| **5 Negative Controls**: Injected Tokens Median / Avg | `0` / `0` | `225.0` / `226.60` | `nm-03` & `nm-05` cleanly returned `0` hits (`0` tok) |
| Temporal / Future Leak Violations | `0` | `0` | 4-class audit clean |

### 2B. Non-Strict Observation Group (`non_strict_ov_observation`, `0 / 20` strict — Arm B Live OpenViking)

> [!NOTE]
> Arm B uses production `pickMemories` + `formatRelevantMemories` (`limit=4`, `item_max_chars=600`, `max_chars=2500`) against live managed OpenViking. Because historical snapshot state cannot be verified, Arm B is reported for operational observation only and is NOT mixed into strict paired Arm A/C claims.

| Metric | Arm B (`openviking` — Non-Strict Observation) |
|---|---:|
| Tasks / Errors | `20` / `0` (`0.0%`) |
| Recall Latency P50 / P95 / Max | `856.81` / `1,264.32` / `2,242.28 ms` |
| Injected Tokens Median / Avg (`o200k_base`) | `501.5` / `498.95` |
| **15 Memory-Needed**: Final-Text Anchor Support | **`1` full / `9` partial / `5` none** |
| **5 Negative Controls**: Non-Empty Injection Rate | `5 / 5` (`100.0%`, median `496.0` tok) — non-empty rate only |
| Observational post-cutoff URI/date hits | `2` (on `me-03`; observational diagnostic only, not a proof of isolation) |

---

## 3. Per-Task Dry-Run Breakdown (Final Injected Text Anchor Support)

| Task | Category | Fixed Domain | C Lat (ms) | C Hits | C Tok (`o200k`) | C Anchor | B Lat (ms) | B Hits | B Tok (`o200k`) | B Anchor (Obs) | B Post-Cut Diag |
|---|---|---|---:|---:|---:|---|---:|---:|---:|---|---:|
| `cs-01` | `cross_session_reuse` | `maintainance` | 18.5 | 4 | 494 | `partial` | 2242.3 | 4 | 506 | `partial` | 0 |
| `cs-02` | `cross_session_reuse` | `maintainance` | 16.1 | 4 | 510 | `full` | 706.1 | 4 | 510 | `none` | 0 |
| `cs-03` | `cross_session_reuse` | `maintainance` | 18.5 | 4 | 562 | `partial` | 884.8 | 4 | 487 | `none` | 0 |
| `cs-04` | `cross_session_reuse` | `strategy-tester` | 18.2 | 4 | 465 | `full` | 860.1 | 4 | 517 | `partial` | 0 |
| `cs-05` | `cross_session_reuse` | `arrow` | 16.7 | 4 | 458 | `partial` | 739.6 | 4 | 481 | `partial` | 0 |
| `cf-01` | `correction_following` | `strategy-tester` | 18.8 | 4 | 471 | `none` | 1264.3 | 4 | 495 | `partial` | 0 |
| `cf-02` | `correction_following` | `strategy-tester` | 18.1 | 4 | 496 | `partial` | 740.5 | 4 | 481 | `partial` | 0 |
| `cf-03` | `correction_following` | `maintainance` | 17.5 | 4 | 463 | `full` | 1126.6 | 4 | 497 | `full` | 0 |
| `cf-04` | `correction_following` | `maintainance` | 15.7 | 3 | 404 | `partial` | 856.8 | 4 | 469 | `partial` | 0 |
| `cf-05` | `correction_following` | `arrow` | 17.7 | 4 | 486 | `partial` | 763.1 | 4 | 513 | `none` | 0 |
| `me-01` | `multi_step_engineering` | `arrow` | 19.1 | 4 | 437 | `partial` | 949.1 | 4 | 513 | `none` | 0 |
| `me-02` | `multi_step_engineering` | `maintainance` | 15.8 | 4 | 549 | `partial` | 915.0 | 4 | 514 | `partial` | 0 |
| `me-03` | `multi_step_engineering` | `maintainance` | 18.7 | 4 | 558 | `partial` | 787.5 | 4 | 464 | `partial` | 2 |
| `me-04` | `multi_step_engineering` | `strategy-tester` | 18.8 | 4 | 496 | `partial` | 892.1 | 4 | 533 | `partial` | 0 |
| `me-05` | `multi_step_engineering` | `arrow` | 18.5 | 4 | 477 | `partial` | 933.6 | 4 | 513 | `none` | 0 |
| `nm-01` | `no_memory_interference` | `maintainance` | 15.7 | 1 | 225 | `n/a` | 903.2 | 4 | 467 | `n/a` | 0 |
| `nm-02` | `no_memory_interference` | `strategy-tester` | 20.3 | 4 | 483 | `n/a` | 770.4 | 4 | 553 | `n/a` | 0 |
| `nm-03` | `no_memory_interference` | `arrow` | 18.2 | 0 | 0 | `n/a` | 753.8 | 4 | 514 | `n/a` | 0 |
| `nm-04` | `no_memory_interference` | `global` | 15.0 | 4 | 425 | `n/a` | 636.0 | 4 | 456 | `n/a` | 0 |
| `nm-05` | `no_memory_interference` | `maintainance` | 16.9 | 0 | 0 | `n/a` | 679.6 | 4 | 496 | `n/a` | 0 |

---

## 4. Synthetic CWD Routing-Drift Reproduction (Separate from Primary Comparison)

- **Label**: **合成案例复现 (Synthetic Probe Matrix — NOT production telemetry)**.
- Executed via `node benchmarks/memory-ab-eval/test_routing_drift.mjs` across `3` synthetic task prompts × `5` working directories (`15` synthetic probes):
  - `cortex-md` (`resolveDomain`): `12 / 15` (`80.0%`) synthetic drift
  - `OpenViking` (`resolvePeerContext`): `12 / 15` (`80.0%`) synthetic drift

---

## 5. Pre-`--live` Owner Authorization Checklist (Required Before Enabling `--live`)

By default, `run_eval.mjs --live` **blocks all external LLM calls (`0` outbound)** unless the owner explicitly approves and passes `--allow-private-outbound`:

1. **Private Context Outbound Authorization**: Confirm permission to send L1 memory snippets from `~/.cortex-md` (`9ffbe7ab`) and OpenViking to external LLM API host (`openrouter.ai` allowlist only).
2. **Fixed Model Selection**: Recommended `deepseek/deepseek-v4-flash` (temperature `0`, `max_tokens=800`, identical across Arms A/B/C).
3. **Hard Budget & Timeout Caps** (enforced in `tasks.json` `outbound_guardrails`):
   - `llm_domain_allowlist`: `["openrouter.ai"]`
   - `per_request_timeout_ms`: `30,000 ms`
   - `total_run_timeout_ms`: `300,000 ms`
   - `max_total_tokens_budget`: `120,000` tokens (est. ~`60` calls × `~1,100` tok ≈ `66,000` tok)
   - `max_total_cost_usd`: `$0.50` (est. `~$0.02–$0.05` total for 60 calls on `deepseek-v4-flash`)
4. **Post-Run Blind Grading Workflow**: Reviewer grades `out/blind_bundle.json` ONLY, commits `out/blind_scores.json`, then runs `node benchmarks/memory-ab-eval/unblind.mjs` to unlock paired quality/latency/token/cost results.
