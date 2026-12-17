'use client';

import { useEffect, useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Sparkles } from 'lucide-react';
import { resetAiDraftingCache, useAiDraftingAvailable } from '@/lib/ai-drafting';
import type { AiPreview } from '@/lib/daily-report-types';
import { AI_NOTICE_TEXT, AI_SENT_FIELDS_TEXT, describeRemoved } from './ai-review';
import { dailyPaths } from './paths';
import { useReport } from './ReportContext';
import type { ErrorView } from './report-errors';
import { DButton, DCard, Notice } from './ui';

const STAGES = [
  'Reading your notes…',
  'Sorting them into the 9 report sections…',
  'Checking numbers against your notes…',
  'Almost done — this can take up to 40 seconds…',
];

/** Seconds elapsed while `active`, for the working state. */
function useElapsed(active: boolean): number {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    if (!active) { setSecs(0); return; }
    const start = Date.now();
    const t = setInterval(() => setSecs(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(t);
  }, [active]);
  return secs;
}

/**
 * The AI draft panel. Shown only while the API says AI drafting is available
 * to the company (lib/ai-drafting.ts); otherwise the report is filled in by
 * hand and nothing here mentions AI.
 *
 * Nothing is sent until the user has seen the exact text that would be sent
 * (names from records the user may read replaced, identifiers removed) and chosen
 * "Send for AI drafting". The API refuses a send whose text has changed since.
 */
export function ExtractPanel() {
  const { report, notes, previewExtract, extract, extracting, projectId, siteId, reportId } = useReport();
  const router = useRouter();
  const [error, setError] = useState<ErrorView | null>(null);
  const [preview, setPreview] = useState<AiPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [sending, setSending] = useState(false);
  /** The text to send changed after the user last saw it. */
  const [changed, setChanged] = useState(false);
  const secs = useElapsed(extracting);
  const aiAvailable = useAiDraftingAvailable();
  const textId = useId();

  // A failure is still shown after the status changed, so "Fill in manually" stays offered.
  if (!report || (!aiAvailable && !extracting && !error && !preview && !checking)) return null;
  const hasDraft = !!report.aiDraft;
  const noNotes = notes.trim().length === 0;
  const stage = STAGES[Math.min(STAGES.length - 1, Math.floor(secs / 10))];
  const reviewHref = dailyPaths.review(projectId, siteId, reportId);

  function fail(e: ErrorView) {
    // Switched off or paused since the page loaded: ask the API again next time.
    if (e.code === 'AI_DISABLED' || e.code === 'AI_PAUSED') resetAiDraftingCache();
    setPreview(null);
    setChanged(false);
    setError(e);
  }

  /** Shows the text that would be sent. Nothing is sent. */
  async function check(textChanged = false) {
    setError(null);
    setChecking(true);
    const res = await previewExtract();
    setChecking(false);
    if (res.ok) {
      setPreview(res.preview);
      setChanged(textChanged);
    } else fail(res.error);
  }

  async function send(checked: AiPreview) {
    setError(null);
    setSending(true);
    const res = await extract(checked.previewHash);
    setSending(false);
    if (res.ok) {
      setPreview(null);
      router.push(reviewHref);
    } else if (res.error.code === 'AI_PREVIEW_CHANGED') {
      // The notes, or the names on file, changed after the check: show the new text.
      await check(true);
    } else fail(res.error);
  }

  function cancel() {
    setPreview(null);
    setChanged(false);
  }

  return (
    <DCard className="space-y-3">
      <div className="flex items-center gap-2">
        <Sparkles className="h-5 w-5 text-primary" aria-hidden />
        <h2 className="text-base font-semibold text-foreground">AI draft</h2>
      </div>

      {extracting ? (
        <div className="space-y-3" role="status" aria-live="polite">
          <p className="text-[15px] font-medium text-foreground">{stage}</p>
          <div className="h-2 overflow-hidden rounded-full bg-border">
            <div className="dr-indeterminate h-full w-2/5 rounded-full bg-primary" />
          </div>
          <p className="text-sm text-muted-foreground">
            {secs}s · Usually 10–40 seconds. Keep this screen open. Your notes are saved.
          </p>
        </div>
      ) : checking ? (
        <p className="text-sm text-muted-foreground" role="status" aria-live="polite">Preparing the text to send…</p>
      ) : error ? (
        <Notice
          tone="warning"
          title={error.title}
          live
          actions={(
            <>
              {error.retryable && <DButton size="sm" onClick={() => void check()}>Try again</DButton>}
              <DButton size="sm" variant="secondary" onClick={() => router.push(reviewHref)}>Fill in manually</DButton>
            </>
          )}
        >
          {error.message}
          {error.terms && <span className="mt-1 block">Words found: {error.terms.join(', ')}</span>}
        </Notice>
      ) : preview ? (
        <div className="space-y-3">
          <h3 className="text-[15px] font-semibold text-foreground">Check the text to send</h3>
          {changed && (
            <Notice tone="warning" live>The text to send has changed. Check it again before sending.</Notice>
          )}
          <p className="text-sm text-muted-foreground" data-testid="ai-notice">{AI_NOTICE_TEXT}</p>
          <div>
            <p id={textId} className="mb-1.5 text-sm font-medium text-foreground">Text to send</p>
            <div
              role="region"
              aria-labelledby={textId}
              className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-background/60 p-3 text-sm text-foreground"
            >
              {preview.notes}
            </div>
            <p className="mt-1.5 text-xs text-[hsl(var(--text-tertiary))]">
              Report date {preview.reportDate} · Time zone {preview.timezone}
            </p>
          </div>
          {describeRemoved(preview.removed).length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
              {describeRemoved(preview.removed).map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
          <p className="text-xs text-[hsl(var(--text-tertiary))]">{AI_SENT_FIELDS_TEXT}</p>
          <DButton size="lg" block loading={sending} onClick={() => void send(preview)}>
            <Sparkles className="h-4 w-4" aria-hidden />
            Send for AI drafting
          </DButton>
          <DButton variant="ghost" block disabled={sending} onClick={cancel}>Cancel</DButton>
        </div>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {hasDraft
              ? 'A draft is ready. Check each section on the Review screen — nothing is final until you finalise it.'
              : 'Turn your notes into the 9 report sections. You check every section before anything is final. Takes about 10–40 seconds.'}
          </p>
          {report.extractionStatus === 'failed' && !hasDraft && (
            <Notice tone="info">The last AI attempt did not work. You can try again, or fill in the report yourself.</Notice>
          )}
          <DButton
            size="lg"
            block
            variant={hasDraft ? 'secondary' : 'primary'}
            disabled={noNotes}
            onClick={() => void check()}
          >
            <Sparkles className="h-4 w-4" aria-hidden />
            {hasDraft ? 'Generate a new draft' : 'Generate draft with AI'}
          </DButton>
          {noNotes && <p className="text-xs text-[hsl(var(--text-tertiary))]">Write some notes first.</p>}
          {!hasDraft && (
            <DButton variant="ghost" block onClick={() => router.push(reviewHref)}>
              Fill in manually instead
            </DButton>
          )}
        </>
      )}
    </DCard>
  );
}
