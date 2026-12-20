/**
 * Data minimisation for AI drafting, end to end through the API:
 *
 *  - the provider request is built only from the allowed fields (notes as
 *    sent, report date, time zone), even for a report whose company holds
 *    every kind of record: ids, project and site names, locations, workers
 *    with phone and ID numbers and wages, contractors, suppliers, deliveries,
 *    photos and captions never reach it;
 *  - identifiers are removed and names from the records the user may read
 *    are replaced with placeholders before sending, and put back in the
 *    stored draft; the mapping is never stored or logged; a name that is not
 *    in those records is sent as written (negative control);
 *  - those records are the ones the user may read through the app: workers
 *    on their sites, team members they may list, deliveries on their sites,
 *    and consultant names only with financial read access;
 *  - the health-notes check is a second line after the removals, and the
 *    no-incidents request while SENSITIVE_DATA_FIELDS is disabled.
 *
 * The Anthropic extractor runs with an injected stub client (no network, no
 * SDK); other tests use the fake extractor. Every name and number is invented.
 */
import { Writable } from 'stream';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { AnthropicMessagesClient, AnthropicReportExtractor } from '../src/services/daily-report/extractor/anthropic';
import { DAILY_REPORT_DRAFT_JSON_SCHEMA } from '../src/services/daily-report/extractor/draft-json-schema';
import { FakeReportExtractor } from '../src/services/daily-report/extractor/fake';
import {
  PROMPT_VERSION, PROMPT_VERSION_NO_INCIDENTS, SYSTEM_PROMPT, buildUserMessage,
} from '../src/services/daily-report/extractor/prompt';
import {
  REDACTED_ACCOUNT, REDACTED_EMAIL, REDACTED_ID, REDACTED_PAYMENT, REDACTED_PHONE, REDACTED_PIN,
} from '../src/services/daily-report/extractor/redact';
import { ReportExtractor } from '../src/services/daily-report/extractor/types';
import { emptyContent } from '../src/services/daily-report/content.schema';
import { prisma } from '../src/utils/prisma';
import { env } from '../src/utils/env';
import { MemoryStorageDriver } from '../src/services/storage/memory';
import { resetAiDraftingState } from '../src/services/daily-report/ai-drafting';
import {
  TEST_JPEG_BYTES, assignUserToProject, assignWorkerToSite, buildMultipartFile, clearDatabase, createTestCompany,
  createTestContractor, createTestBudget, createTestDelivery, createTestLineItem, createTestProject, createTestSite,
  createTestSupplier, createTestUser, createTestWorker, TestUser,
} from './helpers/fixtures';
import { previewThenExtract } from './helpers/ai-extract';

// ─── Extractors ───────────────────────────────────────────────────────────────

/** What a model might answer: placeholders where the names belong. */
const MODEL_DRAFT = {
  weather: { conditions: [], temperatureC: null, workStoppedByWeather: null, notes: '' },
  manpower: { entries: [{ trade: 'crew', count: null, employer: '[Worker 2]', notes: '' }], totalOnSite: null, notes: '' },
  workCompleted: [{ description: 'Poured C30', location: 'Grid B12', quantity: 12, unit: 'm3', progressPercent: null }],
  delays: [],
  safety: { incidentsReported: null, incidents: [], toolboxTalk: '', notes: '' },
  materialsDeliveries: [{ material: 'cement', quantity: 200, unit: 'bags', supplier: '[Supplier 1]', notes: 'Driver [Person 1]' }],
  visitorsInstructions: [{ name: 'Mzee Kazungu', organisation: 'County', purposeOrInstruction: 'Inspected' }],
  tomorrowPlan: [],
  remarks: '[Contractor 1] fixed formwork; [Worker 1] and [Worker 3] on site.',
};

const create = jest.fn(async (_body: unknown, _options?: unknown) => ({
  id: 'msg_min_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
  content: [{ type: 'text', text: JSON.stringify(MODEL_DRAFT) }],
  stop_reason: 'end_turn', stop_details: null, stop_sequence: null, container: null,
  usage: { input_tokens: 1500, output_tokens: 600, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, inference_geo: 'us' },
  _request_id: 'req_min_1',
}));
const providerLogs: Array<[string, Record<string, unknown>]> = [];
const anthropic = new AnthropicReportExtractor({
  client: { beta: { messages: { create } } } as unknown as AnthropicMessagesClient,
  model: 'claude-sonnet-5-5',
  logger: (event, meta) => { providerLogs.push([event, meta]); },
});

