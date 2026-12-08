import { db } from '../db.js';
import { getConfig } from '../config.js';
import { visibleStudentIds, coachBatchIds, visibleBatchIds, effectiveBranchId } from '../access.js';
import { academySnapshot, rank, attendanceStats } from '../scoring/engine.js';
import { avg, completionRate, effectiveness } from '../routes/dashboards.js';
import { HttpError, today, addDays, round1, prettyDate } from '../util.js';
import { coachCalibration } from '../scoring/calibration.js';
import { branchBatchIds } from '../routes/branches.js';

/**
 * Report catalogue (BRD §10, R02–R15). Each report returns a plain table
 * ({ title, subtitle, columns, rows }) so one renderer serves screen, Excel and PDF.
 */

const STAFF = ['admin', 'manager', 'super_admin'];
const ALL_STAFF = ['coach', ...STAFF];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const col = (key, label, type = 'text') => ({ key, label, type });
const pctCol = (key, label) => col(key, label, 'pct');
const numCol = (key, label) => col(key, label, 'num');
const in_ = (ids) => ids.map(() => '?').join(',') || 'NULL';

/** Batches the user may report on, narrowed by an optional batch filter. */
function scopeBatches(user, batchId, branchId) {
  let ids = user.role === 'coach' ? coachBatchIds(user.coachId) : (visibleBatchIds(user) ?? db.prepare('SELECT id FROM batches').all().map((b) => b.id));
  const inBranch = branchBatchIds(effectiveBranchId(user, branchId));
  if (inBranch) ids = ids.filter((id) => inBranch.includes(id));
  if (batchId) {
    if (!ids.includes(batchId)) throw new HttpError(404, 'Batch not found');
    ids = [batchId];
  }
  return ids;
}

function snapshot(user, batchIds, cfg) {
  const visible = visibleStudentIds(user);
  return academySnapshot({ cfg, studentIds: visible }).filter((e) => batchIds.includes(e.batch_id));
}

const batchNames = (ids) =>
  db.prepare(`SELECT id, name, age_group FROM batches WHERE id IN (${in_(ids)}) ORDER BY name`).all(...ids);

const studentRow = (e) => ({
  name: e.name,
  batch: e.batch_name,
  age_group: e.age_group,
  role: e.playing_role,
  overall: e.scores.overall,
  batting: e.scores.batting,
  bowling: e.scores.bowling,
  fielding: e.scores.fielding,
  discipline: e.scores.discipline,
  attendance: e.scores.attendancePct,
  improvement: e.improvement,
});
const studentCols = [
  col('name', 'Player'),
  col('batch', 'Batch'),
  col('age_group', 'Age group'),
  col('role', 'Role'),
  pctCol('overall', 'Overall'),
  pctCol('batting', 'Batting'),
  pctCol('bowling', 'Bowling'),
  pctCol('fielding', 'Fielding'),
  pctCol('discipline', 'Discipline'),
  pctCol('attendance', 'Attendance'),
  col('improvement', 'Change', 'delta'),
];

