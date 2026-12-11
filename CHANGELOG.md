# Changelog

All notable changes to `cortex-md` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [v0.5.0] - 2026-12-11

### Added
- Config-driven `cortex-md backup` and `cortex-md restore` subcommands supporting AWS S3 and S3-compatible endpoints (`endpoint_url` / `CORTEX_MD_BACKUP_ENDPOINT`), AES256 server-side encryption, `latest/` Markdown sync, full-history `.tar.zst` (`.tar.gz` fallback) snapshots with automatic retention pruning, and `last_backup_ts_ms` / `last_backup_ok` status in `cortex-md audit`.
- Rootless `systemd --user` backup timers (`cortex-md-backup.timer` daily snapshot and `cortex-md-backup-sync.timer` periodic sync) integrated into `cortex-md service install`, `status`, and `uninstall`.
- Forward-planning online and multi-machine architecture guide in `docs/online-architecture.md`.

### Fixed
- Made `cortex-md mcp --shared` frame-aware and resilient to shared daemon restarts (`systemctl --user restart cortex-md.service`), transparently reconnecting (re-spawning or retrying up to ~2s) on socket EOF/reset without dropping open MCP client sessions.

## [v0.4.0] - 2026-12-11

### Added
- Raw-score relevance gate (`min_score`) in `cortex-algo` (`AssembleRequest::min_score`, `AssembledItem::raw_bm25_score`, `AssembledItem::raw_vector_score`, `AssembleOutput::filtered_below_min_score`), `cortex-cli` (`--min-score`, `<dataDir>/config.json` `recall.min_score` fallback, `filtered_low_score` in `events.jsonl`), and MCP `context_recall`.
- Dedicated `benchmarks/reports/` archive with verified `v0.2.1` `huggingface/recall-eval` local (6-set) and OpenRouter (3-set) reports plus automatic timestamped `.json`/`.md` saving in `benchmarks/recall-eval/run_recall_eval.py`.
- Versioned Antigravity A/B recall hook scripts in `scripts/ab/` wired to `--min-score` with zero-injection handling on 0 hits.
- `changelog.d/` fragment workflow, `CHANGELOG.md`, `scripts/update-changelog.py`, and automated GitHub Release changelog integration in `.github/workflows/release.yml`.

### Fixed
- Unrelated short queries no longer normalize to RRF score `1.0` and pack irrelevant context items when `min_score > 0.0` is enabled.

## [v0.3.0] - 2026-12-11

### Added
- Automated memory consolidation (`cortex-md dream`) with LLM-assisted inbox promotion/merging, noisy zero-CTR memory archival to `.archive/`, and automatic git commit in the data directory.
- User-level `systemd` daemon and nightly dream timer management (`cortex-md service install|status|uninstall`).
- GitHub Actions CI (`ci.yml`) and Conventional Commit semantic release workflow (`release.yml`).

## [v0.2.2] - 2026-12-11

### Added
- Local `huggingface/recall-eval` benchmark harness (`benchmarks/recall-eval/run_recall_eval.py`) with exact parity to the official `score.py` scorer, persistent MCP evaluation mode, and FTS5 BM25 ablation.

## [v0.2.1] - 2026-12-11

### Added
- OpenRouter batch embedding support (`qwen/qwen3-embedding-8b`) with Matryoshka dimension truncation (`dimensions: 512`) and `<dataDir>/config.json` configuration.

### Performance
- ~210x faster `cortex-md sync` (~529 ms for 10k docs vs 111 s) by batching SQLite transactions during index synchronization.

## [v0.2.0] - 2026-12-11

### Added
- Pure-Rust workspace (`cortex-algo`, `cortex-store`, `cortex-cli`) delivering a single ~3 MiB native binary with ~2.7 MiB daemon VmRSS.
- Hybrid retrieval pipeline: SQLite FTS5 BM25 + vector cosine search, RRF fusion, domain priors, ACT-R activation decay, MMR diversity selection, and MCKP token-budget tier optimization (`uri`/`L0`/`L1`/`L2`).
- Zero-Tokio JSON-RPC 2.0 MCP stdio server, shared Unix socket idle auto-exit daemon, and rotating JSONL observability (`logs`, `audit`).
