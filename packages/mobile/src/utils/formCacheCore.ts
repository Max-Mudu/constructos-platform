/**
 * The lists the offline forms need (projects, sites, workers), kept from the
 * last successful load so a form still works after a restart without signal.
 * Pure: storage, clock and the signed-in user are passed in.
 *
 * - Kept per signed-in user and only ever returned to that user.
 * - Deleted at log-out with the rest of the company data on the phone; a list
 *   that arrives after the user logged out is not stored.
 * - Offered only when the server could not be reached or could not answer
 *   (the app passes storedListMayBeOffered: no connection, a timeout, 408,
 *   429 or 5xx), never after 401, a refusal (for example a project the user
 *   can no longer open) or an answer the app could not read.
 * - Only what the pickers show is kept (KEPT_FIELDS): a worker's id, names,
 *   trade and active status; a project's or site's id and name. The form gets
 *   the same fields online, so it works the same way offline. Inactive workers
 *   are never stored (the caller filters them); a worker the server later
 *   refuses as inactive is removed from every stored list.
 */
import type { QueueStorage } from './offlineQueueCore';

/** The only fields kept on the phone, per kind of list: what the pickers show. */
export const KEPT_FIELDS = {
  worker:  ['id', 'firstName', 'lastName', 'trade', 'isActive', 'employmentStatus'],
  project: ['id', 'name'],
  site:    ['id', 'name'],
} as const;
export type ListKind = keyof typeof KEPT_FIELDS;
type KeptOne<T, K extends ListKind> = Pick<T, Extract<keyof T, (typeof KEPT_FIELDS)[K][number]>>;
/** A record, or a list of records, with only the kept fields of its kind. */
export type Kept<T, K extends ListKind> = T extends readonly (infer U)[] ? KeptOne<U, K>[] : KeptOne<T, K>;

/**
 * The kept fields of a record or of each record in a list, and only plain
 * values (text, numbers, true/false, null). Anything else is not a list or a
 * record: an error, so nothing is stored and no stored list is offered.
 */
function keepFields(kind: ListKind, value: unknown): unknown {
  const fields: readonly string[] = KEPT_FIELDS[kind];
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const one = (item: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const f of fields) {
      const v = item[f];
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[f] = v;
    }
    return out;
  };
  if (Array.isArray(value)) return value.filter(isRecord).map(one);
  if (isRecord(value)) return one(value);
  throw new TypeError('Unexpected answer: not a list or a record');
}

interface Stored { savedAt: string; value: unknown }
// Version 2 holds only kept fields; a file of an earlier version is not read.
type CacheFile = { version: 2; users: Record<string, Record<string, Stored>> };

export interface FormCacheDeps {
  storage: Pick<QueueStorage, 'read' | 'write'>;
  now: () => number;
  currentUserId: () => string | null;
  /** True when a failed load may fall back to the stored list (the app passes storedListMayBeOffered). */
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
      if (data && data.version === 2 && typeof data.users === 'object' && data.users) return data;
    } catch { /* missing or unreadable: start empty (nothing here is the only copy of anything) */ }
    return { version: 2, users: {} };
  }
  /** fn returns false when there is nothing to save. */
  const update = (fn: (file: CacheFile) => boolean | void) => serial(async () => {
    const file = await readFile();
    if (fn(file) === false) return;
    await deps.storage.write(JSON.stringify(file));
  });

  return {
    /**
     * Loads from the server and stores the kept fields of kind; when the server
     * cannot be reached, returns the stored list. Online and offline the form
     * gets the same fields.
     */
    async load<T, K extends ListKind>(key: string, kind: K, fromServer: () => Promise<T>): Promise<Loaded<Kept<T, K>>> {
      const userId = deps.currentUserId();
      try {
        const value = keepFields(kind, await fromServer()) as Kept<T, K>;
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
        return { value: stored.value as Kept<T, K>, fromCache: true, savedAt: stored.savedAt };
      }
    },
    /**
     * Log-out: removes every stored list. It runs after a save that is already
     * under way, so a list being saved while the user logged out is removed too.
     */
    clear(): Promise<void> {
      return serial(async () => {
        if ((await deps.storage.read()) === null) return; // no file: nothing to remove
        const empty: CacheFile = { version: 2, users: {} };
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