export const REPORTS = [
  {
    id: 'daily-practice',
    code: 'R02',
    title: 'Daily practice report',
    description: 'Every session on a day: turnout, evaluations and average score.',
    roles: ALL_STAFF,
    filters: ['date', 'batch'],
    run({ user, batchIds, date }) {
      const rows = db
        .prepare(
          `SELECT s.id, s.start_time, s.end_time, s.disciplines, b.name AS batch,
             (SELECT COUNT(*) FROM students st WHERE st.batch_id = s.batch_id) AS roster,
             (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id AND a.status IN ('present','late')) AS attended,
             (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id AND a.status = 'late') AS late,
             (SELECT COUNT(*) FROM evaluations e WHERE e.session_id = s.id) AS evaluations,
             (SELECT AVG(e.score) FROM evaluations e WHERE e.session_id = s.id) AS avg_score,
             (SELECT GROUP_CONCAT(u.name, ', ') FROM batch_coaches bc JOIN coaches c ON c.id = bc.coach_id JOIN users u ON u.id = c.user_id WHERE bc.batch_id = s.batch_id) AS coaches
           FROM sessions s JOIN batches b ON b.id = s.batch_id
           WHERE s.date = ? AND s.batch_id IN (${in_(batchIds)}) ORDER BY s.start_time, b.name`
        )
        .all(date, ...batchIds)
        .map((r) => ({
          ...r,
          time: `${r.start_time}–${r.end_time}`,
          disciplines: r.disciplines.split(',').join(', '),
          avg_score: round1(r.avg_score),
        }));
      return {
        subtitle: prettyDate(date),
        columns: [
          col('time', 'Time'),
          col('batch', 'Batch'),
          col('coaches', 'Coaches'),
          col('disciplines', 'Focus'),
          numCol('roster', 'Roster'),
          numCol('attended', 'Attended'),
          numCol('late', 'Late'),
          numCol('evaluations', 'Evaluations'),
          pctCol('avg_score', 'Avg score'),
        ],
        rows,
      };
    },
  },
  {
    id: 'monthly-activity',
    code: 'R03',
    title: 'Monthly activity report',
    description: 'Sessions, attendance, evaluations and videos per batch.',
    roles: STAFF,
    filters: ['range', 'batch'],
    run({ batchIds, from, to }) {
      const rows = batchNames(batchIds).map((b) => {
        const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE batch_id = ? AND date BETWEEN ? AND ?').get(b.id, from, to).n;
        const att = attendanceStats(
          db.prepare('SELECT a.status FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE s.batch_id = ? AND s.date BETWEEN ? AND ?').all(b.id, from, to)
        );
        const ev = db
          .prepare('SELECT COUNT(*) AS n, AVG(e.score) AS avg FROM evaluations e JOIN sessions s ON s.id = e.session_id WHERE s.batch_id = ? AND s.date BETWEEN ? AND ?')
          .get(b.id, from, to);
        const videos = db
          .prepare('SELECT COUNT(*) AS n FROM videos v JOIN students st ON st.id = v.student_id WHERE st.batch_id = ? AND substr(v.created_at,1,10) BETWEEN ? AND ?')
          .get(b.id, from, to).n;
        return {
          batch: b.name,
          sessions,
          attended: att.attended,
          attendance: round1(att.attendancePct),
          evaluations: ev.n,
          avg_score: round1(ev.avg),
          completion: completionRate([b.id], from, to),
          videos,
        };
      });
      return {
        columns: [
          col('batch', 'Batch'),
          numCol('sessions', 'Sessions'),
          numCol('attended', 'Check-ins'),
          pctCol('attendance', 'Attendance'),
          numCol('evaluations', 'Evaluations'),
          pctCol('avg_score', 'Avg score'),
          pctCol('completion', 'Eval. completion'),
          numCol('videos', 'Videos'),
        ],
        rows,
      };
    },
  },
  {
    id: 'most-improved',
    code: 'R05',
    title: 'Most improved players',
    description: `Change in overall score against the previous window.`,
    roles: ALL_STAFF,
    filters: ['batch'],
    run({ user, batchIds, cfg }) {
      const rows = rank(snapshot(user, batchIds, cfg), 'improvement').map((e) => ({ rank: e.rank, ...studentRow(e), previous: e.previousOverall }));
      return {
        subtitle: `Last ${cfg.windowDays} days vs the ${cfg.windowDays} days before`,
        columns: [numCol('rank', '#'), col('name', 'Player'), col('batch', 'Batch'), pctCol('previous', 'Before'), pctCol('overall', 'Now'), col('improvement', 'Change', 'delta')],
        rows,
      };
    },
  },
  {
    id: 'needs-attention',
    code: 'R06',
    title: 'Players needing attention',
    description: 'Low scores, declining form or poor attendance.',
    roles: ALL_STAFF,
    filters: ['batch'],
    run({ user, batchIds, cfg }) {
      const rows = snapshot(user, batchIds, cfg)
        .filter((e) => e.attention.length)
        .map((e) => ({ ...studentRow(e), reasons: e.attention.join('; ') }));
      return {
        columns: [col('name', 'Player'), col('batch', 'Batch'), pctCol('overall', 'Overall'), pctCol('attendance', 'Attendance'), col('improvement', 'Change', 'delta'), col('reasons', 'Why')],
        rows,
      };
    },
  },
  {
    id: 'batch-comparison',
    code: 'R07',
    title: 'Batch comparison',
    description: 'Average scores and attendance side by side.',
    roles: ALL_STAFF,
    filters: ['batch'],
    run({ user, batchIds, cfg }) {
      const entries = snapshot(user, batchIds, cfg);
      const rows = batchNames(batchIds).map((b) => {
        const list = entries.filter((e) => e.batch_id === b.id);
        return {
          batch: b.name,
          age_group: b.age_group,
          players: list.length,
          overall: avg(list.map((e) => e.scores.overall)),
          batting: avg(list.map((e) => e.scores.batting)),
          bowling: avg(list.map((e) => e.scores.bowling)),
          fielding: avg(list.map((e) => e.scores.fielding)),
          discipline: avg(list.map((e) => e.scores.discipline)),
          attendance: avg(list.map((e) => e.scores.attendancePct)),
          improvement: avg(list.map((e) => e.improvement)),
        };
      });
      return {
        columns: [
          col('batch', 'Batch'),
          col('age_group', 'Age group'),
          numCol('players', 'Players'),
          pctCol('overall', 'Overall'),
          pctCol('batting', 'Batting'),
          pctCol('bowling', 'Bowling'),
          pctCol('fielding', 'Fielding'),
          pctCol('discipline', 'Discipline'),
          pctCol('attendance', 'Attendance'),
          col('improvement', 'Change', 'delta'),
        ],
        rows,
      };
    },
  },
  {
    id: 'coach-effectiveness',
    code: 'R08',
    title: 'Coach effectiveness',
    description: 'Player progress and evaluation discipline per coach.',
    roles: STAFF,
    filters: [],
    run({ cfg }) {
      const asOf = today();
      const from = addDays(asOf, -(cfg.windowDays - 1));
      const entries = academySnapshot({ cfg });
      const rows = db
        .prepare("SELECT c.id, u.name, c.specialization FROM coaches c JOIN users u ON u.id = c.user_id WHERE u.status = 'active' ORDER BY u.name")
        .all()
        .map((c) => {
          const ids = coachBatchIds(c.id);
          const e = effectiveness(entries.filter((x) => ids.includes(x.batch_id)), completionRate(ids, from, asOf));
          return { coach: c.name, specialization: c.specialization, batches: batchNames(ids).map((b) => b.name).join(', '), ...e };
        });
      return {
        columns: [
          col('coach', 'Coach'),
          col('specialization', 'Speciality'),
          col('batches', 'Batches'),
          numCol('students', 'Players'),
          pctCol('avgOverall', 'Avg overall'),
          col('avgImprovement', 'Avg change', 'delta'),
          pctCol('improvedPct', 'Players improving'),
          pctCol('evaluationCompletion', 'Eval. completion'),
        ],
        rows,
      };
    },
  },
  {
    id: 'attendance',
    code: 'R09',
    title: 'Attendance report',
    description: 'Present, late, absent and leave per player.',
    roles: ALL_STAFF,
    filters: ['range', 'batch'],
    run({ user, batchIds, from, to }) {
      const visible = visibleStudentIds(user);
      const rows = db
        .prepare(
          `SELECT st.id, u.name, b.name AS batch FROM students st JOIN users u ON u.id = st.user_id JOIN batches b ON b.id = st.batch_id
           WHERE u.status = 'active' AND st.batch_id IN (${in_(batchIds)}) ORDER BY b.name, u.name`
        )
        .all(...batchIds)
        .filter((s) => !visible || visible.includes(s.id))
        .map((s) => {
          const a = attendanceStats(
            db.prepare('SELECT a.status FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE a.student_id = ? AND s.date BETWEEN ? AND ?').all(s.id, from, to)
          );
          return { name: s.name, batch: s.batch, present: a.present, late: a.late, absent: a.absent, excused: a.excused, leave: a.leave, attendance: round1(a.attendancePct), punctuality: round1(a.punctualityPct) };
        });
      return {
        columns: [
          col('name', 'Player'),
          col('batch', 'Batch'),
          numCol('present', 'Present'),
          numCol('late', 'Late'),
          numCol('absent', 'Absent'),
          numCol('excused', 'Excused'),
          numCol('leave', 'Leave'),
          pctCol('attendance', 'Attendance'),
          pctCol('punctuality', 'On time'),
        ],
        rows,
      };
    },
  },
  {
    id: 'evaluation-completion',
    code: 'R11',
    title: 'Evaluation completion',
    description: 'Sessions where attending players still need ratings.',
    roles: ALL_STAFF,
    filters: ['range', 'batch'],
    run({ batchIds, from, to }) {
      const rows = db
        .prepare(
          `SELECT s.date, s.start_time, s.disciplines, b.name AS batch,
             (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id AND a.status IN ('present','late')) AS attended,
             (SELECT COUNT(*) FROM evaluations e WHERE e.session_id = s.id) AS done
           FROM sessions s JOIN batches b ON b.id = s.batch_id
           WHERE s.batch_id IN (${in_(batchIds)}) AND s.date BETWEEN ? AND ? AND s.date <= ? ORDER BY s.date DESC, s.start_time`
        )
        .all(...batchIds, from, to, today())
        .map((s) => {
          const expected = s.attended * s.disciplines.split(',').length;
          return {
            date: s.date,
            time: s.start_time,
            batch: s.batch,
            disciplines: s.disciplines.split(',').join(', '),
            expected,
            done: s.done,
            completion: expected ? round1(Math.min(100, (s.done / expected) * 100)) : null,
          };
        });
      return {
        columns: [col('date', 'Date', 'date'), col('time', 'Time'), col('batch', 'Batch'), col('disciplines', 'Focus'), numCol('expected', 'Expected'), numCol('done', 'Done'), pctCol('completion', 'Completion')],
        rows,
      };
    },
  },
  {
    id: 'talent-shortlist',
    code: 'R12',
    title: 'Talent shortlist',
    description: 'Ranking-eligible players at or above a score, for selection trials.',
    roles: ALL_STAFF,
    filters: ['batch', 'minScore'],
    run({ user, batchIds, cfg, minScore }) {
      const rows = rank(snapshot(user, batchIds, cfg), 'overall')
        .filter((e) => e.value >= minScore)
        .map((e) => ({ rank: e.rank, ...studentRow(e), sessions: e.scores.evaluatedSessions }));
      return {
        subtitle: `Overall ${minScore}% and above, at least ${cfg.minSessionsForRanking} evaluated sessions`,
        columns: [numCol('rank', '#'), ...studentCols.slice(0, 10), numCol('sessions', 'Sessions')],
        rows,
      };
    },
  },
  {
    id: 'daily-attendance',
    code: 'R13',
    title: 'Daily attendance by batch',
    description: 'Check-ins per day with how they were recorded (face, manual, leave).',
    roles: ALL_STAFF,
    filters: ['range', 'batch'],
    run({ batchIds, from, to }) {
      const rows = db
        .prepare(
          `SELECT s.date, b.name AS batch,
             SUM(a.status = 'present') AS present, SUM(a.status = 'late') AS late, SUM(a.status = 'absent') AS absent,
             SUM(a.status IN ('excused','leave')) AS excused,
             SUM(a.method LIKE 'face%' OR a.method IN ('group_face','kiosk')) AS face, SUM(a.method = 'manual' OR a.method IS NULL) AS manual
           FROM sessions s JOIN batches b ON b.id = s.batch_id JOIN attendance a ON a.session_id = s.id
           WHERE s.batch_id IN (${in_(batchIds)}) AND s.date BETWEEN ? AND ?
           GROUP BY s.date, b.id ORDER BY s.date DESC, b.name`
        )
        .all(...batchIds, from, to)
        .map((r) => {
          const counted = r.present + r.late + r.absent;
          return { ...r, attendance: counted ? round1(((r.present + r.late) / counted) * 100) : null };
        });
      return {
        columns: [
          col('date', 'Date', 'date'),
          col('batch', 'Batch'),
          numCol('present', 'Present'),
          numCol('late', 'Late'),
          numCol('absent', 'Absent'),
          numCol('excused', 'Excused/leave'),
          pctCol('attendance', 'Attendance'),
          numCol('face', 'By face'),
          numCol('manual', 'Manual'),
        ],
        rows,
      };
    },
  },
  {
    id: 'chronic-absentees',
    code: 'R14',
    title: 'Chronic absentees',
    description: 'Players below the attendance alert threshold.',
    roles: ALL_STAFF,
    filters: ['range', 'batch'],
    run(ctx) {
      const base = REPORTS.find((r) => r.id === 'attendance').run(ctx);
      const limit = ctx.cfg.absenceAlert.belowPct;
      return {
        ...base,
        subtitle: `Attendance below ${limit}%`,
        rows: base.rows.filter((r) => r.attendance != null && r.attendance < limit).sort((a, b) => a.attendance - b.attendance),
      };
    },
  },
  {
    id: 'face-health',
    code: 'R15',
    title: 'Face recognition health',
    description: 'Consent, enrolment and scan outcomes per batch.',
    roles: STAFF,
    filters: ['range', 'batch'],
    run({ batchIds, from, to }) {
      const rows = batchNames(batchIds).map((b) => {
        const one = (sql, ...a) => db.prepare(sql).get(b.id, ...a).n;
        const roster = one("SELECT COUNT(*) AS n FROM students st JOIN users u ON u.id = st.user_id WHERE st.batch_id = ? AND u.status = 'active'");
        const consented = one(
          `SELECT COUNT(*) AS n FROM students st WHERE st.batch_id = ? AND (
             SELECT action FROM biometric_consents bc WHERE bc.student_id = st.id ORDER BY bc.id DESC LIMIT 1) = 'given'`
        );
        const enrolled = one('SELECT COUNT(*) AS n FROM face_templates ft JOIN students st ON st.id = ft.student_id WHERE st.batch_id = ?');
        const scans = db
          .prepare(
            `SELECT outcome, COUNT(*) AS n FROM face_scan_log l JOIN sessions s ON s.id = l.session_id
             WHERE s.batch_id = ? AND s.date BETWEEN ? AND ? GROUP BY outcome`
          )
          .all(b.id, from, to);
        const n = (o) => scans.find((s) => s.outcome === o)?.n ?? 0;
        const total = scans.reduce((s, x) => s + x.n, 0);
        return {
          batch: b.name,
          roster,
          consented,
          enrolled,
          scans: total,
          auto: n('auto'),
          confirmed: n('confirmed'),
          not_recognized: n('not_recognized'),
          liveness_failed: n('liveness_failed'),
          auto_rate: total ? round1((n('auto') / total) * 100) : null,
        };
      });
      return {
        columns: [
          col('batch', 'Batch'),
          numCol('roster', 'Players'),
          numCol('consented', 'Consented'),
          numCol('enrolled', 'Enrolled'),
          numCol('scans', 'Scans'),
          numCol('auto', 'Auto-matched'),
          numCol('confirmed', 'Coach confirmed'),
          numCol('not_recognized', 'Not recognised'),
          numCol('liveness_failed', 'Liveness failed'),
          pctCol('auto_rate', 'Auto rate'),
        ],
        rows,
      };
    },
  },
  {
    id: 'coach-calibration',
    code: 'R16',
    title: 'Coach rating calibration',
    description: 'Is any coach rating noticeably more generously or strictly than colleagues? (§8.7)',
    roles: STAFF,
    filters: [],
    run({ cfg, batchIds }) {
      const c = coachCalibration({ cfg, batchIds });
      const FLAG = { ok: 'In line', lenient: 'Lenient', strict: 'Strict', insufficient: 'Too few ratings' };
      return {
        subtitle: `Last ${c.windowDays} days · academy mean ${c.academyMean ?? '–'}% · flag at ±${c.flagPoints} points`,
        columns: [
          col('name', 'Coach'),
          numCol('evaluations', 'Evaluations'),
          pctCol('mean', 'Mean score'),
          { key: 'offset', label: 'Offset (pts)', type: 'delta' },
          col('method', 'Basis'),
          numCol('spread', 'Spread (SD)'),
          col('flag', 'Calibration'),
        ],
        rows: c.coaches.map((x) => ({
          ...x,
          method: x.method === 'paired' ? `Same players (${x.pairedEvaluations})` : 'Academy mean',
          flag: FLAG[x.flag] + (x.compressed ? ' · narrow range' : ''),
        })),
      };
    },
  },
  {
    id: 'players',
    code: 'EXP',
    title: 'Player scores export',
    description: 'Every player with current rolling scores.',
    roles: ALL_STAFF,
    filters: ['batch'],
    run({ user, batchIds, cfg }) {
      return { subtitle: `Rolling ${cfg.windowDays}-day scores`, columns: studentCols, rows: snapshot(user, batchIds, cfg).map(studentRow) };
    },
  },
];

