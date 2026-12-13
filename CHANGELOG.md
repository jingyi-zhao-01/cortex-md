# Changelog

All notable changes to `cortex-md` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [v0.11.0] - 2026-12-13

### Added
- **recall**: scope task memory to verified Orca dispatches (#1)

## [v0.10.1] - 2026-12-12

### Changed
- **eval**: compare offline retrieval gates against locked tasks and pilot ledger
- **eval**: lock independent offline retrieval tasks and gate factors

## [v0.10.0] - 2026-12-12

### Added
- Optional Codex `UserPromptSubmit` hook recalls relevant context through the shared daemon and skips trivial prompts.

## [v0.9.10] - 2026-12-12

### Changed
- **eval**: audit Step 2 pilot 6-task missing details and mis-recall

## [v0.9.9] - 2026-12-12

### Changed
- **eval**: publish Step 2 live A/C unblinded benchmark report

## [v0.9.8] - 2026-12-12

### Fixed
- **eval**: pin Cohere ZDR routing and sanitize failure telemetry

## [v0.9.7] - 2026-12-12

### Fixed
- **eval**: require pinned response route and explicit zero reasoning on every call

## [v0.9.6] - 2026-12-12

### Fixed
- **eval**: probe pinned routing and require 20 valid Step 2 pairs

## [v0.9.5] - 2026-12-12

### Changed
- **benchmarks**: add Step 2 live A/C Stage 2 unblind and empty-answer root-cause diagnosis report

## [v0.9.4] - 2026-12-12

### Changed
- **benchmarks**: add external frozen digest binding, restore 0-request integration tests, update OpenRouter pricing, and add owner A/C authorization brief

## [v0.9.3] - 2026-12-12

### Fixed
- **benchmarks**: add offline tiktoken SHA256 pre-check, start-to-end global deadline, micro-USD cost bound, full-pack manifest lock, and Arm B isolation

## [v0.9.2] - 2026-12-12

### Fixed
- **benchmarks**: enforce 2-arm offline pipeline, per-task DB isolation, 2-phase zero-outbound gate, cost/redirect guardrails, and SHA256 unblind lock

## [v0.9.1] - 2026-12-12

### Fixed
- **benchmarks**: harden Step 2 eval with from-scratch rebuild, prod Hook parity, tiktoken, unblind lock, and outbound guardrails

## [v0.9.0] - 2026-12-12

### Added
- **benchmarks**: add Step 2 leak-free 20-task 3-arm memory A/B eval suite and dry-run report

## [v0.8.0] - 2026-12-12

### Added
- **Hard Vector Retrieval Timeout & Graceful BM25 Fallback**: Added configurable `recall.vector_timeout_ms` (default `900` ms, overrideable via `config.json` or `CORTEX_MD_VECTOR_TIMEOUT_MS`). On remote embedding timeout or HTTP/network error, `recall` degrades cleanly to pure BM25 results instead of failing, records `vector_degraded` and `vector_fallback_reason` in recall events/stats, and exposes `vector_degraded_count` and `vector_degraded_rate` in `cortex-md audit` / `context_audit`.
- **Recall Disclosure Tier Cap (`max_tier`)**: Added `max_tier` (`l0` | `l1` | `l2`, default `l2`) across `cortex-algo` (`AssembleRequest::max_tier`), `cortex-cli` (`--max-tier`, `recall.max_tier` in `config.json`, `CORTEX_MD_MAX_TIER`), and MCP `context_recall(max_tier=...)` so automated hooks can strictly cap disclosure at L1 without emitting L2 bodies.
- **Step 1 Pre-Fix Baseline Report**: Saved frozen live A/B and observability baseline under `benchmarks/reports/2026-12-12-step1-pre-fix-baseline.md`.

### Added
- **Hard Vector Retrieval Timeout & Graceful BM25 Fallback**: Added configurable `recall.vector_timeout_ms` (default `900` ms, overrideable via `config.json` or `CORTEX_MD_VECTOR_TIMEOUT_MS`) with graceful BM25 degradation and `vector_degraded` / `vector_fallback_reason` / `vector_degraded_count` / `vector_degraded_rate` telemetry in recall events and `cortex-md audit` / `context_audit`.
- **Recall Disclosure Tier Cap (`max_tier`)**: Added `max_tier` (`l0` | `l1` | `l2`, default `l2`) across `cortex-algo`, CLI (`--max-tier`), `config.json` (`recall.max_tier`), `CORTEX_MD_MAX_TIER`, and MCP `context_recall`.
- **Step 1 Pre-Fix Baseline Report**: Saved frozen live A/B and observability baseline under `benchmarks/reports/2026-12-12-step1-pre-fix-baseline.md`.

## [v0.7.0] - 2026-12-11

### Added
- **Multi-Source Incremental Transcript Scanning in `cortex-md dream`**: Native JSONL decoders for Antigravity (`transcript.jsonl`), Codex (`rollout-*.jsonl`), and `pi` (`*.jsonl`) sessions configured under `dream.sources` in `config.json`, with incremental byte-offset/mtime cursor persistence (`.index/dream-cursors.json`), `--skip-transcripts`, and `--init-cursors`.
- **Strict Secret Redaction Guard (`redact_secrets`)**: Defense-in-depth redaction of OpenRouter/OpenAI keys, GitHub PATs, AWS keys, Bearer/Authorization headers, key-value tokens, and PEM private keys before LLM transmission and before atomic Markdown writes, with `redacted_secrets` telemetry.
- **Automated `dream-eval` Benchmark Suite (`benchmarks/dream-eval/`)**: 16-scenario evaluation harness measuring Noise Rejection, Fact & Decision Capture, Conflict Resolution, Deduplication, and Secret Redaction Safety (100% hard gate) in both zero-cost `--offline-guard-only` CI mode and live OpenRouter mode (16/16 = 100.0% on `deepseek/deepseek-v4-flash`).

### Fixed
- **Full Existing-Memory Visibility for Conflict Resolution**: `cortex-md dream` now loads existing memories via `get_hit_stats` (`LEFT JOIN`) rather than `get_doc_access_summary` (`INNER JOIN access_log`), ensuring zero-hit `entity`/`preference` docs are always visible for in-place `refine`/`merge` updates, and places newly promoted docs into hierarchical category subdirectories (`preferences/`, `entities/`, `experiences/`, `cases/`).
- **Default Dream Model ID**: Updated default OpenRouter dream model to verified ID `deepseek/deepseek-v4-flash`.

## [v0.6.1] - 2026-12-11

### Changed
- satisfy clippy::needless_bool in MockBackend::hits

## [v0.6.0] - 2026-12-11

### Added
- Hierarchical per-directory `INDEX.md` generation in `cortex-store` listing direct child subdirectories with recursive doc counts and direct documents with `[hits: N | reads: M]` counters, plus automatic cleanup of stale `INDEX.md` files.
- Nested subpath scope support in `cortex-md index --domain <scope>` and MCP `context_index(domain=...)` (e.g. `global/preferences`, `domains/maintainance/entities`).
- `cortex-md hits` CLI command (`--category`, `--domain`, `--unused`, `--top`, `--json`) and `context_hits` MCP tool for inspecting top-hit and 0-hit unused memories.
- In-place experience refinement (`refine` action) in `cortex-md dream`, supplying top-hit existing domain experiences to consolidation prompts to update experiences in place instead of duplicating them.
- Optional `--unused-experience-days <days>` flag for `cortex-md dream` to archive stale 0-hit experiences when explicitly enabled.

### Changed
- Raised `cortex-md dream` default `--min-noise-exposes` from `5` to `10` and restricted automatic noisy-doc archival to `case` and `event` categories, protecting `entity`, `preference`, and `architecture` knowledge from false archival.
- Normalized directory path segments are now indexed into FTS5 tags and prefixed as `[domain/subdir]` on embedding inputs so folder hierarchy boosts retrieval accuracy.

### Performance
- Move-aware `sync()` reuses cached embedding vectors and migrates `access_log` history by `content_hash` when files are moved or renamed without editing content, eliminating redundant embedding API calls.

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
