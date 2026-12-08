/**
 * Walks every route the API registers (collected with an onRoute hook while
 * the app is built) and sends each one a valid access token of a suspended
 * company. Every route outside the two short lists below must answer
 * 403 COMPANY_SUSPENDED, the answer of `authenticate`: a route registered
 * without it, whatever its path, makes this test fail (the last test shows
 * that it does).
 *
 * NO_ACCESS_TOKEN: routes used without an access token. Sign-up, sign-in,
 * refresh, forgot and reset password and the live-update stream have their
 * own suspension tests in security-company-suspension.test.ts.
 * REVOKE_ONLY: routes that only take access away, so they accept a
 * suspended company's session (signing out, removing a push device).
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { createTestCompany, clearDatabase } from './helpers/fixtures';

type Route = { method: string; url: string };

const NO_ACCESS_TOKEN = [
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  'GET /api/v1/files/signed',
  'HEAD /api/v1/files/signed',
  'GET /api/v1/events',
  'HEAD /api/v1/events',
  'GET /health',
  'HEAD /health',
  // CORS preflight answer added by @fastify/cors: headers only, no data.
  'OPTIONS *',
];

const REVOKE_ONLY = [
  'POST /api/v1/auth/logout',
  'DELETE /api/v1/notifications/push-token/:token',
];

const PARAM_VALUE = '00000000-0000-4000-8000-000000000000';

function key(route: Route): string {
  return `${route.method} ${route.url}`;
}

/**
 * The key a route is looked up by in the two lists. A trailing slash is
 * ignored: for a plugin's root route Fastify also registers the same route
 * with a trailing slash (e.g. HEAD /api/v1/events/).
 */
function listKey(route: Route): string {
  return `${route.method} ${route.url.length > 1 ? route.url.replace(/\/$/, '') : route.url}`;
}

function collectInto(routes: Route[]) {
  return (route: { method: string | string[]; url: string }): void => {
    for (const method of ([] as string[]).concat(route.method)) {
      routes.push({ method: method.toUpperCase(), url: route.url });
    }
  };
}

/** The route's path with every parameter filled in. */
function concreteUrl(url: string): string {
  return url
    .split('/')
    .map((part) => (part.startsWith(':') ? PARAM_VALUE : part === '*' ? 'x' : part))
    .join('/');
}

/**
 * The routes (other than the two lists) that do not answer the token with
 * 403 COMPANY_SUSPENDED, and the REVOKE_ONLY routes that do not accept it.
 */
async function offenders(app: FastifyInstance, routes: Route[], token: string): Promise<string[]> {
  const wrong: string[] = [];
  for (const route of routes) {
    const k = key(route);
    if (NO_ACCESS_TOKEN.includes(listKey(route))) continue;
    const res = await app.inject({
      method: route.method as 'GET',
      url: concreteUrl(route.url),
      headers: { authorization: `Bearer ${token}` },
    });
    if (REVOKE_ONLY.includes(listKey(route))) {
      if (res.statusCode < 200 || res.statusCode > 299) wrong.push(`${k} -> ${res.statusCode} (should accept)`);
      continue;
    }
    // A HEAD answer has no body: its status must be 403.
    const code = route.method === 'HEAD' ? undefined : errorCode(res.body);
    const refused = res.statusCode === 403 && (route.method === 'HEAD' || code === 'COMPANY_SUSPENDED');
    if (!refused) wrong.push(`${k} -> ${res.statusCode}${code ? ' ' + code : ''}`);
  }
  return wrong;
}

function errorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    return typeof parsed.code === 'string' ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

let app: FastifyInstance;
const routes: Route[] = [];
let token: string;

beforeAll(async () => {
  app = await buildApp({ onRoute: collectInto(routes) });
  await app.ready();
  await clearDatabase();
  const { company, admin } = await createTestCompany(app, 'route-walk');
  token = admin.accessToken;
  await prisma.company.update({ where: { id: company.id }, data: { isActive: false } });
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

describe('every route with a suspended company\'s access token', () => {
  it('the walk sees the whole API, and every listed exception is a real route', () => {
    const keys = new Set(routes.map(key));
    expect(keys.size).toBe(routes.length);
    expect(routes.length).toBeGreaterThan(150);
    const listKeys = new Set(routes.map(listKey));
    for (const k of [...NO_ACCESS_TOKEN, ...REVOKE_ONLY]) expect(listKeys).toContain(k);
    // Routes guarded per route, per plugin (budgets, invoices) and outside any plugin.
    for (const k of ['GET /api/v1/projects', 'PATCH /api/v1/companies/me', 'GET /api/v1/budgets', 'GET /api/v1/invoices', 'GET /uploads/*']) {
      expect(keys).toContain(k);
    }
  });

  it('every route outside the lists answers 403 COMPANY_SUSPENDED; sign-out and device removal accept it', async () => {
    expect(await offenders(app, routes, token)).toEqual([]);
  });

  it('a route registered without authenticate is caught (control)', async () => {
    const probeRoutes: Route[] = [];
    const probe = await buildApp({ onRoute: collectInto(probeRoutes) });
    probe.get('/api/v1/route-walk-probe', async () => ({ ok: true }));
    await probe.ready();
    try {
      const sample = probeRoutes.filter((r) => r.url === '/api/v1/route-walk-probe' || r.url === '/api/v1/auth/me');
      expect(sample.map(key).sort()).toEqual([
        'GET /api/v1/auth/me', 'GET /api/v1/route-walk-probe', 'HEAD /api/v1/auth/me', 'HEAD /api/v1/route-walk-probe',
      ]);
      expect((await offenders(probe, sample, token)).sort()).toEqual([
        'GET /api/v1/route-walk-probe -> 200',
        'HEAD /api/v1/route-walk-probe -> 200',
      ]);
    } finally {
      await probe.close();
    }
  });
});
