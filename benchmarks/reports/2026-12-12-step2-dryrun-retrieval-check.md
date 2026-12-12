# Step 2 Offline Dry-Run & Hardening Report (Rev.3 — 100% Offline Verified)

- **Captured at**: `2026-12-12T13:40Z` (`2026-12-12 05:40 PST`)
- **Mode**: `100% OFFLINE --dry-run` (`offline_only=true`, **`0` outbound network calls**: no OpenViking HTTP, no remote embeddings, no LLM API)
- **Active Strict Arms**: `Arm A (no_memory)` vs `Arm C (cortex_md)` (`2-arm X/Y` strict paired); `Arm B (openviking)` is disabled by default unless `--allow-ov-outbound` is explicitly passed and is always isolated as a non-strict observation path.
- **Tokenizer**: `tiktoken:o200k_base` (**仅作跨组统一口径代理指标**；实际 `--live` 计费与成对总 token 降幅以目标模型真实 API `usage` 为准)
- **Artifacts**:
  - Suite: [`benchmarks/memory-ab-eval/tasks.json`](../memory-ab-eval/tasks.json) (`v2.2.0`, 20 tasks `5+5+5+5`, reviewed bilingual anchor synonym groups)
  - Frozen Historical Aliases: [`benchmarks/memory-ab-eval/frozen_aliases.json`](../memory-ab-eval/frozen_aliases.json) (exact `9ffbe7ab` snapshot; live `aliases.json` never read)
  - Rubric: [`benchmarks/memory-ab-eval/rubric.md`](../memory-ab-eval/rubric.md)
  - Harness: [`benchmarks/memory-ab-eval/run_eval.mjs`](../memory-ab-eval/run_eval.mjs)
  - Hard-Locked Unblinder: [`benchmarks/memory-ab-eval/unblind.mjs`](../memory-ab-eval/unblind.mjs)
  - Offline Mock Unit Tests: [`benchmarks/memory-ab-eval/test_eval_harness.mjs`](../memory-ab-eval/test_eval_harness.mjs) (`7 / 7` suites PASS, `0` external calls)
  - Synthetic Routing-Drift Probe: [`benchmarks/memory-ab-eval/test_routing_drift.mjs`](../memory-ab-eval/test_routing_drift.mjs)

> [!IMPORTANT]
> **Critical Scope & Methodology Disclaimers**
> 1. **20 题仅作试点 (Pilot Study Only)**；**固定域成绩仅代表指定路由下的效果**。
> 2. **`local-hash-256` 延迟边界**：本报告中 Arm C 的 `16–18 ms` 检索延迟仅代表受控离线 `local-hash-256` 试点，**绝不代表生产环境远程 embedding（OpenRouter）延迟**。
> 3. **词面锚点仅作代理指标**：最终注入正文的 `full / partial / none` 词面支持统计仅作检索代理指标（retrieval proxy），不可替代 Stage 1 盲评质量打分。
> 4. **OpenViking 非严格观察口径**：托管版 OpenViking 无法证明历史快照状态，严格配对主比较为 **Arm A vs Arm C (`20/20`)**，OpenViking 严格配对数为 **`0/20`**；若开启 `--allow-ov-outbound` 作为独立观察路径，检索失败时立即阻断报错，绝不送空上下文假装执行。
> 5. **负对照与路由漂移口径**：负对照 `nm-01..nm-05` 非空注入仅表示「注入非空」，实际干扰待盲评判定且**不阻断**基线；`test_routing_drift.mjs` 的 `12/15 (80%)` 为**合成案例复现**，非生产流量实测。

---

## 1. Offline Mock Unit Test Verification Matrix (`7 / 7` PASS, `0` External Calls)

Executed via `node --test benchmarks/memory-ab-eval/test_eval_harness.mjs` (`6.33 s`):

| Suite | Verified Invariants | Result |
|---|---|---|
| Leak Attack 1 & 2 | Post-edit rewrite (`FUTURE_REWRITE_SECRET_999`) & backdated backfill (`BACKFILL_ATTACK_TOKEN_777`) completely excluded by git time-travel | **PASS** |
| Leak Attack 3 & 4 | Undated doc fails strict isolation (`class2=1`); poisoned live `context.sqlite` (future vectors + `access_log`) is never reused (`reused_live_sqlite=false`, `access_log=0`) | **PASS** |
| Fix 2: Order Invariance & Zero Exposure | Forward (`t1,t2,t3`) vs Reverse (`t3,t2,t1`) recalls are **bit-for-bit identical**; baseline `context.sqlite` `access_log` remains **`0`** after both runs (per-task isolated DB copy) | **PASS** |
| Fix 1 & 5: 2-Arm A/C End-to-End + SHA-256 Lock | Full 2-arm (`X/Y`) offline pipeline -> `grader_pack/` vs `private_audit/` (`0600`) -> unlocked score (`locked: false`), tampered digest, tampered bundle, and out-of-root key path all fail with **`0` reads of `blind_key.json`** -> valid locked score unlocks and computes exact accuracy (`1.0` vs `0.0`) & paired total token reduction (`50.0%`) | **PASS** |
| Fix 3: 4-Path Zero-Outbound Proof | (1) Last task (`t2/2`) fails Phase 1 -> **`0`** Phase-2 LLM outbound; (2) Arm B retrieval failure -> **`0`** LLM outbound (never sends empty context); (3) unauthorized OV (`--allow-ov-outbound` off) -> **`0`** outbound; (4) unauthorized remote embed (`--allow-remote-embed` off) & unauthorized LLM (`--allow-private-outbound` off) -> **`0`** outbound | **PASS** |
| Fix 4: Guardrails & Redirect Block | Critical `input + max_output` cost reservation overflow -> **`0`** outbound; real local HTTP `302` server with `redirect: "error"` -> **`0`** redirects followed; non-HTTPS / disallowed host / disallowed model / expired unified global deadline -> **`0`** outbound | **PASS** |
| Production Hook Parity, Bilingual Proxy & Tokenizer | Arm B formatter matches real `auto-recall.mjs` `pickMemories` + `formatRelevantMemories` byte-for-byte; bilingual synonym anchor proxy & `tiktoken:o200k_base` verified | **PASS** |

