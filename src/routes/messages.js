import { Router } from 'express';
import { db, tx, nowIso, audit } from '../db.js';
import { notify } from '../notify.js';
import { getConfig } from '../config.js';
import { coachBatchIds, parentUserIds } from '../access.js';
import { HttpError } from '../util.js';
import { can, permissionsFor } from '../permissions.js';

/**
 * Parent ↔ coach messages about one child (FR-G09: "moderated, logged").
 * - A thread belongs to one parent and one child; the coaches of the child's batch take part.
 * - Messages are never edited or deleted. Admins moderate: messages with phone numbers, emails,
 *   links or blocked words are held until an Admin releases or hides them, and an Admin can hide
 *   any message later. Every moderation action is audited.
 */
const router = Router();
const ADMINS = ['admin', 'super_admin'];
/** Moderators: admins whose role includes message moderation. */
const isMod = (user) => ADMINS.includes(user.role) && can(user, 'messages.moderate');
const MAX_PER_HOUR = 30;

/** Why a message should wait for an Admin, or null. Exported for tests. */
export function screenMessage(body, cfg = getConfig().messaging) {
  const text = String(body);
  const lower = text.toLowerCase();
  const word = cfg.blockedWords.find((w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i').test(lower));
  if (word) return 'Language that needs a second look';
  if (!cfg.holdContactDetails) return null;
  if (/(\+?\d[\s-]?){10,}/.test(text)) return 'Contains a phone number';
  if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(text)) return 'Contains an email address';
  if (/(https?:\/\/|www\.)\S+/i.test(text) || /\b\S+\.(com|in|net|org|me|ly|io)(\/\S*)?\b/i.test(text)) return 'Contains a link';
  return null;
}

const THREAD_SQL = `
  SELECT t.*, su.name AS student_name, st.batch_id, b.name AS batch_name, pu.name AS parent_name
  FROM message_threads t
  JOIN students st ON st.id = t.student_id JOIN users su ON su.id = st.user_id
  LEFT JOIN batches b ON b.id = st.batch_id
  JOIN users pu ON pu.id = t.parent_user_id`;

function canAccess(user, t) {
  if (isMod(user)) return true;
  if (user.role === 'parent') return t.parent_user_id === user.id;
  if (user.role === 'coach') return coachBatchIds(user.coachId).includes(t.batch_id);
  return false;
}

function loadThread(user, id) {
  const t = db.prepare(`${THREAD_SQL} WHERE t.id = ?`).get(Number(id));
  if (!t || !canAccess(user, t)) throw new HttpError(404, 'Conversation not found');
  return t;
}

const batchCoachUserIds = (batchId) =>
  db
    .prepare('SELECT c.user_id AS id FROM batch_coaches bc JOIN coaches c ON c.id = bc.coach_id WHERE bc.batch_id = ?')
    .all(batchId ?? -1)
    .map((r) => r.id);

function coachNames(batchId) {
  return db
    .prepare('SELECT u.name FROM batch_coaches bc JOIN coaches c ON c.id = bc.coach_id JOIN users u ON u.id = c.user_id WHERE bc.batch_id = ? ORDER BY u.name')
    .all(batchId ?? -1)
    .map((r) => r.name);
}

/** Tell the other side about a message that is now visible. */
function announce(t, senderId, senderName) {
  const first = t.student_name.split(' ')[0];
  const others = senderId === t.parent_user_id ? batchCoachUserIds(t.batch_id) : [t.parent_user_id];
  notify(others.filter((id) => id !== senderId), 'message', `New message from ${senderName} about ${first}: “${t.subject}”`);
}

function visibleFilter(user) {
  // Admins see everything; others see visible messages plus their own held ones.
  if (isMod(user)) return { sql: '', args: [] };
  return { sql: "AND (m.status = 'visible' OR (m.status = 'held' AND m.sender_id = ?))", args: [user.id] };
}

function unreadFor(user, threadId) {
  const last = db.prepare('SELECT last_read_id FROM message_reads WHERE thread_id = ? AND user_id = ?').get(threadId, user.id)?.last_read_id ?? 0;
  return db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND id > ? AND sender_id <> ? AND status = 'visible'")
    .get(threadId, last, user.id).n;
}

function threadIdsFor(user) {
  if (isMod(user)) return null;
  if (user.role === 'parent') return db.prepare('SELECT id FROM message_threads WHERE parent_user_id = ?').all(user.id).map((r) => r.id);
  if (user.role === 'coach') {
    const b = coachBatchIds(user.coachId);
    return db
      .prepare(`SELECT t.id FROM message_threads t JOIN students st ON st.id = t.student_id WHERE st.batch_id IN (${b.map(() => '?').join(',') || 'NULL'})`)
      .all(...b)
      .map((r) => r.id);
  }
  return [];
}

function assertMessaging(user) {
  if (!getConfig().messaging.enabled) throw new HttpError(403, 'Messaging is turned off for this academy');
  if (!can(user, 'messages.use')) throw new HttpError(403, 'Messaging is for parents, coaches and admins');
}

/* ---------- Threads ---------- */

router.get('/threads', (req, res) => {
  assertMessaging(req.user);
  const ids = threadIdsFor(req.user);
  const where = [];
  const args = [];
  if (ids) {
    where.push(`t.id IN (${ids.map(() => '?').join(',') || 'NULL'})`);
    args.push(...ids);
  }
  if (req.query.studentId) {
    where.push('t.student_id = ?');
    args.push(Number(req.query.studentId));
  }
  if (['open', 'closed'].includes(req.query.status)) {
    where.push('t.status = ?');
    args.push(req.query.status);
  }
  const vf = visibleFilter(req.user);
  const lastMsg = db.prepare(
    `SELECT m.body, m.status, m.created_at, m.sender_id, u.name AS sender_name FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.thread_id = ? ${vf.sql} ORDER BY m.id DESC LIMIT 1`
  );
  const held = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND status = 'held'");
  const threads = db
    .prepare(`${THREAD_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.last_message_at DESC LIMIT 200`)
    .all(...args)
    .map((t) => ({
      ...t,
      coaches: coachNames(t.batch_id),
      last: lastMsg.get(t.id, ...vf.args) ?? null,
      unread: unreadFor(req.user, t.id),
      held: isMod(req.user) ? held.get(t.id).n : undefined,
    }));
  res.json({ threads });
});

router.get('/unread', (req, res) => {
  if (!getConfig().messaging.enabled || !can(req.user, 'messages.use')) return res.json({ unread: 0, held: 0 });
  const ids = threadIdsFor(req.user) ?? db.prepare('SELECT id FROM message_threads').all().map((r) => r.id);
  const unread = ids.reduce((n, id) => n + unreadFor(req.user, id), 0);
  const held = isMod(req.user) ? db.prepare("SELECT COUNT(*) AS n FROM messages WHERE status = 'held'").get().n : 0;
  res.json({ unread, held });
});

/** Children a parent can write about, or the players a coach can write about, with their coaches. */
router.get('/contacts', (req, res) => {
  assertMessaging(req.user);
  let rows = [];
  if (req.user.role === 'parent') {
    rows = db
      .prepare(
        `SELECT st.id, u.name, st.batch_id, b.name AS batch_name FROM parent_students ps JOIN students st ON st.id = ps.student_id
         JOIN users u ON u.id = st.user_id LEFT JOIN batches b ON b.id = st.batch_id WHERE ps.parent_user_id = ? ORDER BY u.name`
      )
      .all(req.user.id);
  } else if (req.user.role === 'coach') {
    const b = coachBatchIds(req.user.coachId);
    rows = db
      .prepare(
        `SELECT st.id, u.name, st.batch_id, bt.name AS batch_name FROM students st JOIN users u ON u.id = st.user_id
         JOIN batches bt ON bt.id = st.batch_id WHERE st.batch_id IN (${b.map(() => '?').join(',') || 'NULL'}) AND u.status = 'active' ORDER BY u.name`
      )
      .all(...b);
  }
  res.json({
    contacts: rows.map((r) => ({
      ...r,
      coaches: coachNames(r.batch_id),
      parents: req.user.role === 'coach' ? db.prepare(`SELECT u.id, u.name FROM parent_students ps JOIN users u ON u.id = ps.parent_user_id WHERE ps.student_id = ?`).all(r.id) : undefined,
    })),
  });
});

function rateLimit(user) {
  const since = new Date(Date.now() - 3600000).toISOString();
  if (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_at > ?').get(user.id, since).n >= MAX_PER_HOUR)
    throw new HttpError(429, 'You have sent a lot of messages in the last hour. Please try again later.');
}

function cleanBody(body) {
  const text = String(body ?? '').trim();
  if (!text) throw new HttpError(400, 'Write a message');
  if (text.length > 2000) throw new HttpError(400, 'Messages can be up to 2000 characters');
  return text;
}

/** Store one message; returns its status. */
function addMessage(user, t, body) {
  const reason = ADMINS.includes(user.role) ? null : screenMessage(body);
  const status = reason ? 'held' : 'visible';
  const at = nowIso();
  const id = Number(
    db.prepare('INSERT INTO messages (thread_id, sender_id, body, status, flag_reason, created_at) VALUES (?,?,?,?,?,?)').run(t.id, user.id, body, status, reason, at)
      .lastInsertRowid
  );
  db.prepare('UPDATE message_threads SET last_message_at = ? WHERE id = ?').run(at, t.id);
  db.prepare(
    `INSERT INTO message_reads (thread_id, user_id, last_read_id) VALUES (?,?,?)
     ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`
  ).run(t.id, user.id, id);
  return { id, status, reason };
}

function afterSend(user, t, msg) {
  if (msg.status === 'visible') return announce(t, user.id, user.name);
  const admins = db.prepare("SELECT id, role, custom_role_id FROM users WHERE role IN ('admin','super_admin') AND status = 'active'").all().filter((u) => isMod({ ...u, permissions: permissionsFor(u) })).map((r) => r.id);
  notify(admins, 'message', `A message from ${user.name} about ${t.student_name.split(' ')[0]} is waiting for review (${msg.reason.toLowerCase()}).`);
}

router.post('/threads', (req, res) => {
  assertMessaging(req.user);
  if (!['parent', 'coach'].includes(req.user.role)) throw new HttpError(403, 'Parents and coaches start conversations');
  const studentId = Number(req.body?.studentId);
  const subject = String(req.body?.subject ?? '').trim().slice(0, 120);
  const body = cleanBody(req.body?.body);
  if (!subject) throw new HttpError(400, 'Add a subject');
  rateLimit(req.user);

  const student = db.prepare('SELECT id, batch_id FROM students WHERE id = ?').get(studentId);
  let parentId;
  if (req.user.role === 'parent') {
    if (!student || !parentUserIds(studentId).includes(req.user.id)) throw new HttpError(404, 'Student not found');
    if (!batchCoachUserIds(student.batch_id).length) throw new HttpError(400, 'This player has no coach assigned yet');
    parentId = req.user.id;
  } else {
    if (!student || !coachBatchIds(req.user.coachId).includes(student.batch_id)) throw new HttpError(404, 'Student not found');
    const parents = parentUserIds(studentId);
    parentId = req.body?.parentUserId ? Number(req.body.parentUserId) : parents[0];
    if (!parentId || !parents.includes(parentId)) throw new HttpError(400, 'This player has no linked parent');
  }

  const { threadId, msg } = tx(() => {
    const at = nowIso();
    const threadId = Number(
      db.prepare('INSERT INTO message_threads (student_id, parent_user_id, subject, created_at, last_message_at) VALUES (?,?,?,?,?)').run(studentId, parentId, subject, at, at)
        .lastInsertRowid
    );
    const t = db.prepare(`${THREAD_SQL} WHERE t.id = ?`).get(threadId);
    return { threadId, msg: addMessage(req.user, t, body) };
  });
  afterSend(req.user, db.prepare(`${THREAD_SQL} WHERE t.id = ?`).get(threadId), msg);
  res.status(201).json({ id: threadId, status: msg.status, reason: msg.reason });
});

router.get('/threads/:id', (req, res) => {
  assertMessaging(req.user);
  const t = loadThread(req.user, req.params.id);
  const vf = visibleFilter(req.user);
  const admin = isMod(req.user);
  const messages = db
    .prepare(
      `SELECT m.*, u.name AS sender_name, u.role AS sender_role, mu.name AS moderated_by_name FROM messages m
       JOIN users u ON u.id = m.sender_id LEFT JOIN users mu ON mu.id = m.moderated_by
       WHERE m.thread_id = ? ${vf.sql} ORDER BY m.id`
    )
    .all(t.id, ...vf.args)
    .map((m) => (admin ? m : { ...m, moderation_note: m.sender_id === req.user.id ? m.moderation_note : null, moderated_by_name: null }));
  const lastId = messages.length ? messages[messages.length - 1].id : 0;
  if (!admin || t.parent_user_id === req.user.id) {
    db.prepare(
      `INSERT INTO message_reads (thread_id, user_id, last_read_id) VALUES (?,?,?)
       ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`
    ).run(t.id, req.user.id, lastId);
  }
  res.json({ thread: { ...t, coaches: coachNames(t.batch_id) }, messages, canModerate: admin });
});

router.post('/threads/:id/messages', (req, res) => {
  assertMessaging(req.user);
  const t = loadThread(req.user, req.params.id);
  if (t.status === 'closed') throw new HttpError(409, 'This conversation is closed. Reopen it to reply.');
  const body = cleanBody(req.body?.body);
  rateLimit(req.user);
  const msg = addMessage(req.user, t, body);
  afterSend(req.user, t, msg);
  res.status(201).json(msg);
});

router.post('/threads/:id/status', (req, res) => {
  assertMessaging(req.user);
  const t = loadThread(req.user, req.params.id);
  const status = req.body?.status;
  if (!['open', 'closed'].includes(status)) throw new HttpError(400, 'status must be open or closed');
  db.prepare('UPDATE message_threads SET status = ? WHERE id = ?').run(status, t.id);
  audit(req.user.id, 'message_thread', t.id, status === 'closed' ? 'close' : 'reopen', { status: t.status }, { status }, req.ip);
  res.json({ ok: true });
});

/* ---------- Moderation (Admins) ---------- */

router.get('/held', (req, res) => {
  if (!isMod(req.user)) throw new HttpError(403, 'Only admins moderate messages');
  const messages = db
    .prepare(
      `SELECT m.*, u.name AS sender_name, u.role AS sender_role, t.subject, t.student_id, su.name AS student_name
       FROM messages m JOIN users u ON u.id = m.sender_id JOIN message_threads t ON t.id = m.thread_id
       JOIN students st ON st.id = t.student_id JOIN users su ON su.id = st.user_id
       WHERE m.status = 'held' ORDER BY m.id`
    )
    .all();
  res.json({ messages });
});

router.post('/:messageId/moderate', (req, res) => {
  if (!isMod(req.user)) throw new HttpError(403, 'Only admins moderate messages');
  const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(req.params.messageId));
  if (!m) throw new HttpError(404, 'Message not found');
  const action = req.body?.action;
  const note = req.body?.note?.toString().trim().slice(0, 300) || null;
  if (!['release', 'hide'].includes(action)) throw new HttpError(400, 'action must be release or hide');
  if (action === 'release' && m.status !== 'held') throw new HttpError(409, 'Only held messages can be released');
  if (action === 'hide' && m.status === 'hidden') throw new HttpError(409, 'This message is already hidden');
  if (action === 'hide' && !note) throw new HttpError(400, 'Say why the message is hidden');
  const status = action === 'release' ? 'visible' : 'hidden';
  db.prepare('UPDATE messages SET status = ?, moderated_by = ?, moderated_at = ?, moderation_note = ? WHERE id = ?').run(status, req.user.id, nowIso(), note, m.id);
  audit(req.user.id, 'message', m.id, `moderate_${action}`, { status: m.status }, { status, note }, req.ip);

  const t = db.prepare(`${THREAD_SQL} WHERE t.id = ?`).get(m.thread_id);
  const sender = db.prepare('SELECT id, name FROM users WHERE id = ?').get(m.sender_id);
  if (action === 'release') announce(t, sender.id, sender.name);
  else
    notify(
      [sender.id],
      'message',
      `Your message about ${t.student_name.split(' ')[0]} was ${m.status === 'held' ? 'not delivered' : 'removed by a moderator'}: ${note}`
    );
  res.json({ ok: true, status });
});

export default router;
