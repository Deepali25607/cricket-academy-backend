import { db, nowIso, migration, addColumn, currentTenant } from './db.js';
import { HttpError } from './util.js';

/**
 * Roles and permissions (FR-A06).
 *
 * Every account keeps one of the six base roles, which decides *whose data* it can see
 * (parents → own children, coaches → own batches, …). Permissions decide *what it may do*.
 * Each permission has a ceiling — the base roles that may ever hold it — so a mis-click can't
 * give a parent the power to delete videos. An academy Admin (the built-in Admin role) always
 * has every permission, so nobody can be locked out of Settings; they edit what the other
 * built-in roles get and create custom roles (a named variant of a base role).
 *
 * The academy's subscription plan comes first: a permission that belongs to a feature outside
 * the plan (e.g. messaging on Basic) is held by nobody in that academy.
 */

// [key, group, label, description, ceiling (base roles allowed), default (base roles that have it out of the box)]
const DEFS = [
  ['players.manage', 'Academy', 'Add & edit players', 'Single and bulk player registration, profile edits', ['admin', 'manager'], ['admin']],
  ['batches.manage', 'Academy', 'Manage batches', 'Create batches and assign coaches', ['admin'], ['admin']],
  ['staff.manage', 'Academy', 'Manage staff accounts', 'Create staff, deactivate, branch scope, Head Coach, reset two-step', ['admin'], ['admin']],
  ['branches.manage', 'Academy', 'Manage branches & kiosks', 'Branches and gate kiosk pairing', ['admin'], ['admin']],
  ['drills.manage', 'Academy', 'Add drills', 'Add to the drill library', ['coach', 'admin'], ['admin']],
  ['announcements.send', 'Communication', 'Send announcements', 'Academy, role or batch announcements', ['admin', 'manager'], ['admin']],
  ['messages.use', 'Communication', 'Parent ↔ coach messages', 'Read and write conversations', ['parent', 'coach', 'admin'], ['parent', 'coach', 'admin']],
  ['messages.moderate', 'Communication', 'Moderate messages', 'Deliver or hide held messages; see every conversation', ['admin'], ['admin']],
  ['sessions.record', 'Coaching', 'Record sessions', 'Create sessions, mark attendance, rate players, face check-in', ['coach', 'admin'], ['coach', 'admin']],
  ['evaluations.override', 'Coaching', 'Change locked records', 'Edit locked attendance/evaluations and decide edit requests', ['admin'], ['admin']],
  ['ratings.moderate', 'Coaching', 'Review ratings', 'Head Coach review queue (Head Coaches always have it)', ['admin'], ['admin']],
  ['leave.approve', 'Coaching', 'Approve leave', 'Approve or decline leave requests', ['coach', 'admin'], ['coach', 'admin']],
  ['videos.upload', 'Coaching', 'Upload & delete videos', 'Practice videos for players in scope', ['coach', 'admin'], ['coach']],
  ['face.enrol', 'Coaching', 'Enrol faces', 'Face check-in enrolment (needs parental consent)', ['coach', 'admin'], ['coach', 'admin']],
  ['face.delete', 'Coaching', 'Delete face templates', 'Remove a player’s face template', ['admin'], ['admin']],
  ['dashboard.academy', 'Insights', 'Academy dashboard', 'Academy-wide pulse, coach calibration', ['admin', 'manager'], ['admin', 'manager']],
  ['reports.view', 'Insights', 'View reports', 'Report catalogue on screen', ['coach', 'admin', 'manager'], ['coach', 'admin', 'manager']],
  ['reports.export', 'Insights', 'Export reports', 'Download reports as Excel or PDF', ['coach', 'admin', 'manager'], ['coach', 'admin', 'manager']],
  ['audit.view', 'Insights', 'View audit log', 'Who changed what, when', ['admin', 'manager'], ['admin', 'manager']],
  ['settings.view', 'Insights', 'View settings', 'Read scoring weights and thresholds', ['admin', 'manager'], ['admin', 'manager']],
  ['settings.manage', 'Administration', 'Change academy settings', 'Scoring weights, notifications, sign-in rules', ['admin'], ['admin']],
  ['roles.manage', 'Administration', 'Edit roles & permissions', 'Custom roles, and changing an admin’s role', ['admin'], ['admin']],
  ['backups.manage', 'Administration', 'Backups & restore', 'Take, download and restore backups', ['admin'], ['admin']],
];

/** Plan features (see src/platform/plans.js) and the permissions that need them. */
export const FEATURE_PERMISSIONS = {
  messaging: ['messages.use', 'messages.moderate'],
  video: ['videos.upload'],
  face: ['face.enrol', 'face.delete'],
  moderation: ['ratings.moderate'],
  report_exports: ['reports.export'],
};
const NEEDS_FEATURE = new Map(Object.entries(FEATURE_PERMISSIONS).flatMap(([f, keys]) => keys.map((k) => [k, f])));

