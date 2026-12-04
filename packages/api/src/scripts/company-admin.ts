/**
 * Operator command for commercial administration and data protection. There
 * are no screens for this: it runs in the API service's own environment, like
 * create-first-company, with the same safety rules.
 *
 *   node dist/scripts/company-admin.js <command> [options] --operator <name> \
 *     --confirm-database <host:port/name> [--confirm-production]
 *
 * Commands
 *   list                       Companies with status, plan and subscription (read-only).
 *   subscription               Set plan and subscription status:
 *       --company <slug> --plan <text> --status trial|active|past_due|cancelled
 *       [--trial-ends YYYY-MM-DD] [--period-ends YYYY-MM-DD] [--cancelled-on YYYY-MM-DD] [--note <text>]
 *   suspend | reactivate       --company <slug> --reason <text>
 *   invite-admin               --company <slug> --email <email> --first-name <n> --last-name <n>
 *                              (the new administrator chooses a password through the setup link)
 *   export                     --company <slug> --out <directory>
 *                              One JSON and one CSV file per table, plus manifest.json listing
 *                              row counts and stored-file keys. Read-only.
 *   delete                     --company <slug> --out <directory> --backup-reference <text>
 *                              --confirm-delete <slug> [--retain audit,financial]
 *
 * Company deletion procedure (also enforced by the command):
 *   1. Suspend the company (`suspend`). Deletion refuses an active company.
 *   2. Take a database backup and keep its reference (file name or snapshot
 *      id); pass it as --backup-reference. It is written to the audit row.
 *   3. Run `delete`. It first exports the company to --out and checks the
 *      export was written, then deletes in one transaction, leaves a
 *      tombstone (the company row without its name, inactive, plus one audit
 *      row) and finally deletes the company's stored files.
 *      --retain keeps the audit log ("audit") and/or invoices, budgets and
 *      finance inflows with their projects and sites ("financial"; the users
 *      are then anonymised, not deleted). Default: keep nothing.
 *   4. Store the export as the retention policy says, then delete it.
 *
 * Safety: every command shows the target database (host:port/name only).
 * Every command but `list` needs --confirm-database repeating it, and
 * --operator (written to the audit row). With NODE_ENV=production, every
 * command needs --confirm-production. `delete` also needs --confirm-delete
 * repeating the company's slug. --dry-run checks and writes nothing.
 * Nothing secret is printed: no password, token, setup link or connection
 * credentials.
 *
 * Exit codes: 0 done or nothing to do; 1 refused or failed; 2 invalid
 * arguments or unconfirmed; 3 the account exists but the setup email failed;
 * 4 data deleted but some stored files could not be deleted (listed).
 */
import 'dotenv/config';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { generateToken, hashPassword } from '../utils/hash';
import { env } from '../utils/env';
import {
  CliDeps, CliIo, defaultDeps, deliverSetupLink, describeDatabase, issueSetupLink, Refusal, refuseUnusableSetupLink,
} from './create-first-company';
import { COMPANY_SUSPENSION_ENFORCED, setCompanyActive } from '../services/company.service';
import {
  deleteCompanyData, exportCompanyData, FileStore, RETENTION_OPTIONS, Retention, StoredFile,
} from '../services/company-data.service';
import { getStorageDriver } from '../services/storage';
import { legacyLocalUploadDriver, removeFile } from '../services/upload.service';

export const EXIT = { OK: 0, REFUSED: 1, USAGE: 2, EMAIL_FAILED: 3, FILES_LEFT: 4 } as const;
const SOURCE = 'company-admin';

export interface AdminDeps extends CliDeps {
  /** Deletes one stored file; idempotent. */
  deleteFile: (store: FileStore, key: string) => Promise<void>;
}

function defaultAdminDeps(): AdminDeps {
  return {
    ...defaultDeps(),
    deleteFile: async (store, key) => {
      if (store === 'storage') return getStorageDriver().delete(key);
      return removeFile(key, env.STORAGE_DRIVER === 's3' ? getStorageDriver() : legacyLocalUploadDriver());
    },
  };
}

const STATUSES = ['trial', 'active', 'past_due', 'cancelled'] as const;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'is not a real date');
const text = (max: number) => z.string().trim().min(1, 'must not be empty').max(max, `must be at most ${max} characters`);

const COMMON = {
  values:   { '--operator': 'operator', '--confirm-database': 'confirmDatabase' },
  switches: { '--dry-run': 'dryRun', '--confirm-production': 'confirmProduction' },
} as const;

