import { db, nowIso } from './db.js';
import { getConfig } from './config.js';
import { notify } from './notify.js';
import { coachBatchIds, parentUserIds } from './access.js';
import { attendanceStats } from './scoring/engine.js';
import { buildReportCard } from './reports/reportCard.js';
import { pendingEvaluations } from './routes/dashboards.js';
import { deleteTemplate, notifyTemplateDeleted } from './routes/face.js';
import { createBackup, pruneBackups } from './backup.js';
import { fmtDate, addDays, previousMonth } from './util.js';

/**
 * Scheduled jobs (Module J, §10.3, FR-L26, NFR-20). Each run is keyed in job_runs so
 * restarts and the 10-minute tick never repeat work.
 */

function once(job, key, fn) {
  const claimed = db.prepare('INSERT INTO job_runs (job, run_key, ran_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(job, key, nowIso());
  if (!claimed.changes) return false;
  try {
    fn();
    return true;
  } catch (err) {
    db.prepare('DELETE FROM job_runs WHERE job = ? AND run_key = ?').run(job, key); // retry next tick
    console.error(`[jobs] ${job} ${key} failed`, err);
    return false;
  }
}

const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Monthly report cards, generated on the configured day for the previous month (FR-E09). */
export function monthlyReportCards(now = new Date()) {
  const cfg = getConfig();
  if (now.getDate() < cfg.notifications.monthlyReportDay) return;
  const { from, to, period } = previousMonth(fmtDate(now));
  once('report_cards', period, () => {
    const students = db
      .prepare("SELECT st.id, st.user_id, u.name FROM students st JOIN users u ON u.id = st.user_id WHERE u.status = 'active'")
      .all();
    const insert = db.prepare(
      `INSERT INTO report_cards (student_id, period, from_date, to_date, overall, created_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(student_id, period) DO NOTHING`
    );
    const monthName = `${MONTH[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;
    for (const s of students) {
      const card = buildReportCard(s.id, from, to);
      if (!card.evaluations && !card.attendance.attended) continue; // nothing happened that month
      if (!insert.run(s.id, period, from, to, card.scores.overall, nowIso()).changes) continue;
      const first = s.name.split(' ')[0];
      notify([s.user_id], 'report', `Your ${monthName} report card is ready.`);
      notify(parentUserIds(s.id), 'report', `${first}'s ${monthName} report card is ready.`);
    }
  });
}

/** Evening reminder to coaches with sessions still waiting for evaluation (FR-J04). */
export function evaluationReminders(now = new Date()) {
  const cfg = getConfig();
  if (now.getHours() < cfg.notifications.evaluationReminderHour) return;
  const day = fmtDate(now);
  once('eval_reminders', day, () => {
    const coaches = db.prepare("SELECT c.id, c.user_id FROM coaches c JOIN users u ON u.id = c.user_id WHERE u.status = 'active'").all();
    for (const c of coaches) {
      const pending = pendingEvaluations(coachBatchIds(c.id), addDays(day, -2), day);
      if (!pending.length) continue;
      const todayCount = pending.filter((p) => p.date === day).length;
      notify(
        [c.user_id],
        'reminder',
        `${pending.length} session${pending.length === 1 ? '' : 's'} still need attendance or ratings` +
          `${todayCount ? ` (${todayCount} from today)` : ''}. Quick-fill takes under a minute per player.`
      );
    }
  });
}

/** Weekly low-attendance digest for coaches and admins (FR-L26). Runs on Mondays. */
export function weeklyAttendanceAlerts(now = new Date()) {
  if (now.getDay() !== 1) return;
  const cfg = getConfig();
  const day = fmtDate(now);
  once('attendance_weekly', day, () => {
    const from = addDays(day, -29);
    const batches = db.prepare('SELECT id, name FROM batches').all();
    const admins = db.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'active'").all().map((r) => r.id);
    const statuses = db.prepare(
      'SELECT a.status FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE a.student_id = ? AND s.date BETWEEN ? AND ?'
    );
    for (const b of batches) {
      const low = db
        .prepare("SELECT st.id, u.name FROM students st JOIN users u ON u.id = st.user_id WHERE st.batch_id = ? AND u.status = 'active'")
        .all(b.id)
        .map((s) => ({ ...s, ...attendanceStats(statuses.all(s.id, from, day)) }))
        .filter((s) => s.attended + s.absent >= 4 && s.attendancePct < cfg.absenceAlert.belowPct);
      if (!low.length) continue;
      const coaches = db
        .prepare('SELECT c.user_id AS id FROM batch_coaches bc JOIN coaches c ON c.id = bc.coach_id WHERE bc.batch_id = ?')
        .all(b.id)
        .map((r) => r.id);
      const names = low.map((s) => `${s.name} (${Math.round(s.attendancePct)}%)`).join(', ');
      notify([...coaches, ...admins], 'attendance_alert', `${b.name}: ${low.length} below ${cfg.absenceAlert.belowPct}% attendance in the last 30 days: ${names}.`);
    }
  });
}

/** NFR-20 retention: delete templates of inactive students, withdrawn/missing consent, or long-unused templates. */
export function faceRetention(now = new Date()) {
  const cfg = getConfig();
  const day = fmtDate(now);
  once('face_retention', day, () => {
    const cutoff = new Date(now.getTime() - cfg.face.inactivityDeleteDays * 86400000).toISOString();
    const rows = db
      .prepare(
        `SELECT ft.student_id, u.status AS user_status, COALESCE(ft.last_matched_at, ft.enrolled_at) AS last_used,
           (SELECT action FROM biometric_consents bc WHERE bc.student_id = ft.student_id ORDER BY bc.id DESC LIMIT 1) AS consent
         FROM face_templates ft JOIN students st ON st.id = ft.student_id JOIN users u ON u.id = st.user_id`
      )
      .all();
    for (const r of rows) {
      const reason =
        r.user_status !== 'active'
          ? 'student no longer active'
          : r.consent !== 'given'
            ? 'consent not on file'
            : r.last_used < cutoff
              ? `not used for ${cfg.face.inactivityDeleteDays} days`
              : null;
      if (reason && deleteTemplate(r.student_id, null, `retention: ${reason}`)) notifyTemplateDeleted(r.student_id, reason);
    }
  });
}

/** Daily database backup (NFR-15: RPO ≤ 24 h), then old ones are pruned. */
export function dailyBackup(now = new Date()) {
  const cfg = getConfig();
  if (now.getHours() < cfg.backup.hour) return;
  once('backup', fmtDate(now), () => {
    createBackup('daily');
    pruneBackups(cfg.backup.keep);
  });
}

export function runJobs(now = new Date()) {
  for (const job of [dailyBackup, faceRetention, monthlyReportCards, evaluationReminders, weeklyAttendanceAlerts]) {
    try {
      job(now);
    } catch (err) {
      console.error(`[jobs] ${job.name} crashed`, err);
    }
  }
}

export function startJobs({ everyMs = 10 * 60 * 1000 } = {}) {
  setTimeout(() => runJobs(), 5000).unref();
  setInterval(() => runJobs(), everyMs).unref();
}
