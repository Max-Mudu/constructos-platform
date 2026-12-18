// Type-only imports: erased at compile time, so importing this file never
// loads the SDK. The runtime module is loaded lazily in loadSdk().
//
// This module reads no environment variable and no database: the server passes
// its settings in (extractor/index.ts), and the verification harness
// (tools/ai-verify) uses it on a developer machine without a database.
import type Anthropic from '@anthropic-ai/sdk';
import { DailyReportDraftV1 } from '../content.schema';
import { costFromUsage, roundUsd, upperBoundCostAnyModelUsd, upperBoundCostUsd } from './cost';
import { DAILY_REPORT_DRAFT_JSON_SCHEMA, DAILY_REPORT_DRAFT_JSON_SCHEMA_NO_INCIDENTS } from './draft-json-schema';
import {
  buildUserMessage, PROMPT_VERSION, PROMPT_VERSION_NO_INCIDENTS, SYSTEM_PROMPT, SYSTEM_PROMPT_NO_INCIDENTS,
} from './prompt';
import { findUnsupportedNumbers } from './provenance';
import {
  ExtractionContext,
  ExtractionError,
  ExtractionErrorCode,
  ExtractionInput,
  ExtractionResult,
  ExtractionUsage,
  ReportExtractor,
} from './types';

type Sdk = typeof import('@anthropic-ai/sdk');
type RequestOptions = Anthropic.RequestOptions;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type MessageCreateParamsNonStreaming = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** The slice of the Anthropic client this adapter uses; tests inject a stub. */
export interface AnthropicMessagesClient {
  beta: {
    messages: {
      create(
        body: MessageCreateParamsNonStreaming,
        options?: RequestOptions,
      ): PromiseLike<BetaMessage & { _request_id?: string | null }>;
    };
  };
}

export type ExtractionEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Structured log sink. Receives only an event name and metadata (codes, HTTP
 * status, request id, error class name, counts): never the prompt, the notes,
 * model output or a credential.
 */
export type ExtractorLogger = (event: string, meta: Record<string, string | number | boolean | null>) => void;

/**
 * How the default client authenticates:
 *  - `{ apiKey }`: only this key. The server passes ANTHROPIC_API_KEY here, so
 *    the SDK reads no other variable and no credential profile.
 *  - `'sdk-default'`: the SDK's own chain (ANTHROPIC_API_KEY, then
 *    ANTHROPIC_AUTH_TOKEN, then a credential profile such as the one
 *    `ant auth login` writes). Only the verification harness uses it.
 *  - `null`: no credentials. extract() fails with AI_UNAVAILABLE and no client
 *    is created.
 */
export type ExtractorCredentials = { apiKey: string } | 'sdk-default' | null;

export interface AnthropicReportExtractorOptions {
  /** Injected client (tests). Default: a new SDK client, created on first use. */
  client?: AnthropicMessagesClient;
  /** Credentials for the default client. Ignored when `client` is given. Default null. */
  credentials?: ExtractorCredentials;
  /** Default: DEFAULT_EXTRACTION_MODEL. The server passes DAILY_REPORT_AI_MODEL. */
  model?: string;
  /**
   * Per-attempt timeout in ms. Default 45000 (the server passes
   * DAILY_REPORT_AI_TIMEOUT_MS). Each attempt is clamped to what is left of
   * `deadlineMs`.
   */
  timeoutMs?: number;
  /**
   * Total budget for one extract() call in ms: every attempt, SDK retry
   * backoff and any server-side fallback re-run. Default 80000, which keeps
   * it below the browser's 90 s request timeout (and the dev proxy's 120 s),
   * so the server never stores a draft the user already gave up waiting for.
   * On expiry the request is aborted and extract() throws AI_UNAVAILABLE.
   */
  deadlineMs?: number;
  /** SDK retries for the default client (429 / 5xx / connection). Default 1. */
  maxRetries?: number;
  /** Default 16000. Non-streaming, so it stays well under SDK HTTP timeouts. */
  maxTokens?: number;
  /** output_config.effort; null omits it (model default). Default 'low'. */
  effort?: ExtractionEffort | null;
  /**
   * Server-side refusal fallback (`fallbacks: "default"`, beta header
   * server-side-fallback-2026-07-01). On a policy decline the API re-runs the
   * request on the server-defined fallback model within the same call, and
   * `response.model` reports the model that actually answered. Default:
   * supportsServerSideFallback(model), so only a model on
   * SERVER_SIDE_FALLBACK_MODELS asks for it. False sends neither the header
   * nor the parameter.
   */
  serverSideFallback?: boolean;
  logger?: ExtractorLogger;
}

