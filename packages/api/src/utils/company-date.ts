import { Prisma } from '@prisma/client';

/**
 * Business dates follow the company's time zone (Company.timezone).
 *
 * Timestamps are stored in UTC and the server's own time zone never matters.
 * A calendar date ("YYYY-MM-DD", @db.Date) is held as UTC midnight of that
 * date and compared as a date; only the question "which day is it now?"
 * needs the company's zone.
 */

/** Today's date (YYYY-MM-DD) in the given IANA time zone; UTC if the zone is invalid. */
export function todayInTimeZone(timeZone: string, now: Date = new Date()): string {
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** The company's calendar date today, as a @db.Date value (UTC midnight of that date). */
export async function companyToday(
  db: Pick<Prisma.TransactionClient, 'company'>,
  companyId: string,
  now: Date = new Date(),
): Promise<Date> {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
  return new Date(`${todayInTimeZone(company?.timezone ?? 'UTC', now)}T00:00:00.000Z`);
}
