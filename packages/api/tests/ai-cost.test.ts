/**
 * Estimated cost of AI drafting from the usage the Messages API reports
 * (extractor/cost.ts). Prices checked against the Claude API pricing page on
 * 17 Dec 2026. Pure functions: no database, no network.
 */
import {
  costFromUsage, estimateAttemptCostUsd, MODEL_PRICES, normaliseModelId, upperBoundCostUsd,
} from '../src/services/daily-report/extractor/cost';

const tokens = (over: Partial<Parameters<typeof estimateAttemptCostUsd>[1]> = {}) => ({
  inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreation5mInputTokens: 0, cacheCreation1hInputTokens: 0, ...over,
});
const M = 1_000_000;
/** 100,000 tokens: within Claude Haiku 5.5's standard-price prompt length. */
const N = 100_000;

describe('price table', () => {
  it.each([
    // model, input, 5m write, 1h write, cache read, output (USD per million tokens)
    ['claude-sonnet-5-5', 2, 2.5, 4, 0.1, 10],
    ['claude-haiku-5-5', 0.1, 0.125, 0.2, 0.01, 0.5],
    ['claude-opus-5-5', 4, 5, 8, 0.2, 20],
    ['claude-sonnet-5', 2, 2.5, 4, 0.2, 10],
    ['claude-fable-5-2', 8, 10, 16, 0.2, 40],
    ['claude-haiku-4-5', 1, 1.25, 2, 0.1, 5],
  ] as const)('%s', (model, input, w5, w1, read, output) => {
    expect(MODEL_PRICES[model]).toMatchObject({ input, cacheWrite5m: w5, cacheWrite1h: w1, cacheRead: read, output });
    const per = (t: Parameters<typeof tokens>[0]) => estimateAttemptCostUsd(model, tokens(t), null).costUsd * (M / N);
    expect(per({ inputTokens: N })).toBeCloseTo(input, 4);
    expect(per({ outputTokens: N })).toBeCloseTo(output, 4);
    expect(per({ cacheReadInputTokens: N })).toBeCloseTo(read, 4);
    expect(per({ cacheCreation5mInputTokens: N })).toBeCloseTo(w5, 4);
    expect(per({ cacheCreation1hInputTokens: N })).toBeCloseTo(w1, 4);
  });

  it('Claude Haiku 5.5 prompts over 100,000 tokens use its long-context prices', () => {
    const short = estimateAttemptCostUsd('claude-haiku-5-5', tokens({ inputTokens: 100_000, outputTokens: 1000 }), null);
    const long = estimateAttemptCostUsd('claude-haiku-5-5', tokens({ inputTokens: 60_000, cacheReadInputTokens: 40_001, outputTokens: 1000 }), null);
    // Rounded to whole millionths of a dollar.
    expect(short.costUsd).toBeCloseTo(100_000 * 0.1 / M + 1000 * 0.5 / M, 6);
    expect(long.costUsd).toBeCloseTo(60_000 * 0.5 / M + 40_001 * 0.05 / M + 1000 * 2.5 / M, 6);
  });

  it('US-only inference is 1.1x', () => {
    const base = estimateAttemptCostUsd('claude-sonnet-5-5', tokens({ inputTokens: M, outputTokens: M }), null).costUsd;
    const us = estimateAttemptCostUsd('claude-sonnet-5-5', tokens({ inputTokens: M, outputTokens: M }), 'us').costUsd;
    expect(base).toBeCloseTo(12, 6);
    expect(us).toBeCloseTo(13.2, 6);
  });

  it('accepts dated model ids and prices an unknown model at the highest listed prices', () => {
    expect(normaliseModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(estimateAttemptCostUsd('claude-haiku-4-5-20251001', tokens({ inputTokens: M }), null)).toEqual({ costUsd: 1, priceKnown: true });
    const unknown = estimateAttemptCostUsd('claude-future-9', tokens({ inputTokens: M, outputTokens: M }), null);
    expect(unknown.priceKnown).toBe(false);
    expect(unknown.costUsd).toBeCloseTo(10 + 50, 6); // highest input and output prices in the table
  });
});

describe('costFromUsage', () => {
  it('without iterations: the top-level usage, priced as the answering model', () => {
    const cost = costFromUsage({ input_tokens: 3000, output_tokens: 1500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 },
      'claude-sonnet-5-5', 'claude-sonnet-5-5');
    expect(cost.fallbackUsed).toBe(false);
    expect(cost.estimatedCostUsd).toBeCloseTo(3000 * 2 / M + 1500 * 10 / M + 2000 * 0.1 / M, 9);
  });

  it('sums every iteration: declined attempts on the requested model and the fallback model', () => {
    const cost = costFromUsage({
      input_tokens: 2500, output_tokens: 900,
      iterations: [
        { type: 'message', model: null, input_tokens: 2500, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        { type: 'fallback_message', model: 'claude-opus-5-5', input_tokens: 2500, output_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ],
    }, 'claude-sonnet-5-5', 'claude-opus-5-5');
    expect(cost.fallbackUsed).toBe(true);
    expect(cost.attempts.map((a) => a.model)).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(cost.estimatedCostUsd).toBeCloseTo((2500 * 2 + 120 * 10) / M + (2500 * 4 + 900 * 20) / M, 9);
  });

  it('splits cache writes into 1-hour and 5-minute writes', () => {
    const cost = costFromUsage({
      input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 3000,
      cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 1000 },
    }, 'claude-sonnet-5-5', 'claude-sonnet-5-5');
    expect(cost.estimatedCostUsd).toBeCloseTo(2000 * 2.5 / M + 1000 * 4 / M, 9);
  });

  it('applies US-only inference to every attempt', () => {
    const cost = costFromUsage({ input_tokens: M, output_tokens: 0, inference_geo: 'us' }, 'claude-sonnet-5-5', 'claude-sonnet-5-5');
    expect(cost.inferenceGeo).toBe('us');
    expect(cost.estimatedCostUsd).toBeCloseTo(2.2, 6);
  });

  it('treats missing or malformed counts as 0', () => {
    expect(costFromUsage(undefined, 'claude-sonnet-5-5', null).estimatedCostUsd).toBe(0);
    expect(costFromUsage({ input_tokens: -5, output_tokens: 'x' }, 'claude-sonnet-5-5', null).estimatedCostUsd).toBe(0);
  });
});

describe('upperBoundCostUsd', () => {
  it('prices the whole prompt as uncached input plus max_tokens of output', () => {
    // 4000 characters → at most 2000 tokens; 16,000 output tokens; Sonnet 5.5.
    expect(upperBoundCostUsd('claude-sonnet-5-5', 4000, 16_000)).toBeCloseTo(2000 * 2 / M + 16_000 * 10 / M, 9);
  });
});
