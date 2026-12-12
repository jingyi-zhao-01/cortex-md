# Step 2 Offline Dry-Run & Final Hardening Report (Rev.4 — Bubblewrap-Ready)

- **Captured at**: `2026-12-12T13:52Z` (`2026-12-12 05:52 PST`)
- **Mode**: `100% OFFLINE --dry-run` (`offline_only=true`, **`0` external network calls**, pre-seeded offline `o200k_base` vocab verified by SHA-256 before loading `tiktoken`)
- **Strict Paired Pack**: `Arm A (no_memory)` vs `Arm C (cortex_md)` (`X/Y` ONLY — Arm B is NEVER mixed into A/C `grader_pack/` under any flag combination; if `--allow-ov-outbound` is enabled, Arm B writes strictly to its own `arm_b_observation/` tree)
- **Artifacts**:
  - Suite: [`benchmarks/memory-ab-eval/tasks.json`](../memory-ab-eval/tasks.json) (`v2.2.0`, 20 tasks `5+5+5+5`)
  - Frozen Aliases: [`benchmarks/memory-ab-eval/frozen_aliases.json`](../memory-ab-eval/frozen_aliases.json) (`9ffbe7ab` snapshot)
  - Rubric: [`benchmarks/memory-ab-eval/rubric.md`](../memory-ab-eval/rubric.md) (account/directory separation + `pack_manifest_sha256` + `grades_sha256`)
  - Harness: [`benchmarks/memory-ab-eval/run_eval.mjs`](../memory-ab-eval/run_eval.mjs)
  - Hard-Locked Unblinder: [`benchmarks/memory-ab-eval/unblind.mjs`](../memory-ab-eval/unblind.mjs)
  - Offline Mock Unit Tests: [`benchmarks/memory-ab-eval/test_eval_harness.mjs`](../memory-ab-eval/test_eval_harness.mjs) (`6 / 6` suites PASS, `5.82 s`, `0` external calls)

> [!IMPORTANT]
> **Scope & Caveat Disclaimers**
> 1. **20 题仅作试点**；**固定域成绩仅代表指定路由下的效果**；`test_routing_drift.mjs` 的 `12/15 (80%)` 为**合成案例复现**。
> 2. **`local-hash-256` 延迟边界**：Arm C `17–20 ms` 仅代表受控离线 `local-hash-256` 试点，**不代表生产远程 embedding 延迟**。
> 3. **代理指标说明**：`o200k_base` 仅作跨组统一口径代理，词面 `full/partial/none` 仅作检索代理指标；实际 `--live` 计费采用真实 API `usage`，费用预留采用保守输入 token 上界 + 整数微美元向上取整。
> 4. **正式盲评权限隔离**：正式 `--live` 运行时应通过 `--grader-dir` 与 `--private-dir` 按 OS 账号/权限分离，确保评分人仅可读 `grader_pack/`。

---

## 1. Rev.4 Hardening Verification Matrix (`6 / 6` Offline Mock Suites PASS)

Executed with `TIKTOKEN_CACHE_DIR=/home/jingyi/.cache/tiktoken node --test benchmarks/memory-ab-eval/test_eval_harness.mjs` (`5.82 s`, `0` external calls):

