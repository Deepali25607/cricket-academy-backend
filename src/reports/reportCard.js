import { db } from '../db.js';
import { getConfig } from '../config.js';
import { studentScores, attendanceStats, DISCIPLINES } from '../scoring/engine.js';
import { addDays, daysBetween, round1, parseJson, prettyDate } from '../util.js';
import { pdfBuffer, pdfHeader } from './render.js';

const INK = '#0b1220';
const MUTED = '#64748b';
const LIME = '#84cc16';
const CAT_COLOR = { overall: '#0b1220', batting: '#f59e0b', bowling: '#3b82f6', fielding: '#10b981', discipline: '#a855f7' };
const ROLE = { batsman: 'Batter', bowler: 'Bowler', 'all-rounder': 'All-rounder', 'wicket-keeper': 'Wicket-keeper' };

/** Data for a report card covering [from, to] (FR-E09, BRD §10.3 R01). */
export function buildReportCard(studentId, from, to) {
  const cfg = getConfig();
  const student = db
    .prepare(
      `SELECT st.*, u.name, b.name AS batch_name FROM students st JOIN users u ON u.id = st.user_id
       LEFT JOIN batches b ON b.id = st.batch_id WHERE st.id = ?`
    )
    .get(studentId);
  if (!student) return null;
  const days = daysBetween(from, to) + 1;
  const scores = studentScores(studentId, { asOf: to, cfg, windowDays: days, student });
  const previous = studentScores(studentId, { asOf: addDays(from, -1), cfg, windowDays: days, student });

  const att = attendanceStats(
    db.prepare('SELECT a.status FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE a.student_id = ? AND s.date BETWEEN ? AND ?').all(studentId, from, to)
  );
  const evals = db
    .prepare(
      `SELECT e.*, s.date, u.name AS coach_name FROM evaluations e JOIN sessions s ON s.id = e.session_id
       LEFT JOIN users u ON u.id = e.coach_user_id WHERE e.student_id = ? AND s.date BETWEEN ? AND ? ORDER BY s.date DESC`
    )
    .all(studentId, from, to);

  const tally = (field) => {
    const m = new Map();
    for (const e of evals) for (const t of parseJson(e[field], [])) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([label, n]) => ({ label, n }));
  };

  const params = db
    .prepare(
      `SELECT tp.name, e.discipline, AVG(r.rating * 100.0 / t.rating_max) AS pct FROM evaluation_ratings r
       JOIN evaluations e ON e.id = r.evaluation_id JOIN sessions s ON s.id = e.session_id
       JOIN template_params tp ON tp.id = r.param_id JOIN templates t ON t.id = tp.template_id
       WHERE e.student_id = ? AND s.date BETWEEN ? AND ? GROUP BY tp.id ORDER BY e.discipline, tp.sort`
    )
    .all(studentId, from, to);

  const drills = db
    .prepare(
      `SELECT COUNT(*) AS assigned, SUM(status = 'completed') AS completed FROM drill_assignments
       WHERE student_id = ? AND substr(created_at,1,10) BETWEEN ? AND ?`
    )
    .get(studentId, from, to);

  const change = (k) => (scores[k] != null && previous[k] != null ? round1(scores[k] - previous[k]) : null);
  return {
    student: { id: student.id, name: student.name, batch: student.batch_name, age_group: student.age_group, role: ROLE[student.playing_role] ?? student.playing_role },
    from,
    to,
    scores,
    changes: Object.fromEntries(['overall', ...DISCIPLINES, 'discipline'].map((k) => [k, change(k)])),
    attendance: { ...att, attendancePct: round1(att.attendancePct), punctualityPct: round1(att.punctualityPct) },
    evaluations: evals.length,
    strengths: tally('strengths'),
    weaknesses: tally('weaknesses'),
    parameters: params.map((p) => ({ ...p, pct: round1(p.pct) })),
    comments: evals.filter((e) => e.comments).slice(0, 5).map((e) => ({ date: e.date, coach: e.coach_name, discipline: e.discipline, text: e.comments })),
    drills: { assigned: drills.assigned ?? 0, completed: drills.completed ?? 0 },
  };
}

function tile(doc, x, y, w, label, value, delta, color) {
  doc.save().roundedRect(x, y, w, 62, 6).fill('#f1f5f9').restore();
  doc.save().rect(x, y + 8, 3, 46).fill(color).restore();
  doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(7.5).text(label.toUpperCase(), x + 12, y + 10, { characterSpacing: 0.8 });
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(20).text(value == null ? '—' : `${value}%`, x + 12, y + 22);
  if (delta != null) {
    doc
      .fillColor(delta > 0 ? '#15803d' : delta < 0 ? '#b91c1c' : MUTED)
      .font('Helvetica')
      .fontSize(8)
      .text(`${delta > 0 ? '+' : ''}${delta} vs last period`, x + 12, y + 46);
  }
}

