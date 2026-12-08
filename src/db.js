import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Multi-tenant storage. Every academy (organization) has its own SQLite database; the platform
 * database (src/platform/store.js) only knows the academies, plans and subscriptions.
 * `db` always points at the database of the academy the current request belongs to, so no
 * query can reach another academy's rows. Requests pick their academy in requireAuth.
 *
 * Single-database mode: when DB_PATH is set (tests, or a one-academy install), that file is used
 * whenever no academy has been selected.
 */

export const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const als = new AsyncLocalStorage();
const migrations = [];
const opened = new Set();

/** Run fn with `db` pointing at this database handle (and, optionally, its academy). */
export const withDb = (handle, fn, tenant = null) => als.run({ db: handle, tenant }, fn);
/** The academy the current request belongs to, or null (single-database mode). */
export const currentTenant = () => als.getStore()?.tenant ?? null;

/** Schema changes run on every academy database when it is opened (and on open ones when added). */
export function migration(fn) {
  migrations.push(fn);
  for (const h of opened) withDb(h, fn);
}

/** Open an academy database and bring its schema up to date. */
export function openDatabase(file) {
  const handle = new DatabaseSync(file);
  handle.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  withDb(handle, () => {
    for (const m of migrations) m();
  });
  opened.add(handle);
  return handle;
}

let fallback = null;
export const singleDatabaseMode = () => Boolean(process.env.DB_PATH);
function current() {
  const store = als.getStore();
  if (store) return store.db;
  if (process.env.DB_PATH) return (fallback ??= openDatabase(process.env.DB_PATH));
  throw new Error('No academy database selected');
}

export const db = new Proxy(
  {},
  {
    get(_target, key) {
      const handle = current();
      const value = handle[key];
      return typeof value === 'function' ? value.bind(handle) : value;
    },
  }
);

const statementCache = new WeakMap();
/**
 * Prepared statements kept per academy database. Access q.name to get the statement for the
 * current academy; it is prepared the first time that academy needs it.
 */
export function lazyStatements(sqlByName) {
  return new Proxy(
    {},
    {
      get(_target, name) {
        const handle = current();
        let cache = statementCache.get(handle);
        if (!cache) statementCache.set(handle, (cache = new Map()));
        const sql = sqlByName[name];
        let st = cache.get(sql);
        if (!st) cache.set(sql, (st = handle.prepare(sql)));
        return st;
      },
    }
  );
}

/** Add a column to an existing table if it isn't there yet (lightweight migration). */
export function addColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

