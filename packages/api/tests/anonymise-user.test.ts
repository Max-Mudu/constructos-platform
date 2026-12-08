/**
 * One person's data (scripts/company-admin.ts anonymise-user, docs/COMPANY-DATA.md
 * section 5): the operator anonymises one user of a company at the person's
 * request. Their name, email address and phone are replaced, they can no
 * longer sign in, and their sessions, setup and reset links and push devices
 * are deleted; every record that names them stays unchanged. Only a user of
 * the named company is changed; the company's only active administrator is
 * refused (also when another one is deactivated while the command waits); a
 * dry run writes nothing; one audit row records it without personal data, and
 * the output holds counts only. Same safety rules as the other commands.
 */
import { FastifyInstance } from 'fastify';
import { createHash } from 'crypto';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { EXIT, runCompanyAdmin } from '../src/scripts/company-admin';
import {
  assignUserToProject, clearDatabase, createTestAttendanceRecord, createTestCompany, createTestDelivery, createTestInvoice,
  createTestLabourEntry, createTestProject, createTestSite, createTestUser, createTestWorker,
} from './helpers/fixtures';

let app: FastifyInstance;
const TARGET = 'db.ops.test:5432/ops_db';
const deps = (o: object = {}) => ({
  isProduction: false, smtpConfigured: true, appUrl: 'https://app.example.test',
  databaseUrl: 'postgresql://u:not-shown@db.ops.test:5432/ops_db',
  sendSetupEmail: async () => true,
  ...o,
});

