import { db } from '../db.js';
import { getConfig } from '../config.js';
import { addDays, today, round1 } from '../util.js';
import { weightedAverage, overallScore, consistencyScore, roleWeights } from './formulas.js';

export const DISCIPLINES = ['batting', 'bowling', 'fielding'];
export const CATEGORIES = [...DISCIPLINES, 'discipline'];

const q = {
  student: db.prepare('SELECT id, playing_role, age_group, batch_id FROM students WHERE id = ?'),
  evals: db.prepare(
    `SELECT e.session_id, e.discipline, e.score, e.assessment_type, e.attitude
     FROM evaluations e JOIN sessions s ON s.id = e.session_id
     WHERE e.student_id = ? AND s.date BETWEEN ? AND ?`
  ),
  attendance: db.prepare(
    `SELECT a.status FROM attendance a JOIN sessions s ON s.id = a.session_id
     WHERE a.student_id = ? AND s.date BETWEEN ? AND ?`
  ),
  drills: db.prepare(
    `SELECT status FROM drill_assignments
     WHERE student_id = ? AND substr(created_at, 1, 10) BETWEEN ? AND ?`
  ),
  roster: db.prepare(
    `SELECT st.id, u.name, st.age_group, st.playing_role, st.batch_id, b.name AS batch_name, b.skill_level
     FROM students st JOIN users u ON u.id = st.user_id LEFT JOIN batches b ON b.id = st.batch_id
     WHERE u.status = 'active' ORDER BY u.name`
  ),
};

/** Excused and Leave sessions are excluded from the denominator (§8.6 addition). */
export function attendanceStats(rows) {
  const c = { present: 0, late: 0, absent: 0, excused: 0, leave: 0 };
  for (const r of rows) c[r.status] += 1;
  const attended = c.present + c.late;
  const counted = attended + c.absent;
  return {
    ...c,
    attended,
    attendancePct: counted ? (attended / counted) * 100 : null,
    punctualityPct: attended ? (c.present / attended) * 100 : null,
  };
}

/** Rolling-window scores for one student (§8.4–8.6). */
export function studentScores(studentId, { asOf = today(), cfg = getConfig(), windowDays = cfg.windowDays, student } = {}) {
  student ??= q.student.get(studentId);
  const from = addDays(asOf, -(windowDays - 1));
  const evals = q.evals.all(studentId, from, asOf);

  const cat = {};
  for (const d of DISCIPLINES) {
    cat[d] = weightedAverage(
      evals
        .filter((e) => e.discipline === d)
        .map((e) => ({ value: e.score, weight: e.assessment_type === 'formal' ? cfg.formalWeight : 1 }))
    );
  }

  const att = attendanceStats(q.attendance.all(studentId, from, asOf));
  const rated = evals.filter((e) => e.attitude != null);
  const attitudePct = rated.length ? (rated.reduce((s, e) => s + e.attitude, 0) / rated.length / 5) * 100 : null;
  const drills = q.drills.all(studentId, from, asOf);
  const drillPct = drills.length ? (drills.filter((d) => d.status === 'completed').length / drills.length) * 100 : null;

  cat.discipline = consistencyScore(
    { attendance: att.attendancePct, punctuality: att.punctualityPct, attitude: attitudePct, drills: drillPct },
    cfg.disciplineWeights
  );

  const weights = roleWeights(cfg, student?.playing_role);
  return {
    overall: round1(overallScore(cat, weights)),
    batting: round1(cat.batting),
    bowling: round1(cat.bowling),
    fielding: round1(cat.fielding),
    discipline: round1(cat.discipline),
    attendancePct: round1(att.attendancePct),
    punctualityPct: round1(att.punctualityPct),
    attitudePct: round1(attitudePct),
    drillPct: round1(drillPct),
    attended: att.attended,
    evaluatedSessions: new Set(evals.map((e) => e.session_id)).size,
    weights,
  };
}

export function attentionReasons(entry, cfg) {
  const r = [];
  const s = entry.scores;
  if (s.overall != null && s.overall < cfg.needsAttention.overallBelow) r.push(`Overall below ${cfg.needsAttention.overallBelow}%`);
  if (entry.improvement != null && entry.improvement < -cfg.needsAttention.declineAbove)
    r.push(`Down ${Math.abs(entry.improvement)} pts in ${cfg.windowDays} days`);
  if (s.attendancePct != null && s.attendancePct < cfg.needsAttention.attendanceBelow)
    r.push(`Attendance ${s.attendancePct}%`);
  return r;
}

/** Current + previous-window scores for every active student. Used by rankings and dashboards. */
export function academySnapshot({ asOf = today(), cfg = getConfig(), studentIds = null } = {}) {
  let roster = q.roster.all();
  if (studentIds) {
    const allowed = new Set(studentIds);
    roster = roster.filter((s) => allowed.has(s.id));
  }
  const prevAsOf = addDays(asOf, -cfg.windowDays);
  return roster.map((s) => {
    const scores = studentScores(s.id, { asOf, cfg, student: s });
    const previous = studentScores(s.id, { asOf: prevAsOf, cfg, student: s });
    const improvement = scores.overall != null && previous.overall != null ? round1(scores.overall - previous.overall) : null;
    const entry = {
      ...s,
      scores,
      previousOverall: previous.overall,
      improvement,
      eligible: scores.evaluatedSessions >= cfg.minSessionsForRanking,
    };
    entry.attention = attentionReasons(entry, cfg);
    return entry;
  });
}

/** Rank eligible students on a category. Tie-breaker: higher attendance (§8.7). */
export function rank(entries, category) {
  const value = (e) => (category === 'improvement' ? e.improvement : e.scores[category]);
  return entries
    .filter((e) => e.eligible && value(e) != null)
    .sort((a, b) => value(b) - value(a) || (b.scores.attendancePct ?? 0) - (a.scores.attendancePct ?? 0))
    .map((e, i) => ({ ...e, rank: i + 1, value: value(e) }));
}
