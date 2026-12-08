/**
 * Data-minimisation setting SENSITIVE_DATA_FIELDS (utils/env.ts): whether two
 * optional fields may be filled in. While it is 'disabled' (the production
 * default) the API refuses a new value for:
 *  - a worker's emergencyContactName and emergencyContactPhone
 *    (worker.service.ts);
 *  - a daily report's content.safety.incidents, and AI drafts store none
 *    (daily-report/daily-report.service.ts).
 * An empty value, clearing, and the value already stored on the record are
 * accepted, so nothing stored is lost and a form that sends its whole state
 * back keeps working. Reads and stored data are never changed.
 * GET /companies/me reports the setting so the web app can hide those fields.
 */
import { env } from './env';
import { AppError } from './errors';

export type SensitiveDataFields = 'disabled' | 'enabled';

/** The current setting, read at call time (tests set env.SENSITIVE_DATA_FIELDS). */
export function sensitiveDataFields(): SensitiveDataFields {
  return env.SENSITIVE_DATA_FIELDS;
}

export function sensitiveFieldsEnabled(): boolean {
  return env.SENSITIVE_DATA_FIELDS === 'enabled';
}

/** 400 for a value of a field this service does not collect. Names the field, never the value. */
export class FieldNotCollectedError extends AppError {
  constructor(public readonly field: string) {
    super(400, `${field} is not collected on this service. Leave it empty.`, 'FIELD_NOT_COLLECTED');
    this.name = 'FieldNotCollectedError';
  }
}

/** True when `next` would store text that is not already stored: not blank and different from `stored`. */
export function isNewText(next: string | null | undefined, stored: string | null | undefined): boolean {
  if (next === undefined || next === null || next.trim() === '') return false;
  return next !== (stored ?? null);
}
