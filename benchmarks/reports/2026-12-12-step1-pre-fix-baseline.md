# Step 1 Pre-Fix Baseline — Live Observability & Antigravity A/B Recall

- **Captured at**: `2026-12-12T13:02Z` (`2026-12-12 05:02 PST`)
- **Repo commit**: `45bfbad` (`v0.7.0`, installed binary `cortex-md 0.2.1` at `~/.local/bin/cortex-md`)
- **Purpose**: Freeze pre-fix latency, error rate, token budget, tier disclosure, CTR, and domain distribution before implementing Step 1 Rust engine fixes (`recall.vector_timeout_ms` + BM25 fallback telemetry, and `max_tier` disclosure cap).

## 1. Live Service & Store Snapshot (`cortex-md stats` & `service status`)

| Metric | Value |
|---|---|
| Daemon (`cortex-md.service`) | `active` / `enabled`, socket alive (`cortex.sock`) |
| Daemon RSS | `11,220 KiB` (~11.0 MiB) |
| Total indexed docs | `1,554` |
| SQLite DB size | `34,959,360 B` (~33.3 MiB) |
| Inbox count | `0` |
| Expose / Read events | `656` / `0` (CTR `0.0%`) |

### Corpus Distribution

- **By category**: `experience`: 980, `entity`: 243, `preference`: 170, `case`: 161
- **By domain**: `global`: 1164, `maintainance`: 281, `strategy-tester`: 92, `arrow`: 17

## 2. Engine Audit (`cortex-md audit`)

| Metric | All-Time (`162` events, `137` recalls) | Last 24h (`43` events, `37` recalls) |
|---|---:|---:|
| Recall P50 latency | `698.235 ms` | `1,025.866 ms` |
| Recall P95 latency | `4,286.600 ms` | `4,968.736 ms` |
| Recall P99 latency | `5,445.009 ms` | `5,870.369 ms` |
| Avg BM25 stage | `6.886 ms` | `11.215 ms` |
| Avg Vector stage | `1,163.609 ms` | `1,823.366 ms` |
| Avg Algo stage | `0.351 ms` | `0.207 ms` |
| Avg used tokens | `1,021.985` | `943.622` |
| P95 used tokens | `1,898.0` | `1,187.0` |
| Tier counts (`L0` / `L1` / `L2`) | `28` / `736` / `144` | `5` / `219` / `30` |
| Tracked docs / Exposes / Reads | `245` / `656` / `0` | `107` / `252` / `0` |
| Overall CTR | `0.0%` | `0.0%` |
| Noisy memories (top-10) | `10` | `10` |
| Last backup | `ok=true` | `ok=true` |

> [!NOTE]
> Almost 100% of tail latency (`P95 > 4.2s`, `P99 > 5.4s`) comes from the remote embedding/vector stage (`avg_vector_ms = 1,163.6 ms` all-time, `1,823.4 ms` 24h), while local BM25 (`6.9 ms`) and ranking (`0.35 ms`) are sub-12ms.

## 3. Antigravity Live A/B Recall Logs (`~/.cortex-md/.index/ab-log.jsonl`)

- **Window**: `2026-12-11T10:18:23.139Z` .. `2026-12-12T13:01:57.388Z`
- **Total samples**: `154` (`split` mode)

| Metric | `cortex-md` (B) | `openviking` (A) |
|---|---:|---:|
| Samples | `115` | `39` |
| Succeeded / Errors | `110` / `5` | `39` / `0` |
| Error rate | `4.35%` | `0.00%` |
| Hit rate (`hits > 0`) | `104 / 115` (`90.43%`) | `39 / 39` (`100.00%`) |
| Avg hits per recall | `6.63` | `3.90` |
| Latency P50 | `763.870 ms` | `1,585.440 ms` |
| Latency P95 | `5,117.520 ms` | `2,592.792 ms` |
| Latency P99 | `6,009.805 ms` | `2,892.634 ms` |
| Latency Avg / Max | `1,438.619 ms` / `6,009.840 ms` | `1,605.107 ms` / `2,933.750 ms` |
| Injected tokens (all) median / avg | `1,093.0` / `952.58` | `491.0` / `459.41` |
| Injected tokens (`hits > 0`) median / avg | `1,114.0` / `1,053.34` | `491.0` / `459.41` |
| Injected tokens P95 / Max | `1,186.0` / `1,193` | `614.2` / `625` |
| Tier counts (`L0` / `L1` / `L2`) | `27` / `633` / `102` | — |
| Daemon RSS median / max | `11,820 KiB` / `12,396 KiB` | — |

### Domain Distribution in A/B Logs

- **`cortex-md` (`n=115`)**: `maintainance`: 34, `strategy-tester`: 32, `chore`: 24, `m-1`: 17, `m-0`: 4, `2026-12-11-fact`: 2, `global`: 1, `assistant-1`: 1
- **`openviking` (`n=39`)**: `m-1`: 12, `strategy-tester`: 9, `maintainance`: 6, `2026-12-12-fact`: 5, `chore`: 4, `2026-12-11-fact`: 1, `assistant`: 1, `assistant-1`: 1

## 4. Key Pre-Fix Diagnosis

1. **Tail latency & 4.35% hook error rate**: All 5 `cortex-md` A/B errors occur when remote embedding stalls past the ~6s caller timeout (`max=6,009.84 ms`, `P99=6,009.81 ms`). Adding a hard `recall.vector_timeout_ms` (default `900 ms`) with graceful fallback to pure BM25 directly eliminates these failures and caps P95/P99 latency.
2. **Over-disclosure & 0% CTR**: `cortex-md` injects ~2.2× more tokens than OpenViking (`1,093` vs `491` median) and emits `102` L2 full bodies in A/B logs (`144` in engine audit), leaving `0` `context_read` calls (`CTR = 0.0%`). Adding `max_tier` (e.g., `l1`) lets automated hooks strictly cap disclosure at L1 and rely on explicit `context_read` for L2.
