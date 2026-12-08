'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Lock, LockOpen } from 'lucide-react';
import { companyApi, payPeriodLockApi, ApiError } from '@/lib/api';
import { teamApi, TEAM_LIST_MAX_LIMIT } from '@/lib/team-api';
import { canManageTeam } from '@/lib/team-roles';
import type { UserRole } from '@/lib/types';
import {
  PayPeriodLock, addDays, canClosePayPeriod, canReopenPayPeriod, formatLockDate, latestClosableDate,
} from '@/lib/pay-period-lock';
import { Alert, AlertDescription } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { LoadErrorAlert, loadErrorMessage } from '@/components/ui/LoadErrorAlert';
import { Skeleton } from '@/components/ui/Skeleton';

type Busy = 'close' | 'reopen' | null;

const closedText = (d: string | null) => (d ? `Closed up to ${formatLockDate(d)}` : 'Nothing closed');

/**
 * Pay-period lock: the closed-up-to date, closing forward (company admin,
 * finance officer), reopening backward with a reason (company admin) and the
 * history of both. Hiding a control is UX only; the API enforces the roles.
 */
export function PayPeriodLockPanel({ role, userId }: { role: UserRole; userId: string }) {
  const canReopen = canReopenPayPeriod(role);

  const [lock,      setLock]      = useState<PayPeriodLock | null>(null);
  const [timeZone,  setTimeZone]  = useState('');
  const [loadError, setLoadError] = useState('');
  const [error,     setError]     = useState('');
  const [done,      setDone]      = useState('');
  const [busy,      setBusy]      = useState<Busy>(null);

  // Names for the history: the team list, which only a company admin may read.
  const [names, setNames] = useState<Record<string, string>>({});
  const [confirming,   setConfirming]   = useState(false);
  const [closeDate,    setCloseDate]    = useState('');
  const [closeNote,    setCloseNote]    = useState('');
  const [reopenDate,   setReopenDate]   = useState('');
  const [reopenAll,    setReopenAll]    = useState(false);
  const [reopenReason, setReopenReason] = useState('');

  const load = useCallback(() => {
    setLoadError('');
    // The company's time zone decides which day is "yesterday".
    Promise.all([payPeriodLockApi.get(), companyApi.get()])
      .then(([r, c]) => { setTimeZone(c.company.timezone); setLock(r.lock); })
      .catch((e) => setLoadError(loadErrorMessage(e, 'the pay period')));
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!canManageTeam(role)) return;
    teamApi.list({ limit: TEAM_LIST_MAX_LIMIT })
      .then((r) => setNames(Object.fromEntries(r.users.map((u) => [u.id, `${u.firstName} ${u.lastName}`]))))
      .catch(() => { /* the history is complete without names */ });
  }, [role]);

  if (!canClosePayPeriod(role)) return null;
  if (loadError) return <LoadErrorAlert message={loadError} onRetry={load} />;
  if (!lock) return <Skeleton className="h-40 w-full rounded-xl" />;

  const current   = lock.lockedThrough;
  const latest    = latestClosableDate(timeZone);
  const earliest  = current ? addDays(current, 1) : undefined;
  const upToDate  = !!earliest && earliest > latest;
  const closeOk   = !!closeDate && closeDate <= latest && (!earliest || closeDate >= earliest);
  const reopenMax = current ? addDays(current, -1) : undefined;
  const reopenOk  = !!reopenReason.trim() && (reopenAll || (!!reopenDate && !!reopenMax && reopenDate <= reopenMax));

  async function run(kind: 'close' | 'reopen', send: () => Promise<{ lock: PayPeriodLock }>) {
    setBusy(kind);
    setError('');
    setDone('');
    try {
      const { lock: next } = await send();
      setLock(next);
      setCloseDate(''); setCloseNote('');
      setReopenDate(''); setReopenAll(false); setReopenReason('');
      setConfirming(false);
      setDone(kind === 'close' ? 'Pay period closed.' : 'Pay period reopened.');
    } catch (e) {
      setError(e instanceof ApiError && e.message ? e.message : 'The change could not be saved. Check your connection and try again.');
      setConfirming(false);
      // Someone else may have closed or reopened meanwhile, or the answer may
      // have been lost after the change was saved: show the current state.
      await payPeriodLockApi.get().then((r) => setLock(r.lock)).catch(() => {});
    } finally {
      setBusy(null);
    }
  }

  function handleClose(e: React.FormEvent) {
    e.preventDefault();
    if (!closeOk || busy) return;
    if (!confirming) { setConfirming(true); return; }
    const reason = closeNote.trim();
    void run('close', () => payPeriodLockApi.close({ lockedThrough: closeDate, ...(reason && { reason }) }));
  }

  function handleReopen(e: React.FormEvent) {
    e.preventDefault();
    if (!reopenOk || busy) return;
    void run('reopen', () => payPeriodLockApi.reopen({
      lockedThrough: reopenAll ? null : reopenDate,
      reason:        reopenReason.trim(),
    }));
  }

  return (
    <div className="rounded-xl border border-border bg-card p-6 space-y-6">
      <div className="flex items-center gap-3">
        {current
          ? <Lock className="h-5 w-5 text-primary/70" aria-hidden />
          : <LockOpen className="h-5 w-5 text-muted-foreground" aria-hidden />}
        <div>
          <p className="text-sm font-medium text-foreground" data-testid="pay-period-current">{closedText(current)}</p>
          <p className="text-xs text-muted-foreground mt-0.5">
            Labour and attendance on or before the closed date cannot be added, edited or deleted by anyone.
          </p>
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {done && (
        <Alert>
          <CheckCircle2 className="h-4 w-4 text-emerald-500" />
          <AlertDescription>{done}</AlertDescription>
        </Alert>
      )}

      <form onSubmit={handleClose} className="space-y-3" aria-label="Close pay period">
        <h3 className="text-sm font-semibold text-foreground">Close a pay period</h3>
        {upToDate ? (
          <p className="text-xs text-muted-foreground">Already closed up to yesterday, the latest date allowed.</p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              Ask supervisors to sync their phones first: entries sent after the close are refused.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Input
                type="date" label="Close up to" min={earliest} max={latest}
                value={closeDate} onChange={(e) => { setCloseDate(e.target.value); setConfirming(false); }}
              />
              <Input
                label="Note (optional)" id="close-note" maxLength={500}
                value={closeNote} onChange={(e) => setCloseNote(e.target.value)}
              />
            </div>
            {confirming && closeOk ? (
              <Alert variant="warning">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription className="space-y-3">
                  <p>Close labour and attendance up to and including {formatLockDate(closeDate)}?</p>
                  <ul className="list-disc space-y-1 pl-4">
                    <li>
                      Hours, rates, notes and attendance dated up to that day can no longer be added, edited or deleted
                      by anyone, company admins included.
                    </li>
                    <li>Entries with those dates that are still waiting on a phone will be refused.</li>
                    <li>Only a company admin can undo this, with a reason. Closing and reopening are recorded.</li>
                  </ul>
                  <div className="flex gap-3">
                    <Button type="submit" disabled={busy !== null} loading={busy === 'close'}>Yes, close period</Button>
                    <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setConfirming(false)}>Cancel</Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : (
              <Button type="submit" disabled={!closeOk || busy !== null}>Close period</Button>
            )}
          </>
        )}
      </form>

      {canReopen && current && (
        <form onSubmit={handleReopen} className="space-y-3 border-t border-border pt-5" aria-label="Reopen pay period">
          <h3 className="text-sm font-semibold text-foreground">Reopen</h3>
          <p className="text-xs text-muted-foreground">
            Choose the earlier date that stays closed. Days after it can be changed again.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              type="date" label="Keep closed up to" max={reopenMax} disabled={reopenAll}
              value={reopenDate} onChange={(e) => setReopenDate(e.target.value)}
            />
            <Input
              label="Reason (required)" id="reopen-reason" maxLength={500} required
              value={reopenReason} onChange={(e) => setReopenReason(e.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={reopenAll} onChange={(e) => setReopenAll(e.target.checked)} />
            Reopen everything (nothing stays closed)
          </label>
          <Button type="submit" variant="destructive" disabled={!reopenOk || busy !== null} loading={busy === 'reopen'}>
            Reopen period
          </Button>
        </form>
      )}

      <div className="space-y-2 border-t border-border pt-5">
        <h3 className="text-sm font-semibold text-foreground">History</h3>
        {lock.history.length === 0 ? (
          <p className="text-xs text-muted-foreground">No pay period has been closed yet.</p>
        ) : (
          <ul className="space-y-2" aria-label="Pay period history">
            {lock.history.map((h) => (
              <li key={h.id} className="rounded-lg border border-border/60 px-3 py-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{h.action === 'close' ? 'Closed' : 'Reopened'}</span>
                {': '}{closedText(h.previousLockedThrough)} → {closedText(h.lockedThrough)}
                {' · '}{new Date(h.createdAt).toLocaleString('en-GB')}
                {h.createdById === userId ? ' · you' : names[h.createdById] ? ` · ${names[h.createdById]}` : ''}
                {h.reason && <p className="mt-1 break-words">{h.reason}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
