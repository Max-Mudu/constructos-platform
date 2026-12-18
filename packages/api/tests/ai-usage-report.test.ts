/**
 * The operator's AI usage report (src/scripts/ai-usage-report.ts): per-company
 * and total attempts, outcomes, tokens and estimated cost for one UTC month,
 * the budget and the alerts sent. Read-only, and it prints no notes, model
 * text, names or e-mail addresses. Synthetic audit rows; no network.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../src/utils/prisma';
import { env } from '../src/utils/env';
import { runAiUsageReport } from '../src/scripts/ai-usage-report';
import { clearDatabase } from './helpers/fixtures';

const MARKER = 'NOTES-OR-MODEL-TEXT-MARKER';
const savedBudget = env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD;

afterAll(async () => {
  env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = savedBudget;
  await clearDatabase();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
  env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = savedBudget;
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

async function company(slug: string) {
  return prisma.company.create({ data: { name: `Synthetic ${slug} Ltd`, slug, currency: 'KES' } });
}

const at = (iso: string) => new Date(iso);

async function seed() {
  const a = await company('usage-a');
  const b = await company('usage-b');
  const reservation = (companyId: string, createdAt: Date) => ({
    companyId, action: 'create' as const, entityType: 'daily_report_ai_extraction', changesAfter: { status: 'started' }, createdAt,
  });
  const result = (companyId: string, createdAt: Date, changesAfter: Prisma.InputJsonObject) => ({
    companyId, action: 'create' as const, entityType: 'daily_report_ai_extraction_result', changesAfter, createdAt,
    userEmail: 'supervisor@example.test',
  });
  await prisma.auditLog.createMany({
    data: [
      // December 2026, company A: one success with a fallback, one billed failure.
      reservation(a.id, at('2026-12-02T08:00:00Z')),
      result(a.id, at('2026-12-02T08:00:05Z'), {
        status: 'succeeded', model: 'claude-opus-5-5', promptVersion: 'dsr-extract-v3', stray: MARKER,
        usage: { inputTokens: 2000, outputTokens: 800, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, fallbackUsed: true },
        attempts: [
          { type: 'message', model: 'claude-sonnet-5-5', inputTokens: 2000, outputTokens: 300, cacheReadInputTokens: 0, cacheCreation5mInputTokens: 0, cacheCreation1hInputTokens: 0 },
          { type: 'fallback_message', model: 'claude-opus-5-5', inputTokens: 2000, outputTokens: 800, cacheReadInputTokens: 0, cacheCreation5mInputTokens: 0, cacheCreation1hInputTokens: 0 },
        ],
        estimatedCostUsd: 0.031, costBasis: 'reported',
      }),
      reservation(a.id, at('2026-12-03T08:00:00Z')),
      result(a.id, at('2026-12-03T08:00:04Z'), {
        status: 'failed', errorCode: 'AI_NO_DRAFT', estimatedCostUsd: 0.01, costBasis: 'reported',
        usage: { inputTokens: 1000, outputTokens: 500 },
      }),
      // December 2026, company B: one timeout counted at its maximum, one unbilled failure.
      reservation(b.id, at('2026-12-31T23:59:59Z')),
      result(b.id, at('2026-12-31T23:59:59Z'), { status: 'failed', errorCode: 'AI_UNAVAILABLE', estimatedCostUsd: 0.33, costBasis: 'upper_bound' }),
      reservation(b.id, at('2026-12-10T10:00:00Z')),
      result(b.id, at('2026-12-10T10:00:01Z'), { status: 'failed', errorCode: 'AI_BUSY', estimatedCostUsd: 0 }),
      // Outside December 2026 (UTC): not counted.
      reservation(a.id, at('2026-11-30T23:59:59Z')),
      result(a.id, at('2026-11-30T23:59:59Z'), { status: 'succeeded', estimatedCostUsd: 5 }),
      reservation(a.id, at('2027-01-01T00:00:00Z')),
      // Platform alerts.
      { companyId: null, action: 'create' as const, entityType: 'daily_report_ai_alert', entityId: '2026-12:50', createdAt: at('2026-12-31T23:59:59Z') },
      { companyId: null, action: 'create' as const, entityType: 'daily_report_ai_alert', entityId: 'provider-paused:2026-12-20', createdAt: at('2026-12-20T09:00:00Z') },
      { companyId: null, action: 'create' as const, entityType: 'daily_report_ai_alert', entityId: '2026-11:100', createdAt: at('2026-11-30T23:00:00Z') },
    ],
  });
  return { a, b };
}

describe('ai-usage-report', () => {
  it('shows where each answered attempt ran (AI-a allows "us" only)', async () => {
    const c = await company('usage-geo');
    const row = (createdAt: string, changesAfter: Prisma.InputJsonObject) => ({
      companyId: c.id, action: 'create' as const, entityType: 'daily_report_ai_extraction_result', changesAfter, createdAt: at(createdAt),
    });
    await prisma.auditLog.createMany({
      data: [
        row('2026-12-05T08:00:00Z', { status: 'succeeded', inferenceGeo: 'us', estimatedCostUsd: 0.01, costBasis: 'reported' }),
        row('2026-12-05T09:00:00Z', { status: 'failed', errorCode: 'AI_ERROR', inferenceGeo: 'global', estimatedCostUsd: 0.01, costBasis: 'reported' }),
        // No answer came back: no geography.
        row('2026-12-05T10:00:00Z', { status: 'failed', errorCode: 'AI_UNAVAILABLE', estimatedCostUsd: 0.3, costBasis: 'upper_bound' }),
        row('2026-12-05T11:00:00Z', { status: 'failed', errorCode: 'AI_BUSY', estimatedCostUsd: 0 }),
      ],
    });
    const { out, io } = capture();
    expect(await runAiUsageReport(['--month', '2026-12'], io)).toBe(0);
    expect(out).toContain('Inference geography of answered attempts: global 1, us 1. 1 not reported as "us": AI-a allows "us" only.');
  });

  it('prints per-company and total attempts, outcomes, tokens and estimated cost for the UTC month', async () => {
    const { a, b } = await seed();
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 0.75;
    const before = await prisma.auditLog.count();
    const { out, err, io } = capture();

    expect(await runAiUsageReport(['--month', '2026-12'], io)).toBe(0);
    expect(err).toEqual([]);
    const text = out.join('\n');
    expect(out[0]).toMatch(/^AI drafting usage for 2026-12 \(UTC: 2026-12-01T00:00:00.000Z to 2027-01-01T00:00:00.000Z\)\. Database: /);
    // B first (higher estimated cost): 2 attempts, 2 failed, 1 timeout counted at its maximum.
    expect(out).toContain(['usage-b', b.id, 2, 0, 2, 0, 0, 0, 0, 1, '0.3300'].join('\t'));
    // A: 2 attempts, 1 succeeded (fallback used: both attempts' tokens), 1 failed.
    expect(out).toContain(['usage-a', a.id, 2, 1, 1, 0, 2000 + 2000 + 1000, 300 + 800 + 500, 1, 0, '0.0410'].join('\t'));
    expect(out).toContain(['TOTAL', '', 4, 1, 3, 0, 5000, 1600, 1, 1, '0.3710'].join('\t'));
    expect(text).toContain('2 companies, 4 attempts.');
    expect(text).toContain('Failures by code: AI_BUSY 1, AI_NO_DRAFT 1, AI_UNAVAILABLE 1');
    expect(text).toContain('Monthly budget: $0.75; estimated spend $0.37 (49.5%).');
    expect(text).toContain('Alerts this month: provider spend limit (2026-12-20 09:00 UTC), 50% of budget (2026-12-31 23:59 UTC).');

    // Nothing from the rows' other fields, no company names, no e-mail addresses.
    for (const absent of [MARKER, 'Synthetic', 'example.test', 'claude-opus', 'dsr-extract']) expect(text).not.toContain(absent);
    // Read-only.
    expect(await prisma.auditLog.count()).toBe(before);
  });

  it('defaults to the current UTC month and says when no budget is set', async () => {
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = null;
    const { out, io } = capture();
    expect(await runAiUsageReport([], io, new Date('2026-12-17T09:00:00Z'))).toBe(0);
    expect(out[0]).toMatch(/^AI drafting usage for 2026-12 /);
    expect(out.join('\n')).toContain('0 companies, 0 attempts.');
    expect(out.join('\n')).toContain('Monthly budget: not set');
    expect(out.join('\n')).toContain('Alerts this month: none.');
  });

  it.each([[['--month', '2026-13']], [['--month']], [['--company', 'x']], [['2026-12']]])('refuses %j with exit code 2', async (args: string[]) => {
    const { out, err, io } = capture();
    expect(await runAiUsageReport(args, io)).toBe(2);
    expect(out).toEqual([]);
    expect(err).toEqual(['Usage: ai-usage-report [--month YYYY-MM]']);
  });
});
