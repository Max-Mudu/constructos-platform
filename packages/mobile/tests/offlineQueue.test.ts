/**
 * Offline queue (src/utils/offlineQueueCore.ts) — run with `npm test` in
 * packages/mobile: Node 24's test runner runs these .ts files directly (its
 * built-in type stripping), so no React Native and no extra package is needed.
 *
 * Test names carry a [category] tag; CI-independent checks look for one
 * passing test per category.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OfflineQueue, MAX_TRANSIENT_FAILURES, SYNCED_RETENTION_MS,
  classifyError, createFileStorage, matchesQueuedEntry, shouldQueueAfterError, parseQueueFile,
} from '../src/utils/offlineQueueCore.ts';
// Namespace access for exports added in review round 2, so this file still
// loads against older versions of the module (each such test fails there).
import * as core from '../src/utils/offlineQueueCore.ts';
import type { QueueEntry, QueueFile, QueueTransport, ServerRecord } from '../src/utils/offlineQueueCore.ts';
import {
  Harness, QUEUE_PATH, attendancePayload, httpError, labourPayload, networkError, timeoutError,
} from './offlineQueue.harness.ts';
import { scenarios } from './offlineQueue.scenarios.ts';
import type { Driver } from './offlineQueue.scenarios.ts';

// ─── Wiring the queue to the fake world ───────────────────────────────────────

function transportFor(h: Harness): QueueTransport {
  return {
    async send(entry) {
      const created = await h.callWrite(entry.type, entry.payload);
      return { serverId: created.id };
    },
    async findExisting(entry): Promise<ServerRecord | null> {
      const d = (entry.payload['data'] ?? {}) as Record<string, unknown>;
      if (entry.type === 'labour_create') {
        const [r] = await h.listLabour(String(d['siteId']), String(d['date']), String(d['workerId']));
        return r ? { id: r.id, recordedById: r.registeredById, fields: { ...r } } : null;
      }
      if (entry.type === 'attendance_create') {
        const [r] = await h.listAttendance(String(entry.payload['siteId']), String(d['date']), String(d['workerId']));
        return r ? { id: r.id, recordedById: r.recordedById, fields: { ...r } } : null;
      }
      return null;
    },
    async isServerReachable() {
      return h.reachable();
    },
  };
}

let idSeq = 0;
function makeQueue(h: Harness, warnings: string[] = [], opts: { realIds?: boolean } = {}): OfflineQueue {
  return new OfflineQueue({
    // The fixtures use short ids; realIds keeps the app's own check.
    ...(!opts.realIds && { isValidId: () => true }),
    storage: createFileStorage(h.fs, QUEUE_PATH, h.clock.now),
    transport: transportFor(h),
    now: h.clock.now,
    currentUserId: () => h.userId,
    newId: () => `e${++idSeq}`,
    warn: (m) => warnings.push(m),
  });
}

function onDisk(h: Harness): QueueFile {
  const raw = h.fs.files.get(QUEUE_PATH);
  assert.ok(raw !== undefined, 'queue file exists');
  const parsed = parseQueueFile(raw, new Date(h.clock.now()).toISOString());
  assert.ok(parsed.ok);
  return parsed.file;
}

function only(h: Harness): QueueEntry {
  const { entries } = onDisk(h);
  assert.equal(entries.length, 1, `exactly one entry on disk, found ${entries.length}`);
  return entries[0]!;
}

function driverFor(h: Harness): Driver {
  let q = makeQueue(h);
  return {
    async enqueue(kind, payload) {
      try {
        const r = await q.enqueue(kind, payload);
        return r.status === 'queued' ? 'accepted' : 'refused';
      } catch {
        return 'refused';
      }
    },
    async flush() { await q.flush(); },
    async restart() { q = makeQueue(h); await q.load(); },
    async unsynced() {
      const raw = h.fs.files.get(QUEUE_PATH);
      if (!raw) return [];
      const parsed = parseQueueFile(raw, new Date(h.clock.now()).toISOString());
      assert.ok(parsed.ok);
      return parsed.file.entries.filter((e) => e.state !== 'synced')
        .map((e) => ({ type: e.type, payload: e.payload, userId: e.userId }));
    },
  };
}

// ─── Shared scenarios ─────────────────────────────────────────────────────────

describe('scenarios', () => {
  for (const s of scenarios) {
    test(s.name, async () => {
      const h = new Harness();
      await s.run(h, driverFor(h));
    });
  }
});

// ─── One flush per outcome ────────────────────────────────────────────────────

describe('outcome of one send, by answer', () => {
  interface Row {
    tag: string;
    name: string;
    setup(h: Harness): void;
    state: QueueEntry['state'];
    counted: number;
    failure?: string;
    rows: number;
    stoppedBy?: string;
    alreadyOnServer?: boolean;
  }
  const rows: Row[] = [
    { tag: 'outcome:success', name: '201 → synced', setup: () => {}, state: 'synced', counted: 0, rows: 1 },
    { tag: 'outcome:offline', name: 'no connection → pending, not counted, sync stops', setup: (h) => { h.net = 'offline'; },
      state: 'pending', counted: 0, rows: 0, stoppedBy: 'offline' },
    { tag: 'outcome:timeout', name: 'timeout, server unreachable → pending, not counted', setup: (h) => { h.net = 'timeout-unreachable'; },
      state: 'pending', counted: 0, rows: 0, stoppedBy: 'offline' },
    { tag: 'outcome:timeout', name: 'timeout while the server is reachable (slow server) → counted, sync stops',
      setup: (h) => h.loseNextAnswer('timeout-no-save'), state: 'pending', counted: 1, rows: 0, stoppedBy: 'timeout' },
    { tag: 'outcome:5xx', name: '500 → pending, counted', setup: (h) => h.server.failNextWrites(500), state: 'pending', counted: 1, rows: 0 },
    { tag: 'outcome:5xx', name: '503 → pending, counted', setup: (h) => h.server.failNextWrites(503), state: 'pending', counted: 1, rows: 0 },
    { tag: 'outcome:408', name: '408 → pending, counted', setup: (h) => h.server.failNextWrites(408), state: 'pending', counted: 1, rows: 0 },
    { tag: 'outcome:429', name: '429 → pending, counted, sync stops', setup: (h) => h.server.failNextWrites(429),
      state: 'pending', counted: 1, rows: 0, stoppedBy: 'rate_limited' },
    { tag: 'outcome:4xx', name: '422 → failed with the server message', setup: (h) => h.server.failNextWrites(422, 1, 'Validation failed'),
      state: 'failed', counted: 0, failure: 'rejected', rows: 0 },
    { tag: 'outcome:4xx', name: '403 → failed', setup: (h) => h.server.failNextWrites(403, 1, 'Worker is not assigned to this site'),
      state: 'failed', counted: 0, failure: 'rejected', rows: 0 },
    { tag: 'outcome:4xx', name: '404 → failed', setup: (h) => h.server.failNextWrites(404, 1, 'Labour entry not found'),
      state: 'failed', counted: 0, failure: 'rejected', rows: 0 },
    { tag: 'outcome:401', name: '401 (session ended) → pending, not counted, sync stops', setup: (h) => { h.sessionEnds = true; },
      state: 'pending', counted: 0, rows: 0, stoppedBy: 'signed_out' },
    { tag: 'outcome:403-suspended', name: '403 COMPANY_SUSPENDED (company access suspended) → pending as after a 401, not counted, sync stops',
      setup: (h) => h.server.failNextWrites(403, 1, 'This company account is suspended. Please contact support.', 'COMPANY_SUSPENDED'),
      state: 'pending', counted: 0, rows: 0, stoppedBy: 'signed_out' },
    { tag: 'outcome:409-own', name: '409 and the server holds this user\'s identical entry → synced', setup: (h) => {
      h.server.labour.push({ id: 'srv-own', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
        hoursWorked: 8, notes: null, registeredById: 'user-a' });
    }, state: 'synced', counted: 0, rows: 1, alreadyOnServer: true },
    { tag: 'outcome:409-other', name: '409 and the server holds another user\'s entry → failed conflict', setup: (h) => {
      h.server.labour.push({ id: 'srv-b', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
        hoursWorked: 8, notes: null, registeredById: 'user-b' });
    }, state: 'failed', counted: 0, failure: 'conflict', rows: 1 },
    { tag: 'outcome:409-other', name: '409 and the same user\'s entry has different hours → failed conflict', setup: (h) => {
      h.server.labour.push({ id: 'srv-a6', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
        hoursWorked: 6, notes: null, registeredById: 'user-a' });
    }, state: 'failed', counted: 0, failure: 'conflict', rows: 1 },
  ];

  for (const row of rows) {
    test(`[${row.tag}] ${row.name}`, async () => {
      const h = new Harness();
      const q = makeQueue(h);
      await q.enqueue('labour_create', labourPayload());
      row.setup(h);
      const report = await q.flush();
      const e = only(h);
      assert.equal(e.state, row.state);
      assert.equal(e.transientFailures, row.counted, 'counted failures');
      assert.equal(e.failure?.kind, row.failure);
      assert.equal(h.server.labour.length, row.rows, 'rows on the server');
      assert.equal(report.stoppedBy, row.stoppedBy);
      if (row.alreadyOnServer) assert.equal(e.alreadyOnServer, true);
      if (row.failure === 'rejected') assert.ok(e.failure!.message.length > 0 && !/^The server refused/.test(e.failure!.message));
      if (row.state === 'pending' && row.counted === 0) assert.equal(e.nextAttemptAt, undefined, 'no back-off for offline/signed out');
    });
  }

  test('[outcome:403-suspended] a suspended company: entries stay pending and the run stops, nothing becomes failed or dismissable; sent once the same user signs in again', async () => {
    const SUSPENDED = 'This company account is suspended. Please contact support.';
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload({ workerId: 'worker-1' }));
    await q.enqueue('labour_create', labourPayload({ workerId: 'worker-2' }));

    // Automatic run, then a manual Retry while the company is still suspended.
    for (const manual of [false, true]) {
      h.server.failNextWrites(403, 1, SUSPENDED, 'COMPANY_SUSPENDED');
      const before = h.server.writeRequests;
      const report = await q.flush({ manual });
      assert.equal(report.stoppedBy, 'signed_out');
      assert.equal(report.failed, 0);
      assert.equal(h.server.writeRequests - before, 1, 'the run stops at the first refusal');
      const entries = onDisk(h).entries;
      assert.deepEqual(entries.map((e) => e.state), ['pending', 'pending']);
      for (const e of entries) {
        assert.equal(e.failure, undefined);
        assert.equal(e.transientFailures, 0, 'not counted as a failure');
        assert.equal(e.nextAttemptAt, undefined, 'no back-off');
        assert.equal(await q.dismiss(e.id), false, 'not dismissable');
      }
      assert.equal(entries[0]!.lastError, "Your company's access is suspended. Kept on this phone and sent after you sign in again.");
    }
    assert.equal(onDisk(h).entries.length, 2, 'nothing removed');
    assert.equal(h.server.labour.length, 0);

    // The company is reactivated; the app signed the user out and the same
    // user signs in again.
    h.signOut();
    h.signIn('user-a');
    const report = await q.flush();
    assert.equal(report.synced, 2);
    assert.deepEqual(onDisk(h).entries.map((e) => e.state), ['synced', 'synced']);
    assert.deepEqual(h.server.labour.map((r) => [r.workerId, r.registeredById]), [['worker-1', 'user-a'], ['worker-2', 'user-a']]);
  });

  test('[outcome:403-suspended] while suspended, another user signing in on the phone does not send or see the entries', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(403, 1, 'This company account is suspended. Please contact support.', 'COMPANY_SUSPENDED');
    await q.flush();
    assert.equal(only(h).state, 'pending');

    h.signOut();
    h.signIn('user-b');
    const before = h.server.writeRequests;
    await q.flush({ manual: true });
    assert.equal(h.server.writeRequests, before, 'user-b sends nothing of user-a');
    assert.equal(only(h).state, 'pending');
    assert.equal(only(h).userId, 'user-a');
    // Nor shows it: user-b's panel only counts it as another account's.
    const seen = q.view('user-b');
    assert.deepEqual([seen.pending.length, seen.failed.length, seen.recentlySynced.length], [0, 0, 0]);
    assert.equal(seen.otherAccounts, 1);
    const own = q.view('user-a');
    assert.equal(own.pending.length, 1);
    assert.equal(own.pending[0]!.lastError, "Your company's access is suspended. Kept on this phone and sent after you sign in again.");
  });

  test('[outcome:409-own] attendance: 409 and the server holds this user\'s identical record → synced', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.server.attendance.push({ id: 'srv-at', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
      status: 'late', checkInTime: '08:10', checkOutTime: null, notes: null, recordedById: 'user-a' });
    await q.enqueue('attendance_create', attendancePayload({ status: 'late', checkInTime: '08:10' }));
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'synced');
    assert.equal(e.serverId, 'srv-at');
    assert.equal(h.server.attendance.length, 1);
  });

  test('[outcome:409-other] attendance: different status by the same user → failed conflict, record untouched', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.server.attendance.push({ id: 'srv-at', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
      status: 'absent', checkInTime: null, checkOutTime: null, notes: null, recordedById: 'user-a' });
    await q.enqueue('attendance_create', attendancePayload({ status: 'present' }));
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'failed');
    assert.equal(e.failure?.kind, 'conflict');
    assert.equal(h.server.attendance[0]!.status, 'absent');
  });

  test('[outcome:5xx] an older server that answers 500 for a duplicate: own entry found → synced, not retried', async () => {
    const h = new Harness();
    h.server.duplicateAnswers500 = true;
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.loseNextAnswer('drop-after-commit');
    await q.flush();
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'synced');
    assert.equal(e.transientFailures, 0);
    assert.equal(h.server.labour.length, 1);
  });

  test('[outcome:timeout] timeout after the server saved it, server reachable → found on the server → synced', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.loseNextAnswer('timeout-after-commit');
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'synced');
    assert.equal(e.alreadyOnServer, true);
    assert.equal(h.server.labour.length, 1);
  });
});

// ─── Retry counting and the limit ─────────────────────────────────────────────

describe('retry counting', () => {
  test('[offline-count] 20 syncs with no signal: 20 attempts, 0 counted failures, still pending', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.net = 'offline';
    for (let i = 0; i < 20; i++) await q.flush();
    const e = only(h);
    assert.equal(e.state, 'pending');
    assert.equal(e.attempts, 20);
    assert.equal(e.transientFailures, 0);
    assert.match(e.lastError ?? '', /No connection/);
  });

  test('[offline-count] offline syncs in between do not add to server-side failures', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(500, 2);
    await q.flush({ manual: true });
    h.net = 'offline';
    for (let i = 0; i < 5; i++) await q.flush({ manual: true });
    h.net = 'online';
    await q.flush({ manual: true });
    const e = only(h);
    assert.equal(e.transientFailures, 2);
    assert.equal(e.state, 'pending');
    await q.flush({ manual: true });
    assert.equal(only(h).state, 'synced');
  });

  test(`[outcome:5xx] after ${MAX_TRANSIENT_FAILURES} server failures the entry is failed (kept), Retry resets and sends it`, async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(503, MAX_TRANSIENT_FAILURES);
    for (let i = 0; i < MAX_TRANSIENT_FAILURES; i++) await q.flush({ manual: true });
    let e = only(h);
    assert.equal(e.state, 'failed');
    assert.equal(e.failure?.kind, 'retry_limit');
    assert.match(e.failure!.message, /HTTP 503/);
    await q.flush({ manual: true });
    assert.equal(only(h).state, 'failed', 'a failed entry is not sent again without Retry');
    await q.retry(e.id);
    e = only(h);
    assert.equal(e.state, 'pending');
    assert.equal(e.transientFailures, 0);
    await q.flush({ manual: true });
    assert.equal(only(h).state, 'synced');
    assert.equal(h.server.labour.length, 1);
  });

  test('[outcome:5xx] automatic syncs wait for the back-off; a manual sync does not', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(500);
    await q.flush();
    const before = h.server.writeRequests;
    await q.flush();
    assert.equal(h.server.writeRequests, before, 'automatic sync skipped the entry in back-off');
    assert.equal(q.hasDuePending('user-a'), false);
    h.clock.advance(31_000);
    assert.equal(q.hasDuePending('user-a'), true);
    await q.flush({ manual: true });
    assert.equal(only(h).state, 'synced');
  });
});

// ─── Restart recovery ─────────────────────────────────────────────────────────

describe('restart recovery', () => {
  test('[restart] the "sending" mark is on disk before the request leaves', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    let stateDuringSend: string | undefined;
    const original = h.callWrite.bind(h);
    h.callWrite = async (kind, payload) => {
      stateDuringSend = only(h).state;
      return original(kind, payload);
    };
    await q.flush();
    assert.equal(stateDuringSend, 'sending');
    assert.equal(only(h).state, 'synced');
  });

  test('[restart] killed after the server saved it: after restart the resend is matched, one row, synced', async () => {
    const h = new Harness();
    let q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload({ notes: 'late shift', dailyRate: 1500 }));
    h.server.onCommit = () => { h.server.onCommit = null; h.fs.killOnNextWrite(); };
    const report = await q.flush();
    assert.equal(report.stoppedBy, 'storage');
    assert.equal(only(h).state, 'sending', 'disk still says sending');
    q = makeQueue(h); // restart
    await q.load();
    assert.equal(q.view('user-a').pending.length, 1, 'shown as waiting after restart');
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'synced');
    assert.equal(e.alreadyOnServer, true);
    assert.equal(h.server.labour.length, 1);
  });

  test('[restart] killed while saving the "sending" mark: nothing was sent, the entry is still pending', async () => {
    const h = new Harness();
    let q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.fs.killOnNextWrite();
    const report = await q.flush();
    assert.equal(report.stoppedBy, 'storage');
    assert.equal(h.server.writeRequests, 0);
    q = makeQueue(h);
    await q.flush();
    assert.equal(only(h).state, 'synced');
    assert.equal(h.server.labour.length, 1);
  });

  test('[restart] killed between the mark and the request: the entry is sent once after restart', async () => {
    const h = new Harness();
    const q1 = makeQueue(h);
    await q1.enqueue('labour_create', labourPayload());
    const original = h.callWrite.bind(h);
    // The request never completes: the process is gone before it leaves.
    h.callWrite = () => new Promise<never>(() => {});
    void q1.flush();
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    assert.equal(only(h).state, 'sending');
    h.callWrite = original;
    const q2 = makeQueue(h); // restart
    await q2.flush();
    assert.equal(only(h).state, 'synced');
    assert.equal(h.server.labour.length, 1);
  });

  test('[restart] a reload part-way through a sync keeps every entry exactly once', async () => {
    const h = new Harness();
    const q1 = makeQueue(h);
    h.net = 'offline';
    for (const w of ['w1', 'w2', 'w3']) await q1.enqueue('labour_create', labourPayload({ workerId: w }));
    h.net = 'online';
    // The second send kills the app after the server stored it.
    let n = 0;
    h.server.onCommit = () => { if (++n === 2) { h.server.onCommit = null; h.fs.killOnNextWrite(); } };
    await q1.flush();
    const q2 = makeQueue(h);
    await q2.load();
    assert.deepEqual(q2.view('user-a').pending.map((e) => (e.payload['data'] as { workerId: string }).workerId), ['w2', 'w3']);
    await q2.flush();
    assert.deepEqual(h.server.labour.map((r) => r.workerId).sort(), ['w1', 'w2', 'w3']);
    assert.equal(onDisk(h).entries.filter((e) => e.state !== 'synced').length, 0);
  });
});

// ─── User binding ─────────────────────────────────────────────────────────────

describe('user binding', () => {
  test('[user-binding] B\'s sync never sends A\'s entries, and B does not see them', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    await q.enqueue('labour_create', labourPayload({ workerId: 'wa' }));
    h.signIn('user-b');
    await q.enqueue('labour_create', labourPayload({ workerId: 'wb' }));
    h.net = 'online';
    await q.flush({ manual: true });
    assert.deepEqual(h.server.labour.map((r) => [r.workerId, r.registeredById]), [['wb', 'user-b']]);
    assert.equal(q.view('user-b').pending.length, 0);
    assert.equal(q.view('user-a').pending.length, 1);
    h.signIn('user-a');
    await q.flush();
    assert.deepEqual(h.server.labour.map((r) => [r.workerId, r.registeredById]), [['wb', 'user-b'], ['wa', 'user-a']]);
  });

  test('[user-binding] the user changes while a sync runs: the sync stops before the next entry', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    await q.enqueue('labour_create', labourPayload({ workerId: 'w1' }));
    await q.enqueue('labour_create', labourPayload({ workerId: 'w2' }));
    h.net = 'online';
    const original = h.callWrite.bind(h);
    h.callWrite = async (kind, payload) => {
      const r = await original(kind, payload);
      h.signIn('user-b'); // someone else signs in while the first request is answered
      return r;
    };
    const report = await q.flush();
    assert.equal(report.stoppedBy, 'user_changed');
    assert.equal(h.server.labour.length, 1);
    assert.ok(h.sentBy.every((s) => s.userId === 'user-a'));
  });

  test('[user-binding] B cannot retry or dismiss A\'s failed entry', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(422, 1, 'Validation failed');
    await q.flush();
    const id = only(h).id;
    h.signIn('user-b');
    await q.retry(id);
    assert.equal(await q.dismiss(id), false);
    assert.equal(only(h).state, 'failed');
    assert.equal(q.view('user-b').failed.length, 0);
  });

  test('[user-binding] the user captured at save time owns the entry even if the session ended during the request', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.signOut(); // the 401 path signed the user out before the screen queued it
    const r = await q.enqueue('labour_create', labourPayload(), { userId: 'user-a' });
    assert.equal(r.status, 'queued');
    assert.equal(only(h).userId, 'user-a');
    await assert.rejects(q.enqueue('labour_create', labourPayload({ workerId: 'x' })), /signed-in user/);
  });

  test('[user-binding] logging out with "delete" removes only that user\'s entries, logged', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    await q.enqueue('labour_create', labourPayload({ workerId: 'wa' }));
    h.signIn('user-b');
    await q.enqueue('labour_create', labourPayload({ workerId: 'wb' }));
    assert.equal(q.unsyncedCount('user-a'), 1);
    assert.equal(await q.deleteForUser('user-a'), 1);
    const file = onDisk(h);
    assert.deepEqual(file.entries.map((e) => e.userId), ['user-b']);
    assert.ok(file.log.some((l) => l.event === 'deleted_at_logout' && l.userId === 'user-a'));
  });
});

// ─── Deduplication ────────────────────────────────────────────────────────────

describe('deduplication', () => {
  test('[dedup] the same entry saved twice while waiting is kept once', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    assert.equal((await q.enqueue('labour_create', labourPayload({ notes: 'a' }))).status, 'queued');
    assert.equal((await q.enqueue('labour_create', labourPayload({ notes: 'a' }))).status, 'already_queued');
    assert.equal(onDisk(h).entries.length, 1);
  });

  test('[dedup] a different entry for the same worker and day is refused while the first waits', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    await q.enqueue('attendance_create', attendancePayload({ status: 'present' }));
    const r = await q.enqueue('attendance_create', attendancePayload({ status: 'absent' }));
    assert.equal(r.status, 'blocked');
    assert.ok(r.status === 'blocked' && r.message.length > 0);
    assert.equal(onDisk(h).entries.length, 1);
    // Another worker, or another day, is a different entry.
    assert.equal((await q.enqueue('attendance_create', attendancePayload({ workerId: 'worker-2' }))).status, 'queued');
    assert.equal((await q.enqueue('attendance_create', attendancePayload({ date: '2026-11-25' }))).status, 'queued');
  });

  test('[dedup] replaying the same entry many times leaves one server row', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    for (let i = 0; i < 3; i++) h.loseNextAnswer('drop-after-commit');
    for (let i = 0; i < 5; i++) await q.flush();
    assert.equal(h.server.labour.length, 1);
    assert.equal(only(h).state, 'synced');
  });

  test('[dedup] matchesQueuedEntry compares user, worker, day and every entered field', () => {
    const entry: QueueEntry = {
      id: 'x', type: 'labour_create', payload: labourPayload({ hoursWorked: 7.5, notes: 'n', dailyRate: 1200 }),
      userId: 'u1', createdAt: '2026-11-24T07:00:00.000Z', state: 'sending', attempts: 1, transientFailures: 0,
    };
    const base = { workerId: 'worker-1', date: '2026-11-24T00:00:00.000Z', hoursWorked: '7.50', notes: 'n', dailyRate: '1200' };
    assert.equal(matchesQueuedEntry(entry, { id: 's', recordedById: 'u1', fields: base }), true);
    assert.equal(matchesQueuedEntry(entry, { id: 's', recordedById: 'u2', fields: base }), false);
    assert.equal(matchesQueuedEntry(entry, { id: 's', recordedById: 'u1', fields: { ...base, hoursWorked: '8' } }), false);
    assert.equal(matchesQueuedEntry(entry, { id: 's', recordedById: 'u1', fields: { ...base, notes: null } }), false);
    assert.equal(matchesQueuedEntry(entry, { id: 's', recordedById: 'u1', fields: { ...base, dailyRate: '1300' } }), false);
    // A rate was sent but the server hides the stored one: not the same.
    const { dailyRate: _r, ...noRate } = base;
    assert.equal(matchesQueuedEntry(entry, { id: 's', recordedById: 'u1', fields: noRate }), false);
    // No rate was sent: not compared.
    assert.equal(matchesQueuedEntry({ ...entry, payload: labourPayload({ hoursWorked: 7.5, notes: 'n' }) }, { id: 's', recordedById: 'u1', fields: noRate }), true);
    assert.equal(matchesQueuedEntry({ ...entry, userId: null }, { id: 's', recordedById: 'u1', fields: base }), false);
  });
});

// ─── Migration of the previous file format ────────────────────────────────────

describe('migration', () => {
  const v1 = (ops: unknown[]) => JSON.stringify(ops);

  test('[migration] version-1 ops become pending entries of their user, failure count reset, file rewritten as version 2', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, v1([
      { id: 'a1', type: 'labour_create', payload: labourPayload(), createdAt: '2026-11-23T08:00:00.000Z', retryCount: 5, userId: 'user-a' },
      { id: 'a2', type: 'attendance_self', payload: { projectId: 'p', siteId: 's', checkInTime: null }, createdAt: '2026-11-24T05:00:00.000Z', retryCount: 0, userId: 'user-c' },
    ]));
    const q = makeQueue(h);
    await q.load();
    const file = onDisk(h);
    assert.equal(file.version, 2);
    assert.deepEqual(file.entries.map((e) => [e.id, e.state, e.userId, e.attempts, e.transientFailures, e.migratedFrom]),
      [['a1', 'pending', 'user-a', 5, 0, 1], ['a2', 'pending', 'user-c', 0, 0, 1]]);
    assert.ok(file.log.some((l) => l.event === 'migrated_v1'));
    await q.flush();
    assert.equal(h.server.labour.length, 1, 'retryCount 5 from the old version did not cause a drop');
  });

  test('[legacy] a version-1 op without a user: kept, counted, never sent, retried or dismissed', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, v1([{ id: 'n1', type: 'labour_create', payload: labourPayload(), createdAt: '2026-11-23T08:00:00.000Z', retryCount: 0 }]));
    const q = makeQueue(h);
    await q.flush({ manual: true });
    const e = only(h);
    assert.equal(e.state, 'failed');
    assert.equal(e.failure?.kind, 'unknown_owner');
    assert.equal(e.userId, null);
    const v = q.view('user-a');
    assert.equal(v.failed.length, 0, 'not shown in detail to whoever is signed in');
    assert.equal(v.previousVersion, 1, 'only counted');
    await q.retry(e.id);
    await q.flush({ manual: true });
    assert.equal(await q.dismiss(e.id), false);
    assert.equal(only(h).state, 'failed');
    assert.equal(only(h).userId, null);
    assert.equal(h.server.writeRequests, 0, 'never sent');
  });

  const unowned = () => v1([{ id: 'n1', type: 'labour_create', payload: labourPayload(), createdAt: '2026-11-23T08:00:00.000Z', retryCount: 0 }]);
  type Case = [string, (h: Harness) => Promise<void>];
  const cases: Case[] = [
    ['a session restored at the first start', async () => {}],
    ['a sign-in after a start with nobody signed in', async (h) => {
      h.signOut();
      await makeQueue(h).load();
      h.signIn('user-b');
    }],
    ['a user switch, with "Delete them" chosen at log-out', async (h) => {
      const q = makeQueue(h);
      await q.flush({ manual: true });
      await q.deleteForUser('user-a');
      h.signOut();
      h.signIn('user-b');
      await q.flush({ manual: true });
    }],
    ['restarts', async (h) => {
      for (let i = 0; i < 3; i++) await makeQueue(h).flush({ manual: true });
    }],
    ['a kill before the migration', async (h) => {
      const raw = h.fs.files.get(QUEUE_PATH);
      h.signOut();
      makeQueue(h); // started, killed before it read the file
      assert.equal(h.fs.files.get(QUEUE_PATH), raw);
      h.signIn('user-b');
    }],
    ['a failed migration write', async (h) => {
      const raw = h.fs.files.get(QUEUE_PATH);
      h.fs.killOnNextWrite();
      await assert.rejects(makeQueue(h).load());
      assert.equal(h.fs.files.get(QUEUE_PATH), raw, 'the old file is untouched');
      h.signIn('user-b');
    }],
  ];
  for (const [after, happen] of cases) {
    test(`[legacy] an entry without a user is kept and never sent after ${after}`, async () => {
      const h = new Harness();
      h.fs.files.set(QUEUE_PATH, unowned());
      await happen(h);
      const q = makeQueue(h);
      await q.flush();
      await q.flush({ manual: true });
      assert.equal(h.server.writeRequests, 0, 'never sent');
      assert.equal(only(h).userId, null, 'kept, owned by nobody');
      const v = q.view(h.userId);
      assert.equal(v.pending.length + v.failed.length, 0, 'not shown');
      assert.equal(v.previousVersion, 1, 'counted');
    });
  }

  test('[migration] unreadable items in a version-1 file are kept in the file, not dropped', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, v1([{ nonsense: true }, { id: 'ok', type: 'labour_create', payload: labourPayload(), retryCount: 0, userId: 'user-a' }]));
    const q = makeQueue(h);
    await q.load();
    const file = onDisk(h);
    assert.equal(file.entries.length, 1);
    assert.deepEqual(file.invalid, [{ nonsense: true }]);
    await q.load();
    const again = makeQueue(h);
    await again.load();
    assert.equal(onDisk(h).entries.length, 1, 'loading twice does not duplicate');
  });

  test('[migration] migration is repeated safely if the app is killed before the new file is written', async () => {
    const h = new Harness();
    const raw = v1([{ id: 'a1', type: 'labour_create', payload: labourPayload(), retryCount: 0, userId: 'user-a' }]);
    h.fs.files.set(QUEUE_PATH, raw);
    h.fs.killOnNextWrite();
    const q1 = makeQueue(h);
    await assert.rejects(q1.load(), 'a migration that was not saved is not reported as done');
    assert.equal(q1.view('user-a').unreadable, 1, 'and the queue does not look empty');
    assert.equal(h.fs.files.get(QUEUE_PATH), raw, 'old file untouched when the write failed');
    await q1.load();
    assert.equal(q1.view('user-a').unreadable, 0);
    const q2 = makeQueue(h);
    await q2.load();
    assert.equal(onDisk(h).entries.length, 1);
  });
});

// ─── Storage ──────────────────────────────────────────────────────────────────

describe('storage', () => {
  test('[atomic-storage] every save writes a temp file and renames it over the queue file', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    assert.deepEqual(h.fs.ops.slice(-2), [`write ${QUEUE_PATH}.tmp`, `move ${QUEUE_PATH}.tmp -> ${QUEUE_PATH}`]);
    assert.equal(h.fs.files.has(`${QUEUE_PATH}.tmp`), false);
  });

  test('[atomic-storage] killed during a save: the previous file is intact and the new entry was reported as not saved', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload({ workerId: 'w1' }));
    h.fs.killOnNextWrite();
    await assert.rejects(q.enqueue('labour_create', labourPayload({ workerId: 'w2' })));
    assert.equal(only(h).id, onDisk(h).entries[0]!.id);
    assert.equal(q.view('user-a').pending.length, 1, 'memory matches the disk after a failed save');
  });

  test('[atomic-storage] killed between deleting the old file and the rename (iOS): the complete temp file is used', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    const contents = h.fs.files.get(QUEUE_PATH)!;
    h.fs.files.delete(QUEUE_PATH);
    h.fs.files.set(`${QUEUE_PATH}.tmp`, contents);
    const q2 = makeQueue(h);
    await q2.load();
    assert.equal(q2.view('user-a').pending.length, 1);
  });

  test('[atomic-storage] an unreadable queue file is copied aside before a new queue starts', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, '{"version":2,"entries":[{"id":"x"');
    const warnings: string[] = [];
    const q = makeQueue(h, warnings);
    await q.load();
    const kept = [...h.fs.files.keys()].filter((k) => k.startsWith(`${QUEUE_PATH}.unreadable-`));
    assert.equal(kept.length, 1);
    assert.equal(h.fs.files.get(kept[0]!), '{"version":2,"entries":[{"id":"x"');
    assert.ok(warnings.some((w) => /could not be read/.test(w)));
  });

  test('[unreadable] an unreadable file keeps being reported after restarts, never as "nothing saved"', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, '{"version":2,"entries":[{"id":"x"');
    const q = makeQueue(h);
    await q.load();
    assert.equal(q.view('user-a').unreadable, 1);
    const q2 = makeQueue(h);
    await q2.load();
    assert.equal(q2.view('user-a').unreadable, 1, 'still reported after a restart');
    assert.equal(q2.view('user-b').unreadable, 1, 'whoever is signed in sees the notice (no contents)');
  });

  test('[unreadable] a file in a newer format is copied aside unchanged and reported', async () => {
    const h = new Harness();
    const newer = JSON.stringify({ version: 3, entries: [{ id: 'z' }] });
    h.fs.files.set(QUEUE_PATH, newer);
    const q = makeQueue(h);
    await q.load();
    const kept = [...h.fs.files.keys()].filter((k) => k.startsWith(`${QUEUE_PATH}.unreadable-`));
    assert.equal(kept.length, 1);
    assert.equal(h.fs.files.get(kept[0]!), newer);
    assert.equal(q.view('user-a').unreadable, 1);
  });

  test('[unreadable] entries of a version-2 file that cannot be understood are counted', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, JSON.stringify({ version: 2, entries: [{ id: 'bad', type: 'teleport', payload: {}, state: 'pending' }], log: [] }));
    const q = makeQueue(h);
    await q.load();
    assert.equal(q.view('user-a').unreadable, 1);
  });

  test('[atomic-storage] after the iOS kill window the temp file is put in place, so a torn next write loses nothing', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload({ workerId: 'w1' }));
    const contents = h.fs.files.get(QUEUE_PATH)!;
    h.fs.files.delete(QUEUE_PATH);
    h.fs.files.set(`${QUEUE_PATH}.tmp`, contents);
    const q2 = makeQueue(h); // restart in the window
    await q2.load();
    h.fs.killOnNextWrite({ torn: true }); // killed half-way through the next save
    await assert.rejects(q2.enqueue('labour_create', labourPayload({ workerId: 'w2' })));
    const q3 = makeQueue(h);
    await q3.load();
    assert.equal(q3.view('user-a').pending.length, 1, 'the w1 entry is still there');
    assert.equal(q3.view('user-a').unreadable ?? 0, 0);
  });

  test('[atomic-storage] a read error leaves the file alone and saving offline reports failure', async () => {
    const h = new Harness();
    const q0 = makeQueue(h);
    await q0.enqueue('labour_create', labourPayload());
    const before = h.fs.files.get(QUEUE_PATH);
    h.fs.failReads = true;
    const q = makeQueue(h);
    await assert.rejects(q.enqueue('labour_create', labourPayload({ workerId: 'w2' })));
    const report = await q.flush();
    assert.equal(report.stoppedBy, 'storage');
    assert.equal(h.fs.files.get(QUEUE_PATH), before);
  });
});

// ─── Failed entries: reason, retry, dismiss ───────────────────────────────────

describe('failed entries', () => {
  test('[dismiss] dismissing a failed entry removes it and records who did it', async () => {
    const h = new Harness();
    const warnings: string[] = [];
    const q = makeQueue(h, warnings);
    await q.enqueue('labour_create', labourPayload(), { label: 'Jane Doe · 2026-11-24 · 8h' });
    h.server.failNextWrites(403, 1, 'Worker is not assigned to this site');
    await q.flush();
    const [failed] = q.view('user-a').failed;
    assert.ok(failed);
    assert.equal(failed.failure?.message, 'Worker is not assigned to this site');
    assert.equal(failed.label, 'Jane Doe · 2026-11-24 · 8h');
    assert.equal(await q.dismiss(failed.id), true);
    const file = onDisk(h);
    assert.equal(file.entries.length, 0);
    assert.ok(file.log.some((l) => l.event === 'dismissed_by_user' && l.entryId === failed.id && /user-a/.test(l.detail ?? '')));
    assert.ok(warnings.some((w) => /dismissed by the user/.test(w)));
  });

  test('[dismiss] a pending entry cannot be dismissed', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    const r = await q.enqueue('labour_create', labourPayload());
    assert.equal(await q.dismiss(r.entry.id), false);
    assert.equal(only(h).state, 'pending');
  });

  test('[stale-day] a worker check-in saved yesterday is not sent as today\'s', async () => {
    const h = new Harness();
    h.signIn('worker-user');
    const q = makeQueue(h);
    h.net = 'offline';
    await q.enqueue('attendance_self', { projectId: 'proj-1', siteId: 'site-1', checkInTime: '07:00' });
    h.net = 'online';
    h.clock.advance(24 * 60 * MIN_MS);
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'failed');
    assert.equal(e.failure?.kind, 'stale_day');
    assert.equal(h.server.attendance.length, 0);
  });

  test('[synced] synced entries stay visible for a day, then are pruned', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    await q.flush();
    assert.equal(q.view('user-a').recentlySynced.length, 1);
    assert.ok(q.view('user-a').lastSyncedAt);
    h.clock.advance(SYNCED_RETENTION_MS + 1);
    await q.flush();
    assert.equal(onDisk(h).entries.length, 0);
    assert.ok(onDisk(h).log.some((l) => l.event === 'synced'));
  });

  test('[concurrency] a sync requested while one runs runs once more afterwards; entries are sent once', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    await q.enqueue('labour_create', labourPayload({ workerId: 'w1' }));
    h.net = 'online';
    const first = q.flush();
    await q.enqueue('labour_create', labourPayload({ workerId: 'w2' }));
    const second = q.flush({ manual: true });
    const third = q.flush();
    await Promise.all([first, second, third]);
    assert.deepEqual(h.server.labour.map((r) => r.workerId).sort(), ['w1', 'w2']);
    assert.equal(h.server.writeRequests, 2);
  });
});

const MIN_MS = 60_000;

// ─── Review round 2: owner checks, log-out pause, conflicts, screens ─────────

describe('owner and log-out', () => {
  test('[user-binding] the owner is checked again right before the request: a user switch during the "sending" save sends nothing', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.fs.onWrite = () => { h.fs.onWrite = undefined; h.signIn('user-b'); };
    const report = await q.flush();
    assert.equal(h.server.writeRequests, 0);
    assert.ok(h.sentBy.every((x) => x.userId !== 'user-b'));
    assert.equal(report.stoppedBy, 'user_changed');
    assert.equal(only(h).state, 'pending');
  });

  test('[pause] log-out pause waits for the request in flight and then nothing more is sent', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    assert.equal(typeof (q as unknown as { pause?: unknown }).pause, 'function', 'pause() exists');
    h.net = 'offline';
    await q.enqueue('labour_create', labourPayload({ workerId: 'w1' }));
    await q.enqueue('labour_create', labourPayload({ workerId: 'w2' }));
    h.net = 'online';
    const original = h.callWrite.bind(h);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    h.callWrite = async (kind, payload) => { await gate; return original(kind, payload); };
    const flushing = q.flush();
    await new Promise<void>((r) => { setTimeout(r, 0); });
    let paused = false;
    const pausing = q.pause().then(() => { paused = true; });
    await new Promise<void>((r) => { setTimeout(r, 0); });
    assert.equal(paused, false, 'pause waits for the request in flight');
    release();
    await pausing;
    await flushing;
    assert.deepEqual(h.server.labour.map((r) => r.workerId), ['w1']);
    const again = await q.flush({ manual: true });
    assert.equal(again.stoppedBy, 'paused');
    assert.equal(h.server.labour.length, 1);
    assert.equal(await q.deleteForUser('user-a'), 1, 'only the unsent entry is deleted');
    q.resume();
    await q.flush({ manual: true });
    assert.equal(h.server.labour.length, 1, 'the deleted entry was never sent');
  });

  test('[user-binding] another account\'s entries are only counted, never listed', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(422, 1, 'Validation failed');
    await q.flush();
    await q.enqueue('labour_create', labourPayload({ workerId: 'w2' }));
    const v = q.view('user-b');
    assert.equal(v.pending.length + v.failed.length, 0);
    assert.equal(v.otherAccounts, 2);
  });

  test('[classify] a queued request refused by the HTTP client because its owner is not signed in waits like a 401', () => {
    assert.equal(typeof core.QUEUE_OWNER_CHANGED, 'string');
    assert.equal(classifyError({ code: core.QUEUE_OWNER_CHANGED, message: 'owner' }).kind, 'auth');
  });

  test('[user-binding] queuedRequestAllowed and tokenSubject', () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const jwt = (sub: string) => `h.${b64({ sub })}.sig`;
    const dec = (x: string) => Buffer.from(x, 'base64').toString('utf8');
    assert.equal(core.tokenSubject(jwt('user-a'), dec), 'user-a');
    assert.equal(core.tokenSubject('not-a-jwt', dec), null);
    assert.equal(core.queuedRequestAllowed('user-a', 'user-a', 'user-a'), true);
    assert.equal(core.queuedRequestAllowed('user-a', 'user-a', null), true, 'unreadable token: the signed-in user decides');
    assert.equal(core.queuedRequestAllowed('user-a', 'user-b', 'user-b'), false);
    assert.equal(core.queuedRequestAllowed('user-a', 'user-a', 'user-b'), false, 'token already the next user\'s');
    assert.equal(core.queuedRequestAllowed('', 'user-a', 'user-a'), false, 'no owner: never sent');
  });
});

describe('conflicts and reasons', () => {
  test('[outcome:409-self] a 409 on a worker\'s own check-in is failed (whose record it is cannot be checked)', async () => {
    const h = new Harness();
    h.signIn('worker-user');
    const q = makeQueue(h);
    await q.enqueue('attendance_self', { projectId: 'proj-1', siteId: 'site-1', checkInTime: '07:30' });
    h.server.failNextWrites(409, 1, 'Attendance record already exists for this worker on this date', 'ATTENDANCE_EXISTS');
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'failed');
    assert.equal(e.failure?.kind, 'conflict');
    assert.match(e.failure!.message, /already exists/);
  });

  test('[server-reason] a 409 that is not a duplicate (e.g. a closed period) is failed with the server\'s reason when our entry is not on the server', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.server.labour.push({ id: 'srv-own', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
      hoursWorked: 8, notes: null, registeredById: 'user-b' });
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(409, 1, 'The pay period for this date is closed', 'PAY_PERIOD_CLOSED');
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'failed');
    assert.equal(e.failure?.message, 'The pay period for this date is closed');
  });

  test('[server-reason] a duplicate conflict shows the server\'s reason with the advice', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.server.labour.push({ id: 'srv-b', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
      hoursWorked: 8, notes: null, registeredById: 'user-b' });
    await q.enqueue('labour_create', labourPayload());
    await q.flush();
    const e = only(h);
    assert.equal(e.failure?.kind, 'conflict');
    assert.match(e.failure!.message, /^Not saved: A labour entry already exists for this worker on this date\. Someone else/);
  });

  test('[server-reason] a replayed entry refused because the worker is now inactive (422) is failed with the server\'s message, not dropped', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.net = 'offline';
    await q.enqueue('attendance_create', attendancePayload());
    h.net = 'online';
    h.server.failNextWrites(422, 1, 'This worker is inactive, so attendance cannot be recorded', 'WORKER_INACTIVE');
    await q.flush();
    const e = only(h);
    assert.equal(e.state, 'failed');
    assert.equal(e.failure?.kind, 'rejected');
    assert.equal(e.failure?.status, 422);
    assert.equal(e.failure?.message, 'This worker is inactive, so attendance cannot be recorded');
    assert.equal(q.view('user-a').failed.length, 1);
  });

  test('[server-reason] worker made inactive after a lost answer: our record is found on the server, so the entry is synced', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.loseNextAnswer('drop-after-commit');
    await q.flush();
    h.server.failNextWrites(422, 1, 'This worker is inactive', 'WORKER_INACTIVE');
    await q.flush();
    assert.equal(only(h).state, 'synced');
    assert.equal(h.server.labour.length, 1);
  });

  test('[server-reason] pay period closed after a lost answer: our record is found on the server, so the entry is synced', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.loseNextAnswer('drop-after-commit');
    await q.flush();
    h.server.failNextWrites(409, 1, 'The pay period for this date is closed', 'PAY_PERIOD_CLOSED');
    await q.flush();
    assert.equal(only(h).state, 'synced');
    assert.equal(h.server.labour.length, 1);
  });

  for (const [status, code] of [[409, 'LABOUR_ENTRY_EXISTS'], [409, 'PAY_PERIOD_CLOSED'], [422, 'WORKER_INACTIVE']] as const) {
    test(`[server-reason] ${code}: a sent rate that the server hides is failed with a clear message, never synced`, async () => {
      const h = new Harness();
      const q = makeQueue(h);
      h.server.labour.push({ id: 'srv-own', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
        hoursWorked: 8, notes: null, registeredById: 'user-a' });
      await q.enqueue('labour_create', labourPayload({ dailyRate: 1500 }));
      h.server.failNextWrites(status, 1, 'Refused by the server', code);
      await q.flush();
      assert.equal(only(h).state, 'failed');
      assert.match(only(h).failure!.message, /^Refused by the server\. .*daily rate is not visible to you/);
    });
  }

  for (const [status, code] of [[409, 'PAY_PERIOD_CLOSED'], [422, 'WORKER_INACTIVE']] as const) {
    test(`[server-reason] ${code}: our own record with different details is not this entry: failed with the server's message`, async () => {
      const h = new Harness();
      const q = makeQueue(h);
      h.server.labour.push({ id: 'srv-own', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
        hoursWorked: 6, notes: null, registeredById: 'user-a' });
      await q.enqueue('labour_create', labourPayload());
      h.server.failNextWrites(status, 1, 'Refused by the server', code);
      await q.flush();
      assert.equal(only(h).state, 'failed');
      assert.equal(only(h).failure?.message, 'Refused by the server');
    });
  }

  test('[server-reason] an unknown 409 code is failed without looking at the server record', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.server.labour.push({ id: 'srv-own', projectId: 'proj-1', siteId: 'site-1', workerId: 'worker-1', date: '2026-11-24',
      hoursWorked: 8, notes: null, registeredById: 'user-a' });
    let lookups = 0;
    const original = h.listLabour.bind(h);
    h.listLabour = async (...a) => { lookups++; return original(...a); };
    await q.enqueue('labour_create', labourPayload());
    h.server.failNextWrites(409, 1, 'Some other conflict', 'SOMETHING_ELSE');
    await q.flush();
    assert.equal(lookups, 0);
    assert.equal(only(h).state, 'failed');
    assert.equal(only(h).failure?.message, 'Some other conflict');
  });

  test('[enqueue-outcome] a refused (blocked) offline save is never reported as saved', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    h.signIn('worker-user');
    await q.enqueue('attendance_self', { projectId: 'proj-1', siteId: 'site-1', checkInTime: null });
    const r = await q.enqueue('attendance_self', { projectId: 'proj-1', siteId: 'site-1', checkInTime: '07:30' });
    assert.equal(r.status, 'blocked');
    assert.equal(typeof core.enqueueOutcome, 'function', 'enqueueOutcome exists');
    const out = core.enqueueOutcome(r, 'Check-in');
    assert.equal(out.saved, false);
    assert.equal(out.title, 'Not saved');
    assert.equal(core.enqueueOutcome({ status: 'queued', entry: r.entry }, 'Labour entry').saved, true);
    assert.match(core.enqueueOutcome({ status: 'queued', entry: r.entry }, 'Labour entry').message, /^Labour entry queued/);
  });

  test('[enqueue-outcome] a save refused because the company\x27s access is suspended: the user is told that, and that the entry is kept on this phone', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    const r = await q.enqueue('labour_create', labourPayload());
    assert.equal(r.status, 'queued');
    const refusal = httpError(403, 'This company account is suspended. Please contact support.', 'COMPANY_SUSPENDED');
    /** The expected wording, spelled out here rather than read from the code. */
    const MESSAGE = "Your company's access is suspended. Contact your company administrator or ConstructOS support.";
    for (const result of [r, { status: 'already_queued' as const, entry: r.entry }]) {
      const out = core.enqueueOutcome(result, 'Labour entry', refusal);
      assert.deepEqual(out, {
        saved: true,
        title: 'Company access suspended',
        message: `${MESSAGE}

Labour entry kept on this phone and sent after you sign in again.`,
        companySuspended: true,
      });
      assert.doesNotMatch(out.message, /connection|online|internet/i);
    }
    // Any other reason keeps the usual wording.
    for (const other of [networkError(), timeoutError(), httpError(500), httpError(401)]) {
      const out = core.enqueueOutcome(r, 'Labour entry', other);
      assert.equal(out.companySuspended, undefined);
      assert.match(out.message, /^Labour entry queued/);
    }
    // A different entry for that worker and day already waiting: still not saved.
    const blocked = core.enqueueOutcome({ status: 'blocked', entry: r.entry, message: 'Another entry is waiting.' }, 'Labour entry', refusal);
    assert.deepEqual(blocked, { saved: false, title: 'Not saved', message: 'Another entry is waiting.' });
  });
});


