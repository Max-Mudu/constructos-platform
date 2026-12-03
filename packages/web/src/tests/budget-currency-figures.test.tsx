/**
 * Budget figures are never added across currencies: the budget list shows one
 * figure per currency, each budget card shows its own currency's figures and
 * lists line items in other currencies separately.
 */
import { act, render, screen } from '@testing-library/react';

const mockList = jest.fn();
const mockStats = jest.fn();
const mockGet = jest.fn();

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) {
      super(message);
    }
  }
  return {
    ApiError,
    budgetApi: { list: (...a: unknown[]) => mockList(...a), get: (...a: unknown[]) => mockGet(...a) },
    dashboardApi: { get: (...a: unknown[]) => mockStats(...a) },
    activityApi: { list: () => new Promise(() => {}) },
  };
});
jest.mock('next/navigation', () => ({
  ...jest.requireActual('@/__mocks__/next/navigation'),
  useParams: jest.fn(() => ({ budgetId: 'b1' })),
}));
jest.mock('@/hooks/useSSEEvent', () => ({ useSSEEvent: jest.fn() }));

import type { AuthUser, Budget, BudgetListItem, BudgetSummary } from '@/lib/types';
import { useAuthStore } from '@/store/auth.store';
import { budgetTotalsByCurrency, joinByCurrency, otherCurrenciesNote } from '@/lib/budget-figures';
import BudgetPage from '@/app/(app)/budget/page';
import BudgetDetailPage from '@/app/(app)/budget/[budgetId]/page';
import DashboardPage from '@/app/(app)/dashboard/page';

const line = (id: string, budgetedAmount: string, actualSpend: string, currency?: string) =>
  ({ id, category: 'labour' as const, budgetedAmount, committedAmount: '0', actualSpend, ...(currency && { currency }) });

const budget = (id: string, name: string, currency: string, lineItems: BudgetListItem['lineItems']): BudgetListItem => ({
  id, companyId: 'c1', projectId: `p-${id}`, name, currency, status: 'draft', approvedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  project: { id: `p-${id}`, name: `Project ${id}`, code: null }, createdBy: null, approvedBy: null, lineItems,
});

beforeEach(() => {
  mockList.mockReset();
  const user: AuthUser = {
    id: 'me', email: 'me@example.com', firstName: 'Me', lastName: 'User', role: 'finance_officer', companyId: 'c1',
    currency: 'USD', canViewFinance: true, defaultProjectId: null, defaultSiteId: null,
  };
  useAuthStore.setState({ user, accessToken: 't', isHydrated: true });
});

describe('budget figure helpers', () => {
  it('totals per currency, the given one first, exact to the cent', () => {
    const t = budgetTotalsByCurrency([
      line('1', '0.10', '0', 'USD'), line('2', '50000', '60000', 'KES'), line('3', '0.20', '0.05', 'USD'), line('4', '9', '1'),
    ], 'USD');
    expect(t).toEqual([
      { currency: 'USD', totalBudgeted: 9.3, totalSpent: 1.05, totalRemaining: 8.25 },
      { currency: 'KES', totalBudgeted: 50000, totalSpent: 60000, totalRemaining: -10000 },
    ]);
    expect(otherCurrenciesNote(t, 'USD')).toMatch(/KES/);
    expect(otherCurrenciesNote(t.slice(0, 1), 'USD')).toBeNull();
    expect(joinByCurrency(t, 'totalBudgeted', 'USD')).toMatch(/^\$9\.30 \+ KES\s?50,000\.00$/);
  });
});

describe('budget list page', () => {
  it('shows one total per currency, never a mixed sum', async () => {
    mockList.mockResolvedValue({ budgets: [
      budget('a', 'Dollar budget', 'USD', [line('1', '1000', '200', 'USD')]),
      budget('b', 'Shilling budget', 'KES', [line('2', '50000', '60000', 'KES')]),
    ] });
    await act(async () => { render(<BudgetPage />); });

    const total = screen.getByText('Total Budgeted').parentElement!.parentElement!;
    expect(total.textContent).toMatch(/\$1K/);
    expect(total.textContent).toMatch(/KES\s?50K/);
    expect(total.textContent).not.toMatch(/51/);
    expect(screen.getByText('Overspend Alerts').parentElement!.parentElement!.textContent).toMatch(/1/);
  });

  it("a budget card shows its own currency's figures and lists other-currency lines separately", async () => {
    mockList.mockResolvedValue({ budgets: [
      budget('k', 'Mixed budget', 'KES', [line('1', '1000', '400', 'KES'), line('2', '300', '450', 'USD')]),
    ] });
    await act(async () => { render(<BudgetPage />); });

    const card = screen.getByText('Mixed budget').closest('a')!;
    expect(card.textContent).toMatch(/KES\s?1,000/);
    expect(card.textContent).not.toMatch(/1,300/);
    expect(card.textContent).toMatch(/Other currencies: \$300\.00 budgeted · \$450\.00 spent \(150% used\)/);
    expect(card.textContent).toMatch(/Overspend detected/); // the USD line
  });
});