export const DEFAULT_EXTRACTION_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_EXTRACTION_TIMEOUT_MS = 45_000;
export const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Owner decision AI-a: inference for AI drafting runs only in the United
 * States. Sent as `inference_geo` on every request, so a key whose workspace
 * does not allow "us" gets a 400 and nothing is processed. An answer whose
 * `usage.inference_geo` is anything else, or missing, is not used (AI_ERROR).
 * A constant, not a setting: changing it takes a reviewed code change.
 * https://platform.claude.com/docs/en/manage-claude/data-residency
 */
export const REQUIRED_INFERENCE_GEO = 'us';

/**
 * The models whose requests ask for server-side refusal fallback: only those
 * the Claude API model migration guide documents as supporting it.
 *  - claude-sonnet-5-5: "configure fallback; only `cyber` and `frontier_llm`
 *    declines are retried by server-side fallback".
 * Not claude-haiku-5-5: "There is no server-side fallback for Claude Haiku 5.5
 * - don't add the `fallbacks` parameter to its requests". Any model id not
 * listed here, exactly as written, is sent without fallback.
 */
export const SERVER_SIDE_FALLBACK_MODELS: readonly string[] = Object.freeze(['claude-sonnet-5-5']);

/** True only for a model id on SERVER_SIDE_FALLBACK_MODELS (exact match). */
export function supportsServerSideFallback(model: string): boolean {
  return SERVER_SIDE_FALLBACK_MODELS.includes(model);
}
export const DEFAULT_MAX_TOKENS = 16_000;
/** Below the web client's 90 s request timeout (packages/web/src/lib/daily-report-api.ts). */
export const DEFAULT_EXTRACT_DEADLINE_MS = 80_000;

/**
 * The 400 a spend limit set in the Console returns has no error code; the
 * documented message starts with one of these (platform.claude.com/docs/en/api/rate-limits,
 * "Setting your own spend limit"). Should the wording change, such a response
 * falls back to AI_ERROR, which also keeps the notes and offers manual entry.
 */
const USER_SPEND_LIMIT_MESSAGES = [
  'You have reached your specified API usage limits',
  'You have reached your specified workspace API usage limits',
];
/** 429 codes that mean the account's spend cap, not a rate limit (api/$shared ErrorDetails). */
const SPEND_CAP_CODES = new Set(['enforced_spend_limit_reached', 'contract_spend_limit_reached']);

/** Internal marker for the overall deadline; only its class name is ever logged. */
class ExtractDeadlineExceeded extends Error {}

let sdkPromise: Promise<Sdk> | null = null;
function loadSdk(): Promise<Sdk> {
  if (!sdkPromise) {
    sdkPromise = import('@anthropic-ai/sdk').catch((err: unknown) => {
      sdkPromise = null;
      throw err;
    });
  }
  return sdkPromise;
}

const defaultLogger: ExtractorLogger = (event, meta) => {
  console.warn(`[daily-report-ai] ${event}`, meta);
};

export class AnthropicReportExtractor implements ReportExtractor {
  readonly model: string;
  private readonly timeoutMs: number;
  private readonly deadlineMs: number;
  private readonly maxRetries: number;
  private readonly maxTokens: number;
  private readonly effort: ExtractionEffort | null;
  private readonly serverSideFallback: boolean;
  private readonly credentials: ExtractorCredentials;
  private readonly log: ExtractorLogger;
  private client: AnthropicMessagesClient | null;

  constructor(options: AnthropicReportExtractorOptions = {}) {
    this.client = options.client ?? null;
    this.credentials = options.credentials ?? null;
    this.model = options.model || DEFAULT_EXTRACTION_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS;
    this.deadlineMs = options.deadlineMs ?? DEFAULT_EXTRACT_DEADLINE_MS;
    this.maxRetries = options.maxRetries ?? 1;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.effort = options.effort === undefined ? 'low' : options.effort;
    this.serverSideFallback = options.serverSideFallback ?? supportsServerSideFallback(this.model);
    this.log = options.logger ?? defaultLogger;
  }

