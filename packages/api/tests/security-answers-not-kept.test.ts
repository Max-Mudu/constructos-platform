import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { createTestCompany, createTestUser, clearDatabase } from './helpers/fixtures';

/**
 * The phone app keeps a store of answers on the device. Nothing in an answer
 * of the API may stay there after signing out.
 */
let app: FastifyInstance;
let headers: Record<string, string>;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  const { company } = await createTestCompany(app, 'answers-not-kept');
  const user = await createTestUser(app, company.id, 'project_manager', 'answers-not-kept');
  headers = { authorization: `Bearer ${user.accessToken}` };
});
afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

it.each([
  ['a list', '/api/v1/projects', 200],
  ['the own account', '/api/v1/auth/me', 200],
  ['something that does not exist', '/api/v1/projects/00000000-0000-4000-8000-000000000000', 404],
  ['live updates while they are off', '/api/v1/events?token=x', undefined],
  ['a path without a route', '/api/v1/nothing-here', 404],
])('%s: the device may not keep the answer', async (_name, url, status) => {
  const res = await app.inject({ method: 'GET', url, headers });
  if (status !== undefined) expect(res.statusCode).toBe(status);
  expect(res.headers['cache-control']).toBe('no-store');
});

it('a refusal without a session neither', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/v1/projects' });
  expect([res.statusCode, res.headers['cache-control']]).toEqual([401, 'no-store']);
});

it('a refused write changes nothing', async () => {
  const before = await prisma.project.count();
  const res = await app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload: {} });
  expect(res.statusCode).toBeGreaterThanOrEqual(400);
  expect(await prisma.project.count()).toBe(before);
});
