/**
 * Operator command that creates a company and its first company_admin
 * (src/scripts/create-first-company.ts).
 *
 *  - creates exactly one company and one administrator, who chooses their own
 *    password through the existing one-time setup link;
 *  - running it again with the same details changes nothing;
 *  - --resend-setup-email is refused while the company is suspended, also
 *    when the suspension commits while the command waits for it;
 *  - refuses when another company exists unless explicitly allowed;
 *  - refuses NODE_ENV=production without --confirm-production, and without
 *    working email settings;
 *  - shows the target database and changes nothing until it is confirmed;
 *  - never prints the setup link, a token or a password.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { env } from '../src/utils/env';
import { emailService } from '../src/services/email.service';
import { setCompanyActive } from '../src/services/company.service';
import { clearDatabase, createTestCompany } from './helpers/fixtures';
import {
  CliDeps,
  describeDatabase,
  EXIT,
  parseArgs,
  runCreateFirstCompany,
  SETUP_LINK_EXPIRES_MINUTES,
  smtpFailure,
} from '../src/scripts/create-first-company';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
});

afterEach(() => jest.restoreAllMocks());

const ARGS = [
  '--company-name', 'Pilot Builders Ltd',
  '--currency', 'KES',
  '--country', 'Kenya',
  '--timezone', 'Africa/Nairobi',
  '--admin-email', 'admin@pilot.test',
  '--admin-first-name', 'Ada',
  '--admin-last-name', 'Admin',
];

const TARGET = 'db.pilot.test:6543/pilot_db';
const DB_PASSWORD = 'pw-must-not-be-shown';
const databaseUrl = (() => {
  const u = new URL('postgresql://db.pilot.test:6543/pilot_db?schema=public');
  u.username = 'pilot_owner';
  u.password = DB_PASSWORD;
  return u.toString();
})();

/** Replaces one flag's value in ARGS. */
function argsWith(flag: string, value: string): string[] {
  const out = [...ARGS];
  out[out.indexOf(flag) + 1] = value;
  return out;
}

interface Run {
  code:  number;
  lines: string[];
  /** Everything printed: the command's own output plus anything sent to console. */
  text:  string;
  sent:  { to: string; link: string }[];
}

/** Runs the command with the target database confirmed. */
async function run(argv: string[], overrides: Partial<CliDeps> = {}): Promise<Run> {
  return runRaw([...argv, '--confirm-database', TARGET], overrides);
}

async function runRaw(argv: string[], overrides: Partial<CliDeps> = {}): Promise<Run> {
  const lines: string[] = [];
  const consoleLines: string[] = [];
  const record = (...a: unknown[]) => { consoleLines.push(a.map(String).join(' ')); };
  jest.spyOn(console, 'log').mockImplementation(record);
  jest.spyOn(console, 'warn').mockImplementation(record);
  jest.spyOn(console, 'error').mockImplementation(record);
  const sent: { to: string; link: string }[] = [];
  const deps: Partial<CliDeps> = {
    isProduction:   false,
    smtpConfigured: true,
    appUrl:         'https://app.pilot.test',
    databaseUrl,
    sendSetupEmail: async (to, link) => { sent.push({ to, link }); return true; },
    ...overrides,
  };
  const code = await runCreateFirstCompany(argv, { out: (l) => lines.push(l), err: (l) => lines.push(l) }, deps);
  jest.restoreAllMocks();
  return { code, lines, text: [...lines, ...consoleLines].join('\n'), sent };
}

const tokenOf = (link: string) => new URL(link).searchParams.get('token')!;