  /** The exact request body sent to the Messages API (exposed for tests). */
  buildRequest(rawInput: string, context: ExtractionContext, collectIncidents = true): MessageCreateParamsNonStreaming {
    return {
      model: this.model,
      max_tokens: this.maxTokens,
      // AI-a: US-only inference, whatever the workspace's default geo.
      inference_geo: REQUIRED_INFERENCE_GEO,
      // Stable, versioned system prompt; the breakpoint caches it when it is
      // long enough for the model's minimum cacheable prefix.
      system: [{
        type: 'text',
        text: collectIncidents ? SYSTEM_PROMPT : SYSTEM_PROMPT_NO_INCIDENTS,
        cache_control: { type: 'ephemeral' },
      }],
      // A single user turn and nothing after it: no assistant prefill.
      messages: [{ role: 'user', content: buildUserMessage(rawInput, context) }],
      output_config: {
        ...(this.effort ? { effort: this.effort } : {}),
        format: {
          type: 'json_schema',
          schema: collectIncidents ? DAILY_REPORT_DRAFT_JSON_SCHEMA : DAILY_REPORT_DRAFT_JSON_SCHEMA_NO_INCIDENTS,
        },
      },
      // No thinking, temperature, top_p or top_k: thinking is adaptive by
      // default on current models, and sampling parameters are rejected.
      ...(this.serverSideFallback
        ? { betas: [SERVER_SIDE_FALLBACK_BETA], fallbacks: 'default' as const }
        : {}),
    };
  }

  private createClient(sdk: Sdk): AnthropicMessagesClient {
    const credentials = this.credentials;
    if (credentials === null) throw new MissingCredentials();
    return new sdk.default({
      ...(credentials === 'sdk-default' ? {} : { apiKey: credentials.apiKey }),
      timeout: this.timeoutMs,
      maxRetries: this.maxRetries,
      // The SDK's own logging is off whatever ANTHROPIC_LOG says: at debug
      // level it would print request bodies, which hold the notes.
      logLevel: 'off',
    });
  }

