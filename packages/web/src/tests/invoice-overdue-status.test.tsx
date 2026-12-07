/**
 * "Overdue" on the invoice screens is the API status. An open invoice past its
 * due date with another status gets a "Past due" hint and is not counted.
 */
import { act, render, screen } from '@testing-library/react';

const mockList = jest.fn();
const mockGet = jest.fn();

jest.mock('@/lib/api', () => {
  class ApiError extends Error {}
  return { ApiError, invoiceApi: { list: (...a: unknown[]) => mockList(...a), get: (...a: unknown[]) => mockGet(...a) } };
});
jest.mock('next/navigation', () => ({
  ...jest.requireActual('@/__mocks__/next/navigation'),
  useParams: jest.fn(() => ({ invoiceId: 'i1' })),
}));

import type { AuthUser, Invoice, InvoiceListItem, InvoiceStatus } from '@/lib/types';
import { useAuthStore } from '@/store/auth.store';
import { isOverdue, pastDueHint } from '@/lib/invoice-due';
import InvoicesPage from '@/app/(app)/invoices/page';
import InvoiceDetailPage from '@/app/(app)/invoices/[invoiceId]/page';

const invoice = (id: string, status: InvoiceStatus, dueDate = '2026-01-15T00:00:00.000Z') => ({
  id, companyId: 'c1', projectId: 'p1', invoiceNumber: `INV-${id}`, vendorName: 'Vendor', vendorType: 'supplier', status, dueDate,
  issueDate: '2026-01-01T00:00:00.000Z', subtotal: '100', taxAmount: '0', totalAmount: '100', paidAmount: '0', currency: 'KES',
  project: { id: 'p1', name: 'P', code: null }, payments: [], lineItems: [], _count: { lineItems: 0, payments: 0 },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

beforeEach(() => {
  const user: AuthUser = {
    id: 'me', email: 'me@example.com', firstName: 'Me', lastName: 'User', role: 'finance_officer', companyId: 'c1',
    currency: 'KES', canViewFinance: true, defaultProjectId: null, defaultSiteId: null,
  };
  useAuthStore.setState({ user, accessToken: 't', isHydrated: true });
});

it('only the overdue status is overdue; the hint covers open invoices past their due date', () => {
  const all: InvoiceStatus[] = ['draft', 'submitted', 'approved', 'partially_paid', 'paid', 'overdue', 'disputed', 'cancelled'];
  expect(all.filter((s) => isOverdue(invoice('x', s)))).toEqual(['overdue']);
  expect(all.filter((s) => pastDueHint(invoice('x', s)) !== null)).toEqual(['submitted', 'approved', 'partially_paid']);
  expect(pastDueHint(invoice('x', 'submitted', '2099-01-01T00:00:00.000Z'))).toBeNull();
});

it('the invoices page counts the API status and shows a hint on a submitted invoice past its due date', async () => {
  mockList.mockResolvedValue({ invoices: [invoice('1', 'overdue'), invoice('2', 'overdue'), invoice('3', 'submitted')] as unknown as InvoiceListItem[] });
  await act(async () => { render(<InvoicesPage />); });
  const counter = screen.getAllByText(/^Overdue$/).map((e) => e.parentElement!.parentElement!.textContent).find((t) => /\d/.test(t ?? ''));
  expect(counter).toMatch(/[^0-9]2Overdue$/);
  const card = screen.getByText('INV-3').closest('a')!;
  expect(card.textContent).toMatch(/Past due, awaiting approval/);
  expect(card.textContent).not.toMatch(/Overdue/);
  expect(screen.getByText('INV-1').closest('a')!.textContent).toMatch(/Overdue — due/);
});

it('the detail page shows the hint, not the overdue alert, for a submitted invoice', async () => {
  mockGet.mockResolvedValue({ invoice: invoice('1', 'submitted') as unknown as Invoice });
  await act(async () => { render(<InvoiceDetailPage />); });
  expect(screen.getByText(/Past due, awaiting approval/)).toBeInTheDocument();
  expect(screen.queryByText(/This invoice is overdue/)).toBeNull();
});
