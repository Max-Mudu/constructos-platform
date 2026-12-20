/**
 * A drawing has one valid revision: the one people build from. Whatever makes
 * a revision valid supersedes the one before it, and an older one can never
 * take its place.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { FastifyInstance } from 'fastify';
import { DrawingStatus } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { TestUser, clearDatabase, createTestCompany, createTestDrawing, createTestProject, createTestRevision } from './helpers/fixtures';
import { atTheSameMoment } from './helpers/locks';

let app: FastifyInstance;
let admin: TestUser;
let companyId: string;
let projectId: string;
let drawingId: string;

beforeAll(async () => { app = await buildApp(); await app.ready(); });
beforeEach(async () => {
  await clearDatabase();
  const made = await createTestCompany(app, 'valid-revision');
  admin = made.admin;
  companyId = made.company.id;
  projectId = (await createTestProject(companyId)).id;
  drawingId = (await createTestDrawing(companyId, projectId, admin.id)).id;
});
afterAll(async () => { await clearDatabase(); await app.close(); await prisma.$disconnect(); });

const url = () => `/api/v1/projects/${projectId}/drawings`;
const headers = () => ({ authorization: `Bearer ${admin.accessToken}` });

/** Revisions in the order of their upload, the first one the oldest. */
async function revisions(...list: Array<[number: string, status: DrawingStatus]>): Promise<string[]> {
  const ids: string[] = [];
  for (const [revisionNumber, status] of list) {
    const { id } = await createTestRevision(drawingId, companyId, admin.id, { revisionNumber, status });
    await prisma.drawingRevision.update({ where: { id }, data: { createdAt: new Date(Date.UTC(2026, 10, ids.length + 1)) } });
    if (status === 'issued_for_construction') await prisma.drawing.update({ where: { id: drawingId }, data: { currentRevisionId: id } });
    ids.push(id);
  }
  return ids;
}

const approve = (id: string) => app.inject({ method: 'POST', url: `${url()}/${drawingId}/revisions/${id}/approve`, headers: headers(), payload: {} });

function upload(revisionNumber: string, status: DrawingStatus) {
  const boundary = 'x-drawing';
  const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  return app.inject({
    method: 'POST', url: `${url()}/${drawingId}/revisions`,
    headers: { ...headers(), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: `${field('revisionNumber', revisionNumber)}${field('status', status)}--${boundary}\r\n`
      + `Content-Disposition: form-data; name="file"; filename="plan.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4 plan\r\n--${boundary}--\r\n`,
  });
}

/** { A: 'superseded', B: 'issued_for_construction' }, and the number of the revision shown as valid. */
async function state() {
  const drawing = await prisma.drawing.findUniqueOrThrow({ where: { id: drawingId }, include: { revisions: true } });
  return {
    valid: drawing.revisions.find((r) => r.id === drawing.currentRevisionId)?.revisionNumber ?? null,
    ...Object.fromEntries(drawing.revisions.map((r) => [r.revisionNumber, r.status])),
  };
}

describe('a revision becomes valid', () => {
  it('when it is uploaded as issued for construction: the one before is superseded, and so are older ones in review', async () => {
    await revisions(['A', 'issued_for_construction'], ['B', 'issued_for_review'], ['C', 'draft']);
    expect((await upload('D', 'issued_for_construction')).statusCode).toBe(201);
    expect(await state()).toEqual({ valid: 'D', A: 'superseded', B: 'superseded', C: 'draft', D: 'issued_for_construction' });
  });

  it('when it is approved: a newer one stays in review', async () => {
    const [, b] = await revisions(['A', 'issued_for_construction'], ['B', 'issued_for_review'], ['C', 'issued_for_review']);
    expect((await approve(b!)).statusCode).toBe(200);
    expect(await state()).toEqual({ valid: 'B', A: 'superseded', B: 'issued_for_construction', C: 'issued_for_review' });
  });

  it('an upload for review changes nothing about the valid one', async () => {
    await revisions(['A', 'issued_for_construction']);
    expect((await upload('B', 'issued_for_review')).statusCode).toBe(201);
    expect(await state()).toEqual({ valid: 'A', A: 'issued_for_construction', B: 'issued_for_review' });
  });
});

describe('an older revision', () => {
  it.each(['superseded', 'issued_for_review', 'draft'] as const)('that is %s cannot replace the valid one', async (status) => {
    const [a] = await revisions(['A', status], ['B', 'issued_for_construction']);
    const res = await approve(a!);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('Revision A is older than revision B, which is valid now. Upload it again as a new revision if it is to replace B.');
    expect(await state()).toEqual({ valid: 'B', A: status, B: 'issued_for_construction' });
    expect(await prisma.auditLog.count({ where: { entityType: 'drawing_revision', action: 'update' } })).toBe(0);
  });

  it('two approvals at the same moment leave the newer one valid, and only that one', async () => {
    const [b, c] = await revisions(['B', 'issued_for_review'], ['C', 'issued_for_review']);
    await atTheSameMoment((tx) => tx.$queryRaw`SELECT "id" FROM "drawings" WHERE "id" = ${drawingId} FOR UPDATE`, [() => approve(c!), () => approve(b!)]);
    expect(await state()).toMatchObject({ valid: 'C', C: 'issued_for_construction' });
    expect(await prisma.drawingRevision.count({ where: { drawingId, status: 'issued_for_construction' } })).toBe(1);
  });
});

describe('the list filtered by status', () => {
  const numbers = async (status: DrawingStatus) =>
    (await app.inject({ method: 'GET', url: `${url()}?status=${status}`, headers: headers() })).json().drawings.map((d: { drawingNumber: string }) => d.drawingNumber);

  it('goes by the revision that the list shows: the valid one, otherwise the newest', async () => {
    await prisma.drawing.update({ where: { id: drawingId }, data: { drawingNumber: 'VALID' } });
    await revisions(['A', 'issued_for_construction'], ['B', 'draft']);
    drawingId = (await createTestDrawing(companyId, projectId, admin.id, { drawingNumber: 'REVIEW' })).id;
    await revisions(['A', 'draft'], ['B', 'issued_for_review']);
    await createTestDrawing(companyId, projectId, admin.id, { drawingNumber: 'EMPTY' });

    expect(await numbers('issued_for_construction')).toEqual(['VALID']);
    expect(await numbers('issued_for_review')).toEqual(['REVIEW']);
    expect(await numbers('draft')).toEqual([]);
  });
});

it('the migration supersedes what only looked valid, and nothing else', async () => {
  const sql = readFileSync(join(__dirname, '../prisma/migrations/20261220160000_one_valid_drawing_revision/migration.sql'), 'utf8');
  const [a] = await revisions(['A', 'draft'], ['B', 'issued_for_construction'], ['C', 'issued_for_review'], ['D', 'superseded']);
  await prisma.drawingRevision.update({ where: { id: a! }, data: { status: 'issued_for_construction' } });
  const first = drawingId;
  // Nothing says which one is valid here, so nothing is decided.
  drawingId = (await createTestDrawing(companyId, projectId, admin.id, { drawingNumber: 'UNCLEAR' })).id;
  await revisions(['A', 'issued_for_construction']);
  await prisma.drawing.update({ where: { id: drawingId }, data: { currentRevisionId: null } });

  await prisma.$executeRawUnsafe(sql.replace(/^--.*$/gm, ''));

  expect(await state()).toEqual({ valid: null, A: 'issued_for_construction' });
  drawingId = first;
  expect(await state()).toEqual({ valid: 'B', A: 'superseded', B: 'issued_for_construction', C: 'issued_for_review', D: 'superseded' });
});