// A fixed draft that reports an incident, as a model might.
const fake = new FakeReportExtractor({
  remarks: 'draft',
  safety: { incidentsReported: true, incidents: [{ type: 'near_miss', description: 'Scaffold board slipped' }] },
});
const echo = new FakeReportExtractor(); // puts the notes it received into remarks

let current: ReportExtractor = fake;
const extractor: ReportExtractor = { extract: (input) => current.extract(input) };

const logLines: string[] = [];
const logStream = new Writable({ write(chunk, _enc, done) { logLines.push(String(chunk)); done(); } });

let app: FastifyInstance;
const savedSensitive = env.SENSITIVE_DATA_FIELDS;

beforeAll(async () => {
  app = await buildApp({
    storage: new MemoryStorageDriver(), renderPdf: async () => Buffer.from('%PDF-1.4 x'), reportExtractor: extractor, logStream,
  });
  await app.ready();
});

afterAll(async () => {
  env.SENSITIVE_DATA_FIELDS = savedSensitive;
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
  resetAiDraftingState();
  env.SENSITIVE_DATA_FIELDS = savedSensitive;
  current = fake;
  fake.calls.length = 0;
  echo.calls.length = 0;
  create.mockClear();
  providerLogs.length = 0;
  logLines.length = 0;
});

const auth = (u: TestUser) => ({ authorization: `Bearer ${u.accessToken}` });

async function rename(user: TestUser, firstName: string, lastName: string, phone: string) {
  await prisma.user.update({ where: { id: user.id }, data: { firstName, lastName, phone } });
}

