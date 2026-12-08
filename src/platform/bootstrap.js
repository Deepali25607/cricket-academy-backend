import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../db.js';
import { pdb, pnow, ptx } from './store.js';
import { DEFAULT_PLANS, cleanPlan, insertPlan, listPlans } from './plans.js';
import { addMonths } from './subscriptions.js';
import { getTenantAny, inTenant, ORG_DIR } from '../tenants.js';
import { hashPassword } from '../auth.js';
import { today, addDays } from '../util.js';
import { DEFAULT_CONFIG } from '../defaults.js';

/**
 * First start of the multi-academy platform.
 * - Default plans (Basic, Standard, Premium) if there are none.
 * - An existing single-academy database (data/academy.db) becomes academy #1 on Premium, and
 *   its Super Admin accounts become platform owner accounts (same email and password).
 * - Otherwise a fresh demo platform is created (see seedPlatformDemo).
 */

const LEGACY_FILE = 'academy.db';

export function ensureDefaultPlans() {
  if (pdb.prepare('SELECT 1 FROM plans').get()) return;
  for (const p of DEFAULT_PLANS) insertPlan(cleanPlan(p));
}

export const slugify = (name) =>
  String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'academy';

/** Upgrade an existing single-academy install. Returns true if it did. */
export function migrateLegacy() {
  const file = path.join(DATA_DIR, LEGACY_FILE);
  if (pdb.prepare('SELECT 1 FROM organizations').get() || !fs.existsSync(file)) return false;
  // Read what we need before the academy schema migrations touch it.
  const legacy = new DatabaseSync(file);
  let name = DEFAULT_CONFIG.academyName;
  let owners = [];
  try {
    const cfg = legacy.prepare("SELECT value FROM config WHERE key = 'settings'").get();
    name = (cfg && JSON.parse(cfg.value).academyName) || name;
    owners = legacy.prepare("SELECT id, name, email, password_hash FROM users WHERE role = 'super_admin' AND status = 'active'").all();
  } catch (err) {
    console.warn('[platform] Could not read the existing academy database:', err.message);
  } finally {
    legacy.close();
  }
  ensureDefaultPlans();
  const premium = listPlans().find((p) => p.code === 'premium') ?? listPlans().at(-1);
  const orgId = ptx(() => {
    const id = Number(
      pdb.prepare('INSERT INTO organizations (slug, name, db_file, created_at) VALUES (?,?,?,?)').run(slugify(name), name, LEGACY_FILE, pnow()).lastInsertRowid
    );
    const start = today();
    const end = addDays(addMonths(start, 12), -1);
    pdb.prepare("INSERT INTO subscriptions (org_id, plan_id, status, period_start, period_end, price, created_at) VALUES (?,?,'active',?,?,?,?)").run(id, premium.id, start, end, premium.price, pnow());
    pdb.prepare("INSERT INTO subscription_events (org_id, type, to_plan_id, note, period_end, created_at) VALUES (?,'started',?,?,?,?)").run(id, premium.id, 'Existing academy moved onto the platform', end, pnow());
    for (const o of owners)
      pdb.prepare('INSERT OR IGNORE INTO platform_admins (name, email, password_hash, created_at) VALUES (?,?,?,?)').run(o.name, o.email, o.password_hash, pnow());
    return id;
  });
  // Inside the academy, the former Super Admins' accounts are retired (they now sign in to the platform);
  // any other Super Admin rows become full Admins.
  const t = getTenantAny(orgId);
  inTenant(t, () => {
    for (const o of owners) t.db.prepare("UPDATE users SET role = 'admin', status = 'inactive' WHERE id = ?").run(o.id);
    t.db.exec("UPDATE users SET role = 'admin' WHERE role = 'super_admin'");
  });
  console.log(`[platform] "${name}" is now academy #${orgId}. ${owners.length} Super Admin account(s) moved to the platform console.`);
  return true;
}

/** Platform owner from the environment, if none exists yet. */
export function ensurePlatformAdmin() {
  if (pdb.prepare('SELECT 1 FROM platform_admins').get()) return;
  const email = process.env.PLATFORM_ADMIN_EMAIL;
  const password = process.env.PLATFORM_ADMIN_PASSWORD;
  if (!email || !password) {
    console.warn('[platform] No platform owner account. Set PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD and restart, or run npm run seed for the demo.');
    return;
  }
  pdb.prepare('INSERT INTO platform_admins (name, email, password_hash, created_at) VALUES (?,?,?,?)').run(process.env.PLATFORM_ADMIN_NAME || 'Platform owner', email, hashPassword(password), pnow());
  console.log(`[platform] Platform owner ${email} created.`);
}

export const orgFile = (slug) => path.relative(DATA_DIR, path.join(ORG_DIR, `${slug}.db`));
