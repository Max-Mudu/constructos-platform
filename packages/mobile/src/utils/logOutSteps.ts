/**
 * Order of the log-out steps around the offline queue. Pure (no React Native
 * imports) so it can be exercised with plain Node.
 *
 * Deleting comes first: if it fails nothing else happens, the user stays
 * signed in and the entries stay theirs. Never throws; syncing is always
 * resumed.
 */
export interface LogOutSteps {
  /** Stops syncing and waits for a request in flight. */
  pause: () => Promise<void>;
  /** Present only when the user chose and confirmed "Delete them". */
  deleteEntries?: () => Promise<unknown>;
  /** Push token and server session; failures here do not stop the log-out. */
  endSession: () => Promise<unknown>;
  clearAuth: () => Promise<void>;
  resume: () => void;
}

export type LogOutResult = 'done' | 'delete_failed' | 'clear_failed';

export async function runLogOut(steps: LogOutSteps): Promise<LogOutResult> {
  try {
    await steps.pause();
    if (steps.deleteEntries) {
      try { await steps.deleteEntries(); } catch { return 'delete_failed'; }
    }
    try { await steps.endSession(); } catch { /* the session is cleared here anyway */ }
    await steps.clearAuth();
    return 'done';
  } catch {
    return 'clear_failed';
  } finally {
    steps.resume();
  }
}
