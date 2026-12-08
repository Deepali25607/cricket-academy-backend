import { test } from 'node:test';
import assert from 'node:assert/strict';

// The permissions module opens the database on import; use a throwaway one.
process.env.DB_PATH = ':memory:';
const { PERMISSIONS, defaultPermissions, clampPermissions, ensureBuiltinRoles, permissionsFor, can } = await import('../src/permissions.js');
const { db } = await import('../src/db.js');

test('defaults stay inside each base role’s ceiling', () => {
  for (const base of ['student', 'parent', 'coach', 'admin', 'manager']) {
    for (const k of defaultPermissions(base)) assert.ok(PERMISSIONS.find((p) => p.key === k).ceiling.includes(base), `${base} default ${k}`);
  }
  assert.deepEqual(defaultPermissions('student'), []);
  assert.ok(defaultPermissions('admin').includes('staff.manage'));
  assert.ok(!defaultPermissions('manager').includes('players.manage'));
});

test('clamp drops unknown keys, duplicates and anything above the ceiling', () => {
  assert.deepEqual(clampPermissions('coach', ['sessions.record', 'staff.manage', 'nope', 'sessions.record']), ['sessions.record']);
  assert.deepEqual(clampPermissions('parent', ['messages.use', 'reports.view']), ['messages.use']);
});

test('built-in roles get new permissions once, without undoing a Super Admin’s change', () => {
  ensureBuiltinRoles();
  const admin = db.prepare("SELECT * FROM roles WHERE builtin = 1 AND base_role = 'admin'").get();
  const p = JSON.parse(admin.permissions);
  // Super Admin removed staff.manage; a later permission (audit.view) is "new" to this row.
  p.granted = p.granted.filter((k) => k !== 'staff.manage' && k !== 'audit.view');
  p.seen = p.seen.filter((k) => k !== 'audit.view');
  db.prepare('UPDATE roles SET permissions = ? WHERE id = ?').run(JSON.stringify(p), admin.id);
  ensureBuiltinRoles();
  const after = JSON.parse(db.prepare('SELECT permissions FROM roles WHERE id = ?').get(admin.id).permissions);
  assert.ok(after.granted.includes('audit.view'), 'new permission gets its default');
  assert.ok(!after.granted.includes('staff.manage'), 'removed permission stays removed');
});

test('a custom role only applies to its own base role; the built-in Admin has everything', () => {
  const id = Number(
    db
      .prepare("INSERT INTO roles (name, base_role, builtin, permissions, created_at) VALUES ('Assistant', 'coach', 0, ?, 'now')")
      .run(JSON.stringify({ granted: ['leave.approve'], seen: [] })).lastInsertRowid
  );
  assert.deepEqual(permissionsFor({ role: 'coach', custom_role_id: id }), ['leave.approve']);
  // An admin pointed at a coach role falls back to the built-in admin role.
  assert.ok(permissionsFor({ role: 'admin', custom_role_id: id }).includes('batches.manage'));
  assert.equal(permissionsFor({ role: 'super_admin' }).length, PERMISSIONS.length);
  const owner = { role: 'admin', custom_role_id: null };
  assert.equal(permissionsFor(owner).length, PERMISSIONS.length);
  assert.ok(can({ ...owner, permissions: permissionsFor(owner) }, 'backups.manage'));
  // An admin-based custom role only has what it was given.
  const fo = Number(db.prepare("INSERT INTO roles (name, base_role, builtin, permissions, created_at) VALUES ('Desk', 'admin', 0, ?, 'now')").run(JSON.stringify({ granted: ['players.manage'], seen: [] })).lastInsertRowid);
  assert.deepEqual(permissionsFor({ role: 'admin', custom_role_id: fo }), ['players.manage']);
  assert.ok(!can({ role: 'coach', permissions: ['leave.approve'] }, 'face.delete'));
});
