/**
 * A company's data: export (read-only) and deletion, for operators
 * (scripts/company-admin.ts "export", "delete" and "delete-files"), and the
 * anonymisation of one user at the person's request ("anonymise-user":
 * anonymiseUser).
 *
 * Every table that holds company data is listed in COMPANY_TABLES, in an order
 * where a table comes before the tables it references, so the same list is
 * the deletion order. A test checks that every Prisma model is either listed
 * or deliberately excluded, so a new table cannot be forgotten; another does
 * the same for every column that can hold a stored-file key (FILE_FIELDS).
 *
 * Export: one JSON file and one CSV file per table plus manifest.json (row
 * counts, stored-file keys, what was left out). Rows are read in pages inside
 * one REPEATABLE READ transaction (a consistent snapshot) and written as they
 * are read. Every query is limited to the one company. Credentials are never
 * exported: password and token hashes, refresh and reset tokens, push tokens.
 * In the CSV files, text that a spreadsheet would run as a formula is
 * prefixed with an apostrophe.
 *
 * Deletion: one REPEATABLE READ transaction that first writes the export, so
 * the export holds exactly the rows that are deleted and the stored-file keys
 * come from those rows; then it deletes table by table in COMPANY_TABLES
 * order, each limited to the company, writes an audit row with the export's
 * manifest SHA-256 and leaves a tombstone. A row that another transaction
 * changes meanwhile, or adds under a row being deleted (the audit row of a
 * sign-in attempt names the user), makes the whole deletion fail rather than
 * be missed. A row added meanwhile that names only the company is not in the
 * transaction's snapshot: deleteLateRows deletes it right after the commit.
 * The audit log is always kept: the API's database role may add audit rows
 * but never change or remove them (deploy/db/grants.sql), and they record the
 * deletion itself. The database owner removes them when their retention
 * period ends (docs/COMPANY-DATA.md).
 * What else is kept:
 *  - by default nothing else: a tombstone remains, the company row with its
 *    name removed and inactive, plus the audit rows (their link to a deleted
 *    user is cleared by the foreign key);
 *  - "financial": invoices (with lines and payments), budgets (with lines,
 *    cost entries and variation orders), finance inflows and pay-period locks
 *    are kept, with every project and site of the company; the company's
 *    users are then anonymised instead of deleted, because those records name
 *    them. Suppliers, contractors, deliveries and labour entries are deleted:
 *    a kept invoice's link to them is emptied by its foreign key. Running the
 *    deletion again without "financial" removes the rest later.
 *
 * Stored files go after the transaction commits (deleteStoredFiles), through
 * the storage drivers, and every failure is counted, never swallowed: each key
 * the export lists, then everything under the company's own storage prefixes
 * (companyPrefixes). If that step does not finish, it is repeated from the
 * export's manifest ("delete-files"). Of the keys rows name, only those in the
 * upload service's layout (UPLOAD_KEY) and those under the company's own
 * prefixes are deleted (deletableKey); any other is skipped and reported.
 */
import { createWriteStream, WriteStream } from 'fs';
import { mkdir } from 'fs/promises';
import { once } from 'events';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { StorageDriver } from './storage/types';
import { isValidStorageKey } from './storage/signed-url';
import { deleteUploadedFile } from './upload.service';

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

export type FileStore = 'uploads' | 'storage';
export type FileStores = Record<FileStore, StorageDriver>;

/**
 * Columns that hold a stored-file key, and where the file lives. Kinds:
 * 'key' the column is the key; 'json' every "fileKey" property at any depth;
 * 'url' a link of the form /uploads/<key>. A test applies the backup tool's
 * rule (ops/backup/sql/file-keys.psql) to the schema: every column it treats
 * as a file reference is listed here or in NOT_FILE_FIELDS.
 */
