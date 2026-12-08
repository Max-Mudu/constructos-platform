/**
 * Company export and deletion (operator command scripts/company-admin.ts,
 * services/company-data.service.ts).
 *
 *  - every Prisma model is a company table, a credential table, an SQL table
 *    or the company itself; every column that the backup tool's rule treats
 *    as a file reference is a file field or explained;
 *  - export: one JSON and one CSV file per table plus a manifest; exactly this
 *    company's rows, compared with SQL written here rather than the code's own
 *    scopes; no credential and no column named like a secret; CSV text that a
 *    spreadsheet would run as a formula is neutralised; every stored-file key
 *    listed, a finalised revision's photos included;
 *  - deletion: refused without both confirmations, for an active company and
 *    without a backup reference; the export is written in the deletion's own
 *    transaction (its manifest SHA-256 is in the deletion's audit row); every
 *    table holds rows of both companies beforehand; afterwards this company's
 *    tables are empty but for the audit log, the other company's rows are
 *    unchanged (read with SQL written here) and a tombstone remains; stored
 *    files go through the storage drivers: every listed key and everything
 *    under the company's own prefixes, the other company's objects stay; a
 *    driver failure is reported with exit code 4 and delete-files repeats the
 *    step from the manifest; financial records are kept only when asked, with
 *    exactly the links stated in docs/COMPANY-DATA.md, until a second run;
 *    from the upload store only keys in the upload layout are deleted, any
 *    other key a row names is reported and left (one shared bucket here).
 *  - while a deletion runs (paused at a row another transaction holds): a row
 *    that names the company is not held up (an insert with a 2 s lock timeout
 *    succeeds); rows added meanwhile that name only the company are deleted
 *    right after it, with the files they name, and counted, while an audit
 *    row added meanwhile is kept and the owner's purge selects it (when that
 *    step fails, the command says what to run and exits 1); a sign-in
 *    by one of its users is answered at once and stops the deletion with
 *    nothing deleted, and a second run completes.
 *  - a deleted company is never reactivated: setCompanyActive refuses its
 *    tombstone, also for a reactivation that waited for the company row while
 *    the deletion ran.
 *  - no new company gets a slug that starts with deleted- (registration and
 *    create-first-company), so a deletion always gets its tombstone slug.
 *  - pay_period_locks and company_subscriptions are SQL tables (no generated
 *    model): checked through SQL where the database has them.
 */
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import {
  COMPANY_TABLES, CREDENTIAL_TABLES, csvCell, FILE_FIELDS, NOT_COMPANY_TABLES, NOT_FILE_FIELDS, SQL_MODELS, SQL_TABLES,
  keptTables,
} from '../src/services/company-data.service';
import * as companyData from '../src/services/company-data.service';
import { MemoryStorageDriver } from '../src/services/storage/memory';
import { LocalStorageDriver } from '../src/services/storage/local';
import { EXIT, runCompanyAdmin } from '../src/scripts/company-admin';
import { companySlug } from '../src/scripts/create-first-company';
import { setCompanyActive } from '../src/services/company.service';
import {
  clearDatabase, createTestCompany, createTestUser, createTestProject, createTestSite, createTestWorker,
  assignWorkerToSite, assignUserToProject, createTestLabourEntry, createTestAttendanceRecord, createTestInvoice,
  createTestBudget, createTestLineItem, createTestDelivery, createTestContractor, createTestSupplier,
  createTestNotification, createTestInstruction, createTestDrawing, createTestRevision, createTestDailyReport,
  createTestWorkPackage, createTestScheduleTask, createTestTarget,
} from './helpers/fixtures';

let app: FastifyInstance;
let out: string;

const TARGET = 'db.ops.test:5432/ops_db';
const DATABASE_URL = 'postgresql://u:not-shown@db.ops.test:5432/ops_db';

/** A store whose delete or list can be made to fail, like a bucket that refuses. */
class FakeStore extends MemoryStorageDriver {
  readonly failing = new Set<string>();
  listFails = false;

  async delete(key: string): Promise<void> {
    if (this.failing.has(key)) throw Object.assign(new Error('refused'), { name: 'AccessDenied' });
    return super.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    if (this.listFails) throw Object.assign(new Error('refused'), { name: 'AccessDenied' });
    return super.list(prefix);
  }
}
const fakeStores = () => ({ uploads: new FakeStore(), storage: new FakeStore() });
type Stores = ReturnType<typeof fakeStores>;

/** Without `s`, the command uses the configured storage (the local driver under test). */
const deps = (s?: Stores) => ({ isProduction: false, databaseUrl: DATABASE_URL, ...(s && { stores: () => s }) });

function cli(argv: string[], d = deps()) {
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`) };
  return runCompanyAdmin([...argv, '--operator', 'ops-test', '--confirm-database', TARGET], io, d)
    .then((code) => ({ code, text: lines.join('\n') }));
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
  out = mkdtempSync(path.join(os.tmpdir(), 'company-export-'));
});

afterEach(() => rmSync(out, { recursive: true, force: true }));

/** SQL tables this database has (company_subscriptions only where its migration ran). */
async function sqlTablesPresent(): Promise<string[]> {
  const present: string[] = [];
  for (const { table } of SQL_TABLES) {
    const [row] = await prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS ok`;
    if (row?.ok) present.push(table);
  }
  return present;
}

/**
 * A company with rows in every company and credential table (SQL tables
 * where present) and stored-file keys in the application's key layout.
 * Returns ids to look for and the keys its rows name, per store.
 */
