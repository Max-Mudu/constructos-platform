/**
 * Lists for the offline forms (src/utils/formCacheCore.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFileStorage, shouldQueueAfterError } from '../src/utils/offlineQueueCore.ts';
import { MemFs, httpError, networkError, timeoutError } from './offlineQueue.harness.ts';

const PATH = 'file:///docs/form_cache.json';

async function setup() {
  // Loaded when used, so the queue tests still run against versions without it.
  const { createFormCache, describeAge } = await import('../src/utils/formCacheCore.ts');
  const fs = new MemFs();
  let t = Date.parse('2026-12-04T06:00:00.000Z');
  let user: string | null = 'user-a';
  const cache = createFormCache({
    storage: createFileStorage(fs, PATH, () => t), now: () => t, currentUserId: () => user,
    offerStoredAfter: shouldQueueAfterError, // what the app passes
  });
  return {
    fs, cache, describeAge,
    later: (ms: number) => { t += ms; },
    signIn: (u: string | null) => { user = u; },
    now: () => t,
  };
}
const workers = [{ id: 'w1', firstName: 'Ann' }, { id: 'w2', firstName: 'Ben' }];
const offline = async (): Promise<never> => { throw networkError(); };
/** A server answer the test gives when it chooses. */
function later<T>() {
  let answer!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { answer = res; fail = rej; });
  return { promise, answer, fail };
}
/** Everything stored on the phone, as one text. */
const onPhone = (fs: MemFs) => [...fs.files.values()].join(' | ');

test('[form-cache] after a restart without signal the last worker list is offered, with its age', async () => {
  const w = await setup();
  assert.deepEqual((await w.cache.load('workers', async () => workers)).value, workers);
  w.later(3 * 3600_000);
  const r = await w.cache.load('workers', offline);
  assert.deepEqual(r.value, workers);
  assert.equal(r.fromCache, true);
  assert.equal(w.describeAge(r.savedAt!, w.now()), '3 h ago');
});

test('[form-cache] another user never gets the list; without one the form stays empty as before', async () => {
  const w = await setup();
  await w.cache.load('workers', async () => workers);
  w.signIn('user-b');
  await assert.rejects(w.cache.load('workers', offline));
  w.signIn(null);
  await assert.rejects(w.cache.load('workers', offline));
});

test('[form-cache] a fresh list replaces the stored one, so a worker the server stopped listing is not offered offline', async () => {
  const w = await setup();
  await w.cache.load('workers', async () => workers);
  await w.cache.load('workers', async () => [workers[1]]);
  assert.deepEqual((await w.cache.load('workers', offline)).value, [workers[1]]);
});

test('[form-cache] a worker the server refused as inactive is removed from every stored list', async () => {
  const w = await setup();
  await w.cache.load('workers', async () => workers);
  await w.cache.load('siteWorkers:p:s', async () => workers);
  await w.cache.forgetWorker('w1');
  assert.deepEqual((await w.cache.load('workers', offline)).value, [workers[1]]);
  assert.deepEqual((await w.cache.load('siteWorkers:p:s', offline)).value, [workers[1]]);
});

test('[form-cache] once the file is gone (log-out) nothing is offered', async () => {
  const w = await setup();
  await w.cache.load('workers', async () => workers);
  w.fs.files.clear();
  await assert.rejects(w.cache.load('workers', offline));
});

test('[form-cache] an unreadable file or a failed save never blocks the form', async () => {
  const w = await setup();
  w.fs.files.set(PATH, '{broken');
  w.fs.killOnNextWrite();
  assert.deepEqual((await w.cache.load('workers', async () => workers)).value, workers);
  assert.deepEqual((await w.cache.load('workers', async () => workers)).value, workers);
  assert.deepEqual((await w.cache.load('workers', offline)).value, workers);
});

test('[form-cache] a list that arrives after log-out is not kept', async () => {
  const w = await setup();
  const server = later<typeof workers>();
  const loading = w.cache.load('workers', () => server.promise);
  w.signIn(null); // logged out while the list was loading
  await w.cache.clear();
  server.answer(workers);
  assert.deepEqual((await loading).value, workers); // the form that asked still gets it
  assert.doesNotMatch(onPhone(w.fs), /Ann/);
  w.signIn('user-a');
  await assert.rejects(w.cache.load('workers', offline));
});

test('[form-cache] a list being saved while log-out deletes the file is removed when the log-out ends', async () => {
  const w = await setup();
  // The log-out deletes the file (clearLocalCompanyData) just as the save starts writing,
  // then signs the user out, which clears the cache (src/utils/formCache.ts).
  let loggingOut: Promise<void> | undefined;
  w.fs.onWrite = () => {
    w.fs.onWrite = undefined;
    w.fs.files.clear();
    w.signIn(null);
    loggingOut = w.cache.clear();
  };
  await w.cache.load('workers', async () => workers);
  assert.ok(loggingOut);
  await loggingOut;
  assert.doesNotMatch(onPhone(w.fs), /Ann/);
  w.signIn('user-a');
  await assert.rejects(w.cache.load('workers', offline));
});

test('[form-cache] log-out with nothing stored leaves no file', async () => {
  const w = await setup();
  await w.cache.clear();
  assert.equal(w.fs.files.size, 0);
});

test('[form-cache] after the server refused the request the stored list is not offered', async () => {
  const w = await setup();
  await w.cache.load('workers', async () => workers);
  await assert.rejects(w.cache.load('workers', async () => { throw httpError(403, 'Forbidden'); }));
  await assert.rejects(w.cache.load('workers', async () => { throw httpError(404, 'Project not found'); }));
  // No answer, a timeout or a server error: offered, as when an entry is kept offline.
  assert.equal((await w.cache.load('workers', offline)).fromCache, true);
  assert.equal((await w.cache.load('workers', async () => { throw timeoutError(); })).fromCache, true);
  assert.equal((await w.cache.load('workers', async () => { throw httpError(503); })).fromCache, true);
});

test('[form-cache] a load that fails after another user signed in gives nothing', async () => {
  const w = await setup();
  await w.cache.load('workers', async () => workers);
  const server = later<typeof workers>();
  const loading = w.cache.load('workers', () => server.promise);
  w.signIn('user-b');
  server.fail(networkError());
  await assert.rejects(loading);
});