  async extract(input: ExtractionInput): Promise<ExtractionResult> {
    const collectIncidents = input.collectIncidents ?? true;
    const deadlineAt = Date.now() + this.deadlineMs;

    if (!this.client && this.credentials === null) {
      this.log('no credentials', { code: 'AI_UNAVAILABLE' });
      throw new ExtractionError('AI_UNAVAILABLE');
    }

    let sdk: Sdk;
    try {
      sdk = await loadSdk();
    } catch (err) {
      this.log('sdk load failed', { code: 'AI_UNAVAILABLE', errorName: errorName(err) });
      throw new ExtractionError('AI_UNAVAILABLE');
    }

    let client: AnthropicMessagesClient;
    try {
      client = this.client ??= this.createClient(sdk);
    } catch (err) {
      // The message is not logged: it may describe configuration, and errors
      // are logged by class only.
      this.log('client init failed', { code: 'AI_UNAVAILABLE', errorName: errorName(err) });
      throw new ExtractionError('AI_UNAVAILABLE');
    }

    const request = this.buildRequest(input.rawInput, input.context, collectIncidents);
    const startedAt = Date.now();
    let response: BetaMessage & { _request_id?: string | null };
    // One overall deadline for every attempt, SDK retry backoff (the SDK's
    // retry sleep honours the signal) and any server-side fallback re-run.
    // The signal aborts the HTTP request; the race guard settles even if a
    // client ignores the signal. The timer is always cleared.
    const controller = new AbortController();
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) throw new ExtractDeadlineExceeded();
      const deadline = new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(() => {
          controller.abort();
          reject(new ExtractDeadlineExceeded());
        }, remainingMs);
      });
      response = await Promise.race([
        client.beta.messages.create(request, {
          // No single attempt may outlive the remaining budget.
          timeout: Math.max(1, Math.min(this.timeoutMs, remainingMs)),
          signal: controller.signal,
        }),
        deadline,
      ]);
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      // Deadline hit (our marker, or the SDK's APIUserAbortError after our
      // abort): the same code as an SDK timeout.
      const timedOut = err instanceof ExtractDeadlineExceeded || controller.signal.aborted
        || err instanceof sdk.APIConnectionTimeoutError;
      const code: ExtractionErrorCode = timedOut ? 'AI_UNAVAILABLE' : mapSdkError(sdk, err);
      this.log('request failed', {
        code,
        status: err instanceof sdk.APIError && typeof err.status === 'number' ? err.status : null,
        requestId: err instanceof sdk.APIError ? (err.requestID ?? null) : null,
        providerCode: err instanceof sdk.APIError ? (err.errorCode ?? null) : null,
        errorName: errorName(err),
        latencyMs,
      });
      // No response came back, but the provider may have done (and billed)
      // the work before the timeout: count the most it could have cost.
      throw new ExtractionError(code, timedOut ? this.upperBoundUsage(request, latencyMs) : undefined);
    } finally {
      clearTimeout(deadlineTimer);
    }
    const latencyMs = Date.now() - startedAt;
    const requestId = response._request_id ?? null;
    const stopReason = response.stop_reason ?? null;
    const usage = this.usageOf(response, latencyMs, requestId, stopReason);

    // AI-a: an answer that does not report US inference is not used, whatever
    // it holds. Checked first. Its tokens were billed, so the usage is passed on.
    if (usage.inferenceGeo !== REQUIRED_INFERENCE_GEO) {
      this.log('inference geo not us', {
        code: 'AI_ERROR', stopReason, requestId, model: response.model ?? null, inferenceGeo: usage.inferenceGeo ?? null,
      });
      throw new ExtractionError('AI_ERROR', usage);
    }

    const fail = (reason: string, extra: Record<string, string | number | null> = {}): never => {
      this.log('no draft', { code: 'AI_NO_DRAFT', reason, stopReason, requestId, model: response.model ?? null, ...extra });
      // A response arrived, so its tokens were billed: pass the usage on.
      throw new ExtractionError('AI_NO_DRAFT', usage);
    };

    if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence') {
      // refusal (whole fallback chain declined), max_tokens (truncated JSON),
      // context window exceeded, or anything unexpected.
      fail('stop_reason', stopReason === 'refusal' ? { category: response.stop_details?.category ?? null } : {});
    }

    const text = finalText(response);
    if (text === null) fail('no_text');

    let parsed: unknown;
    try {
      parsed = JSON.parse(text as string);
    } catch {
      fail('invalid_json');
    }

    const result = DailyReportDraftV1.safeParse(parsed);
    if (!result.success) {
      // Issue paths and codes are schema locations, not user or model text.
      fail('schema', {
        issues: result.error.issues.length,
        firstIssue: result.error.issues[0]
          ? `${result.error.issues[0].code}@${result.error.issues[0].path.join('.')}`
          : null,
      });
      throw new ExtractionError('AI_NO_DRAFT', usage); // unreachable; narrows `result`
    }

    const draft = result.data;
    return {
      draft,
      unsupportedNumbers: findUnsupportedNumbers(draft, input.rawInput),
      // The model that actually answered (differs from this.model after a fallback).
      model: response.model || this.model,
      promptVersion: collectIncidents ? PROMPT_VERSION : PROMPT_VERSION_NO_INCIDENTS,
      usage,
    };
  }

  private usageOf(
    response: BetaMessage, latencyMs: number, requestId: string | null, stopReason: string | null,
  ): ExtractionUsage {
    const usage = response.usage;
    const cost = costFromUsage(usage, this.model, response.model);
    return {
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      cacheReadInputTokens: usage?.cache_read_input_tokens ?? 0,
      cacheCreationInputTokens: usage?.cache_creation_input_tokens ?? 0,
      latencyMs,
      stopReason,
      requestId,
      attempts: cost.attempts,
      fallbackUsed: cost.fallbackUsed,
      inferenceGeo: cost.inferenceGeo,
      estimatedCostUsd: cost.estimatedCostUsd,
      costBasis: 'reported',
    };
  }

  /**
   * The most one extract() call can cost, for staying under a spend limit
   * (tools/ai-verify): every SDK attempt with the whole prompt uncached and
   * max_tokens of output at the model's prices, plus, only when the request
   * asks for server-side fallback, a re-run of each attempt on a fallback
   * model at the highest listed prices, all at the US-only inference rate.
   */
  maxCostUsd(input: ExtractionInput): number {
    const request = this.buildRequest(input.rawInput, input.context, input.collectIncidents ?? true);
    const chars = requestPromptChars(request);
    const perAttempt = upperBoundCostUsd(this.model, chars, this.maxTokens, 'us')
      + (this.serverSideFallback ? upperBoundCostAnyModelUsd(chars, this.maxTokens, 'us') : 0);
    return roundUsd(perAttempt * (this.maxRetries + 1));
  }

  /** Every SDK attempt (1 + maxRetries) at its most: prompt uncached plus max_tokens of output, at the US-only rate. */
  private upperBoundUsage(request: MessageCreateParamsNonStreaming, latencyMs: number): ExtractionUsage {
    const perAttempt = upperBoundCostUsd(this.model, requestPromptChars(request), this.maxTokens, REQUIRED_INFERENCE_GEO);
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      latencyMs,
      stopReason: null,
      requestId: null,
      estimatedCostUsd: roundUsd(perAttempt * (this.maxRetries + 1)),
      costBasis: 'upper_bound',
    };
  }
}

