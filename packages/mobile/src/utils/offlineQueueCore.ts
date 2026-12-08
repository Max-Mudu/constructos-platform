/**
 * Offline queue — the part that decides what happens to an entry saved while
 * the phone could not reach the server. Plain TypeScript with no React Native
 * import: storage, network, clock and the signed-in user are passed in, so the
 * rules below are unit-tested in Node (tests/offlineQueue.test.ts).
 * src/utils/offlineQueue.ts binds it to the device file system and the API.
 *
 * Rules
 * - An entry is never removed automatically, except a synced one after
 *   SYNCED_RETENTION_MS. Only the person who saved it removes it otherwise:
 *   Dismiss on a failed entry, or "delete" in the log-out dialog.
 * - States: pending (waiting; also while offline or signed out), sending
 *   (request in flight; still treated as pending after a restart), failed
 *   (needs the user: reason shown, Retry or Dismiss), synced.
 * - No connection never counts as a failure. Only a server-side failure
 *   (5xx, 408, 429, or a timeout while the server is reachable) counts; after
 *   MAX_TRANSIENT_FAILURES of them the entry becomes failed, not deleted.
 * - 4xx (validation, permission, not found) → failed with the server's message.
 * - 401 → stays pending; it is sent again once the same user is signed in.
 * - 403 COMPANY_SUSPENDED (the company's access is suspended) → the same as
 *   401: stays pending and the run stops; it is never failed or dismissable
 *   because of it, and is sent once the same user has signed in again.
 * - 409 (an entry for that worker and day already exists) → the server's
 *   record is read back and compared with the queued one: recorded by the same
 *   user with the same details means this entry already reached the server
 *   (synced); anything else is failed as a conflict, never overwritten.
 * - Entries belong to the user who saved them and are only ever sent while
 *   that user is signed in: the owner is checked again right before each
 *   request (and the app's HTTP client refuses a queued request whose token is
 *   not the owner's). Another user's entries are never shown or sent; the
 *   panel only says that entries from another account are kept.
 * - Entries saved by an app version that did not record the user belong to
 *   nobody: they are kept and counted, and never sent, shown, retried or
 *   dismissed, whoever signs in or restores a session.
 * - A queue file (or part of one) that cannot be read is copied aside and the
 *   panel keeps saying so; it is never shown as "nothing waiting".
 * - Log-out pauses syncing and waits for a request in flight before the
 *   session ends or entries are deleted.
 * - The "sending" mark is saved before each request. If the app is killed
 *   mid-send the entry is sent again on the next run; the server's one record
 *   per worker and day plus the 409 comparison mean that resend neither
 *   duplicates nor loses it.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export type OfflineOpType = 'attendance_self' | 'attendance_create' | 'labour_create';

const OP_TYPES: readonly OfflineOpType[] = ['attendance_self', 'attendance_create', 'labour_create'];

export type EntryState = 'pending' | 'sending' | 'failed' | 'synced';

const STATES: readonly EntryState[] = ['pending', 'sending', 'failed', 'synced'];

export type FailureKind =
  /** The server refused it (4xx): the message says why. */
  | 'rejected'
  /** A different entry for that worker and day is already on the server. */
  | 'conflict'
  /** The server failed MAX_TRANSIENT_FAILURES times. */
  | 'retry_limit'
  /** A worker's own check-in saved on an earlier day (the server records "today"). */
  | 'stale_day'
  /** Its project, site or worker id is not an id: it is never put into a request. */
  | 'invalid_reference'
  /** Saved by an app version that did not record who saved it. */
  | 'unknown_owner';

export interface EntryFailure {
  kind:    FailureKind;
  message: string;
  status?: number;
  /** The server's error code, when it sent one. */
  code?:   string;
  at:      string;
}

export interface QueueEntry {
  id:        string;
  type:      OfflineOpType;
  payload:   Record<string, unknown>;
  /** Who saved it; null only for entries from an app version that did not record it. */
  userId:    string | null;
  /** Short description for the screen, e.g. "Jane Doe · 2026-11-24 · 8h". */
  label?:    string;
  createdAt: string;
  state:     EntryState;
  /** Requests started for this entry. */
  attempts:  number;
  /** Server-side failures counted toward MAX_TRANSIENT_FAILURES. */
  transientFailures: number;
  /** Why it is still waiting (no connection, server error, signed out). */
  lastError?:     string;
  lastAttemptAt?: string;
  /** Automatic retries wait until then after a server-side failure; a manual sync does not. */
  nextAttemptAt?: string;
  failure?:       EntryFailure;
  syncedAt?:      string;
  /** Synced because the server already held this user's identical record. */
  alreadyOnServer?: boolean;
  serverId?:      string;
  /** Set on entries converted from the version-1 file. */
  migratedFrom?:  1;
}

export interface QueueLogEvent {
  at:       string;
  event:    string;
  entryId?: string;
  type?:    string;
  userId?:  string | null;
  detail?:  string;
}

export interface QueueFile {
  version: 2;
  entries: QueueEntry[];
  /** Recent queue events (sync, failure, dismiss, delete), newest last. */
  log:     QueueLogEvent[];
  /** Items from the file that could not be understood; kept, never sent. */
  invalid: unknown[];
  /** Queue files that could not be read, copied aside (name, time, reason). */
  unreadable: Array<{ copy: string; at: string; reason: string }>;
}

/** Where the queue file lives. write() must replace the contents atomically. */
export interface QueueStorage {
  read(): Promise<string | null>;
  write(contents: string): Promise<void>;
  /** Keeps a copy of a file that could not be read, before the queue starts afresh; returns its name. */
  preserveUnreadable(contents: string): Promise<string | void>;
}

/** The server's record for the worker and day of a queued entry (see findExisting). */
export interface ServerRecord {
  id:           string;
  recordedById: string | null;
  fields:       Record<string, unknown>;
}

export interface QueueTransport {
  /** Sends the entry; resolves on success, throws the HTTP client's error otherwise. */
  send(entry: QueueEntry): Promise<{ serverId?: string }>;
  /** The server's record for the entry's worker, site and day, or null. Throws like send. */
  findExisting(entry: QueueEntry): Promise<ServerRecord | null>;
  /** True when the server answers at all (any HTTP status); false when unreachable. */
  isServerReachable(): Promise<boolean>;
}

export interface QueueDeps {
  storage:       QueueStorage;
  transport:     QueueTransport;
  now:           () => number;
  currentUserId: () => string | null;
  newId?:        () => string;
  /** Id format check; the default is the API's (a UUID). Only tests replace it. */
  isValidId?:    (id: unknown) => boolean;
  /** Told about every entry that becomes failed (the app forgets workers the server refused). */
  onFailed?:     (entry: QueueEntry) => void;
  /** Device log for failures and deliberate removals (no payload contents). */
  warn?:         (message: string) => void;
}

