# Online Architecture & Multi-Machine Forward Plan

`cortex-md` is designed **local-first**: Markdown + Git as the human-readable source of truth, SQLite WAL + FTS5 + Float32 vectors as a rebuildable index, and a single ~7.5 MiB Unix-socket daemon shared by local agents.

This document specifies the minimal, non-disruptive evolution path to **Online Multi-Machine / Remote Agents** without abandoning `cortex-md`'s zero-bloat single-binary design or introducing heavy distributed databases.

---

## 1. Transport Evolution (`Arc<dyn ContextBackend>`)

Every operation in `cortex-md` already flows through a single trait boundary (`ContextBackend` in `crates/cortex-cli/src/backend.rs`): `init`, `sync`, `recall`, `read`, `index`, `write`, `stats`, and `audit`. Transport is purely a thin adapter over `Arc<dyn ContextBackend>`:

```text
Current (Local Single-Machine)
  Agent 1..N ──(stdio)──▶ cortex-md mcp --shared ──(Unix socket)──▶ cortex-md daemon
                                                                        │
Planned (Online Multi-Machine)                                          ▼
  Remote IDE / Mobile / CI ──(HTTPS)──▶ Reverse Proxy ──▶ cortex-md serve (HTTP)
  Local Agents             ──(Unix)───▶                   ├── POST /mcp   (Streamable HTTP MCP: JSON-RPC 2.0 + SSE)
                                                          ├── POST /v1/recall
                                                          ├── GET  /v1/read/:id
                                                          ├── POST /v1/write
                                                          ├── GET  /v1/health
                                                          └── Arc<dyn ContextBackend> (same EngineBackend)
```

### Planned `cortex-md serve` Subcommand
- **Streamable HTTP MCP (`/mcp`)**: Implements the MCP Streamable HTTP transport (JSON-RPC 2.0 over `POST /mcp`, returning `application/json` for standard request/response calls and optional `text/event-stream` SSE when streaming or server-initiated notifications are requested). Reuses `handle_jsonrpc_value` directly with zero protocol duplication.
- **Lightweight REST Endpoints**:
  - `POST /v1/recall` — Ranked recall with domain, `max_tokens`, `limit`, `min_score`, and `lambda`.
  - `GET /v1/read/{id}` — Full L2 Markdown fetch (increments L2 read counter for ACT-R / CTR).
  - `POST /v1/write` — Stages to `inbox/` (default) or writes directly to a domain (`direct: true`).
  - `GET /v1/health` — Unauthenticated liveness/readiness probe returning `{ "ok": true, "entries": N, "rss_kb": R, "last_backup_ok": true }`.
- **HTTP Stack Constraint**: Keep the zero-tokio footprint by using a minimal blocking/thread-pool HTTP/1.1 server (e.g., `tiny_http` or raw `std::net::TcpListener` with bounded worker threads) behind a TLS-terminating reverse proxy. Do not pull in `tokio`/`hyper`/`axum` unless HTTP/2 multiplexing or high concurrency (>100 concurrent clients) becomes a real bottleneck.

---

## 2. Authentication & Network Security

`cortex-md serve` binds to `127.0.0.1:8787` by default and never terminates public TLS directly.

### Token Model
- **Static Bearer Auth (`--token-env`)**: Read the master token from an environment variable (e.g., `CORTEX_MD_SERVE_TOKEN`, stored in `~/.config/cortex-md/env` with `0600` permissions — never in `config.json` or CLI flags). Compare with constant-time equality.
- **Scoped Tokens (Phase 2)**: Optional `tokens.json` (outside the Git-tracked Markdown tree, `0600`) mapping token SHA-256 hashes to:
  - `agent`: author attribution for `context_write` and audit logs,
  - `domains`: allowlist (e.g., `["global", "project-a"]` or `["*"]`),
  - `permissions`: `["read", "recall"]` vs. `["read", "recall", "write"]` (enables read-only tokens for untrusted or CI agents).

### Deployment Topologies

| Pattern | TLS & Exposure | Best For |
| --- | --- | --- |
| **Tailscale Serve** | Automatic MagicDNS HTTPS over WireGuard mesh (`tailscale serve https / http://127.0.0.1:8787`) | Personal multi-machine dev (laptop + workstation + mobile) with zero public port exposure |
| **Cloudflare Tunnel** | Outbound-only `cloudflared` tunnel + Cloudflare Access / Bearer token | Remote agents or cloud sandboxes outside a private tailnet |
| **Caddy Reverse Proxy** | Automatic Let's Encrypt TLS + rate limiting on a single VPS | Dedicated personal cloud box with public HTTPS endpoint |
| **Single-Pod k3s + PVC** | Ingress TLS + `ReadWriteOnce` PersistentVolumeClaim (`replicas: 1`, `Recreate` strategy) | Homelab or managed Kubernetes cluster with automated health probes |

