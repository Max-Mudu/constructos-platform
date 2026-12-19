/**
 * AI drafting limits and spend controls: the per-company daily and monthly
 * caps (UTC day and month), the platform-wide monthly budget, the budget and
 * provider-pause alerts (at most once, across concurrent calls and restarts)
 * and the start-up warnings. The extractor is an injected fake that reports a
 * chosen cost: no network. Settings are changed on the parsed env object only.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { FakeReportExtractor } from '../src/services/daily-report/extractor/fake';
import { ExtractionErrorCode, ReportExtractor } from '../src/services/daily-report/extractor/types';
import { prisma } from '../src/utils/prisma';
import { env } from '../src/utils/env';
import { aiStartupWarnings } from '../src/utils/production-checks';
import { emailService } from '../src/services/email.service';
import { MemoryStorageDriver } from '../src/services/storage/memory';
import { previewThenExtract, withoutDates } from './helpers/ai-extract';
import {
  AI_ALERT_AUDIT_ENTITY, checkBudgetAlerts, monthToDateSpendUsd, reportProviderPaused, resetAiDraftingState,
  startOfNextUtcDay, startOfNextUtcMonth, startOfUtcDay, startOfUtcMonth,
} from '../src/services/daily-report/ai-drafting';
import {
  assignUserToProject, clearDatabase, createTestCompany, createTestProject, createTestSite, createTestUser, TestUser,
} from './helpers/fixtures';

let current: ReportExtractor = new FakeReportExtractor();
const calls: unknown[] = [];
const extractor: ReportExtractor = {
  extract(input) { calls.push(input); return current.extract(input); },
};
const costing = (usd: number, code?: ExtractionErrorCode) => new FakeReportExtractor(code, { estimatedCostUsd: usd });

let app: FastifyInstance;
let sendAlert: jest.SpyInstance;
let warn: jest.SpyInstance;

const SAVED = {
  daily: env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY,
  monthly: env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY,
  budget: env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD,
  alert: env.DAILY_REPORT_AI_ALERT_EMAIL,
};
function restoreEnv() {
  env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = SAVED.daily;
  env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY = SAVED.monthly;
  env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = SAVED.budget;
  env.DAILY_REPORT_AI_ALERT_EMAIL = SAVED.alert;
}

beforeAll(async () => {
  app = await buildApp({ storage: new MemoryStorageDriver(), renderPdf: async () => Buffer.from('%PDF-1.4 x'), reportExtractor: extractor });
  await app.ready();
});

afterAll(async () => {
  restoreEnv();
  resetAiDraftingState();
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
  restoreEnv();
  resetAiDraftingState();
  current = new FakeReportExtractor();
  calls.length = 0;
  sendAlert = jest.spyOn(emailService, 'sendAiAlertEmail').mockResolvedValue(true);
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  sendAlert.mockRestore();
  warn.mockRestore();
});

const auth = (u: TestUser) => ({ authorization: `Bearer ${u.accessToken}` });

async function setup(slug: string) {
  const { company, admin } = await createTestCompany(app, slug);
  const project = await createTestProject(company.id, 'Kitengela Villas');
  const site = await createTestSite(company.id, project.id, 'Plot 9');
  const sup = await createTestUser(app, company.id, 'site_supervisor', `${slug}-sup`);
  await assignUserToProject(company.id, project.id, sup.id, site.id);
  const url = `/api/v1/projects/${project.id}/sites/${site.id}/daily-reports`;
  const created = await app.inject({ method: 'POST', url, headers: auth(sup), payload: { reportDate: '2026-12-16' } });
  const saved = await app.inject({
    method: 'PATCH', url: `${url}/${created.json().report.id}`, headers: auth(sup),
    payload: { rawInput: '8 fundis, 2 lorries of ballast delivered', expectedUpdatedAt: created.json().report.updatedAt },
  });
  expect(saved.statusCode).toBe(200);
  const report = saved.json().report;
  return { company, admin, sup, report, reportUrl: `${url}/${report.id}` };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** Preview (no slot, nothing written), then send with its hash, as the web app does. */
const extract = (ctx: Ctx) => previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
const me = (user: TestUser) => app.inject({ method: 'GET', url: '/api/v1/companies/me', headers: auth(user) });

