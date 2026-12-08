import { db, nowIso } from './db.js';
import { getConfig } from './config.js';
import { notify } from './notify.js';
import { parentUserIds } from './access.js';

/** Present or Late depending on check-in time vs session start + grace (FR-L14). */
export function statusForCheckIn(session, at = new Date(), cfg = getConfig()) {
  if (!session.start_time) return 'present';
  const start = new Date(`${session.date}T${session.start_time}:00`).getTime();
  return at.getTime() > start + cfg.lateGraceMinutes * 60000 ? 'late' : 'present';
}

/** Approved leave request covering this student on this date, if any (FR-L23). */
export function approvedLeave(studentId, date) {
  return db
    .prepare(
      `SELECT id, reason FROM leave_requests WHERE student_id = ? AND status = 'approved' AND ? BETWEEN from_date AND to_date LIMIT 1`
    )
    .get(studentId, date);
}

/** Record a check-in from face recognition. Returns null if the student is already marked (FR-L16). */
export function recordCheckIn(session, studentId, { method, confidence, deviceId, userId, at }) {
  const existing = db.prepare('SELECT status FROM attendance WHERE session_id = ? AND student_id = ?').get(session.id, studentId);
  if (existing) return null;
  // `at` is the capture time for scans that were queued offline (FR-L18), so lateness is judged fairly.
  const now = at ? new Date(at) : new Date();
  const status = statusForCheckIn(session, now);
  db.prepare(
    `INSERT INTO attendance (session_id, student_id, status, method, marked_by, marked_at, confidence, device_id, check_in_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(session.id, studentId, status, method, userId, nowIso(), confidence ?? null, deviceId ?? null, now.toISOString());
  const name = db.prepare('SELECT u.name FROM students s JOIN users u ON u.id = s.user_id WHERE s.id = ?').get(studentId)?.name ?? 'Your child';
  const time = now.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  notify(parentUserIds(studentId), 'checkin', `${name.split(' ')[0]} checked in at ${time} for ${session.batch_name}${status === 'late' ? ' (late)' : ''}.`);
  return status;
}

/**
 * Check-out (FR-L15): records when a checked-in student left, giving practice duration.
 * Returns { minutes } or { error: 'not_checked_in' | 'already_out' | 'too_soon' }.
 */
export function recordCheckOut(session, studentId, at = new Date()) {
  const a = db.prepare('SELECT status, check_in_at, marked_at, check_out_at FROM attendance WHERE session_id = ? AND student_id = ?').get(session.id, studentId);
  if (!a || !['present', 'late'].includes(a.status)) return { error: 'not_checked_in' };
  if (a.check_out_at) return { error: 'already_out', minutes: practiceMinutes(a) };
  const inAt = a.check_in_at ?? (session.start_time ? new Date(`${session.date}T${session.start_time}:00`).toISOString() : a.marked_at);
  // Guard against a double scan straight after check-in being taken as a check-out.
  if (new Date(at).getTime() - Date.parse(inAt) < 5 * 60000) return { error: 'too_soon' };
  db.prepare('UPDATE attendance SET check_out_at = ? WHERE session_id = ? AND student_id = ?').run(new Date(at).toISOString(), session.id, studentId);
  return { minutes: practiceMinutes({ check_in_at: inAt, check_out_at: new Date(at).toISOString() }) };
}

export function practiceMinutes(a) {
  if (!a?.check_in_at || !a?.check_out_at) return null;
  return Math.max(0, Math.round((Date.parse(a.check_out_at) - Date.parse(a.check_in_at)) / 60000));
}

/** FR-L26: alert coaches and admins when a student misses N sessions in a row. */
export function checkConsecutiveAbsences(studentId, batchId) {
  const cfg = getConfig();
  const n = cfg.absenceAlert.consecutive;
  const recent = db
    .prepare(
      `SELECT a.status FROM attendance a JOIN sessions s ON s.id = a.session_id
       WHERE a.student_id = ? AND a.status IN ('present','late','absent')
       ORDER BY s.date DESC, s.start_time DESC LIMIT ?`
    )
    .all(studentId, n);
  if (recent.length < n || !recent.every((r) => r.status === 'absent')) return;

  const name = db.prepare('SELECT u.name FROM students s JOIN users u ON u.id = s.user_id WHERE s.id = ?').get(studentId)?.name;
  const recipients = [
    ...db.prepare('SELECT c.user_id AS id FROM batch_coaches bc JOIN coaches c ON c.id = bc.coach_id WHERE bc.batch_id = ?').all(batchId),
    ...db.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'active'").all(),
  ].map((r) => r.id);
  notify(recipients, 'attendance_alert', `${name} has missed ${n} sessions in a row.`);
}