// ─── Error classification (what the screens use to decide to keep an entry) ───

describe('classification', () => {
  const cases: Array<[string, unknown, string, boolean]> = [
    ['no connection', networkError(), 'offline', true],
    ['timeout', timeoutError(), 'timeout', true],
    ['500', httpError(500), 'transient', true],
    ['502 from a proxy', httpError(502), 'transient', true],
    ['408', httpError(408), 'transient', true],
    ['429', httpError(429), 'transient', true],
    ['401', httpError(401), 'auth', true],
    ['403 COMPANY_SUSPENDED', httpError(403, 'This company account is suspended. Please contact support.', 'COMPANY_SUSPENDED'), 'auth', true],
    ['400', httpError(400), 'rejected', false],
    ['403', httpError(403), 'rejected', false],
    ['403 with another code', httpError(403, 'Not allowed', 'FORBIDDEN'), 'rejected', false],
    ['404', httpError(404), 'rejected', false],
    ['422', httpError(422), 'rejected', false],
    ['409', httpError(409, 'exists', 'LABOUR_ENTRY_EXISTS'), 'conflict', false],
    ['plain error without response', new Error('This build has no server address configured'), 'transient', true],
  ];
  for (const [name, err, kind, keep] of cases) {
    test(`[classify] ${name} → ${kind}, keep offline: ${keep}`, () => {
      assert.equal(classifyError(err).kind, kind);
      assert.equal(shouldQueueAfterError(err), keep);
    });
  }

  test('[classify] a 422 message includes the field errors', () => {
    const err = { response: { status: 422, data: { error: 'Validation failed', details: { hoursWorked: ['Number must be less than or equal to 24'] } } } };
    const c = classifyError(err);
    assert.equal(c.kind, 'rejected');
    assert.ok(c.kind === 'rejected' && /hoursWorked: Number must be less/.test(c.message));
  });
});

