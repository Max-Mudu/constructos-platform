/**
 * Budget figures are never added across currencies.
 *
 * GET /budgets/:id summary: totalBudgeted / totalCommitted / totalSpent /
 * totalRemaining / variance / overspend / categories / adjustedBudget cover the
 * line items in the budget's currency; byCurrency has one entry per line-item
 * currency (budget currency first).
 *
 * GET /dashboard stats.budget: totalBudgeted / totalSpent / totalRemaining are
 * the company currency's figures; byCurrency has one entry per line-item
 * currency (company currency first). Counts (budgets, overspend) cover all.
 */
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import {
  createTestCompany,
  createTestProject,
  createTestBudget,
  createTestLineItem,
  clearDatabase,
  TestUser,
} from './helpers/fixtures';
import { budgetTotalsByCurrency } from '../src/utils/budget-totals';

let app: FastifyInstance;
let admin: TestUser;
let companyId: string;
let projectId: string;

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
  const a = await createTestCompany(app, 'budget-ccy'); // company currency USD
  companyId = a.company.id;
  admin = a.admin;
  projectId = (await createTestProject(companyId)).id;
});

async function line(budgetId: string, currency: string, budgetedAmount: number, actualSpend: number, category: 'labour' | 'materials' = 'labour') {
  const li = await createTestLineItem(budgetId, companyId, projectId, { budgetedAmount, actualSpend, committedAmount: actualSpend, category });
  await prisma.budgetLineItem.update({ where: { id: li.id }, data: { currency } });
}

const get = (url: string) => app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${admin.accessToken}` } });

describe('budget summary', () => {
  it('headline figures cover the budget currency only; byCurrency lists every currency', async () => {
    const budget = await createTestBudget(companyId, projectId, { currency: 'KES' });
    await line(budget.id, 'KES', 100000, 40000, 'labour');
    await line(budget.id, 'KES', 50000, 10000, 'materials');
    await line(budget.id, 'USD', 300, 450, 'labour');

    const res = await get(`/budgets/${budget.id}`);
    expect(res.statusCode).toBe(200);
    const s = res.json().summary;
    expect(s.totalBudgeted).toBe(150000);
    expect(s.totalSpent).toBe(50000);
    expect(s.totalCommitted).toBe(50000);
    expect(s.totalRemaining).toBe(100000);
    expect(s.variance).toBe(100000);
    expect(s.overspend).toBe(false);
    expect(s.categories.labour).toEqual({ budgeted: 100000, committed: 40000, spent: 40000 });
    expect(s.byCurrency).toEqual([
      { currency: 'KES', totalBudgeted: 150000, totalCommitted: 50000, totalSpent: 50000, totalRemaining: 100000 },
      { currency: 'USD', totalBudgeted: 300,    totalCommitted: 450,   totalSpent: 450,   totalRemaining: -150 },
    ]);
  });

  it('a budget whose lines are all in its currency is unchanged, with one byCurrency entry', async () => {
    const budget = await createTestBudget(companyId, projectId);
    await line(budget.id, 'USD', 1000.10, 200.05);
    await line(budget.id, 'USD', 0.20, 0.10);
    const s = (await get(`/budgets/${budget.id}`)).json().summary;
    expect(s.totalBudgeted).toBe(1000.3);
    expect(s.totalSpent).toBe(200.15);
    expect(s.totalRemaining).toBe(800.15);
    expect(s.byCurrency).toEqual([{ currency: 'USD', totalBudgeted: 1000.3, totalCommitted: 200.15, totalSpent: 200.15, totalRemaining: 800.15 }]);
  });

  it('overspend is judged in the budget currency, not on a mixed sum', async () => {
    const budget = await createTestBudget(companyId, projectId, { currency: 'KES' });
    await line(budget.id, 'KES', 1000, 1200);
    await line(budget.id, 'USD', 5000, 0);
    const s = (await get(`/budgets/${budget.id}`)).json().summary;
    expect(s.overspend).toBe(true);
    expect(s.variance).toBe(-200);
  });
});

describe('dashboard budget figures', () => {
  it('company-currency figures plus one entry per currency; no mixed sum', async () => {
    const usd = await createTestBudget(companyId, projectId, { currency: 'USD' });
    await line(usd.id, 'USD', 1000, 200);
    const second = (await createTestProject(companyId, 'Second')).id;
    const kes = await createTestBudget(companyId, second, { currency: 'KES' });
    const li = await createTestLineItem(kes.id, companyId, second, { budgetedAmount: 50000, actualSpend: 60000 });
    await prisma.budgetLineItem.update({ where: { id: li.id }, data: { currency: 'KES' } });

    const res = await get('/dashboard');
    expect(res.statusCode).toBe(200);
    const b = res.json().stats.budget;
    expect(b.totalBudgeted).toBe(1000);
    expect(b.totalSpent).toBe(200);
    expect(b.totalRemaining).toBe(800);
    expect(b.budgetsCount).toBe(2);
    expect(b.overspendCount).toBe(1);
    expect(b.byCurrency).toEqual([
      { currency: 'USD', totalBudgeted: 1000,  totalSpent: 200,   totalRemaining: 800 },
      { currency: 'KES', totalBudgeted: 50000, totalSpent: 60000, totalRemaining: -10000 },
    ]);
  });

  it('with no line items in the company currency the headline figures are 0, the others are listed', async () => {
    const kes = await createTestBudget(companyId, projectId, { currency: 'KES' });
    await line(kes.id, 'KES', 700, 100);
    const b = (await get('/dashboard')).json().stats.budget;
    expect(b.totalBudgeted).toBe(0);
    expect(b.byCurrency).toEqual([{ currency: 'KES', totalBudgeted: 700, totalSpent: 100, totalRemaining: 600 }]);
  });
});

describe('reports', () => {
  it('budget report and Project Health give one amount per currency', async () => {
    const budget = await createTestBudget(companyId, projectId, { currency: 'KES' });
    await line(budget.id, 'KES', 1000000, 600000);
    await line(budget.id, 'USD', 10000, 2500);

    const report = (await get('/reports/budget')).json().report;
    const summary = Object.fromEntries((report.summary as Array<{ label: string; value: string }>).map((s) => [s.label, s.value]));
    expect(summary['Total Budgeted']).toBe('1000000.00 KES + 10000.00 USD');
    expect(summary['Total Spent']).toBe('600000.00 KES + 2500.00 USD');
    expect(summary['Total Remaining']).toBe('400000.00 KES + 7500.00 USD');

    const health = (await get('/reports/project-health')).json().report;
    const row = health.rows[0] as string[];
    expect(row[health.columns.indexOf('Budget')]).toBe('1000000.00 KES + 10000.00 USD');
    expect(row[health.columns.indexOf('Spent')]).toBe('600000.00 KES + 2500.00 USD');
  });
});

describe('budgetTotalsByCurrency', () => {
  it('puts the given currency first, then the rest by code, and adds exactly', () => {
    const totals = budgetTotalsByCurrency([
      { currency: 'USD', budgetedAmount: '0.10', actualSpend: '0' },
      { currency: 'EUR', budgetedAmount: 5, actualSpend: 1 },
      { currency: 'USD', budgetedAmount: '0.20', actualSpend: '0.30' },
      { currency: 'KES', budgetedAmount: 9, actualSpend: 9 },
    ], 'KES');
    expect(totals.map((t) => t.currency)).toEqual(['KES', 'EUR', 'USD']);
    expect(totals[2]).toEqual({ currency: 'USD', totalBudgeted: 0.3, totalCommitted: 0, totalSpent: 0.3, totalRemaining: 0 });
  });
});
