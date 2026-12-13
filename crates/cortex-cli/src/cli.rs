use std::env;
use std::path::{Path, PathBuf};

use crate::backend::DEFAULT_HITS_TOP;
use crate::dream::{DEFAULT_MAX_INBOX, DEFAULT_MIN_NOISE_EXPOSES};
use crate::service::{DEFAULT_BACKUP_SYNC_INTERVAL, DEFAULT_BACKUP_TIME, DEFAULT_DREAM_TIME};
use crate::VERSION;

pub const DEFAULT_IDLE_SECS: u64 = 1800;

#[derive(Debug, Clone, PartialEq)]
pub enum ServiceAction {
    Install {
        dir: Option<PathBuf>,
        bin: Option<PathBuf>,
        dream_time: String,
        backup_time: String,
        backup_sync_interval: String,
        with_backup: bool,
        no_enable: bool,
    },
    Status {
        dir: Option<PathBuf>,
        json: bool,
    },
    Uninstall,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Init {
        dir: Option<PathBuf>,
    },
    Sync {
        dir: Option<PathBuf>,
        embed: Option<String>,
    },
    Recall {
        read_only: bool,
        no_record_exposure: bool,
        query_vector_stdin: bool,
        query: String,
        dir: Option<PathBuf>,
        domain: Option<String>,
        task_id: Option<String>,
        max_tokens: usize,
        limit: usize,
        min_score: Option<f64>,
        max_tier: Option<String>,
        json: bool,
        embed: Option<String>,
    },
    Read {
        id: String,
        dir: Option<PathBuf>,
        json: bool,
    },
    Index {
        dir: Option<PathBuf>,
        domain: Option<String>,
    },
    Write {
        dir: Option<PathBuf>,
        domain: String,
        category: String,
        title: String,
        l0: String,
        overview: String,
        details: String,
        tags: Vec<String>,
        direct: bool,
        author: String,
    },
    Stats {
        dir: Option<PathBuf>,
        json: bool,
    },
    Logs {
        dir: Option<PathBuf>,
        tail: usize,
        event: Option<String>,
        json: bool,
    },
    Audit {
        dir: Option<PathBuf>,
        since_hours: Option<f64>,
        json: bool,
    },
    Hits {
        dir: Option<PathBuf>,
        category: Option<String>,
        domain: Option<String>,
        unused: bool,
        top: usize,
        json: bool,
    },
    Mcp {
        dir: Option<PathBuf>,
        shared: bool,
        idle_secs: u64,
        embed: Option<String>,
    },
    Daemon {
        dir: Option<PathBuf>,
        idle_secs: u64,
        embed: Option<String>,
    },
    Dream {
        dir: Option<PathBuf>,
        dry_run: bool,
        model: Option<String>,
        max_inbox: usize,
        min_noise_exposes: usize,
        unused_experience_days: Option<u64>,
        skip_transcripts: bool,
        init_cursors: bool,
        json: bool,
    },
    Backup {
        dir: Option<PathBuf>,
        snapshot: bool,
        bucket: Option<String>,
        prefix: Option<String>,
        region: Option<String>,
        endpoint_url: Option<String>,
        dry_run: bool,
        json: bool,
    },
    Restore {
        dir: Option<PathBuf>,
        from: String,
        bucket: Option<String>,
        prefix: Option<String>,
        region: Option<String>,
        endpoint_url: Option<String>,
        embed: Option<String>,
        no_sync: bool,
        json: bool,
    },
    Service(ServiceAction),
    Help,
    Version,
}

