use std::env;
use std::io;
use std::path::Path;
use std::process::{self, Command as ProcessCommand, Stdio};
use std::sync::Arc;

use cortex_cli::backend::{ContextBackend, RecallParams, WriteParams};
use cortex_cli::cli::{help_text, parse_args, resolve_data_dir, version_text, Command};
use cortex_cli::daemon::{default_socket_path, run_daemon, run_shared_mcp_proxy};
use cortex_cli::engine::EngineBackend;
use cortex_cli::mcp::run_stdio_loop;
use cortex_cli::observability::{format_audit_human, format_logs_human, read_logs};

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
            query,
            dir,
            domain,
            max_tokens,
            limit,
            json,
            embed,
        } => {
            let data_dir = resolve_data_dir(dir.as_deref());
            let backend = EngineBackend::open_with_options(&data_dir, "cli", embed.as_deref())?;
            let resp = backend.recall(RecallParams {
                query,
                domain,
                max_tokens,
                limit,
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
                let backend =
                    EngineBackend::open_with_options(&data_dir, "mcp", embed.as_deref())?;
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
    }
}

fn main() {
    if let Err(err) = run() {
        eprintln!("error: {err}");
        process::exit(1);
    }
}
