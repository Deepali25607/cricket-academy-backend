import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { notify } from '../notify.js';
import { requireRole } from '../auth.js';
import { visibleBatchIds, coachBatchIds, parentUserIds, studentUserId } from '../access.js';
import { approvedLeave, checkConsecutiveAbsences, practiceMinutes } from '../attendance.js';
import { activeUnlock, consumeUnlock } from './editRequests.js';
import { attachFaceRoutes } from './face.js';
import { getConfig } from '../config.js';
import { disciplineScore } from '../scoring/formulas.js';
import { DISCIPLINES } from '../scoring/engine.js';
import { HttpError, today, addDays, round1, parseJson } from '../util.js';
import { requirePerm, can } from '../permissions.js';

const router = Router();
const ATTENDANCE_STATUSES = ['present', 'late', 'absent', 'excused', 'leave'];
const ADMINS = ['admin', 'super_admin'];
const FACE_METHODS = ['face', 'face_guest', 'group_face', 'kiosk'];

const getSession = (id) =>
  db
    .prepare(
      `SELECT s.*, b.name AS batch_name, b.age_group, b.skill_level, u.name AS coach_name
       FROM sessions s JOIN batches b ON b.id = s.batch_id
       LEFT JOIN coaches c ON c.id = s.coach_id LEFT JOIN users u ON u.id = c.user_id
       WHERE s.id = ?`
    )
    .get(id);

const withDisciplines = (s) => s && { ...s, disciplines: s.disciplines.split(',').filter(Boolean) };

function loadSessionFor(user, id) {
  const s = withDisciplines(getSession(Number(id)));
  const batches = visibleBatchIds(user);
  if (!s || (batches && !batches.includes(s.batch_id))) throw new HttpError(404, 'Session not found');
  return s;
}

/** Coaches can write to their own batches; admins and super admins to any. */
function assertCanWrite(user, session) {
  if (!can(user, 'sessions.record')) throw new HttpError(403, 'You do not have access to this');
  if (ADMINS.includes(user.role)) return;
  if (user.role === 'coach' && coachBatchIds(user.coachId).includes(session.batch_id)) return;
  throw new HttpError(403, 'Only the batch coach can record this session');
}

const sessionEnd = (s) => new Date(`${s.date}T${s.end_time || '23:59'}:00`).getTime();

/* ---------- Sessions ---------- */

router.get('/', (req, res) => {
  const from = req.query.from || addDays(today(), -14);
  const to = req.query.to || addDays(today(), 14);
  const ids = visibleBatchIds(req.user);
  const filter = ids ? `AND s.batch_id IN (${ids.map(() => '?').join(',') || 'NULL'})` : '';
  const sessions = db
    .prepare(
      `SELECT s.*, b.name AS batch_name, b.age_group,
         (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id AND a.status IN ('present','late')) AS present_count,
         (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id) AS marked_count,
         (SELECT COUNT(*) FROM evaluations e WHERE e.session_id = s.id) AS evaluation_count
       FROM sessions s JOIN batches b ON b.id = s.batch_id
       WHERE s.date BETWEEN ? AND ? ${filter} ORDER BY s.date, s.start_time`
    )
    .all(from, to, ...(ids ?? []))
    .map(withDisciplines);
  res.json({ sessions });
});

router.post('/', requireRole('coach', 'admin', 'super_admin'), (req, res) => {
  const { batchId, date, start_time, end_time, venue, disciplines } = req.body ?? {};
  const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(Number(batchId));
  if (!batch) throw new HttpError(400, 'Choose a batch');
  assertCanWrite(req.user, { batch_id: batch.id });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) throw new HttpError(400, 'date must be YYYY-MM-DD');
  const ds = (Array.isArray(disciplines) ? disciplines : []).filter((d) => DISCIPLINES.includes(d));
  if (!ds.length) throw new HttpError(400, 'Pick at least one discipline');

  const coachId =
    req.user.coachId ?? db.prepare('SELECT coach_id FROM batch_coaches WHERE batch_id = ? LIMIT 1').get(batch.id)?.coach_id ?? null;
  const id = Number(
    db
      .prepare(
        'INSERT INTO sessions (batch_id, coach_id, date, start_time, end_time, venue, disciplines, created_at) VALUES (?,?,?,?,?,?,?,?)'
      )
      .run(batch.id, coachId, date, start_time || batch.start_time, end_time || batch.end_time, venue || batch.venue, ds.join(','), nowIso())
      .lastInsertRowid
  );
  res.status(201).json({ id });
});

