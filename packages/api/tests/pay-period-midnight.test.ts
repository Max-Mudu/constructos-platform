/**
 * Business dates follow the company's time zone (Company.timezone): which day
 * it is for closing a pay period and for a worker's self check-in does not
 * depend on UTC or on the server's own time zone. Dates sent by a client are
 * calendar dates and are compared as such, however late they arrive.
 *
 * Each case is a moment around midnight, including 00:00-03:00 in Nairobi
 * (EAT, UTC+3), when the UTC date is still the previous day.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { companyToday, todayInTimeZone } from '../src/utils/company-date';
import { createTestCompany, clearDatabase } from './helpers/fixtures';
import { CASES, EXPECTED, runMidnightCase } from './support/pay-period-midnight';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

it.each(CASES)('$timezone company at $at: today is $today', async (c) => {
  expect(await runMidnightCase(app, prisma, c)).toEqual(EXPECTED);
});

it('companyToday is the calendar date in the company zone, as UTC midnight; UTC when the zone is unknown', async () => {
  const { company } = await createTestCompany(app, 'company-today');
  const now = new Date('2026-11-25T22:30:00.000Z');
  const at = async (timezone: string) => {
    await prisma.company.update({ where: { id: company.id }, data: { timezone } });
    return (await companyToday(prisma, company.id, now)).toISOString();
  };
  expect(await at('Africa/Nairobi')).toBe('2026-11-26T00:00:00.000Z');
  expect(await at('UTC')).toBe('2026-11-25T00:00:00.000Z');
  expect(await at('America/Los_Angeles')).toBe('2026-11-25T00:00:00.000Z');
  expect(await at('Not/AZone')).toBe('2026-11-25T00:00:00.000Z');
  expect(todayInTimeZone('Africa/Nairobi', now)).toBe('2026-11-26');
});
