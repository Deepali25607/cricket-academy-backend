import { db } from '../db.js';
import { getConfig } from '../config.js';
import { signMedia } from '../auth.js';
import { addDays, today, round1, parseJson, daysBetween, initials } from '../util.js';
import { DISCIPLINES, studentScores, academySnapshot, rank } from './engine.js';

const RANK_VIEWERS_WITH_LIMITS = ['student', 'parent'];

/** Strengths/weaknesses from coach tags (weighted by recency) and parameter averages (FR-E03). */
function deriveTraits(evals, params, asOf) {
  const tally = { strength: new Map(), weakness: new Map() };
  for (const e of evals) {
    const age = daysBetween(e.date, asOf);
    if (age > 60) continue;
    const w = 0.5 ** (age / 14); // 14-day half-life
    for (const [kind, list] of [['strength', e.strengths], ['weakness', e.weaknesses]]) {
      for (const label of parseJson(list, [])) {
        const prev = tally[kind].get(label) ?? { label, discipline: e.discipline, weight: 0, count: 0 };
        prev.weight += w;
        prev.count += 1;
        tally[kind].set(label, prev);
      }
    }
  }
  const top = (kind) =>
    [...tally[kind].values()]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 3)
      .map((t) => ({ label: t.label, discipline: t.discipline, detail: `Noted ${t.count}× by coaches`, source: 'coach' }));

  const strengths = top('strength');
  const weaknesses = top('weakness');
  const sorted = params.filter((p) => p.n >= 2).sort((a, b) => b.pct - a.pct);
  const add = (list, p) => {
    if (list.length < 5 && !list.some((t) => t.label === p.name))
      list.push({ label: p.name, discipline: p.discipline, detail: `Averaging ${round1(p.pct)}%`, source: 'score' });
  };
  sorted.slice(0, 2).forEach((p) => add(strengths, p));
  sorted.slice(-2).reverse().forEach((p) => p.pct < 70 && add(weaknesses, p));
  return { strengths, weaknesses };
}

function badgesFor(totals, scores, improvement, cfg) {
  const badges = [];
  for (const n of [100, 50, 25, 10]) {
    if (totals.attended >= n) {
      badges.push({ id: `sessions-${n}`, label: `${n} Sessions`, icon: 'flame' });
      break;
    }
  }
  if (scores.attendancePct === 100 && scores.attended >= 6) badges.push({ id: 'iron', label: 'Never Misses', icon: 'shield' });
  if (improvement != null && improvement >= cfg.improvementThreshold) badges.push({ id: 'rising', label: 'Rising Star', icon: 'trending' });
  if ((scores.batting ?? 0) >= 80) badges.push({ id: 'bat', label: 'Run Machine', icon: 'bat' });
  if ((scores.bowling ?? 0) >= 80) badges.push({ id: 'bowl', label: 'Strike Bowler', icon: 'target' });
  if ((scores.fielding ?? 0) >= 80) badges.push({ id: 'field', label: 'Safe Hands', icon: 'hand' });
  return badges;
}

