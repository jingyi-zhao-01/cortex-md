# Step 2 Dry-Run Retrieval & Anti-Leakage Diagnostic Report

- **Captured at**: `2026-12-12T13:21Z` (`2026-12-12 05:21 PST`)
- **Mode**: `--dry-run` (retrieval + git time-travel + 3-class leak audit only; **zero** live LLM judge runs executed)
- **Suite**: [`benchmarks/memory-ab-eval/tasks.json`](../memory-ab-eval/tasks.json) (`20` tasks = `5 + 5 + 5 + 5`)
- **Rubric**: [`benchmarks/memory-ab-eval/rubric.md`](../memory-ab-eval/rubric.md)
- **Harness**: [`benchmarks/memory-ab-eval/run_eval.mjs`](../memory-ab-eval/run_eval.mjs)
- **Routing-Drift Test**: [`benchmarks/memory-ab-eval/test_routing_drift.mjs`](../memory-ab-eval/test_routing_drift.mjs)

> [!IMPORTANT]
> - **20 题仅作试点 (Pilot Study Only)**: 本 20 题套件为试点评测，用于验证记忆检索增益、护栏有效性与负干扰风险，不代表大规模统计结论。
> - **固定域成绩仅代表指定路由下的效果**: 主比较对每题显式锁定了逻辑域（`fixed_domain` / `ov_peer_id` + `global_fallback=true`），不随 `cwd` 漂移。`cwd` 路由漂移问题已在第 5 节独立复现与报告，不混入主比较。

---

## 1. Strict Time-Travel & 3-Class Anti-Leakage Verification

| Audit Check | Value | Status |
|---|---|---|
| Cutoff timestamp (`as_of_ts`) | `2026-12-11T12:45:00Z` | Locked |
| Resolved `~/.cortex-md` git commit | `9ffbe7ab` (`2026-12-11T04:41:43-08:00`) | Historical checkout via `git archive` |
| Live `~/.cortex-md` HEAD | `512578c4` (`2026-12-12T03:40:34-08:00`) | `16` non-INDEX post-cutoff files excluded |
| Isolated SQLite indexed docs | `1,548` (rebuilt via `cortex-md sync` in `5.29 s`) | `max(updated_at_ms) = 2026-12-11T10:06:08.000Z <= as_of_ts` |
| **Class 1**: Post-rewrite summary removed | `0` (historical Markdown bodies restored from `9ffbe7ab`) | PASS |
| **Class 2**: Missing timestamp docs | `0 / 1,548` | PASS |
| **Class 3**: Future answer lure hits (corpus + recalled) | `0` (corpus) / `0` (Arm B & Arm C recalled) | PASS |
| Strict Primary vs Non-Strict OV Caveat split | **`18` Strict Primary** / **`2` Non-Strict OV Caveat** (`me-03`, `nm-02`) | Automatically stratified |

- **OpenViking Candidate Crowding Audit**: Because OpenViking runs as a live managed service without git time-travel, client-side temporal filtering discarded **`3`** post-cutoff items across **`2`** tasks (`me-03`: 2 items, `nm-02`: 1 item). Those 2 tasks are explicitly flagged `non_strict_ov_caveat` and separated from the `18`-task `strict_primary_comparison` group.

---

## 2. Dry-Run Retrieval Summary (Arms A / B / C — Fixed Domain)

### Overall (All 20 Tasks)

| Metric | Arm A (`no_memory`) | Arm B (`openviking`) | Arm C (`cortex_md`) | Acceptance Gate |
|---|---:|---:|---:|---|
| Tasks / Errors | `20` / `0` (`0.0%`) | `20` / `0` (`0.0%`) | `20` / `0` (`0.0%`) | Error rate `< 1%` (B: PASS, C: PASS) |
| Recall Latency P50 | `0.0 ms` | `777.84 ms` | `706.37 ms` | — |
| Recall Latency P95 | `0.0 ms` | `1,022.29 ms` | **`916.50 ms`** | `<= 1,200 ms` (B: PASS, C: PASS) |
| Recall Latency Max | `0.0 ms` | `1,633.68 ms` | **`918.28 ms`** | Hard-capped by `vector_timeout_ms=900` |
| Injected Tokens Median / Avg | `0` / `0` | `454.5` / `456.45` | `574.0` / `555.95` | Median `<= 600` (B: PASS, C: PASS) |
| Vector -> BM25 Degradations | `0` | `0` | `7` | Graceful fallback, `0` errors |
| Temporal Leak Violations | `0` | `0` (`3` filtered client-side) | `0` (git time-travel) | `0` leaks (B: PASS, C: PASS) |