async function world(slug: string) {
  const { company, admin } = await createTestCompany(app, slug);
  const pm = await createTestUser(app, company.id, 'project_manager', `${slug}-pm`);
  const project = await createTestProject(company.id, `${slug} project`);
  await prisma.project.update({ where: { id: project.id }, data: { location: `${slug} town` } });
  const site = await createTestSite(company.id, project.id, `${slug} site`);
  await prisma.jobSite.update({ where: { id: site.id }, data: { address: `${slug} road 12`, latitude: -1.2921, longitude: 36.8219 } });
  await assignUserToProject(company.id, project.id, pm.id);
  const worker = await createTestWorker(company.id, { firstName: `${slug}-worker` });
  await assignWorkerToSite(company.id, project.id, site.id, worker.id, admin.id);
  const labour = await createTestLabourEntry(company.id, project.id, site.id, worker.id, admin.id);
  await createTestAttendanceRecord(company.id, project.id, site.id, worker.id, admin.id);
  await createTestTarget(company.id, project.id, site.id, admin.id);
  const contractor = await createTestContractor(company.id, `${slug} contractor`);
  const supplier = await createTestSupplier(company.id, { name: `${slug} supplier` });
  const delivery = await createTestDelivery(company.id, project.id, site.id, admin.id);
  const inventory = await prisma.siteInventory.create({ data: { companyId: company.id, siteId: site.id, materialName: 'Cement', unitOfMeasure: 'bag' } });
  await prisma.inventoryTransaction.create({ data: {
    companyId: company.id, siteId: site.id, inventoryId: inventory.id, type: 'delivery_in', quantity: 5, unitOfMeasure: 'bag',
  } });

  // Finance.
  const budget = await createTestBudget(company.id, project.id);
  const line = await createTestLineItem(budget.id, company.id, project.id, { budgetedAmount: 1000 });
  const invoice = await createTestInvoice(company.id, project.id, {
    invoiceNumber: `${slug}-INV-1`, status: 'approved', totalAmount: 1500, budgetLineItemId: line.id,
    contractorId: contractor.id, supplierId: supplier.id,
  });
  await prisma.invoice.update({ where: { id: invoice.id }, data: { labourEntryId: labour.id, deliveryRecordId: delivery.id, siteId: site.id } });
  await prisma.invoicePayment.create({ data: {
    invoiceId: invoice.id, companyId: company.id, amount: 500, currency: 'USD', paymentDate: new Date('2026-11-01'),
    method: 'bank', recordedById: admin.id,
  } });
  await prisma.invoiceLineItem.create({ data: { invoiceId: invoice.id, companyId: company.id, description: 'Cement', quantity: 10, unitRate: 150, amount: 1500 } });
  const marketingLine = await createTestLineItem(budget.id, company.id, project.id, { budgetedAmount: 200 });
  await prisma.marketingBudgetEntry.create({ data: {
    budgetLineItemId: marketingLine.id, companyId: company.id, projectId: project.id, campaignName: 'Launch', channel: 'radio', budgetedAmount: 200,
  } });
  const consultantLine = await createTestLineItem(budget.id, company.id, project.id, { budgetedAmount: 300 });
  await prisma.consultantCostEntry.create({ data: {
    budgetLineItemId: consultantLine.id, companyId: company.id, projectId: project.id, consultantType: 'engineer',
    consultantName: `${slug} engineer`, feeAgreed: 300,
  } });
  await prisma.variationOrder.create({ data: {
    budgetId: budget.id, companyId: company.id, projectId: project.id, referenceNumber: 'VO-1', description: 'Extra slab',
    amount: 50, requestedById: admin.id,
  } });
  await prisma.financeInflow.create({ data: {
    companyId: company.id, sourceType: 'loan', sourceName: `${slug} bank`, amount: 5000, transactionDate: new Date('2026-11-01'),
    recordedById: admin.id,
  } });

  // People, documents and schedules.
  await createTestNotification(company.id, admin.id);
  await prisma.notificationPreference.create({ data: { companyId: company.id, userId: admin.id, type: 'invoice_approved' } });
  const instruction = await createTestInstruction(company.id, project.id, admin.id);
  const drawing = await createTestDrawing(company.id, project.id, admin.id);
  const revision = await createTestRevision(drawing.id, company.id, admin.id);
  await prisma.drawingComment.create({ data: { companyId: company.id, drawingId: drawing.id, revisionId: revision.id, userId: admin.id, text: 'Check the beam' } });
  await prisma.consultantAssignment.create({ data: { companyId: company.id, projectId: project.id, userId: pm.id, consultantType: 'architect' } });
  const wp = await createTestWorkPackage(company.id, project.id, site.id, contractor.id, admin.id);
  const task = await createTestScheduleTask(company.id, project.id, site.id, contractor.id, admin.id, wp.id);
  const next = await createTestScheduleTask(company.id, project.id, site.id, contractor.id, admin.id, wp.id, 'Second task');
  await prisma.scheduleDependency.create({ data: { companyId: company.id, taskId: next.id, dependsOnTaskId: task.id } });
  await prisma.scheduleMilestone.create({ data: {
    companyId: company.id, projectId: project.id, siteId: site.id, taskId: task.id, name: 'Slab done', plannedDate: new Date('2026-12-01'),
  } });
  await prisma.scheduleActivity.create({ data: { scheduleTaskId: task.id, userId: admin.id, type: 'comment' } });
  const plan = await prisma.weeklyPlan.create({ data: {
    companyId: company.id, projectId: project.id, siteId: site.id, contractorId: contractor.id,
    weekStartDate: new Date('2026-11-02'), createdById: admin.id,
  } });
  await prisma.weeklyPlanItem.create({ data: { weeklyPlanId: plan.id, taskId: task.id } });
  const schedule = await prisma.contractorSchedule.create({ data: {
    companyId: company.id, projectId: project.id, contractorId: contractor.id, scopeOfWork: 'Frame',
    startDate: new Date('2026-11-01'), endDate: new Date('2026-12-31'),
  } });
  await prisma.contractorMilestone.create({ data: { scheduleId: schedule.id, name: 'Frame up', dueDate: new Date('2026-12-15') } });

  // Credentials and devices.
  await prisma.pushToken.create({ data: { userId: admin.id, companyId: company.id, token: `push-${slug}-secret`, platform: 'expo' } });
  await prisma.refreshToken.create({ data: { userId: admin.id, tokenHash: `refresh-${slug}-secret`, expiresAt: new Date(Date.now() + 60_000) } });
  await prisma.passwordResetToken.create({ data: { userId: admin.id, tokenHash: `hash-${slug}-secret`, expiresAt: new Date(Date.now() + 60_000) } });

  // Stored files. Uploads carry no company in their key; daily reports and the logo do.
  const uploadKey = (dir: string, ext: string) => `${dir}/${randomUUID()}.${ext}`;
  const deliveryPhoto = uploadKey('photos', 'jpg');
  const deliveryDocument = uploadKey('documents', 'pdf');
  const attachment = uploadKey('instructions', 'pdf');
  await prisma.deliveryPhoto.create({ data: {
    deliveryRecordId: delivery.id, companyId: company.id, fileUrl: `/uploads/${deliveryPhoto}`, fileKey: deliveryPhoto,
    fileName: 'gate.jpg', fileSizeBytes: 10, uploadedById: admin.id,
  } });
  await prisma.deliveryDocument.create({ data: {
    deliveryRecordId: delivery.id, companyId: company.id, fileUrl: `/uploads/${deliveryDocument}`, fileKey: deliveryDocument,
    fileName: 'note.pdf', fileSizeBytes: 10, fileType: 'application/pdf', uploadedById: admin.id,
  } });
  await prisma.instructionAttachment.create({ data: {
    instructionId: instruction.id, companyId: company.id, fileUrl: `/uploads/${attachment}`, fileKey: attachment,
    fileName: 'instruction.pdf', fileSizeBytes: 10, fileType: 'application/pdf', uploadedById: admin.id,
  } });
  // In the upload service's layout (the shared fixture's key is not), like every upload key here.
  const drawingFile = uploadKey('drawings', 'pdf');
  await prisma.drawingRevision.update({ where: { id: revision.id }, data: { fileKey: drawingFile, fileUrl: `/uploads/${drawingFile}` } });
  const report = await createTestDailyReport(company.id, project.id, site.id, admin.id);
  const reportDir = `daily-reports/${company.id}/${report.id}`;
  const reportPhoto = `${reportDir}/photos/${randomUUID()}.jpg`;
  await prisma.dailyReportPhoto.create({ data: {
    companyId: company.id, dailyReportId: report.id, fileKey: reportPhoto, fileName: 'slab.jpg', fileType: 'image/jpeg',
    fileSizeBytes: 10, sha256: 'a'.repeat(64), uploadedById: admin.id,
  } });
  // A photo the reopened draft no longer has: only the finalised revision names it.
  const revisionPhoto = `${reportDir}/photos/${randomUUID()}.jpg`;
  const revisionPdf = `${reportDir}/rev-0-${randomUUID()}.pdf`;
  await prisma.dailyReportRevision.create({ data: {
    companyId: company.id, dailyReportId: report.id, revision: 0, content: {}, contentSchemaVersion: 1,
    photos: [
      { photoId: randomUUID(), fileKey: revisionPhoto, sha256: 'b'.repeat(64), caption: '', sortOrder: 0 },
      { photoId: randomUUID(), fileKey: reportPhoto, sha256: 'a'.repeat(64), caption: '', sortOrder: 1 },
    ],
    pdfFileKey: revisionPdf, contentHash: 'c'.repeat(64), finalisedById: admin.id, finalisedAt: new Date('2026-11-03T10:00:00Z'),
  } });
  const reportPdf = `${reportDir}/rev-1-${randomUUID()}.pdf`;
  await prisma.dailyReport.update({ where: { id: report.id }, data: { pdfFileKey: reportPdf } });
  const logo = `companies/${company.id}/logo/${slug}.png`;
  await prisma.company.update({ where: { id: company.id }, data: { logoKey: logo } });

  await prisma.auditLog.create({ data: { companyId: company.id, userId: admin.id, action: 'update', entityType: 'test' } });
  // A closed pay period (pay-period lock), written with SQL like the service that owns it.
  await prisma.$executeRaw`INSERT INTO "pay_period_locks" ("companyId", "action", "lockedThrough", "reason", "createdById")
    VALUES (${company.id}, 'close'::"PayPeriodLockAction", ${'2026-11-30'}::date, ${`${slug} November closed`}, ${admin.id})`;
  if ((await sqlTablesPresent()).includes('company_subscriptions')) {
    await prisma.$executeRaw`INSERT INTO "company_subscriptions" ("companyId", "plan", "status")
      VALUES (${company.id}, ${'Standard'}, 'active'::"CompanySubscriptionStatus")`;
  }
  return {
    company, admin, pm, project, site, invoice, contractor, supplier, delivery, labour, slug,
    files: {
      uploads: [deliveryPhoto, deliveryDocument, attachment, drawingFile],
      storage: [reportPhoto, revisionPhoto, revisionPdf, reportPdf, logo],
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

async function putFiles(s: { uploads: MemoryStorageDriver | LocalStorageDriver; storage: MemoryStorageDriver | LocalStorageDriver }, w: World) {
  for (const key of w.files.uploads) await s.uploads.put(key, Buffer.from(key), { contentType: 'application/octet-stream' });
  for (const key of w.files.storage) await s.storage.put(key, Buffer.from(key), { contentType: 'application/octet-stream' });
}

const suspend = (w: World) => prisma.company.update({ where: { id: w.company.id }, data: { isActive: false } });

const payPeriodLocks = async (companyId: string) => (await prisma.$queryRaw<Array<{ n: number }>>`
  SELECT count(*)::int AS n FROM "pay_period_locks" WHERE "companyId" = ${companyId}`)[0]!.n;

// ─── Independent oracle: SQL written here, not the code's own scopes ──────────

/** Tables without a companyId column: their company is their parent's. */
const VIA_PARENT_SQL: Record<string, string> = {
  weekly_plan_items:     'SELECT c.* FROM "weekly_plan_items" c JOIN "weekly_plans" p ON p."id" = c."weeklyPlanId" WHERE p."companyId" = $1 ORDER BY c."id"',
  schedule_activities:   'SELECT c.* FROM "schedule_activities" c JOIN "schedule_tasks" p ON p."id" = c."scheduleTaskId" WHERE p."companyId" = $1 ORDER BY c."id"',
  contractor_milestones: 'SELECT c.* FROM "contractor_milestones" c JOIN "contractor_schedules" p ON p."id" = c."scheduleId" WHERE p."companyId" = $1 ORDER BY c."id"',
  password_reset_tokens: 'SELECT c.* FROM "password_reset_tokens" c JOIN "users" p ON p."id" = c."userId" WHERE p."companyId" = $1 ORDER BY c."id"',
  refresh_tokens:        'SELECT c.* FROM "refresh_tokens" c JOIN "users" p ON p."id" = c."userId" WHERE p."companyId" = $1 ORDER BY c."id"',
};

async function rowsOf(table: string, companyId: string): Promise<Array<Record<string, unknown>>> {
  let sql = VIA_PARENT_SQL[table];
  if (sql === undefined) {
    const [has] = await prisma.$queryRaw<Array<{ ok: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = ${table} AND column_name = 'companyId') AS ok`;
    if (!has?.ok) throw new Error(`${table} has no companyId column: add its SQL to VIA_PARENT_SQL`);
    sql = `SELECT * FROM "${table}" WHERE "companyId" = $1 ORDER BY 1`;
  }
  return prisma.$queryRawUnsafe(sql, companyId);
}

const stringify = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/** Every company and credential table (SQL tables where present) with this company's rows. */
async function snapshot(companyId: string): Promise<Record<string, string>> {
  const snap: Record<string, string> = {};
  const tables = [...COMPANY_TABLES, ...CREDENTIAL_TABLES].map((s) => s.table).concat(await sqlTablesPresent());
  for (const table of tables) snap[table] = stringify(await rowsOf(table, companyId));
  snap.companies = stringify(await prisma.$queryRaw`SELECT * FROM "companies" WHERE "id" = ${companyId}`);
  return snap;
}
const emptyTables = (snap: Record<string, string>) => Object.entries(snap).filter(([, rows]) => rows === '[]').map(([t]) => t);

/** The one export directory written under `out`. */
function exportDir(): string {
  const dirs = readdirSync(out);
  expect(dirs).toHaveLength(1);
  return path.join(out, dirs[0]!);
}

const sha256Of = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

// ─── Coverage ────────────────────────────────────────────────────────────────

it('every model is a company table, a credential table, an SQL table or the company itself', () => {
  const listed: string[] = [...COMPANY_TABLES, ...CREDENTIAL_TABLES].map((s) => s.model as string)
    .concat(NOT_COMPANY_TABLES, SQL_MODELS);
  const models = Prisma.dmmf.datamodel.models.map((m) => m.name);
  expect(models.filter((m) => !listed.includes(m))).toEqual([]);
  // Listed but not a model here: only SQL models, when the client is older than the schema.
  expect(listed.filter((m) => !models.includes(m)).every((m) => SQL_MODELS.includes(m))).toBe(true);
});

it('every column the backup tool treats as a file reference is a file field or explained', () => {
  // The rule of ops/backup/sql/file-keys.psql: text columns named like a file
  // key or a link, and every JSON column (searched for "fileKey").
  const FILE_COLUMN = /((file|logo|photo|image|picture|pdf|document|attachment|signature|storage|object)_?key|url)$/i;
  const candidates = Prisma.dmmf.datamodel.models.flatMap((m) => m.fields
    .filter((f) => f.kind === 'scalar' && ((f.type === 'String' && FILE_COLUMN.test(f.name)) || f.type === 'Json'))
    .map((f) => `${m.name}.${f.name}`));
  const listed = FILE_FIELDS.map((f) => `${f.model}.${f.field}`);
  expect(candidates.filter((c) => !listed.includes(c) && !Object.hasOwn(NOT_FILE_FIELDS, c))).toEqual([]);
  expect([...listed, ...Object.keys(NOT_FILE_FIELDS)].filter((c) => !candidates.includes(c))).toEqual([]);
  expect(listed).toEqual(expect.arrayContaining(['DailyReportRevision.photos', 'DailyReportRevision.pdfFileKey', 'Company.logoKey']));
});

it('CSV cells: text a spreadsheet would run as a formula starts with an apostrophe; numbers keep their sign', () => {
  expect(csvCell('=1+2')).toBe("'=1+2");
  expect(csvCell('+254700000000')).toBe("'+254700000000");
  expect(csvCell('-2+3')).toBe("'-2+3");
  expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
  expect(csvCell('\tcmd')).toBe("'\tcmd");
  expect(csvCell('\rcmd')).toBe('"\'\rcmd"');
  expect(csvCell('a=b, c')).toBe('"a=b, c"');
  expect(csvCell(-5)).toBe('-5');
  expect(csvCell(new Prisma.Decimal('-12.50'))).toBe('-12.5');
  expect(csvCell({ note: '=1+2' })).toBe('"{""note"":""=1+2""}"');
  expect(csvCell(null)).toBe('');
});

// ─── Export ──────────────────────────────────────────────────────────────────

describe('export', () => {
  it('writes exactly this company, per table as JSON and CSV, without credentials or secret columns, and lists its stored files', async () => {
    const a = await world('exp-a');
    const b = await world('exp-b');
    await prisma.supplier.update({ where: { id: a.supplier.id }, data: { contactPerson: '=HYPERLINK("http://example.invalid")' } });
    const tables = [...COMPANY_TABLES.map((s) => s.table), ...await sqlTablesPresent()];
    const keyOf = (r: Record<string, unknown>) => String(r.id ?? r.companyId);
    // This company's rows before the export (which adds its own audit row), read with SQL written here.
    const expected: Record<string, string[]> = { companies: [a.company.id] };
    for (const table of tables) expected[table] = (await rowsOf(table, a.company.id)).map(keyOf).sort();

    const res = await cli(['export', '--company', a.slug, '--out', out]);
    expect(res.code).toBe(EXIT.OK);
    const dir = exportDir();
    const files = readdirSync(dir);
    for (const table of tables) expect(files).toEqual(expect.arrayContaining([`${table}.json`, `${table}.csv`]));
    for (const table of CREDENTIAL_TABLES.map((s) => s.table)) expect(files).not.toContain(`${table}.json`);

    // Exactly this company's rows, table by table; none of them empty.
    for (const [table, ids] of Object.entries(expected)) {
      const exported = JSON.parse(readFileSync(path.join(dir, `${table}.json`), 'utf8')) as Array<Record<string, unknown>>;
      expect([table, exported.map(keyOf).sort()]).toEqual([table, ids]);
      expect([table, ids.length]).not.toEqual([table, 0]);
    }

    // No credential and no column named like a secret, in any file written.
    // A new column that matches is reviewed: excluded (EXCLUDED_FIELDS) or, if harmless, added here.
    const SECRET = /token|hash|secret|passw|pwd|otp/;
    const REVIEWED = ['daily_reports.contentHash', 'daily_report_revisions.contentHash']; // hashes of report content
    const secretLooking: string[] = [];
    for (const file of files.filter((f) => f.endsWith('.csv'))) {
      const header = readFileSync(path.join(dir, file), 'utf8').split('\n')[0]!.split(',');
      for (const column of header) {
        const name = `${file.replace(/\.csv$/, '')}.${column}`;
        if (SECRET.test(column.toLowerCase()) && !REVIEWED.includes(name)) secretLooking.push(name);
      }
    }
    expect(secretLooking).toEqual([]);
    // The check can fail: the columns it lets through are there and match it.
    for (const name of REVIEWED) {
      const [table, column] = name.split('.') as [string, string];
      expect(readFileSync(path.join(dir, `${table}.csv`), 'utf8').split('\n')[0]!.split(',')).toContain(column);
      expect(SECRET.test(column.toLowerCase())).toBe(true);
    }
    const all = files.filter((f) => f !== 'manifest.json').map((f) => readFileSync(path.join(dir, f), 'utf8')).join('\n');
    for (const absent of [b.company.id, b.admin.id, b.admin.email, b.slug, b.invoice.id, 'passwordHash',
      'hash-exp-a-secret', 'refresh-exp-a-secret', 'push-exp-a-secret']) {
      expect(all).not.toContain(absent);
    }

    // CSV text is neutralised for spreadsheets; JSON keeps the value.
    expect(readFileSync(path.join(dir, 'suppliers.csv'), 'utf8')).toContain(`"'=HYPERLINK(""http://example.invalid"")"`);
    expect(JSON.parse(readFileSync(path.join(dir, 'suppliers.json'), 'utf8'))[0].contactPerson).toBe('=HYPERLINK("http://example.invalid")');

    const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ purpose: 'export', company: { id: a.company.id, slug: a.slug } });
    const rows = (t: string) => manifest.tables.find((x: { table: string }) => x.table === t)?.rows;
    expect(rows('users')).toBe(2);
    expect(rows('invoices')).toBe(1);
    expect(rows('pay_period_locks')).toBe(1);
    expect(rows('companies')).toBe(1);
    const lock = JSON.parse(readFileSync(path.join(dir, 'pay_period_locks.json'), 'utf8'))[0];
    expect(lock).toMatchObject({ companyId: a.company.id, action: 'close', reason: 'exp-a November closed', createdById: a.admin.id });
    expect(String(lock.lockedThrough)).toMatch(/^2026-11-30/);
    // Every key the rows name, a revision's photo included; none of the other company's.
    const listed = (store: string) => [...new Set(manifest.files.filter((f: { store: string }) => f.store === store)
      .map((f: { key: string }) => f.key))].sort();
    expect(listed('uploads')).toEqual([...a.files.uploads].sort());
    expect(listed('storage')).toEqual([...a.files.storage].sort());
    expect(manifest.storagePrefixes).toEqual([`daily-reports/${a.company.id}/`, `companies/${a.company.id}/`]);
    expect(res.text).toContain(`${a.files.uploads.length + a.files.storage.length} stored files listed`);

    // Read-only, apart from its own audit row.
    expect(await prisma.auditLog.count({ where: { companyId: a.company.id, action: 'export' } })).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { companyId: a.company.id, action: 'export' } });
    expect(audit.changesAfter).toMatchObject({ manifestSha256: sha256Of(path.join(dir, 'manifest.json')) });
  });
});

// ─── Deletion ────────────────────────────────────────────────────────────────

const deleteArgs = (slug: string, extra: string[] = []) =>
  ['delete', '--company', slug, '--out', out, '--backup-reference', 'pg-dump-2026-12-08', '--confirm-delete', slug, ...extra];

describe('delete', () => {
  it('refuses without both confirmations, while active, and without a backup reference', async () => {
    const a = await world('del-guard');
    const before = await snapshot(a.company.id);
    const base = ['delete', '--company', a.slug, '--out', out];

    expect((await cli([...base, '--backup-reference', 'snap-1'])).code).toBe(EXIT.USAGE);                       // no --confirm-delete
    expect((await cli([...base, '--backup-reference', 'snap-1', '--confirm-delete', 'other'])).code).toBe(EXIT.USAGE);
    expect((await cli([...base, '--confirm-delete', a.slug])).code).toBe(EXIT.USAGE);                           // no backup reference
    const lines: string[] = [];
    expect(await runCompanyAdmin([...base, '--backup-reference', 'snap-1', '--confirm-delete', a.slug, '--operator', 'x'],
      { out: (l) => lines.push(l), err: (l) => lines.push(l) }, deps())).toBe(EXIT.USAGE);                     // database not confirmed
    const active = await cli([...base, '--backup-reference', 'snap-1', '--confirm-delete', a.slug]);
    expect(active.code).toBe(EXIT.REFUSED);
    expect(active.text).toMatch(/Suspend it first/);

    expect(await snapshot(a.company.id)).toEqual(before);
    expect(readdirSync(out)).toEqual([]);
  });

  it('exports in its own transaction, deletes exactly this company, leaves a tombstone and deletes only its stored files', async () => {
    const s = fakeStores();
    const a = await world('del-a');
    const b = await world('del-b');
    await putFiles(s, a);
    await putFiles(s, b);
    // Objects no row names any more (a PDF attempt that failed), under each company's prefix.
    const strayA = `daily-reports/${a.company.id}/${randomUUID()}/rev-1-${randomUUID()}.pdf`;
    const strayB = `daily-reports/${b.company.id}/${randomUUID()}/rev-1-${randomUUID()}.pdf`;
    for (const key of [strayA, strayB]) await s.storage.put(key, Buffer.from('pdf'), { contentType: 'application/pdf' });
    await suspend(a);
    const aBefore = await snapshot(a.company.id);
    const bBefore = await snapshot(b.company.id);
    // Not vacuous: every table holds rows of both companies.
    expect(emptyTables(aBefore)).toEqual([]);
    expect(emptyTables(bBefore)).toEqual([]);
    const auditBefore = (await prisma.auditLog.findMany({ where: { companyId: a.company.id }, select: { id: true } })).map((r) => r.id);

    const res = await cli(deleteArgs(a.slug), deps(s));
    expect(res.code).toBe(EXIT.OK);
    expect(res.text).not.toMatch(/not-shown|hash-del-a-secret|refresh-del-a-secret|push-del-a-secret/);
    expect(res.text).toContain(`A tombstone remains: company ${a.company.id}, slug deleted-${a.company.id}.`);
    const listedCount = a.files.uploads.length + a.files.storage.length;
    expect(res.text).toContain(`Stored files deleted: ${listedCount + 1} of ${listedCount + 1} (${listedCount} listed in the export, ` +
      `1 more found under daily-reports/${a.company.id}/ and companies/${a.company.id}/).`);

    // The export: written by the deletion's transaction, which recorded its SHA-256, and holding what was deleted.
    const dir = exportDir();
    const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ purpose: 'deletion', company: { id: a.company.id, slug: a.slug } });
    for (const [table, rows] of Object.entries(aBefore)) {
      const counted = manifest.tables.find((x: { table: string }) => x.table === table)?.rows;
      if (CREDENTIAL_TABLES.some((c) => c.table === table)) expect(counted).toBeUndefined();
      else expect([table, counted]).toEqual([table, JSON.parse(rows).length]);
    }
    const deletion = await prisma.auditLog.findFirstOrThrow({
      where: { companyId: a.company.id, entityType: 'company', changesAfter: { path: ['event'], equals: 'company_data_deleted' } },
    });
    expect(deletion.changesAfter).toMatchObject({
      backupReference: 'pg-dump-2026-12-08', operator: 'ops-test', retained: [], kept: ['audit_logs'],
      deleted: { pay_period_locks: 1, weekly_plan_items: 1, push_tokens: 1, daily_report_revisions: 1, delivery_photos: 1 },
      exportManifestSha256: sha256Of(path.join(dir, 'manifest.json')), storedFiles: listedCount,
    });
    const filesAudit = await prisma.auditLog.findFirstOrThrow({
      where: { companyId: a.company.id, changesAfter: { path: ['event'], equals: 'company_files_deleted' } },
    });
    expect(filesAudit.changesAfter).toMatchObject({ deleted: listedCount + 1, failed: 0, listed: listedCount, foundUnderPrefixes: 1, retry: false });

    // This company: nothing left but the audit log and the tombstone (SQL written here).
    const after = await snapshot(a.company.id);
    for (const [table, rows] of Object.entries(after)) {
      if (table === 'companies' || table === 'audit_logs') continue;
      expect([table, JSON.parse(rows)]).toEqual([table, []]);
    }
    type AuditRow = { id: string; userId: string | null; changesAfter: { event?: string } };
    const audit = JSON.parse(after.audit_logs!) as AuditRow[];
    expect(audit.filter((r) => auditBefore.includes(r.id))).toHaveLength(auditBefore.length);
    expect(audit.filter((r) => !auditBefore.includes(r.id)).map((r) => r.changesAfter.event).sort())
      .toEqual(['company_data_deleted', 'company_files_deleted']);
    expect(audit.filter((r) => r.userId !== null)).toEqual([]);
    const tomb = await prisma.company.findUniqueOrThrow({ where: { id: a.company.id } });
    expect(tomb).toMatchObject({ name: 'Deleted company', slug: `deleted-${a.company.id}`, isActive: false, logoKey: null });

    // Stored files: this company's are gone, the other company's all stay.
    expect([...s.uploads.objects.keys()].sort()).toEqual([...b.files.uploads].sort());
    expect([...s.storage.objects.keys()].sort()).toEqual([...b.files.storage, strayB].sort());

    // The other company: every row as it was (SQL written here).
    expect(await snapshot(b.company.id)).toEqual(bBefore);
  });

  it('counts a stored file the storage refuses (exit 4); delete-files repeats the step from the recorded manifest only', async () => {
    const s = fakeStores();
    const a = await world('del-fail');
    await putFiles(s, a);
    const stray = `daily-reports/${a.company.id}/${randomUUID()}/rev-2-${randomUUID()}.pdf`;
    await s.storage.put(stray, Buffer.from('pdf'), { contentType: 'application/pdf' });
    await suspend(a);
    const stuck = a.files.storage[1]!;  // the photo only a finalised revision names
    s.storage.failing.add(stuck);
    s.storage.listFails = true;

    const res = await cli(deleteArgs(a.slug), deps(s));
    expect(res.code).toBe(EXIT.FILES_LEFT);
    const listedCount = a.files.uploads.length + a.files.storage.length;
    expect(res.text).toContain(`Stored files deleted: ${listedCount - 1} of ${listedCount} (${listedCount} listed in the export, 0 more found`);
    expect(res.text).toContain(`ERR Could not delete stored file ${stuck} (storage: AccessDenied).`);
    expect(res.text).toContain(`ERR Could not list daily-reports/${a.company.id}/ (AccessDenied): what is under it is not deleted.`);
    expect(res.text).toMatch(/ERR Stored files are left\. Run again when the cause is fixed: company-admin delete-files /);
    expect(s.storage.objects.has(stuck)).toBe(true);
    expect(s.storage.objects.has(stray)).toBe(true);
    const tomb = `deleted-${a.company.id}`;
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { companyId: a.company.id, changesAfter: { path: ['event'], equals: 'company_files_deleted' } },
    });
    expect(audit.changesAfter).toMatchObject({
      deleted: listedCount - 1, failed: 1, failedKeys: [stuck],
      unlistedPrefixes: [`daily-reports/${a.company.id}/`, `companies/${a.company.id}/`], retry: false,
    });

    const manifestPath = path.join(exportDir(), 'manifest.json');
    // Only the manifest this deletion recorded, only for the tombstone, with --confirm-delete.
    const editedPath = path.join(out, 'edited.json');
    const edited = JSON.parse(readFileSync(manifestPath, 'utf8'));
    edited.files.push({ table: 'x', field: 'fileKey', store: 'uploads', key: 'photos/someone-else.jpg' });
    writeFileSync(editedPath, JSON.stringify(edited, null, 2));
    const refusedEdited = await cli(['delete-files', '--company', tomb, '--manifest', editedPath, '--confirm-delete', tomb], deps(s));
    expect(refusedEdited.code).toBe(EXIT.REFUSED);
    expect(refusedEdited.text).toContain('is not the manifest that a deletion of');
    expect((await cli(['delete-files', '--company', tomb, '--manifest', manifestPath, '--confirm-delete', 'x'], deps(s))).code).toBe(EXIT.USAGE);
    const other = await world('del-live');
    const copy = path.join(out, 'copy.json');
    copyFileSync(manifestPath, copy);
    const refusedLive = await cli(['delete-files', '--company', other.slug, '--manifest', copy, '--confirm-delete', other.slug], deps(s));
    expect(refusedLive.code).toBe(EXIT.REFUSED);
    expect(refusedLive.text).toContain('is not a deleted company');
    expect(s.storage.objects.has(stuck)).toBe(true);

    // Once the storage works again.
    s.storage.failing.clear();
    s.storage.listFails = false;
    const again = await cli(['delete-files', '--company', tomb, '--manifest', manifestPath, '--confirm-delete', tomb], deps(s));
    expect(again.code).toBe(EXIT.OK);
    expect(again.text).toContain(`Stored files deleted: ${listedCount + 1} of ${listedCount + 1} (${listedCount} listed in the export, 1 more found`);
    expect(s.uploads.objects.size).toBe(0);
    expect(s.storage.objects.size).toBe(0);
    expect(await prisma.auditLog.count({
      where: { companyId: a.company.id, changesAfter: { path: ['retry'], equals: true } },
    })).toBe(1);
  });

  it('when the storage settings are unusable, deletes the rows and leaves every file for delete-files (exit 4)', async () => {
    const a = await world('del-nostore');
    await suspend(a);
    const res = await cli(deleteArgs(a.slug), {
      ...deps(), stores: () => { throw new Error('STORAGE_DRIVER=s3 requires these environment variables: S3_BUCKET'); },
    });
    expect(res.code).toBe(EXIT.FILES_LEFT);
    expect(res.text).toContain('ERR Stored files were not deleted: STORAGE_DRIVER=s3 requires these environment variables: S3_BUCKET.');
    expect(res.text).toContain(`ERR Fix the storage settings, then run: company-admin delete-files --company deleted-${a.company.id} --manifest `);
    expect(await prisma.user.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { companyId: a.company.id, changesAfter: { path: ['event'], equals: 'company_files_deleted' } } })).toBe(0);
  });

  it('deletes the files from the configured storage (the local driver here) when no store is given', async () => {
    const a = await world('del-local');
    const local = { uploads: new LocalStorageDriver(), storage: new LocalStorageDriver() };
    await putFiles(local, a);
    const stray = `daily-reports/${a.company.id}/${randomUUID()}/photos/${randomUUID()}.jpg`;
    await local.storage.put(stray, Buffer.from('jpg'), { contentType: 'image/jpeg' });
    await suspend(a);

    const res = await cli(deleteArgs(a.slug));
    expect(res.code).toBe(EXIT.OK);
    for (const key of [...a.files.uploads, ...a.files.storage, stray]) expect([key, await local.storage.get(key)]).toEqual([key, null]);
    expect(await local.storage.list(`daily-reports/${a.company.id}/`)).toEqual([]);
  });

  it('deletes only upload keys in the upload layout; any other key a row names is reported and left', async () => {
    // One bucket for uploads and daily reports, as with STORAGE_DRIVER=s3.
    const bucket = new FakeStore();
    const s = { uploads: bucket, storage: bucket };
    const { company } = await createTestCompany(app, 'keys-a');
    const other = await createTestCompany(app, 'keys-b');
    const upload = `photos/${randomUUID()}.jpg`;
    const othersPhoto = `daily-reports/${other.company.id}/${randomUUID()}/photos/${randomUUID()}.jpg`;
    const notRandom = 'photos/not-a-random-id.jpg';
    for (const [i, key] of [upload, othersPhoto, notRandom].entries()) {
      await bucket.put(key, Buffer.from(key), { contentType: 'image/jpeg' });
      // A worker photo is a link, /uploads/<key>, and no route checks what it names.
      const worker = await createTestWorker(company.id, { firstName: `keys-${i}` });
      await prisma.worker.update({ where: { id: worker.id }, data: { photoUrl: `/uploads/${key}` } });
    }
    await prisma.company.update({ where: { id: company.id }, data: { isActive: false } });

    const res = await cli(deleteArgs('keys-a'), deps(s));
    expect(res.code).toBe(EXIT.OK);
    expect(res.text).toContain('Stored files deleted: 1 of 3 (3 listed in the export, 0 more found under');
    expect(bucket.objects.has(upload)).toBe(false);
    for (const key of [othersPhoto, notRandom]) {
      expect(res.text).toContain(`ERR Not deleted: ${key} is not an upload key (uploads are photos/, documents/, drawings/ or instructions/ and a random id)`);
      expect([key, bucket.objects.has(key)]).toEqual([key, true]);
    }
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { companyId: company.id, changesAfter: { path: ['event'], equals: 'company_files_deleted' } },
    });
    expect(audit.changesAfter).toMatchObject({ deleted: 1, failed: 0, skipped: 2 });
    expect([...(audit.changesAfter as { skippedKeys: string[] }).skippedKeys].sort()).toEqual([othersPhoto, notRandom].sort());
  });

  it('keeps the financial records with every project and site when asked, emptying the links to what it deletes; a second run removes them', async () => {
    expect(keptTables([])).toEqual(['audit_logs']);
    expect(keptTables(['financial'])).toEqual(expect.arrayContaining(['audit_logs', 'pay_period_locks', 'invoices', 'budgets', 'users', 'projects', 'job_sites']));
    expect(keptTables(['financial'])).not.toEqual(expect.arrayContaining(['company_subscriptions']));
    expect(keptTables(['financial'])).not.toEqual(expect.arrayContaining(['suppliers']));
    const s = fakeStores();
    const a = await world('del-keep');
    await putFiles(s, a);
    // A project and site that no financial record names: kept as well.
    const idleProject = await createTestProject(a.company.id, 'Idle project');
    const idleSite = await createTestSite(a.company.id, idleProject.id, 'Idle site');
    await suspend(a);
    const sitesBefore = await prisma.jobSite.findMany({ where: { companyId: a.company.id }, orderBy: { id: 'asc' } });
    const projectsBefore = await prisma.project.findMany({ where: { companyId: a.company.id }, orderBy: { id: 'asc' } });

    const res = await cli(deleteArgs(a.slug, ['--retain', 'financial']), deps(s));
    expect(res.code).toBe(EXIT.OK);
    expect(res.text).toMatch(/kept: [^\n]*pay_period_locks/);
    expect(await payPeriodLocks(a.company.id)).toBe(1);

    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: a.invoice.id } });
    expect(Number(invoice.totalAmount)).toBe(1500);
    // Suppliers, contractors, deliveries and labour entries are deleted: the kept invoice's links to them are empty.
    expect(invoice).toMatchObject({ contractorId: null, supplierId: null, deliveryRecordId: null, labourEntryId: null, siteId: a.site.id, projectId: a.project.id });
    expect(invoice.budgetLineItemId).not.toBeNull();
    for (const [what, n] of [
      ['contractors', await prisma.contractor.count({ where: { companyId: a.company.id } })],
      ['suppliers', await prisma.supplier.count({ where: { companyId: a.company.id } })],
      ['deliveries', await prisma.deliveryRecord.count({ where: { companyId: a.company.id } })],
      ['labour entries', await prisma.labourEntry.count({ where: { companyId: a.company.id } })],
      ['workers', await prisma.worker.count({ where: { companyId: a.company.id } })],
    ] as const) expect([what, n]).toEqual([what, 0]);
    // Every project and site, with its location, address and GPS position.
    expect(await prisma.jobSite.findMany({ where: { companyId: a.company.id }, orderBy: { id: 'asc' } })).toEqual(sitesBefore);
    expect(await prisma.project.findMany({ where: { companyId: a.company.id }, orderBy: { id: 'asc' } })).toEqual(projectsBefore);
    expect(sitesBefore.map((x) => x.id)).toEqual(expect.arrayContaining([a.site.id, idleSite.id]));
    expect(sitesBefore.find((x) => x.id === a.site.id)).toMatchObject({ address: 'del-keep road 12' });
    expect(Number(sitesBefore.find((x) => x.id === a.site.id)!.latitude)).toBeCloseTo(-1.2921, 4);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: a.invoice.id } })).toBe(1);
    expect(await prisma.invoiceLineItem.count({ where: { invoiceId: a.invoice.id } })).toBe(1);
    expect(await prisma.budget.count({ where: { companyId: a.company.id } })).toBe(1);
    expect(await prisma.variationOrder.count({ where: { companyId: a.company.id } })).toBe(1);
    expect(await prisma.financeInflow.count({ where: { companyId: a.company.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { companyId: a.company.id, entityType: 'test' } })).toBe(1);
    const users = await prisma.user.findMany({ where: { companyId: a.company.id } });
    expect(users).toHaveLength(2);
    for (const u of users) {
      expect(u.email).toMatch(/^deleted-.*@deleted\.invalid$/);
      expect(u).toMatchObject({ firstName: 'Deleted', lastName: 'user', phone: null, isActive: false });
    }
    expect(await prisma.passwordResetToken.count({ where: { userId: a.admin.id } })).toBe(0);
    expect(await prisma.pushToken.count({ where: { companyId: a.company.id } })).toBe(0);
    expect((await prisma.company.findUniqueOrThrow({ where: { id: a.company.id } })).name).toBe(a.company.name);
    // Stored files are never kept.
    expect(s.uploads.objects.size + s.storage.objects.size).toBe(0);

    // When the financial retention period ends: the same command on the tombstone's slug.
    const tomb = `deleted-${a.company.id}`;
    rmSync(out, { recursive: true, force: true });
    const second = await cli(['delete', '--company', tomb, '--out', out, '--backup-reference', 'snap-3', '--confirm-delete', tomb], deps(s));
    expect(second.code).toBe(EXIT.OK);
    expect(await prisma.invoice.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.invoicePayment.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.budget.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.project.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.jobSite.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.user.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await payPeriodLocks(a.company.id)).toBe(0);
    expect(await prisma.auditLog.count({ where: { companyId: a.company.id, entityType: 'test' } })).toBe(1);
    expect(await prisma.company.findUniqueOrThrow({ where: { id: a.company.id } })).toMatchObject({ name: 'Deleted company', slug: tomb, isActive: false });
  });

  it('refuses an unknown or empty retention value, and "audit" (the audit log is always kept)', async () => {
    const a = await world('del-bad');
    await suspend(a);
    for (const value of ['everything', 'audit', 'audit,financial', '', 'financial,']) {
      const res = await cli(deleteArgs(a.slug, ['--retain', value]));
      expect([value, res.code]).toEqual([value, EXIT.USAGE]);
      expect(res.text).toContain('--retain can only be "financial" (the audit log is always kept)');
    }
    expect(readdirSync(out)).toEqual([]);
    expect((await prisma.company.findUniqueOrThrow({ where: { id: a.company.id } })).slug).toBe(a.slug);
  });
});

// ─── While a deletion runs ───────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sessions of this database waiting for a row lock (nothing else uses the test database meanwhile). */
async function rowLockWaits(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE a.datname = current_database() AND l.granted = false AND l.locktype IN ('transactionid', 'tuple')`;
  return row?.n ?? 0;
}

async function untilWaiting(n: number, what: string): Promise<void> {
  const end = Date.now() + 8000;
  while ((await rowLockWaits()) < n) {
    if (Date.now() > end) throw new Error(`${what} never waited for a row lock`);
    await sleep(10);
  }
}

/** `p` if it settles within `ms`, otherwise 'still waiting'. */
const within = <T>(ms: number, p: Promise<T>): Promise<T | 'still waiting'> =>
  Promise.race([p, sleep(ms).then(() => 'still waiting' as const)]);

/**
 * A suspended company (administrator, project manager, supplier) whose
 * deletion stops at its supplier row, which another transaction holds (FOR
 * SHARE) until release(). By then the deletion holds the company row and has
 * exported and deleted every table before suppliers; no tombstone yet.
 */
async function pausedCompany(slug: string) {
  const { company } = await createTestCompany(app, slug);
  const pm = await createTestUser(app, company.id, 'project_manager', `${slug}-pm`);
  const supplier = await createTestSupplier(company.id, { name: `${slug} supplier` });
  await prisma.company.update({ where: { id: company.id }, data: { isActive: false } });
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const isHeld = new Promise<void>((r) => { held = r; });
  const holder = prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "suppliers" WHERE "id" = ${supplier.id} FOR SHARE`;
    held();
    await released;
  }, { timeout: 30000, maxWait: 10000 });
  await isHeld;
  return { company, pm, slug, tomb: `deleted-${company.id}`, release: async () => { release(); await holder; } };
}

const signIn = (email: string) =>
  app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'TestPass1' } });

describe('while a deletion runs', () => {
  it('rows that name the company are not held up: an insert with a 2 s lock timeout succeeds while the deletion holds its row', async () => {
    const p = await pausedCompany('run-lock');
    const deletion = cli(deleteArgs(p.slug), deps(fakeStores()));
    let tookMs = -1;
    let added = '';
    let error: unknown;
    try {
      await untilWaiting(1, 'the deletion');
      const started = Date.now();
      added = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '2s'`);
        // Like the audit row of a sign-in attempt, which names the company.
        return (await tx.auditLog.create({ data: { companyId: p.company.id, action: 'login', entityType: 'auth' } })).id;
      });
      tookMs = Date.now() - started;
    } catch (err) {
      error = err;
    } finally {
      await p.release();
    }
    const res = await deletion;
    if (error) throw error;
    expect(tookMs).toBeLessThan(1500);
    expect(res.code).toBe(EXIT.OK);
    expect(await prisma.company.findUniqueOrThrow({ where: { id: p.company.id } })).toMatchObject({ slug: p.tomb, isActive: false });
    // An audit row: kept with the company's audit log.
    expect(await prisma.auditLog.findUnique({ where: { id: added } })).not.toBeNull();
  });

  it('rows added meanwhile that name only the company are deleted right after it, with the files they name, and counted', async () => {
    const s = fakeStores();
    const p = await pausedCompany('run-late');
    const latePhoto = `photos/${randomUUID()}.jpg`;
    await s.uploads.put(latePhoto, Buffer.from('jpg'), { contentType: 'image/jpeg' });
    s.uploads.failing.add(latePhoto);  // refused at first: delete-files repeats it below
    const deletion = cli(deleteArgs(p.slug), deps(s));
    let lateAudit = '';
    let error: unknown;
    try {
      await untilWaiting(1, 'the deletion');
      // Not in the deletion's snapshot.
      await createTestSupplier(p.company.id, { name: 'Late supplier' });
      const worker = await createTestWorker(p.company.id, { firstName: 'Late' });
      await prisma.worker.update({ where: { id: worker.id }, data: { photoUrl: `/uploads/${latePhoto}` } });
      lateAudit = (await prisma.auditLog.create({ data: { companyId: p.company.id, action: 'login', entityType: 'auth' } })).id;
    } catch (err) {
      error = err;
    } finally {
      await p.release();
    }
    const res = await deletion;
    if (error) throw error;

    expect(res.text).toContain('Rows added while the deletion ran, deleted right after it: 2 (workers 1, suppliers 1); ' +
      "they name 1 stored file, deleted with the export's below.");
    expect(await prisma.supplier.count({ where: { companyId: p.company.id } })).toBe(0);
    expect(await prisma.worker.count({ where: { companyId: p.company.id } })).toBe(0);
    const manifestPath = path.join(exportDir(), 'manifest.json');
    const late = await prisma.auditLog.findFirstOrThrow({
      where: { companyId: p.company.id, changesAfter: { path: ['event'], equals: 'company_late_rows_deleted' } },
    });
    expect(late.changesAfter).toMatchObject({
      deleted: { workers: 1, suppliers: 1 }, anonymisedUsers: 0, storedFiles: [{ store: 'uploads', key: latePhoto }],
      operator: 'ops-test', exportManifestSha256: sha256Of(manifestPath),
    });
    // The audit row added meanwhile is kept: the command's role cannot delete audit rows. The owner's
    // removal of a deleted company's audit rows (docs/COMPANY-DATA.md §3) selects it with the others.
    const [purge] = await prisma.$queryRaw<Array<{ ids: string[] }>>`
      SELECT array_agg(a."id") AS ids FROM "audit_logs" a JOIN "companies" c ON a."companyId" = c."id"
      WHERE c."id" = ${p.company.id} AND c."slug" = 'deleted-' || c."id" AND NOT c."isActive"`;
    expect(purge!.ids).toContain(lateAudit);

    // The late photo was refused (exit 4); delete-files deletes it from the deletion's record.
    expect(res.code).toBe(EXIT.FILES_LEFT);
    expect(res.text).toContain(`ERR Could not delete stored file ${latePhoto} (uploads: AccessDenied).`);
    s.uploads.failing.clear();
    const again = await cli(['delete-files', '--company', p.tomb, '--manifest', manifestPath, '--confirm-delete', p.tomb], deps(s));
    expect(again.code).toBe(EXIT.OK);
    expect(s.uploads.objects.has(latePhoto)).toBe(false);
  });

  it('if those rows cannot be deleted, it says so and what to run, still deletes the stored files and exits 1', async () => {
    const { company } = await createTestCompany(app, 'run-sweep');
    await prisma.company.update({ where: { id: company.id }, data: { isActive: false } });
    const tomb = `deleted-${company.id}`;
    const sweep = jest.spyOn(companyData, 'deleteLateRows')
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'P2034' }));
    let res: { code: number; text: string };
    try {
      res = await cli(deleteArgs('run-sweep'), deps(fakeStores()));
    } finally {
      sweep.mockRestore();
    }
    expect(res.text).toContain('ERR Rows added while the deletion ran could not be deleted (P2034). The deletion itself is complete. ' +
      `To delete them, run delete again with --company ${tomb} --confirm-delete ${tomb} and otherwise the same options.`);
    expect(res.text).toContain('Stored files deleted: 0 of 0 (0 listed in the export');
    expect(res.code).toBe(EXIT.REFUSED);
    expect((await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).slug).toBe(tomb);
    // As it says.
    const again = await cli(['delete', '--company', tomb, '--out', out, '--backup-reference', 'pg-dump-2026-12-08', '--confirm-delete', tomb], deps(fakeStores()));
    expect(again.text).toContain('Rows added while the deletion ran: none.');
    expect(again.code).toBe(EXIT.OK);
  });

  it('a sign-in by one of its users is answered at once; the deletion then stops with nothing deleted, and a second run completes', async () => {
    const p = await pausedCompany('run-signin');
    const deletion = cli(deleteArgs(p.slug), deps(fakeStores()));
    let login: ReturnType<typeof signIn> | undefined;
    let early: unknown;
    let error: unknown;
    try {
      await untilWaiting(1, 'the deletion');
      login = signIn(p.pm.email);
      early = await within(2000, login);
    } catch (err) {
      error = err;
    } finally {
      await p.release();
    }
    const first = await deletion;
    const answer = login && await login;
    if (error) throw error;
    // Answered while the deletion held the company row.
    expect(early).not.toBe('still waiting');
    expect(answer?.statusCode).toBe(403);
    // Its audit row names the user, whom the deletion then deletes: rather than miss that row, the
    // deletion stops, and nothing is deleted.
    expect(first.code).toBe(EXIT.REFUSED);
    expect(first.text).toContain('Refused: the data changed while this command ran (a write conflict)');
    expect(await prisma.company.findUniqueOrThrow({ where: { id: p.company.id } })).toMatchObject({ slug: p.slug, isActive: false });
    expect(await prisma.user.count({ where: { companyId: p.company.id } })).toBe(2);
    expect(await prisma.supplier.count({ where: { companyId: p.company.id } })).toBe(1);
    // Run again, as the command says.
    const second = await cli(deleteArgs(p.slug), deps(fakeStores()));
    expect(second.code).toBe(EXIT.OK);
    expect(await prisma.user.count({ where: { companyId: p.company.id } })).toBe(0);
  });
});

