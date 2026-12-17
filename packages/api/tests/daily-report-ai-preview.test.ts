/**
 * Review before sending: POST /:reportId/extract/preview returns exactly the
 * text AI drafting would send, computed without the provider, without a daily
 * or monthly slot and without changing the report; each check is counted for
 * the preview limits (per report and per user, per UTC day), and over a limit
 * it is refused (429 AI_PREVIEW_LIMIT) without using a drafting slot. POST
 * /:reportId/extract sends only with the hash the preview gave for that text
 * (keyed on the server), and refuses (409, nothing written) when the text to
 * send has changed since. Roles and tenants: daily-report-access and
 * daily-report-ai-availability. The extractor is an injected fake: no network.
 * Every name and number is invented.
 */
import { createHash } from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { FakeReportExtractor } from '../src/services/daily-report/extractor/fake';
import { REDACTED_PHONE } from '../src/services/daily-report/extractor/redact';
import { prisma } from '../src/utils/prisma';
import { env } from '../src/utils/env';
import { MemoryStorageDriver } from '../src/services/storage/memory';
import {
  AI_PREVIEW_AUDIT_ENTITY, resetAiDraftingState, startOfNextUtcDay, startOfUtcDay,
} from '../src/services/daily-report/ai-drafting';
import {
  AI_PREVIEWS_PER_REPORT_PER_DAY, AI_PREVIEWS_PER_USER_PER_DAY,
} from '../src/services/daily-report/daily-report.service';
import {
  assignUserToProject, assignWorkerToSite, clearDatabase, createTestCompany, createTestProject, createTestSite,
  createTestUser, createTestWorker, TestUser,
} from './helpers/fixtures';
import { UNKNOWN_PREVIEW_HASH, previewThenExtract } from './helpers/ai-extract';

const fake = new FakeReportExtractor();
let app: FastifyInstance;
const savedDailyCap = env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY;

beforeAll(async () => {
  app = await buildApp({ storage: new MemoryStorageDriver(), renderPdf: async () => Buffer.from('%PDF-1.4 x'), reportExtractor: fake });
  await app.ready();
});

afterAll(async () => {
  env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = savedDailyCap;
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
  resetAiDraftingState();
  env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = savedDailyCap;
  fake.calls.length = 0;
});

const auth = (u: TestUser) => ({ authorization: `Bearer ${u.accessToken}` });

async function setup(slug: string, notes: string, reportDate = '2026-12-14') {
  const { company, admin } = await createTestCompany(app, slug);
  await prisma.company.update({ where: { id: company.id }, data: { timezone: 'Africa/Nairobi' } });
  const project = await createTestProject(company.id, 'Ridge Court');
  const site = await createTestSite(company.id, project.id, 'Block A');
  const sup = await createTestUser(app, company.id, 'site_supervisor', `${slug}-sup`);
  await prisma.user.update({ where: { id: sup.id }, data: { firstName: 'Tumaini', lastName: 'Kiprop' } });
  await assignUserToProject(company.id, project.id, sup.id, site.id);
  const url = `/api/v1/projects/${project.id}/sites/${site.id}/daily-reports`;
  const report = await newReport(url, sup, notes, reportDate);
  return { company, admin, project, site, sup, url, report, reportUrl: `${url}/${report.id}` };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** A worker on the supervisor's site, so the supervisor may read the record. */
async function addWorker(ctx: Ctx, firstName: string, lastName: string) {
  const worker = await createTestWorker(ctx.company.id, { firstName, lastName });
  await assignWorkerToSite(ctx.company.id, ctx.project.id, ctx.site.id, worker.id, ctx.admin.id);
  return worker;
}

async function newReport(url: string, user: TestUser, notes: string, reportDate: string) {
  const created = await app.inject({ method: 'POST', url, headers: auth(user), payload: { reportDate } });
  const saved = await app.inject({
    method: 'PATCH', url: `${url}/${created.json().report.id}`, headers: auth(user),
    payload: { rawInput: notes, expectedUpdatedAt: created.json().report.updatedAt },
  });
  expect(saved.statusCode).toBe(200);
  return saved.json().report as { id: string; updatedAt: string };
}

const preview = (ctx: Ctx, reportUrl = ctx.reportUrl, user: TestUser = ctx.sup) =>
  app.inject({ method: 'POST', url: `${reportUrl}/extract/preview`, headers: auth(user), payload: {} });
const send = (ctx: Ctx, payload: unknown, reportUrl = ctx.reportUrl) =>
  app.inject({ method: 'POST', url: `${reportUrl}/extract`, headers: auth(ctx.sup), payload: payload as Record<string, unknown> });
const previewRows = (companyId: string) =>
  prisma.auditLog.count({ where: { companyId, entityType: AI_PREVIEW_AUDIT_ENTITY } });

const aiRows = (companyId: string) => prisma.auditLog.count({
  where: { companyId, entityType: { in: ['daily_report_ai_extraction', 'daily_report_ai_extraction_result'] } },
});
const reservations = (companyId: string) =>
  prisma.auditLog.count({ where: { companyId, entityType: 'daily_report_ai_extraction' } });

async function expectNothingWritten(ctx: Ctx, before: unknown) {
  expect(fake.calls).toHaveLength(0);
  expect(await aiRows(ctx.company.id)).toBe(0);
  expect(await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } })).toEqual(before);
}

