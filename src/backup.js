import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { db, DATA_DIR, nowIso, audit, currentTenant } from './db.js';
import { HttpError } from './util.js';
import { usage } from './tenants.js';

/**
 * Database backup and restore (FR-K08, NFR-15).
 * Backups are consistent SQLite snapshots taken with VACUUM INTO, so the app keeps running.
 * Restore copies the backup's rows into the live database inside one transaction: no restart,
 * and a failed restore changes nothing. The audit trail is never rolled back (NFR-16): entries
 * newer than the backup are kept and the restore itself is recorded.
 * Uploaded videos live in the uploads folder and are not part of these backups.
 */

export const BACKUP_ROOT = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');
/** Each academy keeps its backups in its own folder. */
export const backupDir = () => (currentTenant() ? path.join(BACKUP_ROOT, currentTenant().slug) : BACKUP_ROOT);
const KINDS = ['daily', 'manual', 'pre-restore', 'upload'];
export const NAME_RE = /^academy-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(daily|manual|pre-restore|upload)\.db$/;

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
export const backupName = (kind) => `academy-${stamp()}-${kind}.db`;

export function backupPath(name) {
  if (!NAME_RE.test(String(name))) throw new HttpError(404, 'Backup not found');
  const file = path.join(backupDir(), name);
  if (!fs.existsSync(file)) throw new HttpError(404, 'Backup not found');
  return file;
}