export const FILE_FIELDS: { model: Prisma.ModelName; field: string; store: FileStore; kind: 'key' | 'json' | 'url' }[] = [
  { model: 'DeliveryPhoto',         field: 'fileKey',    store: 'uploads', kind: 'key' },
  { model: 'DeliveryDocument',      field: 'fileKey',    store: 'uploads', kind: 'key' },
  { model: 'DrawingRevision',       field: 'fileKey',    store: 'uploads', kind: 'key' },
  { model: 'InstructionAttachment', field: 'fileKey',    store: 'uploads', kind: 'key' },
  // No route stores a worker photo today; a link to an upload would name one
  // (deleted only when it is in the upload layout: UPLOAD_KEY).
  { model: 'Worker',                field: 'photoUrl',   store: 'uploads', kind: 'url' },
  { model: 'DailyReportPhoto',      field: 'fileKey',    store: 'storage', kind: 'key' },
  { model: 'DailyReport',           field: 'pdfFileKey', store: 'storage', kind: 'key' },
  { model: 'DailyReportRevision',   field: 'pdfFileKey', store: 'storage', kind: 'key' },
  // Photos that a finalised revision shows, also after a reopened draft dropped them.
  { model: 'DailyReportRevision',   field: 'photos',     store: 'storage', kind: 'json' },
  { model: 'Company',               field: 'logoKey',    store: 'storage', kind: 'key' },
];

/** Columns the backup tool's rule would consider that name no file of their own. */
export const NOT_FILE_FIELDS: Record<string, string> = {
  'DeliveryPhoto.fileUrl':         "the /uploads/ link of the row's own fileKey",
  'DeliveryDocument.fileUrl':      "the /uploads/ link of the row's own fileKey",
  'DrawingRevision.fileUrl':       "the /uploads/ link of the row's own fileKey",
  'InstructionAttachment.fileUrl': "the /uploads/ link of the row's own fileKey",
  'DailyReport.content':           'report text; its photos are daily_report_photos rows',
  'DailyReport.aiDraft':           'a draft of the report text',
  'DailyReport.aiUsage':           'usage figures of the draft',
  'DailyReportRevision.content':   'report text of a finalised revision; its photos are in photos',
  'AuditLog.changesBefore':        'describes changes, files already deleted included (the backup tool skips audit_logs too)',
  'AuditLog.changesAfter':         'describes changes, files already deleted included (the backup tool skips audit_logs too)',
};

export interface StoredFile { table: string; field: string; store: FileStore; key: string }

const UPLOAD_LINK = '/uploads/';

/** The stored-file keys one column value names. */
export function fileKeysIn(kind: 'key' | 'json' | 'url', value: unknown): string[] {
  if (kind === 'key') return typeof value === 'string' && value !== '' ? [value] : [];
  if (kind === 'url') {
    return typeof value === 'string' && value.startsWith(UPLOAD_LINK) && value.length > UPLOAD_LINK.length
      ? [value.slice(UPLOAD_LINK.length)] : [];
  }
  const keys: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v === null || typeof v !== 'object') return;
    for (const [name, inner] of Object.entries(v)) {
      if (name === 'fileKey' && typeof inner === 'string' && inner !== '') keys.push(inner);
      else walk(inner);
    }
  };
  walk(value);
  return keys;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Storage prefixes that only this company's objects use. Uploads (delivery
 * photos and documents, drawings, instruction attachments) are stored as
 * photos/, documents/, drawings/ or instructions/ plus a random id, with no
 * company in the key, so they are deleted by the keys their rows name.
 */
export function companyPrefixes(companyId: string): { store: FileStore; prefix: string }[] {
  if (!UUID.test(companyId)) throw new Error('not a company id');
  return [
    // Daily-report photos and PDFs (daily-report.service.ts), including PDF
    // attempts that failed and photos that no row names any more.
    { store: 'storage', prefix: `daily-reports/${companyId}/` },
    // The logo, by convention (no route sets logoKey; the key is deleted too).
    { store: 'storage', prefix: `companies/${companyId}/` },
  ];
}

const PAGE = 500;
const TX_TIMEOUT_MS = 30 * 60 * 1000;
const TX_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: TX_TIMEOUT_MS, maxWait: 60 * 1000 };

/**
 * The API role's own limits (60 s per statement, 30 s idle inside a
 * transaction: deploy/db/create-app-role.sql) would end a large export or
 * deletion early. Raised for this transaction only, before its first query.
 * Between two queries the process only writes one page of rows to disk.
 */