---

## 3. Multi-Writer Concurrency, Persistence & Cold-Start Bootstrap

`cortex-md` avoids distributed consensus by enforcing a **single-writer daemon** per data directory:

1. **Markdown + Git Source of Truth**: Every memory remains a plain Markdown file with YAML frontmatter. Git commits provide full auditability, diffing, and rollback.
2. **SQLite WAL Serialization**: Within the single `cortex-md serve` / `daemon` process, SQLite WAL mode allows concurrent readers while serializing writes through `EngineBackend`'s mutex. Concurrent remote `POST /v1/write` calls never race on the filesystem or SQLite lock.
3. **Nightly `dream` Consolidation**: Runs against the same data directory (either via local systemd timer or an internal scheduled task in `serve` mode), promoting `inbox/` entries and archiving low-CTR noise.
4. **S3 `backup` / `restore` Disaster Recovery**:
   - Periodic `cortex-md backup` syncs Markdown & non-secret config to `s3://<bucket>/<prefix>/latest/` (excluding `.index/*`, `.git/*`, `*.sqlite*`, `*.sock`, `*env*`).
   - Daily `cortex-md backup --snapshot` archives the full corpus including `.git/` history and `.index/events.jsonl` into AES256-encrypted `.tar.zst` snapshots with automated retention pruning.
   - **Cold-Start Bootstrap (Ephemeral Containers / New Machines)**:
     ```bash
     # On a fresh machine or container startup (initContainer / entrypoint):
     cortex-md restore --dir /data/cortex-md --from latest-snapshot \
       --bucket "$CORTEX_MD_BACKUP_BUCKET" --prefix cortex-md --region "$CORTEX_MD_BACKUP_REGION"
     # Restores Markdown + .git history and runs `cortex-md sync` to rebuild SQLite cleanly.
     exec cortex-md serve --dir /data/cortex-md --bind 127.0.0.1:8787 --token-env CORTEX_MD_SERVE_TOKEN
     ```
   - Supports any S3-compatible object store (AWS S3, Cloudflare R2, MinIO) via `endpoint_url` / `CORTEX_MD_BACKUP_ENDPOINT`.

---

## 4. Latency, Memory & Cost Budget

| Resource | Target Budget | Design Control |
| --- | --- | --- |
| **Daemon RSS** | **< 15 MiB** | Zero-tokio thread pool, bundled SQLite with bounded cache, no in-memory full-corpus copy |
| **Local / LAN Recall P95** | **< 5 ms** (local embed) / **< 250 ms** (remote embed) | SQLite FTS5 + Float32 scan takes ~1–3 ms; remote embedding RTT dominates |
| **Repeat-Query RTT** | **< 5 ms** | Optional bounded in-memory **LRU + TTL query-embedding cache** (e.g., 256 entries × 512 × 4 B = **512 KiB**, 10-minute TTL) eliminates duplicate OpenRouter embedding calls for repeated/similar agent prompts |
| **Storage & Transfer Cost** | **< $0.05 / month** | Zstd-compressed snapshots (~1–5 MiB for 1,500+ notes) + incremental `s3 sync` |

---

## 5. When to Migrate from Local-Only to Online Mode

Stay **local-only** (`cortex-md daemon` + `mcp --shared` + S3 `backup` timers) while all active coding agents run on one primary workstation — it delivers sub-millisecond transport overhead, zero network attack surface, and automatic disaster recovery.

Enable **online mode (`cortex-md serve`)** once any of these concrete triggers occur:
1. **Multi-machine active editing**: You regularly run coding agents on 2+ machines (e.g., desktop + laptop + cloud devbox) and need live shared recall/write rather than periodic S3 sync.
2. **Remote / headless agents**: Mobile assistants, CI/CD triage bots, or cloud sandboxes need to query or stage memories over HTTPS without SSH access.
3. **Always-on cluster hosting**: You want `cortex-md` hosted on a single-pod k3s / VPS instance with cold-start S3 bootstrap and zero dependency on a workstation being awake.
