import { readFileSync } from 'fs';
import { env } from '../../../utils/env';
import { AnthropicReportExtractor, supportsServerSideFallback } from './anthropic';
import { FakeReportExtractor, FakeDraftInput } from './fake';
import { ExtractionError, ExtractionResult, ReportExtractor } from './types';

export * from './types';
export { AnthropicReportExtractor, DEFAULT_EXTRACTION_MODEL } from './anthropic';
export type {
  AnthropicMessagesClient, AnthropicReportExtractorOptions, ExtractorCredentials, ExtractorLogger, ExtractionEffort,
} from './anthropic';
export { FakeReportExtractor, FAKE_MODEL } from './fake';
export type { FakeDraftInput, FakeExtractorCall, FakeExtractorOptions } from './fake';
export {
  PROMPT_VERSION, PROMPT_VERSION_NO_INCIDENTS, SYSTEM_PROMPT, SYSTEM_PROMPT_NO_INCIDENTS, buildUserMessage, neutraliseDelimiters,
} from './prompt';
export { findUnsupportedNumbers } from './provenance';
export { DAILY_REPORT_DRAFT_JSON_SCHEMA, DAILY_REPORT_DRAFT_JSON_SCHEMA_NO_INCIDENTS } from './draft-json-schema';
export { redactForAi } from './redact';
export { findHealthTerms } from './health-terms';
export { MAX_NOTES_CHARS, NotesTooLongForAiError } from './limits';
export { pseudonymise } from './pseudonymise';
export type { CompanyRecords } from './pseudonymise';
export {
  PROVIDER_FIELDS, extractionInputFrom, healthTermsBlockingAi, minimiseForAi, pickProviderFields, previewHashOf,
} from './pre-send';
export type { MinimisedForAi, ProviderPayload, RemovedCounts } from './pre-send';

/** AI turned off: every extraction fails with AI_DISABLED and the report stays manual. */
export class DisabledReportExtractor implements ReportExtractor {
  async extract(): Promise<ExtractionResult> {
    throw new ExtractionError('AI_DISABLED');
  }
}

/**
 * The extractor for the configured provider (env.DAILY_REPORT_AI_PROVIDER):
 *  - 'disabled'  → DisabledReportExtractor (throws AI_DISABLED)
 *  - 'fake'      → FakeReportExtractor (deterministic, no network)
 *  - 'anthropic' → AnthropicReportExtractor with the env model and timeout
 *    (refusal fallback only for a model on SERVER_SIDE_FALLBACK_MODELS),
 *    authenticated with ANTHROPIC_API_KEY only. Without a key it fails every
 *    call with AI_UNAVAILABLE and never creates a client (ai-drafting.ts
 *    reports AI drafting as not configured before that).
 *
 * The Anthropic SDK is loaded only inside AnthropicReportExtractor.extract(),
 * via `await import('@anthropic-ai/sdk')`, so it is never loaded in fake or
 * disabled mode.
 */
export function getReportExtractor(): ReportExtractor {
  switch (env.DAILY_REPORT_AI_PROVIDER) {
    case 'anthropic': {
      const apiKey = (process.env['ANTHROPIC_API_KEY'] ?? '').trim();
      return new AnthropicReportExtractor({
        credentials: apiKey ? { apiKey } : null,
        model: env.DAILY_REPORT_AI_MODEL,
        timeoutMs: env.DAILY_REPORT_AI_TIMEOUT_MS,
        // Refusal fallback only for models that support it (never claude-haiku-5-5).
        serverSideFallback: supportsServerSideFallback(env.DAILY_REPORT_AI_MODEL),
      });
    }
    case 'fake':
      // Local demos may supply a canned draft; production never runs 'fake' (env.ts).
      return env.DAILY_REPORT_AI_FAKE_DRAFT_FILE
        ? new FakeReportExtractor(JSON.parse(readFileSync(env.DAILY_REPORT_AI_FAKE_DRAFT_FILE, 'utf8')) as FakeDraftInput)
        : new FakeReportExtractor();
    case 'disabled':
    default:
      return new DisabledReportExtractor();
  }
}
