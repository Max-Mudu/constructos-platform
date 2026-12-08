/**
 * Operator command: creates a company and its first company administrator.
 *
 * Production has no public sign-up (ALLOW_PUBLIC_REGISTRATION is off), so the
 * first company of a new environment is created with this command, run once
 * in the API service's own environment:
 *
 *   node dist/scripts/create-first-company.js \
 *     --company-name "Example Builders Ltd" --currency KES \
 *     --country Kenya --timezone Africa/Nairobi \
 *     --admin-email admin@example.com --admin-first-name Ada --admin-last-name Admin \
 *     --confirm-database <host:port/name> --confirm-production
 *
 * (Development: `npx tsx src/scripts/create-first-company.ts ...`.)
 *
 * Behaviour:
 *  - The administrator gets a random password nobody sees and chooses their
 *    own through the same one-time setup link (60 minutes, single use) that
 *    admin-created users receive. The link is emailed; this command never
 *    prints it, the password or any token.
 *  - Running it again with the same details changes nothing and exits 0.
 *    --resend-setup-email then sends a fresh link if the administrator has
 *    not set a password yet (the previous link stops working), and refuses
 *    while the company is suspended.
 *  - It refuses to create a company when any company already exists, unless
 *    --allow-existing-companies is given.
 *  - It always shows the target database as host:port/name (never the user,
 *    password or options) and changes nothing unless --confirm-database
 *    repeats exactly that text, whatever NODE_ENV is.
 *  - With NODE_ENV=production it refuses to run without --confirm-production,
 *    and refuses to issue a setup link (first or re-sent) while SMTP_HOST is
 *    unset or APP_URL is not https. Nothing is changed in that case.
 *  - --dry-run checks everything and writes nothing; it does not need
 *    --confirm-database and shows the value to pass.
 *
 * Exit codes: 0 done or nothing to do; 1 refused (conflict with existing
 * data) or failed unexpectedly; 2 invalid arguments, or an unconfirmed
 * database or production run; 3 the account exists but the setup email could
 * not be sent.
 */
import 'dotenv/config';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { env } from '../utils/env';
import { isValidTimeZone } from '../utils/time-zone';
import { generateToken, hashPassword, hashToken } from '../utils/hash';
import { emailService } from '../services/email.service';
import { COMPANY_LOCK_TX_OPTIONS, lockActiveCompany } from '../services/company.service';

/** Same window as admin-created users' setup links (user.service). */
export const SETUP_LINK_EXPIRES_MINUTES = 60;

const AUDIT_SOURCE = 'create-first-company';

const COMPANY_SUSPENDED_REFUSAL =
  'The company is suspended: no link was sent. Reactivate the company first, then run this again.';

export const EXIT = { OK: 0, REFUSED: 1, USAGE: 2, EMAIL_FAILED: 3 } as const;

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface CliDeps {
  isProduction:      boolean;
  smtpConfigured:    boolean;
  appUrl:            string;
  /** Only its host, port and database name are ever shown. */
  databaseUrl:       string;
  /** Resolves true when SMTP accepted the message; rejects on delivery failure. */
  sendSetupEmail:    (to: string, link: string) => Promise<boolean>;
}

export function defaultDeps(): CliDeps {
  return {
    isProduction:   env.isProduction,
    smtpConfigured: env.SMTP_HOST.trim() !== '',
    appUrl:         env.APP_URL,
    databaseUrl:    env.DATABASE_URL,
    sendSetupEmail: (to, link) => emailService.sendAccountSetupEmail(to, link),
  };
}

export const USAGE = [
  'Usage: create-first-company --company-name <name> --currency <ISO 4217 code>',
  '         --admin-email <email> --admin-first-name <name> --admin-last-name <name>',
  '         --confirm-database <host:port/name>   (not needed with --dry-run, which shows the value)',
  '         [--country <name>] [--timezone <IANA zone>]',
  '         [--dry-run] [--resend-setup-email] [--allow-existing-companies] [--confirm-production]',
].join('\n');

const VALUE_FLAGS = {
  '--company-name':     'companyName',
  '--currency':         'currency',
  '--country':          'country',
  '--timezone':         'timezone',
  '--admin-email':      'adminEmail',
  '--admin-first-name': 'adminFirstName',
  '--admin-last-name':  'adminLastName',
  '--confirm-database': 'confirmDatabase',
} as const;

const SWITCHES = {
  '--dry-run':                  'dryRun',
  '--resend-setup-email':       'resendSetupEmail',
  '--allow-existing-companies': 'allowExistingCompanies',
  '--confirm-production':       'confirmProduction',
} as const;