const COMMANDS = {
  list:         { values: {}, required: [], schema: z.object({}) },
  subscription: {
    values: {
      '--company': 'company', '--plan': 'plan', '--status': 'status', '--trial-ends': 'trialEnds',
      '--period-ends': 'periodEnds', '--cancelled-on': 'cancelledOn', '--note': 'note',
    },
    required: ['--company', '--plan', '--status'],
    schema: z.object({
      company: text(255), plan: text(100), status: z.enum(STATUSES),
      trialEnds: DATE.optional(), periodEnds: DATE.optional(), cancelledOn: DATE.optional(), note: text(1000).optional(),
    }),
  },
  suspend:      { values: { '--company': 'company', '--reason': 'reason' }, required: ['--company', '--reason'], schema: z.object({ company: text(255), reason: text(1000) }) },
  reactivate:   { values: { '--company': 'company', '--reason': 'reason' }, required: ['--company', '--reason'], schema: z.object({ company: text(255), reason: text(1000) }) },
  'invite-admin': {
    values: { '--company': 'company', '--email': 'email', '--first-name': 'firstName', '--last-name': 'lastName' },
    required: ['--company', '--email', '--first-name', '--last-name'],
    schema: z.object({
      company: text(255),
      email: z.string().trim().email('must be an email address').refine((v) => v === v.toLowerCase(), 'must be written in lower case'),
      firstName: text(100), lastName: text(100),
    }),
  },
  export:       { values: { '--company': 'company', '--out': 'out' }, required: ['--company', '--out'], schema: z.object({ company: text(255), out: text(1000) }) },
  delete: {
    values: {
      '--company': 'company', '--out': 'out', '--backup-reference': 'backupReference',
      '--confirm-delete': 'confirmDelete', '--retain': 'retain',
    },
    required: ['--company', '--out', '--backup-reference', '--confirm-delete'],
    schema: z.object({
      company: text(255), out: text(1000), backupReference: text(500), confirmDelete: z.string(),
      retain: z.string().optional().transform((v) => (v ? v.split(',').map((s) => s.trim()) : []))
        .refine((list) => list.every((r) => (RETENTION_OPTIONS as readonly string[]).includes(r)), `must be a comma list of ${RETENTION_OPTIONS.join(', ')}`),
    }),
  },
} as const;

type Command = keyof typeof COMMANDS;

export const USAGE = [
  'Usage: company-admin <command> [options] --operator <name> --confirm-database <host:port/name> [--confirm-production] [--dry-run]',
  `Commands: ${Object.keys(COMMANDS).join(', ')} (see the header of scripts/company-admin.ts)`,
].join('\n');

interface Common { operator?: string; confirmDatabase?: string; dryRun: boolean; confirmProduction: boolean }

export function parseCommand(argv: string[]):
  { command: Command; common: Common; options: Record<string, unknown> } | { errors: string[] } {
  const [command, ...rest] = argv;
  if (!command || !Object.hasOwn(COMMANDS, command)) return { errors: [`unknown or missing command: ${command ?? '(none)'}`] };
  const spec = COMMANDS[command as Command];
  const values: Record<string, string> = { ...COMMON.values, ...spec.values };
  const raw: Record<string, unknown> = {};
  const common: Record<string, unknown> = { dryRun: false, confirmProduction: false };
  const errors: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (seen.has(arg)) { errors.push(`${arg} is given more than once`); continue; }
    seen.add(arg);
    if (Object.hasOwn(COMMON.switches, arg)) {
      common[COMMON.switches[arg as keyof typeof COMMON.switches]] = true;
    } else if (Object.hasOwn(values, arg)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) { errors.push(`${arg} needs a value`); continue; }
      if (Object.hasOwn(COMMON.values, arg)) common[values[arg]!] = value;
      else raw[values[arg]!] = value;
      i += 1;
    } else {
      errors.push(`unknown argument: ${arg.startsWith('--') ? arg : '(a value without a flag)'}`);
    }
  }
  for (const flag of spec.required) if (!seen.has(flag)) errors.push(`${flag} is required`);
  if (command !== 'list' && !seen.has('--operator')) errors.push('--operator is required');
  if (errors.length > 0) return { errors };
  const parsed = spec.schema.safeParse(raw);
  if (!parsed.success) {
    const flagFor = (key: string) => Object.entries(values).find(([, k]) => k === key)?.[0] ?? key;
    return { errors: parsed.error.issues.map((i) => `${flagFor(String(i.path[0]))} ${i.message}`) };
  }
  if (typeof common.operator === 'string' && !common.operator.trim()) return { errors: ['--operator must not be empty'] };
  return { command: command as Command, common: common as unknown as Common, options: parsed.data as Record<string, unknown> };
}