const reservations = (companyId: string, n: number, createdAt?: Date) => prisma.auditLog.createMany({
  data: Array.from({ length: n }, () => ({
    companyId, action: 'create' as const, entityType: 'daily_report_ai_extraction', ...(createdAt ? { createdAt } : {}),
  })),
});
const reservationCount = (companyId: string) =>
  prisma.auditLog.count({ where: { companyId, entityType: 'daily_report_ai_extraction' } });
const resultRows = (companyId: string) => prisma.auditLog.findMany({
  where: { companyId, entityType: 'daily_report_ai_extraction_result' }, orderBy: { createdAt: 'asc' },
});
const alertRows = () => prisma.auditLog.findMany({ where: { entityType: AI_ALERT_AUDIT_ENTITY }, orderBy: { entityId: 'asc' } });

// ─── Caps ─────────────────────────────────────────────────────────────────────

describe('per-company caps', () => {
  it('defaults: 25 attempts per UTC day and 300 per UTC month', () => {
    expect(env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY).toBe(25);
    expect(env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY).toBe(300);
  });

  it('daily cap → 429 AI_CAP_REACHED, "today" message, reset at the next UTC midnight, nothing written', async () => {
    const ctx = await setup('ail-day');
    env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = 2;
    await reservations(ctx.company.id, 2);
    const res = await extract(ctx);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({
      error: "Today's AI drafting limit for your company has been reached.",
      code: 'AI_CAP_REACHED',
      resetsAt: startOfNextUtcDay().toISOString(),
    });
    expect(calls).toHaveLength(0);
    expect(await reservationCount(ctx.company.id)).toBe(2);
    expect(await resultRows(ctx.company.id)).toHaveLength(0);
  });

  it('monthly cap → 429 AI_MONTHLY_CAP_REACHED, "this month" message, reset at the next UTC month', async () => {
    const ctx = await setup('ail-month');
    env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = 10;
    env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY = 3;
    await reservations(ctx.company.id, 3);
    const res = await extract(ctx);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({
      error: "This month's AI drafting limit for your company has been reached.",
      code: 'AI_MONTHLY_CAP_REACHED',
      resetsAt: startOfNextUtcMonth().toISOString(),
    });
    expect(calls).toHaveLength(0);
    expect(await reservationCount(ctx.company.id)).toBe(3);
  });

  it('UTC boundaries: an attempt 1 ms before the UTC day or month does not count', async () => {
    const ctx = await setup('ail-utc');
    env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = 1;
    env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY = 2;
    // Before today (UTC): does not count toward the daily cap.
    await reservations(ctx.company.id, 1, new Date(startOfUtcDay().getTime() - 1));
    // Before this month (UTC): counts toward neither cap.
    await reservations(ctx.company.id, 5, new Date(startOfUtcMonth().getTime() - 1));
    const before = await reservationCount(ctx.company.id);
    const first = await extract(ctx);
    // On the 1st of a month the "before today" row is also last month's.
    expect(first.statusCode).toBe(200);
    expect(await reservationCount(ctx.company.id)).toBe(before + 1);
  });

  // Attempts are kept in audit_logs, which the application role may only add
  // to (deploy/db/grants.sql), so each boundary is set up in its own company.
  it('UTC boundaries: an attempt at the first instant of the UTC day counts toward the daily cap', async () => {
    const ctx = await setup('ail-utc-d');
    env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = 1;
    env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY = 100;
    await reservations(ctx.company.id, 1, startOfUtcDay());
    const res = await extract(ctx);
    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('AI_CAP_REACHED');
  });

  it('the first instant of the UTC month counts toward the monthly cap', async () => {
    const ctx = await setup('ail-utc-m');
    env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = 100;
    env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY = 1;
    await reservations(ctx.company.id, 1, startOfUtcMonth());
    const res = await extract(ctx);
    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('AI_MONTHLY_CAP_REACHED');
  });

  it("another company's attempts never count toward this company's caps", async () => {
    const ctx = await setup('ail-iso');
    const other = await createTestCompany(app, 'ail-iso-other');
    env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = 2;
    env.DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY = 2;
    await reservations(other.company.id, 50);
    expect((await extract(ctx)).statusCode).toBe(200);
    expect((await extract(ctx)).statusCode).toBe(200);
    expect((await extract(ctx)).statusCode).toBe(429);
    // The other company's flag shows no figures either way.
    expect((await me(other.admin)).json().aiDrafting).toEqual({ available: true, reason: null });
  });
});

