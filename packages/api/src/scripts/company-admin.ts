/**
 * Operator command for commercial administration and data protection. There
 * are no screens for this: it runs in the API service's own environment, like
 * create-first-company, with the same safety rules. Export, deletion and
 * retention procedure: docs/COMPANY-DATA.md.
 *
 *   node dist/scripts/company-admin.js <command> [options] --operator <name> \
 *     --confirm-database <host:port/name> [--confirm-production]
 *
 * Commands
 *   list                       Companies with status, plan, subscription and pricing, and
 *                              how many of their sites are active now (read-only).
 *   subscription               Set plan, subscription status and pricing (options left out are cleared):
 *       --company <slug> --plan <text> --status trial|active|past_due|cancelled
 *       [--trial-ends YYYY-MM-DD] [--period-ends YYYY-MM-DD] [--cancelled-on YYYY-MM-DD] [--note <text>]
 *       [--active-sites <n> --price-per-site <amount> --currency <ISO 4217 code>]
 *                              Per-active-site pricing: the three go together. Recorded only;
 *                              nothing is computed or charged.
 *   suspend | reactivate       --company <slug> --reason <text> (at most 500 characters)
 *                              Suspending ends the users' open sessions, their outstanding setup
 *                              and password-reset links and their registered push devices; while
 *                              the company is suspended they cannot sign in or use the API, and
 *                              no push notifications are sent to them (services/company.service.ts
 *                              setCompanyActive). No data is deleted. After reactivate, the users
 *                              sign in again.
 *   invite-admin               --company <slug> --email <email> --first-name <n> --last-name <n>
 *                              [--resend-setup-email]
 *                              The new administrator chooses a password through the emailed
 *                              setup link. The same command with --resend-setup-email sends a
 *                              new link while they have not used one; earlier links stop working.
 *                              Refused while the company is suspended: the link could not be used.
 *   export                     --company <slug> --out <directory>
 *                              One JSON and one CSV file per table, plus manifest.json listing
 *                              row counts and stored-file keys. Read-only.
 *   delete                     --company <slug> --out <directory> --backup-reference <text>
 *                              --confirm-delete <slug> [--retain financial]
 *   delete-files               --company deleted-<id> --manifest <the deletion's manifest.json>
 *                              --confirm-delete deleted-<id>
 *                              Repeats the steps after a deletion's transaction: rows added
 *                              while it ran, then its stored files.
 *   anonymise-user             --company <slug> --email <email> --confirm-anonymise <the same email>
 *                              One person's data, at their request (docs/COMPANY-DATA.md, section 5):
 *                              replaces the user's name, email address and phone as a deletion with
 *                              --retain financial does, so they can no longer sign in, and deletes
 *                              their sessions, setup and reset links and push devices. Every record
 *                              that names them is kept unchanged (attendance, labour, deliveries,
 *                              invoices, the audit log and the rest). The user must belong to the
 *                              company (the email is matched ignoring capitals); refused for its only
 *                              active administrator. Prints counts only.
 *
 * Company deletion procedure (also enforced by the command):
 *   1. Suspend the company (`suspend`). Deletion refuses an active company.
 *   2. Take a database backup and keep its reference (file name or snapshot
 *      id); pass it as --backup-reference. It is written to the audit row.
 *   3. Run `delete`. In one transaction it exports the company to --out,
 *      deletes its rows and leaves a tombstone (the company row without its
 *      name, inactive); if the transaction fails, nothing is deleted and the
 *      unfinished export is removed. Right after the commit, it deletes rows
 *      that requests added while it ran (deleteLateRows); then the company's
 *      stored files: every key the export lists that deletableKey allows (the
 *      others are listed, exit code 5) and everything under the company's own
 *      storage prefixes. The audit log is always kept: the API's database
 *      role cannot remove audit rows. --retain financial keeps invoices,
 *      budgets, finance inflows and pay-period locks with every project and
 *      site (the users are then anonymised, not deleted, and the company
 *      keeps its name); `delete` run again on the tombstone's slug removes
 *      them.
 *   4. Exit code 4, a run that stopped after its commit, or rows added while
 *      it ran that could not be deleted: run `delete-files` with the export's
 *      manifest until it exits 0 (or 5).
 *   5. Encrypt the export as soon as the command has finished, store it as
 *      the retention policy says, then delete it (docs/COMPANY-DATA.md).
 *
 * Safety: every command shows the target database (host:port/name only).
 * Every command but `list` needs --confirm-database repeating it, and
 * --operator (written to the audit row). With NODE_ENV=production, every
 * command needs --confirm-production. `delete` and `delete-files` also need
 * --confirm-delete repeating the company's slug, and `anonymise-user`
 * --confirm-anonymise repeating the email address. --dry-run checks and writes
 * nothing. subscription, reactivate, invite-admin and anonymise-user refuse a
 * deleted company (slug deleted-<id>). Nothing secret is printed: no password,
 * token, setup link or connection credentials.
 *
 * Exit codes: 0 done or nothing to do; 1 refused or failed; 2 invalid
 * arguments or unconfirmed; 3 the account exists but the setup email failed;
 * 4 data deleted but some stored files are left (listed): run delete-files;
 * 5 finished, but some stored-file keys that rows name were not deleted
 * (listed), being outside the upload layout or the company's own prefixes:
 * check them by hand (docs/COMPANY-DATA.md). delete-files lists them again.
 */
