/**
 * A company's data: export (read-only) and deletion, for operators
 * (scripts/company-admin.ts "export" and "delete").
 *
 * Every table that holds company data is listed in COMPANY_TABLES, in an order
 * where a table comes before the tables it references, so the same list is
 * the deletion order. A test checks that every Prisma model is either listed
 * or deliberately excluded, so a new table cannot be forgotten.
 *
 * Export: one JSON file and one CSV file per table plus manifest.json (row
 * counts, stored-file keys, what was left out). Rows are read in pages inside
 * one REPEATABLE READ transaction (a consistent snapshot) and written as they
 * are read. Every query is limited to the one company. Credentials are never
 * exported: password and token hashes, refresh and reset tokens, push tokens.
 *
 * Deletion: one transaction, tables in COMPANY_TABLES order, each limited to
 * the company. The audit log is always kept: the API's database role may add
 * audit rows but never change or remove them (deploy/db/grants.sql), and they
 * record the deletion itself. The database owner removes them when their
 * retention period ends (docs/COMPANY-DATA.md). What else is kept:
 *  - by default nothing else: a tombstone remains, the company row with its
 *    name removed and inactive, plus the audit rows (their link to a deleted
 *    user is cleared by the foreign key);
 *  - "financial": invoices (with lines and payments), budgets (with lines,
 *    cost entries and variation orders), finance inflows and pay-period locks
 *    are kept, with the projects and sites they belong to; the company's
 *    users are then anonymised instead of deleted, because those records name
 *    them. Running the deletion again without "financial" removes them later.
 * Stored files are deleted after the database transaction commits.
 */
import { createWriteStream, WriteStream } from 'fs';
import { mkdir } from 'fs/promises';
import { once } from 'events';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';

type Tx = Prisma.TransactionClient;
type Where = Record<string, unknown>;
type Group = 'audit' | 'financial' | 'financial-parent' | 'identity' | 'operational';

export interface CompanyTable {
  model: Prisma.ModelName;
  table: string;
  group: Group;
  /** Rows of this company. */
  where: (companyId: string) => Where;
}

const byCompany = (companyId: string): Where => ({ companyId });

/** Rows whose parent (through foreign key `fk`) belongs to the company. */
function viaParent(model: Prisma.ModelName, fk: string) {
  const relation = Prisma.dmmf.datamodel.models.find((m) => m.name === model)!
    .fields.find((f) => f.kind === 'object' && (f.relationFromFields ?? []).includes(fk));
  if (!relation) throw new Error(`${model}.${fk} is not a relation`);
  return (companyId: string): Where => ({ [relation.name]: { companyId } });
}
const t = (model: Prisma.ModelName, table: string, group: Group, where = byCompany): CompanyTable =>
  ({ model, table, group, where });

/** Children before parents: this is also the deletion order. */
export const COMPANY_TABLES: CompanyTable[] = [
  t('AuditLog',              'audit_logs',              'audit'),
  t('NotificationPreference', 'notification_preferences', 'operational'),
  t('Notification',          'notifications',           'operational'),
  t('DailyReportRevision',   'daily_report_revisions',  'operational'),
  t('DailyReportPhoto',      'daily_report_photos',     'operational'),
  t('DailyReport',           'daily_reports',           'operational'),
  t('InventoryTransaction',  'inventory_transactions',  'operational'),
  t('SiteInventory',         'site_inventory',          'operational'),
  t('DeliveryPhoto',         'delivery_photos',         'operational'),
  t('DeliveryDocument',      'delivery_documents',      'operational'),
  t('DeliveryRecord',        'delivery_records',        'operational'),
  t('InvoicePayment',        'invoice_payments',        'financial'),
  t('InvoiceLineItem',       'invoice_line_items',      'financial'),
  t('Invoice',               'invoices',                'financial'),
  t('MarketingBudgetEntry',  'marketing_budget_entries', 'financial'),
  t('ConsultantCostEntry',   'consultant_cost_entries', 'financial'),
  t('BudgetLineItem',        'budget_line_items',       'financial'),
  t('VariationOrder',        'variation_orders',        'financial'),
  t('Budget',                'budgets',                 'financial'),
  t('InstructionAttachment', 'instruction_attachments', 'operational'),
  t('ConsultantInstruction', 'consultant_instructions', 'operational'),
  t('DrawingComment',        'drawing_comments',        'operational'),
  t('DrawingRevision',       'drawing_revisions',       'operational'),
  t('Drawing',               'drawings',                'operational'),
  t('ConsultantAssignment',  'consultant_assignments',  'operational'),
  t('FinanceInflow',         'finance_inflows',         'financial'),
  t('WeeklyPlanItem',        'weekly_plan_items',       'operational', viaParent('WeeklyPlanItem', 'weeklyPlanId')),
  t('WeeklyPlan',            'weekly_plans',            'operational'),
  t('ScheduleDependency',    'schedule_dependencies',   'operational'),
  t('ScheduleMilestone',     'schedule_milestones',     'operational'),
  t('ScheduleActivity',      'schedule_activities',     'operational', viaParent('ScheduleActivity', 'scheduleTaskId')),
  t('ScheduleTask',          'schedule_tasks',          'operational'),
  t('WorkPackage',           'work_packages',           'operational'),
  t('ContractorMilestone',   'contractor_milestones',   'operational', viaParent('ContractorMilestone', 'scheduleId')),
  t('ContractorSchedule',    'contractor_schedules',    'operational'),
  t('Contractor',            'contractors',             'operational'),
  t('DailyTarget',           'daily_targets',           'operational'),
  t('AttendanceRecord',      'attendance_records',      'operational'),
  t('LabourEntry',           'labour_entries',          'operational'),
  t('WorkerAssignment',      'worker_assignments',      'operational'),
  t('Worker',                'workers',                 'operational'),
  t('ProjectMember',         'project_members',         'operational'),
  t('JobSite',               'job_sites',               'financial-parent'),
  t('Project',               'projects',                'financial-parent'),
  t('PushToken',             'push_tokens',             'identity'),
  t('Supplier',              'suppliers',               'operational'),
  t('User',                  'users',                   'identity'),
];

