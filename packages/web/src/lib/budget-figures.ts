import { formatMoney } from './utils';

/**
 * Budget figures per currency. Budget line items each carry a currency and a
 * company's budgets may be in different currencies, so amounts are never
 * added across currencies (same rule as the API's utils/budget-totals.ts).
 */
export interface BudgetCurrencyTotal {
  currency:       string;
  totalBudgeted:  number;
  totalSpent:     number;
  totalRemaining: number;
}

type Amount = string | number | null | undefined;
const cents = (v: Amount) => Math.round(Number(v ?? 0) * 100);

/**
 * Totals per currency, `first` listed first and the others by currency code.
 * A line without a currency (older API) counts as `first`.
 */
export function budgetTotalsByCurrency(
  lines: ReadonlyArray<{ currency?: string | null; budgetedAmount: Amount; actualSpend: Amount }>,
  first: string,
): BudgetCurrencyTotal[] {
  const sums = new Map<string, { budgeted: number; spent: number }>();
  for (const li of lines) {
    const c = li.currency || first;
    const s = sums.get(c) ?? { budgeted: 0, spent: 0 };
    sums.set(c, { budgeted: s.budgeted + cents(li.budgetedAmount), spent: s.spent + cents(li.actualSpend) });
  }
  return Array.from(sums, ([currency, s]) => ({
    currency,
    totalBudgeted:  s.budgeted / 100,
    totalSpent:     s.spent / 100,
    totalRemaining: (s.budgeted - s.spent) / 100,
  })).sort((a, b) => {
    if (a.currency === first) return -1;
    if (b.currency === first) return 1;
    return a.currency.localeCompare(b.currency);
  });
}

/** The entry for `currency`, or zeros. */
export function totalsFor(totals: BudgetCurrencyTotal[], currency: string): BudgetCurrencyTotal {
  return totals.find((t) => t.currency === currency)
    ?? { currency, totalBudgeted: 0, totalSpent: 0, totalRemaining: 0 };
}

/** Share of the budget spent, in percent; null when nothing is budgeted (no reliable figure). */
export function utilisation(t: BudgetCurrencyTotal): number | null {
  return t.totalBudgeted > 0 ? Math.round((t.totalSpent / t.totalBudgeted) * 100) : null;
}

/** Currencies in which more was spent than budgeted (the one overspend rule of every budget screen). */
export function overspentIn(totals: BudgetCurrencyTotal[]): BudgetCurrencyTotal[] {
  return totals.filter((t) => t.totalSpent > t.totalBudgeted);
}

/** "KES 50,000 budgeted · KES 60,000 spent (120% used)" for each currency other than `main`, joined with "; ". */
export function otherCurrenciesNote(
  totals: BudgetCurrencyTotal[],
  main: string,
  options?: Intl.NumberFormatOptions,
): string | null {
  const others = totals.filter((t) => t.currency !== main);
  if (others.length === 0) return null;
  return others
    .map((t) => `${formatMoney(t.totalBudgeted, t.currency, options)} budgeted · ${formatMoney(t.totalSpent, t.currency, options)} spent${utilisation(t) === null ? '' : ` (${utilisation(t)}% used)`}`)
    .join('; ');
}

/** One figure per currency, joined with " + " ("0" formatted in `fallback` when empty). */
export function joinByCurrency(
  totals: BudgetCurrencyTotal[],
  key: 'totalBudgeted' | 'totalSpent' | 'totalRemaining',
  fallback: string,
  options?: Intl.NumberFormatOptions,
): string {
  if (totals.length === 0) return formatMoney(0, fallback, options);
  return totals.map((t) => formatMoney(t[key], t.currency, options)).join(' + ');
}
