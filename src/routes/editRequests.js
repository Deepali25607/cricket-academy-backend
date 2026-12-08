import { Router } from 'express';
import { db, nowIso, audit } from '../db.js';
import { requireRole } from '../auth.js';
import { coachBatchIds } from '../access.js';
import { getConfig } from '../config.js';
import { notify } from '../notify.js';
import { HttpError } from '../util.js';
import { requirePerm, can, permissionsFor } from '../permissions.js';

/**
 * Edit requests for locked evaluations (§10.4). A coach explains why a locked evaluation
 * needs changing; an Admin approves a single-use unlock that expires after `editUnlockHours`.
 */
const router = Router();
const ADMINS = ['admin', 'super_admin'];

/** An approved, unexpired, unused unlock for this evaluation (optionally for one coach). */
export function activeUnlock(evaluationId, userId) {
  return db
    .prepare(
      `SELECT id FROM edit_requests WHERE evaluation_id = ? AND status = 'approved' AND expires_at > ?
       ${userId ? 'AND requested_by = ?' : ''} ORDER BY id DESC LIMIT 1`
    )
    .get(evaluationId, nowIso(), ...(userId ? [userId] : []));
}

export const consumeUnlock = (id) => db.prepare("UPDATE edit_requests SET status = 'used' WHERE id = ?").run(id);

const LIST_SQL = `
  SELECT r.*, ru.name AS requested_by_name, du.name AS decided_by_name,
    e.discipline, e.score, e.created_at AS evaluated_at, s.date AS session_date, s.id AS session_id,
    b.name AS batch_name, su.name AS student_name
  FROM edit_requests r
  JOIN evaluations e ON e.id = r.evaluation_id
  JOIN sessions s ON s.id = e.session_id JOIN batches b ON b.id = s.batch_id
  JOIN students st ON st.id = e.student_id JOIN users su ON su.id = st.user_id
  JOIN users ru ON ru.id = r.requested_by LEFT JOIN users du ON du.id = r.decided_by`;

router.get('/', requirePerm('sessions.record', 'evaluations.override'), (req, res) => {
  db.prepare("UPDATE edit_requests SET status = 'expired' WHERE status = 'approved' AND expires_at <= ?").run(nowIso());
  const mine = req.user.role === 'coach' || !can(req.user, 'evaluations.override');
  const status = req.query.status;
  const where = [mine ? 'r.requested_by = ?' : null, status ? 'r.status = ?' : null].filter(Boolean);
  const requests = db
    .prepare(`${LIST_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.status = 'pending' DESC, r.id DESC LIMIT 100`)
    .all(...(mine ? [req.user.id] : []), ...(status ? [status] : []));
  res.json({ requests });
});

router.post('/', requireRole('coach'), requirePerm('sessions.record'), (req, res) => {
  const { evaluationId, reason } = req.body ?? {};
  const e = db
    .prepare('SELECT e.*, s.batch_id FROM evaluations e JOIN sessions s ON s.id = e.session_id WHERE e.id = ?')
    .get(Number(evaluationId));
  if (!e || !coachBatchIds(req.user.coachId).includes(e.batch_id)) throw new HttpError(404, 'Evaluation not found');
  if (!reason?.trim() || reason.trim().length < 5) throw new HttpError(400, 'Explain what needs changing');
  const cfg = getConfig();
  if (Date.now() <= Date.parse(e.created_at) + cfg.editLockHours * 3600000) throw new HttpError(400, 'This evaluation is still editable');
  if (db.prepare("SELECT 1 FROM edit_requests WHERE evaluation_id = ? AND status = 'pending'").get(e.id))
    throw new HttpError(409, 'An edit request for this evaluation is already waiting');
  if (activeUnlock(e.id, req.user.id)) throw new HttpError(409, 'This evaluation is already unlocked for you');

  const id = Number(
    db
      .prepare('INSERT INTO edit_requests (evaluation_id, requested_by, reason, created_at) VALUES (?,?,?,?)')
      .run(e.id, req.user.id, reason.trim().slice(0, 500), nowIso()).lastInsertRowid
  );
  audit(req.user.id, 'edit_request', id, 'create', null, { evaluationId: e.id }, req.ip);
  const admins = db.prepare("SELECT id, role, custom_role_id FROM users WHERE role IN ('admin','super_admin') AND status = 'active'").all().filter((u) => can({ ...u, permissions: permissionsFor(u) }, 'evaluations.override')).map((r) => r.id);
  notify(admins, 'edit_request', `${req.user.name} asked to edit a locked ${e.discipline} evaluation: “${reason.trim().slice(0, 80)}”`);
  res.status(201).json({ id });
});

router.post('/:id/decision', requirePerm('evaluations.override'), (req, res) => {
  const r = db.prepare('SELECT * FROM edit_requests WHERE id = ?').get(Number(req.params.id));
  if (!r) throw new HttpError(404, 'Request not found');
  if (r.status !== 'pending') throw new HttpError(409, 'This request was already decided');
  const approve = req.body?.approve === true;
  const hours = getConfig().editUnlockHours;
  const expires = approve ? new Date(Date.now() + hours * 3600000).toISOString() : null;
  db.prepare('UPDATE edit_requests SET status = ?, decided_by = ?, decided_at = ?, expires_at = ? WHERE id = ?').run(
    approve ? 'approved' : 'rejected',
    req.user.id,
    nowIso(),
    expires,
    r.id
  );
  audit(req.user.id, 'edit_request', r.id, approve ? 'approve' : 'reject', null, { note: req.body?.note ?? null }, req.ip);
  notify(
    [r.requested_by],
    'edit_request',
    approve
      ? `Your edit request was approved. You can change the evaluation once in the next ${hours} hours.`
      : `Your edit request was declined${req.body?.note ? `: ${String(req.body.note).slice(0, 120)}` : '.'}`
  );
  res.json({ ok: true, status: approve ? 'approved' : 'rejected', expires_at: expires });
});

export default router;
