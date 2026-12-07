/**
 * Report PDFs: every piece of text stays visible.
 *
 * The finished PDF is read back (page content streams): where each line of text
 * is drawn, and which filled rectangles are painted after it. A line counts as
 * visible only when it is inside the page, inside its own cell, not painted
 * over, and does not overlap another line. The text being present in the file
 * is not enough.
 */
import { inflateSync } from 'zlib';
import PDFDocument from 'pdfkit';
import { toPDF } from '../src/utils/report-formatters';
import type { ReportData } from '../src/services/report.service';

interface Line { page: number; order: number; text: string; x: number; top: number; bottom: number; right: number; size: number }
interface Rect { page: number; order: number; x: number; top: number; bottom: number; right: number }
interface Drawn { lines: Line[]; rects: Rect[]; pages: Array<{ width: number; height: number }> }

const measure = new PDFDocument();

/** Reads the text lines and filled rectangles of a pdfkit file, top-left coordinates. */
function read(pdf: Buffer): Drawn {
  const raw = pdf.toString('latin1');
  const out: Drawn = { lines: [], rects: [], pages: [] };
  const boxes = [...raw.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)];
  out.pages = boxes.map((m) => ({ width: Number(m[1]), height: Number(m[2]) }));

  const contents: string[] = [];
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = m.index! + m[0].length;
    const end = raw.indexOf('endstream', start);
    try {
      const body = inflateSync(pdf.subarray(start, end)).toString('latin1');
      if (body.startsWith('1 0 0 -1 0 ')) contents.push(body);
    } catch { /* not a compressed content stream */ }
  }
  expect(contents).toHaveLength(out.pages.length);

  let order = 0;
  contents.forEach((body, page) => {
    const H = out.pages[page]!.height;
    let size = 0; let x = 0; let base = 0;
    let pending: Omit<Rect, 'order'> | null = null;
    for (const op of body.split('\n')) {
      let m: RegExpMatchArray | null;
      if ((m = op.match(/^([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) re$/))) {
        const [rx, ry, rw, rh] = m.slice(1).map(Number) as [number, number, number, number];
        pending = { page, x: rx, top: ry, right: rx + rw, bottom: ry + rh };
      } else if (op === 'f' && pending) {
        out.rects.push({ ...pending, order: order++ });
        pending = null;
      } else if ((m = op.match(/^1 0 0 1 ([-\d.]+) ([-\d.]+) Tm$/))) {
        x = Number(m[1]); base = H - Number(m[2]);
      } else if ((m = op.match(/^\/F\d+ ([\d.]+) Tf$/))) {
        size = Number(m[1]);
      } else if (/\] TJ$/.test(op)) {
        const text = [...op.matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1]!, 'hex').toString('latin1')).join('');
        if (text.trim() === '') continue;
        measure.font(size === 11 || size === 18 ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
        out.lines.push({
          page, order: order++, text, x, size,
          top: base - size * 0.718, bottom: base + size * 0.1, right: x + measure.widthOfString(text.trim()),
        });
      }
    }
  });
  return out;
}

/** Every line is on the page, not painted over later, and clear of every other line. */
function expectAllVisible(d: Drawn): void {
  const problems: string[] = [];
  for (const l of d.lines) {
    const page = d.pages[l.page]!;
    if (l.top < 0 || l.bottom > page.height || l.x < 0 || l.right > page.width) problems.push(`off page: ${l.text}`);
    for (const r of d.rects) {
      if (r.page === l.page && r.order > l.order
        && r.top < l.bottom - 0.01 && r.bottom > l.top + 0.01 && r.x < l.right && r.right > l.x) {
        problems.push(`painted over: ${l.text}`);
      }
    }
    for (const o of d.lines) {
      if (o.order > l.order && o.page === l.page
        && o.top < l.bottom - 0.01 && o.bottom > l.top + 0.01 && o.x < l.right - 0.01 && o.right > l.x + 0.01) {
        problems.push(`overlap: ${l.text} / ${o.text}`);
      }
    }
  }
  expect(problems).toEqual([]);
}

const squash = (s: string) => s.replace(/\s+/g, '');

/** The text drawn at column x, in drawing order, without spaces. */
const textAt = (d: Drawn, x: number) => squash(d.lines.filter((l) => Math.abs(l.x - x) < 0.5).map((l) => l.text).join(''));

const CURRENCIES = ['1500000.00 KES', '20000.00 USD', '12000000.00 AED'];
const COLUMNS = ['Project', 'Code', 'Status', 'Location', 'Start Date', 'End Date', 'Invoices', 'Invoice Value', 'Budget', 'Spent', 'Deliveries', 'Open Instructions'];
const COL_W = Math.floor((841.89 - 80) / COLUMNS.length);
const colX = (i: number) => 40 + i * COL_W + 2;

const health = (name: string, amount: string) =>
  [name, 'C', 'active', 'Nairobi', '2026-01-01', '2026-12-01', '3', '0.00', amount, amount, '0', '0'];