async function findCompany(slug: string) {
  const company = await prisma.company.findUnique({ where: { slug }, select: { id: true, slug: true, name: true, isActive: true } });
  if (!company) throw new Refusal(`No company with slug "${slug}". Nothing was changed.`);
  return company;
}

const day = (v: string | undefined) => (v === undefined ? null : v);

async function listCompanies(io: CliIo): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{
    id: string; slug: string; name: string; isActive: boolean; createdAt: Date;
    plan: string | null; status: string | null; periodEndsOn: Date | null; users: bigint;
  }>>`
    SELECT c."id", c."slug", c."name", c."isActive", c."createdAt",
           s."plan", s."status"::text AS "status", s."periodEndsOn",
           (SELECT count(*) FROM "users" u WHERE u."companyId" = c."id") AS "users"
    FROM "companies" c LEFT JOIN "company_subscriptions" s ON s."companyId" = c."id"
    ORDER BY c."createdAt"`;
  io.out(['slug', 'status', 'plan', 'subscription', 'period ends', 'users', 'created', 'id'].join('\t'));
  for (const r of rows) {
    io.out([
      r.slug, r.isActive ? 'active' : 'suspended', r.plan ?? '-', r.status ?? '-',
      r.periodEndsOn ? r.periodEndsOn.toISOString().slice(0, 10) : '-', String(r.users),
      r.createdAt.toISOString().slice(0, 10), r.id,
    ].join('\t'));
  }
  io.out(`${rows.length} ${rows.length === 1 ? 'company' : 'companies'}.`);
  return EXIT.OK;
}

async function setSubscription(o: Record<string, unknown>, c: Common, io: CliIo): Promise<number> {
  const company = await findCompany(o.company as string);
  const next = {
    plan: o.plan as string, status: o.status as string,
    trialEndsOn: day(o.trialEnds as string | undefined), periodEndsOn: day(o.periodEnds as string | undefined),
    cancelledOn: day(o.cancelledOn as string | undefined), note: (o.note as string | undefined) ?? null,
  };
  if (c.dryRun) {
    io.out(`Dry run: would set ${company.slug} to plan "${next.plan}", status ${next.status}. Nothing was written.`);
    return EXIT.OK;
  }
  await prisma.$transaction(async (tx) => {
    const before = await tx.$queryRaw<Array<Record<string, unknown>>>`
      SELECT "plan", "status"::text AS "status", "trialEndsOn", "periodEndsOn", "cancelledOn", "note"
      FROM "company_subscriptions" WHERE "companyId" = ${company.id} FOR UPDATE`;
    await tx.$executeRaw`
      INSERT INTO "company_subscriptions" ("companyId", "plan", "status", "trialEndsOn", "periodEndsOn", "cancelledOn", "note", "updatedAt")
      VALUES (${company.id}, ${next.plan}, ${next.status}::"CompanySubscriptionStatus", ${next.trialEndsOn}::date,
              ${next.periodEndsOn}::date, ${next.cancelledOn}::date, ${next.note}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("companyId") DO UPDATE SET
        "plan" = EXCLUDED."plan", "status" = EXCLUDED."status", "trialEndsOn" = EXCLUDED."trialEndsOn",
        "periodEndsOn" = EXCLUDED."periodEndsOn", "cancelledOn" = EXCLUDED."cancelledOn", "note" = EXCLUDED."note",
        "updatedAt" = EXCLUDED."updatedAt"`;
    const b = before[0];
    await tx.auditLog.create({
      data: {
        companyId: company.id, action: b ? 'update' : 'create', entityType: 'company_subscription', entityId: company.id,
        changesBefore: b ? JSON.parse(JSON.stringify(b)) : Prisma.JsonNull,
        changesAfter:  { event: 'subscription_set', ...next, operator: c.operator, source: SOURCE },
      },
    });
  });
  io.out(`Subscription of ${company.slug}: plan "${next.plan}", status ${next.status}.`);
  if (next.status === 'cancelled' && company.isActive) {
    io.out('The company is still active. Suspend it when its access should end.');
  }
  return EXIT.OK;
}