const optionsSchema = z.object({
  companyName:    z.string().trim().min(2, 'must be 2 to 255 characters').max(255, 'must be 2 to 255 characters'),
  currency:       z.string().regex(/^[A-Z]{3}$/, 'must be a three-letter ISO 4217 code in capitals, e.g. KES'),
  country:        z.string().trim().min(1).max(100).optional(),
  timezone:       z.string().refine(isValidTimeZone, 'must be an IANA time zone, e.g. Africa/Nairobi').optional(),
  adminEmail:     z.string().trim().email('must be an email address')
    .refine((v) => v === v.toLowerCase(), 'must be written in lower case'),
  adminFirstName: z.string().trim().min(1, 'must be 1 to 100 characters').max(100, 'must be 1 to 100 characters'),
  adminLastName:  z.string().trim().min(1, 'must be 1 to 100 characters').max(100, 'must be 1 to 100 characters'),
  confirmDatabase:        z.string().optional(),
  dryRun:                 z.boolean(),
  resendSetupEmail:       z.boolean(),
  allowExistingCompanies: z.boolean(),
  confirmProduction:      z.boolean(),
});

export type CliOptions = z.infer<typeof optionsSchema>;

/** Parses argv strictly: unknown flags, repeats and missing values are errors. */
export function parseArgs(argv: string[]): { options: CliOptions } | { errors: string[] } {
  const raw: Record<string, unknown> = {
    dryRun: false, resendSetupEmail: false, allowExistingCompanies: false, confirmProduction: false,
  };
  const errors: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (seen.has(arg)) { errors.push(`${arg} is given more than once`); continue; }
    seen.add(arg);
    if (Object.hasOwn(SWITCHES, arg)) {
      raw[SWITCHES[arg as keyof typeof SWITCHES]] = true;
    } else if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) { errors.push(`${arg} needs a value`); continue; }
      raw[VALUE_FLAGS[arg as keyof typeof VALUE_FLAGS]] = value;
      i += 1;
    } else {
      errors.push(`unknown argument: ${arg.startsWith('--') ? arg : '(a value without a flag)'}`);
    }
  }
  const required: (keyof typeof VALUE_FLAGS)[] = [
    '--company-name', '--currency', '--admin-email', '--admin-first-name', '--admin-last-name',
  ];
  for (const flag of required) if (!seen.has(flag)) errors.push(`${flag} is required`);
  if (errors.length > 0) return { errors };

  const parsed = optionsSchema.safeParse(raw);
  if (!parsed.success) {
    const flagFor = (key: string) =>
      Object.entries(VALUE_FLAGS).find(([, k]) => k === key)?.[0] ?? key;
    return {
      errors: parsed.error.issues.map((issue) => `${flagFor(String(issue.path[0]))} ${issue.message}`),
    };
  }
  return { options: parsed.data };
}

/**
 * Same slug rule as self-registration (auth.service), including "company-" in
 * front of a slug that tombstones use ("deleted", "deleted-...").
 */
export function companySlug(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').substring(0, 60);
  return /^deleted(-|$)/.test(slug) ? `company-${slug}`.substring(0, 60).replace(/-$/, '') : slug;
}

/**
 * The database a connection string points at, as host:port/name. Never the
 * user, password or query options. Null when it cannot be read.
 */
export function describeDatabase(databaseUrl: string): string | null {
  try {
    const url = new URL(databaseUrl);
    const host = url.searchParams.get('host') ?? url.hostname;
    const name = decodeURIComponent(url.pathname.slice(1));
    return host && name ? `${host}:${url.port || '5432'}/${name}` : null;
  } catch {
    return null;
  }
}

/** Reasons an administrator could not receive a working setup link in production. */
function setupLinkProblems(deps: CliDeps): string[] {
  if (!deps.isProduction) return [];
  const problems: string[] = [];
  if (!deps.smtpConfigured) problems.push('SMTP_HOST is not set');
  if (!deps.appUrl.startsWith('https://')) problems.push('APP_URL is not an https URL');
  return problems;
}

export function refuseUnusableSetupLink(deps: CliDeps): void {
  const problems = setupLinkProblems(deps);
  if (problems.length > 0) {
    throw new Refusal(
      `${problems.join(' and ')}, so the administrator could not receive a working setup link. Nothing was changed.`,
    );
  }
}

