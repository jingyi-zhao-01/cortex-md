# Changelog

All notable changes to `cortex-md` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