/** Session detail with roster, attendance, evaluations and each student's previous scores (FR-D06). */
router.get('/:id', (req, res) => {
  const session = loadSessionFor(req.user, req.params.id);
  if (!['coach', ...ADMINS, 'manager'].includes(req.user.role)) throw new HttpError(403, 'Not available for your role');

  const roster = db
    .prepare(
      `SELECT st.id, u.name, st.playing_role, st.batting_hand, st.bowling_style, st.age_group,
         EXISTS (SELECT 1 FROM face_templates ft WHERE ft.student_id = st.id) AS face_enrolled
       FROM students st JOIN users u ON u.id = st.user_id
       WHERE (st.batch_id = ? AND u.status = 'active')
          OR st.id IN (SELECT student_id FROM attendance WHERE session_id = ?)
       ORDER BY u.name`
    )
    .all(session.batch_id, session.id);

  const attendance = new Map(
    db.prepare('SELECT * FROM attendance WHERE session_id = ?').all(session.id).map((a) => [a.student_id, a])
  );
  const evals = db.prepare('SELECT * FROM evaluations WHERE session_id = ?').all(session.id);
  const ratings = db.prepare('SELECT param_id, rating FROM evaluation_ratings WHERE evaluation_id = ?');
  const prevStmt = db.prepare(
    `SELECT e.score, s.date FROM evaluations e JOIN sessions s ON s.id = e.session_id
     WHERE e.student_id = ? AND e.discipline = ? AND (s.date < ? OR (s.date = ? AND s.id < ?))
     ORDER BY s.date DESC, s.id DESC LIMIT 1`
  );

  const cfg = getConfig();
  const students = roster.map((st) => {
    const previous = {};
    for (const d of session.disciplines) {
      const p = prevStmt.get(st.id, d, session.date, session.date, session.id);
      previous[d] = p ? { score: round1(p.score), date: p.date } : null;
    }
    const evaluations = {};
    for (const e of evals.filter((x) => x.student_id === st.id)) {
      evaluations[e.discipline] = {
        id: e.id,
        score: round1(e.score),
        attitude: e.attitude,
        comments: e.comments,
        assessment_type: e.assessment_type,
        strengths: parseJson(e.strengths, []),
        weaknesses: parseJson(e.weaknesses, []),
        ratings: Object.fromEntries(ratings.all(e.id).map((r) => [r.param_id, r.rating])),
        locked: Date.now() > Date.parse(e.created_at) + cfg.editLockHours * 3600000 && !activeUnlock(e.id),
        editRequest: db.prepare("SELECT id, status, expires_at FROM edit_requests WHERE evaluation_id = ? AND status IN ('pending','approved','rejected') ORDER BY id DESC LIMIT 1").get(e.id) ?? null,
      };
    }
    const a = attendance.get(st.id);
    const leave = approvedLeave(st.id, session.date);
    return {
      ...st,
      face_enrolled: !!st.face_enrolled,
      onLeave: leave ? { id: leave.id, reason: leave.reason } : null,
      attendance: a
        ? { status: a.status, method: a.method, reason: a.reason, confidence: a.confidence, check_in_at: a.check_in_at, check_out_at: a.check_out_at, minutes: practiceMinutes(a) }
        : null,
      previous,
      evaluations,
    };
  });

  res.json({
    session,
    students,
    attendanceLocked: Date.now() > sessionEnd(session) + cfg.attendanceLockHours * 3600000,
    faceEnabled: cfg.face.enabled,
    canEdit: can(req.user, 'sessions.record') && (ADMINS.includes(req.user.role) || (req.user.role === 'coach' && coachBatchIds(req.user.coachId).includes(session.batch_id))),
  });
});

/* ---------- Manual attendance (FR-L19 – FR-L22, FR-L24, FR-L25) ---------- */