/** A company with a report and the usual records; the users carry ordinary names. */
async function setup(slug: string, notes: string, projectName = 'Lakeside Clinic') {
  const { company, admin } = await createTestCompany(app, slug);
  await prisma.company.update({ where: { id: company.id }, data: { timezone: 'Africa/Nairobi' } });
  await rename(admin, 'Zawadi', 'Chebet', '0745 000 222');
  const project = await createTestProject(company.id, projectName);
  await prisma.project.update({ where: { id: project.id }, data: { location: 'Plot 12, Mlolongo' } });
  const site = await createTestSite(company.id, project.id, 'Main Block');
  const sup = await createTestUser(app, company.id, 'site_supervisor', `${slug}-sup`);
  await rename(sup, 'Tumaini', 'Kiprop', '0711 000 333');
  await assignUserToProject(company.id, project.id, sup.id, site.id);
  const url = `/api/v1/projects/${project.id}/sites/${site.id}/daily-reports`;
  const created = await app.inject({ method: 'POST', url, headers: auth(sup), payload: { reportDate: '2026-12-14' } });
  const saved = await app.inject({
    method: 'PATCH', url: `${url}/${created.json().report.id}`, headers: auth(sup),
    payload: { rawInput: notes, expectedUpdatedAt: created.json().report.updatedAt },
  });
  expect(saved.statusCode).toBe(200);
  const report = saved.json().report;
  return { company, admin, sup, project, site, report, reportUrl: `${url}/${report.id}` };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/**
 * Every kind of record a company holds, each with names and numbers that must
 * never be sent. The workers are on the supervisor's site, so the supervisor
 * may read them.
 */
async function seedRecords(ctx: Ctx) {
  const baraka = await createTestWorker(ctx.company.id, { firstName: 'Baraka', lastName: 'Otieno', dailyWage: 2417 });
  await prisma.worker.update({
    where: { id: baraka.id },
    data: {
      idNumber: '23456789', phone: '0722 000 111', emergencyContactName: 'Imani Achieng', emergencyContactPhone: '0733 000 444',
    },
  });
  const neema = await createTestWorker(ctx.company.id, { firstName: 'Neema', lastName: 'Wanjiku' });
  for (const worker of [baraka, neema]) {
    await assignWorkerToSite(ctx.company.id, ctx.project.id, ctx.site.id, worker.id, ctx.admin.id);
  }
  const contractor = await createTestContractor(ctx.company.id, 'Otieno & Sons Ltd');
  await prisma.contractor.update({ where: { id: contractor.id }, data: { contactPerson: 'Juma Mwangi', phone: '0755 000 666' } });
  const supplier = await createTestSupplier(ctx.company.id, {
    name: 'Kilima Depot Ltd', contactPerson: 'Faraji Odhiambo', phone: '0766 000 777',
  });
  const delivery = await createTestDelivery(ctx.company.id, ctx.project.id, ctx.site.id, ctx.admin.id, { supplierName: 'Mto Hardware' });
  await prisma.deliveryRecord.update({ where: { id: delivery.id }, data: { driverName: 'Kassim Ali' } });
  return { ids: [baraka.id, neema.id, contractor.id, supplier.id, delivery.id] };
}

const aiRows = (companyId: string) => prisma.auditLog.findMany({
  where: { companyId, entityType: { in: ['daily_report_ai_extraction', 'daily_report_ai_extraction_result'] } },
});
const resultRow = async (companyId: string) =>
  (await aiRows(companyId)).find((r) => r.entityType === 'daily_report_ai_extraction_result')!;

/** A consultant on a budget of the project: a name only users with financial read access may see. */
async function addConsultant(ctx: Ctx, consultantName: string, projectId = ctx.project.id) {
  const budget = await createTestBudget(ctx.company.id, projectId);
  const line = await createTestLineItem(budget.id, ctx.company.id, projectId, { category: 'consultants' });
  await prisma.consultantCostEntry.create({
    data: {
      budgetLineItemId: line.id, companyId: ctx.company.id, projectId,
      consultantType: 'engineer', consultantName, feeAgreed: 1000,
    },
  });
}

/** The text a preview shows the user (nothing is sent). */
async function previewAs(reportUrl: string, user: TestUser) {
  const res = await app.inject({ method: 'POST', url: `${reportUrl}/extract/preview`, headers: auth(user), payload: {} });
  expect(res.statusCode).toBe(200);
  return res.json().preview as { notes: string; removed: { names: number } };
}

const PEOPLE_NOTES =
  'Zawadi and Kiprop checked the slab. Imani called. Juma Mwangi and Faraji brought the pump; driver Kassim Ali. ' +
  'Eng. Wekesa Barasa approved the rebar. Mzee Kazungu watched.';

// ─── P7, P8, P9: a fully populated report ─────────────────────────────────────

const FULL_NOTES =
  "Baraka Otieno and Neema's crew poured 12 m3 of C30 at grid B12. Kilima Depot delivered 200 bags, driver Kassim. " +
  'Otieno & Sons fixed formwork. Paid casuals by M-Pesa, code QFT1ABC2DE. ' +
  "Baraka's ID 23456789, call 0722 000 111. Mzee Kazungu from the county inspected.";

const SENT_NOTES =
  "[Worker 1] and [Worker 2]'s crew poured 12 m3 of C30 at grid B12. [Supplier 1] delivered 200 bags, driver [Person 1]. " +
  `[Contractor 1] fixed formwork. Paid casuals by M-Pesa, code ${REDACTED_PAYMENT}. ` +
  `[Worker 3]'s ID ${REDACTED_ID}, call ${REDACTED_PHONE}. Mzee Kazungu from the county inspected.`;

describe('a fully populated report: what the provider request holds', () => {
  it('only the allowed fields: notes as sent, report date and time zone; nothing else from the report or the records', async () => {
    current = anthropic;
    const ctx = await setup('aim-full', FULL_NOTES);
    const records = await seedRecords(ctx);
    // Fill every section of the report and add a captioned photo.
    const filled = await app.inject({
      method: 'PATCH', url: ctx.reportUrl, headers: auth(ctx.sup),
      payload: {
        content: {
          ...emptyContent(),
          manpower: { entries: [{ trade: 'masons', count: 6, employer: 'Otieno & Sons Ltd', notes: 'CONTENT-MARKER-m1' }], totalOnSite: 6, notes: '' },
          materialsDeliveries: [{ material: 'cement', quantity: 200, unit: 'bags', supplier: 'Kilima Depot Ltd', notes: 'CONTENT-MARKER-d2' }],
          visitorsInstructions: [{ name: 'Juma Mwangi', organisation: 'Otieno & Sons Ltd', purposeOrInstruction: 'CONTENT-MARKER-v3' }],
          remarks: 'CONTENT-MARKER-r4 Imani Achieng called',
        },
        expectedUpdatedAt: (await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } })).updatedAt.toISOString(),
      },
    });
    expect(filled.statusCode).toBe(200);
    const mp = buildMultipartFile('baraka-otieno-slab.jpg', 'image/jpeg', TEST_JPEG_BYTES);
    const photo = await app.inject({
      method: 'POST', url: `${ctx.reportUrl}/photos`, headers: { ...auth(ctx.sup), ...mp.headers }, payload: mp.body,
    });
    expect(photo.statusCode).toBe(201);
    await app.inject({
      method: 'PATCH', url: `${ctx.reportUrl}/photos/${photo.json().photo.id}`, headers: auth(ctx.sup),
      payload: { caption: 'CAPTION-MARKER-c5 Neema Wanjiku' },
    });
    const photoRow = await prisma.dailyReportPhoto.findFirstOrThrow({ where: { dailyReportId: ctx.report.id } });

    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
    const body = create.mock.calls[0]![0] as Record<string, any>;

    // The only part of the request that carries report data is the one user
    // message, and it is exactly the allowed fields: notes as sent, date, time zone.
    expect(body['messages']).toEqual([{
      role: 'user',
      content: buildUserMessage(SENT_NOTES, { reportDate: '2026-12-14', timezone: 'Africa/Nairobi' }),
    }]);
    expect(body['system']).toEqual([{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
    expect(body['output_config'].format.schema).toBe(DAILY_REPORT_DRAFT_JSON_SCHEMA);

    const sent = JSON.stringify(body);
    // Positive control: a name that is not in the records the user may read is sent as written.
    expect(sent).toContain('Mzee Kazungu');
    const never = [
      ctx.company.id, ctx.project.id, ctx.site.id, ctx.report.id, ctx.admin.id, ctx.sup.id, photoRow.id, ...records.ids,
      'Lakeside Clinic', 'Main Block', 'Plot 12', 'Mlolongo',
      'Baraka', 'Otieno', 'Neema', 'Wanjiku', 'Imani', 'Achieng', 'Kilima', 'Depot', 'Kassim', 'Juma', 'Mwangi',
      'Faraji', 'Odhiambo', 'Mto Hardware', 'Zawadi', 'Chebet', 'Tumaini', 'Kiprop',
      '23456789', '0722 000 111', '722000111', '0733 000 444', '0711 000 333', '0745 000 222', '0755 000 666', '0766 000 777',
      '2417', 'QFT1ABC2DE', photoRow.fileName, 'baraka-otieno', 'CONTENT-MARKER', 'CAPTION-MARKER',
    ];
    for (const value of never) expect(sent).not.toContain(value);
  });

  it('names are put back in the stored draft; placeholders and the mapping are never stored or logged', async () => {
    current = anthropic;
    const ctx = await setup('aim-back', FULL_NOTES);
    await seedRecords(ctx);
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);

    const draft = res.json().report.aiDraft.draft;
    expect(draft.materialsDeliveries[0]).toMatchObject({ supplier: 'Kilima Depot', notes: 'Driver Kassim' });
    expect(draft.manpower.entries[0].employer).toBe('Neema');
    expect(draft.remarks).toBe('Otieno & Sons fixed formwork; Baraka Otieno and Baraka on site.');
    expect(draft.visitorsInstructions[0].name).toBe('Mzee Kazungu');

    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect(row.rawInput).toBe(FULL_NOTES);
    expect(JSON.stringify(row)).not.toMatch(/\[(Worker|Person|Contractor|Supplier) \d+\]/);

    // The result row holds counts only.
    const result = await resultRow(ctx.company.id);
    expect(result.changesAfter).toMatchObject({
      status: 'succeeded',
      removed: { names: 6, email: 0, phone: 1, pin: 0, idNumber: 1, account: 0, paymentRef: 1 },
    });
    const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { companyId: ctx.company.id } }));
    for (const value of ['Baraka', 'Otieno', 'Neema', 'Kilima', 'Kassim', 'Kazungu', '[Worker', '[Supplier', '[Person', '[Contractor']) {
      expect(audit).not.toContain(value);
    }

    // Logs: the server log and the provider log hold neither names nor placeholders.
    const logs = `${logLines.join('')}${JSON.stringify(providerLogs)}`;
    expect(logLines.length).toBeGreaterThan(0);
    for (const value of ['Baraka', 'Otieno', 'Neema', 'Kilima', 'Kassim', '[Worker', '[Supplier', '[Person', '[Contractor']) {
      expect(logs).not.toContain(value);
    }
  });

  it('for a company admin, team members, worker emergency contacts, contact people, drivers and consultants are replaced too', async () => {
    current = echo;
    const ctx = await setup('aim-people', PEOPLE_NOTES);
    await seedRecords(ctx);
    await addConsultant(ctx, 'Wekesa Barasa');
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.admin));
    expect(res.statusCode).toBe(200);
    expect(echo.calls[0]!.rawInput).toBe(
      '[Person 1] and [Person 2] checked the slab. [Person 3] called. [Person 4] and [Person 5] brought the pump; ' +
      'driver [Person 6]. Eng. [Person 7] approved the rebar. Mzee Kazungu watched.',
    );
    // Put back in the stored draft (the echo extractor copies the notes it received into remarks).
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect((row.aiDraft as { draft: { remarks: string } }).draft.remarks).toBe(
      'Zawadi and Kiprop checked the slab. Imani called. Juma Mwangi and Faraji brought the pump; driver Kassim Ali. ' +
      'Eng. Wekesa Barasa approved the rebar. Mzee Kazungu watched.',
    );
  });

  it('names of another company are not used: its records stay its own', async () => {
    current = echo;
    const ctx = await setup('aim-own', 'Baraka Otieno poured 12 m3.');
    const other = await createTestCompany(app, 'aim-own-other');
    await createTestWorker(other.company.id, { firstName: 'Baraka', lastName: 'Otieno' });
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);
    expect(echo.calls[0]!.rawInput).toBe('Baraka Otieno poured 12 m3.');
  });
});

