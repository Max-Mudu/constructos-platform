/**
 * Data-minimisation setting SENSITIVE_DATA_FIELDS (src/utils/sensitive-fields.ts):
 *  - production defaults to 'disabled', development and test to 'enabled';
 *    any other value stops the boot;
 *  - while disabled, every write path for a worker's emergency contact
 *    (POST /workers, PATCH /workers/:id) and a daily report's safety incidents
 *    (PATCH /daily-reports/:id) refuses a new value with 400
 *    FIELD_NOT_COLLECTED naming the field, and writes nothing; empty values,
 *    clearing and the value already stored are accepted; AI drafts are stored
 *    without incidents;
 *  - while enabled, the same requests are accepted and stored;
 *  - reads and stored values are unchanged either way;
 *  - GET and PATCH /companies/me report the setting.
 */
import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { env } from '../src/utils/env';
import { MemoryStorageDriver } from '../src/services/storage/memory';
import { RenderDailyReportPdf } from '../src/services/daily-report/pdf/types';
import { FakeReportExtractor } from '../src/services/daily-report/extractor/fake';
import { DailyReportContentV1, emptyContent } from '../src/services/daily-report/content.schema';
import {
  assignUserToProject, clearDatabase, createTestCompany, createTestDailyReport, createTestProject,
  createTestSite, createTestUser, TestUser,
} from './helpers/fixtures';

const INCIDENT = { type: 'first_aid', description: 'INCIDENTMARK-otter-4471 minor cut on hand' } as const;
const OTHER = { type: 'near_miss', description: 'INCIDENTMARK-badger-2290 board slipped' } as const;

const extractor = new FakeReportExtractor({
  safety: { incidentsReported: true, incidents: [INCIDENT], toolboxTalk: 'Working at height', notes: 'Harness check' },
  remarks: 'Draft remark',
});
const storage = new MemoryStorageDriver();
const renderPdf: RenderDailyReportPdf = async () => Buffer.from('%PDF-1.4 x');

let app: FastifyInstance;
const savedSetting = env.SENSITIVE_DATA_FIELDS;

beforeAll(async () => {
  app = await buildApp({ storage, renderPdf, reportExtractor: extractor });
  await app.ready();
});

afterAll(async () => {
  env.SENSITIVE_DATA_FIELDS = savedSetting;
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
});

