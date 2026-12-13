# cortex-md

An ultra-lightweight, single-binary Rust local context engine and MCP server for AI coding agents.

`cortex-md` keeps **Markdown + Git** as the human-readable source of truth, builds a derived **SQLite WAL + FTS5 + Float32 Vector** index, serves concurrent agent sessions through **one ~7 MiB shared Unix socket daemon**, runs **nightly `dream` memory consolidation**, and records zero-bloat local JSONL observability.

## Architecture

```text
Markdown + Git (~/.cortex-md)  ──(sync)──▶  SQLite WAL + FTS5 + Float32 Vectors
                                                    │
Agent Session 1 ──(stdio)──▶ cortex-md mcp --shared ┼──(Unix socket)──▶ cortex-md daemon (~7.5 MiB RSS)
Agent Session N ──(stdio)──▶ cortex-md mcp --shared ┘                   ├── Dual MCP framing (NDJSON / Content-Length)
                                                                        ├── Rotating .index/events.jsonl
systemd --user timer (daily) ──▶ cortex-md dream ───────────────────────┴── Offline inbox consolidation & noise archiving
```

## Core Retrieval Algorithms (`cortex-algo`)

1. **Reciprocal Rank Fusion (RRF)** — Fuses SQLite FTS5 BM25 (CJK bigram + `camelCase`/`snake_case` aware) with cosine vector search.
2. **Domain Prior Resolution** — Resolves explicit, repo, bot, group, or CWD domains via `aliases.json` with automatic fallback to `global`.
3. **ACT-R Activation & Fatigue Decay** — Boosts frequently read L2 entries and decays stale or exposed-but-unread items by category half-life.
4. **MMR Diversity Re-ranking** — Maximal Marginal Relevance (`lambda`) suppresses near-duplicate memories in the candidate set.
5. **MCKP Token Budget Optimization** — Multiple-Choice Knapsack DP dynamically selects `L2` / `L1` / `L0` / `uri` tiers to maximize utility within `max_tokens`.

## Quick Start

### 1. Build & Install

```bash
cargo build --release
install -Dm755 target/release/cortex-md ~/.local/bin/cortex-md
cortex-md init
```

### 2. Configure Embeddings, Dream LLM & S3 Backup (`~/.cortex-md/config.json`)

By default, `cortex-md` uses a deterministic, zero-network `LocalHashEmbedder` (256 dims). For cross-lingual (CJK + English + code) semantic recall, nightly `dream` consolidation, and encrypted S3 backup, configure `~/.cortex-md/config.json` (never store API keys or AWS secrets in `config.json`; credentials are always read from environment variables or standard AWS credential files):

```json
{
  "embed": {
    "provider": "openrouter",
    "model": "qwen/qwen3-embedding-8b",
    "dimensions": 512
  },
  "dream": {
    "provider": "openrouter",
    "model": "deepseek/deepseek-v4-flash-latest"
  },
  "backup": {
    "enabled": true,
    "provider": "s3",
    "bucket": "your-backup-bucket",
    "prefix": "cortex-md",
    "region": "us-west-2",
    "endpoint_url": null,
    "sse": "AES256",
    "snapshot_retention_days": 30
  }
}
```

Export `OPENROUTER_API_KEY` (or store it in `~/.config/cortex-md/env` with `0600` permissions, created automatically by `cortex-md service install`).

### 3. Enable Rootless `systemd --user` Services

Install and enable the always-on shared daemon (`cortex-md.service`), daily consolidation timer (`cortex-md-dream.timer`), and (when `backup.enabled` is `true` or `--with-backup` is passed) S3 backup timers (`cortex-md-backup.timer` and `cortex-md-backup-sync.timer`) without `sudo`:

```bash
cortex-md service install --dir ~/.cortex-md --dream-time 03:30 --backup-time 03:50 --backup-sync-interval 6h
cortex-md service status --dir ~/.cortex-md
# To remove user units later (never touches ~/.cortex-md data):
cortex-md service uninstall
```

### 4. S3 Backup & Restore (`backup`, `restore`)

`cortex-md backup` uses the system `aws` CLI + `tar --zstd` (with `.tar.gz` fallback) to keep the Rust binary lightweight (~5 MiB) and supports any S3-compatible endpoint (`endpoint_url` / `CORTEX_MD_BACKUP_ENDPOINT`):

