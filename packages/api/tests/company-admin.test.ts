/**
 * Operator commercial administration (scripts/company-admin.ts): list,
 * subscription, suspend / reactivate, invite another company admin.
 * Same safety rules as create-first-company: the target database is shown
 * and must be confirmed, production needs --confirm-production, every change
 * writes an audit row naming the operator, and nothing secret is printed.
 * Needs the company_subscriptions migration (CI migrates its own database).
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { EXIT, runCompanyAdmin } from '../src/scripts/company-admin';
import { clearDatabase, createTestCompany } from './helpers/fixtures';

let app: FastifyInstance;
const TARGET = 'db.ops.test:5432/ops_db';
const sent: Array<{ to: string; link: string }> = [];
const deps = (o: object = {}) => ({
  isProduction: false, smtpConfigured: true, appUrl: 'https://app.example.test',
  databaseUrl: 'postgresql://u:not-shown@db.ops.test:5432/ops_db',
  sendSetupEmail: async (to: string, link: string) => { sent.push({ to, link }); return true; },
  deleteFile: async () => undefined,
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
    const args = ['subscription', '--company', 'ops-safe', '--plan', 'Standard', '--status', 'active'];
    const unconfirmed = await cli(args, {}, false);
    expect(unconfirmed.code).toBe(EXIT.USAGE);
    expect(unconfirmed.text).toContain(`Target database: ${TARGET}`);
    expect(unconfirmed.text).not.toContain('not-shown');
    expect((await cli(args, { isProduction: true })).code).toBe(EXIT.USAGE);
    expect((await cli([...args, '--confirm-production'], { isProduction: true })).code).toBe(EXIT.OK);
    expect((await cli(['subscription', '--company', 'ops-safe', '--plan', 'x', '--status', 'active'].slice(0, 5))).code).toBe(EXIT.USAGE);
    expect(company.id).toBeTruthy();
  });

  it('requires --operator for changes', async () => {
    await createTestCompany(app, 'ops-op');
    const lines: string[] = [];
    const code = await runCompanyAdmin(['suspend', '--company', 'ops-op', '--reason', 'x', '--confirm-database', TARGET],
      { out: (l) => lines.push(l), err: (l) => lines.push(l) }, deps());
    expect(code).toBe(EXIT.USAGE);
    expect(lines.join('\n')).toContain('--operator is required');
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
    expect(list.text).toMatch(/ops-sub\tactive\tStandard\tpast_due\t2027-01-31\t1\t/);
    expect(list.text).toMatch(/ops-other\tactive\t-\t-\t-\t1\t/);
    expect(list.text).toContain('2 companies.');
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
    expect(await prisma.user.count({ where: { companyId: company.id } })).toBe(2);
  });
});
