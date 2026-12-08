import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { getConfig } from '../config.js';
import { prettyDate } from '../util.js';

const INK = '#0b1220';
const LIME = '#c8ff2e';
const MUTED = '#64748b';
const LINE = '#e2e8f0';

export function cellText(v, type) {
  if (v == null || v === '') return '—';
  if (type === 'pct') return `${v}%`;
  if (type === 'delta') return `${v > 0 ? '+' : ''}${v}`;
  if (type === 'date') return prettyDate(v);
  return String(v);
}

export const fileName = (report, ext) => `${report.code}-${report.id}-${report.generatedAt.slice(0, 10)}.${ext}`;

/** Excel workbook: real numbers (percentages as numbers with a % format) so sheets can be re-sorted and charted. */
export async function toXlsx(report) {
  const wb = new ExcelJS.Workbook();
  wb.creator = getConfig().academyName;
  wb.created = new Date(report.generatedAt);
  const ws = wb.addWorksheet(report.code, { views: [{ state: 'frozen', ySplit: 4 }] });

  ws.addRow([`${report.title}`]).font = { bold: true, size: 14 };
  ws.addRow([report.subtitle || '']).font = { color: { argb: 'FF64748B' } };
  ws.addRow([`${getConfig().academyName} · generated ${new Date(report.generatedAt).toLocaleString('en-IN')}`]).font = {
    color: { argb: 'FF64748B' },
    size: 9,
  };
  const head = ws.addRow(report.columns.map((c) => c.label));
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B1220' } };
  });

  for (const r of report.rows) {
    ws.addRow(
      report.columns.map((c) => {
        const v = r[c.key];
        if (v == null) return null;
        if (c.type === 'pct') return v / 100;
        if (c.type === 'date') return new Date(`${v}T00:00:00`);
        return v;
      })
    );
  }
  report.columns.forEach((c, i) => {
    const column = ws.getColumn(i + 1);
    if (c.type === 'pct') column.numFmt = '0.0%';
    if (c.type === 'delta') column.numFmt = '+0.0;-0.0;0';
    if (c.type === 'date') column.numFmt = 'd mmm yyyy';
    const longest = Math.max(c.label.length, ...report.rows.slice(0, 200).map((r) => cellText(r[c.key], c.type).length));
    column.width = Math.min(48, Math.max(8, longest + 2));
  });
  if (report.rows.length)
    ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: report.columns.length } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Branded header band shared by report PDFs and report cards. */
export function pdfHeader(doc, title, subtitle) {
  const w = doc.page.width;
  doc.save().rect(0, 0, w, 74).fill(INK).restore();
  doc.save().rect(0, 74, w, 4).fill(LIME).restore();
  doc.fillColor(LIME).font('Helvetica-Bold').fontSize(9).text(getConfig().academyName.toUpperCase(), 36, 18, { characterSpacing: 1.5 });
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(18).text(title, 36, 32);
  if (subtitle) doc.fillColor('#cbd5e1').font('Helvetica').fontSize(9).text(subtitle, 36, 54, { width: w - 72 });
  doc.fillColor(INK);
  doc.y = 96;
}

function pdfFooter(doc) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .fillColor(MUTED)
      .font('Helvetica')
      .fontSize(8)
      .text(`Page ${i + 1} of ${range.count}  ·  Confidential – for academy use`, 36, doc.page.height - 24, {
        width: doc.page.width - 72,
        align: 'right',
      });
    doc.page.margins.bottom = bottom;
  }
}

export function pdfBuffer(build, options = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true, ...options });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      build(doc);
      pdfFooter(doc);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/** Tabular report as a landscape PDF with a repeating header row. */
export function toPdf(report) {
  return pdfBuffer(
    (doc) => {
      pdfHeader(doc, `${report.code} · ${report.title}`, `${report.subtitle ? `${report.subtitle}  ·  ` : ''}Generated ${new Date(report.generatedAt).toLocaleString('en-IN')}`);
      const left = 36;
      const width = doc.page.width - 72;
      // Text-heavy columns get more room than numeric ones.
      const weight = (c) => (c.type === 'text' ? (['reasons', 'coaches', 'batches'].includes(c.key) ? 3 : 1.8) : 1);
      const total = report.columns.reduce((s, c) => s + weight(c), 0);
      const widths = report.columns.map((c) => (weight(c) / total) * width);
      const align = (c) => (c.type === 'text' || c.type === 'date' ? 'left' : 'right');

      const headerRow = () => {
        const y = doc.y;
        doc.save().rect(left, y, width, 20).fill(INK).restore();
        let x = left;
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff');
        report.columns.forEach((c, i) => {
          doc.text(c.label, x + 4, y + 6, { width: widths[i] - 8, align: align(c), lineBreak: false, ellipsis: true });
          x += widths[i];
        });
        doc.y = y + 20;
      };

      headerRow();
      if (!report.rows.length) {
        doc.moveDown().font('Helvetica').fontSize(10).fillColor(MUTED).text('Nothing to report for these filters.', left);
        return;
      }
      doc.font('Helvetica').fontSize(8);
      report.rows.forEach((r, n) => {
        const texts = report.columns.map((c) => cellText(r[c.key], c.type));
        const h = Math.max(16, ...texts.map((t, i) => doc.heightOfString(t, { width: widths[i] - 8 }) + 8));
        if (doc.y + h > doc.page.height - 44) {
          doc.addPage();
          doc.y = 36;
          headerRow();
          doc.font('Helvetica').fontSize(8);
        }
        const y = doc.y;
        if (n % 2) doc.save().rect(left, y, width, h).fill('#f8fafc').restore();
        doc.save().moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(0.5).stroke(LINE).restore();
        let x = left;
        report.columns.forEach((c, i) => {
          const v = r[c.key];
          let color = INK;
          if (c.type === 'delta' && v != null) color = v > 0 ? '#15803d' : v < 0 ? '#b91c1c' : MUTED;
          doc.fillColor(color).text(texts[i], x + 4, y + 4, { width: widths[i] - 8, align: align(c) });
          x += widths[i];
        });
        doc.y = y + h;
      });
      doc.moveDown(0.6).fillColor(MUTED).fontSize(8).text(`${report.rows.length} row${report.rows.length === 1 ? '' : 's'}`, left);
    },
    { layout: 'landscape' }
  );
}
