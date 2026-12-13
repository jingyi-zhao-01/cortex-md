use crate::tokenizer::estimate_tokens;
use crate::{StoredDoc, StoredTierTokens};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Debug, Clone, Default)]
pub struct NoteInput {
    pub domain: String,
    pub category: String,
    pub title: String,
    pub l0: String,
    pub overview: String,
    pub details: String,
    pub tags: Vec<String>,
    pub author: String,
}

/// Formats epoch milliseconds as an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
pub fn format_iso_utc(ts_ms: i64) -> String {
    let secs = ts_ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;

    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Parses an ISO-8601 UTC timestamp (or integer epoch ms) into epoch milliseconds.
pub fn parse_timestamp_ms(s: &str) -> Option<i64> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(n) = trimmed.parse::<i64>() {
        // Heuristic: < 10^11 is likely seconds, otherwise milliseconds.
        return Some(if n.abs() < 100_000_000_000 {
            n * 1000
        } else {
            n
        });
    }

    // Expect YYYY-MM-DD[T| ]HH:MM:SS[.fff][Z|±HH:MM]
    let bytes = trimmed.as_bytes();
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i64 = trimmed[0..4].parse().ok()?;
    let month: u32 = trimmed[5..7].parse().ok()?;
    let day: u32 = trimmed[8..10].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let days = days_from_civil(year, month, day);
    if bytes.len() == 10 {
        return Some(days * 86_400 * 1000);
    }

    if bytes.len() < 19 || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ') {
        return Some(days * 86_400 * 1000);
    }
    let hour: i64 = trimmed[11..13].parse().ok()?;
    let minute: i64 = trimmed[14..16].parse().ok()?;
    let second: i64 = trimmed[17..19].parse().ok()?;

    let mut idx = 19usize;
    let mut millis: i64 = 0;
    if idx < bytes.len() && bytes[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac = &trimmed[frac_start..idx];
        if !frac.is_empty() {
            let mut padded = frac.chars().take(3).collect::<String>();
            while padded.len() < 3 {
                padded.push('0');
            }
            millis = padded.parse().unwrap_or(0);
        }
    }

    let mut tz_offset_secs: i64 = 0;
    if idx < bytes.len() {
        let tz = &trimmed[idx..];
        if tz.starts_with('+') || tz.starts_with('-') {
            let sign = if tz.starts_with('+') { 1 } else { -1 };
            let rest = &tz[1..];
            let (h_str, m_str) = if let Some((h, m)) = rest.split_once(':') {
                (h, m)
            } else if rest.len() >= 4 {
                (&rest[0..2], &rest[2..4])
            } else {
                ("0", "0")
            };
            let tz_h: i64 = h_str.parse().unwrap_or(0);
            let tz_m: i64 = m_str.parse().unwrap_or(0);
            tz_offset_secs = sign * (tz_h * 3600 + tz_m * 60);
        }
    }

    let total_secs = days * 86_400 + hour * 3600 + minute * 60 + second - tz_offset_secs;
    Some(total_secs * 1000 + millis)
}

/// Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

/// Howard Hinnant's days-from-civil algorithm (days since 1970-01-01).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

