/**
 * Approving from the invoice page sends the version on screen (updatedAt). When
 * the API answers 409 because the invoice changed, the page shows the message
 * and loads the current invoice.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';

const mockGet = jest.fn();
const mockApprove = jest.fn();

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  }
  return { ApiError, invoiceApi: { get: (...a: unknown[]) => mockGet(...a), approve: (...a: unknown[]) => mockApprove(...a) } };
});
jest.mock('next/navigation', () => ({
  ...jest.requireActual('@/__mocks__/next/navigation'),
  useParams: jest.fn(() => ({ invoiceId: 'i1' })),
}));

import { ApiError } from '@/lib/api';
import type { AuthUser, Invoice } from '@/lib/types';
import { useAuthStore } from '@/store/auth.store';
import InvoiceDetailPage from '@/app/(app)/invoices/[invoiceId]/page';

const invoice = (totalAmount: string, updatedAt: string, status = 'submitted') => ({
  id: 'i1', companyId: 'c1', projectId: 'p1', invoiceNumber: 'INV-1', vendorName: 'Vendor', vendorType: 'supplier', status,
  dueDate: '2099-01-15T00:00:00.000Z', issueDate: '2026-01-01T00:00:00.000Z', subtotal: totalAmount, taxAmount: '0', totalAmount,
  paidAmount: '0', currency: 'KES', project: { id: 'p1', name: 'P', code: null }, payments: [], lineItems: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt,
}) as unknown as Invoice;

beforeEach(() => {
  mockGet.mockReset();
  mockApprove.mockReset();
  const user: AuthUser = {
    id: 'me', email: 'me@example.com', firstName: 'Me', lastName: 'User', role: 'finance_officer', companyId: 'c1',
    currency: 'KES', canViewFinance: true, defaultProjectId: null, defaultSiteId: null,
  };
  useAuthStore.setState({ user, accessToken: 't', isHydrated: true });
});

async function clickApprove() {
  await act(async () => { render(<InvoiceDetailPage />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Approve/ })); });
}

it('sends the version on screen', async () => {
  mockGet.mockResolvedValue({ invoice: invoice('100', '2026-12-04T08:00:00.123Z') });
  mockApprove.mockResolvedValue({ invoice: invoice('100', '2026-12-04T08:01:00.000Z', 'approved') });
  await clickApprove();
  expect(mockApprove).toHaveBeenCalledWith('i1', '2026-12-04T08:00:00.123Z');
});

it('on 409 it shows the message and loads the current invoice', async () => {
  mockGet
    .mockResolvedValueOnce({ invoice: invoice('100', '2026-12-04T08:00:00.123Z') })
    .mockResolvedValueOnce({ invoice: invoice('999', '2026-12-04T08:00:30.000Z') });
  const message = 'This invoice changed since you opened it. Review the updated invoice before approving.';
  mockApprove.mockRejectedValue(new (ApiError as unknown as new (s: number, c: string, m: string) => Error)(409, 'INVOICE_CHANGED', message));
  await clickApprove();
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(mockGet).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toMatch(/999/);
});
