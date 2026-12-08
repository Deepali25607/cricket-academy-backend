import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { notify } from '../notify.js';
import { getConfig } from '../config.js';
import { coachCalibration } from '../scoring/calibration.js';
import { disciplineScore } from '../scoring/formulas.js';
import { HttpError, today, addDays, round1, parseJson } from '../util.js';
import { can } from '../permissions.js';

/**
 * Head Coach moderation of other coaches' evaluations (FR-D10, §8.7).
 * The queue puts first the ratings that stand out: far from what other coaches gave the same player,
 * or from a coach the calibration report flags. The reviewer can approve, adjust the ratings (the
 * original is kept), or send it back to the coach with a note and a one-time unlock to fix it.
 */
const router = Router();

/** Head Coach, Admins and Super Admins moderate. */
function assertModerator(user) {
  if (user.role === 'coach' && user.isHeadCoach) return;
  if (['admin', 'super_admin'].includes(user.role) && can(user, 'ratings.moderate')) return;
  throw new HttpError(403, 'Only the Head Coach or an Admin can moderate evaluations');
}

const BASE_SQL = `
  SELECT e.*, s.date AS session_date, s.batch_id, b.name AS batch_name, su.name AS student_name, st.playing_role,
    cu.name AS coach_name, t.rating_max
  FROM evaluations e
  JOIN sessions s ON s.id = e.session_id JOIN batches b ON b.id = s.batch_id
  JOIN students st ON st.id = e.student_id JOIN users su ON su.id = st.user_id
  LEFT JOIN users cu ON cu.id = e.coach_user_id
  LEFT JOIN templates t ON t.id = e.template_id`;

function ratingsOf(evaluationId) {
  return db
    .prepare(
      `SELECT tp.id AS param_id, tp.name, tp.weight, tp.rubric, er.rating FROM evaluation_ratings er
       JOIN template_params tp ON tp.id = er.param_id WHERE er.evaluation_id = ? ORDER BY tp.sort`
    )
    .all(evaluationId);
}

/** What other coaches gave the same player in the same discipline recently. */
function peerView(e) {
  const row = db
    .prepare(
      `SELECT AVG(e2.score) AS mean, COUNT(*) AS n FROM evaluations e2 JOIN sessions s2 ON s2.id = e2.session_id
       WHERE e2.student_id = ? AND e2.discipline = ? AND e2.id <> ? AND e2.coach_user_id <> ? AND s2.date BETWEEN ? AND ?`
    )
    .get(e.student_id, e.discipline, e.id, e.coach_user_id ?? -1, addDays(e.session_date, -60), addDays(e.session_date, 30));
  return row.n ? { mean: round1(row.mean), n: row.n, gap: round1(e.score - row.mean) } : null;
}

function history(evaluationId) {
  return db
    .prepare(
      `SELECT r.*, u.name AS reviewer_name FROM evaluation_reviews r JOIN users u ON u.id = r.reviewer_id
       WHERE r.evaluation_id = ? ORDER BY r.id DESC`
    )
    .all(evaluationId)
    .map((r) => ({ ...r, old_ratings: parseJson(r.old_ratings, null) }));
}

