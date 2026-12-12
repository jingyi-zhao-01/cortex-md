# Benchmark Reports

Saved evaluation runs for `cortex-md` on [`huggingface/recall-eval`](https://huggingface.co/datasets/huggingface/recall-eval) and related benchmarks.

## Index

| Date | Version | Benchmark | Embedding Mode | Scope | Overall `found@8` | Macro MRR | Peak VmRSS | Report |
|---|---|---|---|---|---:|---:|---:|---|
| 2026-12-11 | `v0.2.1` | `huggingface/recall-eval` | Local hash (`local-hash-256`) | 6 sets (676 Q) | 362 / 676 (53.6%) | 0.382 | 15.6 MiB | [Summary](./2026-12-11-v0.2.1-recall-eval.md) · [JSON](./2026-12-11-v0.2.1-recall-eval-local.json) |
| 2026-12-11 | `v0.2.1` | `huggingface/recall-eval` | OpenRouter (`qwen/qwen3-embedding-8b` @ 512d) | 3 sets (440 Q) | 319 / 440 (72.5%) | 0.644 | 13.1 MiB | [Summary](./2026-12-11-v0.2.1-recall-eval.md) · [JSON](./2026-12-11-v0.2.1-recall-eval-openrouter.json) |
| 2026-12-11 | `next` | `dream-eval` (5-dim consolidation) | OpenRouter (`deepseek/deepseek-v4-flash`) | 16 scenarios (5 dims) | 16 / 16 (100.0%) | 100% redaction | — | [Summary](./2026-12-11-dream-eval-deepseek-v4-flash.md) · [JSON](./2026-12-11-dream-eval-deepseek-v4-flash.json) |
| 2026-12-12 | `v0.7.0` | Live A/B & Observability Baseline (pre-Step 1) | OpenRouter (`qwen/qwen3-embedding-8b` @ 512d) | 154 A/B recalls (`115` B / `39` A) + `137` audit recalls | `90.4%` B / `100%` A (`4.35%` err B) | `P95 5118ms` B / `2593ms` A | `12.1 MiB` | [Baseline](./2026-12-12-step1-pre-fix-baseline.md) |

## Adding New Reports

Running `benchmarks/recall-eval/run_recall_eval.py` without `--output` automatically saves both `<YYYY-MM-DD>-<label>.json` and `<YYYY-MM-DD>-<label>.md` into this directory (with local binary paths scrubbed to `"cortex-md"`).