/** Tables deleted with the company's users but never exported (credentials). */
export const CREDENTIAL_TABLES: CompanyTable[] = [
  t('PasswordResetToken', 'password_reset_tokens', 'identity', viaParent('PasswordResetToken', 'userId')),
  t('RefreshToken',       'refresh_tokens',        'identity', viaParent('RefreshToken', 'userId')),
];

/** Models that hold no company rows of their own. */
export const NOT_COMPANY_TABLES: string[] = ['Company'];

/** Company models read and written with SQL (see SQL_TABLES). */
export const SQL_MODELS: string[] = ['CompanySubscription', 'PayPeriodLock'];

/**
 * Company tables read and written with SQL rather than through a generated
 * model, like the code that owns them (they may not exist yet on a database
 * that is behind): skipped when absent. Exported after the tables above, and
 * deleted before them, so before the users that pay_period_locks names.
 */
export const SQL_TABLES: { table: string; group: Group }[] = [
  { table: 'company_subscriptions', group: 'operational' },
  // Which pay periods were closed or reopened, by whom and why: kept with the
  // financial records.
  { table: 'pay_period_locks',      group: 'financial' },
];

/** Never exported. */
export const EXCLUDED_FIELDS: Partial<Record<Prisma.ModelName, string[]>> = {
  User:      ['passwordHash'],
  PushToken: ['token'],
};

/** Fields that hold a stored-file key, and where the file lives. */
export const FILE_FIELDS: { model: Prisma.ModelName; field: string; store: FileStore }[] = [
  { model: 'DeliveryPhoto',         field: 'fileKey',    store: 'uploads' },
  { model: 'DeliveryDocument',      field: 'fileKey',    store: 'uploads' },
  { model: 'DrawingRevision',       field: 'fileKey',    store: 'uploads' },
  { model: 'InstructionAttachment', field: 'fileKey',    store: 'uploads' },
  { model: 'DailyReportPhoto',      field: 'fileKey',    store: 'storage' },
  { model: 'DailyReport',           field: 'pdfFileKey', store: 'storage' },
  { model: 'DailyReportRevision',   field: 'pdfFileKey', store: 'storage' },
  { model: 'Company',               field: 'logoKey',    store: 'storage' },
];

export type FileStore = 'uploads' | 'storage';
export interface StoredFile { table: string; field: string; store: FileStore; key: string }

const PAGE = 500;

function delegate(tx: Tx, model: Prisma.ModelName) {
  const name = model.charAt(0).toLowerCase() + model.slice(1);
  return (tx as unknown as Record<string, {
    findMany(args: object): Promise<Record<string, unknown>[]>;
    deleteMany(args: object): Promise<{ count: number }>;
    count(args: object): Promise<number>;
  }>)[name]!;
}

function scalarFields(model: Prisma.ModelName): string[] {
  const m = Prisma.dmmf.datamodel.models.find((x) => x.name === model)!;
  const excluded = EXCLUDED_FIELDS[model] ?? [];
  return m.fields.filter((f) => f.kind !== 'object' && !excluded.includes(f.name)).map((f) => f.name);
}