async function cli(argv: string[], o: object = {}, confirm = true) {
  const lines: string[] = [];
  const code = await runCompanyAdmin(
    [...argv, '--operator', 'ops-test', ...(confirm ? ['--confirm-database', TARGET] : [])],
    { out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`) }, deps(o));
  return { code, text: lines.join('\n') };
}

const anonymise = (slug: string, email: string, extra: string[] = []) =>
  ['anonymise-user', '--company', slug, '--email', email, '--confirm-anonymise', email, ...extra];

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

/** Every row the command could touch, and every row that names a user. */
async function everything() {
  const byId = { orderBy: { id: 'asc' as const } };
  return {
    users:          await prisma.user.findMany(byId),
    refreshTokens:  await prisma.refreshToken.findMany(byId),
    resetTokens:    await prisma.passwordResetToken.findMany(byId),
    pushTokens:     await prisma.pushToken.findMany(byId),
    ...await namingRecords(),
  };
}

/** Rows that name users and must survive an anonymisation unchanged. */
async function namingRecords() {
  const byId = { orderBy: { id: 'asc' as const } };
  return {
    auditLogs:      await prisma.auditLog.findMany(byId),
    attendance:     await prisma.attendanceRecord.findMany(byId),
    labour:         await prisma.labourEntry.findMany(byId),
    deliveries:     await prisma.deliveryRecord.findMany(byId),
    invoices:       await prisma.invoice.findMany(byId),
    projectMembers: await prisma.projectMember.findMany(byId),
    workers:        await prisma.worker.findMany(byId),
  };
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
});

/**
 * Company anon-co (two active administrators, a project manager and the site
 * supervisor who asks for deletion, with records, a session, a setup link and
 * a push device), and anon-other, which has a user whose address differs from
 * the supervisor's only in capitals.
 */
async function world() {
  const { company, admin } = await createTestCompany(app, 'anon-co');
  const secondAdmin = await createTestUser(app, company.id, 'company_admin', 'anon-second');
  const manager = await createTestUser(app, company.id, 'project_manager', 'anon-pm');
  const person = await createTestUser(app, company.id, 'site_supervisor', 'anon-sup');
  await prisma.user.update({ where: { id: person.id }, data: { firstName: 'Patience', lastName: 'Wanjiku', phone: '+254700111222' } });
  const project = await createTestProject(company.id);
  const site = await createTestSite(company.id, project.id);
  await assignUserToProject(company.id, project.id, person.id, site.id);
  const worker = await createTestWorker(company.id);
  await createTestAttendanceRecord(company.id, project.id, site.id, worker.id, person.id);
  await createTestLabourEntry(company.id, project.id, site.id, worker.id, person.id);
  await createTestDelivery(company.id, project.id, site.id, person.id);
  await createTestInvoice(company.id, project.id, { createdById: person.id });
  await prisma.pushToken.create({ data: { userId: person.id, companyId: company.id, token: 'ExponentPushToken[anon-sup]', platform: 'android' } });
  await prisma.passwordResetToken.create({
    data: { userId: person.id, tokenHash: createHash('sha256').update('anon-sup-link').digest('hex'), expiresAt: new Date(Date.now() + 3_600_000) },
  });

  const other = await createTestCompany(app, 'anon-other');
  const twin = await prisma.user.create({
    data: {
      companyId: other.company.id, email: person.email.toUpperCase(), passwordHash: 'not-a-real-hash',
      firstName: 'Twin', lastName: 'Elsewhere', phone: '+254700333444', role: 'site_supervisor',
    },
  });
  return { company, admin, secondAdmin, manager, person, other, twin };
}

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'TestPass1' } });
  const cookie = String(res.headers['set-cookie'] ?? '');
  return { status: res.statusCode, accessToken: res.json().accessToken as string | undefined, refreshToken: cookie.split('refreshToken=')[1]?.split(';')[0] };
}

describe('anonymise-user', () => {
  it('a dry run writes nothing and shows counts only', async () => {
    const { person } = await world();
    const session = await signIn(person.email);
    expect(session.status).toBe(200);
    const before = await everything();

    const res = await cli(anonymise('anon-co', person.email, ['--dry-run']), {}, false);
    expect(res.code).toBe(EXIT.OK);
    expect(res.text).toContain(
      'Dry run: would anonymise one site_supervisor account of anon-co (active): its name, email address and phone replaced, ' +
      'so it can no longer sign in, and 1 session record (1 open), 1 setup or password-reset link and 1 push device deleted. ' +
      'Every record that names it is kept. Nothing was written.');
    expect(await everything()).toEqual(before);
    for (const personal of [person.email, person.id, 'Patience', 'Wanjiku', '254700111222']) expect(res.text).not.toContain(personal);
  });

  it('anonymises only that user, ends their sessions, and keeps every record that names them', async () => {
    const { company, admin, secondAdmin, manager, person, other, twin } = await world();
    const session = await signIn(person.email);
    expect(session.status).toBe(200);
    expect(session.refreshToken).toBeTruthy();
    const me = (token: string) => app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect((await me(session.accessToken!)).statusCode).toBe(200);
    const before = await everything();
    const namingBefore = await namingRecords();

    const res = await cli(anonymise('anon-co', person.email));
    expect(res.code).toBe(EXIT.OK);
    expect(res.text).toContain(
      'Anonymised one site_supervisor account of anon-co (active): its name, email address and phone are replaced and it can ' +
      'no longer sign in; 1 session record (1 open), 1 setup or password-reset link and 1 push device deleted. ' +
      'Every record that names it is kept unchanged, with its audit history.');
    for (const personal of [person.email, person.id, 'Patience', 'Wanjiku', '254700111222']) expect(res.text).not.toContain(personal);

    // Every record that names the person: unchanged, and still naming them. The audit log gains exactly one row.
    const records = await namingRecords();
    const added = records.auditLogs.filter((a) => !namingBefore.auditLogs.some((b) => b.id === a.id));
    expect(added).toHaveLength(1);
    expect({ ...records, auditLogs: records.auditLogs.filter((a) => a.id !== added[0]!.id) }).toEqual(namingBefore);
    expect(records.attendance.map((r) => r.recordedById)).toEqual([person.id]);
    expect(records.labour.map((r) => r.registeredById)).toEqual([person.id]);
    expect(records.deliveries.map((r) => r.receivedById)).toEqual([person.id]);
    expect(records.invoices.map((r) => r.createdById)).toEqual([person.id]);
    expect(records.projectMembers.map((r) => r.userId)).toEqual([person.id]);
    // The sign-in's audit row still names the person: the audit log is kept as it is.
    expect(records.auditLogs.some((a) => a.userId === person.id && a.action === 'login')).toBe(true);

    // The person is gone from their account; the row stays for the records that name it.
    const after = await prisma.user.findUniqueOrThrow({ where: { id: person.id } });
    expect(after).toMatchObject({
      email: `deleted-${person.id}@deleted.invalid`, firstName: 'Deleted', lastName: 'user', phone: null,
      isActive: false, companyId: company.id, role: 'site_supervisor', defaultProjectId: null, defaultSiteId: null,
    });
    const old = before.users.find((u) => u.id === person.id)!;
    expect(after.passwordHash).not.toBe(old.passwordHash);
    expect(after.sessionVersion).toBe(old.sessionVersion + 1);

    // Every other user, in this company and the other (the address that differs only in capitals included): unchanged.
    const users = await prisma.user.findMany({ where: { id: { not: person.id } }, orderBy: { id: 'asc' } });
    expect(users).toEqual(before.users.filter((u) => u.id !== person.id));
    expect(users.map((u) => u.id).sort()).toEqual([admin.id, secondAdmin.id, manager.id, other.admin.id, twin.id].sort());

    // Sessions, links and devices: deleted. The old session and the old sign-in no longer work.
    expect(await prisma.refreshToken.count({ where: { userId: person.id } })).toBe(0);
    expect(await prisma.passwordResetToken.count({ where: { userId: person.id } })).toBe(0);
    expect(await prisma.pushToken.count({ where: { userId: person.id } })).toBe(0);
    expect(await prisma.refreshToken.count()).toBe(before.refreshTokens.length - 1);
    expect(await prisma.pushToken.count()).toBe(before.pushTokens.length - 1);
    expect((await me(session.accessToken!)).statusCode).toBe(401);
    const refresh = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken: session.refreshToken } });
    expect(refresh.statusCode).toBe(401);
    expect((await signIn(person.email)).status).toBe(401);

    // One audit row, with the operator and counts and no personal data.
    expect(added[0]).toMatchObject({
      companyId: company.id, userId: null, userEmail: null, userRole: 'operator', action: 'update', entityType: 'user', entityId: person.id,
      changesBefore: { isActive: true },
      changesAfter: {
        event: 'user_anonymised', isActive: false, sessions: 1, openSessions: 1, links: 1, pushDevices: 1,
        operator: 'ops-test', source: 'company-admin',
      },
    });
    const stored = JSON.stringify(added[0]).toLowerCase();
    for (const personal of [person.email, 'patience', 'wanjiku', '254700111222', '127.0.0.1']) expect(stored).not.toContain(personal);

    // Run again with the old address: anon-co has no such user any more, and ignoring capitals it is now only
    // anon-other's user, which is refused and stays untouched.
    const again = await cli(anonymise('anon-co', person.email));
    expect(again.code).toBe(EXIT.REFUSED);
    expect(again.text).toContain('Refused: this email address is a user of another company, not of anon-co. Nothing was changed.');
    expect(await prisma.user.findUniqueOrThrow({ where: { id: twin.id } })).toEqual(before.users.find((u) => u.id === twin.id));
  });

  it('takes only a user of the named company: another company\'s user and an unknown address are refused', async () => {
    const { person, other, twin } = await world();
    const before = await everything();

    const elsewhere = await cli(anonymise('anon-co', other.admin.email));
    expect(elsewhere.code).toBe(EXIT.REFUSED);
    expect(elsewhere.text).toContain('Refused: this email address is a user of another company, not of anon-co. Nothing was changed.');
    const unknown = await cli(anonymise('anon-co', 'nobody@ops.test'));
    expect(unknown.code).toBe(EXIT.REFUSED);
    expect(unknown.text).toContain('Refused: anon-co has no user with this email address. Nothing was changed.');
    expect(await everything()).toEqual(before);

    // Named with anon-other, the same address ignoring capitals is anon-other's own user: only that one changes.
    const res = await cli(anonymise('anon-other', person.email));
    expect(res.code).toBe(EXIT.OK);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: twin.id } })).toMatchObject({ email: `deleted-${twin.id}@deleted.invalid`, phone: null });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).toEqual(before.users.find((u) => u.id === person.id));
  });

  it('refuses the only active administrator, says what to do instead, and anonymises an administrator who has another beside them', async () => {
    const { company, admin } = await createTestCompany(app, 'anon-solo');
    const before = await everything();
    for (const extra of [['--dry-run'], []]) {
      const res = await cli(anonymise('anon-solo', admin.email, extra));
      expect([extra.join(' '), res.code]).toEqual([extra.join(' '), EXIT.REFUSED]);
      expect(res.text).toContain(
        'Refused: this user is the only active administrator of anon-solo, so the company would have none left. First add another ' +
        'administrator (the company does it on the web, or run company-admin invite-admin), then run this again. If the whole ' +
        'company is leaving, delete the company instead (docs/COMPANY-DATA.md, section 2). Nothing was changed.');
    }
    expect(await everything()).toEqual(before);

    // With a second active administrator, the first can be anonymised.
    const second = await createTestUser(app, company.id, 'company_admin', 'anon-solo-2');
    const res = await cli(anonymise('anon-solo', admin.email));
    expect(res.code).toBe(EXIT.OK);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).toMatchObject({ firstName: 'Deleted', isActive: false });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ isActive: true, firstName: 'company_admin' });
  });

  it('refuses when the other administrator is deactivated while the command waits for the lock', async () => {
    const { company, admin } = await createTestCompany(app, 'anon-race');
    const second = await createTestUser(app, company.id, 'company_admin', 'anon-race-2');
    let run: ReturnType<typeof cli> | undefined;
    let waited = false;
    // Stands in for a deactivation in progress: it holds the second administrator's row and commits it inactive.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE users SET "isActive" = false WHERE id = ${second.id}`;
      run = cli(anonymise('anon-race', admin.email));
      waited = await lockWaitSeen(3_000);
    }, { timeout: 15_000 });
    const res = await run!;
    expect(res.code).toBe(EXIT.REFUSED);
    expect(res.text).toContain('Refused: this user is the only active administrator of anon-race');
    expect(await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).toMatchObject({ email: admin.email, isActive: true });
    expect(await prisma.auditLog.count({ where: { entityId: admin.id } })).toBe(0);
    // Checked under the lock: the command waited for the deactivation.
    expect(waited).toBe(true);
  });

  it('needs the email repeated, the target database confirmed and, in production, --confirm-production; refuses a deleted company', async () => {
    const { person, company } = await world();
    const before = await everything();
    const mismatch = await cli(['anonymise-user', '--company', 'anon-co', '--email', person.email, '--confirm-anonymise', 'someone@else.test']);
    expect(mismatch.code).toBe(EXIT.USAGE);
    expect(mismatch.text).toContain('--confirm-anonymise must repeat the --email value exactly');
    const unconfirmed = await cli(anonymise('anon-co', person.email), {}, false);
    expect(unconfirmed.code).toBe(EXIT.USAGE);
    expect(unconfirmed.text).toContain(`Target database: ${TARGET}`);
    expect(unconfirmed.text).not.toContain('not-shown');
    expect((await cli(anonymise('anon-co', person.email), { isProduction: true })).code).toBe(EXIT.USAGE);
    expect(await everything()).toEqual(before);

    const tomb = `deleted-${company.id}`;
    await prisma.company.update({ where: { id: company.id }, data: { slug: tomb, isActive: false } });
    const deleted = await cli(anonymise(tomb, person.email));
    expect(deleted.code).toBe(EXIT.REFUSED);
    expect(deleted.text).toContain(`${tomb} is a deleted company`);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).toEqual(before.users.find((u) => u.id === person.id));

    // In production, with --confirm-production, it runs.
    await prisma.company.update({ where: { id: company.id }, data: { slug: 'anon-co', isActive: true } });
    const prod = await cli(anonymise('anon-co', person.email, ['--confirm-production']), { isProduction: true });
    expect(prod.code).toBe(EXIT.OK);
  });
});