// ─── P8: only records the user may read ───────────────────────────────────────

describe('names come only from records the user may read', () => {
  it('for a supervisor, the same notes: their own name and the records of their site; not other team members or consultants', async () => {
    current = echo;
    const ctx = await setup('aim-scope-sup', PEOPLE_NOTES);
    await seedRecords(ctx);
    await addConsultant(ctx, 'Wekesa Barasa');
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);
    expect(echo.calls[0]!.rawInput).toBe(
      'Zawadi and [Person 1] checked the slab. [Person 2] called. [Person 3] and [Person 4] brought the pump; ' +
      'driver [Person 5]. Eng. Wekesa Barasa approved the rebar. Mzee Kazungu watched.',
    );
  });

  it('a supervisor of site A: a worker only on site B is not replaced; once on site A, the worker is', async () => {
    const ctx = await setup('aim-scope-site', 'Baraka Otieno poured 12 m3. Neema helped.');
    const siteB = await createTestSite(ctx.company.id, ctx.project.id, 'East Wing');
    const baraka = await createTestWorker(ctx.company.id, { firstName: 'Baraka', lastName: 'Otieno' });
    const neema = await createTestWorker(ctx.company.id, { firstName: 'Neema', lastName: 'Wanjiku' });
    await assignWorkerToSite(ctx.company.id, ctx.project.id, siteB.id, baraka.id, ctx.admin.id);
    await assignWorkerToSite(ctx.company.id, ctx.project.id, ctx.site.id, neema.id, ctx.admin.id);

    expect(await previewAs(ctx.reportUrl, ctx.sup)).toMatchObject({
      notes: 'Baraka Otieno poured 12 m3. [Worker 1] helped.', removed: { names: 1 },
    });
    // The company admin may read every worker of the company.
    expect((await previewAs(ctx.reportUrl, ctx.admin)).notes).toBe('[Worker 1] poured 12 m3. [Worker 2] helped.');
    // Control: once the worker is on the supervisor's site, the name is replaced for the supervisor too.
    await assignWorkerToSite(ctx.company.id, ctx.project.id, ctx.site.id, baraka.id, ctx.admin.id);
    expect((await previewAs(ctx.reportUrl, ctx.sup)).notes).toBe('[Worker 1] poured 12 m3. [Worker 2] helped.');
  });

  it('a consultant name from a budget is replaced only with financial read access to that project', async () => {
    const ctx = await setup('aim-scope-finance', 'Eng. Wekesa Barasa approved the rebar. Achieng Nduta visited.');
    await addConsultant(ctx, 'Wekesa Barasa');
    const hillView = await createTestProject(ctx.company.id, 'Hill View');
    await addConsultant(ctx, 'Achieng Nduta', hillView.id);
    const pm = await createTestUser(app, ctx.company.id, 'project_manager', 'aim-scope-finance-pm');
    const pmFinance = await createTestUser(app, ctx.company.id, 'project_manager', 'aim-scope-finance-pmf', { canViewFinance: true });
    await assignUserToProject(ctx.company.id, ctx.project.id, pm.id);
    await assignUserToProject(ctx.company.id, ctx.project.id, pmFinance.id);

    const unchanged = 'Eng. Wekesa Barasa approved the rebar. Achieng Nduta visited.';
    expect((await previewAs(ctx.reportUrl, ctx.sup)).notes).toBe(unchanged);
    expect((await previewAs(ctx.reportUrl, pm)).notes).toBe(unchanged);
    // Financial read access to this project only: the consultant of the other project stays as written.
    expect((await previewAs(ctx.reportUrl, pmFinance)).notes).toBe('Eng. [Person 1] approved the rebar. Achieng Nduta visited.');
    expect((await previewAs(ctx.reportUrl, ctx.admin)).notes).toBe('Eng. [Person 1] approved the rebar. [Person 2] visited.');
  });

  it("team members: a supervisor's own name; a project manager's project members; a company admin's whole company", async () => {
    const ctx = await setup('aim-scope-team', 'Zawadi, Amani and Kiprop checked the slab.');
    const pm = await createTestUser(app, ctx.company.id, 'project_manager', 'aim-scope-team-pm');
    await rename(pm, 'Amani', 'Njoroge', '0790 000 555');
    await assignUserToProject(ctx.company.id, ctx.project.id, pm.id);

    expect((await previewAs(ctx.reportUrl, ctx.sup)).notes).toBe('Zawadi, Amani and [Person 1] checked the slab.');
    expect((await previewAs(ctx.reportUrl, pm)).notes).toBe('Zawadi, [Person 1] and [Person 2] checked the slab.');
    expect((await previewAs(ctx.reportUrl, ctx.admin)).notes).toBe('[Person 1], [Person 2] and [Person 3] checked the slab.');
  });

  it('a driver recorded on another site is not replaced for a supervisor; for a company admin it is', async () => {
    const ctx = await setup('aim-scope-delivery', 'Driver Kassim brought 20 t of sand.');
    const siteB = await createTestSite(ctx.company.id, ctx.project.id, 'East Wing');
    const delivery = await createTestDelivery(ctx.company.id, ctx.project.id, siteB.id, ctx.admin.id, { supplierName: 'Mto Hardware' });
    await prisma.deliveryRecord.update({ where: { id: delivery.id }, data: { driverName: 'Kassim Ali' } });

    expect((await previewAs(ctx.reportUrl, ctx.sup)).notes).toBe('Driver Kassim brought 20 t of sand.');
    expect((await previewAs(ctx.reportUrl, ctx.admin)).notes).toBe('Driver [Person 1] brought 20 t of sand.');
  });
});

