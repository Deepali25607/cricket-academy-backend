import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { requireRole, hashPassword, randomPassword } from '../auth.js';
import { visibleBatchIds, assertUserInScope, effectiveBranchId } from '../access.js';
import { HttpError } from '../util.js';
import { deleteTemplate, notifyTemplateDeleted } from './face.js';
import { requirePerm, can } from '../permissions.js';
import { assertWithinLimit } from '../tenants.js';
import { assignRole } from './roles.js';

const router = Router();

/* ---------- Batches (FR-B03, FR-B04, FR-B05) ---------- */

function batchList(ids) {
  const where = ids ? `WHERE b.id IN (${ids.map(() => '?').join(',') || 'NULL'})` : '';
  const batches = db
    .prepare(
      `SELECT b.*, br.name AS branch_name, (SELECT COUNT(*) FROM students s JOIN users u ON u.id = s.user_id
                    WHERE s.batch_id = b.id AND u.status = 'active') AS student_count
       FROM batches b LEFT JOIN branches br ON br.id = b.branch_id ${where} ORDER BY b.name`
    )
    .all(...(ids ?? []));
  const coaches = db.prepare(
    `SELECT c.id, u.name, c.specialization FROM batch_coaches bc
     JOIN coaches c ON c.id = bc.coach_id JOIN users u ON u.id = c.user_id WHERE bc.batch_id = ?`
  );
  return batches.map((b) => ({ ...b, coaches: coaches.all(b.id) }));
}

router.get('/batches', (req, res) => {
  res.json({ batches: batchList(visibleBatchIds(req.user)) });
});

function saveBatch(id, body) {
  const { name, age_group, skill_level, venue, schedule_days, start_time, end_time, coachIds, branch_id } = body ?? {};
  const branchId = branch_id ? Number(branch_id) : null;
  if (branchId && !db.prepare('SELECT 1 FROM branches WHERE id = ?').get(branchId)) throw new HttpError(400, 'Unknown branch');
  if (!name?.trim() || !age_group || !skill_level) throw new HttpError(400, 'name, age_group and skill_level are required');
  if (Array.isArray(coachIds)) {
    const known = new Set(db.prepare('SELECT id FROM coaches').all().map((r) => r.id));
    if (coachIds.some((c) => !known.has(Number(c)))) throw new HttpError(400, 'Unknown coach');
  }
  const values = [name.trim(), age_group, skill_level, venue ?? null, schedule_days ?? null, start_time ?? null, end_time ?? null, branchId];
  if (id) {
    db.prepare(
      'UPDATE batches SET name=?, age_group=?, skill_level=?, venue=?, schedule_days=?, start_time=?, end_time=?, branch_id=? WHERE id=?'
    ).run(...values, id);
  } else {
    id = Number(
      db
        .prepare('INSERT INTO batches (name, age_group, skill_level, venue, schedule_days, start_time, end_time, branch_id) VALUES (?,?,?,?,?,?,?,?)')
        .run(...values).lastInsertRowid
    );
  }
  if (Array.isArray(coachIds)) {
    db.prepare('DELETE FROM batch_coaches WHERE batch_id = ?').run(id);
    const ins = db.prepare('INSERT INTO batch_coaches (batch_id, coach_id) VALUES (?, ?)');
    for (const c of new Set(coachIds.map(Number))) ins.run(id, c);
  }
  return id;
}

/** A branch-scoped manager keeps batches in their own branch. */
const scopedBatchBody = (user, body) => (user.branchId ? { ...body, branch_id: effectiveBranchId(user, body?.branch_id) } : body);

router.post('/batches', requirePerm('batches.manage'), (req, res) => {
  const id = tx(() => saveBatch(null, scopedBatchBody(req.user, req.body)));
  audit(req.user.id, 'batch', id, 'create', null, req.body, req.ip);
  res.status(201).json({ id });
});

router.put('/batches/:id', requirePerm('batches.manage'), (req, res) => {
  const id = Number(req.params.id);
  const before = db.prepare('SELECT * FROM batches WHERE id = ?').get(id);
  if (!before || (req.user.branchId && before.branch_id !== req.user.branchId)) throw new HttpError(404, 'Batch not found');
  tx(() => saveBatch(id, scopedBatchBody(req.user, req.body)));
  audit(req.user.id, 'batch', id, 'update', before, req.body, req.ip);
  res.json({ ok: true });
});

/* ---------- Coaches (FR-B02) ---------- */

router.get('/coaches', requireRole('admin', 'manager'), (_req, res) => {
  const coaches = db
    .prepare(
      `SELECT c.*, u.name, u.email, u.mobile, u.status, u.mfa_enabled_at IS NOT NULL AS mfa,
         (SELECT GROUP_CONCAT(b.name, ', ') FROM batch_coaches bc JOIN batches b ON b.id = bc.batch_id WHERE bc.coach_id = c.id) AS batches
       FROM coaches c JOIN users u ON u.id = c.user_id ORDER BY u.name`
    )
    .all();
  res.json({ coaches });
});

/* ---------- Users (FR-A01, FR-A09, FR-K03) ---------- */