/** Known SMTP client error codes and what they mean to the operator. */
const SMTP_FAILURES: Record<string, string> = {
  EAUTH:        'the SMTP server refused the sign-in: check SMTP_USER and SMTP_PASS',
  ENOAUTH:      'no usable SMTP sign-in: check SMTP_USER and SMTP_PASS',
  EDNS:         'the SMTP host name could not be resolved: check SMTP_HOST',
  ENOTFOUND:    'the SMTP host name could not be resolved: check SMTP_HOST',
  ECONNECTION:  'could not connect to the SMTP server: check SMTP_HOST, SMTP_PORT and outbound access',
  ECONNREFUSED: 'could not connect to the SMTP server: check SMTP_HOST, SMTP_PORT and outbound access',
  ESOCKET:      'could not connect to the SMTP server: check SMTP_HOST, SMTP_PORT and outbound access',
  ETIMEDOUT:    'the SMTP server did not answer in time: check SMTP_HOST, SMTP_PORT and outbound access',
  ETLS:         'the TLS connection to the SMTP server failed: check SMTP_PORT',
  EENVELOPE:    'the SMTP server refused the sender or recipient: check SMTP_FROM and the address',
  EMESSAGE:     'the SMTP server refused the message',
};

/**
 * The failure category of a setup email. email.service reports only a code,
 * inside its own message; nothing else from the error is shown, because an
 * SMTP response can repeat the message body.
 */
export function smtpFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  const code = message.match(/\(code: ([A-Z]+)\)$/)?.[1];
  return code !== undefined && Object.hasOwn(SMTP_FAILURES, code)
    ? `${code}: ${SMTP_FAILURES[code]}`
    : 'unknown cause: check the SMTP provider\'s activity log';
}

