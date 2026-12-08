import { Router } from 'express';
import { db, audit } from '../db.js';
import { requireRole } from '../auth.js';
import { assertStudentAccess } from '../access.js';
import { catalogueFor, runReport } from '../reports/catalogue.js';
import { toXlsx, toPdf, fileName } from '../reports/render.js';
import { buildReportCard, reportCardPdf } from '../reports/reportCard.js';
import { HttpError, previousMonth } from '../util.js';
import { requirePerm, can } from '../permissions.js';

const router = Router();
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function send(res, buf, type, name) {
  res.set({ 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
  res.send(buf);
}

router.get('/reports', requireRole('coach', 'admin', 'manager', 'super_admin'), requirePerm('reports.view'), (req, res) => res.json({ reports: catalogueFor(req.user) }));

router.get('/reports/:id', requireRole('coach', 'admin', 'manager', 'super_admin'), requirePerm('reports.view'), async (req, res) => {
  const format = req.query.format ?? 'json';
  if (format !== 'json' && !can(req.user, 'reports.export')) throw new HttpError(403, 'You can view reports but not download them');
  const report = runReport(req.params.id, req.user, req.query);
  if (format === 'json') return res.json(report);
  if (!['xlsx', 'pdf'].includes(format)) throw new HttpError(400, 'Format must be json, xlsx or pdf');
  audit(req.user.id, 'report', null, `export_${format}`, null, { report: report.id, filters: req.query }, req.ip);
  if (format === 'xlsx') return send(res, await toXlsx(report), XLSX, fileName(report, 'xlsx'));
  return send(res, await toPdf(report), 'application/pdf', fileName(report, 'pdf'));
});

router.get('/students/:id/report-cards', (req, res) => {
  const id = Number(req.params.id);
  assertStudentAccess(req.user, id);
  const cards = db.prepare('SELECT period, from_date, to_date, overall, created_at FROM report_cards WHERE student_id = ? ORDER BY period DESC').all(id);
  res.json({ cards, current: previousMonth() });
});

router.get('/students/:id/report-card.pdf', async (req, res) => {
  const id = Number(req.params.id);
  assertStudentAccess(req.user, id);
  const def = previousMonth();
  const from = DATE.test(req.query.from ?? '') ? req.query.from : def.from;
  const to = DATE.test(req.query.to ?? '') ? req.query.to : def.to;
  if (from > to) throw new HttpError(400, 'The start date is after the end date');
  const card = buildReportCard(id, from, to);
  if (!card) throw new HttpError(404, 'Student not found');
  const safe = card.student.name.replace(/[^A-Za-z0-9]+/g, '-');
  send(res, await reportCardPdf(card), 'application/pdf', `Report-card-${safe}-${from}-to-${to}.pdf`);
});

export default router;
