use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use cortex_algo::{
    estimate_tokens, optimize_tier_budget, sequential_baseline_budget, MckpCandidate, TierGains,
    TierTokens,
};
use cortex_cli::backend::{ContextBackend, RecallParams, WriteParams};
use cortex_cli::daemon::default_socket_path;
use cortex_cli::engine::EngineBackend;
use cortex_cli::observability::{events_log_path, read_all_events, read_logs, LocalLogger};
use cortex_cli::{read_process_rss_kb, read_process_vm_hwm_kb};
use serde_json::{json, Value};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("cm-{label}-{}-{seq}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp e2e dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn bin_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_cortex-md"))
}

fn run_cli(args: &[&str]) -> String {
    let out = Command::new(bin_path())
        .args(args)
        .output()
        .expect("spawn cortex-md binary");
    assert!(
        out.status.success(),
        "cortex-md {:?} failed (status={:?})\nstdout:\n{}\nstderr:\n{}",
        args,
        out.status.code(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).expect("valid utf8 stdout")
}

#[test]
fn test_e2e_engine_lifecycle_actr_and_audit() {
    let tmp = TempDir::new("engine");
    let engine = EngineBackend::open_with_source(tmp.path(), "e2e").expect("open EngineBackend");
    let init_res = engine.init().expect("init");
    assert_eq!(init_res["backend"], "engine");

    // Multi-domain writes: global + backend + frontend, including near-duplicate & stale vs fresh events
    let w_global = engine
        .write(WriteParams {
            scope: None, task_id: None,
            domain: "global".into(),
            category: "preference".into(),
            title: "Rust Error Handling Style".into(),
            l0: "Prefer typed Result errors and avoid unwrap in production paths.".into(),
            overview: "Return descriptive Result<T, String> or typed enums across crate boundaries.".into(),
            details: "Use ? propagation, include contextual path/operation info, and keep zero panics in daemon loops.".into(),
            tags: vec!["rust".into(), "style".into(), "errors".into()],
            direct: true,
            author: "e2e".into(),
        })
        .expect("write global");
    assert!(w_global.synced);

    let w_be_1 = engine
        .write(WriteParams {
            scope: None, task_id: None,
            domain: "backend".into(),
            category: "decision".into(),
            title: "SQLite WAL Mode Concurrency".into(),
            l0: "Enable WAL journal mode and busy_timeout for concurrent SQLite readers.".into(),
            overview: "WAL mode lets multiple MCP daemon threads read FTS5 while writes serialize cleanly.".into(),
            details: "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;".into(),
            tags: vec!["sqlite".into(), "wal".into(), "backend".into()],
            direct: true,
            author: "e2e".into(),
        })
        .expect("write backend 1");

    // Near-duplicate backend doc
    let _w_be_dup = engine
        .write(WriteParams {
            scope: None,
            task_id: None,
            domain: "backend".into(),
            category: "decision".into(),
            title: "SQLite WAL Concurrency Settings".into(),
            l0: "Enable WAL journal mode and busy_timeout for concurrent SQLite readers.".into(),
            overview: "WAL mode lets multiple daemon threads read SQLite FTS5 concurrently.".into(),
            details: "Duplicate note confirming WAL mode and busy_timeout=5000.".into(),
            tags: vec!["sqlite".into(), "wal".into(), "backend".into()],
            direct: true,
            author: "e2e".into(),
        })
        .expect("write backend dup");

    let _w_fe = engine
        .write(WriteParams {
            scope: None,
            task_id: None,
            domain: "frontend".into(),
            category: "pattern".into(),
            title: "React Virtualized List Pattern".into(),
            l0: "Use windowing for tables with more than 500 rows to keep 60fps scrolling.".into(),
            overview: "Virtualize table rows and memoize row renderers.".into(),
            details: "Avoid re-rendering offscreen DOM nodes during rapid scroll events.".into(),
            tags: vec!["frontend".into(), "react".into(), "performance".into()],
            direct: true,
            author: "e2e".into(),
        })
        .expect("write frontend");

    // Write a stale event markdown file directly to verify stale vs fresh handling
    let stale_dir = tmp.path().join("domains").join("backend");
    fs::create_dir_all(&stale_dir).unwrap();
    fs::write(
        stale_dir.join("stale-sqlite-outage.md"),
        "---\n\
id: backend/stale-sqlite-outage\n\
title: Old SQLite Lock Outage\n\
domain: backend\n\
category: event\n\
tags: [sqlite, wal, backend]\n\
created_at: 2024-01-01T00:00:00Z\n\
updated_at: 2024-01-01T00:00:00Z\n\
---\n\n\
## Abstract\n\
Historical SQLite lock contention incident from 2024 before WAL was enabled.\n\n\
## Overview\n\
Old incident resolved years ago.\n\n\
## Details\n\
Legacy locking issue prior to WAL migration.\n",
    )
    .unwrap();

    let sync_res = engine.sync().expect("sync");
    assert!(sync_res["total"].as_u64().unwrap() >= 5);

    // Recall 1: baseline before reading w_be_1
    let r1 = engine
        .recall(RecallParams {
            query: "SQLite WAL concurrency backend".into(),
            domain: Some("backend".into()),
            max_tokens: 1200,
            limit: 6,
            ..Default::default()
        })
        .expect("recall 1");
    assert!(!r1.items.is_empty());
    assert_eq!(r1.resolved_domain.as_deref(), Some("backend"));
    assert!(r1.stats["bm25_ms"].as_f64().is_some());
    assert!(r1.stats["vector_ms"].as_f64().is_some());
    assert!(r1.stats["algo_ms"].as_f64().is_some());

    let score_before = r1
        .items
        .iter()
        .find(|i| i.id == w_be_1.id)
        .map(|i| i.final_score)
        .expect("w_be_1 should be recalled");

    // Read w_be_1 twice to trigger ACT-R L2 read boost
    let read_res = engine.read(&w_be_1.id).expect("read w_be_1");
    assert!(read_res.l2_text.contains("PRAGMA journal_mode=WAL"));
    let _ = engine.read(&w_be_1.id).expect("read w_be_1 second time");

    // Run 3 more recalls so unclicked entries accumulate exposes >= 3 with reads == 0
    let mut score_after = 0.0;
    for _ in 0..3 {
        let r = engine
            .recall(RecallParams {
                query: "SQLite WAL concurrency backend".into(),
                domain: Some("backend".into()),
                max_tokens: 1200,
                limit: 6,
                ..Default::default()
            })
            .expect("repeat recall");
        if let Some(item) = r.items.iter().find(|i| i.id == w_be_1.id) {
            score_after = item.final_score;
        }
    }
    assert!(
        score_after > score_before,
        "ACT-R reads should boost final_score: before={score_before:.4}, after={score_after:.4}"
    );

    // Verify JSONL logs
    let recall_logs = read_logs(tmp.path(), 30, Some("recall")).expect("read recall logs");
    assert_eq!(recall_logs.len(), 4);
    let read_logs_vec = read_logs(tmp.path(), 30, Some("read")).expect("read read logs");
    assert_eq!(read_logs_vec.len(), 2);

    // Verify Audit report (P50/P95 + CTR noisy memory detection)
    let audit = engine.audit_report(None).expect("audit report");
    assert_eq!(audit.recall_latency.samples, 4);
    assert!(audit.recall_latency.p50_ms >= 0.0);
    assert!(audit.recall_latency.p95_ms >= audit.recall_latency.p50_ms);
    assert!(
        audit
            .memory_snr
            .top_valuable
            .iter()
            .any(|m| m.id == w_be_1.id && m.reads == 2),
        "w_be_1 should appear in top_valuable memories"
    );
    assert!(
        !audit.memory_snr.noisy_memories.is_empty(),
        "unclicked docs exposed >= 3 times should be flagged as noisy_memories"
    );

    // Verify log rotation with small threshold
    let rot_dir = TempDir::new("rotate-e2e");
    let rot_logger = LocalLogger::with_max_bytes(events_log_path(rot_dir.path()), 180);
    for i in 0..12 {
        rot_logger.log_read(&format!("rot-{i}"));
    }
    let all_rot = read_all_events(rot_dir.path()).expect("read rotated logs");
    assert!(all_rot.len() >= 4);
}

#[test]
fn test_e2e_cli_binary_smoke_and_standalone_mcp() {
    let tmp = TempDir::new("cli-smoke");
    let dir = tmp.path().to_str().unwrap();

    let init_out = run_cli(&["init", "--dir", dir]);
    let init_json: Value = serde_json::from_str(&init_out).expect("init json");
    assert_eq!(init_json["ok"], true);
    assert_eq!(init_json["backend"], "engine");

    let write_out = run_cli(&[
        "write",
        "--dir",
        dir,
        "--domain",
        "backend",
        "--category",
        "pattern",
        "--title",
        "Zero Tokio Unix Socket Daemon",
        "--l0",
        "Use std::os::unix::net::UnixListener with lightweight OS threads for 3 MiB RSS.",
        "--overview",
        "Avoid async runtime bloat for local IPC daemons.",
        "--details",
        "Each client connection gets a small OS thread running run_stdio_loop.",
        "--tags",
        "rust,daemon,unix-socket",
        "--direct",
    ]);
    let write_json: Value = serde_json::from_str(&write_out).expect("write json");
    let doc_id = write_json["id"].as_str().unwrap().to_string();
    assert_eq!(write_json["synced"], true);

    let sync_out = run_cli(&["sync", "--dir", dir]);
    let sync_json: Value = serde_json::from_str(&sync_out).expect("sync json");
    assert_eq!(sync_json["ok"], true);
    assert_eq!(sync_json["total"], 1);

    let recall_out = run_cli(&[
        "recall",
        "Unix socket daemon RSS",
        "--dir",
        dir,
        "--domain",
        "backend",
        "--json",
    ]);
    let recall_json: Value = serde_json::from_str(&recall_out).expect("recall json");
    assert_eq!(recall_json["items"].as_array().unwrap().len(), 1);
    assert_eq!(recall_json["items"][0]["id"], doc_id);

    let read_out = run_cli(&["read", &doc_id, "--dir", dir, "--json"]);
    let read_json: Value = serde_json::from_str(&read_out).expect("read json");
    assert!(read_json["l2_text"]
        .as_str()
        .unwrap()
        .contains("run_stdio_loop"));

    let index_out = run_cli(&["index", "--dir", dir, "--domain", "backend"]);
    assert!(index_out.contains("Zero Tokio Unix Socket Daemon"));

    let stats_out = run_cli(&["stats", "--dir", dir, "--json"]);
    let stats_json: Value = serde_json::from_str(&stats_out).expect("stats json");
    assert_eq!(stats_json["total_docs"], 1);
    assert!(stats_json["rss_kb"].as_u64().unwrap() > 0);

    let logs_out = run_cli(&["logs", "--dir", dir, "--tail", "10", "--json"]);
    let logs_json: Value = serde_json::from_str(&logs_out).expect("logs json");
    assert!(logs_json.as_array().unwrap().len() >= 3);

    let audit_out = run_cli(&["audit", "--dir", dir, "--json"]);
    let audit_json: Value = serde_json::from_str(&audit_out).expect("audit json");
    assert_eq!(audit_json["recall_latency"]["samples"], 1);

    // Standalone stdio MCP test
    let mut child = Command::new(bin_path())
        .args(["mcp", "--dir", dir])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn standalone mcp");

    {
        let mut stdin = child.stdin.take().unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"context_recall","arguments":{"query":"Unix socket daemon"}}})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"context_audit","arguments":{}}})
        )
        .unwrap();
        stdin.flush().unwrap();
    }

    let output = child.wait_with_output().expect("wait standalone mcp");
    assert!(
        output.status.success(),
        "standalone mcp failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).unwrap();
    let lines: Vec<Value> = stdout
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid jsonrpc line"))
        .collect();
    assert_eq!(lines.len(), 4);
    assert_eq!(lines[0]["result"]["serverInfo"]["name"], "cortex-md");
    assert_eq!(lines[1]["result"]["tools"].as_array().unwrap().len(), 7);
    assert_eq!(lines[2]["result"]["isError"], false);
    assert_eq!(lines[3]["result"]["isError"], false);
}

