/**
 * Business dates on the phone (src/utils/businessDate.ts): "today" and the
 * week and month ranges follow the calendar of the phone (or of a given time
 * zone), never the UTC date. At 01:30 in Nairobi (UTC+3) toISOString() still
 * says yesterday.
 *
 * Tests that depend on the phone's zone set process.env.TZ themselves; Node
 * applies a change of TZ at once. Each test file runs in its own process.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  addDays, businessToday, formatDayMonth, localDate, periodUpToToday,
  startOfMonth, startOfWeek, weekdayOf, weekOf,
} from '../src/utils/businessDate.ts';
import { describeEntry, type QueueEntry } from '../src/utils/offlineQueueCore.ts';

/** Runs fn with the phone set to the IANA zone tz. */
function inZone<T>(tz: string, fn: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

/** The old screens' way of taking a calendar date. */
const utcDate = (d: Date) => d.toISOString().split('T')[0];

// 21:00 UTC is midnight in Nairobi; 00:00 UTC is 03:00 there.
const NAIROBI_MIDNIGHT = new Date('2026-12-06T21:00:00.000Z'); // Mon 7 Dec 00:00 EAT
const NAIROBI_0130     = new Date('2026-12-06T22:30:00.000Z'); // Mon 7 Dec 01:30 EAT
const NAIROBI_0259     = new Date('2026-12-06T23:59:00.000Z'); // Mon 7 Dec 02:59 EAT
const NAIROBI_0300     = new Date('2026-12-07T00:00:00.000Z'); // Mon 7 Dec 03:00 EAT

test('[business-date] positive control: from 00:00 to 03:00 in Nairobi the UTC date is still yesterday', () => {
  for (const t of [NAIROBI_MIDNIGHT, NAIROBI_0130, NAIROBI_0259]) assert.equal(utcDate(t), '2026-12-06');
  assert.equal(utcDate(NAIROBI_0300), '2026-12-07');
});

test('[business-date] today in Africa/Nairobi is the Nairobi date from midnight, whatever the phone is set to', () => {
  for (const phone of ['UTC', 'America/New_York', 'Africa/Nairobi']) {
    inZone(phone, () => {
      for (const t of [NAIROBI_MIDNIGHT, NAIROBI_0130, NAIROBI_0259, NAIROBI_0300]) {
        assert.equal(businessToday('Africa/Nairobi', t), '2026-12-07', `${phone} at ${t.toISOString()}`);
      }
      // One minute before midnight in Nairobi it is still the 6th.
      assert.equal(businessToday('Africa/Nairobi', new Date('2026-12-06T20:59:00.000Z')), '2026-12-06');
    });
  }
});

test('[business-date] without a zone, today is the phone\'s own calendar date (a phone in Nairobi from 00:00 to 03:00)', () => {
  inZone('Africa/Nairobi', () => {
    for (const t of [NAIROBI_MIDNIGHT, NAIROBI_0130, NAIROBI_0259, NAIROBI_0300]) {
      assert.equal(businessToday(undefined, t), '2026-12-07');
      assert.equal(businessToday(null, t), '2026-12-07');
    }
  });
  inZone('America/New_York', () => {
    // 01:30 UTC on 7 Dec is 20:30 on 6 Dec in New York.
    assert.equal(businessToday(null, new Date('2026-12-07T01:30:00.000Z')), '2026-12-06');
  });
});

test('[business-date] an unknown zone falls back to the phone\'s calendar', () => {
  inZone('Africa/Nairobi', () => {
    assert.equal(businessToday('Not/AZone', NAIROBI_0130), '2026-12-07');
    assert.equal(businessToday('', NAIROBI_0130), '2026-12-07');
  });
});

test('[business-date] localDate reads the local calendar fields (a date built with local constructors keeps its day)', () => {
  for (const phone of ['Africa/Nairobi', 'America/New_York', 'Pacific/Kiritimati', 'UTC']) {
    inZone(phone, () => {
      assert.equal(localDate(new Date(2026, 11, 1)), '2026-12-01', phone);
      assert.equal(localDate(new Date(2026, 11, 31, 23, 59)), '2026-12-31', phone);
      assert.equal(localDate(new Date(2027, 0, 1, 0, 0)), '2027-01-01', phone);
    });
  }
  // Positive control: the old way moved the first of the month back a day east of UTC.
  inZone('Africa/Nairobi', () => assert.equal(utcDate(new Date(2026, 11, 1)), '2026-11-30'));
});

test('[business-date] calendar arithmetic across month, year and leap days', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2026-12-07', 7), '2026-12-14');
  assert.equal(addDays('2026-12-07', 0), '2026-12-07');
  // The same in any phone zone, including across a daylight-saving change.
  inZone('America/New_York', () => {
    assert.equal(addDays('2026-11-01', 1), '2026-11-02');
    assert.equal(addDays('2026-03-08', 1), '2026-03-09');
  });
  assert.throws(() => addDays('7/12/2026', 1), RangeError);
});

