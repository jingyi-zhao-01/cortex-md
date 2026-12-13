use crate::markdown::{format_iso_utc, parse_memory_markdown, render_memory_markdown, NoteInput};
use crate::StoredDoc;
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static ATOMIC_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct WriteReceipt {
    pub id: String,
    pub path: PathBuf,
    pub filename: String,
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn now_epoch_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn thread_id_hash() -> u64 {
    let mut hasher = DefaultHasher::new();
    std::thread::current().id().hash(&mut hasher);
    hasher.finish()
}

fn slugify(s: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "note".to_string()
    } else {
        trimmed
    }
}

fn domain_dir(data_dir: &Path, domain: &str) -> PathBuf {
    let d = domain.trim();
    if d.is_empty() || d == "global" {
        data_dir.join("global")
    } else {
        data_dir.join("domains").join(d)
    }
}

/// Atomically writes `content` to `dir/filename` using a unique temporary file
/// `.tmp-<pid>-<tid>-<nanos>-<seq>` followed by `fs::rename`.
pub(crate) fn atomic_write_file(
    dir: &Path,
    filename: &str,
    content: &str,
) -> Result<PathBuf, String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("failed to create directory {}: {e}", dir.display()))?;

    let pid = std::process::id();
    let tid = thread_id_hash();
    let nanos = now_epoch_nanos();
    let seq = ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".tmp-{pid}-{tid:x}-{nanos}-{seq}");
    let tmp_path = dir.join(&tmp_name);
    let final_path = dir.join(filename);

    let write_res = (|| -> Result<(), String> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("failed to create temp file {}: {e}", tmp_path.display()))?;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("failed to write temp file {}: {e}", tmp_path.display()))?;
        f.flush()
            .map_err(|e| format!("failed to flush temp file {}: {e}", tmp_path.display()))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(e) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "failed to atomically rename {} -> {}: {e}",
            tmp_path.display(),
            final_path.display()
        ));
    }

    Ok(final_path)
}

fn generate_unique_note_id(note: &NoteInput, ts_ms: i64) -> (String, String) {
    let pid = std::process::id();
    let seq = ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
    let slug = slugify(&note.title);
    let id = format!("{ts_ms}-{pid}-{seq}-{slug}");
    let filename = format!("{id}.md");
    (id, filename)
}

/// Atomically writes a note into `<data_dir>/inbox/`.
pub fn write_inbox_note(data_dir: &Path, note: &NoteInput) -> Result<WriteReceipt, String> {
    write_note(data_dir, note, false, None)
}

pub fn write_direct_note(data_dir: &Path, note: &NoteInput) -> Result<WriteReceipt, String> {
    write_note(data_dir, note, true, None)
}

pub(crate) fn write_note(
    data_dir: &Path,
    note: &NoteInput,
    direct: bool,
    task: Option<&str>,
) -> Result<WriteReceipt, String> {
    let ts_ms = now_epoch_ms();
    let now_iso = format_iso_utc(ts_ms);
    let (id, filename) = generate_unique_note_id(note, ts_ms);
    let rendered = crate::markdown::render_scoped_markdown(&id, note, &now_iso, task);
    let target_dir = if direct {
        domain_dir(data_dir, &note.domain)
    } else {
        data_dir.join("inbox")
    };
    let path = atomic_write_file(&target_dir, &filename, &rendered)?;

    Ok(WriteReceipt { id, path, filename })
}

/// Lists all Markdown notes currently staged in `<data_dir>/inbox/`.
pub fn list_inbox_notes(data_dir: &Path) -> Result<Vec<(String, StoredDoc)>, String> {
    let inbox_dir = data_dir.join("inbox");
    if !inbox_dir.exists() {
        return Ok(Vec::new());
    }

    let entries = fs::read_dir(&inbox_dir)
        .map_err(|e| format!("failed to read inbox dir {}: {e}", inbox_dir.display()))?;

    let mut notes = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("failed to read inbox entry: {e}"))?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if fname.starts_with('.') || !fname.ends_with(".md") {
            continue;
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("failed to read inbox note {}: {e}", path.display()))?;
        let mtime_ms = fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or_else(now_epoch_ms);

        let rel_path = format!("inbox/{fname}");
        let doc = parse_memory_markdown(&raw, &rel_path, mtime_ms);
        notes.push((fname.to_string(), doc));
    }

    notes.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(notes)
}

/// Promotes a staged inbox note into `global/` or `domains/<domain>/` atomically,
/// removing the original inbox file on success.
pub fn promote_inbox_note(
    data_dir: &Path,
    filename: &str,
    target_domain: Option<&str>,
) -> Result<WriteReceipt, String> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        return Err(format!("invalid inbox filename: {filename}"));
    }

    let src_path = data_dir.join("inbox").join(filename);
    if !src_path.is_file() {
        return Err(format!("inbox note not found: {}", src_path.display()));
    }

    let raw = fs::read_to_string(&src_path)
        .map_err(|e| format!("failed to read inbox note {}: {e}", src_path.display()))?;
    let mtime_ms = fs::metadata(&src_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_epoch_ms);

    let doc = parse_memory_markdown(&raw, &format!("inbox/{filename}"), mtime_ms);
    let dest_domain = target_domain
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if doc.domain.trim().is_empty() {
                "global"
            } else {
                doc.domain.as_str()
            }
        });

    if doc.task_id.is_some() && dest_domain != doc.domain {
        return Err("Cannot move a task-bound inbox note to another domain".into());
    }
    let content_to_write = if dest_domain != doc.domain {
        let now_iso = format_iso_utc(now_epoch_ms());
        let updated_note = NoteInput {
            domain: dest_domain.to_string(),
            category: doc.category.clone(),
            title: doc.title.clone(),
            l0: doc.l0.clone(),
            overview: doc.l1.clone(),
            details: doc.l2.clone(),
            tags: doc.tags.clone(),
            author: String::new(),
        };
        render_memory_markdown(&doc.id, &updated_note, &now_iso)
    } else {
        raw
    };

    let dest_dir = domain_dir(data_dir, dest_domain);
    let dest_path = atomic_write_file(&dest_dir, filename, &content_to_write)?;
    fs::remove_file(&src_path).map_err(|e| {
        format!(
            "failed to remove promoted inbox note {}: {e}",
            src_path.display()
        )
    })?;

    Ok(WriteReceipt {
        id: doc.id,
        path: dest_path,
        filename: filename.to_string(),
    })
}
