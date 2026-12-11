use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::tokens::tokenize_for_similarity;

/// Computes cosine similarity between two equal-length float slices.
///
/// Written as a tight loop over slice iterators for LLVM auto-vectorization.
/// Returns `0.0` on empty, mismatched-length, or zero-norm inputs.
#[inline]
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }

    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;

    for (&x, &y) in a.iter().zip(b.iter()) {
        let xf = x as f64;
        let yf = y as f64;
        dot += xf * yf;
        norm_a += xf * xf;
        norm_b += yf * yf;
    }

    let denom = (norm_a * norm_b).sqrt();
    if denom == 0.0 || !denom.is_finite() {
        return 0.0;
    }
    (dot / denom).clamp(-1.0, 1.0)
}

/// Computes Jaccard similarity `|A ∩ B| / |A ∪ B|` between two token sets.
/// Returns `0.0` when both sets are empty.
pub fn jaccard_similarity(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 0.0;
    }
    let (small, large) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let intersection = small.iter().filter(|tok| large.contains(*tok)).count();
    let union = a.len() + b.len() - intersection;
    if union == 0 {
        0.0
    } else {
        intersection as f64 / union as f64
    }
}

pub struct MmrCandidate<'a> {
    pub id: &'a str,
    pub score: f64,
    pub text: String,
    pub embedding: Option<&'a [f32]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MmrSelection {
    pub id: String,
    pub mmr_score: f64,
    pub max_sim_to_selected: f64,
}

