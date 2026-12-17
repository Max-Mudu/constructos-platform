import type { ExtractionAttemptUsage } from './types';

/**
 * Estimated cost of AI drafting, from the token usage the Messages API
 * returns. It feeds the in-app monthly budget (DAILY_REPORT_AI_MONTHLY_BUDGET_USD)
 * and the operator usage report. The provider's invoice is authoritative; the
 * spend limit of the API workspace is the hard stop (docs/AI-ACTIVATION.md).
 *
 * Prices in USD per million tokens, from the Claude API pricing page
 * (platform.claude.com/docs/en/about-claude/pricing), checked 17 Dec 2026.
 * Update this table when the prices or the configured model change.
 *  - 5m / 1h cache writes: writing a prompt prefix to the 5-minute / 1-hour cache.
 *  - cacheRead: cache hits and refreshes.
 *  - Claude Haiku 5.5 prompts over 100,000 tokens (input + cache reads + cache
 *    writes of that attempt) use its higher prices.
 *  - US-only inference (usage.inference_geo "us") is 1.1x on every category.
 */
export interface ModelPrice {
  input:        number;
  output:       number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead:    number;
}

interface PriceEntry extends ModelPrice {
  longContext?: ModelPrice & { thresholdTokens: number };
}

const p = (input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number): ModelPrice =>
  ({ input, output, cacheWrite5m, cacheWrite1h, cacheRead });

