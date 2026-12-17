/**
 * AI drafting settings: parsing (a malformed value never stops the API and is
 * never echoed), production defaults, and that the provider key can reach
 * neither the parsed settings nor the logs. No network: the provider stays
 * 'fake' (the test environment) and the key used here is not a real key.
 */
import { Writable } from 'stream';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { testModeIsolationErrors } from '../src/utils/test-isolation';

const NOT_A_KEY = 'sk-ant-api03-NOTAREALKEY-test-only-000000000000000000000000';

/** Loads a fresh copy of env.ts with these variables set, then restores them. */
function loadEnvWith(vars: Record<string, string>): { env: any; problems: readonly string[]; keyConfigured: boolean } {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    let out!: { env: any; problems: readonly string[]; keyConfigured: boolean };
    jest.isolateModules(() => {
      const mod = require('../src/utils/env');
      out = { env: mod.env, problems: mod.aiSettingsProblems(), keyConfigured: mod.anthropicApiKeyConfigured() };
    });
    return out;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

describe('AI settings parsing', () => {
  it('defaults: no allowlist, no budget, no alert address, caps 25 per day and 300 per month', () => {
    const { env, problems } = loadEnvWith({});
    expect(env.DAILY_REPORT_AI_COMPANY_ALLOWLIST).toEqual([]);
    expect(env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD).toBeNull();
    expect(env.DAILY_REPORT_AI_ALERT_EMAIL).toBe('');
    expect(env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY).toBe(25);
    expect(env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY).toBe(300);
    expect(problems).toEqual([]);
  });

  it('reads valid values', () => {
    const { env, problems } = loadEnvWith({
      DAILY_REPORT_AI_COMPANY_ALLOWLIST: '0F8FAD5B-D9CB-469F-A165-70867728950E, 7c9e6679-7425-40de-944b-e07fc1f90ae7',
      DAILY_REPORT_AI_MONTHLY_BUDGET_USD: '20.50',
      DAILY_REPORT_AI_ALERT_EMAIL: 'ops@example.test',
      DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY: '20',
      DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY: '200',
    });
    expect(env.DAILY_REPORT_AI_COMPANY_ALLOWLIST).toEqual(['0f8fad5b-d9cb-469f-a165-70867728950e', '7c9e6679-7425-40de-944b-e07fc1f90ae7']);
    expect(env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD).toBe(20.5);
    expect(env.DAILY_REPORT_AI_ALERT_EMAIL).toBe('ops@example.test');
    expect(env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY).toBe(20);
    expect(env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY).toBe(200);
    expect(problems).toEqual([]);
  });

  it('a malformed value is ignored (failing closed), never stops the API and is never echoed', () => {
    const { env, problems } = loadEnvWith({
      DAILY_REPORT_AI_COMPANY_ALLOWLIST: 'SECRETISH-not-an-id,0f8fad5b-d9cb-469f-a165-70867728950e',
      DAILY_REPORT_AI_MONTHLY_BUDGET_USD: 'twenty-SECRETISH',
      DAILY_REPORT_AI_ALERT_EMAIL: 'SECRETISH no address',
      DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY: '-3',
      DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY: '1e9',
    });
    expect(env.DAILY_REPORT_AI_COMPANY_ALLOWLIST).toEqual(['0f8fad5b-d9cb-469f-a165-70867728950e']);
    expect(env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD).toBeNull();
    expect(env.DAILY_REPORT_AI_ALERT_EMAIL).toBe('');
    expect(env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY).toBe(25);
    expect(env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY).toBe(300);
    expect(problems).toHaveLength(5);
    expect(problems.join(' ')).not.toContain('SECRETISH');
    expect(problems.join(' ')).toContain('DAILY_REPORT_AI_MONTHLY_BUDGET_USD');
  });

  it('budget: zero, negative or more than two decimals is refused', () => {
    for (const bad of ['0', '-5', '1.234', '1,000']) {
      expect(loadEnvWith({ DAILY_REPORT_AI_MONTHLY_BUDGET_USD: bad }).env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD).toBeNull();
    }
  });

  it('the provider key is never copied into the parsed settings', () => {
    const { env, keyConfigured } = loadEnvWith({ ANTHROPIC_API_KEY: NOT_A_KEY });
    expect(keyConfigured).toBe(true);
    expect(JSON.stringify(env)).not.toContain(NOT_A_KEY);
    expect(loadEnvWith({ ANTHROPIC_API_KEY: '   ' }).keyConfigured).toBe(false);
  });
});

describe('defaults that keep AI drafting off', () => {
  it('the provider defaults to disabled outside tests, and tests still refuse anthropic', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '../src/utils/env.ts'), 'utf8') as string;
    expect(source).toMatch(/NODE_ENV === 'test' \? 'fake' : 'disabled'/);
    expect(testModeIsolationErrors({ storageDriver: 'local', s3Endpoint: '', smtpHost: '', aiProvider: 'anthropic' }))
      .toEqual(['DAILY_REPORT_AI_PROVIDER=anthropic is not allowed in test mode; use fake or disabled.']);
    expect(process.env['DAILY_REPORT_AI_PROVIDER']).toBe('fake');
    expect(process.env['ANTHROPIC_API_KEY']).toBeUndefined();
  });
});

describe('the provider key never reaches the logs', () => {
  let app: FastifyInstance;
  const lines: string[] = [];

  beforeAll(async () => {
    const stream = new Writable({ write(chunk, _enc, cb) { lines.push(chunk.toString()); cb(); } });
    app = await buildApp({ logStream: stream });
    await app.ready();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => { lines.length = 0; });

  it.each([
    ['apiKey', { apiKey: NOT_A_KEY }, true],
    ['nested apiKey', { options: { apiKey: NOT_A_KEY } }, true],
    ['authToken', { config: { authToken: NOT_A_KEY } }, true],
    ['ANTHROPIC_API_KEY', { ANTHROPIC_API_KEY: NOT_A_KEY }, true],
    ['nested ANTHROPIC_API_KEY', { env: { ANTHROPIC_API_KEY: NOT_A_KEY } }, true],
    ['x-api-key header', { headers: { 'x-api-key': NOT_A_KEY } }, true],
    // The request serializer keeps method and URL only: headers never reach the log.
    ['request x-api-key header', { req: { headers: { 'x-api-key': NOT_A_KEY } } }, false],
    ['request headers of an error', { err: Object.assign(new Error('boom'), { headers: { 'x-api-key': NOT_A_KEY }, options: { apiKey: NOT_A_KEY } }) }, true],
  ] as Array<[string, Record<string, unknown>, boolean]>)('%s is censored', (_name, payload, censored) => {
    app.log.error(payload, 'probe');
    const text = lines.join('');
    expect(text).toContain('probe'); // positive control: the line was written
    if (censored) expect(text).toContain('[redacted]');
    expect(text).not.toContain(NOT_A_KEY);
  });
});