function plain(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Prisma.Decimal) return value.toString();
  if (typeof value === 'bigint') return value.toString();
  return value;
}

function csvCell(value: unknown): string {
  const v = plain(value);
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function write(stream: WriteStream, chunk: string): Promise<void> {
  if (!stream.write(chunk)) await once(stream, 'drain');
}

async function close(stream: WriteStream): Promise<void> {
  stream.end();
  await once(stream, 'finish');
}

async function tableExists(tx: Tx | typeof prisma, table: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS ok`;
  return rows[0]?.ok === true;
}

/** Streams `pages` into <table>.json and <table>.csv; returns the row count. */
async function writeTable(
  dir: string,
  table: string,
  columns: string[],
  pages: AsyncGenerator<Record<string, unknown>[]>,
  onRow: (row: Record<string, unknown>) => void,
): Promise<number> {
  const json = createWriteStream(path.join(dir, `${table}.json`), { encoding: 'utf8' });
  const csv  = createWriteStream(path.join(dir, `${table}.csv`), { encoding: 'utf8' });
  await write(json, '[');
  await write(csv, `${columns.map(csvCell).join(',')}\n`);
  let count = 0;
  for await (const rows of pages) {
    for (const row of rows) {
      const picked = Object.fromEntries(columns.map((c) => [c, plain(row[c])]));
      await write(json, `${count === 0 ? '\n' : ',\n'}${JSON.stringify(picked)}`);
      await write(csv, `${columns.map((c) => csvCell(row[c])).join(',')}\n`);
      onRow(row);
      count += 1;
    }
  }
  await write(json, count === 0 ? ']\n' : '\n]\n');
  await Promise.all([close(json), close(csv)]);
  return count;
}

async function* modelPages(tx: Tx, spec: { model: Prisma.ModelName; where: Where }, columns: string[]) {
  let cursor: string | undefined;
  for (;;) {
    const rows = await delegate(tx, spec.model).findMany({
      where:   spec.where,
      select:  Object.fromEntries(columns.map((c) => [c, true])),
      orderBy: { id: 'asc' },
      take:    PAGE,
      ...(cursor !== undefined && { cursor: { id: cursor }, skip: 1 }),
    });
    if (rows.length === 0) return;
    yield rows;
    cursor = rows[rows.length - 1]!.id as string;
    if (rows.length < PAGE) return;
  }
}

export interface ExportResult {
  dir:          string;
  manifestPath: string;
  manifestSha256: string;
  tables:       { table: string; rows: number }[];
  files:        StoredFile[];
}

/** Writes the company's data to `outDir/<slug>-<timestamp>/`. Read-only on the database. */
export async function exportCompanyData(companyId: string, outDir: string, meta: { operator: string }): Promise<ExportResult> {
  const company = await prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { slug: true } });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(outDir, `${company.slug}-${stamp}`);
  await mkdir(dir, { recursive: true });

  const files: StoredFile[] = [];
  const tables: { table: string; rows: number }[] = [];
  const fileFieldsOf = (model: Prisma.ModelName) => FILE_FIELDS.filter((f) => f.model === model);
  const collect = (model: Prisma.ModelName, table: string) => (row: Record<string, unknown>) => {
    for (const f of fileFieldsOf(model)) {
      const key = row[f.field];
      if (typeof key === 'string' && key) files.push({ table, field: f.field, store: f.store, key });
    }
  };

  await prisma.$transaction(async (tx) => {
    // The company itself.
    const companyColumns = scalarFields('Company');
    tables.push({ table: 'companies', rows: await writeTable(dir, 'companies', companyColumns,
      modelPages(tx, { model: 'Company', where: { id: companyId } }, companyColumns), collect('Company', 'companies')) });

    for (const spec of COMPANY_TABLES) {
      const columns = scalarFields(spec.model);
      const rows = await writeTable(dir, spec.table, columns,
        modelPages(tx, { model: spec.model, where: spec.where(companyId) }, columns), collect(spec.model, spec.table));
      tables.push({ table: spec.table, rows });
    }

    for (const { table } of SQL_TABLES) {
      if (!(await tableExists(tx, table))) continue;
      const rows = await tx.$queryRawUnsafe<Record<string, unknown>[]>(
        `SELECT * FROM "${table}" WHERE "companyId" = $1 ORDER BY 1`, companyId);
      const columns = rows.length > 0 ? Object.keys(rows[0]!) : ['companyId'];
      async function* one() { yield rows; }
      tables.push({ table, rows: await writeTable(dir, table, columns, one(), () => undefined) });
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30 * 60 * 1000, maxWait: 60 * 1000 });

  const manifest = {
    format:     'ConstructOS company export v1',
    company:    { id: companyId, slug: company.slug },
    exportedAt: new Date().toISOString(),
    operator:   meta.operator,
    tables,
    files,
    notExported: {
      tables: CREDENTIAL_TABLES.map((c) => c.table),
      fields: Object.entries(EXCLUDED_FIELDS).flatMap(([m, fs]) => fs!.map((f) => `${m}.${f}`)),
      note:   'Credentials are never exported. Stored files are listed by key; copy them from storage separately.',
    },
  };
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPath = path.join(dir, 'manifest.json');
  const m = createWriteStream(manifestPath, { encoding: 'utf8' });
  await write(m, body);
  await close(m);
  return { dir, manifestPath, manifestSha256: createHash('sha256').update(body).digest('hex'), tables, files };
}

// ─── Deletion ────────────────────────────────────────────────────────────────

/** What a deletion may keep besides the audit log, which it always keeps. */
export const RETENTION_OPTIONS = ['financial'] as const;
export type Retention = (typeof RETENTION_OPTIONS)[number];

export interface DeleteResult {
  deleted:     Record<string, number>;
  anonymisedUsers: number;
  kept:        string[];
}

/** Which tables a deletion keeps: always the audit log, plus what `retain` names. */
export function keptTables(retain: Retention[]): string[] {
  const financial = retain.includes('financial');
  const keep = (group: Group) =>
    group === 'audit' || ((group === 'financial' || group === 'financial-parent') && financial);
  return [
    ...COMPANY_TABLES.filter((s) => keep(s.group) || (s.model === 'User' && financial)).map((s) => s.table),
    ...SQL_TABLES.filter((s) => keep(s.group)).map((s) => s.table),
  ];
}

/**
 * Deletes the company's data in one transaction and leaves a tombstone.
 * The caller exports first, takes a backup, and deletes stored files after.
 */
export async function deleteCompanyData(
  companyId: string,
  retain: Retention[],
  audit: Record<string, unknown>,
): Promise<DeleteResult> {
  return prisma.$transaction(async (tx) => {
    const deleted: Record<string, number> = {};
    let anonymisedUsers = 0;

    const absent: string[] = [];
    for (const { table } of SQL_TABLES) if (!(await tableExists(tx, table))) absent.push(table);
    const kept = keptTables(retain).filter((table) => !absent.includes(table));
    for (const { table } of SQL_TABLES) {
      if (absent.includes(table) || kept.includes(table)) continue;
      deleted[table] = await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "companyId" = $1`, companyId);
    }
    for (const spec of [...COMPANY_TABLES.slice(0, COMPANY_TABLES.findIndex((s) => s.model === 'User')), ...CREDENTIAL_TABLES]) {
      if (kept.includes(spec.table)) continue;
      deleted[spec.table] = (await delegate(tx, spec.model).deleteMany({ where: spec.where(companyId) })).count;
    }
    if (kept.includes('users')) {
      // Financial records name these users: keep the rows, remove the person.
      const users = await tx.user.findMany({ where: { companyId }, select: { id: true } });
      for (const u of users) {
        await tx.user.update({
          where: { id: u.id },
          data: {
            email:          `deleted-${u.id}@deleted.invalid`,
            firstName:      'Deleted',
            lastName:       'user',
            phone:          null,
            passwordHash:   randomBytes(32).toString('hex'),
            isActive:       false,
            sessionVersion: { increment: 1 },
            defaultProjectId: null,
            defaultSiteId:    null,
          },
        });
      }
      anonymisedUsers = users.length;
    } else {
      deleted.users = (await tx.user.deleteMany({ where: { companyId } })).count;
    }

    const keepName = retain.includes('financial');
    await tx.company.update({
      where: { id: companyId },
      data: {
        ...(keepName ? {} : { name: 'Deleted company' }),
        slug:     `deleted-${companyId}`,
        country:  null,
        logoKey:  null,
        isActive: false,
      },
    });
    await tx.auditLog.create({
      data: {
        companyId,
        action:       'delete',
        entityType:   'company',
        entityId:     companyId,
        changesAfter: { event: 'company_data_deleted', retained: retain, kept, deleted, anonymisedUsers, ...audit } as Prisma.InputJsonValue,
      },
    });
    return { deleted, anonymisedUsers, kept };
  }, { timeout: 30 * 60 * 1000, maxWait: 60 * 1000 });
}
