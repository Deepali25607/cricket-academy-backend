import { Router } from 'express';
import { db } from '../db.js';
import { requireRole } from '../auth.js';
import { coachBatchIds, coachStudentIds, visibleStudentIds, effectiveBranchId } from '../access.js';
import { getConfig } from '../config.js';
import { academySnapshot, rank, CATEGORIES, attendanceStats } from '../scoring/engine.js';
import { HttpError, today, addDays, round1 } from '../util.js';
import { coachCalibration } from '../scoring/calibration.js';
import { branchBatchIds, listBranches } from './branches.js';
import { requirePerm } from '../permissions.js';

const router = Router();

export const avg = (xs) => {
  const v = xs.filter((x) => x != null);
  return v.length ? round1(v.reduce((a, b) => a + b, 0) / v.length) : null;
};

const slim = (e) => ({
  id: e.id,
  name: e.name,
  age_group: e.age_group,
  playing_role: e.playing_role,
  batch_name: e.batch_name,
  scores: e.scores,
  improvement: e.improvement,
  attention: e.attention,
  eligible: e.eligible,
  rank: e.rank,
  value: e.value,
});

/** Sessions in the window where some attending student is missing an evaluation for a session discipline. */
export function pendingEvaluations(batchIds, from, to) {
  if (!batchIds.length) return [];
  return db
    .prepare(
      `SELECT s.id, s.date, s.start_time, s.disciplines, b.name AS batch_name,
         (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id AND a.status IN ('present','late')) AS attended,
         (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id) AS marked,
         (SELECT COUNT(*) FROM evaluations e WHERE e.session_id = s.id) AS evaluated
       FROM sessions s JOIN batches b ON b.id = s.batch_id
       WHERE s.batch_id IN (${batchIds.map(() => '?').join(',')}) AND s.date BETWEEN ? AND ?
       ORDER BY s.date DESC`
    )
    .all(...batchIds, from, to)
    .map((s) => {
      const disciplines = s.disciplines.split(',');
      return { ...s, disciplines, expected: s.attended * disciplines.length };
    })
    .filter((s) => s.marked === 0 || s.evaluated < s.expected);
}

export function effectiveness(entries, completion) {
  return {
    students: entries.length,
    avgOverall: avg(entries.map((e) => e.scores.overall)),
    avgImprovement: avg(entries.map((e) => e.improvement)),
    improvedPct: entries.length
      ? round1((entries.filter((e) => (e.improvement ?? 0) > 0).length / entries.length) * 100)
      : null,
    evaluationCompletion: completion,
  };
}

