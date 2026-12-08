/**
 * Pure scoring formulas from BRD §8. No database access, so they are unit-testable.
 */

/** §8.2 Parameter % = (Rating ÷ Max Rating) × 100 */
export const normalize = (rating, max) => (rating / max) * 100;

/** Weighted average over items with a non-null value; null when nothing to average. */
export function weightedAverage(items) {
  let sum = 0;
  let weights = 0;
  for (const { value, weight } of items) {
    if (value == null || !(weight > 0)) continue;
    sum += value * weight;
    weights += weight;
  }
  return weights ? sum / weights : null;
}

/** §8.3 Discipline Score = Σ(Parameter % × Weight) ÷ Σ Weights. ratings: [{ rating, max, weight }] */
export const disciplineScore = (ratings) =>
  weightedAverage(ratings.map((r) => ({ value: normalize(r.rating, r.max), weight: r.weight ?? 1 })));

/**
 * §8.5 Overall = weighted average of category scores.
 * Categories without data (e.g. a batsman never evaluated on bowling) are left out and the
 * remaining weights are re-normalised, so a missing category does not count as zero.
 */
export const overallScore = (categories, weights) =>
  weightedAverage(Object.entries(weights).map(([k, weight]) => ({ value: categories[k], weight })));

/** §8.6 Discipline & Consistency from attendance, punctuality, attitude and drill completion. */
export const consistencyScore = (parts, weights) =>
  weightedAverage(Object.entries(weights).map(([k, weight]) => ({ value: parts[k], weight })));

export const roleWeights = (cfg, playingRole) => cfg.roleWeights[playingRole] ?? cfg.roleWeights.default;
