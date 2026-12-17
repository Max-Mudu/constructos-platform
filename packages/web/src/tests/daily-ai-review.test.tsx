/**
 * Before AI drafting sends anything, the user sees the exact text that would
 * be sent (names from records the user may read replaced, identifiers removed),
 * with the report date and time zone, and chooses to send it or not. A send
 * carries the hash of the text that was shown; when the API says the text has
 * changed since, the new text is shown to check again.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';

const mockCompanyGet = jest.fn();
const mockPreview = jest.fn();
const mockExtract = jest.fn();
const mockPush = jest.fn();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/daily',
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  }
  return { ApiError, companyApi: { get: (...a: unknown[]) => mockCompanyGet(...a) }, authApi: { me: jest.fn() } };
});

jest.mock('@/components/daily/ReportContext', () => ({
  useReport: () => ({
    report: { status: 'draft', canEdit: true, aiDraft: null, extractionStatus: 'not_requested', photos: [] },
    notes: 'Baraka and Neema poured 12 m3.\nCall Baraka on 0722 000 111.',
    previewExtract: (...a: unknown[]) => mockPreview(...a),
    extract: (...a: unknown[]) => mockExtract(...a),
    extracting: false,
    projectId: 'p1', siteId: 's1', reportId: 'r1',
  }),
}));

import { loadAiDrafting, resetAiDraftingCache } from '@/lib/ai-drafting';
import { ExtractPanel } from '@/components/daily/ExtractPanel';
import { AI_NOTICE_TEXT, AI_SENT_FIELDS_TEXT, describeRemoved } from '@/components/daily/ai-review';
import { dailyPaths } from '@/components/daily/paths';
import { describeError } from '@/components/daily/report-errors';
import { DailyReportApiError } from '@/lib/daily-report-api';
import type { AiPreview } from '@/lib/daily-report-types';

const NONE = { names: 0, email: 0, phone: 0, pin: 0, idNumber: 0, account: 0, paymentRef: 0 };
const PREVIEW: AiPreview = {
  notes: '[Worker 1] and [Worker 2] poured 12 m3.\nCall [Worker 1] on [phone removed].',
  reportDate: '2026-12-14',
  timezone: 'Africa/Nairobi',
  removed: { ...NONE, names: 3, phone: 1 },
  previewHash: 'a'.repeat(64),
};
const reviewHref = dailyPaths.review('p1', 's1', 'r1');
const refusal = (status: number, code: string, body: Record<string, unknown> = {}) =>
  ({ ok: false, error: describeError(new DailyReportApiError(status, code, code, body), 'extract') });

async function renderPanel() {
  render(<ExtractPanel />);
  // Let the availability request settle.
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
const click = async (name: RegExp | string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

beforeEach(() => {
  resetAiDraftingCache();
  mockCompanyGet.mockReset().mockResolvedValue({
    company: { id: 'c1', name: 'Synthetic Builders Ltd' }, sensitiveDataFields: 'disabled', aiDrafting: { available: true, reason: null },
  });
  mockPreview.mockReset();
  mockExtract.mockReset();
  mockPush.mockReset();
});

describe('checking the text before it is sent', () => {
  it('"Generate draft with AI" shows the exact text to send, the date, the time zone and what was removed; nothing is sent', async () => {
    mockPreview.mockResolvedValue({ ok: true, preview: PREVIEW });
    await renderPanel();
    await click(/Generate draft with AI/);

    expect(mockPreview).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'Check the text to send' })).toBeInTheDocument();
    expect(screen.getByTestId('ai-notice')).toHaveTextContent(AI_NOTICE_TEXT);
    expect(screen.getByRole('region', { name: 'Text to send' }).textContent).toBe(PREVIEW.notes);
    expect(screen.getByText('Report date 2026-12-14 · Time zone Africa/Nairobi')).toBeInTheDocument();
    expect(screen.getByText('3 names replaced with placeholders')).toBeInTheDocument();
    expect(screen.getByText('Removed: 1 phone number')).toBeInTheDocument();
    expect(screen.getByText(AI_SENT_FIELDS_TEXT)).toBeInTheDocument();
    // The names and the number in the notes are not shown as being sent.
    expect(screen.getByRole('region', { name: 'Text to send' })).not.toHaveTextContent(/Baraka|0722/);
    expect(mockExtract).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('"Send for AI drafting" sends the checked text (its hash) and opens the Review screen', async () => {
    mockPreview.mockResolvedValue({ ok: true, preview: PREVIEW });
    mockExtract.mockResolvedValue({ ok: true });
    await renderPanel();
    await click(/Generate draft with AI/);
    await click(/Send for AI drafting/);
    expect(mockExtract).toHaveBeenCalledTimes(1);
    expect(mockExtract).toHaveBeenCalledWith(PREVIEW.previewHash);
    expect(mockPush).toHaveBeenCalledWith(reviewHref);
  });

  it('"Cancel" sends nothing and returns to the panel', async () => {
    mockPreview.mockResolvedValue({ ok: true, preview: PREVIEW });
    await renderPanel();
    await click(/Generate draft with AI/);
    await click('Cancel');
    expect(screen.queryByRole('region', { name: 'Text to send' })).toBeNull();
    expect(screen.getByRole('button', { name: /Generate draft with AI/ })).toBeEnabled();
    expect(mockExtract).not.toHaveBeenCalled();
  });

  it('when the text changed after the check, the new text is shown to check again, and only that is sent', async () => {
    const changed: AiPreview = { ...PREVIEW, notes: '[Worker 1] poured 14 m3.', removed: { ...NONE, names: 1 }, previewHash: 'b'.repeat(64) };
    mockPreview.mockResolvedValueOnce({ ok: true, preview: PREVIEW }).mockResolvedValueOnce({ ok: true, preview: changed });
    mockExtract.mockResolvedValueOnce(refusal(409, 'AI_PREVIEW_CHANGED')).mockResolvedValueOnce({ ok: true });
    await renderPanel();
    await click(/Generate draft with AI/);
    await click(/Send for AI drafting/);

    expect(mockPush).not.toHaveBeenCalled();
    expect(screen.getByText('The text to send has changed. Check it again before sending.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Text to send' }).textContent).toBe('[Worker 1] poured 14 m3.');
    expect(screen.getByText('1 name replaced with placeholders')).toBeInTheDocument();

    await click(/Send for AI drafting/);
    expect(mockExtract.mock.calls).toEqual([[PREVIEW.previewHash], [changed.previewHash]]);
    expect(mockPush).toHaveBeenCalledWith(reviewHref);
  });

  it('notes that mention an injury or health are not sent: the user is told why, which words, and can fill in the report', async () => {
    mockPreview.mockResolvedValue(refusal(422, 'AI_SENSITIVE_NOTES', { terms: ['injured his hand', 'hospital'] }));
    await renderPanel();
    await click(/Generate draft with AI/);

    const notice = screen.getByRole('status');
    expect(within(notice).getByText('Not sent for AI drafting')).toBeInTheDocument();
    expect(notice).toHaveTextContent(
      'These notes mention an injury or health, so they were not sent for AI drafting. Remove those details, or fill in the report yourself.',
    );
    expect(notice).toHaveTextContent('Words found: injured his hand, hospital');
    expect(screen.queryByRole('region', { name: 'Text to send' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await click('Fill in manually');
    expect(mockPush).toHaveBeenCalledWith(reviewHref);
    expect(mockExtract).not.toHaveBeenCalled();
  });

  it('after a failed send, "Try again" shows the text again before sending', async () => {
    mockPreview.mockResolvedValue({ ok: true, preview: PREVIEW });
    mockExtract.mockResolvedValue(refusal(503, 'AI_BUSY'));
    await renderPanel();
    await click(/Generate draft with AI/);
    await click(/Send for AI drafting/);
    expect(screen.getByText('AI assistant is busy')).toBeInTheDocument();

    await click('Try again');
    expect(mockPreview).toHaveBeenCalledTimes(2);
    expect(mockExtract).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', { name: 'Text to send' }).textContent).toBe(PREVIEW.notes);
  });

  it('paused between the check and the send: the refusal is shown and the API is asked again next time', async () => {
    mockPreview.mockResolvedValue({ ok: true, preview: PREVIEW });
    mockExtract.mockResolvedValue(refusal(503, 'AI_PAUSED'));
    await renderPanel();
    await click(/Generate draft with AI/);
    await click(/Send for AI drafting/);
    expect(screen.getByText('AI drafting is paused')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fill in manually' })).toBeInTheDocument();
    await loadAiDrafting();
    expect(mockCompanyGet).toHaveBeenCalledTimes(2);
  });
});

describe('the notice and the summary of what was removed', () => {
  it('the notice is the placeholder until its text is approved', () => {
    expect(AI_NOTICE_TEXT).toBe('[AI notice text pending legal approval]');
  });

  it.each([
    [NONE, []],
    [{ ...NONE, names: 1 }, ['1 name replaced with placeholders']],
    [{ ...NONE, names: 4, email: 2, pin: 1, idNumber: 1, account: 1, paymentRef: 2 },
      ['4 names replaced with placeholders', 'Removed: 2 email addresses, 1 PIN, 1 ID number, 1 account number, 2 payment codes']],
    [{ ...NONE, phone: 3 }, ['Removed: 3 phone numbers']],
  ])('%j → %j', (removed, lines) => {
    expect(describeRemoved(removed)).toEqual(lines);
  });

  it('ignores missing or unexpected values', () => {
    expect(describeRemoved(undefined)).toEqual([]);
    expect(describeRemoved({ names: -1, phone: 1.5 } as never)).toEqual([]);
    expect(describeRemoved({ names: '2', email: null } as never)).toEqual([]);
  });
});