#[derive(Default)]
struct Frontmatter {
    task_id: Option<String>,
    id: Option<String>,
    domain: Option<String>,
    category: Option<String>,
    title: Option<String>,
    l0: Option<String>,
    tags: Vec<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

fn unquote_yaml(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        let inner = &s[1..s.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        return s[1..s.len() - 1].replace("''", "'");
    }
    s.to_string()
}

fn quote_yaml(val: &str) -> String {
    let needs_quotes = val.is_empty()
        || val.starts_with(' ')
        || val.ends_with(' ')
        || val.contains(':')
        || val.contains('#')
        || val.contains('"')
        || val.contains('\'')
        || val.contains(['\n', '\r'])
        || val.contains('[')
        || val.contains(']')
        || val.contains('{')
        || val.contains('}')
        || val.starts_with('-')
        || val.starts_with('*')
        || val.starts_with('?')
        || val.starts_with('!');

    if !needs_quotes {
        return val.to_string();
    }

    let mut out = String::with_capacity(val.len() + 2);
    out.push('"');
    for c in val.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

fn parse_inline_tags(val: &str) -> Vec<String> {
    let trimmed = val.trim();
    let inner = if trimmed.starts_with('[') && trimmed.ends_with(']') {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    inner
        .split(',')
        .map(unquote_yaml)
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

fn split_frontmatter(normalized: &str) -> (Frontmatter, &str) {
    let mut fm = Frontmatter::default();
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (fm, normalized);
    };

    let mut end_offset = None;
    let mut offset = 0usize;
    for line in rest.split_inclusive('\n') {
        let stripped = line.trim_end_matches('\n').trim();
        if stripped == "---" {
            end_offset = Some((offset, offset + line.len()));
            break;
        }
        offset += line.len();
    }

    let Some((fm_end, body_start)) = end_offset else {
        return (fm, normalized);
    };

    let fm_block = &rest[..fm_end];
    let body = &rest[body_start..];
    let mut in_tags_list = false;

    for raw_line in fm_block.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if in_tags_list {
            if let Some(item) = trimmed.strip_prefix("- ") {
                let tag = unquote_yaml(item).trim().to_string();
                if !tag.is_empty() {
                    fm.tags.push(tag);
                }
                continue;
            } else if !raw_line.starts_with(' ') && !raw_line.starts_with('\t') {
                in_tags_list = false;
            }
        }

        let Some((k, v)) = trimmed.split_once(':') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match key.as_str() {
            "id" => {
                let s = unquote_yaml(val);
                if !s.is_empty() {
                    fm.id = Some(s);
                }
            }
            "task_id" => fm.task_id = Some(unquote_yaml(val)),
            "domain" => {
                let s = unquote_yaml(val);
                if !s.is_empty() {
                    fm.domain = Some(s);
                }
            }
            "category" => {
                let s = unquote_yaml(val);
                if !s.is_empty() {
                    fm.category = Some(s);
                }
            }
            "title" => {
                let s = unquote_yaml(val);
                if !s.is_empty() {
                    fm.title = Some(s);
                }
            }
            "l0" | "summary" => {
                let s = unquote_yaml(val);
                if !s.is_empty() {
                    fm.l0 = Some(s);
                }
            }
            "tags" => {
                if val.is_empty() {
                    in_tags_list = true;
                } else {
                    fm.tags.extend(parse_inline_tags(val));
                }
            }
            "created_at" | "createdat" => {
                let s = unquote_yaml(val);
                if !s.is_empty() {
                    fm.created_at = Some(s);
                }
            }
            "updated_at" | "updatedat" => {
                let s = unquote_yaml(val);
                if !s.is_empty() {
                    fm.updated_at = Some(s);
                }
            }
            _ => {}
        }
    }

    (fm, body)
}

fn normalize_rel_path(rel_path: &str) -> String {
    let mut s = rel_path.replace('\\', "/");
    while let Some(stripped) = s.strip_prefix("./") {
        s = stripped.to_string();
    }
    s.trim_start_matches('/').to_string()
}

fn infer_domain_from_path(norm_path: &str) -> String {
    if norm_path.starts_with("global/") {
        return "global".to_string();
    }
    if let Some(rest) = norm_path.strip_prefix("domains/") {
        if let Some((domain, _)) = rest.split_once('/') {
            if !domain.is_empty() {
                return domain.to_string();
            }
        }
    }
    "global".to_string()
}

fn filename_stem(norm_path: &str) -> String {
    let file = norm_path.rsplit('/').next().unwrap_or(norm_path);
    file.strip_suffix(".md").unwrap_or(file).to_string()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i >= max_chars {
            break;
        }
        out.push(c);
    }
    out.trim().to_string()
}

fn first_sentence(text: &str, max_chars: usize) -> String {
    let mut candidate = String::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with("```") {
            continue;
        }
        let cleaned = t.trim_start_matches("- ").trim_start_matches("* ").trim();
        if !cleaned.is_empty() {
            candidate = cleaned.to_string();
            break;
        }
    }
    if candidate.is_empty() {
        return String::new();
    }