// ─── P9 end to end, and the saved notes ──────────────────────────────────────

const CONTACT_NOTES =
  'Foreman 0700 000 123, stores@example.co.ke, supplier PIN P051234567Z, a/c 0123456789. ' +
  '12 m3 of C25 poured on level 2, 450 bags of cement, 0.5 hours lost to rain.';

describe('identifiers', () => {
  it('are removed from the text sent; every quantity stays; the saved notes are unchanged', async () => {
    current = echo;
    const ctx = await setup('aim-redact', CONTACT_NOTES);
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);
    expect(echo.calls).toEqual([{
      rawInput:
        `Foreman ${REDACTED_PHONE}, ${REDACTED_EMAIL}, supplier PIN ${REDACTED_PIN}, a/c ${REDACTED_ACCOUNT}. ` +
        '12 m3 of C25 poured on level 2, 450 bags of cement, 0.5 hours lost to rain.',
      context: { reportDate: '2026-12-14', timezone: 'Africa/Nairobi' },
      collectIncidents: true,
    }]);
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect(row.rawInput).toBe(CONTACT_NOTES);
    expect((await resultRow(ctx.company.id)).changesAfter).toMatchObject({
      removed: { names: 0, email: 1, phone: 1, pin: 1, idNumber: 0, account: 1, paymentRef: 0 },
    });
    const dump = JSON.stringify(await prisma.auditLog.findMany({ where: { companyId: ctx.company.id } }));
    for (const secret of ['0700 000 123', 'stores@example', 'P051234567Z', '0123456789']) expect(dump).not.toContain(secret);
  });
});

