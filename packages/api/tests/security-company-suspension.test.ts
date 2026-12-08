/**
 * A suspended company keeps no access: every authenticated request of its
 * users is refused with 403 COMPANY_SUSPENDED and no data, token refresh and
 * sign-in are refused, password reset and setup links are not issued or
 * used, its devices get no notifications, a new live-update stream is
 * refused and an open one closes at its next session check. Signing out and
 * removing a push device still work, and what they end stays ended after
 * reactivation. Other companies are not affected. No API route lets a
 * company user change the company's status.
 *
 * Every route is walked with a suspended company's token in
 * security-route-walk.test.ts.
 *
 * The company is suspended here by setting companies.isActive directly, which
 * tests these checks on their own: a session that is otherwise current is
 * refused while the flag is set, and the flag alone ends nothing. Suspending
 * through the operator function, setCompanyActive, also ends every session of
 * the company and its outstanding password-reset and setup links, and removes
 * its push devices, so after a reactivation everyone signs in again and a new
 * link is needed: company-suspension-operator.test.ts.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { sendPushToUser } from '../src/services/push.service';
import { heartbeatOrClose } from '../src/routes/events.routes';
import { hashToken, generateToken } from '../src/utils/hash';
import { JwtPayload } from '../src/types';
import {
  createTestCompany,
  createTestUser,
  createTestProject,
  createTestSite,
  clearDatabase,
  TestUser,
} from './helpers/fixtures';

const PASSWORD = 'TestPass1';

let app: FastifyInstance;
let cid: string;
let otherCid: string;
let admin: TestUser;
let supervisor: TestUser;
let otherAdmin: TestUser;
let projectId: string;
let siteId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  const a = await createTestCompany(app, 'susp-a');
  cid = a.company.id;
  admin = a.admin;
  supervisor = await createTestUser(app, cid, 'site_supervisor', 'susp-a');
  const project = await createTestProject(cid, 'Suspended Co Project');
  projectId = project.id;
  siteId = (await createTestSite(cid, projectId, 'Suspended Co Site')).id;
  const b = await createTestCompany(app, 'susp-b');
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

async function suspend(companyId = cid): Promise<void> {
  await prisma.company.update({ where: { id: companyId }, data: { isActive: false } });
}

async function reactivate(companyId = cid): Promise<void> {
  await prisma.company.update({ where: { id: companyId }, data: { isActive: true } });
}

function get(url: string, user: TestUser) {
  return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${user.accessToken}` } });
}

function expectSuspended(res: { statusCode: number; json: () => unknown; body: string }): void {
  expect(res.statusCode).toBe(403);
  expect(res.json()).toEqual({
    error: 'This company account is suspended. Please contact support.',
    code: 'COMPANY_SUSPENDED',
  });
}

async function login(email: string, password = PASSWORD) {
  return app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
}

describe('existing access tokens', () => {
  it('an access token issued before the suspension is refused with COMPANY_SUSPENDED and no data', async () => {
    expect((await get('/api/v1/auth/me', admin)).statusCode).toBe(200);
    await suspend();
    const res = await get('/api/v1/auth/me', admin);
    expectSuspended(res);
    expect(res.body).not.toContain(admin.email);
  });

  const families: Array<[string, () => string]> = [
    ['company settings', () => '/api/v1/companies/me'],
    ['company users', () => '/api/v1/companies/me/users'],
    ['projects', () => '/api/v1/projects'],
    ['project detail', () => `/api/v1/projects/${projectId}`],
    ['sites', () => `/api/v1/projects/${projectId}/sites`],
    ['members', () => `/api/v1/projects/${projectId}/members`],
    ['deliveries', () => `/api/v1/projects/${projectId}/sites/${siteId}/deliveries`],
    ['inventory', () => `/api/v1/projects/${projectId}/sites/${siteId}/inventory`],
    ['site workers', () => `/api/v1/projects/${projectId}/sites/${siteId}/workers`],
    ['labour', () => `/api/v1/projects/${projectId}/sites/${siteId}/labour`],
    ['attendance', () => `/api/v1/projects/${projectId}/sites/${siteId}/attendance`],
    ['daily reports', () => `/api/v1/projects/${projectId}/sites/${siteId}/daily-reports`],
    ['drawings', () => `/api/v1/projects/${projectId}/drawings`],
    ['instructions', () => `/api/v1/projects/${projectId}/instructions`],
    ['workers', () => '/api/v1/workers'],
    ['suppliers', () => '/api/v1/suppliers'],
    ['contractors', () => '/api/v1/contractors'],
    ['budgets', () => '/api/v1/budgets'],
    ['invoices', () => '/api/v1/invoices'],
    ['notifications', () => '/api/v1/notifications'],
    ['dashboard', () => '/api/v1/dashboard'],
    ['activity', () => '/api/v1/activity'],
    ['mobile labour list', () => '/api/v1/labour'],
    ['mobile delivery list', () => '/api/v1/deliveries'],
  ];

  it.each(families)('%s: refused while suspended', async (_name, url) => {
    await suspend();
    expectSuspended(await get(url(), admin));
  });

  it('a write is refused and changes nothing', async () => {
    await suspend();
    const before = await prisma.project.count({ where: { companyId: cid } });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/projects',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Created while suspended' },
    });
    expectSuspended(res);
    expect(await prisma.project.count({ where: { companyId: cid } })).toBe(before);
  });

  it('a company admin cannot reactivate the company through the API', async () => {
    await suspend();
    const res = await app.inject({
      method: 'PATCH', url: '/api/v1/companies/me',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { isActive: true },
    });
    expectSuspended(res);
    const company = await prisma.company.findUniqueOrThrow({ where: { id: cid } });
    expect(company.isActive).toBe(false);
  });

  it('an active company\'s admin cannot change isActive through the API: refused, nothing written', async () => {
    const before = await prisma.company.findUniqueOrThrow({ where: { id: cid } });
    const auditRows = await prisma.auditLog.count({ where: { companyId: cid } });
    const bodies = [{ isActive: false }, { isActive: true }, { name: 'Renamed with a status', isActive: false }];
    for (const payload of bodies) {
      const res = await app.inject({
        method: 'PATCH', url: '/api/v1/companies/me',
        headers: { authorization: `Bearer ${admin.accessToken}` },
        payload,
      });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_ERROR', details: { isActive: ['cannot be changed here'] } });
    }
    const after = await prisma.company.findUniqueOrThrow({ where: { id: cid } });
    expect(after.isActive).toBe(true);
    expect(after.name).toBe(before.name);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await prisma.auditLog.count({ where: { companyId: cid } })).toBe(auditRows);
  });

  it('every role of the company is refused, not only the admin', async () => {
    await suspend();
    expectSuspended(await get('/api/v1/auth/me', supervisor));
  });

  it('a token that is invalid for another reason still gets the plain 401', async () => {
    await suspend();
    await prisma.user.update({ where: { id: supervisor.id }, data: { isActive: false } });
    try {
      const res = await get('/api/v1/auth/me', supervisor);
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe('UNAUTHORIZED');
    } finally {
      await prisma.user.update({ where: { id: supervisor.id }, data: { isActive: true } });
    }
  });

  it('the flag alone ends nothing: once cleared, the same token works again, and nothing was deleted', async () => {
    const users = await prisma.user.count({ where: { companyId: cid } });
    const projects = await prisma.project.count({ where: { companyId: cid } });
    await suspend();
    expectSuspended(await get('/api/v1/projects', admin));
    await reactivate();
    const res = await get('/api/v1/projects', admin);
    expect(res.statusCode).toBe(200);
    expect(await prisma.user.count({ where: { companyId: cid } })).toBe(users);
    expect(await prisma.project.count({ where: { companyId: cid } })).toBe(projects);
  });

  it('other companies are not affected', async () => {
    await suspend();
    expect((await get('/api/v1/auth/me', otherAdmin)).statusCode).toBe(200);
    expect((await get('/api/v1/projects', otherAdmin)).statusCode).toBe(200);
  });
});

describe('sign-in and refresh', () => {
  it('sign-in with the right password is refused with COMPANY_SUSPENDED and issues no tokens', async () => {
    await suspend();
    const res = await login(supervisor.email);
    expectSuspended(res);
    expect(res.body).not.toContain('accessToken');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('a wrong password or unknown address gets the usual answer: suspension is not revealed', async () => {
    await suspend();
    const wrong = await login(supervisor.email, 'WrongPass1');
    const unknown = await login('nobody-susp@test.com');
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
    expect(wrong.body).not.toContain('suspended');
  });

  it('a refresh token is refused while the flag is set and not used up: it works once the flag is cleared', async () => {
    const first = await login(supervisor.email);
    expect(first.statusCode).toBe(200);
    const refreshToken = first.json().refreshToken as string;

    await suspend();
    const refused = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
    expectSuspended(refused);
    expect(refused.body).not.toContain('accessToken');

    await reactivate();
    const resumed = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
    expect(resumed.statusCode).toBe(200);
    expect(typeof resumed.json().accessToken).toBe('string');
  });

  it('sign-in works again after reactivation', async () => {
    await suspend();
    expectSuspended(await login(supervisor.email));
    await reactivate();
    expect((await login(supervisor.email)).statusCode).toBe(200);
  });
});

describe('signing out and removing a device while suspended', () => {
  function bearer(token: string) {
    return { authorization: `Bearer ${token}` };
  }

  it('signing out works and ends the session: its refresh token is refused after reactivation', async () => {
    const signedIn = await login(supervisor.email);
    expect(signedIn.statusCode).toBe(200);
    const { accessToken, refreshToken } = signedIn.json() as { accessToken: string; refreshToken: string };

    await suspend();
    const out = await app.inject({
      method: 'POST', url: '/api/v1/auth/logout', headers: bearer(accessToken), payload: { refreshToken },
    });
    expect(out.statusCode).toBe(200);
    const row = await prisma.refreshToken.findFirstOrThrow({ where: { tokenHash: hashToken(refreshToken) } });
    expect(row.revokedAt).not.toBeNull();

    await reactivate();
    const again = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
    expect(again.statusCode).toBe(401);
    expect(again.body).not.toContain('accessToken');
  });

  it('removing a push device works, and the device stays removed after reactivation', async () => {
    const token = 'ExponentPushToken[susp-remove]';
    await prisma.pushToken.deleteMany({ where: { token } });
    await prisma.pushToken.create({ data: { userId: supervisor.id, companyId: cid, token, platform: 'expo' } });

    await suspend();
    const res = await app.inject({
      method: 'DELETE', url: `/api/v1/notifications/push-token/${encodeURIComponent(token)}`,
      headers: bearer(supervisor.accessToken),
    });
    expect(res.statusCode).toBe(204);
    expect(await prisma.pushToken.count({ where: { token } })).toBe(0);

    await reactivate();
    expect(await prisma.pushToken.count({ where: { token } })).toBe(0);
  });

  it('registering a push device is refused and stores nothing', async () => {
    const token = 'ExponentPushToken[susp-register]';
    await prisma.pushToken.deleteMany({ where: { token } });
    await suspend();
    const res = await app.inject({
      method: 'POST', url: '/api/v1/notifications/push-token',
      headers: bearer(supervisor.accessToken), payload: { token, platform: 'expo' },
    });
    expectSuspended(res);
    expect(await prisma.pushToken.count({ where: { token } })).toBe(0);
  });

  it('a session that has ended for another reason is still refused there with 401', async () => {
    await suspend();
    await prisma.user.update({ where: { id: supervisor.id }, data: { isActive: false } });
    try {
      const out = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: bearer(supervisor.accessToken) });
      expect(out.statusCode).toBe(401);
      const del = await app.inject({
        method: 'DELETE', url: '/api/v1/notifications/push-token/any', headers: bearer(supervisor.accessToken),
      });
      expect(del.statusCode).toBe(401);
    } finally {
      await prisma.user.update({ where: { id: supervisor.id }, data: { isActive: true } });
    }
  });
});

describe('password reset and account setup links', () => {
  it('no reset link is created for a suspended company, with the same answer as for anyone', async () => {
    await suspend();
    await prisma.passwordResetToken.deleteMany({ where: { userId: supervisor.id } });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/auth/forgot-password', payload: { email: supervisor.email },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      message: 'If an account with that email exists, a reset link has been sent.',
    });
    expect(await prisma.passwordResetToken.count({ where: { userId: supervisor.id } })).toBe(0);
  });

  it('a reset or setup link issued before the suspension is not used, and the password is unchanged', async () => {
    const raw = generateToken(48);
    await prisma.passwordResetToken.create({
      data: { userId: supervisor.id, tokenHash: hashToken(raw), expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: supervisor.id } });
    await suspend();

    const res = await app.inject({
      method: 'POST', url: '/api/v1/auth/reset-password', payload: { token: raw, password: 'NewPass123!' },
    });
    expectSuspended(res);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: supervisor.id } });
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.sessionVersion).toBe(before.sessionVersion);
    const link = await prisma.passwordResetToken.findFirstOrThrow({ where: { tokenHash: hashToken(raw) } });
    expect(link.usedAt).toBeNull();
  });
});

describe('push notifications', () => {
  const realFetch = global.fetch;
  let sent: string[] = [];

  beforeEach(async () => {
    sent = [];
    global.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ''));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await prisma.pushToken.deleteMany({ where: { userId: { in: [supervisor.id, otherAdmin.id] } } });
    await prisma.pushToken.create({
      data: { userId: supervisor.id, companyId: cid, token: 'ExponentPushToken[susp-a]', platform: 'expo' },
    });
    await prisma.pushToken.create({
      data: { userId: otherAdmin.id, companyId: otherCid, token: 'ExponentPushToken[susp-b]', platform: 'expo' },
    });
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  it('nothing is sent to a suspended company\'s devices; devices are kept', async () => {
    await suspend();
    await sendPushToUser(supervisor.id, 'Title', 'Body');
    expect(sent).toHaveLength(0);
    expect(await prisma.pushToken.count({ where: { userId: supervisor.id } })).toBe(1);
  });

  it('other companies still get notifications, and the company does again after reactivation', async () => {
    await suspend();
    await sendPushToUser(otherAdmin.id, 'Title', 'Body');
    expect(sent.join('')).toContain('susp-b');
    await reactivate();
    sent = [];
    await sendPushToUser(supervisor.id, 'Title', 'Body');
    expect(sent.join('')).toContain('susp-a');
  });
});

describe('live-update stream (GET /events)', () => {
  it('a new stream is refused with COMPANY_SUSPENDED and nothing is streamed', async () => {
    await suspend();
    const res = await app.inject({ method: 'GET', url: `/api/v1/events?token=${admin.accessToken}` });
    expectSuspended(res);
    expect(res.headers['content-type']).not.toContain('text/event-stream');
  });

  it('an open stream is closed at its next session check, with no event written', async () => {
    const payload = app.jwt.decode<JwtPayload>(admin.accessToken)!;
    const writes: string[] = [];
    let closed = false;
    const stream = { write: (d: string) => { writes.push(d); }, close: () => { closed = true; } };

    expect(await heartbeatOrClose(payload, stream)).toBe(true);
    expect(writes).toHaveLength(1);

    await suspend();
    writes.length = 0;
    expect(await heartbeatOrClose(payload, stream)).toBe(false);
    expect(closed).toBe(true);
    expect(writes).toHaveLength(0);
  });

  it('other companies still stream', async () => {
    await suspend();
    const res = await app.inject({ method: 'GET', url: `/api/v1/events?token=${otherAdmin.accessToken}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
  });
});
