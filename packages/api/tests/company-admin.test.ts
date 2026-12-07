/**
 * Operator commercial administration (scripts/company-admin.ts): list,
 * subscription (with per-active-site pricing, recorded only), suspend /
 * reactivate, invite another company admin and send them a new setup link.
 * Same safety rules as create-first-company: the target database is shown
 * and must be confirmed, production needs --confirm-production, every change
 * writes an audit row naming the operator, and nothing secret is printed.
 * A deleted company (its tombstone) takes no subscription, reactivation or
 * administrator. Needs the company_subscriptions migrations (CI migrates its
 * own database).
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { EXIT, runCompanyAdmin } from '../src/scripts/company-admin';
import { clearDatabase, createTestCompany, createTestProject, createTestSite } from './helpers/fixtures';

let app: FastifyInstance;
const TARGET = 'db.ops.test:5432/ops_db';
const sent: Array<{ to: string; link: string }> = [];
const deps = (o: object = {}) => ({
  isProduction: false, smtpConfigured: true, appUrl: 'https://app.example.test',
  databaseUrl: 'postgresql://u:not-shown@db.ops.test:5432/ops_db',
  sendSetupEmail: async (to: string, link: string) => { sent.push({ to, link }); return true; },
  ...o,
});

async function cli(argv: string[], o: object = {}, confirm = true) {
  const lines: string[] = [];
  const code = await runCompanyAdmin(
    [...argv, '--operator', 'ops-test', ...(confirm ? ['--confirm-database', TARGET] : [])],
    { out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`) }, deps(o));
  return { code, text: lines.join('\n') };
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
  sent.length = 0;
});

describe('safety', () => {
  it('shows the target, needs it confirmed, and needs --confirm-production in production', async () => {
    const { company } = await createTestCompany(app, 'ops-safe');
    const written = async () => ({
      subscriptions: (await prisma.$queryRaw<Array<{ plan: string }>>`
        SELECT "plan" FROM "company_subscriptions" WHERE "companyId" = ${company.id}`).map((r) => r.plan),
      audits: await prisma.auditLog.count({ where: { companyId: company.id } }),
    });
    const args = ['subscription', '--company', 'ops-safe', '--plan', 'Standard', '--status', 'active'];
    const unconfirmed = await cli(args, {}, false);
    expect(unconfirmed.code).toBe(EXIT.USAGE);
    expect(unconfirmed.text).toContain(`Target database: ${TARGET}`);
    expect(unconfirmed.text).not.toContain('not-shown');
    expect((await cli(args, { isProduction: true })).code).toBe(EXIT.USAGE);
    expect((await cli(['subscription', '--company', 'ops-safe', '--plan', 'x', '--status', 'active'].slice(0, 5))).code).toBe(EXIT.USAGE);
    expect(await written()).toEqual({ subscriptions: [], audits: 0 });
    expect((await cli([...args, '--confirm-production'], { isProduction: true })).code).toBe(EXIT.OK);
    expect(await written()).toEqual({ subscriptions: ['Standard'], audits: 1 });
  });

  it('requires --operator for changes', async () => {
    await createTestCompany(app, 'ops-op');
    const lines: string[] = [];
    const code = await runCompanyAdmin(['suspend', '--company', 'ops-op', '--reason', 'x', '--confirm-database', TARGET],
      { out: (l) => lines.push(l), err: (l) => lines.push(l) }, deps());
    expect(code).toBe(EXIT.USAGE);
    expect(lines.join('\n')).toContain('--operator is required');
    const long = await runCompanyAdmin(['suspend', '--company', 'ops-op', '--reason', 'x', '--confirm-database', TARGET, '--operator', 'o'.repeat(201)],
      { out: (l) => lines.push(l), err: (l) => lines.push(l) }, deps());
    expect(long).toBe(EXIT.USAGE);
    expect(lines.join('\n')).toContain('--operator must be at most 200 characters');
    expect((await prisma.company.findUniqueOrThrow({ where: { slug: 'ops-op' } })).isActive).toBe(true);
  });
});

describe('subscription and list', () => {
  it('sets plan, status, dates and note, audits it, and lists it', async () => {
    const { company } = await createTestCompany(app, 'ops-sub');
    await createTestCompany(app, 'ops-other');

    const first = await cli(['subscription', '--company', 'ops-sub', '--plan', 'Trial', '--status', 'trial', '--trial-ends', '2026-12-31', '--note', 'Pilot customer']);
    expect(first.code).toBe(EXIT.OK);
    const second = await cli(['subscription', '--company', 'ops-sub', '--plan', 'Standard', '--status', 'past_due', '--period-ends', '2027-01-31']);
    expect(second.code).toBe(EXIT.OK);
    expect(second.text).toContain('Cleared because left out: --trial-ends, --note.');

    const [row] = await prisma.$queryRaw<Array<{ plan: string; status: string; periodEndsOn: Date; trialEndsOn: Date | null }>>`
      SELECT "plan", "status"::text AS "status", "periodEndsOn", "trialEndsOn" FROM "company_subscriptions" WHERE "companyId" = ${company.id}`;
    expect(row).toMatchObject({ plan: 'Standard', status: 'past_due', trialEndsOn: null });
    expect(row!.periodEndsOn.toISOString().slice(0, 10)).toBe('2027-01-31');

    const audits = await prisma.auditLog.findMany({ where: { companyId: company.id, entityType: 'company_subscription' }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => a.action)).toEqual(['create', 'update']);
    expect(audits[1]!.changesBefore).toMatchObject({ plan: 'Trial', status: 'trial', note: 'Pilot customer' });
    expect(audits[1]!.changesAfter).toMatchObject({ plan: 'Standard', status: 'past_due', operator: 'ops-test' });

    const list = await cli(['list'], {}, false);
    expect(list.code).toBe(EXIT.OK);
    // slug, status, plan, subscription, period ends, pricing, active sites, price per site, currency, active sites now, users
    expect(list.text).toMatch(/ops-sub\tactive\tStandard\tpast_due\t2027-01-31\t-\t-\t-\t-\t0\t1\t/);
    expect(list.text).toMatch(/ops-other\tactive\t-\t-\t-\t-\t-\t-\t-\t0\t1\t/);
    expect(list.text).toContain('2 companies.');
  });

  it('records per-active-site pricing as data, lists it next to the sites active now, and clears it when left out', async () => {
    const { company } = await createTestCompany(app, 'ops-price');
    const project = await createTestProject(company.id, 'Priced project');
    await createTestSite(company.id, project.id, 'Open site');
    const closed = await createTestSite(company.id, project.id, 'Closed site');
    await prisma.jobSite.update({ where: { id: closed.id }, data: { isActive: false } });
    const read = async () => (await prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT "pricingModel"::text AS "pricingModel", "activeSites", "pricePerSite"::text AS "pricePerSite", "currency"
      FROM "company_subscriptions" WHERE "companyId" = ${company.id}`)[0];

    const set = await cli(['subscription', '--company', 'ops-price', '--plan', 'Standard', '--status', 'active',
      '--active-sites', '3', '--price-per-site', '2500.5', '--currency', 'KES']);
    expect(set.code).toBe(EXIT.OK);
    expect(set.text).toContain('3 active sites at 2500.50 KES per site');
    expect(await read()).toEqual({ pricingModel: 'per_active_site', activeSites: 3, pricePerSite: '2500.50', currency: 'KES' });

    const list = await cli(['list'], {}, false);
    expect(list.text).toMatch(/ops-price\tactive\tStandard\tactive\t-\tper_active_site\t3\t2500\.50\tKES\t1\t1\t/);

    const again = await cli(['subscription', '--company', 'ops-price', '--plan', 'Standard', '--status', 'past_due']);
    expect(again.code).toBe(EXIT.OK);
    expect(again.text).toContain('no pricing recorded');
    expect(again.text).toContain('Cleared because left out: the pricing (--active-sites, --price-per-site, --currency).');
    expect(await read()).toEqual({ pricingModel: null, activeSites: null, pricePerSite: null, currency: null });

    const audits = await prisma.auditLog.findMany({ where: { companyId: company.id, entityType: 'company_subscription' }, orderBy: { createdAt: 'asc' } });
    const pricing = { pricingModel: 'per_active_site', activeSites: 3, pricePerSite: '2500.50', currency: 'KES' };
    expect(audits[0]!.changesAfter).toMatchObject({ ...pricing, operator: 'ops-test' });
    expect(audits[1]!.changesBefore).toMatchObject(pricing);
    expect(audits[1]!.changesAfter).toMatchObject({ pricingModel: null, activeSites: null, pricePerSite: null, currency: null });
  });

  it('refuses incomplete or malformed pricing, writing nothing', async () => {
    await createTestCompany(app, 'ops-price-bad');
    const base = ['subscription', '--company', 'ops-price-bad', '--plan', 'P', '--status', 'active'];
    const cases: Array<[string[], RegExp]> = [
      [['--active-sites', '3'], /--price-per-site is required for per-active-site pricing[\s\S]*--currency is required/],
      [['--price-per-site', '100', '--currency', 'KES'], /--active-sites is required for per-active-site pricing/],
      [['--active-sites', '3', '--price-per-site', '100', '--currency', 'KSH'], /--currency must be an ISO 4217 currency code/],
      [['--active-sites', '3', '--price-per-site', '100', '--currency', 'kes'], /--currency must be an ISO 4217 currency code/],
      [['--active-sites', '-1', '--price-per-site', '100', '--currency', 'KES'], /--active-sites must be a whole number/],
      [['--active-sites', '2.5', '--price-per-site', '100', '--currency', 'KES'], /--active-sites must be a whole number/],
      [['--active-sites', '3', '--price-per-site', '10.005', '--currency', 'KES'], /--price-per-site must be an amount with at most two decimals/],
      [['--active-sites', '3', '--price-per-site', '1,000', '--currency', 'KES'], /--price-per-site must be an amount/],
    ];
    for (const [extra, message] of cases) {
      const res = await cli([...base, ...extra]);
      expect([extra.join(' '), res.code]).toEqual([extra.join(' '), EXIT.USAGE]);
      expect(res.text).toMatch(message);
    }
    expect(await prisma.$queryRaw<unknown[]>`SELECT 1 FROM "company_subscriptions"`).toEqual([]);
  });

  it('refuses an unknown status, a bad date and an unknown company, changing nothing', async () => {
    await createTestCompany(app, 'ops-bad');
    for (const args of [
      ['--plan', 'P', '--status', 'paid'],
      ['--plan', 'P', '--status', 'active', '--period-ends', '2026-02-31'],
    ]) {
      expect((await cli(['subscription', '--company', 'ops-bad', ...args])).code).toBe(EXIT.USAGE);
    }
    expect((await cli(['subscription', '--company', 'nope', '--plan', 'P', '--status', 'active'])).code).toBe(EXIT.REFUSED);
    expect(await prisma.$queryRaw<unknown[]>`SELECT 1 FROM "company_subscriptions"`).toEqual([]);
  });
});

describe('suspend and reactivate', () => {
  it('changes the status once, audits it with the reason and operator, and says what is enforced', async () => {
    const { company } = await createTestCompany(app, 'ops-susp');
    const s = await cli(['suspend', '--company', 'ops-susp', '--reason', 'Unpaid since November']);
    expect(s.code).toBe(EXIT.OK);
    expect(s.text).toContain('ops-susp is now suspended.');
    expect(s.text).toContain('Warning: this build records the status only; signing in and API access are not yet blocked for a suspended company.');
    expect((await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).isActive).toBe(false);
    expect((await cli(['suspend', '--company', 'ops-susp', '--reason', 'again'])).text).toContain('already suspended');
    expect((await cli(['reactivate', '--company', 'ops-susp', '--reason', 'Paid'])).code).toBe(EXIT.OK);
    expect((await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).isActive).toBe(true);

    const audits = await prisma.auditLog.findMany({ where: { companyId: company.id, entityType: 'company' }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => (a.changesAfter as { event: string }).event)).toEqual(['company_suspended', 'company_reactivated']);
    expect(audits[0]!.changesAfter).toMatchObject({ reason: 'Unpaid since November', operator: 'ops-test' });
  });
});

describe('invite-admin', () => {
  it('adds a company admin who sets a password through the setup link; never prints the link', async () => {
    const { company } = await createTestCompany(app, 'ops-inv');
    const res = await cli(['invite-admin', '--company', 'ops-inv', '--email', 'second@ops.test', '--first-name', 'Sam', '--last-name', 'Second']);
    expect(res.code).toBe(EXIT.OK);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'second@ops.test' } });
    expect(user).toMatchObject({ companyId: company.id, role: 'company_admin', isActive: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('second@ops.test');
    expect(res.text).not.toContain(sent[0]!.link);
    expect(res.text).not.toMatch(/token=/);
    expect(await prisma.auditLog.count({ where: { companyId: company.id, entityId: user.id, action: 'create' } })).toBe(1);

    const again = await cli(['invite-admin', '--company', 'ops-inv', '--email', 'second@ops.test', '--first-name', 'S', '--last-name', 'S']);
    expect(again.code).toBe(EXIT.REFUSED);
    expect(again.text).toContain('To email a new setup link, run the same command with --resend-setup-email.');
    expect(await prisma.user.count({ where: { companyId: company.id } })).toBe(2);
  });

  it('when the email fails, the advised --resend-setup-email sends a new link and the earlier one stops working', async () => {
    const { company } = await createTestCompany(app, 'ops-resend');
    const args = ['invite-admin', '--company', 'ops-resend', '--email', 'late@ops.test', '--first-name', 'Lee', '--last-name', 'Late'];
    const failedLinks: string[] = [];
    const smtpDown = { sendSetupEmail: async (_to: string, link: string) => { failedLinks.push(link); throw new Error('Email could not be sent (code: ECONNECTION)'); } };

    const first = await cli(args, smtpDown);
    expect(first.code).toBe(EXIT.EMAIL_FAILED);
    expect(first.text).toContain('Fix SMTP, then run this command again with --resend-setup-email.');
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'late@ops.test' } });
    expect(user).toMatchObject({ companyId: company.id, role: 'company_admin' });

    const resent = await cli([...args, '--resend-setup-email']);
    expect(resent.code).toBe(EXIT.OK);
    expect(resent.text).toContain('A new setup link was issued; earlier links no longer work.');
    expect(resent.text).toContain('Setup email sent to late@ops.test.');
    expect(sent).toHaveLength(1);
    expect(resent.text).not.toContain(sent[0]!.link);
    expect(resent.text).not.toMatch(/token=/);
    const tokens = await prisma.passwordResetToken.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
    expect(tokens.map((t) => t.usedAt === null)).toEqual([false, true]);
    expect(await prisma.auditLog.findFirst({
      where: { entityId: user.id, changesAfter: { path: ['event'], equals: 'setup_link_reissued' } },
    })).toMatchObject({ companyId: company.id, changesAfter: { operator: 'ops-test', source: 'company-admin', setupTokensInvalidated: 1 } });

    // Through the API: the earlier link is refused, the new one sets the password.
    const reset = (link: string) => app.inject({
      method: 'POST', url: '/api/v1/auth/reset-password',
      payload: { token: new URL(link).searchParams.get('token'), password: 'NewPass1!' },
    });
    expect((await reset(failedLinks[0]!)).statusCode).toBe(401);
    expect((await reset(sent[0]!.link)).statusCode).toBe(200);

    // Once the password is set, no new link.
    const late = await cli([...args, '--resend-setup-email']);
    expect(late.code).toBe(EXIT.REFUSED);
    expect(late.text).toContain('already set a password');
    expect(sent).toHaveLength(1);
  });

  it('--resend-setup-email refuses someone who is not an administrator of the company, and without SMTP', async () => {
    const { company } = await createTestCompany(app, 'ops-rs');
    await createTestCompany(app, 'ops-rs-other');
    const resend = (email: string, o: object = {}) =>
      cli(['invite-admin', '--company', 'ops-rs', '--email', email, '--first-name', 'A', '--last-name', 'B', '--resend-setup-email'], o);
    for (const email of ['nobody@ops.test', 'admin-ops-rs-other@test.com']) {
      const res = await resend(email);
      expect([email, res.code]).toEqual([email, EXIT.REFUSED]);
      expect(res.text).toContain('has no administrator with this email');
    }
    const noSmtp = await resend('admin-ops-rs@test.com', { smtpConfigured: false });
    expect(noSmtp.code).toBe(EXIT.REFUSED);
    expect(noSmtp.text).toContain('SMTP is not configured');
    expect(await prisma.passwordResetToken.count()).toBe(0);
    expect(sent).toHaveLength(0);
    expect(await prisma.user.count({ where: { companyId: company.id } })).toBe(1);
  });
});

describe('a deleted company (tombstone)', () => {
  it('takes no subscription, reactivation or administrator', async () => {
    const { company } = await createTestCompany(app, 'ops-tomb');
    const tomb = `deleted-${company.id}`;
    await prisma.company.update({ where: { id: company.id }, data: { slug: tomb, name: 'Deleted company', isActive: false } });
    const before = await prisma.auditLog.count({ where: { companyId: company.id } });
    for (const args of [
      ['subscription', '--company', tomb, '--plan', 'Standard', '--status', 'active'],
      ['reactivate', '--company', tomb, '--reason', 'Paid again'],
      ['invite-admin', '--company', tomb, '--email', 'back@ops.test', '--first-name', 'B', '--last-name', 'B'],
      ['invite-admin', '--company', tomb, '--email', 'admin-ops-tomb@test.com', '--first-name', 'B', '--last-name', 'B', '--resend-setup-email'],
    ]) {
      const res = await cli(args);
      expect([args[0], res.code]).toEqual([args[0], EXIT.REFUSED]);
      expect(res.text).toContain(`${tomb} is a deleted company`);
    }
    expect(await prisma.company.findUniqueOrThrow({ where: { id: company.id } })).toMatchObject({ isActive: false, slug: tomb });
    expect(await prisma.auditLog.count({ where: { companyId: company.id } })).toBe(before);
    expect(await prisma.user.count({ where: { email: 'back@ops.test' } })).toBe(0);
    expect(sent).toHaveLength(0);
  });
});