/// Maximal Marginal Relevance (MMR) diversity-aware selection.
///
/// Filters candidates with `score >= min_relevance`, normalizes relevance to `[0, 1]`,
/// and iteratively selects up to `limit` items maximizing:
/// `lambda * rel(d) - (1 - lambda) * max_{s in selected} sim(d, s)`.
///
/// Uses cosine similarity when both items have equal-length non-empty embeddings,
/// falling back to CJK+code-aware Jaccard similarity otherwise.
pub fn select_mmr(
    candidates: &[MmrCandidate<'_>],
    limit: usize,
    lambda: f64,
    min_relevance: f64,
) -> Vec<MmrSelection> {
    if limit == 0 || candidates.is_empty() {
        return Vec::new();
    }

    let eligible: Vec<&MmrCandidate<'_>> = candidates
        .iter()
        .filter(|c| c.score >= min_relevance)
        .collect();
    if eligible.is_empty() {
        return Vec::new();
    }

    let k = limit.min(eligible.len());
    let lambda = lambda.clamp(0.0, 1.0);
    let max_score = eligible
        .iter()
        .map(|c| c.score)
        .fold(0.0_f64, |acc, s| acc.max(s));

    let norm_scores: Vec<f64> = eligible
        .iter()
        .map(|c| {
            if max_score > 0.0 {
                (c.score / max_score).clamp(0.0, 1.0)
            } else {
                0.0
            }
        })
        .collect();

    // Lazily precompute token sets only if at least one candidate lacks a usable embedding
    // or embeddings have differing dimensions.
    let all_same_emb = {
        let first_len = eligible
            .first()
            .and_then(|c| c.embedding)
            .map(|e| e.len())
            .unwrap_or(0);
        first_len > 0
            && eligible
                .iter()
                .all(|c| c.embedding.is_some_and(|e| e.len() == first_len))
    };

    let token_sets: Vec<HashSet<String>> = if all_same_emb {
        Vec::new()
    } else {
        eligible
            .iter()
            .map(|c| tokenize_for_similarity(&c.text))
            .collect()
    };

    let pair_sim = |i: usize, j: usize| -> f64 {
        if let (Some(ea), Some(eb)) = (eligible[i].embedding, eligible[j].embedding) {
            if !ea.is_empty() && ea.len() == eb.len() {
                return cosine_similarity(ea, eb).max(0.0);
            }
        }
        jaccard_similarity(&token_sets[i], &token_sets[j])
    };

    let n = eligible.len();
    let mut selected_flags = vec![false; n];
    let mut max_sim = vec![0.0_f64; n];
    let mut results = Vec::with_capacity(k);

    for step in 0..k {
        let mut best_idx: Option<usize> = None;
        let mut best_mmr = f64::NEG_INFINITY;

        for i in 0..n {
            if selected_flags[i] {
                continue;
            }
            let sim_penalty = if step == 0 { 0.0 } else { max_sim[i] };
            let mmr = lambda * norm_scores[i] - (1.0 - lambda) * sim_penalty;

            let is_better = match best_idx {
                None => true,
                Some(prev) => {
                    let cmp = mmr.total_cmp(&best_mmr);
                    cmp.is_gt()
                        || (cmp.is_eq()
                            && eligible[i]
                                .score
                                .total_cmp(&eligible[prev].score)
                                .then_with(|| eligible[prev].id.cmp(eligible[i].id))
                                .is_gt())
                }
            };

            if is_better {
                best_idx = Some(i);
                best_mmr = mmr;
            }
        }

        let chosen = match best_idx {
            Some(idx) => idx,
            None => break,
        };

        selected_flags[chosen] = true;
        results.push(MmrSelection {
            id: eligible[chosen].id.to_string(),
            mmr_score: best_mmr,
            max_sim_to_selected: if step == 0 { 0.0 } else { max_sim[chosen] },
        });

        // Incremental O(n) update of max similarity to selected set.
        if step + 1 < k {
            for i in 0..n {
                if !selected_flags[i] {
                    let s = pair_sim(i, chosen);
                    if s > max_sim[i] {
                        max_sim[i] = s;
                    }
                }
            }
        }
    }

    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cosine_similarity_handles_normal_and_edge_cases() {
        assert!((cosine_similarity(&[1.0, 0.0, 0.0], &[1.0, 0.0, 0.0]) - 1.0).abs() < 1e-12);
        assert!(cosine_similarity(&[1.0, 0.0], &[0.0, 1.0]).abs() < 1e-12);
        assert_eq!(cosine_similarity(&[], &[]), 0.0);
        assert_eq!(cosine_similarity(&[1.0, 2.0], &[1.0]), 0.0);
        assert_eq!(cosine_similarity(&[0.0, 0.0], &[1.0, 2.0]), 0.0);
    }

    #[test]
    fn mmr_demotes_near_duplicate_cjk_and_english_docs() {
        let candidates = vec![
            MmrCandidate {
                id: "doc-1",
                score: 1.0,
                text: "Rust 内存管理 borrowChecker 规则总结".into(),
                embedding: None,
            },
            MmrCandidate {
                id: "doc-1-dup",
                score: 0.96,
                text: "Rust 内存管理 borrow_checker 规则总结".into(),
                embedding: None,
            },
            MmrCandidate {
                id: "doc-2-diverse",
                score: 0.88,
                text: "Kubernetes k3s 集群部署与网络排障指南".into(),
                embedding: None,
            },
        ];

        let selected = select_mmr(&candidates, 2, 0.65, 0.1);
        assert_eq!(selected.len(), 2);
        assert_eq!(selected[0].id, "doc-1");
        assert_eq!(selected[1].id, "doc-2-diverse");
        assert!(selected[1].max_sim_to_selected < 0.1);
    }

    #[test]
    fn mmr_uses_embeddings_when_available() {
        let e1 = [1.0_f32, 0.0, 0.0];
        let e2 = [0.99_f32, 0.1, 0.0];
        let e3 = [0.0_f32, 1.0, 0.0];
        let candidates = vec![
            MmrCandidate {
                id: "a",
                score: 1.0,
                text: "alpha".into(),
                embedding: Some(&e1),
            },
            MmrCandidate {
                id: "b-near-a",
                score: 0.95,
                text: "completely different text".into(),
                embedding: Some(&e2),
            },
            MmrCandidate {
                id: "c-ortho",
                score: 0.85,
                text: "gamma".into(),
                embedding: Some(&e3),
            },
        ];

        let selected = select_mmr(&candidates, 2, 0.6, 0.0);
        assert_eq!(selected[0].id, "a");
        assert_eq!(selected[1].id, "c-ortho");
    }
}
