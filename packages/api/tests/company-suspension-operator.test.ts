/**
 * setCompanyActive: the operator-only way to suspend or reactivate a company.
 * Suspending ends every session of the company's users and their outstanding
 * password-reset and setup links, and removes its push devices, in the same
 * transaction as the change and an audit row that holds the reason (and the
 * operator and source when given) and how many sessions, links and devices
 * were ended. After a reactivation everyone signs in again: a token from
 * before the suspension is refused, without ending the sessions started
 * since, and so is a link from before it; a new link works. No other data is
 * deleted, another company is not touched,
 * and the company's open live-update streams held by this process close (a
 * stream held by another process closes at its next session check, see
 * security-company-suspension.test.ts).
 *
 * Also measures that the session check costs one query per accepted request:
 * the company's suspension flag is part of the same WHERE clause.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Prisma, PrismaClient } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { setCompanyActive, SetCompanyActiveMeta } from '../src/services/company.service';
import { authenticate, currentSessionQuery } from '../src/middleware/authenticate';
import { registerClient, unregisterClient, emitToCompany, clientCount } from '../src/services/event-emitter.service';
import { hashToken, generateToken } from '../src/utils/hash';
import { JwtPayload } from '../src/types';
import { createTestCompany, createTestUser, createTestProject, clearDatabase, TestUser } from './helpers/fixtures';

const PASSWORD = 'TestPass1';

let app: FastifyInstance;
let cid: string;
let otherCid: string;
let admin: TestUser;
let otherAdmin: TestUser;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  const a = await createTestCompany(app, 'susp-op-a');
  cid = a.company.id;
  admin = a.admin;
  await createTestProject(cid, 'Kept project');
  const b = await createTestCompany(app, 'susp-op-b');
  otherCid = b.company.id;
  otherAdmin = b.admin;
});

afterEach(async () => {
  await prisma.company.updateMany({ where: { id: { in: [cid, otherCid] } }, data: { isActive: true } });
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

function me(accessToken = admin.accessToken) {
  return app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${accessToken}` } });
}

/**
 * How many isActive conditions the SQL puts on the companies table: on
 * "companies"."isActive" directly, or on the alias the statement gives that
 * table ("companies" AS "j0" ... "j0"."isActive").
 */
