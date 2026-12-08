import { Router } from 'express';
import { db, nowIso, audit } from '../db.js';
import { requireRole } from '../auth.js';
import { notify } from '../notify.js';
import { HttpError } from '../util.js';
import { requirePerm } from '../permissions.js';

/** FR-J03: academy-wide, role or batch announcements. */
const router = Router();
const ROLES = ['student', 'parent', 'coach', 'admin', 'manager'];

function recipientsFor(audience, batchId) {
  if (audience === 'all') return db.prepare("SELECT id FROM users WHERE status = 'active'").all().map((r) => r.id);
  if (ROLES.includes(audience))
    return db.prepare("SELECT id FROM users WHERE status = 'active' AND role = ?").all(audience).map((r) => r.id);
  if (audience === 'batch') {
    if (!db.prepare('SELECT 1 FROM batches WHERE id = ?').get(batchId)) throw new HttpError(400, 'Choose a batch');
    return db
      .prepare(
        `SELECT st.user_id AS id FROM students st JOIN users u ON u.id = st.user_id WHERE st.batch_id = ? AND u.status = 'active'
         UNION SELECT ps.parent_user_id FROM parent_students ps JOIN students st ON st.id = ps.student_id WHERE st.batch_id = ?
         UNION SELECT c.user_id FROM batch_coaches bc JOIN coaches c ON c.id = bc.coach_id WHERE bc.batch_id = ?`
      )
      .all(batchId, batchId, batchId)
      .map((r) => r.id);
  }
  throw new HttpError(400, 'Choose who should receive this');
}

router.get('/', requirePerm('announcements.send', 'dashboard.academy'), (_req, res) => {
  const rows = db
    .prepare(
      `SELECT a.*, u.name AS sent_by_name, b.name AS batch_name FROM announcements a
       LEFT JOIN users u ON u.id = a.sent_by LEFT JOIN batches b ON b.id = a.batch_id
       ORDER BY a.created_at DESC LIMIT 50`
    )
    .all();
  res.json({ announcements: rows });
});

router.post('/', requirePerm('announcements.send'), (req, res) => {
  const title = req.body?.title?.toString().trim();
  const body = req.body?.body?.toString().trim();
  const audience = req.body?.audience?.toString();
  const batchId = req.body?.batchId ? Number(req.body.batchId) : null;
  if (!title || title.length > 120) throw new HttpError(400, 'Give a title of up to 120 characters');
  if (!body || body.length > 2000) throw new HttpError(400, 'Write a message of up to 2000 characters');
  const ids = [...new Set(recipientsFor(audience, batchId))];
  if (!ids.length) throw new HttpError(400, 'Nobody matches that audience');

  const id = Number(
    db
      .prepare('INSERT INTO announcements (title, body, audience, batch_id, recipients, sent_by, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(title, body, audience, audience === 'batch' ? batchId : null, ids.length, req.user.id, nowIso()).lastInsertRowid
  );
  audit(req.user.id, 'announcement', id, 'send', null, { title, audience, batchId, recipients: ids.length }, req.ip);
  notify(ids, 'announcement', `📣 ${title} — ${body.length > 160 ? `${body.slice(0, 157)}…` : body}`);
  res.status(201).json({ id, recipients: ids.length });
});

export default router;
