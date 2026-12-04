/**
 * setCompanyActive: the operator-only way to suspend or reactivate a company.
 * It records an audit row with the reason, deletes nothing, closes the
 * company's open live-update streams in this process, and is reversible.
 *
 * Also measures that the session check costs one query per accepted request:
 * the company's suspension flag is part of the same WHERE clause.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Prisma, PrismaClient } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { setCompanyActive } from '../src/services/company.service';
import { authenticate, currentSessionQuery } from '../src/middleware/authenticate';
import { registerClient, unregisterClient, emitToCompany, clientCount } from '../src/services/event-emitter.service';
import { JwtPayload } from '../src/types';
import { createTestCompany, createTestProject, clearDatabase, TestUser } from './helpers/fixtures';

let app: FastifyInstance;
let cid: string;
let otherCid: string;
let admin: TestUser;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  const a = await createTestCompany(app, 'susp-op-a');
  cid = a.company.id;
  admin = a.admin;
  await createTestProject(cid, 'Kept project');
  otherCid = (await createTestCompany(app, 'susp-op-b')).company.id;
});

afterEach(async () => {
  await prisma.company.updateMany({ where: { id: { in: [cid, otherCid] } }, data: { isActive: true } });
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

function me() {
  return app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${admin.accessToken}` } });
}

describe('setCompanyActive', () => {
  it('suspends with an audit row holding the reason, and reactivates with another', async () => {
    const r1 = await setCompanyActive(cid, false, '  Unpaid subscription  ');
    expect(r1).toEqual({ companyId: cid, isActive: false, changed: true });
    expect((await me()).json().code).toBe('COMPANY_SUSPENDED');

    const r2 = await setCompanyActive(cid, true, 'Paid');
    expect(r2).toEqual({ companyId: cid, isActive: true, changed: true });
    expect((await me()).statusCode).toBe(200);

    const rows = await prisma.auditLog.findMany({
      where: { companyId: cid, entityType: 'company', entityId: cid },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.changesAfter)).toEqual([
      { isActive: false, event: 'company_suspended', reason: 'Unpaid subscription' },
      { isActive: true, event: 'company_reactivated', reason: 'Paid' },
    ]);
    expect(rows.every((r) => r.userRole === 'operator' && r.userId === null)).toBe(true);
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

  it('deletes nothing', async () => {
    const count = async () => [
      await prisma.user.count({ where: { companyId: cid } }),
      await prisma.project.count({ where: { companyId: cid } }),
      await prisma.refreshToken.count({ where: { user: { companyId: cid } } }),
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

describe('cost of the session check', () => {
  it('an accepted request runs one database operation for the session check', async () => {
    let operations = 0;
    let counting = false;
    prisma.$use(async (params, next) => {
      if (counting) operations += 1;
      return next(params);
    });
    const payload = app.jwt.decode<JwtPayload>(admin.accessToken)!;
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
      const found = await client.user.findFirst(currentSessionQuery(admin.id, cid, 0));
      expect(found).not.toBeNull();
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('"companies"');
      expect(queries[0]).toContain('"isActive"');

      await prisma.company.update({ where: { id: cid }, data: { isActive: false } });
      queries.length = 0;
      expect(await client.user.findFirst(currentSessionQuery(admin.id, cid, 0))).toBeNull();
      expect(queries).toHaveLength(1);
    } finally {
      await client.$disconnect();
    }
  });
});
