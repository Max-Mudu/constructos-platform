/**
 * An e-mail address is the same address in capital and in small letters. It is
 * stored in small letters, and every sign-in door accepts it typed either way.
 *
 * The mobile app sends the address in small letters. An account that was saved
 * with capital letters could therefore never sign in there, and on the web only
 * when the address was typed exactly as it was saved.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { hashPassword } from '../src/utils/hash';
import { clearDatabase, createTestCompany } from './helpers/fixtures';

const TYPED = 'Jane.Doe@Example.com';
const SAVED = 'jane.doe@example.com';
const PASSWORD = 'ChosenPass1!';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
});

const post = (url: string, payload: Record<string, unknown>, token?: string) =>
  app.inject({ method: 'POST', url, payload, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) });

const signIn = (email: string) => post('/api/v1/auth/login', { email, password: PASSWORD });

const newMember = (email: string) => ({ email, firstName: 'Jane', lastName: 'Doe', role: 'finance_officer' });

/** A user whose row holds exactly this address, as an earlier version saved it. */
async function savedUser(companyId: string, email: string) {
  return prisma.user.create({
    data: {
      companyId, email, passwordHash: await hashPassword(PASSWORD), firstName: 'Jane', lastName: 'Doe', role: 'viewer', canViewFinance: false,
    },
  });
}

describe('a team member added with capital letters in the address', () => {
  it('is saved in small letters and signs in with any letters', async () => {
    const { admin } = await createTestCompany(app, 'letters-team');

    const created = await post('/api/v1/companies/me/users', newMember(TYPED), admin.accessToken);
    expect(created.statusCode).toBe(201);
    expect(created.json().user.email).toBe(SAVED);

    const token = (created.json().setupLink as string).split('token=')[1]!;
    expect((await post('/api/v1/auth/reset-password', { token, password: PASSWORD })).statusCode).toBe(200);

    for (const typed of [SAVED, TYPED, TYPED.toUpperCase()]) {
      const res = await signIn(typed);
      expect([typed, res.statusCode]).toEqual([typed, 200]);
      expect(res.json().user.email).toBe(SAVED);
    }
  });

  it('is refused when the address already belongs to an account in other letters', async () => {
    const { admin } = await createTestCompany(app, 'letters-twice');
    expect((await post('/api/v1/companies/me/users', newMember(SAVED), admin.accessToken)).statusCode).toBe(201);

    const second = await post('/api/v1/companies/me/users', newMember(TYPED), admin.accessToken);

    expect(second.statusCode).toBe(409);
    expect(await prisma.user.count({ where: { email: { contains: 'doe@', mode: 'insensitive' } } })).toBe(1);
  });
});

it('a forgotten password can be reset with the address in any letters', async () => {
  const { company } = await createTestCompany(app, 'letters-forgot');
  const user = await savedUser(company.id, SAVED);

  expect((await post('/api/v1/auth/forgot-password', { email: TYPED })).statusCode).toBe(200);

  expect(await prisma.passwordResetToken.count({ where: { userId: user.id } })).toBe(1);
});

it('registration saves small letters and refuses the same address in other letters', async () => {
  const owner = (email: string, companyName: string) =>
    ({ email, companyName, password: PASSWORD, firstName: 'Jane', lastName: 'Doe', currency: 'KES' });

  const first = await post('/api/v1/auth/register', owner(TYPED, 'Letters One'));
  expect(first.statusCode).toBe(201);
  expect(first.json().user.email).toBe(SAVED);

  expect((await post('/api/v1/auth/register', owner(TYPED.toUpperCase(), 'Letters Two'))).statusCode).toBe(409);
});

describe('the migration for accounts saved earlier', () => {
  const migrate = () => prisma.$executeRawUnsafe(
    readFileSync(join(__dirname, '../prisma/migrations/20261220110000_lower_case_user_emails/migration.sql'), 'utf8'),
  );

  it('brings an address saved with capital letters to small letters, and the account signs in', async () => {
    const { company } = await createTestCompany(app, 'letters-old');
    const user = await savedUser(company.id, TYPED);

    expect(await migrate()).toBe(1);

    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(SAVED);
    expect((await signIn(SAVED)).statusCode).toBe(200);
    expect(await migrate()).toBe(0); // a second run finds nothing to change
  });

  it('leaves an account alone when its small-letter address belongs to another account', async () => {
    const { company } = await createTestCompany(app, 'letters-clash');
    await savedUser(company.id, SAVED);
    const clash = await savedUser(company.id, TYPED);

    expect(await migrate()).toBe(0);

    expect((await prisma.user.findUniqueOrThrow({ where: { id: clash.id } })).email).toBe(TYPED);
  });
});