function companyIsActiveConditions(sql: string): number {
  const refs = ['"companies"'];
  for (const m of sql.matchAll(/"companies"\s+AS\s+("[^"]+")/g)) refs.push(m[1]);
  let count = 0;
  for (const ref of refs) {
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    count += sql.match(new RegExp(escaped + '\\."isActive"\\s*=', 'g'))?.length ?? 0;
  }
  return count;
}

describe('setCompanyActive', () => {
  it('suspends with an audit row holding the reason, and reactivates with another', async () => {
    const r1 = await setCompanyActive(cid, false, '  Unpaid subscription  ');
    expect(r1).toEqual({ companyId: cid, isActive: false, changed: true });
    // The suspension ended the admin's session: refused as ended, not only
    // while the company is suspended.
    expect((await me()).statusCode).toBe(401);

    const r2 = await setCompanyActive(cid, true, 'Paid');
    expect(r2).toEqual({ companyId: cid, isActive: true, changed: true });
    expect((await me()).statusCode).toBe(401);

    const rows = await prisma.auditLog.findMany({
      where: { companyId: cid, entityType: 'company', entityId: cid },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.changesAfter)).toEqual([
      {
        isActive: false, event: 'company_suspended', reason: 'Unpaid subscription',
        sessionsEnded: 0, pushDevicesRemoved: 0, linksEnded: 0, sessionVersionsEnded: { [admin.id]: 0 },
      },
      { isActive: true, event: 'company_reactivated', reason: 'Paid' },
    ]);
    expect(rows.every((r) => r.userRole === 'operator' && r.userId === null)).toBe(true);
  });

  it('records the operator and the source when given; without them the row is as before', async () => {
    await setCompanyActive(cid, false, 'Meta 1', { operator: '  Ops Person  ', source: 'operator-cli' });
    await setCompanyActive(cid, true, 'Meta 2', { source: 'operator-cli' });
    await setCompanyActive(cid, false, 'Meta 3', { operator: '   ' });
    await setCompanyActive(cid, true, 'Meta 4');

    const rows = await prisma.auditLog.findMany({ where: { companyId: cid, entityType: 'company', entityId: cid } });
    const byReason = new Map(rows.map((r) => [(r.changesAfter as { reason?: string }).reason, r.changesAfter]));
    const ended = {
      sessionsEnded: 0, pushDevicesRemoved: 0, linksEnded: 0, sessionVersionsEnded: { [admin.id]: expect.any(Number) },
    };
    expect(byReason.get('Meta 1')).toEqual(
      { isActive: false, event: 'company_suspended', reason: 'Meta 1', operator: 'Ops Person', source: 'operator-cli', ...ended });
    expect(byReason.get('Meta 2')).toEqual(
      { isActive: true, event: 'company_reactivated', reason: 'Meta 2', source: 'operator-cli' });
    expect(byReason.get('Meta 3')).toEqual({ isActive: false, event: 'company_suspended', reason: 'Meta 3', ...ended });
    expect(byReason.get('Meta 4')).toEqual({ isActive: true, event: 'company_reactivated', reason: 'Meta 4' });
  });

  it('refuses unusable meta and then changes and writes nothing', async () => {
    const auditRows = await prisma.auditLog.count({ where: { entityType: 'company', entityId: cid } });
    await expect(setCompanyActive(cid, false, 'r', { operator: 'x'.repeat(201) }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(setCompanyActive(cid, false, 'r', { source: 42 as unknown as string }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(setCompanyActive(cid, false, 'r', 'operator' as unknown as SetCompanyActiveMeta))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await prisma.company.findUniqueOrThrow({ where: { id: cid } })).isActive).toBe(true);
    expect(await prisma.auditLog.count({ where: { entityType: 'company', entityId: cid } })).toBe(auditRows);
  });

  it('a call that changes nothing writes nothing', async () => {
    const before = await prisma.auditLog.count({ where: { entityType: 'company', entityId: cid } });
    expect(await setCompanyActive(cid, true, 'Already active')).toEqual({ companyId: cid, isActive: true, changed: false });
    expect(await prisma.auditLog.count({ where: { entityType: 'company', entityId: cid } })).toBe(before);
  });

  it('requires a reason and a known company, and touches only that company', async () => {
    await expect(setCompanyActive(cid, false, '   ')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(setCompanyActive(cid, false, 'x'.repeat(501))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(setCompanyActive('00000000-0000-0000-0000-000000000000', false, 'r'))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(setCompanyActive('', false, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await prisma.company.findUniqueOrThrow({ where: { id: cid } })).isActive).toBe(true);

    await setCompanyActive(cid, false, 'Only A');
    expect((await prisma.company.findUniqueOrThrow({ where: { id: otherCid } })).isActive).toBe(true);
  });

  it('deletes no company data', async () => {
    const count = async () => [
      await prisma.user.count({ where: { companyId: cid } }),
      await prisma.project.count({ where: { companyId: cid } }),
    ];
    const before = await count();
    await setCompanyActive(cid, false, 'Check');
    await setCompanyActive(cid, true, 'Check done');
    expect(await count()).toEqual(before);
  });

  it('closes the company\'s open live-update streams in this process; other companies keep theirs', async () => {
    const written: string[] = [];
    let closedA = 0;
    const a = { id: 'a1', userId: admin.id, companyId: cid, write: (d: string) => { written.push(d); }, close: () => { closedA += 1; } };
    const b = { id: 'b1', userId: 'u', companyId: otherCid, write: () => undefined, close: () => undefined };
    registerClient(a);
    registerClient(b);
    try {
      await setCompanyActive(cid, false, 'Streams');
      expect(closedA).toBe(1);
      expect(clientCount(cid)).toBe(0);
      expect(clientCount(otherCid)).toBe(1);
      emitToCompany(cid, { type: 'dashboard' });
      expect(written).toHaveLength(0);
    } finally {
      unregisterClient(a);
      unregisterClient(b);
    }
  });
});

describe('suspending ends every session of the company', () => {
  let coA: string;
  let adminA: TestUser;
  let supA: TestUser;
  let coB: string;
  let adminB: TestUser;
  // Lets one test make the audit write fail inside the suspension's transaction.
  let refuseAuditWrite = false;

  beforeAll(async () => {
    const a = await createTestCompany(app, 'susp-end-a');
    coA = a.company.id;
    adminA = a.admin;
    supA = await createTestUser(app, coA, 'site_supervisor', 'susp-end-a');
    const b = await createTestCompany(app, 'susp-end-b');
    coB = b.company.id;
    adminB = b.admin;
    prisma.$use(async (params, next) => {
      if (refuseAuditWrite && params.model === 'AuditLog' && params.action === 'create') {
        throw new Error('audit write refused by the test');
      }
      return next(params);
    });
  });

  beforeEach(async () => {
    // Each test starts from known sessions, links and devices.
    await prisma.refreshToken.deleteMany({ where: { user: { companyId: { in: [coA, coB] } } } });
    await prisma.passwordResetToken.deleteMany({ where: { user: { companyId: { in: [coA, coB] } } } });
    await prisma.pushToken.deleteMany({ where: { companyId: { in: [coA, coB] } } });
  });

  afterEach(async () => {
    refuseAuditWrite = false;
    await prisma.company.updateMany({ where: { id: { in: [coA, coB] } }, data: { isActive: true } });
  });

  async function signIn(email: string): Promise<{ accessToken: string; refreshToken: string }> {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    const { accessToken, refreshToken } = res.json() as { accessToken: string; refreshToken: string };
    return { accessToken, refreshToken };
  }

  function refresh(refreshToken: string) {
    return app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
  }

  async function versionOf(userId: string): Promise<number> {
    return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).sessionVersion;
  }

  function reuseRows(userIds: string[]) {
    return prisma.auditLog.count({
      where: { userId: { in: userIds }, changesAfter: { path: ['event'], equals: 'refresh_token_reuse_detected' } },
    });
  }

  /** A link row as the API stores it, with a known raw token. */
  async function storedLink(userId: string, expiresInMs = 60 * 60 * 1000, usedAt: Date | null = null) {
    const raw = generateToken(48);
    const row = await prisma.passwordResetToken.create({
      data: { userId, tokenHash: hashToken(raw), expiresAt: new Date(Date.now() + expiresInMs), usedAt },
    });
    return { raw, id: row.id };
  }

  const linkRow = (id: string) => prisma.passwordResetToken.findUniqueOrThrow({ where: { id } });

  it('after a suspension and a reactivation no session from before works, and everyone signs in again', async () => {
    const phone = await signIn(supA.email);
    const browser = await signIn(supA.email);
    const adminSession = await signIn(adminA.email);
    // One token already rotated before the suspension.
    const rotated = await refresh(browser.refreshToken);
    expect(rotated.statusCode).toBe(200);
    const browserNow = rotated.json() as { accessToken: string; refreshToken: string };
    const sessions = [phone, browserNow, adminSession];
    const oldRefreshTokens = [phone.refreshToken, browser.refreshToken, browserNow.refreshToken, adminSession.refreshToken];

    await setCompanyActive(coA, false, 'Ends sessions');
    // The live tokens are revoked (kept, not deleted).
    for (const t of [phone.refreshToken, browserNow.refreshToken, adminSession.refreshToken]) {
      expect((await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: hashToken(t) } })).revokedAt).not.toBeNull();
    }
    // While suspended: refused as ended, nothing issued.
    for (const t of oldRefreshTokens) {
      const res = await refresh(t);
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('accessToken');
    }

    await setCompanyActive(coA, true, 'Back');
    for (const t of oldRefreshTokens) {
      const res = await refresh(t);
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('accessToken');
    }
    for (const s of sessions) expect((await me(s.accessToken)).statusCode).toBe(401);
    expect((await me(adminA.accessToken)).statusCode).toBe(401);
    expect((await me(supA.accessToken)).statusCode).toBe(401);

    // Signing in again works, and the new session works.
    const fresh = await signIn(supA.email);
    expect((await me(fresh.accessToken)).statusCode).toBe(200);
    const version = await versionOf(supA.id);

    // The old tokens presented again end nothing: the new session keeps
    // working and no reuse is recorded.
    for (const t of oldRefreshTokens) expect((await refresh(t)).statusCode).toBe(401);
    expect(await versionOf(supA.id)).toBe(version);
    expect((await me(fresh.accessToken)).statusCode).toBe(200);
    const next = await refresh(fresh.refreshToken);
    expect(next.statusCode).toBe(200);
    expect(await reuseRows([supA.id, adminA.id])).toBe(0);
  });

  it('the audit row records how many sessions, links and devices were ended', async () => {
    await signIn(adminA.email);
    await signIn(supA.email);
    // Outstanding links are ended and counted; an expired one and one
    // already used are neither counted nor changed, nor is another company's.
    const usedBefore = new Date(Date.now() - 5 * 60_000);
    const liveA = await storedLink(adminA.id);
    const liveSup = await storedLink(supA.id);
    const expired = await storedLink(supA.id, -60_000);
    const used = await storedLink(adminA.id, 60 * 60 * 1000, usedBefore);
    const otherCompany = await storedLink(adminB.id);
    // Not counted: a session already signed out, and an expired token.
    const out = await signIn(supA.email);
    const signedOut = await app.inject({
      method: 'POST', url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${out.accessToken}` }, payload: { refreshToken: out.refreshToken },
    });
    expect(signedOut.statusCode).toBe(200);
    await prisma.refreshToken.create({
      data: {
        userId: supA.id, tokenHash: hashToken(generateToken()),
        expiresAt: new Date(Date.now() - 60_000), sessionVersion: await versionOf(supA.id),
      },
    });
    await prisma.pushToken.createMany({
      data: [
        { userId: adminA.id, companyId: coA, token: 'ExponentPushToken[end-count-a1]', platform: 'expo' },
        { userId: supA.id, companyId: coA, token: 'ExponentPushToken[end-count-a2]', platform: 'expo' },
        { userId: supA.id, companyId: coA, token: 'ExponentPushToken[end-count-a3]', platform: 'expo' },
        { userId: adminB.id, companyId: coB, token: 'ExponentPushToken[end-count-b1]', platform: 'expo' },
      ],
    });
    const versions = { [adminA.id]: await versionOf(adminA.id), [supA.id]: await versionOf(supA.id) };

    await setCompanyActive(coA, false, 'Counted', { operator: 'Ops', source: 'operator-cli' });

    const row = await prisma.auditLog.findFirstOrThrow({
      where: { entityType: 'company', entityId: coA, changesAfter: { path: ['reason'], equals: 'Counted' } },
    });
    expect(row.changesAfter).toEqual({
      isActive: false, event: 'company_suspended', reason: 'Counted', operator: 'Ops', source: 'operator-cli',
      sessionsEnded: 2, pushDevicesRemoved: 3, linksEnded: 2, sessionVersionsEnded: versions,
    });
    expect(await versionOf(adminA.id)).toBe(versions[adminA.id] + 1);
    expect(await versionOf(supA.id)).toBe(versions[supA.id] + 1);
    expect((await linkRow(liveA.id)).usedAt).not.toBeNull();
    expect((await linkRow(liveSup.id)).usedAt).not.toBeNull();
    expect((await linkRow(expired.id)).usedAt).toBeNull();
    expect((await linkRow(used.id)).usedAt).toEqual(usedBefore);
    expect((await linkRow(otherCompany.id)).usedAt).toBeNull();
  });

  it('the company\'s push devices are removed and stay removed; another company keeps its sessions and devices', async () => {
    await prisma.pushToken.createMany({
      data: [
        { userId: adminA.id, companyId: coA, token: 'ExponentPushToken[end-dev-a1]', platform: 'expo' },
        { userId: supA.id, companyId: coA, token: 'ExponentPushToken[end-dev-a2]', platform: 'expo' },
        { userId: adminB.id, companyId: coB, token: 'ExponentPushToken[end-dev-b1]', platform: 'expo' },
      ],
    });
    const bSession = await signIn(adminB.email);
    const bVersion = await versionOf(adminB.id);

    await setCompanyActive(coA, false, 'Devices');
    expect(await prisma.pushToken.count({ where: { companyId: coA } })).toBe(0);
    await setCompanyActive(coA, true, 'Devices back');
    expect(await prisma.pushToken.count({ where: { companyId: coA } })).toBe(0);

    expect(await prisma.pushToken.findMany({ where: { companyId: coB }, select: { token: true } }))
      .toEqual([{ token: 'ExponentPushToken[end-dev-b1]' }]);
    expect(await versionOf(adminB.id)).toBe(bVersion);
    expect(await prisma.refreshToken.count({ where: { user: { companyId: coB }, revokedAt: { not: null } } })).toBe(0);
    expect((await me(bSession.accessToken)).statusCode).toBe(200);
    expect((await me(adminB.accessToken)).statusCode).toBe(200);
    expect((await refresh(bSession.refreshToken)).statusCode).toBe(200);
  });

  it('it all happens in the suspension\'s transaction: when the audit row cannot be written, nothing changes', async () => {
    const session = await signIn(supA.email);
    await prisma.pushToken.create({
      data: { userId: supA.id, companyId: coA, token: 'ExponentPushToken[end-rollback]', platform: 'expo' },
    });
    const link = await storedLink(supA.id);
    const versions = [await versionOf(adminA.id), await versionOf(supA.id)];

    refuseAuditWrite = true;
    await expect(setCompanyActive(coA, false, 'Rolled back')).rejects.toThrow('audit write refused by the test');
    refuseAuditWrite = false;

    expect((await prisma.company.findUniqueOrThrow({ where: { id: coA } })).isActive).toBe(true);
    expect([await versionOf(adminA.id), await versionOf(supA.id)]).toEqual(versions);
    expect((await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: hashToken(session.refreshToken) } })).revokedAt)
      .toBeNull();
    expect(await prisma.pushToken.count({ where: { token: 'ExponentPushToken[end-rollback]' } })).toBe(1);
    expect((await linkRow(link.id)).usedAt).toBeNull();
    expect((await me(session.accessToken)).statusCode).toBe(200);
  });

  it('suspending a company that is already suspended ends nothing more', async () => {
    await setCompanyActive(coA, false, 'First');
    const session = await prisma.refreshToken.create({
      data: {
        userId: supA.id, tokenHash: hashToken(generateToken()),
        expiresAt: new Date(Date.now() + 60_000), sessionVersion: await versionOf(supA.id),
      },
    });
    const link = await storedLink(supA.id);
    const versions = [await versionOf(adminA.id), await versionOf(supA.id)];
    const rows = await prisma.auditLog.count({ where: { entityType: 'company', entityId: coA } });

    expect(await setCompanyActive(coA, false, 'Second')).toEqual({ companyId: coA, isActive: false, changed: false });
    expect([await versionOf(adminA.id), await versionOf(supA.id)]).toEqual(versions);
    expect((await prisma.refreshToken.findUniqueOrThrow({ where: { id: session.id } })).revokedAt).toBeNull();
    expect((await linkRow(link.id)).usedAt).toBeNull();
    expect(await prisma.auditLog.count({ where: { entityType: 'company', entityId: coA } })).toBe(rows);
  });

  // Last in this group: it adds users to both companies and changes passwords.
  it('reset and setup links issued before the suspension do not work after the reactivation; new ones do; another company\'s are untouched', async () => {
    const NEW_PASSWORD = 'NewPass123!';
    const tokenOf = (link: string) => link.split('token=')[1]!;
    const forgot = async (email: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/forgot-password', payload: { email } });
      expect(res.statusCode).toBe(200);
      return tokenOf((res.json() as { devLink: string }).devLink);
    };
    const resetWith = (token: string) =>
      app.inject({ method: 'POST', url: '/api/v1/auth/reset-password', payload: { token, password: NEW_PASSWORD } });
    const passwordHashOf = async (userId: string) =>
      (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash;

    // Issued the usual ways: a reset link the user asked for, and the setup
    // link of a member the admin added who has not signed in yet.
    const resetUser = await createTestUser(app, coA, 'viewer', 'susp-links-a');
    const otherUser = await createTestUser(app, coB, 'viewer', 'susp-links-b');
    const adminSession = await signIn(adminA.email);
    const created = await app.inject({
      method: 'POST', url: '/api/v1/companies/me/users',
      headers: { authorization: `Bearer ${adminSession.accessToken}` },
      payload: { email: 'susp-links-pending@test.com', firstName: 'Pen', lastName: 'Ding', role: 'finance_officer' },
    });
    expect(created.statusCode).toBe(201);
    const pendingId = (created.json() as { user: { id: string } }).user.id;
    const setupToken = tokenOf((created.json() as { setupLink: string }).setupLink);
    const resetToken = await forgot(resetUser.email);
    const otherToken = await forgot(otherUser.email);
    const hashes = [await passwordHashOf(resetUser.id), await passwordHashOf(pendingId)];

    await setCompanyActive(coA, false, 'Links');
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { entityType: 'company', entityId: coA, changesAfter: { path: ['reason'], equals: 'Links' } },
    });
    expect((row.changesAfter as { linksEnded: number }).linksEnded).toBe(2);
    await setCompanyActive(coA, true, 'Links back');

    // The links from before: refused, nothing changed.
    for (const token of [resetToken, setupToken]) {
      const res = await resetWith(token);
      expect(res.statusCode).toBe(401);
    }
    expect([await passwordHashOf(resetUser.id), await passwordHashOf(pendingId)]).toEqual(hashes);

    // Another company's link was not touched, and it works.
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { tokenHash: hashToken(otherToken) } })).usedAt)
      .toBeNull();
    expect((await resetWith(otherToken)).statusCode).toBe(200);

    // New links after the reactivation work: a reset link the user asks for
    // again, and a setup link the admin issues again.
    expect((await resetWith(await forgot(resetUser.email))).statusCode).toBe(200);
    const login = await app.inject({
      method: 'POST', url: '/api/v1/auth/login', payload: { email: resetUser.email, password: NEW_PASSWORD },
    });
    expect(login.statusCode).toBe(200);

    const adminAgain = await signIn(adminA.email);
    const reissued = await app.inject({
      method: 'POST', url: `/api/v1/companies/me/users/${pendingId}/setup-link`,
      headers: { authorization: `Bearer ${adminAgain.accessToken}` },
    });
    expect(reissued.statusCode).toBe(200);
    expect((await resetWith(tokenOf((reissued.json() as { setupLink: string }).setupLink))).statusCode).toBe(200);
    const pendingLogin = await app.inject({
      method: 'POST', url: '/api/v1/auth/login', payload: { email: 'susp-links-pending@test.com', password: NEW_PASSWORD },
    });
    expect(pendingLogin.statusCode).toBe(200);
  });
});

describe('cost of the session check', () => {
  // On a company that no test here suspends with setCompanyActive, so the
  // fixture token's session (version 0) is current.
  it('an accepted request runs one database operation for the session check', async () => {
    let operations = 0;
    let counting = false;
    prisma.$use(async (params, next) => {
      if (counting) operations += 1;
      return next(params);
    });
    const payload = app.jwt.decode<JwtPayload>(otherAdmin.accessToken)!;
    const request = {
      jwtVerify: async () => payload,
      log: { warn: () => undefined },
      method: 'GET',
      url: '/test',
    } as unknown as FastifyRequest;
    let status = 0;
    const reply = { status: (s: number) => { status = s; return { send: () => undefined }; } } as unknown as FastifyReply;

    counting = true;
    await authenticate(request, reply);
    counting = false;
    expect(status).toBe(0);
    expect(operations).toBe(1);
  });

  it('that operation is a single SQL query that includes the company condition', async () => {
    const queries: string[] = [];
    const client = new PrismaClient({
      log: [{ emit: 'event', level: 'query' }],
      datasources: { db: { url: process.env['DATABASE_URL'] } },
    });
    client.$on('query', (e: Prisma.QueryEvent) => { queries.push(e.query); });
    try {
      await client.$connect();
      queries.length = 0;
      const found = await client.user.findFirst(currentSessionQuery(otherAdmin.id, otherCid, 0));
      expect(found).not.toBeNull();
      expect(queries).toHaveLength(1);
      // The isActive condition on the companies table itself (users.isActive
      // is in the same statement, so a bare "isActive" would prove nothing).
      expect(companyIsActiveConditions(queries[0])).toBeGreaterThan(0);

      await prisma.company.update({ where: { id: otherCid }, data: { isActive: false } });
      queries.length = 0;
      expect(await client.user.findFirst(currentSessionQuery(otherAdmin.id, otherCid, 0))).toBeNull();
      expect(queries).toHaveLength(1);
    } finally {
      await client.$disconnect();
    }
  });
});
