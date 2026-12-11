use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command as ProcessCommand;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::backend::ContextBackend;
use crate::engine::EngineBackend;
use crate::observability::LocalLogger;

pub const DEFAULT_BACKUP_PROVIDER: &str = "s3";
pub const DEFAULT_BACKUP_PREFIX: &str = "cortex-md";
pub const DEFAULT_BACKUP_SSE: &str = "AES256";
pub const DEFAULT_SNAPSHOT_RETENTION_DAYS: u32 = 30;

/// Exclusions applied to `aws s3 sync` (Markdown source-of-truth & non-secret config only).
pub const SYNC_EXCLUDES: &[&str] = &[".index/*", ".git/*", "*.sqlite*", "*.sock", "*env*"];

/// Exclusions applied when building `.tar.zst` / `.tar.gz` full-history snapshots.
/// Snapshots intentionally include `.git/` and `.index/events.jsonl` while excluding
/// rebuildable SQLite databases, Unix sockets, and any secret/env files.
pub const SNAPSHOT_EXCLUDES: &[&str] = &[
    ".index/context.sqlite*",
    ".index/cortex.sock",
    "*.sqlite*",
    "*.sock",
    "*env*",
];

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupFileConfig {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub bucket: Option<String>,
    #[serde(default)]
    pub prefix: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub endpoint_url: Option<String>,
    #[serde(default)]
    pub sse: Option<String>,
    #[serde(default)]
    pub snapshot_retention_days: Option<u32>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct PartialConfigFile {
    #[serde(default)]
    backup: Option<BackupFileConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedBackupConfig {
    pub enabled: bool,
    pub provider: String,
    pub bucket: String,
    pub prefix: String,
    pub region: Option<String>,
    pub endpoint_url: Option<String>,
    pub sse: Option<String>,
    pub snapshot_retention_days: u32,
}

#[derive(Debug, Clone, Default)]
pub struct BackupCliOverrides {
    pub bucket: Option<String>,
    pub prefix: Option<String>,
    pub region: Option<String>,
    pub endpoint_url: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct BackupEnvOverrides {
    pub bucket: Option<String>,
    pub prefix: Option<String>,
    pub region: Option<String>,
    pub endpoint_url: Option<String>,
}

impl BackupEnvOverrides {
    pub fn from_env() -> Self {
        Self {
            bucket: env::var("CORTEX_MD_BACKUP_BUCKET").ok(),
            prefix: env::var("CORTEX_MD_BACKUP_PREFIX").ok(),
            region: env::var("CORTEX_MD_BACKUP_REGION").ok(),
            endpoint_url: env::var("CORTEX_MD_BACKUP_ENDPOINT").ok(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct BackupOptions {
    pub snapshot: bool,
    pub dry_run: bool,
    pub overrides: BackupCliOverrides,
}

#[derive(Debug, Clone)]
pub struct RestoreOptions {
    pub from: String,
    pub no_sync: bool,
    pub embed: Option<String>,
    pub overrides: BackupCliOverrides,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupResult {
    pub ok: bool,
    pub dry_run: bool,
    pub mode: String,
    pub bucket: String,
    pub prefix: String,
    pub latest_uri: String,
    pub snapshot_key: Option<String>,
    pub snapshot_uri: Option<String>,
    pub bytes: u64,
    pub pruned_snapshots: Vec<String>,
    pub duration_ms: f64,
    pub commands: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreResult {
    pub ok: bool,
    pub data_dir: String,
    pub source_uri: String,
    pub mode: String,
    pub synced: bool,
    pub sync_result: Option<Value>,
    pub duration_ms: f64,
}

struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn new(filename: &str) -> Self {
        let pid = std::process::id();
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = env::temp_dir().join(format!("cortex-md-{pid}-{nanos}-{seq}-{filename}"));
        Self { path }
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn non_empty(val: Option<&str>) -> Option<String> {
    val.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn normalize_prefix(prefix: &str) -> String {
    prefix.trim().trim_matches('/').to_string()
}

pub fn load_backup_file_config(data_dir: &Path) -> Result<Option<BackupFileConfig>, String> {
    let path = data_dir.join("config.json");
    if !path.exists() {
        return Ok(None);
    }
    let raw =
        fs::read_to_string(&path).map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    let parsed: PartialConfigFile = serde_json::from_str(&raw)
        .map_err(|e| format!("Failed to parse {}: {e}", path.display()))?;
    Ok(parsed.backup)
}

pub fn is_backup_enabled_in_config(data_dir: &Path) -> bool {
    load_backup_file_config(data_dir)
        .ok()
        .flatten()
        .and_then(|c| c.enabled)
        .unwrap_or(false)
}

pub fn resolve_backup_config_with(
    file_cfg: Option<&BackupFileConfig>,
    env_ov: &BackupEnvOverrides,
    cli_ov: &BackupCliOverrides,
) -> ResolvedBackupConfig {
    let enabled = file_cfg.and_then(|c| c.enabled).unwrap_or(false);
    let provider = file_cfg
        .and_then(|c| non_empty(c.provider.as_deref()))
        .unwrap_or_else(|| DEFAULT_BACKUP_PROVIDER.to_string());

    let bucket = non_empty(cli_ov.bucket.as_deref())
        .or_else(|| non_empty(env_ov.bucket.as_deref()))
        .or_else(|| file_cfg.and_then(|c| non_empty(c.bucket.as_deref())))
        .unwrap_or_default();

    let prefix_raw = cli_ov
        .prefix
        .as_deref()
        .or(env_ov.prefix.as_deref())
        .or_else(|| file_cfg.and_then(|c| c.prefix.as_deref()))
        .unwrap_or(DEFAULT_BACKUP_PREFIX);
    let prefix = normalize_prefix(prefix_raw);

    let region = non_empty(cli_ov.region.as_deref())
        .or_else(|| non_empty(env_ov.region.as_deref()))
        .or_else(|| file_cfg.and_then(|c| non_empty(c.region.as_deref())));

    let endpoint_url = non_empty(cli_ov.endpoint_url.as_deref())
        .or_else(|| non_empty(env_ov.endpoint_url.as_deref()))
        .or_else(|| file_cfg.and_then(|c| non_empty(c.endpoint_url.as_deref())));

    let sse = match file_cfg.and_then(|c| c.sse.as_deref()) {
        Some(s) if s.trim().is_empty() => None,
        Some(s) => Some(s.trim().to_string()),
        None => Some(DEFAULT_BACKUP_SSE.to_string()),
    };

    let snapshot_retention_days = file_cfg
        .and_then(|c| c.snapshot_retention_days)
        .unwrap_or(DEFAULT_SNAPSHOT_RETENTION_DAYS);

    ResolvedBackupConfig {
        enabled,
        provider,
        bucket,
        prefix,
        region,
        endpoint_url,
        sse,
        snapshot_retention_days,
    }
}

pub fn resolve_backup_config(
    data_dir: &Path,
    cli_ov: &BackupCliOverrides,
) -> Result<ResolvedBackupConfig, String> {
    let file_cfg = load_backup_file_config(data_dir)?;
    let env_ov = BackupEnvOverrides::from_env();
    Ok(resolve_backup_config_with(
        file_cfg.as_ref(),
        &env_ov,
        cli_ov,
    ))
}

pub fn s3_join(bucket: &str, prefix: &str, suffix: &str) -> String {
    let b = bucket.trim().trim_matches('/');
    let p = normalize_prefix(prefix);
    let s = suffix.trim_start_matches('/');
    if p.is_empty() {
        format!("s3://{b}/{s}")
    } else if s.is_empty() {
        format!("s3://{b}/{p}")
    } else {
        format!("s3://{b}/{p}/{s}")
    }
}

pub fn build_sync_args(data_dir: &Path, cfg: &ResolvedBackupConfig, dry_run: bool) -> Vec<String> {
    let mut src = data_dir.to_string_lossy().into_owned();
    if !src.ends_with('/') {
        src.push('/');
    }
    let dst = s3_join(&cfg.bucket, &cfg.prefix, "latest/");
    let mut args = vec![
        "s3".to_string(),
        "sync".to_string(),
        src,
        dst,
        "--delete".to_string(),
    ];
    for pat in SYNC_EXCLUDES {
        args.push("--exclude".to_string());
        args.push((*pat).to_string());
    }
    if let Some(sse) = &cfg.sse {
        args.push("--sse".to_string());
        args.push(sse.clone());
    }
    if let Some(region) = &cfg.region {
        args.push("--region".to_string());
        args.push(region.clone());
    }
    if let Some(endpoint) = &cfg.endpoint_url {
        args.push("--endpoint-url".to_string());
        args.push(endpoint.clone());
    }
    if dry_run {
        args.push("--dryrun".to_string());
    }
    args
}

pub fn build_tar_create_args(data_dir: &Path, archive_path: &Path, use_zstd: bool) -> Vec<String> {
    let mut args = Vec::new();
    if use_zstd {
        args.push("--zstd".to_string());
        args.push("-cf".to_string());
    } else {
        args.push("-czf".to_string());
    }
    args.push(archive_path.to_string_lossy().into_owned());
    for pat in SNAPSHOT_EXCLUDES {
        args.push(format!("--exclude={pat}"));
    }
    args.push("-C".to_string());
    args.push(data_dir.to_string_lossy().into_owned());
    args.push(".".to_string());
    args
}

fn append_aws_common_args(args: &mut Vec<String>, cfg: &ResolvedBackupConfig) {
    if let Some(region) = &cfg.region {
        args.push("--region".to_string());
        args.push(region.clone());
    }
    if let Some(endpoint) = &cfg.endpoint_url {
        args.push("--endpoint-url".to_string());
        args.push(endpoint.clone());
    }
}

/// AWS CLI `s3 sync` walks directories before applying `--exclude` filters, so an active
/// Unix domain socket like `.index/cortex.sock` triggers a harmless exit code `2` with
/// `warning: Skipping file ... socket`. Treat exit code 2 as success ONLY when every
/// non-empty stderr line is exclusively such a special-file skip warning.
pub fn is_aws_sync_socket_skip_warning(exit_code: Option<i32>, stderr: &str) -> bool {
    if exit_code != Some(2) {
        return false;
    }
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    !lines.is_empty()
        && lines.iter().all(|line| {
            line.starts_with("warning: Skipping file ")
                && (line.contains("socket") || line.contains("FIFO"))
        })
}

fn run_external_allow_sync_socket_warning(
    program: &str,
    args: &[String],
) -> Result<String, String> {
    let output = ProcessCommand::new(program)
        .args(args)
        .output()
        .map_err(|e| format!("Failed to execute '{program}': {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if output.status.success() || is_aws_sync_socket_skip_warning(output.status.code(), &stderr) {
        Ok(stdout)
    } else {
        let detail = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        Err(format!(
            "{program} {} failed (exit {:?}): {detail}",
            args.join(" "),
            output.status.code()
        ))
    }
}

fn run_external(program: &str, args: &[String]) -> Result<String, String> {
    let output = ProcessCommand::new(program)
        .args(args)
        .output()
        .map_err(|e| format!("Failed to execute '{program}': {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if output.status.success() {
        Ok(stdout)
    } else {
        let detail = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        Err(format!(
            "{program} {} failed (exit {:?}): {detail}",
            args.join(" "),
            output.status.code()
        ))
    }
}

fn has_zstd_support() -> bool {
    ProcessCommand::new("zstd")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Converts a UTC civil date `(year, month, day)` to days since Unix epoch (1970-01-01).
/// Howard Hinnant's civil calendar algorithm.
pub fn days_from_civil(year: i32, month: u32, day: u32) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = i64::from(year) - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    // Verify round-trip to reject invalid dates like 2026-02-30
    let (ry, rm, rd) = civil_from_days(days);
    if ry == year && rm == month && rd == day {
        Some(days)
    } else {
        None
    }
}

/// Converts days since Unix epoch (1970-01-01) to UTC `(year, month, day)`.
pub fn civil_from_days(days: i64) -> (i32, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + i64::from(m <= 2)) as i32;
    (year, m as u32, d as u32)
}

pub fn today_utc_days() -> i64 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    secs.div_euclid(86_400)
}

pub fn format_utc_date(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Parses a snapshot filename `cortex-md-YYYY-MM-DD.tar.{zst,gz}` into its UTC epoch day.
pub fn parse_snapshot_date_days(filename: &str) -> Option<i64> {
    let stem = filename
        .strip_prefix("cortex-md-")?
        .strip_suffix(".tar.zst")
        .or_else(|| {
            filename
                .strip_prefix("cortex-md-")
                .and_then(|s| s.strip_suffix(".tar.gz"))
        })?;
    let parts: Vec<&str> = stem.split('-').collect();
    if parts.len() != 3 || parts[0].len() != 4 || parts[1].len() != 2 || parts[2].len() != 2 {
        return None;
    }
    let y: i32 = parts[0].parse().ok()?;
    let m: u32 = parts[1].parse().ok()?;
    let d: u32 = parts[2].parse().ok()?;
    days_from_civil(y, m, d)
}

/// Extracts snapshot filenames from `aws s3 ls` stdout.
pub fn parse_s3_ls_filenames(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with("PRE ") {
                return None;
            }
            // Format: `2026-12-11 03:50:00   123456 cortex-md-2026-12-11.tar.zst`
            trimmed.split_whitespace().nth(3).map(str::to_string)
        })
        .collect()
}

/// Returns snapshot filenames older than `retention_days` relative to `today_days`.
pub fn select_expired_snapshots(
    filenames: &[String],
    today_days: i64,
    retention_days: u32,
) -> Vec<String> {
    if retention_days == 0 {
        return Vec::new();
    }
    let cutoff = today_days - i64::from(retention_days);
    let mut expired: Vec<String> = filenames
        .iter()
        .filter(|name| {
            parse_snapshot_date_days(name)
                .map(|day| day < cutoff)
                .unwrap_or(false)
        })
        .cloned()
        .collect();
    expired.sort();
    expired
}

/// Picks the newest `cortex-md-YYYY-MM-DD.tar.{zst,gz}` snapshot from a list of filenames.
pub fn pick_latest_snapshot(filenames: &[String]) -> Option<String> {
    filenames
        .iter()
        .filter_map(|name| parse_snapshot_date_days(name).map(|day| (day, name)))
        .max_by(|(d1, n1), (d2, n2)| d1.cmp(d2).then_with(|| n1.cmp(n2)))
        .map(|(_, name)| name.clone())
}

fn validate_backup_config(cfg: &ResolvedBackupConfig, explicit_bucket: bool) -> Result<(), String> {
    if cfg.provider != "s3" {
        return Err(format!(
            "Unsupported backup provider '{}' (only 's3' is currently supported)",
            cfg.provider
        ));
    }
    if !cfg.enabled && !explicit_bucket {
        return Err(
            "Backup is disabled in config.json (set backup.enabled = true or pass --bucket <name>)"
                .to_string(),
        );
    }
    if cfg.bucket.trim().is_empty() {
        return Err(
            "Backup bucket is empty (configure backup.bucket in config.json, CORTEX_MD_BACKUP_BUCKET, or pass --bucket <name>)"
                .to_string(),
        );
    }
    Ok(())
}

pub fn run_backup(data_dir: &Path, opts: &BackupOptions) -> Result<BackupResult, String> {
    let started = Instant::now();
    let cfg = resolve_backup_config(data_dir, &opts.overrides)?;
    let explicit_bucket = non_empty(opts.overrides.bucket.as_deref()).is_some();
    validate_backup_config(&cfg, explicit_bucket)?;

    if !data_dir.exists() {
        return Err(format!(
            "Data directory does not exist: {}",
            data_dir.display()
        ));
    }

    let mode = if opts.snapshot { "snapshot" } else { "sync" };
    let logger = LocalLogger::new(data_dir);

    let outcome = execute_backup(data_dir, &cfg, opts, started);
    if !opts.dry_run {
        match &outcome {
            Ok(res) => {
                logger.log_backup(
                    mode,
                    &res.bucket,
                    &res.prefix,
                    res.snapshot_key.as_deref(),
                    res.bytes,
                    res.duration_ms,
                    true,
                    None,
                );
            }
            Err(err) => {
                let dur = started.elapsed().as_secs_f64() * 1000.0;
                logger.log_backup(
                    mode,
                    &cfg.bucket,
                    &cfg.prefix,
                    None,
                    0,
                    dur,
                    false,
                    Some(err),
                );
            }
        }
    }
    outcome
}

fn execute_backup(
    data_dir: &Path,
    cfg: &ResolvedBackupConfig,
    opts: &BackupOptions,
    started: Instant,
) -> Result<BackupResult, String> {
    let mut commands = Vec::new();
    let latest_uri = s3_join(&cfg.bucket, &cfg.prefix, "latest/");

    // 1. Always sync Markdown source-of-truth & non-secret config to latest/
    let sync_args = build_sync_args(data_dir, cfg, opts.dry_run);
    commands.push(format!("aws {}", sync_args.join(" ")));
    if !opts.dry_run {
        run_external_allow_sync_socket_warning("aws", &sync_args)?;
    }

    let mut snapshot_key: Option<String> = None;
    let mut snapshot_uri: Option<String> = None;
    let mut bytes: u64 = 0;
    let mut pruned_snapshots: Vec<String> = Vec::new();

    // 2. Optional full-history snapshot (.tar.zst or .tar.gz fallback)
    if opts.snapshot {
        let today_days = today_utc_days();
        let date_str = format_utc_date(today_days);
        let use_zstd = has_zstd_support();
        let ext = if use_zstd { "tar.zst" } else { "tar.gz" };
        let archive_name = format!("cortex-md-{date_str}.{ext}");
        let rel_key = if cfg.prefix.is_empty() {
            format!("snapshots/{archive_name}")
        } else {
            format!("{}/snapshots/{archive_name}", cfg.prefix)
        };
        let uri = s3_join(
            &cfg.bucket,
            &cfg.prefix,
            &format!("snapshots/{archive_name}"),
        );

        let guard = TempFileGuard::new(&archive_name);
        let tar_args = build_tar_create_args(data_dir, &guard.path, use_zstd);
        commands.push(format!("tar {}", tar_args.join(" ")));

        let mut cp_args = vec![
            "s3".to_string(),
            "cp".to_string(),
            guard.path.to_string_lossy().into_owned(),
            uri.clone(),
        ];
        if let Some(sse) = &cfg.sse {
            cp_args.push("--sse".to_string());
            cp_args.push(sse.clone());
        }
        append_aws_common_args(&mut cp_args, cfg);
        commands.push(format!("aws {}", cp_args.join(" ")));

        if !opts.dry_run {
            run_external("tar", &tar_args)?;
            bytes = fs::metadata(&guard.path)
                .map_err(|e| format!("Failed to stat snapshot archive: {e}"))?
                .len();
            run_external("aws", &cp_args)?;

            // Prune snapshots older than snapshot_retention_days
            if cfg.snapshot_retention_days > 0 {
                let snapshots_prefix_uri = s3_join(&cfg.bucket, &cfg.prefix, "snapshots/");
                let mut ls_args = vec!["s3".to_string(), "ls".to_string(), snapshots_prefix_uri];
                append_aws_common_args(&mut ls_args, cfg);
                if let Ok(ls_out) = run_external("aws", &ls_args) {
                    let names = parse_s3_ls_filenames(&ls_out);
                    let expired =
                        select_expired_snapshots(&names, today_days, cfg.snapshot_retention_days);
                    for old_name in expired {
                        let old_uri =
                            s3_join(&cfg.bucket, &cfg.prefix, &format!("snapshots/{old_name}"));
                        let mut rm_args = vec!["s3".to_string(), "rm".to_string(), old_uri];
                        append_aws_common_args(&mut rm_args, cfg);
                        commands.push(format!("aws {}", rm_args.join(" ")));
                        run_external("aws", &rm_args)?;
                        pruned_snapshots.push(old_name);
                    }
                }
            }
        }

        snapshot_key = Some(rel_key);
        snapshot_uri = Some(uri);
    }

    let duration_ms = ((started.elapsed().as_secs_f64() * 1000.0) * 1000.0).round() / 1000.0;
    Ok(BackupResult {
        ok: true,
        dry_run: opts.dry_run,
        mode: if opts.snapshot {
            "snapshot".to_string()
        } else {
            "sync".to_string()
        },
        bucket: cfg.bucket.clone(),
        prefix: cfg.prefix.clone(),
        latest_uri,
        snapshot_key,
        snapshot_uri,
        bytes,
        pruned_snapshots,
        duration_ms,
        commands,
    })
}

pub fn run_restore(data_dir: &Path, opts: &RestoreOptions) -> Result<RestoreResult, String> {
    let started = Instant::now();
    let cfg = resolve_backup_config(data_dir, &opts.overrides)?;

    fs::create_dir_all(data_dir)
        .map_err(|e| format!("Failed to create restore dir {}: {e}", data_dir.display()))?;

    let from = opts.from.trim();
    let (source_uri, is_archive) = if from.starts_with("s3://") {
        let archive = from.ends_with(".tar.zst") || from.ends_with(".tar.gz");
        (from.to_string(), archive)
    } else {
        if cfg.bucket.trim().is_empty() {
            return Err(
                "Restore requires --bucket <name> (or backup.bucket in config.json / CORTEX_MD_BACKUP_BUCKET) when --from is not a full s3:// URI"
                    .to_string(),
            );
        }
        if from.is_empty() || from == "latest" {
            (s3_join(&cfg.bucket, &cfg.prefix, "latest/"), false)
        } else if from == "latest-snapshot" {
            let snapshots_uri = s3_join(&cfg.bucket, &cfg.prefix, "snapshots/");
            let mut ls_args = vec!["s3".to_string(), "ls".to_string(), snapshots_uri.clone()];
            append_aws_common_args(&mut ls_args, &cfg);
            let ls_out = run_external("aws", &ls_args)?;
            let names = parse_s3_ls_filenames(&ls_out);
            let latest = pick_latest_snapshot(&names)
                .ok_or_else(|| format!("No snapshots found under {snapshots_uri}"))?;
            (
                s3_join(&cfg.bucket, &cfg.prefix, &format!("snapshots/{latest}")),
                true,
            )
        } else {
            (
                s3_join(&cfg.bucket, &cfg.prefix, &format!("snapshots/{from}")),
                true,
            )
        }
    };

    let mode = if is_archive { "snapshot" } else { "sync" };

    if is_archive {
        let use_zstd = source_uri.ends_with(".tar.zst");
        let filename = source_uri.rsplit('/').next().unwrap_or("snapshot.tar.zst");
        let guard = TempFileGuard::new(filename);

        let mut cp_args = vec![
            "s3".to_string(),
            "cp".to_string(),
            source_uri.clone(),
            guard.path.to_string_lossy().into_owned(),
        ];
        append_aws_common_args(&mut cp_args, &cfg);
        run_external("aws", &cp_args)?;

        let mut tar_args = Vec::new();
        if use_zstd {
            tar_args.push("--zstd".to_string());
            tar_args.push("-xf".to_string());
        } else {
            tar_args.push("-xzf".to_string());
        }
        tar_args.push(guard.path.to_string_lossy().into_owned());
        tar_args.push("-C".to_string());
        tar_args.push(data_dir.to_string_lossy().into_owned());
        run_external("tar", &tar_args)?;
    } else {
        let mut dst = data_dir.to_string_lossy().into_owned();
        if !dst.ends_with('/') {
            dst.push('/');
        }
        let mut sync_args = vec![
            "s3".to_string(),
            "sync".to_string(),
            source_uri.clone(),
            dst,
        ];
        append_aws_common_args(&mut sync_args, &cfg);
        run_external("aws", &sync_args)?;
    }

    let sync_result = if opts.no_sync {
        None
    } else {
        let backend = EngineBackend::open_with_options(data_dir, "cli", opts.embed.as_deref())?;
        Some(backend.sync()?)
    };

    let duration_ms = ((started.elapsed().as_secs_f64() * 1000.0) * 1000.0).round() / 1000.0;
    Ok(RestoreResult {
        ok: true,
        data_dir: data_dir.display().to_string(),
        source_uri,
        mode: mode.to_string(),
        synced: !opts.no_sync,
        sync_result,
        duration_ms,
    })
}

pub fn format_backup_human(res: &BackupResult) -> String {
    let mut out = String::new();
    let tag = if res.dry_run { " (dry-run)" } else { "" };
    out.push_str(&format!(
        "cortex-md backup{tag}: ok={} mode={} duration={:.1}ms\n",
        res.ok, res.mode, res.duration_ms
    ));
    out.push_str(&format!("  latest:   {}\n", res.latest_uri));
    if let Some(uri) = &res.snapshot_uri {
        out.push_str(&format!("  snapshot: {uri} ({} bytes)\n", res.bytes));
    }
    if !res.pruned_snapshots.is_empty() {
        out.push_str(&format!(
            "  pruned:   {}\n",
            res.pruned_snapshots.join(", ")
        ));
    }
    out
}

pub fn format_restore_human(res: &RestoreResult) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "cortex-md restore: ok={} mode={} duration={:.1}ms\n",
        res.ok, res.mode, res.duration_ms
    ));
    out.push_str(&format!("  source:   {}\n", res.source_uri));
    out.push_str(&format!("  data_dir: {}\n", res.data_dir));
    if let Some(sync) = &res.sync_result {
        let added = sync.get("added").and_then(|v| v.as_u64()).unwrap_or(0);
        let updated = sync.get("updated").and_then(|v| v.as_u64()).unwrap_or(0);
        let deleted = sync.get("deleted").and_then(|v| v.as_u64()).unwrap_or(0);
        let total = sync.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
        out.push_str(&format!(
            "  sync:     added={added} updated={updated} deleted={deleted} total={total}\n"
        ));
    } else {
        out.push_str("  sync:     skipped (--no-sync)\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let pid = std::process::id();
            let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path =
                env::temp_dir().join(format!("cortex-backup-test-{label}-{pid}-{nanos}-{seq}"));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn test_backup_config_parsing_and_precedence() {
        let tmp = TempDirGuard::new("cfg");
        fs::write(
            tmp.path.join("config.json"),
            r#"{
                "backup": {
                    "enabled": true,
                    "provider": "s3",
                    "bucket": "file-bucket",
                    "prefix": "/cortex-md/",
                    "region": "us-west-2",
                    "endpoint_url": null,
                    "sse": "AES256",
                    "snapshot_retention_days": 14
                }
            }"#,
        )
        .unwrap();

        let file_cfg = load_backup_file_config(&tmp.path).unwrap().unwrap();
        assert_eq!(file_cfg.enabled, Some(true));
        assert_eq!(file_cfg.bucket.as_deref(), Some("file-bucket"));
        assert_eq!(file_cfg.snapshot_retention_days, Some(14));

        // File config only
        let resolved = resolve_backup_config_with(
            Some(&file_cfg),
            &BackupEnvOverrides::default(),
            &BackupCliOverrides::default(),
        );
        assert!(resolved.enabled);
        assert_eq!(resolved.bucket, "file-bucket");
        assert_eq!(resolved.prefix, "cortex-md");
        assert_eq!(resolved.region.as_deref(), Some("us-west-2"));
        assert_eq!(resolved.endpoint_url, None);
        assert_eq!(resolved.sse.as_deref(), Some("AES256"));
        assert_eq!(resolved.snapshot_retention_days, 14);

        // Env overrides file config
        let env_ov = BackupEnvOverrides {
            bucket: Some("env-bucket".into()),
            prefix: Some("env-prefix/sub/".into()),
            region: Some("eu-central-1".into()),
            endpoint_url: Some("https://r2.example.invalid".into()),
        };
        let resolved_env =
            resolve_backup_config_with(Some(&file_cfg), &env_ov, &BackupCliOverrides::default());
        assert_eq!(resolved_env.bucket, "env-bucket");
        assert_eq!(resolved_env.prefix, "env-prefix/sub");
        assert_eq!(resolved_env.region.as_deref(), Some("eu-central-1"));
        assert_eq!(
            resolved_env.endpoint_url.as_deref(),
            Some("https://r2.example.invalid")
        );

        // CLI overrides env and file config
        let cli_ov = BackupCliOverrides {
            bucket: Some("cli-bucket".into()),
            prefix: Some("cli-prefix".into()),
            region: Some("ap-northeast-1".into()),
            endpoint_url: Some("http://127.0.0.1:9000".into()),
        };
        let resolved_cli = resolve_backup_config_with(Some(&file_cfg), &env_ov, &cli_ov);
        assert_eq!(resolved_cli.bucket, "cli-bucket");
        assert_eq!(resolved_cli.prefix, "cli-prefix");
        assert_eq!(resolved_cli.region.as_deref(), Some("ap-northeast-1"));
        assert_eq!(
            resolved_cli.endpoint_url.as_deref(),
            Some("http://127.0.0.1:9000")
        );
    }

    #[test]
    fn test_sync_and_snapshot_exclusions_never_include_sqlite_sock_or_env() {
        let cfg = ResolvedBackupConfig {
            enabled: true,
            provider: "s3".into(),
            bucket: "example-bucket".into(),
            prefix: "cortex-md".into(),
            region: Some("us-west-2".into()),
            endpoint_url: Some("https://s3.example.invalid".into()),
            sse: Some("AES256".into()),
            snapshot_retention_days: 30,
        };
        let args = build_sync_args(Path::new("/tmp/data"), &cfg, true);
        let joined = args.join(" ");
        assert!(joined.contains("--exclude .index/*"));
        assert!(joined.contains("--exclude .git/*"));
        assert!(joined.contains("--exclude *.sqlite*"));
        assert!(joined.contains("--exclude *.sock"));
        assert!(joined.contains("--exclude *env*"));
        assert!(joined.contains("--sse AES256"));
        assert!(joined.contains("--region us-west-2"));
        assert!(joined.contains("--endpoint-url https://s3.example.invalid"));
        assert!(joined.contains("--dryrun"));

        // Verify tar archive creation actually excludes sqlite, sock, and env files
        // while preserving Markdown, .git, and .index/events.jsonl.
        let tmp = TempDirGuard::new("tar-excludes");
        let data = tmp.path.join("data");
        fs::create_dir_all(data.join(".index")).unwrap();
        fs::create_dir_all(data.join(".git")).unwrap();
        fs::create_dir_all(data.join("global")).unwrap();

        fs::write(data.join("global/note.md"), "# Note\n").unwrap();
        fs::write(data.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(data.join(".index/events.jsonl"), "{\"event\":\"sync\"}\n").unwrap();
        fs::write(data.join(".index/context.sqlite"), "fake-db").unwrap();
        fs::write(data.join(".index/context.sqlite-wal"), "fake-wal").unwrap();
        fs::write(data.join(".index/cortex.sock"), "fake-sock").unwrap();
        fs::write(data.join(".env"), "SECRET=123").unwrap();
        fs::write(data.join("my-env-secrets.txt"), "SECRET=456").unwrap();

        let archive = tmp.path.join("test.tar.gz");
        let tar_args = build_tar_create_args(&data, &archive, false);
        run_external("tar", &tar_args).expect("tar create should succeed");

        let list_out = run_external(
            "tar",
            &["-tzf".into(), archive.to_string_lossy().into_owned()],
        )
        .expect("tar list should succeed");
        assert!(list_out.contains("global/note.md"));
        assert!(list_out.contains(".git/HEAD"));
        assert!(list_out.contains(".index/events.jsonl"));
        assert!(!list_out.contains("context.sqlite"));
        assert!(!list_out.contains("cortex.sock"));
        assert!(!list_out.contains(".env"));
        assert!(!list_out.contains("my-env-secrets"));
    }

    #[test]
    fn test_retention_pruning_and_latest_snapshot_selection() {
        let today = days_from_civil(2026, 12, 11).unwrap();
        assert_eq!(format_utc_date(today), "2026-12-11");

        let ls_stdout = "\
2026-11-01 03:50:00      12345 cortex-md-2026-11-01.tar.zst
2026-11-11 03:50:00      12345 cortex-md-2026-11-11.tar.zst
2026-11-12 03:50:00      12345 cortex-md-2026-11-12.tar.gz
2026-12-10 03:50:00      23456 cortex-md-2026-12-10.tar.zst
2026-12-11 03:50:00      34567 cortex-md-2026-12-11.tar.zst
2026-12-11 03:50:00        100 unrelated.txt
";
        let names = parse_s3_ls_filenames(ls_stdout);
        assert_eq!(names.len(), 6);

        // 30 days before 2026-12-11 is 2026-11-11; strictly older -> only 2026-11-01
        let expired = select_expired_snapshots(&names, today, 30);
        assert_eq!(expired, vec!["cortex-md-2026-11-01.tar.zst"]);

        // 0 disables pruning
        assert!(select_expired_snapshots(&names, today, 0).is_empty());

        // Latest snapshot picks 2026-12-11
        assert_eq!(
            pick_latest_snapshot(&names).as_deref(),
            Some("cortex-md-2026-12-11.tar.zst")
        );
    }

    #[test]
    fn test_dry_run_backup_offline_without_touching_aws() {
        let tmp = TempDirGuard::new("dryrun");
        fs::write(
            tmp.path.join("config.json"),
            r#"{
                "backup": {
                    "enabled": true,
                    "provider": "s3",
                    "bucket": "test-dryrun-bucket",
                    "prefix": "cortex-md",
                    "region": "us-west-2",
                    "sse": "AES256",
                    "snapshot_retention_days": 30
                }
            }"#,
        )
        .unwrap();

        let res = run_backup(
            &tmp.path,
            &BackupOptions {
                snapshot: true,
                dry_run: true,
                overrides: BackupCliOverrides::default(),
            },
        )
        .expect("dry-run backup should succeed offline");

        assert!(res.ok);
        assert!(res.dry_run);
        assert_eq!(res.mode, "snapshot");
        assert_eq!(res.latest_uri, "s3://test-dryrun-bucket/cortex-md/latest/");
        assert!(res
            .snapshot_uri
            .as_deref()
            .unwrap()
            .starts_with("s3://test-dryrun-bucket/cortex-md/snapshots/cortex-md-"));
        assert!(res.commands.iter().any(|c| c.contains("--dryrun")));
        assert!(
            !tmp.path.join(".index/events.jsonl").exists(),
            "dry-run must not mutate events.jsonl"
        );
    }

    #[test]
    fn test_backup_disabled_without_explicit_bucket_errors() {
        let tmp = TempDirGuard::new("disabled");
        fs::write(
            tmp.path.join("config.json"),
            r#"{"backup": {"enabled": false, "bucket": "b"}}"#,
        )
        .unwrap();

        let err = run_backup(
            &tmp.path,
            &BackupOptions {
                snapshot: false,
                dry_run: true,
                overrides: BackupCliOverrides::default(),
            },
        )
        .unwrap_err();
        assert!(err.contains("disabled"));

        // Passing explicit --bucket overrides enabled=false
        let ok = run_backup(
            &tmp.path,
            &BackupOptions {
                snapshot: false,
                dry_run: true,
                overrides: BackupCliOverrides {
                    bucket: Some("override-bucket".into()),
                    ..Default::default()
                },
            },
        )
        .expect("explicit --bucket should override enabled=false");
        assert_eq!(ok.bucket, "override-bucket");
    }

    #[test]
    fn test_aws_sync_socket_skip_warning_detection() {
        let sock_warn = "warning: Skipping file /home/user/.cortex-md/.index/cortex.sock. File is character special device, block special device, FIFO, or socket.\n";
        assert!(is_aws_sync_socket_skip_warning(Some(2), sock_warn));
        assert!(!is_aws_sync_socket_skip_warning(Some(1), sock_warn));
        assert!(!is_aws_sync_socket_skip_warning(
            Some(2),
            "upload failed: AccessDenied\n"
        ));
        assert!(!is_aws_sync_socket_skip_warning(
            Some(2),
            &format!("{sock_warn}fatal error: AccessDenied\n")
        ));
    }
}
