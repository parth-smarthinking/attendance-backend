import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import type { ReportResult } from './report-types';

export type ExportFormat = 'XLSX' | 'PDF';

export const FORMAT_META: Record<ExportFormat, { ext: string; mime: string }> = {
  XLSX: { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  PDF: { ext: 'pdf', mime: 'application/pdf' },
};

/** RPT-07: XLSX and PDF from the same row set. Pure: report in, bytes out. */
export async function renderReport(report: ReportResult, format: ExportFormat): Promise<Buffer> {
  return format === 'XLSX' ? renderXlsx(report) : renderPdf(report);
}

async function renderXlsx(report: ReportResult): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const ws = wb.addWorksheet(report.title.slice(0, 31).replace(/[\\/?*[\]:]/g, '-'), { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = report.columns.map((c) => ({ header: c.header, key: c.key, width: Math.max(c.width ?? 12, c.header.length + 2) }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
  for (const row of report.rows) ws.addRow(row);
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: Math.max(1, report.columns.length) } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function renderPdf(report: ReportResult): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 24, bufferPages: true, info: { Title: report.title } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const usable = doc.page.width - 48;
    const totalHint = report.columns.reduce((a, c) => a + Math.max(c.width ?? 10, 3), 0);
    const widths = report.columns.map((c) => (Math.max(c.width ?? 10, 3) / totalHint) * usable);
    // dense reports (the 31-day muster) get a smaller font
    const fontSize = report.columns.length > 24 ? 5.5 : report.columns.length > 14 ? 6.5 : 8;
    const rowH = fontSize + 6;

    const drawRow = (cells: string[], y: number, bold: boolean, shade: boolean) => {
      if (shade) doc.rect(24, y, usable, rowH).fill('#E8EEF7');
      doc.fillColor('#111').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      let x = 24;
      cells.forEach((text, i) => {
        doc.text(text, x + 2, y + 3, { width: widths[i] - 4, height: rowH - 3, lineBreak: false, ellipsis: true });
        x += widths[i];
      });
    };
    const header = () => {
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#111').text(report.title, 24, 20);
      doc.font('Helvetica').fontSize(7).fillColor('#666').text(`Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC  |  ${report.rows.length} rows`, 24, 34);
      drawRow(report.columns.map((c) => c.header), 48, true, true);
      return 48 + rowH;
    };

    let y = header();
    for (const row of report.rows) {
      if (y + rowH > doc.page.height - 30) {
        doc.addPage();
        y = header();
      }
      drawRow(report.columns.map((c) => (row[c.key] === null || row[c.key] === undefined ? '' : String(row[c.key]))), y, false, false);
      y += rowH;
    }
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.font('Helvetica').fontSize(7).fillColor('#888').text(`Page ${i + 1} of ${range.count}`, 24, doc.page.height - 20, { width: usable, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}