async function setActive(isActive: boolean, o: Record<string, unknown>, c: Common, io: CliIo): Promise<number> {
  const company = await findCompany(o.company as string);
  if (company.isActive === isActive) {
    io.out(`${company.slug} is already ${isActive ? 'active' : 'suspended'}. Nothing was changed.`);
    return EXIT.OK;
  }
  if (c.dryRun) {
    io.out(`Dry run: would ${isActive ? 'reactivate' : 'suspend'} ${company.slug}. Nothing was written.`);
    return EXIT.OK;
  }
  await setCompanyActive(company.id, { isActive, reason: o.reason as string, actor: { operator: c.operator! }, source: SOURCE });
  io.out(`${company.slug} is now ${isActive ? 'active' : 'suspended'}.`);
  if (!COMPANY_SUSPENSION_ENFORCED) {
    io.out('Warning: this build records the status only; signing in and API access are not yet blocked for a suspended company.');
  }
  return EXIT.OK;
}

async function inviteAdmin(o: Record<string, unknown>, c: Common, io: CliIo, deps: AdminDeps): Promise<number> {
  const company = await findCompany(o.company as string);
  const email = o.email as string;
  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    throw new Refusal('An account with this email already exists. Nothing was changed.');
  }
  refuseUnusableSetupLink(deps);
  if (c.dryRun) {
    io.out(`Dry run: would add administrator ${email} to ${company.slug} and email a setup link. Nothing was written.`);
    return EXIT.OK;
  }
  const passwordHash = await hashPassword(generateToken(32));
  const created = await prisma.$transaction(async (tx) => {
    const admin = await tx.user.create({
      data: {
        companyId: company.id, email, passwordHash, role: 'company_admin', canViewFinance: true,
        firstName: o.firstName as string, lastName: o.lastName as string,
      },
      select: { id: true, email: true },
    });
    const link = await issueSetupLink(tx, admin.id, admin.email, deps.appUrl);
    await tx.auditLog.create({
      data: {
        companyId: company.id, action: 'create', entityType: 'user', entityId: admin.id,
        changesAfter: { event: 'company_admin_invited', email, role: 'company_admin', operator: c.operator, source: SOURCE },
      },
    });
    return { admin, link };
  });
  io.out(`Added administrator ${created.admin.id} to ${company.slug}.`);
  return deliverSetupLink(created.link, io, deps);
}

async function exportCommand(o: Record<string, unknown>, c: Common, io: CliIo): Promise<number> {
  const company = await findCompany(o.company as string);
  if (c.dryRun) {
    io.out(`Dry run: would export ${company.slug} to ${o.out as string}. Nothing was written.`);
    return EXIT.OK;
  }
  const result = await exportCompanyData(company.id, o.out as string, { operator: c.operator! });
  await prisma.auditLog.create({
    data: {
      companyId: company.id, action: 'export', entityType: 'company', entityId: company.id,
      changesAfter: {
        event: 'company_data_exported', operator: c.operator, source: SOURCE, manifestSha256: result.manifestSha256,
        rows: result.tables.reduce((n, x) => n + x.rows, 0), files: result.files.length,
      },
    },
  });
  io.out(`Exported ${company.slug}: ${result.tables.reduce((n, x) => n + x.rows, 0)} rows in ${result.tables.length} tables, ${result.files.length} stored files listed.`);
  io.out(`Directory: ${result.dir}`);
  io.out(`Manifest SHA-256: ${result.manifestSha256}`);
  return EXIT.OK;
}