pub fn help_text() -> String {
    format!(
        "cortex-md {VERSION} — Ultra-lightweight local context engine & MCP server\n\n\
USAGE:\n\
  cortex-md <COMMAND> [OPTIONS]\n\n\
COMMANDS:\n\
  init      [--dir <path>]\n\
  sync      [--dir <path>] [--embed <openrouter|local>]\n\
  recall    <query> [--dir <path>] [--domain <d>] [--task-id <id>] [--max-tokens <n>] [--limit <n>] [--min-score <f64>] [--max-tier <l0|l1|l2>] [--no-record-exposure] [--read-only [--query-vector-stdin]] [--embed <openrouter|local>] [--json]\n\
  read      <id> [--dir <path>] [--json]\n\
  index     [--dir <path>] [--domain <d>]\n\
  write     --title <t> --l0 <summary> [--dir <path>] [--domain <d>] [--category <c>]\n\
            [--overview <o>] [--details <d>] [--tags <a,b>] [--direct] [--author <a>]\n\
  stats     [--dir <path>] [--json]\n\
  logs      [--dir <path>] [--tail <N>] [--event <kind>] [--json]\n\
  audit     [--dir <path>] [--since-hours <H>] [--json]\n\
  hits      [--dir <path>] [--category <c>] [--domain <d>] [--unused] [--top <N>] [--json]\n\
  mcp       [--dir <path>] [--shared] [--idle-secs <n>] [--embed <openrouter|local>]\n\
  daemon    [--dir <path>] [--idle-secs <n>] [--embed <openrouter|local>]\n\
  dream     [--dir <path>] [--dry-run] [--model <m>] [--max-inbox <n>] [--min-noise-exposes <n>] [--unused-experience-days <days>] [--skip-transcripts] [--init-cursors] [--json]\n\
  backup    [--dir <path>] [--snapshot] [--bucket <b>] [--prefix <p>] [--region <r>] [--endpoint-url <u>] [--dry-run] [--json]\n\
  restore   [--dir <path>] [--from <s3-uri|latest|latest-snapshot|name>] [--bucket <b>] [--prefix <p>] [--region <r>] [--endpoint-url <u>] [--embed <openrouter|local>] [--no-sync] [--json]\n\
  service   install [--dir <path>] [--bin <path>] [--dream-time <HH:MM>] [--backup-time <HH:MM>] [--backup-sync-interval <6h>] [--with-backup] [--no-enable]\n\
            status [--dir <path>] [--json]\n\
            uninstall\n\n\
GLOBAL OPTIONS:\n\
  -h, --help       Show this help message\n\
  -V, --version    Show version information\n\n\
ENVIRONMENT:\n\
  CORTEX_MD_HOME            Default data directory (takes precedence over LOCAL_CONTEXT_HOME)\n\
  LOCAL_CONTEXT_HOME        Fallback data directory (defaults to ~/.cortex-md)\n\
  CORTEX_MD_EMBED_PROVIDER  Embedding provider preset: openrouter | local\n\
  CORTEX_MD_EMBED_MODEL     Embedding model (default: qwen/qwen3-embedding-8b on OpenRouter)\n\
  CORTEX_MD_EMBED_DIMS      Matryoshka dimensions (default: 512 on OpenRouter; 0 for native)\n\
  CORTEX_MD_VECTOR_TIMEOUT_MS Hard timeout in ms for remote vector recall before BM25 fallback (default: 900)\n\
  CORTEX_MD_MAX_TIER        Default recall disclosure cap: l0 | l1 | l2 (default: l2)\n\
  OPENROUTER_API_KEY        API key used when OpenRouter embeddings or dream LLM are enabled\n\
  CORTEX_MD_LLM_URL         Override chat completions URL for `cortex-md dream`\n\
  CORTEX_MD_LLM_MODEL       Override LLM model for `cortex-md dream` (default: deepseek/deepseek-v4-flash)\n\
  CORTEX_MD_LLM_KEY         Override API key for `cortex-md dream` (falls back to OPENROUTER_API_KEY)\n\
  CORTEX_MD_BACKUP_BUCKET   Override S3 backup bucket\n\
  CORTEX_MD_BACKUP_PREFIX   Override S3 backup prefix (default: cortex-md)\n\
  CORTEX_MD_BACKUP_REGION   Override S3 backup region\n\
  CORTEX_MD_BACKUP_ENDPOINT Override S3-compatible endpoint URL (e.g. Cloudflare R2 / MinIO)\n"
    )
}

pub fn version_text() -> String {
    format!("cortex-md {VERSION}")
}

/// Resolves the data directory using precedence:
/// `--dir` > `CORTEX_MD_HOME` > `LOCAL_CONTEXT_HOME` > `~/.cortex-md`.
pub fn resolve_data_dir(cli_dir: Option<&Path>) -> PathBuf {
    let cortex_home = env::var("CORTEX_MD_HOME").ok();
    let local_home = env::var("LOCAL_CONTEXT_HOME").ok();
    let home = env::var("HOME").ok();
    resolve_data_dir_with_env(
        cli_dir,
        cortex_home.as_deref(),
        local_home.as_deref(),
        home.as_deref(),
    )
}