    // Stop at first sentence terminator (`. `, `! `, `? `, `。`, `！`, `？`).
    let chars: Vec<char> = candidate.chars().collect();
    for i in 0..chars.len() {
        let c = chars[i];
        let is_cjk_end = matches!(c, '。' | '！' | '？');
        let is_ascii_end =
            matches!(c, '.' | '!' | '?') && (i + 1 == chars.len() || chars[i + 1].is_whitespace());
        if is_cjk_end || is_ascii_end {
            let sent: String = chars[..=i].iter().collect();
            return truncate_chars(&sent, max_chars);
        }
    }

    truncate_chars(&candidate, max_chars)
}

fn fallback_l1(body: &str, max_chars: usize) -> String {
    let mut headings: Vec<String> = Vec::new();
    let mut first_para: Vec<String> = Vec::new();
    let mut in_para = false;
    let mut para_done = false;
    let mut in_code = false;

    for line in body.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        if t.starts_with('#') {
            let h = t.trim_start_matches('#').trim();
            if !h.is_empty() {
                headings.push(h.to_string());
            }
            if in_para {
                para_done = true;
            }
            continue;
        }
        if t.is_empty() {
            if in_para {
                para_done = true;
            }
            continue;
        }
        if !para_done {
            in_para = true;
            first_para.push(t.to_string());
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if !headings.is_empty() {
        parts.push(headings.join(" | "));
    }
    if !first_para.is_empty() {
        parts.push(first_para.join(" "));
    }
    truncate_chars(&parts.join("\n"), max_chars)
}

fn extract_sections(body: &str) -> (Option<String>, Option<String>, Option<String>) {
    let mut h1: Option<String> = None;
    let mut overview_lines: Vec<&str> = Vec::new();
    let mut details_lines: Vec<&str> = Vec::new();
    let mut has_overview = false;
    let mut has_details = false;

    enum Section {
        None,
        Overview,
        Details,
        Other,
    }
    let mut current = Section::None;
    let mut in_code = false;

    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_code = !in_code;
        }
        if !in_code {
            if let Some(title) = trimmed.strip_prefix("# ") {
                if h1.is_none() {
                    let t = title.trim();
                    if !t.is_empty() {
                        h1 = Some(t.to_string());
                    }
                }
                continue;
            }
            if let Some(h2) = trimmed.strip_prefix("## ") {
                let heading = h2.trim().to_ascii_lowercase();
                if heading == "overview" {
                    current = Section::Overview;
                    has_overview = true;
                    continue;
                } else if heading == "details" {
                    current = Section::Details;
                    has_details = true;
                    continue;
                } else {
                    current = Section::Other;
                    continue;
                }
            }
        }

        match current {
            Section::Overview => overview_lines.push(line),
            Section::Details => details_lines.push(line),
            Section::None | Section::Other => {}
        }
    }

    let overview = if has_overview {
        Some(overview_lines.join("\n").trim().to_string())
    } else {
        None
    };
    let details = if has_details {
        Some(details_lines.join("\n").trim().to_string())
    } else {
        None
    };

    (h1, overview, details)
}

fn sha256_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// Parses a Markdown memory document (with optional frontmatter and `## Overview` / `## Details`
/// sections, or plain Markdown fallback) into a `StoredDoc`.
pub fn parse_memory_markdown(raw: &str, rel_path: &str, mtime_ms: i64) -> StoredDoc {
    let normalized = raw.replace("\r\n", "\n");
    let norm_path = normalize_rel_path(rel_path);
    let (fm, body) = split_frontmatter(&normalized);
    let (h1, overview_sec, details_sec) = extract_sections(body);

    let domain = fm
        .domain
        .unwrap_or_else(|| infer_domain_from_path(&norm_path));

    let id = fm.id.unwrap_or_else(|| {
        norm_path
            .strip_suffix(".md")
            .unwrap_or(&norm_path)
            .to_string()
    });

    let category = fm.category.unwrap_or_else(|| "note".to_string());

    let title = fm.title.or(h1).unwrap_or_else(|| filename_stem(&norm_path));

    let l1 = overview_sec
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_l1(body, 500));

    let l2 = details_sec
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| body.trim().to_string());

    let l0 = fm.l0.unwrap_or_else(|| {
        let from_body = first_sentence(body, 180);
        if !from_body.is_empty() {
            from_body
        } else {
            truncate_chars(&title, 180)
        }
    });

    let created_at_ms = fm
        .created_at
        .as_deref()
        .and_then(parse_timestamp_ms)
        .unwrap_or(mtime_ms);
    let updated_at_ms = fm
        .updated_at
        .as_deref()
        .and_then(parse_timestamp_ms)
        .unwrap_or(mtime_ms);

    let tokens = StoredTierTokens {
        uri: estimate_tokens(&norm_path),
        l0: estimate_tokens(&l0),
        l1: estimate_tokens(&l1),
        l2: estimate_tokens(&l2),
    };

    StoredDoc {
        id,
        task_id: fm.task_id,
        uri: norm_path,
        domain,
        category,
        title,
        l0,
        l1,
        l2,
        tags: fm.tags,
        tokens,
        content_hash: sha256_hex(raw),
        embed_model: String::new(),
        embedding: None,
        created_at_ms,
        updated_at_ms,
        accesses: Vec::new(),
    }
}