// ─── Hardening ────────────────────────────────────────────────────────────────

describe('hardening', () => {
  const U = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
  const entry = (id: string, userId: string | null, over: object = {}) => ({
    id, type: 'labour_create', payload: labourPayload(), userId, createdAt: '2026-11-24T06:00:00.000Z',
    state: 'failed', attempts: 1, transientFailures: 0, ...over,
  });
  const v2 = (entries: unknown[], over: object = {}) => JSON.stringify({ version: 2, entries, log: [], invalid: [], unreadable: [], ...over });
  const nested = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
  const copies = (h: Harness) => [...h.fs.files.keys()].filter((k) => k.startsWith(`${QUEUE_PATH}.unreadable-`));

  const idCases: Array<[string, Parameters<OfflineQueue['enqueue']>[0], Record<string, unknown>]> = [
    ['labour project', 'labour_create', { data: { ...labourPayload().data, projectId: '../x', siteId: U(2), workerId: U(3) } }],
    ['labour site', 'labour_create', { data: { ...labourPayload().data, projectId: U(1), siteId: `${U(2)}/y?z=`, workerId: U(3) } }],
    ['labour worker', 'labour_create', { data: { ...labourPayload().data, projectId: U(1), siteId: U(2), workerId: undefined } }],
    ['attendance project', 'attendance_create', { ...attendancePayload({ workerId: U(3) }), projectId: 'p 1', siteId: U(2) }],
    ['check-in site', 'attendance_self', { projectId: U(1), siteId: 7, checkInTime: null }],
  ];
  for (const [what, type, payload] of idCases) {
    test(`[ids] ${what}: not an id, so nothing is sent; the entry is failed and kept, also after Retry`, async () => {
      const h = new Harness();
      const q = makeQueue(h, [], { realIds: true });
      await q.enqueue(type, payload);
      await q.flush();
      await q.retry(only(h).id);
      await q.flush({ manual: true });
      assert.equal(h.sentBy.length, 0);
      assert.equal(only(h).state, 'failed');
      assert.equal(only(h).failure?.kind, 'invalid_reference');
    });
  }
  test('[ids] valid ids are sent', async () => {
    const h = new Harness();
    const q = makeQueue(h, [], { realIds: true });
    await q.enqueue('labour_create', { data: { ...labourPayload().data, projectId: U(1), siteId: U(2), workerId: U(3) } });
    await q.flush();
    assert.equal(only(h).state, 'synced');
  });

  test('[privacy] once synced, the contents and the label leave the phone; the count stays', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload({ notes: 'private note', dailyRate: 1234 }), { label: 'Jane Doe' });
    await q.flush();
    assert.equal(only(h).state, 'synced');
    assert.doesNotMatch(h.fs.files.get(QUEUE_PATH)!, /private note|1234|Jane Doe/);
    assert.equal(q.view('user-a').recentlySynced.length, 1);
    const again = makeQueue(h);
    await again.load();
    assert.equal(again.view('user-a').recentlySynced.length, 1, 'still understood after a restart');
    assert.equal(again.view('user-a').unreadable, 0);
  });
  test('[privacy] an entry synced by an earlier version loses its contents at the next sync run, whoever it belongs to', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, v2([entry('s1', 'user-b', { state: 'synced', syncedAt: '2026-11-24T06:59:00.000Z', label: 'Jane Doe' })]));
    await makeQueue(h).flush();
    assert.equal(only(h).label, undefined);
    assert.deepEqual(only(h).payload, {});
  });
  test('[privacy] entries that are not synced keep their contents', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, v2([entry('f1', 'user-a', { label: 'Jane Doe' }), entry('f2', null)]));
    await makeQueue(h).flush();
    assert.ok(onDisk(h).entries.every((e) => (e.payload['data'] as { hoursWorked: number }).hoursWorked === 8));
  });

  test('[owner] two entries with the same id: Dismiss and Retry touch only the signed-in user\'s', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, v2([entry('same', 'user-b'), entry('same', 'user-a'), entry('same', null)]));
    const q = makeQueue(h);
    assert.equal(await q.dismiss('same'), true);
    assert.deepEqual(onDisk(h).entries.map((e) => e.userId), ['user-b', null]);
    await q.retry('same');
    assert.deepEqual(onDisk(h).entries.map((e) => e.state), ['failed', 'failed']);
  });

  for (const where of ['an unreadable item', 'an entry', 'the event log'] as const) {
    test(`[size] ${where} nested too deeply: the file is copied whole, the rest keeps working and it is reported`, async () => {
      const h = new Harness();
      const deep = `{"id":"deep","type":"labour_create","state":"pending","userId":"user-a","payload":{"x":${nested(5000)}}}`;
      const good = JSON.stringify(entry('good', 'user-a', { state: 'pending' }));
      const raw = `{"version":2,"entries":[${good}${where === 'an entry' ? `,${deep}` : ''}],"log":[${where === 'the event log' ? deep : ''}],"invalid":[${where === 'an unreadable item' ? deep : ''}],"unreadable":[]}`;
      h.fs.files.set(QUEUE_PATH, raw);
      const q = makeQueue(h);
      await q.load();
      assert.equal(copies(h).length, 1);
      assert.equal(h.fs.files.get(copies(h)[0]!), raw, 'nothing is lost');
      assert.equal(q.view('user-a').unreadable, 1);
      await q.flush();
      assert.equal(h.server.labour.length, 1, 'the good entry is sent');
      await makeQueue(h).load();
      assert.equal(copies(h).length, 1, 'copied once');
    });
  }
  test('[size] a huge file is copied whole and reported; new entries can be saved', async () => {
    const h = new Harness();
    const raw = v2([entry('big', 'user-a', { payload: { x: 'x'.repeat(16_100_000) } })]);
    h.fs.files.set(QUEUE_PATH, raw);
    const q = makeQueue(h);
    await q.load();
    assert.ok(h.fs.files.get(copies(h)[0] ?? '') === raw);
    assert.equal(q.view('user-a').unreadable, 1);
    assert.equal((await q.enqueue('labour_create', labourPayload())).status, 'queued');
  });
  test('[size] a save that would make the file too large is refused, and what is there stays and can be sent', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    await assert.rejects(q.enqueue('labour_create', labourPayload({ workerId: 'w2', notes: 'x'.repeat(4_100_000) })));
    assert.equal(onDisk(h).entries.length, 1);
    await q.flush();
    assert.equal(only(h).state, 'synced');
  });
  test('[size] a copy made before a failed save is not made again on the retry', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, `{"version":2,"entries":[],"invalid":[${nested(5000)}]}`);
    const q = makeQueue(h);
    h.fs.onWrite = (p) => { if (p.endsWith('.tmp')) { h.fs.onWrite = undefined; h.fs.killOnNextWrite(); } };
    await assert.rejects(q.load());
    h.clock.advance(1000);
    await q.load();
    assert.equal(copies(h).length, 1);
    assert.equal(q.view('user-a').unreadable, 1);
  });

  test('[timer] after a failed load the automatic timer has something to do and the entry is sent', async () => {
    const h = new Harness();
    h.fs.files.set(QUEUE_PATH, v2([entry('e1', 'user-a', { state: 'pending' })]));
    const q = makeQueue(h);
    assert.equal(q.hasDuePending('user-a'), false, 'nothing to do before the first load');
    h.fs.failReads = true;
    await q.flush();
    h.fs.failReads = false;
    assert.equal(q.hasDuePending('user-a'), true);
    assert.equal(q.hasDuePending(null), false);
    await q.flush();
    assert.equal(only(h).state, 'synced');
    assert.equal(q.hasDuePending('user-a'), false);
  });
});

