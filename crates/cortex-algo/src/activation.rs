use serde::{Deserialize, Serialize};

use crate::{AccessEventType, CandidateDoc};

const MS_PER_HOUR: f64 = 3_600_000.0;
const MS_PER_DAY: f64 = 86_400_000.0;

/// Returns the default exponential recency half-life (in days) for a memory category.
pub fn default_half_life_days(category: &str) -> f64 {
    match category.trim().to_ascii_lowercase().as_str() {
        "preference" | "architecture" => 180.0,
        "entity" | "decision" => 120.0,
        "experience" => 90.0,
        "event" => 14.0,
        _ => 60.0,
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ActivationOptions {
    pub now_ms: i64,
    pub decay_d: f64,
    pub exposure_penalty: f64,
    pub min_multiplier: f64,
    pub max_multiplier: f64,
}

impl Default for ActivationOptions {
    fn default() -> Self {
        Self {
            now_ms: 0,
            decay_d: 0.5,
            exposure_penalty: 0.08,
            min_multiplier: 0.35,
            max_multiplier: 1.50,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ActivationResult {
    pub multiplier: f64,
    pub recency_score: f64,
    pub reinforcement: f64,
    pub exposure_fatigue: f64,
    pub read_count: usize,
    pub expose_count: usize,
}

/// Computes an ACT-R-inspired activation multiplier combining:
/// 1. Category-specific exponential recency decay.
/// 2. ACT-R base-level reinforcement `ln(1 + sum((delta_hours + 1.0)^(-d)))` for `Read` events.
/// 3. Gentle exposure fatigue when `Expose` count is high with a low `Read` ratio.
pub fn compute_activation(doc: &CandidateDoc, opts: &ActivationOptions) -> ActivationResult {
    let ref_ts = doc.updated_at_ms.max(doc.created_at_ms);
    let age_days = if ref_ts > 0 && opts.now_ms > ref_ts {
        (opts.now_ms - ref_ts) as f64 / MS_PER_DAY
    } else {
        0.0
    };

    let half_life = default_half_life_days(&doc.category).max(1.0);
    let recency_score = 0.5_f64.powf(age_days / half_life);

    let mut read_count: usize = 0;
    let mut expose_count: usize = 0;
    let mut act_r_sum: f64 = 0.0;

    for ev in &doc.accesses {
        match ev.event_type {
            AccessEventType::Read => {
                read_count += 1;
                let delta_hours = (opts.now_ms - ev.ts_ms).max(0) as f64 / MS_PER_HOUR;
                act_r_sum += (delta_hours + 1.0).powf(-opts.decay_d);
            }
            AccessEventType::Expose => {
                expose_count += 1;
            }
        }
    }

    let reinforcement = (1.0 + act_r_sum).ln();

    // Gentle exposure fatigue when exposed repeatedly (> 2 times) with low read-through ratio.
    let exposure_fatigue = if expose_count > 2 && opts.exposure_penalty > 0.0 {
        let excess_exposes = (expose_count - 2) as f64;
        let read_ratio = (read_count as f64 / expose_count as f64).clamp(0.0, 1.0);
        let ignore_ratio = 1.0 - read_ratio;
        opts.exposure_penalty * (1.0 + excess_exposes * ignore_ratio).ln()
    } else {
        0.0
    };

    // Baseline recency maps [0, 1] -> [0.5, 1.0], boosted by ACT-R reinforcement,
    // gently dampened by exposure fatigue, and clamped to [min_multiplier, max_multiplier].
    let raw_multiplier = (0.5 + 0.5 * recency_score) + 0.25 * reinforcement - exposure_fatigue;
    let lo = opts.min_multiplier.min(opts.max_multiplier);
    let hi = opts.min_multiplier.max(opts.max_multiplier);
    let multiplier = raw_multiplier.clamp(lo, hi);

    ActivationResult {
        multiplier,
        recency_score,
        reinforcement,
        exposure_fatigue,
        read_count,
        expose_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AccessEvent;

    fn sample_doc(category: &str, updated_at_ms: i64, accesses: Vec<AccessEvent>) -> CandidateDoc {
        CandidateDoc {
            id: "doc-1".into(),
            task_id: None,
            uri: "viking://mem/doc-1".into(),
            domain: "cortex".into(),
            category: category.into(),
            title: "Test".into(),
            l0: "summary".into(),
            l1: "overview".into(),
            l2: "full content".into(),
            tokens: None,
            embedding: None,
            created_at_ms: updated_at_ms,
            updated_at_ms,
            accesses,
        }
    }

    #[test]
    fn half_life_matches_category_table() {
        assert_eq!(default_half_life_days("preference"), 180.0);
        assert_eq!(default_half_life_days("Architecture"), 180.0);
        assert_eq!(default_half_life_days("entity"), 120.0);
        assert_eq!(default_half_life_days("decision"), 120.0);
        assert_eq!(default_half_life_days("experience"), 90.0);
        assert_eq!(default_half_life_days("event"), 14.0);
        assert_eq!(default_half_life_days("unknown"), 60.0);
    }

    #[test]
    fn event_decays_faster_than_preference() {
        let now = 100 * 86_400_000_i64;
        let thirty_days_ago = now - 30 * 86_400_000_i64;
        let opts = ActivationOptions {
            now_ms: now,
            ..Default::default()
        };

        let event_act = compute_activation(&sample_doc("event", thirty_days_ago, vec![]), &opts);
        let pref_act =
            compute_activation(&sample_doc("preference", thirty_days_ago, vec![]), &opts);

        assert!(pref_act.recency_score > event_act.recency_score);
        assert!(pref_act.multiplier > event_act.multiplier);
    }

    #[test]
    fn l2_reads_boost_activation_and_unclicked_exposes_cause_fatigue() {
        let now = 100 * 86_400_000_i64;
        let opts = ActivationOptions {
            now_ms: now,
            ..Default::default()
        };

        let base = compute_activation(&sample_doc("decision", now, vec![]), &opts);
        assert!((base.multiplier - 1.0).abs() < 1e-12);

        let read_events = vec![
            AccessEvent {
                event_type: AccessEventType::Read,
                ts_ms: now - 3_600_000,
            },
            AccessEvent {
                event_type: AccessEventType::Read,
                ts_ms: now - 7_200_000,
            },
            AccessEvent {
                event_type: AccessEventType::Read,
                ts_ms: now - 86_400_000,
            },
        ];
        let boosted = compute_activation(&sample_doc("decision", now, read_events), &opts);
        assert_eq!(boosted.read_count, 3);
        assert!(boosted.reinforcement > 0.5);
        assert!(boosted.multiplier > base.multiplier);

        let expose_events: Vec<AccessEvent> = (0..15)
            .map(|i| AccessEvent {
                event_type: AccessEventType::Expose,
                ts_ms: now - i * 3_600_000,
            })
            .collect();
        let fatigued = compute_activation(&sample_doc("decision", now, expose_events), &opts);
        assert_eq!(fatigued.expose_count, 15);
        assert_eq!(fatigued.read_count, 0);
        assert!(fatigued.exposure_fatigue > 0.15);
        assert!(fatigued.multiplier < base.multiplier);
        assert!(fatigued.multiplier >= opts.min_multiplier);
    }
}