/// Renders a `NoteInput` into canonical frontmatter + `## Overview` + `## Details` Markdown.
pub fn render_memory_markdown(id: &str, note: &NoteInput, now_iso: &str) -> String {
    render_scoped_markdown(id, note, now_iso, None)
}

pub(crate) fn render_scoped_markdown(
    id: &str,
    note: &NoteInput,
    now_iso: &str,
    task: Option<&str>,
) -> String {
    let domain = if note.domain.trim().is_empty() {
        "global"
    } else {
        note.domain.trim()
    };
    let category = if note.category.trim().is_empty() {
        "note"
    } else {
        note.category.trim()
    };
    let title = if note.title.trim().is_empty() {
        id
    } else {
        note.title.trim()
    };
    let l0 = if note.l0.trim().is_empty() {
        first_sentence(&note.overview, 180)
    } else {
        note.l0.trim().to_string()
    };

    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("id: {}\n", quote_yaml(id)));
    if let Some(task) = task {
        out.push_str(&format!("task_id: {}\n", quote_yaml(task)));
    }
    out.push_str(&format!("domain: {}\n", quote_yaml(domain)));
    out.push_str(&format!("category: {}\n", quote_yaml(category)));
    out.push_str(&format!("title: {}\n", quote_yaml(title)));
    out.push_str(&format!("l0: {}\n", quote_yaml(&l0)));
    if !note.tags.is_empty() {
        let rendered_tags: Vec<String> = note
            .tags
            .iter()
            .map(|t| t.trim())
            .filter(|t| !t.is_empty())
            .map(quote_yaml)
            .collect();
        out.push_str(&format!("tags: [{}]\n", rendered_tags.join(", ")));
    } else {
        out.push_str("tags: []\n");
    }
    if !note.author.trim().is_empty() {
        out.push_str(&format!("author: {}\n", quote_yaml(note.author.trim())));
    }
    out.push_str(&format!("created_at: {}\n", quote_yaml(now_iso)));
    out.push_str(&format!("updated_at: {}\n", quote_yaml(now_iso)));
    out.push_str("---\n\n");
    out.push_str(&format!("# {title}\n\n"));
    out.push_str("## Overview\n\n");
    out.push_str(note.overview.trim());
    out.push_str("\n\n## Details\n\n");
    out.push_str(note.details.trim());
    out.push('\n');
    out
}

/// Extracts normalized directory path segments from a relative document URI.
///
/// Examples:
/// - `domains/strategy-tester/entities/aws/ec2.md` -> `["strategy-tester", "entities", "aws"]`
/// - `global/preferences/hyprland/blur.md` -> `["global", "preferences", "hyprland"]`
/// - `global/alpha.md` -> `["global"]`
pub fn extract_path_segments(uri: &str) -> Vec<String> {
    let norm = normalize_rel_path(uri);
    let dir_part = match norm.rsplit_once('/') {
        Some((dir, _)) => dir,
        None => return Vec::new(),
    };
    let mut segments: Vec<String> = dir_part
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    if segments.first().map(String::as_str) == Some("domains") && segments.len() > 1 {
        segments.remove(0);
    }
    segments
}

