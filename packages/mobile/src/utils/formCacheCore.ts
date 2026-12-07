/**
 * The lists the offline forms need (projects, sites, workers), kept from the
 * last successful load so a form still works after a restart without signal.
 * Pure: storage, clock and the signed-in user are passed in.
 *
 * - Kept per signed-in user and only ever returned to that user.
 * - Deleted at log-out with the rest of the company data on the phone; a list
 *   that arrives after the user logged out is not stored.
 * - Offered only after the answers that also keep an entry offline (no
 *   connection, a timeout, a server error, the session ended), never after
 *   the server refused the request (for example a project the user can no
 *   longer open).
 * - Each list is stored as the server last sent it, after the caller's own
 *   filtering (inactive workers are never stored); a worker the server later
 *   refuses as inactive is removed from every stored list.
 */
import type { QueueStorage } from './offlineQueueCore';

interface Stored { savedAt: string; value: unknown }
type CacheFile = { version: 1; users: Record<string, Record<string, Stored>> };

export interface FormCacheDeps {
  storage: Pick<QueueStorage, 'read' | 'write'>;
  now: () => number;
  currentUserId: () => string | null;
  /** True when a failed load may fall back to the stored list (the app passes shouldQueueAfterError). */
  offerStoredAfter: (err: unknown) => boolean;
}

/** fromCache: the server could not be reached; savedAt says how old the list is. */
export interface Loaded<T> { value: T; fromCache: boolean; savedAt: string | null }

export function createFormCache(deps: FormCacheDeps) {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.catch(() => undefined);
    return run;
  };
  async function readFile(): Promise<CacheFile> {
    try {
      const data = JSON.parse((await deps.storage.read()) ?? '') as CacheFile;
      if (data && data.version === 1 && typeof data.users === 'object' && data.users) return data;
    } catch { /* missing or unreadable: start empty (nothing here is the only copy of anything) */ }
    return { version: 1, users: {} };
  }
  /** fn returns false when there is nothing to save. */
  const update = (fn: (file: CacheFile) => boolean | void) => serial(async () => {
    const file = await readFile();
    if (fn(file) === false) return;
    await deps.storage.write(JSON.stringify(file));
  });

  return {
    /** Loads from the server and stores the result; without a connection, returns the stored list. */
    async load<T>(key: string, fromServer: () => Promise<T>): Promise<Loaded<T>> {
      const userId = deps.currentUserId();
      try {
        const value = await fromServer();
        if (userId) {
          await update((f) => {
            // Checked again when saving: a list that arrives after log-out
            // (or after another user signed in) is not kept on the phone.
            if (deps.currentUserId() !== userId) return false;
            (f.users[userId] ??= {})[key] = { savedAt: new Date(deps.now()).toISOString(), value };
            return true;
          }).catch(() => undefined); // a list that could not be stored is still shown
        }
        return { value, fromCache: false, savedAt: null };
      } catch (err) {
        if (!userId || !deps.offerStoredAfter(err)) throw err;
        const stored = (await serial(readFile)).users[userId]?.[key];
        // Never handed to a different user, even if the session changed meanwhile.
        if (!stored || deps.currentUserId() !== userId) throw err;
        return { value: stored.value as T, fromCache: true, savedAt: stored.savedAt };
      }
    },
    /**
     * Log-out: removes every stored list. It runs after a save that is already
     * under way, so a list being saved while the user logged out is removed too.
     */
    clear(): Promise<void> {
      return serial(async () => {
        if ((await deps.storage.read()) === null) return; // no file: nothing to remove
        const empty: CacheFile = { version: 1, users: {} };
        await deps.storage.write(JSON.stringify(empty));
      });
    },
    /** The server refused this worker as inactive: offer them nowhere any more. */
    forgetWorker(workerId: string): Promise<void> {
      return update((f) => {
        for (const lists of Object.values(f.users)) {
          for (const stored of Object.values(lists)) {
            if (Array.isArray(stored.value)) {
              stored.value = stored.value.filter((w) => (w as { id?: unknown })?.id !== workerId);
            }
          }
        }
      });
    },
  };
}

/** "3 h ago" style age of a stored list. */
export function describeAge(savedAt: string, now: number): string {
  const min = Math.max(0, Math.round((now - Date.parse(savedAt)) / 60_000));
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago`;
}