router.get('/users', requirePerm('staff.manage'), (req, res) => {
  const role = req.query.role;
  const users = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.mobile, u.role, u.status, u.last_login, u.created_at, u.branch_id, br.name AS branch_name,
         u.mfa_enabled_at IS NOT NULL AS mfa, u.custom_role_id, r.name AS custom_role_name,
         (SELECT c.is_head FROM coaches c WHERE c.user_id = u.id) AS is_head,
         (SELECT c.id FROM coaches c WHERE c.user_id = u.id) AS coach_id,
         (SELECT c.specialization FROM coaches c WHERE c.user_id = u.id) AS specialization,
         (SELECT c.certifications FROM coaches c WHERE c.user_id = u.id) AS certifications,
         (SELECT c.experience_years FROM coaches c WHERE c.user_id = u.id) AS experience_years
       FROM users u LEFT JOIN branches br ON br.id = u.branch_id LEFT JOIN roles r ON r.id = u.custom_role_id
       ${role ? 'WHERE u.role = ?' : ''} ORDER BY u.role, u.name`
    )
    .all(...(role ? [role] : []));
  res.json({ users });
});

const CREATABLE = ['coach', 'parent', 'admin', 'manager'];
/** Admin accounts can do anything, so only someone who may change roles can create or manage them. */
const ownerLevel = (user) => can(user, 'roles.manage');

/** Create staff accounts. Students are created via /students so their profile is set up too. */
router.post('/users', requirePerm('staff.manage'), (req, res) => {
  const { name, email, mobile, role, specialization, certifications, experience_years, branch_id } = req.body ?? {};
  const branchId = role === 'manager' && branch_id ? Number(branch_id) : null;
  if (branchId && !db.prepare('SELECT 1 FROM branches WHERE id = ?').get(branchId)) throw new HttpError(400, 'Unknown branch');
  if (!CREATABLE.includes(role)) throw new HttpError(403, `You cannot create ${role} accounts`);
  if (role === 'admin' && !ownerLevel(req.user)) throw new HttpError(403, 'Only a full Admin can create admin accounts');
  if (['coach', 'admin', 'manager'].includes(role)) assertWithinLimit('staff');
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email ?? '')) throw new HttpError(400, 'name and a valid email are required');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email.trim())) throw new HttpError(409, 'Email already in use');

  const password = randomPassword();
  const id = tx(() => {
    const uid = Number(
      db
        .prepare('INSERT INTO users (name, email, mobile, password_hash, role, branch_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(name.trim(), email.trim(), mobile ?? null, hashPassword(password), role, branchId, nowIso()).lastInsertRowid
    );
    if (role === 'coach') {
      db.prepare('INSERT INTO coaches (user_id, specialization, certifications, experience_years) VALUES (?, ?, ?, ?)').run(
        uid,
        specialization ?? null,
        certifications ?? null,
        experience_years ?? null
      );
    }
    audit(req.user.id, 'user', uid, 'create', null, { name, email, role, branchId }, req.ip);
    return uid;
  });
  if (req.body?.customRoleId) assignRole(req.user, id, req.body.customRoleId, req.ip);
  res.status(201).json({ id, credentials: { email: email.trim(), password } });
});

const STAFF_ROLES = ['coach', 'admin', 'manager'];

/** Edit a staff member's details. Only a full Admin can edit an admin account. Players are edited via /students. */
router.patch('/users/:id', requirePerm('staff.manage'), (req, res) => {
  const id = Number(req.params.id);
  const target = db.prepare('SELECT id, name, email, mobile, role FROM users WHERE id = ?').get(id);
  if (!target || !STAFF_ROLES.includes(target.role)) throw new HttpError(404, 'Staff member not found');
  if (target.role === 'admin' && !ownerLevel(req.user)) throw new HttpError(403, 'Only a full Admin can change an admin account');

  const body = req.body ?? {};
  const name = typeof body.name === 'string' ? body.name.trim() : undefined;
  const email = typeof body.email === 'string' ? body.email.trim() : undefined;
  if (name !== undefined && !name) throw new HttpError(400, 'name is required');
  if (email !== undefined && !/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'a valid email is required');
  if (email && db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(email, id)) throw new HttpError(409, 'Email already in use');
  const exp = body.experience_years;
  if (exp !== undefined && exp !== null && exp !== '' && !(Number.isInteger(Number(exp)) && Number(exp) >= 0 && Number(exp) <= 60))
    throw new HttpError(400, 'experience_years must be a whole number from 0 to 60');

  const user = { ...(name ? { name } : {}), ...(email ? { email } : {}), ...('mobile' in body ? { mobile: String(body.mobile ?? '').trim() || null } : {}) };
  const coach =
    target.role === 'coach'
      ? Object.fromEntries(
          ['specialization', 'certifications', 'experience_years']
            .filter((k) => k in body)
            .map((k) => [k, body[k] === '' || body[k] == null ? null : k === 'experience_years' ? Number(body[k]) : String(body[k]).trim() || null])
        )
      : {};
  tx(() => {
    if (Object.keys(user).length)
      db.prepare(`UPDATE users SET ${Object.keys(user).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(user), id);
    if (Object.keys(coach).length)
      db.prepare(`UPDATE coaches SET ${Object.keys(coach).map((k) => `${k} = ?`).join(', ')} WHERE user_id = ?`).run(...Object.values(coach), id);
    audit(req.user.id, 'user', id, 'update', { name: target.name, email: target.email, mobile: target.mobile }, { ...user, ...coach }, req.ip);
  });
  res.json({ ok: true });
});