export type EnqueueResult =
  | { status: 'queued';         entry: QueueEntry }
  /** The same entry is already waiting; nothing new was saved. */
  | { status: 'already_queued'; entry: QueueEntry }
  /** A different entry for the same worker and day is waiting; nothing new was saved. */
  | { status: 'blocked';        entry: QueueEntry; message: string };

export type FlushStop = 'offline' | 'signed_out' | 'rate_limited' | 'timeout' | 'user_changed' | 'storage' | 'paused';

export interface FlushReport {
  ran:             boolean;
  synced:          number;
  alreadyOnServer: number;
  failed:          number;
  /** Pending entries of the user left after this run. */
  stillPending:    number;
  stoppedBy?:      FlushStop;
  at:              string;
}

export interface QueueView {
  loaded:         boolean;
  /** pending + sending, oldest first */
  pending:        QueueEntry[];
  failed:         QueueEntry[];
  recentlySynced: QueueEntry[];
  lastSyncedAt:   string | null;
  /** Entries of other accounts on this phone (count only; never shown or sent). */
  otherAccounts:  number;
  /** Entries from the previous app version with no recorded user (count only). */
  previousVersion: number;
  /** Queue files or items that could not be read; kept on the phone. */
  unreadable:     number;
}

// ─── Constants ────────────────────────────────────────────────────────────────

export const MAX_TRANSIENT_FAILURES = 5;
export const SYNCED_RETENTION_MS    = 24 * 60 * 60 * 1000;
export const RECENTLY_SYNCED_MS     = 30 * 60 * 1000;
export const MAX_LOG_EVENTS         = 200;
/** A larger queue file is not opened: it is copied aside whole and reported. */
export const MAX_FILE_CHARS         = 16_000_000;
/** A new entry that would make the file larger than this is refused ("Not saved"). Far below MAX_FILE_CHARS. */
export const MAX_SAVE_CHARS         = 4_000_000;
/** Items nested deeper than this could not be saved again; they stay in the copy. */
export const MAX_DEPTH              = 32;

/** Wait before the next automatic try after the n-th server-side failure. */
export function backoffMs(failures: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, failures - 1), 15 * 60_000);
}

// ─── Error classification ─────────────────────────────────────────────────────

export type ErrorClass =
  | { kind: 'offline';   reason: string }
  | { kind: 'timeout' }
  | { kind: 'auth'; companySuspended?: boolean }
  | { kind: 'conflict';  message: string; code?: string }
  | { kind: 'transient'; status?: number; message: string }
  | { kind: 'rejected';  status: number; message: string; code?: string };

/** Error code of a queued request the HTTP client refused because its owner is not signed in. */
export const QUEUE_OWNER_CHANGED = 'ERR_QUEUE_OWNER_CHANGED';

/**
 * The API's code (with 403) when the company's access is suspended. The
 * same value as COMPANY_SUSPENDED in src/utils/companySuspended.ts; kept here
 * so that this file imports nothing (Node runs it directly in the tests).
 */
const COMPANY_SUSPENDED = 'COMPANY_SUSPENDED';

/** Why a pending entry waits while its company's access is suspended. */
export const WAITING_COMPANY_SUSPENDED =
  "Your company's access is suspended. Kept on this phone and sent after you sign in again.";

/**
 * The same text as COMPANY_SUSPENDED_MESSAGE in src/utils/companySuspended.ts
 * (a test checks that they match); kept here for the same reason.
 */
export const COMPANY_SUSPENDED_TEXT =
  "Your company's access is suspended. Contact your company administrator or ConstructOS support.";

/** 409 codes that mean "a record for this worker and day already exists". */
const DUPLICATE_CODES = new Set(['LABOUR_ENTRY_EXISTS', 'ATTENDANCE_EXISTS']);

/** The "sub" (user id) of a JWT access token, or null when it cannot be read. */
export function tokenSubject(token: string | null | undefined, decodeBase64: (s: string) => string): string | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    const sub = (JSON.parse(decodeBase64(b64)) as { sub?: unknown }).sub;
    return typeof sub === 'string' ? sub : null;
  } catch {
    return null;
  }
}

/**
 * May a queued request owned by ownerId leave now? Only when the signed-in
 * user is the owner and the access token, when it can be read, is the owner's.
 */
export function queuedRequestAllowed(ownerId: string | null | undefined, signedInUserId: string | null, tokenUserId: string | null): boolean {
  if (!ownerId || signedInUserId !== ownerId) return false;
  return tokenUserId === null || tokenUserId === ownerId;
}