async function allowLongTransaction(tx: Tx): Promise<void> {
  await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '30min'`);
  await tx.$executeRawUnsafe(`SET LOCAL idle_in_transaction_session_timeout = '5min'`);
}

function delegate(tx: Tx, model: Prisma.ModelName) {
  const name = model.charAt(0).toLowerCase() + model.slice(1);
  return (tx as unknown as Record<string, {
    findMany(args: object): Promise<Record<string, unknown>[]>;
    deleteMany(args: object): Promise<{ count: number }>;
    count(args: object): Promise<number>;
  }>)[name]!;
}

/** The columns of `model` that an export writes. */
export function exportedFields(model: Prisma.ModelName): string[] {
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

/**
 * One CSV cell. Text starting with = + - @ tab or CR would run as a formula
 * in a spreadsheet: it gets a leading apostrophe. Only text: numbers keep
 * their sign. The JSON files keep every value as it is.
 */
export function csvCell(value: unknown): string {
  const v = plain(value);
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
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
  /** One entry per reference: the same object can be named by several rows. */
  files:        StoredFile[];
}

/** Creates `<outDir>/<slug>-<timestamp>/` for one export and returns it. */
export async function newExportDir(outDir: string, slug: string): Promise<string> {
  const dir = path.join(outDir, `${slug}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await mkdir(outDir, { recursive: true });
  await mkdir(dir);
  return dir;
}

