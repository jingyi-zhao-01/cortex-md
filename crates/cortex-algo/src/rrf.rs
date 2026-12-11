use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::RankedHit;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RrfEntry {
    pub id: String,
    pub rrf_score: f64,
    pub normalized_score: f64,
    pub ranks: HashMap<String, usize>,
    pub raw_scores: HashMap<String, f64>,
}

/// Combines multiple ranked hit lists using weighted Reciprocal Rank Fusion (RRF).
///
/// Ranks are 1-based. If a document appears multiple times in the same list,
/// only its best (first) rank in that list is counted. Results are sorted by
/// `rrf_score` descending with deterministic tie-breaking by `id` ascending.
pub fn reciprocal_rank_fusion(
    ranked_lists: &HashMap<String, Vec<RankedHit>>,
    k: f64,
    weights: &HashMap<String, f64>,
) -> Vec<RrfEntry> {
    let k_safe = k.max(0.0);
    let mut entries: HashMap<String, RrfEntry> = HashMap::new();

    // Sort source keys for deterministic floating-point summation order.
    let mut sources: Vec<&String> = ranked_lists.keys().collect();
    sources.sort();

    for source in sources {
        let hits = &ranked_lists[source];
        let weight = weights.get(source).copied().unwrap_or(1.0);
        if weight <= 0.0 {
            continue;
        }

        let mut seen_in_source: HashSet<&str> = HashSet::with_capacity(hits.len());
        let mut rank: usize = 0;

        for hit in hits {
            if !seen_in_source.insert(hit.id.as_str()) {
                continue;
            }
            rank += 1;
            let contrib = weight / (k_safe + rank as f64);

            let entry = entries.entry(hit.id.clone()).or_insert_with(|| RrfEntry {
                id: hit.id.clone(),
                rrf_score: 0.0,
                normalized_score: 0.0,
                ranks: HashMap::new(),
                raw_scores: HashMap::new(),
            });

            entry.rrf_score += contrib;
            entry.ranks.insert(source.clone(), rank);
            entry.raw_scores.insert(source.clone(), hit.score);
        }
    }

    let mut result: Vec<RrfEntry> = entries.into_values().collect();
    let max_score = result
        .iter()
        .map(|e| e.rrf_score)
        .fold(0.0_f64, |acc, s| acc.max(s));

    if max_score > 0.0 {
        for entry in &mut result {
            entry.normalized_score = entry.rrf_score / max_score;
        }
    }

    result.sort_by(|a, b| {
        b.rrf_score
            .total_cmp(&a.rrf_score)
            .then_with(|| a.id.cmp(&b.id))
    });

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rrf_fuses_multiple_lists_and_breaks_ties_deterministically() {
        let mut lists = HashMap::new();
        lists.insert(
            "bm25".to_string(),
            vec![
                RankedHit {
                    id: "doc-a".into(),
                    score: 12.0,
                },
                RankedHit {
                    id: "doc-b".into(),
                    score: 10.0,
                },
                RankedHit {
                    id: "doc-c".into(),
                    score: 8.0,
                },
            ],
        );
        lists.insert(
            "vector".to_string(),
            vec![
                RankedHit {
                    id: "doc-b".into(),
                    score: 0.92,
                },
                RankedHit {
                    id: "doc-a".into(),
                    score: 0.85,
                },
                RankedHit {
                    id: "doc-d".into(),
                    score: 0.80,
                },
            ],
        );

        let mut weights = HashMap::new();
        weights.insert("bm25".to_string(), 1.0);
        weights.insert("vector".to_string(), 1.0);

        let fused = reciprocal_rank_fusion(&lists, 60.0, &weights);
        assert_eq!(fused.len(), 4);
        // doc-a and doc-b have identical RRF scores: 1/61 + 1/62. Tie broken by id ascending.
        assert_eq!(fused[0].id, "doc-a");
        assert_eq!(fused[1].id, "doc-b");
        assert!((fused[0].rrf_score - fused[1].rrf_score).abs() < 1e-12);
        assert!((fused[0].normalized_score - 1.0).abs() < 1e-12);
        assert_eq!(fused[0].ranks["bm25"], 1);
        assert_eq!(fused[0].ranks["vector"], 2);
        // doc-c and doc-d both rank 3 in one list -> identical score, tie broken by id.
        assert_eq!(fused[2].id, "doc-c");
        assert_eq!(fused[3].id, "doc-d");
    }

    #[test]
    fn rrf_respects_weights_and_deduplicates_within_source() {
        let mut lists = HashMap::new();
        lists.insert(
            "bm25".to_string(),
            vec![
                RankedHit {
                    id: "doc-1".into(),
                    score: 5.0,
                },
                RankedHit {
                    id: "doc-1".into(),
                    score: 4.0,
                }, // duplicate ignored
                RankedHit {
                    id: "doc-2".into(),
                    score: 3.0,
                },
            ],
        );
        lists.insert(
            "vector".to_string(),
            vec![RankedHit {
                id: "doc-2".into(),
                score: 0.95,
            }],
        );

        let mut weights = HashMap::new();
        weights.insert("bm25".to_string(), 0.4);
        weights.insert("vector".to_string(), 1.0);

        let fused = reciprocal_rank_fusion(&lists, 60.0, &weights);
        assert_eq!(fused[0].id, "doc-2");
        assert_eq!(fused[0].ranks["bm25"], 2);
        assert_eq!(fused[0].ranks["vector"], 1);
        assert_eq!(fused[1].id, "doc-1");
        assert_eq!(fused[1].ranks["bm25"], 1);
    }
}
