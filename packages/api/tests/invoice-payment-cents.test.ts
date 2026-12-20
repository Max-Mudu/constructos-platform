/**
 * Payments with cents: the paid amount is added up exactly, and removing a
 * payment does not end a dispute.
 */
import { FastifyInstance } from 'fastify';
import { InvoiceStatus } from '@prisma/client';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { clearDatabase, createTestCompany, createTestInvoice, createTestProject, TestUser } from './helpers/fixtures';

let app: FastifyInstance;
let admin: TestUser;
let companyId: string;
let projectId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  await clearDatabase();
  const a = await createTestCompany(app, 'inv-cents');
  companyId = a.company.id;
  admin = a.admin;
  projectId = (await createTestProject(companyId)).id;
});

afterAll(async () => {
  await clearDatabase();
  await app.close();
  await prisma.$disconnect();
});

const invoice = async (totalAmount: number, status: InvoiceStatus = 'approved', dueDate = '2099-12-31') =>
  (await createTestInvoice(companyId, projectId, { status, totalAmount, subtotal: totalAmount, dueDate: new Date(dueDate) })).id;

const call = (method: 'POST' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url: `/api/v1/invoices/${url}`, headers: { authorization: `Bearer ${admin.accessToken}` }, payload });
const pay = (id: string, amount: number) => call('POST', `${id}/payments`, { amount, paymentDate: '2026-12-01', method: 'bank_transfer' });

async function stored(id: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id }, include: { payments: true } });
  return { status: row.status, paid: row.paidAmount.toFixed(2), payments: row.payments.map((p) => p.amount.toFixed(2)) };
}

describe('payments that settle an invoice to the cent', () => {
  // In floating point 2425.79 + 17908.83 is above 20334.62, and 30295.42 + 46444.32 is below 76739.74.
  it.each([
    [20334.62, [2425.79, 17908.83]],
    [76739.74, [30295.42, 46444.32]],
    [0.3, [0.1, 0.1, 0.1]],
  ])('%d is paid in parts %j', async (total, parts) => {
    const id = await invoice(total);
    for (const part of parts) expect((await pay(id, part)).statusCode).toBe(201);
    expect(await stored(id)).toMatchObject({ status: 'paid', paid: total.toFixed(2) });
  });

  it('one cent more than what is open is refused, and one cent less leaves it partly paid', async () => {
    const id = await invoice(20334.62);
    await pay(id, 2425.79);
    expect((await pay(id, 17908.84)).statusCode).toBe(422);
    expect((await pay(id, 17908.82)).statusCode).toBe(201);
    expect(await stored(id)).toMatchObject({ status: 'partially_paid', paid: '20334.61' });
  });

  it('an amount with more than two decimals is refused', async () => {
    const id = await invoice(100);
    for (const amount of [10.005, 0.001]) {
      const res = await pay(id, amount);
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('A payment has at most two decimals.');
    }
    expect(await stored(id)).toEqual({ status: 'approved', paid: '0.00', payments: [] });
  });
});

describe('removing a payment', () => {
  const removeFirst = async (id: string) => {
    const payment = await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: id }, orderBy: { createdAt: 'asc' } });
    expect((await call('DELETE', `${id}/payments/${payment.id}`)).statusCode).toBe(204);
  };

  it('leaves an invoice in dispute in dispute', async () => {
    const id = await invoice(100);
    await pay(id, 40);
    await pay(id, 10);
    expect((await call('POST', `${id}/dispute`, { notes: 'Two bags short' })).statusCode).toBe(200);
    await removeFirst(id);
    expect(await stored(id)).toEqual({ status: 'disputed', paid: '10.00', payments: ['10.00'] });
    await removeFirst(id);
    expect(await stored(id)).toEqual({ status: 'disputed', paid: '0.00', payments: [] });
  });

  it('adds up the rest exactly', async () => {
    const id = await invoice(0.3);
    await pay(id, 0.1);
    await pay(id, 0.1);
    await pay(id, 0.1);
    await removeFirst(id);
    expect(await stored(id)).toMatchObject({ status: 'partially_paid', paid: '0.20' });
  });
});