/* ---------- Academy schema ---------- */
migration(() => {

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  mobile TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('student','parent','coach','admin','manager','super_admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  age_group TEXT NOT NULL,
  skill_level TEXT NOT NULL,
  venue TEXT,
  schedule_days TEXT,
  start_time TEXT,
  end_time TEXT
);

CREATE TABLE IF NOT EXISTS coaches (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  specialization TEXT,
  certifications TEXT,
  experience_years INTEGER
);

CREATE TABLE IF NOT EXISTS batch_coaches (
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  coach_id INTEGER NOT NULL REFERENCES coaches(id) ON DELETE CASCADE,
  PRIMARY KEY (batch_id, coach_id)
);

CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  dob TEXT,
  age_group TEXT,
  gender TEXT,
  playing_role TEXT NOT NULL DEFAULT 'batsman'
    CHECK (playing_role IN ('batsman','bowler','all-rounder','wicket-keeper')),
  batting_hand TEXT,
  bowling_style TEXT,
  joining_date TEXT,
  batch_id INTEGER REFERENCES batches(id)
);

CREATE TABLE IF NOT EXISTS parent_students (
  parent_user_id INTEGER NOT NULL REFERENCES users(id),
  student_id INTEGER NOT NULL REFERENCES students(id),
  relationship TEXT,
  consent_at TEXT,
  PRIMARY KEY (parent_user_id, student_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES batches(id),
  coach_id INTEGER REFERENCES coaches(id),
  date TEXT NOT NULL,
  start_time TEXT,
  end_time TEXT,
  venue TEXT,
  disciplines TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attendance (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES students(id),
  status TEXT NOT NULL CHECK (status IN ('present','late','absent','excused','leave')),
  method TEXT NOT NULL DEFAULT 'manual',
  reason TEXT,
  marked_by INTEGER REFERENCES users(id),
  marked_at TEXT NOT NULL,
  PRIMARY KEY (session_id, student_id)
);

CREATE TABLE IF NOT EXISTS templates (
  id INTEGER PRIMARY KEY,
  discipline TEXT NOT NULL CHECK (discipline IN ('batting','bowling','fielding')),
  name TEXT NOT NULL,
  rating_max INTEGER NOT NULL DEFAULT 5,
  version INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS template_params (
  id INTEGER PRIMARY KEY,
  template_id INTEGER NOT NULL REFERENCES templates(id),
  name TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1,
  rubric TEXT,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS evaluations (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  student_id INTEGER NOT NULL REFERENCES students(id),
  coach_user_id INTEGER REFERENCES users(id),
  discipline TEXT NOT NULL,
  template_id INTEGER REFERENCES templates(id),
  assessment_type TEXT NOT NULL DEFAULT 'daily' CHECK (assessment_type IN ('daily','formal')),
  score REAL NOT NULL,
  attitude INTEGER,
  comments TEXT,
  strengths TEXT NOT NULL DEFAULT '[]',
  weaknesses TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT,
  UNIQUE (session_id, student_id, discipline)
);

CREATE TABLE IF NOT EXISTS evaluation_ratings (
  evaluation_id INTEGER NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  param_id INTEGER NOT NULL REFERENCES template_params(id),
  rating INTEGER NOT NULL,
  PRIMARY KEY (evaluation_id, param_id)
);

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('strength','weakness')),
  label TEXT NOT NULL,
  discipline TEXT
);

CREATE TABLE IF NOT EXISTS drills (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  discipline TEXT NOT NULL,
  description TEXT,
  difficulty TEXT
);

CREATE TABLE IF NOT EXISTS drill_assignments (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  drill_id INTEGER NOT NULL REFERENCES drills(id),
  assigned_by INTEGER REFERENCES users(id),
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned','completed')),
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS videos (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  session_id INTEGER REFERENCES sessions(id),
  discipline TEXT,
  filename TEXT NOT NULL,
  original_name TEXT,
  mime TEXT,
  size INTEGER,
  uploaded_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  entity TEXT NOT NULL,
  entity_id INTEGER,
  action TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_batch_date ON sessions(batch_id, date);
CREATE INDEX IF NOT EXISTS idx_eval_student ON evaluations(student_id);
CREATE INDEX IF NOT EXISTS idx_att_student ON attendance(student_id);
CREATE INDEX IF NOT EXISTS idx_drill_student ON drill_assignments(student_id);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read);
`);

/* ---------- Phase 2 tables ---------- */
db.exec(`
CREATE TABLE IF NOT EXISTS leave_requests (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  from_date TEXT NOT NULL,
  to_date TEXT NOT NULL,
  reason TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL
);

-- Biometric consent is separate from registration consent (FR-L02). Append-only history.
CREATE TABLE IF NOT EXISTS biometric_consents (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  parent_user_id INTEGER NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('given','withdrawn')),
  consent_version TEXT NOT NULL,
  verification TEXT NOT NULL,
  ip TEXT,
  created_at TEXT NOT NULL
);

-- Face templates: encrypted embeddings only, never photos (FR-L04, NFR-20).
CREATE TABLE IF NOT EXISTS face_templates (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL UNIQUE REFERENCES students(id),
  ciphertext TEXT NOT NULL,
  model_version TEXT NOT NULL,
  samples INTEGER NOT NULL,
  enrolled_by INTEGER REFERENCES users(id),
  enrolled_at TEXT NOT NULL,
  last_matched_at TEXT
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  label TEXT,
  type TEXT NOT NULL DEFAULT 'coach_phone',
  registered_by INTEGER REFERENCES users(id),
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

-- Every face-scan attempt, for the Face Recognition Health report (R15).
CREATE TABLE IF NOT EXISTS face_scan_log (
  id INTEGER PRIMARY KEY,
  session_id INTEGER REFERENCES sessions(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('auto','confirmed','rejected','not_recognized','liveness_failed','other_batch','duplicate')),
  student_id INTEGER REFERENCES students(id),
  similarity REAL,
  device_id TEXT,
  user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL,
  batch_id INTEGER REFERENCES batches(id),
  recipients INTEGER NOT NULL,
  sent_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);

-- Outbound delivery log for email / SMS / WhatsApp / push (FR-J02).
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id INTEGER PRIMARY KEY,
  notification_id INTEGER REFERENCES notifications(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL,
  destination TEXT,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS report_cards (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  period TEXT NOT NULL,
  from_date TEXT NOT NULL,
  to_date TEXT NOT NULL,
  overall REAL,
  created_at TEXT NOT NULL,
  UNIQUE (student_id, period)
);

CREATE TABLE IF NOT EXISTS job_runs (
  job TEXT NOT NULL,
  run_key TEXT NOT NULL,
  ran_at TEXT NOT NULL,
  PRIMARY KEY (job, run_key)
);

CREATE INDEX IF NOT EXISTS idx_leave_student ON leave_requests(student_id, status);
CREATE INDEX IF NOT EXISTS idx_scanlog_created ON face_scan_log(created_at);
`);

addColumn('attendance', 'confidence', 'REAL');
addColumn('attendance', 'device_id', 'TEXT');
addColumn('attendance', 'check_in_at', 'TEXT');
addColumn('attendance', 'leave_request_id', 'INTEGER');
addColumn('announcements', 'batch_id', 'INTEGER REFERENCES batches(id)');

/* ---------- Phase 3 tables ---------- */
db.exec(`
-- Multi-branch academies (FR-B07, FR-K01).
CREATE TABLE IF NOT EXISTS branches (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  address TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- Timestamped coach notes and drawings on a practice video (FR-C07, FR-F03).
CREATE TABLE IF NOT EXISTS video_annotations (
  id INTEGER PRIMARY KEY,
  video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  t REAL NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note','good','fix')),
  text TEXT NOT NULL,
  drawing TEXT,
  created_at TEXT NOT NULL
);

-- Unattended self check-in tablets (FR-L10). Only a hash of the pairing token is stored.
CREATE TABLE IF NOT EXISTS kiosks (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL,
  branch_id INTEGER REFERENCES branches(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  last_seen TEXT,
  revoked_at TEXT
);

-- Coach asks to change a locked evaluation; an Admin approves a time-boxed unlock (§10.4).
CREATE TABLE IF NOT EXISTS edit_requests (
  id INTEGER PRIMARY KEY,
  evaluation_id INTEGER NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  requested_by INTEGER NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','used','expired')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_annot_video ON video_annotations(video_id, t);
CREATE INDEX IF NOT EXISTS idx_editreq_status ON edit_requests(status);
`);
addColumn('batches', 'branch_id', 'INTEGER REFERENCES branches(id)');
addColumn('attendance', 'check_out_at', 'TEXT');
addColumn('face_scan_log', 'mode', 'TEXT');
addColumn('face_scan_log', 'kiosk_id', 'INTEGER');

/* ---------- Completion phase: login, moderation, messaging, branches, backups ---------- */
db.exec(`
-- One-time codes for mobile login (FR-A02). Only a hash of the code is stored.
CREATE TABLE IF NOT EXISTS otp_codes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

-- Head Coach review of other coaches' evaluations (FR-D10). Append-only.
CREATE TABLE IF NOT EXISTS evaluation_reviews (
  id INTEGER PRIMARY KEY,
  evaluation_id INTEGER NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  reviewer_id INTEGER NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('approved','adjusted','returned')),
  note TEXT,
  old_score REAL,
  new_score REAL,
  old_ratings TEXT,
  created_at TEXT NOT NULL
);

-- Parent ↔ coach messages about one child (FR-G09). Messages are never edited or deleted;
-- moderators can hold or hide them, and every action is kept.
CREATE TABLE IF NOT EXISTS message_threads (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  parent_user_id INTEGER NOT NULL REFERENCES users(id),
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at TEXT NOT NULL,
  last_message_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  thread_id INTEGER NOT NULL REFERENCES message_threads(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','held','hidden')),
  flag_reason TEXT,
  moderated_by INTEGER REFERENCES users(id),
  moderated_at TEXT,
  moderation_note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_reads (
  thread_id INTEGER NOT NULL REFERENCES message_threads(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  last_read_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_otp_user ON otp_codes(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_review_eval ON evaluation_reviews(evaluation_id);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_threads_student ON message_threads(student_id);
`);
// Authenticator-app MFA (§12 "MFA for admins"). The secret is encrypted; recovery codes are hashed.
addColumn('users', 'mfa_secret', 'TEXT');
addColumn('users', 'mfa_enabled_at', 'TEXT');
addColumn('users', 'mfa_last_step', 'INTEGER');
addColumn('users', 'mfa_recovery', 'TEXT');
// A Manager can be limited to one branch.
addColumn('users', 'branch_id', 'INTEGER REFERENCES branches(id)');
addColumn('coaches', 'is_head', 'INTEGER NOT NULL DEFAULT 0');
addColumn('evaluations', 'review_status', 'TEXT');

// Google / Apple accounts connected to academy accounts (see src/oauth.js).
db.exec(`
CREATE TABLE IF NOT EXISTS oauth_links (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  UNIQUE (provider, subject),
  UNIQUE (provider, user_id)
);
`);
});

/** Run fn inside a transaction; rolls back if it throws. */
export function tx(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const nowIso = () => new Date().toISOString();

/** Append-only audit trail (FR-K06, NFR-16). */
export function audit(userId, entity, entityId, action, oldValue, newValue, ip) {
  db.prepare(
    `INSERT INTO audit_log (user_id, entity, entity_id, action, old_value, new_value, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    userId ?? null,
    entity,
    entityId ?? null,
    action,
    oldValue == null ? null : JSON.stringify(oldValue),
    newValue == null ? null : JSON.stringify(newValue),
    ip ?? null,
    nowIso()
  );
}