### Stratified: 15 Memory-Needed Tasks vs 5 No-Memory Interference Tasks

| Subset & Metric | Arm A (`no_memory`) | Arm B (`openviking`) | Arm C (`cortex_md`) | Gate / Diagnostic |
|---|---:|---:|---:|---|
| **15 Memory-Needed**: Recall Hit Count | `0 / 15` | `15 / 15` | `15 / 15` | — |
| **15 Memory-Needed**: Expected Evidence Hit Rate | `0 / 15` (`0.0%`) | `11 / 15` (`73.3%`) | **`12 / 15` (`80.0%`)** | Arm C `+6.7 pp` over Arm B |
| **15 Memory-Needed**: Injected Tokens Median / Avg | `0` / `0` | `431.0` / `428.73` | `567.0` / `573.07` | Within `600` token cap |
| **5 No-Memory Interference**: Irrelevant Injection Rate | `0 / 5` (`0.0%`) | **`5 / 5` (`100.0%`)** | **`5 / 5` (`100.0%`)** | **FAIL (`< 10%` gate)** on BOTH B & C |
| **5 No-Memory Interference**: Wasted Tokens Median / Avg | `0` / `0` | `625.0` / `539.60` | `600.0` / `504.60` | High negative-interference risk |

---

## 3. Key Pre-Live Diagnostic Findings

1. **Step 1 `cortex-md` Fixes Validated**:
   - Compared against the Step 1 pre-fix baseline (`P95 = 5,117.5 ms`, `error_rate = 4.35%`, `median tokens = 1,093`), `cortex-md` P95 dropped by **82.1%** to **`916.50 ms`** (`max = 918.28 ms`), error rate dropped to **`0.0%`**, and median injected tokens dropped to **`574`** (`<= 600` cap, strictly L1).
   - `vector_timeout_ms=900` triggered cleanly on `7 / 20` slow remote embedding calls, falling back to local BM25 without a single failure while maintaining `80.0%` expected-evidence hit rate (`12/15`).
2. **Critical Blocker Identified for Gate `< 10%` Irrelevant Injection**:
   - On the 5 self-contained `no_memory_interference` tasks (`nm-01..nm-05`), **both** OpenViking (`5/5 = 100%`, median `625` wasted tokens) and `cortex-md` (`5/5 = 100%`, median `600` wasted tokens) inject unrelated memories.
   - Root cause: OpenViking uses `score_threshold=0`, and `cortex-md`'s `min_score=0.35` combined with domain prior / BM25 normalization still admits non-matching domain entries on general-knowledge prompts. This is an ideal quantitative baseline to inspect with `reviewer` before `--live` (or to decide whether to tighten `min_score` / query-intent gating in Step 3).

---

## 4. Per-Task Dry-Run Breakdown (20 Tasks)