/** Whether another connection waits for a lock within timeoutMs. */
async function lockWaitSeen(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
    `;
    if (rows.length > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function counts() {
  return {
    companies: await prisma.company.count(),
    users:     await prisma.user.count(),
    tokens:    await prisma.passwordResetToken.count(),
    audits:    await prisma.auditLog.count(),
  };
}

/** No run of hex long enough to be a token or the generated password. */
function expectNoSecrets(r: Run) {
  expect(r.text).not.toMatch(/[0-9a-f]{32,}/i);
  expect(r.text).not.toContain('token=');
  expect(r.text).not.toContain(DB_PASSWORD);
  expect(r.text).not.toContain('pilot_owner');
  for (const { link } of r.sent) expect(r.text).not.toContain(tokenOf(link));
}

describe('first run', () => {
  it('creates one company and one company_admin with a setup link, and prints no secret', async () => {
    const r = await run(ARGS);
    expect(r.code).toBe(EXIT.OK);
    expectNoSecrets(r);

    const companies = await prisma.company.findMany();
    expect(companies).toHaveLength(1);
    expect(companies[0]).toMatchObject({
      name: 'Pilot Builders Ltd', slug: 'pilot-builders-ltd', currency: 'KES', country: 'Kenya', timezone: 'Africa/Nairobi',
    });
    const users = await prisma.user.findMany();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      email: 'admin@pilot.test', firstName: 'Ada', lastName: 'Admin', role: 'company_admin',
      canViewFinance: true, isActive: true, lastLoginAt: null, companyId: companies[0]!.id,
    });
    expect(await prisma.project.count()).toBe(0);

    const tokens = await prisma.passwordResetToken.findMany();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.usedAt).toBeNull();
    const minutes = (tokens[0]!.expiresAt.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(SETUP_LINK_EXPIRES_MINUTES - 2);
    expect(minutes).toBeLessThanOrEqual(SETUP_LINK_EXPIRES_MINUTES);

    const audit = await prisma.auditLog.findMany();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'create', entityType: 'company', entityId: companies[0]!.id, companyId: companies[0]!.id });
    expect(audit[0]!.changesAfter).toMatchObject({ adminEmail: 'admin@pilot.test', source: 'create-first-company' });

    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.to).toBe('admin@pilot.test');
    expect(r.sent[0]!.link.startsWith('https://app.pilot.test/reset-password?token=')).toBe(true);
    expect(r.text).toContain(companies[0]!.id);
    expect(r.text).toContain('Setup email sent to admin@pilot.test');
  });

  it('the administrator completes setup through the emailed link and signs in', async () => {
    const r = await run(ARGS);
    expect(r.code).toBe(EXIT.OK);
    const reset = await app.inject({
      method: 'POST', url: '/api/v1/auth/reset-password',
      payload: { token: tokenOf(r.sent[0]!.link), password: 'ChosenPass1!' },
    });
    expect(reset.statusCode).toBe(200);
    const login = await app.inject({
      method: 'POST', url: '/api/v1/auth/login',
      payload: { email: 'admin@pilot.test', password: 'ChosenPass1!' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user).toMatchObject({ role: 'company_admin', currency: 'KES', canViewFinance: true });
  });
});

describe('running it again', () => {
  it('with the same details changes nothing and sends nothing', async () => {
    expect((await run(ARGS)).code).toBe(EXIT.OK);
    const before = await counts();
    const again = await run(ARGS);
    expect(again.code).toBe(EXIT.OK);
    expect(again.text).toContain('Nothing was changed');
    expect(again.sent).toHaveLength(0);
    expect(await counts()).toEqual(before);
  });

  it('with different company settings refuses and names the difference', async () => {
    expect((await run(ARGS)).code).toBe(EXIT.OK);
    const before = await counts();
    const r = await run(argsWith('--currency', 'USD'));
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.text).toContain('--currency');
    expect(await counts()).toEqual(before);
    expect((await prisma.company.findFirstOrThrow()).currency).toBe('KES');
  });

  it('--resend-setup-email issues a new link and the previous one stops working', async () => {
    const first = await run(ARGS);
    const resent = await run([...ARGS, '--resend-setup-email']);
    expect(resent.code).toBe(EXIT.OK);
    expectNoSecrets(resent);
    expect(resent.sent).toHaveLength(1);
    expect(tokenOf(resent.sent[0]!.link)).not.toBe(tokenOf(first.sent[0]!.link));
    expect(await prisma.company.count()).toBe(1);
    expect(await prisma.passwordResetToken.count({ where: { usedAt: null } })).toBe(1);

    const old = await app.inject({
      method: 'POST', url: '/api/v1/auth/reset-password',
      payload: { token: tokenOf(first.sent[0]!.link), password: 'ChosenPass1!' },
    });
    expect(old.statusCode).toBe(401);
    const fresh = await app.inject({
      method: 'POST', url: '/api/v1/auth/reset-password',
      payload: { token: tokenOf(resent.sent[0]!.link), password: 'ChosenPass1!' },
    });
    expect(fresh.statusCode).toBe(200);
  });

  it('--resend-setup-email is refused once the administrator has set a password', async () => {
    const first = await run(ARGS);
    await app.inject({
      method: 'POST', url: '/api/v1/auth/reset-password',
      payload: { token: tokenOf(first.sent[0]!.link), password: 'ChosenPass1!' },
    });
    const before = await prisma.passwordResetToken.count();
    const r = await run([...ARGS, '--resend-setup-email']);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.sent).toHaveLength(0);
    expect(await prisma.passwordResetToken.count()).toBe(before);
  });

  it('--resend-setup-email waits for a re-issue in progress, so only one link stays valid', async () => {
    await run(ARGS);
    const user = await prisma.user.findFirstOrThrow();
    let resend: Promise<Run> | undefined;
    // Stands in for the API's re-issue: it holds the user row and commits its own new token.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      resend = run([...ARGS, '--resend-setup-email']);
      await new Promise((r) => setTimeout(r, 1500));
      await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
      await tx.passwordResetToken.create({
        data: { userId: user.id, tokenHash: 'other-reissue', expiresAt: new Date(Date.now() + 3_600_000) },
      });
    });
    expect((await resend!).code).toBe(EXIT.OK);
    const live = await prisma.passwordResetToken.findMany({ where: { usedAt: null } });
    expect(live).toHaveLength(1);
    expect(live[0]!.tokenHash).not.toBe('other-reissue');
  });

  it('--resend-setup-email is refused while the company is suspended, also as a dry run, and changes nothing', async () => {
    await run(ARGS);
    const company = await prisma.company.findFirstOrThrow();
    await setCompanyActive(company.id, false, 'Suspended before a resend');
    const before = await counts();
    for (const extra of [[], ['--dry-run']]) {
      const r = await run([...ARGS, '--resend-setup-email', ...extra]);
      expect(r.code).toBe(EXIT.REFUSED);
      expect(r.text).toContain('Refused: The company is suspended: no link was sent.');
      expect(r.sent).toHaveLength(0);
    }
    expect(await counts()).toEqual(before);
  });

  it('--resend-setup-email that waits for a suspension in progress is refused, and issues no link', async () => {
    await run(ARGS);
    const company = await prisma.company.findFirstOrThrow();
    const before = await prisma.passwordResetToken.count();
    let resend: Promise<Run> | undefined;
    let waited = false;
    // Stands in for a suspension in progress: it holds the company's row and commits it suspended.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE companies SET "isActive" = false WHERE id = ${company.id}`;
      resend = run([...ARGS, '--resend-setup-email']);
      waited = await lockWaitSeen(3_000);
    }, { timeout: 15_000 });
    const r = await resend!;
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.text).toContain('Refused: The company is suspended: no link was sent.');
    expect(r.sent).toHaveLength(0);
    expect(await prisma.passwordResetToken.count()).toBe(before);
    // Refused under the company's lock: the command waited for it.
    expect(waited).toBe(true);
  });

  it('in production, --resend-setup-email without an https APP_URL is refused and the current link keeps working', async () => {
    const first = await run(ARGS);
    const before = await counts();
    for (const extra of [[], ['--dry-run']]) {
      const r = await run([...ARGS, '--resend-setup-email', '--confirm-production', ...extra], {
        isProduction: true, appUrl: 'http://app.pilot.test',
      });
      expect(r.code).toBe(EXIT.REFUSED);
      expect(r.text).toContain('APP_URL is not an https URL');
      expect(r.sent).toHaveLength(0);
    }
    expect(await counts()).toEqual(before);
    const reset = await app.inject({
      method: 'POST', url: '/api/v1/auth/reset-password',
      payload: { token: tokenOf(first.sent[0]!.link), password: 'ChosenPass1!' },
    });
    expect(reset.statusCode).toBe(200);
  });

  it('--resend-setup-email is refused while SMTP is not configured, and keeps the current link', async () => {
    await run(ARGS);
    const r = await run([...ARGS, '--resend-setup-email'], { smtpConfigured: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(await prisma.passwordResetToken.count({ where: { usedAt: null } })).toBe(1);
  });
});

