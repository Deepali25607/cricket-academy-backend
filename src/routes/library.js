import { Router } from 'express';
import { db, nowIso, audit } from '../db.js';
import { requireRole } from '../auth.js';
import { HttpError } from '../util.js';
import { requirePerm } from '../permissions.js';

const router = Router();

/** Active evaluation checklist templates with parameters and rubrics (FR-D01, FR-D02). */
router.get('/templates', requireRole('coach', 'admin', 'manager', 'super_admin'), (_req, res) => {
  const templates = db.prepare('SELECT * FROM templates WHERE active = 1 ORDER BY discipline').all();
  const params = db.prepare('SELECT * FROM template_params WHERE template_id = ? ORDER BY sort');
  res.json({ templates: templates.map((t) => ({ ...t, params: params.all(t.id) })) });
});

router.get('/tags', (_req, res) => {
  res.json({ tags: db.prepare('SELECT * FROM tags ORDER BY kind, discipline, label').all() });
});

router.get('/drills', (_req, res) => {
  res.json({ drills: db.prepare('SELECT * FROM drills ORDER BY discipline, name').all() });
});

router.post('/drills', requirePerm('drills.manage'), (req, res) => {
  const { name, discipline, description, difficulty } = req.body ?? {};
  if (!name?.trim() || !['batting', 'bowling', 'fielding', 'fitness'].includes(discipline))
    throw new HttpError(400, 'name and a valid discipline are required');
  const id = Number(
    db.prepare('INSERT INTO drills (name, discipline, description, difficulty) VALUES (?, ?, ?, ?)')
      .run(name.trim(), discipline, description ?? null, difficulty ?? 'Medium').lastInsertRowid
  );
  audit(req.user.id, 'drill', id, 'create', null, req.body, req.ip);
  res.status(201).json({ id });
});

/** Student marks an assigned drill as done (FR-D09). */
router.post('/drill-assignments/:id/complete', requireRole('student'), (req, res) => {
  const r = db
    .prepare("UPDATE drill_assignments SET status = 'completed', completed_at = ? WHERE id = ? AND student_id = ? AND status = 'assigned'")
    .run(nowIso(), Number(req.params.id), req.user.studentId ?? -1);
  if (!r.changes) throw new HttpError(404, 'Drill not found or already completed');
  res.json({ ok: true });
});

export default router;