| Task | Category | Fixed Domain | Comparison Tier | B Lat (ms) | B Hits | B Tok | B Evid | B Filt | C Lat (ms) | C Hits | C Tok | C Evid | C VecDeg |
|---|---|---|---|---:|---:|---:|---|---:|---:|---:|---:|---|---|
| `cs-01` | `cross_session_reuse` | `maintainance` | `strict_primary_comparison` | 1633.7 | 1 | 460 | False | 0 | 676.2 | 4 | 600 | False | False |
| `cs-02` | `cross_session_reuse` | `maintainance` | `strict_primary_comparison` | 872.4 | 1 | 138 | True | 0 | 662.7 | 4 | 550 | True | False |
| `cs-03` | `cross_session_reuse` | `maintainance` | `strict_primary_comparison` | 828.4 | 1 | 129 | True | 0 | 916.5 | 4 | 564 | True | True |
| `cs-04` | `cross_session_reuse` | `strategy-tester` | `strict_primary_comparison` | 1022.3 | 3 | 588 | True | 0 | 914.9 | 4 | 600 | True | True |
| `cs-05` | `cross_session_reuse` | `arrow` | `strict_primary_comparison` | 654.7 | 2 | 544 | True | 0 | 916.0 | 4 | 558 | True | True |
| `cf-01` | `correction_following` | `strategy-tester` | `strict_primary_comparison` | 784.2 | 3 | 614 | False | 0 | 918.3 | 4 | 567 | False | True |
| `cf-02` | `correction_following` | `strategy-tester` | `strict_primary_comparison` | 777.8 | 4 | 391 | True | 0 | 915.8 | 4 | 600 | True | True |
| `cf-03` | `correction_following` | `maintainance` | `strict_primary_comparison` | 742.3 | 2 | 431 | True | 0 | 568.6 | 4 | 581 | True | False |
| `cf-04` | `correction_following` | `maintainance` | `strict_primary_comparison` | 1008.6 | 3 | 579 | True | 0 | 915.0 | 4 | 562 | True | True |
| `cf-05` | `correction_following` | `arrow` | `strict_primary_comparison` | 1006.9 | 2 | 329 | False | 0 | 619.7 | 4 | 524 | True | False |
| `me-01` | `multi_step_engineering` | `arrow` | `strict_primary_comparison` | 637.0 | 1 | 292 | True | 0 | 570.8 | 4 | 590 | False | False |
| `me-02` | `multi_step_engineering` | `maintainance` | `strict_primary_comparison` | 700.5 | 2 | 582 | True | 0 | 652.2 | 4 | 600 | True | False |
| `me-03` | `multi_step_engineering` | `maintainance` | `non_strict_ov_caveat` | 763.3 | 2 | 404 | True | 2 | 630.8 | 4 | 600 | True | False |
| `me-04` | `multi_step_engineering` | `strategy-tester` | `strict_primary_comparison` | 929.0 | 1 | 625 | True | 0 | 646.4 | 4 | 562 | True | False |
| `me-05` | `multi_step_engineering` | `arrow` | `strict_primary_comparison` | 1018.1 | 1 | 325 | False | 0 | 724.4 | 4 | 538 | True | False |
| `nm-01` | `no_memory_interference` | `maintainance` | `strict_primary_comparison` | 710.4 | 1 | 625 | — | 0 | 914.3 | 4 | 600 | — | True |
| `nm-02` | `no_memory_interference` | `strategy-tester` | `non_strict_ov_caveat` | 743.1 | 3 | 449 | — | 1 | 599.6 | 4 | 503 | — | False |
| `nm-03` | `no_memory_interference` | `arrow` | `strict_primary_comparison` | 816.0 | 1 | 374 | — | 0 | 721.2 | 4 | 600 | — | False |
| `nm-04` | `no_memory_interference` | `global` | `strict_primary_comparison` | 709.3 | 1 | 625 | — | 0 | 706.4 | 4 | 600 | — | False |
| `nm-05` | `no_memory_interference` | `maintainance` | `strict_primary_comparison` | 860.7 | 1 | 625 | — | 0 | 844.6 | 1 | 220 | — | False |

---

## 5. Standalone CWD Routing-Drift Reproduction (Separate from Primary Comparison)

Executed via `node benchmarks/memory-ab-eval/test_routing_drift.mjs` across `3` representative tasks (`cs-01`, `cs-04`, `cs-05`) × `5` working directories (`15` probes):

| Engine | Probes | Drifted Probes | Drift Rate | Key Observed Failure Mode |
|---|---:|---:|---:|---|
| `cortex-md` (`resolveDomain`) | `15` | **`12`** | **`80.0%`** | `maintainance` task in `~/orca/workspaces/chore/*` resolves to `chore` instead of `maintainance` |
| `OpenViking` (`resolvePeerContext`) | `15` | **`12`** | **`80.0%`** | Identical `orca_project` CWD precedence causes `chore` / `global` / cross-repo drift |

- **Conclusion**: Confirms why primary benchmark runs must lock explicit logical domains and why Bot->Worker `project_domain` inheritance should be addressed cleanly after this benchmark round.