const NOTES = 'Baraka Otieno called 0722 000 111. Poured 12 m3 at grid B12.';

describe('POST /:reportId/extract/preview', () => {
  it('returns exactly the text to send, the date, the time zone, counts and a hash; changes nothing in the report and calls no provider', async () => {
    const ctx = await setup('aip-shape', NOTES);
    await addWorker(ctx, 'Baraka', 'Otieno');
    const before = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });

    const res = await preview(ctx);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(Object.keys(body)).toEqual(['preview']);
    expect(body.preview).toEqual({
      notes: `[Worker 1] called ${REDACTED_PHONE}. Poured 12 m3 at grid B12.`,
      reportDate: '2026-12-14',
      timezone: 'Africa/Nairobi',
      removed: { names: 1, email: 0, phone: 1, pin: 0, idNumber: 0, account: 0, paymentRef: 0 },
      previewHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // The preview names nothing that was replaced: no mapping leaves the server.
    expect(res.body).not.toContain('Baraka');
    expect(res.body).not.toContain('0722');

    await expectNothingWritten(ctx, before);
    // The check is counted for the preview limits: one row, with no text in it.
    const counted = await prisma.auditLog.findMany({ where: { companyId: ctx.company.id, entityType: AI_PREVIEW_AUDIT_ENTITY } });
    expect(counted).toEqual([expect.objectContaining({ entityId: ctx.report.id, userId: ctx.sup.id, action: 'create' })]);
    expect(JSON.stringify(counted)).not.toMatch(/Baraka|0722|Worker/);
    // The same text gives the same hash.
    expect((await preview(ctx)).json().preview.previewHash).toBe(body.preview.previewHash);
  });

  it('uses no slot: with a daily cap of 1, previews run freely and only the send uses the slot', async () => {
    const ctx = await setup('aip-slot', NOTES);
    env.DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY = 1;
    for (let i = 0; i < 3; i++) expect((await preview(ctx)).statusCode).toBe(200);
    expect(await reservations(ctx.company.id)).toBe(0);

    expect((await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup))).statusCode).toBe(200);
    expect(await reservations(ctx.company.id)).toBe(1);

    const again = await preview(ctx);
    expect(again.statusCode).toBe(200);
    const refused = await send(ctx, { previewHash: again.json().preview.previewHash });
    expect(refused.statusCode).toBe(429);
    expect(refused.json().code).toBe('AI_CAP_REACHED');
    expect(fake.calls).toHaveLength(1);
  });
});

