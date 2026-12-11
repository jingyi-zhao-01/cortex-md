/**
 * Domain prior scoring and context-to-domain alias resolution.
 * Zero external dependencies, deterministic Node.js ESM.
 */

export const DEFAULT_DOMAIN_WEIGHTS = Object.freeze({
  current: 1.0,
  related: 0.9,
  global: 0.8,
  other: 0.2,
});

function normalizeDomain(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

function normalizePath(p) {
  if (typeof p !== 'string') return '';
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Compute domain prior multiplier for a document relative to the active domain.
 *
 * @param {string} docDomain
 * @param {string | null | undefined} currentDomain
 * @param {{ relatedDomains?: string[], weights?: typeof DEFAULT_DOMAIN_WEIGHTS }} [options]
 * @returns {{ prior: number, relation: 'current' | 'related' | 'global' | 'other' }}
 */
export function computeDomainPrior(
  docDomain,
  currentDomain,
  { relatedDomains = [], weights = DEFAULT_DOMAIN_WEIGHTS } = {}
) {
  const normDoc = normalizeDomain(docDomain) || 'global';
  const normCurrent = normalizeDomain(currentDomain);

  if (!normCurrent) {
    if (normDoc === 'global') {
      return { prior: 1.0, relation: 'global' };
    }
    return { prior: 0.85, relation: 'other' };
  }

  const w = {
    current: weights.current ?? DEFAULT_DOMAIN_WEIGHTS.current,
    related: weights.related ?? DEFAULT_DOMAIN_WEIGHTS.related,
    global: weights.global ?? DEFAULT_DOMAIN_WEIGHTS.global,
    other: weights.other ?? DEFAULT_DOMAIN_WEIGHTS.other,
  };

  if (normDoc === normCurrent) {
    return { prior: w.current, relation: 'current' };
  }

  const relatedSet = new Set(
    Array.isArray(relatedDomains) ? relatedDomains.map(normalizeDomain).filter(Boolean) : []
  );
  if (relatedSet.has(normDoc)) {
    return { prior: w.related, relation: 'related' };
  }

  if (normDoc === 'global') {
    return { prior: w.global, relation: 'global' };
  }

  return { prior: w.other, relation: 'other' };
}

/**
 * Resolve canonical domain and related domains from runtime context and alias config.
 * Priority: explicit ctx.domain > ctx.repo > ctx.bot > ctx.group > ctx.cwd > 'global'.
 *
 * @param {{ domain?: string, repo?: string, bot?: string, group?: string, cwd?: string }} [ctx]
 * @param {{ aliases?: Record<string, { repos?: string[], groups?: string[], bots?: string[], cwdPrefixes?: string[], related?: string[] }> }} [aliasesConfig]
 * @returns {{ domain: string, relatedDomains: string[], source: 'explicit' | 'repo' | 'bot' | 'group' | 'cwd' | 'default' }}
 */
export function resolveDomain(ctx = {}, aliasesConfig = {}) {
  const aliases =
    aliasesConfig && typeof aliasesConfig.aliases === 'object' && aliasesConfig.aliases !== null
      ? aliasesConfig.aliases
      : {};

  const entries = Object.entries(aliases).map(([canonical, cfg]) => ({
    canonical: normalizeDomain(canonical),
    repos: Array.isArray(cfg?.repos) ? cfg.repos.map(normalizeDomain).filter(Boolean) : [],
    bots: Array.isArray(cfg?.bots) ? cfg.bots.map(normalizeDomain).filter(Boolean) : [],
    groups: Array.isArray(cfg?.groups) ? cfg.groups.map(normalizeDomain).filter(Boolean) : [],
    cwdPrefixes: Array.isArray(cfg?.cwdPrefixes)
      ? cfg.cwdPrefixes.map(normalizePath).filter(Boolean)
      : [],
    related: Array.isArray(cfg?.related) ? cfg.related.map(normalizeDomain).filter(Boolean) : [],
  }));

  const findByCanonical = (name) => entries.find((e) => e.canonical === name);

  // 1. Explicit domain
  const explicitDomain = normalizeDomain(ctx?.domain);
  if (explicitDomain) {
    const match = findByCanonical(explicitDomain);
    return {
      domain: explicitDomain,
      relatedDomains: match ? [...match.related] : [],
      source: 'explicit',
    };
  }

  // 2. Repo match (exact or basename after '/')
  const repo = normalizeDomain(ctx?.repo);
  if (repo) {
    const repoBase = repo.includes('/') ? repo.split('/').pop() : repo;
    for (const entry of entries) {
      if (
        entry.repos.some((r) => r === repo || r === repoBase || (r.includes('/') && r.split('/').pop() === repoBase))
      ) {
        return {
          domain: entry.canonical,
          relatedDomains: [...entry.related],
          source: 'repo',
        };
      }
    }
  }

  // 3. Bot match
  const bot = normalizeDomain(ctx?.bot);
  if (bot) {
    for (const entry of entries) {
      if (entry.bots.includes(bot)) {
        return {
          domain: entry.canonical,
          relatedDomains: [...entry.related],
          source: 'bot',
        };
      }
    }
  }

  // 4. Group match
  const group = normalizeDomain(ctx?.group);
  if (group) {
    for (const entry of entries) {
      if (entry.groups.includes(group)) {
        return {
          domain: entry.canonical,
          relatedDomains: [...entry.related],
          source: 'group',
        };
      }
    }
  }

  // 5. CWD prefix match (longest matching prefix wins)
  const cwd = normalizePath(ctx?.cwd);
  if (cwd) {
    let bestEntry = null;
    let bestLen = -1;
    for (const entry of entries) {
      for (const prefix of entry.cwdPrefixes) {
        const matches = cwd === prefix || cwd.startsWith(prefix + '/');
        if (matches && prefix.length > bestLen) {
          bestLen = prefix.length;
          bestEntry = entry;
        }
      }
    }
    if (bestEntry) {
      return {
        domain: bestEntry.canonical,
        relatedDomains: [...bestEntry.related],
        source: 'cwd',
      };
    }
  }

  // 6. Default fallback
  return {
    domain: 'global',
    relatedDomains: [],
    source: 'default',
  };
}