router.put('/:id/attendance', requireRole('coach', 'admin', 'super_admin'), (req, res) => {
  const session = loadSessionFor(req.user, req.params.id);
  assertCanWrite(req.user, session);
  const records = Array.isArray(req.body?.records) ? req.body.records : [];
  if (!records.length) throw new HttpError(400, 'records must be a non-empty array');

  const cfg = getConfig();
  const locked = Date.now() > sessionEnd(session) + cfg.attendanceLockHours * 3600000;
  if (locked && !can(req.user, 'evaluations.override'))
    throw new HttpError(423, `Attendance locks ${cfg.attendanceLockHours}h after the session. Ask an Admin to correct it.`);
  if (session.date > today()) throw new HttpError(400, 'Attendance cannot be marked for a future session');

  const inBatch = new Set(
    db.prepare('SELECT id FROM students WHERE batch_id = ?').all(session.batch_id).map((r) => r.id)
  );
  const existing = new Map(
    db.prepare('SELECT * FROM attendance WHERE session_id = ?').all(session.id).map((a) => [a.student_id, a])
  );
  const upsert = db.prepare(
    `INSERT INTO attendance (session_id, student_id, status, method, reason, marked_by, marked_at)
     VALUES (?, ?, ?, 'manual', ?, ?, ?)
     ON CONFLICT(session_id, student_id) DO UPDATE SET
       status = excluded.status, method = CASE WHEN attendance.method = 'manual' THEN 'manual' ELSE 'override' END,
       reason = excluded.reason, marked_by = excluded.marked_by, marked_at = excluded.marked_at`
  );

  const newlyAbsent = [];
  tx(() => {
    for (const r of records) {
      const studentId = Number(r.studentId);
      if (!inBatch.has(studentId) && !existing.has(studentId)) throw new HttpError(400, `Student ${studentId} is not in this batch`);
      if (!ATTENDANCE_STATUSES.includes(r.status)) throw new HttpError(400, `Invalid status "${r.status}"`);
      if (r.status === 'excused' && !r.reason?.trim()) throw new HttpError(400, 'A reason is required for Excused');
      const before = existing.get(studentId);
      // FR-L21: overriding a face check-in needs a reason.
      if (FACE_METHODS.includes(before?.method) && before.status !== r.status && !r.reason?.trim())
        throw new HttpError(400, 'Give a reason when overriding a face check-in');
      if (before?.status === r.status && (before.reason ?? null) === (r.reason?.trim() || null)) continue;
      upsert.run(session.id, studentId, r.status, r.reason?.trim() || null, req.user.id, nowIso());
      if (locked || before) audit(req.user.id, 'attendance', session.id, locked ? 'post_lock_edit' : 'update', before ?? null, { studentId, status: r.status }, req.ip);
      if (r.status === 'absent' && before?.status !== 'absent') newlyAbsent.push(studentId);
    }
  });

  for (const sid of newlyAbsent) {
    notify(parentUserIds(sid), 'absence', `Your child was marked absent for ${session.batch_name} on ${session.date}.`);
    checkConsecutiveAbsences(sid, session.batch_id);
  }
  res.json({ ok: true, updated: records.length });
});

/* ---------- Batch-mode evaluation (FR-C10, FR-D03 – FR-D08) ---------- */

