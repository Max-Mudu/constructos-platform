/**
 * Lists for the offline forms (src/utils/formCacheCore.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { createFileStorage, storedListMayBeOffered } from '../src/utils/offlineQueueCore.ts';
import { MemFs, httpError, networkError, timeoutError } from './offlineQueue.harness.ts';

const PATH = 'file:///docs/form_cache.json';
const ROOT = path.resolve(import.meta.dirname, '..');

async function setup() {
  // Loaded when used, so the queue tests still run against versions without it.
  const { createFormCache, describeAge } = await import('../src/utils/formCacheCore.ts');
  const fs = new MemFs();
  let t = Date.parse('2026-12-04T06:00:00.000Z');
  let user: string | null = 'user-a';
  const cache = createFormCache({
    storage: createFileStorage(fs, PATH, () => t), now: () => t, currentUserId: () => user,
    offerStoredAfter: storedListMayBeOffered, // what the app passes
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

/** A worker as the API sends it (every field it selects for a worker); "SECRET" marks what must not be kept. */
const fullWorker = (id: string, firstName: string) => ({
  id, companyId: 'c1', firstName, lastName: 'Doe', trade: 'Mason', isActive: true, employmentStatus: 'active',
  email: `${id}@SECRET.example`, phone: '+254700SECRET', idNumber: 'SECRET-ID', dailyWage: '1500.00', currency: 'KES',
  emergencyContactName: 'SECRET contact', emergencyContactPhone: '+254711SECRET', notes: 'SECRET note',
  photoUrl: 'https://SECRET.example/p.jpg', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
});
const fullProject = {
  id: 'p1', companyId: 'c1', name: 'Tower A', status: 'active', description: 'SECRET plan', budget: '9000000',
  client: { name: 'SECRET client' }, members: [{ userId: 'SECRET-member' }],
};
const fullSite = {
  id: 's1', projectId: 'p1', companyId: 'c1', name: 'Block 1', status: 'active', address: 'SECRET address',
  latitude: -1.2864, longitude: 36.8172,
};
const WORKER_FIELDS = ['employmentStatus', 'firstName', 'id', 'isActive', 'lastName', 'trade'];

test('[form-cache] after a restart without signal the last worker list is offered, with its age', async () => {
  const w = await setup();
  assert.deepEqual((await w.cache.load('workers', 'worker', async () => workers)).value, workers);
  w.later(3 * 3600_000);
  const r = await w.cache.load('workers', 'worker', offline);
  assert.deepEqual(r.value, workers);
  assert.equal(r.fromCache, true);
  assert.equal(w.describeAge(r.savedAt!, w.now()), '3 h ago');
});

test('[form-cache] another user never gets the list; without one the form stays empty as before', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  w.signIn('user-b');
  await assert.rejects(w.cache.load('workers', 'worker', offline));
  w.signIn(null);
  await assert.rejects(w.cache.load('workers', 'worker', offline));
});

test('[form-cache] a fresh list replaces the stored one, so a worker the server stopped listing is not offered offline', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  await w.cache.load('workers', 'worker', async () => [workers[1]!]);
  assert.deepEqual((await w.cache.load('workers', 'worker', offline)).value, [workers[1]]);
});

test('[form-cache] a worker the server refused as inactive is removed from every stored list', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  await w.cache.load('siteWorkers:p:s', 'worker', async () => workers);
  await w.cache.forgetWorker('w1');
  assert.deepEqual((await w.cache.load('workers', 'worker', offline)).value, [workers[1]]);
  assert.deepEqual((await w.cache.load('siteWorkers:p:s', 'worker', offline)).value, [workers[1]]);
});

test('[form-cache] once the file is gone (log-out) nothing is offered', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  w.fs.files.clear();
  await assert.rejects(w.cache.load('workers', 'worker', offline));
});

test('[form-cache] an unreadable file or a failed save never blocks the form', async () => {
  const w = await setup();
  w.fs.files.set(PATH, '{broken');
  w.fs.killOnNextWrite();
  assert.deepEqual((await w.cache.load('workers', 'worker', async () => workers)).value, workers);
  assert.deepEqual((await w.cache.load('workers', 'worker', async () => workers)).value, workers);
  assert.deepEqual((await w.cache.load('workers', 'worker', offline)).value, workers);
});

test('[form-cache] a list that arrives after log-out is not kept', async () => {
  const w = await setup();
  const server = later<typeof workers>();
  const loading = w.cache.load('workers', 'worker', () => server.promise);
  w.signIn(null); // logged out while the list was loading
  await w.cache.clear();
  server.answer(workers);
  assert.deepEqual((await loading).value, workers); // the form that asked still gets it
  assert.doesNotMatch(onPhone(w.fs), /Ann/);
  w.signIn('user-a');
  await assert.rejects(w.cache.load('workers', 'worker', offline));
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
  await w.cache.load('workers', 'worker', async () => workers);
  assert.ok(loggingOut);
  await loggingOut;
  assert.doesNotMatch(onPhone(w.fs), /Ann/);
  w.signIn('user-a');
  await assert.rejects(w.cache.load('workers', 'worker', offline));
});

test('[form-cache] log-out with nothing stored leaves no file', async () => {
  const w = await setup();
  await w.cache.clear();
  assert.equal(w.fs.files.size, 0);
});

