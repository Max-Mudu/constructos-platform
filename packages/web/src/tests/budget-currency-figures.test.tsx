/**
 * Budget figures are never added across currencies: the budget list shows one
 * figure per currency, each budget card shows its own currency's figures and
 * lists line items in other currencies separately.
 */
import { act, render, screen } from '@testing-library/react';

const mockList = jest.fn();
const mockStats = jest.fn();

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) {
      super(message);
    }
  }
  return {
    ApiError,
    budgetApi: { list: (...a: unknown[]) => mockList(...a) },
    dashboardApi: { get: (...a: unknown[]) => mockStats(...a) },
    activityApi: { list: () => new Promise(() => {}) },
  };
});
jest.mock('@/hooks/useSSEEvent', () => ({ useSSEEvent: jest.fn() }));

import type { AuthUser, BudgetListItem } from '@/lib/types';
import { useAuthStore } from '@/store/auth.store';
import { budgetTotalsByCurrency, joinByCurrency, otherCurrenciesNote } from '@/lib/budget-figures';
import BudgetPage from '@/app/(app)/budget/page';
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
