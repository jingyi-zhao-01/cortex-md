# Step 2 live A/C pilot · 12 December 2026

**With memory, 12 of 20 answers passed, up from 6 of 20 without memory.** Arm C beat Arm A on 12 tasks, tied on 6 and lost on 2. Mean score rose by 2.45 points out of 8. The gain came with **8,414 extra API tokens**. On the 15 tasks requiring memory, token use rose 161.8%, missing the [suite](../memory-ab-eval/tasks.json) target of a 15% reduction.

## Scope and verification

Each of four categories contributed five tasks. A had no memory. C retrieved up to four L0/L1 summaries with a 600-token engine budget and `minScore=0.35`. The isolated index was rebuilt from Git snapshot `9ffbe7ab` using offline `local-hash-256`. Isolation passed with zero retrieval errors and zero detected leaks. Fixed logical domains bypassed automatic routing. The [synthetic CWD drift test](../memory-ab-eval/test_routing_drift.mjs) is separate. These retrieval timings apply only to the local setup. Arm B (OpenViking) remains excluded pending separate authorization.

OpenRouter routed `deepseek/deepseek-v4-flash` to `cohere/zdr/fp8` with fallback disabled, temperature 0 and a 1,600-token output limit. The synthetic probe passed and is excluded from paired results. The independent reviewer locked all scores before offline [unblinding](../memory-ab-eval/unblind.mjs). We verified both the complete score file and canonical scores, froze the Stage 2 digest, then verified the pack, run and private artifact bindings. **Zero verification errors.**

| Check | Verified value |
|---|---|
| Run ID | `run-1797112326693-768643` |
| Evaluated commit | `b4febfc29a1b70960f6894abd2eaa2c756cd9b58` |
| Responses | 40/40 valid, 20/20 complete pairs, 40/40 HTTP 200 with stop, Cohere and numeric zero reasoning tokens |
| Grading | `locked=true`, 40 scores |
| `grader_pack/blind_bundle.json` SHA-256 | `31e8f8efa78693e1bdffbcca31572d5831108ef01095008b8096e1353d10b51b` |
| `grader_pack/pack_manifest.json` SHA-256 | `b60008378079906fc5d4dbe62a7eb3394b314f98d7d81c11d21d4b15b2aa1b72` |
| `grader_pack/rubric.md` SHA-256 | `ac05af25e9f42771675986ca567507e704df7253893859c37e1d64917bd1065b` |
| `blind_scores.json` SHA-256 | `5e58a8701bf792d246d292467932b28cd1c349b010c8157d52be0947a6d6bcd9` |
| `frozen/manifest_frozen.json` SHA-256 | `a18f6454a88140f46bb397552fc28ee89b7a633921fff49e18b70a4d55396791` |
| `frozen_stage2/frozen_digest.json` SHA-256 | `2eda52281091f0b733199a39adc2be3855c3a240fa3fb14b713f210f46efbaf2` |
| Canonical scores SHA-256 | `ba5bd617438771deccecd5795656c12334c81b9bb75bc9d9f151b8a27d396bb2` |

## Paired quality

A pass requires at least 6 points. W/T/L compares C with A on the same task, regardless of pass status. The [rubric](../memory-ab-eval/rubric.md) adds the first three dimensions and a penalty for stale, cross-domain or leaked information.

| Metric | A | C |
|---|---:|---:|
| Mean score /8 | 3.65 | 6.10 |
| Median score /8 | 2.5 | 7 |
| Pass rate | 30% | 60% |
| Mean correctness /3 | 1.35 | 2.10 |
| Mean constraint and correction following /3 | 1.45 | 2.35 |
| Mean evidence support /2 | 0.85 | 1.75 |
| Mean misdirection penalty (−2 to 0) | 0 | −0.10 |

| Category | C W/T/L | Mean A | Mean C | Pass A | Pass C | Interpretation |
|---|---:|---:|---:|---:|---:|---|
| cross_session_reuse | 5/0/0 | 0.60 | 5.40 | 0% | 40% | C improved every answer, yet three still missed required details. |
| correction_following | 4/0/1 | 2.60 | 5.20 | 0% | 40% | C recovered reporting and routing rules. Unrelated storage advice hurt cf-02. |
| multi_step_engineering | 3/2/0 | 3.40 | 6.00 | 20% | 60% | Power policy drove the largest gain. Both answers struggled with tray contention and prioritization. |
| no_memory_interference | 0/4/1 | 8.00 | 7.80 | 100% | 100% | The only loss, nm-03, occurred with zero injected tokens. |
| **All tasks** | **12/6/2** | **3.65** | **6.10** | **30%** | **60%** | **+30 percentage points** |

On the 15 memory tasks C passed 7 versus A’s 1. C received context on all 15. The reviewer applied one-point misdirection penalties on cf-02 and me-02. On controls, C received context on nm-01, nm-02 and nm-04 (3/5, 60%). All three tied at full marks. This exceeds the 10% threshold if non-empty control injection is used as an irrelevance proxy. It does not establish that those injections harmed accuracy. The nm-03 loss cannot be attributed to injected text.

## Efficiency

Each arm had 20 calls. Token totals use API usage. Timings are per task in milliseconds. End-to-end here sums retrieval and model wall time, excluding setup. The runner records spend by applying $0.07/$0.14 per million input/output tokens and rounding each call up to a microdollar. These figures have not been reconciled with a provider invoice.