export const MODEL_PRICES: Readonly<Record<string, PriceEntry>> = {
  'claude-fable-5-2':  p(8, 10, 16, 0.20, 40),
  'claude-mythos-5-2': p(8, 10, 16, 0.20, 40),
  'claude-fable-5-1':  p(10, 12.50, 20, 0.25, 50),
  'claude-mythos-5-1': p(10, 12.50, 20, 0.25, 50),
  'claude-fable-5':    p(10, 12.50, 20, 1, 50),
  'claude-mythos-5':   p(10, 12.50, 20, 1, 50),
  'claude-opus-5-5':   p(4, 5, 8, 0.20, 20),
  'claude-opus-5':     p(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-8':   p(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-7':   p(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-6':   p(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-5':   p(5, 6.25, 10, 0.50, 25),
  'claude-sonnet-5-5': p(2, 2.50, 4, 0.10, 10),
  'claude-sonnet-5':   p(2, 2.50, 4, 0.20, 10),
  'claude-sonnet-4-6': p(3, 3.75, 6, 0.30, 15),
  'claude-haiku-5-5':  { ...p(0.10, 0.125, 0.20, 0.01, 0.50), longContext: { ...p(0.50, 0.625, 1, 0.05, 2.50), thresholdTokens: 100_000 } },
  'claude-haiku-4-5':  p(1, 1.25, 2, 0.10, 5),
};

export const US_INFERENCE_MULTIPLIER = 1.1;

/** A model missing from the table is priced at the highest listed price of each category. */
const UNKNOWN_MODEL_PRICE: ModelPrice = (() => {
  const all = Object.values(MODEL_PRICES).flatMap((e) => (e.longContext ? [e, e.longContext] : [e]));
  const max = (k: keyof ModelPrice) => Math.max(...all.map((e) => e[k]));
  return { input: max('input'), output: max('output'), cacheWrite5m: max('cacheWrite5m'), cacheWrite1h: max('cacheWrite1h'), cacheRead: max('cacheRead') };
})();

/** "claude-haiku-4-5-20251001" → "claude-haiku-4-5": canonical ids may carry a date suffix. */
export function normaliseModelId(model: string): string {
  return model.trim().toLowerCase().replace(/-\d{8}$/, '');
}

export function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export interface AttemptTokens {
  inputTokens:                number;
  outputTokens:               number;
  cacheReadInputTokens:       number;
  cacheCreation5mInputTokens: number;
  cacheCreation1hInputTokens: number;
}

function costAtPrice(price: ModelPrice, tokens: AttemptTokens, inferenceGeo: string | null | undefined): number {
  const perMillion = tokens.inputTokens * price.input
    + tokens.outputTokens * price.output
    + tokens.cacheReadInputTokens * price.cacheRead
    + tokens.cacheCreation5mInputTokens * price.cacheWrite5m
    + tokens.cacheCreation1hInputTokens * price.cacheWrite1h;
  const geo = inferenceGeo === 'us' ? US_INFERENCE_MULTIPLIER : 1;
  return roundUsd((perMillion / 1_000_000) * geo);
}

export function estimateAttemptCostUsd(
  model: string, tokens: AttemptTokens, inferenceGeo: string | null | undefined,
): { costUsd: number; priceKnown: boolean } {
  const entry = MODEL_PRICES[normaliseModelId(model)];
  const promptTokens = tokens.inputTokens + tokens.cacheReadInputTokens
    + tokens.cacheCreation5mInputTokens + tokens.cacheCreation1hInputTokens;
  const price: ModelPrice = !entry
    ? UNKNOWN_MODEL_PRICE
    : entry.longContext && promptTokens > entry.longContext.thresholdTokens ? entry.longContext : entry;
  return { costUsd: costAtPrice(price, tokens, inferenceGeo), priceKnown: entry !== undefined };
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

function attemptTokens(raw: Record<string, unknown>): AttemptTokens {
  const creationTotal = count(raw['cache_creation_input_tokens']);
  const split = raw['cache_creation'] && typeof raw['cache_creation'] === 'object'
    ? raw['cache_creation'] as Record<string, unknown>
    : null;
  const oneHour = split ? Math.min(count(split['ephemeral_1h_input_tokens']), creationTotal) : 0;
  return {
    inputTokens:                count(raw['input_tokens']),
    outputTokens:               count(raw['output_tokens']),
    cacheReadInputTokens:       count(raw['cache_read_input_tokens']),
    // Whatever is not reported as a 1-hour write is priced as a 5-minute write.
    cacheCreation5mInputTokens: creationTotal - oneHour,
    cacheCreation1hInputTokens: oneHour,
  };
}

export interface UsageCost {
  attempts:         ExtractionAttemptUsage[];
  fallbackUsed:     boolean;
  inferenceGeo:     string | null;
  estimatedCostUsd: number;
}

/**
 * Cost of every attempt in a Messages API `usage` object. With server-side
 * fallback, `usage.iterations` lists each attempt (a declined attempt as a
 * `message` entry, the answering fallback model as `fallback_message`) and the
 * top-level counts describe only the attempt that produced the message, so the
 * iterations are summed when present. Declined attempts the provider does not
 * bill are still counted: the estimate can only err on the high side.
 */
export function costFromUsage(usage: unknown, requestedModel: string, responseModel: string | null | undefined): UsageCost {
  const u = usage && typeof usage === 'object' ? usage as Record<string, unknown> : {};
  const inferenceGeo = typeof u['inference_geo'] === 'string' ? u['inference_geo'] : null;
  const iterations = Array.isArray(u['iterations'])
    ? (u['iterations'] as unknown[]).filter((i): i is Record<string, unknown> => !!i && typeof i === 'object')
    : [];

  const entries: Array<{ type: string; model: string; tokens: AttemptTokens }> = iterations.length > 0
    ? iterations.map((it) => ({
      type: typeof it['type'] === 'string' ? it['type'] : 'unknown',
      // A `message` entry with a null model is the requested model.
      model: typeof it['model'] === 'string' && it['model'] ? it['model'] : (it['type'] === 'message' ? requestedModel : (responseModel || requestedModel)),
      tokens: attemptTokens(it),
    }))
    : [{ type: 'response', model: responseModel || requestedModel, tokens: attemptTokens(u) }];

  const attempts: ExtractionAttemptUsage[] = entries.map((e) => {
    const { costUsd, priceKnown } = estimateAttemptCostUsd(e.model, e.tokens, inferenceGeo);
    return { type: e.type, model: e.model, ...e.tokens, estimatedCostUsd: costUsd, priceKnown };
  });
  return {
    attempts,
    fallbackUsed: iterations.some((it) => it['type'] === 'fallback_message'),
    inferenceGeo,
    estimatedCostUsd: roundUsd(attempts.reduce((sum, a) => sum + a.estimatedCostUsd, 0)),
  };
}

/** A generous token estimate for text the API has not counted: 2 characters per token. */
export function upperBoundTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 2);
}

/**
 * The most one request could cost when no usage came back (for example a
 * timeout after the provider had started work): every prompt token uncached
 * plus max_tokens of output, at the model's prices.
 */
export function upperBoundCostUsd(model: string, promptChars: number, maxTokens: number, inferenceGeo: string | null = null): number {
  return estimateAttemptCostUsd(model, upperBoundAttempt(promptChars, maxTokens), inferenceGeo).costUsd;
}

/**
 * upperBoundCostUsd for an attempt whose model is not known in advance (a
 * server-side fallback model): the highest listed price of each category.
 */
export function upperBoundCostAnyModelUsd(promptChars: number, maxTokens: number, inferenceGeo: string | null = null): number {
  return costAtPrice(UNKNOWN_MODEL_PRICE, upperBoundAttempt(promptChars, maxTokens), inferenceGeo);
}

function upperBoundAttempt(promptChars: number, maxTokens: number): AttemptTokens {
  return {
    inputTokens: upperBoundTokens(promptChars),
    outputTokens: Math.max(0, maxTokens),
    cacheReadInputTokens: 0,
    cacheCreation5mInputTokens: 0,
    cacheCreation1hInputTokens: 0,
  };
}