import 'dotenv/config';
import { readFile, rm } from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { generateToken, hashPassword } from '../utils/hash';
import { env } from '../utils/env';
import { ValidationError } from '../utils/errors';
import {
  CliDeps, CliIo, defaultDeps, deliverSetupLink, describeDatabase, issueSetupLink, Refusal, refuseUnusableSetupLink,
  resendSetupLink,
} from './create-first-company';
import { COMPANY_LOCK_TX_OPTIONS, lockActiveCompany, setCompanyActive } from '../services/company.service';
import {
  anonymiseUser, causeOf, CompanyActiveError, companyPrefixes, deleteCompanyData, deleteLateRows, DeleteResult,
  deleteStoredFiles, distinctFileCount, exportCompanyData, FileStore, FileStores, isAnonymisedEmail, LateRowsResult,
  newExportDir, OnlyActiveAdminError, RETENTION_OPTIONS, Retention, UserCredentials, userCredentialCounts,
} from '../services/company-data.service';
import { getStorageDriver } from '../services/storage';
import { legacyLocalUploadDriver } from '../services/upload.service';

export const EXIT = { OK: 0, REFUSED: 1, USAGE: 2, EMAIL_FAILED: 3, FILES_LEFT: 4, KEYS_NOT_DELETED: 5 } as const;
const SOURCE = 'company-admin';

export interface AdminDeps extends CliDeps {
  /** The stores that hold the company's files; asked for only by the file step. */
  stores: () => FileStores;
}

function defaultAdminDeps(): AdminDeps {
  return {
    ...defaultDeps(),
    stores: () => ({
      storage: getStorageDriver(),
      // The same choice as the API's uploadStorage (server.ts).
      uploads: env.STORAGE_DRIVER === 's3' ? getStorageDriver() : legacyLocalUploadDriver(),
    }),
  };
}

const STATUSES = ['trial', 'active', 'past_due', 'cancelled'] as const;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'is not a real date');
const text = (max: number) => z.string().trim().min(1, 'must not be empty').max(max, `must be at most ${max} characters`);
// ISO 4217 codes this runtime knows (KES, USD, ...): refuses "KSH" or "kes".
const ISO_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const CURRENCY = z.string().refine((v) => /^[A-Z]{3}$/.test(v) && ISO_CURRENCIES.has(v), 'must be an ISO 4217 currency code in capitals, e.g. KES');
/** Per-active-site pricing: given together, or not at all. */
const PRICING = ['activeSites', 'pricePerSite', 'currency'] as const;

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
      '--active-sites': 'activeSites', '--price-per-site': 'pricePerSite', '--currency': 'currency',
    },
    required: ['--company', '--plan', '--status'],
    schema: z.object({
      company: text(255), plan: text(100), status: z.enum(STATUSES),
      trialEnds: DATE.optional(), periodEnds: DATE.optional(), cancelledOn: DATE.optional(), note: text(1000).optional(),
      activeSites:  z.string().regex(/^\d{1,9}$/, 'must be a whole number, 0 or more').transform(Number).optional(),
      pricePerSite: z.string().regex(/^\d{1,13}(\.\d{1,2})?$/, 'must be an amount with at most two decimals, e.g. 2500 or 2500.50').optional(),
      currency:     CURRENCY.optional(),
    }).superRefine((o, ctx) => {
      const missing = PRICING.filter((k) => o[k] === undefined);
      if (missing.length === 0 || missing.length === PRICING.length) return;
      for (const k of missing) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: [k],
          message: 'is required for per-active-site pricing: give --active-sites, --price-per-site and --currency together',
        });
      }
    }),
  },
  suspend:      { values: { '--company': 'company', '--reason': 'reason' }, required: ['--company', '--reason'], schema: z.object({ company: text(255), reason: text(500) }) },
  reactivate:   { values: { '--company': 'company', '--reason': 'reason' }, required: ['--company', '--reason'], schema: z.object({ company: text(255), reason: text(500) }) },
  'invite-admin': {
    values: { '--company': 'company', '--email': 'email', '--first-name': 'firstName', '--last-name': 'lastName' },
    required: ['--company', '--email', '--first-name', '--last-name'],
    schema: z.object({
      company: text(255),
      email: z.string().trim().email('must be an email address').refine((v) => v === v.toLowerCase(), 'must be written in lower case'),
      firstName: text(100), lastName: text(100),
      resendSetupEmail: z.boolean().optional(),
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
      // Given means given: an empty value is an error, not "keep nothing".
      retain: z.string().optional().transform((v) => (v === undefined ? [] : v.split(',').map((s) => s.trim())))
        .refine((list) => list.every((r) => (RETENTION_OPTIONS as readonly string[]).includes(r)),
          `can only be ${RETENTION_OPTIONS.map((r) => `"${r}"`).join(', ')} (the audit log is always kept)`),
    }),
  },
  'delete-files': {
    values: { '--company': 'company', '--manifest': 'manifest', '--confirm-delete': 'confirmDelete' },
    required: ['--company', '--manifest', '--confirm-delete'],
    schema: z.object({ company: text(255), manifest: text(1000), confirmDelete: z.string() }),
  },
  'anonymise-user': {
    values: { '--company': 'company', '--email': 'email', '--confirm-anonymise': 'confirmAnonymise' },
    required: ['--company', '--email', '--confirm-anonymise'],
    schema: z.object({
      company: text(255),
      email: z.string().trim().email('must be an email address').max(255, 'must be at most 255 characters'),
      confirmAnonymise: z.string().trim(),
    }).refine((o) => o.confirmAnonymise === o.email, { path: ['confirmAnonymise'], message: 'must repeat the --email value exactly' }),
  },
} as const;

