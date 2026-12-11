pub mod backend;
pub mod backup;
pub mod cli;
pub mod daemon;
pub mod dream;
pub mod engine;
pub mod mcp;
pub mod observability;
pub mod service;
pub mod transcripts;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

fn read_proc_status_kb(prefix: &str) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix(prefix) {
                return rest.split_whitespace().next()?.parse::<u64>().ok();
            }
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = prefix;
        None
    }
}

/// Reads the current process resident set size (VmRSS) in KiB from `/proc/self/status` on Linux.
pub fn read_process_rss_kb() -> Option<u64> {
    read_proc_status_kb("VmRSS:")
}

/// Reads the peak process resident set size (VmHWM) in KiB from `/proc/self/status` on Linux.
pub fn read_process_vm_hwm_kb() -> Option<u64> {
    read_proc_status_kb("VmHWM:")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_read_process_rss_kb_on_linux() {
        #[cfg(target_os = "linux")]
        {
            let rss = read_process_rss_kb().expect("VmRSS should be readable on Linux");
            assert!(rss > 0, "VmRSS should be > 0 KiB, got {rss}");
            println!(
                "Measured process RSS: {rss} KiB ({:.2} MiB)",
                rss as f64 / 1024.0
            );
        }
    }
}
