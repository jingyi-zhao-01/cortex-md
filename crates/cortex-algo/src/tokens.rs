use std::collections::HashSet;

/// Returns true if the character belongs to CJK / Kana / Hangul scripts or CJK punctuation.
#[inline]
fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x1100..=0x11FF   // Hangul Jamo
        | 0x2E80..=0x2FFF // CJK Radicals / Kangxi
        | 0x3000..=0x303F // CJK Symbols and Punctuation
        | 0x3040..=0x309F // Hiragana
        | 0x30A0..=0x30FF // Katakana
        | 0x3130..=0x318F // Hangul Compatibility Jamo
        | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
        | 0x4E00..=0x9FFF // CJK Unified Ideographs
        | 0xAC00..=0xD7AF // Hangul Syllables
        | 0xF900..=0xFAFF // CJK Compatibility Ideographs
        | 0xFF00..=0xFFEF // Halfwidth and Fullwidth Forms
        | 0x20000..=0x2FA1F // CJK Extensions B-F & Compatibility Supplement
    )
}

/// Returns true if the character is a CJK/Kana/Hangul word character (excluding punctuation/spaces).
#[inline]
fn is_cjk_word_char(c: char) -> bool {
    matches!(
        c as u32,
        0x1100..=0x11FF
        | 0x3040..=0x309F
        | 0x30A0..=0x30FF
        | 0x3130..=0x318F
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xAC00..=0xD7AF
        | 0xF900..=0xFAFF
        | 0x20000..=0x2FA1F
    )
}

/// CJK-aware token count estimator.
///
/// Counts CJK/Kana/Hangul characters at ~0.7 tokens/char (~1.43 chars/token)
/// and non-CJK characters at ~0.25 tokens/char (4 chars/token).
/// Returns 0 for empty strings and at least 1 for any non-empty string.
pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }

    let mut cjk_count: usize = 0;
    let mut other_count: usize = 0;

    for c in text.chars() {
        if is_cjk_char(c) {
            cjk_count += 1;
        } else {
            other_count += 1;
        }
    }

    let cjk_tokens = (cjk_count as f64 * 0.7).ceil() as usize;
    let other_tokens = (other_count as f64 / 4.0).ceil() as usize;
    (cjk_tokens + other_tokens).max(1)
}

/// Tokenizes text into a set of normalized tokens for Jaccard similarity.
///
/// - Splits ASCII/Latin identifiers on non-alphanumerics (`snake_case`, `kebab-case`, punctuation)
///   and `camelCase` / `PascalCase` / acronym boundaries (`HTTPServer` -> `http`, `server`).
/// - Extracts overlapping CJK bigrams for runs of length >= 2, and single-character fallback
///   for isolated CJK characters.
pub fn tokenize_for_similarity(text: &str) -> HashSet<String> {
    let mut tokens = HashSet::new();
    let mut cjk_run: Vec<char> = Vec::new();
    let mut ascii_run: Vec<char> = Vec::new();

    let flush_cjk = |run: &mut Vec<char>, out: &mut HashSet<String>| {
        if run.is_empty() {
            return;
        }
        if run.len() == 1 {
            out.insert(run[0].to_string());
        } else {
            for pair in run.windows(2) {
                let mut s = String::with_capacity(8);
                s.push(pair[0]);
                s.push(pair[1]);
                out.insert(s);
            }
        }
        run.clear();
    };

    let flush_ascii = |run: &mut Vec<char>, out: &mut HashSet<String>| {
        if run.is_empty() {
            return;
        }
        let len = run.len();
        let mut start = 0;
        for i in 1..len {
            let prev = run[i - 1];
            let curr = run[i];
            let next = run.get(i + 1).copied();

            let is_boundary = (prev.is_lowercase() && curr.is_uppercase())
                || (prev.is_ascii_digit() && curr.is_alphabetic())
                || (prev.is_alphabetic() && curr.is_ascii_digit())
                || (prev.is_uppercase()
                    && curr.is_uppercase()
                    && next.is_some_and(|n| n.is_lowercase()));

            if is_boundary {
                let piece: String = run[start..i]
                    .iter()
                    .flat_map(|c| c.to_lowercase())
                    .collect();
                if !piece.is_empty() {
                    out.insert(piece);
                }
                start = i;
            }
        }
        let piece: String = run[start..len]
            .iter()
            .flat_map(|c| c.to_lowercase())
            .collect();
        if !piece.is_empty() {
            out.insert(piece);
        }
        run.clear();
    };

    for c in text.chars() {
        if is_cjk_word_char(c) {
            flush_ascii(&mut ascii_run, &mut tokens);
            cjk_run.push(c);
        } else if c.is_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            ascii_run.push(c);
        } else {
            flush_cjk(&mut cjk_run, &mut tokens);
            flush_ascii(&mut ascii_run, &mut tokens);
        }
    }

    flush_cjk(&mut cjk_run, &mut tokens);
    flush_ascii(&mut ascii_run, &mut tokens);

    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimate_tokens_handles_empty_ascii_and_cjk() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("a"), 1);
        assert_eq!(estimate_tokens(" "), 1);
        assert_eq!(estimate_tokens("hello world!"), 3); // 12 / 4 = 3
        assert_eq!(estimate_tokens("你好世界"), 3); // ceil(4 * 0.7) = 3
                                                    // Mixed English + CJK
        let mixed = estimate_tokens("Rust内存管理");
        assert_eq!(mixed, 1 + 3); // ceil(4/4) + ceil(4*0.7)
    }

    #[test]
    fn tokenize_splits_camel_snake_and_cjk_bigrams() {
        let tokens = tokenize_for_similarity("getHTTPResponse_v2 内存管理 树");
        assert!(tokens.contains("get"));
        assert!(tokens.contains("http"));
        assert!(tokens.contains("response"));
        assert!(tokens.contains("v"));
        assert!(tokens.contains("2"));
        assert!(tokens.contains("内存"));
        assert!(tokens.contains("存管"));
        assert!(tokens.contains("管理"));
        assert!(tokens.contains("树"));
    }
}
