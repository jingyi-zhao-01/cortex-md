use std::collections::BTreeMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use cortex_store::DocAccessSummary;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{read_process_rss_kb, read_process_vm_hwm_kb};

pub const DEFAULT_MAX_LOG_BYTES: u64 = 5 * 1024 * 1024; // 5 MiB
pub const MAX_ROTATED_FILES: usize = 3;

pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn events_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join(".index").join("events.jsonl")
}

fn rotated_path(base: &Path, index: usize) -> PathBuf {
    let mut os = base.as_os_str().to_os_string();
    os.push(format!(".{index}"));
    PathBuf::from(os)
}

fn stderr_mirror_enabled() -> bool {
    match env::var("CORTEX_MD_LOG") {
        Ok(v) => matches!(v.trim().to_ascii_lowercase().as_str(), "debug" | "info"),
        Err(_) => false,
    }
}

fn truncate_preview(s: &str, max_chars: usize) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (idx, ch) in collapsed.chars().enumerate() {
        if idx >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

pub struct RecallLogEvent<'a> {
    pub source: &'a str,
    pub domain: Option<&'a str>,
    pub query: &'a str,
    pub bm25_ms: f64,
    pub vector_ms: f64,
    pub vector_degraded: bool,
    pub vector_fallback_reason: Option<&'a str>,
    pub algo_ms: f64,
    pub total_ms: f64,
    pub hits: usize,
    pub filtered_low_score: usize,
    pub used_tokens: usize,
    pub max_tokens: usize,
    pub tier_counts: &'a BTreeMap<String, usize>,
}

/// Zero-bloat rotating JSONL audit logger backed by `std::fs` + `serde_json`.
pub struct LocalLogger {
    path: PathBuf,
    max_bytes: u64,
    lock: Mutex<()>,
}

impl LocalLogger {
    pub fn new(data_dir: &Path) -> Self {
        Self::with_max_bytes(events_log_path(data_dir), DEFAULT_MAX_LOG_BYTES)
    }

