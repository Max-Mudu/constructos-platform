/**
 * Lists for the offline forms (src/utils/formCacheCore.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFileStorage } from '../src/utils/offlineQueueCore.ts';
import { MemFs, networkError } from './offlineQueue.harness.ts';

const PATH = 'file:///docs/form_cache.json';

async function setup() {
  // Loaded when used, so the queue tests still run against versions without it.
  const { createFormCache, describeAge } = await import('../src/utils/formCacheCore.ts');
  const fs = new MemFs();
  let t = Date.parse('2026-12-04T06:00:00.000Z');
  let user: string | null = 'user-a';
  const cache = createFormCache({ storage: createFileStorage(fs, PATH, () => t), now: () => t, currentUserId: () => user });
  return {
    fs, cache, describeAge,
    later: (ms: number) => { t += ms; },
    signIn: (u: string | null) => { user = u; },
    now: () => t,
  };
}
const workers = [{ id: 'w1', firstName: 'Ann' }, { id: 'w2', firstName: 'Ben' }];
const offline = async (): Promise<never> => { throw networkError(); };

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
