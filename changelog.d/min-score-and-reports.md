### Added
- Raw-score relevance gate (`min_score`) in `cortex-algo` (`AssembleRequest::min_score`, `AssembledItem::raw_bm25_score`, `AssembledItem::raw_vector_score`, `AssembleOutput::filtered_below_min_score`), `cortex-cli` (`--min-score`, `<dataDir>/config.json` `recall.min_score` fallback, `filtered_low_score` in `events.jsonl`), and MCP `context_recall`.
- Dedicated `benchmarks/reports/` archive with verified `v0.2.1` `huggingface/recall-eval` local (6-set) and OpenRouter (3-set) reports plus automatic timestamped `.json`/`.md` saving in `benchmarks/recall-eval/run_recall_eval.py`.
- Versioned Antigravity A/B recall hook scripts in `scripts/ab/` wired to `--min-score` with zero-injection handling on 0 hits.
- `changelog.d/` fragment workflow, `CHANGELOG.md`, `scripts/update-changelog.py`, and automated GitHub Release changelog integration in `.github/workflows/release.yml`.

### Fixed
- Unrelated short queries no longer normalize to RRF score `1.0` and pack irrelevant context items when `min_score > 0.0` is enabled.