/** Full player performance profile (Module E) for one student. Caller must check access first. */
export function buildProfile(studentId, viewer) {
  const cfg = getConfig();
  const asOf = today();
  const student = db
    .prepare(
      `SELECT st.*, u.name, u.email, u.mobile, b.name AS batch_name, b.skill_level, b.venue
       FROM students st JOIN users u ON u.id = st.user_id LEFT JOIN batches b ON b.id = st.batch_id
       WHERE st.id = ?`
    )
    .get(studentId);
  if (!student) return null;

  const scores = studentScores(studentId, { asOf, cfg, student });
  const previous = studentScores(studentId, { asOf: addDays(asOf, -cfg.windowDays), cfg, student });
  const improvement = scores.overall != null && previous.overall != null ? round1(scores.overall - previous.overall) : null;

  // Weekly rolling trend, last 8 weeks (FR-E04, FR-E05)
  const trend = [];
  for (let k = 7; k >= 0; k--) {
    const d = addDays(asOf, -7 * k);
    const s = studentScores(studentId, { asOf: d, cfg, student });
    trend.push({ date: d, overall: s.overall, batting: s.batting, bowling: s.bowling, fielding: s.fielding, discipline: s.discipline });
  }

  const evals = db
    .prepare(
      `SELECT e.*, s.date, u.name AS coach_name FROM evaluations e
       JOIN sessions s ON s.id = e.session_id LEFT JOIN users u ON u.id = e.coach_user_id
       WHERE e.student_id = ? ORDER BY s.date DESC, e.id DESC`
    )
    .all(studentId);

  // Per-session series, last 45 days
  const byDate = new Map();
  for (const e of evals) {
    if (daysBetween(e.date, asOf) > 45) continue;
    const row = byDate.get(e.date) ?? { date: e.date };
    row[e.discipline] = round1(e.score);
    byDate.set(e.date, row);
  }
  const sessionSeries = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));

  // Improvement vs previous session and vs 4-week average (FR-D07)
  const deltas = {};
  for (const d of DISCIPLINES) {
    const list = evals.filter((e) => e.discipline === d);
    const last = list[0]?.score ?? null;
    const prev = list[1]?.score ?? null;
    const recent = list.filter((e) => daysBetween(e.date, asOf) < 28);
    const avg4w = recent.length ? recent.reduce((s, e) => s + e.score, 0) / recent.length : null;
    deltas[d] = {
      last: round1(last),
      vsPrevious: last != null && prev != null ? round1(last - prev) : null,
      avg4w: round1(avg4w),
      vs4w: last != null && avg4w != null ? round1(last - avg4w) : null,
    };
  }

  const params = db
    .prepare(
      `SELECT tp.id, tp.name, e.discipline, AVG(r.rating * 100.0 / t.rating_max) AS pct, COUNT(*) AS n
       FROM evaluation_ratings r
       JOIN evaluations e ON e.id = r.evaluation_id
       JOIN sessions s ON s.id = e.session_id
       JOIN template_params tp ON tp.id = r.param_id
       JOIN templates t ON t.id = tp.template_id
       WHERE e.student_id = ? AND s.date BETWEEN ? AND ?
       GROUP BY tp.id ORDER BY e.discipline, tp.sort`
    )
    .all(studentId, addDays(asOf, -(cfg.windowDays - 1)), asOf);
  const parameters = Object.fromEntries(
    DISCIPLINES.map((d) => [d, params.filter((p) => p.discipline === d).map((p) => ({ name: p.name, pct: round1(p.pct) }))])
  );

  const drills = db
    .prepare(
      `SELECT da.id, da.status, da.due_date, da.created_at, da.completed_at, d.name, d.discipline, d.description, d.difficulty,
              u.name AS assigned_by_name
       FROM drill_assignments da JOIN drills d ON d.id = da.drill_id LEFT JOIN users u ON u.id = da.assigned_by
       WHERE da.student_id = ? ORDER BY (da.status = 'completed'), da.created_at DESC LIMIT 12`
    )
    .all(studentId);

  const attendance = db
    .prepare(
      `SELECT s.date, a.status FROM attendance a JOIN sessions s ON s.id = a.session_id
       WHERE a.student_id = ? AND s.date >= ? ORDER BY s.date`
    )
    .all(studentId, addDays(asOf, -62));
  const totals = db
    .prepare(`SELECT COUNT(*) AS attended FROM attendance WHERE student_id = ? AND status IN ('present','late')`)
    .get(studentId);

  const videos = db
    .prepare(
      `SELECT v.id, v.discipline, v.original_name, v.mime, v.size, v.created_at, v.filename, u.name AS uploaded_by_name,
         (SELECT COUNT(*) FROM video_annotations a WHERE a.video_id = v.id) AS annotation_count
       FROM videos v LEFT JOIN users u ON u.id = v.uploaded_by WHERE v.student_id = ? ORDER BY v.created_at DESC`
    )
    .all(studentId)
    .map(({ filename, ...v }) => ({ ...v, url: signMedia(filename) }));

  // Rank within peer group (age group), honouring visibility for students/parents (FR-K05, §8.7)
  let ranking = null;
  const limited = RANK_VIEWERS_WITH_LIMITS.includes(viewer.role);
  if (!(limited && cfg.rankingVisibility === 'hidden')) {
    const peers = academySnapshot({ asOf, cfg }).filter((e) => e.age_group === student.age_group);
    const ranked = rank(peers, 'overall');
    const me = ranked.find((e) => e.id === student.id);
    ranking = {
      peerGroup: student.age_group,
      overall: me?.rank ?? null,
      of: ranked.length,
      eligible: scores.evaluatedSessions >= cfg.minSessionsForRanking,
      sessionsNeeded: Math.max(0, cfg.minSessionsForRanking - scores.evaluatedSessions),
    };
    for (const d of DISCIPLINES) ranking[d] = rank(peers, d).find((e) => e.id === student.id)?.rank ?? null;
  }

  const parents = viewer.role === 'parent' || viewer.role === 'student' ? undefined : db
    .prepare(
      `SELECT u.id, u.name, u.mobile, u.email, ps.relationship, ps.consent_at FROM parent_students ps
       JOIN users u ON u.id = ps.parent_user_id WHERE ps.student_id = ?`
    )
    .all(studentId);

  return {
    student: {
      id: student.id,
      name: student.name,
      initials: initials(student.name),
      email: viewer.role === 'coach' ? undefined : student.email,
      dob: student.dob,
      age_group: student.age_group,
      gender: student.gender,
      playing_role: student.playing_role,
      batting_hand: student.batting_hand,
      bowling_style: student.bowling_style,
      joining_date: student.joining_date,
      batch: student.batch_id ? { id: student.batch_id, name: student.batch_name, skill_level: student.skill_level, venue: student.venue } : null,
      parents,
    },
    scores,
    previousOverall: previous.overall,
    improvement,
    windowDays: cfg.windowDays,
    trend,
    sessionSeries,
    deltas,
    parameters,
    ...deriveTraits(evals, params, asOf),
    drills,
    feedback: evals.slice(0, 12).map((e) => ({
      id: e.id,
      date: e.date,
      discipline: e.discipline,
      score: round1(e.score),
      assessment_type: e.assessment_type,
      coach_name: e.coach_name,
      comments: e.comments,
      strengths: parseJson(e.strengths, []),
      weaknesses: parseJson(e.weaknesses, []),
    })),
    attendance,
    totals,
    videos,
    ranking,
    badges: badgesFor(totals, scores, improvement, cfg),
  };
}
