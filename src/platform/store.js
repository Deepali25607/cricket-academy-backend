import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { DATA_DIR } from '../db.js';

/**
 * The platform database: what the software owner (Super Admin) manages. It holds the academies
 * (organizations), subscription plans and subscriptions, and the platform owner accounts.
 * No academy data lives here; each academy has its own database (see src/tenants.js).
 */

export const PLATFORM_DB_PATH = process.env.PLATFORM_DB_PATH || (process.env.DB_PATH ? ':memory:' : path.join(DATA_DIR, 'platform.db'));
export const pdb = new DatabaseSync(PLATFORM_DB_PATH);
pdb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

pdb.exec(`
CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  contact_name TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  city TEXT,
  notes TEXT,
  db_file TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  description TEXT,
  price INTEGER NOT NULL DEFAULT 0,          -- per billing period, whole rupees
  currency TEXT NOT NULL DEFAULT 'INR',
  billing_months INTEGER NOT NULL DEFAULT 1,  -- length of one subscription period
  trial_days INTEGER NOT NULL DEFAULT 14,
  features TEXT NOT NULL DEFAULT '[]',
  limits TEXT NOT NULL DEFAULT '{}',
  is_active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT
);

-- One current subscription per academy; its history is in subscription_events.
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL CHECK (status IN ('trial','active','cancelled','suspended')),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  price INTEGER NOT NULL DEFAULT 0,
  auto_renew INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS subscription_events (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  from_plan_id INTEGER,
  to_plan_id INTEGER,
  amount INTEGER,
  reference TEXT,
  note TEXT,
  period_end TEXT,
  admin_id INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_admins (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_audit (
  id INTEGER PRIMARY KEY,
  admin_id INTEGER,
  entity TEXT NOT NULL,
  entity_id INTEGER,
  action TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subevents_org ON subscription_events(org_id, id);
CREATE INDEX IF NOT EXISTS idx_paudit_created ON platform_audit(created_at);
`);

export const pnow = () => new Date().toISOString();

export function ptx(fn) {
  pdb.exec('BEGIN');
  try {
    const out = fn();
    pdb.exec('COMMIT');
    return out;
  } catch (err) {
    pdb.exec('ROLLBACK');
    throw err;
  }
}

export function paudit(adminId, entity, entityId, action, oldValue, newValue, ip) {
  pdb
    .prepare('INSERT INTO platform_audit (admin_id, entity, entity_id, action, old_value, new_value, ip, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(adminId ?? null, entity, entityId ?? null, action, oldValue == null ? null : JSON.stringify(oldValue), newValue == null ? null : JSON.stringify(newValue), ip ?? null, pnow());
}

const SETTING_DEFAULTS = { graceDays: 7, platformName: 'Cover Drive', supportEmail: 'support@coverdrive.app' };
export function platformSettings() {
  const rows = pdb.prepare('SELECT key, value FROM platform_settings').all();
  return { ...SETTING_DEFAULTS, ...Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])) };
}
export function savePlatformSetting(key, value) {
  pdb.prepare('INSERT INTO platform_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
