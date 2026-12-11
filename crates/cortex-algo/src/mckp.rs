use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::{Tier, TierTokens};

const DP_CELL_LIMIT: usize = 250_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct TierGains {
    pub uri: f64,
    pub l0: f64,
    pub l1: f64,
    pub l2: f64,
}

impl Default for TierGains {
    fn default() -> Self {
        Self {
            uri: 0.20,
            l0: 0.55,
            l1: 0.85,
            l2: 1.00,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MckpCandidate {
    pub id: String,
    pub score: f64,
    pub uri_text: String,
    pub l0_text: String,
    pub l1_text: String,
    pub l2_text: String,
    pub tokens: TierTokens,
    pub ceiling: Option<Tier>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MckpSelected {
    pub id: String,
    pub tier: Tier,
    pub text: String,
    pub tokens: usize,
    pub utility: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MckpStats {
    pub max_tokens: usize,
    pub used_tokens: usize,
    pub total_utility: f64,
    pub tier_counts: HashMap<String, usize>,
    pub skipped_count: usize,
    pub solver: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MckpResult {
    pub selected: Vec<MckpSelected>,
    pub stats: MckpStats,
}

#[derive(Debug, Clone)]
struct TierOption {
    tier: Tier,
    text: String,
    raw_tokens: usize,
    cost: usize,
    utility: f64,
}

fn tier_rank(t: Tier) -> u8 {
    match t {
        Tier::Skip => 0,
        Tier::Uri => 1,
        Tier::L0 => 2,
        Tier::L1 => 3,
        Tier::L2 => 4,
    }
}

fn build_options(
    cand: &MckpCandidate,
    gains: &TierGains,
    separator_tokens: usize,
    allow_skip: bool,
) -> Vec<TierOption> {
    let mut opts = Vec::with_capacity(5);
    let score = cand.score.max(0.0);
    let max_rank = cand.ceiling.map(tier_rank).unwrap_or(4);

    if allow_skip {
        opts.push(TierOption {
            tier: Tier::Skip,
            text: String::new(),
            raw_tokens: 0,
            cost: 0,
            utility: 0.0,
        });
    }

    let raw_tiers = [
        (Tier::Uri, &cand.uri_text, cand.tokens.uri, gains.uri),
        (Tier::L0, &cand.l0_text, cand.tokens.l0, gains.l0),
        (Tier::L1, &cand.l1_text, cand.tokens.l1, gains.l1),
        (Tier::L2, &cand.l2_text, cand.tokens.l2, gains.l2),
    ];

    let mut seen_texts: Vec<&str> = Vec::with_capacity(4);
    for (tier, text, raw_tokens, gain) in raw_tiers {
        if tier_rank(tier) > max_rank {
            continue;
        }
        let trimmed = text.trim();
        if trimmed.is_empty() || raw_tokens == 0 {
            continue;
        }
        // Prune duplicate tier text (no additional information over a lower tier).
        if seen_texts.contains(&trimmed) {
            continue;
        }
        seen_texts.push(trimmed);

        opts.push(TierOption {
            tier,
            text: text.clone(),
            raw_tokens,
            cost: raw_tokens.saturating_add(separator_tokens),
            utility: score * gain,
        });
    }

    // Ensure at least Skip exists if all non-skip options were pruned or blocked by ceiling.
    if opts.is_empty() {
        opts.push(TierOption {
            tier: Tier::Skip,
            text: String::new(),
            raw_tokens: 0,
            cost: 0,
            utility: 0.0,
        });
    }

    opts
}

fn finalize_result(
    candidates: &[MckpCandidate],
    all_options: &[Vec<TierOption>],
    chosen_indices: &[usize],
    max_tokens: usize,
    solver: &str,
) -> MckpResult {
    let mut selected = Vec::new();
    let mut used_tokens: usize = 0;
    let mut total_utility: f64 = 0.0;
    let mut tier_counts: HashMap<String, usize> = HashMap::new();
    let mut skipped_count: usize = 0;

    for (i, &opt_idx) in chosen_indices.iter().enumerate() {
        let opt = &all_options[i][opt_idx];
        if opt.tier == Tier::Skip {
            skipped_count += 1;
            continue;
        }
        used_tokens += opt.cost;
        total_utility += opt.utility;
        *tier_counts.entry(opt.tier.as_str().to_string()).or_insert(0) += 1;
        selected.push(MckpSelected {
            id: candidates[i].id.clone(),
            tier: opt.tier,
            text: opt.text.clone(),
            tokens: opt.raw_tokens,
            utility: opt.utility,
        });
    }

    MckpResult {
        selected,
        stats: MckpStats {
            max_tokens,
            used_tokens,
            total_utility,
            tier_counts,
            skipped_count,
            solver: solver.to_string(),
        },
    }
}

fn solve_dp(all_options: &[Vec<TierOption>], max_tokens: usize, step: usize) -> Option<Vec<usize>> {
    let n = all_options.len();
    let cap_q = max_tokens / step;
    let width = cap_q + 1;

    let mut dp = vec![f64::NEG_INFINITY; width];
    let mut next_dp = vec![f64::NEG_INFINITY; width];
    dp[0] = 0.0;

    // Store chosen option index (u8) and previous weight (u32) for clean backtracking.
    let mut choice_opt = vec![0_u8; n * width];
    let mut choice_prev_w = vec![0_u32; n * width];

    for (i, opts) in all_options.iter().enumerate() {
        next_dp.fill(f64::NEG_INFINITY);
        let row_offset = i * width;

        for (opt_idx, opt) in opts.iter().enumerate() {
            // Ceiling quantization guarantees sum(cost_q) * step <= max_tokens => sum(cost) <= max_tokens.
            let cost_q = opt.cost.div_ceil(step);
            if cost_q > cap_q {
                continue;
            }
            for (w, &prev_val) in dp.iter().enumerate().take(cap_q - cost_q + 1) {
                if !prev_val.is_finite() {
                    continue;
                }
                let nw = w + cost_q;
                let cand_val = prev_val + opt.utility;
                if cand_val > next_dp[nw] {
                    next_dp[nw] = cand_val;
                    choice_opt[row_offset + nw] = opt_idx as u8;
                    choice_prev_w[row_offset + nw] = w as u32;
                }
            }
        }
        std::mem::swap(&mut dp, &mut next_dp);
    }

    // Pick highest utility feasible state (tie-break by lower weight).
    let mut best_w: Option<usize> = None;
    let mut best_u = f64::NEG_INFINITY;
    for (w, &u) in dp.iter().enumerate() {
        if u.is_finite() && u > best_u {
            best_u = u;
            best_w = Some(w);
        }
    }

    let mut w = best_w?;
    let mut chosen = vec![0_usize; n];
    for i in (0..n).rev() {
        let idx = i * width + w;
        chosen[i] = choice_opt[idx] as usize;
        w = choice_prev_w[idx] as usize;
    }

    Some(chosen)
}

fn solve_greedy(all_options: &[Vec<TierOption>], max_tokens: usize) -> Vec<usize> {
    let n = all_options.len();
    let mut chosen = vec![0_usize; n];
    let mut used_tokens: usize = 0;

    // Initialize each item to its lowest-cost option (Skip if allowed, else cheapest tier).
    for (i, opts) in all_options.iter().enumerate() {
        let mut min_idx = 0;
        for (j, opt) in opts.iter().enumerate() {
            if opt.cost < opts[min_idx].cost {
                min_idx = j;
            }
        }
        if used_tokens + opts[min_idx].cost <= max_tokens {
            chosen[i] = min_idx;
            used_tokens += opts[min_idx].cost;
        }
    }

    // Repeatedly apply the upgrade with the highest marginal utility per token.
    loop {
        let remaining = max_tokens.saturating_sub(used_tokens);
        let mut best_move: Option<(usize, usize, f64, usize)> = None;

        for (i, opts) in all_options.iter().enumerate() {
            let cur = &opts[chosen[i]];
            for (j, next) in opts.iter().enumerate() {
                if j == chosen[i] {
                    continue;
                }
                let du = next.utility - cur.utility;
                if du <= 0.0 {
                    continue;
                }
                let dc = next.cost.saturating_sub(cur.cost);
                if dc > remaining {
                    continue;
                }
                let ratio = if dc == 0 {
                    f64::INFINITY
                } else {
                    du / (dc as f64)
                };
                let is_better = match best_move {
                    None => true,
                    Some((_, _, best_ratio, best_dc)) => {
                        ratio > best_ratio || (ratio == best_ratio && dc < best_dc)
                    }
                };
                if is_better {
                    best_move = Some((i, j, ratio, dc));
                }
            }
        }

        match best_move {
            Some((i, j, _, _)) => {
                let prev_cost = all_options[i][chosen[i]].cost;
                let next_cost = all_options[i][j].cost;
                used_tokens = used_tokens - prev_cost + next_cost;
                chosen[i] = j;
            }
            None => break,
        }
    }

    chosen
}

/// Multiple-Choice Knapsack Problem (MCKP) solver for tiered memory budget optimization.
///
/// Uses exact quantized dynamic programming when `n * (cap_q + 1) <= 250_000`,
/// and falls back to marginal utility-per-token greedy optimization otherwise.
/// Automatically prunes empty tiers, duplicate-text tiers, and tiers above each candidate's ceiling.
pub fn optimize_tier_budget(
    candidates: &[MckpCandidate],
    max_tokens: usize,
    gains: &TierGains,
    separator_tokens: usize,
    dp_step: usize,
    allow_skip: bool,
) -> MckpResult {
    if candidates.is_empty() || max_tokens == 0 {
        return MckpResult {
            selected: Vec::new(),
            stats: MckpStats {
                max_tokens,
                used_tokens: 0,
                total_utility: 0.0,
                tier_counts: HashMap::new(),
                skipped_count: candidates.len(),
                solver: "dp".to_string(),
            },
        };
    }

    let step = dp_step.max(1);
    let cap_q = max_tokens / step;
    let mut all_options: Vec<Vec<TierOption>> = candidates
        .iter()
        .map(|c| build_options(c, gains, separator_tokens, allow_skip))
        .collect();

    // If allow_skip is false, verify that the minimum required cost fits within max_tokens.
    // If not, gracefully allow skipping so we never violate the token budget.
    if !allow_skip {
        let min_required: usize = all_options
            .iter()
            .map(|opts| opts.iter().map(|o| o.cost).min().unwrap_or(0))
            .sum();
        if min_required > max_tokens {
            all_options = candidates
                .iter()
                .map(|c| build_options(c, gains, separator_tokens, true))
                .collect();
        }
    }

    let use_dp = candidates.len().saturating_mul(cap_q + 1) <= DP_CELL_LIMIT;
    if use_dp {
        if let Some(chosen) = solve_dp(&all_options, max_tokens, step) {
            return finalize_result(candidates, &all_options, &chosen, max_tokens, "dp");
        }
    }

    let chosen = solve_greedy(&all_options, max_tokens);
    finalize_result(candidates, &all_options, &chosen, max_tokens, "greedy")
}

/// Floor-then-rank-upgrade sequential baseline for direct comparison with MCKP.
///
/// Pass 1: assigns each candidate (in ranked order) its cheapest non-skip tier that fits.
/// Pass 2: iterates in ranked order, greedily upgrading each candidate to its highest affordable tier.
pub fn sequential_baseline_budget(
    candidates: &[MckpCandidate],
    max_tokens: usize,
    gains: &TierGains,
    separator_tokens: usize,
) -> MckpResult {
    if candidates.is_empty() || max_tokens == 0 {
        return MckpResult {
            selected: Vec::new(),
            stats: MckpStats {
                max_tokens,
                used_tokens: 0,
                total_utility: 0.0,
                tier_counts: HashMap::new(),
                skipped_count: candidates.len(),
                solver: "sequential_baseline".to_string(),
            },
        };
    }

    let all_options: Vec<Vec<TierOption>> = candidates
        .iter()
        .map(|c| build_options(c, gains, separator_tokens, true))
        .collect();

    let n = candidates.len();
    let mut chosen = vec![0_usize; n]; // index 0 is Skip
    let mut used_tokens: usize = 0;

    // Pass 1: Floor — give each candidate its cheapest non-skip tier if it fits.
    for (i, opts) in all_options.iter().enumerate() {
        if let Some((idx, opt)) = opts
            .iter()
            .enumerate()
            .skip(1)
            .min_by_key(|(_, o)| o.cost)
        {
            if used_tokens + opt.cost <= max_tokens {
                chosen[i] = idx;
                used_tokens += opt.cost;
            }
        }
    }

    // Pass 2: Rank-upgrade — upgrade top-ranked candidates sequentially to highest affordable tier.
    for (i, opts) in all_options.iter().enumerate() {
        let cur_cost = opts[chosen[i]].cost;
        let remaining = max_tokens.saturating_sub(used_tokens);
        // Options are ordered Uri -> L0 -> L1 -> L2; pick the highest tier we can afford.
        for j in (1..opts.len()).rev() {
            if j == chosen[i] {
                break;
            }
            if opts[j].utility > opts[chosen[i]].utility {
                let extra = opts[j].cost.saturating_sub(cur_cost);
                if extra <= remaining {
                    used_tokens = used_tokens - cur_cost + opts[j].cost;
                    chosen[i] = j;
                    break;
                }
            }
        }
    }

    finalize_result(
        candidates,
        &all_options,
        &chosen,
        max_tokens,
        "sequential_baseline",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_cand(
        id: &str,
        score: f64,
        uri_tok: usize,
        l0_tok: usize,
        l1_tok: usize,
        l2_tok: usize,
    ) -> MckpCandidate {
        MckpCandidate {
            id: id.into(),
            score,
            uri_text: format!("uri:{id}"),
            l0_text: format!("l0:{id}"),
            l1_text: format!("l1:{id}"),
            l2_text: format!("l2:{id}"),
            tokens: TierTokens {
                uri: uri_tok,
                l0: l0_tok,
                l1: l1_tok,
                l2: l2_tok,
            },
            ceiling: None,
        }
    }

    #[test]
    fn mckp_beats_sequential_baseline_on_utility_and_density() {
        // Realistic scenario: top-ranked docs have huge L2 bodies (400-600 tokens),
        // while compact L0/L1 summaries across multiple relevant docs yield far more
        // information per token than greedily expanding #1-#2 to full L2.
        let candidates = vec![
            make_cand("doc-1", 1.00, 12, 45, 160, 550),
            make_cand("doc-2", 0.94, 12, 40, 150, 520),
            make_cand("doc-3", 0.88, 10, 35, 110, 480),
            make_cand("doc-4", 0.84, 10, 32, 95, 420),
            make_cand("doc-5", 0.79, 10, 30, 90, 400),
            make_cand("doc-6", 0.75, 10, 28, 85, 380),
            make_cand("doc-7", 0.70, 10, 26, 80, 350),
            make_cand("doc-8", 0.65, 10, 25, 75, 340),
        ];

        let max_tokens = 700;
        let gains = TierGains::default();
        let sep = 4;

        let mckp = optimize_tier_budget(&candidates, max_tokens, &gains, sep, 1, true);
        let base = sequential_baseline_budget(&candidates, max_tokens, &gains, sep);

        assert_eq!(mckp.stats.solver, "dp");
        assert!(mckp.stats.used_tokens <= max_tokens);
        assert!(base.stats.used_tokens <= max_tokens);

        let mckp_density = mckp.stats.total_utility / mckp.stats.used_tokens.max(1) as f64;
        let base_density = base.stats.total_utility / base.stats.used_tokens.max(1) as f64;

        println!(
            "[MCKP vs Baseline] budget={} | MCKP: utility={:.4}, used={}, density={:.6}, tiers={:?} | Baseline: utility={:.4}, used={}, density={:.6}, tiers={:?}",
            max_tokens,
            mckp.stats.total_utility,
            mckp.stats.used_tokens,
            mckp_density,
            mckp.stats.tier_counts,
            base.stats.total_utility,
            base.stats.used_tokens,
            base_density,
            base.stats.tier_counts,
        );

        assert!(
            mckp.stats.total_utility > base.stats.total_utility,
            "MCKP utility ({}) should exceed baseline ({})",
            mckp.stats.total_utility,
            base.stats.total_utility
        );
        assert!(
            mckp_density > base_density,
            "MCKP token density ({}) should exceed baseline ({})",
            mckp_density,
            base_density
        );
    }

    #[test]
    fn mckp_respects_ceilings_prunes_duplicates_and_falls_back_to_greedy() {
        let mut c1 = make_cand("c1", 1.0, 10, 30, 80, 200);
        c1.ceiling = Some(Tier::L0);

        let mut c2 = make_cand("c2", 0.9, 10, 30, 30, 200);
        c2.l1_text = c2.l0_text.clone(); // duplicate text should be pruned

        let res = optimize_tier_budget(&[c1, c2], 500, &TierGains::default(), 4, 1, true);
        assert_eq!(res.stats.solver, "dp");
        let s1 = res.selected.iter().find(|s| s.id == "c1").unwrap();
        assert_eq!(s1.tier, Tier::L0);
        let s2 = res.selected.iter().find(|s| s.id == "c2").unwrap();
        assert_eq!(s2.tier, Tier::L2);

        // Trigger greedy fallback: n * (cap_q + 1) > 250_000
        let many: Vec<MckpCandidate> = (0..100)
            .map(|i| make_cand(&format!("d-{i}"), 1.0 - i as f64 * 0.005, 10, 30, 90, 300))
            .collect();
        let greedy_res = optimize_tier_budget(&many, 3_000, &TierGains::default(), 4, 1, true);
        assert_eq!(greedy_res.stats.solver, "greedy");
        assert!(greedy_res.stats.used_tokens <= 3_000);
        assert!(greedy_res.stats.total_utility > 0.0);
    }
}
