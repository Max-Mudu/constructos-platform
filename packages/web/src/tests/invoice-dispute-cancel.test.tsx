/**
 * Dispute asks for an optional reason in a browser box. Cancel in that box
 * leaves the invoice as it is; OK disputes it, with or without a reason.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';

const mockGet = jest.fn();
const mockDispute = jest.fn();

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  }
  return { ApiError, invoiceApi: { get: (...a: unknown[]) => mockGet(...a), dispute: (...a: unknown[]) => mockDispute(...a) } };
});
jest.mock('next/navigation', () => ({
  ...jest.requireActual('@/__mocks__/next/navigation'),
  useParams: jest.fn(() => ({ invoiceId: 'i1' })),
}));

import type { AuthUser, Invoice } from '@/lib/types';
import { useAuthStore } from '@/store/auth.store';
import InvoiceDetailPage from '@/app/(app)/invoices/[invoiceId]/page';

const invoice = (status: string) => ({
  id: 'i1', companyId: 'c1', projectId: 'p1', invoiceNumber: 'INV-1', vendorName: 'Vendor', vendorType: 'supplier', status,
  dueDate: '2099-01-15T00:00:00.000Z', issueDate: '2026-01-01T00:00:00.000Z', subtotal: '100', taxAmount: '0', totalAmount: '100',
  paidAmount: '0', currency: 'KES', project: { id: 'p1', name: 'P', code: null }, payments: [], lineItems: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}) as unknown as Invoice;

beforeEach(() => {
  mockGet.mockReset().mockResolvedValue({ invoice: invoice('submitted') });
  mockDispute.mockReset().mockResolvedValue({ invoice: invoice('disputed') });
  const user: AuthUser = {
    id: 'me', email: 'me@example.com', firstName: 'Me', lastName: 'User', role: 'finance_officer', companyId: 'c1',
    currency: 'KES', canViewFinance: true, defaultProjectId: null, defaultSiteId: null,
  };
  useAuthStore.setState({ user, accessToken: 't', isHydrated: true });
});

/** Presses Dispute and answers the browser box: null is Cancel, a text is OK. */
async function disputeAnswering(answer: string | null) {
  window.prompt = jest.fn(() => answer);
  await act(async () => { render(<InvoiceDetailPage />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dispute' })); });
  expect(window.prompt).toHaveBeenCalledTimes(1);
}

it('Cancel in the reason box does not dispute the invoice', async () => {
  await disputeAnswering(null);
  expect(mockDispute).not.toHaveBeenCalled();
});

it('OK without a reason disputes the invoice', async () => {
  await disputeAnswering('');
  expect(mockDispute).toHaveBeenCalledWith('i1', undefined);
});

it('OK with a reason sends the reason', async () => {
  await disputeAnswering('Wrong quantity');
  expect(mockDispute).toHaveBeenCalledWith('i1', 'Wrong quantity');
});