/** Writes the export into `dir`, reading through `tx`. */
async function writeExport(
  tx: Tx, companyId: string, slug: string, dir: string, meta: { operator: string; purpose: 'export' | 'deletion' },
): Promise<ExportResult> {
  const files: StoredFile[] = [];
  const tables: { table: string; rows: number }[] = [];
  const collect = (model: Prisma.ModelName, table: string) => (row: Record<string, unknown>) => {
    for (const f of FILE_FIELDS) {
      if (f.model !== model) continue;
      for (const key of fileKeysIn(f.kind, row[f.field])) files.push({ table, field: f.field, store: f.store, key });
    }
  };

  // The company itself.
  const companyColumns = exportedFields('Company');
  tables.push({ table: 'companies', rows: await writeTable(dir, 'companies', companyColumns,
    modelPages(tx, { model: 'Company', where: { id: companyId } }, companyColumns), collect('Company', 'companies')) });

  for (const spec of COMPANY_TABLES) {
    const columns = exportedFields(spec.model);
    const rows = await writeTable(dir, spec.table, columns,
      modelPages(tx, { model: spec.model, where: spec.where(companyId) }, columns), collect(spec.model, spec.table));
    tables.push({ table: spec.table, rows });
  }

  for (const { table } of SQL_TABLES) {
    if (!(await tableExists(tx, table))) continue;
    // Every column, also when the company has no row.
    const columns = (await tx.$queryRaw<Array<{ name: string }>>`
      SELECT column_name::text AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table} ORDER BY ordinal_position`).map((c) => c.name);
    const rows = await tx.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT * FROM "${table}" WHERE "companyId" = $1 ORDER BY 1`, companyId);
    async function* one() { yield rows; }
    tables.push({ table, rows: await writeTable(dir, table, columns, one(), () => undefined) });
  }

  const manifest = {
    format:     'ConstructOS company export v1',
    purpose:    meta.purpose,
    company:    { id: companyId, slug },
    exportedAt: new Date().toISOString(),
    operator:   meta.operator,
    tables,
    files,
    storagePrefixes: companyPrefixes(companyId).map((p) => p.prefix),
    notExported: {
      tables: CREDENTIAL_TABLES.map((c) => c.table),
      fields: Object.entries(EXCLUDED_FIELDS).flatMap(([m, fs]) => fs!.map((f) => `${m}.${f}`)),
      note:   'Credentials are never exported. Stored files are listed by key, and everything under storagePrefixes '
        + 'belongs to this company too; copy them from storage separately.',
    },
  };
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPath = path.join(dir, 'manifest.json');
  const m = createWriteStream(manifestPath, { encoding: 'utf8' });
  await write(m, body);
  await close(m);
  return { dir, manifestPath, manifestSha256: createHash('sha256').update(body).digest('hex'), tables, files };
}

/**
 * Writes the company's data to `dir` (from newExportDir) from one consistent
 * snapshot. Read-only on the database.
 */
export async function exportCompanyData(companyId: string, dir: string, meta: { operator: string }): Promise<ExportResult> {
  return prisma.$transaction(async (tx) => {
    await allowLongTransaction(tx);
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { slug: true } });
    return writeExport(tx, companyId, company.slug, dir, { operator: meta.operator, purpose: 'export' });
  }, TX_OPTIONS);
}

// ─── Deletion ────────────────────────────────────────────────────────────────

/** What a deletion may keep besides the audit log, which it always keeps. */
export const RETENTION_OPTIONS = ['financial'] as const;
export type Retention = (typeof RETENTION_OPTIONS)[number];

/** The company was active when the deletion's transaction looked: nothing was deleted. */
export class CompanyActiveError extends Error {
  constructor() {
    super('The company is active');
    this.name = 'CompanyActiveError';
  }
}

export interface DeleteResult {
  exported:    ExportResult;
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

/** How many different objects `files` names. */
export const distinctFileCount = (files: { store: FileStore; key: string }[]): number =>
  new Set(files.map((f) => `${f.store}\u0000${f.key}`)).size;

/** An anonymised user's email address ends with this. */
const ANONYMISED_EMAIL_DOMAIN = '@deleted.invalid';

/** Whether this is the email address of an anonymised user. */
export const isAnonymisedEmail = (email: string): boolean => email.endsWith(ANONYMISED_EMAIL_DOMAIN);

/**
 * What anonymising a user writes: the person is removed (name, email address
 * and phone), the account can no longer sign in (an unknown password,
 * inactive, every session version ended) and its default project and site are
 * cleared. The row stays, because records name it. Used by a deletion that
 * keeps the financial records and by anonymiseUser.
 */
export function anonymisedUserData(userId: string): Prisma.UserUncheckedUpdateInput {
  return {
    email:          `deleted-${userId}${ANONYMISED_EMAIL_DOMAIN}`,
    firstName:      'Deleted',
    lastName:       'user',
    phone:          null,
    passwordHash:   randomBytes(32).toString('hex'),
    isActive:       false,
    sessionVersion: { increment: 1 },
    defaultProjectId: null,
    defaultSiteId:    null,
  };
}

/** The tables a deletion keeps, of those this database has, and the SQL tables it lacks. */
async function keptHere(tx: Tx, retain: Retention[]): Promise<{ kept: string[]; absent: string[] }> {
  const absent: string[] = [];
  for (const { table } of SQL_TABLES) if (!(await tableExists(tx, table))) absent.push(table);
  return { kept: keptTables(retain).filter((table) => !absent.includes(table)), absent };
}

/**
 * Deletes the company's rows in every table that `kept` does not name,
 * children first, then its users; when `kept` names the users, anonymises
 * them instead (with `onlyNotAnonymised`, those not anonymised yet).
 */
async function removeRows(
  tx: Tx, companyId: string, kept: string[], absent: string[], onlyNotAnonymised: boolean,
): Promise<{ deleted: Record<string, number>; anonymisedUsers: number }> {
  const deleted: Record<string, number> = {};
  let anonymisedUsers = 0;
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
    const users = await tx.user.findMany({
      where: { companyId, ...(onlyNotAnonymised && { NOT: { email: { endsWith: ANONYMISED_EMAIL_DOMAIN } } }) },
      select: { id: true },
    });
    for (const u of users) {
      await tx.user.update({ where: { id: u.id }, data: anonymisedUserData(u.id) });
    }
    anonymisedUsers = users.length;
  } else {
    deleted.users = (await tx.user.deleteMany({ where: { companyId } })).count;
  }
  return { deleted, anonymisedUsers };
}

/**
 * Exports the company into `dir` and deletes its data, in one transaction,
 * leaving a tombstone. Refuses (CompanyActiveError) unless the company is
 * suspended. The caller takes a backup first, then runs deleteLateRows and
 * deletes the stored files (deleteStoredFiles).
 */
export async function deleteCompanyData(
  companyId: string,
  retain: Retention[],
  dir: string,
  audit: { operator: string } & Record<string, unknown>,
): Promise<DeleteResult> {
  return prisma.$transaction(async (tx) => {
    await allowLongTransaction(tx);
    // Held until the commit: setCompanyActive waits for it, so the company is
    // not reactivated while its data is deleted, and a reactivation committed
    // since this transaction began makes it fail. FOR NO KEY UPDATE rather
    // than FOR UPDATE: a row added meanwhile that names the company (the audit
    // row of a sign-in attempt) checks its foreign key with FOR KEY SHARE,
    // which this does not block, so the API is not held up while this runs.
    const [company] = await tx.$queryRaw<Array<{ slug: string; isActive: boolean }>>`
      SELECT "slug", "isActive" FROM "companies" WHERE "id" = ${companyId} FOR NO KEY UPDATE`;
    if (!company) throw new Error('No such company');
    if (company.isActive) throw new CompanyActiveError();

    const exported = await writeExport(tx, companyId, company.slug, dir, { operator: audit.operator, purpose: 'deletion' });
    const { kept, absent } = await keptHere(tx, retain);
    const { deleted, anonymisedUsers } = await removeRows(tx, companyId, kept, absent, false);

    await tx.auditLog.create({
      data: {
        companyId,
        action:       'delete',
        entityType:   'company',
        entityId:     companyId,
        changesAfter: {
          ...audit, event: 'company_data_deleted', retained: retain, kept, deleted, anonymisedUsers,
          exportManifestSha256: exported.manifestSha256, storedFiles: distinctFileCount(exported.files),
        } as Prisma.InputJsonValue,
      },
    });
    // The last statement. A new slug changes a unique column, and that update
    // makes the foreign-key checks of rows naming the company wait until the
    // commit: last, they wait for this statement only.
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
    return { exported, deleted, anonymisedUsers, kept };
  }, TX_OPTIONS);
}

export interface LateRowsResult {
  /** Rows deleted, per table that had any. */
  deleted:         Record<string, number>;
  anonymisedUsers: number;
  /** Stored files those rows named, for the file step. */
  files:           StoredFile[];
}

/** Stored files that the company's rows name, in the tables that `kept` does not name (its own row aside). */
async function storedFilesOf(tx: Tx, companyId: string, kept: string[]): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  for (const f of FILE_FIELDS) {
    const spec = COMPANY_TABLES.find((s) => s.model === f.model);
    if (!spec || kept.includes(spec.table)) continue;
    const rows = await delegate(tx, f.model).findMany({ where: spec.where(companyId), select: { [f.field]: true } });
    for (const row of rows) {
      for (const key of fileKeysIn(f.kind, row[f.field])) files.push({ table: spec.table, field: f.field, store: f.store, key });
    }
  }
  return files;
}

/**
 * Runs right after deleteCompanyData commits, and again in each delete-files
 * run (with the retention that deletion recorded). A row that a request added
 * to the company while the deletion ran, and that names no row it deleted, was
 * not in the deletion's snapshot and is still there. In one READ COMMITTED
 * transaction, with the deletion's limits, this deletes such rows from the
 * tables the deletion empties, in the same order (users kept with "financial"
 * are anonymised if they are not yet), collects the stored files they name,
 * and records what it found in an audit row (company_late_rows_deleted, none
 * when nothing). Audit rows are never touched: the API's database role cannot
 * delete them, and they stay with the company's audit log until the owner
 * removes it.
 */
export async function deleteLateRows(
  companyId: string,
  retain: Retention[],
  audit: { operator: string; exportManifestSha256: string } & Record<string, unknown>,
): Promise<LateRowsResult> {
  return prisma.$transaction(async (tx) => {
    // It runs the same deletes as the deletion, on few rows but over every table: the same limits.
    await allowLongTransaction(tx);
    const company = await tx.company.findUnique({ where: { id: companyId }, select: { slug: true, isActive: true } });
    if (!company || company.isActive || company.slug !== `deleted-${companyId}`) throw new Error('Not a deleted company');
    const { kept, absent } = await keptHere(tx, retain);
    const files = await storedFilesOf(tx, companyId, kept);
    const removed = await removeRows(tx, companyId, kept, absent, true);
    const deleted = Object.fromEntries(Object.entries(removed.deleted).filter(([, n]) => n > 0));
    if (Object.keys(deleted).length > 0 || removed.anonymisedUsers > 0) {
      await tx.auditLog.create({
        data: {
          companyId,
          action:       'delete',
          entityType:   'company',
          entityId:     companyId,
          changesAfter: {
            ...audit, event: 'company_late_rows_deleted', retained: retain, deleted, anonymisedUsers: removed.anonymisedUsers,
            storedFiles: files.map(({ store, key }) => ({ store, key })),
          } as Prisma.InputJsonValue,
        },
      });
    }
    return { deleted, anonymisedUsers: removed.anonymisedUsers, files };
  }, { ...TX_OPTIONS, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

// ─── One person's data ───────────────────────────────────────────────────────

/** The user is the company's only active administrator: nothing was changed. */
export class OnlyActiveAdminError extends Error {
  constructor() {
    super("The user is the company's only active administrator");
    this.name = 'OnlyActiveAdminError';
  }
}

/** What anonymising a user deletes besides the person's details. */
export interface UserCredentials {
  /** Session records (refresh tokens, with the IP address and device description). */
  sessions:     number;
  /** Of those, the sessions still open. */
  openSessions: number;
  /** Setup and password-reset links. */
  links:        number;
  /** Devices registered for push notifications. */
  pushDevices:  number;
}

/** Counts what anonymiseUser would delete for this user. Writes nothing. */
export async function userCredentialCounts(userId: string): Promise<UserCredentials> {
  const [sessions, openSessions, links, pushDevices] = await Promise.all([
    prisma.refreshToken.count({ where: { userId } }),
    prisma.refreshToken.count({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } } }),
    prisma.passwordResetToken.count({ where: { userId } }),
    prisma.pushToken.count({ where: { userId } }),
  ]);
  return { sessions, openSessions, links, pushDevices };
}

/**
 * Anonymises one user of the company at the person's request, in one
 * transaction: their name, email address and phone are replaced as a deletion
 * that keeps the financial records replaces them (anonymisedUserData), so the
 * account can no longer sign in; their sessions, setup and password-reset
 * links and push devices are deleted. Every row that names the user is kept
 * unchanged (attendance, labour, deliveries, invoices, pay-period locks, the
 * audit log and the rest). One audit row records it, with counts only.
 *
 * The company's active administrators are locked first, in the order
 * setCompanyUserStatus locks them, so a deactivation at the same time cannot
 * leave the company without one: OnlyActiveAdminError when the user is its
 * only active administrator. Returns null, writing nothing, when the user is
 * anonymised already.
 */
export async function anonymiseUser(
  companyId: string,
  userId: string,
  audit: { operator: string; source: string },
): Promise<UserCredentials | null> {
  return prisma.$transaction(async (tx) => {
    const admins = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users
      WHERE "companyId" = ${companyId} AND role = 'company_admin'::"UserRole" AND "isActive" = true
      ORDER BY id
      FOR UPDATE`;
    const [user] = await tx.$queryRaw<Array<{ email: string; isActive: boolean }>>`
      SELECT email, "isActive" FROM users WHERE id = ${userId} AND "companyId" = ${companyId} FOR UPDATE`;
    if (!user) throw new Error('No such user in the company');
    if (isAnonymisedEmail(user.email)) return null;
    if (admins.length === 1 && admins[0]!.id === userId) throw new OnlyActiveAdminError();

    const openSessions = await tx.refreshToken.count({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } } });
    const sessions = (await tx.refreshToken.deleteMany({ where: { userId } })).count;
    const links = (await tx.passwordResetToken.deleteMany({ where: { userId } })).count;
    const pushDevices = (await tx.pushToken.deleteMany({ where: { userId } })).count;
    await tx.user.update({ where: { id: userId }, data: anonymisedUserData(userId) });
    const counts = { sessions, openSessions, links, pushDevices };
    await tx.auditLog.create({
      data: {
        companyId,
        userRole:      'operator',
        action:        'update',
        entityType:    'user',
        entityId:      userId,
        changesBefore: { isActive: user.isActive },
        changesAfter:  { event: 'user_anonymised', isActive: false, ...counts, operator: audit.operator, source: audit.source },
      },
    });
    return counts;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 30_000 });
}