afterEach(() => {
  env.SENSITIVE_DATA_FIELDS = savedSetting;
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

const auth = (u: TestUser) => ({ authorization: `Bearer ${u.accessToken}` });

async function setup(slug: string) {
  const { company, admin } = await createTestCompany(app, slug);
  const project = await createTestProject(company.id, 'Harbour Works');
  const site = await createTestSite(company.id, project.id, 'East Gate');
  const pm = await createTestUser(app, company.id, 'project_manager', `${slug}-pm`);
  await assignUserToProject(company.id, project.id, pm.id);
  const sup = await createTestUser(app, company.id, 'site_supervisor', `${slug}-sup`);
  await assignUserToProject(company.id, project.id, sup.id, site.id);
  const reportsUrl = `/api/v1/projects/${project.id}/sites/${site.id}/daily-reports`;
  return { company, admin, project, site, pm, sup, reportsUrl };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const postWorker = (user: TestUser, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/v1/workers', headers: auth(user), payload });

const patchWorker = (user: TestUser, id: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/api/v1/workers/${id}`, headers: auth(user), payload });

/** A worker row with an emergency contact stored while the setting was enabled. */
const storedWorker = (companyId: string) => prisma.worker.create({
  data: {
    companyId, firstName: 'Amina', lastName: 'Wanjiru', dailyWage: 1500, currency: 'KES',
    isActive: true, employmentStatus: 'active',
    emergencyContactName: 'Stored Contact', emergencyContactPhone: '+254700000099',
  },
});

const contentWith = (incidents: ReadonlyArray<{ type: string; description: string }>, extra: Record<string, unknown> = {}) => ({
  ...emptyContent(),
  safety: { incidentsReported: incidents.length > 0, incidents: [...incidents], toolboxTalk: '', notes: '', ...extra },
});

async function getReport(ctx: Ctx, id: string) {
  const res = await app.inject({ method: 'GET', url: `${ctx.reportsUrl}/${id}`, headers: auth(ctx.sup) });
  expect(res.statusCode).toBe(200);
  return res.json().report;
}

async function patchReport(ctx: Ctx, id: string, content: unknown, rawInput?: string) {
  const { updatedAt } = await getReport(ctx, id);
  return app.inject({
    method: 'PATCH', url: `${ctx.reportsUrl}/${id}`, headers: auth(ctx.sup),
    payload: { content, expectedUpdatedAt: updatedAt, ...(rawInput !== undefined && { rawInput }) },
  });
}

/** A draft report created through the API (empty content). */
async function newReport(ctx: Ctx) {
  const res = await app.inject({ method: 'POST', url: ctx.reportsUrl, headers: auth(ctx.sup), payload: { reportDate: '2026-04-07' } });
  expect(res.statusCode).toBe(201);
  return res.json().report.id as string;
}

/** A draft report whose stored content already holds incidents (saved while enabled). */
async function reportWithIncidents(ctx: Ctx, incidents = [INCIDENT, OTHER]) {
  const report = await createTestDailyReport(ctx.company.id, ctx.project.id, ctx.site.id, ctx.sup.id, {
    content: contentWith(incidents),
  });
  return report.id;
}

const storedIncidents = async (id: string) =>
  DailyReportContentV1.parse((await prisma.dailyReport.findUniqueOrThrow({ where: { id } })).content).safety.incidents;

function expectNotCollected(res: { statusCode: number; json: () => { code?: string; error?: string } }, field: string) {
  expect(res.statusCode).toBe(400);
  const body = res.json();
  expect(body.code).toBe('FIELD_NOT_COLLECTED');
  expect(body.error).toContain(field);
  expect(body.error).not.toMatch(/INCIDENTMARK|New Contact|\+2547/); // the value is never echoed
}

// ─── Defaults and parsing ─────────────────────────────────────────────────────

describe('SENSITIVE_DATA_FIELDS: defaults per environment', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

  const random = () => crypto.randomBytes(32).toString('hex');

  /** Loads env.ts with the given environment; returns the setting or the boot error. */
  function boot(overrides: Record<string, string | undefined>): { value: string | null; error: string | null } {
    process.env = {
      ...saved,
      DAILY_REPORT_AI_PROVIDER: 'disabled',
      APP_URL: 'https://app.example.com', SMTP_HOST: 'smtp.example.com', TRUST_PROXY: '1',
      CORS_ORIGIN: 'https://app.example.com',
      JWT_SECRET: random(), JWT_REFRESH_SECRET: random(),
      ...overrides,
    };
    for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete process.env[k];
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let value: string | null = null;
    let error: string | null = null;
    jest.isolateModules(() => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        value = require('../src/utils/env').env.SENSITIVE_DATA_FIELDS;
      } catch (err) {
        error = (err as Error).message;
      }
    });
    return { value, error };
  }

  it('is disabled by default in production (unset or empty)', () => {
    expect(boot({ NODE_ENV: 'production', SENSITIVE_DATA_FIELDS: undefined })).toEqual({ value: 'disabled', error: null });
    expect(boot({ NODE_ENV: 'production', SENSITIVE_DATA_FIELDS: '' })).toEqual({ value: 'disabled', error: null });
    expect(boot({ NODE_ENV: 'production', SENSITIVE_DATA_FIELDS: '  ' })).toEqual({ value: 'disabled', error: null });
  });

  it('honours an explicit value in production', () => {
    expect(boot({ NODE_ENV: 'production', SENSITIVE_DATA_FIELDS: 'disabled' }).value).toBe('disabled');
    expect(boot({ NODE_ENV: 'production', SENSITIVE_DATA_FIELDS: 'enabled' }).value).toBe('enabled');
  });

  it('keeps the fields enabled by default in development and test, and honours an explicit value there', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const smtp = NODE_ENV === 'test' ? { SMTP_HOST: '' } : {};
      expect(boot({ NODE_ENV, SENSITIVE_DATA_FIELDS: undefined, ...smtp })).toEqual({ value: 'enabled', error: null });
      expect(boot({ NODE_ENV, SENSITIVE_DATA_FIELDS: 'disabled', ...smtp }).value).toBe('disabled');
    }
  });

  it.each(['off', 'true', 'false', 'Disabled', 'yes'])('refuses to boot with SENSITIVE_DATA_FIELDS=%s', (value) => {
    const r = boot({ NODE_ENV: 'production', SENSITIVE_DATA_FIELDS: value });
    expect(r.value).toBeNull();
    expect(r.error).toBe('Environment variable SENSITIVE_DATA_FIELDS must be one of disabled, enabled');
  });
});

// ─── The setting as the web app reads it ─────────────────────────────────────

describe('GET and PATCH /companies/me report the setting', () => {
  it.each(['disabled', 'enabled'] as const)('reports %s to any signed-in user', async (setting) => {
    env.SENSITIVE_DATA_FIELDS = setting;
    const ctx = await setup(`sdf-me-${setting}`);
    for (const user of [ctx.admin, ctx.pm, ctx.sup]) {
      const res = await app.inject({ method: 'GET', url: '/api/v1/companies/me', headers: auth(user) });
      expect(res.statusCode).toBe(200);
      expect(res.json().sensitiveDataFields).toBe(setting);
      expect(res.json().company.id).toBe(ctx.company.id);
    }
    const patched = await app.inject({
      method: 'PATCH', url: '/api/v1/companies/me', headers: auth(ctx.admin), payload: { name: 'Harbour Builders Ltd' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().sensitiveDataFields).toBe(setting);
  });
});

// ─── Disabled: worker emergency contact ──────────────────────────────────────

describe('disabled: worker emergency contact', () => {
  beforeEach(() => { env.SENSITIVE_DATA_FIELDS = 'disabled'; });

  it.each([
    ['emergencyContactName', { emergencyContactName: 'New Contact' }],
    ['emergencyContactPhone', { emergencyContactPhone: '+254700000002' }],
  ])('POST /workers refuses a new %s and writes nothing', async (field, extra) => {
    const ctx = await setup(`sdf-wc-${field}`);
    for (const user of [ctx.admin, ctx.pm]) {
      const res = await postWorker(user, { firstName: 'James', lastName: 'Kariuki', ...extra });
      expectNotCollected(res, field);
    }
    expect(await prisma.worker.count({ where: { companyId: ctx.company.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { companyId: ctx.company.id, entityType: 'worker' } })).toBe(0);
  });

  it('POST /workers accepts a worker without an emergency contact, or with empty values', async () => {
    const ctx = await setup('sdf-wc-ok');
    const plain = await postWorker(ctx.admin, { firstName: 'Ali', lastName: 'Hassan', notes: 'Prefers night shifts' });
    expect(plain.statusCode).toBe(201);
    const empty = await postWorker(ctx.admin, {
      firstName: 'Grace', lastName: 'Atieno', emergencyContactName: '', emergencyContactPhone: '   ',
    });
    expect(empty.statusCode).toBe(201);
    expect(await prisma.worker.count({ where: { companyId: ctx.company.id } })).toBe(2);
  });

  it('PATCH /workers/:id refuses a new emergency contact and leaves the worker unchanged', async () => {
    const ctx = await setup('sdf-wu-new');
    const created = await postWorker(ctx.admin, { firstName: 'Peter', lastName: 'Otieno', trade: 'Mason' });
    expect(created.statusCode).toBe(201);
    const id = created.json().worker.id as string;
    const before = await prisma.worker.findUniqueOrThrow({ where: { id } });

    expectNotCollected(await patchWorker(ctx.admin, id, { emergencyContactName: 'New Contact', trade: 'Carpenter' }), 'emergencyContactName');
    expectNotCollected(await patchWorker(ctx.admin, id, { emergencyContactPhone: '+254700000003' }), 'emergencyContactPhone');

    const after = await prisma.worker.findUniqueOrThrow({ where: { id } });
    expect(after).toEqual(before);
    expect(await prisma.auditLog.count({ where: { entityId: id, action: 'update' } })).toBe(0);
  });

  it('PATCH /workers/:id keeps a stored contact sent back unchanged, refuses a changed one, and accepts clearing', async () => {
    const ctx = await setup('sdf-wu-stored');
    const worker = await storedWorker(ctx.company.id);

    // A whole form sent back with the stored values: accepted, other fields saved.
    const same = await patchWorker(ctx.admin, worker.id, {
      trade: 'Steel fixer', emergencyContactName: 'Stored Contact', emergencyContactPhone: '+254700000099',
    });
    expect(same.statusCode).toBe(200);
    expect(same.json().worker).toMatchObject({ trade: 'Steel fixer', emergencyContactName: 'Stored Contact' });

    expectNotCollected(await patchWorker(ctx.admin, worker.id, { emergencyContactName: 'New Contact' }), 'emergencyContactName');
    expectNotCollected(await patchWorker(ctx.admin, worker.id, { emergencyContactPhone: '+254700000100' }), 'emergencyContactPhone');
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } }))
      .toMatchObject({ emergencyContactName: 'Stored Contact', emergencyContactPhone: '+254700000099' });

    // Reads still return the stored contact.
    const read = await app.inject({ method: 'GET', url: `/api/v1/workers/${worker.id}`, headers: auth(ctx.admin) });
    expect(read.statusCode).toBe(200);
    expect(read.json().worker).toMatchObject({ emergencyContactName: 'Stored Contact', emergencyContactPhone: '+254700000099' });

    // Clearing is accepted.
    const cleared = await patchWorker(ctx.admin, worker.id, { emergencyContactName: null, emergencyContactPhone: null });
    expect(cleared.statusCode).toBe(200);
    expect(await prisma.worker.findUniqueOrThrow({ where: { id: worker.id } }))
      .toMatchObject({ emergencyContactName: null, emergencyContactPhone: null });
  });
});

// ─── Disabled: daily report safety incidents ─────────────────────────────────

describe('disabled: daily report safety incidents', () => {
  beforeEach(() => { env.SENSITIVE_DATA_FIELDS = 'disabled'; });

  it('PATCH refuses content with a new incident and saves nothing from that request', async () => {
    const ctx = await setup('sdf-dr-new');
    const id = await newReport(ctx);
    const before = await prisma.dailyReport.findUniqueOrThrow({ where: { id } });

    expectNotCollected(await patchReport(ctx, id, contentWith([INCIDENT]), 'RAWNOTE should not be saved'), 'content.safety.incidents');

    const after = await prisma.dailyReport.findUniqueOrThrow({ where: { id } });
    expect(after.content).toEqual(before.content);
    expect(after.rawInput).toBe(before.rawInput);
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it('PATCH keeps the rest of the safety section: incidentsReported, toolbox talk and notes', async () => {
    const ctx = await setup('sdf-dr-rest');
    const id = await newReport(ctx);
    const content = contentWith([], { incidentsReported: true, toolboxTalk: 'Working at height', notes: 'Harness check done' });
    const res = await patchReport(ctx, id, content);
    expect(res.statusCode).toBe(200);
    expect(res.json().report.content.safety).toEqual({
      incidentsReported: true, incidents: [], toolboxTalk: 'Working at height', notes: 'Harness check done',
    });
  });

  it('PATCH accepts stored incidents sent back unchanged, in any order, and removing some', async () => {
    const ctx = await setup('sdf-dr-stored');
    const id = await reportWithIncidents(ctx);

    const unchanged = await patchReport(ctx, id, { ...contentWith([OTHER, INCIDENT]), remarks: 'Other edits are saved' });
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.json().report.content.remarks).toBe('Other edits are saved');

    const fewer = await patchReport(ctx, id, contentWith([OTHER]));
    expect(fewer.statusCode).toBe(200);
    expect(await storedIncidents(id)).toEqual([OTHER]);

    const none = await patchReport(ctx, id, contentWith([]));
    expect(none.statusCode).toBe(200);
    expect(await storedIncidents(id)).toEqual([]);
  });

  it('PATCH refuses adding, editing or duplicating an incident on a report that has some', async () => {
    const ctx = await setup('sdf-dr-edit');
    const id = await reportWithIncidents(ctx, [INCIDENT]);
    const added = contentWith([INCIDENT, OTHER]);
    const edited = contentWith([{ ...INCIDENT, description: `${INCIDENT.description} (edited)` }]);
    const retyped = contentWith([{ ...INCIDENT, type: 'lost_time' }]);
    const duplicated = contentWith([INCIDENT, INCIDENT]);
    for (const content of [added, edited, retyped, duplicated]) {
      expectNotCollected(await patchReport(ctx, id, content), 'content.safety.incidents');
    }
    expect(await storedIncidents(id)).toEqual([INCIDENT]);

    // Reads still return the stored incident.
    expect((await getReport(ctx, id)).content.safety.incidents).toEqual([INCIDENT]);
  });

  it('AI extraction stores the draft without incidents and keeps the rest of the draft', async () => {
    const ctx = await setup('sdf-dr-ai');
    const id = await newReport(ctx);
    expect((await patchReport(ctx, id, emptyContent(), 'Toolbox talk on working at height')).statusCode).toBe(200);

    const res = await app.inject({ method: 'POST', url: `${ctx.reportsUrl}/${id}/extract`, headers: auth(ctx.sup), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().report.aiDraft.draft.safety).toEqual({
      incidentsReported: true, incidents: [], toolboxTalk: 'Working at height', notes: 'Harness check',
    });
    expect(res.json().report.aiDraft.draft.remarks).toBe('Draft remark');
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id } });
    expect(JSON.stringify(row.aiDraft)).not.toContain('INCIDENTMARK');
  });
});

// ─── Enabled: today's behaviour ──────────────────────────────────────────────

describe('enabled: the same requests are accepted and stored', () => {
  beforeEach(() => { env.SENSITIVE_DATA_FIELDS = 'enabled'; });

  it('POST and PATCH /workers store a new emergency contact', async () => {
    const ctx = await setup('sdf-en-worker');
    const created = await postWorker(ctx.pm, {
      firstName: 'James', lastName: 'Kariuki', emergencyContactName: 'New Contact', emergencyContactPhone: '+254700000002',
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().worker).toMatchObject({ emergencyContactName: 'New Contact', emergencyContactPhone: '+254700000002' });

    const id = created.json().worker.id as string;
    const updated = await patchWorker(ctx.admin, id, { emergencyContactName: 'Second Contact', emergencyContactPhone: '+254700000003' });
    expect(updated.statusCode).toBe(200);
    expect(await prisma.worker.findUniqueOrThrow({ where: { id } }))
      .toMatchObject({ emergencyContactName: 'Second Contact', emergencyContactPhone: '+254700000003' });
  });

  it('PATCH stores new and edited incidents', async () => {
    const ctx = await setup('sdf-en-dr');
    const id = await newReport(ctx);
    const res = await patchReport(ctx, id, contentWith([INCIDENT]));
    expect(res.statusCode).toBe(200);
    expect(res.json().report.content.safety.incidents).toEqual([INCIDENT]);

    const edited = { ...INCIDENT, description: `${INCIDENT.description} (edited)` };
    expect((await patchReport(ctx, id, contentWith([edited, OTHER]))).statusCode).toBe(200);
    expect(await storedIncidents(id)).toEqual([edited, OTHER]);
  });

  it('AI extraction keeps the incidents in the draft', async () => {
    const ctx = await setup('sdf-en-ai');
    const id = await newReport(ctx);
    expect((await patchReport(ctx, id, emptyContent(), 'Toolbox talk on working at height')).statusCode).toBe(200);
    const res = await app.inject({ method: 'POST', url: `${ctx.reportsUrl}/${id}/extract`, headers: auth(ctx.sup), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().report.aiDraft.draft.safety.incidents).toEqual([INCIDENT]);
  });
});
