# cortex-md

An ultra-lightweight, single-binary Rust local context engine and MCP server for AI coding agents.

`cortex-md` stores human-readable Markdown memories organized by domain and progressive disclosure tier (`L0` / `L1` / `L2`), serves them over a **zero-tokio JSON-RPC 2.0 MCP server**, and lets 20+ concurrent agent sessions share **one ~7 MiB Unix socket daemon** with 0% idle CPU, automatic idle shutdown, and zero-bloat local JSONL observability.

## Rust v0.2.1 Benchmarks

Measured on Linux x86_64 (`cargo test --workspace --release -- --nocapture`):

| Metric | Node.js v0.1.0 | Rust v0.2.0 (`--release`) | Rust v0.2.1 (`--release`) | Improvement |
| --- | --- | --- | --- | --- |
| Distribution | Node.js runtime + `node_modules` | Single native binary (4.72 MiB) | Single native binary (**4.79 MiB**) | Zero runtime deps |
| Cold Start (`--version`) | ~60 ms | 0.82 ms | **0.86 ms** | **~70x faster** |
| Live Memory (RSS) | ~55 MiB per session | 7.32 MiB | **7.45 MiB** shared daemon (3 clients) | **~7.4x–22x lower** |
| 200-Doc `sync` (parse + FTS5 + embed) | 177.2 ms | 37.59 ms | **14.41 ms** (store) / **20.84 ms** (E2E) | **~8.5x–12x faster** |
| 10,000-Doc `sync` (cold) | — | ~111,000 ms (~11 ms/doc) | **527.9 ms** (**0.053 ms/doc**, 19.7 MiB VmHWM) | **~210x faster** |
| 10,000-Doc `sync` (incremental no-op) | — | — | **127.1 ms** | Instant no-op |
| 200-Doc `recall` (full pipeline) | 3.01 ms | 1.63 ms | **1.49 ms** (`bm25` 0.18ms / `vec` 0.15ms / `algo` 0.20ms) | **~2.0x faster** |
| MCKP vs Sequential (300-tok budget) | — | +27.5% utility | **+27.5%** utility / **+44.8%** utility/token density | Optimal tier packing |

## Highlights

- **Single Native Binary**: Zero runtime dependencies, no Node/Python interpreter overhead, no `tokio` or `clap` bloat, bundled SQLite3 with FTS5.
- **Shared Unix Socket Single-Daemon**: Run `cortex-md mcp --shared` in every agent session. A lightweight stdio proxy connects to `<data_dir>/.index/cortex.sock` (auto-spawning the daemon on demand), sharing a single SQLite/index instance across all sessions and exiting cleanly after `--idle-secs`.
- **Dual MCP Stream Framing**: Automatically detects and replies in either newline-delimited JSON (NDJSON) or LSP-style `Content-Length` framing.
- **Five Core Retrieval Algorithms (`cortex-algo`)**:
  1. **Reciprocal Rank Fusion (RRF)** — Fuses SQLite FTS5 BM25 (CJK bigram + camelCase/snake_case aware) and cosine vector search.
  2. **Domain Prior Resolution** — Resolves explicit/repo/bot/group/CWD domains via `aliases.json` with automatic fallback to `global`.
  3. **ACT-R Activation & Fatigue Decay** — Boosts frequently read L2 entries and decays stale or exposed-but-unread items by category half-life.
  4. **MMR Diversity Re-ranking** — Maximal Marginal Relevance (`lambda`) suppresses near-duplicate memories.
  5. **MCKP Token Budget Optimization** — Multiple-Choice Knapsack DP dynamically selects `L2` / `L1` / `L0` / `uri` tiers to maximize utility within `max_tokens`.
- **Zero-Bloat Local Observability**: Rotating JSONL audit logs (`<data_dir>/.index/events.jsonl`, auto-rotating at 5 MiB, keeping `.1`..`.3`), `cortex-md logs`, and `cortex-md audit` with P50/P95/P99 recall latency, token tier stats, and Memory SNR/CTR noisy-memory detection.

## Architecture

```text
Agent Session 1 ──(stdio)──▶ cortex-md mcp --shared ──┐
Agent Session 2 ──(stdio)──▶ cortex-md mcp --shared ──┼──(Unix socket)──▶ cortex-md daemon (~7.3 MiB RSS)
Agent Session N ──(stdio)──▶ cortex-md mcp --shared ──┘                   ├── SQLite FTS5 + Vector Index
                                                                           ├── Rotating events.jsonl
                                                                           └── Auto-exits when idle
```

## Quickstart

```bash
# Build release binary
cargo build --release

# Initialize a local knowledge store (defaults to ~/.cortex-md)
cortex-md init

# Write a structured memory entry
cortex-md write \
  --domain my-project \
  --category decision \
  --title "Use Unix domain sockets for shared MCP daemon" \
  --l0 "Multiple agent sessions share one cortex-md daemon over a local Unix socket." \
  --overview "Avoids duplicate SQLite handles and keeps total memory under 10 MiB." \
  --tags "architecture,mcp,daemon" \
  --direct

# Recall context within a token budget
cortex-md recall "shared daemon socket" --domain my-project --max-tokens 1500

# Read full L2 details for an entry
cortex-md read <entry-id>

# Inspect index, stats, logs, and local audit report
cortex-md index --domain my-project
cortex-md stats --json
cortex-md logs --tail 30
cortex-md logs --event recall --json
cortex-md audit
cortex-md audit --since-hours 24 --json
```

