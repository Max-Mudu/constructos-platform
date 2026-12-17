/**
 * Length limits for the text the AI drafting checks read (redact.ts,
 * pseudonymise.ts, health-terms.ts). Every pattern in those files takes time
 * in proportion to the length of the text, and the text is bounded here.
 */

/** The most notes one report holds and one AI draft takes, in characters. */
export const MAX_NOTES_CHARS = 20_000;

/**
 * The longest text a check reads. Markers and placeholders make the notes as
 * sent longer than the notes as written ("[ID number removed]" in place of a
 * six-digit number), by far less than this factor.
 */
export const MAX_SCAN_CHARS = 16 * MAX_NOTES_CHARS;

/** Notes longer than the limits are refused, never cut: a cut text could hide what a check looks for. */
export class NotesTooLongForAiError extends Error {
  constructor() {
    super(`Notes longer than ${MAX_NOTES_CHARS} characters are not sent for AI drafting`);
    this.name = 'NotesTooLongForAiError';
  }
}

/** Throws NotesTooLongForAiError when `text` is longer than `max` characters. */
export function assertScanLength(text: string, max: number = MAX_SCAN_CHARS): void {
  if (text.length > max) throw new NotesTooLongForAiError();
}