```bash
# Dry-run without touching AWS
cortex-md backup --dir ~/.cortex-md --snapshot --dry-run

# Sync Markdown + non-secret config to s3://<bucket>/<prefix>/latest/
cortex-md backup --dir ~/.cortex-md

# Full backup: sync latest/ + upload AES256 .tar.zst snapshot (with .git history) + prune old snapshots
cortex-md backup --dir ~/.cortex-md --snapshot --json

# Restore latest snapshot into a fresh directory and rebuild SQLite index
cortex-md restore --dir /path/to/restored --from latest-snapshot --bucket your-backup-bucket --prefix cortex-md --region us-west-2
```

Derived SQLite files (`*.sqlite*`), Unix sockets (`*.sock`), and any `*env*` files are always excluded. Latest backup status is surfaced in `cortex-md audit`.

### 5. MCP Client Configuration

Use `cortex-md mcp --shared` so concurrent sessions share the single Unix socket daemon (`~/.cortex-md/.index/cortex.sock`).

**Antigravity / Claude Code (`mcp_config.json` / `.mcp.json`):**

```json
{
  "mcpServers": {
    "cortex-md": {
      "command": "cortex-md",
      "args": ["mcp", "--shared", "--idle-secs", "1800"],
      "env": {
        "CORTEX_MD_HOME": "/path/to/your/.cortex-md"
      }
    }
  }
}
```

**Codex (`config.toml`):**

```toml
[mcp_servers.cortex-md]
command = "cortex-md"
args = ["mcp", "--shared", "--idle-secs", "1800"]

[mcp_servers.cortex-md.env]
CORTEX_MD_HOME = "/path/to/your/.cortex-md"
```

**Optional Codex auto-recall** uses Node.js (tested on Node 24) and the shared daemon.
Install the hook with both helper modules.

```bash
install -Dm755 scripts/codex/codex-recall-hook.mjs ~/.local/share/cortex-md/codex-recall-hook.mjs
install -m644 scripts/dispatch-domain.mjs scripts/recall-scope.mjs ~/.local/share/cortex-md/
```

When upgrading an existing store, back up the index and run `cortex-md sync`
with the new binary before enabling recall. Unclassified entries stay hidden
until sync populates their task metadata.

Append this group to `hooks.UserPromptSubmit` in `~/.codex/hooks.json`, preserving existing groups.

```json
{
  "hooks": [{
    "type": "command",
    "command": "node ~/.local/share/cortex-md/codex-recall-hook.mjs",
    "timeout": 10,
    "statusMessage": "Recalling cortex-md context"
  }]
}
```

The hook sends up to 1,000 prompt characters to `context_recall`. General queries use
`$CORTEX_MD_DIR/.index/cortex.sock` (default directory `~/.cortex-md`).
For a verified Orca task, the hook starts a dedicated MCP process using
`CORTEX_MD_BIN` (default `~/.local/bin/cortex-md`) to check the dispatch identity.
The configured embedding provider may receive the query. Trivial prompts,
empty results and daemon failures add no context. Override the defaults with
`CORTEX_MD_MIN_SCORE` (0.65 unless configured), `CORTEX_MD_MAX_TOKENS` (1200),
`CORTEX_MD_LIMIT` (6) and `CORTEX_MD_TIMEOUT_MS` (4500, capped at 5000).

### 6. Daily CLI Workflows (`write`, `recall`, `index`, `hits`, `dream`, `logs`, `audit`)

