/**
 * AI drafting is offered only when the API says so (GET /companies/me →
 * aiDrafting). Until it has answered, and whenever it says unavailable (switched
 * off, not configured, company not enabled, paused) or the answer fails, the
 * AI panel is not shown at all. The new refusal codes get calm messages that
 * keep "Fill in manually" on offer.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';

const mockCompanyGet = jest.fn();
const mockPreview = jest.fn();
const mockExtract = jest.fn();

jest.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  }
  return { ApiError, companyApi: { get: (...a: unknown[]) => mockCompanyGet(...a) }, authApi: { me: jest.fn() } };
});

jest.mock('@/components/daily/ReportContext', () => ({
  useReport: () => ({
    report: { status: 'draft', canEdit: true, aiDraft: null, extractionStatus: 'not_requested', photos: [] },
    notes: 'Poured slab, 12 m3.',
    previewExtract: (...a: unknown[]) => mockPreview(...a),
    extract: (...a: unknown[]) => mockExtract(...a),
    extracting: false,
    projectId: 'p1', siteId: 's1', reportId: 'r1',
  }),
}));

import { loadAiDrafting, resetAiDraftingCache } from '@/lib/ai-drafting';
import { ExtractPanel } from '@/components/daily/ExtractPanel';
import { describeError, isAiErrorCode } from '@/components/daily/report-errors';
import { DailyReportApiError } from '@/lib/daily-report-api';

const company = { id: 'c1', name: 'Synthetic Builders Ltd' };
const answer = (aiDrafting: unknown) => mockCompanyGet.mockResolvedValue({ company, sensitiveDataFields: 'disabled', aiDrafting });

async function renderPanel() {
  render(<ExtractPanel />);
  // Let the status request settle.
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  resetAiDraftingCache();
  mockCompanyGet.mockReset();
  mockPreview.mockReset();
  mockExtract.mockReset();
});

describe('loadAiDrafting', () => {
  it('reads the status and caches an available answer', async () => {
    answer({ available: true, reason: null });
    expect(await loadAiDrafting()).toEqual({ available: true, reason: null });
    expect(await loadAiDrafting()).toEqual({ available: true, reason: null });
    expect(mockCompanyGet).toHaveBeenCalledTimes(1);
  });

  it.each(['disabled', 'not_configured', 'company_not_enabled', 'paused'])('unavailable (%s)', async (reason) => {
    answer({ available: false, reason });
    expect(await loadAiDrafting()).toEqual({ available: false, reason });
  });

  it.each([
    ['a failed request', () => mockCompanyGet.mockRejectedValue(new Error('offline'))],
    ['an API without the field', () => answer(undefined)],
    ['an unclear answer', () => answer({ available: 'yes' })],
  ])('%s counts as unavailable and is asked again next time', async (_name, arrange) => {
    arrange();
    expect(await loadAiDrafting()).toEqual({ available: false, reason: null });
    answer({ available: true, reason: null });
    expect(await loadAiDrafting()).toEqual({ available: true, reason: null });
    expect(mockCompanyGet).toHaveBeenCalledTimes(2);
  });
});

describe('the AI panel', () => {
  it('is shown when AI drafting is available', async () => {
    answer({ available: true, reason: null });
    await renderPanel();
    expect(screen.getByRole('heading', { name: 'AI draft' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Generate draft with AI/ })).toBeEnabled();
  });

  it.each(['disabled', 'not_configured', 'company_not_enabled', 'paused'])('is not shown at all when unavailable (%s)', async (reason) => {
    answer({ available: false, reason });
    const { container } = render(<ExtractPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText(/AI/)).toBeNull();
  });

  it('is not shown while the status is still loading, nor when the request fails', async () => {
    let resolve!: (v: unknown) => void;
    mockCompanyGet.mockReturnValue(new Promise((r) => { resolve = r; }));
    const { container, unmount } = render(<ExtractPanel />);
    expect(container).toBeEmptyDOMElement();
    await act(async () => { resolve({ company }); await Promise.resolve(); });
    expect(container).toBeEmptyDOMElement();
    unmount();

    resetAiDraftingCache();
    mockCompanyGet.mockRejectedValue(new Error('offline'));
    const second = render(<ExtractPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(second.container).toBeEmptyDOMElement();
  });

  it('when drafting was paused after the page loaded: shows the refusal with "Fill in manually" and asks the API again next time', async () => {
    answer({ available: true, reason: null });
    await renderPanel();
    // Checked before anything is sent: the API refuses the check while paused.
    mockPreview.mockResolvedValue({ ok: false, error: describeError(new DailyReportApiError(503, 'AI_PAUSED', 'paused', {}), 'extract') });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Generate draft with AI/ })); });
    expect(mockExtract).not.toHaveBeenCalled();
    expect(screen.getByText('AI drafting is paused')).toBeInTheDocument();
    expect(screen.getByText('AI drafting is paused for now. Your notes are saved — fill in the report yourself.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fill in manually' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();

    answer({ available: false, reason: 'paused' });
    expect(await loadAiDrafting()).toEqual({ available: false, reason: 'paused' });
    expect(mockCompanyGet).toHaveBeenCalledTimes(2);
  });
});

describe('refusal messages', () => {
  const err = (status: number, code: string) => new DailyReportApiError(status, code, code, {});

  it.each([
    ['AI_PAUSED', 503, 'AI drafting is paused', 'AI drafting is paused for now. Your notes are saved — fill in the report yourself.'],
    ['AI_MONTHLY_CAP_REACHED', 429, 'AI limit reached for this month',
      "Your company's AI drafting limit for this month has been reached. Your notes are saved — fill in the report yourself."],
    ['AI_SENSITIVE_NOTES', 422, 'Not sent for AI drafting',
      'These notes mention an injury or health, so they were not sent for AI drafting. Remove those details, or fill in the report yourself.'],
    ['AI_PREVIEW_LIMIT', 429, 'Limit reached for today',
      'The limit for checking the text to send has been reached for today. Fill in the report yourself, or try again tomorrow.'],
  ])('%s', (code, status, title, message) => {
    const v = describeError(err(status as number, code as string), 'extract');
    expect(v).toEqual({ code, title, message, retryable: false, ai: true });
    expect(isAiErrorCode(code as string)).toBe(true);
  });

  it('AI_SENSITIVE_NOTES lists the words found, so the user knows what to remove', () => {
    const v = describeError(new DailyReportApiError(422, 'AI_SENSITIVE_NOTES', 'x', { terms: ['injured his hand', 'hospital', 7] }), 'extract');
    expect(v.terms).toEqual(['injured his hand', 'hospital']);
    expect(describeError(new DailyReportApiError(422, 'AI_SENSITIVE_NOTES', 'x', { terms: 'hospital' }), 'extract').terms).toBeUndefined();
    expect(describeError(new DailyReportApiError(422, 'AI_NO_DRAFT', 'x', { terms: ['hospital'] }), 'extract').terms).toBeUndefined();
  });

  it('AI_PREVIEW_CHANGED asks the user to check the text again', () => {
    const v = describeError(new DailyReportApiError(409, 'AI_PREVIEW_CHANGED', 'x', {}), 'extract');
    expect(v).toEqual({
      code: 'AI_PREVIEW_CHANGED', title: 'The text to send has changed',
      message: 'The text to send has changed. Check it again before sending.', retryable: true, ai: true,
    });
    expect(isAiErrorCode('AI_PREVIEW_CHANGED')).toBe(true);
  });
});