// ─── Budget and alerts ────────────────────────────────────────────────────────

describe('platform monthly budget', () => {
  it('records each attempt\'s estimated cost; reaching the budget pauses every company; alerts go out once', async () => {
    const a = await setup('ail-bud-a');
    const b = await setup('ail-bud-b');
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 0.05;
    env.DAILY_REPORT_AI_ALERT_EMAIL = 'ops@example.test';
    current = costing(0.02);

    expect((await extract(a)).statusCode).toBe(200); // $0.02: 40 %
    expect(sendAlert).not.toHaveBeenCalled();
    expect((await resultRows(a.company.id))[0]!.changesAfter).toMatchObject({ status: 'succeeded', estimatedCostUsd: 0.02 });

    expect((await extract(a)).statusCode).toBe(200); // $0.04: 80 %
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert.mock.calls[0]![0]).toBe('ops@example.test');
    expect(sendAlert.mock.calls[0]![1]).toBe('ConstructOS AI drafting: 80% of the monthly budget used');
    expect((await alertRows()).map((r) => r.entityId)).toEqual(expect.arrayContaining([expect.stringMatching(/^\d{4}-\d{2}:50$/), expect.stringMatching(/^\d{4}-\d{2}:80$/)]));
    expect(warn).toHaveBeenCalledWith('[daily-report-ai] budget alert', expect.objectContaining({ percent: 80 }));

    expect((await extract(a)).statusCode).toBe(200); // $0.06: over 100 %
    expect(sendAlert).toHaveBeenCalledTimes(2);
    expect(sendAlert.mock.calls[1]![1]).toBe('ConstructOS AI drafting: 100% of the monthly budget used');
    expect(await monthToDateSpendUsd()).toBeCloseTo(0.06, 6);

    // Paused for every company, B included, which spent nothing; no figures shown.
    for (const ctx of [a, b]) {
      const res = await me(ctx.sup);
      expect(res.json().aiDrafting).toEqual({ available: false, reason: 'paused' });
      expect(withoutDates(res.body)).not.toMatch(/0\.0[56]|budget/i);
    }
    calls.length = 0;
    const refused = await extract(b);
    expect(refused.statusCode).toBe(503);
    expect(refused.json().code).toBe('AI_PAUSED');
    expect(calls).toHaveLength(0);
    expect(await resultRows(b.company.id)).toHaveLength(0);

    // A later check (or another instance, or a restart) sends nothing again.
    resetAiDraftingState();
    expect(await checkBudgetAlerts()).toEqual([]);
    expect(sendAlert).toHaveBeenCalledTimes(2);
    expect(await alertRows()).toHaveLength(3);
  });

  it('concurrent checks claim each threshold exactly once', async () => {
    const ctx = await setup('ail-conc');
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 1;
    env.DAILY_REPORT_AI_ALERT_EMAIL = 'ops@example.test';
    await prisma.auditLog.create({
      data: {
        companyId: ctx.company.id, action: 'create', entityType: 'daily_report_ai_extraction_result',
        changesAfter: { status: 'succeeded', estimatedCostUsd: 1.2 },
      },
    });
    const claimed = (await Promise.all(Array.from({ length: 6 }, () => checkBudgetAlerts()))).flat().sort((x, y) => x - y);
    expect(claimed).toEqual([50, 80, 100]);
    expect(await alertRows()).toHaveLength(3);
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert.mock.calls[0]![2]).toContain('$1.20 of $1.00');
  });

  it('without an alert address the alert is logged only', async () => {
    const ctx = await setup('ail-noaddr');
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 0.01;
    env.DAILY_REPORT_AI_ALERT_EMAIL = '';
    current = costing(0.02);
    expect((await extract(ctx)).statusCode).toBe(200);
    expect(sendAlert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[daily-report-ai] budget alert', expect.objectContaining({ percent: 100 }));
  });

  it('a failed attempt that was billed counts toward the budget; one that was not, does not', async () => {
    const ctx = await setup('ail-failcost');
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 10;
    current = costing(0.03, 'AI_NO_DRAFT');
    expect((await extract(ctx)).statusCode).toBe(422);
    current = new FakeReportExtractor('AI_BUSY');
    expect((await extract(ctx)).statusCode).toBe(503);
    const rows = await resultRows(ctx.company.id);
    expect(rows.map((r) => r.changesAfter)).toEqual([
      expect.objectContaining({ status: 'failed', errorCode: 'AI_NO_DRAFT', estimatedCostUsd: 0.03 }),
      { status: 'failed', errorCode: 'AI_BUSY', estimatedCostUsd: 0 },
    ]);
    expect(await monthToDateSpendUsd()).toBeCloseTo(0.03, 6);
    const report = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect(report.rawInput).toBe('8 fundis, 2 lorries of ballast delivered');
  });

  it('the budget is re-checked from the database when the slot is reserved', async () => {
    const ctx = await setup('ail-fresh');
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 1;
    expect((await me(ctx.sup)).json().aiDrafting.available).toBe(true); // spend now cached as $0
    await prisma.auditLog.create({
      data: {
        companyId: ctx.company.id, action: 'create', entityType: 'daily_report_ai_extraction_result',
        changesAfter: { status: 'succeeded', estimatedCostUsd: 1 },
      },
    });
    const res = await extract(ctx);
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('AI_PAUSED');
    expect(await reservationCount(ctx.company.id)).toBe(0);
  });
});