/** No credentials were configured for the default client. */
/** Characters of everything a request sends as prompt: the system prompt, the messages and the output schema. */
export function requestPromptChars(request: MessageCreateParamsNonStreaming): number {
  return JSON.stringify(request.system).length + JSON.stringify(request.messages).length
    + JSON.stringify(request.output_config).length;
}

class MissingCredentials extends Error {}

/**
 * Text of the answering model. After a server-side fallback the content can
 * hold a declined model's partial output, then a `fallback` block, then the
 * fallback model's answer: only text after the last `fallback` block counts.
 */
function finalText(response: BetaMessage): string | null {
  const blocks = response.content ?? [];
  let start = 0;
  blocks.forEach((block, i) => {
    if (block.type === 'fallback') start = i + 1;
  });
  const texts: string[] = [];
  for (const block of blocks.slice(start)) {
    if (block.type === 'text') texts.push(block.text);
  }
  return texts.length > 0 ? texts.join('') : null;
}

/**
 * A spend limit or billing stop of the provider account: every request fails
 * until it is raised, paid or resets, so retrying is pointless.
 */
function isSpendLimit(err: InstanceType<Sdk['APIError']>): boolean {
  if (err.status === 402) return true; // billing_error
  // The tier's monthly spend cap: a 429 whose error_code names it (no retry-after).
  if (err.status === 429 && err.errorCode !== null && SPEND_CAP_CODES.has(err.errorCode)) return true;
  if (err.status === 400 && err.type === 'invalid_request_error') {
    const message = String(err.apiMessage ?? '');
    return USER_SPEND_LIMIT_MESSAGES.some((prefix) => message.startsWith(prefix));
  }
  return false;
}

/**
 * Most specific first. Timeouts (APIConnectionTimeoutError ⊂ APIConnectionError)
 * and our own deadline are handled by the caller.
 */
function mapSdkError(sdk: Sdk, err: unknown): ExtractionErrorCode {
  if (err instanceof sdk.APIConnectionError) return 'AI_UNAVAILABLE';
  if (err instanceof sdk.APIError) {
    if (isSpendLimit(err)) return 'AI_PAUSED';
    // A missing, revoked or under-privileged key: a configuration problem.
    if (err.status === 401 || err.status === 403) return 'AI_UNAVAILABLE';
    if (err instanceof sdk.RateLimitError || err instanceof sdk.OverloadedError) return 'AI_BUSY';
    return 'AI_ERROR';
  }
  // Raised by the client before any request was sent, such as credentials
  // that could not be resolved (the SDK throws a plain Error for that).
  if (err instanceof sdk.AnthropicError) return 'AI_UNAVAILABLE';
  if (err instanceof Error && err.message.startsWith('Could not resolve authentication method')) return 'AI_UNAVAILABLE';
  return 'AI_ERROR';
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}