    pub fn with_max_bytes(path: PathBuf, max_bytes: u64) -> Self {
        Self {
            path,
            max_bytes: max_bytes.max(128),
            lock: Mutex::new(()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn rotate_if_needed(&self) -> Result<(), String> {
        let size = match fs::metadata(&self.path) {
            Ok(m) => m.len(),
            Err(_) => return Ok(()),
        };
        if size < self.max_bytes {
            return Ok(());
        }

        // Remove oldest (.3) if present, then shift .2 -> .3, .1 -> .2, active -> .1
        let oldest = rotated_path(&self.path, MAX_ROTATED_FILES);
        if oldest.exists() {
            let _ = fs::remove_file(&oldest);
        }
        for idx in (1..MAX_ROTATED_FILES).rev() {
            let src = rotated_path(&self.path, idx);
            let dst = rotated_path(&self.path, idx + 1);
            if src.exists() {
                let _ = fs::rename(&src, &dst);
            }
        }
        let first = rotated_path(&self.path, 1);
        let _ = fs::rename(&self.path, &first);
        Ok(())
    }

    pub fn write_event(&self, value: &Value) {
        let _guard = match self.lock.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Some(parent) = self.path.parent() {
            if fs::create_dir_all(parent).is_err() {
                return;
            }
        }
        let _ = self.rotate_if_needed();
        if let Ok(line) = serde_json::to_string(value) {
            if let Ok(mut file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
            {
                let _ = writeln!(file, "{line}");
            }
            if stderr_mirror_enabled() {
                let event = value
                    .get("event")
                    .and_then(|v| v.as_str())
                    .unwrap_or("event");
                eprintln!("[cortex-md:{event}] {line}");
            }
        }
    }

    pub fn log_recall(&self, ev: &RecallLogEvent<'_>) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "recall",
            "source": ev.source,
            "domain": ev.domain,
            "query_preview": truncate_preview(ev.query, 80),
            "bm25_ms": round3(ev.bm25_ms),
            "vector_ms": round3(ev.vector_ms),
            "vector_degraded": ev.vector_degraded,
            "vector_fallback_reason": ev.vector_fallback_reason,
            "algo_ms": round3(ev.algo_ms),
            "total_ms": round3(ev.total_ms),
            "hits": ev.hits,
            "filtered_low_score": ev.filtered_low_score,
            "used_tokens": ev.used_tokens,
            "max_tokens": ev.max_tokens,
            "tier_counts": ev.tier_counts,
            "rss_kb": read_process_rss_kb(),
        }));
    }

    pub fn log_read(&self, id: &str) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "read",
            "id": id,
            "rss_kb": read_process_rss_kb(),
        }));
    }

    pub fn log_write(&self, id: &str, domain: &str, category: &str, direct: bool) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "write",
            "id": id,
            "domain": domain,
            "category": category,
            "direct": direct,
            "rss_kb": read_process_rss_kb(),
        }));
    }

    pub fn log_sync(
        &self,
        added: usize,
        updated: usize,
        deleted: usize,
        total: usize,
        duration_ms: f64,
    ) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "sync",
            "added": added,
            "updated": updated,
            "deleted": deleted,
            "total": total,
            "duration_ms": round3(duration_ms),
            "rss_kb": read_process_rss_kb(),
        }));
    }

    pub fn log_daemon(&self, action: &str) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "daemon",
            "action": action,
            "rss_kb": read_process_rss_kb(),
        }));
    }

    #[allow(clippy::too_many_arguments)]
    pub fn log_dream(
        &self,
        action: &str,
        dry_run: bool,
        inbox_scanned: usize,
        transcripts_scanned: usize,
        redacted_secrets: usize,
        promoted: usize,
        merged: usize,
        refined: usize,
        dropped: usize,
        archived_noisy: usize,
        duration_ms: f64,
    ) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "dream",
            "action": action,
            "dry_run": dry_run,
            "inbox_scanned": inbox_scanned,
            "transcripts_scanned": transcripts_scanned,
            "redacted_secrets": redacted_secrets,
            "promoted": promoted,
            "merged": merged,
            "refined": refined,
            "dropped": dropped,
            "archived_noisy": archived_noisy,
            "duration_ms": round3(duration_ms),
            "rss_kb": read_process_rss_kb(),
        }));
    }

    #[allow(clippy::too_many_arguments)]
    pub fn log_backup(
        &self,
        mode: &str,
        bucket: &str,
        prefix: &str,
        snapshot_key: Option<&str>,
        bytes: u64,
        duration_ms: f64,
        ok: bool,
        error: Option<&str>,
    ) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "backup",
            "mode": mode,
            "bucket": bucket,
            "prefix": prefix,
            "snapshot_key": snapshot_key,
            "bytes": bytes,
            "duration_ms": round3(duration_ms),
            "ok": ok,
            "error": error,
            "rss_kb": read_process_rss_kb(),
        }));
    }

    pub fn log_error(&self, op: &str, message: &str) {
        self.write_event(&json!({
            "ts_ms": now_epoch_ms(),
            "event": "error",
            "op": op,
            "message": message,
        }));
    }
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// Reads rotated (`.3`, `.2`, `.1`) + active `events.jsonl` in chronological order.
pub fn read_all_events(data_dir: &Path) -> Result<Vec<Value>, String> {
    let base = events_log_path(data_dir);
    read_all_events_from_base(&base)
}

pub fn read_all_events_from_base(base: &Path) -> Result<Vec<Value>, String> {
    let mut files = Vec::new();
    for idx in (1..=MAX_ROTATED_FILES).rev() {
        let p = rotated_path(base, idx);
        if p.exists() {
            files.push(p);
        }
    }
    if base.exists() {
        files.push(base.to_path_buf());
    }

    let mut events = Vec::new();
    for path in files {
        let file = fs::File::open(&path)
            .map_err(|e| format!("Failed to open log file {}: {e}", path.display()))?;
        let reader = BufReader::new(file);
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => continue,
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                events.push(val);
            }
        }
    }
    Ok(events)
}