pub fn resolve_data_dir_with_env(
    cli_dir: Option<&Path>,
    cortex_md_home: Option<&str>,
    local_context_home: Option<&str>,
    home: Option<&str>,
) -> PathBuf {
    if let Some(d) = cli_dir {
        return d.to_path_buf();
    }
    if let Some(v) = cortex_md_home.filter(|s| !s.trim().is_empty()) {
        return PathBuf::from(v);
    }
    if let Some(v) = local_context_home.filter(|s| !s.trim().is_empty()) {
        return PathBuf::from(v);
    }
    if let Some(h) = home.filter(|s| !s.trim().is_empty()) {
        return PathBuf::from(h).join(".cortex-md");
    }
    PathBuf::from(".cortex-md")
}

fn next_value(args: &[String], idx: &mut usize, flag: &str) -> Result<String, String> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| format!("Missing value for {flag}"))
}

fn parse_usize(val: &str, flag: &str) -> Result<usize, String> {
    val.parse::<usize>()
        .map_err(|_| format!("Invalid integer for {flag}: {val}"))
}

fn parse_u64(val: &str, flag: &str) -> Result<u64, String> {
    val.parse::<u64>()
        .map_err(|_| format!("Invalid unsigned integer for {flag}: {val}"))
}

fn parse_f64(val: &str, flag: &str) -> Result<f64, String> {
    let parsed = val
        .parse::<f64>()
        .map_err(|_| format!("Invalid number for {flag}: {val}"))?;
    if !parsed.is_finite() || parsed < 0.0 {
        return Err(format!("Invalid non-negative number for {flag}: {val}"));
    }
    Ok(parsed)
}

