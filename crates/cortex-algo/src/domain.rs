use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct DomainWeights {
    pub current: f64,
    pub related: f64,
    pub global: f64,
    pub other: f64,
}

impl Default for DomainWeights {
    fn default() -> Self {
        Self {
            current: 1.0,
            related: 0.9,
            global: 0.8,
            other: 0.2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DomainRelation {
    Current,
    Related,
    Global,
    Other,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct DomainPriorResult {
    pub prior: f64,
    pub relation: DomainRelation,
}

pub fn compute_domain_prior(
    doc_domain: &str,
    current_domain: Option<&str>,
    related_domains: &[String],
    weights: &DomainWeights,
) -> DomainPriorResult {
    let doc = doc_domain.trim();

    if let Some(cur) = current_domain.map(str::trim).filter(|s| !s.is_empty()) {
        if doc.eq_ignore_ascii_case(cur) {
            return DomainPriorResult {
                prior: weights.current,
                relation: DomainRelation::Current,
            };
        }
    }

    if !doc.is_empty()
        && related_domains
            .iter()
            .any(|r| r.trim().eq_ignore_ascii_case(doc))
    {
        return DomainPriorResult {
            prior: weights.related,
            relation: DomainRelation::Related,
        };
    }

    if doc.is_empty()
        || doc.eq_ignore_ascii_case("global")
        || doc.eq_ignore_ascii_case("default")
        || doc.eq_ignore_ascii_case("general")
    {
        return DomainPriorResult {
            prior: weights.global,
            relation: DomainRelation::Global,
        };
    }

    DomainPriorResult {
        prior: weights.other,
        relation: DomainRelation::Other,
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DomainAliasRule {
    pub repos: Vec<String>,
    pub groups: Vec<String>,
    pub bots: Vec<String>,
    pub cwd_prefixes: Vec<String>,
    pub related: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AliasesConfig {
    pub aliases: HashMap<String, DomainAliasRule>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DomainContext {
    pub domain: Option<String>,
    pub repo: Option<String>,
    pub bot: Option<String>,
    pub group: Option<String>,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedDomain {
    pub domain: Option<String>,
    pub related_domains: Vec<String>,
    pub source: String,
}

fn clean_opt(opt: Option<&str>) -> Option<&str> {
    opt.map(str::trim).filter(|s| !s.is_empty())
}

fn normalize_repo_name(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/').trim_end_matches(".git");
    trimmed.to_ascii_lowercase()
}

fn repo_matches(ctx_repo: &str, rule_repo: &str) -> bool {
    let ctx_norm = normalize_repo_name(ctx_repo);
    let rule_norm = normalize_repo_name(rule_repo);
    if ctx_norm.is_empty() || rule_norm.is_empty() {
        return false;
    }
    if ctx_norm == rule_norm {
        return true;
    }
    // Match trailing `/repo` or `:org/repo` segments cleanly.
    if let Some(prefix) = ctx_norm.strip_suffix(&rule_norm) {
        if prefix.ends_with('/') || prefix.ends_with(':') {
            return true;
        }
    }
    false
}

fn cwd_prefix_match_len(cwd: &str, prefix: &str) -> Option<usize> {
    let cwd_norm = cwd.trim().trim_end_matches('/');
    let pref_norm = prefix.trim().trim_end_matches('/');
    if pref_norm.is_empty() {
        return None;
    }
    if cwd_norm == pref_norm {
        return Some(pref_norm.len());
    }
    if let Some(rest) = cwd_norm.strip_prefix(pref_norm) {
        if rest.starts_with('/') {
            return Some(pref_norm.len());
        }
    }
    None
}

fn collect_related(domain: &str, rule: &DomainAliasRule) -> Vec<String> {
    let mut out = Vec::new();
    for r in &rule.related {
        let trimmed = r.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(domain) {
            continue;
        }
        if !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(trimmed)) {
            out.push(trimmed.to_string());
        }
    }
    out
}

pub fn resolve_domain(ctx: &DomainContext, aliases: &AliasesConfig) -> ResolvedDomain {
    let mut sorted_keys: Vec<&String> = aliases.aliases.keys().collect();
    sorted_keys.sort();

    // 1. Explicit domain takes highest precedence.
    if let Some(explicit) = clean_opt(ctx.domain.as_deref()) {
        let related = sorted_keys
            .iter()
            .find(|k| k.eq_ignore_ascii_case(explicit))
            .map(|k| collect_related(explicit, &aliases.aliases[*k]))
            .unwrap_or_default();
        return ResolvedDomain {
            domain: Some(explicit.to_string()),
            related_domains: related,
            source: "explicit".to_string(),
        };
    }

    // 2. Repo alias match.
    if let Some(repo) = clean_opt(ctx.repo.as_deref()) {
        for key in &sorted_keys {
            let rule = &aliases.aliases[*key];
            if rule.repos.iter().any(|r| repo_matches(repo, r)) {
                return ResolvedDomain {
                    domain: Some((*key).clone()),
                    related_domains: collect_related(key, rule),
                    source: "alias:repo".to_string(),
                };
            }
        }
    }

    // 3. Group alias match.
    if let Some(group) = clean_opt(ctx.group.as_deref()) {
        for key in &sorted_keys {
            let rule = &aliases.aliases[*key];
            if rule
                .groups
                .iter()
                .any(|g| g.trim().eq_ignore_ascii_case(group))
            {
                return ResolvedDomain {
                    domain: Some((*key).clone()),
                    related_domains: collect_related(key, rule),
                    source: "alias:group".to_string(),
                };
            }
        }
    }

    // 4. Bot alias match.
    if let Some(bot) = clean_opt(ctx.bot.as_deref()) {
        for key in &sorted_keys {
            let rule = &aliases.aliases[*key];
            if rule
                .bots
                .iter()
                .any(|b| b.trim().eq_ignore_ascii_case(bot))
            {
                return ResolvedDomain {
                    domain: Some((*key).clone()),
                    related_domains: collect_related(key, rule),
                    source: "alias:bot".to_string(),
                };
            }
        }
    }

    // 5. Longest CWD prefix alias match.
    if let Some(cwd) = clean_opt(ctx.cwd.as_deref()) {
        let mut best: Option<(&String, usize)> = None;
        for key in &sorted_keys {
            let rule = &aliases.aliases[*key];
            for prefix in &rule.cwd_prefixes {
                if let Some(match_len) = cwd_prefix_match_len(cwd, prefix) {
                    if best.is_none_or(|(_, prev_len)| match_len > prev_len) {
                        best = Some((*key, match_len));
                    }
                }
            }
        }
        if let Some((key, _)) = best {
            let rule = &aliases.aliases[key];
            return ResolvedDomain {
                domain: Some(key.clone()),
                related_domains: collect_related(key, rule),
                source: "alias:cwd".to_string(),
            };
        }
    }

    // 6. Direct fallbacks when no alias rule matched.
    if let Some(repo) = clean_opt(ctx.repo.as_deref()) {
        return ResolvedDomain {
            domain: Some(repo.to_string()),
            related_domains: Vec::new(),
            source: "repo".to_string(),
        };
    }
    if let Some(group) = clean_opt(ctx.group.as_deref()) {
        return ResolvedDomain {
            domain: Some(group.to_string()),
            related_domains: Vec::new(),
            source: "group".to_string(),
        };
    }
    if let Some(bot) = clean_opt(ctx.bot.as_deref()) {
        return ResolvedDomain {
            domain: Some(bot.to_string()),
            related_domains: Vec::new(),
            source: "bot".to_string(),
        };
    }

    ResolvedDomain {
        domain: None,
        related_domains: Vec::new(),
        source: "none".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domain_prior_assigns_expected_weights() {
        let weights = DomainWeights::default();
        let related = vec!["infra".to_string(), "shared".to_string()];

        let cur = compute_domain_prior("trading", Some("trading"), &related, &weights);
        assert_eq!(cur.relation, DomainRelation::Current);
        assert!((cur.prior - 1.0).abs() < 1e-12);

        let rel = compute_domain_prior("INFRA", Some("trading"), &related, &weights);
        assert_eq!(rel.relation, DomainRelation::Related);
        assert!((rel.prior - 0.9).abs() < 1e-12);

        let glob = compute_domain_prior("global", Some("trading"), &related, &weights);
        assert_eq!(glob.relation, DomainRelation::Global);
        assert!((glob.prior - 0.8).abs() < 1e-12);

        let other = compute_domain_prior("unrelated-app", Some("trading"), &related, &weights);
        assert_eq!(other.relation, DomainRelation::Other);
        assert!((other.prior - 0.2).abs() < 1e-12);
    }

    #[test]
    fn resolve_domain_supports_json_aliases_and_longest_cwd_prefix() {
        let json = r#"{
            "aliases": {
                "cortex": {
                    "repos": ["cortex-md-rs", "org/cortex-md"],
                    "groups": ["memory-team"],
                    "bots": ["cortex-bot"],
                    "cwdPrefixes": ["/home/dev/work", "/home/dev/work/cortex"],
                    "related": ["infra", "cortex", "rust-core"]
                },
                "monorepo": {
                    "cwdPrefixes": ["/home/dev/work"],
                    "related": ["shared"]
                }
            }
        }"#;
        let cfg: AliasesConfig = serde_json::from_str(json).expect("valid aliases json");

        let by_repo = resolve_domain(
            &DomainContext {
                repo: Some("https://github.com/org/cortex-md.git".into()),
                ..Default::default()
            },
            &cfg,
        );
        assert_eq!(by_repo.domain.as_deref(), Some("cortex"));
        assert_eq!(by_repo.source, "alias:repo");
        assert_eq!(by_repo.related_domains, vec!["infra", "rust-core"]);

        let by_cwd = resolve_domain(
            &DomainContext {
                cwd: Some("/home/dev/work/cortex/crates/cortex-algo".into()),
                ..Default::default()
            },
            &cfg,
        );
        assert_eq!(by_cwd.domain.as_deref(), Some("cortex"));
        assert_eq!(by_cwd.source, "alias:cwd");

        let by_explicit = resolve_domain(
            &DomainContext {
                domain: Some("cortex".into()),
                cwd: Some("/tmp".into()),
                ..Default::default()
            },
            &cfg,
        );
        assert_eq!(by_explicit.domain.as_deref(), Some("cortex"));
        assert_eq!(by_explicit.source, "explicit");
        assert_eq!(by_explicit.related_domains, vec!["infra", "rust-core"]);
    }
}