/// Reads the last `tail` log events, optionally filtered by `event_kind`.
pub fn read_logs(
    data_dir: &Path,
    tail: usize,
    event_kind: Option<&str>,
) -> Result<Vec<Value>, String> {
    let all = read_all_events(data_dir)?;
    let filtered: Vec<Value> = match event_kind {
        Some(kind) => all
            .into_iter()
            .filter(|v| v.get("event").and_then(|e| e.as_str()) == Some(kind))
            .collect(),
        None => all,
    };
    if tail == 0 || filtered.len() <= tail {
        Ok(filtered)
    } else {
        Ok(filtered[filtered.len() - tail..].to_vec())
    }
}

pub fn format_logs_human(events: &[Value]) -> String {
    if events.is_empty() {
        return "(no log events recorded yet)\n".to_string();
    }
    let mut out = String::new();
    for ev in events {
        let ts = ev.get("ts_ms").and_then(|v| v.as_i64()).unwrap_or(0);
        let kind = ev
            .get("event")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let summary = match kind {
            "recall" => {
                let total = ev.get("total_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let hits = ev.get("hits").and_then(|v| v.as_u64()).unwrap_or(0);
                let filtered = ev
                    .get("filtered_low_score")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let used = ev.get("used_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let max = ev.get("max_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let q = ev
                    .get("query_preview")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let degraded = ev
                    .get("vector_degraded")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let degraded_str = if degraded {
                    match ev.get("vector_fallback_reason").and_then(|v| v.as_str()) {
                        Some(reason) if !reason.is_empty() => {
                            format!(" vector_degraded=true({})", truncate_preview(reason, 48))
                        }
                        _ => " vector_degraded=true".to_string(),
                    }
                } else {
                    String::new()
                };
                if filtered > 0 {
                    format!(
                        "total={total:.3}ms hits={hits} filtered_low_score={filtered} tokens={used}/{max}{degraded_str} q={q:?}"
                    )
                } else {
                    format!(
                        "total={total:.3}ms hits={hits} tokens={used}/{max}{degraded_str} q={q:?}"
                    )
                }
            }
            "read" => {
                let id = ev.get("id").and_then(|v| v.as_str()).unwrap_or("");
                format!("id={id}")
            }
            "write" => {
                let id = ev.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let domain = ev.get("domain").and_then(|v| v.as_str()).unwrap_or("");
                let direct = ev.get("direct").and_then(|v| v.as_bool()).unwrap_or(false);
                format!("id={id} domain={domain} direct={direct}")
            }
            "sync" => {
                let added = ev.get("added").and_then(|v| v.as_u64()).unwrap_or(0);
                let updated = ev.get("updated").and_then(|v| v.as_u64()).unwrap_or(0);
                let deleted = ev.get("deleted").and_then(|v| v.as_u64()).unwrap_or(0);
                let total = ev.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
                let dur = ev
                    .get("duration_ms")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                format!("added={added} updated={updated} deleted={deleted} total={total} duration={dur:.3}ms")
            }
            "daemon" => {
                let action = ev.get("action").and_then(|v| v.as_str()).unwrap_or("");
                format!("action={action}")
            }
            "dream" => {
                let action = ev.get("action").and_then(|v| v.as_str()).unwrap_or("");
                let transcripts = ev
                    .get("transcripts_scanned")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let redacted = ev
                    .get("redacted_secrets")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let promoted = ev.get("promoted").and_then(|v| v.as_u64()).unwrap_or(0);
                let merged = ev.get("merged").and_then(|v| v.as_u64()).unwrap_or(0);
                let refined = ev.get("refined").and_then(|v| v.as_u64()).unwrap_or(0);
                let dropped = ev.get("dropped").and_then(|v| v.as_u64()).unwrap_or(0);
                let archived = ev
                    .get("archived_noisy")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let dur = ev
                    .get("duration_ms")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                format!(
                    "action={action} transcripts={transcripts} redacted={redacted} promoted={promoted} merged={merged} refined={refined} dropped={dropped} archived_noisy={archived} dur={dur:.1}ms"
                )
            }
            "backup" => {
                let mode = ev.get("mode").and_then(|v| v.as_str()).unwrap_or("");
                let bucket = ev.get("bucket").and_then(|v| v.as_str()).unwrap_or("");
                let ok = ev.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                let bytes = ev.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
                let dur = ev
                    .get("duration_ms")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                let snap = ev
                    .get("snapshot_key")
                    .and_then(|v| v.as_str())
                    .unwrap_or("-");
                format!(
                    "mode={mode} ok={ok} bucket={bucket} snapshot={snap} bytes={bytes} dur={dur:.1}ms"
                )
            }
            "error" => {
                let op = ev.get("op").and_then(|v| v.as_str()).unwrap_or("");
                let msg = ev.get("message").and_then(|v| v.as_str()).unwrap_or("");
                format!("op={op} message={msg}")
            }
            _ => ev.to_string(),
        };
        out.push_str(&format!("[{ts}] {kind:<6} {summary}\n"));
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LatencySummary {
    pub samples: usize,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub avg_bm25_ms: f64,
    pub avg_vector_ms: f64,
    pub avg_algo_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenBudgetSummary {
    pub avg_used_tokens: f64,
    pub p95_used_tokens: f64,
    pub tier_counts: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryCtrItem {
    pub id: String,
    pub uri: String,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub exposes: usize,
    pub reads: usize,
    pub ctr: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemorySnrReport {
    pub tracked_docs: usize,
    pub total_exposes: usize,
    pub total_reads: usize,
    pub overall_ctr: f64,
    pub top_valuable: Vec<MemoryCtrItem>,
    pub noisy_memories: Vec<MemoryCtrItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditReport {
    pub since_hours: Option<f64>,
    pub total_events: usize,
    pub event_counts: BTreeMap<String, usize>,
    pub recall_latency: LatencySummary,
    pub vector_degraded_count: usize,
    pub vector_degraded_rate: f64,
    pub token_budget: TokenBudgetSummary,
    pub memory_snr: MemorySnrReport,
    pub rss_kb: Option<u64>,
    pub vm_hwm_kb: Option<u64>,
    pub last_backup_ts_ms: Option<i64>,
    pub last_backup_ok: Option<bool>,
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((p / 100.0) * ((sorted.len() - 1) as f64)).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub fn compute_audit(
    data_dir: &Path,
    since_hours: Option<f64>,
    access_summaries: &[DocAccessSummary],
) -> Result<AuditReport, String> {
    let cutoff_ms = since_hours.map(|h| now_epoch_ms() - (h * 3_600_000.0) as i64);
    let all_events = read_all_events(data_dir)?;

    let mut total_events = 0usize;
    let mut event_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut totals_ms: Vec<f64> = Vec::new();
    let mut bm25_sum = 0.0f64;
    let mut vector_sum = 0.0f64;
    let mut vector_degraded_count = 0usize;
    let mut algo_sum = 0.0f64;
    let mut used_tokens_vec: Vec<f64> = Vec::new();
    let mut tier_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut last_backup_ts_ms: Option<i64> = None;
    let mut last_backup_ok: Option<bool> = None;

    for ev in &all_events {
        if ev.get("event").and_then(|v| v.as_str()) == Some("backup") {
            let ts = ev.get("ts_ms").and_then(|v| v.as_i64());
            let ok = ev.get("ok").and_then(|v| v.as_bool());
            if let Some(t) = ts {
                if last_backup_ts_ms.map(|prev| t >= prev).unwrap_or(true) {
                    last_backup_ts_ms = Some(t);
                    last_backup_ok = ok;
                }
            }
        }
        if let Some(cutoff) = cutoff_ms {
            let ts = ev.get("ts_ms").and_then(|v| v.as_i64()).unwrap_or(0);
            if ts < cutoff {
                continue;
            }
        }
        total_events += 1;
        let kind = ev
            .get("event")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        *event_counts.entry(kind.clone()).or_insert(0) += 1;

        if kind == "recall" {
            if let Some(t) = ev.get("total_ms").and_then(|v| v.as_f64()) {
                totals_ms.push(t);
            }
            bm25_sum += ev.get("bm25_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
            vector_sum += ev.get("vector_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if ev
                .get("vector_degraded")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                vector_degraded_count += 1;
            }
            algo_sum += ev.get("algo_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if let Some(u) = ev.get("used_tokens").and_then(|v| v.as_f64()) {
                used_tokens_vec.push(u);
            }
            if let Some(tc) = ev.get("tier_counts").and_then(|v| v.as_object()) {
                for (tier, count) in tc {
                    if let Some(n) = count.as_u64() {
                        *tier_counts.entry(tier.clone()).or_insert(0) += n as usize;
                    }
                }
            }
        }
    }

    totals_ms.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    used_tokens_vec.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

    let samples = totals_ms.len();
    let denom = samples.max(1) as f64;
    let recall_latency = LatencySummary {
        samples,
        p50_ms: round3(percentile(&totals_ms, 50.0)),
        p95_ms: round3(percentile(&totals_ms, 95.0)),
        p99_ms: round3(percentile(&totals_ms, 99.0)),
        avg_bm25_ms: round3(bm25_sum / denom),
        avg_vector_ms: round3(vector_sum / denom),
        avg_algo_ms: round3(algo_sum / denom),
    };

    let avg_used_tokens = if used_tokens_vec.is_empty() {
        0.0
    } else {
        round3(used_tokens_vec.iter().sum::<f64>() / used_tokens_vec.len() as f64)
    };
    let token_budget = TokenBudgetSummary {
        avg_used_tokens,
        p95_used_tokens: round3(percentile(&used_tokens_vec, 95.0)),
        tier_counts,
    };

    let mut total_exposes = 0usize;
    let mut total_reads = 0usize;
    let mut items: Vec<MemoryCtrItem> = Vec::with_capacity(access_summaries.len());
    for s in access_summaries {
        total_exposes += s.exposes;
        total_reads += s.reads;
        let ctr = if s.exposes > 0 {
            round3(s.reads as f64 / s.exposes as f64)
        } else if s.reads > 0 {
            1.0
        } else {
            0.0
        };
        items.push(MemoryCtrItem {
            id: s.id.clone(),
            uri: s.uri.clone(),
            domain: s.domain.clone(),
            category: s.category.clone(),
            title: s.title.clone(),
            exposes: s.exposes,
            reads: s.reads,
            ctr,
        });
    }

    let mut top_valuable: Vec<MemoryCtrItem> =
        items.iter().filter(|i| i.reads > 0).cloned().collect();
    top_valuable.sort_by(|a, b| {
        b.ctr
            .partial_cmp(&a.ctr)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.reads.cmp(&a.reads))
            .then_with(|| a.id.cmp(&b.id))
    });
    top_valuable.truncate(10);

    let mut noisy_memories: Vec<MemoryCtrItem> = items
        .iter()
        .filter(|i| i.exposes >= 3 && i.reads == 0)
        .cloned()
        .collect();
    noisy_memories.sort_by(|a, b| b.exposes.cmp(&a.exposes).then_with(|| a.id.cmp(&b.id)));
    noisy_memories.truncate(10);

    let overall_ctr = if total_exposes > 0 {
        round3(total_reads as f64 / total_exposes as f64)
    } else {
        0.0
    };

    let vector_degraded_rate = if samples > 0 {
        round3(vector_degraded_count as f64 / samples as f64)
    } else {
        0.0
    };

    Ok(AuditReport {
        since_hours,
        total_events,
        event_counts,
        recall_latency,
        vector_degraded_count,
        vector_degraded_rate,
        token_budget,
        memory_snr: MemorySnrReport {
            tracked_docs: access_summaries.len(),
            total_exposes,
            total_reads,
            overall_ctr,
            top_valuable,
            noisy_memories,
        },
        rss_kb: read_process_rss_kb(),
        vm_hwm_kb: read_process_vm_hwm_kb(),
        last_backup_ts_ms,
        last_backup_ok,
    })
}

pub fn format_audit_human(report: &AuditReport) -> String {
    let mut out = String::new();
    out.push_str("=== cortex-md Local Audit Report ===\n");
    if let Some(h) = report.since_hours {
        out.push_str(&format!("Window: last {h} hours\n"));
    } else {
        out.push_str("Window: all time\n");
    }
    out.push_str(&format!(
        "Events: {} ({:?})\n",
        report.total_events, report.event_counts
    ));
    out.push_str(&format!(
        "Recall Latency (n={}): P50={:.3}ms P95={:.3}ms P99={:.3}ms | avg stages: bm25={:.3}ms vector={:.3}ms algo={:.3}ms\n",
        report.recall_latency.samples,
        report.recall_latency.p50_ms,
        report.recall_latency.p95_ms,
        report.recall_latency.p99_ms,
        report.recall_latency.avg_bm25_ms,
        report.recall_latency.avg_vector_ms,
        report.recall_latency.avg_algo_ms
    ));
    out.push_str(&format!(
        "Vector Degradation: count={} rate={:.1}%\n",
        report.vector_degraded_count,
        report.vector_degraded_rate * 100.0
    ));
    out.push_str(&format!(
        "Token Budget: avg={:.1} P95={:.1} | tiers={:?}\n",
        report.token_budget.avg_used_tokens,
        report.token_budget.p95_used_tokens,
        report.token_budget.tier_counts
    ));
    out.push_str(&format!(
        "Memory SNR/CTR: tracked={} exposes={} reads={} overall_ctr={:.3}\n",
        report.memory_snr.tracked_docs,
        report.memory_snr.total_exposes,
        report.memory_snr.total_reads,
        report.memory_snr.overall_ctr
    ));
    if !report.memory_snr.top_valuable.is_empty() {
        out.push_str("Top Valuable Memories:\n");
        for item in &report.memory_snr.top_valuable {
            out.push_str(&format!(
                "  + {} ({}) exposes={} reads={} ctr={:.2}\n",
                item.id, item.title, item.exposes, item.reads, item.ctr
            ));
        }
    }
    if !report.memory_snr.noisy_memories.is_empty() {
        out.push_str("Noisy Memories (exposes >= 3, reads == 0 — Dreaming cleanup candidates):\n");
        for item in &report.memory_snr.noisy_memories {
            out.push_str(&format!(
                "  ! {} ({}) exposes={} reads=0\n",
                item.id, item.title, item.exposes
            ));
        }
    }
    match (report.last_backup_ts_ms, report.last_backup_ok) {
        (Some(ts), Some(ok)) => out.push_str(&format!("Last Backup: ts_ms={ts} ok={ok}\n")),
        (Some(ts), None) => out.push_str(&format!("Last Backup: ts_ms={ts} ok=unknown\n")),
        (None, _) => out.push_str("Last Backup: none recorded\n"),
    }
    out.push_str(&format!(
        "Process Memory: VmRSS={:?} KiB | VmHWM={:?} KiB\n",
        report.rss_kb, report.vm_hwm_kb
    ));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(label: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "cortex-obs-test-{label}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn test_jsonl_log_rotation_and_chronological_read() {
        let dir = temp_dir("rotate");
        let base = events_log_path(&dir);
        let logger = LocalLogger::with_max_bytes(base.clone(), 200);

        for i in 0..15 {
            logger.log_read(&format!("doc-{i:02}"));
        }

        assert!(base.exists(), "active events.jsonl should exist");
        assert!(
            rotated_path(&base, 1).exists(),
            "events.jsonl.1 should exist"
        );

        let events = read_all_events(&dir).expect("read all rotated + active events");
        assert!(
            events.len() >= 4,
            "should read across rotated and active files"
        );
        // Verify chronological order (monotonically increasing doc ids in tail).
        let ids: Vec<&str> = events
            .iter()
            .filter_map(|e| e.get("id").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(ids.last().copied(), Some("doc-14"));

        let _ = fs::remove_dir_all(&dir);
    }
}