| Test Suite | Hardening Guarantee Verified | Result |
|---|---|---|
| **Offline `tiktoken` Vocab Pre-Check** | Cold empty cache and corrupted `fb374d419588a4632f3f557e76b4b70aebbca790` both fail locally (`OFFLINE_TIKTOKEN_VOCAB_INVALID`) BEFORE spawning Python / loading `tiktoken`; pre-seeded cache verified against exact SHA-256 `446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d` | **PASS** |
| **4-Class Anti-Leakage Attacks** | Post-edit rewrite, backdated backfill, undated doc, and poisoned live `context.sqlite` (future vectors + `access_log`) all blocked/excluded | **PASS** |
| **Enhanced Order Invariance (6 Recalls)** | All `6` recalls (`3` forward + `3` reverse) return `ok=true`, non-empty `recalled_ids`, non-empty `formatted_context`, bit-for-bit identical results, and `access_log = 0` | **PASS** |
| **Real Local Mock HTTP Server E2E** | Authorized flow against local `127.0.0.1` mock server (`3` requests: `2` A/C + `1` isolated Arm B) verifies real `usage` billing, `50.0%` paired total token reduction, `1.0` vs `0.0` pass rate, **complete Arm B isolation** (`arm_b_observation/` never mixed into A/C `grader_pack/`), `--grader-dir`/`--private-dir` separation, `pack_manifest.json` + `grades_sha256` lock, and **1-byte `rubric.md` tamper** blocking unblind with **`0` reads of `blind_key.json`** | **PASS** |
| **Global Deadline, Conservative Cost & Redirect Block** | Unified deadline enforced from `pipeline_start` (aborts BEFORE Phase 1 with `0` outbound); conservative input upper bound (`max(1.25*o200k, utf8/2, 2*cjk + ascii/3) + 64`) + `max_output_tokens` in integer micro-USD blocks critical margin (`0` outbound); real local HTTP `302` server blocked by `redirect: "error"` (`0` redirects followed); 4-path authorization checks (`0` outbound) | **PASS** |
| **Production Hook Parity & Bilingual Proxy** | Arm B formatter matches real `auto-recall.mjs` `pickMemories` + `formatRelevantMemories` byte-for-byte; bilingual synonym anchor proxy verified | **PASS** |

---

## 2. 100% Offline 20-Task `--dry-run` Results (Strict 2-Arm A/C Paired)

| Metric | Arm A (`no_memory`) | Arm C (`cortex_md`, offline `local-hash-256` pilot) | Notes |
|---|---:|---:|---|
| Tasks / Errors | `20` / `0` (`0.0%`) | `20` / `0` (`0.0%`) | `offline_only=true`, `0` outbound calls |
| Recall Latency P50 / P95 / Max | `0.0` / `0.0` / `0.0 ms` | `17.24` / `19.36` / `20.64 ms` | Offline `local-hash-256` pilot only |
| Injected Tokens Median / Avg (`o200k_base` proxy) | `0` / `0` | `474.0` / `422.95` | Verified offline vocab, zero downloads |
| **15 Memory-Needed**: Lexical Anchor Proxy | `0` full / `0` partial / `15` none | **`3` full / `12` partial / `0` none** | Retrieval proxy only |
| **5 Negative Controls**: Non-Empty Rate | `0 / 5` (`0.0%`) | `3 / 5` (`60.0%`, median `225.0` tok) | Non-empty rate only; does NOT block run |
| Temporal / Future Leak Violations | `0` | `0` | 4-class audit clean (`reused_live_sqlite=false`, `reused_live_aliases=false`) |

---

## 3. Pending Owner Authorization Before `--live` (Hard-Blocked by Default)

1. **Outbound Authorization Flags**: `--allow-private-outbound` (required for LLM); `--allow-ov-outbound` (optional, outputs to isolated `arm_b_observation/`); `--allow-remote-embed` (optional, default offline `local-hash-256`).
2. **Fixed Endpoint & Model**: `https://openrouter.ai` (`redirect: "error"`), `deepseek/deepseek-v4-flash` (temperature `0`, `max_output_tokens = 800`).
3. **Conservative Hard Caps**: `max_total_tokens_budget = 120,000`, `max_total_cost_usd = $0.50` (integer micro-USD conservative reservation), `per_request_timeout_ms = 30,000 ms`, `total_run_timeout_ms = 300,000 ms` (unified from process start).
4. **Grader Separation**: Pass `--grader-dir` (grader-readable only) and `--private-dir` (`0700` / `0600`, operator-only); unlock via `unblind.mjs` only after `blind_scores.json` is locked with `pack_manifest_sha256` and `grades_sha256`.
