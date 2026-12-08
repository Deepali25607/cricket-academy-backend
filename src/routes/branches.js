import { Router } from 'express';
import { db, nowIso, audit } from '../db.js';
import { HttpError } from '../util.js';
import { requirePerm } from '../permissions.js';
import { assertWithinLimit } from '../tenants.js';

/** Branches / centres of a multi-location academy (FR-B07, FR-K01). */
const router = Router();

export function listBranches() {
  return db
    .prepare(
      `SELECT br.*,
         (SELECT COUNT(*) FROM batches b WHERE b.branch_id = br.id) AS batch_count,
         (SELECT COUNT(*) FROM students st JOIN batches b ON b.id = st.batch_id JOIN users u ON u.id = st.user_id
            WHERE b.branch_id = br.id AND u.status = 'active') AS student_count,
         (SELECT COUNT(*) FROM kiosks k WHERE k.branch_id = br.id AND k.revoked_at IS NULL) AS kiosk_count
       FROM branches br ORDER BY br.active DESC, br.name`
    )
    .all();
}

/** Batch ids belonging to a branch, or null for "all branches". */
export function branchBatchIds(branchId) {
  if (!branchId) return null;
  const id = Number(branchId);
  if (!db.prepare('SELECT 1 FROM branches WHERE id = ?').get(id)) throw new HttpError(404, 'Branch not found');
  return db.prepare('SELECT id FROM batches WHERE branch_id = ?').all(id).map((r) => r.id);
}

router.get('/', (_req, res) => res.json({ branches: listBranches() }));

function validate(body) {
  const name = body?.name?.trim();
  if (!name) throw new HttpError(400, 'Branch name is required');
  return { name: name.slice(0, 80), address: body.address?.trim().slice(0, 200) || null, active: body.active === false ? 0 : 1 };
}

router.post('/', requirePerm('branches.manage'), (req, res) => {
  const b = validate(req.body);
  if (db.prepare('SELECT 1 FROM branches WHERE name = ?').get(b.name)) throw new HttpError(409, 'A branch with this name exists');
  if (b.active) assertWithinLimit('branches');
  const id = Number(db.prepare('INSERT INTO branches (name, address, active, created_at) VALUES (?,?,?,?)').run(b.name, b.address, b.active, nowIso()).lastInsertRowid);
  audit(req.user.id, 'branch', id, 'create', null, b, req.ip);
  res.status(201).json({ id });
});

router.put('/:id', requirePerm('branches.manage'), (req, res) => {
  const id = Number(req.params.id);
  const before = db.prepare('SELECT * FROM branches WHERE id = ?').get(id);
  if (!before) throw new HttpError(404, 'Branch not found');
  const b = validate(req.body);
  if (db.prepare('SELECT 1 FROM branches WHERE name = ? AND id <> ?').get(b.name, id)) throw new HttpError(409, 'A branch with this name exists');
  if (b.active && !before.active) assertWithinLimit('branches');
  db.prepare('UPDATE branches SET name = ?, address = ?, active = ? WHERE id = ?').run(b.name, b.address, b.active, id);
  audit(req.user.id, 'branch', id, 'update', before, b, req.ip);
  res.json({ ok: true });
});

export default router;