/// Returns space-separated normalized directory path segments for FTS5 indexing.
/// Omits a bare `"global"` root segment so it does not add noise across all global docs.
pub fn path_segments_for_fts(uri: &str) -> String {
    let segments = extract_path_segments(uri);
    let filtered: Vec<&str> = segments
        .iter()
        .map(String::as_str)
        .filter(|s| *s != "global")
        .collect();
    filtered.join(" ")
}

/// Returns the `[domain/subdir]` prefix text (without brackets) for embedding inputs.
pub fn embed_path_prefix(domain: &str, uri: &str) -> String {
    let segments = extract_path_segments(uri);
    if segments.is_empty() {
        domain.to_string()
    } else {
        segments.join("/")
    }
}

/// Renders an auto-generated hierarchical L0 `INDEX.md` for a directory, listing
/// direct child subdirectories first (with recursive doc counts) and direct `.md`
/// documents with `[hits: N | reads: M]` counts.
pub fn render_directory_index(
    heading: &str,
    dir_rel_prefix: &str,
    subdirs: &[(String, usize)],
    docs: &[StoredDoc],
    hit_counts: &HashMap<String, (usize, usize)>,
) -> String {
    let mut sorted_subdirs: Vec<(&str, usize)> = subdirs
        .iter()
        .map(|(name, count)| (name.as_str(), *count))
        .collect();
    sorted_subdirs.sort_by(|a, b| a.0.cmp(b.0));

    let mut sorted_docs: Vec<&StoredDoc> = docs.iter().collect();
    sorted_docs.sort_by(|a, b| {
        let (a_hits, a_reads) = hit_counts.get(&a.id).copied().unwrap_or((0, 0));
        let (b_hits, b_reads) = hit_counts.get(&b.id).copied().unwrap_or((0, 0));
        b_hits
            .cmp(&a_hits)
            .then_with(|| b_reads.cmp(&a_reads))
            .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
            .then_with(|| a.id.cmp(&b.id))
    });

    let total_docs: usize =
        sorted_docs.len() + sorted_subdirs.iter().map(|(_, c)| *c).sum::<usize>();

    let mut out = String::new();
    out.push_str(&format!("# {heading} Index\n\n"));
    out.push_str(&format!(
        "<!-- auto-generated by cortex-store; {total_docs} documents -->\n\n"
    ));

    if sorted_subdirs.is_empty() && sorted_docs.is_empty() {
        out.push_str("_No documents indexed yet._\n");
        return out;
    }

    if !sorted_subdirs.is_empty() {
        out.push_str("## Subdirectories\n\n");
        for (name, count) in &sorted_subdirs {
            let label = if *count == 1 { "doc" } else { "docs" };
            out.push_str(&format!(
                "- **[{name}/]({name}/INDEX.md)** — {count} {label}\n"
            ));
        }
        if !sorted_docs.is_empty() {
            out.push('\n');
        }
    }

    if !sorted_docs.is_empty() {
        if !sorted_subdirs.is_empty() {
            out.push_str("## Documents\n\n");
        }
        let prefix = if dir_rel_prefix.is_empty() {
            String::new()
        } else if dir_rel_prefix.ends_with('/') {
            dir_rel_prefix.to_string()
        } else {
            format!("{dir_rel_prefix}/")
        };

        for doc in sorted_docs {
            let rel_link = doc.uri.strip_prefix(&prefix).unwrap_or(&doc.uri);
            let (hits, reads) = hit_counts.get(&doc.id).copied().unwrap_or((0, 0));
            out.push_str(&format!(
                "- **[{}]({})** (`{}`, {}) [hits: {} | reads: {}]: {}\n",
                doc.title, rel_link, doc.id, doc.category, hits, reads, doc.l0
            ));
        }
    }

    out
}

/// Renders an auto-generated L0 `INDEX.md` for a domain.
pub fn render_domain_index(domain: &str, docs: &[StoredDoc]) -> String {
    let prefix = if domain == "global" {
        "global/".to_string()
    } else {
        format!("domains/{domain}/")
    };
    render_directory_index(domain, &prefix, &[], docs, &HashMap::new())
}
