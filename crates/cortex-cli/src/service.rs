use std::env;
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command as ProcessCommand;

use serde::{Deserialize, Serialize};

use crate::backup::is_backup_enabled_in_config;
use crate::daemon::default_socket_path;

pub const DEFAULT_DREAM_TIME: &str = "03:30";
pub const DEFAULT_BACKUP_TIME: &str = "03:50";
pub const DEFAULT_BACKUP_SYNC_INTERVAL: &str = "6h";
pub const SERVICE_UNIT_NAME: &str = "cortex-md.service";
pub const DREAM_SERVICE_UNIT_NAME: &str = "cortex-md-dream.service";
pub const DREAM_TIMER_UNIT_NAME: &str = "cortex-md-dream.timer";
pub const BACKUP_SERVICE_UNIT_NAME: &str = "cortex-md-backup.service";
pub const BACKUP_TIMER_UNIT_NAME: &str = "cortex-md-backup.timer";
pub const BACKUP_SYNC_SERVICE_UNIT_NAME: &str = "cortex-md-backup-sync.service";
pub const BACKUP_SYNC_TIMER_UNIT_NAME: &str = "cortex-md-backup-sync.timer";

#[derive(Debug, Clone)]
pub struct ServiceInstallOptions {
    pub data_dir: PathBuf,
    pub bin_path: PathBuf,
    pub dream_time: String,
    pub backup_time: String,
    pub backup_sync_interval: String,
    pub with_backup: bool,
    pub enable: bool,
    pub config_dir: PathBuf,
    pub unit_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceInstallResult {
    pub ok: bool,
    pub env_file: String,
    pub env_file_created: bool,
    pub unit_dir: String,
    pub units_written: Vec<String>,
    pub enabled: bool,
    pub dream_time: String,
    pub backup_enabled: bool,
    pub backup_time: Option<String>,
    pub backup_sync_calendar: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnitStatus {
    pub name: String,
    pub active: String,
    pub enabled: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceStatusResult {
    pub ok: bool,
    pub data_dir: String,
    pub socket_path: String,
    pub socket_exists: bool,
    pub socket_alive: bool,
    pub daemon: UnitStatus,
    pub dream_timer: UnitStatus,
    pub dream_next_trigger: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_timer: Option<UnitStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_next_trigger: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_sync_timer: Option<UnitStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_sync_next_trigger: Option<String>,
    pub daemon_pid: Option<u32>,
    pub daemon_rss_kb: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceUninstallResult {
    pub ok: bool,
    pub unit_dir: String,
    pub removed_units: Vec<String>,
}

pub fn default_config_dir() -> Result<PathBuf, String> {
    let home = env::var("HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "HOME environment variable is not set".to_string())?;
    Ok(PathBuf::from(home).join(".config").join("cortex-md"))
}

pub fn default_systemd_user_dir() -> Result<PathBuf, String> {
    let home = env::var("HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "HOME environment variable is not set".to_string())?;
    Ok(PathBuf::from(home)
        .join(".config")
        .join("systemd")
        .join("user"))
}

pub fn validate_hhmm(hhmm: &str, flag: &str) -> Result<String, String> {
    let trimmed = hhmm.trim();
    let Some((h_str, m_str)) = trimmed.split_once(':') else {
        return Err(format!(
            "Invalid {flag} '{hhmm}': expected HH:MM (24-hour format)"
        ));
    };
    if h_str.len() != 2 || m_str.len() != 2 {
        return Err(format!(
            "Invalid {flag} '{hhmm}': expected HH:MM (two digits each)"
        ));
    }
    let hour: u8 = h_str
        .parse()
        .map_err(|_| format!("Invalid hour in {flag} '{hhmm}'"))?;
    let minute: u8 = m_str
        .parse()
        .map_err(|_| format!("Invalid minute in {flag} '{hhmm}'"))?;
    if hour > 23 || minute > 59 {
        return Err(format!(
            "Invalid {flag} '{hhmm}': hour must be 00-23 and minute 00-59"
        ));
    }
    Ok(format!("{hour:02}:{minute:02}"))
}

pub fn validate_dream_time(hhmm: &str) -> Result<String, String> {
    validate_hhmm(hhmm, "--dream-time")
}

/// Converts a human interval such as `"6h"` or `"30m"` (or a raw `OnCalendar` string)
/// into a systemd `OnCalendar=` expression.
pub fn parse_backup_sync_calendar(interval: &str) -> Result<String, String> {
    let trimmed = interval.trim();
    if trimmed.is_empty() {
        return Err("Invalid --backup-sync-interval: cannot be empty".to_string());
    }
    if trimmed.contains(':') {
        return Ok(trimmed.to_string());
    }
    if let Some(h_str) = trimmed.strip_suffix('h') {
        let hours: u8 = h_str.parse().map_err(|_| {
            format!("Invalid --backup-sync-interval '{interval}': expected e.g. 6h or 30m")
        })?;
        if hours == 0 || hours > 24 {
            return Err(format!(
                "Invalid --backup-sync-interval '{interval}': hours must be 1..=24"
            ));
        }
        return Ok(format!("00/{hours}:15:00"));
    }
    if let Some(m_str) = trimmed.strip_suffix('m') {
        let mins: u8 = m_str.parse().map_err(|_| {
            format!("Invalid --backup-sync-interval '{interval}': expected e.g. 6h or 30m")
        })?;
        if mins == 0 || mins > 59 {
            return Err(format!(
                "Invalid --backup-sync-interval '{interval}': minutes must be 1..=59"
            ));
        }
        return Ok(format!("*:00/{mins}:00"));
    }
    Err(format!(
        "Invalid --backup-sync-interval '{interval}': expected <N>h, <N>m, or systemd OnCalendar"
    ))
}

fn quote_systemd_arg(path: &Path) -> String {
    let s = path.to_string_lossy();
    if s.contains(' ') || s.contains('\t') || s.contains('"') {
        let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    } else {
        s.into_owned()
    }
}

pub fn render_daemon_service_unit(bin_path: &Path, data_dir: &Path) -> String {
    let bin = quote_systemd_arg(bin_path);
    let dir = quote_systemd_arg(data_dir);
    format!(
        "[Unit]\n\
Description=cortex-md shared local context daemon\n\
After=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
EnvironmentFile=-%h/.config/cortex-md/env\n\
ExecStart={bin} daemon --dir {dir} --idle-secs 0\n\
Restart=on-failure\n\
RestartSec=2\n\
MemoryMax=64M\n\
CPUQuota=50%\n\
\n\
[Install]\n\
WantedBy=default.target\n"
    )
}

pub fn render_dream_service_unit(bin_path: &Path, data_dir: &Path) -> String {
    let bin = quote_systemd_arg(bin_path);
    let dir = quote_systemd_arg(data_dir);
    format!(
        "[Unit]\n\
Description=cortex-md nightly memory consolidation (dream)\n\
After=network-online.target\n\
\n\
[Service]\n\
Type=oneshot\n\
EnvironmentFile=-%h/.config/cortex-md/env\n\
ExecStart={bin} dream --dir {dir}\n\
MemoryMax=64M\n"
    )
}

pub fn render_dream_timer_unit(dream_time: &str) -> String {
    format!(
        "[Unit]\n\
Description=Run cortex-md dream consolidation daily\n\
\n\
[Timer]\n\
OnCalendar=*-*-* {dream_time}:00\n\
Persistent=true\n\
RandomizedDelaySec=10m\n\
Unit={DREAM_SERVICE_UNIT_NAME}\n\
\n\
[Install]\n\
WantedBy=timers.target\n"
    )
}

pub fn render_backup_service_unit(bin_path: &Path, data_dir: &Path) -> String {
    let bin = quote_systemd_arg(bin_path);
    let dir = quote_systemd_arg(data_dir);
    format!(
        "[Unit]\n\
Description=cortex-md daily S3 snapshot backup\n\
After=network-online.target\n\
\n\
[Service]\n\
Type=oneshot\n\
EnvironmentFile=-%h/.config/cortex-md/env\n\
ExecStart={bin} backup --dir {dir} --snapshot\n\
MemoryMax=512M\n"
    )
}

pub fn render_backup_timer_unit(backup_time: &str) -> String {
    format!(
        "[Unit]\n\
Description=Run cortex-md daily S3 snapshot backup\n\
\n\
[Timer]\n\
OnCalendar=*-*-* {backup_time}:00\n\
Persistent=true\n\
RandomizedDelaySec=10m\n\
Unit={BACKUP_SERVICE_UNIT_NAME}\n\
\n\
[Install]\n\
WantedBy=timers.target\n"
    )
}

pub fn render_backup_sync_service_unit(bin_path: &Path, data_dir: &Path) -> String {
    let bin = quote_systemd_arg(bin_path);
    let dir = quote_systemd_arg(data_dir);
    format!(
        "[Unit]\n\
Description=cortex-md periodic S3 latest/ backup sync\n\
After=network-online.target\n\
\n\
[Service]\n\
Type=oneshot\n\
EnvironmentFile=-%h/.config/cortex-md/env\n\
ExecStart={bin} backup --dir {dir}\n\
MemoryMax=256M\n"
    )
}

pub fn render_backup_sync_timer_unit(calendar: &str) -> String {
    format!(
        "[Unit]\n\
Description=Run cortex-md periodic S3 latest/ backup sync\n\
\n\
[Timer]\n\
OnCalendar={calendar}\n\
Persistent=true\n\
RandomizedDelaySec=5m\n\
Unit={BACKUP_SYNC_SERVICE_UNIT_NAME}\n\
\n\
[Install]\n\
WantedBy=timers.target\n"
    )
}

fn ensure_env_file(
    config_dir: &Path,
    openrouter_key: Option<&str>,
) -> Result<(PathBuf, bool), String> {
    fs::create_dir_all(config_dir)
        .map_err(|e| format!("Failed to create {}: {e}", config_dir.display()))?;
    fs::set_permissions(config_dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("Failed to chmod 0700 {}: {e}", config_dir.display()))?;

    let env_path = config_dir.join("env");
    if env_path.exists() {
        return Ok((env_path, false));
    }

    let content = match openrouter_key.filter(|k| !k.trim().is_empty()) {
        Some(key) => format!("OPENROUTER_API_KEY={key}\n"),
        None => "# Environment variables for cortex-md systemd user units\n".to_string(),
    };

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&env_path)
        .map_err(|e| format!("Failed to create {}: {e}", env_path.display()))?;
    fs::set_permissions(&env_path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("Failed to chmod 0600 {}: {e}", env_path.display()))?;
    file.write_all(content.as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", env_path.display()))?;
    file.flush()
        .map_err(|e| format!("Failed to flush {}: {e}", env_path.display()))?;

    Ok((env_path, true))
}

fn run_systemctl(args: &[&str]) -> Result<String, String> {
    let output = ProcessCommand::new("systemctl")
        .arg("--user")
        .args(args)
        .output()
        .map_err(|e| format!("Failed to execute systemctl --user {}: {e}", args.join(" ")))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        Ok(stdout)
    } else {
        Err(format!(
            "systemctl --user {} failed (exit {:?}): {}",
            args.join(" "),
            output.status.code(),
            if stderr.is_empty() { stdout } else { stderr }
        ))
    }
}

fn query_systemctl_state(args: &[&str]) -> String {
    match ProcessCommand::new("systemctl")
        .arg("--user")
        .args(args)
        .output()
    {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !stdout.is_empty() {
                stdout
            } else {
                String::from_utf8_lossy(&output.stderr).trim().to_string()
            }
        }
        Err(_) => "unavailable".to_string(),
    }
}

pub fn read_pid_rss_kb(pid: u32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        if pid == 0 {
            return None;
        }
        let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                return rest.split_whitespace().next()?.parse::<u64>().ok();
            }
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

pub fn install_service_with_key(
    opts: &ServiceInstallOptions,
    openrouter_key: Option<&str>,
) -> Result<ServiceInstallResult, String> {
    let dream_time = validate_dream_time(&opts.dream_time)?;
    let backup_enabled = opts.with_backup || is_backup_enabled_in_config(&opts.data_dir);
    let (backup_time, backup_sync_calendar) = if backup_enabled {
        (
            Some(validate_hhmm(&opts.backup_time, "--backup-time")?),
            Some(parse_backup_sync_calendar(&opts.backup_sync_interval)?),
        )
    } else {
        (None, None)
    };

    let (env_file, env_file_created) = ensure_env_file(&opts.config_dir, openrouter_key)?;

    fs::create_dir_all(&opts.unit_dir)
        .map_err(|e| format!("Failed to create {}: {e}", opts.unit_dir.display()))?;

    let mut units: Vec<(&str, String)> = vec![
        (
            SERVICE_UNIT_NAME,
            render_daemon_service_unit(&opts.bin_path, &opts.data_dir),
        ),
        (
            DREAM_SERVICE_UNIT_NAME,
            render_dream_service_unit(&opts.bin_path, &opts.data_dir),
        ),
        (DREAM_TIMER_UNIT_NAME, render_dream_timer_unit(&dream_time)),
    ];

    if let (Some(bt), Some(cal)) = (&backup_time, &backup_sync_calendar) {
        units.push((
            BACKUP_SERVICE_UNIT_NAME,
            render_backup_service_unit(&opts.bin_path, &opts.data_dir),
        ));
        units.push((BACKUP_TIMER_UNIT_NAME, render_backup_timer_unit(bt)));
        units.push((
            BACKUP_SYNC_SERVICE_UNIT_NAME,
            render_backup_sync_service_unit(&opts.bin_path, &opts.data_dir),
        ));
        units.push((
            BACKUP_SYNC_TIMER_UNIT_NAME,
            render_backup_sync_timer_unit(cal),
        ));
    }

    let mut written = Vec::with_capacity(units.len());
    for (name, content) in &units {
        let path = opts.unit_dir.join(name);
        fs::write(&path, content)
            .map_err(|e| format!("Failed to write {}: {e}", path.display()))?;
        written.push(path.display().to_string());
    }

    if opts.enable {
        run_systemctl(&["daemon-reload"])?;
        let mut enable_args = vec!["enable", "--now", SERVICE_UNIT_NAME, DREAM_TIMER_UNIT_NAME];
        if backup_enabled {
            enable_args.push(BACKUP_TIMER_UNIT_NAME);
            enable_args.push(BACKUP_SYNC_TIMER_UNIT_NAME);
        }
        run_systemctl(&enable_args)?;
    }

    Ok(ServiceInstallResult {
        ok: true,
        env_file: env_file.display().to_string(),
        env_file_created,
        unit_dir: opts.unit_dir.display().to_string(),
        units_written: written,
        enabled: opts.enable,
        dream_time,
        backup_enabled,
        backup_time,
        backup_sync_calendar,
    })
}

pub fn install_service(
    data_dir: &Path,
    bin_override: Option<&Path>,
    dream_time: &str,
    backup_time: &str,
    backup_sync_interval: &str,
    with_backup: bool,
    enable: bool,
) -> Result<ServiceInstallResult, String> {
    let bin_path = match bin_override {
        Some(p) => p.to_path_buf(),
        None => env::current_exe()
            .map_err(|e| format!("Failed to determine current executable path: {e}"))?,
    };
    let opts = ServiceInstallOptions {
        data_dir: data_dir.to_path_buf(),
        bin_path,
        dream_time: dream_time.to_string(),
        backup_time: backup_time.to_string(),
        backup_sync_interval: backup_sync_interval.to_string(),
        with_backup,
        enable,
        config_dir: default_config_dir()?,
        unit_dir: default_systemd_user_dir()?,
    };
    let openrouter_key = env::var("OPENROUTER_API_KEY").ok();
    install_service_with_key(&opts, openrouter_key.as_deref())
}

fn query_timer_next_trigger(unit: &str) -> Option<String> {
    let next_raw =
        query_systemctl_state(&["show", unit, "--property=NextElapseUSecRealtime", "--value"]);
    if next_raw.is_empty() || next_raw == "n/a" || next_raw == "unavailable" {
        None
    } else {
        Some(next_raw)
    }
}

fn query_optional_timer_status(
    unit_dir: Option<&Path>,
    unit: &str,
) -> (Option<UnitStatus>, Option<String>) {
    let exists = unit_dir.map(|d| d.join(unit).exists()).unwrap_or(false);
    if !exists {
        return (None, None);
    }
    let status = UnitStatus {
        name: unit.to_string(),
        active: query_systemctl_state(&["is-active", unit]),
        enabled: query_systemctl_state(&["is-enabled", unit]),
    };
    let next = query_timer_next_trigger(unit);
    (Some(status), next)
}

pub fn service_status(data_dir: &Path) -> ServiceStatusResult {
    let socket_path = default_socket_path(data_dir);
    let socket_exists = socket_path.exists();
    let socket_alive = socket_exists && UnixStream::connect(&socket_path).is_ok();

    let daemon = UnitStatus {
        name: SERVICE_UNIT_NAME.to_string(),
        active: query_systemctl_state(&["is-active", SERVICE_UNIT_NAME]),
        enabled: query_systemctl_state(&["is-enabled", SERVICE_UNIT_NAME]),
    };

    let dream_timer = UnitStatus {
        name: DREAM_TIMER_UNIT_NAME.to_string(),
        active: query_systemctl_state(&["is-active", DREAM_TIMER_UNIT_NAME]),
        enabled: query_systemctl_state(&["is-enabled", DREAM_TIMER_UNIT_NAME]),
    };
    let dream_next_trigger = query_timer_next_trigger(DREAM_TIMER_UNIT_NAME);

    let unit_dir = default_systemd_user_dir().ok();
    let (backup_timer, backup_next_trigger) =
        query_optional_timer_status(unit_dir.as_deref(), BACKUP_TIMER_UNIT_NAME);
    let (backup_sync_timer, backup_sync_next_trigger) =
        query_optional_timer_status(unit_dir.as_deref(), BACKUP_SYNC_TIMER_UNIT_NAME);

    let pid_raw =
        query_systemctl_state(&["show", SERVICE_UNIT_NAME, "--property=MainPID", "--value"]);
    let daemon_pid = pid_raw.parse::<u32>().ok().filter(|&p| p > 0);
    let daemon_rss_kb = daemon_pid.and_then(read_pid_rss_kb);

    ServiceStatusResult {
        ok: true,
        data_dir: data_dir.display().to_string(),
        socket_path: socket_path.display().to_string(),
        socket_exists,
        socket_alive,
        daemon,
        dream_timer,
        dream_next_trigger,
        backup_timer,
        backup_next_trigger,
        backup_sync_timer,
        backup_sync_next_trigger,
        daemon_pid,
        daemon_rss_kb,
    }
}

pub fn uninstall_service_in_dir(
    unit_dir: &Path,
    run_systemd: bool,
) -> Result<ServiceUninstallResult, String> {
    if run_systemd {
        let _ = run_systemctl(&[
            "disable",
            "--now",
            SERVICE_UNIT_NAME,
            DREAM_TIMER_UNIT_NAME,
            BACKUP_TIMER_UNIT_NAME,
            BACKUP_SYNC_TIMER_UNIT_NAME,
        ]);
    }

    let mut removed = Vec::new();
    for name in [
        SERVICE_UNIT_NAME,
        DREAM_SERVICE_UNIT_NAME,
        DREAM_TIMER_UNIT_NAME,
        BACKUP_SERVICE_UNIT_NAME,
        BACKUP_TIMER_UNIT_NAME,
        BACKUP_SYNC_SERVICE_UNIT_NAME,
        BACKUP_SYNC_TIMER_UNIT_NAME,
    ] {
        let path = unit_dir.join(name);
        if path.exists() {
            fs::remove_file(&path)
                .map_err(|e| format!("Failed to remove {}: {e}", path.display()))?;
            removed.push(path.display().to_string());
        }
    }

    if run_systemd {
        run_systemctl(&["daemon-reload"])?;
    }

    Ok(ServiceUninstallResult {
        ok: true,
        unit_dir: unit_dir.display().to_string(),
        removed_units: removed,
    })
}

pub fn uninstall_service() -> Result<ServiceUninstallResult, String> {
    let unit_dir = default_systemd_user_dir()?;
    uninstall_service_in_dir(&unit_dir, true)
}

pub fn format_service_status_human(status: &ServiceStatusResult) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "cortex-md service status (data_dir={})\n",
        status.data_dir
    ));
    out.push_str(&format!(
        "  {:<24} active={:<10} enabled={}\n",
        status.daemon.name, status.daemon.active, status.daemon.enabled
    ));
    out.push_str(&format!(
        "  {:<24} active={:<10} enabled={}\n",
        status.dream_timer.name, status.dream_timer.active, status.dream_timer.enabled
    ));
    if let Some(next) = &status.dream_next_trigger {
        out.push_str(&format!("  dream next trigger:      {next}\n"));
    }
    if let Some(bt) = &status.backup_timer {
        out.push_str(&format!(
            "  {:<28} active={:<10} enabled={}\n",
            bt.name, bt.active, bt.enabled
        ));
    }
    if let Some(next) = &status.backup_next_trigger {
        out.push_str(&format!("  backup next trigger:     {next}\n"));
    }
    if let Some(bst) = &status.backup_sync_timer {
        out.push_str(&format!(
            "  {:<28} active={:<10} enabled={}\n",
            bst.name, bst.active, bst.enabled
        ));
    }
    if let Some(next) = &status.backup_sync_next_trigger {
        out.push_str(&format!("  backup-sync next:        {next}\n"));
    }
    out.push_str(&format!(
        "  socket:                  {} (exists={}, alive={})\n",
        status.socket_path, status.socket_exists, status.socket_alive
    ));
    match (status.daemon_pid, status.daemon_rss_kb) {
        (Some(pid), Some(rss)) => out.push_str(&format!(
            "  daemon process:          pid={pid} VmRSS={rss} KiB ({:.2} MiB)\n",
            rss as f64 / 1024.0
        )),
        (Some(pid), None) => out.push_str(&format!("  daemon process:          pid={pid}\n")),
        (None, _) => out.push_str("  daemon process:          not running\n"),
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let pid = std::process::id();
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path =
                env::temp_dir().join(format!("cortex-service-test-{label}-{pid}-{nanos}-{seq}"));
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
    fn test_validate_dream_time() {
        assert_eq!(validate_dream_time("03:30").unwrap(), "03:30");
        assert_eq!(validate_dream_time("00:00").unwrap(), "00:00");
        assert_eq!(validate_dream_time("23:59").unwrap(), "23:59");
        assert!(validate_dream_time("24:00").is_err());
        assert!(validate_dream_time("3:30").is_err());
        assert!(validate_dream_time("12:60").is_err());
        assert!(validate_dream_time("invalid").is_err());
    }

    #[test]
    fn test_service_install_generates_units_and_permissions_offline() {
        let tmp = TempDirGuard::new("install");
        let data_dir = tmp.path.join("data");
        let config_dir = tmp.path.join("config-cortex");
        let unit_dir = tmp.path.join("systemd-user");
        let bin_path = PathBuf::from("/usr/local/bin/cortex-md");

        let opts = ServiceInstallOptions {
            data_dir: data_dir.clone(),
            bin_path: bin_path.clone(),
            dream_time: "03:30".to_string(),
            backup_time: DEFAULT_BACKUP_TIME.to_string(),
            backup_sync_interval: DEFAULT_BACKUP_SYNC_INTERVAL.to_string(),
            with_backup: false,
            enable: false,
            config_dir: config_dir.clone(),
            unit_dir: unit_dir.clone(),
        };

        let res = install_service_with_key(&opts, Some("test-dummy-key"))
            .expect("offline service install should succeed");
        assert!(res.ok);
        assert!(res.env_file_created);
        assert!(!res.enabled);
        assert_eq!(res.units_written.len(), 3);

        // Verify directory and env file permissions
        let dir_mode = fs::metadata(&config_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "config dir must be 0700");
        let env_path = config_dir.join("env");
        let env_mode = fs::metadata(&env_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(env_mode, 0o600, "env file must be 0600");
        assert_eq!(
            fs::read_to_string(&env_path).unwrap(),
            "OPENROUTER_API_KEY=test-dummy-key\n"
        );

        // Re-running install must NOT overwrite existing env file
        let res2 = install_service_with_key(&opts, Some("different-key"))
            .expect("second install should preserve env");
        assert!(!res2.env_file_created);
        assert_eq!(
            fs::read_to_string(&env_path).unwrap(),
            "OPENROUTER_API_KEY=test-dummy-key\n"
        );

        // Verify generated unit file contents
        let svc = fs::read_to_string(unit_dir.join(SERVICE_UNIT_NAME)).unwrap();
        assert!(svc.contains("EnvironmentFile=-%h/.config/cortex-md/env"));
        assert!(svc.contains(&format!(
            "ExecStart={} daemon --dir {} --idle-secs 0",
            bin_path.display(),
            data_dir.display()
        )));
        assert!(svc.contains("MemoryMax=64M"));
        assert!(svc.contains("CPUQuota=50%"));
        assert!(svc.contains("WantedBy=default.target"));

        let dream_svc = fs::read_to_string(unit_dir.join(DREAM_SERVICE_UNIT_NAME)).unwrap();
        assert!(dream_svc.contains("Type=oneshot"));
        assert!(dream_svc.contains(&format!(
            "ExecStart={} dream --dir {}",
            bin_path.display(),
            data_dir.display()
        )));

        let dream_timer = fs::read_to_string(unit_dir.join(DREAM_TIMER_UNIT_NAME)).unwrap();
        assert!(dream_timer.contains("OnCalendar=*-*-* 03:30:00"));
        assert!(dream_timer.contains("Persistent=true"));
        assert!(dream_timer.contains("RandomizedDelaySec=10m"));
        assert!(dream_timer.contains("Unit=cortex-md-dream.service"));
        assert!(dream_timer.contains("WantedBy=timers.target"));

        // Verify offline uninstall removes all 3 units without touching data_dir
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(data_dir.join("keep.md"), "important").unwrap();
        let unres = uninstall_service_in_dir(&unit_dir, false).expect("uninstall offline");
        assert_eq!(unres.removed_units.len(), 3);
        assert!(!unit_dir.join(SERVICE_UNIT_NAME).exists());
        assert!(!unit_dir.join(DREAM_SERVICE_UNIT_NAME).exists());
        assert!(!unit_dir.join(DREAM_TIMER_UNIT_NAME).exists());
        assert!(
            data_dir.join("keep.md").exists(),
            "uninstall must never touch data_dir"
        );
    }

    #[test]
    fn test_service_install_with_backup_generates_and_removes_backup_units() {
        let tmp = TempDirGuard::new("install-backup");
        let data_dir = tmp.path.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(
            data_dir.join("config.json"),
            r#"{"backup":{"enabled":true,"bucket":"test-bucket"}}"#,
        )
        .unwrap();
        let config_dir = tmp.path.join("config-cortex");
        let unit_dir = tmp.path.join("systemd-user");
        let bin_path = PathBuf::from("/usr/local/bin/cortex-md");

        let opts = ServiceInstallOptions {
            data_dir: data_dir.clone(),
            bin_path: bin_path.clone(),
            dream_time: "03:30".to_string(),
            backup_time: "03:50".to_string(),
            backup_sync_interval: "6h".to_string(),
            with_backup: false,
            enable: false,
            config_dir,
            unit_dir: unit_dir.clone(),
        };

        let res = install_service_with_key(&opts, None).expect("install with backup");
        assert!(res.backup_enabled);
        assert_eq!(res.units_written.len(), 7);
        assert_eq!(res.backup_time.as_deref(), Some("03:50"));
        assert_eq!(res.backup_sync_calendar.as_deref(), Some("00/6:15:00"));

        let backup_svc = fs::read_to_string(unit_dir.join(BACKUP_SERVICE_UNIT_NAME)).unwrap();
        assert!(backup_svc.contains("backup --dir"));
        assert!(backup_svc.contains("--snapshot"));

        let backup_timer = fs::read_to_string(unit_dir.join(BACKUP_TIMER_UNIT_NAME)).unwrap();
        assert!(backup_timer.contains("OnCalendar=*-*-* 03:50:00"));
        assert!(backup_timer.contains("RandomizedDelaySec=10m"));

        let sync_timer = fs::read_to_string(unit_dir.join(BACKUP_SYNC_TIMER_UNIT_NAME)).unwrap();
        assert!(sync_timer.contains("OnCalendar=00/6:15:00"));
        assert!(sync_timer.contains("RandomizedDelaySec=5m"));

        let unres = uninstall_service_in_dir(&unit_dir, false).expect("uninstall all 7");
        assert_eq!(unres.removed_units.len(), 7);
        assert!(!unit_dir.join(BACKUP_TIMER_UNIT_NAME).exists());
        assert!(!unit_dir.join(BACKUP_SYNC_TIMER_UNIT_NAME).exists());
    }
}
