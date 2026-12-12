# Step 2.5 · Held-out offline retrieval gates · 12 December 2026

**Keep the live gate unchanged.** Neither single factor improved answer coverage or prevented a false injection. The 0.42 pure-vector floor reduced mean control length by 23.83 tokens. Cross-language retention cannot be established because baseline recalled zero targets.

## Lock and attribution

[Task lock (local bf6d1c3, rebased unchanged as 331f9c1)](../../benchmarks/memory-ab-eval/heldout_tasks.json) preceded candidate execution. SHA-256 was `9b8d87ee435d4c0762307982df7944ed96c156179e260c97b16daaf9e5d88e46`. The 18 fixed prompts and answer targets were checked against all 20 pilot tasks for disjointness. Six ordinary positives cover two tasks per domain, six Chinese paraphrases target English summaries, and six self-contained controls cover two per domain. The cross-language split has four maintainance targets and one each in strategy-tester and arrow. There was no post-result adjustment.

**Pilot attribution correction.** Only `nm-02` had zero-BM25 entries in the final formatted pack. `nm-01` had BM25 = 14.798254. The formatter dropped the sole BM25 = 0 candidate on `nm-04`. All three had positive-BM25 material in the pack. The pilot's 3/5 non-empty control rate cannot be attributed solely to zero-lexical vector collisions. See the [40ee568a ledger](2026-12-12-step2-pilot-6task-failure-audit.md).

## Held-out results

Coverage counts full / partial / none over the 12 positives. The harness checks case-insensitive anchor substrings anywhere in the final formatted text. Full requires all groups, partial requires some, and none means zero matches. Controls have no answer anchors. Cross recall requires the designated document ID in the final pack. False injection means any non-empty control pack. Tokens include formatting and empty packs. Time is mean local engine retrieval in milliseconds, excluding subprocess startup, formatting and token counting.

| Gate | Coverage | Cross recall | False injection | Mean tokens | Median tokens | Mean ms |
|---|---|---|---|---:|---:|---:|
| Baseline | 5/0/7 | 0/6 | 3/6 | 226.72 | 106.5 | 25.30 |
| F1 | 5/0/7 | 0/6 | 3/6 | 226.72 | 106.5 | 24.10 |
| F2 | 5/0/7 | 0/6 | 3/6 | 217.44 | 106.5 | 25.46 |
| Combined | 5/0/7 | 0/6 | 3/6 | 217.17 | 106.5 | 28.33 |

| Split (6 each) | Gate | Coverage | Cross recall | False injection | Mean tokens | Median tokens | Mean ms |
|---|---|---|---|---|---:|---:|---:|
| standard | Baseline | 5/0/1 | — | — | 422.33 | 499.5 | 23.88 |
| standard | F1 | 5/0/1 | — | — | 422.33 | 499.5 | 24.09 |
| standard | F2 | 5/0/1 | — | — | 418.33 | 490.5 | 25.26 |
| standard | Combined | 5/0/1 | — | — | 418.33 | 490.5 | 24.59 |
| cross | Baseline | 0/0/6 | 0/6 | — | 59 | 0 | 24.76 |
| cross | F1 | 0/0/6 | 0/6 | — | 59 | 0 | 23.01 |
| cross | F2 | 0/0/6 | 0/6 | — | 59 | 0 | 23.45 |
| cross | Combined | 0/0/6 | 0/6 | — | 59 | 0 | 21.54 |
| negative | Baseline | — | — | 3/6 | 198.83 | 106.5 | 27.25 |
| negative | F1 | — | — | 3/6 | 198.83 | 106.5 | 25.19 |
| negative | F2 | — | — | 3/6 | 175 | 106.5 | 27.65 |
| negative | Combined | — | — | 3/6 | 174.17 | 106.5 | 38.87 |

Only standard-3 (JIN-64) missed among the ordinary positives. All six cross-language targets were absent from BM25 top 48 and thus had gate BM25 zero. Only cross-5 received any text, 354 tokens with no target or anchor. **Retention relative to baseline is 0/0, undefined.** There is no evidence that F2 preserves successful synonym retrieval. Negative-2, negative-3 and negative-6 fired under every gate. F2 shortened negative-2 from 465 to 317 tokens while negative-6 grew from 515 to 520.

## Pilot regression only

Before evaluating variants, all 24 selected rows across cs-01, cs-03, cf-05, cf-01, cf-02 and me-02 matched the ledger in order, ID, six-decimal raw BM25 and vector scores, and full/cut/dropped formatter status. This verifies the recorded fields only. These six positives contain no dedicated cross-language or negative cases. Every task remained partial under the pilot rubrics. Combined increased cf-01 from 471 to 526 tokens.

| Gate | Coverage | Mean tokens | Median tokens | Mean ms |
|---|---|---:|---:|---:|
| Baseline | 0/6/0 | 509.67 | 495 | 35.46 |
| F1 | 0/6/0 | 509.67 | 495 | 37.82 |
| F2 | 0/6/0 | 509.67 | 495 | 38.44 |
| Combined | 0/6/0 | 518.83 | 511 | 37.91 |

## Reproduction and limits

Run `node benchmarks/memory-ab-eval/eval_retrieval_gate_offline.mjs` with stable Cargo on PATH, cached locked dependencies, the local memory Git history, installed plugin, sqlite3 and Python tiktoken. The [script](../memory-ab-eval/eval_retrieval_gate_offline.mjs) compiles a temporary archive of 40ee568a offline. It pins activation time to pilot run 1797112326693 and disables exposure recording. SQLite/FTS5 was rebuilt from 9ffbe7ab at the pilot cutoff, with 1,548 local-hash-256 documents, fixed logical domains, fresh copies for every task and gate, and zero access rows after recall. All 12 positive rubrics matched their designated L0/L1 sources.

- Baseline uses two top-48 lists, zero vector outside that list, and vector ≥0.35 or positive BM25 with vector ≥0.245.
- F1 retains exact cosine already computed in the store scan for BM25 top-48 misses in vector top 48. Only the gate uses those extra scores. Vector RRF still receives only original top-48 survivors.
- F2 alone raises the zero-BM25 vector floor to 0.42. Positive BM25 keeps its original floor. Combined applies both changes.
- RRF, domain prior, ACT-R, MMR and budget allocation run in the original Rust implementation. Limit 4, budget 600 and L1 ceiling apply throughout. The installed formatter then fits headers, IDs and bodies. Its estimated budget differs from measured o200k_base tokens.

The formatter SHA-256 was `0b3647f367e9863b5ce22d11a30d82137f1a094bc9c63629cd8ebe44bff922fb`. The offline vocabulary check verified `446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d`. Tables use the first run. A second run reproduced all 96 task-level coverage, target-hit and token results. Debug-build timings fluctuated and cannot establish a speed advantage.

The small sample and lexical proxy cannot establish answer quality. **local-hash-256 findings cannot be extrapolated directly to production semantic embeddings without testing real embeddings.** No external embedding, LLM, OpenRouter or OpenViking calls ran. No live threshold change or LLM evaluation is authorized.
