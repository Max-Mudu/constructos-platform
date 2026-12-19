/**
 * AI drafting availability: GET /companies/me → aiDrafting { available, reason },
 * the company allowlist, and what POST /:reportId/extract/preview and
 * POST /:reportId/extract do while AI drafting is unavailable (nothing is
 * written), including when it became unavailable after the preview. Also the role matrix and
 * tenant isolation of everything new. The extractor is an injected fake: no
 * network. Settings are changed on the parsed env object only; the provider
 * stays 'fake' or 'disabled' throughout.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { FakeReportExtractor } from '../src/services/daily-report/extractor/fake';
import { prisma } from '../src/utils/prisma';
import { env, parseCompanyIdList } from '../src/utils/env';
import { MemoryStorageDriver } from '../src/services/storage/memory';
import {
  AiDraftingConfig, configUnavailableReason, markProviderPaused, resetAiDraftingState,
} from '../src/services/daily-report/ai-drafting';
import {
  assignUserToProject, clearDatabase, createTestCompany, createTestProject, createTestSite, createTestUser, TestUser,
} from './helpers/fixtures';
import { UNKNOWN_PREVIEW_HASH, currentPreviewHash, previewThenExtract, withoutDates } from './helpers/ai-extract';

const fake = new FakeReportExtractor();
let app: FastifyInstance;

const SAVED = {
  provider:  env.DAILY_REPORT_AI_PROVIDER,
  allowlist: env.DAILY_REPORT_AI_COMPANY_ALLOWLIST,
  budget:    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD,
};

function restoreEnv() {
  env.DAILY_REPORT_AI_PROVIDER = SAVED.provider;
  env.DAILY_REPORT_AI_COMPANY_ALLOWLIST = SAVED.allowlist;
  env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = SAVED.budget;
}

beforeAll(async () => {
  app = await buildApp({ storage: new MemoryStorageDriver(), renderPdf: async () => Buffer.from('%PDF-1.4 x'), reportExtractor: fake });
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
  fake.calls.length = 0;
});

const auth = (u: TestUser) => ({ authorization: `Bearer ${u.accessToken}` });

async function setup(slug: string) {
  const { company, admin } = await createTestCompany(app, slug);
  const project = await createTestProject(company.id, 'Ridge Court');
  const site = await createTestSite(company.id, project.id, 'Block A');
  const sup = await createTestUser(app, company.id, 'site_supervisor', `${slug}-sup`);
  await assignUserToProject(company.id, project.id, sup.id, site.id);
  const url = `/api/v1/projects/${project.id}/sites/${site.id}/daily-reports`;
  const created = await app.inject({ method: 'POST', url, headers: auth(sup), payload: { reportDate: '2026-12-15' } });
  const saved = await app.inject({
    method: 'PATCH', url: `${url}/${created.json().report.id}`, headers: auth(sup),
    payload: { rawInput: '6 fundis on site, blockwork level 1', expectedUpdatedAt: created.json().report.updatedAt },
  });
  expect(saved.statusCode).toBe(200);
  const report = saved.json().report;
  return { company, admin, project, site, sup, report, reportUrl: `${url}/${report.id}` };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** Preview, then send with its hash, as the web app does. */
const extract = (ctx: Ctx, user: TestUser = ctx.sup) => previewThenExtract(app, ctx.reportUrl, auth(user));
const preview = (ctx: Ctx, user: TestUser = ctx.sup) =>
  app.inject({ method: 'POST', url: `${ctx.reportUrl}/extract/preview`, headers: auth(user), payload: {} });
const extractWith = (ctx: Ctx, previewHash: string, user: TestUser = ctx.sup) =>
  app.inject({ method: 'POST', url: `${ctx.reportUrl}/extract`, headers: auth(user), payload: { previewHash } });
const me = (user: TestUser) => app.inject({ method: 'GET', url: '/api/v1/companies/me', headers: auth(user) });

/** Every AI audit row of the company: reservations and results. */
const aiRows = (companyId: string) => prisma.auditLog.findMany({
  where: { companyId, entityType: { in: ['daily_report_ai_extraction', 'daily_report_ai_extraction_result'] } },
});

async function expectNothingWritten(ctx: Ctx) {
  expect(fake.calls).toHaveLength(0);
  expect(await aiRows(ctx.company.id)).toHaveLength(0);
  const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
  expect(row).toMatchObject({ extractionStatus: 'not_requested', extractionError: null, aiDraft: null });
}

async function seedSpend(companyId: string, usd: number) {
  await prisma.auditLog.create({
    data: {
      companyId, action: 'create', entityType: 'daily_report_ai_extraction_result', entityId: 'seed',
      changesAfter: { status: 'succeeded', estimatedCostUsd: usd },
    },
  });
}

// ─── Configuration alone ──────────────────────────────────────────────────────