/// Parses CLI arguments (excluding `argv[0]`).
pub fn parse_args<I, S>(iter: I) -> Result<Command, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let args: Vec<String> = iter.into_iter().map(Into::into).collect();
    if args.is_empty() {
        return Ok(Command::Help);
    }

    match args[0].as_str() {
        "-h" | "--help" | "help" => return Ok(Command::Help),
        "-V" | "--version" | "version" => return Ok(Command::Version),
        _ => {}
    }

    let sub = args[0].as_str();
    let rest = &args[1..];

    if rest.iter().any(|a| a == "-h" || a == "--help") {
        return Ok(Command::Help);
    }

    match sub {
        "init" => {
            let mut dir = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    other => return Err(format!("Unknown argument for init: {other}")),
                }
                i += 1;
            }
            Ok(Command::Init { dir })
        }
        "sync" => {
            let mut dir = None;
            let mut embed = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--embed" => embed = Some(next_value(rest, &mut i, "--embed")?),
                    other => return Err(format!("Unknown argument for sync: {other}")),
                }
                i += 1;
            }
            Ok(Command::Sync { dir, embed })
        }
        "recall" => {
            let (mut read_only, mut no_record_exposure, mut query_vector_stdin) =
                (false, false, false);
            let mut query_parts: Vec<String> = Vec::new();
            let mut dir = None;
            let mut domain = None;
            let mut task_id = None;
            let mut max_tokens = 2000usize;
            let mut limit = 8usize;
            let mut min_score = None;
            let mut max_tier = None;
            let mut json = false;
            let mut embed = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--domain" => domain = Some(next_value(rest, &mut i, "--domain")?),
                    "--task-id" => task_id = Some(next_value(rest, &mut i, "--task-id")?),
                    "--max-tokens" => {
                        let v = next_value(rest, &mut i, "--max-tokens")?;
                        max_tokens = parse_usize(&v, "--max-tokens")?;
                    }
                    "--limit" => {
                        let v = next_value(rest, &mut i, "--limit")?;
                        limit = parse_usize(&v, "--limit")?;
                    }
                    "--min-score" => {
                        let v = next_value(rest, &mut i, "--min-score")?;
                        min_score = Some(parse_f64(&v, "--min-score")?);
                    }
                    "--read-only" => read_only = true,
                    "--no-record-exposure" => no_record_exposure = true,
                    "--query-vector-stdin" => query_vector_stdin = true,
                    "--max-tier" => {
                        let v = next_value(rest, &mut i, "--max-tier")?;
                        let tier = cortex_algo::Tier::parse_max_tier(&v)?;
                        max_tier = Some(tier.as_str().to_string());
                    }
                    "--embed" => embed = Some(next_value(rest, &mut i, "--embed")?),
                    "--json" => json = true,
                    other if other.starts_with("--") => {
                        return Err(format!("Unknown flag for recall: {other}"));
                    }
                    positional => query_parts.push(positional.to_string()),
                }
                i += 1;
            }
            if query_parts.is_empty() {
                return Err("recall requires a <query> argument".to_string());
            }
            Ok(Command::Recall {
                read_only,
                no_record_exposure,
                query_vector_stdin,
                query: query_parts.join(" "),
                dir,
                domain,
                task_id,
                max_tokens,
                limit,
                min_score,
                max_tier,
                json,
                embed,
            })
        }
        "read" => {
            let mut id: Option<String> = None;
            let mut dir = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--json" => json = true,
                    other if other.starts_with("--") => {
                        return Err(format!("Unknown flag for read: {other}"));
                    }
                    positional => {
                        if id.is_some() {
                            return Err(format!(
                                "Unexpected extra argument for read: {positional}"
                            ));
                        }
                        id = Some(positional.to_string());
                    }
                }
                i += 1;
            }
            let id = id.ok_or_else(|| "read requires an <id> argument".to_string())?;
            Ok(Command::Read { id, dir, json })
        }
        "index" => {
            let mut dir = None;
            let mut domain = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--domain" => domain = Some(next_value(rest, &mut i, "--domain")?),
                    other => return Err(format!("Unknown argument for index: {other}")),
                }
                i += 1;
            }
            Ok(Command::Index { dir, domain })
        }
        "write" => {
            let mut dir = None;
            let mut domain = "global".to_string();
            let mut category = "memory".to_string();
            let mut title: Option<String> = None;
            let mut l0: Option<String> = None;
            let mut overview = String::new();
            let mut details = String::new();
            let mut tags: Vec<String> = Vec::new();
            let mut direct = false;
            let mut author = "cli".to_string();

            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--domain" => domain = next_value(rest, &mut i, "--domain")?,
                    "--category" => category = next_value(rest, &mut i, "--category")?,
                    "--title" => title = Some(next_value(rest, &mut i, "--title")?),
                    "--l0" => l0 = Some(next_value(rest, &mut i, "--l0")?),
                    "--overview" => overview = next_value(rest, &mut i, "--overview")?,
                    "--details" => details = next_value(rest, &mut i, "--details")?,
                    "--tags" => {
                        let raw = next_value(rest, &mut i, "--tags")?;
                        tags = raw
                            .split(',')
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect();
                    }
                    "--direct" => direct = true,
                    "--author" => author = next_value(rest, &mut i, "--author")?,
                    other => return Err(format!("Unknown argument for write: {other}")),
                }
                i += 1;
            }

            let title = title.ok_or_else(|| "write requires --title <t>".to_string())?;
            let l0 = l0.ok_or_else(|| "write requires --l0 <summary>".to_string())?;

            Ok(Command::Write {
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
            })
        }
        "stats" => {
            let mut dir = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--json" => json = true,
                    other => return Err(format!("Unknown argument for stats: {other}")),
                }
                i += 1;
            }
            Ok(Command::Stats { dir, json })
        }
        "logs" => {
            let mut dir = None;
            let mut tail = 30usize;
            let mut event = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--tail" => {
                        let v = next_value(rest, &mut i, "--tail")?;
                        tail = parse_usize(&v, "--tail")?;
                    }
                    "--event" => event = Some(next_value(rest, &mut i, "--event")?),
                    "--json" => json = true,
                    other => return Err(format!("Unknown argument for logs: {other}")),
                }
                i += 1;
            }
            Ok(Command::Logs {
                dir,
                tail,
                event,
                json,
            })
        }
        "audit" => {
            let mut dir = None;
            let mut since_hours = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--since-hours" => {
                        let v = next_value(rest, &mut i, "--since-hours")?;
                        since_hours = Some(parse_f64(&v, "--since-hours")?);
                    }
                    "--json" => json = true,
                    other => return Err(format!("Unknown argument for audit: {other}")),
                }
                i += 1;
            }
            Ok(Command::Audit {
                dir,
                since_hours,
                json,
            })
        }
        "hits" => {
            let mut dir = None;
            let mut category = None;
            let mut domain = None;
            let mut unused = false;
            let mut top = DEFAULT_HITS_TOP;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--category" => category = Some(next_value(rest, &mut i, "--category")?),
                    "--domain" => domain = Some(next_value(rest, &mut i, "--domain")?),
                    "--unused" => unused = true,
                    "--top" => {
                        let v = next_value(rest, &mut i, "--top")?;
                        top = parse_usize(&v, "--top")?;
                    }
                    "--json" => json = true,
                    other => return Err(format!("Unknown argument for hits: {other}")),
                }
                i += 1;
            }
            Ok(Command::Hits {
                dir,
                category,
                domain,
                unused,
                top,
                json,
            })
        }
        "mcp" => {
            let mut dir = None;
            let mut shared = false;
            let mut idle_secs = DEFAULT_IDLE_SECS;
            let mut embed = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--shared" => shared = true,
                    "--idle-secs" => {
                        let v = next_value(rest, &mut i, "--idle-secs")?;
                        idle_secs = parse_u64(&v, "--idle-secs")?;
                    }
                    "--embed" => embed = Some(next_value(rest, &mut i, "--embed")?),
                    other => return Err(format!("Unknown argument for mcp: {other}")),
                }
                i += 1;
            }
            Ok(Command::Mcp {
                dir,
                shared,
                idle_secs,
                embed,
            })
        }
        "daemon" => {
            let mut dir = None;
            let mut idle_secs = DEFAULT_IDLE_SECS;
            let mut embed = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--idle-secs" => {
                        let v = next_value(rest, &mut i, "--idle-secs")?;
                        idle_secs = parse_u64(&v, "--idle-secs")?;
                    }
                    "--embed" => embed = Some(next_value(rest, &mut i, "--embed")?),
                    other => return Err(format!("Unknown argument for daemon: {other}")),
                }
                i += 1;
            }
            Ok(Command::Daemon {
                dir,
                idle_secs,
                embed,
            })
        }
        "dream" => {
            let mut dir = None;
            let mut dry_run = false;
            let mut model = None;
            let mut max_inbox = DEFAULT_MAX_INBOX;
            let mut min_noise_exposes = DEFAULT_MIN_NOISE_EXPOSES;
            let mut unused_experience_days = None;
            let mut skip_transcripts = false;
            let mut init_cursors = false;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--dry-run" => dry_run = true,
                    "--model" => model = Some(next_value(rest, &mut i, "--model")?),
                    "--max-inbox" => {
                        let v = next_value(rest, &mut i, "--max-inbox")?;
                        max_inbox = parse_usize(&v, "--max-inbox")?;
                    }
                    "--min-noise-exposes" => {
                        let v = next_value(rest, &mut i, "--min-noise-exposes")?;
                        min_noise_exposes = parse_usize(&v, "--min-noise-exposes")?;
                    }
                    "--unused-experience-days" => {
                        let v = next_value(rest, &mut i, "--unused-experience-days")?;
                        unused_experience_days = Some(parse_u64(&v, "--unused-experience-days")?);
                    }
                    "--skip-transcripts" => skip_transcripts = true,
                    "--init-cursors" => init_cursors = true,
                    "--json" => json = true,
                    other => return Err(format!("Unknown argument for dream: {other}")),
                }
                i += 1;
            }
            Ok(Command::Dream {
                dir,
                dry_run,
                model,
                max_inbox,
                min_noise_exposes,
                unused_experience_days,
                skip_transcripts,
                init_cursors,
                json,
            })
        }
        "backup" => {
            let mut dir = None;
            let mut snapshot = false;
            let mut bucket = None;
            let mut prefix = None;
            let mut region = None;
            let mut endpoint_url = None;
            let mut dry_run = false;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--snapshot" => snapshot = true,
                    "--bucket" => bucket = Some(next_value(rest, &mut i, "--bucket")?),
                    "--prefix" => prefix = Some(next_value(rest, &mut i, "--prefix")?),
                    "--region" => region = Some(next_value(rest, &mut i, "--region")?),
                    "--endpoint-url" => {
                        endpoint_url = Some(next_value(rest, &mut i, "--endpoint-url")?)
                    }
                    "--dry-run" => dry_run = true,
                    "--json" => json = true,
                    other => return Err(format!("Unknown argument for backup: {other}")),
                }
                i += 1;
            }
            Ok(Command::Backup {
                dir,
                snapshot,
                bucket,
                prefix,
                region,
                endpoint_url,
                dry_run,
                json,
            })
        }
        "restore" => {
            let mut dir = None;
            let mut from = "latest".to_string();
            let mut bucket = None;
            let mut prefix = None;
            let mut region = None;
            let mut endpoint_url = None;
            let mut embed = None;
            let mut no_sync = false;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--dir" => dir = Some(PathBuf::from(next_value(rest, &mut i, "--dir")?)),
                    "--from" => from = next_value(rest, &mut i, "--from")?,
                    "--bucket" => bucket = Some(next_value(rest, &mut i, "--bucket")?),
                    "--prefix" => prefix = Some(next_value(rest, &mut i, "--prefix")?),
                    "--region" => region = Some(next_value(rest, &mut i, "--region")?),
                    "--endpoint-url" => {
                        endpoint_url = Some(next_value(rest, &mut i, "--endpoint-url")?)
                    }
                    "--embed" => embed = Some(next_value(rest, &mut i, "--embed")?),
                    "--no-sync" => no_sync = true,
                    "--json" => json = true,
                    other => return Err(format!("Unknown argument for restore: {other}")),
                }
                i += 1;
            }
            Ok(Command::Restore {
                dir,
                from,
                bucket,
                prefix,
                region,
                endpoint_url,
                embed,
                no_sync,
                json,
            })
        }
        "service" => {
            let Some(action) = rest.first().map(String::as_str) else {
                return Err(
                    "Missing subcommand for service (expected: install | status | uninstall)"
                        .to_string(),
                );
            };
            let sub_rest = &rest[1..];
            match action {
                "install" => {
                    let mut dir = None;
                    let mut bin = None;
                    let mut dream_time = DEFAULT_DREAM_TIME.to_string();
                    let mut backup_time = DEFAULT_BACKUP_TIME.to_string();
                    let mut backup_sync_interval = DEFAULT_BACKUP_SYNC_INTERVAL.to_string();
                    let mut with_backup = false;
                    let mut no_enable = false;
                    let mut i = 0;
                    while i < sub_rest.len() {
                        match sub_rest[i].as_str() {
                            "--dir" => {
                                dir = Some(PathBuf::from(next_value(sub_rest, &mut i, "--dir")?))
                            }
                            "--bin" => {
                                bin = Some(PathBuf::from(next_value(sub_rest, &mut i, "--bin")?))
                            }
                            "--dream-time" => {
                                dream_time = next_value(sub_rest, &mut i, "--dream-time")?;
                            }
                            "--backup-time" => {
                                backup_time = next_value(sub_rest, &mut i, "--backup-time")?;
                            }
                            "--backup-sync-interval" => {
                                backup_sync_interval =
                                    next_value(sub_rest, &mut i, "--backup-sync-interval")?;
                            }
                            "--with-backup" => with_backup = true,
                            "--no-enable" => no_enable = true,
                            other => {
                                return Err(format!(
                                    "Unknown argument for service install: {other}"
                                ))
                            }
                        }
                        i += 1;
                    }
                    Ok(Command::Service(ServiceAction::Install {
                        dir,
                        bin,
                        dream_time,
                        backup_time,
                        backup_sync_interval,
                        with_backup,
                        no_enable,
                    }))
                }
                "status" => {
                    let mut dir = None;
                    let mut json = false;
                    let mut i = 0;
                    while i < sub_rest.len() {
                        match sub_rest[i].as_str() {
                            "--dir" => {
                                dir = Some(PathBuf::from(next_value(sub_rest, &mut i, "--dir")?))
                            }
                            "--json" => json = true,
                            other => {
                                return Err(format!("Unknown argument for service status: {other}"))
                            }
                        }
                        i += 1;
                    }
                    Ok(Command::Service(ServiceAction::Status { dir, json }))
                }
                "uninstall" => {
                    if let Some(other) = sub_rest.first() {
                        return Err(format!("Unknown argument for service uninstall: {other}"));
                    }
                    Ok(Command::Service(ServiceAction::Uninstall))
                }
                other => Err(format!(
                    "Unknown service subcommand '{other}' (expected: install | status | uninstall)"
                )),
            }
        }
        other => Err(format!(
            "Unknown command: '{other}'. Run 'cortex-md --help' for usage."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_help_and_version() {
        assert_eq!(parse_args::<_, &str>([]).unwrap(), Command::Help);
        assert_eq!(parse_args(["--help"]).unwrap(), Command::Help);
        assert_eq!(parse_args(["-h"]).unwrap(), Command::Help);
        assert_eq!(parse_args(["--version"]).unwrap(), Command::Version);
        assert_eq!(parse_args(["-V"]).unwrap(), Command::Version);
        assert!(help_text().contains("cortex-md"));
        assert!(version_text().contains(VERSION));
    }

    #[test]
    fn test_all_subcommands_parsing() {
        assert_eq!(
            parse_args(["init", "--dir", "/tmp/c"]).unwrap(),
            Command::Init {
                dir: Some(PathBuf::from("/tmp/c"))
            }
        );

        assert_eq!(
            parse_args(["sync", "--embed", "openrouter"]).unwrap(),
            Command::Sync {
                dir: None,
                embed: Some("openrouter".into()),
            }
        );

        assert_eq!(
            parse_args([
                "recall",
                "rust",
                "daemon",
                "--dir",
                "/tmp/c",
                "--domain",
                "infra",
                "--max-tokens",
                "1200",
                "--limit",
                "5",
                "--min-score",
                "0.35",
                "--max-tier",
                "l1",
                "--embed",
                "local",
                "--json"
            ])
            .unwrap(),
            Command::Recall {
                read_only: false,
                no_record_exposure: false,
                query_vector_stdin: false,
                query: "rust daemon".into(),
                dir: Some(PathBuf::from("/tmp/c")),
                domain: Some("infra".into()),
                task_id: None,
                max_tokens: 1200,
                limit: 5,
                min_score: Some(0.35),
                max_tier: Some("l1".into()),
                json: true,
                embed: Some("local".into()),
            }
        );

        assert_eq!(
            parse_args(["read", "entry-0001", "--json"]).unwrap(),
            Command::Read {
                id: "entry-0001".into(),
                dir: None,
                json: true,
            }
        );

        assert_eq!(
            parse_args(["index", "--domain", "rust"]).unwrap(),
            Command::Index {
                dir: None,
                domain: Some("rust".into()),
            }
        );

        assert_eq!(
            parse_args([
                "write",
                "--title",
                "My Note",
                "--l0",
                "Short abstract",
                "--domain",
                "work",
                "--category",
                "decision",
                "--overview",
                "Overview text",
                "--details",
                "Full details",
                "--tags",
                "a, b ,c",
                "--direct"
            ])
            .unwrap(),
            Command::Write {
                dir: None,
                domain: "work".into(),
                category: "decision".into(),
                title: "My Note".into(),
                l0: "Short abstract".into(),
                overview: "Overview text".into(),
                details: "Full details".into(),
                tags: vec!["a".into(), "b".into(), "c".into()],
                direct: true,
                author: "cli".into(),
            }
        );

        assert_eq!(
            parse_args(["stats", "--dir", "/tmp/c", "--json"]).unwrap(),
            Command::Stats {
                dir: Some(PathBuf::from("/tmp/c")),
                json: true,
            }
        );

        assert_eq!(
            parse_args(["mcp", "--shared", "--idle-secs", "300"]).unwrap(),
            Command::Mcp {
                dir: None,
                shared: true,
                idle_secs: 300,
                embed: None,
            }
        );

        assert_eq!(
            parse_args(["daemon", "--dir", "/tmp/c", "--idle-secs", "60"]).unwrap(),
            Command::Daemon {
                dir: Some(PathBuf::from("/tmp/c")),
                idle_secs: 60,
                embed: None,
            }
        );

        assert_eq!(
            parse_args([
                "dream",
                "--dir",
                "/tmp/d",
                "--dry-run",
                "--model",
                "deepseek/deepseek-v4-flash-latest",
                "--max-inbox",
                "25",
                "--min-noise-exposes",
                "7",
                "--unused-experience-days",
                "45",
                "--json"
            ])
            .unwrap(),
            Command::Dream {
                dir: Some(PathBuf::from("/tmp/d")),
                dry_run: true,
                model: Some("deepseek/deepseek-v4-flash-latest".into()),
                max_inbox: 25,
                min_noise_exposes: 7,
                unused_experience_days: Some(45),
                skip_transcripts: false,
                init_cursors: false,
                json: true,
            }
        );

        assert_eq!(
            parse_args([
                "hits",
                "--dir",
                "/tmp/h",
                "--category",
                "experience",
                "--domain",
                "global",
                "--unused",
                "--top",
                "15",
                "--json"
            ])
            .unwrap(),
            Command::Hits {
                dir: Some(PathBuf::from("/tmp/h")),
                category: Some("experience".into()),
                domain: Some("global".into()),
                unused: true,
                top: 15,
                json: true,
            }
        );

        assert_eq!(
            parse_args([
                "service",
                "install",
                "--dir",
                "/tmp/s",
                "--bin",
                "/usr/local/bin/cortex-md",
                "--dream-time",
                "04:15",
                "--backup-time",
                "04:45",
                "--backup-sync-interval",
                "4h",
                "--with-backup",
                "--no-enable"
            ])
            .unwrap(),
            Command::Service(ServiceAction::Install {
                dir: Some(PathBuf::from("/tmp/s")),
                bin: Some(PathBuf::from("/usr/local/bin/cortex-md")),
                dream_time: "04:15".into(),
                backup_time: "04:45".into(),
                backup_sync_interval: "4h".into(),
                with_backup: true,
                no_enable: true,
            })
        );

        assert_eq!(
            parse_args([
                "backup",
                "--dir",
                "/tmp/b",
                "--snapshot",
                "--bucket",
                "my-bkt",
                "--prefix",
                "ctx",
                "--region",
                "us-west-2",
                "--endpoint-url",
                "https://r2.example.invalid",
                "--dry-run",
                "--json"
            ])
            .unwrap(),
            Command::Backup {
                dir: Some(PathBuf::from("/tmp/b")),
                snapshot: true,
                bucket: Some("my-bkt".into()),
                prefix: Some("ctx".into()),
                region: Some("us-west-2".into()),
                endpoint_url: Some("https://r2.example.invalid".into()),
                dry_run: true,
                json: true,
            }
        );

        assert_eq!(
            parse_args([
                "restore",
                "--dir",
                "/tmp/r",
                "--from",
                "latest-snapshot",
                "--bucket",
                "my-bkt",
                "--prefix",
                "ctx",
                "--region",
                "us-west-2",
                "--no-sync",
                "--json"
            ])
            .unwrap(),
            Command::Restore {
                dir: Some(PathBuf::from("/tmp/r")),
                from: "latest-snapshot".into(),
                bucket: Some("my-bkt".into()),
                prefix: Some("ctx".into()),
                region: Some("us-west-2".into()),
                endpoint_url: None,
                embed: None,
                no_sync: true,
                json: true,
            }
        );

        assert_eq!(
            parse_args(["service", "status", "--dir", "/tmp/s", "--json"]).unwrap(),
            Command::Service(ServiceAction::Status {
                dir: Some(PathBuf::from("/tmp/s")),
                json: true,
            })
        );

        assert_eq!(
            parse_args(["service", "uninstall"]).unwrap(),
            Command::Service(ServiceAction::Uninstall)
        );
    }

    #[test]
    fn test_missing_required_args_error() {
        assert!(parse_args(["recall"]).is_err());
        assert!(parse_args(["read"]).is_err());
        assert!(parse_args(["write", "--title", "Only Title"]).is_err());
        assert!(parse_args(["write", "--l0", "Only L0"]).is_err());
        assert!(parse_args(["unknown-cmd"]).is_err());
    }

    #[test]
    fn test_resolve_data_dir_precedence() {
        assert_eq!(
            resolve_data_dir_with_env(
                Some(Path::new("/cli/dir")),
                Some("/env/cortex"),
                Some("/env/local"),
                Some("/home/user"),
            ),
            PathBuf::from("/cli/dir")
        );
        assert_eq!(
            resolve_data_dir_with_env(
                None,
                Some("/env/cortex"),
                Some("/env/local"),
                Some("/home/user"),
            ),
            PathBuf::from("/env/cortex")
        );
        assert_eq!(
            resolve_data_dir_with_env(None, None, Some("/env/local"), Some("/home/user")),
            PathBuf::from("/env/local")
        );
        assert_eq!(
            resolve_data_dir_with_env(None, None, None, Some("/home/user")),
            PathBuf::from("/home/user/.cortex-md")
        );
    }
}
