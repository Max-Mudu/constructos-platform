/**
 * Two people acting on one invoice at the same time.
 *
 * A test transaction holds the invoice row while two requests arrive one after
 * the other; both have already read the invoice when the row is released. The
 * first change is applied; when it makes the second impossible, the second gets
 * 409 and writes nothing. Roles, transitions and audit rows are unchanged; an
 * action that was never allowed still gets 422.
 */
import { FastifyInstance } from 'fastify';
import { InvoiceStatus } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { createTestCompany, createTestUser, createTestProject, createTestInvoice, clearDatabase, TestUser } from './helpers/fixtures';

let app: FastifyInstance;
let finance: TestUser;
let admin: TestUser;
let companyId: string;
let projectId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  const a = await createTestCompany(app, 'inv-races');
  companyId = a.company.id;
  admin = a.admin;
  projectId = (await createTestProject(companyId)).id;
  finance = await createTestUser(app, companyId, 'finance_officer', 'inv-races-fo', { canViewFinance: true });
  await Promise.all(Array.from({ length: 6 }, () => prisma.$queryRaw`SELECT 1`));
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

type Call = { method: 'POST' | 'PATCH' | 'DELETE'; path: string; body?: Record<string, unknown> };
const send = (user: TestUser, id: string, c: Call) => app.inject({
  method: c.method, url: `/api/v1/invoices/${id}${c.path}`,
  headers: { authorization: `Bearer ${user.accessToken}` }, ...(c.body && { payload: c.body }),
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waiting(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE a.datname = current_database() AND l.granted = false AND l.locktype IN ('transactionid', 'tuple')`;
  return row?.n ?? 0;
}
async function waitFor(n: number) {
  const end = Date.now() + 8000;
  while ((await waiting()) < n) { if (Date.now() > end) throw new Error(`fewer than ${n} requests waiting`); await sleep(10); }
}

/** Runs `first` then `second` against a held invoice row; both have read the invoice before it is released. */
async function race(id: string, first: Call, second: Call) {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const isHeld = new Promise<void>((r) => { held = r; });
  const holder = prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${id} FOR UPDATE`;
    held();
    await released;
  }, { timeout: 30000, maxWait: 10000 });
  await isHeld;
  try {
    const a = send(finance, id, first);
    await waitFor(1);
    const b = send(admin, id, second);
    await waitFor(2);
    release();
    await holder;
    return await Promise.all([a, b]);
  } finally {
    release();
    await holder.catch(() => undefined);
  }
}

const invoice = async (status: InvoiceStatus, total = 100) =>
  (await createTestInvoice(companyId, projectId, { status, totalAmount: total, subtotal: total, dueDate: new Date('2099-12-31') })).id;
const row = (id: string) => prisma.invoice.findUnique({ where: { id }, include: { lineItems: true, payments: true } });
const audits = (id: string) => prisma.auditLog.count({ where: { entityType: 'Invoice', entityId: id } });

// The approver sends the version (updatedAt) they reviewed; read before the race starts.
const APPROVE: Call = { method: 'POST', path: '/approve', body: {} };
const seen = async (id: string) => { APPROVE.body = { version: (await prisma.invoice.findUniqueOrThrow({ where: { id } })).updatedAt.toISOString() }; };
const CANCEL: Call = { method: 'POST', path: '/cancel' };
const DISPUTE: Call = { method: 'POST', path: '/dispute', body: { notes: 'Wrong quantity' } };
const EDIT: Call = { method: 'PATCH', path: '', body: { vendorName: 'Changed vendor', totalAmount: 999, subtotal: 999 } };
const ADD_LINE: Call = { method: 'POST', path: '/line-items', body: { description: 'Extra', quantity: 1, unitRate: 50, amount: 50 } };
const PAY_ALL: Call = { method: 'POST', path: '/payments', body: { amount: 100, paymentDate: '2026-12-01', method: 'bank_transfer' } };
const DELETE: Call = { method: 'DELETE', path: '' };