describe('a deleted company is never reactivated', () => {
  const suspended = async (slug: string) => {
    const { company } = await createTestCompany(app, slug);
    await prisma.company.update({ where: { id: company.id }, data: { isActive: false } });
    return company;
  };

  it('setCompanyActive refuses the tombstone a deletion left, writing nothing; it stays inactive', async () => {
    const company = await suspended('react-del');
    const deleted = await cli(['delete', '--company', 'react-del', '--out', out, '--backup-reference', 'snap-r', '--confirm-delete', 'react-del'], deps(fakeStores()));
    expect(deleted.code).toBe(EXIT.OK);
    const tomb = `deleted-${company.id}`;
    const audits = await prisma.auditLog.count({ where: { companyId: company.id } });

    await expect(setCompanyActive(company.id, true, 'Paid again', { operator: 'ops-test', source: 'test' }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'A deleted company cannot be reactivated' });

    expect(await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).toMatchObject({ slug: tomb, isActive: false });
    expect(await prisma.auditLog.count({ where: { companyId: company.id } })).toBe(audits);
  });

  it('a reactivation that waits for the company row while the deletion runs is refused when the deletion commits', async () => {
    const p = await pausedCompany('react-race');
    const deletion = cli(deleteArgs(p.slug), deps(fakeStores()));
    let reactivation: Promise<{ code: number; text: string }> | undefined;
    let error: unknown;
    try {
      await untilWaiting(1, 'the deletion');
      // The command still finds the company by its slug (no tombstone yet) and calls setCompanyActive,
      // which waits for the row that the deletion holds.
      reactivation = cli(['reactivate', '--company', p.slug, '--reason', 'Paid'])
        .catch((err: unknown) => ({ code: -1, text: String(err) }));
      await untilWaiting(2, 'the reactivation');
    } catch (err) {
      error = err;
    } finally {
      await p.release();
    }
    const deleted = await deletion;
    const res = reactivation && await reactivation;
    if (error) throw error;
    expect(deleted.code).toBe(EXIT.OK);
    expect(res?.text).toContain('Refused: A deleted company cannot be reactivated. Nothing was changed.');
    expect(res?.code).toBe(EXIT.REFUSED);
    expect(await prisma.company.findUniqueOrThrow({ where: { id: p.company.id } })).toMatchObject({ slug: p.tomb, isActive: false });
    expect(await prisma.auditLog.count({
      where: { companyId: p.company.id, changesAfter: { path: ['event'], equals: 'company_reactivated' } },
    })).toBe(0);
  });
});