type Command = keyof typeof COMMANDS;

/** Switches of one command (flags without a value). */
const SWITCHES: Partial<Record<Command, Record<string, string>>> = {
  'invite-admin': { '--resend-setup-email': 'resendSetupEmail' },
};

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
  const switches: Record<string, string> = SWITCHES[command as Command] ?? {};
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
    } else if (Object.hasOwn(switches, arg)) {
      raw[switches[arg]!] = true;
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
  if (typeof common.operator === 'string') {
    // Written to audit rows: a name, at most 200 characters.
    if (!common.operator.trim()) return { errors: ['--operator must not be empty'] };
    if (common.operator.trim().length > 200) return { errors: ['--operator must be at most 200 characters'] };
    common.operator = common.operator.trim();
  }
  return { command: command as Command, common: common as unknown as Common, options: parsed.data as Record<string, unknown> };
}

interface CompanyRow { id: string; slug: string; name: string; isActive: boolean }

async function findCompany(slug: string): Promise<CompanyRow> {
  const company = await prisma.company.findUnique({ where: { slug }, select: { id: true, slug: true, name: true, isActive: true } });
  if (!company) throw new Refusal(`No company with slug "${slug}". Nothing was changed.`);
  return company;
}

/** What a deletion leaves of a company: its row, renamed deleted-<id>. */
const isDeleted = (company: { id: string; slug: string }) => company.slug === `deleted-${company.id}`;

function refuseIfDeleted(company: CompanyRow, what: string): void {
  if (isDeleted(company)) {
    throw new Refusal(`${company.slug} is a deleted company: ${what} does not apply to it. Nothing was changed.`);
  }
}

const day = (v: string | undefined) => (v === undefined ? null : v);

interface Pricing { activeSites: number | null; pricePerSite: string | null; currency: string | null }
const pricingText = (p: Pricing) => (p.activeSites === null
  ? 'no pricing recorded'
  : `${p.activeSites} active ${p.activeSites === 1 ? 'site' : 'sites'} at ${p.pricePerSite} ${p.currency} per site`);

/** Fields of `subscription` that a run without their options clears, and those options. */
const CLEARABLE: Array<[string, string]> = [
  ['trialEndsOn', '--trial-ends'], ['periodEndsOn', '--period-ends'], ['cancelledOn', '--cancelled-on'], ['note', '--note'],
  ['pricingModel', 'the pricing (--active-sites, --price-per-site, --currency)'],
];

async function listCompanies(io: CliIo): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{
    id: string; slug: string; name: string; isActive: boolean; createdAt: Date;
    plan: string | null; status: string | null; periodEndsOn: Date | null;
    pricingModel: string | null; activeSites: number | null; pricePerSite: string | null; currency: string | null;
    sitesNow: bigint; users: bigint;
  }>>`
    SELECT c."id", c."slug", c."name", c."isActive", c."createdAt",
           s."plan", s."status"::text AS "status", s."periodEndsOn",
           s."pricingModel"::text AS "pricingModel", s."activeSites", s."pricePerSite"::text AS "pricePerSite", s."currency",
           (SELECT count(*) FROM "job_sites" j WHERE j."companyId" = c."id" AND j."isActive") AS "sitesNow",
           (SELECT count(*) FROM "users" u WHERE u."companyId" = c."id") AS "users"
    FROM "companies" c LEFT JOIN "company_subscriptions" s ON s."companyId" = c."id"
    ORDER BY c."createdAt"`;
  io.out([
    'slug', 'status', 'plan', 'subscription', 'period ends', 'pricing', 'active sites', 'price per site', 'currency',
    'active sites now', 'users', 'created', 'id',
  ].join('\t'));
  for (const r of rows) {
    io.out([
      r.slug, r.isActive ? 'active' : 'suspended', r.plan ?? '-', r.status ?? '-',
      r.periodEndsOn ? r.periodEndsOn.toISOString().slice(0, 10) : '-',
      r.pricingModel ?? '-', r.activeSites === null ? '-' : String(r.activeSites), r.pricePerSite ?? '-', r.currency ?? '-',
      String(r.sitesNow), String(r.users), r.createdAt.toISOString().slice(0, 10), r.id,
    ].join('\t'));
  }
  io.out(`${rows.length} ${rows.length === 1 ? 'company' : 'companies'}.`);
  return EXIT.OK;
}

