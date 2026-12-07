import type { UserRole } from '@/lib/types';
import { todayInTimeZone } from '@/lib/workflows-dates';

/**
 * Pay-period lock (API: /pay-period-lock, packages/api/src/services/pay-period-lock.service.ts).
 *
 * Labour and attendance dated on or before the closed date cannot be created,
 * edited or deleted. These role lists mirror the API's; the API enforces them.
 */
export const PAY_PERIOD_CLOSE_ROLES:  readonly UserRole[] = ['company_admin', 'finance_officer'];
export const PAY_PERIOD_REOPEN_ROLES: readonly UserRole[] = ['company_admin'];

export function canClosePayPeriod(role: UserRole | null | undefined): boolean {
  return !!role && PAY_PERIOD_CLOSE_ROLES.includes(role);
}

export function canReopenPayPeriod(role: UserRole | null | undefined): boolean {
  return !!role && PAY_PERIOD_REOPEN_ROLES.includes(role);
}

export interface PayPeriodLockEvent {
  id:                    number;
  action:                'close' | 'reopen';
  lockedThrough:         string | null;
  previousLockedThrough: string | null;
  reason:                string | null;
  createdById:           string;
  createdAt:             string;
}

export interface PayPeriodLock {
  lockedThrough: string | null;
  history:       PayPeriodLockEvent[];
}

/** "YYYY-MM-DD" shifted by `days` (calendar arithmetic, independent of any time zone). */
export function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The latest date a close may cover: yesterday in the company's time zone (the API's rule). */
export function latestClosableDate(timeZone: string, now: Date = new Date()): string {
  return addDays(todayInTimeZone(timeZone, now), -1);
}

/** "25 Nov 2026" for a "YYYY-MM-DD" date, without shifting it by the viewer's time zone. */
export function formatLockDate(ymd: string): string {
  return new Date(`${ymd}T00:00:00.000Z`).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}