function section(doc, title) {
  if (doc.y > doc.page.height - 140) doc.addPage(); // never leave a heading alone at the foot of a page
  doc.moveDown(0.8);
  const y = doc.y;
  doc.save().rect(36, y + 2, 4, 11).fill(LIME).restore();
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(11).text(title, 46, y);
  doc.moveDown(0.4);
}

function bar(doc, x, y, w, pct, color) {
  doc.save().roundedRect(x, y, w, 6, 3).fill('#e2e8f0').restore();
  if (pct) doc.save().roundedRect(x, y, Math.max(6, (w * Math.min(100, pct)) / 100), 6, 3).fill(color).restore();
}

export function reportCardPdf(card) {
  return pdfBuffer((doc) => {
    const s = card.student;
    pdfHeader(doc, `Report card · ${s.name}`, `${prettyDate(card.from)} – ${prettyDate(card.to)}  ·  ${[s.batch, s.age_group, s.role].filter(Boolean).join('  ·  ')}`);

    const keys = ['overall', 'batting', 'bowling', 'fielding', 'discipline'];
    const gap = 8;
    const w = (doc.page.width - 72 - gap * 4) / 5;
    const y0 = doc.y;
    keys.forEach((k, i) => tile(doc, 36 + i * (w + gap), y0, w, k, card.scores[k], card.changes[k], CAT_COLOR[k]));
    doc.y = y0 + 72;

    section(doc, 'Attendance');
    const a = card.attendance;
    doc
      .fillColor(INK)
      .font('Helvetica')
      .fontSize(9.5)
      .text(
        `Attended ${a.attended} session${a.attended === 1 ? '' : 's'} (${a.present} on time, ${a.late} late). ` +
          `Absent ${a.absent}, excused ${a.excused}, on leave ${a.leave}. ` +
          `Attendance ${a.attendancePct ?? '—'}%, punctuality ${a.punctualityPct ?? '—'}%. ` +
          `${card.evaluations} skill evaluation${card.evaluations === 1 ? '' : 's'} recorded; ` +
          `${card.drills.completed} of ${card.drills.assigned} assigned drills completed.`,
        36,
        doc.y,
        { width: doc.page.width - 72 }
      );

    const colW = (doc.page.width - 72 - 16) / 2;
    section(doc, 'Strengths and areas to work on');
    const yT = doc.y;
    const list = (items, x, heading, color) => {
      doc.fillColor(color).font('Helvetica-Bold').fontSize(8.5).text(heading.toUpperCase(), x, yT, { characterSpacing: 0.6 });
      doc.font('Helvetica').fontSize(9.5).fillColor(INK);
      if (!items.length) doc.fillColor(MUTED).text('Not enough coach notes this period.', x, doc.y + 3, { width: colW });
      for (const t of items) doc.text(`•  ${t.label}  (${t.n}×)`, x, doc.y + 3, { width: colW });
      return doc.y;
    };
    const yL = list(card.strengths, 36, 'Strengths', '#15803d');
    const yR = list(card.weaknesses, 36 + colW + 16, 'Areas to improve', '#b45309');
    doc.y = Math.max(yL, yR);

    if (card.parameters.length) {
      section(doc, 'Skill breakdown');
      for (const d of DISCIPLINES) {
        const ps = card.parameters.filter((p) => p.discipline === d);
        if (!ps.length) continue;
        if (doc.y > doc.page.height - 120) doc.addPage();
        doc.fillColor(CAT_COLOR[d]).font('Helvetica-Bold').fontSize(8.5).text(d.toUpperCase(), 36, doc.y + 4, { characterSpacing: 0.6 });
        for (const p of ps) {
          const y = doc.y + 3;
          doc.fillColor(INK).font('Helvetica').fontSize(9).text(p.name, 36, y, { width: 170 });
          bar(doc, 210, y + 3, 260, p.pct, CAT_COLOR[d]);
          doc.text(`${p.pct}%`, 480, y, { width: 40, align: 'right' });
          doc.y = y + 13;
        }
      }
    }

    section(doc, 'Coach comments');
    if (!card.comments.length) doc.fillColor(MUTED).font('Helvetica').fontSize(9.5).text('No written comments this period.', 36);
    for (const c of card.comments) {
      if (doc.y > doc.page.height - 90) doc.addPage();
      doc
        .fillColor(MUTED)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(`${prettyDate(c.date)} · ${c.discipline} · ${c.coach ?? 'Coach'}`, 36, doc.y + 4);
      doc.fillColor(INK).font('Helvetica-Oblique').fontSize(9.5).text(`“${c.text}”`, 36, doc.y + 2, { width: doc.page.width - 72 });
    }

    doc
      .moveDown(1.2)
      .fillColor(MUTED)
      .font('Helvetica')
      .fontSize(7.5)
      .text(
        `Scores are weighted averages of coach ratings across the period, normalised to 0–100%. Overall uses ${s.role ?? 'role'} weights; categories without ratings are left out. Change compares with the ${daysBetween(card.from, card.to) + 1} days before.`,
        36,
        doc.y,
        { width: doc.page.width - 72 }
      );
  });
}