async function setSubscription(o: Record<string, unknown>, c: Common, io: CliIo): Promise<number> {
  const company = await findCompany(o.company as string);
  refuseIfDeleted(company, 'a subscription');
  const perSite = o.activeSites !== undefined;
  const next = {
    plan: o.plan as string, status: o.status as string,
    trialEndsOn: day(o.trialEnds as string | undefined), periodEndsOn: day(o.periodEnds as string | undefined),
    cancelledOn: day(o.cancelledOn as string | undefined), note: (o.note as string | undefined) ?? null,
    pricingModel: perSite ? 'per_active_site' : null,
    activeSites:  perSite ? (o.activeSites as number) : null,
    pricePerSite: perSite ? new Prisma.Decimal(o.pricePerSite as string).toFixed(2) : null,
    currency:     perSite ? (o.currency as string) : null,
  };
  if (c.dryRun) {
    io.out(`Dry run: would set ${company.slug} to plan "${next.plan}", status ${next.status}, ${pricingText(next)}. Nothing was written.`);
    return EXIT.OK;
  }
  const b = await prisma.$transaction(async (tx) => {
    const before = await tx.$queryRaw<Array<Record<string, unknown>>>`
      SELECT "plan", "status"::text AS "status", "trialEndsOn", "periodEndsOn", "cancelledOn", "note",
             "pricingModel"::text AS "pricingModel", "activeSites", "pricePerSite"::text AS "pricePerSite", "currency"
      FROM "company_subscriptions" WHERE "companyId" = ${company.id} FOR UPDATE`;
    await tx.$executeRaw`
      INSERT INTO "company_subscriptions" ("companyId", "plan", "status", "trialEndsOn", "periodEndsOn", "cancelledOn", "note",
                                           "pricingModel", "activeSites", "pricePerSite", "currency", "updatedAt")
      VALUES (${company.id}, ${next.plan}, ${next.status}::"CompanySubscriptionStatus", ${next.trialEndsOn}::date,
              ${next.periodEndsOn}::date, ${next.cancelledOn}::date, ${next.note},
              ${next.pricingModel}::"CompanyPricingModel", ${next.activeSites}::integer, ${next.pricePerSite}::numeric,
              ${next.currency}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("companyId") DO UPDATE SET
        "plan" = EXCLUDED."plan", "status" = EXCLUDED."status", "trialEndsOn" = EXCLUDED."trialEndsOn",
        "periodEndsOn" = EXCLUDED."periodEndsOn", "cancelledOn" = EXCLUDED."cancelledOn", "note" = EXCLUDED."note",
        "pricingModel" = EXCLUDED."pricingModel", "activeSites" = EXCLUDED."activeSites",
        "pricePerSite" = EXCLUDED."pricePerSite", "currency" = EXCLUDED."currency",
        "updatedAt" = EXCLUDED."updatedAt"`;
    const row = before[0];
    await tx.auditLog.create({
      data: {
        companyId: company.id, action: row ? 'update' : 'create', entityType: 'company_subscription', entityId: company.id,
        changesBefore: row ? JSON.parse(JSON.stringify(row)) : Prisma.JsonNull,
        changesAfter:  { event: 'subscription_set', ...next, operator: c.operator, source: SOURCE },
      },
    });
    return row;
  });
  io.out(`Subscription of ${company.slug}: plan "${next.plan}", status ${next.status}, ${pricingText(next)}.`);
  const cleared = b ? CLEARABLE.filter(([k]) => b[k] !== null && (next as Record<string, unknown>)[k] === null).map(([, flag]) => flag) : [];
  if (cleared.length > 0) {
    io.out(`Cleared because left out: ${cleared.join(', ')}. The earlier values are in the audit log.`);
  }
  if (next.status === 'cancelled' && company.isActive) {
    io.out('The company is still active. Suspend it when its access should end.');
  }
  return EXIT.OK;
}

async function setActive(isActive: boolean, o: Record<string, unknown>, c: Common, io: CliIo): Promise<number> {
  const company = await findCompany(o.company as string);
  if (isActive) refuseIfDeleted(company, 'reactivation');
  if (company.isActive === isActive) {
    io.out(`${company.slug} is already ${isActive ? 'active' : 'suspended'}. Nothing was changed.`);
    return EXIT.OK;
  }
  if (c.dryRun) {
    io.out(`Dry run: would ${isActive ? 'reactivate' : 'suspend'} ${company.slug}. Nothing was written.`);
    return EXIT.OK;
  }
  // Writes the audit row (reason, operator, source) in the same transaction.
  const result = await setCompanyActive(company.id, isActive, o.reason as string, { operator: c.operator!, source: SOURCE });
  if (!result.changed) {
    // Another run changed it between the check above and this one.
    io.out(`${company.slug} is already ${isActive ? 'active' : 'suspended'}. Nothing was changed.`);
    return EXIT.OK;
  }
  io.out(isActive
    ? `${company.slug} is now active: its users sign in again to get access back.`
    : `${company.slug} is now suspended. Its users' open sessions, outstanding setup and password-reset links and registered ` +
      'push devices have ended; they can no longer sign in or use the API, and no push notifications are sent to them. ' +
      'Open live-update streams close within about 25 seconds. Its data is kept: after reactivate, its users sign in again.');
  return EXIT.OK;
}