export function listBackups() {
  if (!fs.existsSync(backupDir())) return [];
  return fs
    .readdirSync(backupDir())
    .filter((n) => NAME_RE.test(n))
    .map((name) => {
      const st = fs.statSync(path.join(backupDir(), name));
      return { name, kind: name.match(NAME_RE)[1], size: st.size, created_at: st.mtime.toISOString() };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

export function createBackup(kind = 'manual') {
  if (!KINDS.includes(kind)) throw new Error(`Unknown backup kind ${kind}`);
  fs.mkdirSync(backupDir(), { recursive: true });
  const name = backupName(kind);
  db.prepare('VACUUM INTO ?').run(path.join(backupDir(), name));
  return listBackups().find((b) => b.name === name);
}

/** Keep the newest `keep` daily backups, 20 manual/uploaded and 5 pre-restore snapshots. */
export function pruneBackups(keep) {
  const limits = { daily: keep, manual: 20, upload: 20, 'pre-restore': 5 };
  const removed = [];
  for (const [kind, max] of Object.entries(limits)) {
    for (const b of listBackups().filter((x) => x.kind === kind).slice(max)) {
      fs.rmSync(path.join(backupDir(), b.name), { force: true });
      removed.push(b.name);
    }
  }
  return removed;
}

const REQUIRED = ['users', 'students', 'batches', 'sessions', 'evaluations', 'attendance', 'config'];

/** Opens a candidate file read-only and checks it is a healthy academy database. */
export function inspectBackup(file) {
  let probe;
  try {
    probe = new DatabaseSync(file, { readOnly: true });
  } catch {
    throw new HttpError(400, 'This is not a database backup');
  }
  try {
    let ok;
    try {
      ok = probe.prepare('PRAGMA quick_check').get();
    } catch {
      throw new HttpError(400, 'This is not a database backup');
    }
    if (Object.values(ok ?? {})[0] !== 'ok') throw new HttpError(400, 'The backup file is damaged');
    const tables = new Set(probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const missing = REQUIRED.filter((t) => !tables.has(t));
    if (missing.length) throw new HttpError(400, `This is not an academy backup (missing ${missing.join(', ')})`);
    // Restoring a backup with no full Admin would lock everyone out of settings.
    const hasCustom = probe.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'custom_role_id');
    const owners = probe
      .prepare(`SELECT COUNT(*) AS n FROM users WHERE status = 'active' AND (role = 'super_admin' OR (role = 'admin'${hasCustom ? ' AND custom_role_id IS NULL' : ''}))`)
      .get().n;
    if (!owners) throw new HttpError(400, 'The backup has no active Admin, so it cannot be restored');
    const count = (t) => (tables.has(t) ? probe.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n : 0);
    return { users: count('users'), students: count('students'), sessions: count('sessions'), evaluations: count('evaluations') };
  } finally {
    probe.close();
  }
}

const cols = (schema, table) => db.prepare(`PRAGMA ${schema}.table_info("${table}")`).all().map((c) => c.name);

/** Replace the live data with the backup's. Takes a pre-restore snapshot first. */
const UPLOAD_DIR = path.join(import.meta.dirname, '..', 'uploads');
const LIMIT_WORDS = { players: 'active players', staff: 'staff accounts', branches: 'active branches', storageGb: 'GB of video storage' };

/**
 * A backup file is untrusted input: video rows must point at plain file names inside uploads/,
 * their sizes come from the real files, and the result must fit the academy's plan.
 */
function checkRestoredContent() {
  for (const v of db.prepare('SELECT id, filename FROM videos').all()) {
    const name = v.filename;
    if (typeof name !== 'string' || !name || path.basename(name) !== name || name.startsWith('.'))
      throw new HttpError(400, 'The backup contains an invalid video file name, so it was not restored');
    const file = path.join(UPLOAD_DIR, name);
    if (fs.existsSync(file)) db.prepare('UPDATE videos SET size = ? WHERE id = ?').run(fs.statSync(file).size, v.id);
  }
  const t = currentTenant();
  if (!t) return;
  const { limits, plan } = t.access();
  const used = usage();
  for (const [k, max] of Object.entries(limits)) {
    if (max != null && used[k] > max)
      throw new HttpError(400, `The backup has ${used[k]} ${LIMIT_WORDS[k] ?? k}, more than the ${plan?.name ?? 'current'} plan allows (${max}). Upgrade first, then restore.`);
  }
}

export function restoreBackup(file, { userId = null, ip = null, label } = {}) {
  const summary = inspectBackup(file);
  const safety = createBackup('pre-restore');

  db.prepare('ATTACH DATABASE ? AS bk').run(file);
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    const mainTables = db
      .prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name);
    const bkTables = new Set(db.prepare("SELECT name FROM bk.sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    db.exec('BEGIN');
    try {
      for (const t of mainTables) {
        if (t === 'audit_log') continue;
        db.exec(`DELETE FROM main."${t}"`);
        if (!bkTables.has(t)) continue;
        const shared = cols('bk', t).filter((c) => cols('main', t).includes(c));
        const list = shared.map((c) => `"${c}"`).join(', ');
        db.exec(`INSERT INTO main."${t}" (${list}) SELECT ${list} FROM bk."${t}"`);
      }
      // The audit trail only grows: add the backup's entries we no longer have, keep everything newer.
      if (bkTables.has('audit_log')) {
        const shared = cols('bk', 'audit_log').filter((c) => cols('main', 'audit_log').includes(c));
        const list = shared.map((c) => `"${c}"`).join(', ');
        db.exec(`INSERT OR IGNORE INTO main.audit_log (${list}) SELECT ${list} FROM bk.audit_log`);
      }
      // Audit entries may name users created after the backup; that history is kept on purpose.
      const problems = db.prepare('PRAGMA main.foreign_key_check').all().filter((p) => p.table !== 'audit_log');
      if (problems.length) throw new HttpError(400, `The backup has ${problems.length} broken links between records, so it was not restored`);
      db.exec("UPDATE users SET role = 'admin' WHERE role = 'super_admin'");
      checkRestoredContent();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('DETACH DATABASE bk');
  }
  // The restoring user may not exist in the restored data; record them by id only.
  const exists = userId && db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId);
  audit(exists ? userId : null, 'backup', null, 'restore', null, { from: label ?? path.basename(file), byUserId: userId, safetyBackup: safety.name, at: nowIso() }, ip);
  return { restored: summary, safetyBackup: safety.name };
}
