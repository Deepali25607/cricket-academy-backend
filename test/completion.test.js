import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Modules below open the database on import; use a throwaway one.
process.env.DB_PATH = ':memory:';
process.env.BACKUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-backups-'));
const { base32Encode, base32Decode, hotp, verifyTotp, normalizeMobile, newRecoveryCodes, normalizeRecovery, seal, open } = await import('../src/mfa.js');
const { screenMessage } = await import('../src/routes/messages.js');
const { db } = await import('../src/db.js');
const { createBackup, restoreBackup, listBackups, pruneBackups, backupPath } = await import('../src/backup.js');

// RFC 6238 appendix B uses the ASCII secret "12345678901234567890" (SHA-1).
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

test('base32 round-trips', () => {
  const buf = Buffer.from([0, 1, 2, 250, 255, 17, 99]);
  assert.deepEqual(base32Decode(base32Encode(buf)), buf);
  assert.equal(base32Encode(Buffer.from('12345678901234567890')), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
});

test('TOTP matches the RFC 6238 test vectors (last 6 digits)', () => {
  // [unix seconds, 8-digit RFC value]
  for (const [t, v] of [[59, '94287082'], [1111111109, '07081804'], [1234567890, '89005924'], [2000000000, '69279037']]) {
    assert.equal(hotp(RFC_SECRET, Math.floor(t / 30)), v.slice(2));
  }
});

test('TOTP accepts ±1 step of drift and refuses replays', () => {
  const now = 1234567890 * 1000;
  const step = Math.floor(now / 30000);
  assert.equal(verifyTotp(RFC_SECRET, '005924', { now }), step);
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 1), { now }), step - 1);
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step + 2), { now }), null);
  assert.equal(verifyTotp(RFC_SECRET, '005924', { now, lastStep: step }), null, 'same step twice is a replay');
  assert.equal(verifyTotp(RFC_SECRET, 'abc', { now }), null);
});

test('recovery codes and sealed secrets', () => {
  const codes = newRecoveryCodes();
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  assert.match(codes[0], /^[a-f0-9]{5}-[a-f0-9]{5}$/);
  assert.equal(normalizeRecovery(` ${codes[0].toUpperCase()} `), codes[0].replace('-', ''));
  const sealed = seal('JBSWY3DPEHPK3PXP');
  assert.notEqual(sealed, 'JBSWY3DPEHPK3PXP');
  assert.equal(open(sealed), 'JBSWY3DPEHPK3PXP');
});

test('mobile numbers match on the last 10 digits', () => {
  assert.equal(normalizeMobile('+91 98765-43210'), '9876543210');
  assert.equal(normalizeMobile('09876543210'), '9876543210');
  assert.equal(normalizeMobile('12345'), null);
});

test('message screening holds contact details and blocked words', () => {
  const cfg = { holdContactDetails: true, blockedWords: ['idiot', 'shut up'] };
  assert.equal(screenMessage('Can Kavya bowl with a full-size ball?', cfg), null);
  assert.match(screenMessage('Call me on +91 98765 43210', cfg), /phone/);
  assert.match(screenMessage('mail me: a.b@example.com', cfg), /email/);
  assert.match(screenMessage('see www.example.com/fees', cfg), /link/);
  assert.match(screenMessage('Please SHUT UP about it', cfg), /second look/);
  assert.equal(screenMessage('Score was 4/5 on 12.12', cfg), null, 'scores and dates are not phone numbers');
  assert.equal(screenMessage('Kidiot is not a word match', cfg), null, 'whole words only');
  assert.equal(screenMessage('Call 9876543210', { ...cfg, holdContactDetails: false }), null);
});

test('backup and restore: data rolls back, audit trail only grows', () => {
  const now = new Date().toISOString();
  db.prepare("INSERT INTO users (name, email, password_hash, role, created_at) VALUES ('Boss', 'boss@x.test', 'x', 'super_admin', ?)").run(now);
  db.prepare("INSERT INTO audit_log (entity, action, created_at) VALUES ('test', 'before', ?)").run(now);
  const b = createBackup('manual');
  assert.ok(b && b.size > 0);

  db.prepare("INSERT INTO users (name, email, password_hash, role, created_at) VALUES ('Later', 'later@x.test', 'x', 'coach', ?)").run(now);
  db.prepare("INSERT INTO audit_log (entity, action, created_at) VALUES ('test', 'after', ?)").run(now);

  const out = restoreBackup(backupPath(b.name), { label: b.name });
  assert.equal(out.restored.users, 1);
  assert.match(out.safetyBackup, /pre-restore/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1, 'user added after the backup is gone');
  const actions = db.prepare("SELECT action FROM audit_log WHERE entity IN ('test','backup') ORDER BY id").all().map((r) => r.action);
  assert.deepEqual(actions, ['before', 'after', 'restore'], 'audit entries newer than the backup are kept');
  assert.equal(listBackups().length, 2);

  // Pruning keeps the newest N of each kind.
  for (let i = 0; i < 3; i++) createBackup('pre-restore');
  pruneBackups(14);
  assert.ok(listBackups().filter((x) => x.kind === 'pre-restore').length <= 5);
  assert.throws(() => backupPath('../academy.db'), /not found/);
});

test('a backup without an active full Admin is refused', () => {
  db.prepare("UPDATE users SET status = 'inactive' WHERE role IN ('admin','super_admin')").run();
  const b = createBackup('manual');
  db.prepare("UPDATE users SET status = 'active' WHERE role IN ('admin','super_admin')").run();
  assert.throws(() => restoreBackup(backupPath(b.name)), /no active Admin/);
});

test('a backup whose video rows point outside uploads/ is refused', () => {
  const now = new Date().toISOString();
  const uid = Number(db.prepare("INSERT INTO users (name, email, password_hash, role, created_at) VALUES ('Kid', 'kid@x.test', 'x', 'student', ?)").run(now).lastInsertRowid);
  const sid = Number(db.prepare('INSERT INTO students (user_id) VALUES (?)').run(uid).lastInsertRowid);
  db.prepare("INSERT INTO videos (student_id, filename, original_name, mime, size, uploaded_by, created_at) VALUES (?, '../data/platform.db', 'x.mp4', 'video/mp4', 1, 1, ?)").run(sid, now);
  const b = createBackup('manual');
  assert.throws(() => restoreBackup(backupPath(b.name)), /invalid video file name/);
});