async function deleteCommand(o: Record<string, unknown>, c: Common, io: CliIo, deps: AdminDeps): Promise<number> {
  const company = await findCompany(o.company as string);
  if (o.confirmDelete !== company.slug) {
    io.err(`Refused: --confirm-delete must repeat the company's slug "${company.slug}". Nothing was changed.`);
    return EXIT.USAGE;
  }
  if (company.isActive) {
    throw new Refusal(`${company.slug} is active. Suspend it first (company-admin suspend), then delete. Nothing was changed.`);
  }
  const retain = o.retain as Retention[];
  if (c.dryRun) {
    io.out(`Dry run: would export ${company.slug} to ${o.out as string}, then delete its data` +
      `${retain.length ? ` keeping ${retain.join(' and ')}` : ''} and its stored files. Nothing was written.`);
    return EXIT.OK;
  }

  const exported = await exportCompanyData(company.id, o.out as string, { operator: c.operator! });
  io.out(`Exported first: ${exported.dir} (manifest SHA-256 ${exported.manifestSha256}).`);

  const result = await deleteCompanyData(company.id, retain, {
    operator: c.operator, source: SOURCE, backupReference: o.backupReference,
    exportManifestSha256: exported.manifestSha256, storedFiles: exported.files.length,
  });
  const total = Object.values(result.deleted).reduce((n, x) => n + x, 0);
  io.out(`Deleted ${total} rows of ${company.slug}${result.kept.length ? `; kept: ${result.kept.join(', ')}` : ''}` +
    `${result.anonymisedUsers ? `; ${result.anonymisedUsers} users anonymised` : ''}. A tombstone remains.`);

  const failed: StoredFile[] = [];
  for (const f of exported.files) {
    try { await deps.deleteFile(f.store, f.key); } catch { failed.push(f); }
  }
  await prisma.auditLog.create({
    data: {
      companyId: company.id, action: 'delete', entityType: 'company', entityId: company.id,
      changesAfter: {
        event: 'company_files_deleted', deleted: exported.files.length - failed.length, failed: failed.length,
        operator: c.operator, source: SOURCE,
      },
    },
  });
  io.out(`Stored files deleted: ${exported.files.length - failed.length} of ${exported.files.length}.`);
  if (failed.length > 0) {
    for (const f of failed) io.err(`Could not delete stored file ${f.key} (${f.table}.${f.field}); delete it from storage by hand.`);
    return EXIT.FILES_LEFT;
  }
  return EXIT.OK;
}

export async function runCompanyAdmin(argv: string[], io: CliIo, overrides: Partial<AdminDeps> = {}): Promise<number> {
  const deps: AdminDeps = { ...defaultAdminDeps(), ...overrides };
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    io.out(USAGE);
    return argv.length === 0 ? EXIT.USAGE : EXIT.OK;
  }
  const parsed = parseCommand(argv);
  if ('errors' in parsed) {
    for (const e of parsed.errors) io.err(`error: ${e}`);
    io.err(USAGE);
    return EXIT.USAGE;
  }
  const { command, common, options } = parsed;

  if (deps.isProduction && !common.confirmProduction) {
    io.err('Refused: NODE_ENV is production. Check that DATABASE_URL is the database you mean to use, then run again with --confirm-production.');
    return EXIT.USAGE;
  }
  const target = describeDatabase(deps.databaseUrl);
  if (target === null) {
    io.err('Refused: DATABASE_URL does not name a host and a database.');
    return EXIT.USAGE;
  }
  io.out(`Target database: ${target}`);
  if (command !== 'list' && !common.dryRun && common.confirmDatabase !== target) {
    io.err(
      `Refused: ${common.confirmDatabase === undefined ? 'the target database is not confirmed' : '--confirm-database does not match the target database'}. ` +
      `If this is the database you mean to use, run again with --confirm-database "${target}".`,
    );
    return EXIT.USAGE;
  }

  try {
    switch (command) {
      case 'list':          return await listCompanies(io);
      case 'subscription':  return await setSubscription(options, common, io);
      case 'suspend':       return await setActive(false, options, common, io);
      case 'reactivate':    return await setActive(true, options, common, io);
      case 'invite-admin':  return await inviteAdmin(options, common, io, deps);
      case 'export':        return await exportCommand(options, common, io);
      case 'delete':        return await deleteCommand(options, common, io, deps);
    }
  } catch (err) {
    if (err instanceof Refusal) {
      io.err(`Refused: ${err.message}`);
      return err.exitCode;
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      io.err('Refused: the record was created by another run at the same time. Run again to check.');
      return EXIT.REFUSED;
    }
    throw err;
  }
}

/* istanbul ignore next -- process entry point */
if (require.main === module) {
  const io: CliIo = { out: (l) => console.log(l), err: (l) => console.error(l) };
  runCompanyAdmin(process.argv.slice(2), io)
    .catch((err: unknown) => {
      // The message only: an error object can carry connection details.
      console.error(`Failed: ${err instanceof Error ? err.message.split('\n')[0] : 'unknown error'}`);
      return 1;
    })
    .then(async (code) => {
      await prisma.$disconnect();
      process.exit(code);
    });
}
