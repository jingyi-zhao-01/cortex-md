pub mod activation;
pub mod domain;
pub mod mckp;
pub mod mmr;
pub mod rrf;
pub mod tokens;

use std::collections::{HashMap, HashSet};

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
    pub task_id: Option<String>,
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

    pub fn parse_max_tier(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "uri" => Ok(Tier::Uri),
            "l0" => Ok(Tier::L0),
            "l1" => Ok(Tier::L1),
            "l2" => Ok(Tier::L2),
            other => Err(format!(
                "Invalid max_tier '{other}': expected one of l0, l1, l2 (or uri)"
            )),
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
    pub task_id: Option<&'a str>,
    pub related_domains: &'a [String],
    pub now_ms: i64,
    pub limit: usize,
    pub max_tokens: usize,
    pub lambda: f64,
    pub rrf_k: f64,
    pub bm25_weight: f64,
    pub vector_weight: f64,
    pub category_ceilings: HashMap<String, Tier>,
    pub max_tier: Option<Tier>,
    pub min_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssembledItem {
    pub id: String,
    pub uri: String,
    pub task_id: Option<String>,
    pub domain: String,
    pub category: String,
    pub title: String,
    pub tier: Tier,
    pub text: String,
    pub tokens: usize,
    pub utility: f64,
    pub rrf_score: f64,
    #[serde(default)]
    pub raw_bm25_score: f64,
    #[serde(default)]
    pub raw_vector_score: f64,
    pub domain_prior: f64,
    pub activation: f64,
    pub final_score: f64,
    pub mmr_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssembleOutput {
    pub items: Vec<AssembledItem>,
    pub stats: MckpStats,
    #[serde(default)]
    pub filtered_below_min_score: usize,
}

struct ScoredMeta<'a> {
    doc: &'a CandidateDoc,
    rrf_score: f64,
    raw_bm25_score: f64,
    raw_vector_score: f64,
    domain_prior: f64,
    activation: f64,
    final_score: f64,
}

/// Unified ranking & tiered context assembly pipeline:
/// 0. Optional raw-score relevance gate (`min_score > 0.0`).
/// 1. Reciprocal Rank Fusion (BM25 + Vector).
/// 2. Domain prior weighting + ACT-R activation multiplier.
/// 3. Maximal Marginal Relevance (MMR) diversity selection.
/// 4. Multiple-Choice Knapsack Problem (MCKP) tier budget optimization.
pub fn rank_and_assemble(req: &AssembleRequest<'_>) -> AssembleOutput {
    let mut raw_bm25_by_id: HashMap<&str, f64> = HashMap::with_capacity(req.bm25_hits.len());
    for hit in req.bm25_hits {
        raw_bm25_by_id.entry(hit.id.as_str()).or_insert(hit.score);
    }
    let mut raw_vector_by_id: HashMap<&str, f64> = HashMap::with_capacity(req.vector_hits.len());
    for hit in req.vector_hits {
        raw_vector_by_id.entry(hit.id.as_str()).or_insert(hit.score);
    }

    let mut filtered_below_min_score = 0usize;
    let (mut bm25, mut vector): (Vec<RankedHit>, Vec<RankedHit>) = if req.min_score > 0.0 {
        let has_vector_hits = !req.vector_hits.is_empty();
        let mut all_ids: HashSet<&str> =
            HashSet::with_capacity(raw_bm25_by_id.len() + raw_vector_by_id.len());
        all_ids.extend(raw_bm25_by_id.keys().copied());
        all_ids.extend(raw_vector_by_id.keys().copied());

        let mut allowed_ids: HashSet<&str> = HashSet::with_capacity(all_ids.len());
        let bm25_vec_floor = req.min_score * 0.7;
        for id in all_ids {
            let raw_vec = raw_vector_by_id.get(id).copied().unwrap_or(0.0);
            let raw_bm25 = raw_bm25_by_id.get(id).copied().unwrap_or(0.0);
            let passes = raw_vec >= req.min_score
                || (raw_bm25 > 0.0 && (raw_vec >= bm25_vec_floor || !has_vector_hits));
            if passes {
                allowed_ids.insert(id);
            } else {
                filtered_below_min_score += 1;
            }
        }

        (
            req.bm25_hits
                .iter()
                .filter(|h| allowed_ids.contains(h.id.as_str()))
                .cloned()
                .collect(),
            req.vector_hits
                .iter()
                .filter(|h| allowed_ids.contains(h.id.as_str()))
                .cloned()
                .collect(),
        )
    } else {
        (req.bm25_hits.to_vec(), req.vector_hits.to_vec())
    };

    // Check stored metadata as well as canonical paths before fusion, even for related domains.
    let in_scope = |hit: &RankedHit| {
        req.docs_by_id.get(&hit.id).is_some_and(|doc| {
            (doc.domain == "global" || Some(doc.domain.as_str()) == req.current_domain)
                && doc
                    .task_id
                    .as_deref()
                    .is_none_or(|id| doc.domain != "global" && Some(id) == req.task_id)
                && [&doc.id, &doc.uri].iter().all(|path| {
                    path.strip_prefix("domains/").is_none_or(|rest| {
                        doc.domain != "global"
                            && rest.split('/').next() == Some(doc.domain.as_str())
                    })
                })
        })
    };
    bm25.retain(in_scope);
    vector.retain(in_scope);

    let mut ranked_lists: HashMap<String, Vec<RankedHit>> = HashMap::with_capacity(2);
    ranked_lists.insert("bm25".to_string(), bm25);
    ranked_lists.insert("vector".to_string(), vector);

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
            filtered_below_min_score,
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
                raw_bm25_score: raw_bm25_by_id.get(doc.id.as_str()).copied().unwrap_or(0.0),
                raw_vector_score: raw_vector_by_id
                    .get(doc.id.as_str())
                    .copied()
                    .unwrap_or(0.0),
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
            filtered_below_min_score,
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

        let cat_ceiling = req
            .category_ceilings
            .get(&doc.category)
            .or_else(|| {
                let lower = doc.category.to_ascii_lowercase();
                req.category_ceilings.get(&lower)
            })
            .copied();
        let ceiling = match (cat_ceiling, req.max_tier) {
            (Some(c), Some(m)) => Some(c.min(m)),
            (Some(c), None) => Some(c),
            (None, Some(m)) => Some(m),
            (None, None) => None,
        };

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
                task_id: doc.task_id.clone(),
                category: doc.category.clone(),
                title: doc.title.clone(),
                tier: sel.tier,
                text: sel.text,
                tokens: sel.tokens,
                utility: sel.utility,
                rrf_score: meta.rrf_score,
                raw_bm25_score: meta.raw_bm25_score,
                raw_vector_score: meta.raw_vector_score,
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
        filtered_below_min_score,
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
                task_id: None,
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
            task_id: None,
            related_domains: &related,
            now_ms,
            limit: 12,
            max_tokens: 1_500,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: ceilings,
            max_tier: None,
            min_score: 0.0,
        };

        // Warmup
        let out = rank_and_assemble(&req);
        assert!(!out.items.is_empty());
        assert!(out.stats.used_tokens <= req.max_tokens);
        for item in &out.items {
            assert!(matches!(item.domain.as_str(), "cortex" | "global"));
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

    #[test]
    fn min_score_gate_filters_low_relevance_and_keeps_matching_subset() {
        let now_ms = 1_750_000_000_000_i64;
        let (_, _, mut docs) = build_synthetic_corpus(4, now_ms);
        docs.get_mut("doc-01").unwrap().domain = "cortex".into();

        // Case 1: Unrelated chitchat — low vector similarity, no BM25 hits -> 0 items
        let low_vec = vec![
            RankedHit {
                id: "doc-00".into(),
                score: 0.21,
            },
            RankedHit {
                id: "doc-01".into(),
                score: 0.18,
            },
            RankedHit {
                id: "doc-02".into(),
                score: 0.12,
            },
        ];
        let out_empty = rank_and_assemble(&AssembleRequest {
            bm25_hits: &[],
            vector_hits: &low_vec,
            docs_by_id: &docs,
            current_domain: Some("cortex"),
            task_id: None,
            related_domains: &[],
            now_ms,
            limit: 8,
            max_tokens: 1200,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: HashMap::new(),
            max_tier: None,
            min_score: 0.35,
        });
        assert!(out_empty.items.is_empty());
        assert_eq!(out_empty.stats.used_tokens, 0);
        assert_eq!(out_empty.filtered_below_min_score, 3);

        // Case 2: Mixed — doc-00 passes via vector >= 0.35, doc-01 passes via BM25 + vector >= 0.35*0.7,
        // doc-02 fails (BM25 hit but vector < 0.245), doc-03 fails (no BM25 and vector < 0.35)
        let mixed_bm25 = vec![
            RankedHit {
                id: "doc-01".into(),
                score: 8.5,
            },
            RankedHit {
                id: "doc-02".into(),
                score: 2.0,
            },
        ];
        let mixed_vec = vec![
            RankedHit {
                id: "doc-00".into(),
                score: 0.52,
            },
            RankedHit {
                id: "doc-01".into(),
                score: 0.26,
            },
            RankedHit {
                id: "doc-03".into(),
                score: 0.28,
            },
            RankedHit {
                id: "doc-02".into(),
                score: 0.10,
            },
        ];
        let out_mixed = rank_and_assemble(&AssembleRequest {
            bm25_hits: &mixed_bm25,
            vector_hits: &mixed_vec,
            docs_by_id: &docs,
            current_domain: Some("cortex"),
            task_id: None,
            related_domains: &[],
            now_ms,
            limit: 8,
            max_tokens: 1200,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: HashMap::new(),
            max_tier: None,
            min_score: 0.35,
        });
        assert_eq!(out_mixed.filtered_below_min_score, 2);
        let kept_ids: HashSet<&str> = out_mixed.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(kept_ids.len(), 2);
        assert!(kept_ids.contains("doc-00"));
        assert!(kept_ids.contains("doc-01"));
        let item_00 = out_mixed.items.iter().find(|i| i.id == "doc-00").unwrap();
        assert!((item_00.raw_vector_score - 0.52).abs() < 1e-9);
        assert!((item_00.raw_bm25_score - 0.0).abs() < 1e-9);
        let item_01 = out_mixed.items.iter().find(|i| i.id == "doc-01").unwrap();
        assert!((item_01.raw_vector_score - 0.26).abs() < 1e-9);
        assert!((item_01.raw_bm25_score - 8.5).abs() < 1e-9);

        // Case 3: BM25-only (no vector hits provided) -> genuine BM25 hits pass even with min_score > 0
        let out_bm25_only = rank_and_assemble(&AssembleRequest {
            bm25_hits: &mixed_bm25,
            vector_hits: &[],
            docs_by_id: &docs,
            current_domain: Some("cortex"),
            task_id: None,
            related_domains: &[],
            now_ms,
            limit: 8,
            max_tokens: 1200,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: HashMap::new(),
            max_tier: None,
            min_score: 0.35,
        });
        assert_eq!(out_bm25_only.items.len(), 2);
        assert_eq!(out_bm25_only.filtered_below_min_score, 0);
    }

    #[test]
    fn max_tier_caps_disclosure_and_respects_budget() {
        let now_ms = 1_750_000_000_000_i64;
        let (bm25, vector, docs) = build_synthetic_corpus(8, now_ms);

        // Generous budget that would normally allow L2 bodies, capped at L1.
        let out_l1 = rank_and_assemble(&AssembleRequest {
            task_id: None,
            bm25_hits: &bm25,
            vector_hits: &vector,
            docs_by_id: &docs,
            current_domain: Some("cortex"),
            related_domains: &[],
            now_ms,
            limit: 8,
            max_tokens: 4_000,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: HashMap::new(),
            max_tier: Some(Tier::L1),
            min_score: 0.0,
        });
        assert!(!out_l1.items.is_empty());
        assert!(out_l1.stats.used_tokens <= 4_000);
        assert!(out_l1.items.iter().all(|item| item.tier <= Tier::L1));
        assert_eq!(out_l1.stats.tier_counts.get("l2").copied().unwrap_or(0), 0);

        // Tight budget under max_tier=L1 must still strictly respect max_tokens.
        let out_tight = rank_and_assemble(&AssembleRequest {
            task_id: None,
            bm25_hits: &bm25,
            vector_hits: &vector,
            docs_by_id: &docs,
            current_domain: Some("cortex"),
            related_domains: &[],
            now_ms,
            limit: 8,
            max_tokens: 180,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: HashMap::new(),
            max_tier: Some(Tier::L1),
            min_score: 0.0,
        });
        assert!(out_tight.stats.used_tokens <= 180);
        assert!(out_tight.items.iter().all(|item| item.tier <= Tier::L1));
        assert_eq!(
            out_tight.stats.tier_counts.get("l2").copied().unwrap_or(0),
            0
        );

        // max_tier=L0 caps everything at L0 or lower.
        let out_l0 = rank_and_assemble(&AssembleRequest {
            task_id: None,
            bm25_hits: &bm25,
            vector_hits: &vector,
            docs_by_id: &docs,
            current_domain: Some("cortex"),
            related_domains: &[],
            now_ms,
            limit: 8,
            max_tokens: 4_000,
            lambda: 0.7,
            rrf_k: 60.0,
            bm25_weight: 1.0,
            vector_weight: 1.0,
            category_ceilings: HashMap::new(),
            max_tier: Some(Tier::L0),
            min_score: 0.0,
        });
        assert!(!out_l0.items.is_empty());
        assert!(out_l0.items.iter().all(|item| item.tier <= Tier::L0));
    }
}
