/**
 * The company's time zone decides business dates, so only a real IANA time
 * zone can be saved: the same check as the first-company command.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { createTestCompany, clearDatabase } from './helpers/fixtures';

let app: FastifyInstance;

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

describe('PATCH /api/v1/companies/me — timezone', () => {
  it.each(['Not/AZone', 'Nairobi', 'EAT+3', '', ' Africa/Nairobi'])('refuses %p and keeps the saved zone', async (timezone) => {
    const { company, admin } = await createTestCompany(app, `tz-bad-${Math.random().toString(36).slice(2, 8)}`);
    await prisma.company.update({ where: { id: company.id }, data: { timezone: 'Africa/Nairobi' } });

    const res = await app.inject({
      method: 'PATCH', url: '/api/v1/companies/me',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { timezone },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().details.timezone[0]).toMatch(/IANA time zone/);
    expect((await prisma.company.findUnique({ where: { id: company.id } }))?.timezone).toBe('Africa/Nairobi');
  });

  it.each(['Africa/Nairobi', 'UTC', 'America/Los_Angeles'])('saves %p', async (timezone) => {
    const { company, admin } = await createTestCompany(app, `tz-ok-${timezone.replace(/\W/g, '').toLowerCase()}`);
    const res = await app.inject({
      method: 'PATCH', url: '/api/v1/companies/me',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { timezone },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().company.timezone).toBe(timezone);
    expect((await prisma.company.findUnique({ where: { id: company.id } }))?.timezone).toBe(timezone);
  });
});