```bash
# Write a structured memory entry (omit --direct to stage in inbox/)
cortex-md write \
  --domain my-project \
  --category decision \
  --title "Use Unix domain sockets for shared MCP daemon" \
  --l0 "Multiple agent sessions share one cortex-md daemon over a local Unix socket." \
  --overview "Avoids duplicate SQLite handles and keeps total memory under 10 MiB." \
  --tags "architecture,mcp,daemon" \
  --direct

# Recall context within a token budget & inspect full L2 content
cortex-md recall "shared daemon socket" --domain my-project --max-tokens 1500
cortex-md read <entry-id>

# Browse auto-generated hierarchical INDEX.md (supports nested subpaths & shows [hits | reads])
cortex-md index --domain global
cortex-md index --domain global/preferences

# Inspect top-hit or 0-hit unused memories
cortex-md hits --category experience --top 20
cortex-md hits --category experience --unused --top 20

# Run offline memory consolidation across inbox/ + Antigravity/Codex/pi transcripts
# (incremental byte-offset cursors, strict secret redaction, in-place conflict resolution)
cortex-md dream --init-cursors   # bookmark existing historical transcripts once
cortex-md dream --dry-run        # preview planned actions without mutating files or cursors
cortex-md dream                  # consolidate & auto-commit
cortex-md dream --skip-transcripts

# Inspect rotating JSONL logs and local audit report (P50/P95/P99 latency, SNR/CTR)
cortex-md logs --tail 30
cortex-md logs --event recall --json
cortex-md audit --since-hours 24
```

## MCP Tools Exposed

| Tool | Purpose |
| --- | --- |
| `context_recall` | Ranked recall with domain scoping, ACT-R, MMR diversity, and MCKP token-budgeted L0/L1/L2 disclosure |
| `context_read` | Fetch full L2 Markdown content for a specific entry ID or `cortex://` URI (records L2 read) |
| `context_index` | List a compact hierarchical L0 index (with subdirectories and `[hits \| reads]`), filtered by domain or nested subpath (e.g. `global/preferences`) |
| `context_write` | Persist a new L0/L1/L2 memory entry to `inbox/` or directly to a domain |
| `context_stats` | Inspect entry counts, domains, exposures, recent audit summary, and live process RSS/VmHWM |
| `context_audit` | Compute local observability audit report (latency P50/P95/P99, token tiers, Memory SNR/CTR) |
| `context_hits` | Query per-document hit/read counts & CTR ordered by top hits, or 0-hit unused documents oldest-first |

## Benchmarks

### Core Engine Performance (Linux x86_64, `--release`)

| Metric | Measured Result |
| --- | --- |
| Distribution | Single static native binary (~4.8 MiB, bundled SQLite3 FTS5, zero tokio/clap) |
| Cold Start (`--version`) | **0.86 ms** |
| Shared Daemon Memory (VmRSS) | **~7.5 MiB** across concurrent MCP clients (0% idle CPU) |
| 200-Doc `sync` (parse + FTS5 + embed) | **14.4 ms** (store) / **20.8 ms** (E2E) |
| 10,000-Doc `sync` (cold) | **527.9 ms** (**0.053 ms/doc**, 19.7 MiB VmHWM) |
| 10,000-Doc `sync` (incremental no-op) | **127.1 ms** |
| 200-Doc `recall` (full pipeline) | **1.49 ms** (`bm25` 0.18 ms / `vec` 0.15 ms / `algo` 0.20 ms) |
| MCKP vs Sequential (300-tok budget) | **+27.5%** utility / **+44.8%** utility-per-token density |

### `huggingface/recall-eval` Results