function expectSecondRefused(results: Array<{ statusCode: number; json: () => { code?: string; error?: string } }>) {
  expect(results[0]!.statusCode).toBeLessThan(300);
  expect(results[1]!.statusCode).toBe(409);
  expect(results[1]!.json().code).toBe('CONFLICT');
  expect(results[1]!.json().error).toMatch(/changed by someone else/);
}

describe('the second of two simultaneous changes is refused when the first rules it out', () => {
  it('cancel, then approve: stays cancelled, no approver', async () => {
    const id = await invoice('submitted');
    await seen(id);
    const before = await audits(id);
    expectSecondRefused(await race(id, CANCEL, APPROVE));
    const r = await row(id);
    expect(r).toMatchObject({ status: 'cancelled', approvedAt: null, approvedById: null });
    expect(await audits(id)).toBe(before + 1);
  });

  it('approve, then edit: the approved amount is not changed', async () => {
    const id = await invoice('submitted');
    await seen(id);
    expectSecondRefused(await race(id, APPROVE, EDIT));
    expect(await row(id)).toMatchObject({ status: 'approved', vendorName: 'Test Vendor Ltd' });
    expect(Number((await row(id))!.totalAmount)).toBe(100);
  });

  it('approve, then add a line item: no line item is added', async () => {
    const id = await invoice('submitted');
    await seen(id);
    expectSecondRefused(await race(id, APPROVE, ADD_LINE));
    expect((await row(id))!.lineItems).toHaveLength(0);
  });

  it('final payment, then cancel: stays paid', async () => {
    const id = await invoice('approved');
    expectSecondRefused(await race(id, PAY_ALL, CANCEL));
    expect(await row(id)).toMatchObject({ status: 'paid' });
  });

  it('cancel, then dispute: stays cancelled', async () => {
    const id = await invoice('approved');
    expectSecondRefused(await race(id, CANCEL, DISPUTE));
    expect(await row(id)).toMatchObject({ status: 'cancelled' });
  });

  it('cancel, then a payment: no payment is recorded', async () => {
    const id = await invoice('approved');
    expectSecondRefused(await race(id, CANCEL, PAY_ALL));
    const r = await row(id);
    expect(r).toMatchObject({ status: 'cancelled' });
    expect(r!.payments).toHaveLength(0);
  });

  it('approve, then delete: the approved invoice is kept', async () => {
    const id = await invoice('draft');
    await seen(id);
    expectSecondRefused(await race(id, APPROVE, DELETE));
    expect(await row(id)).toMatchObject({ status: 'approved' });
  });
});

describe('unchanged behaviour', () => {
  it('edit, then an approval of the version seen before the edit: refused, the edit stands unapproved', async () => {
    const id = await invoice('submitted');
    await seen(id);
    const [a, b] = await race(id, EDIT, APPROVE);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(409);
    expect(b.json().code).toBe('INVOICE_CHANGED');
    expect(b.json().error).toBe('This invoice changed since you opened it. Review the updated invoice before approving.');
    const r = await row(id);
    expect(r).toMatchObject({ status: 'submitted', vendorName: 'Changed vendor', approvedById: null, approvedAt: null });
  });

  it('two changes that do not rule each other out both apply, one after the other', async () => {
    const id = await invoice('approved');
    const [a, b] = await race(id, { method: 'POST', path: '/payments', body: { amount: 30, paymentDate: '2026-12-01', method: 'bank_transfer' } }, DISPUTE);
    expect([a.statusCode, b.statusCode]).toEqual([201, 200]);
    const r = await row(id);
    expect(r).toMatchObject({ status: 'disputed' });
    expect(r!.payments).toHaveLength(1);
  });

  it('an action that is not allowed for the status is still 422', async () => {
    const id = await invoice('cancelled');
    expect((await send(finance, id, APPROVE)).statusCode).toBe(422);
    expect((await send(finance, id, PAY_ALL)).statusCode).toBe(422);
    expect((await send(finance, await invoice('paid'), CANCEL)).statusCode).toBe(422);
  });
});