async function inviteAdmin(o: Record<string, unknown>, c: Common, io: CliIo, deps: AdminDeps): Promise<number> {
  const company = await findCompany(o.company as string);
  refuseIfDeleted(company, 'inviting an administrator');
  if (!company.isActive) {
    // A suspended company's setup links are refused until it is reactivated.
    throw new Refusal(`${company.slug} is suspended, so a setup link could not be used. Reactivate it first. Nothing was changed.`);
  }
  const email = o.email as string;
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true, companyId: true, role: true } });
  const adminHere = existing !== null && existing.companyId === company.id && existing.role === 'company_admin';

  if (o.resendSetupEmail === true) {
    if (!existing || !adminHere) {
      throw new Refusal(`--resend-setup-email: ${company.slug} has no administrator with this email. Nothing was changed.`);
    }
    if (!deps.smtpConfigured) {
      throw new Refusal('--resend-setup-email: SMTP is not configured, so no link could be delivered. Nothing was changed.');
    }
    refuseUnusableSetupLink(deps);
    if (c.dryRun) {
      io.out(`Dry run: would email ${email} a new setup link; earlier links would stop working. Nothing was written.`);
      return EXIT.OK;
    }
    // Refuses once the administrator has set a password or signed in.
    const setup = await resendSetupLink(existing.id, company.id, email, deps.appUrl, { source: SOURCE, operator: c.operator! });
    io.out('A new setup link was issued; earlier links no longer work.');
    return deliverSetupLink(setup, io, deps);
  }

  if (existing) {
    throw new Refusal(adminHere
      ? `${email} is already an administrator of ${company.slug}. To email a new setup link, run the same command with --resend-setup-email. Nothing was changed.`
      : 'An account with this email already exists. Nothing was changed.');
  }
  refuseUnusableSetupLink(deps);
  if (c.dryRun) {
    io.out(`Dry run: would add administrator ${email} to ${company.slug} and email a setup link. Nothing was written.`);
    return EXIT.OK;
  }
  const passwordHash = await hashPassword(generateToken(32));
  const created = await prisma.$transaction(async (tx) => {
    // Checked again under the company's share lock, as for every setup link
    // (lockActiveCompany): a suspension in progress is waited for, and one
    // that starts later waits for this link and then ends it.
    if (!(await lockActiveCompany(tx, company.id))) {
      throw new Refusal(`${company.slug} is suspended, so a setup link could not be used. Reactivate it first. Nothing was changed.`);
    }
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
  }, COMPANY_LOCK_TX_OPTIONS);
  io.out(`Added administrator ${created.admin.id} to ${company.slug}.`);
  return deliverSetupLink(created.link, io, deps);
}

async function exportCommand(o: Record<string, unknown>, c: Common, io: CliIo): Promise<number> {
  const company = await findCompany(o.company as string);
  if (c.dryRun) {
    io.out(`Dry run: would export ${company.slug} to ${o.out as string}. Nothing was written.`);
    return EXIT.OK;
  }
  const dir = await newExportDir(o.out as string, company.slug);
  const result = await exportCompanyData(company.id, dir, { operator: c.operator! });
  const rows = result.tables.reduce((n, x) => n + x.rows, 0);
  const files = distinctFileCount(result.files);
  await prisma.auditLog.create({
    data: {
      companyId: company.id, action: 'export', entityType: 'company', entityId: company.id,
      changesAfter: {
        event: 'company_data_exported', operator: c.operator, source: SOURCE, manifestSha256: result.manifestSha256, rows, files,
      },
    },
  });
  io.out(`Exported ${company.slug}: ${rows} rows in ${result.tables.length} tables, ${files} stored files listed.`);
  io.out(`Directory: ${result.dir}`);
  io.out(`Manifest SHA-256: ${result.manifestSha256}`);
  return EXIT.OK;
}

const deleteFilesHint = (companyId: string, manifestPath: string) =>
  `company-admin delete-files --company deleted-${companyId} --manifest ${manifestPath} --confirm-delete deleted-${companyId}`;

/**
 * The audit row of the deletion that recorded this manifest SHA-256
 * (company_data_deleted), if there is one.
 */
const deletionRecording = (companyId: string, sha256: string) => prisma.auditLog.findFirst({
  where: {
    companyId, entityType: 'company', action: 'delete',
    AND: [
      { changesAfter: { path: ['event'], equals: 'company_data_deleted' } },
      { changesAfter: { path: ['exportManifestSha256'], equals: sha256 } },
    ],
  },
  select: { id: true, changesAfter: true },
});

/**
 * After deleteCompanyData failed. Its transaction rolled back, so nothing was
 * deleted, and the unfinished export (unencrypted, of a company whose data is
 * all still there) is removed. Only if the deletion's audit row records this
 * export did the commit go through before the error: then the export is kept
 * and delete-files does the rest.
 */
