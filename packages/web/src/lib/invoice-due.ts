import type { InvoiceStatus } from './types';

type DueInvoice = { status: InvoiceStatus; dueDate: string };

/** Overdue is the API's status, so every screen, filter and report counts the same invoices. */
export function isOverdue(inv: DueInvoice): boolean {
  return inv.status === 'overdue';
}

/**
 * A hint for an open invoice whose due date has passed but whose status is not
 * overdue. It is never counted as overdue.
 */
export function pastDueHint(inv: DueInvoice): string | null {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (!['submitted', 'approved', 'partially_paid'].includes(inv.status) || new Date(inv.dueDate) >= today) return null;
  return `Past due${inv.status === 'submitted' ? ', awaiting approval' : ''} (due ${new Date(inv.dueDate).toLocaleDateString()})`;
}