describe('POST /:reportId/extract needs the hash of the reviewed text', () => {
  it.each([
    ['no body', undefined],
    ['no hash', {}],
    ['a malformed hash', { previewHash: 'abc' }],
    ['an upper-case hash', { previewHash: 'A'.repeat(64) }],
    ['an extra field', { previewHash: UNKNOWN_PREVIEW_HASH, notes: 'other text' }],
  ])('%s → 422 VALIDATION_ERROR, nothing written, no slot used, not sent', async (_name, payload) => {
    const ctx = await setup('aip-400', NOTES);
    const before = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    const res = await send(ctx, payload);
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('VALIDATION_ERROR');
    await expectNothingWritten(ctx, before);
  });

  it('a hash that matches no preview → 409 AI_PREVIEW_CHANGED, nothing written, no slot used, not sent', async () => {
    const ctx = await setup('aip-409', NOTES);
    const before = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    const res = await send(ctx, { previewHash: UNKNOWN_PREVIEW_HASH });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'The text to send has changed. Check it again before sending.', code: 'AI_PREVIEW_CHANGED' });
    await expectNothingWritten(ctx, before);
  });

  it('notes changed since the preview → 409; the new preview shows the new text, and that is what is sent', async () => {
    const ctx = await setup('aip-notes', NOTES);
    const first = (await preview(ctx)).json().preview;
    const edited = await app.inject({
      method: 'PATCH', url: ctx.reportUrl, headers: auth(ctx.sup),
      payload: { rawInput: 'Poured 14 m3 at grid B12.', expectedUpdatedAt: ctx.report.updatedAt },
    });
    expect(edited.statusCode).toBe(200);
    const stale = await send(ctx, { previewHash: first.previewHash });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('AI_PREVIEW_CHANGED');
    expect(fake.calls).toHaveLength(0);
    expect(await aiRows(ctx.company.id)).toBe(0);

    const second = (await preview(ctx)).json().preview;
    expect(second.notes).toBe('Poured 14 m3 at grid B12.');
    expect(second.previewHash).not.toBe(first.previewHash);
    expect((await send(ctx, { previewHash: second.previewHash })).statusCode).toBe(200);
    expect(fake.calls.map((c) => c.rawInput)).toEqual(['Poured 14 m3 at grid B12.']);
  });

  it('company records changed since the preview (a worker named in the notes was added) → 409, then the new text', async () => {
    const ctx = await setup('aip-records', 'Neema poured 12 m3 at grid B12.');
    const first = (await preview(ctx)).json().preview;
    expect(first.notes).toBe('Neema poured 12 m3 at grid B12.');
    await addWorker(ctx, 'Neema', 'Wanjiku');
    expect((await send(ctx, { previewHash: first.previewHash })).statusCode).toBe(409);

    const second = (await preview(ctx)).json().preview;
    expect(second.notes).toBe('[Worker 1] poured 12 m3 at grid B12.');
    expect((await send(ctx, { previewHash: second.previewHash })).statusCode).toBe(200);
    expect(fake.calls.map((c) => c.rawInput)).toEqual(['[Worker 1] poured 12 m3 at grid B12.']);
    // The fake puts the notes it received into remarks: the name is back in the stored draft.
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect((row.aiDraft as { draft: { remarks: string } }).draft.remarks).toBe('Neema poured 12 m3 at grid B12.');
  });

  it('a hash is bound to its report: the hash of another report with the same notes is refused', async () => {
    const ctx = await setup('aip-bound', NOTES);
    const other = await newReport(ctx.url, ctx.sup, NOTES, '2026-12-15');
    const otherUrl = `${ctx.url}/${other.id}`;
    const hash = (await preview(ctx)).json().preview.previewHash;
    const res = await send(ctx, { previewHash: hash }, otherUrl);
    expect(res.statusCode).toBe(409);
    expect(fake.calls).toHaveLength(0);
  });

  it('only the preview gives a hash that is accepted: a digest of the text made without the server key → 409', async () => {
    const ctx = await setup('aip-key', NOTES);
    const shown = (await preview(ctx)).json().preview;
    const before = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    for (const version of ['ai-preview-v1', 'ai-preview-v2']) {
      const unkeyed = createHash('sha256')
        .update(JSON.stringify([version, ctx.report.id, shown.notes, shown.reportDate, shown.timezone]))
        .digest('hex');
      expect(unkeyed).not.toBe(shown.previewHash);
      const res = await send(ctx, { previewHash: unkeyed });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('AI_PREVIEW_CHANGED');
    }
    await expectNothingWritten(ctx, before);
    // Control: the hash the preview gave is accepted.
    expect((await send(ctx, { previewHash: shown.previewHash })).statusCode).toBe(200);
    expect(fake.calls).toHaveLength(1);
  });
});

