/**
 * ACT-R base-level activation with category-specific recency decay and exposure fatigue.
 * Zero external dependencies, deterministic Node.js ESM.
 */

export const DEFAULT_HALF_LIFE_DAYS = Object.freeze({
  preference: 180,
  architecture: 180,
  entity: 120,
  decision: 120,
  experience: 90,
  event: 14,
});

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

/**
 * Compute activation multiplier combining:
 * 1. Category-specific exponential recency decay from updatedAtMs (fallback createdAtMs)
 * 2. ACT-R base-level reinforcement from 'read' events: ln(1 + sum((deltaHours + 1)^(-decayD)))
 * 3. Gentle exposure fatigue when repeated 'expose' events have zero/low 'read' drill-down ratio
 *
 * @param {object} doc
 * @param {{
 *   nowMs?: number,
 *   halfLifeDaysByCategory?: Record<string, number>,
 *   decayD?: number,
 *   exposurePenalty?: number,
 *   minMultiplier?: number,
 *   maxMultiplier?: number
 * }} [options]
 * @returns {{
 *   multiplier: number,
 *   recencyScore: number,
 *   reinforcement: number,
 *   exposureFatigue: number,
 *   readCount: number,
 *   exposeCount: number
 * }}
 */
export function computeActivation(
  doc,
  {
    nowMs = Date.now(),
    halfLifeDaysByCategory = DEFAULT_HALF_LIFE_DAYS,
    decayD = 0.5,
    exposurePenalty = 0.06,
    minMultiplier = 0.25,
    maxMultiplier = 1.6,
  } = {}
) {
  const refTs =
    typeof doc?.updatedAtMs === 'number' && Number.isFinite(doc.updatedAtMs)
      ? doc.updatedAtMs
      : typeof doc?.createdAtMs === 'number' && Number.isFinite(doc.createdAtMs)
        ? doc.createdAtMs
        : nowMs;

  const ageDays = Math.max(0, (nowMs - refTs) / MS_PER_DAY);
  const category = typeof doc?.category === 'string' ? doc.category.toLowerCase() : '';
  const halfLifeDays =
    (halfLifeDaysByCategory && halfLifeDaysByCategory[category]) ??
    DEFAULT_HALF_LIFE_DAYS[category] ??
    90;

  const recencyScore = halfLifeDays > 0 ? Math.pow(0.5, ageDays / halfLifeDays) : 1.0;

  let readCount = 0;
  let exposeCount = 0;
  let actrSum = 0;

  const accesses = Array.isArray(doc?.accesses) ? doc.accesses : [];
  for (const ev of accesses) {
    if (!ev || typeof ev.eventType !== 'string') continue;
    if (ev.eventType === 'read') {
      readCount += 1;
      const ts = typeof ev.tsMs === 'number' && Number.isFinite(ev.tsMs) ? ev.tsMs : nowMs;
      const deltaHours = Math.max(0, (nowMs - ts) / MS_PER_HOUR);
      actrSum += Math.pow(deltaHours + 1, -decayD);
    } else if (ev.eventType === 'expose') {
      exposeCount += 1;
    }
  }

  const reinforcement = Math.log(1 + actrSum);

  let exposureFatigue = 0;
  if (exposeCount > 0 && exposurePenalty > 0) {
    const drillDownRatio = Math.min(1, readCount / exposeCount);
    const missRatio = Math.max(0, 1 - drillDownRatio);
    const unclicked = Math.max(0, exposeCount - readCount);
    exposureFatigue = exposurePenalty * Math.log1p(unclicked) * missRatio;
  }

  // Brand-new doc with no accesses => recencyScore = 1.0, reinforcement = 0, fatigue = 0 => multiplier = 1.0
  const rawMultiplier = recencyScore + 0.25 * reinforcement - exposureFatigue;
  const multiplier = Math.min(maxMultiplier, Math.max(minMultiplier, rawMultiplier));

  return {
    multiplier,
    recencyScore,
    reinforcement,
    exposureFatigue,
    readCount,
    exposeCount,
  };
}