// ─── Stored files ────────────────────────────────────────────────────────────

export interface FileDeletionReport {
  /** Distinct objects deleted. */
  deleted: number;
  /** Distinct keys the export listed. */
  listed:  number;
  /** Objects under the company's prefixes that the export did not list. */
  found:   number;
  failed:  Array<{ store: FileStore; key: string; cause: string }>;
  /** Prefixes that could not be listed. */
  unlisted: Array<{ store: FileStore; prefix: string; cause: string }>;
  /** Listed keys that the step does not delete (deletableKey): reported only. */
  skipped: Array<{ store: FileStore; key: string }>;
}

/**
 * The keys the upload service writes (storeFile, upload.service.ts): one of
 * its directories, a random UUID and the extension of the file type, all in
 * lower case. Only such a key is deleted from the upload store. A row can name
 * any other key (a worker's photoUrl is a link), and that key need not be this
 * company's: with STORAGE_DRIVER=s3, uploads share the bucket with every
 * company's daily reports.
 */
export const UPLOAD_KEY = /^(photos|documents|drawings|instructions)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,10})?$/;

/**
 * Whether the file step deletes a key that the company's rows name: from the
 * upload store only a key in the upload layout (UPLOAD_KEY); from the other
 * store only a valid storage key (no "." or ".." segment: isValidStorageKey)
 * under one of the company's own prefixes (companyPrefixes). Any other key is
 * reported, never deleted: it need not be this company's.
 */