describe('refusals', () => {
  it('refuses when another company already exists, unless explicitly allowed', async () => {
    await createTestCompany(app, 'existing');
    const before = await counts();
    const r = await run(ARGS);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.text).toContain('already exists');
    expect(r.text).toContain('--allow-existing-companies');
    expect(r.sent).toHaveLength(0);
    expect(await counts()).toEqual(before);

    const allowed = await run([...ARGS, '--allow-existing-companies']);
    expect(allowed.code).toBe(EXIT.OK);
    expect(await prisma.company.count()).toBe(before.companies + 1);
  });

  it('refuses an email that already belongs to another account', async () => {
    const { admin } = await createTestCompany(app, 'other');
    const before = await counts();
    const r = await run([...argsWith('--admin-email', admin.email), '--allow-existing-companies']);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(await counts()).toEqual(before);
  });

  it('refuses a company name that is already taken', async () => {
    await run(ARGS);
    const before = await counts();
    const r = await run([...argsWith('--admin-email', 'second@pilot.test'), '--allow-existing-companies']);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.text).toContain('A company with this name already exists');
    expect(await counts()).toEqual(before);
  });

  it('two runs at the same time create only one company', async () => {
    const results = await Promise.all([
      run(ARGS),
      run([...argsWith('--company-name', 'Other Builders Ltd').map((a) => (a === 'admin@pilot.test' ? 'other@pilot.test' : a))]),
    ]);
    expect(results.map((r) => r.code).sort()).toEqual([EXIT.OK, EXIT.REFUSED]);
    expect(await prisma.company.count()).toBe(1);
    expect(await prisma.user.count()).toBe(1);
  });
});

