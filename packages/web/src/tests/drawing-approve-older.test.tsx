/**
 * A drawing's page offers "Approve" only for revisions that can become the
 * valid one: an older one never can (the API refuses it as well).
 */
import { act, render, screen, within } from '@testing-library/react';

const mockGet = jest.fn();
jest.mock('@/lib/api', () => ({
  ApiError: class ApiError extends Error {},
  drawingApi: { get: (...a: unknown[]) => mockGet(...a) },
}));
jest.mock('next/navigation', () => ({
  ...jest.requireActual('@/__mocks__/next/navigation'),
  useParams: jest.fn(() => ({ drawingId: 'd1' })),
  useSearchParams: jest.fn(() => new URLSearchParams('projectId=p1')),
}));

import type { AuthUser } from '@/lib/types';
import { useAuthStore } from '@/store/auth.store';
import DrawingDetailPage from '@/app/(app)/drawings/[drawingId]/page';

const revision = (revisionNumber: string, day: number, status: string) => ({
  id: revisionNumber, revisionNumber, status, createdAt: `2026-11-0${day}T08:00:00.000Z`, issueDate: null, approvedBy: null, approvedAt: null,
  notes: null, fileUrl: '/uploads/x.pdf', fileName: 'x.pdf', fileSizeBytes: 1024, fileType: 'application/pdf',
});

/** The numbers of the revisions that have an Approve button. */
async function offered(currentRevisionId: string | null, revisions: object[]): Promise<string[]> {
  const createdBy = { id: 'me', firstName: 'Me', lastName: 'User' };
  mockGet.mockResolvedValue({ drawing: { id: 'd1', drawingNumber: 'A-101', title: 'Plan', currentRevisionId, revisions, site: null, createdBy, createdAt: '2026-11-01T08:00:00.000Z' } });
  await act(async () => { render(<DrawingDetailPage />); });
  return screen.getAllByRole('group', { name: /^Revision / })
    .filter((card) => within(card).queryByRole('button', { name: 'Approve' }) !== null)
    .map((card) => card.getAttribute('aria-label')!.replace('Revision ', ''));
}

beforeEach(() => {
  const user: AuthUser = {
    id: 'me', email: 'me@example.com', firstName: 'Me', lastName: 'User', role: 'project_manager', companyId: 'c1',
    currency: 'KES', canViewFinance: false, defaultProjectId: null, defaultSiteId: null,
  };
  useAuthStore.setState({ user, accessToken: 't', isHydrated: true });
});

it('offers it for revisions newer than the valid one', async () => {
  expect(await offered('B', [
    revision('D', 4, 'issued_for_review'), revision('C', 3, 'draft'), revision('B', 2, 'issued_for_construction'), revision('A', 1, 'superseded'),
  ])).toEqual(['D', 'C']);
});

it('offers it for every revision while none is valid', async () => {
  expect(await offered(null, [revision('B', 2, 'issued_for_review'), revision('A', 1, 'draft')])).toEqual(['B', 'A']);
});