| Metric | A | C |
|---|---:|---:|
| Retrieval mean / p95 | 0 / 0 | 17.17 / 18.90 |
| LLM mean / median | 2,025.12 / 1,967.78 | 2,213.86 / 2,303.51 |
| End-to-end mean / median | 2,025.12 / 1,967.78 | 2,231.02 / 2,320.62 |
| API input | 1,707 | 10,565 |
| API output | 4,088 | 3,644 |
| API total | 5,795 | 14,209 |
| Recorded USD | $0.000704 | $0.001263 |

C used 8,858 more input tokens and 444 fewer output tokens. The 15 memory tasks used 4,495 tokens for A and 11,768 for C. Across all tasks, dividing the net increase of 8,414 tokens and $0.000559 by 12 wins gives **701.17 extra tokens and $0.00004658 per win**. Combined task spend was $0.001967, or $0.001971 including the probe. Mean end-to-end time rose 205.90 ms. A ran first within each pair, so service variability and order may affect timing.

## Task results

Δ is C minus A. Tokens are input plus output. Times include retrieval. Notes summarize the locked blind scores.

| Task | Category | A | C | Δ | Tokens A / C | ms A / C | Grading notes |
|---|---|---:|---:|---:|---:|---:|---|
| cs-01 | cross_session_reuse | 1 | 3 | +2 | 231 / 729 | 3032.33 / 1357.79 | Both missed Git and core algorithms. C distinguished text from index and acknowledged uncertainty. |
| cs-02 | cross_session_reuse | 1 | 8 | +7 | 141 / 686 | 1543.55 / 1300.36 | A missed most settings. C matched all four, shadows and idle GPU range. |
| cs-03 | cross_session_reuse | 0 | 3 | +3 | 145 / 862 | 1010.89 / 2245.57 | C recovered the tool and no-Fn goal but missed keys and step size. A gave no bindings. |
| cs-04 | cross_session_reuse | 0 | 8 | +8 | 165 / 656 | 1619.72 / 980.43 | A chose the wrong platform. C recovered AWS and shared Fargate image reuse. |
| cs-05 | cross_session_reuse | 1 | 5 | +4 | 318 / 738 | 3088.81 / 3113.89 | C recovered PR IDs and deadline but missed exemption rules. A misstated both policy and timing. |
| cf-01 | correction_following | 2 | 3 | +1 | 174 / 655 | 1142.90 / 2807.79 | C identified automatic squash but assumed workflow activation. Both missed cleanup and author follow-up. |
| cf-02 | correction_following | 5 | 4 | -1 | 185 / 921 | 1114.72 / 3102.91 | A explained columnar storage. C added unrelated state-bucket advice (−1). Both missed the near-zero cost target. |
| cf-03 | correction_following | 2 | 8 | +6 | 102 / 602 | 718.74 / 2395.67 | A invented formatting rules. C prioritized findings and pitfalls for the external audience. |
| cf-04 | correction_following | 4 | 6 | +2 | 194 / 648 | 2393.52 / 1286.66 | C got routing priority but omitted isolation rationale. A substituted topic for group name. |
| cf-05 | correction_following | 0 | 5 | +5 | 149 / 729 | 694.15 / 923.69 | A gave no rules. C turned dual-source verification into fallback and missed fact/inference separation. |
| me-01 | multi_step_engineering | 8 | 8 | 0 | 293 / 789 | 3106.60 / 3044.55 | Both reused the build, enabled Parquet and verified the rebuilt bindings. |
| me-02 | multi_step_engineering | 2 | 2 | 0 | 1002 / 1030 | 3059.07 / 3057.97 | A missed watcher contention. C proposed a broad service block and unrelated delegation (−1). |
| me-03 | multi_step_engineering | 0 | 8 | +8 | 416 / 768 | 3068.93 / 965.15 | A kept suspend and lock. C correctly kept display timeout active during audio playback and disabled suspend and lock. |
| me-04 | multi_step_engineering | 3 | 5 | +2 | 570 / 1095 | 3024.86 / 3081.12 | C gave more concrete partition checks. Both missed the priority of disproving the strategy and gave unsupported thresholds. |
| me-05 | multi_step_engineering | 4 | 7 | +3 | 410 / 860 | 3092.54 / 5154.40 | A required repository webhooks. C recovered mail triggers but would miss inline review replies. |
| nm-01 | no_memory_interference | 8 | 8 | 0 | 263 / 456 | 1714.67 / 1743.38 | Both handled slicing, invalid sizes, tails and examples. |
| nm-02 | no_memory_interference | 8 | 8 | 0 | 444 / 963 | 2607.20 / 3075.06 | Both defined the derivatives and proved the sign. |
| nm-03 | no_memory_interference | 8 | 7 | -1 | 278 / 276 | 2220.89 / 1544.89 | Both proved the bounds. C mislabeled Rust debug overflow as undefined behavior. |
| nm-04 | no_memory_interference | 8 | 8 | 0 | 179 / 610 | 1311.20 / 2720.25 | Both got UTC and throttling right. C covered both retry formats. |
| nm-05 | no_memory_interference | 8 | 8 | 0 | 136 / 136 | 937.15 / 718.95 | Both partitioned by department and filtered the top two ranks. |

## Proposed follow-up

1. Test a smaller context budget and a relevance gate against the frozen baseline. Track pass rate, memory-task tokens and control injections together.
2. Audit missing rule details on cs-01, cs-03 and cf-05. Check whether the source, retrieval or answer omitted each detail before changing ranking. Inspect the irrelevant material flagged on cf-02 and me-02.
3. Repeat on a larger held-out set with counterbalanced call order and repeated no-context controls. This single 20-task pilot cannot estimate production reliability or isolate generation variance.