Evaluated against [`huggingface/recall-eval`](https://huggingface.co/datasets/huggingface/recall-eval) (**676 coding-agent transcript recall questions** across English, Chinese, and Portuguese, persistent MCP mode, `max_tokens=1600`).

#### Full 6-Set Offline Baseline (`LocalHashEmbedder`, zero network, 104,737 docs)

| Set | Lang | Q | `hit@1` | `hit@5` | `found@8` | `MRR` | Reply p50 (chars / tok) | Sync (s) | P50 / P95 (ms) | Peak RSS (MiB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `funes-memory` | `en` | 240 | 24 | 64 | 84 (35.0%) | 0.167 | 6,726 / 1,394 | 3.97 | 48.8 / 68.7 | 11.3 |
| `sharegpt-en` | `en` | 100 | 65 | 88 | 90 (90.0%) | 0.736 | 7,034 / 1,492 | 0.68 | 15.8 / 19.9 | 10.0 |
| `sharegpt-zh` | `zh` | 100 | 54 | 82 | 88 (88.0%) | 0.658 | 4,032 / 1,500 | 0.70 | 10.7 / 12.9 | 10.0 |
| `swe-chat-zh` | `zh` | 100 | 12 | 30 | 42 (42.0%) | 0.205 | 5,049 / 1,458 | 11.17 | 72.0 / 101.5 | 12.4 |
| `swe-chat-pt` | `pt` | 36 | 11 | 13 | 17 (47.2%) | 0.340 | 6,940 / 1,454 | 4.07 | 51.3 / 63.8 | 11.1 |
| `thomasmustier-pi-sessions` | `en` | 100 | 9 | 33 | 41 (41.0%) | 0.185 | 6,934 / 1,371 | 22.92 | 236.7 / 301.6 | 15.6 |
| **Overall (6 sets)** | — | **676** | **175** | **310** | **362 (53.55%)** | **0.382 macro** | — | **43.5** | — | **10.0–15.6** |

#### 3-Set Semantic Comparison (440 Q): BM25 vs Offline `LocalHash` vs OpenRouter `qwen/qwen3-embedding-8b@512`

| Set (Q) | Published BM25 Baseline (`found@8` / `MRR` / p50 chars) | Offline `LocalHash` (`found@8` / `MRR` / p50 chars) | `cortex-md` + OpenRouter `qwen/qwen3-embedding-8b@512` (`found@8` / `hit@1` / `MRR` / p50 chars) | Peak RSS |
| --- | --- | --- | --- | ---: |
| `funes-memory` (240) | 112 (46.7%) / 0.261 / 16,300 chars | 84 (35.0%) / 0.167 / 6,726 chars | **123 (51.2%)** / 21.7% / **0.307** / **6,848 chars** | 13.1 MiB |
| `sharegpt-en` (100) | 94 (94.0%) / 0.513 / 7,900 chars | 90 (90.0%) / 0.736 / 7,034 chars | **98 (98.0%)** / **69%** / **0.813** / **7,030 chars** | 11.6 MiB |
| `sharegpt-zh` (100) | 85 (85.0%) / 0.403 / 3,700 chars | 88 (88.0%) / 0.658 / 4,032 chars | **98 (98.0%)** / **67%** / **0.811** / 4,098 chars | 11.8 MiB |
| **3-Set Total (440 Q)** | **291 (66.1%)** / **0.392 macro MRR** | **262 (59.5%)** / **0.520 macro MRR** | **319 (72.5%)** / **42.7% hit@1** / **0.643 macro MRR** | **11.6–13.1 MiB** |

See [benchmarks/recall-eval/README.md](benchmarks/recall-eval/README.md) to reproduce locally.

### `dream-eval` Offline Consolidation Benchmark

Evaluated across 16 multi-source scenarios (Antigravity, Codex, `pi`) on OpenRouter `deepseek/deepseek-v4-flash` (~$0.003 total):

| Dimension | Score | Result |
| --- | :---: | :---: |
| Noise Rejection | **100.0%** | 4 / 4 |
| Fact & Decision Capture (EN + ZH) | **100.0%** | 5 / 5 |
| Conflict Resolution / In-Place Update | **100.0%** | 3 / 3 |
| Cross-Session Deduplication | **100.0%** | 2 / 2 |
| Secret Redaction Safety (Hard Gate) | **100.0%** | 2 / 2 |

See [benchmarks/dream-eval/README.md](benchmarks/dream-eval/README.md) and [benchmarks/reports/2026-12-11-dream-eval-deepseek-v4-flash.md](benchmarks/reports/2026-12-11-dream-eval-deepseek-v4-flash.md).

## Data Directory Resolution

Precedence order:
1. `--dir <path>` CLI flag
2. `CORTEX_MD_HOME` environment variable
3. `LOCAL_CONTEXT_HOME` environment variable
4. `~/.cortex-md`

## Online & Multi-Machine Roadmap

See [docs/online-architecture.md](docs/online-architecture.md) for the forward-planning architecture covering Streamable HTTP MCP (`cortex-md serve`), scoped Bearer auth, Tailscale/Cloudflare/k3s deployments, S3 cold-start bootstrap, and latency/RSS budgets.

## Automated Releases

Pushes to `main` following [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `perf:`, `BREAKING CHANGE` / `!:`) automatically bump and push the next semantic version tag (`vX.Y.Z`) and publish a GitHub Release via `.github/workflows/release.yml`.

## License

MIT — see [LICENSE](LICENSE).