## Embeddings: Local Hash & OpenRouter (`qwen/qwen3-embedding-8b`)

By default, `cortex-md` uses a deterministic, zero-network `LocalHashEmbedder` (256 dims) so offline usage and tests never make network calls.

For high-accuracy cross-lingual (CJK + English + code) semantic recall, enable **OpenRouter `qwen/qwen3-embedding-8b`** with Matryoshka Representation Learning (MRL) `dimensions` (default `512`) and batched `/embeddings` requests:

### Option 1: Persistent `<data_dir>/config.json` (Recommended)

Create `~/.cortex-md/config.json` (never store API keys in `config.json`; keys are always read from the environment):

```json
{
  "embed": {
    "provider": "openrouter",
    "model": "qwen/qwen3-embedding-8b",
    "dimensions": 512,
    "batch_size": 64
  }
}
```

Then export `OPENROUTER_API_KEY` in your shell or MCP client env. Changing `model` or `dimensions` automatically triggers incremental re-embedding on the next `cortex-md sync`.

### Option 2: Environment Variables or CLI Flag

```bash
# One-off CLI override or env var
export OPENROUTER_API_KEY="sk-or-..."
cortex-md sync --embed openrouter
cortex-md recall "内存泄漏排查" --embed openrouter

# Or via environment variables (env vars override config.json)
CORTEX_MD_EMBED_PROVIDER=openrouter \
CORTEX_MD_EMBED_MODEL=qwen/qwen3-embedding-8b \
CORTEX_MD_EMBED_DIMS=512 \
CORTEX_MD_EMBED_BATCH_SIZE=64 \
cortex-md sync

# Force offline local hash embedder even when OPENROUTER_API_KEY is set
cortex-md sync --embed local
```

## Local Observability & Audit

Every `recall`, `read`, `write`, `sync`, `daemon`, and `error` operation appends a compact JSON line to `<data_dir>/.index/events.jsonl` (auto-rotated at 5 MiB with `.1`, `.2`, `.3` archives).

- **`cortex-md logs [--dir <path>] [--tail <N>] [--event <kind>] [--json]`**: Reads rotated + active JSONL audit logs in chronological order (default `--tail 30`).
- **`cortex-md audit [--dir <path>] [--since-hours <H>] [--json]`**: Combines `events.jsonl` and SQLite `access_log` to report:
  - Recall latency percentiles (`P50` / `P95` / `P99`) and average per-stage breakdown (`bm25_ms`, `vector_ms`, `algo_ms`)
  - Token budget utilization (`avg`, `P95`, and `L0`/`L1`/`L2`/`uri` tier distribution)
  - **Memory SNR / CTR**: per-doc `exposes`, `reads`, `ctr = reads / exposes`, top valuable memories, and noisy memories (`exposes >= 3 && reads == 0`) ready for Dreaming cleanup
  - Live process `VmRSS` and peak `VmHWM`
- Set `CORTEX_MD_LOG=info` or `CORTEX_MD_LOG=debug` to mirror concise diagnostic lines to `stderr` (never `stdout`, keeping MCP JSON-RPC streams clean).

## MCP Client Configuration

Use `cortex-md mcp --shared` so concurrent sessions share a single lightweight daemon (or omit `--shared` for a standalone per-session stdio process).

### Antigravity / Claude Code (`mcp_config.json` / `.mcp.json`)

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

### Codex (`config.toml`)

```toml
[mcp_servers.cortex-md]
command = "cortex-md"
args = ["mcp", "--shared", "--idle-secs", "1800"]

[mcp_servers.cortex-md.env]
CORTEX_MD_HOME = "/path/to/your/.cortex-md"
```

## MCP Tools Exposed

| Tool | Purpose |
| --- | --- |
| `context_recall` | Ranked recall with domain scoping, ACT-R, MMR diversity, and MCKP token-budgeted L0/L1/L2 disclosure |
| `context_read` | Fetch full L2 Markdown content for a specific entry ID or `cortex://` URI (records L2 read) |
| `context_index` | List a compact L0 index of entries (optionally filtered by domain) |
| `context_write` | Persist a new L0/L1/L2 memory entry to staging or directly to a domain |
| `context_stats` | Inspect entry counts, domains, exposures, recent audit summary, and live process RSS/VmHWM |
| `context_audit` | Compute local observability audit report (latency P50/P95/P99, token tiers, Memory SNR/CTR) |

## Data Directory Resolution

Precedence order:
1. `--dir <path>` CLI flag
2. `CORTEX_MD_HOME` environment variable
3. `LOCAL_CONTEXT_HOME` environment variable
4. `~/.cortex-md`

## Daily Dreaming Consolidation

See [scripts/consolidate-prompt.md](scripts/consolidate-prompt.md) for a generic scheduled prompt that promotes staged entries, merges duplicates, and prunes noisy or ephemeral notes.

## License

MIT — see [LICENSE](LICENSE).