describe('production', () => {
  const prod = { isProduction: true, smtpConfigured: true, appUrl: 'https://app.pilot.test' };

  it('refuses without --confirm-production and writes nothing', async () => {
    const r = await run(ARGS, prod);
    expect(r.code).toBe(EXIT.USAGE);
    expect(r.text).toContain('--confirm-production');
    expect(r.sent).toHaveLength(0);
    expect(await counts()).toEqual({ companies: 0, users: 0, tokens: 0, audits: 0 });
  });

  it('refuses when SMTP is not configured or APP_URL is not https', async () => {
    for (const overrides of [{ smtpConfigured: false }, { appUrl: 'http://app.pilot.test' }]) {
      const r = await run([...ARGS, '--confirm-production'], { ...prod, ...overrides });
      expect(r.code).toBe(EXIT.REFUSED);
      expect(await prisma.company.count()).toBe(0);
    }
  });

  it('runs with --confirm-production and working email settings', async () => {
    const r = await run([...ARGS, '--confirm-production'], prod);
    expect(r.code).toBe(EXIT.OK);
    expectNoSecrets(r);
    expect(await prisma.company.count()).toBe(1);
    expect(r.sent).toHaveLength(1);
  });
});

describe('target database', () => {
  const NOTHING = { companies: 0, users: 0, tokens: 0, audits: 0 };

  it.each([
    ['not confirmed', []],
    ['confirmed with another name', ['--confirm-database', 'db.pilot.test:6543/other_db']],
    ['confirmed without the host', ['--confirm-database', 'pilot_db']],
  ])('%s: shows host, port and name only, and writes nothing', async (_label, extra) => {
    const r = await runRaw([...ARGS, ...extra]);
    expect(r.code).toBe(EXIT.USAGE);
    expect(r.text).toContain(`Target database: ${TARGET}`);
    expectNoSecrets(r);
    expect(r.sent).toHaveLength(0);
    expect(await counts()).toEqual(NOTHING);
  });

  it('a dry run needs no confirmation and shows the target', async () => {
    const r = await runRaw([...ARGS, '--dry-run']);
    expect(r.code).toBe(EXIT.OK);
    expect(r.text).toContain(`Target database: ${TARGET}`);
    expectNoSecrets(r);
    expect(await counts()).toEqual(NOTHING);
  });

  it('describes a connection string without its credentials', () => {
    expect(describeDatabase(databaseUrl)).toBe(TARGET);
    expect(describeDatabase('postgresql://localhost/plain')).toBe('localhost:5432/plain');
    expect(describeDatabase('postgresql://localhost')).toBeNull();
    expect(describeDatabase('not a url')).toBeNull();
  });
});

