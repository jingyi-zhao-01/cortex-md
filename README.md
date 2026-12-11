# `cortex-md`

[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](#requirements)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

A **zero-dependency, local-first algorithmic context engine** for AI coding agents — powered by **Markdown + Git** as the human-auditable source of truth, **SQLite WAL + FTS5 + Float32 Vector** as a rebuildable derived index, a **5-stage cognitive retrieval & budget-packing pipeline**, and a native **JSON-RPC 2.0 MCP stdio server**.

---

## Why Markdown + Git + SQLite WAL?

- **Markdown + Git as Source of Truth**: Every memory is a plain `.md` file with YAML frontmatter (`domain`, `category`, `title`, `l0`, `tags`, timestamps) and progressive disclosure sections (`## Overview` for L1, `## Details` for L2). Diffable, editable in any editor, versioned with Git, and never locked inside a proprietary vector cloud.
- **Rebuildable Derived SQLite Index**: Built on Node.js 24+'s native `node:sqlite` (`DatabaseSync`) with `PRAGMA journal_mode = WAL`, `busy_timeout = 5000`, `FTS5` BM25 (with CJK 2-gram + `camelCase`/`snake_case` pre-tokenization), and exact `Float32` cosine vector scan. Delete `.index/` anytime and rebuild it in ~150 ms with `cortex-md sync`.
- **Safe Multi-Agent Concurrency**: Multiple agents read concurrently via SQLite WAL and stage new observations atomically into `inbox/` (temp-file + `renameSync`) with zero write collisions.

```text
~/.cortex-md/                      # $CORTEX_MD_HOME (Git-tracked)
├── aliases.json                   # cwd / repo / bot / group -> domain & relatedDomains
├── inbox/                         # Atomic multi-agent staging area (default write target)
├── archive/                       # Archived stale events (from offline consolidation)
├── global/
│   ├── INDEX.md                   # Auto-generated compact global index
│   └── *.md                       # Frontmatter + L0 + ## Overview (L1) + ## Details (L2)
├── domains/
│   └── <domain>/                  # e.g., backend/, frontend/, ops/
│       ├── INDEX.md               # Auto-generated domain index
│       └── *.md
└── .index/                        # Gitignored derived SQLite index (rebuildable via `sync`)
    └── context.sqlite
```

---

## The 5-Stage Retrieval & Assembly Pipeline

Every `context_recall` query executes a deterministic, pure-JS algorithmic pipeline:

1. **RRF (Reciprocal Rank Fusion)** — Fuses lexical FTS5 BM25 hits and semantic vector hits (offline deterministic `LocalHashEmbedder` by default, or any OpenAI-compatible embedding endpoint via `CORTEX_MD_EMBED_URL`):
   $$\text{RRF}(d) = \sum_{r \in \{\text{bm25}, \text{vec}\}} \frac{w_r}{k + \text{rank}_r(d)}, \quad k = 60$$

2. **Domain Prior** — Resolves the active `domain` and `relatedDomains` by priority (`explicit > repo > bot > group > cwd > global`) via `aliases.json`:
   - Current domain: `1.0` · Related domain: `0.9` · Global: `0.8` · Unrelated domain: `0.2`

3. **ACT-R Activation & Recency Decay** — Models human memory activation with category-specific half-lives (`preference`/`architecture`: 180d, `entity`/`decision`: 120d, `experience`: 90d, `event`: 14d), base-level reinforcement from L2 `context_read` drill-downs, and gentle fatigue for repeatedly exposed but unclicked entries:
   $$M(d) = \text{clip}\!\left(0.5^{\,\text{ageDays}/H_c} + 0.25 \ln\!\Big(1 + \sum_{t_i \in \text{reads}} (\Delta h_i + 1)^{-0.5}\Big) - \text{fatigue},\; 0.25,\; 1.6\right)$$

4. **MMR (Maximal Marginal Relevance)** — Diversifies top candidates using embedding cosine similarity (or CJK + Latin Jaccard fallback) so near-duplicate notes don't crowd out distinct facets ($\lambda = 0.72$):
   $$\text{MMR}(d) = \lambda \cdot \widehat{\text{rel}}(d) - (1 - \lambda) \max_{s \in S} \text{sim}(d, s)$$

5. **MCKP (Multiple-Choice Knapsack Problem)** — Packs selected items strictly within `maxTokens` (default `1600`) by selecting the optimal disclosure tier $t \in \{\text{skip}, \text{uri}, \text{l0}, \text{l1}, \text{l2}\}$ per document via quantized exact DP (with deterministic marginal-utility greedy fallback for large budgets):
   $$\max \sum_{i} \text{score}_i \cdot g(t_i) \quad \text{s.t.} \quad \sum_i \text{tokens}(i, t_i) \le B$$

---

## Verified Benchmarks (200-Doc Real E2E Corpus)

Measured on Node.js 24+ with zero mocks (`npm test`, `tests/e2e.test.mjs` & `tests/store.test.mjs`):

| Metric | Measured Result |
| --- | --- |
| Full `sync` (200 Markdown docs, parse + hash + embed + FTS5 + SQLite) | **~110–185 ms** |
| SQLite FTS5 BM25 search (200 docs) | **~0.34 ms** |
| Float32 cosine vector scan (200 docs) | **~1.01 ms** |
| Full E2E `recall` (BM25 + Vector + RRF + Domain + ACT-R + MMR + MCKP) | **~3.15 ms** |
| MCKP vs Sequential Baseline (`maxTokens = 500`, 15 MMR candidates) | **12.023** utility (400 tok, **3.006**/100 tok) vs **10.985** utility (494 tok, **2.224**/100 tok) — **+9.5% utility, +35.2% token density** |

---

## Requirements

- **Node.js >= 24.0.0** (uses built-in `node:sqlite`, `node:test`, `node:crypto`, and native `fetch` — zero npm dependencies).

---

## CLI Usage

Run directly via `node ./src/cli.mjs` or install/link the `cortex-md` bin:

```bash
# Initialize data directory, default aliases.json, and SQLite index
cortex-md init [--dir ~/.cortex-md]

# Incrementally sync Markdown files into the derived SQLite index
cortex-md sync [--dir ~/.cortex-md]

# Recall token-budgeted context for a query
cortex-md recall "sqlite wal checkpointing" --domain backend --max-tokens 1600 --limit 10
cortex-md recall "deployment runbook" --json

# Read full L2 document content (strips optional ctx:// prefix, reinforces ACT-R)
cortex-md read ctx://domains/backend/sqlite-wal.md

# Print global INDEX.md (+ optional domain INDEX.md)
cortex-md index --domain backend

# Write a note to inbox/ (default) or directly to a domain and sync (--direct)
cortex-md write \
  --title "SQLite WAL Mode" \
  --l0 "Enable WAL mode and busy_timeout=5000 for concurrent local readers." \
  --domain backend \
  --category decision \
  --overview "WAL prevents reader/writer lock contention across parallel agents." \
  --details "Set PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;" \
  --tags "sqlite,performance" \
  --direct

# Inspect store, index, and inbox statistics
cortex-md stats [--json]

# Start the zero-dependency JSON-RPC 2.0 MCP server over stdio
cortex-md mcp [--dir ~/.cortex-md]
```

### Environment Variables

- `CORTEX_MD_HOME` (fallback: `LOCAL_CONTEXT_HOME`, `LOCAL_CONTEXT_DIR`) — Override default `~/.cortex-md` data directory.
- `CORTEX_MD_EMBED_URL` / `CORTEX_MD_EMBED_KEY` / `CORTEX_MD_EMBED_MODEL` — Optional OpenAI-compatible embeddings endpoint (falls back cleanly to deterministic offline `LocalHashEmbedder` when unset or unreachable).

---

## MCP Server Configuration

`cortex-md mcp` speaks JSON-RPC 2.0 over stdio (supporting both newline-delimited JSON and `Content-Length` framing) and exposes 5 tools:

- `context_recall` — Hybrid retrieval + token-budgeted `<relevant-context>` assembly
- `context_read` — Full L2 document read + ACT-R reinforcement
- `context_index` — Global + optional domain `INDEX.md`
- `context_write` — Atomic write to `inbox/` or directly into a domain (`direct: true`)
- `context_stats` — Index, access-log, and inbox statistics

### Antigravity (`mcp_config.json`)

```json
{
  "mcpServers": {
    "cortex-md": {
      "command": "node",
      "args": ["/path/to/cortex-md/src/cli.mjs", "mcp"],
      "env": {
        "CORTEX_MD_HOME": "/path/to/.cortex-md"
      }
    }
  }
}
```

### Claude Code (`.mcp.json` or `claude mcp add`)

```bash
claude mcp add cortex-md -- env CORTEX_MD_HOME="$HOME/.cortex-md" node /path/to/cortex-md/src/cli.mjs mcp
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.cortex-md]
command = "node"
args = ["/path/to/cortex-md/src/cli.mjs", "mcp"]

[mcp_servers.cortex-md.env]
CORTEX_MD_HOME = "/path/to/.cortex-md"
```

---

## Daily Offline Consolidation ("Dreaming")

Agents write new observations to `inbox/` by default to keep live turns fast and collision-free. Schedule a daily offline consolidation job using [`scripts/consolidate-prompt.md`](./scripts/consolidate-prompt.md) (via cron, systemd timer, or a scheduled coding-agent task) to:

1. Deduplicate and merge `inbox/` notes into canonical domain Markdown files.
2. Archive stale, unclicked `event` notes to `archive/YYYY-MM/`.
3. Refresh `l0` one-liners, `## Overview` sections, and `INDEX.md` files.
4. Run `cortex-md sync` and commit cleanly to Git.

---

## Development & Testing

```bash
npm test
```

Runs all 4 native `node:test` suites (`algo`, `store`, `mcp-cli`, and zero-mock `e2e`).

## License

[MIT](./LICENSE) © 2026 Jingyi Zhao