test('[business-date] weeks start on Monday or Sunday; months on the 1st', () => {
  assert.equal(weekdayOf('2026-12-07'), 1); // a Monday
  assert.equal(weekdayOf('2026-12-06'), 0); // a Sunday
  assert.equal(startOfWeek('2026-12-07', 1), '2026-12-07');
  assert.equal(startOfWeek('2026-12-06', 1), '2026-11-30'); // Sunday belongs to the week that began on Monday
  assert.equal(startOfWeek('2026-12-12', 1), '2026-12-07');
  assert.equal(startOfWeek('2026-12-06', 0), '2026-12-06');
  assert.equal(startOfWeek('2026-12-12', 0), '2026-12-06'); // Saturday
  assert.equal(startOfWeek('2027-01-02', 0), '2026-12-27'); // across the year end
  assert.equal(startOfMonth('2026-12-07'), '2026-12-01');
  assert.equal(startOfMonth('2026-12-01'), '2026-12-01');
  assert.deepEqual(weekOf('2026-12-06', 1), [
    '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06',
  ]);
  assert.deepEqual(weekOf('2026-12-31', 1), [
    '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03',
  ]);
});

test('[business-date] labour filters: Today, This Week (from Sunday) and This Month end today, in Nairobi just after midnight', () => {
  inZone('Africa/Nairobi', () => {
    // Tue 1 Dec 2026, 00:30 in Nairobi (21:30 UTC on 30 Nov).
    const today = businessToday(null, new Date('2026-11-30T21:30:00.000Z'));
    assert.equal(today, '2026-12-01');
    assert.deepEqual(periodUpToToday('today', today, 0), { startDate: '2026-12-01', endDate: '2026-12-01' });
    assert.deepEqual(periodUpToToday('week', today, 0), { startDate: '2026-11-29', endDate: '2026-12-01' });
    assert.deepEqual(periodUpToToday('month', today, 0), { startDate: '2026-12-01', endDate: '2026-12-01' });
    // Positive control: the old code gave November for "This Month" here.
    const now = new Date('2026-11-30T21:30:00.000Z');
    assert.equal(utcDate(new Date(now.getFullYear(), now.getMonth(), 1)), '2026-11-30');
    assert.equal(utcDate(now), '2026-11-30');
  });
  assert.throws(() => periodUpToToday('week', '', 0), RangeError);
});

test('[business-date] schedule week strip: Monday to Sunday of the Nairobi week at 01:00 on a Monday', () => {
  inZone('Africa/Nairobi', () => {
    const now = new Date('2026-12-06T22:00:00.000Z'); // Mon 7 Dec, 01:00 EAT
    const days = weekOf(businessToday(null, now), 1);
    assert.equal(days[0], '2026-12-07');
    assert.equal(days[6], '2026-12-13');
    // Positive control: the old strip (local dates printed in UTC) started on Sunday the 6th.
    const monday = new Date(now);
    monday.setDate(now.getDate() - (now.getDay() === 0 ? 6 : now.getDay() - 1));
    assert.equal(utcDate(monday), '2026-12-06');
    // Seven days ahead, for "due this week".
    assert.equal(addDays(businessToday(null, now), 7), '2026-12-14');
  });
});