describe('configUnavailableReason', () => {
  const A = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const cfg = (over: Partial<AiDraftingConfig>): AiDraftingConfig => ({
    provider: 'anthropic', hasApiKey: true, monthlyBudgetUsd: 20, companyAllowlist: [A], ...over,
  });

  it('disabled provider → disabled, whatever else is set', () => {
    expect(configUnavailableReason(cfg({ provider: 'disabled' }), A)).toBe('disabled');
  });

  it('anthropic needs a key and a monthly budget (not_configured), then an allowlist entry (company_not_enabled)', () => {
    expect(configUnavailableReason(cfg({ hasApiKey: false }), A)).toBe('not_configured');
    expect(configUnavailableReason(cfg({ monthlyBudgetUsd: null }), A)).toBe('not_configured');
    expect(configUnavailableReason(cfg({ companyAllowlist: [] }), A)).toBe('company_not_enabled');
    expect(configUnavailableReason(cfg({}), B)).toBe('company_not_enabled');
    expect(configUnavailableReason(cfg({}), A)).toBeNull();
    expect(configUnavailableReason(cfg({}), A.toUpperCase())).toBeNull();
  });

  it('fake (development and tests) offers every company unless an allowlist is set', () => {
    expect(configUnavailableReason(cfg({ provider: 'fake', hasApiKey: false, monthlyBudgetUsd: null, companyAllowlist: [] }), B)).toBeNull();
    expect(configUnavailableReason(cfg({ provider: 'fake', companyAllowlist: [A] }), B)).toBe('company_not_enabled');
  });

  it('the allowlist is empty by default and is parsed from comma-separated ids', () => {
    expect(env.DAILY_REPORT_AI_COMPANY_ALLOWLIST).toEqual([]);
    expect(parseCompanyIdList('')).toEqual({ ids: [], invalid: 0 });
    expect(parseCompanyIdList(` ${A.toUpperCase()} ,${B},,${A}`)).toEqual({ ids: [A, B], invalid: 0 });
    expect(parseCompanyIdList(`${A},demo-company,12345`)).toEqual({ ids: [A], invalid: 2 });
  });
});

// ─── GET /companies/me ────────────────────────────────────────────────────────

describe('GET /companies/me → aiDrafting', () => {
  it('reports available with the test configuration, as { available, reason } only', async () => {
    const ctx = await setup('aia-ok');
    const res = await me(ctx.sup);
    expect(res.statusCode).toBe(200);
    expect(res.json().aiDrafting).toEqual({ available: true, reason: null });
    expect(Object.keys(res.json()).sort()).toEqual(['aiDrafting', 'company', 'sensitiveDataFields']);
  });

  it('provider disabled → disabled', async () => {
    const ctx = await setup('aia-dis');
    env.DAILY_REPORT_AI_PROVIDER = 'disabled';
    expect((await me(ctx.sup)).json().aiDrafting).toEqual({ available: false, reason: 'disabled' });
  });

  it('a company not on the allowlist → company_not_enabled; on it → available', async () => {
    const ctx = await setup('aia-list');
    const other = await createTestCompany(app, 'aia-list-other');
    env.DAILY_REPORT_AI_COMPANY_ALLOWLIST = [other.company.id];
    expect((await me(ctx.sup)).json().aiDrafting).toEqual({ available: false, reason: 'company_not_enabled' });
    expect((await me(other.admin)).json().aiDrafting).toEqual({ available: true, reason: null });
  });

  it('budget reached → paused for every company, with no figures in the response', async () => {
    const a = await setup('aia-bud-a');
    const b = await setup('aia-bud-b');
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 1.25;
    await seedSpend(a.company.id, 1.3); // only company A spent anything
    for (const user of [a.sup, b.sup]) {
      const res = await me(user);
      expect(res.json().aiDrafting).toEqual({ available: false, reason: 'paused' });
      expect(withoutDates(res.body)).not.toMatch(/1\.25|1\.3|budget|spent|cost/i);
    }
  });

  it('budget not reached → available, and last month\'s spend does not count', async () => {
    const ctx = await setup('aia-bud-ok');
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 1;
    await seedSpend(ctx.company.id, 0.4);
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) - 1);
    await prisma.auditLog.create({
      data: {
        companyId: ctx.company.id, action: 'create', entityType: 'daily_report_ai_extraction_result',
        changesAfter: { status: 'succeeded', estimatedCostUsd: 5 }, createdAt: lastMonth,
      },
    });
    expect((await me(ctx.sup)).json().aiDrafting).toEqual({ available: true, reason: null });
  });

  it('provider reported a spend limit → paused for every company', async () => {
    const a = await setup('aia-prov-a');
    const b = await setup('aia-prov-b');
    markProviderPaused();
    expect((await me(a.sup)).json().aiDrafting).toEqual({ available: false, reason: 'paused' });
    expect((await me(b.sup)).json().aiDrafting).toEqual({ available: false, reason: 'paused' });
  });

  it('PATCH /companies/me returns it too, and a viewer sees the same flag', async () => {
    const ctx = await setup('aia-patch');
    const patched = await app.inject({
      method: 'PATCH', url: '/api/v1/companies/me', headers: auth(ctx.admin), payload: { name: 'Renamed Co' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().aiDrafting).toEqual({ available: true, reason: null });
    const viewer = await createTestUser(app, ctx.company.id, 'viewer', 'aia-patch-viewer');
    expect((await me(viewer)).json().aiDrafting).toEqual({ available: true, reason: null });
  });
});

