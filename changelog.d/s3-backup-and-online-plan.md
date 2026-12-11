### Added
- Config-driven `cortex-md backup` and `cortex-md restore` subcommands supporting AWS S3 and S3-compatible endpoints (`endpoint_url` / `CORTEX_MD_BACKUP_ENDPOINT`), AES256 server-side encryption, `latest/` Markdown sync, full-history `.tar.zst` (`.tar.gz` fallback) snapshots with automatic retention pruning, and `last_backup_ts_ms` / `last_backup_ok` status in `cortex-md audit`.
- Rootless `systemd --user` backup timers (`cortex-md-backup.timer` daily snapshot and `cortex-md-backup-sync.timer` periodic sync) integrated into `cortex-md service install`, `status`, and `uninstall`.
- Forward-planning online and multi-machine architecture guide in `docs/online-architecture.md`.

### Fixed
- Made `cortex-md mcp --shared` frame-aware and resilient to shared daemon restarts (`systemctl --user restart cortex-md.service`), transparently reconnecting (re-spawning or retrying up to ~2s) on socket EOF/reset without dropping open MCP client sessions.