const NETWORK_CODES = new Set(['ERR_NETWORK', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT']);

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

/** The server's explanation, with field errors when it sent them. */
export function serverMessage(data: unknown, status: number): string {
  const d = asRecord(data);
  const error = typeof d?.['error'] === 'string' ? (d['error'] as string) : '';
  const details = asRecord(d?.['details']);
  const fieldText = details
    ? Object.entries(details)
        .map(([field, msgs]) => `${field}: ${Array.isArray(msgs) ? msgs.join(', ') : String(msgs)}`)
        .join('; ')
    : '';
  const text = [error, fieldText].filter(Boolean).join(' — ');
  return text || `The server refused this entry (HTTP ${status})`;
}

/**
 * Sorts an HTTP client (axios-shaped) error into what the queue does with it.
 * No response: a timeout, or no connection. A response: by status.
 */
export function classifyError(err: unknown): ErrorClass {
  const e = asRecord(err);
  const response = asRecord(e?.['response']);
  const status = typeof response?.['status'] === 'number' ? (response['status'] as number) : undefined;

  if (status !== undefined) {
    if (status === 401) return { kind: 'auth' };
    // The company's access is suspended: waits like a 401 for the same user
    // to sign in again (after the company is reactivated).
    if (status === 403 && asRecord(response?.['data'])?.['code'] === COMPANY_SUSPENDED) {
      return { kind: 'auth', companySuspended: true };
    }
    if (status === 409) {
      const code = asRecord(response?.['data'])?.['code'];
      return { kind: 'conflict', message: serverMessage(response?.['data'], status), code: typeof code === 'string' ? code : undefined };
    }
    if (status === 408) return { kind: 'transient', status, message: 'The server timed out (HTTP 408)' };
    if (status === 429) return { kind: 'transient', status, message: 'The server is busy (HTTP 429)' };
    if (status >= 500)  return { kind: 'transient', status, message: `Server error (HTTP ${status})` };
    if (status >= 400) {
      const code = asRecord(response?.['data'])?.['code'];
      return { kind: 'rejected', status, message: serverMessage(response?.['data'], status), code: typeof code === 'string' ? code : undefined };
    }
    return { kind: 'transient', status, message: `Unexpected answer (HTTP ${status})` };
  }

  const code = typeof e?.['code'] === 'string' ? (e['code'] as string) : '';
  const message = typeof e?.['message'] === 'string' ? (e['message'] as string) : '';
  // The app refused to send a queued request because its owner is not the
  // signed-in user: it waits for the owner, like a 401.
  if (code === QUEUE_OWNER_CHANGED) return { kind: 'auth' };
  if (TIMEOUT_CODES.has(code) || /timeout|timed out/i.test(message)) return { kind: 'timeout' };
  if (NETWORK_CODES.has(code) || e?.['isAxiosError'] === true || /network/i.test(message)) {
    return { kind: 'offline', reason: 'No connection to the server' };
  }
  // Not a network error at all (e.g. a build without a server address):
  // counted like a server failure so it ends up visible as failed.
  return { kind: 'transient', message: message || 'Unexpected error' };
}

/**
 * For a screen whose save just failed: true when the entry should be kept on
 * the phone and sent later (no connection, timeout, server-side failure, the
 * session ending or the company's access being suspended), false when the
 * user has to fix it (4xx, 409). What the user is then told comes from
 * enqueueOutcome, given the same error.
 */
export function shouldQueueAfterError(err: unknown): boolean {
  const k = classifyError(err).kind;
  return k === 'offline' || k === 'timeout' || k === 'transient' || k === 'auth';
}

/**
 * For a list a form could not load: true only when the server could not be
 * reached or could not answer (no connection, a timeout, 408, 429 or 5xx), so
 * the form may use the list kept on this phone. False after 401 (the session
 * ended), any other refusal, and anything that is not a failed request (for
 * example an answer the app could not read).
 */
export function storedListMayBeOffered(err: unknown): boolean {
  const c = classifyError(err);
  if (c.kind === 'offline' || c.kind === 'timeout') return true;
  return c.kind === 'transient' && c.status !== undefined && (c.status === 408 || c.status === 429 || c.status >= 500);
}

/**
 * What a screen tells the user after trying to keep an entry offline.
 * saved=false → keep the form open. cause: the error that made the save
 * fail. When it is the answer for a company whose access is suspended, the
 * user is told that, and that the entry is kept on this phone until they
 * sign in again, never that the connection is missing (companySuspended).
 */
export function enqueueOutcome(
  result: EnqueueResult, what: string, cause?: unknown,
): { saved: boolean; title: string; message: string; companySuspended?: true } {
  if (result.status === 'blocked') return { saved: false, title: 'Not saved', message: result.message };
  const c = cause === undefined ? null : classifyError(cause);
  if (c?.kind === 'auth' && c.companySuspended) {
    return {
      saved: true,
      title: 'Company access suspended',
      message: `${COMPANY_SUSPENDED_TEXT}\n\n${what} kept on this phone and sent after you sign in again.`,
      companySuspended: true,
    };
  }
  if (result.status === 'already_queued') {
    return { saved: true, title: 'Saved Offline', message: `${what} queued already — this entry is waiting to sync.` };
  }
  return { saved: true, title: 'Saved Offline', message: `${what} queued — saved on this phone and sent automatically when the connection returns.` };
}

// ─── Payload helpers ──────────────────────────────────────────────────────────

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

/** Calendar day (YYYY-MM-DD) in the phone's time zone. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dataOf(entry: { type: OfflineOpType; payload: Record<string, unknown> }): Record<string, unknown> {
  return asRecord(entry.payload['data']) ?? {};
}

/** Site, worker and day: the server keeps one labour entry / attendance record per key. */
export function naturalKey(entry: { type: OfflineOpType; payload: Record<string, unknown>; createdAt: string }): string {
  const d = dataOf(entry);
  switch (entry.type) {
    case 'labour_create':
      return `labour|${str(d['siteId'])}|${str(d['workerId'])}|${str(d['date'])}`;
    case 'attendance_create':
      return `attendance|${str(entry.payload['siteId'])}|${str(d['workerId'])}|${str(d['date'])}`;
    case 'attendance_self':
      return `self|${str(entry.payload['siteId'])}|${localDay(Date.parse(entry.createdAt))}`;
  }
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const r = asRecord(v);
  if (r) {
    return `{${Object.keys(r).filter((k) => r[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(r[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

function samePayload(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return stableStringify(a) === stableStringify(b);
}

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isUuid = (id: unknown): boolean => typeof id === 'string' && UUID_RE.test(id);

/** The ids of an entry that end up in a request. */
function referencedIds(entry: QueueEntry): unknown[] {
  const d = dataOf(entry);
  switch (entry.type) {
    case 'labour_create':     return [d['projectId'], d['siteId'], d['workerId']];
    case 'attendance_create': return [entry.payload['projectId'], entry.payload['siteId'], d['workerId']];
    case 'attendance_self':   return [entry.payload['projectId'], entry.payload['siteId']];
  }
}

/** Nested deeper than max? Iterative, so any depth can be checked. */
function deeperThan(value: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 1]];
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [v, depth] = top;
    if (v === null || typeof v !== 'object') continue;
    if (depth > max) return true;
    for (const child of Object.values(v)) stack.push([child, depth + 1]);
  }
  return false;
}

/** null, undefined and '' are all "no value". */
function sameText(a: unknown, b: unknown): boolean {
  const n = (v: unknown) => (v === undefined || v === null || v === '' ? null : String(v));
  return n(a) === n(b);
}

function sameNumber(a: unknown, b: unknown): boolean {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.005;
}

function sameDay(serverDate: unknown, day: unknown): boolean {
  return str(serverDate).slice(0, 10) === str(day);
}

/**
 * True when the server's record is this entry already saved: recorded by the
 * same user, for the same worker and day, with the same details. Anything else
 * (another person's record, or the same person's with different hours, status,
 * times or notes) is a different entry, so the queued one is NOT treated as
 * saved.
 */
export function matchesQueuedEntry(entry: QueueEntry, record: ServerRecord): boolean {
  if (!entry.userId || record.recordedById !== entry.userId) return false;
  const d = dataOf(entry);
  const f = record.fields;
  switch (entry.type) {
    case 'labour_create':
      return str(f['workerId']) === str(d['workerId'])
        && sameDay(f['date'], d['date'])
        && sameNumber(f['hoursWorked'], d['hoursWorked'])
        && sameText(f['notes'], d['notes'])
        // A rate that was sent must be seen to be the same; hidden is not the same.
        && (d['dailyRate'] === undefined || (f['dailyRate'] !== null && sameNumber(f['dailyRate'], d['dailyRate'])));
    case 'attendance_create':
      return str(f['workerId']) === str(d['workerId'])
        && sameDay(f['date'], d['date'])
        && str(f['status']) === str(d['status'])
        && sameText(f['checkInTime'], d['checkInTime'])
        && sameText(f['checkOutTime'], d['checkOutTime'])
        && sameText(f['notes'], d['notes']);
    case 'attendance_self':
      return false;
  }
}

/** Everything matches except that a rate was sent and the server does not show the stored one. */
function onlyRateHidden(entry: QueueEntry, record: ServerRecord): boolean {
  const { dailyRate, ...rest } = dataOf(entry);
  return entry.type === 'labour_create' && dailyRate !== undefined
    && (record.fields['dailyRate'] === undefined || record.fields['dailyRate'] === null)
    && matchesQueuedEntry({ ...entry, payload: { ...entry.payload, data: rest } }, record);
}

/** Short description when the screen gave none. */
export function describeEntry(entry: QueueEntry): string {
  if (entry.label) return entry.label;
  const d = dataOf(entry);
  switch (entry.type) {
    case 'labour_create':     return `Labour entry · ${str(d['date'])} · ${str(d['hoursWorked'])}h`;
    case 'attendance_create': return `Attendance · ${str(d['date'])} · ${str(d['status'])}`;
    // The day on the phone's calendar, as the stale-day check uses (not the UTC day).
    case 'attendance_self':   return `Check-in · ${localDay(Date.parse(entry.createdAt))}`;
  }
}

// ─── File format ──────────────────────────────────────────────────────────────

function emptyFile(): QueueFile {
  return { version: 2, entries: [], log: [], invalid: [], unreadable: [] };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function toEntry(raw: unknown): QueueEntry | null {
  const r = asRecord(raw);
  if (!r) return null;
  const type = r['type'] as OfflineOpType;
  const payload = asRecord(r['payload']);
  const state = r['state'] as EntryState;
  if (typeof r['id'] !== 'string' || !OP_TYPES.includes(type) || !payload || !STATES.includes(state)) return null;
  const failure = asRecord(r['failure']);
  return {
    id:                r['id'] as string,
    type,
    payload,
    userId:            typeof r['userId'] === 'string' ? (r['userId'] as string) : null,
    label:             optStr(r['label']),
    createdAt:         optStr(r['createdAt']) ?? new Date(0).toISOString(),
    state,
    attempts:          num(r['attempts']),
    transientFailures: num(r['transientFailures']),
    lastError:         optStr(r['lastError']),
    lastAttemptAt:     optStr(r['lastAttemptAt']),
    nextAttemptAt:     optStr(r['nextAttemptAt']),
    failure:           failure ? {
      kind:    failure['kind'] as FailureKind,
      message: str(failure['message']),
      status:  typeof failure['status'] === 'number' ? (failure['status'] as number) : undefined,
      at:      str(failure['at']),
    } : undefined,
    syncedAt:          optStr(r['syncedAt']),
    alreadyOnServer:   r['alreadyOnServer'] === true ? true : undefined,
    serverId:          optStr(r['serverId']),
    migratedFrom:      r['migratedFrom'] === 1 ? 1 : undefined,
  };
}

/**
 * Version 1 (app builds up to this change) stored a bare array of
 * { id, type, payload, createdAt, retryCount, userId? }. Every op becomes a
 * pending entry with no counted failures (version 1 also counted offline
 * attempts). An op with no userId (builds before user tagging) has no owner
 * and gets none: it is kept as failed ("unknown_owner") and only counted.
 */
export function migrateV1(ops: unknown[], nowIso: string): { file: QueueFile; migrated: number } {
  const file = emptyFile();
  for (const raw of ops) {
    const r = asRecord(raw);
    const type = r?.['type'] as OfflineOpType;
    const payload = asRecord(r?.['payload']);
    if (!r || typeof r['id'] !== 'string' || !OP_TYPES.includes(type) || !payload) {
      file.invalid.push(raw);
      continue;
    }
    const userId = typeof r['userId'] === 'string' && r['userId'] ? (r['userId'] as string) : null;
    file.entries.push({
      id:                r['id'] as string,
      type,
      payload,
      userId,
      createdAt:         optStr(r['createdAt']) ?? nowIso,
      state:             userId ? 'pending' : 'failed',
      attempts:          num(r['retryCount']),
      transientFailures: 0,
      failure:           userId ? undefined : {
        kind: 'unknown_owner',
        message: 'Saved by a previous version of the app, which did not record who saved it. Kept on this phone; it is not sent.',
        at: nowIso,
      },
      migratedFrom: 1,
    });
  }
  file.log.push({
    at: nowIso, event: 'migrated_v1',
    detail: `${file.entries.length} entries, ${file.invalid.length} unreadable kept`,
  });
  return { file, migrated: file.entries.length };
}

type Parsed =
  /** tooDeep: items left out because they could not be saved again; the original file must be copied aside. */
  | { ok: true; file: QueueFile; needsWrite: boolean; tooDeep?: number }
  | { ok: false };

export function parseQueueFile(raw: string | null, nowIso: string): Parsed {
  if (raw === null || raw.trim() === '') return { ok: true, file: emptyFile(), needsWrite: false };
  if (raw.length > MAX_FILE_CHARS) return { ok: false };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  let tooDeep = 0;
  const shallow = (items: unknown[]): unknown[] => items.filter((item) => {
    if (!deeperThan(item, MAX_DEPTH)) return true;
    tooDeep++;
    return false;
  });
  if (Array.isArray(data)) {
    return { ok: true, file: migrateV1(shallow(data), nowIso).file, needsWrite: true, tooDeep };
  }
  const r = asRecord(data);
  if (r && r['version'] === 2 && Array.isArray(r['entries'])) {
    const file = emptyFile();
    for (const e of shallow(r['entries'] as unknown[])) {
      const entry = toEntry(e);
      if (entry) file.entries.push(entry);
      else file.invalid.push(e);
    }
    file.log = Array.isArray(r['log']) ? (shallow(r['log']) as QueueLogEvent[]) : [];
    if (Array.isArray(r['invalid'])) file.invalid = file.invalid.concat(shallow(r['invalid']));
    if (Array.isArray(r['unreadable'])) file.unreadable = shallow(r['unreadable']) as QueueFile['unreadable'];
    return { ok: true, file, needsWrite: tooDeep > 0, tooDeep };
  }
  return { ok: false };
}

// ─── File storage with atomic replace ─────────────────────────────────────────

export interface FileOps {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, contents: string): Promise<void>;
  /** Renames from → to, replacing to. */
  move(from: string, to: string): Promise<void>;
}

/**
 * Writes go to "<path>.tmp" first and are then renamed over <path>, so a kill
 * at any moment leaves either the old or the new complete file. On Android the
 * rename replaces the file in one step. On iOS the old file is deleted before
 * the rename; a kill in between leaves only the temp file (complete: it was
 * written before the delete started). read() renames it into place first, so
 * the next write cannot overwrite the only copy. Not covered: a power loss
 * or OS crash (no fsync is available), only an app kill.
 */
export function createFileStorage(ops: FileOps, path: string, now: () => number): QueueStorage {
  const tmp = `${path}.tmp`;
  return {
    async read() {
      if (await ops.exists(path)) return ops.read(path);
      if (await ops.exists(tmp)) {
        await ops.move(tmp, path);
        return ops.read(path);
      }
      return null;
    },
    async write(contents) {
      await ops.write(tmp, contents);
      await ops.move(tmp, path);
    },
    async preserveUnreadable(contents) {
      const copy = `${path}.unreadable-${now()}`;
      await ops.write(copy, contents);
      return copy.slice(copy.lastIndexOf('/') + 1);
    },
  };
}

// ─── Queue ────────────────────────────────────────────────────────────────────

type Outcome =
  | { kind: 'synced'; serverId?: string; already: boolean }
  | { kind: 'offline'; reason: string }
  | { kind: 'signed_out'; companySuspended?: boolean }
  | { kind: 'transient'; message: string; status?: number; stop?: FlushStop }
  | { kind: 'failed'; failure: Omit<EntryFailure, 'at'> };

/** Is this entry already on the server? 'unknown' when the check itself failed. */
type ExistingCheck = { kind: 'own'; serverId: string } | { kind: 'other'; record: ServerRecord } | { kind: 'none' } | { kind: 'unknown'; err: unknown };

const CONFLICT_OTHER_USER =
  'Someone else already recorded this worker on this date. Check the list, then dismiss this one.';
const CONFLICT_DIFFERENT =
  'An entry for this worker on this date already exists with different details. Check the list, then dismiss this one.';
const CONFLICT_RATE_HIDDEN =
  'Your entry for this worker on this date is on the server, but its daily rate is not visible to you, so it cannot be confirmed to be the same. Ask the office to check the rate, then dismiss this one.';
const CONFLICT_SELF =
  'A record for you on this day is already on the server (perhaps recorded by your supervisor); this check-in was not added to it.';

/** "<server's reason>. <what to do>" */
function withServerReason(serverMsg: string, advice: string): string {
  const reason = serverMsg.replace(/[.\s]+$/, '');
  return reason ? `Not saved: ${reason}. ${advice}` : `Not saved. ${advice}`;
}

export class OfflineQueue {
  private file: QueueFile | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private flushing: Promise<FlushReport> | null = null;
  private queuedFlush: Promise<FlushReport> | null = null;
  private queuedManual = false;
  private paused = false;
  private listeners = new Set<() => void>();
  lastReport: FlushReport | null = null;
  private readonly deps: QueueDeps;

  /** The file could not be opened or migrated: reported on screen, not shown as empty. */
  private loadFailed = false;
  /** The copy already made of an unreadable file whose load then failed. */
  private preserved: { raw: string | null; copy: string } | null = null;
  /** The file's contents as last written by mutate: its next "before". */
  private saved: string | null = null;

  constructor(deps: QueueDeps) {
    this.deps = deps;
  }

  // ── Observation ──────────────────────────────────────────────────────────

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    for (const l of this.listeners) {
      try { l(); } catch { /* a screen's listener must not break the queue */ }
    }
  }

  isFlushing(): boolean {
    return this.flushing !== null;
  }

  /** What one user sees. Everything that is not theirs is only counted. */
  view(userId: string | null): QueueView {
    const now = this.deps.now();
    const entries = this.file?.entries ?? [];
    const own = entries.filter((e) => userId !== null && e.userId === userId);
    const synced = own.filter((e) => e.state === 'synced');
    const lastSyncedAt = synced.reduce<string | null>((max, e) => (e.syncedAt && (!max || e.syncedAt > max) ? e.syncedAt : max), null);
    return {
      loaded:  this.file !== null,
      pending: own.filter((e) => e.state === 'pending' || e.state === 'sending').sort(byCreated),
      failed:  own.filter((e) => e.state === 'failed').sort(byCreated),
      recentlySynced: synced.filter((e) => e.syncedAt && now - Date.parse(e.syncedAt) <= RECENTLY_SYNCED_MS),
      lastSyncedAt,
      otherAccounts:   entries.filter((e) => e.userId !== null && e.userId !== userId && e.state !== 'synced').length,
      previousVersion: entries.filter((e) => e.userId === null).length,
      unreadable:      (this.file?.unreadable.length ?? 0) + (this.file?.invalid.length ?? 0) + (this.loadFailed ? 1 : 0),
    };
  }

  /** True when the user has a pending entry an automatic sync may send now. */
  hasDuePending(userId: string | null): boolean {
    if (this.loadFailed && userId !== null) return true; // try to open the file again
    const now = this.deps.now();
    return (this.file?.entries ?? []).some((e) => e.userId !== null && e.userId === userId
      && (e.state === 'pending' || e.state === 'sending')
      && (!e.nextAttemptAt || Date.parse(e.nextAttemptAt) <= now));
  }

  // ── Loading and saving ───────────────────────────────────────────────────

  /** Reads (and if needed migrates) the queue file. Safe to call repeatedly. */
  async load(): Promise<void> {
    await this.serial(async () => { await this.ensureLoaded(); });
  }

  private async ensureLoaded(): Promise<QueueFile> {
    if (this.file) return this.file;
    const nowIso = new Date(this.deps.now()).toISOString();
    let raw: string | null;
    try {
      raw = await this.deps.storage.read();
    } catch (err) {
      // Could not read: do not start empty, which would overwrite the file.
      this.reportLoadFailed();
      throw err;
    }
    const parsed = parseQueueFile(raw, nowIso);
    const file = parsed.ok ? parsed.file : emptyFile();
    let needsWrite = !parsed.ok || parsed.needsWrite;
    if (!parsed.ok || parsed.tooDeep) {
      // Unreadable (wholly or in part) or a format this version does not
      // know: keep a copy first (throws → nothing is overwritten), and keep
      // saying so on screen. A retry in the same run reuses its copy.
      if (this.preserved?.raw !== raw) {
        try {
          this.preserved = { raw, copy: (await this.deps.storage.preserveUnreadable(raw ?? '')) || 'copy' };
        } catch (err) {
          this.reportLoadFailed();
          throw err;
        }
      }
      const { copy } = this.preserved as { copy: string };
      file.unreadable.push({ copy, at: nowIso, reason: 'could not be read by this version of the app' });
      file.log.push({ at: nowIso, event: 'unreadable_file_preserved', detail: copy });
      this.warn(parsed.ok
        ? 'part of the queue file could not be read; a copy of the file was kept'
        : 'queue file could not be read; a copy was kept and a new queue started');
      needsWrite = true;
    }
    if (needsWrite) {
      // The old (or preserved) file stays on disk until this succeeds; any
      // later change writes the new format again.
      try {
        await this.deps.storage.write(JSON.stringify(file));
      } catch (err) {
        // A migration that was not saved has not happened: the next load
        // repeats it from the untouched old file.
        if (parsed.ok) {
          this.reportLoadFailed();
          throw err;
        }
      }
    }
    this.loadFailed = false;
    this.preserved = null;
    this.file = file;
    this.emit();
    return file;
  }

  private reportLoadFailed(): void {
    this.loadFailed = true;
    this.warn('the queue file could not be opened; it is left as it is');
    this.emit();
  }

  /** Runs fn on the loaded file and saves it; on a failed save the in-memory state is put back. */
  private mutate<T>(fn: (file: QueueFile) => T, maxChars = Infinity): Promise<T> {
    return this.serial(async () => {
      const file = await this.ensureLoaded();
      const before = this.saved ?? JSON.stringify(file);
      const result = fn(file);
      try {
        const after = JSON.stringify(file);
        if (after.length > maxChars && after.length > before.length) throw new Error('The offline queue is full');
        await this.deps.storage.write(after);
        this.saved = after;
      } catch (err) {
        this.file = JSON.parse(before) as QueueFile;
        throw err;
      }
      this.emit();
      return result;
    });
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** By id AND owner: another user's entry with the same id is never touched. */
  private find(file: QueueFile, id: string, userId: string): QueueEntry | undefined {
    return file.entries.find((e) => e.id === id && e.userId === userId);
  }

  private record(file: QueueFile, event: string, entry?: QueueEntry, detail?: string): void {
    file.log.push({
      at: new Date(this.deps.now()).toISOString(),
      event,
      ...(entry && { entryId: entry.id, type: entry.type, userId: entry.userId }),
      ...(detail && { detail }),
    });
    if (file.log.length > MAX_LOG_EVENTS) file.log.splice(0, file.log.length - MAX_LOG_EVENTS);
  }

  private warn(message: string): void {
    this.deps.warn?.(`[offline-queue] ${message}`);
  }

  private nowIso(): string {
    return new Date(this.deps.now()).toISOString();
  }

  // ── Adding ───────────────────────────────────────────────────────────────

  /**
   * Saves an entry on the phone. Resolves only after it is on disk; throws
   * when it could not be saved (the screen must then say it was NOT saved).
   * userId: the user who pressed save, captured before the request (the
   * session may have ended while it ran).
   */
  async enqueue(
    type: OfflineOpType,
    payload: Record<string, unknown>,
    opts: { userId?: string | null; label?: string } = {},
  ): Promise<EnqueueResult> {
    const userId = opts.userId ?? this.deps.currentUserId();
    if (!userId) throw new Error('Cannot keep an entry offline without a signed-in user');
    const createdAt = this.nowIso();
    const candidate = { type, payload, createdAt };
    const key = naturalKey(candidate);

    return this.mutate((file) => {
      const waiting = file.entries.find((e) => e.userId === userId && e.type === type
        && (e.state === 'pending' || e.state === 'sending') && naturalKey(e) === key);
      if (waiting) {
        if (samePayload(waiting.payload, payload)) return { status: 'already_queued', entry: waiting } as EnqueueResult;
        return {
          status: 'blocked',
          entry: waiting,
          message: 'An entry for this worker on this date is already waiting to be sent. Sync it first; to change it, dismiss it once it has failed or edit it after it is sent.',
        } as EnqueueResult;
      }
      const entry: QueueEntry = {
        id: this.deps.newId?.() ?? `${this.deps.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        type,
        payload,
        userId,
        label: opts.label,
        createdAt,
        state: 'pending',
        attempts: 0,
        transientFailures: 0,
      };
      file.entries.push(entry);
      this.record(file, 'queued', entry);
      return { status: 'queued', entry } as EnqueueResult;
    }, MAX_SAVE_CHARS);
  }

  // ── Sending ──────────────────────────────────────────────────────────────

  /**
   * Sends the signed-in user's pending entries, oldest first. Automatic runs
   * skip entries still in back-off; manual runs (a tap) send everything. A
   * call during a run is answered by one more run right after it.
   */
  flush(opts: { manual?: boolean } = {}): Promise<FlushReport> {
    if (!this.flushing) return this.startFlush(!!opts.manual);
    if (opts.manual) this.queuedManual = true;
    if (!this.queuedFlush) {
      const next = () => {
        const manual = this.queuedManual;
        this.queuedFlush = null;
        this.queuedManual = false;
        return this.flushing ?? this.startFlush(manual);
      };
      this.queuedFlush = this.flushing.then(next, next);
    }
    return this.queuedFlush;
  }

  private startFlush(manual: boolean): Promise<FlushReport> {
    const run = this.runFlush(manual)
      .catch((): FlushReport => ({
        ran: false, synced: 0, alreadyOnServer: 0, failed: 0, stillPending: 0, stoppedBy: 'storage', at: this.nowIso(),
      }))
      .then((report) => { this.lastReport = report; return report; })
      .finally(() => { this.flushing = null; this.emit(); });
    this.flushing = run;
    this.emit();
    return run;
  }

  private async runFlush(manual: boolean): Promise<FlushReport> {
    const report: FlushReport = { ran: true, synced: 0, alreadyOnServer: 0, failed: 0, stillPending: 0, at: this.nowIso() };
    if (this.paused) return { ...report, ran: false, stoppedBy: 'paused' };
    const userId = this.deps.currentUserId();
    if (!userId) return { ...report, ran: false, stoppedBy: 'signed_out' };

    let file: QueueFile;
    try {
      file = await this.serial(() => this.ensureLoaded());
    } catch {
      return { ...report, ran: false, stoppedBy: 'storage' };
    }
    const now = this.deps.now();
    const ids = file.entries
      .filter((e) => e.userId === userId && (e.state === 'pending' || e.state === 'sending')
        && (manual || !e.nextAttemptAt || Date.parse(e.nextAttemptAt) <= now))
      .sort(byCreated)
      .map((e) => e.id);

    for (const id of ids) {
      if (this.paused) { report.stoppedBy = 'paused'; break; }
      if (this.deps.currentUserId() !== userId) { report.stoppedBy = 'user_changed'; break; }
      const stop = await this.sendOne(id, userId, report);
      if (stop) { report.stoppedBy = stop; break; }
    }

    try {
      await this.mutate((f) => this.prune(f));
    } catch { /* pruning can wait */ }
    report.stillPending = (this.file?.entries ?? [])
      .filter((e) => e.userId === userId && (e.state === 'pending' || e.state === 'sending')).length;
    return report;
  }

  private async sendOne(id: string, userId: string, report: FlushReport): Promise<FlushStop | undefined> {
    let entry: QueueEntry | undefined;
    try {
      entry = await this.mutate((file) => {
        const e = this.find(file, id, userId);
        if (!e || (e.state !== 'pending' && e.state !== 'sending')) return undefined;
        if (e.type === 'attendance_self' && localDay(Date.parse(e.createdAt)) !== localDay(this.deps.now())) {
          // The server records a check-in for the day it arrives, so sending
          // it later would record the wrong day.
          this.markFailed(file, e, {
            kind: 'stale_day',
            message: `Saved on ${localDay(Date.parse(e.createdAt))}; a check-in can only be sent on the day it was made. Ask your supervisor to record it.`,
          });
          report.failed++;
          return undefined;
        }
        if (!referencedIds(e).every(this.deps.isValidId ?? isUuid)) {
          this.markFailed(file, e, {
            kind: 'invalid_reference',
            message: 'This entry has no valid project, site or worker reference, so it cannot be sent. It is kept on this phone; record it again if it is needed.',
          });
          report.failed++;
          return undefined;
        }
        // Saved before the request leaves, so a kill during the request is recoverable.
        e.state = 'sending';
        e.attempts += 1;
        e.lastAttemptAt = this.nowIso();
        return { ...e, payload: e.payload };
      });
    } catch {
      return 'storage';
    }
    if (!entry) return undefined;

    // The owner again, right before the request leaves (the mark above waited
    // for the disk): another user's session never sends it, and a paused
    // queue (log-out) sends nothing more.
    if (this.paused || this.deps.currentUserId() !== userId) {
      try {
        await this.mutate((file) => { const e = this.find(file, id, userId); if (e && e.state === 'sending') e.state = 'pending'; });
      } catch { return 'storage'; }
      return this.paused ? 'paused' : 'user_changed';
    }

    let outcome: Outcome;
    try {
      const res = await this.deps.transport.send(entry);
      outcome = { kind: 'synced', serverId: res?.serverId, already: false };
    } catch (err) {
      outcome = await this.resolveFailure(entry, err);
    }

    try {
      await this.mutate((file) => this.apply(file, id, userId, outcome, report));
    } catch {
      return 'storage';
    }
    switch (outcome.kind) {
      case 'offline':    return 'offline';
      case 'signed_out': return 'signed_out';
      case 'transient':  return outcome.stop;
      default:           return undefined;
    }
  }

  private async checkExisting(entry: QueueEntry): Promise<ExistingCheck> {
    try {
      const record = await this.deps.transport.findExisting(entry);
      if (!record) return { kind: 'none' };
      return matchesQueuedEntry(entry, record) ? { kind: 'own', serverId: record.id } : { kind: 'other', record };
    } catch (err) {
      return { kind: 'unknown', err };
    }
  }

  /** The server's record could not be read: decide on a later run. */
  private checkFailed(err: unknown): Outcome {
    const again = classifyError(err);
    if (again.kind === 'offline' || again.kind === 'timeout') return { kind: 'offline', reason: 'No connection to the server' };
    if (again.kind === 'auth') return { kind: 'signed_out', companySuspended: again.companySuspended };
    return { kind: 'transient', message: 'Could not check the entry already on the server' };
  }

  private conflictFailure(entry: QueueEntry, record: ServerRecord, serverMsg: string): Outcome {
    if (onlyRateHidden(entry, record)) {
      return { kind: 'failed', failure: { kind: 'conflict', status: 409, message: `${serverMsg.replace(/[.\s]+$/, '')}. ${CONFLICT_RATE_HIDDEN}` } };
    }
    return {
      kind: 'failed',
      failure: {
        kind: 'conflict',
        status: 409,
        message: withServerReason(serverMsg, record.recordedById !== entry.userId ? CONFLICT_OTHER_USER : CONFLICT_DIFFERENT),
      },
    };
  }

  private async resolveFailure(entry: QueueEntry, err: unknown): Promise<Outcome> {
    const c = classifyError(err);
    switch (c.kind) {
      case 'offline':
        return { kind: 'offline', reason: c.reason };
      case 'auth':
        return { kind: 'signed_out', companySuspended: c.companySuspended };
      case 'rejected': {
        if (c.code === 'WORKER_INACTIVE' && entry.type !== 'attendance_self') {
          // The server checks the worker's status before duplicates, so an
          // earlier send whose answer was lost may already be stored.
          const check = await this.checkExisting(entry);
          if (check.kind === 'own') return { kind: 'synced', serverId: check.serverId, already: true };
          if (check.kind === 'unknown') return this.checkFailed(check.err);
          if (check.kind === 'other' && onlyRateHidden(entry, check.record)) return this.conflictFailure(entry, check.record, c.message);
        }
        return { kind: 'failed', failure: { kind: 'rejected', status: c.status, message: c.message, code: c.code } };
      }
      case 'conflict': {
        if (c.code !== undefined && !DUPLICATE_CODES.has(c.code)) {
          // Another kind of conflict (for example a closed period): the
          // server's reason is what the user needs. A period closed after an
          // earlier send whose answer was lost: that send may be stored.
          if (c.code === 'PAY_PERIOD_CLOSED' && entry.type !== 'attendance_self') {
            const check = await this.checkExisting(entry);
            if (check.kind === 'own') return { kind: 'synced', serverId: check.serverId, already: true };
            if (check.kind === 'unknown') return this.checkFailed(check.err);
            if (check.kind === 'other' && onlyRateHidden(entry, check.record)) return this.conflictFailure(entry, check.record, c.message);
          }
          return { kind: 'failed', failure: { kind: 'rejected', status: 409, message: c.message } };
        }
        if (entry.type === 'attendance_self') {
          // A worker cannot read the site's records, so whose record it is
          // cannot be checked: not treated as this check-in.
          return { kind: 'failed', failure: { kind: 'conflict', status: 409, message: withServerReason(c.message, CONFLICT_SELF) } };
        }
        const check = await this.checkExisting(entry);
        if (check.kind === 'own') return { kind: 'synced', serverId: check.serverId, already: true };
        if (check.kind === 'other') return this.conflictFailure(entry, check.record, c.message);
        if (check.kind === 'none') {
          return { kind: 'failed', failure: { kind: 'conflict', status: 409, message: c.message } };
        }
        return this.checkFailed(check.err);
      }
      case 'timeout': {
        // Only a timeout while the server is reachable counts as a failure;
        // otherwise the connection is the problem.
        let reachable = false;
        try { reachable = await this.deps.transport.isServerReachable(); } catch { reachable = false; }
        if (!reachable) return { kind: 'offline', reason: 'No connection to the server (request timed out)' };
        const check = await this.checkExisting(entry);
        if (check.kind === 'own') return { kind: 'synced', serverId: check.serverId, already: true };
        return { kind: 'transient', message: 'The server did not answer in time', stop: 'timeout' };
      }
      case 'transient': {
        if (c.status !== undefined && c.status >= 500 && entry.type !== 'attendance_self') {
          // The save may have gone through before the error (or an older
          // server answers 500 for a duplicate): look before counting it.
          const check = await this.checkExisting(entry);
          if (check.kind === 'own') return { kind: 'synced', serverId: check.serverId, already: true };
          if (check.kind === 'other') return this.conflictFailure(entry, check.record, 'An entry already exists for this worker on this date');
        }
        return { kind: 'transient', message: c.message, status: c.status, stop: c.status === 429 ? 'rate_limited' : undefined };
      }
    }
  }

  private apply(file: QueueFile, id: string, userId: string, outcome: Outcome, report: FlushReport): void {
    const e = this.find(file, id, userId);
    if (!e) return;
    const nowIso = this.nowIso();
    switch (outcome.kind) {
      case 'synced':
        e.state = 'synced';
        e.syncedAt = nowIso;
        e.serverId = outcome.serverId ?? e.serverId;
        e.alreadyOnServer = outcome.already || undefined;
        e.lastError = undefined;
        e.nextAttemptAt = undefined;
        e.failure = undefined;
        dropContents(e);
        if (outcome.already) report.alreadyOnServer++;
        else report.synced++;
        this.record(file, outcome.already ? 'already_on_server' : 'synced', e);
        return;
      case 'offline':
        e.state = 'pending';
        e.lastError = outcome.reason;
        return;
      case 'signed_out':
        e.state = 'pending';
        e.lastError = outcome.companySuspended ? WAITING_COMPANY_SUSPENDED : 'Waiting for you to sign in again';
        return;
      case 'transient':
        e.transientFailures += 1;
        e.lastError = outcome.message;
        if (e.transientFailures >= MAX_TRANSIENT_FAILURES) {
          this.markFailed(file, e, {
            kind: 'retry_limit',
            status: outcome.status,
            message: `The server could not save this entry after ${e.transientFailures} tries (last: ${outcome.message}). Tap Retry to try again.`,
          });
          report.failed++;
        } else {
          e.state = 'pending';
          e.nextAttemptAt = new Date(this.deps.now() + backoffMs(e.transientFailures)).toISOString();
        }
        return;
      case 'failed':
        this.markFailed(file, e, outcome.failure);
        report.failed++;
        return;
    }
  }

  private markFailed(file: QueueFile, e: QueueEntry, failure: Omit<EntryFailure, 'at'>): void {
    e.state = 'failed';
    e.failure = { ...failure, at: this.nowIso() };
    e.nextAttemptAt = undefined;
    this.record(file, 'failed', e, failure.kind);
    this.warn(`entry ${e.id} (${e.type}) needs attention: ${failure.kind}`);
    try { this.deps.onFailed?.(e); } catch { /* informational */ }
  }

  /** Synced entries are counted for a day, without their contents, then removed. */
  private prune(file: QueueFile): void {
    const now = this.deps.now();
    // Entries synced by an earlier version of the app still carry theirs.
    for (const e of file.entries) if (e.state === 'synced') dropContents(e);
    file.entries = file.entries.filter((e) => !(e.state === 'synced' && e.syncedAt
      && now - Date.parse(e.syncedAt) > SYNCED_RETENTION_MS));
  }

  // ── User actions ─────────────────────────────────────────────────────────

  /**
   * Puts the user's own failed entry back in the queue with a fresh failure
   * count. Entries of unknown owner are never sent this way.
   * The caller then runs flush({ manual: true }).
   */
  async retry(id: string): Promise<void> {
    const userId = this.deps.currentUserId();
    if (!userId) throw new Error('Sign in to retry this entry');
    await this.mutate((file) => {
      const e = this.find(file, id, userId);
      if (!e || e.state !== 'failed') return;
      e.state = 'pending';
      e.transientFailures = 0;
      e.failure = undefined;
      e.nextAttemptAt = undefined;
      e.lastError = undefined;
      this.record(file, 'retried', e);
    });
  }

  /** The user deliberately drops a failed entry. Logged; the entry is gone. */
  async dismiss(id: string): Promise<boolean> {
    const userId = this.deps.currentUserId();
    if (!userId) throw new Error('Sign in to dismiss this entry');
    return this.mutate((file) => {
      const e = this.find(file, id, userId);
      if (!e || e.state !== 'failed') return false;
      file.entries = file.entries.filter((x) => x !== e);
      this.record(file, 'dismissed_by_user', e, `${e.failure?.kind ?? 'failed'} by ${userId}`);
      this.warn(`entry ${e.id} (${e.type}) dismissed by the user (${e.failure?.kind ?? 'failed'})`);
      return true;
    });
  }

  /**
   * Stops syncing (log-out): no new request starts, and this resolves once a
   * request already in flight has been answered and recorded.
   */
  async pause(): Promise<void> {
    this.paused = true;
    this.emit();
    while (this.flushing || this.queuedFlush) {
      await (this.queuedFlush ?? this.flushing)?.catch(() => undefined);
    }
  }

  resume(): void {
    this.paused = false;
    this.emit();
  }

  isPaused(): boolean {
    return this.paused;
  }

  /** Pending and failed entries of a user (what log-out asks about). */
  unsyncedCount(userId: string | null): number {
    if (!userId) return 0;
    return (this.file?.entries ?? []).filter((e) => e.userId === userId && e.state !== 'synced').length;
  }

  /**
   * Explicit "delete them" choice when logging out: removes the user's
   * pending, failed and synced entries. Logged. Other users' entries stay.
   */
  async deleteForUser(userId: string): Promise<number> {
    return this.mutate((file) => {
      const mine = file.entries.filter((e) => e.userId === userId);
      const removedUnsynced = mine.filter((e) => e.state !== 'synced');
      for (const e of removedUnsynced) this.record(file, 'deleted_at_logout', e);
      file.entries = file.entries.filter((e) => e.userId !== userId);
      if (removedUnsynced.length) this.warn(`${removedUnsynced.length} unsynced entries deleted by the user at log-out`);
      return removedUnsynced.length;
    });
  }
}

/** The server has it: names, hours, notes and rates need not stay on the phone. */
function dropContents(e: QueueEntry): void {
  e.payload = {};
  e.label = undefined;
}

function byCreated(a: QueueEntry, b: QueueEntry): number {
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
}