test('[form-cache] after the server refused the request the stored list is not offered', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  await assert.rejects(w.cache.load('workers', 'worker', async () => { throw httpError(403, 'Forbidden'); }));
  await assert.rejects(w.cache.load('workers', 'worker', async () => { throw httpError(404, 'Project not found'); }));
  await assert.rejects(w.cache.load('workers', 'worker', async () => { throw httpError(422, 'Validation failed'); }));
  // The stored list is still there for a real outage.
  assert.equal((await w.cache.load('workers', 'worker', offline)).fromCache, true);
});

test('[form-cache] a load that fails after another user signed in gives nothing', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  const server = later<typeof workers>();
  const loading = w.cache.load('workers', 'worker', () => server.promise);
  w.signIn('user-b');
  server.fail(networkError());
  await assert.rejects(loading);
});

test('[form-cache] only the fields the pickers show are written to the phone', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => [fullWorker('w1', 'Ann'), fullWorker('w2', 'Ben')]);
  await w.cache.load('siteWorkers:p1:s1', 'worker', async () => [fullWorker('w1', 'Ann')]);
  await w.cache.load('projects', 'project', async () => [fullProject]);
  await w.cache.load('project:p1', 'project', async () => fullProject);
  await w.cache.load('sites:p1', 'site', async () => [fullSite]);
  await w.cache.load('site:p1:s1', 'site', async () => fullSite);

  // Nothing else of a record reaches the file, under any key.
  assert.doesNotMatch(onPhone(w.fs), /SECRET|1500|KES|companyId|createdAt|updatedAt|status"|latitude|budget/);
  const file = JSON.parse(w.fs.files.get(PATH)!) as { users: Record<string, Record<string, { value: unknown }>> };
  const expected = (key: string) => (/^(projects|project:)/.test(key) || /^(sites|site):/.test(key) ? ['id', 'name'] : WORKER_FIELDS);
  const lists = file.users['user-a']!;
  assert.deepEqual(Object.keys(lists).sort(), ['project:p1', 'projects', 'site:p1:s1', 'siteWorkers:p1:s1', 'sites:p1', 'workers']);
  for (const [key, stored] of Object.entries(lists)) {
    const items = Array.isArray(stored.value) ? stored.value : [stored.value];
    assert.ok(items.length > 0, key);
    for (const item of items) assert.deepEqual(Object.keys(item as object).sort(), expected(key), key);
  }
});

test('[form-cache] the form gets the same fields online as it would offline', async () => {
  const w = await setup();
  const fresh = await w.cache.load('workers', 'worker', async () => [fullWorker('w1', 'Ann')]);
  assert.deepEqual(fresh.value, [{ id: 'w1', firstName: 'Ann', lastName: 'Doe', trade: 'Mason', isActive: true, employmentStatus: 'active' }]);
  assert.deepEqual((await w.cache.load('workers', 'worker', offline)).value, fresh.value);
  assert.deepEqual((await w.cache.load('project:p1', 'project', async () => fullProject)).value, { id: 'p1', name: 'Tower A' });
  assert.deepEqual((await w.cache.load('sites:p1', 'site', async () => [fullSite])).value, [{ id: 's1', name: 'Block 1' }]);
});

test('[form-cache] the stored list is offered after no connection, a timeout, 408, 429 and a server error', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  for (const err of [networkError(), timeoutError(), httpError(408), httpError(429), httpError(500), httpError(502), httpError(503)]) {
    const r = await w.cache.load('workers', 'worker', async () => { throw err; });
    assert.equal(r.fromCache, true, JSON.stringify(err));
    assert.deepEqual(r.value, workers);
  }
});

test('[form-cache] after 401 (the session ended) the stored list is not offered', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  await assert.rejects(
    w.cache.load('workers', 'worker', async () => { throw httpError(401, 'Unauthorized'); }),
    (e: { response?: { status?: number } }) => e.response?.status === 401,
  );
});

test('[form-cache] after an error that is not a failed request (an answer the app could not read) the stored list is not offered', async () => {
  const w = await setup();
  await w.cache.load('workers', 'worker', async () => workers);
  // What a loader throws when a 200 answer has no list, e.g. bookableWorkers(undefined).
  await assert.rejects(w.cache.load('workers', 'worker', async () => (undefined as unknown as unknown[]).filter(Boolean)), TypeError);
  // An answer that is neither a list nor a record.
  await assert.rejects(w.cache.load('workers', 'worker', async () => null), TypeError);
  await assert.rejects(w.cache.load('project:p1', 'project', async () => 'Service Unavailable'), TypeError);
  await assert.rejects(w.cache.load('workers', 'worker', async () => { throw new Error('Something else went wrong'); }));
  // Nothing was overwritten: the stored list is still there for a real outage.
  assert.deepEqual((await w.cache.load('workers', 'worker', offline)).value, workers);
});

test('[form-cache] the app falls back to a stored list only through storedListMayBeOffered', () => {
  const binding = nodeFs.readFileSync(path.join(ROOT, 'src/utils/formCache.ts'), 'utf8');
  assert.match(binding, /offerStoredAfter:\s*storedListMayBeOffered\s*,/);
});