// ─── P5: the second line ──────────────────────────────────────────────────────

describe('while SENSITIVE_DATA_FIELDS is disabled', () => {
  beforeEach(() => { env.SENSITIVE_DATA_FIELDS = 'disabled'; });

  it.each([
    ['English', 'Mason injured his hand at the mixer, taken to hospital. 6 fundis on site.', ['injured his hand', 'hospital']],
    ['Swahili', 'Fundi aliumia mguu, alipelekwa zahanati. Tumemwaga slab.', ['aliumia', 'zahanati']],
  ])('%s health or injury notes → 422 AI_SENSITIVE_NOTES at the preview: not sent, no slot used, nothing written', async (lang, notes, terms) => {
    const ctx = await setup(`aim-health-${(lang as string).toLowerCase()}`, notes as string);
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      error: 'These notes mention an injury or health, so they were not sent for AI drafting. Remove those details, or write this report yourself.',
      code: 'AI_SENSITIVE_NOTES',
      terms,
    });
    expect(fake.calls).toHaveLength(0);
    expect(await aiRows(ctx.company.id)).toHaveLength(0);
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect(row).toMatchObject({ rawInput: notes, extractionStatus: 'not_requested', aiDraft: null });
  });

  it('is checked on the text as it would be sent: a health word inside a supplier name on file does not count', async () => {
    const ctx = await setup('aim-health-name', 'Hospital Supplies Ltd delivered 40 bags of cement.');
    // Control: without the record, the word counts.
    expect((await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup))).json()).toMatchObject({ code: 'AI_SENSITIVE_NOTES', terms: ['hospital'] });
    await createTestSupplier(ctx.company.id, { name: 'Hospital Supplies Ltd' });
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);
    expect(fake.calls[0]!.rawInput).toBe('[Supplier 1] delivered 40 bags of cement.');
  });

  it('other notes are drafted without asking for incidents, and none is stored', async () => {
    const ctx = await setup('aim-noinc', 'No injuries today. Toolbox talk on working at height. Plastering the clinic block.');
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.collectIncidents).toBe(false);
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect(row.aiPromptVersion).toBe(PROMPT_VERSION_NO_INCIDENTS);
    expect((row.aiDraft as { draft: { safety: { incidents: unknown[] } } }).draft.safety.incidents).toEqual([]);
  });
});

describe('while SENSITIVE_DATA_FIELDS is enabled', () => {
  it('health notes may be drafted and incidents are asked for', async () => {
    env.SENSITIVE_DATA_FIELDS = 'enabled';
    const ctx = await setup('aim-enabled', 'Mason injured his hand at the mixer, first aid given.');
    const res = await previewThenExtract(app, ctx.reportUrl, auth(ctx.sup));
    expect(res.statusCode).toBe(200);
    expect(fake.calls[0]!.collectIncidents).toBe(true);
    const row = await prisma.dailyReport.findUniqueOrThrow({ where: { id: ctx.report.id } });
    expect(row.aiPromptVersion).toBe(PROMPT_VERSION);
    expect((row.aiDraft as { draft: { safety: { incidents: unknown[] } } }).draft.safety.incidents).toHaveLength(1);
  });
});
