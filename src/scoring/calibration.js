import { db } from '../db.js';
import { getConfig } from '../config.js';
import { today, addDays, round1 } from '../util.js';

/**
 * Coach rating calibration (§8.7 "bias calibration").
 *
 * A coach who rates generously makes their players look better than equally good players elsewhere.
 * The fairest comparison is paired: the same player, same discipline, rated by different coaches.
 * Where a coach has enough paired ratings we use that offset; otherwise we fall back to the coach's
 * mean against the academy mean, which is confounded by batch ability and is labelled as such.
 */

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const sd = (xs) => {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
};

/** Pure core, unit-tested: rows = [{ coach, student, discipline, score }]. */
export function calibrate(rows, { flagPoints = 5, minEvaluations = 15 } = {}) {
  const all = rows.map((r) => r.score);
  const academyMean = mean(all);
  const academySd = sd(all);
  const disciplineMean = {};
  for (const d of new Set(rows.map((r) => r.discipline))) disciplineMean[d] = mean(rows.filter((r) => r.discipline === d).map((r) => r.score));

  // student|discipline → coach → scores
  const cells = new Map();
  for (const r of rows) {
    const key = `${r.student}|${r.discipline}`;
    if (!cells.has(key)) cells.set(key, new Map());
    const byCoach = cells.get(key);
    if (!byCoach.has(r.coach)) byCoach.set(r.coach, []);
    byCoach.get(r.coach).push(r.score);
  }

  const coaches = [...new Set(rows.map((r) => r.coach))].map((coach) => {
    const mine = rows.filter((r) => r.coach === coach);
    const scores = mine.map((r) => r.score);
    let pairedN = 0;
    let pairedSum = 0;
    const diffs = [];
    for (const byCoach of cells.values()) {
      const own = byCoach.get(coach);
      if (!own) continue;
      const others = [...byCoach.entries()].filter(([c]) => c !== coach).flatMap(([, s]) => s);
      if (!others.length) continue;
      const diff = mean(own) - mean(others);
      pairedSum += diff * own.length;
      pairedN += own.length;
      diffs.push(diff);
    }
    const paired = pairedN >= minEvaluations;
    const rawOffset = mean(scores) - academyMean;
    const offset = paired ? pairedSum / pairedN : rawOffset;
    const byDiscipline = {};
    for (const d of Object.keys(disciplineMean)) {
      const ds = mine.filter((r) => r.discipline === d).map((r) => r.score);
      if (ds.length) byDiscipline[d] = { evaluations: ds.length, mean: round1(mean(ds)), offset: round1(mean(ds) - disciplineMean[d]) };
    }
    const enough = scores.length >= minEvaluations;
    const flag = !enough ? 'insufficient' : Math.abs(offset) < flagPoints ? 'ok' : offset > 0 ? 'lenient' : 'strict';
    const spread = sd(scores);
    return {
      coach,
      evaluations: scores.length,
      mean: round1(mean(scores)),
      offset: round1(offset),
      method: paired ? 'paired' : 'raw',
      pairedEvaluations: pairedN,
      // Standard error of the paired offset, so a reader can tell noise from a real lean.
      stdError: paired && diffs.length > 1 ? round1(sd(diffs) / Math.sqrt(diffs.length)) : null,
      spread: spread == null ? null : round1(spread),
      // Rates everyone about the same (spread well below the academy's): rankings lose meaning.
      compressed: enough && spread != null && academySd != null && spread < academySd * 0.6,
      flag,
      byDiscipline,
    };
  });

  return {
    academyMean: academyMean == null ? null : round1(academyMean),
    academySd: academySd == null ? null : round1(academySd),
    disciplineMean: Object.fromEntries(Object.entries(disciplineMean).map(([d, m]) => [d, round1(m)])),
    coaches: coaches.sort((a, b) => Math.abs(b.offset ?? 0) - Math.abs(a.offset ?? 0)),
  };
}

/** Calibration over the configured window, optionally limited to some batches (branch filter). */
export function coachCalibration({ asOf = today(), cfg = getConfig(), batchIds = null } = {}) {
  const { windowDays, flagPoints, minEvaluations } = cfg.calibration;
  const from = addDays(asOf, -(windowDays - 1));
  if (batchIds && !batchIds.length) return { from, to: asOf, windowDays, flagPoints, academyMean: null, coaches: [] };
  const rows = db
    .prepare(
      `SELECT e.coach_user_id AS coach, e.student_id AS student, e.discipline, e.score
       FROM evaluations e JOIN sessions s ON s.id = e.session_id
       WHERE s.date BETWEEN ? AND ? AND e.coach_user_id IS NOT NULL
       ${batchIds ? `AND s.batch_id IN (${batchIds.map(() => '?').join(',')})` : ''}`
    )
    .all(from, asOf, ...(batchIds ?? []));
  const result = calibrate(rows, { flagPoints, minEvaluations });
  const names = new Map(db.prepare("SELECT id, name FROM users WHERE role IN ('coach','admin','super_admin')").all().map((u) => [u.id, u.name]));
  return {
    from,
    to: asOf,
    windowDays,
    flagPoints,
    minEvaluations,
    ...result,
    coaches: result.coaches.map((c) => ({ ...c, userId: c.coach, name: names.get(c.coach) ?? 'Unknown' })),
  };
}