describe('dry run', () => {
  it('checks everything and writes nothing', async () => {
    const r = await run([...ARGS, '--dry-run']);
    expect(r.code).toBe(EXIT.OK);
    expect(r.text).toContain('Dry run');
    expect(r.sent).toHaveLength(0);
    expect(await counts()).toEqual({ companies: 0, users: 0, tokens: 0, audits: 0 });
  });
});

describe('email delivery', () => {
  it('without SMTP outside production: creates the account, sends nothing and says what to do', async () => {
    let calls = 0;
    const r = await run(ARGS, { smtpConfigured: false, sendSetupEmail: async () => { calls += 1; return true; } });
    expect(r.code).toBe(EXIT.OK);
    expect(calls).toBe(0);
    expect(r.text).toContain('no setup email was sent');
    expect(r.text).toContain('--resend-setup-email');
    expectNoSecrets(r);
    expect(await prisma.user.count()).toBe(1);
  });

  it('a real delivery failure keeps the account, exits 3 and names the failure category', async () => {
    // The real email service, pointed at a local port where nothing listens.
    const saved = { host: env.SMTP_HOST, port: env.SMTP_PORT };
    let link = '';
    try {
      env.SMTP_HOST = '127.0.0.1';
      env.SMTP_PORT = 9;
      const r = await run(ARGS, {
        sendSetupEmail: (to, l) => { link = l; return emailService.sendAccountSetupEmail(to, l); },
      });
      expect(r.code).toBe(EXIT.EMAIL_FAILED);
      expect(r.text).toMatch(/E[A-Z]+: could not connect to the SMTP server/);
      expectNoSecrets(r);
      expect(r.text).not.toContain(tokenOf(link));
      expect(await prisma.user.count()).toBe(1);
    } finally {
      env.SMTP_HOST = saved.host;
      env.SMTP_PORT = saved.port;
    }
  });

  it('an unrecognised failure never repeats the error text', async () => {
    let link = '';
    const r = await run(ARGS, {
      sendSetupEmail: async (_to, l) => { link = l; throw new Error(`smtp said: ${l}`); },
    });
    expect(r.code).toBe(EXIT.EMAIL_FAILED);
    expect(r.text).toContain('unknown cause');
    expectNoSecrets(r);
    expect(r.text).not.toContain(tokenOf(link));
    expect(smtpFailure(new Error('x (code: EAUTH)'))).toContain('refused the sign-in');
    expect(smtpFailure(new Error('x (code: SECRETVALUE)'))).not.toContain('SECRETVALUE');
  });
});

describe('arguments', () => {
  it('parses a complete command line', () => {
    const parsed = parseArgs([...ARGS, '--dry-run']);
    expect(parsed).toEqual({
      options: {
        companyName: 'Pilot Builders Ltd', currency: 'KES', country: 'Kenya', timezone: 'Africa/Nairobi',
        adminEmail: 'admin@pilot.test', adminFirstName: 'Ada', adminLastName: 'Admin',
        dryRun: true, resendSetupEmail: false, allowExistingCompanies: false, confirmProduction: false,
      },
    });
  });

  it.each([
    ['a missing required flag', ARGS.slice(2), '--company-name is required'],
    ['a lower-case currency', argsWith('--currency', 'kes'), '--currency'],
    ['an email with capitals', argsWith('--admin-email', 'Admin@pilot.test'), 'lower case'],
    ['an unknown time zone', argsWith('--timezone', 'Mars/Olympus'), '--timezone'],
    ['an unknown flag', [...ARGS, '--force'], 'unknown argument: --force'],
    ['a word that is not a flag', [...ARGS, 'toString'], 'unknown argument'],
    ['a repeated flag', [...ARGS, '--currency', 'USD'], 'more than once'],
    ['a flag without its value', [...ARGS.slice(0, -1)], '--admin-last-name needs a value'],
  ])('rejects %s with exit 2 and writes nothing', async (_label, argv, message) => {
    const r = await run(argv);
    expect(r.code).toBe(EXIT.USAGE);
    expect(r.text).toContain(message);
    expect(await prisma.company.count()).toBe(0);
  });
});