// ─── /extract while unavailable ───────────────────────────────────────────────

describe('preview and send while AI drafting is unavailable', () => {
  it.each([
    ['disabled', () => { env.DAILY_REPORT_AI_PROVIDER = 'disabled'; }, 'AI_DISABLED', 'disabled'],
    ['company_not_enabled', () => { env.DAILY_REPORT_AI_COMPANY_ALLOWLIST = ['7c9e6679-7425-40de-944b-e07fc1f90ae7']; }, 'AI_DISABLED', 'company_not_enabled'],
    ['provider paused', () => { markProviderPaused(); }, 'AI_PAUSED', undefined],
  ] as Array<[string, () => void, string, string | undefined]>)(
    '%s → 503 on the preview and on a send reviewed before, no slot used, no audit row, report not marked failed, model not called',
    async (_name, configure, code, reason) => {
      const ctx = await setup(`aia-x-${code.toLowerCase()}-${reason ?? 'p'}`.slice(0, 40));
      const reviewed = await currentPreviewHash(app, ctx.reportUrl, auth(ctx.sup));
      expect(reviewed).not.toBe(UNKNOWN_PREVIEW_HASH);
      configure();
      for (const res of [await preview(ctx), await extractWith(ctx, reviewed)]) {
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual(reason
          ? { error: expect.any(String), code, reason }
          : { error: 'AI drafting is paused. Fill in the report yourself.', code });
      }
      await expectNothingWritten(ctx);
    },
  );

  it('budget reached → 503 AI_PAUSED for a company that spent nothing, nothing written', async () => {
    const spender = await createTestCompany(app, 'aia-x-spender');
    const ctx = await setup('aia-x-budget');
    const reviewed = await currentPreviewHash(app, ctx.reportUrl, auth(ctx.sup));
    env.DAILY_REPORT_AI_MONTHLY_BUDGET_USD = 0.5;
    await seedSpend(spender.company.id, 0.5);
    for (const res of [await preview(ctx), await extractWith(ctx, reviewed)]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'AI drafting is paused. Fill in the report yourself.', code: 'AI_PAUSED' });
      expect(res.body).not.toMatch(/0\.5/);
    }
    await expectNothingWritten(ctx);
  });

  it('the allowlisted company drafts normally while another is refused', async () => {
    const listed = await setup('aia-x-listed');
    const unlisted = await setup('aia-x-unlisted');
    env.DAILY_REPORT_AI_COMPANY_ALLOWLIST = [listed.company.id];
    expect((await extract(listed)).statusCode).toBe(200);
    expect(fake.calls).toHaveLength(1);
    fake.calls.length = 0;
    const refused = await extract(unlisted);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ code: 'AI_DISABLED', reason: 'company_not_enabled' });
    await expectNothingWritten(unlisted);
  });
});

// ─── Roles ────────────────────────────────────────────────────────────────────

describe('role matrix for /extract/preview and /extract', () => {
  it.each(['finance_officer', 'viewer', 'consultant'] as const)(
    '%s gets 403 before any AI check, whether AI drafting is available or not',
    async (role) => {
      const ctx = await setup(`aia-role-${role}`.slice(0, 40));
      const user = await createTestUser(app, ctx.company.id, role, `aia-r-${role}`, { canViewFinance: role === 'finance_officer' });
      await assignUserToProject(ctx.company.id, ctx.project.id, user.id, ctx.site.id);
      for (const configure of [() => restoreEnv(), () => { env.DAILY_REPORT_AI_PROVIDER = 'disabled'; }]) {
        configure();
        expect((await preview(ctx, user)).statusCode).toBe(403);
        expect((await extractWith(ctx, UNKNOWN_PREVIEW_HASH, user)).statusCode).toBe(403);
      }
      await expectNothingWritten(ctx);
    },
  );

  it.each(['company_admin', 'project_manager', 'site_supervisor'] as const)('%s may run it', async (role) => {
    const ctx = await setup(`aia-ed-${role}`.slice(0, 40));
    const user = role === 'company_admin' ? ctx.admin : role === 'site_supervisor' ? ctx.sup
      : await createTestUser(app, ctx.company.id, role, `aia-e-${role}`);
    if (role === 'project_manager') await assignUserToProject(ctx.company.id, ctx.project.id, user.id);
    expect((await preview(ctx, user)).statusCode).toBe(200);
    expect((await extract(ctx, user)).statusCode).toBe(200);
  });
});