describe('dashboard budget widget', () => {
  const entry = (currency: string, totalBudgeted: number, totalSpent: number) =>
    ({ currency, totalBudgeted, totalSpent, totalRemaining: totalBudgeted - totalSpent });

  async function widget(byCurrency: ReturnType<typeof entry>[] | null, main: ReturnType<typeof entry> | null) {
    const none = byCurrency === null;
    const count = { total: 0, active: 0 };
    mockStats.mockResolvedValue({ stats: {
      projects: { ...count, onHold: 0, planning: 0, completed: 0, archived: 0, recent: [] },
      workers: count,
      attendance: { todayTotal: 0, todayPresent: 0, todayRate: 0 },
      labour: { thisWeekHours: 0, thisMonthCost: null },
      invoices: { total: null, totalValue: null, totalPaid: null, outstanding: null, overdueCount: null, pendingApproval: null },
      budget: {
        totalBudgeted: main?.totalBudgeted ?? null, totalSpent: main?.totalSpent ?? null, totalRemaining: main?.totalRemaining ?? null,
        budgetsCount: none ? null : 2, overspendCount: none ? null : 0, byCurrency,
      },
      deliveries: { thisMonthCount: 0, pendingInspectionCount: 0, totalCount: 0 },
      contractors: { total: 0, activeSchedules: 0 },
      instructions: { open: 0, critical: 0 },
      notifications: { unread: 0 },
    } });
    await act(async () => { render(<DashboardPage />); });
    return document.body.textContent ?? '';
  }

  it('shows each currency with its own utilisation, never a mixed figure', async () => {
    const usd = entry('USD', 10000, 2500);
    const text = await widget([usd, entry('KES', 1000000, 600000)], usd);
    expect(text).toMatch(/\$10K/);
    expect(text).toMatch(/Budget utilisation25%/);
    expect(text).toMatch(/Figures in USD\. Other currencies: KES\s?1M budgeted · KES\s?600K spent \(60% used\)/);
    expect(text).not.toMatch(/1\.01M|1\.0M/);
  });

  it('shows the currency in use when nothing is budgeted in the company currency', async () => {
    const text = await widget([entry('KES', 1000000, 600000)], entry('USD', 0, 0));
    expect(text).toMatch(/KES\s?1M/);
    expect(text).toMatch(/Budget utilisation60%/);
    expect(text).not.toMatch(/Other currencies/);
  });

  it('gives no utilisation where nothing is budgeted in that currency', async () => {
    const usd = entry('USD', 10000, 2500);
    const text = await widget([usd, entry('KES', 0, 500)], usd);
    expect(text).toMatch(/KES\s?0 budgeted · KES\s?500 spent/);
    expect(text).not.toMatch(/500 spent \(/);
  });

  it('stays hidden for a caller without finance access', async () => {
    const text = await widget(null, null);
    expect(text).not.toMatch(/Budget utilisation|Other currencies/);
  });
});

describe('nothing budgeted in the budget currency', () => {
  it('the card shows no utilisation figure', async () => {
    mockList.mockResolvedValue({ budgets: [budget('k', 'Other lines', 'KES', [line('1', '0', '500', 'KES'), line('2', '300', '30', 'USD')])] });
    await act(async () => { render(<BudgetPage />); });
    const card = screen.getByText('Other lines').closest('a')!;
    expect(card.textContent).not.toMatch(/0\.0%/);
    expect(card.textContent).not.toMatch(/Spend\d/);
    expect(card.textContent).toMatch(/Overspend detected/);
    expect(card.textContent).toMatch(/\(10% used\)/);
  });
});

describe('budget detail page', () => {
  const KES = { currency: 'KES', totalBudgeted: 1000, totalCommitted: 0, totalSpent: 400, totalRemaining: 600 };

  async function detail(usdBudgeted: number, usdSpent: number, kes = KES) {
    const item = (id: string, currency: string, category: string, budgeted: number, spent: number) => ({
      ...line(id, String(budgeted), String(spent), currency), category, description: `Line ${id}`, quantity: null, unit: null,
      unitRate: null, notes: null, consultantCostEntry: null, marketingBudgetEntry: null,
    });
    const b = {
      ...budget('b1', 'Detail', 'KES', []), notes: null, variationOrders: [],
      lineItems: [item('k', 'KES', 'labour', kes.totalBudgeted, kes.totalSpent), item('u', 'USD', 'materials', usdBudgeted, usdSpent)],
    } as unknown as Budget;
    const summary: BudgetSummary = {
      ...kes, variance: kes.totalRemaining, overspend: kes.totalSpent > kes.totalBudgeted, variationImpact: 0,
      adjustedBudget: kes.totalBudgeted, categories: {},
      byCurrency: [kes, { currency: 'USD', totalBudgeted: usdBudgeted, totalCommitted: 0, totalSpent: usdSpent, totalRemaining: usdBudgeted - usdSpent }],
    };
    mockGet.mockResolvedValue({ budget: b, summary });
    await act(async () => { render(<BudgetDetailPage />); });
    return document.body.textContent ?? '';
  }

  it('keeps currencies apart and hides the bar of a category with nothing in the budget currency', async () => {
    const text = await detail(300, 30);
    expect(text).toMatch(/The figures above are in KES\. Line items in other currencies: \$300\.00 budgeted · \$30\.00 spent \(10% used\)/);
    expect(text).toMatch(/1 line item in another currency, not included in these figures/);
    expect(text).not.toMatch(/1,300|430/);
    expect(text).not.toMatch(/Overspend detected/);
    expect(screen.getAllByTestId('category-utilisation')).toHaveLength(1);
  });

  it('alerts on overspend in another currency, as the budget card does', async () => {
    const text = await detail(300, 450);
    expect(text).toMatch(/Overspend detected\. Actual spend \(USD 450\) exceeds budget \(USD 300\) by USD 150\./);
    expect(text).not.toMatch(/Actual spend \(KES/);
  });

  it('alerts on overspend in the budget currency', async () => {
    const text = await detail(300, 30, { ...KES, totalSpent: 1200, totalRemaining: -200 });
    expect(text).toMatch(/Actual spend \(KES 1,200\) exceeds budget \(KES 1,000\) by KES 200\./);
  });
});
