import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { requireRole, hashPassword, randomPassword } from '../auth.js';
import { visibleStudentIds, coachStudentIds, assertStudentAccess, assertBatchInScope } from '../access.js';
import { academySnapshot } from '../scoring/engine.js';
import { buildProfile } from '../scoring/profile.js';
import { HttpError, ageGroupFor, today } from '../util.js';
import { requirePerm } from '../permissions.js';
import { assertWithinLimit } from '../tenants.js';

const router = Router();
const ROLES = ['batsman', 'bowler', 'all-rounder', 'wicket-keeper'];

router.get('/', (req, res) => {
  // A Head Coach's list is their own batches unless they ask for everyone (?scope=all).
  const ids =
    req.user.isHeadCoach && req.query.scope !== 'all' ? coachStudentIds(req.user.coachId) : visibleStudentIds(req.user);
  let list = academySnapshot({ studentIds: ids });
  const { batchId, ageGroup, role, q } = req.query;
  if (batchId) list = list.filter((s) => s.batch_id === Number(batchId));
  if (ageGroup) list = list.filter((s) => s.age_group === ageGroup);
  if (role) list = list.filter((s) => s.playing_role === role);
  if (q) list = list.filter((s) => s.name.toLowerCase().includes(String(q).toLowerCase()));
  res.json({ students: list });
});

/** Deactivated players, so they can be found and reactivated (they drop out of the main list). */
router.get('/inactive', requirePerm('players.manage'), (req, res) => {
  const ids = visibleStudentIds(req.user);
  const allowed = ids && new Set(ids);
  const rows = db
    .prepare(
      `SELECT st.id, st.user_id, u.name, u.email, st.playing_role, b.name AS batch_name
       FROM students st JOIN users u ON u.id = st.user_id LEFT JOIN batches b ON b.id = st.batch_id
       WHERE u.status <> 'active' ORDER BY u.name`
    )
    .all()
    .filter((s) => !allowed || allowed.has(s.id));
  res.json({ students: rows });
});

/** The editable record behind the Edit player form. */
router.get('/:id/details', requirePerm('players.manage'), (req, res) => {
  assertStudentAccess(req.user, req.params.id);
  const s = db
    .prepare(
      `SELECT st.id, st.user_id, u.name, u.email, u.mobile, u.status, st.dob, st.gender, st.playing_role,
         st.batting_hand, st.bowling_style, st.batch_id
       FROM students st JOIN users u ON u.id = st.user_id WHERE st.id = ?`
    )
    .get(Number(req.params.id));
  if (!s) throw new HttpError(404, 'Student not found');
  res.json({ student: s });
});

router.get('/:id/profile', (req, res) => {
  assertStudentAccess(req.user, req.params.id);
  const profile = buildProfile(Number(req.params.id), req.user);
  if (!profile) throw new HttpError(404, 'Student not found');
  res.json(profile);
});

function validateStudent(input) {
  const errors = [];
  if (!input.name?.trim()) errors.push('name is required');
  if (!input.email?.trim() || !/^\S+@\S+\.\S+$/.test(input.email)) errors.push('a valid email is required');
  if (input.playing_role && !ROLES.includes(input.playing_role)) errors.push(`playing_role must be one of ${ROLES.join(', ')}`);
  if (input.dob && !/^\d{4}-\d{2}-\d{2}$/.test(input.dob)) errors.push('dob must be YYYY-MM-DD');
  if (input.batch_id && !db.prepare('SELECT 1 FROM batches WHERE id = ?').get(input.batch_id)) errors.push('batch not found');
  if (input.parent?.email && !/^\S+@\S+\.\S+$/.test(input.parent.email)) errors.push('parent email is invalid');
  return errors;
}

