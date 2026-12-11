use std::collections::HashSet;

/// Returns true if the character is a CJK ideograph or Kana/Hangul character
/// that benefits from bigram tokenization in FTS5.
#[inline]
pub fn is_cjk(c: char) -> bool {
    let u = c as u32;
    matches!(
        u,
        0x3040..=0x30FF // Hiragana & Katakana
            | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
            | 0x20000..=0x2A6DF // CJK Unified Ideographs Extension B
            | 0x2A700..=0x2B73F // Extension C
            | 0x2B740..=0x2B81F // Extension D
            | 0x2B820..=0x2CEAF // Extension E/F
    )
}

/// Splits an ASCII/code identifier on `snake_case` underscores and `camelCase` boundaries.
/// Always preserves the original lowercased identifier first, followed by distinct sub-parts.
fn split_code_identifier(ident: &str, out: &mut Vec<String>) {
    let trimmed = ident.trim_matches('_');
    if trimmed.is_empty() {
        return;
    }

    let full_lower = trimmed.to_ascii_lowercase();
    out.push(full_lower.clone());

    let mut sub_parts: Vec<String> = Vec::new();

    for segment in trimmed.split('_') {
        if segment.is_empty() {
            continue;
        }
        let chars: Vec<char> = segment.chars().collect();
        let mut start = 0usize;
        for i in 1..chars.len() {
            let prev = chars[i - 1];
            let curr = chars[i];
            let next = chars.get(i + 1).copied();

            let boundary = (prev.is_ascii_lowercase() && curr.is_ascii_uppercase())
                || (prev.is_ascii_uppercase()
                    && curr.is_ascii_uppercase()
                    && next.is_some_and(|n| n.is_ascii_lowercase()))
                || (prev.is_ascii_alphabetic() && curr.is_ascii_digit())
                || (prev.is_ascii_digit() && curr.is_ascii_alphabetic());

            if boundary {
                let part: String = chars[start..i]
                    .iter()
                    .collect::<String>()
                    .to_ascii_lowercase();
                if !part.is_empty() {
                    sub_parts.push(part);
                }
                start = i;
            }
        }
        let tail: String = chars[start..]
            .iter()
            .collect::<String>()
            .to_ascii_lowercase();
        if !tail.is_empty() {
            sub_parts.push(tail);
        }
    }

    // Also include whole underscore segments if there were underscores and camelCase inside them.
    if trimmed.contains('_') {
        for segment in trimmed.split('_') {
            if !segment.is_empty() {
                let seg_lower = segment.to_ascii_lowercase();
                if !sub_parts.contains(&seg_lower) {
                    sub_parts.push(seg_lower);
                }
            }
        }
    }

    for part in sub_parts {
        if part != full_lower {
            out.push(part);
        }
    }
}

/// Tokenizes arbitrary text into normalized FTS5 tokens:
/// - Overlapping CJK bigrams (plus single CJK chars for 1-char runs)
/// - `camelCase` and `snake_case` code identifiers (original + split sub-tokens)
/// - Lowercased ASCII and Unicode alphanumeric terms
pub fn tokenize_fts_terms(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut i = 0;

    while i < n {
        let c = chars[i];
        if is_cjk(c) {
            let start = i;
            while i < n && is_cjk(chars[i]) {
                i += 1;
            }
            let run = &chars[start..i];
            if run.len() == 1 {
                tokens.push(run[0].to_string());
            } else {
                for win in run.windows(2) {
                    let mut bg = String::with_capacity(8);
                    bg.push(win[0]);
                    bg.push(win[1]);
                    tokens.push(bg);
                }
            }
        } else if c.is_ascii_alphanumeric() || c == '_' {
            let start = i;
            while i < n && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let ident: String = chars[start..i].iter().collect();
            split_code_identifier(&ident, &mut tokens);
        } else if c.is_alphanumeric() {
            let start = i;
            while i < n && chars[i].is_alphanumeric() && !is_cjk(chars[i]) && !chars[i].is_ascii() {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect::<String>().to_lowercase();
            if !word.is_empty() {
                tokens.push(word);
            }
        } else {
            i += 1;
        }
    }

    tokens
}

/// Prepares text for indexing into an SQLite FTS5 (`unicode61`) virtual table.
pub fn prepare_fts_text(text: &str) -> String {
    tokenize_fts_terms(text).join(" ")
}

/// Safely converts arbitrary user query text into a quoted FTS5 OR expression.
/// Never produces SQLite FTS5 syntax errors on quotes, colons, dashes, slashes, `*`, etc.
pub fn prepare_fts_query(raw_query: &str) -> String {
    let raw_terms = tokenize_fts_terms(raw_query);
    let mut seen: HashSet<String> = HashSet::with_capacity(raw_terms.len());
    let mut quoted: Vec<String> = Vec::new();

    for term in raw_terms {
        if seen.insert(term.clone()) {
            let escaped = term.replace('"', "\"\"");
            quoted.push(format!("\"{escaped}\""));
            if quoted.len() >= 64 {
                break;
            }
        }
    }

    quoted.join(" OR ")
}

/// CJK-aware approximate token count estimator.
pub fn estimate_tokens(text: &str) -> usize {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0;
    }

    let mut cjk_chars = 0usize;
    let mut other_chars = 0usize;

    for c in trimmed.chars() {
        if is_cjk(c) {
            cjk_chars += 1;
        } else {
            other_chars += 1;
        }
    }

    let est = (cjk_chars as f64) + (other_chars as f64 / 4.0);
    est.ceil().max(1.0) as usize
}
