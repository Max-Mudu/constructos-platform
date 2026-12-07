/**
 * Company export and deletion (operator command scripts/company-admin.ts,
 * services/company-data.service.ts).
 *
 *  - every Prisma model is either a company table, a credential table or the
 *    company itself, so a new table cannot be left out of export or deletion;
 *  - export: one JSON and one CSV file per table plus a manifest; only this
 *    company's rows; no password or token hashes; stored-file keys listed;
 *  - deletion: refused without both confirmations, for an active company and
 *    without a backup reference; exports first; deletes only this company's
 *    rows (another company is byte-for-byte unchanged); leaves a tombstone;
 *    deletes only this company's stored files; always keeps the audit log
 *    (the API's database role may not remove audit rows); keeps financial
 *    records (pay-period locks included) only when asked, anonymising the
 *    users, until a second run.
 *  - pay_period_locks and company_subscriptions are SQL tables (no generated
 *    model): checked through SQL where the database has them.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import {
  COMPANY_TABLES, CREDENTIAL_TABLES, NOT_COMPANY_TABLES, SQL_MODELS, SQL_TABLES, keptTables,
} from '../src/services/company-data.service';
import { EXIT, runCompanyAdmin } from '../src/scripts/company-admin';
import {
  clearDatabase, createTestCompany, createTestUser, createTestProject, createTestSite, createTestWorker,
  assignWorkerToSite, assignUserToProject, createTestLabourEntry, createTestAttendanceRecord, createTestInvoice,
  createTestBudget, createTestLineItem, createTestDelivery, createTestContractor, createTestSupplier,
  createTestNotification, createTestInstruction, createTestDrawing, createTestRevision, createTestDailyReport,
  createTestWorkPackage, createTestScheduleTask,
} from './helpers/fixtures';

let app: FastifyInstance;
let out: string;

const TARGET = 'db.ops.test:5432/ops_db';
const deps = (deleted: string[] = []) => ({
  isProduction: false,
  databaseUrl:  `postgresql://u:not-shown@db.ops.test:5432/ops_db`,
  deleteFile:   async (_store: string, key: string) => { deleted.push(key); },
});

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

/** A company with a row in most tables; returns ids to look for. */
async function world(slug: string) {
  const { company, admin } = await createTestCompany(app, slug);
  const pm = await createTestUser(app, company.id, 'project_manager', `${slug}-pm`);
  const project = await createTestProject(company.id, `${slug} project`);
  const site = await createTestSite(company.id, project.id, `${slug} site`);
  await assignUserToProject(company.id, project.id, pm.id);
  const worker = await createTestWorker(company.id, { firstName: `${slug}-worker` });
  await assignWorkerToSite(company.id, project.id, site.id, worker.id, admin.id);
  const labour = await createTestLabourEntry(company.id, project.id, site.id, worker.id, admin.id);
  await createTestAttendanceRecord(company.id, project.id, site.id, worker.id, admin.id);
  const contractor = await createTestContractor(company.id, `${slug} contractor`);
  const supplier = await createTestSupplier(company.id, { name: `${slug} supplier` });
  const delivery = await createTestDelivery(company.id, project.id, site.id, admin.id);
  const budget = await createTestBudget(company.id, project.id);
  const line = await createTestLineItem(budget.id, company.id, project.id, { budgetedAmount: 1000 });
  const invoice = await createTestInvoice(company.id, project.id, {
    invoiceNumber: `${slug}-INV-1`, status: 'approved', totalAmount: 1500, budgetLineItemId: line.id,
    contractorId: contractor.id, supplierId: supplier.id,
  });
  await prisma.invoice.update({ where: { id: invoice.id }, data: { labourEntryId: labour.id, deliveryRecordId: delivery.id } });
  await prisma.invoicePayment.create({ data: {
    invoiceId: invoice.id, companyId: company.id, amount: 500, currency: 'USD', paymentDate: new Date('2026-11-01'),
    method: 'bank', recordedById: admin.id,
  } });
  await createTestNotification(company.id, admin.id);
  await createTestInstruction(company.id, project.id, admin.id);
  const drawing = await createTestDrawing(company.id, project.id, admin.id);
  const revision = await createTestRevision(drawing.id, company.id, admin.id);
  const report = await createTestDailyReport(company.id, project.id, site.id, admin.id);
  await prisma.dailyReport.update({ where: { id: report.id }, data: { pdfFileKey: `daily/${slug}-report.pdf` } });
  const wp = await createTestWorkPackage(company.id, project.id, site.id, contractor.id, admin.id);
  await createTestScheduleTask(company.id, project.id, site.id, contractor.id, admin.id, wp.id);
  await prisma.company.update({ where: { id: company.id }, data: { logoKey: `logos/${slug}.png` } });
  await prisma.auditLog.create({ data: { companyId: company.id, userId: admin.id, action: 'update', entityType: 'test' } });
  await prisma.passwordResetToken.create({ data: { userId: admin.id, tokenHash: `hash-${slug}-secret`, expiresAt: new Date(Date.now() + 60_000) } });
  // A closed pay period (pay-period lock), written with SQL like the service that owns it.
  await prisma.$executeRaw`INSERT INTO "pay_period_locks" ("companyId", "action", "lockedThrough", "reason", "createdById")
    VALUES (${company.id}, 'close'::"PayPeriodLockAction", ${'2026-11-30'}::date, ${`${slug} November closed`}, ${admin.id})`;
  const revisionRow = await prisma.drawingRevision.findUniqueOrThrow({ where: { id: revision.id }, select: { fileKey: true } });
  return { company, admin, pm, project, invoice, slug, revisionKey: revisionRow.fileKey };
}