#[test]
fn test_e2e_shared_unix_socket_daemon_concurrency_rss_and_idle_exit() {
    let tmp = TempDir::new("shared-daemon");
    let dir = tmp.path().to_str().unwrap().to_string();

    run_cli(&["init", "--dir", &dir]);
    run_cli(&[
        "write",
        "--dir",
        &dir,
        "--domain",
        "global",
        "--title",
        "Shared Daemon Memory",
        "--l0",
        "Multiple MCP clients share one cortex-md daemon over Unix domain sockets.",
        "--details",
        "Single SQLite connection and single process RSS shared across agents.",
        "--direct",
    ]);

    let socket_path = default_socket_path(tmp.path());
    assert!(!socket_path.exists());

    // Spawn 3 concurrent `cortex-md mcp --shared --dir <tmp> --idle-secs 2` clients
    let mut handles = Vec::new();
    for client_idx in 0..3usize {
        let dir_clone = dir.clone();
        handles.push(thread::spawn(move || -> (usize, u64) {
            let mut child = Command::new(bin_path())
                .args(["mcp", "--shared", "--dir", &dir_clone, "--idle-secs", "2"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn shared mcp proxy");

            let mut stdin = child.stdin.take().unwrap();
            let stdout = child.stdout.take().unwrap();
            let mut reader = BufReader::new(stdout);

            let reqs = [
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"context_recall","arguments":{"query":"Shared Daemon Memory"}}}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"context_stats","arguments":{}}}),
            ];

            let mut daemon_rss_kb = 0u64;
            for req in reqs {
                writeln!(stdin, "{req}").unwrap();
                stdin.flush().unwrap();
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let resp: Value = serde_json::from_str(&line).expect("valid jsonrpc response");
                assert!(resp.get("error").is_none(), "client {client_idx} error: {resp}");
                if resp["id"] == 3 {
                    let text = resp["result"]["content"][0]["text"].as_str().unwrap();
                    let stats: Value = serde_json::from_str(text).expect("stats payload");
                    assert_eq!(stats["backend"], "engine");
                    assert_eq!(stats["total_docs"], 1);
                    daemon_rss_kb = stats["rss_kb"].as_u64().unwrap_or(0);
                }
            }
            drop(stdin);
            let status = child.wait().expect("wait proxy");
            assert!(status.success(), "client {client_idx} proxy exited non-zero");
            (client_idx, daemon_rss_kb)
        }));
    }

    let mut max_daemon_rss_kb = 0u64;
    for h in handles {
        let (_idx, rss_kb) = h.join().expect("client thread");
        assert!(rss_kb > 0, "daemon RSS should be > 0 KiB");
        max_daemon_rss_kb = max_daemon_rss_kb.max(rss_kb);
    }

    println!(
        "[SHARED DAEMON] 3 concurrent MCP clients succeeded; live daemon VmRSS = {} KiB ({:.2} MiB)",
        max_daemon_rss_kb,
        max_daemon_rss_kb as f64 / 1024.0
    );

    // Wait for idle auto-exit (--idle-secs 2) and verify socket file is cleaned up
    let deadline = Instant::now() + Duration::from_secs(6);
    while socket_path.exists() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(100));
    }
    assert!(
        !socket_path.exists(),
        "Shared daemon should idle-exit and remove {}",
        socket_path.display()
    );

    // Verify daemon lifecycle events were logged to events.jsonl
    let daemon_logs = read_logs(tmp.path(), 20, Some("daemon")).expect("daemon logs");
    assert!(
        daemon_logs.iter().any(|e| e["action"] == "start"),
        "expected daemon start event in events.jsonl"
    );
    assert!(
        daemon_logs.iter().any(|e| e["action"] == "idle_exit"),
        "expected daemon idle_exit event in events.jsonl"
    );
}