router.get('/', (req, res) => {
  assertModerator(req.user);
  const days = Math.min(Math.max(Number(req.query.days) || 14, 1), 90);
  const status = ['pending', 'reviewed', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const where = ['s.date BETWEEN ? AND ?'];
  const args = [addDays(today(), -(days - 1)), today()];
  // Nobody moderates their own ratings.
  where.push('(e.coach_user_id IS NULL OR e.coach_user_id <> ?)');
  args.push(req.user.id);
  if (status === 'pending') where.push('e.review_status IS NULL');
  if (status === 'reviewed') where.push('e.review_status IS NOT NULL');
  if (req.query.coachUserId) {
    where.push('e.coach_user_id = ?');
    args.push(Number(req.query.coachUserId));
  }
  if (['batting', 'bowling', 'fielding'].includes(req.query.discipline)) {
    where.push('e.discipline = ?');
    args.push(req.query.discipline);
  }

  const cfg = getConfig();
  const calib = coachCalibration({ cfg });
  const coachFlag = new Map(calib.coaches.map((c) => [c.userId, c]));
  const flagAt = cfg.calibration.flagPoints;

  const rows = db.prepare(`${BASE_SQL} WHERE ${where.join(' AND ')} ORDER BY s.date DESC, e.id DESC LIMIT 400`).all(...args);
  const items = rows.map((e) => {
    const peers = peerView(e);
    const coach = coachFlag.get(e.coach_user_id);
    const reasons = [];
    if (peers && Math.abs(peers.gap) >= flagAt * 2) reasons.push(peers.gap > 0 ? 'Higher than other coaches gave' : 'Lower than other coaches gave');
    // The coach's general lean only matters when this rating leans the same way.
    const leansWithCoach = peers && coach && ((coach.flag === 'lenient' && peers.gap >= flagAt) || (coach.flag === 'strict' && peers.gap <= -flagAt));
    if (leansWithCoach) reasons.push(coach.flag === 'lenient' ? 'Coach rates generously' : 'Coach rates strictly');
    if (e.score >= 95 || e.score <= 25) reasons.push('Extreme score');
    return {
      id: e.id,
      session_id: e.session_id,
      session_date: e.session_date,
      batch_name: e.batch_name,
      student_id: e.student_id,
      student_name: e.student_name,
      playing_role: e.playing_role,
      coach_user_id: e.coach_user_id,
      coach_name: e.coach_name,
      discipline: e.discipline,
      assessment_type: e.assessment_type,
      score: round1(e.score),
      review_status: e.review_status,
      peers,
      coachFlag: coach ? { flag: coach.flag, offset: coach.offset } : null,
      reasons,
      priority: (peers ? Math.abs(peers.gap) : 0) + (reasons.length ? 10 * reasons.length : 0),
    };
  });
  // Stand-out ratings first, then newest.
  items.sort((a, b) => b.priority - a.priority || b.session_date.localeCompare(a.session_date));

  const pendingCount = db
    .prepare(
      `SELECT COUNT(*) AS n FROM evaluations e JOIN sessions s ON s.id = e.session_id
       WHERE e.review_status IS NULL AND s.date BETWEEN ? AND ? AND (e.coach_user_id IS NULL OR e.coach_user_id <> ?)`
    )
    .get(addDays(today(), -(days - 1)), today(), req.user.id).n;

  res.json({
    days,
    status,
    pendingCount,
    flaggedCount: items.filter((i) => i.reasons.length && !i.review_status).length,
    coaches: calib.coaches.filter((c) => c.userId !== req.user.id).map((c) => ({ userId: c.userId, name: c.name, flag: c.flag, offset: c.offset })),
    items: items.slice(0, 150),
  });
});

router.get('/evaluations/:id', (req, res) => {
  assertModerator(req.user);
  const e = db.prepare(`${BASE_SQL} WHERE e.id = ?`).get(Number(req.params.id));
  if (!e) throw new HttpError(404, 'Evaluation not found');
  const params = db.prepare('SELECT id, name, weight, rubric FROM template_params WHERE template_id = ? ORDER BY sort').all(e.template_id);
  res.json({
    evaluation: {
      ...e,
      score: round1(e.score),
      strengths: parseJson(e.strengths, []),
      weaknesses: parseJson(e.weaknesses, []),
      ratings: ratingsOf(e.id),
      params,
      peers: peerView(e),
      own: e.coach_user_id === req.user.id,
    },
    history: history(e.id),
  });
});

router.post('/evaluations/:id', (req, res) => {
  assertModerator(req.user);
  const e = db.prepare(`${BASE_SQL} WHERE e.id = ?`).get(Number(req.params.id));
  if (!e) throw new HttpError(404, 'Evaluation not found');
  if (e.coach_user_id === req.user.id) throw new HttpError(403, 'You cannot moderate your own evaluation');
  const action = req.body?.action;
  const note = req.body?.note?.toString().trim().slice(0, 500) || null;
  if (!['approve', 'adjust', 'return'].includes(action)) throw new HttpError(400, 'action must be approve, adjust or return');
  if (action !== 'approve' && (!note || note.length < 5)) throw new HttpError(400, 'Add a short note for the coach');

  const before = ratingsOf(e.id);
  let newScore = e.score;
  const subject = `${e.student_name.split(' ')[0]}'s ${e.discipline} rating from ${e.session_date}`;

  tx(() => {
    if (action === 'adjust') {
      const params = db.prepare('SELECT * FROM template_params WHERE template_id = ? ORDER BY sort').all(e.template_id);
      const max = e.rating_max ?? 5;
      const rated = [];
      for (const p of params) {
        const v = req.body?.ratings?.[p.id];
        if (v == null || v === '') continue;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > max) throw new HttpError(400, `Ratings must be 1–${max}`);
        rated.push({ param: p, rating: n });
      }
      if (!rated.length) throw new HttpError(400, 'Rate at least one parameter');
      const same = rated.length === before.length && rated.every((r) => before.find((b) => b.param_id === r.param.id)?.rating === r.rating);
      if (same) throw new HttpError(400, 'Nothing changed. Use Approve if the ratings are fair.');
      newScore = disciplineScore(rated.map((r) => ({ rating: r.rating, max, weight: r.param.weight })));
      db.prepare('DELETE FROM evaluation_ratings WHERE evaluation_id = ?').run(e.id);
      const ins = db.prepare('INSERT INTO evaluation_ratings (evaluation_id, param_id, rating) VALUES (?, ?, ?)');
      for (const r of rated) ins.run(e.id, r.param.id, r.rating);
      db.prepare('UPDATE evaluations SET score = ?, updated_at = ? WHERE id = ?').run(newScore, nowIso(), e.id);
    }
    const status = { approve: 'approved', adjust: 'adjusted', return: 'returned' }[action];
    db.prepare('UPDATE evaluations SET review_status = ? WHERE id = ?').run(status, e.id);
    db.prepare(
      'INSERT INTO evaluation_reviews (evaluation_id, reviewer_id, action, note, old_score, new_score, old_ratings, created_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run(e.id, req.user.id, status, note, e.score, newScore, JSON.stringify(before.map((b) => ({ param_id: b.param_id, name: b.name, rating: b.rating }))), nowIso());

    // Sending it back opens a one-time edit window for the coach, like an approved edit request (§10.4).
    if (action === 'return' && e.coach_user_id) {
      const hours = getConfig().editUnlockHours;
      db.prepare(
        `INSERT INTO edit_requests (evaluation_id, requested_by, reason, status, decided_by, decided_at, expires_at, created_at)
         VALUES (?,?,?,'approved',?,?,?,?)`
      ).run(e.id, e.coach_user_id, `Returned by ${req.user.name}: ${note}`, req.user.id, nowIso(), new Date(Date.now() + hours * 3600000).toISOString(), nowIso());
    }
    audit(req.user.id, 'evaluation', e.id, `moderate_${status}`, { score: e.score, ratings: before.map((b) => [b.name, b.rating]) }, { score: newScore, note }, req.ip);
  });

  if (e.coach_user_id && action !== 'approve') {
    notify(
      [e.coach_user_id],
      'moderation',
      action === 'adjust'
        ? `${req.user.name} adjusted ${subject}: ${round1(e.score)}% → ${round1(newScore)}%. “${note}”`
        : `${req.user.name} sent back ${subject}: “${note}”. You can edit it once in the next ${getConfig().editUnlockHours} hours.`
    );
  }
  res.json({ ok: true, status: action, score: round1(newScore) });
});

export default router;
