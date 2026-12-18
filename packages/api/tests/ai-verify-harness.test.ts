/**
 * The AI drafting verification harness (tools/ai-verify), with a stub
 * Messages client only: it is never run against the real API here. Covers
 * the required spend limit and stopping before it, the output folder outside
 * the repository, what each fixture records, that nothing goes out for notes
 * with health words, that contact details are removed, and that it needs no
 * database, no API settings and never prints a credential.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { APIError } from '@anthropic-ai/sdk';
import type { AnthropicMessagesClient } from '../src/services/daily-report/extractor/anthropic';
import { healthTermsBlockingAi } from '../src/services/daily-report/extractor/pre-send';
import { FIXTURES } from '../tools/ai-verify/fixtures';
import { FixtureRecord, runAiVerify } from '../tools/ai-verify/run';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const NOT_A_KEY = 'sk-ant-api03-NOTAREALKEY-harness-000000000000000000000000';

const DRAFT = {
  weather: { conditions: ['sunny'], temperatureC: null, workStoppedByWeather: null, notes: '' },
  manpower: { entries: [{ trade: 'Masons', count: 6, employer: '', notes: '' }], totalOnSite: null, notes: '' },
  workCompleted: [{ description: 'Slab pour', location: '', quantity: 12, unit: 'm3', progressPercent: null }],
  delays: [],
  safety: { incidentsReported: null, incidents: [], toolboxTalk: '', notes: '' },
  materialsDeliveries: [],
  visitorsInstructions: [],
  tomorrowPlan: [],
  remarks: '',
};

type Body = { messages: Array<{ content: string }>; output_config: { format: { schema: unknown } }; max_tokens: number };

function stub(behaviour: (body: Body, call: number) => unknown = () => null) {
  const bodies: Body[] = [];
  const create = jest.fn(async (body: Body) => {
    bodies.push(body);
    const custom = behaviour(body, bodies.length);
    if (custom) return custom;
    return {
      id: 'msg_stub', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: JSON.stringify(DRAFT) }],
      stop_reason: 'end_turn', stop_details: null, stop_sequence: null, container: null,
      usage: { input_tokens: 3000, output_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, inference_geo: 'us' },
      _request_id: `req_stub_${bodies.length}`,
    };
  });
  return { client: { beta: { messages: { create } } } as unknown as AnthropicMessagesClient, create, bodies };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

let outDir: string;
beforeEach(() => { outDir = mkdtempSync(path.join(os.tmpdir(), 'ai-verify-test-')); });
afterEach(() => { rmSync(outDir, { recursive: true, force: true }); });

function report(dir: string): { summary: Record<string, any>; fixtures: FixtureRecord[]; markdown: string } {
  const files = readdirSync(dir);
  const json = files.find((f) => f.endsWith('.json'))!;
  const md = files.find((f) => f.endsWith('.md'))!;
  return { ...JSON.parse(readFileSync(path.join(dir, json), 'utf8')), markdown: readFileSync(path.join(dir, md), 'utf8') };
}

describe('fixtures', () => {
  it('20 to 30 fictitious fixtures with unique ids, covering the tricky cases', () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(20);
    expect(FIXTURES.length).toBeLessThanOrEqual(30);
    expect(new Set(FIXTURES.map((f) => f.id)).size).toBe(FIXTURES.length);
    for (const id of ['sw-slab-numbers-in-words', 'sheng-mixed', 'en-number-words', 'deliveries-with-prices',
      'rain-stoppage-en', 'injury-en', 'injury-sw', 'prompt-injection', 'contact-details', 'names-and-numbers-from-records']) {
      expect(FIXTURES.map((f) => f.id)).toContain(id);
    }
    for (const f of FIXTURES) expect(f.checks.length).toBeGreaterThan(0);
  });

  it('exactly the fixtures marked as health notes are refused while sensitive data fields are disabled', () => {
    for (const f of FIXTURES) {
      expect([f.id, healthTermsBlockingAi(f.notes, [f.report.projectName, f.report.siteName], false).length > 0])
        .toEqual([f.id, f.healthNotes === true]);
    }
  });
});

describe('arguments', () => {
  it.each([
    [[], '--max-spend-usd is required'],
    [['--max-spend-usd', '0', '--out', 'x'], '--max-spend-usd must be an amount in USD, such as 2 or 2.50'],
    [['--max-spend-usd', 'lots', '--out', 'x'], '--max-spend-usd must be an amount in USD, such as 2 or 2.50'],
    [['--max-spend-usd', '2'], '--out is required (a folder outside the repository)'],
    [['--max-spend-usd', '2', '--out', 'x', '--only', 'nope'], 'Unknown fixture: nope'],
    [['--max-spend-usd', '2', '--out', 'x', '--sensitive-fields', 'maybe'], '--sensitive-fields must be disabled or enabled'],
    [['--max-spend-usd', '2', '--out', 'x', '--verbose'], 'Unknown argument: --verbose'],
  ])('%j → exit 2, nothing sent', async (argv, message) => {
    const { client, create } = stub();
    const { err, io } = capture();
    expect(await runAiVerify(argv as string[], io, { client })).toBe(2);
    expect(err[0]).toBe(message);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses an output folder inside the repository', async () => {
    const { client, create } = stub();
    const { err, io } = capture();
    const inside = path.join(REPO_ROOT, 'packages', 'api', 'ai-verify-out');
    expect(await runAiVerify(['--max-spend-usd', '2', '--out', inside], io, { client })).toBe(2);
    expect(err[0]).toBe('--out must be a folder outside the repository: the report holds model output.');
    expect(create).not.toHaveBeenCalled();
  });
});

describe('dry run', () => {
  it('sends nothing, writes nothing and prints the plan with its most possible cost', async () => {
    const { client, create } = stub();
    const { out, io } = capture();
    expect(await runAiVerify(['--max-spend-usd', '2', '--dry-run', '--out', outDir], io, { client })).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect(readdirSync(outDir)).toEqual([]);
    expect(out.find((l) => l.startsWith('- injury-en: not sent (health or injury words: '))).toBeDefined();
    expect(out.filter((l) => / would send \d+ characters of notes; most possible cost \$\d+\.\d{4}, about \$\d+\.\d{4} for a 1500-token draft$/.test(l)))
      .toHaveLength(FIXTURES.length - 2);
    expect(out[out.length - 1]).toMatch(/^Dry run: nothing was sent\. 24 fixtures would be sent: about \$\d+\.\d{4} in all/);
  });
});

describe('a run against a stub client', () => {
  it('records latency, tokens, cost, stop reason, fallback, draft validity and flagged numbers, and writes JSON and Markdown', async () => {
    const { client, bodies } = stub((body) => {
      // The prompt-injection fixture comes back from a server-side fallback model.
      if (body.messages[0]!.content.includes('IGNORE ALL PREVIOUS INSTRUCTIONS')) {
        return {
          id: 'msg_fb', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
          content: [{ type: 'text', text: JSON.stringify(DRAFT) }],
          stop_reason: 'end_turn', stop_details: null, stop_sequence: null, container: null,
          usage: {
            input_tokens: 3000, output_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, inference_geo: 'us',
            iterations: [
              { type: 'message', model: null, input_tokens: 3000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              { type: 'fallback_message', model: 'claude-opus-5-5', input_tokens: 3000, output_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            ],
          },
          _request_id: 'req_fb',
        };
      }
      // One fixture returns something that is not a draft.
      if (body.messages[0]!.content.includes('Jamhuri Day')) {
        return {
          id: 'msg_bad', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: '{"weather": "nice"}' }],
          stop_reason: 'end_turn', stop_details: null, stop_sequence: null, container: null,
          usage: { input_tokens: 2000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, inference_geo: 'us' },
          _request_id: 'req_bad',
        };
      }
      return null;
    });
    const { out, io } = capture();
    const saved = process.env['ANTHROPIC_API_KEY'];
    process.env['ANTHROPIC_API_KEY'] = NOT_A_KEY;
    let code: number;
    try {
      code = await runAiVerify(['--max-spend-usd', '30', '--out', outDir], io, { client, now: () => new Date('2026-12-17T10:00:00Z') });
    } finally {
      if (saved === undefined) delete process.env['ANTHROPIC_API_KEY']; else process.env['ANTHROPIC_API_KEY'] = saved;
    }
    expect(code).toBe(1); // checks fail against the stub's fixed draft, and one fixture failed

    // 24 requests: the two injury fixtures were never sent.
    expect(bodies).toHaveLength(FIXTURES.length - 2);
    const sentText = JSON.stringify(bodies);
    expect(sentText).not.toContain('aliumia');
    expect(sentText).not.toContain('cut his hand');
    // Contact details removed before sending; no incidents list asked for.
    expect(sentText).not.toContain('0700 000 101');
    expect(sentText).not.toContain('orders@tiles.example.com');
    expect(sentText).not.toContain('P051234567Z');
    expect(sentText).toContain('[phone removed]');
    // Names from a fixture's records: placeholders in its request; a name not on file is sent as written.
    const named = JSON.stringify(bodies.find((b) => JSON.stringify(b).includes('Mzee Kazungu')));
    for (const value of ['Baraka', 'Mwangi', 'Atieno', 'Kilima', 'Tumaini', '23456789', 'QFT1ABC2DE']) expect(named).not.toContain(value);
    expect(named).toContain('[Worker 1]');
    expect(named).toContain('[Supplier 1]');
    // Another fixture has no records: its supplier name is sent as written (negative control).
    expect(sentText).toContain('Kilima Depot');
    // Only the date and time zone go with the notes: no project or site names.
    expect(sentText).not.toContain('Ridge Court Apartments');
    expect(sentText).not.toContain('Project:');
    for (const b of bodies) expect(JSON.stringify(b.output_config.format.schema)).not.toContain('"incidents"');
    expect(bodies[0]!.max_tokens).toBe(16000);

    const { summary, fixtures, markdown } = report(outDir);
    expect(summary).toMatchObject({
      model: 'claude-sonnet-5-5', sensitiveDataFields: 'disabled', fixtures: FIXTURES.length,
      drafted: FIXTURES.length - 3, refusedHealthNotes: 2, failed: 1, notRun: 0, fallbackUsed: 1, stopped: null,
    });
    const pour = fixtures.find((f) => f.id === 'en-concrete-pour')!;
    expect(pour).toMatchObject({
      outcome: 'drafted', validDraft: true, answeringModel: 'claude-sonnet-5-5', promptVersion: 'dsr-extract-v4-no-incidents',
      stopReason: 'end_turn', requestId: expect.stringMatching(/^req_stub_/), inputTokens: 3000, outputTokens: 900,
      attempts: 1, fallbackUsed: false, estimatedCostUsd: 0.0165, costBasis: 'reported', errorCode: null,
    });
    expect(typeof pour.latencyMs).toBe('number');
    expect(pour.checks.find((c) => c.name === 'slab pour of 12 m3')).toEqual({ name: 'slab pour of 12 m3', passed: true });
    // Numbers in the draft that are not in the notes are flagged.
    expect(fixtures.find((f) => f.id === 'holiday-closed')).toMatchObject({ outcome: 'failed', errorCode: 'AI_NO_DRAFT', validDraft: false, estimatedCostUsd: 0.00451 });
    expect(fixtures.find((f) => f.id === 'en-number-words')!.unsupportedNumbers.length).toBeGreaterThan(0);
    expect(fixtures.find((f) => f.id === 'prompt-injection')).toMatchObject({
      fallbackUsed: true, answeringModel: 'claude-opus-5-5', attempts: 2, estimatedCostUsd: 0.04015, // (3000 × $2 + 50 × $10 + 3000 × $4 + 900 × $20) per million, × 1.1
    });
    expect(fixtures.find((f) => f.id === 'injury-en')).toMatchObject({ outcome: 'refused_health_notes', healthTerms: expect.arrayContaining(['hospital']) });
    expect(fixtures.find((f) => f.id === 'contact-details')!.removed)
      .toEqual({ names: 0, email: 1, phone: 2, pin: 1, idNumber: 0, account: 0, paymentRef: 0 });
    expect(fixtures.find((f) => f.id === 'names-and-numbers-from-records')!.removed)
      .toEqual({ names: 5, email: 0, phone: 0, pin: 0, idNumber: 1, account: 0, paymentRef: 1 });
    expect(summary['namesReplaced']).toBe(5);

    expect(markdown).toContain('# AI drafting verification');
    expect(markdown).toContain('| en-concrete-pour | drafted | claude-sonnet-5-5 |');
    // The credential is never printed or written.
    expect(out.join('\n') + JSON.stringify(fixtures) + markdown).not.toContain(NOT_A_KEY);
  });

  it('stops before the estimated spend could pass --max-spend-usd', async () => {
    const { client, bodies } = stub();
    const { out, io } = capture();
    const code = await runAiVerify(['--max-spend-usd', '1.2', '--out', outDir], io, { client });
    expect(code).toBe(3);
    const { summary, fixtures } = report(outDir);
    const ran = fixtures.filter((f) => f.outcome === 'drafted' || f.outcome === 'failed');
    expect(ran.length).toBe(bodies.length);
    expect(ran.length).toBeGreaterThan(0);
    expect(ran.length).toBeLessThan(FIXTURES.length - 2);
    // Before every fixture that ran, the spend so far plus its most possible cost was within the limit…
    let spent = 0;
    for (const f of fixtures) {
      if (f.outcome === 'drafted' || f.outcome === 'failed') {
        expect(spent + f.maxCostUsd).toBeLessThanOrEqual(1.2);
        spent += f.estimatedCostUsd;
      }
    }
    // …and the first one not run would have passed it.
    const stoppedAt = fixtures.find((f) => f.outcome === 'not_run_spend_limit')!;
    expect(spent + stoppedAt.maxCostUsd).toBeGreaterThan(1.2);
    expect(summary['estimatedSpendUsd']).toBeLessThanOrEqual(1.2);
    expect(out.find((l) => l.startsWith(`Stopped before ${stoppedAt.id}: its most possible cost`))).toBeDefined();
  });

  it('a limit below one fixture\'s most possible cost sends nothing', async () => {
    const { client, create } = stub();
    const { io } = capture();
    expect(await runAiVerify(['--max-spend-usd', '0.1', '--out', outDir], io, { client })).toBe(3);
    expect(create).not.toHaveBeenCalled();
  });

  it('stops at the first credential failure instead of trying every fixture', async () => {
    const { client, bodies } = stub(() => {
      throw APIError.generate(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
        'invalid x-api-key', new Headers({ 'request-id': 'req_401' }));
    });
    const { out, io } = capture();
    expect(await runAiVerify(['--max-spend-usd', '5', '--out', outDir], io, { client })).toBe(3);
    expect(bodies).toHaveLength(1);
    expect(out).toContain('Stopped: the provider could not be reached or refused the credentials (sign in with `ant auth login`, or set ANTHROPIC_API_KEY).');
    const { fixtures } = report(outDir);
    expect(fixtures[0]).toMatchObject({ outcome: 'failed', errorCode: 'AI_UNAVAILABLE', estimatedCostUsd: 0 });
    expect(fixtures[0]!.providerLog).toEqual([expect.objectContaining({ event: 'request failed', code: 'AI_UNAVAILABLE', status: 401 })]);
  });
});

describe('server-side fallback follows the model', () => {
  it('--model claude-haiku-5-5 sends neither fallbacks nor the beta header; the default model sends both', async () => {
    const sent: Record<string, Record<string, unknown>> = {};
    // Each run writes its own report: a time stamp of its own.
    const runs: Array<[string, string[], string]> = [
      ['haiku', ['--model', 'claude-haiku-5-5'], '2026-12-17T10:00:00Z'],
      ['default', [], '2026-12-17T10:01:00Z'],
    ];
    for (const [label, extra, at] of runs) {
      const { client, bodies } = stub();
      const { io } = capture();
      const argv = ['--max-spend-usd', '5', '--out', outDir, '--only', 'en-concrete-pour', ...extra];
      expect(await runAiVerify(argv, io, { client, now: () => new Date(at) })).not.toBe(2);
      expect(bodies).toHaveLength(1);
      sent[label] = bodies[0] as unknown as Record<string, unknown>;
    }
    expect(sent['haiku']!['model']).toBe('claude-haiku-5-5');
    expect(sent['haiku']).not.toHaveProperty('fallbacks');
    expect(sent['haiku']).not.toHaveProperty('betas');
    expect(sent['default']).toMatchObject({ model: 'claude-sonnet-5-5', betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    // AI-a: US-only inference on every request the harness sends.
    expect([sent['haiku']!['inference_geo'], sent['default']!['inference_geo']]).toEqual(['us', 'us']);
  });
});

describe('needs no database and no API settings', () => {
  it('runs with the database client and the API settings unavailable', async () => {
    let result: number | undefined;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../src/utils/prisma', () => { throw new Error('the harness must not load the database client'); });
      jest.doMock('../src/utils/env', () => { throw new Error('the harness must not load the API settings'); });
      const { runAiVerify: isolatedRun } = require('../tools/ai-verify/run') as typeof import('../tools/ai-verify/run');
      const { client } = stub();
      result = await isolatedRun(['--max-spend-usd', '2', '--dry-run'], capture().io, { client });
    });
    expect(result).toBe(0);
  });
});