#[test]
fn test_e2e_benchmark_200_docs_release() {
    let tmp = TempDir::new("bench-200");
    let engine = EngineBackend::open_with_source(tmp.path(), "bench").expect("open bench engine");
    engine.init().expect("init bench");

    let domains = ["global", "backend", "frontend", "infra", "quant"];
    let categories = ["decision", "pattern", "memory", "preference", "event"];
    let topics = [
        (
            "sqlite",
            "WAL mode FTS5 BM25 query optimization and connection pooling",
        ),
        (
            "rust",
            "zero-cost abstractions LTO strip binary size and RSS footprint",
        ),
        (
            "kubernetes",
            "pod autoscaling resource limits and graceful termination",
        ),
        (
            "react",
            "virtualized list rendering memoization and suspense boundaries",
        ),
        (
            "observability",
            "rotating JSONL audit logs latency percentiles and CTR",
        ),
        (
            "knapsack",
            "multiple-choice knapsack dynamic programming token budget",
        ),
        (
            "embeddings",
            "deterministic hash embeddings cosine similarity and RRF",
        ),
        (
            "ipc",
            "Unix domain socket daemon idle auto-exit and proxy streaming",
        ),
    ];

    for i in 0..200usize {
        let domain = domains[i % domains.len()];
        let category = categories[i % categories.len()];
        let (tag, topic) = topics[i % topics.len()];
        let dir = if domain == "global" {
            tmp.path().join("global")
        } else {
            tmp.path().join("domains").join(domain)
        };
        fs::create_dir_all(&dir).unwrap();
        let slug = format!("doc-{i:03}-{tag}");
        let content = format!(
            "---\n\
id: {domain}/{slug}\n\
title: {tag} Note #{i:03}\n\
domain: {domain}\n\
category: {category}\n\
tags: [{tag}, {domain}, bench]\n\
created_at: 2026-12-01T00:00:00Z\n\
updated_at: 2026-12-10T00:00:00Z\n\
---\n\n\
## Abstract\n\
Note #{i:03} covers {topic} in the {domain} domain with actionable production guidance.\n\n\
## Overview\n\
Detailed overview for note #{i:03}: when designing {topic}, measure P95 latency, keep memory usage bounded, and verify deterministic ranking across {domain} workloads. Include structured telemetry and automated regression checks.\n\n\
## Details\n\
Full L2 implementation specification for note #{i:03} ({tag} / {domain}):\n\
1. Baseline configuration and invariants for {topic}.\n\
2. Edge-case handling under concurrent load and tight token budgets.\n\
3. Verification checklist, rollback criteria, and long-term maintenance notes for {domain} engineers.\n\
4. Extended reference examples showing how {tag} interacts with storage, caching, and observability pipelines.\n"
        );
        fs::write(dir.join(format!("{slug}.md")), content).unwrap();
    }

    // 1. Measure 200-doc sync
    let sync_res = engine.sync().expect("200-doc sync");
    let sync_ms = sync_res["duration_ms"].as_f64().unwrap();
    assert_eq!(sync_res["total"], 200);

    // 2. Measure 200-doc recall (averaged over 20 runs after 2 warmups)
    let recall_queries = [
        ("SQLite WAL FTS5 BM25 optimization", Some("backend")),
        ("Rust binary size RSS Unix socket daemon", Some("infra")),
        (
            "multiple-choice knapsack token budget observability",
            Some("quant"),
        ),
        ("React virtualized rendering performance", Some("frontend")),
    ];
    for (q, d) in &recall_queries[..2] {
        let _ = engine
            .recall(RecallParams {
                query: (*q).into(),
                domain: d.map(str::to_string),
                max_tokens: 450,
                limit: 10,
                record_exposure: false,
                ..Default::default()
            })
            .unwrap();
    }

    let mut total_sum = 0.0;
    let mut bm25_sum = 0.0;
    let mut vec_sum = 0.0;
    let mut algo_sum = 0.0;
    let iters = 20usize;
    for i in 0..iters {
        let (q, d) = recall_queries[i % recall_queries.len()];
        let resp = engine
            .recall(RecallParams {
                query: q.into(),
                domain: d.map(str::to_string),
                max_tokens: 450,
                limit: 10,
                record_exposure: false,
                ..Default::default()
            })
            .expect("bench recall");
        assert!(!resp.items.is_empty());
        total_sum += resp.stats["total_ms"].as_f64().unwrap();
        bm25_sum += resp.stats["bm25_ms"].as_f64().unwrap();
        vec_sum += resp.stats["vector_ms"].as_f64().unwrap();
        algo_sum += resp.stats["algo_ms"].as_f64().unwrap();
    }
    let avg_recall_ms = total_sum / iters as f64;
    let avg_bm25_ms = bm25_sum / iters as f64;
    let avg_vec_ms = vec_sum / iters as f64;
    let avg_algo_ms = algo_sum / iters as f64;

    // 3. Measure MCKP vs Sequential Baseline on 12 realistic candidates with tight budget (300 tokens)
    let mut mckp_candidates = Vec::new();
    for i in 0..12usize {
        let score = 1.0 - (i as f64) * 0.06;
        let uri = format!("- Note #{i:02} (cortex://backend/doc-{i:02})");
        let l0 = format!("Note #{i:02} summary covering WAL mode, FTS5 indexing, and daemon RSS.");
        let l1 = format!("{l0} Overview with key tradeoffs, invariants, and latency bounds across concurrent readers and writers.");
        let l2 = format!("{l1} Full L2 details: step-by-step configuration, benchmarks, SQLite PRAGMA tuning, error recovery, and operational playbooks repeated for realistic L2 length. Additional deep technical notes on memory layout, page cache sizing, and checkpoint thresholds.");
        let tokens = TierTokens {
            uri: estimate_tokens(&uri),
            l0: estimate_tokens(&l0),
            l1: estimate_tokens(&l1),
            l2: estimate_tokens(&l2),
        };
        mckp_candidates.push(MckpCandidate {
            id: format!("doc-{i:02}"),
            score,
            uri_text: uri,
            l0_text: l0,
            l1_text: l1,
            l2_text: l2,
            tokens,
            ceiling: None,
        });
    }
    let gains = TierGains::default();
    let budget = 300usize;
    let mckp_res = optimize_tier_budget(&mckp_candidates, budget, &gains, 4, 4, true);
    let seq_res = sequential_baseline_budget(&mckp_candidates, budget, &gains, 4);
    assert!(
        mckp_res.stats.total_utility >= seq_res.stats.total_utility,
        "MCKP utility ({:.3}) should beat or equal sequential ({:.3})",
        mckp_res.stats.total_utility,
        seq_res.stats.total_utility
    );

    // 4. Measure binary size & cold start CLI invocation time
    let bin = bin_path();
    let bin_bytes = fs::metadata(&bin).map(|m| m.len()).unwrap_or(0);
    let mut cold_total_ms = 0.0;
    let cold_runs = 5usize;
    for _ in 0..cold_runs {
        let t0 = Instant::now();
        let out = Command::new(&bin)
            .arg("--version")
            .output()
            .expect("cold start --version");
        assert!(out.status.success());
        cold_total_ms += t0.elapsed().as_secs_f64() * 1000.0;
    }
    let avg_cold_ms = cold_total_ms / cold_runs as f64;

    let rss_kb = read_process_rss_kb().unwrap_or(0);
    let vm_hwm_kb = read_process_vm_hwm_kb().unwrap_or(0);

    let mckp_density = mckp_res.stats.total_utility / (mckp_res.stats.used_tokens.max(1) as f64);
    let seq_density = seq_res.stats.total_utility / (seq_res.stats.used_tokens.max(1) as f64);

    println!("================ CORTEX-MD RUST RELEASE BENCHMARK ================");
    println!(
        "Binary: {} ({} bytes / {:.2} MiB)",
        bin.display(),
        bin_bytes,
        bin_bytes as f64 / (1024.0 * 1024.0)
    );
    println!("Cold start (`cortex-md --version`, avg {cold_runs} runs): {avg_cold_ms:.2} ms");
    println!(
        "Process Memory: VmRSS = {rss_kb} KiB ({:.2} MiB) | VmHWM = {vm_hwm_kb} KiB ({:.2} MiB)",
        rss_kb as f64 / 1024.0,
        vm_hwm_kb as f64 / 1024.0
    );
    println!("200-doc sync_ms:   {sync_ms:.2} ms");
    println!(
        "200-doc recall_ms: {avg_recall_ms:.3} ms (bm25={avg_bm25_ms:.3} ms, vector={avg_vec_ms:.3} ms, algo={avg_algo_ms:.3} ms)"
    );
    println!(
        "MCKP vs Sequential (budget={budget} tok): MCKP utility={:.3} ({} tok, {} items, density={:.5}/tok) vs Seq utility={:.3} ({} tok, {} items, density={:.5}/tok)",
        mckp_res.stats.total_utility,
        mckp_res.stats.used_tokens,
        mckp_res.selected.len(),
        mckp_density,
        seq_res.stats.total_utility,
        seq_res.stats.used_tokens,
        seq_res.selected.len(),
        seq_density,
    );
    println!("==================================================================");
}