describe('provider spend limit (AI_PAUSED from the provider)', () => {
  it('pauses AI drafting for every company and alerts at most once per UTC day', async () => {
    const a = await setup('ail-prov-a');
    const b = await setup('ail-prov-b');
    env.DAILY_REPORT_AI_ALERT_EMAIL = 'ops@example.test';
    current = new FakeReportExtractor('AI_PAUSED');
    const res = await extract(a);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'AI drafting is paused. Fill in the report yourself.', code: 'AI_PAUSED' });
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: a.report.id } });
    expect(row).toMatchObject({ rawInput: '8 fundis, 2 lorries of ballast delivered', extractionError: 'AI_PAUSED' });
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert.mock.calls[0]![1]).toBe('ConstructOS AI drafting paused: the AI provider reported a spend limit');

    expect((await me(b.sup)).json().aiDrafting).toEqual({ available: false, reason: 'paused' });
    calls.length = 0;
    expect((await extract(b)).statusCode).toBe(503);
    expect(calls).toHaveLength(0);

    await reportProviderPaused();
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect((await alertRows()).map((r) => r.entityId)).toEqual([`provider-paused:${new Date().toISOString().slice(0, 10)}`]);
  });
});

// ─── Start-up warnings ────────────────────────────────────────────────────────

describe('aiStartupWarnings', () => {
  const base = {
    provider: 'anthropic', hasApiKey: true, monthlyBudgetUsd: 20, allowlistCount: 1,
    alertEmail: 'ops@example.test', smtpHost: 'smtp.example.test', problems: [] as string[],
  };

  it('is silent when everything is configured, and for disabled or fake', () => {
    expect(aiStartupWarnings(base)).toEqual([]);
    expect(aiStartupWarnings({ ...base, provider: 'disabled', hasApiKey: false, monthlyBudgetUsd: null })).toEqual([]);
    expect(aiStartupWarnings({ ...base, provider: 'fake', alertEmail: '' })).toEqual([]);
  });

  it('names each missing piece, without values', () => {
    expect(aiStartupWarnings({ ...base, hasApiKey: false })).toEqual([
      'DAILY_REPORT_AI_PROVIDER is anthropic but ANTHROPIC_API_KEY is not set: AI drafting is unavailable.',
    ]);
    expect(aiStartupWarnings({ ...base, monthlyBudgetUsd: null })[0]).toMatch(/DAILY_REPORT_AI_MONTHLY_BUDGET_USD is not set/);
    expect(aiStartupWarnings({ ...base, allowlistCount: 0 })).toEqual([
      'DAILY_REPORT_AI_COMPANY_ALLOWLIST is empty: AI drafting is not offered to any company.',
    ]);
    expect(aiStartupWarnings({ ...base, alertEmail: '' })).toEqual([
      'DAILY_REPORT_AI_ALERT_EMAIL is not set: AI budget alerts are written to the log only.',
    ]);
    expect(aiStartupWarnings({ ...base, smtpHost: '' })).toEqual([
      'SMTP_HOST is not set: AI budget alerts cannot be e-mailed and are written to the log only.',
    ]);
    const all = aiStartupWarnings({ ...base, problems: ['X is not valid'], alertEmail: 'secret-ops@example.test' }).join(' ');
    expect(all).toContain('X is not valid');
    expect(all).not.toContain('secret-ops');
  });
});
