/**
 * Reciprocal Rank Fusion (RRF) for combining multiple ranked retrieval lists.
 * Zero external dependencies, deterministic tie-breaking.
 */

/**
 * Combine multiple ranked lists using weighted Reciprocal Rank Fusion.
 * score(id) = sum_r (w_r / (k + rank_r(id))), where rank_r is 1-based.
 *
 * @param {Record<string, Array<{ id: string, score?: number }>>} rankedLists
 * @param {{ k?: number, weights?: Record<string, number> }} [options]
 * @returns {Array<{
 *   id: string,
 *   rrfScore: number,
 *   normalizedScore: number,
 *   ranks: Record<string, number>,
 *   rawScores: Record<string, number>
 * }>}
 */
export function reciprocalRankFusion(rankedLists, { k = 60, weights = {} } = {}) {
  if (!rankedLists || typeof rankedLists !== 'object') return [];

  /** @type {Map<string, { id: string, rrfScore: number, ranks: Record<string, number>, rawScores: Record<string, number>, bestRank: number, listCount: number }>} */
  const acc = new Map();

  for (const [source, list] of Object.entries(rankedLists)) {
    if (!Array.isArray(list) || list.length === 0) continue;

    const weight = weights[source] !== undefined ? Number(weights[source]) : 1.0;
    if (!Number.isFinite(weight) || weight <= 0) continue;

    // Sort a shallow copy descending by score (stable sort preserves pre-sorted order on ties)
    const sorted = [...list].sort((a, b) => {
      const sa = typeof a?.score === 'number' && Number.isFinite(a.score) ? a.score : 0;
      const sb = typeof b?.score === 'number' && Number.isFinite(b.score) ? b.score : 0;
      return sb - sa;
    });

    const seenInSource = new Set();
    let rank = 0;

    for (const item of sorted) {
      if (!item || typeof item.id !== 'string' || item.id.length === 0) continue;
      if (seenInSource.has(item.id)) continue;
      seenInSource.add(item.id);
      rank += 1;

      const contribution = weight / (k + rank);
      let entry = acc.get(item.id);
      if (!entry) {
        entry = {
          id: item.id,
          rrfScore: 0,
          ranks: {},
          rawScores: {},
          bestRank: Infinity,
          listCount: 0,
        };
        acc.set(item.id, entry);
      }

      entry.rrfScore += contribution;
      entry.ranks[source] = rank;
      entry.rawScores[source] = typeof item.score === 'number' ? item.score : 0;
      if (rank < entry.bestRank) entry.bestRank = rank;
      entry.listCount += 1;
    }
  }

  const results = Array.from(acc.values());
  if (results.length === 0) return [];

  // Deterministic descending sort:
  // 1. rrfScore desc
  // 2. listCount desc (consensus across retrievers)
  // 3. bestRank asc
  // 4. id asc
  results.sort((a, b) => {
    const scoreDiff = b.rrfScore - a.rrfScore;
    if (Math.abs(scoreDiff) > 1e-12) return scoreDiff;
    if (b.listCount !== a.listCount) return b.listCount - a.listCount;
    if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const maxRrf = results[0].rrfScore;

  return results.map((entry) => ({
    id: entry.id,
    rrfScore: entry.rrfScore,
    normalizedScore: maxRrf > 0 ? entry.rrfScore / maxRrf : 0,
    ranks: entry.ranks,
    rawScores: entry.rawScores,
  }));
}