#[test]
fn e2e_min_score_relevance_gate_and_config_override() {
    let tmp = TempDir::new("min-score-gate");
    let backend = EngineBackend::open_with_options(&tmp.path, "test", Some("local")).unwrap();
    backend.init().unwrap();

    backend
        .write(WriteParams {
            scope: None,
            task_id: None,
            domain: "maintainance".into(),
            category: "experience".into(),
            title: "Arch Linux AUR yay pacman".into(),
            l0: "Use yay and pacman for Arch Linux AUR package management.".into(),
            overview: "Run pacman -Syu for system updates and yay -S for AUR packages.".into(),
            details: "Arch Linux package management notes with pacman and yay.".into(),
            tags: vec!["arch".into(), "aur".into(), "pacman".into(), "yay".into()],
            direct: true,
            author: "tester".into(),
        })
        .unwrap();

    backend
        .write(WriteParams {
            scope: None,
            task_id: None,
            domain: "maintainance".into(),
            category: "experience".into(),
            title: "PostgreSQL vacuum tuning".into(),
            l0: "Tune autovacuum_naptime and work_mem for high-write PostgreSQL tables.".into(),
            overview: "Adjust cost limits to avoid transaction ID wraparound.".into(),
            details: "Detailed PostgreSQL vacuum tuning notes.".into(),
            tags: vec!["postgres".into(), "database".into()],
            direct: true,
            author: "tester".into(),
        })
        .unwrap();

    // Unrelated query with min_score = 0.5 -> 0 items returned, filtered_low_score > 0
    let unrelated = backend
        .recall(RecallParams {
            query: "xylophone quantum banana".into(),
            domain: Some("maintainance".into()),
            min_score: Some(0.5),
            ..Default::default()
        })
        .unwrap();
    assert!(
        unrelated.items.is_empty(),
        "Expected 0 items for unrelated query under min_score=0.5, got {:?}",
        unrelated.items
    );
    assert!(
        unrelated.stats["filtered_low_score"].as_u64().unwrap_or(0) >= 1,
        "Expected filtered_low_score >= 1 in stats: {:?}",
        unrelated.stats
    );

    // Relevant query with min_score = 0.35 -> returns matching AUR doc only
    let relevant = backend
        .recall(RecallParams {
            query: "Arch Linux AUR yay pacman".into(),
            domain: Some("maintainance".into()),
            min_score: Some(0.35),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(relevant.items.len(), 1);
    assert_eq!(relevant.items[0].title, "Arch Linux AUR yay pacman");
    assert!(relevant.items[0].raw_bm25_score > 0.0 || relevant.items[0].raw_vector_score >= 0.35);

    // Verify config.json `recall.min_score` applies by default and explicit param overrides it
    fs::write(
        tmp.path.join("config.json"),
        r#"{"recall":{"min_score":0.5}}"#,
    )
    .unwrap();

    let from_cfg = backend
        .recall(RecallParams {
            query: "xylophone quantum banana".into(),
            domain: Some("maintainance".into()),
            min_score: None,
            ..Default::default()
        })
        .unwrap();
    assert!(from_cfg.items.is_empty());
    assert_eq!(from_cfg.stats["min_score"].as_f64(), Some(0.5));

    // Explicit min_score: Some(0.0) overrides config.json
    let overridden = backend
        .recall(RecallParams {
            query: "xylophone quantum banana".into(),
            domain: Some("maintainance".into()),
            min_score: Some(0.0),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(overridden.stats["min_score"].as_f64(), Some(0.0));
    assert_eq!(overridden.stats["filtered_low_score"].as_u64(), Some(0));

    // Verify events.jsonl records filtered_low_score
    let events = cortex_cli::observability::read_logs(&tmp.path, 10, Some("recall")).unwrap();
    assert!(events.iter().any(|e| e
        .get("filtered_low_score")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        >= 1));
}

struct SlowRemoteEmbedder {
    sleep_ms: u64,
    fallback: cortex_store::LocalHashEmbedder,
}

impl cortex_store::Embedder for SlowRemoteEmbedder {
    fn name(&self) -> &str {
        "mock-slow-remote"
    }

    fn dims(&self) -> usize {
        self.fallback.dims()
    }

    fn is_remote(&self) -> bool {
        true
    }

    fn embed(&self, text: &str) -> Vec<f32> {
        self.fallback.embed(text)
    }

    fn try_embed_query(&self, text: &str, _timeout: Option<Duration>) -> Result<Vec<f32>, String> {
        thread::sleep(Duration::from_millis(self.sleep_ms));
        Ok(self.fallback.embed(text))
    }
}

struct FailingRemoteEmbedder {
    fallback: cortex_store::LocalHashEmbedder,
}

impl cortex_store::Embedder for FailingRemoteEmbedder {
    fn name(&self) -> &str {
        "mock-failing-remote"
    }

    fn dims(&self) -> usize {
        self.fallback.dims()
    }

    fn is_remote(&self) -> bool {
        true
    }

    fn embed(&self, text: &str) -> Vec<f32> {
        self.fallback.embed(text)
    }

    fn try_embed_query(&self, _text: &str, _timeout: Option<Duration>) -> Result<Vec<f32>, String> {
        Err("HTTP 503: upstream embedding unavailable".to_string())
    }
}

#[test]
fn test_vector_timeout_and_error_degrade_cleanly_to_bm25_with_telemetry() {
    let tmp = TempDir::new("vec-degrade");
    fs::write(
        tmp.path.join("config.json"),
        r#"{"recall":{"vector_timeout_ms":50}}"#,
    )
    .unwrap();

    // 1. Slow remote embedder exceeds 50ms hard timeout -> degrades to BM25 cleanly.
    let slow_backend = EngineBackend::open_with_embedder(
        &tmp.path,
        "test",
        Box::new(SlowRemoteEmbedder {
            sleep_ms: 400,
            fallback: cortex_store::LocalHashEmbedder::new(64),
        }),
    )
    .unwrap();
    slow_backend.init().unwrap();
    slow_backend
        .write(WriteParams {
            scope: None,
            task_id: None,
            domain: "infra".into(),
            category: "experience".into(),
            title: "Vector Timeout Fallback Guide".into(),
            l0: "Graceful BM25 fallback keeps recall fast when embeddings stall.".into(),
            overview: "Uses a 900ms hard timeout on remote embedding calls.".into(),
            details: "Full details about timeout degradation and audit metrics.".into(),
            tags: vec!["bm25".into(), "timeout".into()],
            direct: true,
            author: "tester".into(),
        })
        .unwrap();

    let started = std::time::Instant::now();
    let resp = slow_backend
        .recall(RecallParams {
            query: "Vector Timeout Fallback BM25".into(),
            domain: Some("infra".into()),
            min_score: Some(0.5),
            ..Default::default()
        })
        .expect("recall must succeed via BM25 fallback on vector timeout");
    let elapsed_ms = started.elapsed().as_millis();
    assert!(
        elapsed_ms < 300,
        "expected hard timeout ~50ms, but recall took {elapsed_ms}ms"
    );
    assert!(
        !resp.items.is_empty(),
        "BM25 fallback should still return matching doc"
    );
    assert_eq!(resp.items[0].title, "Vector Timeout Fallback Guide");
    assert_eq!(resp.stats["vector_degraded"], serde_json::json!(true));
    assert!(resp.stats["vector_fallback_reason"]
        .as_str()
        .unwrap_or("")
        .contains("timeout"));

    // 2. Remote HTTP 503 error also degrades cleanly to BM25.
    let err_backend = EngineBackend::open_with_embedder(
        &tmp.path,
        "test",
        Box::new(FailingRemoteEmbedder {
            fallback: cortex_store::LocalHashEmbedder::new(64),
        }),
    )
    .unwrap();
    let err_resp = err_backend
        .recall(RecallParams {
            query: "Vector Timeout Fallback BM25".into(),
            domain: Some("infra".into()),
            ..Default::default()
        })
        .expect("recall must succeed via BM25 fallback on HTTP 503");
    assert!(!err_resp.items.is_empty());
    assert_eq!(err_resp.stats["vector_degraded"], serde_json::json!(true));
    assert!(err_resp.stats["vector_fallback_reason"]
        .as_str()
        .unwrap_or("")
        .contains("HTTP 503"));

    // 3. Normal local embedder recall is NOT degraded.
    let ok_backend = EngineBackend::open_with_embedder(
        &tmp.path,
        "test",
        Box::new(cortex_store::LocalHashEmbedder::new(64)),
    )
    .unwrap();
    let ok_resp = ok_backend
        .recall(RecallParams {
            query: "Vector Timeout Fallback BM25".into(),
            domain: Some("infra".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(ok_resp.stats["vector_degraded"], serde_json::json!(false));
    assert!(ok_resp.stats["vector_fallback_reason"].is_null());

    // 4. Audit report exposes vector_degraded_count=2 and rate=2/3 (~0.667).
    let audit = ok_backend.audit_report(None).unwrap();
    assert_eq!(audit.recall_latency.samples, 3);
    assert_eq!(audit.vector_degraded_count, 2);
    assert!((audit.vector_degraded_rate - 0.667).abs() < 0.01);
}

#[test]
fn test_max_tier_l1_never_emits_l2_and_respects_max_tokens() {
    let tmp = TempDir::new("max-tier");
    let backend = EngineBackend::open_with_options(&tmp.path, "test", Some("local")).unwrap();
    backend.init().unwrap();

    for i in 0..4 {
        backend
            .write(WriteParams {
                scope: None,
                task_id: None,
                domain: "ops".into(),
                category: "experience".into(),
                title: format!("Disclosure Cap Note {i}"),
                l0: format!("Short L0 summary for disclosure cap topic {i}."),
                overview: format!(
                    "Concise L1 overview for disclosure cap topic {i} explaining key points."
                ),
                details: format!(
                    "SECRET_L2_BODY_MARKER_{i}: {}",
                    "Very detailed L2 body paragraph that must not be emitted when max_tier is l1. "
                        .repeat(12)
                ),
                tags: vec!["disclosure".into(), "tier".into()],
                direct: true,
                author: "tester".into(),
            })
            .unwrap();
    }

    // With generous max_tokens=4000 and max_tier=l1, L2 must never be emitted.
    let resp = backend
        .recall(RecallParams {
            query: "disclosure cap topic".into(),
            domain: Some("ops".into()),
            max_tokens: 4000,
            limit: 8,
            max_tier: Some("l1".into()),
            ..Default::default()
        })
        .unwrap();
    assert!(!resp.items.is_empty());
    assert_eq!(resp.stats["max_tier"], serde_json::json!("l1"));
    assert!(resp.stats["used_tokens"].as_u64().unwrap_or(u64::MAX) <= 4000);
    for item in &resp.items {
        assert_ne!(item.tier, "l2", "max_tier=l1 must never emit l2");
        assert!(
            !item.text.contains("SECRET_L2_BODY_MARKER"),
            "L2 body leaked into {} item: {}",
            item.tier,
            item.text
        );
    }

    // Tight token budget with max_tier=l1 respects max_tokens too.
    let tight = backend
        .recall(RecallParams {
            query: "disclosure cap topic".into(),
            domain: Some("ops".into()),
            max_tokens: 120,
            limit: 8,
            max_tier: Some("l1".into()),
            ..Default::default()
        })
        .unwrap();
    assert!(tight.stats["used_tokens"].as_u64().unwrap_or(u64::MAX) <= 120);
    assert!(tight.items.iter().all(|i| i.tier != "l2"));
}

#[test]
fn recall_scopes_both_searches_before_ranking() {
    let tmp = TempDir::new("scope");
    let engine = EngineBackend::open_with_options(tmp.path(), "cli", Some("local")).unwrap();
    for dir in ["domains/a", "domains/b", "global"] {
        let path = tmp.path().join(dir);
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("policy.md"), "partition retry verification").unwrap();
    }
    fs::write(
        tmp.path().join("domains/b/mislabeled.md"),
        "---\ndomain: global\n---\npartition retry verification",
    )
    .unwrap();
    engine.sync().unwrap();
    for score in [0.0, 0.65] {
        for scope in [None, Some("global"), Some("a")] {
            let r = engine
                .recall(RecallParams {
                    domain: scope.map(str::to_owned),
                    query: "partition retry verification".into(),
                    min_score: Some(score),
                    ..Default::default()
                })
                .unwrap();
            let project = scope == Some("a");
            assert_eq!(r.items.len(), 1 + usize::from(project));
            assert!(r.context_text.contains("global/policy"));
            assert_eq!(r.context_text.contains("domains/a/"), project);
            assert!(!r.context_text.contains("domains/b/"));
        }
    }
}

#[test]
fn daemon_cannot_bind_task_writes_to_its_launcher() {
    let dir = TempDir::new("daemon-write");
    let backend = EngineBackend::open_with_options(dir.path(), "daemon", Some("local")).unwrap();
    for direct in [true, false] {
        let params = serde_json::from_value(json!({
            "scope": "task", "domain": "strategy-tester", "direct": direct,
            "title": "shadow", "l0": "shadow only"
        }))
        .unwrap();
        assert_eq!(
            backend.write(params).unwrap_err(),
            "Task writes require per-session MCP stdio"
        );
    }
}
