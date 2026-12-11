use std::collections::BTreeMap;
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_LOOKBACK_HOURS: u64 = 24;
pub const DEFAULT_MAX_SESSIONS_PER_RUN: usize = 12;
pub const DEFAULT_MAX_CHARS_PER_SESSION: usize = 6000;
pub const MIN_SUBSTANTIVE_USER_TURNS: usize = 2;
pub const MIN_CLEANED_USER_CHARS: usize = 120;
pub const REDACTED_PLACEHOLDER: &str = "[REDACTED_SECRET]";
const CURSOR_SCHEMA_VERSION: u32 = 1;
const MAX_SINGLE_TURN_CHARS: usize = 2400;

static CURSOR_ATOMIC_SEQ: AtomicU64 = AtomicU64::new(1);

fn default_true() -> bool {
    true
}

fn default_cursor_version() -> u32 {
    CURSOR_SCHEMA_VERSION
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptSourceConfig {
    pub kind: String,
    pub path: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorEntry {
    pub offset: u64,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DreamCursorStore {
    #[serde(default = "default_cursor_version")]
    pub version: u32,
    #[serde(default)]
    pub files: BTreeMap<String, CursorEntry>,
}

impl Default for DreamCursorStore {
    fn default() -> Self {
        Self {
            version: CURSOR_SCHEMA_VERSION,
            files: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptDigest {
    pub session_id: String,
    pub source_kind: String,
    pub file_path: String,
    pub mtime_ms: i64,
    pub user_turns: usize,
    pub assistant_turns: usize,
    pub user_chars: usize,
    pub digest_text: String,
    pub redacted_count: usize,
}

#[derive(Debug, Clone, Default)]
pub struct TranscriptScanResult {
    pub digests: Vec<TranscriptDigest>,
    pub files_discovered: usize,
    pub files_skipped_cursor: usize,
    pub files_skipped_old: usize,
    pub files_skipped_noise: usize,
    pub total_redacted_secrets: usize,
    pub updated_cursors: BTreeMap<String, CursorEntry>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TurnRole {
    User,
    Assistant,
}

#[derive(Debug, Clone)]
struct ExtractedTurn {
    role: TurnRole,
    text: String,
}

pub fn expand_tilde(path: &str) -> PathBuf {
    let trimmed = path.trim();
    if trimmed == "~" {
        if let Ok(home) = env::var("HOME") {
            return PathBuf::from(home);
        }
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Ok(home) = env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

pub fn cursor_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(".index").join("dream-cursors.json")
}

pub fn load_cursors(data_dir: &Path) -> DreamCursorStore {
    let path = cursor_file_path(data_dir);
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<DreamCursorStore>(&raw).unwrap_or_default(),
        Err(_) => DreamCursorStore::default(),
    }
}

pub fn save_cursors(data_dir: &Path, store: &DreamCursorStore) -> Result<PathBuf, String> {
    let index_dir = data_dir.join(".index");
    fs::create_dir_all(&index_dir)
        .map_err(|e| format!("Failed to create {}: {e}", index_dir.display()))?;
    let json = serde_json::to_string_pretty(store)
        .map_err(|e| format!("Failed to serialize dream cursors: {e}"))?;

    let pid = std::process::id();
    let seq = CURSOR_ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = index_dir.join(format!(".tmp-cursors-{pid}-{seq}.json"));
    let final_path = cursor_file_path(data_dir);

    let write_res = (|| -> Result<(), String> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create {}: {e}", tmp_path.display()))?;
        f.write_all(json.as_bytes())
            .map_err(|e| format!("Failed to write {}: {e}", tmp_path.display()))?;
        f.flush()
            .map_err(|e| format!("Failed to flush {}: {e}", tmp_path.display()))?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to rename cursor file: {e}"));
    }
    Ok(final_path)
}

fn file_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn matches_source_filename(kind: &str, filename: &str) -> bool {
    match kind {
        "antigravity" => filename == "transcript.jsonl",
        "codex" => filename.starts_with("rollout-") && filename.ends_with(".jsonl"),
        "pi" => filename.ends_with(".jsonl"),
        _ => false,
    }
}

fn collect_files_recursive(
    dir: &Path,
    kind: &str,
    out: &mut Vec<(i64, u64, PathBuf)>,
    depth: usize,
) {
    if depth > 12 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            // Note: Antigravity stores transcripts inside `.system_generated/logs/`,
            // so we intentionally traverse hidden directories except `.git` / `node_modules`.
            if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                if name == ".git" || name == "node_modules" || name == "target" {
                    continue;
                }
            }
            collect_files_recursive(&path, kind, out, depth + 1);
        } else if ft.is_file() {
            if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                if matches_source_filename(kind, name) {
                    if let Ok(meta) = fs::metadata(&path) {
                        out.push((file_mtime_ms(&meta), meta.len(), path));
                    }
                }
            }
        }
    }
}

/// Bookmarks all existing transcript files at their current byte offset & mtime
/// so future `dream` runs only process newly written turns.
pub fn init_cursors_for_sources(
    data_dir: &Path,
    sources: &[TranscriptSourceConfig],
) -> Result<usize, String> {
    let mut store = load_cursors(data_dir);
    let mut bookmarked = 0usize;
    for src in sources {
        if !src.enabled {
            continue;
        }
        let kind = src.kind.trim().to_ascii_lowercase();
        let root = expand_tilde(&src.path);
        if !root.exists() {
            continue;
        }
        let mut files = Vec::new();
        collect_files_recursive(&root, &kind, &mut files, 0);
        for (mtime_ms, len, path) in files {
            let key = path.to_string_lossy().to_string();
            store.files.insert(
                key,
                CursorEntry {
                    offset: len,
                    mtime_ms,
                },
            );
            bookmarked += 1;
        }
    }
    save_cursors(data_dir, &store)?;
    Ok(bookmarked)
}

/// Scans enabled transcript sources incrementally using persisted byte-offset cursors.
pub fn scan_transcript_sources(
    data_dir: &Path,
    sources: &[TranscriptSourceConfig],
    lookback_hours: u64,
    max_sessions_per_run: usize,
    max_chars_per_session: usize,
) -> TranscriptScanResult {
    let mut result = TranscriptScanResult::default();
    if sources.is_empty() || max_sessions_per_run == 0 {
        return result;
    }

    let existing_cursors = load_cursors(data_dir);
    let now_ms = now_epoch_ms();
    let cutoff_ms = if lookback_hours > 0 {
        now_ms.saturating_sub((lookback_hours as i64).saturating_mul(3_600_000))
    } else {
        0
    };

    // (mtime_ms, file_len, source_kind, path)
    let mut candidates: Vec<(i64, u64, String, PathBuf)> = Vec::new();
    for src in sources {
        if !src.enabled {
            continue;
        }
        let kind = src.kind.trim().to_ascii_lowercase();
        if !matches!(kind.as_str(), "antigravity" | "codex" | "pi") {
            result.warnings.push(format!(
                "Unknown transcript source kind '{}' (expected antigravity|codex|pi)",
                src.kind
            ));
            continue;
        }
        let root = expand_tilde(&src.path);
        if !root.exists() {
            continue;
        }
        let mut found = Vec::new();
        collect_files_recursive(&root, &kind, &mut found, 0);
        for (mtime_ms, len, path) in found {
            candidates.push((mtime_ms, len, kind.clone(), path));
        }
    }

    // Newest sessions first.
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.3.cmp(&b.3)));
    result.files_discovered = candidates.len();

    for (mtime_ms, file_len, kind, path) in candidates {
        if result.digests.len() >= max_sessions_per_run {
            break;
        }

        let key = path.to_string_lossy().to_string();
        let prev_cursor = existing_cursors.files.get(&key);

        let start_offset = if let Some(c) = prev_cursor {
            if c.offset == file_len && c.mtime_ms == mtime_ms {
                result.files_skipped_cursor += 1;
                continue;
            }
            if c.offset > file_len {
                0
            } else {
                c.offset
            }
        } else {
            if cutoff_ms > 0 && mtime_ms < cutoff_ms {
                result.files_skipped_old += 1;
                continue;
            }
            0
        };

        if start_offset >= file_len {
            result.updated_cursors.insert(
                key,
                CursorEntry {
                    offset: file_len,
                    mtime_ms,
                },
            );
            result.files_skipped_cursor += 1;
            continue;
        }

        match read_and_decode_file(&path, &kind, start_offset, max_chars_per_session) {
            Ok((maybe_digest, new_offset, redacted_count)) => {
                result.total_redacted_secrets += redacted_count;
                result.updated_cursors.insert(
                    key,
                    CursorEntry {
                        offset: new_offset,
                        mtime_ms,
                    },
                );
                match maybe_digest {
                    Some(digest) => result.digests.push(digest),
                    None => result.files_skipped_noise += 1,
                }
            }
            Err(e) => {
                result.warnings.push(format!(
                    "Failed to scan {} transcript {}: {e}",
                    kind,
                    path.display()
                ));
            }
        }
    }

    result
}

/// Applies `updated_cursors` to `<dataDir>/.index/dream-cursors.json`.
pub fn commit_scanned_cursors(
    data_dir: &Path,
    updated: &BTreeMap<String, CursorEntry>,
) -> Result<(), String> {
    if updated.is_empty() {
        return Ok(());
    }
    let mut store = load_cursors(data_dir);
    for (k, v) in updated {
        store.files.insert(k.clone(), v.clone());
    }
    save_cursors(data_dir, &store)?;
    Ok(())
}

fn read_and_decode_file(
    path: &Path,
    kind: &str,
    start_offset: u64,
    max_chars_per_session: usize,
) -> Result<(Option<TranscriptDigest>, u64, usize), String> {
    let mut file = File::open(path).map_err(|e| format!("open error: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("metadata error: {e}"))?;
    let mtime_ms = file_mtime_ms(&meta);

    if start_offset > 0 {
        file.seek(SeekFrom::Start(start_offset))
            .map_err(|e| format!("seek error: {e}"))?;
    }

    let mut reader = BufReader::new(file);
    let mut turns = Vec::new();
    let mut consumed_bytes = 0u64;
    let mut line_buf = String::new();

    loop {
        line_buf.clear();
        let n = reader
            .read_line(&mut line_buf)
            .map_err(|e| format!("read error: {e}"))?;
        if n == 0 {
            break;
        }
        consumed_bytes += n as u64;
        let trimmed = line_buf.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(turn) = decode_jsonl_record(kind, &val) {
            turns.push(turn);
        }
    }

    let new_offset = start_offset.saturating_add(consumed_bytes);
    let mut cleaned_turns = Vec::new();
    let mut substantive_user_turns = 0usize;
    let mut cleaned_user_chars = 0usize;
    let mut assistant_turns = 0usize;
    let mut total_redacted = 0usize;

    for turn in turns {
        let stripped = clean_turn_text(&turn.text);
        if stripped.is_empty() {
            continue;
        }
        let (redacted, rcount) = redact_secrets(&stripped);
        total_redacted += rcount;
        let redacted = redacted.trim().to_string();
        if redacted.is_empty() {
            continue;
        }
        match turn.role {
            TurnRole::User => {
                if is_substantive_user_turn(&redacted) {
                    substantive_user_turns += 1;
                    cleaned_user_chars += redacted.chars().count();
                }
                cleaned_turns.push(ExtractedTurn {
                    role: TurnRole::User,
                    text: truncate_chars(&redacted, MAX_SINGLE_TURN_CHARS),
                });
            }
            TurnRole::Assistant => {
                assistant_turns += 1;
                cleaned_turns.push(ExtractedTurn {
                    role: TurnRole::Assistant,
                    text: truncate_chars(&redacted, MAX_SINGLE_TURN_CHARS),
                });
            }
        }
    }

    if substantive_user_turns < MIN_SUBSTANTIVE_USER_TURNS
        || cleaned_user_chars < MIN_CLEANED_USER_CHARS
    {
        return Ok((None, new_offset, total_redacted));
    }

    let mut digest_text = String::new();
    for t in &cleaned_turns {
        let prefix = match t.role {
            TurnRole::User => "User: ",
            TurnRole::Assistant => "Assistant: ",
        };
        let entry = format!("{prefix}{}\n\n", t.text);
        if digest_text.chars().count() + entry.chars().count() > max_chars_per_session {
            let remaining = max_chars_per_session.saturating_sub(digest_text.chars().count());
            if remaining > 32 {
                digest_text.push_str(&truncate_chars(&entry, remaining));
            }
            break;
        }
        digest_text.push_str(&entry);
    }

    let session_id = derive_session_id(kind, path);
    Ok((
        Some(TranscriptDigest {
            session_id,
            source_kind: kind.to_string(),
            file_path: path.to_string_lossy().to_string(),
            mtime_ms,
            user_turns: substantive_user_turns,
            assistant_turns,
            user_chars: cleaned_user_chars,
            digest_text: digest_text.trim().to_string(),
            redacted_count: total_redacted,
        }),
        new_offset,
        total_redacted,
    ))
}

fn derive_session_id(kind: &str, path: &Path) -> String {
    if kind == "antigravity" {
        // .../<session>/brain/<conv-id>/.system_generated/logs/transcript.jsonl
        let components: Vec<String> = path
            .components()
            .filter_map(|c| c.as_os_str().to_str().map(str::to_string))
            .collect();
        for (i, c) in components.iter().enumerate() {
            if c == "brain" {
                if let Some(conv_id) = components.get(i + 1) {
                    return format!("antigravity:{conv_id}");
                }
            }
        }
    }
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session");
    format!("{kind}:{stem}")
}

fn decode_jsonl_record(kind: &str, val: &Value) -> Option<ExtractedTurn> {
    match kind {
        "antigravity" => decode_antigravity(val),
        "codex" => decode_codex(val),
        "pi" => decode_pi(val),
        _ => None,
    }
}

fn decode_antigravity(val: &Value) -> Option<ExtractedTurn> {
    let rec_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match rec_type {
        "USER_INPUT" => {
            let text = extract_text_value(val.get("content")?)?;
            Some(ExtractedTurn {
                role: TurnRole::User,
                text,
            })
        }
        "PLANNER_RESPONSE" | "ASSISTANT" | "MODEL" => {
            let text = val
                .get("content")
                .or_else(|| val.get("response"))
                .and_then(extract_text_value)?;
            Some(ExtractedTurn {
                role: TurnRole::Assistant,
                text,
            })
        }
        "SYSTEM_MESSAGE" | "GENERIC" | "CHECKPOINT" | "ERROR_MESSAGE" => None,
        _ => {
            // Fallback for simple role-based JSONL
            let role = val.get("role").and_then(|v| v.as_str())?;
            let text = extract_text_value(val.get("content")?)?;
            match role {
                "user" => Some(ExtractedTurn {
                    role: TurnRole::User,
                    text,
                }),
                "assistant" | "model" => Some(ExtractedTurn {
                    role: TurnRole::Assistant,
                    text,
                }),
                _ => None,
            }
        }
    }
}

fn decode_codex(val: &Value) -> Option<ExtractedTurn> {
    let rec_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if rec_type == "response_item" {
        let payload = val.get("payload")?;
        let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if ptype != "message" {
            return None;
        }
        let role = payload.get("role").and_then(|v| v.as_str())?;
        let text = extract_text_value(payload.get("content")?)?;
        return match role {
            "user" => Some(ExtractedTurn {
                role: TurnRole::User,
                text,
            }),
            "assistant" => Some(ExtractedTurn {
                role: TurnRole::Assistant,
                text,
            }),
            _ => None,
        };
    }
    // Fallback for simplified codex JSONL
    if rec_type == "message" {
        let role = val.get("role").and_then(|v| v.as_str())?;
        let text = extract_text_value(val.get("content")?)?;
        return match role {
            "user" => Some(ExtractedTurn {
                role: TurnRole::User,
                text,
            }),
            "assistant" => Some(ExtractedTurn {
                role: TurnRole::Assistant,
                text,
            }),
            _ => None,
        };
    }
    None
}

fn decode_pi(val: &Value) -> Option<ExtractedTurn> {
    let rec_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if rec_type != "message" {
        return None;
    }
    let msg = val.get("message")?;
    let role = msg.get("role").and_then(|v| v.as_str())?;
    let text = extract_text_value(msg.get("content")?)?;
    match role {
        "user" => Some(ExtractedTurn {
            role: TurnRole::User,
            text,
        }),
        "assistant" => Some(ExtractedTurn {
            role: TurnRole::Assistant,
            text,
        }),
        _ => None,
    }
}

fn extract_text_value(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(s) = item.as_str() {
                    if !s.trim().is_empty() {
                        parts.push(s.trim().to_string());
                    }
                    continue;
                }
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let item_type = obj.get("type").and_then(|t| t.as_str()).unwrap_or("text");
                if matches!(item_type, "text" | "input_text" | "output_text") {
                    if let Some(t) = obj.get("text").and_then(|t| t.as_str()) {
                        if !t.trim().is_empty() {
                            parts.push(t.trim().to_string());
                        }
                    }
                }
            }
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        _ => None,
    }
}

/// Strips injected memory blocks, system blocks, and Orca boilerplate to prevent feedback loops.
pub fn clean_turn_text(raw: &str) -> String {
    let mut s = raw.to_string();

    // Strip paired/unclosed XML-like injected blocks.
    for tag in [
        "relevant-context",
        "relevant-memories",
        "SYSTEM_MESSAGE",
        "system_message",
        "environment_context",
        "ADDITIONAL_METADATA",
        "USER_SETTINGS_CHANGE",
    ] {
        s = strip_xml_block(&s, tag);
    }

    // Unwrap <USER_REQUEST>...</USER_REQUEST> tags, preserving inner content.
    s = s
        .replace("<USER_REQUEST>", "")
        .replace("</USER_REQUEST>", "");

    // If this is an Orca dispatched worker prompt, strip the boilerplate preamble up to `=== TASK ===`.
    if s.contains("You are working inside Orca, a multi-agent IDE.") {
        if let Some(idx) = s.find("=== TASK ===") {
            s = s[idx + "=== TASK ===".len()..].to_string();
        } else {
            return String::new();
        }
    }

    // Filter boilerplate lines.
    let mut kept_lines = Vec::new();
    for line in s.lines() {
        let t = line.trim();
        if t.starts_with("[Orca:")
            || t.starts_with("[Orca ")
            || t.starts_with("<!-- ab:cortex-md")
            || t.starts_with("orca_session_id:")
            || t.starts_with("Your coordinator's Orca session ID")
            || t.starts_with("Your Orca session ID")
            || t.starts_with("Your task ID is:")
            || t.starts_with("From: orca_session_id:")
            || t.starts_with("To: orca_session_id:")
            || t.starts_with("Dispatch ID:")
            || t.starts_with("Task ID:")
            || t.starts_with("The following system message was injected")
            || t.starts_with("Tip: Call context_read(id)")
            || t.starts_with("[cortex-md |")
        {
            continue;
        }
        kept_lines.push(line);
    }

    let joined = kept_lines.join("\n").trim().to_string();

    // Drop pure Orca mail / rules notification turns.
    let lower = joined.to_ascii_lowercase();
    if lower.starts_with("you have unread orca mail")
        || lower.starts_with("new orca agent mail")
        || lower.starts_with("[orca mail]")
        || lower.starts_with("rules updated:")
    {
        return String::new();
    }

    joined
}

fn strip_xml_block(input: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(start) = find_ascii_case_insensitive(rest, &open) {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + open.len()..];
        if let Some(end_rel) = find_ascii_case_insensitive(after_open, &close) {
            rest = &after_open[end_rel + close.len()..];
        } else {
            // Unclosed injected block: drop remainder.
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.len() > h.len() {
        return None;
    }
    for i in 0..=h.len() - n.len() {
        if h[i..i + n.len()]
            .iter()
            .zip(n.iter())
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
        {
            return Some(i);
        }
    }
    None
}

fn is_substantive_user_turn(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() < 12 {
        return false;
    }
    let lower = trimmed
        .trim_end_matches(['.', '!', '?', '。', '！', '？'])
        .to_ascii_lowercase();
    let trivial = [
        "ok",
        "okay",
        "thanks",
        "thank you",
        "got it",
        "sounds good",
        "looks good",
        "lgtm",
        "yes",
        "no",
        "sure",
        "cool",
        "great",
        "nice",
        "continue",
        "go ahead",
        "proceed",
        "好的",
        "谢谢",
        "收到",
        "可以",
        "没问题",
        "继续",
    ];
    !trivial.contains(&lower.as_str())
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push_str("...");
    out
}

/// Strict secret redaction guard applied BEFORE sending text to any LLM
/// AND BEFORE writing any Markdown file (defense in depth).
/// Returns `(redacted_text, redaction_count)`.
pub fn redact_secrets(input: &str) -> (String, usize) {
    let mut text = input.to_string();
    let mut count = 0usize;

    // 1. PEM private key blocks
    let (next, c) = redact_pem_private_keys(&text);
    text = next;
    count += c;

    // 2. Authorization headers (case-insensitive)
    let (next, c) = redact_authorization_headers(&text);
    text = next;
    count += c;

    // 3. Bearer tokens (case-insensitive)
    let (next, c) = redact_bearer_tokens(&text);
    text = next;
    count += c;

    // 4. Prefixed high-signal tokens: OpenRouter/OpenAI, GitHub PATs, AWS Access Key IDs
    let (next, c) = redact_prefixed_tokens(&text);
    text = next;
    count += c;

    // 5. Key-value secret assignments (AWS_SECRET_ACCESS_KEY=..., api_key=..., token=..., etc.)
    let (next, c) = redact_kv_assignments(&text);
    text = next;
    count += c;

    (text, count)
}

fn redact_pem_private_keys(input: &str) -> (String, usize) {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut count = 0usize;

    while let Some(begin_idx) = rest.find("-----BEGIN ") {
        let after_begin = &rest[begin_idx..];
        let Some(header_end) = after_begin.find("-----") else {
            break;
        };
        let rest_after_first = &after_begin[header_end + 5..];
        let Some(second_dash) = rest_after_first.find("-----") else {
            out.push_str(&rest[..begin_idx + 11]);
            rest = &rest[begin_idx + 11..];
            continue;
        };
        let header_label = &rest_after_first[..second_dash];
        if !header_label.to_ascii_uppercase().contains("PRIVATE KEY") {
            out.push_str(&rest[..begin_idx + 11]);
            rest = &rest[begin_idx + 11..];
            continue;
        }
        out.push_str(&rest[..begin_idx]);
        out.push_str(REDACTED_PLACEHOLDER);
        count += 1;

        let body_start = &rest_after_first[second_dash + 5..];
        if let Some(end_marker) = body_start.find("-----END ") {
            let after_end = &body_start[end_marker + 9..];
            if let Some(end_close) = after_end.find("-----") {
                rest = &after_end[end_close + 5..];
            } else {
                rest = "";
            }
        } else {
            rest = "";
        }
    }
    out.push_str(rest);
    (out, count)
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=' | b'~')
}

fn is_word_boundary_before(bytes: &[u8], idx: usize) -> bool {
    if idx == 0 {
        return true;
    }
    let prev = bytes[idx - 1];
    !(prev.is_ascii_alphanumeric() || prev == b'_')
}

fn redact_authorization_headers(input: &str) -> (String, usize) {
    let mut out = String::with_capacity(input.len());
    let mut count = 0usize;
    let bytes = input.as_bytes();
    let mut i = 0usize;
    let needle = b"authorization:";

    while i < bytes.len() {
        if i + needle.len() <= bytes.len()
            && is_word_boundary_before(bytes, i)
            && bytes[i..i + needle.len()]
                .iter()
                .zip(needle.iter())
                .all(|(a, b)| a.eq_ignore_ascii_case(b))
        {
            out.push_str(&input[i..i + needle.len()]);
            let mut j = i + needle.len();
            while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                j += 1;
            }
            if input[j..].starts_with(REDACTED_PLACEHOLDER) {
                out.push(' ');
                out.push_str(REDACTED_PLACEHOLDER);
                i = j + REDACTED_PLACEHOLDER.len();
                continue;
            }
            // Optional scheme like "Bearer " or "Basic " or "Token "
            let mut k = j;
            while k < bytes.len() && bytes[k].is_ascii_alphabetic() {
                k += 1;
            }
            if k > j && k < bytes.len() && (bytes[k] == b' ' || bytes[k] == b'\t') {
                let mut m = k;
                while m < bytes.len() && (bytes[m] == b' ' || bytes[m] == b'\t') {
                    m += 1;
                }
                let val_start = m;
                while m < bytes.len()
                    && !matches!(
                        bytes[m],
                        b'\r' | b'\n' | b'"' | b'\'' | b',' | b';' | b' ' | b'\t'
                    )
                {
                    m += 1;
                }
                if m > val_start && !input[val_start..m].starts_with(REDACTED_PLACEHOLDER) {
                    out.push(' ');
                    out.push_str(REDACTED_PLACEHOLDER);
                    count += 1;
                    i = m;
                    continue;
                }
            } else {
                let mut m = j;
                while m < bytes.len()
                    && !matches!(
                        bytes[m],
                        b'\r' | b'\n' | b'"' | b'\'' | b',' | b';' | b' ' | b'\t'
                    )
                {
                    m += 1;
                }
                if m > j && !input[j..m].starts_with(REDACTED_PLACEHOLDER) {
                    out.push(' ');
                    out.push_str(REDACTED_PLACEHOLDER);
                    count += 1;
                    i = m;
                    continue;
                }
            }
            i += needle.len();
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, count)
}

fn redact_bearer_tokens(input: &str) -> (String, usize) {
    let mut out = String::with_capacity(input.len());
    let mut count = 0usize;
    let bytes = input.as_bytes();
    let mut i = 0usize;
    let needle = b"bearer";

    while i < bytes.len() {
        if i + needle.len() < bytes.len()
            && is_word_boundary_before(bytes, i)
            && bytes[i..i + needle.len()]
                .iter()
                .zip(needle.iter())
                .all(|(a, b)| a.eq_ignore_ascii_case(b))
            && (bytes[i + needle.len()] == b' ' || bytes[i + needle.len()] == b'\t')
        {
            let mut j = i + needle.len();
            while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                j += 1;
            }
            let val_start = j;
            while j < bytes.len() && is_token_char(bytes[j]) {
                j += 1;
            }
            let token_len = j - val_start;
            if token_len >= 8 && !input[val_start..j].starts_with(REDACTED_PLACEHOLDER) {
                out.push_str("Bearer ");
                out.push_str(REDACTED_PLACEHOLDER);
                count += 1;
                i = j;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, count)
}

fn redact_prefixed_tokens(input: &str) -> (String, usize) {
    let mut out = String::with_capacity(input.len());
    let mut count = 0usize;
    let bytes = input.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        if is_word_boundary_before(bytes, i) {
            let slice = &input[i..];

            // OpenRouter / OpenAI / GitHub PAT prefixes
            let matched_len = if slice.starts_with("sk-or-v1-") {
                consume_secret_suffix(bytes, i, 9, 8)
            } else if slice.starts_with("sk-proj-") {
                consume_secret_suffix(bytes, i, 8, 8)
            } else if slice.starts_with("sk-") {
                consume_secret_suffix(bytes, i, 3, 20)
            } else if slice.starts_with("ghp_") || slice.starts_with("gho_") {
                consume_secret_suffix(bytes, i, 4, 12)
            } else if slice.starts_with("github_pat_") {
                consume_secret_suffix(bytes, i, 11, 12)
            } else if slice.starts_with("AKIA") && i + 20 <= bytes.len() {
                let is_aws_id = bytes[i + 4..i + 20]
                    .iter()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
                let next_ok = i + 20 == bytes.len() || !bytes[i + 20].is_ascii_alphanumeric();
                if is_aws_id && next_ok {
                    Some(20)
                } else {
                    None
                }
            } else {
                None
            };

            if let Some(total_len) = matched_len {
                out.push_str(REDACTED_PLACEHOLDER);
                count += 1;
                i += total_len;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, count)
}

fn consume_secret_suffix(
    bytes: &[u8],
    token_start: usize,
    prefix_len: usize,
    min_suffix_len: usize,
) -> Option<usize> {
    let suffix_start = token_start + prefix_len;
    let mut j = suffix_start;
    while j < bytes.len()
        && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_' || bytes[j] == b'-')
    {
        j += 1;
    }
    if j.saturating_sub(suffix_start) >= min_suffix_len {
        Some(j - token_start)
    } else {
        None
    }
}

fn redact_kv_assignments(input: &str) -> (String, usize) {
    const SECRET_KEYS: &[&str] = &[
        "aws_secret_access_key",
        "openrouter_api_key",
        "openai_api_key",
        "anthropic_api_key",
        "cortex_md_llm_key",
        "api_key",
        "apikey",
        "api_token",
        "access_token",
        "auth_token",
        "secret_key",
        "client_secret",
        "token",
        "password",
        "passwd",
    ];

    let mut out = String::with_capacity(input.len());
    let mut count = 0usize;
    let bytes = input.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        if is_word_boundary_before(bytes, i) {
            let mut matched_key_len = None;
            for key in SECRET_KEYS {
                let kb = key.as_bytes();
                if i + kb.len() < bytes.len()
                    && bytes[i..i + kb.len()]
                        .iter()
                        .zip(kb.iter())
                        .all(|(a, b)| a.eq_ignore_ascii_case(b))
                {
                    // Must be followed by optional spaces then '=' or ':'
                    let mut j = i + kb.len();
                    while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                        j += 1;
                    }
                    if j < bytes.len() && (bytes[j] == b'=' || bytes[j] == b':') {
                        matched_key_len = Some((kb.len(), j));
                        break;
                    }
                }
            }

            if let Some((_klen, sep_idx)) = matched_key_len {
                let mut val_start = sep_idx + 1;
                while val_start < bytes.len()
                    && (bytes[val_start] == b' ' || bytes[val_start] == b'\t')
                {
                    val_start += 1;
                }
                let quote = if val_start < bytes.len()
                    && (bytes[val_start] == b'"' || bytes[val_start] == b'\'')
                {
                    let q = bytes[val_start];
                    val_start += 1;
                    Some(q)
                } else {
                    None
                };

                let mut val_end = val_start;
                while val_end < bytes.len() {
                    let b = bytes[val_end];
                    if let Some(q) = quote {
                        if b == q || b == b'\r' || b == b'\n' {
                            break;
                        }
                    } else if matches!(
                        b,
                        b' ' | b'\t'
                            | b'\r'
                            | b'\n'
                            | b','
                            | b';'
                            | b'"'
                            | b'\''
                            | b')'
                            | b']'
                            | b'}'
                    ) {
                        break;
                    }
                    val_end += 1;
                }

                let val_str = &input[val_start..val_end];
                let looks_placeholder = val_str.is_empty()
                    || val_str.contains(REDACTED_PLACEHOLDER)
                    || val_str.starts_with('<')
                    || val_str.starts_with('$')
                    || val_str.eq_ignore_ascii_case("true")
                    || val_str.eq_ignore_ascii_case("false")
                    || val_str.eq_ignore_ascii_case("null")
                    || val_str.eq_ignore_ascii_case("none")
                    || val_str.len() < 6;

                if !looks_placeholder {
                    out.push_str(&input[i..sep_idx + 1]);
                    if bytes[sep_idx] == b':' {
                        out.push(' ');
                    }
                    if let Some(q) = quote {
                        out.push(q as char);
                        out.push_str(REDACTED_PLACEHOLDER);
                        out.push(q as char);
                        i = if val_end < bytes.len() && bytes[val_end] == q {
                            val_end + 1
                        } else {
                            val_end
                        };
                    } else {
                        out.push_str(REDACTED_PLACEHOLDER);
                        i = val_end;
                    }
                    count += 1;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(label: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "cortex-transcripts-test-{label}-{}-{}",
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_redact_secrets_all_patterns() {
        let sample = "\
OpenRouter key: sk-or-v1-FAKE000000000000000000000000
OpenAI proj key: sk-proj-FAKE111111111111111111111111
Generic OpenAI: sk-FAKE222222222222222222222222
GitHub PAT: ghp_FAKE333333333333333333333333
GitHub OAuth: gho_FAKE444444444444444444444444
GitHub fine-grained: github_pat_FAKE555555555555555555555555
AWS key: AKIAFAKE000000000001
AWS_SECRET_ACCESS_KEY=FAKE_AWS_SECRET_VALUE_99999999
Authorization: Bearer FAKE_BEARER_TOKEN_1234567890
api_key=\"FAKE_API_KEY_VALUE_ABCDE\"
token=FAKE_GENERIC_TOKEN_XYZ123
-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEAFAKEKEYDATA
-----END RSA PRIVATE KEY-----
Normal decision: Use Rust for cortex-md.";

        let (redacted, count) = redact_secrets(sample);
        assert!(count >= 12, "expected >= 12 redactions, got {count}");
        for forbidden in [
            "sk-or-v1-FAKE",
            "sk-proj-FAKE",
            "sk-FAKE222",
            "ghp_FAKE",
            "gho_FAKE",
            "github_pat_FAKE",
            "AKIAFAKE000000000001",
            "FAKE_AWS_SECRET_VALUE",
            "FAKE_BEARER_TOKEN",
            "FAKE_API_KEY_VALUE",
            "FAKE_GENERIC_TOKEN",
            "MIIEowIBAAKCAQEAFAKEKEYDATA",
        ] {
            assert!(
                !redacted.contains(forbidden),
                "leaked secret substring '{forbidden}' in:\n{redacted}"
            );
        }
        assert!(redacted.contains("Normal decision: Use Rust for cortex-md."));
        assert!(redacted.contains(REDACTED_PLACEHOLDER));
    }

    #[test]
    fn test_decode_and_scan_all_three_formats_with_cursor_persistence() {
        let root = temp_dir("multi-format");
        let data_dir = root.join("data");
        let agy_dir = root.join("agy/s1/brain/conv-123/.system_generated/logs");
        let codex_dir = root.join("codex/2026/12/11");
        let pi_dir = root.join("pi/proj");
        fs::create_dir_all(&agy_dir).unwrap();
        fs::create_dir_all(&codex_dir).unwrap();
        fs::create_dir_all(&pi_dir).unwrap();

        // 1. Antigravity transcript.jsonl + transcript_full.jsonl (must be skipped!)
        let agy_lines = [
            serde_json::json!({
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>We decided to switch our primary backend service from Node.js to Rust for lower memory usage across concurrent agents.</USER_REQUEST>"
            })
            .to_string(),
            serde_json::json!({
                "type": "SYSTEM_MESSAGE",
                "content": "<relevant-context>Injected memory that must NOT be re-extracted</relevant-context>"
            })
            .to_string(),
            serde_json::json!({
                "type": "PLANNER_RESPONSE",
                "content": "Understood, Rust with a single Unix socket daemon will keep RSS under 10 MiB."
            })
            .to_string(),
            serde_json::json!({
                "type": "USER_INPUT",
                "content": "Also remember to always use SQLite WAL mode with a 5000ms busy timeout so concurrent readers never block."
            })
            .to_string(),
        ];
        fs::write(
            agy_dir.join("transcript.jsonl"),
            agy_lines.join("\n") + "\n",
        )
        .unwrap();
        fs::write(
            agy_dir.join("transcript_full.jsonl"),
            agy_lines.join("\n") + "\n",
        )
        .unwrap();

        // 2. Codex rollout-*.jsonl
        let codex_lines = [
            serde_json::json!({
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "developer",
                    "content": [{"type": "input_text", "text": "System prompt should be ignored"}]
                }
            })
            .to_string(),
            serde_json::json!({
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "<environment_context><cwd>/tmp</cwd></environment_context>\nPlease configure our deployment pipeline to run cargo clippy with -D warnings before every release build."}]
                }
            })
            .to_string(),
            serde_json::json!({
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Added cargo clippy --workspace --all-targets -- -D warnings to CI."}]
                }
            })
            .to_string(),
            serde_json::json!({
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "Great, and never run manual git tag commands; let GitHub Actions compute the semantic version automatically."}]
                }
            })
            .to_string(),
        ];
        fs::write(
            codex_dir.join("rollout-2026-12-11T01-00-00-abc.jsonl"),
            codex_lines.join("\n") + "\n",
        )
        .unwrap();

        // 3. pi *.jsonl
        let pi_lines = [
            serde_json::json!({
                "type": "message",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "For all TypeScript projects, I strongly prefer strict mode with noImplicitAny enabled and pnpm as the package manager."}]
                }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": "internal thought"},
                        {"type": "text", "text": "Noted: TypeScript strict mode + pnpm."}
                    ]
                }
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "Also keep our Grafana dashboards provisioned via Git rather than manual UI edits so reviews stay auditable."}]
                }
            })
            .to_string(),
        ];
        fs::write(
            pi_dir.join("2026-12-11-session.jsonl"),
            pi_lines.join("\n") + "\n",
        )
        .unwrap();

        let sources = vec![
            TranscriptSourceConfig {
                kind: "antigravity".into(),
                path: root.join("agy").to_string_lossy().into(),
                enabled: true,
            },
            TranscriptSourceConfig {
                kind: "codex".into(),
                path: root.join("codex").to_string_lossy().into(),
                enabled: true,
            },
            TranscriptSourceConfig {
                kind: "pi".into(),
                path: root.join("pi").to_string_lossy().into(),
                enabled: true,
            },
        ];

        let scan1 = scan_transcript_sources(&data_dir, &sources, 24, 12, 6000);
        assert_eq!(
            scan1.files_discovered, 3,
            "transcript_full.jsonl must be skipped"
        );
        assert_eq!(scan1.digests.len(), 3);
        assert!(scan1
            .digests
            .iter()
            .all(|d| !d.digest_text.contains("Injected memory that must NOT")));
        assert!(scan1
            .digests
            .iter()
            .all(|d| !d.digest_text.contains("System prompt should be ignored")));

        // Commit cursors and verify second scan finds 0 new digests!
        commit_scanned_cursors(&data_dir, &scan1.updated_cursors).unwrap();
        let scan2 = scan_transcript_sources(&data_dir, &sources, 24, 12, 6000);
        assert_eq!(scan2.digests.len(), 0);
        assert_eq!(scan2.files_skipped_cursor, 3);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_noise_filter_skips_short_and_trivial_sessions() {
        let root = temp_dir("noise");
        let data_dir = root.join("data");
        let pi_dir = root.join("pi");
        fs::create_dir_all(&pi_dir).unwrap();

        let trivial_lines = [
            serde_json::json!({
                "type": "message",
                "message": {"role": "user", "content": [{"type": "text", "text": "ok"}]}
            })
            .to_string(),
            serde_json::json!({
                "type": "message",
                "message": {"role": "user", "content": [{"type": "text", "text": "thanks!"}]}
            })
            .to_string(),
        ];
        fs::write(
            pi_dir.join("trivial.jsonl"),
            trivial_lines.join("\n") + "\n",
        )
        .unwrap();

        let sources = vec![TranscriptSourceConfig {
            kind: "pi".into(),
            path: pi_dir.to_string_lossy().into(),
            enabled: true,
        }];
        let scan = scan_transcript_sources(&data_dir, &sources, 24, 12, 6000);
        assert_eq!(scan.digests.len(), 0);
        assert_eq!(scan.files_skipped_noise, 1);

        let _ = fs::remove_dir_all(&root);
    }
}
