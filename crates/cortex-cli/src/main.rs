use std::env;
use std::io;
use std::path::Path;
use std::process::{self, Command as ProcessCommand, Stdio};
use std::sync::Arc;

use cortex_cli::backend::{ContextBackend, HitsParams, RecallParams, WriteParams};
use cortex_cli::backup::{
    format_backup_human, format_restore_human, run_backup, run_restore, BackupCliOverrides,
    BackupOptions, RestoreOptions,
};
use cortex_cli::cli::{
    help_text, parse_args, resolve_data_dir, version_text, Command, ServiceAction,
};
use cortex_cli::daemon::{default_socket_path, run_daemon, run_shared_mcp_proxy};
use cortex_cli::dream::{format_dream_human, run_dream, DreamOptions};
use cortex_cli::engine::{format_hits_human, EngineBackend};
use cortex_cli::mcp::run_stdio_loop;
use cortex_cli::observability::{format_audit_human, format_logs_human, read_logs};
use cortex_cli::service::{
    format_service_status_human, install_service, service_status, uninstall_service,
};

fn spawn_detached_daemon(
    data_dir: &Path,
    idle_secs: u64,
    embed: Option<&str>,
) -> Result<(), String> {
    let exe = env::current_exe()
        .map_err(|e| format!("Failed to locate current cortex-md binary: {e}"))?;
    let mut cmd = ProcessCommand::new(exe);
    cmd.arg("daemon")
        .arg("--dir")
        .arg(data_dir)
        .arg("--idle-secs")
        .arg(idle_secs.to_string());
    if let Some(provider) = embed {
        cmd.arg("--embed").arg(provider);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to spawn cortex-md daemon: {e}"))?;
    Ok(())
}

fn run() -> Result<(), String> {
    let cmd = parse_args(env::args().skip(1))?;

    match cmd {
        Command::Help => {
            print!("{}", help_text());
            Ok(())
        }
        Command::Version => {
            println!("{}", version_text());
            Ok(())
        }
        Command::Init { dir } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_source(&data_dir, "cli")?;
            let res = backend.init()?;
            println!(
                "{}",
                serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        Command::Sync { dir, embed } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_options(&data_dir, "cli", embed.as_deref())?;
            let res = backend.sync()?;
            println!(
                "{}",
                serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        Command::Recall {
            read_only,
            no_record_exposure,
            query_vector_stdin,
            query,
            dir,
            domain,
            task_id,
            max_tokens,
            limit,
            min_score,
            max_tier,
            json,
            embed,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            if query_vector_stdin && !read_only {
                return Err("query vector requires --read-only".into());
            }
            let backend = if read_only {
                if dir.is_none() || embed.as_deref().is_some_and(|v| v != "local") {
                    return Err("read-only requires explicit --dir and offline embedding".into());
                }
                let vector = if query_vector_stdin {
                    Some(serde_json::from_reader(std::io::stdin()).map_err(|_| "invalid vector")?)
                } else {
                    None
                };
                EngineBackend::open_read_only(&data_dir, vector)?
            } else {
                EngineBackend::open_with_options(&data_dir, "cli", embed.as_deref())?
            };
            let resp = backend.recall(RecallParams {
                record_exposure: !read_only && !no_record_exposure,
                query,
                domain,
                task_id,
                max_tokens,
                limit,
                min_score,
                max_tier,
                ..Default::default()
            })?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                );
            } else {
                println!("{}", resp.context_text);
            }
            Ok(())
        }
        Command::Read { id, dir, json } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_source(&data_dir, "cli")?;
            let resp = backend.read(&id)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
                );
            } else {
                println!("{}", resp.l2_text);
            }
            Ok(())
        }
        Command::Index { dir, domain } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_source(&data_dir, "cli")?;
            let text = backend.index(domain.as_deref())?;
            println!("{text}");
            Ok(())
        }
        Command::Write {
            dir,
            domain,
            category,
            title,
            l0,
            overview,
            details,
            tags,
            direct,
            author,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_source(&data_dir, "cli")?;
            let resp = backend.write(WriteParams {
                scope: None,
                task_id: None,
                domain,
                category,
                title,
                l0,
                overview,
                details,
                tags,
                direct,
                author,
            })?;
            println!(
                "{}",
                serde_json::to_string_pretty(&resp).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        Command::Stats { dir, json } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_source(&data_dir, "cli")?;
            let val = backend.stats()?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?
                );
            } else {
                println!(
                    "cortex-md stats:\n{}",
                    serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?
                );
            }
            Ok(())
        }
        Command::Logs {
            dir,
            tail,
            event,
            json,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let events = read_logs(&data_dir, tail, event.as_deref())?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&events).map_err(|e| e.to_string())?
                );
            } else {
                print!("{}", format_logs_human(&events));
            }
            Ok(())
        }
        Command::Audit {
            dir,
            since_hours,
            json,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_source(&data_dir, "cli")?;
            let report = backend.audit_report(since_hours)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
                );
            } else {
                print!("{}", format_audit_human(&report));
            }
            Ok(())
        }
        Command::Hits {
            dir,
            category,
            domain,
            unused,
            top,
            json,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_source(&data_dir, "cli")?;
            let params = HitsParams {
                category,
                domain,
                unused,
                top,
            };
            if json {
                let val = backend.hits(params)?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?
                );
            } else {
                let items = backend.hit_stats(&params)?;
                print!("{}", format_hits_human(&items, &params));
            }
            Ok(())
        }
        Command::Mcp {
            dir,
            shared,
            idle_secs,
            embed,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            if shared {
                let socket_path = default_socket_path(&data_dir);
                run_shared_mcp_proxy(&socket_path, || {
                    spawn_detached_daemon(&data_dir, idle_secs, embed.as_deref())
                })
            } else {
                let backend = EngineBackend::open_with_options(&data_dir, "mcp", embed.as_deref())?;
                let stdin = io::stdin();
                let stdout = io::stdout();
                run_stdio_loop(&backend, stdin.lock(), stdout.lock())
                    .map_err(|e| format!("MCP stdio loop error: {e}"))
            }
        }
        Command::Daemon {
            dir,
            idle_secs,
            embed,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let socket_path = default_socket_path(&data_dir);
            let engine = Arc::new(EngineBackend::open_with_options(
                &data_dir,
                "daemon",
                embed.as_deref(),
            )?);
            engine.logger().log_daemon("start");
            let backend: Arc<dyn ContextBackend> = engine.clone();
            let res = run_daemon(backend, &socket_path, idle_secs);
            match &res {
                Ok(()) => engine.logger().log_daemon("idle_exit"),
                Err(e) => {
                    engine.logger().log_error("daemon", e);
                    engine.logger().log_daemon("stop");
                }
            }
            res
        }
        Command::Dream {
            dir,
            dry_run,
            model,
            max_inbox,
            min_noise_exposes,
            unused_experience_days,
            skip_transcripts,
            init_cursors,
            json,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let report = run_dream(
                &data_dir,
                &DreamOptions {
                    dry_run,
                    model,
                    max_inbox,
                    min_noise_exposes,
                    unused_experience_days,
                    skip_transcripts,
                    init_cursors,
                },
            )?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
                );
            } else {
                print!("{}", format_dream_human(&report));
            }
            Ok(())
        }
        Command::Backup {
            dir,
            snapshot,
            bucket,
            prefix,
            region,
            endpoint_url,
            dry_run,
            json,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let res = run_backup(
                &data_dir,
                &BackupOptions {
                    snapshot,
                    dry_run,
                    overrides: BackupCliOverrides {
                        bucket,
                        prefix,
                        region,
                        endpoint_url,
                    },
                },
            )?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?
                );
            } else {
                print!("{}", format_backup_human(&res));
            }
            Ok(())
        }
        Command::Restore {
            dir,
            from,
            bucket,
            prefix,
            region,
            endpoint_url,
            embed,
            no_sync,
            json,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let res = run_restore(
                &data_dir,
                &RestoreOptions {
                    from,
                    no_sync,
                    embed,
                    overrides: BackupCliOverrides {
                        bucket,
                        prefix,
                        region,
                        endpoint_url,
                    },
                },
            )?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?
                );
            } else {
                print!("{}", format_restore_human(&res));
            }
            Ok(())
        }
        Command::Service(action) => match action {
            ServiceAction::Install {
                dir,
                bin,
                dream_time,
                backup_time,
                backup_sync_interval,
                with_backup,
                no_enable,
            } => {
                let data_dir = resolve_data_dir(dir.as_deref());
                let res = install_service(
                    &data_dir,
                    bin.as_deref(),
                    &dream_time,
                    &backup_time,
                    &backup_sync_interval,
                    with_backup,
                    !no_enable,
                )?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?
                );
                Ok(())
            }
            ServiceAction::Status { dir, json } => {
                let data_dir = resolve_data_dir(dir.as_deref());
                let status = service_status(&data_dir);
                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&status).map_err(|e| e.to_string())?
                    );
                } else {
                    print!("{}", format_service_status_human(&status));
                }
                Ok(())
            }
            ServiceAction::Uninstall => {
                let res = uninstall_service()?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?
                );
                Ok(())
            }
        },
    }
}

fn main() {
    if let Err(err) = run() {
        eprintln!("error: {err}");
        process::exit(1);
    }
}