const payPeriodLocks = async (companyId: string) => (await prisma.$queryRaw<Array<{ n: number }>>`
  SELECT count(*)::int AS n FROM "pay_period_locks" WHERE "companyId" = ${companyId}`)[0]!.n;

/** SQL tables this database has (company_subscriptions only where its migration ran). */
async function sqlTablesPresent(): Promise<string[]> {
  const present: string[] = [];
  for (const { table } of SQL_TABLES) {
    const [row] = await prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS ok`;
    if (row?.ok) present.push(table);
  }
  return present;
}

/** Rows per company table, for one company. */
async function snapshot(companyId: string): Promise<Record<string, string>> {
  const snap: Record<string, string> = {};
  for (const spec of [...COMPANY_TABLES, ...CREDENTIAL_TABLES]) {
    const name = spec.model.charAt(0).toLowerCase() + spec.model.slice(1);
    const rows = await (prisma as unknown as Record<string, { findMany(a: object): Promise<unknown[]> }>)[name]!
      .findMany({ where: spec.where(companyId), orderBy: { id: 'asc' } });
    snap[spec.table] = JSON.stringify(rows);
  }
  for (const table of await sqlTablesPresent()) {
    snap[table] = JSON.stringify(await prisma.$queryRawUnsafe(`SELECT * FROM "${table}" WHERE "companyId" = $1 ORDER BY 1`, companyId));
  }
  snap.companies = JSON.stringify(await prisma.company.findUnique({ where: { id: companyId } }));
  return snap;
}

it('every model is a company table, a credential table, an SQL table or the company itself', () => {
  const listed: string[] = [...COMPANY_TABLES, ...CREDENTIAL_TABLES].map((s) => s.model as string)
    .concat(NOT_COMPANY_TABLES, SQL_MODELS);
  const models = Prisma.dmmf.datamodel.models.map((m) => m.name);
  expect(models.filter((m) => !listed.includes(m))).toEqual([]);
  // Listed but not a model here: only SQL models, when the client is older than the schema.
  expect(listed.filter((m) => !models.includes(m)).every((m) => SQL_MODELS.includes(m))).toBe(true);
});

describe('export', () => {
  it('writes this company only, per table as JSON and CSV, without credentials, and lists stored files', async () => {
    const a = await world('exp-a');
    const b = await world('exp-b');

    const res = await cli(['export', '--company', a.slug, '--out', out]);
    expect(res.code).toBe(EXIT.OK);
    const [dir] = readdirSync(out);
    const files = readdirSync(path.join(out, dir!));
    for (const table of [...COMPANY_TABLES.map((s) => s.table), ...await sqlTablesPresent()]) {
      expect(files).toEqual(expect.arrayContaining([`${table}.json`, `${table}.csv`]));
    }
    expect(files).not.toEqual(expect.arrayContaining(['password_reset_tokens.json']));

    // Data files (the manifest names the fields it left out).
    const all = files.filter((f) => f !== 'manifest.json')
      .map((f) => readFileSync(path.join(out, dir!, f), 'utf8')).join('\n');
    expect(Object.keys(JSON.parse(readFileSync(path.join(out, dir!, 'users.json'), 'utf8'))[0])).not.toContain('passwordHash');
    for (const leak of [b.company.id, b.admin.id, b.admin.email, b.slug, b.invoice.id, 'passwordHash', 'hash-exp-a-secret']) {
      expect(all).not.toContain(leak);
    }

    const manifest = JSON.parse(readFileSync(path.join(out, dir!, 'manifest.json'), 'utf8'));
    const rows = (t: string) => manifest.tables.find((x: { table: string }) => x.table === t)?.rows;
    expect(rows('users')).toBe(2);
    expect(rows('invoices')).toBe(1);
    expect(rows('invoice_payments')).toBe(1);
    expect(rows('pay_period_locks')).toBe(1);
    const lock = JSON.parse(readFileSync(path.join(out, dir!, 'pay_period_locks.json'), 'utf8'))[0];
    expect(lock).toMatchObject({ companyId: a.company.id, action: 'close', reason: 'exp-a November closed', createdById: a.admin.id });
    expect(String(lock.lockedThrough)).toMatch(/^2026-11-30/);
    expect(rows('companies')).toBe(1);
    expect(JSON.parse(readFileSync(path.join(out, dir!, 'invoices.json'), 'utf8'))[0].id).toBe(a.invoice.id);
    expect(readFileSync(path.join(out, dir!, 'users.csv'), 'utf8').split('\n')[0]).toContain('email');
    expect(manifest.files.map((f: { key: string }) => f.key)).toEqual(expect.arrayContaining([a.revisionKey, 'daily/exp-a-report.pdf', 'logos/exp-a.png']));
    expect(JSON.stringify(manifest.files)).not.toContain('exp-b');

    // Read-only, apart from its own audit row.
    expect(await prisma.auditLog.count({ where: { companyId: a.company.id, action: 'export' } })).toBe(1);
  });
});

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

  it('exports first, deletes only this company, leaves a tombstone and deletes only its files', async () => {
    const a = await world('del-a');
    const b = await world('del-b');
    await prisma.company.update({ where: { id: a.company.id }, data: { isActive: false } });
    const bBefore = await snapshot(b.company.id);
    const auditBefore = (await prisma.auditLog.findMany({ where: { companyId: a.company.id }, select: { id: true } })).map((r) => r.id);
    expect(auditBefore.length).toBeGreaterThan(0);
    const removed: string[] = [];

    const res = await cli(['delete', '--company', a.slug, '--out', out, '--backup-reference', 'pg-dump-2026-12-04', '--confirm-delete', a.slug], deps(removed));
    expect(res.code).toBe(EXIT.OK);
    expect(res.text).not.toMatch(/not-shown|hash-del-a-secret/);
    expect(res.text).toContain(`A tombstone remains: company ${a.company.id}, slug deleted-${a.company.id}.`);
    expect(readdirSync(out)).toHaveLength(1);                                       // the export

    const after = await snapshot(a.company.id);
    expect(JSON.parse(after.pay_period_locks!)).toEqual([]);
    for (const table of await sqlTablesPresent()) expect([table, JSON.parse(after[table]!)]).toEqual([table, []]);
    for (const spec of [...COMPANY_TABLES, ...CREDENTIAL_TABLES]) {
      const left = JSON.parse(after[spec.table]!);
      if (spec.table === 'audit_logs') {
        // Kept, every row; the deletion adds its own two. The foreign key
        // clears the link to the deleted users.
        type Row = { id: string; userId: string | null; changesAfter: { event?: string } };
        expect(left.filter((r: Row) => auditBefore.includes(r.id))).toHaveLength(auditBefore.length);
        expect(left.filter((r: Row) => !auditBefore.includes(r.id)).map((r: Row) => r.changesAfter.event).sort())
          .toEqual(['company_data_deleted', 'company_files_deleted']);
        expect(left.filter((r: Row) => r.userId !== null)).toEqual([]);
      } else {
        expect([spec.table, left]).toEqual([spec.table, []]);
      }
    }
    const tomb = await prisma.company.findUniqueOrThrow({ where: { id: a.company.id } });
    expect(tomb).toMatchObject({ name: 'Deleted company', slug: `deleted-${a.company.id}`, isActive: false, logoKey: null });
    const deletion = await prisma.auditLog.findFirstOrThrow({ where: { companyId: a.company.id, entityType: 'company', action: 'delete' }, orderBy: { createdAt: 'asc' } });
    expect(deletion.changesAfter).toMatchObject({ backupReference: 'pg-dump-2026-12-04', operator: 'ops-test', retained: [],
      kept: ['audit_logs'], deleted: { pay_period_locks: 1 } });

    expect([...removed].sort()).toEqual([a.revisionKey, 'daily/del-a-report.pdf', 'logos/del-a.png'].sort());
    expect(await snapshot(b.company.id)).toEqual(bBefore);
  });

  it('keeps invoices, budgets and pay-period locks when asked, anonymising the users; a second run without it removes them', async () => {
    expect(keptTables([])).toEqual(['audit_logs']);
    expect(keptTables(['financial'])).toEqual(expect.arrayContaining(['audit_logs', 'pay_period_locks', 'invoices', 'budgets', 'users']));
    expect(keptTables(['financial'])).not.toEqual(expect.arrayContaining(['company_subscriptions']));
    const a = await world('del-keep');
    await prisma.company.update({ where: { id: a.company.id }, data: { isActive: false } });

    const res = await cli(['delete', '--company', a.slug, '--out', out, '--backup-reference', 'snap-2',
      '--confirm-delete', a.slug, '--retain', 'financial']);
    expect(res.code).toBe(EXIT.OK);
    expect(res.text).toMatch(/kept: [^\n]*pay_period_locks/);
    expect(await payPeriodLocks(a.company.id)).toBe(1);

    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: a.invoice.id } });
    expect(Number(invoice.totalAmount)).toBe(1500);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: a.invoice.id } })).toBe(1);
    expect(await prisma.budget.count({ where: { companyId: a.company.id } })).toBe(1);
    expect(await prisma.project.count({ where: { companyId: a.company.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { companyId: a.company.id, entityType: 'test' } })).toBe(1);
    expect(await prisma.worker.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.labourEntry.count({ where: { companyId: a.company.id } })).toBe(0);
    const users = await prisma.user.findMany({ where: { companyId: a.company.id } });
    expect(users).toHaveLength(2);
    for (const u of users) {
      expect(u.email).toMatch(/^deleted-.*@deleted\.invalid$/);
      expect(u).toMatchObject({ firstName: 'Deleted', isActive: false });
    }
    expect(await prisma.passwordResetToken.count({ where: { userId: a.admin.id } })).toBe(0);
    expect((await prisma.company.findUniqueOrThrow({ where: { id: a.company.id } })).name).toBe(a.company.name);

    // When the financial retention period ends: the same command on the tombstone's slug.
    const tomb = `deleted-${a.company.id}`;
    const second = await cli(['delete', '--company', tomb, '--out', out, '--backup-reference', 'snap-3', '--confirm-delete', tomb]);
    expect(second.code).toBe(EXIT.OK);
    expect(await prisma.invoice.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.invoicePayment.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.budget.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.project.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await prisma.user.count({ where: { companyId: a.company.id } })).toBe(0);
    expect(await payPeriodLocks(a.company.id)).toBe(0);
    expect(await prisma.auditLog.count({ where: { companyId: a.company.id, entityType: 'test' } })).toBe(1);
    expect(await prisma.company.findUniqueOrThrow({ where: { id: a.company.id } })).toMatchObject({ name: 'Deleted company', slug: tomb, isActive: false });
  });

  it('refuses an unknown retention value, and "audit" (the audit log is always kept)', async () => {
    const a = await world('del-bad');
    for (const value of ['everything', 'audit', 'audit,financial']) {
      const res = await cli(['delete', '--company', a.slug, '--out', out, '--backup-reference', 's', '--confirm-delete', a.slug, '--retain', value]);
      expect([value, res.code]).toEqual([value, EXIT.USAGE]);
      expect(res.text).toContain('--retain can only be "financial" (the audit log is always kept)');
    }
  });
});