/** The current academy's plan features, or null when there is no plan (single-academy mode). */
export function planFeatures() {
  const t = currentTenant();
  return t ? t.access().features : null;
}
export const hasFeature = (feature) => {
  const f = planFeatures();
  return !f || f.includes(feature);
};
const withinPlan = (keys) => {
  const f = planFeatures();
  return f ? keys.filter((k) => !NEEDS_FEATURE.has(k) || f.includes(NEEDS_FEATURE.get(k))) : keys;
};

/** The built-in Admin role (not a custom admin-based role): owns the academy, holds everything. */
export const isFullAdmin = (user) => user.role === 'admin' && !(user.custom_role_id ?? user.customRoleId);

export const PERMISSIONS = DEFS.map(([key, group, label, description, ceiling]) => ({ key, group, label, description, ceiling }));
const BY_KEY = new Map(PERMISSIONS.map((p) => [p.key, p]));
export const BASE_ROLES = ['student', 'parent', 'coach', 'admin', 'manager'];
const BUILTIN_NAMES = { student: 'Player', parent: 'Parent', coach: 'Coach', admin: 'Admin', manager: 'Manager' };

export const defaultPermissions = (base) => DEFS.filter((d) => d[5].includes(base)).map((d) => d[0]);

/** Keep only permissions the base role may hold. */
export const clampPermissions = (base, keys) => [...new Set(keys)].filter((k) => BY_KEY.get(k)?.ceiling.includes(base));

migration(() => db.exec(`
CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  base_role TEXT NOT NULL CHECK (base_role IN ('student','parent','coach','admin','manager')),
  builtin INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  permissions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_roles_builtin ON roles(base_role) WHERE builtin = 1;
`));
migration(() => addColumn('users', 'custom_role_id', 'INTEGER REFERENCES roles(id)'));

/** Built-in role rows exist once each; newly added permissions get their defaults. */
export function ensureBuiltinRoles() {
  const known = new Set(PERMISSIONS.map((p) => p.key));
  for (const base of BASE_ROLES) {
    const row = db.prepare('SELECT * FROM roles WHERE builtin = 1 AND base_role = ?').get(base);
    if (!row) {
      db.prepare('INSERT INTO roles (name, base_role, builtin, permissions, created_at) VALUES (?,?,1,?,?)').run(
        BUILTIN_NAMES[base],
        base,
        JSON.stringify({ granted: defaultPermissions(base), seen: [...known] }),
        nowIso()
      );
      continue;
    }
    const p = JSON.parse(row.permissions);
    const missing = [...known].filter((k) => !p.seen?.includes(k));
    if (missing.length) {
      p.granted = clampPermissions(base, [...(p.granted ?? []), ...missing.filter((k) => defaultPermissions(base).includes(k))]);
      p.seen = [...known];
      db.prepare('UPDATE roles SET permissions = ? WHERE id = ?').run(JSON.stringify(p), row.id);
    }
  }
}
migration(() => ensureBuiltinRoles());

const granted = (row) => (row ? JSON.parse(row.permissions).granted ?? [] : []);

/** Effective permission keys for a user record { role, custom_role_id }. */
export function permissionsFor(user) {
  if (isFullAdmin(user) || user.role === 'super_admin') return withinPlan(PERMISSIONS.map((p) => p.key));
  const row = user.custom_role_id
    ? db.prepare('SELECT * FROM roles WHERE id = ? AND base_role = ?').get(user.custom_role_id, user.role)
    : db.prepare('SELECT * FROM roles WHERE builtin = 1 AND base_role = ?').get(user.role);
  return withinPlan(clampPermissions(user.role, granted(row ?? db.prepare('SELECT * FROM roles WHERE builtin = 1 AND base_role = ?').get(user.role))));
}

export const can = (user, key) => (user.permissions ?? []).includes(key);

export const requirePerm =
  (...keys) =>
  (req, _res, next) =>
    keys.some((k) => can(req.user, k)) ? next() : next(new HttpError(403, 'You do not have access to this'));

export function listRoles() {
  const counts = new Map(
    db.prepare('SELECT role, custom_role_id, COUNT(*) AS n FROM users WHERE status = ? GROUP BY role, custom_role_id').all('active').map((r) => [`${r.role}:${r.custom_role_id ?? ''}`, r.n])
  );
  return db
    .prepare('SELECT * FROM roles ORDER BY builtin DESC, CASE base_role WHEN \'admin\' THEN 1 WHEN \'manager\' THEN 2 WHEN \'coach\' THEN 3 WHEN \'parent\' THEN 4 ELSE 5 END, name')
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      base_role: r.base_role,
      builtin: Boolean(r.builtin),
      description: r.description,
      // The built-in Admin always has everything its plan allows.
      permissions: r.builtin && r.base_role === 'admin' ? withinPlan(PERMISSIONS.map((p) => p.key)) : clampPermissions(r.base_role, granted(r)),
      fixed: Boolean(r.builtin && r.base_role === 'admin'),
      users: r.builtin ? counts.get(`${r.base_role}:`) ?? 0 : [...counts.entries()].filter(([k]) => k === `${r.base_role}:${r.id}`).reduce((a, [, n]) => a + n, 0),
    }));
}