async function afterFailedDeletion(companyId: string, slug: string, dir: string, io: CliIo): Promise<void> {
  let committed: boolean;
  try {
    let raw: Buffer | null = null;
    try {
      raw = await readFile(path.join(dir, 'manifest.json'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // No manifest: the transaction stopped while writing the export, before deleting anything.
    committed = raw !== null && (await deletionRecording(companyId, createHash('sha256').update(raw).digest('hex'))) !== null;
  } catch (err) {
    io.err(`The deletion did not complete, and whether its transaction committed could not be checked (${causeOf(err)}), ` +
      `so its export ${dir} was kept. If company-admin list still shows ${slug}, nothing was deleted: remove ${dir} and run ` +
      `delete again. If it shows deleted-${companyId}, run: ${deleteFilesHint(companyId, path.join(dir, 'manifest.json'))}`);
    return;
  }
  if (committed) {
    io.err(`The deletion's transaction committed, but the command stopped before the steps after it. Its export ${dir} is kept. ` +
      `Run: ${deleteFilesHint(companyId, path.join(dir, 'manifest.json'))}`);
    return;
  }
  try {
    await rm(dir, { recursive: true, force: true });
    io.err(`The deletion did not complete: nothing was deleted, and its unfinished export ${dir} was removed.`);
  } catch (err) {
    io.err(`The deletion did not complete: nothing was deleted, but its unfinished export ${dir} could not be removed (${causeOf(err)}). Remove it.`);
  }
}

/**
 * The stored-file step of a deletion: deletes what `files` lists and what is
 * under the company's prefixes, records the outcome in the audit log and
 * reports every file left. Exit 4 when a file could not be deleted or a
 * prefix listed, else 5 when a listed key was not deleted (deletableKey).
 */
async function fileStep(
  companyId: string, files: Array<{ store: FileStore; key: string }>, manifestPath: string,
  c: Common, io: CliIo, deps: AdminDeps, retry: boolean,
): Promise<number> {
  let stores: FileStores;
  try {
    stores = deps.stores();
  } catch (err) {
    // Storage configuration errors name settings, never their values.
    io.err(`Stored files were not deleted: ${err instanceof Error ? err.message : 'the storage settings are not usable'}.`);
    io.err(`Fix the storage settings, then run: ${deleteFilesHint(companyId, manifestPath)}`);
    return EXIT.FILES_LEFT;
  }
  const report = await deleteStoredFiles(companyId, files, stores);
  await prisma.auditLog.create({
    data: {
      companyId, action: 'delete', entityType: 'company', entityId: companyId,
      changesAfter: {
        event: 'company_files_deleted', deleted: report.deleted, failed: report.failed.length,
        listed: report.listed, foundUnderPrefixes: report.found,
        failedKeys: report.failed.slice(0, 100).map((f) => f.key), unlistedPrefixes: report.unlisted.map((u) => u.prefix),
        skipped: report.skipped.length, skippedKeys: report.skipped.slice(0, 100).map((s) => s.key),
        retry, operator: c.operator, source: SOURCE,
      },
    },
  });
  io.out(`Stored files deleted: ${report.deleted} of ${report.listed + report.found} (${report.listed} listed in the export, ` +
    `${report.found} more found under ${companyPrefixes(companyId).map((p) => p.prefix).join(' and ')}).`);
  const prefixes = companyPrefixes(companyId).map((p) => p.prefix).join(' or ');
  for (const s of report.skipped) {
    io.err(s.store === 'uploads'
      ? `Not deleted: ${s.key} is not an upload key (uploads are photos/, documents/, drawings/ or instructions/ ` +
        'and a random id), so it may not be this company\'s file. Check it by hand.'
      : `Not deleted: ${s.key} is not a valid key under this company's own prefixes (${prefixes}), so it may not be ` +
        'this company\'s file. Check it by hand.');
  }
  for (const f of report.failed) io.err(`Could not delete stored file ${f.key} (${f.store}: ${f.cause}).`);
  for (const u of report.unlisted) io.err(`Could not list ${u.prefix} (${u.cause}): what is under it is not deleted.`);
  if (report.failed.length > 0 || report.unlisted.length > 0) {
    io.err(`Stored files are left. Run again when the cause is fixed: ${deleteFilesHint(companyId, manifestPath)}`);
    return EXIT.FILES_LEFT;
  }
  if (report.skipped.length > 0) {
    const n = report.skipped.length;
    io.err(`Finished; ${n} key${n === 1 ? ' was' : 's were'} not deleted, see the list above. ` +
      'Check each by hand (docs/COMPANY-DATA.md, section 2, step 4).');
    return EXIT.KEYS_NOT_DELETED;
  }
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
    io.out(`Dry run: would export ${company.slug} to ${o.out as string} and delete its data in the same transaction (keeping the audit log` +
      `${retain.includes('financial') ? ' and the financial records' : ''}), then its stored files. Nothing was written.`);
    return EXIT.OK;
  }

  const dir = await newExportDir(o.out as string, company.slug);
  let result: DeleteResult;
  try {
    result = await deleteCompanyData(company.id, retain, dir, {
      operator: c.operator!, source: SOURCE, backupReference: o.backupReference,
    });
  } catch (err) {
    await afterFailedDeletion(company.id, company.slug, dir, io);
    if (err instanceof CompanyActiveError) throw new Refusal(`${company.slug} was reactivated meanwhile. Nothing was deleted.`);
    throw err;
  }
  const { exported } = result;
  io.out(`Exported in the same transaction: ${exported.dir} (manifest SHA-256 ${exported.manifestSha256}).`);
  const total = Object.values(result.deleted).reduce((n, x) => n + x, 0);
  io.out(`Deleted ${total} rows of ${company.slug}${result.kept.length ? `; kept: ${result.kept.join(', ')}` : ''}` +
    `${result.anonymisedUsers ? `; ${result.anonymisedUsers} users anonymised` : ''}. A tombstone remains: company ${company.id}, slug deleted-${company.id}.`);

  // Rows that requests added while it ran are not in its snapshot: deleted now.
  let late: LateRowsResult = { deleted: {}, anonymisedUsers: 0, files: [] };
  let lateLeft = false;
  try {
    late = await deleteLateRows(company.id, retain, {
      operator: c.operator!, source: SOURCE, exportManifestSha256: exported.manifestSha256,
    });
    io.out(lateRowsText(late, 'right after it'));
  } catch (err) {
    lateLeft = true;
    io.err(`Rows added while the deletion ran could not be deleted (${causeOf(err)}). The deletion itself is complete. ` +
      `To delete them, run: ${deleteFilesHint(company.id, exported.manifestPath)}`);
  }
  const code = await fileStep(company.id, [...exported.files, ...late.files], exported.manifestPath, c, io, deps, false);
  // Rows left need delete-files, as files left do (exit 4).
  return lateLeft && code !== EXIT.FILES_LEFT ? EXIT.REFUSED : code;
}

function lateRowsText(late: LateRowsResult, when: 'right after it' | 'now'): string {
  const rows = Object.values(late.deleted).reduce((n, x) => n + x, 0);
  if (rows === 0 && late.anonymisedUsers === 0) return `Rows added while the deletion ran: ${when === 'now' ? 'none left' : 'none'}.`;
  const files = distinctFileCount(late.files);
  return `Rows added while the deletion ran, deleted ${when}: ${rows}` +
    `${rows ? ` (${Object.entries(late.deleted).map(([table, n]) => `${table} ${n}`).join(', ')})` : ''}` +
    `${late.anonymisedUsers ? `; ${late.anonymisedUsers} users anonymised` : ''}` +
    `${files ? `; they name ${files} stored file${files === 1 ? '' : 's'}, deleted with the export's below` : ''}.`;
}

/** The files of rows added while the deletion with this manifest ran, as each company_late_rows_deleted row recorded them. */
async function lateFiles(companyId: string, sha256: string): Promise<Array<{ store: FileStore; key: string }>> {
  const rows = await prisma.auditLog.findMany({
    where: {
      companyId, entityType: 'company', action: 'delete',
      AND: [
        { changesAfter: { path: ['event'], equals: 'company_late_rows_deleted' } },
        { changesAfter: { path: ['exportManifestSha256'], equals: sha256 } },
      ],
    },
    select: { changesAfter: true },
  });
  const files: Array<{ store: FileStore; key: string }> = [];
  for (const row of rows) {
    const named = (row.changesAfter as { storedFiles?: Array<{ store?: unknown; key?: unknown }> } | null)?.storedFiles ?? [];
    for (const f of named) {
      if ((f.store === 'uploads' || f.store === 'storage') && typeof f.key === 'string' && f.key !== '') files.push({ store: f.store, key: f.key });
    }
  }
  return files;
}

/**
 * Repeats the steps after a deletion's transaction, for the deletion that
 * recorded this manifest: deletes rows added while it ran (deleteLateRows,
 * keeping what that deletion kept), then its stored files: those the manifest
 * lists and those of rows added while it ran.
 */
async function deleteFilesCommand(o: Record<string, unknown>, c: Common, io: CliIo, deps: AdminDeps): Promise<number> {
  const company = await findCompany(o.company as string);
  if (o.confirmDelete !== company.slug) {
    io.err(`Refused: --confirm-delete must repeat the company's slug "${company.slug}". Nothing was changed.`);
    return EXIT.USAGE;
  }
  if (!isDeleted(company) || company.isActive) {
    throw new Refusal(`${company.slug} is not a deleted company: delete-files only repeats the steps after a deletion. Nothing was changed.`);
  }
  const manifestPath = o.manifest as string;
  let raw: Buffer;
  try {
    raw = await readFile(manifestPath);
  } catch {
    throw new Refusal(`Cannot read ${manifestPath}. Nothing was changed.`);
  }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const recorded = await deletionRecording(company.id, sha256);
  if (!recorded) {
    throw new Refusal(`${manifestPath} is not the manifest that a deletion of ${company.slug} recorded (SHA-256 ${sha256}). Nothing was changed.`);
  }
  // What that deletion kept: rows added while it ran are deleted the same way.
  const retained: unknown = (recorded.changesAfter as { retained?: unknown } | null)?.retained;
  if (!Array.isArray(retained) || !retained.every((r) => (RETENTION_OPTIONS as readonly unknown[]).includes(r))) {
    throw new Refusal(`The audit row of the deletion that recorded ${manifestPath} does not say what it kept. Nothing was changed.`);
  }
  const retain = retained as Retention[];
  // The deletion's own audit row vouches for these bytes.
  const manifest = JSON.parse(raw.toString('utf8')) as { company?: { id?: string }; files?: Array<{ store?: unknown; key?: unknown }> };
  const listed = manifest.files ?? [];
  const files = listed.filter((f): f is { store: FileStore; key: string } =>
    (f.store === 'uploads' || f.store === 'storage') && typeof f.key === 'string' && f.key !== '');
  if (manifest.company?.id !== company.id || files.length !== listed.length) {
    throw new Refusal(`${manifestPath} does not describe the stored files of ${company.slug}. Nothing was changed.`);
  }
  const keeping = `the audit log${retain.includes('financial') ? ' and the financial records' : ''}`;
  if (c.dryRun) {
    const late = await lateFiles(company.id, sha256);
    io.out(`Dry run: would delete the rows added while the deletion ran that are still there (keeping ${keeping}, as it did), ` +
      `then the ${distinctFileCount([...files, ...late])} stored files the manifest lists` +
      `${late.length ? ' (with those of rows added while the deletion ran)' : ''} and everything under ` +
      `${companyPrefixes(company.id).map((p) => p.prefix).join(' and ')}. Nothing was written.`);
    return EXIT.OK;
  }

  // First the rows added while the deletion ran, if any are still there (the step right after it did
  // not run or did not finish), keeping what the deletion kept.
  let lateLeft = false;
  try {
    const late = await deleteLateRows(company.id, retain, { operator: c.operator!, source: SOURCE, exportManifestSha256: sha256 });
    io.out(lateRowsText(late, 'now'));
  } catch (err) {
    lateLeft = true;
    io.err(`Rows added while the deletion ran could not be deleted (${causeOf(err)}). ` +
      `Run this command again when the cause is fixed: ${deleteFilesHint(company.id, manifestPath)}`);
  }
  // Then the files: those the manifest lists and those of rows added while the deletion ran (recorded by
  // deleteLateRows, this run's included).
  const code = await fileStep(company.id, [...files, ...await lateFiles(company.id, sha256)], manifestPath, c, io, deps, true);
  return lateLeft && code !== EXIT.FILES_LEFT ? EXIT.REFUSED : code;
}

const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const credentialsText = (n: UserCredentials) =>
  `${counted(n.sessions, 'session record')} (${n.openSessions} open), ${counted(n.links, 'setup or password-reset link')} ` +
  `and ${counted(n.pushDevices, 'push device')}`;

const onlyAdminText = (slug: string) =>
  `this user is the only active administrator of ${slug}, so the company would have none left. First add another ` +
  'administrator (the company does it on the web, or run company-admin invite-admin), then run this again. If the whole ' +
  'company is leaving, delete the company instead (docs/COMPANY-DATA.md, section 2). Nothing was changed.';

/**
 * One person's data, at their request: anonymises one user of the company
 * (anonymiseUser) and keeps every record that names them. Prints counts only:
 * no name, email address or id.
 */
async function anonymiseUserCommand(o: Record<string, unknown>, c: Common, io: CliIo): Promise<number> {
  const company = await findCompany(o.company as string);
  refuseIfDeleted(company, 'anonymising a user');
  const email = o.email as string;
  // Addresses are stored as they were typed: matched ignoring capitals, then
  // the company's own user is taken (an exact match if it has several).
  const matches = await prisma.$queryRaw<Array<{ id: string; companyId: string; email: string; role: string; isActive: boolean }>>`
    SELECT id, "companyId", email, role::text AS role, "isActive" FROM users WHERE lower(email) = lower(${email})`;
  const here = matches.filter((u) => u.companyId === company.id);
  const user = here.length === 1 ? here[0] : here.find((u) => u.email === email);
  if (!user) {
    throw new Refusal(here.length > 1
      ? `${company.slug} has ${here.length} users whose email addresses differ from this one only in capitals: give it exactly as stored. Nothing was changed.`
      : matches.length > 0
        ? `this email address is a user of another company, not of ${company.slug}. Nothing was changed.`
        : `${company.slug} has no user with this email address. Nothing was changed.`);
  }
  if (isAnonymisedEmail(user.email)) {
    io.out('This user is anonymised already. Nothing was changed.');
    return EXIT.OK;
  }
  if (user.role === 'company_admin' && user.isActive &&
      await prisma.user.count({ where: { companyId: company.id, role: 'company_admin', isActive: true } }) === 1) {
    throw new Refusal(onlyAdminText(company.slug));
  }
  const account = `one ${user.role} account of ${company.slug} (${user.isActive ? 'active' : 'deactivated'})`;
  if (c.dryRun) {
    io.out(`Dry run: would anonymise ${account}: its name, email address and phone replaced, so it can no longer sign in, ` +
      `and ${credentialsText(await userCredentialCounts(user.id))} deleted. Every record that names it is kept. Nothing was written.`);
    return EXIT.OK;
  }

  let done: UserCredentials | null;
  try {
    done = await anonymiseUser(company.id, user.id, { operator: c.operator!, source: SOURCE });
  } catch (err) {
    // Another administrator was deactivated meanwhile: checked again under the lock.
    if (err instanceof OnlyActiveAdminError) throw new Refusal(onlyAdminText(company.slug));
    throw err;
  }
  if (done === null) {
    io.out('This user was anonymised meanwhile. Nothing was changed.');
    return EXIT.OK;
  }
  io.out(`Anonymised ${account}: its name, email address and phone are replaced and it can no longer sign in; ` +
    `${credentialsText(done)} deleted. Every record that names it is kept unchanged, with its audit history.`);
  io.out('Record it in the deletion register (docs/COMPANY-DATA.md, section 5).');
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
      case 'delete-files':  return await deleteFilesCommand(options, common, io, deps);
      case 'anonymise-user': return await anonymiseUserCommand(options, common, io);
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
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034') {
      io.err('Refused: the data changed while this command ran (a write conflict), so its transaction was rolled back. Run it again.');
      return EXIT.REFUSED;
    }
    if (err instanceof ValidationError) {
      // Raised inside the service's transaction, so nothing was written: for
      // example setCompanyActive refusing a company deleted while it waited.
      io.err(`Refused: ${err.message}. Nothing was changed.`);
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