---

## 2. 100% Offline 20-Task `--dry-run` Results (Strict 2-Arm A/C Paired)

### Isolated Store & Alias Audit
- **Git historical snapshot**: `9ffbe7ab` (`2026-12-11T04:41:43-08:00`), `as_of_ts = 2026-12-11T12:45:00Z`
- **Index rebuild**: Brand-new empty directory, `fresh_from_scratch_local_embed`, `reused_live_sqlite = false`, `1,548` docs (`max(updated_at_ms) = 2026-12-11T10:06:08.000Z <= as_of_ts`), `access_log_rows_at_build = 0`
- **Historical aliases**: `reused_live_aliases = false`, `aliases_source = git_archive_historical` (matching [`frozen_aliases.json`](../memory-ab-eval/frozen_aliases.json))
- **Per-task exposure isolation**: `per_task_isolated_db_copy = true` (every task runs against a disposable copy of `.index/context.sqlite`)
- **4-class leak audit**: `class1 = 0`, `class2 = 0`, `class3 = 0`, `class4 = false`
- **Output physical isolation**: `out/private_audit/dry-run-results.json` written with `0600` permissions inside `0700` directory.

### Strict Paired A/C Metrics (`offline_only=true`, `0` Outbound Calls)

| Metric | Arm A (`no_memory`) | Arm C (`cortex_md`, offline `local-hash-256` pilot) | Notes |
|---|---:|---:|---|
| Tasks / Errors | `20` / `0` (`0.0%`) | `20` / `0` (`0.0%`) | Phase 1 100% pass |
| Recall Latency P50 / P95 / Max | `0.0` / `0.0` / `0.0 ms` | `16.09` / `17.51` / `17.87 ms` | **Controlled offline `local-hash-256` only; NOT remote embedding latency** |
| Injected Tokens Median / Avg (`o200k_base` proxy) | `0` / `0` | `474.0` / `422.95` | Uniform proxy; `--live` billing uses target model API `usage` |
| **15 Memory-Needed**: Final-Text Lexical Anchor Proxy | `0` full / `0` partial / `15` none | **`3` full / `12` partial / `0` none** | **词面支持仅作代理指标** (bilingual synonym groups) |
| **15 Memory-Needed**: Injected Tokens Median / Avg | `0` / `0` | `486.0` / `488.40` | Within `600` token cap |
| **5 Negative Controls**: Non-Empty Injection Rate | `0 / 5` (`0.0%`) | `3 / 5` (`60.0%`, median `225.0` tok) | Non-empty rate only; does NOT block run |
| Temporal / Future Leak Violations | `0` | `0` | Clean |

---

## 3. Pending Owner Authorization Before `--live` (Hard-Blocked by Default)

No `--live` run can execute until the owner explicitly approves and confirms:
1. **Outbound Flags**:
   - `--allow-private-outbound`: required to send private L1 memory snippets to external LLM API.
   - `--allow-ov-outbound` (optional, default OFF): only if an independent non-strict OpenViking observation pass is also desired.
   - `--allow-remote-embed` (optional, default OFF): only if remote OpenRouter embeddings are explicitly approved for Arm C instead of offline `local-hash-256`.
2. **Allowed HTTPS Endpoint & Fixed Model**:
   - `llm_domain_allowlist`: `["openrouter.ai"]` (`https:` only, `redirect: "error"`)
   - `llm_model_allowlist`: `["deepseek/deepseek-v4-flash"]` (temperature `0`, `max_output_tokens = 800`)
3. **Hard Budget & Unified Global Deadline**:
   - `max_total_tokens_budget`: `120,000` (with pre-request `input + max_output` reservation)
   - `max_total_cost_usd`: `$0.50` (est. `~$0.015–$0.03` for 40 calls in strict 2-arm A/C)
   - `per_request_timeout_ms`: `30,000 ms`, `total_run_timeout_ms`: `300,000 ms` (unified global deadline)
4. **Stage 1 -> Stage 2 Blind Grading Lock**:
   - Grader receives ONLY `out/grader_pack/` (`blind_bundle.json` + `rubric.md`), commits `blind_scores.json` with `locked: true` and exact `blind_bundle_sha256`, then runs `unblind.mjs` against `out/private_audit/` (`0600`).
