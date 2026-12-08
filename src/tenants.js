import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, openDatabase, withDb, currentTenant, singleDatabaseMode, db } from './db.js';
import { pdb } from './platform/store.js';
import { accessFor } from './platform/subscriptions.js';
import { FEATURES } from './platform/plans.js';
import { HttpError } from './util.js';

/**
 * Academies (organizations) as tenants. Each has its own database file under data/orgs;
 * handles are opened once and kept. `inTenant` runs code against one academy's database.
 */

export const ORG_DIR = path.join(DATA_DIR, 'orgs');
fs.mkdirSync(ORG_DIR, { recursive: true });

const cache = new Map();
const fileOf = (row) => (path.isAbsolute(row.db_file) ? row.db_file : path.join(DATA_DIR, row.db_file));

function build(row) {
  let t = cache.get(row.id);
  if (!t) {
    t = { id: row.id, db: openDatabase(fileOf(row)), access: () => accessFor(row.id) };
    cache.set(row.id, t);
  }
  return Object.assign(t, { slug: row.slug, name: row.name, status: row.status });
}

/** The academy, or null if it doesn't exist or is archived. */
export function getTenant(id) {
  const row = pdb.prepare('SELECT * FROM organizations WHERE id = ?').get(Number(id));
  return row && row.status !== 'archived' ? build(row) : null;
}
/** Even archived academies (for the Super Admin console). */
export function getTenantAny(id) {
  const row = pdb.prepare('SELECT * FROM organizations WHERE id = ?').get(Number(id));
  return row ? build(row) : null;
}
export function tenantBySlug(slug) {
  const row = pdb.prepare('SELECT * FROM organizations WHERE slug = ?').get(String(slug ?? ''));
  return row && row.status !== 'archived' ? build(row) : null;
}
export const activeTenants = () =>
  pdb
    .prepare("SELECT * FROM organizations WHERE status = 'active' ORDER BY id")
    .all()
    .map(build);

export const inTenant = (tenant, fn) => withDb(tenant.db, fn, tenant);

/**
 * Where to look for an account at sign-in: every academy, or (single-database mode with no
 * academies registered) the one database. `null` stands for that single database.
 */
export function accountScopes() {
  const all = activeTenants();
  if (!all.length && singleDatabaseMode()) return [null];
  return all;
}
export const inScope = (scope, fn) => (scope ? inTenant(scope, fn) : fn());

/** Express: re-enter the request's academy (stream-driven middleware such as file uploads loses it). */
export const rebind = (req, _res, next) => (req.tenant ? inTenant(req.tenant, () => next()) : next());

/* ---------- Plan features and limits inside an academy ---------- */

export const featureLabel = (key) => FEATURES.find((f) => f.key === key)?.label ?? key;

export function tenantHasFeature(feature) {
  const t = currentTenant();
  return !t || t.access().features.includes(feature);
}

export const requireFeature = (feature) => (req, _res, next) =>
  tenantHasFeature(feature)
    ? next()
    : next(new HttpError(403, `Your academy's plan doesn't include ${featureLabel(feature)}. Ask the academy owner to upgrade.`, 'plan_feature'));

/** Current usage in this academy, for the limits. */
export function usage() {
  return {
    players: db.prepare("SELECT COUNT(*) AS n FROM students st JOIN users u ON u.id = st.user_id WHERE u.status = 'active'").get().n,
    staff: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role IN ('coach','admin','manager') AND status = 'active'").get().n,
    branches: db.prepare('SELECT COUNT(*) AS n FROM branches WHERE active = 1').get().n,
    storageGb: Math.round(((db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM videos').get().n || 0) / 1024 ** 3) * 100) / 100,
  };
}

const LIMIT_WORDS = { players: 'active players', staff: 'staff accounts', branches: 'branches', storageGb: 'GB of video storage' };

/** Refuse to go over a plan limit. `adding` is how many (or how many GB) the action adds. */
export function assertWithinLimit(kind, adding = 1) {
  const t = currentTenant();
  if (!t) return;
  const access = t.access();
  const max = access.limits[kind];
  if (max == null) return;
  const used = usage()[kind];
  if (used + adding > max)
    throw new HttpError(
      403,
      `The ${access.plan?.name ?? 'current'} plan allows ${max} ${LIMIT_WORDS[kind]} and ${used} ${kind === 'storageGb' ? 'GB are' : 'are'} in use. Ask the academy owner to upgrade.`,
      'plan_limit'
    );
}