/** Creates the student account and, if given, links or creates the parent account (FR-A04, FR-A05, §10.1). */
function createStudent(input, actor) {
  const errors = validateStudent(input);
  if (errors.length) throw new HttpError(400, errors.join('; '));
  assertBatchInScope(actor, input.batch_id);
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(input.email.trim()))
    throw new HttpError(409, `A user with email ${input.email} already exists`);

  const credentials = [];
  const at = nowIso();
  const studentPassword = randomPassword();
  const userId = Number(
    db
      .prepare("INSERT INTO users (name, email, mobile, password_hash, role, created_at) VALUES (?, ?, ?, ?, 'student', ?)")
      .run(input.name.trim(), input.email.trim(), input.mobile ?? null, hashPassword(studentPassword), at).lastInsertRowid
  );
  credentials.push({ role: 'student', email: input.email.trim(), password: studentPassword });

  const studentId = Number(
    db
      .prepare(
        `INSERT INTO students (user_id, dob, age_group, gender, playing_role, batting_hand, bowling_style, joining_date, batch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        userId,
        input.dob ?? null,
        input.age_group || ageGroupFor(input.dob) || null,
        input.gender ?? null,
        input.playing_role || 'batsman',
        input.batting_hand ?? null,
        input.bowling_style ?? null,
        input.joining_date || today(),
        input.batch_id ?? null
      ).lastInsertRowid
  );

  if (input.parent?.email) {
    let parent = db.prepare('SELECT id, role FROM users WHERE email = ?').get(input.parent.email.trim());
    if (parent && parent.role !== 'parent') throw new HttpError(409, `${input.parent.email} belongs to a non-parent account`);
    if (!parent) {
      const pw = randomPassword();
      const pid = db
        .prepare("INSERT INTO users (name, email, mobile, password_hash, role, created_at) VALUES (?, ?, ?, ?, 'parent', ?)")
        .run(input.parent.name?.trim() || 'Parent', input.parent.email.trim(), input.parent.mobile ?? null, hashPassword(pw), at)
        .lastInsertRowid;
      parent = { id: Number(pid) };
      credentials.push({ role: 'parent', email: input.parent.email.trim(), password: pw });
    }
    db.prepare('INSERT INTO parent_students (parent_user_id, student_id, relationship) VALUES (?, ?, ?)').run(
      parent.id,
      studentId,
      input.parent.relationship ?? 'Guardian'
    );
  }

  audit(actor.id, 'student', studentId, 'create', null, { name: input.name, batch_id: input.batch_id ?? null });
  return { studentId, credentials };
}

router.post('/', requirePerm('players.manage'), (req, res) => {
  const result = tx(() => {
    assertWithinLimit('players');
    return createStudent(req.body ?? {}, req.user);
  });
  res.status(201).json(result);
});

/** Bulk onboarding (FR-A05). Each row is processed independently; failures are reported per row. */
router.post('/bulk', requirePerm('players.manage'), (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
  if (!rows?.length) throw new HttpError(400, 'rows must be a non-empty array');
  if (rows.length > 500) throw new HttpError(400, 'Upload at most 500 rows at a time');
  const results = rows.map((row, i) => {
    try {
      return {
        row: i + 1,
        ok: true,
        ...tx(() => {
          assertWithinLimit('players');
          return createStudent(row, req.user);
        }),
      };
    } catch (err) {
      return { row: i + 1, ok: false, error: err.message };
    }
  });
  res.json({ results, created: results.filter((r) => r.ok).length });
});

const EDITABLE = ['dob', 'age_group', 'gender', 'playing_role', 'batting_hand', 'bowling_style', 'batch_id'];

router.patch('/:id', requirePerm('players.manage'), (req, res) => {
  const id = Number(req.params.id);
  const before = db.prepare('SELECT * FROM students WHERE id = ?').get(id);
  if (!before) throw new HttpError(404, 'Student not found');
  assertStudentAccess(req.user, id);
  const changes = Object.fromEntries(Object.entries(req.body ?? {}).filter(([k]) => EDITABLE.includes(k)));
  if ('batch_id' in changes) assertBatchInScope(req.user, changes.batch_id);
  const body = req.body ?? {};
  const email = typeof body.email === 'string' ? body.email.trim() : undefined;
  const errors = validateStudent({ name: 'x', email: email ?? 'x@x.x', ...changes });
  if (errors.length) throw new HttpError(400, errors.join('; '));
  if (email && db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(email, before.user_id))
    throw new HttpError(409, `A user with email ${email} already exists`);
  // A new date of birth moves the player to the matching age group unless one is given.
  if (changes.dob && !('age_group' in body)) changes.age_group = ageGroupFor(changes.dob) || before.age_group;

  tx(() => {
    if (Object.keys(changes).length) {
      const sets = Object.keys(changes).map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE students SET ${sets} WHERE id = ?`).run(...Object.values(changes).map((v) => v ?? null), id);
    }
    if (body.name?.trim()) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(body.name.trim(), before.user_id);
    if (email) db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, before.user_id);
    if ('mobile' in body) db.prepare('UPDATE users SET mobile = ? WHERE id = ?').run(String(body.mobile ?? '').trim() || null, before.user_id);
    const action = 'batch_id' in changes && changes.batch_id !== before.batch_id ? 'transfer' : 'update';
    const contact = { ...(email ? { email } : {}), ...('mobile' in body ? { mobile: body.mobile || null } : {}), ...(body.name?.trim() ? { name: body.name.trim() } : {}) };
    audit(req.user.id, 'student', id, action, before, { ...changes, ...contact }, req.ip);
  });
  res.json({ ok: true });
});

/** Parent records consent for their child (FR-A08). */
router.post('/:id/consent', requireRole('parent'), (req, res) => {
  const r = db
    .prepare('UPDATE parent_students SET consent_at = ? WHERE parent_user_id = ? AND student_id = ? AND consent_at IS NULL')
    .run(nowIso(), req.user.id, Number(req.params.id));
  if (!r.changes) assertStudentAccess(req.user, req.params.id);
  audit(req.user.id, 'consent', Number(req.params.id), 'give', null, { type: 'registration' }, req.ip);
  res.json({ ok: true });
});

export default router;
