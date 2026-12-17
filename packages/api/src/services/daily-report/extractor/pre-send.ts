import { createHmac } from 'node:crypto';
import { findHealthTerms } from './health-terms';
import { MAX_NOTES_CHARS, assertScanLength } from './limits';
import { neutraliseDelimiters } from './prompt';
import { CompanyRecords, NO_RECORDS, pseudonymise } from './pseudonymise';
import { redactForAi } from './redact';
import type { ExtractionInput } from './types';

/**
 * What leaves the server for one AI draft. The provider request is built from
 * these fields of the report and nothing else:
 *
 *  - notes:      the supervisor's notes after identifiers are removed
 *                (redact.ts) and names from records the user may read are
 *                replaced with placeholders (pseudonymise.ts, ai-records.ts)
 *  - reportDate: YYYY-MM-DD
 *  - timezone:   the company's IANA time zone
 *
 * No ids, project or site names, worker, user, contractor, supplier or
 * delivery records, phone or ID numbers, wages or rates, locations, photos or
 * file names. Used by the API and by the verification harness
 * (tools/ai-verify), so both send exactly the same thing.
 */
export const PROVIDER_FIELDS = ['notes', 'reportDate', 'timezone'] as const;
export type ProviderField = typeof PROVIDER_FIELDS[number];
export type ProviderPayload = Readonly<Record<ProviderField, string>>;

/** What was taken out of the notes, by kind (counts only). */
export interface RemovedCounts {
  names:      number;
  email:      number;
  phone:      number;
  pin:        number;
  idNumber:   number;
  account:    number;
  paymentRef: number;
}

export interface MinimisedForAi {
  payload: ProviderPayload;
  removed: RemovedCounts;
  /** Puts the names back into the returned draft. Holds the mapping for this request only. */
  restore<T>(value: T): T;
}

export interface ReportForAi {
  rawInput:   string;
  reportDate: string;
  timezone:   string;
}

/** A new object with exactly the allowed fields, each as a string; anything else in `source` is dropped. */
export function pickProviderFields(source: Readonly<Record<string, unknown>>): ProviderPayload {
  const payload = {} as Record<ProviderField, string>;
  for (const field of PROVIDER_FIELDS) payload[field] = String(source[field] ?? '');
  return Object.freeze(payload);
}

/**
 * The notes as sent and what was taken out. `records` are the records the
 * user may read (ai-records.ts). Throws NotesTooLongForAiError for notes
 * longer than MAX_NOTES_CHARS: they are refused, never cut.
 */
export function minimiseForAi(report: ReportForAi, records: CompanyRecords = NO_RECORDS): MinimisedForAi {
  assertScanLength(String(report.rawInput ?? ''), MAX_NOTES_CHARS);
  const redacted = redactForAi(report.rawInput);
  const named = pseudonymise(redacted.text, records);
  // Exactly the text the request carries in its notes block (prompt.ts applies the same, idempotently).
  const notes = neutraliseDelimiters(named.text).trim();
  return {
    payload: pickProviderFields({ notes, reportDate: report.reportDate, timezone: report.timezone }),
    removed: {
      names:      named.counts.names,
      email:      redacted.counts.email,
      phone:      redacted.counts.phone + named.counts.phone,
      pin:        redacted.counts.pin,
      idNumber:   redacted.counts.idNumber + named.counts.idNumber,
      account:    redacted.counts.account,
      paymentRef: redacted.counts.paymentRef,
    },
    restore: named.restore,
  };
}

/** The extractor's input: built from the payload's fields only. */
export function extractionInputFrom(payload: ProviderPayload, collectIncidents: boolean): ExtractionInput {
  return {
    rawInput: payload.notes,
    context:  { reportDate: payload.reportDate, timezone: payload.timezone },
    collectIncidents,
  };
}

/**
 * Identifies the exact text the user reviewed before sending (POST
 * …/extract/preview): sending is refused unless the text to send still has
 * this hash. Keyed with a server-side key (daily-report.service.ts), so only
 * the preview gives a hash that sending accepts.
 */
export function previewHashOf(key: Buffer | string, reportId: string, payload: ProviderPayload): string {
  return createHmac('sha256', key)
    .update(JSON.stringify(['ai-preview-v2', reportId, ...PROVIDER_FIELDS.map((field) => payload[field])]))
    .digest('hex');
}

/**
 * Health or injury words in the notes as they would be sent, while
 * SENSITIVE_DATA_FIELDS is disabled ([] when drafting may go ahead). Words
 * that are part of the project or site name (`names`) do not count.
 */
export function healthTermsBlockingAi(notes: string, names: readonly string[], sensitiveFieldsEnabled: boolean): string[] {
  if (sensitiveFieldsEnabled) return [];
  return findHealthTerms(notes, names);
}
