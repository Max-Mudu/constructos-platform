'use strict';
// node --test ops/backup/test/unit.test.js   (no database, no network beyond 127.0.0.1)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { signV4, openStore, assertSafeKey } = require('../lib/store');
const { planRetention } = require('../lib/retention');
const { refuseDatabase, refuseStorage } = require('../lib/guard');
const { startS3Stub } = require('./s3-stub');

const ROOT = path.join(__dirname, '..');
const tmpDir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('signatures equal the examples in the AWS SigV4 documentation', () => {
  const common = {
    method: 'GET', host: 'examplebucket.s3.amazonaws.com', region: 'us-east-1', now: new Date('2013-05-24T00:00:00Z'),
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  };
  const get = signV4({ ...common, canonicalPath: '/test.txt', headers: { Range: 'bytes=0-9' } });
  assert.match(get.headers.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  const list = signV4({ ...common, canonicalPath: '/', query: { prefix: 'J', 'max-keys': 2 } });
  assert.match(list.headers.authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
});

test('object keys that could leave a directory are refused', () => {
  for (const k of ['', '/a', 'a//b', '../a', 'a/../b', 'a/./b', 'a\\b', 'C:/x', 'a\nb', 'a\0b']) assert.throws(() => assertSafeKey(k), /unsafe/, JSON.stringify(k));
  for (const k of ['photos/a.jpg', 'daily-reports/1/2/x (1).pdf', '.storage-meta/photos/a.jpg.json']) assertSafeKey(k);
});

test('S3 store: round trip, paging, retries, special characters, and a write-only key', async (t) => {
  const dir = tmpDir(t);
  const s3 = await startS3Stub({ W: { secret: 'ws', bucket: 'b', can: ['put'] }, R: { secret: 'rs', bucket: 'b', can: ['get', 'list'] }, A: { secret: 'as', bucket: 'b', can: ['get', 'list', 'put', 'delete'] } });
  t.after(() => s3.close());
  const open = (id, secret) => openStore('X', { X_STORE: 's3', X_S3_ENDPOINT: s3.endpoint, X_S3_BUCKET: 'b', X_S3_ACCESS_KEY_ID: id, X_S3_SECRET_ACCESS_KEY: secret, X_S3_RETRY_DELAY_MS: '1' });
  const writer = open('W', 'ws'); const reader = open('R', 'rs');
  const file = path.join(dir, 'f'); fs.writeFileSync(file, 'hello');
  const names = ['a/1.txt', 'a/2 +&=.txt', "a/3'(é)!*.txt", 'a/4<b>.txt', 'b/5.txt'];
  for (const n of names) await writer.put(n, file, { contentType: 'text/plain', cacheControl: 'private, no-store' });
  assert.deepEqual((await reader.list('a/')).map((o) => o.key).sort(), names.slice(0, 4).sort());
  for (const n of names) {
    const got = await reader.get(n, path.join(dir, 'g'));
    assert.equal(got.size, 5); assert.equal(got.contentType, 'text/plain'); assert.equal(got.cacheControl, 'private, no-store');
    assert.equal(fs.readFileSync(path.join(dir, 'g'), 'utf8'), 'hello');
  }
  assert.equal(await reader.get('a/none', path.join(dir, 'h')), null);
  assert.equal(await reader.head('a/none'), null);
  assert.equal((await reader.head('a/1.txt')).size, 5);
  s3.failNext(2); await writer.put('a/1.txt', file);
  s3.failNext(9); await assert.rejects(writer.put('a/1.txt', file), /HTTP 503/); s3.failNext(0);
  await assert.rejects(writer.get('a/1.txt', path.join(dir, 'h')), /AccessDenied/);
  await assert.rejects(writer.list(''), /AccessDenied/);
  await assert.rejects(writer.delete('a/1.txt'), /AccessDenied/);
  await assert.rejects(open('W', 'wrong').put('a/1.txt', file), /SignatureDoesNotMatch/);
  await open('A', 'as').delete('b/5.txt');
  assert.deepEqual(await reader.list('b/'), []);
});

test('S3 store: an upload carries a signed Content-MD5 of the file, which a bucket with object lock requires', async (t) => {
  const dir = tmpDir(t);
  const s3 = await startS3Stub({ W: { secret: 'ws', bucket: 'b', can: ['put'] } });
  t.after(() => s3.close());
  s3.setBucket('b', { versioning: 'Enabled', objectLock: true });
  const writer = openStore('X', { X_STORE: 's3', X_S3_ENDPOINT: s3.endpoint, X_S3_BUCKET: 'b', X_S3_ACCESS_KEY_ID: 'W', X_S3_SECRET_ACCESS_KEY: 'ws', X_S3_RETRY_DELAY_MS: '1' });
  // Several read chunks, so both hashes are computed over the whole file in one pass.
  const file = path.join(dir, 'f'); fs.writeFileSync(file, crypto.randomBytes(300_000));
  const content = fs.readFileSync(file);
  const md5 = (data) => crypto.createHash('md5').update(data).digest('base64');
  await writer.put('db/daily/x.dump.age', file);
  const stored = s3.bucket('b').get('db/daily/x.dump.age');
  assert.ok(stored, 'the upload was refused');
  assert.equal(stored.contentMd5, md5(content));
  assert.ok(stored.signedHeaders.split(';').includes('content-md5'), stored.signedHeaders);
  // Controls: the service refuses an upload without the header, and one whose header does not match.
  const size = content.length;
  const payloadHash = crypto.createHash('sha256').update(content).digest('hex');
  let res = await writer.once('PUT', 'x/no-md5', { headers: { 'content-type': 'application/octet-stream' }, file, size, payloadHash });
  assert.equal(res.status, 400); assert.match(res.body, /InvalidRequest/);
  res = await writer.once('PUT', 'x/bad-md5', { headers: { 'content-md5': md5('other') }, file, size, payloadHash });
  assert.equal(res.status, 400); assert.match(res.body, /BadDigest/);
});

test('a backup refuses storage that keeps no earlier versions', async (t) => {
  const s3 = await startS3Stub({ K: { secret: 'ks', bucket: 'b', can: ['put', 'settings'] }, P: { secret: 'ps', bucket: 'b', can: ['put'] } });
  t.after(() => s3.close());
  const check = (id, secret, extra = {}) => new Promise((resolve) => {
    const env = { ...process.env, BACKUP_STORE: 's3', BACKUP_S3_ENDPOINT: s3.endpoint, BACKUP_S3_BUCKET: 'b', BACKUP_S3_ACCESS_KEY_ID: id, BACKUP_S3_SECRET_ACCESS_KEY: secret, BACKUP_S3_RETRY_DELAY_MS: '1', ...extra };
    const c = require('child_process').spawn(process.execPath, [path.join(ROOT, 'lib', 'cli.js'), 'check-protection', 'BACKUP'], { env });
    let out = ''; c.stderr.on('data', (d) => { out += d; });
    c.on('close', (status) => resolve({ status, out }));
  });
  let r = await check('K', 'ks');
  assert.ok(r.status !== 0 && /keeps no earlier versions/.test(r.out), r.out);
  r = await check('P', 'ps');
  assert.ok(r.status !== 0 && /may not read the bucket's versioning and object lock/.test(r.out), r.out);
  r = await check('P', 'ps', { BACKUP_PROTECTION_CHECK: 'manual' });
  assert.ok(r.status === 0 && /checked by hand/.test(r.out), r.out);
  s3.setBucket('b', { versioning: 'Suspended' });
  r = await check('K', 'ks');
  assert.ok(r.status !== 0 && /versioning Suspended/.test(r.out), r.out);
  s3.setBucket('b', { versioning: 'Enabled' });
  r = await check('K', 'ks');
  assert.ok(r.status === 0 && /versioning Enabled, object lock off/.test(r.out), r.out);
  s3.setBucket('b', { objectLock: true });
  r = await check('K', 'ks');
  assert.ok(r.status === 0 && /object lock on/.test(r.out), r.out);
  r = await check('K', 'ks', { BACKUP_STORE: 'dir', BACKUP_DIR: os.tmpdir() });
  assert.ok(r.status !== 0 && /cannot report/.test(r.out), r.out);
});

test('S3 store: plain http is accepted only for this machine', () => {
  const env = (e) => ({ X_STORE: 's3', X_S3_ENDPOINT: e, X_S3_BUCKET: 'b', X_S3_ACCESS_KEY_ID: 'i', X_S3_SECRET_ACCESS_KEY: 's' });
  assert.throws(() => openStore('X', env('http://s3.example.com')), /https/);
  openStore('X', env('https://s3.example.com'));
});

const goodDb = {
  address: 'db2.example.com:5432/constructos_restore', confirmed: 'db2.example.com:5432/constructos_restore',
  identity: '222/5', sourceIdentity: '111/5', existingObjects: 0, liveDatabases: 'db.example.com:5432/postgres', anyName: false,
};
test('a database restore is refused unless every condition holds', () => {
  assert.deepEqual(refuseDatabase(goodDb), []);
  const refused = (change, re) => assert.match(refuseDatabase({ ...goodDb, ...change }).join('; '), re);
  refused({ liveDatabases: '' }, /LIVE_DATABASES is empty/);
  refused({ liveDatabases: 'postgres' }, /must look like/);
  refused({ liveDatabases: 'x:1/y, DB2.example.com:5432/constructos_restore' }, /listed in LIVE_DATABASES/);
  refused({ confirmed: '' }, /--confirm-target/);
  refused({ confirmed: 'constructos_restore' }, /--confirm-target/);
  refused({ existingObjects: 1 }, /not empty/);
  refused({ existingObjects: NaN }, /not empty/);
  refused({ identity: '111/5' }, /backup was taken from/);
  const live = { address: 'new.example.com:5432/postgres', confirmed: 'new.example.com:5432/postgres' };
  refused(live, /--any-name/);
  assert.deepEqual(refuseDatabase({ ...goodDb, ...live, anyName: true }), []);
  refused({ ...live, anyName: true, identity: '111/9' }, /another database server/);
  refused({ ...live, anyName: true, identity: 'unavailable' }, /unavailable/);
});

test('a file restore is refused unless every condition holds', () => {
  const good = { target: 's3:h/app-restore', confirmed: 's3:h/app-restore', backup: 's3:b/backup', source: 's3:h/app', liveStorage: 's3:h/app', existingObjects: 0, anyName: false };
  assert.deepEqual(refuseStorage(good), []);
  const refused = (change, re) => assert.match(refuseStorage({ ...good, ...change }).join('; '), re);
  refused({ liveStorage: '' }, /LIVE_STORAGE is empty/);
  refused({ liveStorage: 'app' }, /must start with/);
  refused({ liveStorage: 's3:H/APP-restore' }, /listed in LIVE_STORAGE/);
  refused({ source: 's3:h/app-restore' }, /backup was taken from/);
  refused({ backup: 's3:h/app-restore' }, /backup storage/);
  refused({ confirmed: undefined }, /--confirm-target/);
  refused({ existingObjects: 2 }, /not empty/);
  refused({ target: 's3:h/new', confirmed: 's3:h/new' }, /--any-name/);
  refused({ target: 'dir:/data/uploads/restore', confirmed: 'dir:/data/uploads/restore', liveStorage: 'dir:/data/uploads' }, /LIVE_STORAGE/);
});

test('retention keeps what must be kept and refuses to guess', async () => {
  const now = Date.UTC(2026, 11, 3, 12);
  const stamp = (daysAgo, n = 0) => `${new Date(now - daysAgo * 86_400_000).toISOString().replace(/[-:]|\.\d{3}/g, '')}-00000${n}`;
  const at = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString();
  const db = (tier, d) => ['dump.age', 'fingerprint.tsv.age', 'manifest.json'].map((x) => ({ key: `db/${tier}/${stamp(d)}.${x}`, modified: at(d) }));
  const objects = [0, 1, 13, 15, 30].flatMap((d) => db('daily', d)).concat([3, 20, 34, 40].flatMap((d) => db('weekly', d)), [400, 500, 600].flatMap((d) => db('monthly', d)));
  let plan = await planRetention(objects, async () => '', { now });
  assert.deepEqual(plan.remove.sort(), [...db('daily', 15), ...db('daily', 30), ...db('weekly', 40)].map((o) => o.key).sort());
  // monthly: all are past 366 days, but they are the newest three.

  const list = (d, names) => [`files/manifests/${stamp(d)}.objects.txt`, [`files/manifests/${stamp(d)}.manifest.json.age\t1\tx`, ...names.map((n) => `files/objects/${n}\t1\tx`)].join('\n')];
  const lists = new Map([list(0, ['a']), list(1, ['a']), list(2, ['a']), list(60, ['a', 'month']), list(62, ['a', 'old'])]);
  const files = [...lists.keys()].flatMap((k) => [{ key: k, modified: at(0) }, { key: k.replace('objects.txt', 'manifest.json.age'), modified: at(0) }])
    .concat([['a', 70], ['month', 70], ['old', 70], ['orphan-new', 2], ['orphan-old', 30]].map(([n, d]) => ({ key: `files/objects/${n}`, modified: at(d) })));
  plan = await planRetention(files, async (k) => lists.get(k), { now });
  // 60 and 62 days ago are 4 and 2 October: the newest of the month stays, the other goes.
  assert.deepEqual(plan.remove.sort(), ['files/objects/old', 'files/objects/orphan-old', `files/manifests/${stamp(62)}.objects.txt`, `files/manifests/${stamp(62)}.manifest.json.age`].sort());
  await assert.rejects(planRetention(files, async () => '', { now }), /nothing is removed/);
  plan = await planRetention(files.filter((o) => o.key.startsWith('files/objects/')), async () => '', { now });
  assert.deepEqual(plan.remove, []);
});

test('the age check fails for an old, missing, future or incomplete backup', (t) => {
  const dir = tmpDir(t);
  const run = () => spawnSync(process.execPath, [path.join(ROOT, 'check-backup.js'), 'state'], { encoding: 'utf8', env: { ...process.env, STATE_DIR: dir, MAX_DB_AGE_HOURS: '13', MAX_FILES_AGE_HOURS: '26' } });
  const write = (kind, hours, extra) => fs.writeFileSync(path.join(dir, `last-good-${kind}.json`), JSON.stringify({ stamp: 's', createdAt: new Date(Date.now() - hours * 3_600_000).toISOString(), missing: 0, sizeDiffers: 0, ...extra }));
  assert.equal(run().status, 2);
  write('db', 1); write('files', 1); assert.equal(run().status, 0);
  write('db', 14); assert.equal(run().status, 2);
  write('db', -2); assert.equal(run().status, 2);
  write('db', 1, { createdAt: 'x' }); assert.equal(run().status, 2);
  write('db', 1); write('files', 1, { missing: 2 }); assert.equal(run().status, 1);
});

test('a failing backup exits non-zero, calls the hook and leaves no working files', (t) => {
  const dir = tmpDir(t).replace(/\\/g, '/');
  fs.writeFileSync(`${dir}/hook.sh`, `#!/usr/bin/env bash\nprintf '%s|%s|%s\\n' "$1" "$2" "$3" >> "${dir}/hook.log"\n`, { mode: 0o700 });
  fs.writeFileSync(`${dir}/svc`, '[none]\nhost=127.0.0.1\nport=1\ndbname=none\nuser=none\n', { mode: 0o600 });
  fs.writeFileSync(`${dir}/pass`, '127.0.0.1:1:*:none:none\n', { mode: 0o600 });
  fs.writeFileSync(`${dir}/pub`, 'age1example\n');
  const config = (extra) => {
    fs.writeFileSync(`${dir}/b.env`, [`PGSERVICEFILE=${dir}/svc`, `PGPASSFILE=${dir}/pass`, 'PGSERVICE=none', `ENCRYPT_PUBLIC_KEY_FILE=${dir}/pub`, 'ENCRYPT_TOOL=age',
      `BACKUP_STORE=dir`, `BACKUP_DIR=${dir}/backup`, `STATE_DIR=${dir}/state`, `WORK_DIR=${dir}/work`, `NOTIFY_HOOK=${dir}/hook.sh`, extra].join('\n'), { mode: 0o600 });
  };
  const run = () => spawnSync('bash', [path.join(ROOT, 'backup-db.sh').replace(/\\/g, '/'), '--config', `${dir}/b.env`], { encoding: 'utf8' });
  config('');
  const r = run();
  assert.notEqual(r.status, 0);
  assert.match(fs.readFileSync(`${dir}/hook.log`, 'utf8'), /^fail\|backup-db\|/);
  assert.deepEqual(fs.existsSync(`${dir}/work`) ? fs.readdirSync(`${dir}/work`) : [], []);
  assert.ok(!fs.existsSync(`${dir}/state/last-good-db.json`));
  // A password inside the service file is refused.
  fs.appendFileSync(`${dir}/svc`, 'password=x\n');
  assert.match(run().stderr, /move it to PGPASSFILE/);
  // A backup without a notification decision does not start.
  config('NOTIFY_HOOK=');
  assert.match(run().stderr, /NOTIFY_HOOK is not set/);
});
