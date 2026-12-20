/**
 * The phone app sends its refresh token in the body, the web has only the
 * cookie. App 1.0.0 also lets the phone keep the cookie, in a file that can be
 * older than the token in the Keychain or Keystore. So the token in the body
 * counts, and the phone loses the cookie: otherwise the older one looks like a
 * stolen token, and the person is signed out everywhere.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { hashToken } from '../src/utils/hash';
import { createTestCompany, createTestUser, clearDatabase, TestUser } from './helpers/fixtures';

let app: FastifyInstance;
let cid: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  cid = (await createTestCompany(app, 'phone-cookie')).company.id;
});
beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { jest.restoreAllMocks(); });
afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

interface Session { accessToken: string; refreshToken: string }
interface Sent { body?: string; cookie?: string }

const post = (url: string, { body, cookie }: Sent, accessToken?: string) => app.inject({
  method: 'POST', url: `/api/v1/auth/${url}`,
  ...(body !== undefined && { payload: { refreshToken: body } }),
  ...(cookie !== undefined && { cookies: { refreshToken: cookie } }),
  ...(accessToken !== undefined && { headers: { authorization: `Bearer ${accessToken}` } }),
});
const renew = (sent: Sent) => post('refresh', sent);

async function signIn(u: TestUser): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: u.email, password: 'TestPass1' } });
  expect(res.statusCode).toBe(200);
  return res.json();
}

/** What the answer does with the cookie: its new value, 'deleted', or nothing. */
function cookieOf(res: { headers: Record<string, unknown> }): string | undefined {
  const all = [res.headers['set-cookie'] ?? []].flat().map(String).filter((c) => c.startsWith('refreshToken='));
  expect(all.length).toBeLessThan(2);
  const value = all[0]?.split(';')[0]?.slice('refreshToken='.length);
  return value === '' && /Expires=Thu, 01 Jan 1970|Max-Age=0/i.test(all[0]!) ? 'deleted' : value;
}

const works = async (s: Session) => (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${s.accessToken}` } })).statusCode === 200;
const ended = async (s: Session) => (await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: hashToken(s.refreshToken) } })).revokedAt !== null;
const reuses = (u: TestUser) => prisma.auditLog.count({ where: { userId: u.id, entityType: 'auth', changesAfter: { path: ['event'], equals: 'refresh_token_reuse_detected' } } });

let count = 0;
const newPerson = () => createTestUser(app, cid, 'project_manager', `phone-cookie-${++count}`);

describe('renewing the session of a phone', () => {
  it('an older cookie beside the valid token in the body: renewed, nobody is signed out', async () => {
    const u = await newPerson(), other = await signIn(u), first = await signIn(u);
    const second: Session = (await renew({ body: first.refreshToken })).json();

    const res = await renew({ body: second.refreshToken, cookie: first.refreshToken });
    expect(res.statusCode).toBe(200);
    const third: Session = res.json();

    expect([await works(third), await works(other), await reuses(u)]).toEqual([true, true, 0]);
    expect((await renew({ body: third.refreshToken })).statusCode).toBe(200);
    expect((await renew({ body: other.refreshToken })).statusCode).toBe(200);
  });

  it('a phone does not get the cookie again, and loses the one it has', async () => {
    const s = await signIn(await newPerson());
    expect(cookieOf(await renew({ body: s.refreshToken, cookie: s.refreshToken }))).toBe('deleted');
  });

  it('a token in the body that was used before is still treated as stolen, also beside a valid cookie', async () => {
    const u = await newPerson(), first = await signIn(u), other = await signIn(u);
    const second: Session = (await renew({ body: first.refreshToken })).json();

    const res = await renew({ body: first.refreshToken, cookie: other.refreshToken });
    expect([res.statusCode, cookieOf(res), await reuses(u)]).toEqual([401, 'deleted', 1]);
    for (const s of [second, other]) expect([await works(s), await ended(s)]).toEqual([false, true]);
  });

  it('an unknown token in the body is refused: the cookie does not stand in for it', async () => {
    const u = await newPerson(), s = await signIn(u);
    expect((await renew({ body: 'not-a-real-token', cookie: s.refreshToken })).statusCode).toBe(401);
    expect([await works(s), await ended(s), await reuses(u)]).toEqual([true, false, 0]);
  });
});

describe('two people with one phone', () => {
  it('the cookie that the first one left behind never gives the second one their session', async () => {
    const [before, now] = [await newPerson(), await newPerson()];
    const left = await signIn(before), mine = await signIn(now);
    const res = await renew({ body: mine.refreshToken, cookie: left.refreshToken });
    expect([res.statusCode, res.json().user.id]).toEqual([200, now.id]);
    expect([await works(left), await ended(left)]).toEqual([true, false]);
  });
});

describe('the web, which has only the cookie', () => {
  it('renews with it and gets the new one, and a used one is treated as stolen', async () => {
    const u = await newPerson(), first = await signIn(u);
    const res = await renew({ cookie: first.refreshToken });
    expect(res.statusCode).toBe(200);
    expect(cookieOf(res)).toBe(res.json().refreshToken);
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly.*SameSite=Strict/i);

    // An empty body is no token.
    const again = await renew({ body: '', cookie: res.json().refreshToken });
    expect([again.statusCode, cookieOf(again)]).toEqual([200, again.json().refreshToken]);

    expect((await renew({ cookie: first.refreshToken })).statusCode).toBe(401);
    expect([await reuses(u), await works(again.json())]).toEqual([1, false]);
  });

  it('signs out with it', async () => {
    const s = await signIn(await newPerson());
    const res = await post('logout', { cookie: s.refreshToken }, s.accessToken);
    expect([res.statusCode, cookieOf(res), await ended(s)]).toEqual([200, 'deleted', true]);
  });
});

describe('signing out on a phone', () => {
  it('ends the session of the token in the body, not the one of an older cookie, and deletes the cookie', async () => {
    const u = await newPerson(), other = await signIn(u), here = await signIn(u);
    const res = await post('logout', { body: here.refreshToken, cookie: other.refreshToken }, here.accessToken);
    expect([res.statusCode, cookieOf(res)]).toEqual([200, 'deleted']);
    expect([await ended(here), await ended(other)]).toEqual([true, false]);
    expect((await renew({ body: other.refreshToken })).statusCode).toBe(200);
    expect(await reuses(u)).toBe(0);
  });
});