describe('log-out steps', () => {
  // Loaded when used, so this file still loads against versions without it.
  const steps = async (fail: string | null, withDelete: boolean) => {
    const { runLogOut } = await import('../src/utils/logOutSteps.ts');
    const done: string[] = [];
    const step = (name: string) => async () => { done.push(name); if (name === fail) throw new Error(name); };
    const result = await runLogOut({
      pause: step('pause'), deleteEntries: withDelete ? step('delete') : undefined, endSession: step('end'),
      clearAuth: step('clear'), resume: () => { done.push('resume'); },
    });
    return { result, done: done.join(' ') };
  };
  test('[logout] a failed delete stops the log-out: the session is not ended and syncing resumes', async () => {
    assert.deepEqual(await steps('delete', true), { result: 'delete_failed', done: 'pause delete resume' });
  });
  test('[logout] entries are deleted before the session ends', async () => {
    assert.deepEqual(await steps(null, true), { result: 'done', done: 'pause delete end clear resume' });
  });
  test('[logout] without "Delete them" nothing is deleted; a server failure does not block log-out', async () => {
    assert.deepEqual(await steps('end', false), { result: 'done', done: 'pause end clear resume' });
  });
  test('[logout] if the session cannot be cleared, syncing resumes and it is reported', async () => {
    assert.deepEqual(await steps('clear', false), { result: 'clear_failed', done: 'pause end clear resume' });
  });
  test('[logout] a delete whose save fails rejects and keeps every entry', async () => {
    const h = new Harness();
    const q = makeQueue(h);
    await q.enqueue('labour_create', labourPayload());
    h.fs.killOnNextWrite();
    await assert.rejects(q.deleteForUser('user-a'));
    assert.equal(q.unsyncedCount('user-a'), 1);
    assert.equal(onDisk(h).entries.length, 1);
  });
});

test('[form-cache] an entry refused because the worker is inactive is reported with the server\'s code, so the worker is no longer offered', async () => {
  const h = new Harness();
  const failed: Array<string | undefined> = [];
  const q = new OfflineQueue({
    storage: createFileStorage(h.fs, QUEUE_PATH, h.clock.now), transport: transportFor(h), now: h.clock.now,
    currentUserId: () => h.userId, isValidId: () => true,
    onFailed: (e: QueueEntry) => { failed.push(e.failure?.code); },
  } as ConstructorParameters<typeof OfflineQueue>[0]);
  await q.enqueue('labour_create', labourPayload());
  h.server.failNextWrites(422, 1, 'This worker is inactive', 'WORKER_INACTIVE');
  await q.flush();
  assert.equal(only(h).state, 'failed');
  assert.deepEqual(failed, ['WORKER_INACTIVE']);
});
