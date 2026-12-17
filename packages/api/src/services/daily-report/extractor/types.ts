import { DailyReportDraftV1 } from '../content.schema';

/**
 * The report fields sent besides the notes (pre-send.ts PROVIDER_FIELDS): the
 * date and time zone only. No names, ids or other records.
 */
export interface ExtractionContext {
  reportDate: string; // YYYY-MM-DD
  timezone:   string; // IANA time zone
}

/** Tokens of one billed model attempt (an entry of `usage.iterations`, or the whole response). */
export interface ExtractionAttemptUsage {
  /** 'message', 'fallback_message', … as the API reports it; 'response' when the API sent no iterations. */
  type:                       string;
  model:                      string;
  inputTokens:                number;
  outputTokens:               number;
  cacheReadInputTokens:       number;
  cacheCreation5mInputTokens: number;
  cacheCreation1hInputTokens: number;
  estimatedCostUsd:           number;
  /** false when the model is not in the price table: the highest listed prices were used. */
  priceKnown:                 boolean;
}

export interface ExtractionUsage {
  /** Top-level usage: the attempt that produced the returned message. */
  inputTokens:              number;
  outputTokens:             number;
  cacheReadInputTokens:     number;
  cacheCreationInputTokens: number;
  latencyMs:                number;
  stopReason:               string | null;
  requestId:                string | null;
  /** Every billed attempt, including server-side fallback attempts. */
  attempts?:                ExtractionAttemptUsage[];
  /** A server-side fallback model ran (a `fallback_message` entry in usage.iterations). */
  fallbackUsed?:            boolean;
  inferenceGeo?:            string | null;
  /** Estimated cost of every attempt in USD (extractor/cost.ts). */
  estimatedCostUsd?:        number;
  /**
   * 'reported': from the usage the API returned. 'upper_bound': no response
   * arrived (timeout) although the request may have been billed, so the most
   * it could have cost is recorded.
   */
  costBasis?:               'reported' | 'upper_bound';
}

export interface UnsupportedNumber {
  path:  string; // e.g. "workCompleted[0].quantity"
  value: number;
}

export interface ExtractionResult {
  draft:         DailyReportDraftV1;
  /** Numbers in the draft that do not appear in the supervisor's notes. */
  unsupportedNumbers: UnsupportedNumber[];
  model:         string;
  promptVersion: string;
  usage:         ExtractionUsage;
}

export interface ExtractionInput {
  /** The notes as sent: identifiers removed and names replaced with placeholders (pre-send.ts). */
  rawInput: string;
  context:  ExtractionContext;
  /**
   * Ask the model for safety incidents. false while SENSITIVE_DATA_FIELDS is
   * disabled: the request then has no incidents list at all. Default true.
   */
  collectIncidents?: boolean;
}

export interface ReportExtractor {
  extract(input: ExtractionInput): Promise<ExtractionResult>;
}

export type ExtractionErrorCode =
  | 'AI_DISABLED' | 'AI_UNAVAILABLE' | 'AI_BUSY' | 'AI_NO_DRAFT' | 'AI_ERROR'
  /** The provider account has reached a spend limit: drafting is paused until it is raised or resets. */
  | 'AI_PAUSED';

/**
 * Every extraction failure. The message is the code; never model text or user
 * input. `usage` is set when the failed attempt was (or may have been) billed,
 * so its cost is still counted.
 */
export class ExtractionError extends Error {
  constructor(public readonly code: ExtractionErrorCode, public readonly usage?: ExtractionUsage) {
    super(code);
    this.name = 'ExtractionError';
  }
}
