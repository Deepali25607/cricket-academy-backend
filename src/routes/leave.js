import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { requireRole } from '../auth.js';
import { visibleStudentIds, coachBatchIds, coachStudentIds, parentUserIds } from '../access.js';
import { notify } from '../notify.js';
import { HttpError, today, daysBetween } from '../util.js';
import { requirePerm } from '../permissions.js';

const router = Router();
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const withNames = `SELECT lr.*, u.name AS student_name, st.batch_id, b.name AS batch_name,
    rq.name AS requested_by_name, dc.name AS decided_by_name
  FROM leave_requests lr
  JOIN students st ON st.id = lr.student_id JOIN users u ON u.id = st.user_id
  LEFT JOIN batches b ON b.id = st.batch_id
  LEFT JOIN users rq ON rq.id = lr.requested_by LEFT JOIN users dc ON dc.id = lr.decided_by`;

router.get('/', (req, res) => {
  const ids = req.user.role === 'coach' ? coachStudentIds(req.user.coachId) : visibleStudentIds(req.user);
  const where = [];
  const args = [];
  if (ids) {
    where.push(`lr.student_id IN (${ids.map(() => '?').join(',') || 'NULL'})`);
    args.push(...ids);
  }
  if (req.query.status) {
    where.push('lr.status = ?');
    args.push(String(req.query.status));
  }
  const rows = db
    .prepare(`${withNames} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY (lr.status = 'pending') DESC, lr.from_date DESC LIMIT 200`)
    .all(...args);
  res.json({ requests: rows });
});

router.post('/', requireRole('parent'), (req, res) => {
  const { studentId, from_date, to_date, reason } = req.body ?? {};
  const sid = Number(studentId);
  if (!db.prepare('SELECT 1 FROM parent_students WHERE parent_user_id = ? AND student_id = ?').get(req.user.id, sid))
    throw new HttpError(404, 'Student not found');
  if (!DATE.test(from_date ?? '') || !DATE.test(to_date ?? '')) throw new HttpError(400, 'Choose valid dates');
  if (to_date < from_date) throw new HttpError(400, 'The end date is before the start date');
  if (from_date < today()) throw new HttpError(400, 'Leave must be requested in advance');
  if (daysBetween(from_date, to_date) > 60) throw new HttpError(400, 'Leave can cover at most 60 days');
  if (!reason?.trim()) throw new HttpError(400, 'Please give a reason');
  const overlap = db
    .prepare("SELECT 1 FROM leave_requests WHERE student_id = ? AND status IN ('pending','approved') AND from_date <= ? AND to_date >= ?")
    .get(sid, to_date, from_date);
  if (overlap) throw new HttpError(409, 'There is already a leave request for these dates');

  const id = Number(
    db
      .prepare('INSERT INTO leave_requests (student_id, from_date, to_date, reason, requested_by, created_at) VALUES (?,?,?,?,?,?)')
      .run(sid, from_date, to_date, reason.trim().slice(0, 500), req.user.id, nowIso()).lastInsertRowid
  );
  const row = db.prepare(`${withNames} WHERE lr.id = ?`).get(id);
  const coaches = db
    .prepare('SELECT c.user_id AS id FROM batch_coaches bc JOIN coaches c ON c.id = bc.coach_id WHERE bc.batch_id = ?')
    .all(row.batch_id)
    .map((r) => r.id);
  notify(coaches, 'leave', `Leave request for ${row.student_name}: ${from_date}${to_date !== from_date ? ` to ${to_date}` : ''}.`);
  res.status(201).json({ id });
});

router.post('/:id/decision', requireRole('coach', 'admin', 'super_admin'), requirePerm('leave.approve'), (req, res) => {
  const row = db.prepare(`${withNames} WHERE lr.id = ?`).get(Number(req.params.id));
  if (!row) throw new HttpError(404, 'Request not found');
  if (req.user.role === 'coach' && !coachBatchIds(req.user.coachId).includes(row.batch_id)) throw new HttpError(404, 'Request not found');
  if (row.status !== 'pending') throw new HttpError(409, `This request was already ${row.status}`);
  const approve = req.body?.approve === true;
  const note = req.body?.note?.toString().slice(0, 300) || null;

  let marked = 0;
  tx(() => {
    db.prepare('UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?').run(
      approve ? 'approved' : 'rejected',
      req.user.id,
      nowIso(),
      note,
      row.id
    );
    if (approve) {
      // Pre-mark existing sessions in the range that have no attendance yet. Later sessions pick it up when opened.
      const sessions = db
        .prepare(
          `SELECT s.id FROM sessions s WHERE s.batch_id = ? AND s.date BETWEEN ? AND ?
           AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id = s.id AND a.student_id = ?)`
        )
        .all(row.batch_id, row.from_date, row.to_date, row.student_id);
      const ins = db.prepare(
        "INSERT INTO attendance (session_id, student_id, status, method, reason, marked_by, marked_at, leave_request_id) VALUES (?, ?, 'leave', 'leave', ?, ?, ?, ?)"
      );
      for (const s of sessions) ins.run(s.id, row.student_id, row.reason, req.user.id, nowIso(), row.id);
      marked = sessions.length;
    }
    audit(req.user.id, 'leave_request', row.id, approve ? 'approve' : 'reject', { status: 'pending' }, { status: approve ? 'approved' : 'rejected', note }, req.ip);
  });

  notify(
    [row.requested_by, ...parentUserIds(row.student_id)],
    'leave',
    `Leave for ${row.student_name} (${row.from_date}${row.to_date !== row.from_date ? ` to ${row.to_date}` : ''}) was ${approve ? 'approved' : 'declined'}${note ? `: ${note}` : '.'}`
  );
  res.json({ ok: true, sessionsMarked: marked });
});

router.post('/:id/cancel', requireRole('parent'), (req, res) => {
  const r = db
    .prepare("UPDATE leave_requests SET status = 'cancelled' WHERE id = ? AND requested_by = ? AND status = 'pending'")
    .run(Number(req.params.id), req.user.id);
  if (!r.changes) throw new HttpError(404, 'No pending request to cancel');
  res.json({ ok: true });
});

export default router;