test('[business-date] a calendar date is shown as the same day in every zone', () => {
  for (const phone of ['Africa/Nairobi', 'America/New_York', 'Pacific/Kiritimati', 'UTC']) {
    inZone(phone, () => {
      assert.equal(formatDayMonth('2026-12-07'), '7 Dec', phone);
      assert.equal(formatDayMonth('2026-12-07T00:00:00.000Z'), '7 Dec', phone);
    });
  }
  // Positive control: formatting the stored value as a moment moved it west of UTC.
  inZone('America/New_York', () => {
    assert.equal(new Date('2026-12-07T00:00:00.000Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }), '6 Dec');
  });
  assert.equal(formatDayMonth(null), '—');
  assert.equal(formatDayMonth(''), '—');
});

test('[business-date] an offline check-in without a label is described with the phone\'s day, not the UTC day', () => {
  const entry = {
    id: 'e1', type: 'attendance_self', payload: { projectId: 'p', siteId: 's' }, userId: 'u',
    createdAt: '2026-12-06T22:30:00.000Z', state: 'pending', attempts: 0, transientFailures: 0,
  } as QueueEntry;
  inZone('Africa/Nairobi', () => assert.equal(describeEntry(entry), 'Check-in · 2026-12-07'));
  inZone('UTC', () => assert.equal(describeEntry(entry), 'Check-in · 2026-12-06'));
});

// ─── Guard: no calendar date is taken from the UTC date ─────────────────────

const ROOT = path.resolve(import.meta.dirname, '..');
// toISOString() / toJSON() cut to the date: the UTC calendar date of a moment.
const UTC_DATE = /\.to(?:ISOString|JSON)\(\)\s*\.\s*(?:split\(\s*['"`]T['"`]\s*\)\s*\[\s*0\s*\]|slice\(\s*0\s*,\s*10\s*\)|substr(?:ing)?\(\s*0\s*,\s*10\s*\))/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.(ts|tsx|js|jsx)$/.test(e.name) ? [p] : [];
  });
}

/** "file:line: text" for every UTC calendar date in the given text. */
function utcDatesIn(file: string, text: string): string[] {
  return [...text.matchAll(UTC_DATE)].map((m) => {
    const line = text.slice(0, m.index).split('\n').length;
    return `${path.relative(ROOT, file)}:${line}: ${text.split('\n')[line - 1]?.trim()}`;
  });
}

test('[business-date] positive control: the guard catches each way the screens took the UTC date', () => {
  for (const old of [
    "const today = new Date().toISOString().split('T')[0]!;",
    "const [date, setDate] = useState(new Date().toISOString().split('T')[0] ?? '');",
    "const fmt = (d: Date) => d.toISOString().split('T')[0] ?? '';",
    "date:   d.toISOString().split('T')[0]!,",
    "const weekStr = week.toISOString().split('T')[0]!;",
    'date: new Date().toISOString().slice(0, 10),',
    'const day = when.toJSON().substring(0, 10);',
    "const t = new Date()\n  .toISOString()\n  .split(\"T\")[0];",
  ]) {
    assert.equal(utcDatesIn('x.ts', old).length, 1, old);
  }
  // Not a calendar date of a moment: a full timestamp, or a stored date value.
  for (const fine of [
    'createdAt: new Date().toISOString(),',
    "return value.split('T')[0] ?? value;",
    "str(x.date).slice(0, 10) === d['date']",
  ]) {
    assert.equal(utcDatesIn('x.ts', fine).length, 0, fine);
  }
});

test('[business-date] no screen or helper in app/ or src/ takes a calendar date from the UTC date', () => {
  const files = ['app', 'src'].flatMap((d) => sourceFiles(path.join(ROOT, d)));
  assert.ok(files.length > 20, `expected the app's source files, found ${files.length}`);
  const offenders = files.flatMap((f) => utcDatesIn(f, fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, [], `UTC calendar dates found:\n${offenders.join('\n')}`);
});

test('[business-date] the screens that default to today use businessToday()', () => {
  for (const screen of ['attendance', 'deliveries', 'labour', 'projects', 'schedule']) {
    const text = fs.readFileSync(path.join(ROOT, 'app', '(tabs)', `${screen}.tsx`), 'utf8');
    assert.match(text, /from '\.\.\/\.\.\/src\/utils\/businessDate'/, screen);
    assert.match(text, /businessToday\(\)/, screen);
  }
});

test('[business-date] the forms that stay mounted between opens (labour, deliveries) set today again each time they open', () => {
  // A form shown with a visible prop keeps its state while closed; after
  // midnight its default would still be yesterday without this reset.
  for (const screen of ['labour', 'deliveries']) {
    const text = fs.readFileSync(path.join(ROOT, 'app', '(tabs)', `${screen}.tsx`), 'utf8');
    assert.match(text, /if \(!visible\) return;\s*(?:\/\/[^\n]*\s*)*setDate\(businessToday\(\)\);/, screen);
  }
});