export function completionRate(batchIds, from, to) {
  if (!batchIds.length) return null;
  const marks = batchIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT s.disciplines,
         (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id AND a.status IN ('present','late')) AS attended,
         (SELECT COUNT(*) FROM evaluations e WHERE e.session_id = s.id) AS evaluated
       FROM sessions s WHERE s.batch_id IN (${marks}) AND s.date BETWEEN ? AND ?`
    )
    .all(...batchIds, from, to);
  const expected = rows.reduce((s, r) => s + r.attended * r.disciplines.split(',').length, 0);
  const done = rows.reduce((s, r) => s + r.evaluated, 0);
  return expected ? round1(Math.min(100, (done / expected) * 100)) : null;
}

/* ---------- Coach dashboard (Module H) ---------- */

router.get('/coach', requireRole('coach'), (req, res) => {
  const cfg = getConfig();
  const asOf = today();
  const batchIds = coachBatchIds(req.user.coachId);
  const marks = batchIds.map(() => '?').join(',') || 'NULL';

  const sessions = db
    .prepare(
      `SELECT s.*, b.name AS batch_name, b.age_group,
         (SELECT COUNT(*) FROM students st WHERE st.batch_id = s.batch_id) AS roster,
         (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id) AS marked,
         (SELECT COUNT(*) FROM evaluations e WHERE e.session_id = s.id) AS evaluated
       FROM sessions s JOIN batches b ON b.id = s.batch_id
       WHERE s.batch_id IN (${marks}) AND s.date BETWEEN ? AND ? ORDER BY s.date, s.start_time`
    )
    .all(...batchIds, asOf, addDays(asOf, 6))
    .map((s) => ({ ...s, disciplines: s.disciplines.split(',') }));

  const entries = academySnapshot({ asOf, cfg, studentIds: coachStudentIds(req.user.coachId) });
  const from = addDays(asOf, -(cfg.windowDays - 1));

  res.json({
    today: sessions.filter((s) => s.date === asOf),
    upcoming: sessions.filter((s) => s.date > asOf),
    pending: pendingEvaluations(batchIds, addDays(asOf, -6), asOf).filter((s) => s.date < asOf || s.marked > 0),
    alerts: entries.filter((e) => e.attention.length).map(slim),
    students: entries.map(slim),
    effectiveness: effectiveness(entries, completionRate(batchIds, from, asOf)),
    batches: db.prepare(`SELECT id, name, age_group, skill_level FROM batches WHERE id IN (${marks})`).all(...batchIds),
  });
});

/* ---------- Academy dashboard for Admin / Manager / Super Admin (Module I) ---------- */

router.get('/academy', requirePerm('dashboard.academy'), (req, res) => {
  const cfg = getConfig();
  const asOf = today();
  const from = addDays(asOf, -(cfg.windowDays - 1));
  // Optional branch filter (FR-B07): null = whole academy.
  const branchId = effectiveBranchId(req.user, req.query.branchId);
  const scope = branchBatchIds(branchId);
  const inScope = (col) => (scope ? `AND ${col} IN (${scope.map(() => '?').join(',') || 'NULL'})` : '');
  const sp = scope ?? [];
  const entries = academySnapshot({ asOf, cfg }).filter((e) => !scope || scope.includes(e.batch_id));

  const activeIds = new Set(
    db
      .prepare(
        `SELECT DISTINCT a.student_id AS id FROM attendance a JOIN sessions s ON s.id = a.session_id
         WHERE a.status IN ('present','late') AND s.date BETWEEN ? AND ?`
      )
      .all(addDays(asOf, -29), asOf)
      .map((r) => r.id)
  );

  // Daily activity, last 14 days (FR-I08)
  const daily = [];
  for (let k = 13; k >= 0; k--) {
    const d = addDays(asOf, -k);
    const sessions = db.prepare(`SELECT COUNT(*) AS n FROM sessions s WHERE s.date = ? ${inScope('s.batch_id')}`).get(d, ...sp).n;
    const att = attendanceStats(
      db.prepare(`SELECT a.status FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE s.date = ? ${inScope('s.batch_id')}`).all(d, ...sp)
    );
    const evaluations = db
      .prepare(`SELECT COUNT(*) AS n FROM evaluations e JOIN sessions s ON s.id = e.session_id WHERE s.date = ? ${inScope('s.batch_id')}`)
      .get(d, ...sp).n;
    const videos = db
      .prepare(`SELECT COUNT(*) AS n FROM videos v JOIN students st ON st.id = v.student_id WHERE substr(v.created_at,1,10) = ? ${inScope('st.batch_id')}`)
      .get(d, ...sp).n;
    daily.push({ date: d, sessions, attended: att.attended, attendancePct: round1(att.attendancePct), evaluations, videos });
  }

  const batches = db
    .prepare(
      `SELECT b.id, b.name, b.age_group, b.skill_level, br.name AS branch_name FROM batches b
       LEFT JOIN branches br ON br.id = b.branch_id WHERE 1=1 ${inScope('b.id')} ORDER BY b.name`
    )
    .all(...sp)
    .map((b) => {
      const list = entries.filter((e) => e.batch_id === b.id);
      return {
        ...b,
        students: list.length,
        overall: avg(list.map((e) => e.scores.overall)),
        batting: avg(list.map((e) => e.scores.batting)),
        bowling: avg(list.map((e) => e.scores.bowling)),
        fielding: avg(list.map((e) => e.scores.fielding)),
        attendancePct: avg(list.map((e) => e.scores.attendancePct)),
        improvement: avg(list.map((e) => e.improvement)),
      };
    });

  const coaches = db
    .prepare('SELECT c.id, u.name, c.specialization FROM coaches c JOIN users u ON u.id = c.user_id WHERE u.status = ? ORDER BY u.name')
    .all('active')
    .map((c) => {
      const batchIds = coachBatchIds(c.id).filter((id) => !scope || scope.includes(id));
      const list = entries.filter((e) => batchIds.includes(e.batch_id));
      return { ...c, batchIds, ...effectiveness(list, completionRate(batchIds, from, asOf)) };
    })
    .filter((c) => !scope || c.batchIds.length)
    .map(({ batchIds, ...c }) => c);

  // Today's check-ins per batch by method (FR-L29)
  const checkins = db
    .prepare(
      `SELECT b.id, b.name, s.start_time,
         (SELECT COUNT(*) FROM students st JOIN users u ON u.id = st.user_id WHERE st.batch_id = b.id AND u.status = 'active') AS roster,
         SUM(a.status IN ('present','late') AND (a.method LIKE 'face%' OR a.method IN ('group_face','kiosk'))) AS face,
         SUM(a.status IN ('present','late') AND (a.method NOT LIKE 'face%' AND a.method NOT IN ('group_face','kiosk') OR a.method IS NULL)) AS manual,
         SUM(a.status = 'late') AS late,
         SUM(a.status IN ('excused','leave')) AS excused,
         SUM(a.status = 'absent') AS absent,
         SUM(a.check_out_at IS NOT NULL) AS checked_out
       FROM sessions s JOIN batches b ON b.id = s.batch_id LEFT JOIN attendance a ON a.session_id = s.id
       WHERE s.date = ? ${inScope('s.batch_id')} GROUP BY s.id ORDER BY s.start_time`
    )
    .all(asOf, ...sp)
    .map((r) => ({ ...r, face: r.face ?? 0, manual: r.manual ?? 0, late: r.late ?? 0, excused: r.excused ?? 0, absent: r.absent ?? 0, checked_out: r.checked_out ?? 0 }))
    .map((r) => ({ ...r, unmarked: Math.max(0, r.roster - r.face - r.manual - r.excused - r.absent) }));
  const faceWeek = db
    .prepare(
      `SELECT SUM(a.method LIKE 'face%' OR a.method IN ('group_face','kiosk')) AS face, COUNT(*) AS total FROM attendance a JOIN sessions s ON s.id = a.session_id
       WHERE s.date BETWEEN ? AND ? AND a.status IN ('present','late') ${inScope('s.batch_id')}`
    )
    .get(addDays(asOf, -6), asOf, ...sp);

  const monthStart = `${asOf.slice(0, 8)}01`;
  const month = {
    sessions: db.prepare(`SELECT COUNT(*) AS n FROM sessions s WHERE s.date BETWEEN ? AND ? ${inScope('s.batch_id')}`).get(monthStart, asOf, ...sp).n,
    evaluations: db
      .prepare(`SELECT COUNT(*) AS n FROM evaluations e JOIN sessions s ON s.id = e.session_id WHERE s.date BETWEEN ? AND ? ${inScope('s.batch_id')}`)
      .get(monthStart, asOf, ...sp).n,
    videos: db
      .prepare(`SELECT COUNT(*) AS n FROM videos v JOIN students st ON st.id = v.student_id WHERE substr(v.created_at,1,10) BETWEEN ? AND ? ${inScope('st.batch_id')}`)
      .get(monthStart, asOf, ...sp).n,
  };

  const calibration = coachCalibration({ asOf, cfg, batchIds: scope });

  res.json({
    totals: {
      registered: entries.length,
      active: entries.filter((e) => activeIds.has(e.id)).length,
      avgOverall: avg(entries.map((e) => e.scores.overall)),
      attendancePct: avg(entries.map((e) => e.scores.attendancePct)),
      evaluationCompletion: completionRate(batches.map((b) => b.id), from, asOf),
      coaches: coaches.length,
      ...month,
    },
    topPerformers: rank(entries, 'overall').slice(0, 5).map(slim),
    best: Object.fromEntries(['batting', 'bowling', 'fielding'].map((c) => [c, rank(entries, c).slice(0, 5).map(slim)])),
    mostImproved: rank(entries, 'improvement')
      .filter((e) => e.improvement >= cfg.improvementThreshold)
      .slice(0, 5)
      .map(slim),
    needsAttention: entries.filter((e) => e.attention.length).map(slim),
    batches,
    coaches,
    daily,
    checkins,
    faceShareWeek: faceWeek.total ? round1(((faceWeek.face ?? 0) / faceWeek.total) * 100) : null,
    calibration,
    branches: listBranches().filter((b) => b.active && (!req.user.branchId || b.id === req.user.branchId)),
    branchId,
    branchLocked: Boolean(req.user.branchId),
    windowDays: cfg.windowDays,
  });
});

/** Coach rating calibration detail (§8.7). */
router.get('/calibration', requirePerm('dashboard.academy', 'ratings.moderate'), (req, res) => {
  res.json(coachCalibration({ batchIds: branchBatchIds(effectiveBranchId(req.user, req.query.branchId)) }));
});


/* ---------- Rankings (§8.7, FR-I05, FR-F05) ---------- */

router.get('/rankings', (req, res) => {
  const cfg = getConfig();
  const category = req.query.category || 'overall';
  if (![...CATEGORIES, 'overall', 'improvement'].includes(category)) throw new HttpError(400, 'Unknown category');

  const limited = ['student', 'parent'].includes(req.user.role);
  if (limited && cfg.rankingVisibility === 'hidden') throw new HttpError(403, 'Rankings are not shared with students and parents');

  const mine = new Set(limited ? visibleStudentIds(req.user) : []);
  let ageGroup = req.query.ageGroup || null;
  // Students/parents see their own peer group by default (fair ranking within age group).
  if (limited && !ageGroup && mine.size) {
    ageGroup = db.prepare('SELECT age_group FROM students WHERE id = ?').get([...mine][0])?.age_group ?? null;
  }

  let entries = academySnapshot({ cfg });
  // Coaches rank only the players they coach; branch managers only their branch; the Head Coach sees all.
  if (req.user.branchId || (req.user.role === 'coach' && !req.user.isHeadCoach)) {
    const own = new Set(visibleStudentIds(req.user));
    entries = entries.filter((e) => own.has(e.id));
  }
  if (ageGroup) entries = entries.filter((e) => e.age_group === ageGroup);
  let ranked = rank(entries, category).map((e) => ({ ...slim(e), isMine: mine.has(e.id) }));

  if (limited) {
    if (cfg.rankingVisibility === 'own') ranked = ranked.filter((e) => e.isMine);
    else if (cfg.rankingVisibility === 'top10') ranked = ranked.filter((e) => e.rank <= 10 || e.isMine);
    // Never expose other children's detailed scores to students/parents.
    ranked = ranked.map((e) => (e.isMine ? e : { id: e.id, name: e.name, rank: e.rank, value: e.value, age_group: e.age_group, batch_name: e.batch_name }));
  }

  const ageGroups = db.prepare('SELECT DISTINCT age_group FROM students WHERE age_group IS NOT NULL ORDER BY age_group').all().map((r) => r.age_group);
  res.json({
    category,
    ageGroup,
    ageGroups,
    visibility: limited ? cfg.rankingVisibility : 'full',
    minSessions: cfg.minSessionsForRanking,
    rankings: ranked,
  });
});

export default router;
