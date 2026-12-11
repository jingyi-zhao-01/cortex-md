# `cortex-md` Local Benchmark Harness for `huggingface/recall-eval`

Reproducible, zero-API-cost local benchmark harness for evaluating `cortex-md` on [`huggingface/recall-eval`](https://huggingface.co/datasets/huggingface/recall-eval): **676 coding-agent transcript recall questions** across English, Chinese, and Portuguese with message-level ground truth.

## Dataset Overview

`huggingface/recall-eval` consists of 6 sets (676 questions total):

| Set | Language | Questions | Sessions | Messages | Source |
|---|---|---:|---:|---:|---|
| `funes-memory` | `en` | 240 | 139 | 38,703 | Claude Code, Codex, pi traces |
| `sharegpt-en` | `en` | 100 | 2,000 | 6,738 | ShareGPT programming chats (EN) |
| `sharegpt-zh` | `zh` | 100 | 2,000 | 6,738 | ShareGPT programming chats (ZH) |
| `swe-chat-zh` | `zh` | 100 | 635 | 104,646 | SWE-chat + `woxQAQ/pi-web` |
| `swe-chat-pt` | `pt` | 36 | 153 | 39,414 | SWE-chat (Claude Code, Gemini CLI) |
| `thomasmustier-pi-sessions` | `en` | 100 | 715 | 161,068 | 16 `thomasmustier/*-sessions` datasets |

Downloaded Parquet/JSONL files and official `score.py` are cached under `~/.cache/cortex-md/recall-eval/` (never committed to git).

## Faithful Trace-to-Markdown Conversion (Zero Leakage)

- Only the sessions listed in each set's `sessions*.jsonl` are ingested into an isolated per-set `cortex-md` data directory under `<work_dir>/<set_name>/domains/<set_name>/`.
- Question files (`questions*.jsonl`), `gold`, and `quote` fields are **never** accessed during conversion or indexing.
- By default (`--chunk-strategy exchange`), each session is segmented into natural conversational exchanges (user turn + assistant/tool response window, capped by `--chunk-max-messages 6` and `--chunk-max-chars 6000`) so every non-empty message is covered without bloated chunks. Use `--chunk-strategy message` for 1-message-per-document indexing.
- Each chunk is rendered into `cortex-md`'s progressive-disclosure Markdown format:
  - YAML frontmatter (`id`, `domain`, `category: transcript`, `title`, `l0`, `tags`)
  - `## Overview` (L1 concise exchange summary + tool names)
  - `## Details` (L2 full messages including `reasoning_content`, `content`, `tool_calls`, and tool outputs)
- Each `doc_id` maps deterministically back to its exact `[{"session_id": ..., "message": ...}, ...]` list for exact `score.py` parity.

## Quick Start

### 1. Run Adapter Unit Tests

```bash
python3 -m unittest -v cortex-md-rs/benchmarks/recall-eval/test_adapter.py
```

### 2. Run Full Benchmark Against `cortex-md` (Persistent MCP Mode)

```bash
# Default: spawns ONE persistent `cortex-md mcp --dir <set_work_dir>` process per set
python3 cortex-md-rs/benchmarks/recall-eval/run_recall_eval.py \
  --cortex-bin cortex-md-rs/target/release/cortex-md \
  --max-tokens 1600 \
  --ablation \
  --output /tmp/recall-eval-report.json
```

Or run via `uv` (PEP 723 inline dependencies handle `pyarrow` and `huggingface_hub` automatically):

```bash
uv run cortex-md-rs/benchmarks/recall-eval/run_recall_eval.py \
  --cortex-bin cortex-md-rs/target/release/cortex-md
```

### 3. Common Options

```bash
# Filter by language (en, zh, pt) or explicit set names
python3 cortex-md-rs/benchmarks/recall-eval/run_recall_eval.py \
  --cortex-bin /path/to/cortex-md \
  --sets en,zh

# Sweep multiple token budgets (reuses the same synced index!)
python3 cortex-md-rs/benchmarks/recall-eval/run_recall_eval.py \
  --cortex-bin /path/to/cortex-md \
  --max-tokens 800,1600,3200

# Quick smoke run (first 10 questions per set)
python3 cortex-md-rs/benchmarks/recall-eval/run_recall_eval.py \
  --cortex-bin /path/to/cortex-md \
  --sets sharegpt-en,sharegpt-zh \
  --limit-questions 10

# Export official score.py-compatible hits.jsonl files for independent verification
python3 cortex-md-rs/benchmarks/recall-eval/run_recall_eval.py \
  --cortex-bin /path/to/cortex-md \
  --sets sharegpt-en \
  --hits-dir /tmp/recall-eval-hits

python3 ~/.cache/cortex-md/recall-eval/score.py \
  ~/.cache/cortex-md/recall-eval/sharegpt/questions-en.jsonl \
  /tmp/recall-eval-hits/budget_1600/sharegpt-en.jsonl
```

## Metrics Reported

- **Official `score.py` metrics**: `found@8` (primary), `hit@1`, `hit@5`, `MRR`, `Median Reply Size` (chars & estimated tokens in `<relevant-context>`), plus per-`kind` and per-language breakdowns.
- **System efficiency metrics**: Markdown conversion time, `cortex-md sync` time, query latency `P50 / P95 / P99` (ms), and live `VmRSS` (MiB) of the persistent `cortex-md mcp` process.
- **Ablation (`--ablation`)**: Runs an in-memory SQLite FTS5 BM25-only baseline (exact parity with `huggingface/recall-eval/baseline.py` CJK bigram tokenization) alongside `cortex-md`, and prints the published `recall-eval` BM25 reference numbers side-by-side.

## Published `recall-eval` Reference Baselines

From `huggingface/recall-eval` `README.md`:

| Set | Questions | BM25 `found@8` | BM25 `MRR` | BM25 reply p50 | `bge-reranker-v2-m3` `found@8` | `bge-reranker-v2-m3` `MRR` |
|---|---:|---:|---:|---:|---:|---:|
| `funes-memory` | 240 | 112 | 0.261 | 16.3k chars | 140 | 0.391 |
| `sharegpt-en` | 100 | 94 | 0.513 | 7.9k chars | 96 | 0.624 |
| `sharegpt-zh` | 100 | 85 | 0.403 | 3.7k chars | 96 | 0.626 |
| `swe-chat-zh` | 100 | 67 | 0.299 | 4.3k chars | 75 | 0.440 |
| `swe-chat-pt` | 36 | 28 | 0.444 | 20.9k chars | 29 | 0.575 |
| `thomasmustier-pi-sessions` | 100 | 58 | 0.369 | 17.3k chars | 74 | 0.491 |

## Verified `cortex-md` v0.2.1 Results (`max_tokens=1600`, persistent MCP mode)

### Full 6-Set Offline Baseline (`CORTEX_MD_EMBED_PROVIDER=local`)

| Set | Lang | Q | `hit@1` | `hit@5` | `found@8` | `MRR` | Reply p50 (chars / tok) | Sync (s) | P50 / P95 (ms) | VmRSS (MiB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `funes-memory` | `en` | 240 | 24 | 64 | 84 (35.0%) | 0.167 | 6,726 / 1,394 | 3.97 | 48.8 / 68.7 | 11.3 |
| `sharegpt-en` | `en` | 100 | 65 | 88 | 90 (90.0%) | 0.736 | 7,034 / 1,492 | 0.68 | 15.8 / 19.9 | 10.0 |
| `sharegpt-zh` | `zh` | 100 | 54 | 82 | 88 (88.0%) | 0.658 | 4,032 / 1,500 | 0.70 | 10.7 / 12.9 | 10.0 |
| `swe-chat-zh` | `zh` | 100 | 12 | 30 | 42 (42.0%) | 0.205 | 5,049 / 1,458 | 11.17 | 72.0 / 101.5 | 12.4 |
| `swe-chat-pt` | `pt` | 36 | 11 | 13 | 17 (47.2%) | 0.340 | 6,940 / 1,454 | 4.07 | 51.3 / 63.8 | 11.1 |
| `thomasmustier-pi-sessions` | `en` | 100 | 9 | 33 | 41 (41.0%) | 0.185 | 6,934 / 1,371 | 22.92 | 236.7 / 301.6 | 15.6 |
| **Overall (676 Q)** | — | **676** | **175** | **310** | **362 (53.5%)** | **0.382 macro / 0.341 micro** | — | — | — | **10.0–15.6** |

### OpenRouter `qwen/qwen3-embedding-8b@512` Comparison (`CORTEX_MD_EMBED_PROVIDER=openrouter`)

| Set | Lang | Q | `hit@1` | `hit@5` | `found@8` | `MRR` | Reply p50 (chars / tok) | Sync (s) | P50 / P95 (ms) | VmRSS (MiB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `funes-memory` | `en` | 240 | 52 | 103 | 123 (51.2%) | 0.307 | 6,848 / 1,424 | 481.23 | 617.2 / 2,572.8 | 13.1 |
| `sharegpt-en` | `en` | 100 | 69 | 97 | 98 (98.0%) | 0.813 | 7,030 / 1,487 | 127.85 | 629.7 / 3,335.8 | 11.6 |
| `sharegpt-zh` | `zh` | 100 | 67 | 98 | 98 (98.0%) | 0.811 | 4,098 / 1,499 | 146.55 | 630.4 / 2,203.8 | 11.8 |
| **Overall (440 Q)** | — | **440** | **188** | **298** | **319 (72.5%)** | **0.643 macro / 0.536 micro** | — | — | — | **11.6–13.1** |