router.post('/:id/evaluations', requireRole('coach', 'admin', 'super_admin'), (req, res) => {
  const session = loadSessionFor(req.user, req.params.id);
  assertCanWrite(req.user, session);
  const { discipline, assessmentType = 'daily', entries } = req.body ?? {};
  if (!session.disciplines.includes(discipline)) throw new HttpError(400, `This session does not include ${discipline}`);
  if (!['daily', 'formal'].includes(assessmentType)) throw new HttpError(400, 'assessmentType must be daily or formal');
  if (!Array.isArray(entries) || !entries.length) throw new HttpError(400, 'entries must be a non-empty array');

  const template = db.prepare('SELECT * FROM templates WHERE discipline = ? AND active = 1 ORDER BY version DESC LIMIT 1').get(discipline);
  if (!template) throw new HttpError(400, `No active ${discipline} checklist template`);
  const params = db.prepare('SELECT * FROM template_params WHERE template_id = ? ORDER BY sort').all(template.id);

  const cfg = getConfig();
  const attendance = new Map(
    db.prepare('SELECT student_id, status FROM attendance WHERE session_id = ?').all(session.id).map((a) => [a.student_id, a.status])
  );
  const findExisting = db.prepare('SELECT * FROM evaluations WHERE session_id = ? AND student_id = ? AND discipline = ?');
  const drillExists = db.prepare(
    "SELECT 1 FROM drill_assignments WHERE student_id = ? AND drill_id = ? AND status = 'assigned'"
  );
  const saved = [];

  tx(() => {
    for (const entry of entries) {
      const studentId = Number(entry.studentId);
      const status = attendance.get(studentId);
      if (!status) throw new HttpError(400, 'Mark attendance before evaluating');
      if (!['present', 'late'].includes(status)) throw new HttpError(400, 'Only students who attended can be evaluated');

      const rated = [];
      for (const p of params) {
        const v = entry.ratings?.[p.id];
        if (v == null || v === '') continue;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > template.rating_max) throw new HttpError(400, `Ratings must be 1–${template.rating_max}`);
        rated.push({ param: p, rating: n });
      }
      if (!rated.length) throw new HttpError(400, 'Rate at least one parameter for each student');
      const score = disciplineScore(rated.map((r) => ({ rating: r.rating, max: template.rating_max, weight: r.param.weight })));
      const attitude = entry.attitude == null || entry.attitude === '' ? null : Number(entry.attitude);
      if (attitude != null && !(Number.isInteger(attitude) && attitude >= 1 && attitude <= 5)) throw new HttpError(400, 'Attitude must be 1–5');
      const strengths = JSON.stringify((entry.strengths ?? []).map(String).slice(0, 10));
      const weaknesses = JSON.stringify((entry.weaknesses ?? []).map(String).slice(0, 10));
      const comments = entry.comments?.toString().slice(0, 2000) || null;

      const existing = findExisting.get(session.id, studentId, discipline);
      let evalId;
      if (existing) {
        const locked = Date.now() > Date.parse(existing.created_at) + cfg.editLockHours * 3600000;
        const override = can(req.user, 'evaluations.override');
        const unlock = locked && !override ? activeUnlock(existing.id, req.user.id) : null;
        if (locked && !override && !unlock)
          throw new HttpError(423, `Evaluations lock ${cfg.editLockHours}h after creation. Request an edit and an Admin will approve it.`);
        if (unlock) consumeUnlock(unlock.id);
        db.prepare(
          `UPDATE evaluations SET score=?, attitude=?, comments=?, strengths=?, weaknesses=?, assessment_type=?, template_id=?, updated_at=?, review_status=NULL WHERE id=?`
        ).run(score, attitude, comments, strengths, weaknesses, assessmentType, template.id, nowIso(), existing.id);
        db.prepare('DELETE FROM evaluation_ratings WHERE evaluation_id = ?').run(existing.id);
        evalId = existing.id;
        audit(req.user.id, 'evaluation', evalId, locked ? 'post_lock_edit' : 'update', { score: existing.score }, { score }, req.ip);
      } else {
        evalId = Number(
          db
            .prepare(
              `INSERT INTO evaluations (session_id, student_id, coach_user_id, discipline, template_id, assessment_type, score, attitude, comments, strengths, weaknesses, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
            )
            .run(session.id, studentId, req.user.id, discipline, template.id, assessmentType, score, attitude, comments, strengths, weaknesses, nowIso())
            .lastInsertRowid
        );
      }
      const ins = db.prepare('INSERT INTO evaluation_ratings (evaluation_id, param_id, rating) VALUES (?, ?, ?)');
      for (const r of rated) ins.run(evalId, r.param.id, r.rating);

      for (const drillId of new Set((entry.drillIds ?? []).map(Number))) {
        if (!db.prepare('SELECT 1 FROM drills WHERE id = ?').get(drillId)) continue;
        if (drillExists.get(studentId, drillId)) continue;
        db.prepare('INSERT INTO drill_assignments (student_id, drill_id, assigned_by, due_date, created_at) VALUES (?,?,?,?,?)').run(
          studentId,
          drillId,
          req.user.id,
          addDays(today(), 7),
          nowIso()
        );
      }
      saved.push({ studentId, evaluationId: evalId, score: round1(score), isNew: !existing });
    }
  });

  // Notify student and parents of new feedback (FR-G08, §10.2 step 6)
  const label = discipline[0].toUpperCase() + discipline.slice(1);
  for (const s of saved.filter((x) => x.isNew)) {
    notify(
      [studentUserId(s.studentId), ...parentUserIds(s.studentId)],
      'feedback',
      `New ${label} feedback from ${req.user.name}: ${s.score}% on ${session.date}.`
    );
  }
  res.json({ saved });
});

attachFaceRoutes(router);

export default router;