export function deletableKey(companyId: string, store: FileStore, key: string): boolean {
  if (store === 'uploads') return UPLOAD_KEY.test(key);
  return isValidStorageKey(key) && companyPrefixes(companyId).some((p) => p.store === store && key.startsWith(p.prefix));
}

/** An error code or class name: never the message, which may repeat request details. */
export function causeOf(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown } | null;
  if (e && typeof e.code === 'string' && e.code !== '') return e.code;
  if (e && typeof e.name === 'string' && e.name !== '' && e.name !== 'Error') return e.name;
  return 'unknown error';
}

const PARALLEL_DELETES = 8;

/**
 * Deletes the company's stored files: every listed key that deletableKey
 * allows (the others are skipped and reported), then every object under
 * companyPrefixes. Uploads are also removed from the legacy local directory.
 * Driver errors are counted, never swallowed; a key is tried once.
 */
export async function deleteStoredFiles(
  companyId: string,
  files: Array<{ store: FileStore; key: string }>,
  stores: FileStores,
): Promise<FileDeletionReport> {
  const report: FileDeletionReport = { deleted: 0, listed: 0, found: 0, failed: [], unlisted: [], skipped: [] };
  const tried = new Set<string>();
  // Keys named by rows are checked; keys found under the company's own prefixes are its by their place.
  const removeAll = async (batch: Array<{ store: FileStore; key: string }>, named: boolean): Promise<number> => {
    const fresh = batch.filter((f) => {
      const id = `${f.store}\u0000${f.key}`;
      if (tried.has(id)) return false;
      tried.add(id);
      return true;
    });
    for (let i = 0; i < fresh.length; i += PARALLEL_DELETES) {
      await Promise.all(fresh.slice(i, i + PARALLEL_DELETES).map(async ({ store, key }) => {
        if (named && !deletableKey(companyId, store, key)) {
          report.skipped.push({ store, key });
          return;
        }
        try {
          if (store === 'uploads') await deleteUploadedFile(key, stores.uploads);
          else await stores.storage.delete(key);
          report.deleted += 1;
        } catch (err) {
          report.failed.push({ store, key, cause: causeOf(err) });
        }
      }));
    }
    return fresh.length;
  };

  report.listed = await removeAll(files, true);
  for (const { store, prefix } of companyPrefixes(companyId)) {
    let keys: string[];
    try {
      keys = await stores[store].list(prefix);
    } catch (err) {
      report.unlisted.push({ store, prefix, cause: causeOf(err) });
      continue;
    }
    report.found += await removeAll(keys.map((key) => ({ store, key })), false);
  }
  return report;
}
