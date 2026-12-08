import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { PERMISSIONS, BASE_ROLES, clampPermissions, listRoles, requirePerm, can, isFullAdmin } from '../permissions.js';
import { requireFeature, tenantHasFeature } from '../tenants.js';
import { HttpError } from '../util.js';

/** Roles & permissions (FR-A06). Full Admins edit; staff managers read so they can assign roles. */
const router = Router();
const EDITABLE_BASES = BASE_ROLES; // the built-in Admin is fixed: always everything

router.get('/', requirePerm('staff.manage'), (_req, res) => {
  res.json({ roles: listRoles(), permissions: PERMISSIONS });
});

function validate(body, base) {
  const name = String(body?.name ?? '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, 'Give the role a name');
  if (!Array.isArray(body?.permissions)) throw new HttpError(400, 'permissions must be a list');
  const unknown = body.permissions.filter((k) => !PERMISSIONS.some((p) => p.key === k));
  if (unknown.length) throw new HttpError(400, `Unknown permission ${unknown[0]}`);
  const outside = body.permissions.filter((k) => !clampPermissions(base, [k]).length);
  if (outside.length) throw new HttpError(400, `A ${base} role cannot have “${PERMISSIONS.find((p) => p.key === outside[0]).label}”`);
  return { name, description: String(body?.description ?? '').trim().slice(0, 200) || null, permissions: clampPermissions(base, body.permissions) };
}

router.post('/', requirePerm('roles.manage'), requireFeature('custom_roles'), (req, res) => {
  const base = req.body?.base_role;
  if (!EDITABLE_BASES.includes(base) || ['student', 'parent'].includes(base)) throw new HttpError(400, 'Custom roles are based on Coach, Admin or Manager');
  const r = validate(req.body, base);
  if (db.prepare('SELECT 1 FROM roles WHERE name = ?').get(r.name)) throw new HttpError(409, 'A role with this name exists');
  const all = PERMISSIONS.map((p) => p.key);
  const id = Number(
    db
      .prepare('INSERT INTO roles (name, base_role, builtin, description, permissions, created_at) VALUES (?,?,0,?,?,?)')
      .run(r.name, base, r.description, JSON.stringify({ granted: r.permissions, seen: all }), nowIso()).lastInsertRowid
  );
  audit(req.user.id, 'role', id, 'create', null, { ...r, base_role: base }, req.ip);
  res.status(201).json({ id });
});

router.put('/:id', requirePerm('roles.manage'), (req, res) => {
  const row = db.prepare('SELECT * FROM roles WHERE id = ?').get(Number(req.params.id));
  if (!row) throw new HttpError(404, 'Role not found');
  if (row.builtin && row.base_role === 'admin') throw new HttpError(400, 'The Admin role always has every permission. Create a custom admin-based role to limit someone.');
  const r = validate({ ...req.body, name: row.builtin ? row.name : req.body?.name }, row.base_role);
  if (!row.builtin && db.prepare('SELECT 1 FROM roles WHERE name = ? AND id <> ?').get(r.name, row.id)) throw new HttpError(409, 'A role with this name exists');
  const before = JSON.parse(row.permissions);
  db.prepare('UPDATE roles SET name = ?, description = ?, permissions = ? WHERE id = ?').run(
    r.name,
    r.description ?? row.description,
    JSON.stringify({ granted: r.permissions, seen: PERMISSIONS.map((p) => p.key) }),
    row.id
  );
  // Permission changes are always audited with old and new values (FR-K06).
  audit(req.user.id, 'role', row.id, 'permissions', { name: row.name, permissions: before.granted }, { name: r.name, permissions: r.permissions }, req.ip);
  res.json({ ok: true });
});

router.delete('/:id', requirePerm('roles.manage'), (req, res) => {
  const row = db.prepare('SELECT * FROM roles WHERE id = ?').get(Number(req.params.id));
  if (!row) throw new HttpError(404, 'Role not found');
  if (row.builtin) throw new HttpError(400, 'Built-in roles cannot be deleted');
  const moved = tx(() => {
    // People in the role go back to the plain built-in role, never lose their account.
    const n = db.prepare('UPDATE users SET custom_role_id = NULL WHERE custom_role_id = ?').run(row.id).changes;
    db.prepare('DELETE FROM roles WHERE id = ?').run(row.id);
    return n;
  });
  audit(req.user.id, 'role', row.id, 'delete', { name: row.name, base_role: row.base_role }, { usersMoved: moved }, req.ip);
  res.json({ ok: true, usersMoved: moved });
});

/** Put a user in a custom role of their base role, or back to the built-in one (null). */
export function assignRole(actor, userId, customRoleId, ip) {
  const target = db.prepare('SELECT id, role, custom_role_id FROM users WHERE id = ?').get(userId);
  if (!target) throw new HttpError(404, 'User not found');
  if (target.role === 'admin' && !can(actor, 'roles.manage')) throw new HttpError(403, 'Only a full Admin can change an admin’s role');
  if (customRoleId && !tenantHasFeature('custom_roles')) throw new HttpError(403, 'Custom roles are not included in your academy’s plan', 'plan_feature');
  // Moving the last full Admin into a limited role would leave nobody able to run the academy.
  if (customRoleId && isFullAdmin(target) && !db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND custom_role_id IS NULL AND status = 'active' AND id <> ?").get(target.id))
    throw new HttpError(400, 'This is the last full Admin. Make someone else an Admin first.');
  if (target.id === actor.id) throw new HttpError(400, 'You cannot change your own role');
  let role = null;
  if (customRoleId) {
    role = db.prepare('SELECT * FROM roles WHERE id = ? AND builtin = 0').get(Number(customRoleId));
    if (!role) throw new HttpError(400, 'Unknown role');
    if (role.base_role !== target.role) throw new HttpError(400, `“${role.name}” is for ${role.base_role} accounts`);
  }
  db.prepare('UPDATE users SET custom_role_id = ? WHERE id = ?').run(role?.id ?? null, target.id);
  audit(actor.id, 'user', target.id, 'role', { customRoleId: target.custom_role_id }, { customRoleId: role?.id ?? null }, ip);
}

router.patch('/assign/:userId', requirePerm('staff.manage'), (req, res) => {
  if (!can(req.user, 'staff.manage')) throw new HttpError(403, 'You do not have access to this');
  assignRole(req.user, Number(req.params.userId), req.body?.customRoleId ?? null, req.ip);
  res.json({ ok: true });
});

export default router;
