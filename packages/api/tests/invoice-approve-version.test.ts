/**
 * An approval applies to the invoice version the approver reviewed.
 *
 * POST /invoices/:id/approve carries `version`: the invoice's updatedAt as
 * returned by GET. When the invoice changed after that (an edit of amount,
 * currency, vendor or dates, or a line item added or removed), or no version is
 * sent (an older app), the approval is refused with 409 and nothing is written.
 * Roles and transitions are unchanged. The simultaneous case is in
 * invoice-status-races.test.ts.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { createTestCompany, createTestUser, createTestProject, createTestInvoice, assignUserToProject, clearDatabase, TestUser } from './helpers/fixtures';

let app: FastifyInstance;
let finance: TestUser;
let pm: TestUser;
let companyId: string;
let projectId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  const a = await createTestCompany(app, 'inv-approve-version');
  companyId = a.company.id;
  projectId = (await createTestProject(companyId)).id;
  finance = await createTestUser(app, companyId, 'finance_officer', 'inv-av-fo', { canViewFinance: true });
  pm = await createTestUser(app, companyId, 'project_manager', 'inv-av-pm', { canViewFinance: true });
  await assignUserToProject(companyId, projectId, pm.id);
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

const call = (user: TestUser, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url: `/api/v1/invoices${path}`, headers: { authorization: `Bearer ${user.accessToken}` }, ...(payload && { payload }) });

const submitted = async () => (await createTestInvoice(companyId, projectId, { status: 'submitted', totalAmount: 100, subtotal: 100 })).id;
/** What an approver's screen holds after opening the invoice. */
const open = async (id: string) => (await call(finance, 'GET', `/${id}`)).json().invoice as { updatedAt: string; totalAmount: string; lineItems: Array<{ id: string }> };
const approve = (id: string, version?: unknown) => call(finance, 'POST', `/${id}/approve`, version === undefined ? {} : { version });

async function expectNotApproved(id: string) {
  const r = await prisma.invoice.findUniqueOrThrow({ where: { id } });
  expect(r).toMatchObject({ status: 'submitted', approvedAt: null, approvedById: null });
}

it('the version just opened approves (200), with the approver recorded', async () => {
  const id = await submitted();
  const res = await approve(id, (await open(id)).updatedAt);
  expect(res.statusCode).toBe(200);
  expect(res.json().invoice).toMatchObject({ status: 'approved', approvedById: finance.id });
});

it.each([
  ['the amount', (id: string) => call(pm, 'PATCH', `/${id}`, { totalAmount: 999, subtotal: 999 })],
  ['the currency', (id: string) => call(pm, 'PATCH', `/${id}`, { currency: 'EUR' })],
  ['the vendor', (id: string) => call(pm, 'PATCH', `/${id}`, { vendorName: 'Someone else' })],
  ['the due date', (id: string) => call(pm, 'PATCH', `/${id}`, { dueDate: '2027-03-01' })],
  ['a new line item', (id: string) => call(pm, 'POST', `/${id}/line-items`, { description: 'Extra', quantity: 1, unitRate: 50, amount: 50 })],
])('an edit of %s after the approver opened it: 409, not approved; approving the reloaded invoice works', async (_what, change) => {
  const id = await submitted();
  const seen = await open(id);
  await new Promise((r) => setTimeout(r, 5));
  expect((await change(id)).statusCode).toBeLessThan(300);

  const res = await approve(id, seen.updatedAt);
  expect(res.statusCode).toBe(409);
  expect(res.json()).toEqual({ code: 'INVOICE_CHANGED', error: 'This invoice changed since you opened it. Review the updated invoice before approving.' });
  await expectNotApproved(id);

  expect((await approve(id, (await open(id)).updatedAt)).statusCode).toBe(200);
});

it('removing a line item after the approver opened it: 409', async () => {
  const id = await submitted();
  expect((await call(pm, 'POST', `/${id}/line-items`, { description: 'Extra', quantity: 1, unitRate: 50, amount: 50 })).statusCode).toBeLessThan(300);
  const seen = await open(id);
  await new Promise((r) => setTimeout(r, 5));
  expect((await call(pm, 'DELETE', `/${id}/line-items/${seen.lineItems[0]!.id}`)).statusCode).toBeLessThan(300);
  expect((await approve(id, seen.updatedAt)).json().code).toBe('INVOICE_CHANGED');
  await expectNotApproved(id);
});

it.each([
  ['no version (an older app)', undefined, 'INVOICE_VERSION_REQUIRED'],
  ['an empty version', '', 'INVOICE_VERSION_REQUIRED'],
  ['a version that is not a date', 'yesterday', 'INVOICE_CHANGED'],
  ['a number', 12345, 'INVOICE_VERSION_REQUIRED'],
])('%s: 409, not approved', async (_what, version, code) => {
  const id = await submitted();
  const res = await approve(id, version);
  expect(res.statusCode).toBe(409);
  expect(res.json().code).toBe(code);
  if (code === 'INVOICE_VERSION_REQUIRED') expect(res.json().error).toMatch(/Reload the invoice/);
  await expectNotApproved(id);
});

it('roles and transitions are unchanged: 403 for a project manager, 422 for a cancelled invoice', async () => {
  const id = await submitted();
  const version = (await open(id)).updatedAt;
  expect((await call(pm, 'POST', `/${id}/approve`, { version })).statusCode).toBe(403);
  const cancelled = (await createTestInvoice(companyId, projectId, { status: 'cancelled' })).id;
  expect((await approve(cancelled, (await open(cancelled)).updatedAt)).statusCode).toBe(422);
  await expectNotApproved(id);
});
