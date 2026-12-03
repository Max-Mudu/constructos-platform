import { Prisma } from '@prisma/client';
import { toCents } from './labour-cost';

/**
 * Budget figures per currency. Every budget line item carries its own
 * currency, and a company's budgets may be in different currencies, so
 * amounts are never added across currencies: there is one entry per currency.
 * Exact decimal arithmetic; each figure is rounded to cents once, at the end.
 */

type DecimalInput = Prisma.Decimal | number | string | null | undefined;

export interface BudgetCurrencyTotal {
  currency:       string;
  totalBudgeted:  number;
  totalCommitted: number;
  totalSpent:     number;
  totalRemaining: number;
}

const dec = (v: DecimalInput) => new Prisma.Decimal(v ?? 0);

/**
 * Totals per currency. `first` (the budget's or the company's currency), when
 * given, is listed first; the others follow by currency code.
 */
export function budgetTotalsByCurrency(
  lines: ReadonlyArray<{
    currency:         string;
    budgetedAmount:   DecimalInput;
    committedAmount?: DecimalInput;
    actualSpend:      DecimalInput;
  }>,
  first?: string,
): BudgetCurrencyTotal[] {
  const sums = new Map<string, { budgeted: Prisma.Decimal; committed: Prisma.Decimal; spent: Prisma.Decimal }>();
  for (const li of lines) {
    const s = sums.get(li.currency) ?? { budgeted: dec(0), committed: dec(0), spent: dec(0) };
    sums.set(li.currency, {
      budgeted:  s.budgeted.add(dec(li.budgetedAmount)),
      committed: s.committed.add(dec(li.committedAmount)),
      spent:     s.spent.add(dec(li.actualSpend)),
    });
  }
  return Array.from(sums, ([currency, s]) => ({
    currency,
    totalBudgeted:  toCents(s.budgeted),
    totalCommitted: toCents(s.committed),
    totalSpent:     toCents(s.spent),
    totalRemaining: toCents(s.budgeted.sub(s.spent)),
  })).sort((a, b) => {
    if (a.currency === first) return -1;
    if (b.currency === first) return 1;
    return a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0;
  });
}

/** "1000.00 KES + 20.00 USD": one amount per currency; "0.00" when there is nothing. */
export function formatBudgetTotals(
  totals: BudgetCurrencyTotal[],
  key: 'totalBudgeted' | 'totalSpent' | 'totalRemaining',
): string {
  if (totals.length === 0) return '0.00';
  return totals.map((t) => `${t[key].toFixed(2)} ${t.currency}`).join(' + ');
}

/** The entry for `currency`, or zeros when nothing is in that currency. */
export function budgetTotalsFor(totals: BudgetCurrencyTotal[], currency: string): BudgetCurrencyTotal {
  return totals.find((t) => t.currency === currency)
    ?? { currency, totalBudgeted: 0, totalCommitted: 0, totalSpent: 0, totalRemaining: 0 };
}
