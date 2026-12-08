/**
 * Business dates on the phone ("today", a week, a month) as YYYY-MM-DD.
 *
 * Business dates follow the company's time zone (Africa/Nairobi for the first
 * company); the server keeps UTC. The screens took "today" from
 * new Date().toISOString(), which is the UTC date: in Nairobi (UTC+3) it is
 * still yesterday from 00:00 to 03:00. Dates built with local constructors
 * (new Date(y, m, 1), setDate) and then printed with toISOString() could come
 * out a day early in the same way.
 *
 * The app does not receive the company time zone: the signed-in user from
 * /auth/me has none, and the app does not load /companies/me. So the screens
 * use the phone's own calendar date, which is the company's on a phone set to
 * the company's zone. businessToday(timeZone) takes the zone for a caller that
 * has it.
 *
 * The arithmetic below works on the calendar date itself, so neither the
 * phone's zone nor a daylight-saving change can move a date. Pure (no
 * imports), so the tests run it with plain Node.
 */

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

function ymd(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** The calendar date of a moment in the phone's time zone. */
export function localDate(moment: Date): string {
  return ymd(moment.getFullYear(), moment.getMonth() + 1, moment.getDate());
}

/**
 * Today: in timeZone (an IANA name such as "Africa/Nairobi") when one is given
 * and known, otherwise on the phone's calendar.
 */
export function businessToday(timeZone?: string | null, now: Date = new Date()): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(now);
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
      const out = `${get('year')}-${get('month')}-${get('day')}`;
      if (YMD.test(out)) return out;
    } catch { /* unknown zone, or no zone data on this phone: the phone's calendar */ }
  }
  return localDate(now);
}

function dayNumber(day: string): number {
  const m = YMD.exec(day);
  if (!m) throw new RangeError(`not a YYYY-MM-DD date: ${day}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS;
}

function fromDayNumber(n: number): string {
  const d = new Date(n * DAY_MS);
  return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** The date n calendar days after day (n may be negative). */
export function addDays(day: string, n: number): string {
  return fromDayNumber(dayNumber(day) + n);
}

/** Day of the week: 0 = Sunday ... 6 = Saturday. */
export function weekdayOf(day: string): number {
  return new Date(dayNumber(day) * DAY_MS).getUTCDay();
}

/** The first day of day's week, for weeks that start on Sunday (0) or Monday (1). */
export function startOfWeek(day: string, weekStartsOn: 0 | 1): string {
  return addDays(day, -((weekdayOf(day) - weekStartsOn + 7) % 7));
}

/** The seven dates of day's week, first day first. */
export function weekOf(day: string, weekStartsOn: 0 | 1): string[] {
  const first = startOfWeek(day, weekStartsOn);
  return Array.from({ length: 7 }, (_, i) => addDays(first, i));
}

/** The first day of day's month. */
export function startOfMonth(day: string): string {
  dayNumber(day);
  return `${day.slice(0, 8)}01`;
}

/** From the start of today's day, week or month up to and including today. */
export function periodUpToToday(
  period: 'today' | 'week' | 'month',
  today: string,
  weekStartsOn: 0 | 1,
): { startDate: string; endDate: string } {
  dayNumber(today); // a RangeError for anything that is not YYYY-MM-DD
  const startDate = period === 'week' ? startOfWeek(today, weekStartsOn)
    : period === 'month' ? startOfMonth(today)
    : today;
  return { startDate, endDate: today };
}

/**
 * "7 Dec" for a calendar date or a stored date-only value ("2026-12-07" or
 * "2026-12-07T00:00:00.000Z"), the same in every time zone. "—" for nothing.
 */
export function formatDayMonth(value: string | null | undefined): string {
  if (!value) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  // Midnight of that date on the phone's own calendar is that date there.
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(value);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
