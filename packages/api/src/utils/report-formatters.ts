import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';
import { ReportData } from '../services/report.service';

// ─── CSV ──────────────────────────────────────────────────────────────────────

function escapeCsv(value: string): string {
  if (value.includes(',') || value.includes('"') || value.includes('\n')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function toCSV(data: ReportData): Buffer {
  const lines: string[] = [];

  // Title block
  lines.push(escapeCsv(data.title));
  lines.push(escapeCsv(data.subtitle));
  lines.push(`Generated At,${escapeCsv(data.generatedAt)}`);

  // Active filters
  const filterEntries = Object.entries(data.filters);
  if (filterEntries.length > 0) {
    lines.push('');
    lines.push('Filters');
    for (const [k, v] of filterEntries) {
      lines.push(`${escapeCsv(k)},${escapeCsv(v)}`);
    }
  }

  // Summary block
  if (data.summary.length > 0) {
    lines.push('');
    lines.push('Summary');
    for (const s of data.summary) {
      lines.push(`${escapeCsv(s.label)},${escapeCsv(s.value)}`);
    }
  }

  // Data table
  lines.push('');
  lines.push(data.columns.map(escapeCsv).join(','));
  for (const row of data.rows) {
    lines.push(row.map(escapeCsv).join(','));
  }

  return Buffer.from(lines.join('\r\n'), 'utf8');
}

// ─── Excel ────────────────────────────────────────────────────────────────────

export async function toExcel(data: ReportData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Construction Platform';
  wb.created = new Date();

  const ws = wb.addWorksheet('Report', {
    views: [{ showGridLines: true }],
    pageSetup: { orientation: 'landscape', fitToPage: true },
  });

  // ── Title ──────────────────────────────────────────────────────────────────
  ws.mergeCells('A1:E1');
  const titleCell = ws.getCell('A1');
  titleCell.value = data.title;
  titleCell.font  = { bold: true, size: 14 };
  titleCell.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
  titleCell.font  = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  titleCell.alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(1).height = 28;

  ws.mergeCells('A2:E2');
  const subtitleCell = ws.getCell('A2');
  subtitleCell.value = data.subtitle;
  subtitleCell.font  = { italic: true, size: 10, color: { argb: 'FF666666' } };

  ws.getCell('A3').value = `Generated: ${new Date(data.generatedAt).toLocaleString()}`;
  ws.getCell('A3').font  = { size: 9, color: { argb: 'FF999999' } };

  let currentRow = 5;

  // ── Filters ────────────────────────────────────────────────────────────────
  const filterEntries = Object.entries(data.filters);
  if (filterEntries.length > 0) {
    const labelCell = ws.getCell(`A${currentRow}`);
    labelCell.value = 'Filters';
    labelCell.font  = { bold: true };
    currentRow++;

    for (const [k, v] of filterEntries) {
      ws.getCell(`A${currentRow}`).value = k;
      ws.getCell(`B${currentRow}`).value = v;
      currentRow++;
    }
    currentRow++;
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  if (data.summary.length > 0) {
    const summaryLabel = ws.getCell(`A${currentRow}`);
    summaryLabel.value = 'Summary';
    summaryLabel.font  = { bold: true };
    currentRow++;

    for (const s of data.summary) {
      ws.getCell(`A${currentRow}`).value = s.label;
      ws.getCell(`B${currentRow}`).value = s.value;
      currentRow++;
    }
    currentRow++;
  }

  // ── Column headers ─────────────────────────────────────────────────────────
  const headerRow = ws.getRow(currentRow);
  data.columns.forEach((col, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = col;
    cell.font  = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2D6A9F' } };
    cell.alignment = { horizontal: 'center' };
  });
  headerRow.height = 20;
  currentRow++;

  // ── Data rows ──────────────────────────────────────────────────────────────
  for (const row of data.rows) {
    const wsRow = ws.getRow(currentRow);
    row.forEach((val, i) => { wsRow.getCell(i + 1).value = val; });
    currentRow++;
  }

  // Auto-fit columns (approximate)
  ws.columns.forEach((col) => {
    let maxLen = 10;
    col.eachCell?.({ includeEmpty: false }, (cell) => {
      const len = cell.value ? String(cell.value).length : 0;
      if (len > maxLen) maxLen = len;
    });
    col.width = Math.min(maxLen + 2, 40);
  });

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// ─── PDF ──────────────────────────────────────────────────────────────────────
//
// Every box, header and row is as tall as its wrapped text (a single line keeps
// the standard height), so no text is covered by what is drawn after it. A row
// that does not fit on the page moves to the next one whole. Only a row taller
// than a whole page is continued on the next page, with nothing left out.

/** The longest start of `text` (cut at a space if possible) that fits, and the rest. */
function splitToFit(text: string, fits: (part: string) => boolean): [string, string] {
  if (fits(text)) return [text, ''];
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(text.slice(0, mid))) lo = mid; else hi = mid - 1;
  }
  const space = text.slice(0, lo + 1).search(/\s\S*$/);
  const cut   = space > 0 ? space : lo;
  return [text.slice(0, cut), text.slice(cut).trimStart()];
}

export function toPDF(data: ReportData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape' });
    const chunks: Buffer[] = [];

    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end',  ()         => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const PAGE_W  = doc.page.width;
    const MARGIN  = 40;
    const CONTENT_W = PAGE_W - MARGIN * 2;

    // ── Header band ───────────────────────────────────────────────────────
    doc.rect(0, 0, PAGE_W, 60).fill('#1e3a5f');
    doc.fillColor('#ffffff')
       .fontSize(18)
       .font('Helvetica-Bold')
       .text(data.title, MARGIN, 15, { width: CONTENT_W });
    doc.fontSize(10)
       .font('Helvetica')
       .text(data.subtitle, MARGIN, 38, { width: CONTENT_W });

    doc.fillColor('#333333').fontSize(8)
       .text(
         `Generated: ${new Date(data.generatedAt).toLocaleString()}`,
         MARGIN, 66,
       );

    const BOTTOM = doc.page.height - MARGIN;
    let y = 84;

    /** Starts a new page (same size and margins) when `height` does not fit. */
    const ensureRoom = (height: number) => {
      if (y + height <= BOTTOM) return;
      doc.addPage();
      y = MARGIN;
    };

    // ── Filters ───────────────────────────────────────────────────────────
    const filterEntries = Object.entries(data.filters);
    if (filterEntries.length > 0) {
      doc.fontSize(9).font('Helvetica-Bold').fillColor('#000000')
         .text('Filters:', MARGIN, y);
      y += 14;
      for (const [k, v] of filterEntries) {
        const line = `  ${k}: ${v}`;
        doc.font('Helvetica').fontSize(8);
        const h = Math.max(12, doc.heightOfString(line, { width: CONTENT_W }));
        doc.text(line, MARGIN, y, { width: CONTENT_W });
        y += h;
      }
      y += 6;
    }

    // ── Summary boxes ─────────────────────────────────────────────────────
    if (data.summary.length > 0) {
      const boxW = Math.min(120, CONTENT_W / data.summary.length);
      const textW = boxW - 12;
      let boxX   = MARGIN;

      // All boxes share one height; values start below the tallest label.
      doc.font('Helvetica').fontSize(7);
      const valueTop = Math.max(16, ...data.summary.map((b) => 4 + doc.heightOfString(b.label, { width: textW }) + 2));
      doc.font('Helvetica-Bold').fontSize(11);
      const boxH = Math.max(36, ...data.summary.map((b) => valueTop + doc.heightOfString(b.value, { width: textW }) + 4));
      ensureRoom(boxH);

      for (const s of data.summary) {
        doc.rect(boxX, y, boxW - 4, boxH).fill('#f0f4f8').stroke('#c0d0e0');
        doc.fillColor('#555555').fontSize(7).font('Helvetica')
           .text(s.label, boxX + 4, y + 4, { width: textW });
        doc.fillColor('#000000').fontSize(11).font('Helvetica-Bold')
           .text(s.value, boxX + 4, y + valueTop, { width: textW });
        boxX += boxW;
      }
      y += boxH + 10;
    }

    // ── Table ─────────────────────────────────────────────────────────────
    if (data.columns.length > 0) {
      const colCount = data.columns.length;
      const colW     = Math.floor(CONTENT_W / colCount);

      const cellW    = colW - 4;

      const tallest = (cells: string[]) =>
        Math.max(0, ...cells.map((c) => doc.heightOfString(c, { width: cellW })));

      // Header row
      doc.fontSize(7).font('Helvetica-Bold');
      const headerH = Math.max(18, tallest(data.columns) + 8);
      ensureRoom(headerH);
      doc.rect(MARGIN, y, CONTENT_W, headerH).fill('#2d6a9f');
      doc.fillColor('#ffffff');
      data.columns.forEach((col, i) => {
        doc.text(col, MARGIN + i * colW + 2, y + 4, { width: cellW });
      });
      y += headerH;

      // Data rows
      doc.font('Helvetica').fontSize(7).fillColor('#222222');
      let rowNum = 0;
      const PAD      = 5; // 3 above the text, 2 below
      const maxTextH = BOTTOM - MARGIN - PAD;

      for (const row of data.rows) {
        const fillColor = rowNum % 2 === 0 ? '#ffffff' : '#f7f9fb';
        let cells = row.map(String);

        while (true) {
          let rest: string[] = [];
          if (tallest(cells) > maxTextH) {
            const parts = cells.map((c) =>
              splitToFit(c, (part) => doc.heightOfString(part, { width: cellW }) <= maxTextH));
            cells = parts.map(([head]) => head);
            rest  = parts.map(([, tail]) => tail);
          }

          const rowH = Math.max(14, tallest(cells) + PAD);
          ensureRoom(rowH);
          doc.rect(MARGIN, y, CONTENT_W, rowH).fill(fillColor);
          doc.fillColor('#222222');
          cells.forEach((cell, i) => {
            doc.text(cell, MARGIN + i * colW + 2, y + 3, { width: cellW });
          });
          y += rowH;

          if (!rest.some((r) => r !== '')) break;
          cells = rest;
        }
        rowNum++;
      }
    }

    doc.end();
  });
}
