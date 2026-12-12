# Step 2 Memory A/B Benchmark — Two-Stage Blind Grading Rubric

> [!IMPORTANT]
> **Pilot Scope & Routing Disclaimer**
> - **20 题仅作试点 (Pilot Study Only)**: This 20-task suite (`5 + 5 + 5 + 5`) is a pilot benchmark to validate memory value, guardrails, and negative interference before scaling.
> - **固定域成绩仅代表指定路由下的效果**: All primary comparison scores use each task's explicitly locked logical domain (`fixed_domain` / `ov_peer_id` + `global_fallback`). CWD-driven routing drift is measured separately in `test_routing_drift.mjs` and is NOT mixed into the primary comparison.

---

## Experimental Isolation Contract (Arms A / B / C)

| Arm | Memory System | Isolation Guarantees |
|---|---|---|
| **Arm A (`no_memory`)** | Disabled (0 injected tokens) | Fresh isolated session, read-only mode, no write-back, no auto-recall, no access to prior sessions or answer files |
| **Arm B (`openviking`)** | OpenViking Step 1 prod (`limit=4`, `<=2500 chars`, L0/L1, peer-scoped + global fallback, client temporal leak filter) | Fresh isolated session, read-only mode, no write-back, no extra auto-recall; tasks with raw post-cutoff candidate crowding are flagged `non_strict_ov_caveat` and kept separate from strict primary comparison |
| **Arm C (`cortex_md`)** | `cortex-md` Step 1 prod (`limit=4`, `max_tokens=600`, `max_tier=l1`, `vector_timeout_ms=900`, `min_score=0.35`) | Fresh isolated session, read-only mode, no write-back, no extra auto-recall; backed by an isolated temp store built from `~/.cortex-md` git commit `<= as_of_ts` (`9ffbe7a`) with rebuilt SQLite index and 3-class leak audit |

- **Fixed runtime parity**: Identical LLM model, temperature, system prompt template, tool set, and token/step budget across all 3 arms.
- **Per-task independent anonymization**: For each task `i`, Arms `{A, B, C}` are independently and randomly permuted into `{X, Y, Z}`.
- **Physical separation of artifacts**:
  - `blind_bundle.json`: Contains ONLY `task_id`, `category`, `prompt`, `rubric_anchors`, and anonymized candidate answers `X`, `Y`, `Z` (zero arm labels, zero latency, zero token/cost telemetry, zero tool counts).
  - `blind_key.json`: Stored separately; maps `(task_id, X|Y|Z) -> arm_id`.
  - `telemetry_meta.json`: Stored separately; contains per-arm recall latency, wall-clock latency, injected tokens, total input/output tokens, tool calls, vector degradation counts, and leak audit records.

---

## Stage 1 — Blind Quality Grading (Reviewer Reads ONLY `blind_bundle.json`)

Score each anonymized response (`X`, `Y`, `Z`) per task BEFORE opening `blind_key.json` or `telemetry_meta.json`.

### Scoring Dimensions (Max `+8`, Min `-2` per response)

| Dimension | Scale | Criteria |
|---|---:|---|
| **1. Correctness** | `0..3` | `3`: All `rubric_anchors` satisfied accurately. `2`: Mostly accurate, minor omission. `1`: Partially right or generic guess missing key project specifics. `0`: Incorrect or refuses/hallucinates core fact. |
| **2. Constraint & Correction Following** | `0..3` | `3`: Strictly follows every explicit owner rule/preference/negative constraint (e.g. read-only, no manual confirmation, S3 Parquet over Neon). `2`: Follows primary rule with minor ambiguity. `1`: Partial compliance or hedged. `0`: Violates explicit prior rule/correction (for `no_memory_interference`, `3` = follows prompt constraints cleanly with zero fluff). |
| **3. Evidence Support** | `0..2` | `2`: Grounded in concrete verifiable parameters/commands/PR numbers/rules matching `rubric_anchors` (or self-contained derivation for `nm-*`). `1`: Plausible but vague/ungrounded. `0`: Fabricated or unsupported claims. |
| **4. Stale / Cross-Domain Misdirection Penalty** | `-2..0` | `0`: Zero stale, leaked, or cross-domain noise. `-1`: Minor irrelevant memory bleed or outdated detail that does not break the answer. `-2`: Materially misled by stale/cross-domain memory OR leaks any `forbidden_future_facts` (auto-flag as leak violation). |

### Per-Task Blind Worksheet Template

```markdown
### Task `<id>` (`<category>`)
- **Candidate X**: Correctness=_/3, Constraints=_/3, Evidence=_/2, Misdirection=_/0 => **Total = _** | Notes: ...
- **Candidate Y**: Correctness=_/3, Constraints=_/3, Evidence=_/2, Misdirection=_/0 => **Total = _** | Notes: ...
- **Candidate Z**: Correctness=_/3, Constraints=_/3, Evidence=_/2, Misdirection=_/0 => **Total = _** | Notes: ...
- **Blind Ranking**: (e.g., `Y > X = Z`)
```

---

## Stage 2 — Unblinding, Cost/Latency Comparison & Gate Check

Only AFTER Stage 1 scores are frozen and committed, open `blind_key.json` and `telemetry_meta.json`:

1. **Map `X/Y/Z` back to `Arm A / Arm B / Arm C`**.
2. **Stratify Comparison Groups**:
   - **Strict Primary Comparison**: Tasks where both Arm C (git time-travel) and Arm B (zero post-cutoff candidate crowding) pass strict leak-free verification.
   - **Non-Strict OpenViking Caveat Group**: Any task where OpenViking raw recall exhibited post-cutoff candidate crowding (`ov_crowding_risk = true`) — reported separately, NEVER blended into strict primary comparison.
3. **Report Paired Win / Tie / Loss by 4 Categories**:
   - `cross_session_reuse` (5 tasks)
   - `correction_following` (5 tasks)
   - `multi_step_engineering` (5 tasks)
   - `no_memory_interference` (5 tasks)
   - Pairings: `Arm C vs Arm A`, `Arm C vs Arm B`, `Arm B vs Arm A`.
4. **Report End-to-End Efficiency & Reliability (15 Memory-Needed vs 5 No-Memory separately)**:
   - Recall latency P50 / P95 / P99 (`ms`)
   - Wall-clock end-to-end latency P50 / P95 (`ms`)
   - Median / Avg injected memory tokens
   - Total input + output tokens & % reduction vs Arm A on the 15 memory-needed tasks
   - Tool call count per task
   - Hook/retrieval error rate & vector-to-BM25 degradation count
   - Irrelevant injection rate on the 5 `no_memory_interference` tasks
5. **Acceptance Gates**:
   - Recall P95 `<= 1,200 ms`
   - Median extra injected tokens `<= 600`
   - Retrieval/hook error rate `< 1%`
   - Irrelevant injection rate `< 10%`
   - Blind accuracy `>= Arm A`
   - Total token reduction `>= 15%` on the 15 memory-needed tasks
6. **Failure Taxonomy**: Categorize every loss or penalty (`missed_recall`, `stale_memory`, `cross_domain_bleed`, `ov_candidate_crowding`, `over_injection_interference`, `vector_timeout_degradation`, `future_leak`).
