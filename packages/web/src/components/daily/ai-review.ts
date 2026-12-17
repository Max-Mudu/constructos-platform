/**
 * The check before AI drafting: the notice shown above the text to send, and
 * a plain summary of what was taken out of it. Pure, so it is unit tested.
 */
import type { AiRemovedCounts } from '@/lib/daily-report-types';

/** Shown above the text to send. A placeholder until the final text is approved. */
export const AI_NOTICE_TEXT = '[AI notice text pending legal approval]';

/** What is sent with the text: nothing else from the report. */
export const AI_SENT_FIELDS_TEXT = 'Only this text, the report date and the time zone are sent. Photos and other report details are not sent.';

const REMOVED: ReadonlyArray<readonly [Exclude<keyof AiRemovedCounts, 'names'>, string, string]> = [
  ['email', 'email address', 'email addresses'],
  ['phone', 'phone number', 'phone numbers'],
  ['pin', 'PIN', 'PINs'],
  ['idNumber', 'ID number', 'ID numbers'],
  ['account', 'account number', 'account numbers'],
  ['paymentRef', 'payment code', 'payment codes'],
];

const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0);

/**
 * e.g. ["3 names replaced with placeholders", "Removed: 1 phone number, 1 ID number"].
 * Empty when nothing was changed.
 */
export function describeRemoved(removed: Partial<AiRemovedCounts> | null | undefined): string[] {
  const lines: string[] = [];
  const names = count(removed?.names);
  if (names > 0) lines.push(`${names} ${names === 1 ? 'name' : 'names'} replaced with placeholders`);
  const parts = REMOVED
    .map(([key, one, many]) => [count(removed?.[key]), one, many] as const)
    .filter(([n]) => n > 0)
    .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  if (parts.length > 0) lines.push(`Removed: ${parts.join(', ')}`);
  return lines;
}