describe('tombstone slugs', () => {
  it('no new company gets a slug that starts with deleted-, so a deletion always gets its tombstone slug', async () => {
    const { company } = await createTestCompany(app, 'slug-a');
    await prisma.company.update({ where: { id: company.id }, data: { isActive: false } });
    const names = [`Deleted ${company.id}`, 'Deleted', 'deleted', `deleted-${company.id}`];
    const slugs: string[] = [];
    for (const [i, companyName] of names.entries()) {
      const email = `owner-${i}@slug.test`;
      const res = await app.inject({
        method: 'POST', url: '/api/v1/auth/register',
        payload: { email, password: 'SecurePass1', firstName: 'Owner', lastName: `Number ${i}`, companyName, currency: 'USD' },
      });
      expect([companyName, res.statusCode]).toEqual([companyName, 201]);
      slugs.push((await prisma.user.findUniqueOrThrow({ where: { email }, select: { company: { select: { slug: true } } } })).company.slug);
    }
    expect(slugs).toEqual([`company-deleted-${company.id}`, 'company-deleted', 'company-deleted-1', `company-deleted-${company.id}-1`]);
    // create-first-company: the same rule. Other slugs are unchanged.
    for (const name of names) expect([name, companySlug(name).startsWith('deleted')]).toEqual([name, false]);
    expect(companySlug(`Deleted ${company.id}`)).toBe(`company-deleted-${company.id}`);
    expect(companySlug('Acme Deleted Builders')).toBe('acme-deleted-builders');
    expect(companySlug('Deletedness Ltd')).toBe('deletedness-ltd');

    const res = await cli(deleteArgs('slug-a'), deps(fakeStores()));
    expect(res.code).toBe(EXIT.OK);
    expect((await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).slug).toBe(`deleted-${company.id}`);
  });
});
