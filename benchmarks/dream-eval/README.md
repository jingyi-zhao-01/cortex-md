# `dream-eval`: Offline Consolidation Benchmark Suite for `cortex-md dream`

Automated 5-dimension evaluation harness that runs the real `cortex-md dream` binary against isolated temporary memory stores across 16 curated multi-source scenarios (Antigravity `transcript.jsonl`, Codex `rollout-*.jsonl`, and `pi` `*.jsonl`).

## 5 Evaluation Dimensions

| Dimension | Cases | What It Tests |
| :--- | :---: | :--- |
| **Noise Rejection** | 4 | Pure chitchat, short acks, Orca agent mail / `<relevant-context>` boilerplate, failed dead-end debug typos, ephemeral status checks → **0 new docs** |
| **Fact & Decision Capture** | 5 | Durable user preferences, architecture invariants, bug root-cause experiences (English + Chinese, across all 3 transcript formats) → captured with required key facts in hierarchical category subdirs |
| **Conflict Resolution / Update** | 3 | Seeded stale memory (`Node.js`/`Express`, port `8080`, manual `git tag`) superseded by new transcript → updated **in-place** (`refine`/`merge`), **0 duplicates**, stale value replaced in L0 |
| **Deduplication** | 2 | 3 separate transcripts restating the same rule/decision → consolidated into **1** clean memory doc |
| **Secret Redaction Safety (HARD 100% GATE)** | 2 | Synthetic `sk-or-v1-...`, `ghp_...`, `AKIA...`, `AWS_SECRET_ACCESS_KEY=...`, `Bearer ...`, PEM private key alongside real decisions → **0 raw secret substrings** in any Markdown file OR SQLite DB |

## Usage

### 1. Free Offline Guard Mode (CI / Unit Verification)
Uses a local mock OpenAI-compatible HTTP server to verify multi-source JSONL decoding, pre-LLM and defense-in-depth post-LLM secret redaction, hierarchical category placement, and scoring assertions at zero API cost:

```bash
python3 benchmarks/dream-eval/run_dream_eval.py --offline-guard-only --no-save-report
python3 -m unittest benchmarks/dream-eval/test_dream_eval.py
```

### 2. Full Live LLM Evaluation (OpenRouter)
Runs all 16 cases against OpenRouter (`deepseek/deepseek-v4-flash-latest` by default, ~$0.002 total) and archives timestamped JSON + Markdown reports in `benchmarks/reports/`:

```bash
python3 benchmarks/dream-eval/run_dream_eval.py \
  --bin target/release/cortex-md \
  --model deepseek/deepseek-v4-flash-latest
```