const report = (o: Partial<ReportData>): ReportData => ({
  title: 'Test Report', subtitle: 'Layout', generatedAt: '2026-12-03T08:00:00.000Z', filters: {}, summary: [],
  columns: COLUMNS, rows: [], ...o,
} as ReportData);

describe.each([1, 2, 3])('%i currencies', (n) => {
  const amount = CURRENCIES.slice(0, n).join(' + ');

  it('every amount in a row is visible, also with rows below it', async () => {
    const d = read(await toPDF(report({ rows: [health('First', amount), health('Second', '900.00 KES'), health('Third', amount)] })));
    expectAllVisible(d);
    for (const col of [8, 9]) {
      expect(textAt(d, colX(col))).toBe(squash(`${COLUMNS[col]}${amount}900.00 KES${amount}`));
    }
  });

  it('every amount in the summary boxes is visible and inside its box, above the table', async () => {
    const d = read(await toPDF(report({
      summary: [{ label: 'Budgets', value: '4' }, { label: 'Total Budgeted', value: amount }, { label: 'Total Spent', value: amount }],
      rows: [health('First', '0.00')],
    })));
    expectAllVisible(d);
    const values = d.lines.filter((l) => l.size === 11);
    expect(squash(values.map((l) => l.text).join(''))).toBe(squash(`4${amount}${amount}`));
    for (const v of values) {
      const box = d.rects.filter((r) => r.order < v.order && r.x <= v.x && r.right >= v.right && r.right - r.x < 130).pop()!;
      expect(v.top).toBeGreaterThanOrEqual(box.top);
      expect(v.bottom).toBeLessThanOrEqual(box.bottom);
    }
  });
});

describe('long text and page breaks', () => {
  const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');

  it('a long text column next to amounts is complete and covers nothing', async () => {
    const rows = [health('First', CURRENCIES.join(' + ')), health('Second', '1.00 KES')];
    rows[0]![3] = long;
    const d = read(await toPDF(report({ rows })));
    expectAllVisible(d);
    expect(textAt(d, colX(3))).toBe(squash(`Location${long}Nairobi`));
  });

  it('rows of any height move to the next page whole; nothing is lost', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => health(`P${i}`, CURRENCIES.slice(0, (i % 3) + 1).join(' + ')));
    const d = read(await toPDF(report({ rows })));
    expectAllVisible(d);
    expect(d.pages.length).toBeGreaterThan(1);
    expect(new Set(d.pages.map((p) => `${p.width}x${p.height}`)).size).toBe(1);
    expect(textAt(d, colX(8))).toBe(squash(`Budget${rows.map((r) => r[8]).join('')}`));
    // Each row's background holds all of that row's lines, on one page.
    const rowRects = d.rects.filter((r) => r.right - r.x > 700).slice(-rows.length);
    expect(rowRects).toHaveLength(60);
    for (const r of rowRects) expect(r.bottom).toBeLessThanOrEqual(d.pages[r.page]!.height - 40 + 0.01);
    for (const l of d.lines.filter((x) => x.order > rowRects[0]!.order)) {
      expect(rowRects.some((r) => r.page === l.page && r.top <= l.top && r.bottom >= l.bottom)).toBe(true);
    }
  });

  it('a row taller than a whole page is continued, with nothing left out', async () => {
    const huge = Array.from({ length: 900 }, (_, i) => `w${i}`).join(' ');
    const rows = [health('First', '1.00 KES'), health('Second', CURRENCIES.join(' + ')), health('Third', '2.00 KES')];
    rows[1]![3] = huge;
    const d = read(await toPDF(report({ rows })));
    expectAllVisible(d);
    expect(textAt(d, colX(3))).toBe(squash(`LocationNairobi${huge}Nairobi`));
  });

  it('one large amount keeps its currency code', async () => {
    const d = read(await toPDF(report({ rows: [health('First', '150000000.00 KES'), health('Second', '1.00 KES')] })));
    expectAllVisible(d);
    expect(textAt(d, colX(8))).toBe('Budget150000000.00KES1.00KES');
  });

  it('a wrapped column heading stays inside the header band', async () => {
    const d = read(await toPDF(report({ rows: [health('First', '0.00')] })));
    expectAllVisible(d);
    expect(textAt(d, colX(11))).toBe('OpenInstructions0');
  });
});

describe('single-line reports look as before', () => {
  it('keeps the box, header and row positions', async () => {
    const d = read(await toPDF(report({
      filters: { search: 'abc' },
      summary: [{ label: 'Budgets', value: '4' }],
      columns: ['A', 'B'],
      rows: [['1', '2'], ['3', '4'], ['5', '6']],
    })));
    expect(d.rects.map((r) => [r.x, r.top, Math.round(r.bottom - r.top)])).toEqual([
      [0, 0, 60], [40, 116, 36], [40, 162, 18], [40, 180, 14], [40, 194, 14], [40, 208, 14],
    ]);
  });
});