/** Soft delete / reactivate (FR-A09). Only a full Admin can change another admin's account. */
router.patch('/users/:id/status', requirePerm('staff.manage', 'players.manage'), (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body ?? {};
  if (!['active', 'inactive'].includes(status)) throw new HttpError(400, 'status must be active or inactive');
  const target = db.prepare('SELECT id, role, status FROM users WHERE id = ?').get(id);
  if (!target) throw new HttpError(404, 'User not found');
  if (target.role === 'admin' && !ownerLevel(req.user)) throw new HttpError(403, 'Only a full Admin can change an admin account');
  // Someone must always be able to run the academy.
  if (status === 'inactive' && target.role === 'admin' && !db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND custom_role_id IS NULL AND status = 'active' AND id <> ?").get(id))
    throw new HttpError(400, 'This is the last full Admin. Make someone else an Admin first.');
  if (status === 'active' && target.status !== 'active') {
    if (target.role === 'student') assertWithinLimit('players');
    if (['coach', 'admin', 'manager'].includes(target.role)) assertWithinLimit('staff');
  }
  const isPlayerSide = ['student', 'parent'].includes(target.role);
  if (!can(req.user, isPlayerSide ? 'players.manage' : 'staff.manage')) throw new HttpError(403, 'You do not have access to this');
  if (isPlayerSide) assertUserInScope(req.user, id);
  if (id === req.user.id) throw new HttpError(400, 'You cannot change your own status');
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, id);
  audit(req.user.id, 'user', id, 'status', { status: target.status }, { status }, req.ip);
  // NFR-20: a student leaving the academy loses their face template straight away.
  if (status === 'inactive' && target.role === 'student') {
    const sid = db.prepare('SELECT id FROM students WHERE user_id = ?').get(id)?.id;
    if (sid && deleteTemplate(sid, req.user.id, 'student deactivated', req.ip)) notifyTemplateDeleted(sid, 'student deactivated');
  }
  res.json({ ok: true });
});

/** Limit a Manager to one branch, or give them the whole academy again (null). */
router.patch('/users/:id/branch', requirePerm('staff.manage'), (req, res) => {
  const id = Number(req.params.id);
  const target = db.prepare('SELECT id, role, branch_id FROM users WHERE id = ?').get(id);
  if (!target) throw new HttpError(404, 'User not found');
  if (target.role !== 'manager') throw new HttpError(400, 'Only Manager accounts can be limited to a branch');
  const branchId = req.body?.branchId ? Number(req.body.branchId) : null;
  if (branchId && !db.prepare('SELECT 1 FROM branches WHERE id = ?').get(branchId)) throw new HttpError(400, 'Unknown branch');
  db.prepare('UPDATE users SET branch_id = ? WHERE id = ?').run(branchId, id);
  audit(req.user.id, 'user', id, 'branch_scope', { branchId: target.branch_id }, { branchId }, req.ip);
  res.json({ ok: true });
});

/** Mark a coach as Head Coach (FR-D10). */
router.patch('/coaches/:id/head', requirePerm('staff.manage'), (req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare('SELECT c.id, c.is_head, u.name FROM coaches c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(id);
  if (!c) throw new HttpError(404, 'Coach not found');
  const isHead = req.body?.isHead === true ? 1 : 0;
  db.prepare('UPDATE coaches SET is_head = ? WHERE id = ?').run(isHead, id);
  audit(req.user.id, 'coach', id, 'head_coach', { isHead: Boolean(c.is_head) }, { isHead: Boolean(isHead) }, req.ip);
  res.json({ ok: true });
});

/** Turn off someone's two-step sign-in after they lose their phone and recovery codes. */
router.post('/users/:id/mfa-reset', requirePerm('staff.manage'), (req, res) => {
  const id = Number(req.params.id);
  const target = db.prepare('SELECT id, role, mfa_enabled_at FROM users WHERE id = ?').get(id);
  if (!target) throw new HttpError(404, 'User not found');
  if (id === req.user.id) throw new HttpError(400, 'Use your own security settings instead');
  if (target.role === 'admin' && !ownerLevel(req.user)) throw new HttpError(403, 'Only a full Admin can reset an admin account');
  if (!target.mfa_enabled_at) throw new HttpError(400, 'Two-step sign-in is not on for this account');
  db.prepare('UPDATE users SET mfa_secret = NULL, mfa_enabled_at = NULL, mfa_last_step = NULL, mfa_recovery = NULL WHERE id = ?').run(id);
  audit(req.user.id, 'user', id, 'mfa_reset', null, null, req.ip);
  res.json({ ok: true });
});

export default router;