/** Serialises concurrent runs so the "no company yet" check cannot race. */
async function lockOnboarding(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'create-first-company'}::text, 0))`;
}

export class Refusal extends Error {
  constructor(message: string, readonly exitCode: number = EXIT.REFUSED) {
    super(message);
  }
}

export interface SetupLink { userId: string; email: string; link: string }

export async function issueSetupLink(
  tx: Prisma.TransactionClient,
  userId: string,
  email: string,
  appUrl: string,
): Promise<SetupLink> {
  const rawToken = generateToken(48);
  await tx.passwordResetToken.create({
    data: {
      userId,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(Date.now() + SETUP_LINK_EXPIRES_MINUTES * 60 * 1000),
    },
  });
  return { userId, email, link: `${appUrl}/reset-password?token=${rawToken}` };
}

/** Finds the existing company and administrator these options describe, if any. */
async function findExisting(options: CliOptions, slug: string) {
  const user = await prisma.user.findUnique({
    where:  { email: options.adminEmail },
    select: {
      id: true, role: true, isActive: true, lastLoginAt: true, companyId: true,
      company: { select: { id: true, slug: true, name: true, currency: true, country: true, timezone: true, isActive: true } },
    },
  });
  const company = await prisma.company.findUnique({ where: { slug }, select: { id: true } });
  return { user, company };
}

/**
 * A new setup link for an administrator who has not set a password or signed
 * in yet; earlier links stop working. Also used by company-admin invite-admin.
 */
export async function resendSetupLink(
  userId: string,
  companyId: string,
  email: string,
  appUrl: string,
  audit: { source: string; operator?: string } = { source: AUDIT_SOURCE },
): Promise<SetupLink> {
  return prisma.$transaction(async (tx) => {
    await lockOnboarding(tx);
    // The company's share lock, as the API takes it before a setup link
    // (lockActiveCompany): a suspension in progress is waited for, and one
    // that starts later waits for this link and then ends it. Taken before
    // the user's row lock, the order in which a suspension takes them.
    if (!(await lockActiveCompany(tx, companyId))) throw new Refusal(COMPANY_SUSPENDED_REFUSAL);
    // Same row lock as the API's re-issue (user.service reissueSetupLink), so
    // the two serialise and only the later link works.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const user = await tx.user.findUniqueOrThrow({
      where:  { id: userId },
      select: { isActive: true, lastLoginAt: true },
    });
    const setupCompleted = await tx.auditLog.findFirst({
      where: {
        userId,
        entityType:   'auth',
        changesAfter: { path: ['event'], equals: 'password_reset_completed' },
      },
      select: { id: true },
    });
    if (!user.isActive || user.lastLoginAt !== null || setupCompleted) {
      throw new Refusal(
        'The administrator has already set a password or signed in (or is deactivated): no link was sent. ' +
        'They can use "Forgot password" on the sign-in page.',
      );
    }
    const invalidated = await tx.passwordResetToken.updateMany({
      where: { userId, usedAt: null },
      data:  { usedAt: new Date() },
    });
    const link = await issueSetupLink(tx, userId, email, appUrl);
    await tx.auditLog.create({
      data: {
        companyId,
        action:       'update',
        entityType:   'user',
        entityId:     userId,
        changesAfter: {
          event: 'setup_link_reissued', setupTokensInvalidated: invalidated.count, source: audit.source,
          ...(audit.operator !== undefined && { operator: audit.operator }),
        },
      },
    });
    return link;
  }, COMPANY_LOCK_TX_OPTIONS);
}

async function createCompanyAndAdmin(options: CliOptions, slug: string, appUrl: string) {
  // bcrypt is slow: hash outside the transaction. The plaintext is never
  // returned, printed or stored.
  const passwordHash = await hashPassword(generateToken(32));
  return prisma.$transaction(async (tx) => {
    await lockOnboarding(tx);
    // Checked again under the lock: another run may have finished meanwhile.
    const companies = await tx.company.count();
    if (companies > 0 && !options.allowExistingCompanies) {
      throw new Refusal(existingCompaniesMessage(companies));
    }
    if (await tx.company.findUnique({ where: { slug }, select: { id: true } })) {
      throw new Refusal('A company with this name already exists. Nothing was changed.');
    }
    if (await tx.user.findUnique({ where: { email: options.adminEmail }, select: { id: true } })) {
      throw new Refusal('An account with this email already exists. Nothing was changed.');
    }

    const company = await tx.company.create({
      data: {
        name:     options.companyName,
        slug,
        currency: options.currency,
        ...(options.country  !== undefined && { country:  options.country }),
        ...(options.timezone !== undefined && { timezone: options.timezone }),
      },
      select: { id: true, slug: true },
    });
    const admin = await tx.user.create({
      data: {
        companyId:      company.id,
        email:          options.adminEmail,
        passwordHash,
        firstName:      options.adminFirstName,
        lastName:       options.adminLastName,
        role:           'company_admin',
        canViewFinance: true,
      },
      select: { id: true, email: true },
    });
    const link = await issueSetupLink(tx, admin.id, admin.email, appUrl);
    await tx.auditLog.create({
      data: {
        companyId:    company.id,
        action:       'create',
        entityType:   'company',
        entityId:     company.id,
        changesAfter: {
          companyName: options.companyName,
          adminUserId: admin.id,
          adminEmail:  admin.email,
          adminRole:   'company_admin',
          source:      AUDIT_SOURCE,
        },
      },
    });
    return { company, admin, link };
  });
}

function existingCompaniesMessage(count: number): string {
  return `${count} ${count === 1 ? 'company already exists' : 'companies already exist'} in this database. ` +
    'This command creates the first company. Nothing was changed. ' +
    'Re-run with --allow-existing-companies only if you mean to add another company.';
}

/** Sends the setup email and reports the outcome. Never prints the link. */
export async function deliverSetupLink(setup: SetupLink, io: CliIo, deps: CliDeps): Promise<number> {
  if (!deps.smtpConfigured) {
    io.out(
      'SMTP is not configured, so no setup email was sent. Once SMTP works, run this command again with ' +
      '--resend-setup-email, or ask the administrator to use "Forgot password" on the sign-in page.',
    );
    return EXIT.OK;
  }
  try {
    const sent = await deps.sendSetupEmail(setup.email, setup.link);
    if (sent) {
      io.out(`Setup email sent to ${setup.email}. The link works once and expires in ${SETUP_LINK_EXPIRES_MINUTES} minutes.`);
      return EXIT.OK;
    }
    io.out('No setup email was sent (SMTP is not configured).');
    return EXIT.OK;
  } catch (err) {
    io.err(
      `The account exists, but the setup email could not be sent (${smtpFailure(err)}). ` +
      'Fix SMTP, then run this command again with --resend-setup-email.',
    );
    return EXIT.EMAIL_FAILED;
  }
}

export async function runCreateFirstCompany(
  argv: string[],
  io: CliIo,
  overrides: Partial<CliDeps> = {},
): Promise<number> {
  const deps: CliDeps = { ...defaultDeps(), ...overrides };

  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(USAGE);
    return EXIT.OK;
  }

  const parsed = parseArgs(argv);
  if ('errors' in parsed) {
    for (const e of parsed.errors) io.err(`error: ${e}`);
    io.err(USAGE);
    return EXIT.USAGE;
  }
  const options = parsed.options;

  // Before any database access.
  if (deps.isProduction && !options.confirmProduction) {
    io.err(
      'Refused: NODE_ENV is production. Check that DATABASE_URL is the database you mean to change, ' +
      'then run again with --confirm-production.',
    );
    return EXIT.USAGE;
  }

  const slug = companySlug(options.companyName);
  if (!slug) {
    io.err('error: --company-name must contain at least one letter or digit');
    return EXIT.USAGE;
  }

  // Also before any database access, and whatever NODE_ENV is.
  const target = describeDatabase(deps.databaseUrl);
  if (target === null) {
    io.err('Refused: DATABASE_URL does not name a host and a database.');
    return EXIT.USAGE;
  }
  io.out(`Target database: ${target}`);
  if (!options.dryRun && options.confirmDatabase !== target) {
    io.err(
      `Refused: ${options.confirmDatabase === undefined ? 'the target database is not confirmed' : '--confirm-database does not match the target database'}. ` +
      `If this is the database you mean to change, run again with --confirm-database "${target}".`,
    );
    return EXIT.USAGE;
  }

  try {
    const existing = await findExisting(options, slug);

    // ── Already onboarded: nothing to create ─────────────────────────────
    if (existing.user) {
      const { user } = existing;
      if (user.company.slug !== slug || user.role !== 'company_admin') {
        throw new Refusal('An account with this email already exists in another company or with another role. Nothing was changed.');
      }
      const differences = ([
        ['--company-name', user.company.name, options.companyName],
        ['--currency', user.company.currency, options.currency],
        ...(options.country  !== undefined ? [['--country', user.company.country, options.country]] : []),
        ...(options.timezone !== undefined ? [['--timezone', user.company.timezone, options.timezone]] : []),
      ] as [string, string | null, string][]).filter(([, have, want]) => have !== want).map(([flag]) => flag);
      if (differences.length > 0) {
        throw new Refusal(
          `This company and administrator already exist, but with a different ${differences.join(', ')}. Nothing was changed.`,
        );
      }
      io.out(`Already set up: company ${user.company.id} (${slug}) with administrator ${user.id}. Nothing was changed.`);
      if (!options.resendSetupEmail) return EXIT.OK;
      // Checked again under the company's lock when the link is issued.
      if (!user.company.isActive) throw new Refusal(COMPANY_SUSPENDED_REFUSAL);
      if (!deps.smtpConfigured) {
        throw new Refusal('--resend-setup-email: SMTP is not configured, so no link could be delivered. Nothing was changed.');
      }
      // Before the current link is invalidated.
      refuseUnusableSetupLink(deps);
      if (options.dryRun) {
        io.out('Dry run: a new setup link would be issued and emailed. Nothing was written.');
        return EXIT.OK;
      }
      const setup = await resendSetupLink(user.id, user.company.id, options.adminEmail, deps.appUrl);
      io.out('A new setup link was issued; earlier links no longer work.');
      return deliverSetupLink(setup, io, deps);
    }

    if (options.resendSetupEmail) {
      throw new Refusal('--resend-setup-email: no administrator with this email exists yet. Nothing was changed.');
    }
    if (existing.company) {
      throw new Refusal('A company with this name already exists. Nothing was changed.');
    }
    const companies = await prisma.company.count();
    if (companies > 0 && !options.allowExistingCompanies) {
      throw new Refusal(existingCompaniesMessage(companies));
    }

    // A production administrator must be able to receive a working link.
    refuseUnusableSetupLink(deps);

    if (options.dryRun) {
      io.out(
        `Dry run: would create company "${options.companyName}" (${slug}, ${options.currency}) and ` +
        `administrator ${options.adminEmail}, then email a setup link. Nothing was written.`,
      );
      return EXIT.OK;
    }

    const created = await createCompanyAndAdmin(options, slug, deps.appUrl);
    io.out(`Created company ${created.company.id} (${created.company.slug}) and administrator ${created.admin.id}.`);
    io.out('The administrator chooses their own password through the setup link. Next: they sign in and create the project and site.');
    return deliverSetupLink(created.link, io, deps);
  } catch (err) {
    if (err instanceof Refusal) {
      io.err(`Refused: ${err.message}`);
      return err.exitCode;
    }
    // A concurrent run created the same company or account first.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      io.err('Refused: the company or the account was created by another run at the same time. Run again to check.');
      return EXIT.REFUSED;
    }
    throw err;
  }
}

/* istanbul ignore next -- process entry point */
if (require.main === module) {
  const io: CliIo = { out: (l) => console.log(l), err: (l) => console.error(l) };
  runCreateFirstCompany(process.argv.slice(2), io)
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
