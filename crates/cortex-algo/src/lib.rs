pub mod activation;
pub mod domain;
pub mod mckp;
pub mod mmr;
pub mod rrf;
pub mod tokens;

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

pub use activation::{
    compute_activation, default_half_life_days, ActivationOptions, ActivationResult,
};
pub use domain::{
    compute_domain_prior, resolve_domain, AliasesConfig, DomainAliasRule, DomainContext,
    DomainPriorResult, DomainRelation, DomainWeights, ResolvedDomain,
};
pub use mckp::{
    optimize_tier_budget, sequential_baseline_budget, MckpCandidate, MckpResult, MckpSelected,
    MckpStats, TierGains,
};
pub use mmr::{cosine_similarity, jaccard_similarity, select_mmr, MmrCandidate, MmrSelection};
pub use rrf::{reciprocal_rank_fusion, RrfEntry};
pub use tokens::{estimate_tokens, tokenize_for_similarity};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AccessEventType {
    Expose,
    Read,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct AccessEvent {
    pub event_type: AccessEventType,
    pub ts_ms: i64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct TierTokens {
    pub uri: usize,
    pub l0: usize,
    pub l1: usize,
    pub l2: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CandidateDoc {
    pub id: String,
    pub uri: String,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub l0: String,
    pub l1: String,
    pub l2: String,
    pub tokens: Option<TierTokens>,
    pub embedding: Option<Vec<f32>>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub accesses: Vec<AccessEvent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Skip,
    Uri,
    L0,
    L1,
    L2,
}

impl Tier {
    #[inline]
    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Skip => "skip",
            Tier::Uri => "uri",
            Tier::L0 => "l0",
            Tier::L1 => "l1",
            Tier::L2 => "l2",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RankedHit {
    pub id: String,
    pub score: f64,
}

pub struct AssembleRequest<'a> {
    pub bm25_hits: &'a [RankedHit],
    pub vector_hits: &'a [RankedHit],
    pub docs_by_id: &'a HashMap<String, CandidateDoc>,
    pub current_domain: Option<&'a str>,
    pub related_domains: &'a [String],
    pub now_ms: i64,
    pub limit: usize,
    pub max_tokens: usize,
    pub lambda: f64,
    pub rrf_k: f64,
    pub bm25_weight: f64,
    pub vector_weight: f64,
    pub category_ceilings: HashMap<String, Tier>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssembledItem {
    pub id: String,
    pub uri: String,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub tier: Tier,
    pub text: String,
    pub tokens: usize,
    pub utility: f64,
    pub rrf_score: f64,
    pub domain_prior: f64,
    pub activation: f64,
    pub final_score: f64,
    pub mmr_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssembleOutput {
    pub items: Vec<AssembledItem>,
    pub stats: MckpStats,
}

struct ScoredMeta<'a> {
    doc: &'a CandidateDoc,
    rrf_score: f64,
    domain_prior: f64,
    activation: f64,
    final_score: f64,
}

/// Unified ranking & tiered context assembly pipeline:
/// 1. Reciprocal Rank Fusion (BM25 + Vector).
/// 2. Domain prior weighting + ACT-R activation multiplier.
/// 3. Maximal Marginal Relevance (MMR) diversity selection.
/// 4. Multiple-Choice Knapsack Problem (MCKP) tier budget optimization.
pub fn rank_and_assemble(req: &AssembleRequest<'_>) -> AssembleOutput {
    let mut ranked_lists: HashMap<String, Vec<RankedHit>> = HashMap::with_capacity(2);
    ranked_lists.insert("bm25".to_string(), req.bm25_hits.to_vec());
    ranked_lists.insert("vector".to_string(), req.vector_hits.to_vec());

    let mut weights: HashMap<String, f64> = HashMap::with_capacity(2);
    weights.insert("bm25".to_string(), req.bm25_weight);
    weights.insert("vector".to_string(), req.vector_weight);

    let rrf_entries = reciprocal_rank_fusion(&ranked_lists, req.rrf_k, &weights);
    if rrf_entries.is_empty() || req.limit == 0 || req.max_tokens == 0 {
        return AssembleOutput {
            items: Vec::new(),
            stats: MckpStats {
                max_tokens: req.max_tokens,
                used_tokens: 0,
                total_utility: 0.0,
                tier_counts: HashMap::new(),
                skipped_count: 0,
                solver: "dp".to_string(),
            },
        };
    }

    let domain_weights = DomainWeights::default();
    let act_opts = ActivationOptions {
        now_ms: req.now_ms,
        ..Default::default()
    };

    let mut scored_by_id: HashMap<&str, ScoredMeta<'_>> = HashMap::with_capacity(rrf_entries.len());
    let mut mmr_candidates: Vec<MmrCandidate<'_>> = Vec::with_capacity(rrf_entries.len());

    for entry in &rrf_entries {
        let Some(doc) = req.docs_by_id.get(&entry.id) else {
            continue;
        };

        let dp = compute_domain_prior(
            &doc.domain,
            req.current_domain,
            req.related_domains,
            &domain_weights,
        );
        let act = compute_activation(doc, &act_opts);
        let final_score = entry.normalized_score * dp.prior * act.multiplier;

        let mmr_text = if !doc.l0.trim().is_empty() {
            format!("{} {}", doc.title, doc.l0)
        } else if !doc.l1.trim().is_empty() {
            format!("{} {}", doc.title, doc.l1)
        } else {
            doc.title.clone()
        };

        mmr_candidates.push(MmrCandidate {
            id: doc.id.as_str(),
            score: final_score,
            text: mmr_text,
            embedding: doc.embedding.as_deref(),
        });

        scored_by_id.insert(
            doc.id.as_str(),
            ScoredMeta {
                doc,
                rrf_score: entry.rrf_score,
                domain_prior: dp.prior,
                activation: act.multiplier,
                final_score,
            },
        );
    }

    let mmr_selected = select_mmr(&mmr_candidates, req.limit, req.lambda, 0.0);
    if mmr_selected.is_empty() {
        return AssembleOutput {
            items: Vec::new(),
            stats: MckpStats {
                max_tokens: req.max_tokens,
                used_tokens: 0,
                total_utility: 0.0,
                tier_counts: HashMap::new(),
                skipped_count: 0,
                solver: "dp".to_string(),
            },
        };
    }

    let mut mmr_score_by_id: HashMap<&str, f64> = HashMap::with_capacity(mmr_selected.len());
    let mut mckp_candidates: Vec<MckpCandidate> = Vec::with_capacity(mmr_selected.len());

    for sel in &mmr_selected {
        let meta = &scored_by_id[sel.id.as_str()];
        let doc = meta.doc;
        mmr_score_by_id.insert(doc.id.as_str(), sel.mmr_score);

        let uri_text = if doc.title.trim().is_empty() {
            doc.uri.clone()
        } else {
            format!("- {} ({})", doc.title, doc.uri)
        };

        let tokens = doc.tokens.unwrap_or_else(|| TierTokens {
            uri: estimate_tokens(&uri_text),
            l0: estimate_tokens(&doc.l0),
            l1: estimate_tokens(&doc.l1),
            l2: estimate_tokens(&doc.l2),
        });

        let ceiling = req
            .category_ceilings
            .get(&doc.category)
            .or_else(|| {
                let lower = doc.category.to_ascii_lowercase();
                req.category_ceilings.get(&lower)
            })
            .copied();

        mckp_candidates.push(MckpCandidate {
            id: doc.id.clone(),
            score: meta.final_score,
            uri_text,
            l0_text: doc.l0.clone(),
            l1_text: doc.l1.clone(),
            l2_text: doc.l2.clone(),
            tokens,
            ceiling,
        });
    }

    let mckp_result = optimize_tier_budget(
        &mckp_candidates,
        req.max_tokens,
        &TierGains::default(),
        4,
        4,
        true,
    );

    let items = mckp_result
        .selected
        .into_iter()
        .map(|sel| {
            let meta = &scored_by_id[sel.id.as_str()];
            let doc = meta.doc;
            AssembledItem {
                id: doc.id.clone(),
                uri: doc.uri.clone(),
                domain: doc.domain.clone(),
                category: doc.category.clone(),
                title: doc.title.clone(),
                tier: sel.tier,
                text: sel.text,
                tokens: sel.tokens,
                utility: sel.utility,
                rrf_score: meta.rrf_score,
                domain_prior: meta.domain_prior,
                activation: meta.activation,
                final_score: meta.final_score,
                mmr_score: mmr_score_by_id[sel.id.as_str()],
            }
        })
        .collect();

    AssembleOutput {
        items,
        stats: mckp_result.stats,
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    fn build_synthetic_corpus(
        n: usize,
        now_ms: i64,
    ) -> (
        Vec<RankedHit>,
        Vec<RankedHit>,
        HashMap<String, CandidateDoc>,
    ) {
        let mut bm25 = Vec::with_capacity(n);
        let mut vector = Vec::with_capacity(n);
        let mut docs = HashMap::with_capacity(n);

        let categories = [
            "architecture",
            "decision",
            "experience",
            "preference",
            "event",
        ];
        let domains = ["cortex", "infra", "global", "other-app"];

        for i in 0..n {
            let id = format!("doc-{i:02}");
            let domain = domains[i % domains.len()].to_string();
            let category = categories[i % categories.len()].to_string();
            let age_days = (i as i64) * 3;
            let updated_at_ms = now_ms - age_days * 86_400_000;

            let mut accesses = Vec::new();
            if i % 3 == 0 {
                accesses.push(AccessEvent {
                    event_type: AccessEventType::Read,
                    ts_ms: now_ms - 7_200_000,
                });
            }
            if i % 4 == 0 {
                for e in 0..6 {
                    accesses.push(AccessEvent {
                        event_type: AccessEventType::Expose,
                        ts_ms: now_ms - (e + 1) * 3_600_000,
                    });
                }
            }

            // Deterministic 64-dim pseudo-embeddings with distinct directions.
            let mut emb = vec![0.0_f32; 64];
            emb[i % 64] = 1.0;
            emb[(i * 7 + 3) % 64] = 0.35;

            let l0 = format!("Summary for topic {i}: Rust memory ranking & context tiering.");
            let l1 = format!(
                "Overview for topic {i}: combines RRF fusion, domain priors, ACT-R activation decay, MMR diversity, and MCKP knapsack budget packing for sub-millisecond context assembly."
            );
            let l2 = format!(
                "Detailed L2 documentation for topic {i}: {}",
                "This section explains architectural invariants, edge cases, token estimation for CJK and ASCII text, and performance benchmarks. ".repeat(12)
            );

            let doc = CandidateDoc {
                id: id.clone(),
                uri: format!("viking://cortex/{category}/{id}.md"),
                domain,
                category,
                title: format!("Cortex Doc {i}"),
                l0,
                l1,
                l2,
                tokens: None,
                embedding: Some(emb),
                created_at_ms: updated_at_ms - 86_400_000,
                updated_at_ms,
                accesses,
            };

            bm25.push(RankedHit {
                id: id.clone(),
                score: 20.0 - i as f64 * 0.4,
            });
            vector.push(RankedHit {
                id: format!("doc-{:02}", (i * 5 + 1) % n),
                score: 0.95 - i as f64 * 0.015,
            });
            docs.insert(id, doc);
        }

        (bm25, vector, docs)
    }

    #[test]
    fn rank_and_assemble_end_to_end_and_benchmark_30_candidates() {
        let now_ms = 1_750_000_000_000_i64;
        let (bm25, vector, docs) = build_synthetic_corpus(30, now_ms);
        let related = vec!["infra".to_string()];

        let mut ceilings = HashMap::new();
        ceilings.insert("event".to_string(), Tier::L0);

        let req = AssembleRequest {
            bm25_hits: &bm25,
            vector_hits: &vector,
            docs_by_id: &docs,
            current_domain: Some("cortex"),
            related_domains: &related,
            now_ms,
            limit: 12,
            max_tokens: 1_500,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: ceilings,
        };

        // Warmup
        let out = rank_and_assemble(&req);
        assert!(!out.items.is_empty());
        assert!(out.stats.used_tokens <= req.max_tokens);
        for item in &out.items {
            if item.category == "event" {
                assert!(item.tier <= Tier::L0);
            }
        }

        // Benchmark over 200 iterations for stable latency measurement
        let iters = 200_u32;
        let start = Instant::now();
        let mut checksum = 0.0_f64;
        for _ in 0..iters {
            let res = rank_and_assemble(&req);
            checksum += res.stats.total_utility;
        }
        let elapsed = start.elapsed();
        let avg_us = elapsed.as_secs_f64() * 1_000_000.0 / (iters as f64);
        let avg_ms = avg_us / 1_000.0;

        println!(
            "[Benchmark] rank_and_assemble(30 candidates, limit=12, max_tokens=1500): avg={avg_us:.2} us ({avg_ms:.4} ms) over {iters} runs | items={}, used_tokens={}/{}, utility={:.4}, solver={}, checksum={:.2}",
            out.items.len(),
            out.stats.used_tokens,
            out.stats.max_tokens,
            out.stats.total_utility,
            out.stats.solver,
            checksum
        );
    }
}
