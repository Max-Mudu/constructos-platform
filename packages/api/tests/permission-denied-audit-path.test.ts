/**
 * Audit rows written by requireRole and requireFinanceAccess record the
 * request path only. The query string is not stored: it can carry what the
 * user typed into a search box.
 */
import { FastifyInstance } from 'fastify';
import { AuditLog } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { authenticate } from '../src/middleware/authenticate';
import { requireFinanceAccess } from '../src/middleware/requireRole';
import {
  createTestCompany,
  createTestUser,
  createTestProject,
  clearDatabase,
} from './helpers/fixtures';

const SEARCH_WORD = 'Zebrawood42';

// requireFinanceAccess guards no API route at the moment, so this file mounts
// it on a route of its own.
const FINANCE_PROBE = '/test-only/finance-probe';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  app.get(FINANCE_PROBE, { preHandler: [authenticate, requireFinanceAccess] }, async () => ({ ok: true }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clearDatabase();
});

/** Every part of the search word that is four or more characters long. */
function partsOf(word: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < word.length; start += 1) {
    for (let end = start + 4; end <= word.length; end += 1) parts.push(word.slice(start, end).toLowerCase());
  }
  return parts;
}

/** The recorded path is exactly `path`, and no column of the row holds the query or any part of the search word. */
function expectPathOnly(row: AuditLog, path: string): void {
  expect(row.entityId).toBe(path);
  expect(row.entityId).not.toMatch(/[?;#]/);
  const wholeRow = JSON.stringify(row).toLowerCase();
  for (const part of partsOf(SEARCH_WORD)) expect(wholeRow).not.toContain(part);
  expect(wholeRow).not.toContain('search=');
}

describe('permission_denied audit row of a request refused for the role', () => {
  it('a viewer refused on the labour search is recorded with the path, without the query string', async () => {
    const { company } = await createTestCompany(app, 'audit-path-labour');
    const viewer = await createTestUser(app, company.id, 'viewer', 'audit-path-labour');

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/labour?search=${SEARCH_WORD}&limit=10`,
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(res.statusCode).toBe(403);

    const logs = await prisma.auditLog.findMany({
      where: { userId: viewer.id, action: 'permission_denied', entityType: 'route' },
    });
    expect(logs).toHaveLength(1);
    expectPathOnly(logs[0]!, '/api/v1/labour');
  });

  it('a viewer refused on the labour search sent as ;search= is recorded with the path only', async () => {
    const { company } = await createTestCompany(app, 'audit-path-labour-semicolon');
    const viewer = await createTestUser(app, company.id, 'viewer', 'audit-path-labour-semicolon');

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/labour;search=${SEARCH_WORD}`,
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(res.statusCode).toBe(403);

    const logs = await prisma.auditLog.findMany({
      where: { userId: viewer.id, action: 'permission_denied', entityType: 'route' },
    });
    expect(logs).toHaveLength(1);
    expectPathOnly(logs[0]!, '/api/v1/labour');
  });

  it('the recorded path keeps the project id (drawing search refused for a worker)', async () => {
    const { company } = await createTestCompany(app, 'audit-path-drawings');
    const worker = await createTestUser(app, company.id, 'worker', 'audit-path-drawings');
    const project = await createTestProject(company.id, 'Audit Path Project');

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/drawings?search=${SEARCH_WORD}&status=draft`,
      headers: { authorization: `Bearer ${worker.accessToken}` },
    });
    expect(res.statusCode).toBe(403);

    const logs = await prisma.auditLog.findMany({
      where: { userId: worker.id, action: 'permission_denied', entityType: 'route' },
    });
    expect(logs).toHaveLength(1);
    expectPathOnly(logs[0]!, `/api/v1/projects/${project.id}/drawings`);
  });
});

describe('finance audit rows from requireFinanceAccess', () => {
  it('a refused finance request is recorded with the path, without the query string', async () => {
    const { company } = await createTestCompany(app, 'audit-path-finance-denied');
    const pm = await createTestUser(app, company.id, 'project_manager', 'audit-path-finance-denied', {
      canViewFinance: false,
    });

    const res = await app.inject({
      method: 'GET',
      url: `${FINANCE_PROBE}?search=${SEARCH_WORD}`,
      headers: { authorization: `Bearer ${pm.accessToken}` },
    });
    expect(res.statusCode).toBe(403);

    const logs = await prisma.auditLog.findMany({
      where: { userId: pm.id, action: 'permission_denied', entityType: 'finance' },
    });
    expect(logs).toHaveLength(1);
    expectPathOnly(logs[0]!, FINANCE_PROBE);
  });

  it('an allowed finance request is recorded with the path, without the query string', async () => {
    const { company } = await createTestCompany(app, 'audit-path-finance-allowed');
    const finance = await createTestUser(app, company.id, 'finance_officer', 'audit-path-finance-allowed', {
      canViewFinance: true,
    });

    const res = await app.inject({
      method: 'GET',
      url: `${FINANCE_PROBE}?search=${SEARCH_WORD}`,
      headers: { authorization: `Bearer ${finance.accessToken}` },
    });
    expect(res.statusCode).toBe(200);

    const logs = await prisma.auditLog.findMany({
      where: { userId: finance.id, action: 'view_finance', entityType: 'finance' },
    });
    expect(logs).toHaveLength(1);
    expectPathOnly(logs[0]!, FINANCE_PROBE);
  });
});