export function catalogueFor(user) {
  return REPORTS.filter((r) => r.roles.includes(user.role)).map(({ id, code, title, description, filters }) => ({ id, code, title, description, filters }));
}

/** Run a report for a user with query-string filters. Throws 404 for unknown or forbidden reports. */
export function runReport(id, user, query = {}) {
  const report = REPORTS.find((r) => r.id === id);
  if (!report || !report.roles.includes(user.role)) throw new HttpError(404, 'Report not found');
  const cfg = getConfig();
  const t = today();
  const date = DATE.test(query.date ?? '') ? query.date : t;
  const to = DATE.test(query.to ?? '') ? query.to : t;
  const from = DATE.test(query.from ?? '') ? query.from : `${to.slice(0, 8)}01`;
  if (from > to) throw new HttpError(400, 'The start date is after the end date');
  const batchId = query.batchId ? Number(query.batchId) : null;
  const minScore = Number.isFinite(Number(query.minScore)) && query.minScore !== '' && query.minScore != null ? Number(query.minScore) : 75;
  const branchId = effectiveBranchId(user, query.branchId);
  const batchIds = scopeBatches(user, batchId, branchId);

  const out = report.run({ user, cfg, batchIds, date, from, to, minScore });
  const filterText = [];
  if (report.filters.includes('range')) filterText.push(`${prettyDate(from)} – ${prettyDate(to)}`);
  if (batchId) filterText.push(batchNames([batchId])[0]?.name);
  else if (branchId) filterText.push(db.prepare('SELECT name FROM branches WHERE id = ?').get(branchId)?.name);
  return {
    id: report.id,
    code: report.code,
    title: report.title,
    subtitle: [out.subtitle, ...filterText].filter(Boolean).join(' · '),
    generatedAt: new Date().toISOString(),
    columns: out.columns,
    rows: out.rows,
  };
}
