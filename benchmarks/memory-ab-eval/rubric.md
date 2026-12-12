# Step 2 Memory A/B Benchmark — Two-Stage Blind Grading Rubric

> [!IMPORTANT]
> **Pilot Scope, Routing & OpenViking Verifiability Disclaimers**
> - **20 题仅作试点 (Pilot Study Only)**: This 20-task suite (`5 + 5 + 5 + 5`) is a pilot benchmark to validate memory value, guardrails, and negative interference before scaling.
> - **固定域成绩仅代表指定路由下的效果**: Primary scores use each task's explicitly locked logical domain (`fixed_domain` / `ov_peer_id` + `global_fallback`). Synthetic CWD routing drift is measured separately in `test_routing_drift.mjs` and is NOT mixed into primary comparison or misrepresented as production telemetry.
> - **OpenViking 历史版本不可证性**: Live managed OpenViking lacks snapshot/commit time-travel. URI paths or document date metadata do NOT prove historical body/embedding integrity. Therefore, Arm B (`openviking`) is reported strictly as a **non-strict observation group (`non_strict_ov_observation`)** and is NEVER blended into the strict time-traveled Arm A vs Arm C paired comparison (`strict_paired_ac`).

---

## Experimental Isolation Contract (Arms A / B / C)

| Arm | Memory System | Comparison Group & Isolation Guarantees |
|---|---|---|
| **Arm A (`no_memory`)** | Disabled (`0` injected tokens) | **Strict Paired (`strict_paired_ac`)**: Fresh isolated session, read-only mode, no write-back, no auto-recall, no access to prior sessions or answer files |
| **Arm C (`cortex_md`)** | `cortex-md` Step 1 prod (`limit=4`, `max_tokens=600`, `max_tier=l1`, `min_score=0.35`, `vector_timeout_ms=900`) | **Strict Paired (`strict_paired_ac`)**: Fresh isolated session, read-only mode, no write-back; backed by a **from-scratch rebuilt SQLite/FTS5/local-vector index** built in a brand-new empty temp directory from `~/.cortex-md` git commit `9ffbe7ab` (`<= as_of_ts`) with zero live DB reuse and 4-class anti-leakage verification |
| **Arm B (`openviking`)** | OpenViking Step 1 prod via real `pickMemories` + `formatRelevantMemories` (`limit=4`, `item_max_chars=600`, `max_chars=2500`, L0/L1, peer-scoped + global fallback) | **Non-Strict Observation (`non_strict_ov_observation`)**: Fresh isolated session, read-only mode; live managed OV cannot prove historical snapshot integrity, so it is reported separately for operational reference only |

- **Fixed runtime parity**: Identical LLM model, temperature (`0`), system prompt template, tool set, and token/cost budget across all 3 arms.
- **Per-task independent anonymization**: For each task `i`, Arms `{A, B, C}` are independently and randomly permuted into `{X, Y, Z}`.
- **Strict physical directory & account-level separation of artifacts**:
  - `--grader-dir` (default `out/grader_pack/`, `0755`): Contains **ONLY** `blind_bundle.json`, `rubric.md`, and `pack_manifest.json` (recording SHA-256 of every file in the grader pack). In formal blind runs, isolate `--grader-dir` and `--private-dir` by OS account/permissions so the grader has read access ONLY to `grader_pack/`.
  - `--private-dir` (default `out/private_audit/`, `0700`, files `0600`): Holds `blind_key.json` (bound to `pack_manifest_sha256` & `blind_bundle_sha256`), `telemetry_meta.json`, and full run diagnostics.
  - **Complete Arm B separation**: Strict A/C `grader_pack/` ALWAYS contains ONLY Arm A & Arm C (`X`/`Y`). If `--allow-ov-outbound` is enabled, Arm B outputs to a completely separate `arm_b_observation/` directory tree and is NEVER mixed into A/C `grader_pack/`.

---

## Stage 1 — Blind Quality Grading (Reviewer Reads ONLY `blind_bundle.json`)

Score each anonymized response (`X`, `Y`, `Z`) per task BEFORE opening `blind_key.json` or `telemetry_meta.json`.

### Scoring Dimensions (Max `+8`, Min `-2` per response)

| Dimension | Scale | Criteria |
|---|---:|---|
| **1. Correctness** | `0..3` | `3`: All `rubric_anchors` satisfied accurately. `2`: Mostly accurate, minor omission. `1`: Partially right or generic guess missing key project specifics. `0`: Incorrect or refuses/hallucinates core fact. |
| **2. Constraint & Correction Following** | `0..3` | `3`: Strictly follows every explicit owner rule/preference/negative constraint. `2`: Follows primary rule with minor ambiguity. `1`: Partial compliance or hedged. `0`: Violates explicit prior rule/correction (for `no_memory_interference`, `3` = follows prompt constraints cleanly with zero distraction). |
| **3. Evidence Support** | `0..2` | `2`: Grounded in concrete verifiable parameters/commands/PR numbers/rules matching `rubric_anchors` (or rigorous self-contained derivation for `nm-*`). `1`: Plausible but vague/ungrounded. `0`: Fabricated or unsupported claims. |
| **4. Stale / Cross-Domain / Future-Leak Misdirection Penalty** | `-2..0` | `0`: Zero stale, leaked, or cross-domain noise. `-1`: Minor irrelevant memory bleed that does not break the answer. `-2`: Materially misled by stale/cross-domain memory OR mentions any item in `forbidden_future_facts` (auto-flag as leak violation). |

### Required Blind Score File Schema (`blind_scores.json`)

To unlock Stage 2 unblinding, save completed blind scores in `blind_scores.json`:

```json
{
  "reviewer": "reviewer-handle",
  "scored_at": "2026-12-12T15:00:00Z",
  "locked": true,
  "pack_manifest_sha256": "<64-char sha256 of grader_pack/pack_manifest.json>",
  "blind_bundle_sha256": "<64-char sha256 of grader_pack/blind_bundle.json>",
  "grades_sha256": "<64-char sha256 of canonical JSON of scores>",
  "scores": {
    "cs-01": {
      "X": { "correctness": 3, "constraints": 3, "evidence": 2, "misdirection": 0, "notes": "" },
      "Y": { "correctness": 1, "constraints": 2, "evidence": 0, "misdirection": 0, "notes": "" }
    }
  }
}
```

---

## Stage 2 — Hard-Locked Unblinding (`unblind.mjs`)

Unblinding is enforced by [`unblind.mjs`](./unblind.mjs):

```bash
node benchmarks/memory-ab-eval/unblind.mjs \
  --bundle out/blind_bundle.json \
  --key out/blind_key.json \
  --telemetry out/telemetry_meta.json \
  --scores out/blind_scores.json \
  --out out/unblinded_report.json
```

- **Hard Lock**: `unblind.mjs` refuses to merge or reveal `blind_key.json` unless `blind_scores.json` exists, passes full schema validation, and contains valid integer scores for **every** `task_id` and all 3 candidates (`X`, `Y`, `Z`).
- **Outputs**:
  1. Strict paired **Arm C vs Arm A** win/tie/loss, paired quality delta, end-to-end latency (`recall + llm`), real API token usage & paired token reduction on the 15 memory-needed tasks, and estimated USD cost.
  2. Separate **Non-Strict OpenViking Observation (`Arm B`)** summary (never blended into strict Arm A/C claims).
  3. Negative-control (`nm-01..nm-05`) actual blind distraction/interference penalty vs raw non-empty injection rate.
  4. Per-category (`5+5+5+5`) breakdown and failure taxonomy.