describe('preview limits', () => {
  const LIMIT_BODY = {
    error: 'The limit for checking the text to send has been reached for today. Fill in the report yourself, or try again tomorrow.',
    code: 'AI_PREVIEW_LIMIT',
  };

  it('are 10 checks of one report and 30 checks by one user a day', () => {
    expect(AI_PREVIEWS_PER_REPORT_PER_DAY).toBe(10);
    expect(AI_PREVIEWS_PER_USER_PER_DAY).toBe(30);
  });

  it('one report: once its checks for the day are used, 429 AI_PREVIEW_LIMIT; nothing written, no drafting slot used', async () => {
    const ctx = await setup('aip-limit-report', NOTES);
    const other = await newReport(ctx.url, ctx.sup, NOTES, '2026-12-15');
    for (let i = 0; i < AI_PREVIEWS_PER_REPORT_PER_DAY; i++) expect((await preview(ctx)).statusCode).toBe(200);
    const before = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });

    const refused = await preview(ctx);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ ...LIMIT_BODY, resetsAt: startOfNextUtcDay().toISOString() });
    expect(await previewRows(ctx.company.id)).toBe(AI_PREVIEWS_PER_REPORT_PER_DAY);
    expect(await reservations(ctx.company.id)).toBe(0);
    await expectNothingWritten(ctx, before);

    // Per report: another report can still be checked, and its text sent.
    const otherUrl = `${ctx.url}/${other.id}`;
    expect((await previewThenExtract(app, otherUrl, auth(ctx.sup))).statusCode).toBe(200);
    expect(await reservations(ctx.company.id)).toBe(1);
  });

  it('one user: once their checks for the day are used, 429 on any report; another user is not held back', async () => {
    const ctx = await setup('aip-limit-user', NOTES);
    const reports = [ctx.report];
    for (const date of ['2026-12-11', '2026-12-12', '2026-12-13']) reports.push(await newReport(ctx.url, ctx.sup, NOTES, date));
    const urls = reports.map((r) => `${ctx.url}/${r.id}`);
    for (let i = 0; i < AI_PREVIEWS_PER_USER_PER_DAY; i++) {
      expect((await preview(ctx, urls[i % 3])).statusCode).toBe(200);
    }
    // The fourth report has not been checked today, but this user has used the day's checks.
    const refused = await preview(ctx, urls[3]);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ ...LIMIT_BODY, resetsAt: startOfNextUtcDay().toISOString() });
    expect(await previewRows(ctx.company.id)).toBe(AI_PREVIEWS_PER_USER_PER_DAY);

    const sup2 = await createTestUser(app, ctx.company.id, 'site_supervisor', 'aip-limit-user-sup2');
    await assignUserToProject(ctx.company.id, ctx.project.id, sup2.id, ctx.site.id);
    expect((await preview(ctx, urls[3], sup2)).statusCode).toBe(200);
    expect(await reservations(ctx.company.id)).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });

  it('checks from an earlier UTC day do not count', async () => {
    const ctx = await setup('aip-limit-day', NOTES);
    const yesterday = new Date(startOfUtcDay().getTime() - 60_000);
    await prisma.auditLog.createMany({
      data: Array.from({ length: AI_PREVIEWS_PER_USER_PER_DAY }, () => ({
        companyId: ctx.company.id, userId: ctx.sup.id, action: 'create' as const,
        entityType: AI_PREVIEW_AUDIT_ENTITY, entityId: ctx.report.id, createdAt: yesterday,
      })),
    });
    expect((await preview(ctx)).statusCode).toBe(200);
  });
});
