'use strict';
// Full rehearsal on throwaway local databases: backup, encryption, restore into a second empty
// database, verification, and deliberate damage that the verification must find.
//
//   DATABASE_URL=<throwaway source, migrated and seeded, name ends in _g, on this machine> \
//   node ops/backup/test/rehearse.js --target-db <empty database, name contains restore, ends in _g> --out <new directory>
//
// Object storage is the in-memory service of s3-stub.js. Nothing outside this machine is used.
// Needs bash, psql, pg_dump, pg_restore and age or gpg on the PATH.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { startS3Stub } = require('./s3-stub');
const { fileKeys } = require('../lib/psql');
const { gpgPath } = require('../lib/crypt');

const ROOT = path.join(__dirname, '..').replace(/\\/g, '/');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`${name} is required`);
  return process.argv[i + 1];
};
const url = new URL(process.env.DATABASE_URL);
delete process.env.DATABASE_URL;
const sourceDb = url.pathname.slice(1);
const targetDb = arg('--target-db');
const OUT = path.resolve(arg('--out')).replace(/\\/g, '/');
if (!/^(localhost|127\.0\.0\.1)$/.test(url.hostname) || !/^[a-z0-9_]+_g$/.test(sourceDb) || !/^[a-z0-9_]*restore[a-z0-9_]*_g$/.test(targetDb)) {
  throw new Error('only throwaway databases of this machine (names ending in _g) are accepted');
}
if (fs.existsSync(OUT)) throw new Error('--out must be a new directory');
fs.mkdirSync(OUT, { recursive: true });

const password = decodeURIComponent(url.password);
// A throwaway password equal to the user name would also match harmless text.
const secrets = [password, url.password].filter((s) => s.length > 2 && s !== url.username);
const scrub = (t) => secrets.reduce((x, s) => x.split(s).join('***'), String(t));
const started = Date.now();
const log = (l) => { const t = scrub(l); console.log(t); fs.appendFileSync(`${OUT}/rehearsal.log`, `${t}\n`); };
let steps = 0;
function assert(cond, msg) { if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`); steps++; log(`ok - ${msg}`); }

/** Everything secret (passwords, keys, settings) lives here and is deleted at the end. */
const PRIVATE = fs.mkdtempSync(path.join(os.tmpdir(), 'cosr-')).replace(/\\/g, '/');
const have = (c) => !spawnSync(c, ['--version']).error;
const TOOL = process.env.ENCRYPT_TOOL || (have('age') ? 'age' : 'gpg');
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

const pgFiles = { PGSERVICEFILE: `${PRIVATE}/pg_service.conf`, PGPASSFILE: `${PRIVATE}/pgpass` };
const baseEnv = () => {
  const env = { ...process.env, ...pgFiles };
  for (const n of ['PGPASSWORD', 'PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE', 'PGSERVICE']) delete env[n];
  return env;
};

/** Runs a program; its whole output goes to <OUT>/<name>.log and is returned. */
function run(name, cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const t = Date.now();
    const child = spawn(cmd, args, { env: { ...baseEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (status) => {
      if (secrets.some((s) => out.includes(s))) { reject(new Error(`${name} printed a secret`)); return; }
      fs.writeFileSync(`${OUT}/${name}.log`, `exit ${status}\n${out}`);
      resolve({ status, out, seconds: (Date.now() - t) / 1000 });
    });
  });
}
function sql(service, text, file) {
  const r = spawnSync('psql', ['-X', '-w', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-f', file || '-'], { env: { ...baseEnv(), PGSERVICE: service, PGCLIENTENCODING: 'UTF8' }, encoding: 'utf8', input: file ? undefined : text });
  if (r.status !== 0) throw new Error(`psql: ${r.error ? r.error.message : r.stderr}`);
  return r.stdout.trim();
}
const writeEnv = (file, values) => {
  fs.writeFileSync(file, `${Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
  return file;
};
const lastHook = () => (fs.existsSync(`${OUT}/hook.log`) ? fs.readFileSync(`${OUT}/hook.log`, 'utf8').trim().split('\n').at(-1) : '');

function makeKeys() {
  if (TOOL === 'age') {
    spawnSync('age-keygen', ['-o', `${PRIVATE}/private.key`]);
    fs.writeFileSync(`${PRIVATE}/public.key`, spawnSync('age-keygen', ['-y', `${PRIVATE}/private.key`], { encoding: 'utf8' }).stdout);
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cosg-'));
  const env = { ...process.env, GNUPGHOME: gpgPath(home) };
  const gpg = (...a) => {
    const r = spawnSync('gpg', ['--batch', '--no-tty', '--pinentry-mode', 'loopback', '--passphrase', '', ...a], { env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`gpg: ${r.error ? r.error.message : r.stderr}`);
    return r.stdout;
  };
  try {
    gpg('--quick-generate-key', 'rehearsal-backup', 'default', 'default', 'never');
    fs.writeFileSync(`${PRIVATE}/public.key`, gpg('--armor', '--export', 'rehearsal-backup'));
    fs.writeFileSync(`${PRIVATE}/private.key`, gpg('--armor', '--export-secret-keys', 'rehearsal-backup'), { mode: 0o600 });
  } finally {
    spawnSync('gpgconf', ['--kill', 'all'], { env });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const accounts = Object.fromEntries([
  ['APPREAD', 'app-live', ['get', 'list']],
  ['LIVEWRITE', 'app-live', ['get', 'list', 'put']],
  ['BACKUPWRITE', 'backup', ['put', 'settings']],
  ['BACKUPREAD', 'backup', ['get', 'list']],
  ['RESTORE', 'app-restore', ['get', 'list', 'put']],
].map(([id, bucket, can]) => {
  const secret = crypto.randomBytes(20).toString('hex');
  secrets.push(secret);
  return [id, { secret, bucket, can }];
}));

async function rehearse(s3) {
  const s3env = (prefix, id) => ({
    [`${prefix}_STORE`]: 's3', [`${prefix}_S3_ENDPOINT`]: s3.endpoint, [`${prefix}_S3_BUCKET`]: accounts[id].bucket, [`${prefix}_S3_REGION`]: 'auto',
    [`${prefix}_S3_ACCESS_KEY_ID`]: id, [`${prefix}_S3_SECRET_ACCESS_KEY`]: accounts[id].secret, [`${prefix}_S3_RETRY_DELAY_MS`]: '50',
  });
  const bash = (name, script, ...args) => run(name, 'bash', [`${ROOT}/${script}`, ...args]);
  const node = (name, script, args, env) => run(name, process.execPath, [`${ROOT}/${script}`, ...args], env);

  // ── Set-up ──────────────────────────────────────────────────────────────────────────────────
  const port = url.port || '5432';
  const service = (name, db) => `[${name}]\nhost=${url.hostname}\nport=${port}\ndbname=${db}\nuser=${decodeURIComponent(url.username)}\n`;
  fs.writeFileSync(pgFiles.PGSERVICEFILE, service('source', sourceDb) + service('target', targetDb) + service('nothing', 'no_such_database_g'), { mode: 0o600 });
  fs.writeFileSync(pgFiles.PGPASSFILE, `*:*:*:*:${password.replace(/[\\:]/g, '\\$&')}\n`, { mode: 0o600 });
  makeKeys();
  log(`tools: node ${process.version}, ${spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout.trim()}, server ${sql('source', 'show server_version')}, encryption with ${TOOL}`);
  fs.writeFileSync(`${OUT}/hook.sh`, `#!/usr/bin/env bash\nprintf '%s|%s|%s\\n' "$1" "$2" "$3" >> "${OUT}/hook.log"\n`, { mode: 0o700 });
  const backupEnv = (extra = {}) => writeEnv(`${PRIVATE}/backup.env`, {
    ...pgFiles, PGSERVICE: 'source', BACKUP_SCHEMA: 'public', ENCRYPT_TOOL: TOOL, ENCRYPT_PUBLIC_KEY_FILE: `${PRIVATE}/public.key`,
    ...s3env('BACKUP', 'BACKUPWRITE'), ...s3env('SOURCE', 'APPREAD'), STATE_DIR: `${OUT}/state`, WORK_DIR: `${OUT}/work`, NOTIFY_HOOK: `${OUT}/hook.sh`, ...extra,
  });
  const liveAddress = `${url.hostname}:${port}/${sourceDb}`;
  const targetAddress = `${url.hostname}:${port}/${targetDb}`;
  const restoreEnv = (extra = {}) => writeEnv(`${PRIVATE}/restore.env`, {
    ...pgFiles, BACKUP_SCHEMA: 'public', ENCRYPT_TOOL: TOOL, DECRYPT_IDENTITY_FILE: `${PRIVATE}/private.key`, ...s3env('BACKUP', 'BACKUPREAD'), ...s3env('TARGET', 'RESTORE'),
    LIVE_DATABASES: liveAddress, LIVE_STORAGE: `s3:${s3.host}/app-live`, ...extra,
  });

  sql('source', null, `${ROOT}/test/rehearse-data.sql`);
  const live = s3.bucket('app-live');
  Object.assign(process.env, pgFiles);
  const keys = fileKeys({ service: 'source' });
  for (const k of keys.keys()) {
    const body = crypto.randomBytes(2000 + crypto.randomInt(60000));
    live.set(k, { body, etag: md5(body), modified: new Date().toISOString(), contentType: k.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg', cacheControl: 'private, no-store' });
    const where = `WHERE "fileKey" = '${k.replace(/'/g, "''")}'`;
    sql('source', `${['delivery_photos', 'delivery_documents', 'instruction_attachments', 'daily_report_photos', 'drawing_revisions'].map((t) => `UPDATE ${t} SET "fileSizeBytes" = ${body.length} ${where};`).join('\n')}
      UPDATE daily_report_photos SET sha256 = '${sha256(body)}' ${where};`);
  }
  assert(keys.size >= 14 && ['logos/rehearsal-logo.png', 'daily-reports/reh/photos/only-in-revision.jpg', 'daily-reports/reh/pdf-1.pdf'].every((k) => keys.has(k)),
    `${keys.size} file keys found in the database, including the logo, a PDF and a photo named only inside JSON`);

  // ── Backup ──────────────────────────────────────────────────────────────────────────────────
  const unprotected = await bash('00-backup-unprotected-storage', 'backup-db.sh', '--config', backupEnv());
  assert(unprotected.status !== 0 && unprotected.out.includes('keeps no earlier versions') && /^fail\|backup-db\|.*earlier versions/.test(lastHook()) && s3.bucket('backup').size === 0,
    'a backup refuses to start while the backup bucket keeps no earlier versions');
  s3.setBucket('backup', { versioning: 'Enabled', objectLock: true });
  let stopWriter = false; let written = 0;
  const writer = (async () => {
    while (!stopWriter) {
      await new Promise((resolve, reject) => {
        const c = spawn('psql', ['-X', '-w', '-q', '-c', "INSERT INTO audit_logs (id, \"userEmail\", action, \"entityType\") VALUES (gen_random_uuid()::text, 'rehearsal writer', (enum_range(NULL::\"AuditAction\"))[1], 'rehearsal')"], { env: { ...baseEnv(), PGSERVICE: 'source' }, stdio: 'ignore' });
        c.on('close', (code) => (code === 0 ? resolve() : reject(new Error('the concurrent writer failed'))));
      });
      written++;
    }
  })();
  const b1 = await bash('01-backup-db', 'backup-db.sh', '--config', backupEnv());
  stopWriter = true; await writer;
  assert(b1.status === 0, `database backup finished in ${b1.seconds.toFixed(1)} s while ${written} rows were being written to the source`);
  const store = s3.bucket('backup');
  const dbObjects = [...store.keys()].filter((k) => k.startsWith('db/'));
  assert(dbObjects.length === 9 && ['daily', 'weekly', 'monthly'].every((t) => dbObjects.filter((k) => k.startsWith(`db/${t}/`)).length === 3), 'dump, fingerprint and manifest are in daily, weekly and monthly');
  const firstHook = lastHook();
  assert(/^ok\|backup-db\|.*manifest sha256 [0-9a-f]{64}/.test(firstHook), 'the success notification carries the manifest hash');
  const b2 = await bash('02-backup-db-again', 'backup-db.sh', '--config', backupEnv());
  assert(b2.status === 0 && [...store.keys()].filter((k) => /^db\/(weekly|monthly)\//.test(k)).length === 6, 'a second run the same day adds only a daily copy');

  const f1 = await bash('03-backup-files', 'backup-files.sh', '--config', backupEnv());
  assert(f1.status === 0 && f1.out.includes(`(${keys.size} new`), `file backup copied ${keys.size} objects in ${f1.seconds.toFixed(1)} s`);
  const f2 = await bash('04-backup-files-again', 'backup-files.sh', '--config', backupEnv());
  assert(f2.status === 0 && f2.out.includes('(0 new'), 'a second file backup uploads no object again');
  const changedKey = 'photos/reh-1.jpg';
  const original = live.get(changedKey);
  const copies = () => [...store.keys()].filter((k) => k.startsWith('files/objects/')).length;
  const copiesBefore = copies();
  const other = Buffer.from(original.body); other[0] ^= 255;
  live.set(changedKey, { ...original, body: other, etag: md5(other) });
  const f3 = await bash('05-backup-files-changed', 'backup-files.sh', '--config', backupEnv());
  assert(f3.status === 0 && f3.out.includes('(1 new') && copies() === copiesBefore + 1, 'a changed object becomes an additional copy; the earlier version stays');
  live.set(changedKey, original);
  const lost = 'documents/reh-1.pdf'; const lostObject = live.get(lost);
  live.delete(lost);
  const f4 = await bash('06-backup-files-missing', 'backup-files.sh', '--config', backupEnv());
  assert(f4.status === 4 && f4.out.includes(`MISSING in storage: ${lost}`) && /^warn\|backup-files\|/.test(lastHook()), 'a database key without an object gives exit code 4 and a warning');
  live.set(lost, lostObject);
  const f5 = await bash('07-backup-files-final', 'backup-files.sh', '--config', backupEnv());
  assert(f5.status === 0, 'file backup is complete again');
  const puts = s3.log.filter((l) => /^PUT \/backup\/.* 200$/.test(l)).map((l) => l.split(' ')[1]);
  assert(puts.length > 0 && new Set(puts).size === puts.length, `no backup object was ever written twice (${puts.length} uploads, also after a file changed back)`);

  // ── What the server and its key can not do ──────────────────────────────────────────────────
  const readable = [...store.values()].filter((o) => ['PGDMP', 'daily-reports/', '@demo.com'].some((s) => o.body.includes(s)));
  assert(readable.length === 0, `none of the ${store.size} backup objects contains readable dump data, file keys or addresses`);
  fs.writeFileSync(`${PRIVATE}/one.enc`, store.get([...store.keys()].find((k) => k.includes('.dump.'))).body);
  const decryptOnce = (key) => `process.env.DECRYPT_IDENTITY_FILE=${JSON.stringify(key)};
    require(${JSON.stringify(`${ROOT}/lib/crypt.js`)}).openDecryptor().then(async (d) => {
      try { await d.decrypt(${JSON.stringify(`${PRIVATE}/one.enc`)}, ${JSON.stringify(`${PRIVATE}/one.plain`)}); console.log('DECRYPTED'); } finally { await d.close(); }
    })`;
  const withPublic = await run('08-decrypt-with-public-key', process.execPath, ['-e', decryptOnce(`${PRIVATE}/public.key`)], { ENCRYPT_TOOL: TOOL });
  const withPrivate = await run('08-decrypt-with-private-key', process.execPath, ['-e', decryptOnce(`${PRIVATE}/private.key`)], { ENCRYPT_TOOL: TOOL });
  assert(withPublic.status !== 0 && !withPublic.out.includes('DECRYPTED') && withPrivate.out.includes('DECRYPTED'), 'the public key alone can not decrypt a backup; the private key can');
  fs.rmSync(`${PRIVATE}/one.plain`, { force: true });
  const keyOnServer = await bash('09-private-key-on-server', 'backup-db.sh', '--config', backupEnv({ ENCRYPT_PUBLIC_KEY_FILE: `${PRIVATE}/private.key` }));
  assert(keyOnServer.status !== 0 && keyOnServer.out.includes('holds a private key'), 'a backup refuses to run with a private key on the server');
  assert(!s3.log.some((l) => /^(GET|HEAD|DELETE) \/backup\//.test(l)), 'the backup scripts never needed to read, list or delete in the backup storage');

  // ── Monitoring ──────────────────────────────────────────────────────────────────────────────
  const readEnv = s3env('BACKUP', 'BACKUPREAD');
  const c1 = await node('10-check-state', 'check-backup.js', ['state'], { STATE_DIR: `${OUT}/state` });
  const c2 = await node('11-check-remote', 'check-backup.js', ['remote'], readEnv);
  assert(c1.status === 0 && c2.status === 0, 'the local and the remote backup checks are good');
  const c2b = await bash('11-check-and-notify', 'check-and-notify.sh', '--config', backupEnv({ MAX_DB_AGE_HOURS: '0.0001' }));
  assert(c2b.status === 2 && /^fail\|backup-check\|.*CRITICAL last good db backup/.test(lastHook()), 'a backup that is too old gives exit code 2 and a failure notification');
  const newestList = [...store.keys()].filter((k) => k.endsWith('.objects.txt')).sort().at(-1);
  const usedKey = store.get(newestList).body.toString().split('\n')[1].split('\t')[0]; const used = store.get(usedKey);
  store.delete(usedKey);
  const c3 = await node('12-check-remote-damaged', 'check-backup.js', ['remote'], readEnv);
  assert(c3.status === 2 && c3.out.includes('file backup is incomplete'), 'the remote check finds a missing copy');
  store.set(usedKey, used);
  const badKey = await bash('14-backup-wrong-key', 'backup-db.sh', '--config', backupEnv({ BACKUP_S3_SECRET_ACCESS_KEY: 'not-the-right-one' }));
  assert(badKey.status !== 0 && badKey.out.includes('SignatureDoesNotMatch') && /^fail\|backup-db\|.*earlier versions/.test(lastHook()), 'a wrong storage key stops the backup at the first question to the bucket');
  const bad1 = await bash('13-backup-wrong-database', 'backup-db.sh', '--config', backupEnv({ PGSERVICE: 'nothing' }));
  assert(bad1.status !== 0 && /^fail\|backup-db\|/.test(lastHook()), 'a failing dump gives a non-zero exit and a failure notification');
  const bad2 = await bash('14-backup-upload-refused', 'backup-db.sh', '--config', backupEnv({ BACKUP_S3_SECRET_ACCESS_KEY: 'not-the-right-one', BACKUP_PROTECTION_CHECK: 'manual' }));
  assert(bad2.status !== 0 && /^fail\|backup-db\|.*upload/.test(lastHook()), 'a refused upload gives a non-zero exit and a failure notification');
  assert(fs.readdirSync(`${OUT}/work`).length === 0, 'no working files are left behind, also after failures');

  // ── Restore guards ──────────────────────────────────────────────────────────────────────────
  const restoreDb = (name, env, svc, ...more) => bash(name, 'restore-db.sh', '--config', env, '--target-service', svc, '--out', `${OUT}/${name}`, ...more);
  const targetTables = () => sql('target', "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where nspname = 'public'");
  const auditNow = Number(sql('source', 'select count(*) from audit_logs'));
  const g1 = await restoreDb('20-guard-live', restoreEnv(), 'source', '--confirm-target', liveAddress);
  assert(g1.status === 3 && ['listed in LIVE_DATABASES', 'not empty', 'backup was taken from'].every((t) => g1.out.includes(t)), 'restore into the live database is refused for three independent reasons');
  const g1b = await restoreDb('21-guard-live-other-list', restoreEnv({ LIVE_DATABASES: 'elsewhere:5432/x' }), 'source', '--confirm-target', liveAddress, '--any-name');
  assert(g1b.status === 3 && g1b.out.includes('backup was taken from') && !g1b.out.includes('listed in'), 'the live database is recognised by its identity even when the list is wrong');
  const g2 = await restoreDb('22-guard-unconfirmed', restoreEnv(), 'target');
  assert(g2.status === 3 && g2.out.includes(`--confirm-target must be exactly ${targetAddress}`) && targetTables() === '0', 'without a confirmation the target is shown and nothing is written');
  const g3 = await restoreDb('23-guard-no-live-list', restoreEnv({ LIVE_DATABASES: '' }), 'target', '--confirm-target', targetAddress);
  assert(g3.status !== 0 && g3.out.includes('LIVE_DATABASES is not set'), 'restore refuses to run without a list of live databases');
  sql('target', 'CREATE TABLE public.something (id int)');
  const g4 = await restoreDb('24-guard-not-empty', restoreEnv(), 'target', '--confirm-target', targetAddress);
  assert(g4.status === 3 && g4.out.includes('not empty (1 '), 'a target with one table is refused');
  sql('target', 'DROP TABLE public.something');
  const newestDump = [...store.keys()].filter((k) => /^db\/daily\/.*\.dump\./.test(k)).sort().at(-1);
  const goodDump = store.get(newestDump); const damaged = Buffer.from(goodDump.body); damaged[damaged.length >> 1] ^= 1;
  store.set(newestDump, { ...goodDump, body: damaged });
  const g5 = await restoreDb('25-damaged-dump', restoreEnv(), 'target', '--confirm-target', targetAddress);
  assert(g5.status !== 0 && g5.out.includes('is damaged (checksum differs)') && targetTables() === '0', 'one changed bit in the stored dump stops the restore and the target stays empty');
  store.set(newestDump, goodDump);

  // ── Restore of the FIRST backup (taken while rows were written) and of the newest files ─────
  const first = [...store.keys()].filter((k) => /^db\/daily\/.*\.manifest\.json$/.test(k)).sort()[0].slice('db/'.length, -'.manifest.json'.length);
  const r1 = await restoreDb('30-restore-db', restoreEnv(), 'target', '--backup', first, '--confirm-target', targetAddress);
  assert(r1.status === 0, `database restored in ${r1.seconds.toFixed(1)} s (backup ${first})`);
  assert(r1.out.includes(`manifest sha256 ${firstHook.match(/manifest sha256 ([0-9a-f]{64})/)[1]}`), 'the restore shows the same manifest hash as the notification of that backup');
  const restoreFiles = (name, env, to, ...more) => bash(name, 'restore-files.sh', '--config', env, '--out', `${OUT}/${name}`, '--confirm-target', `s3:${s3.host}/${to}`, ...more);
  const gf1 = await restoreFiles('31-guard-live-bucket', restoreEnv(s3env('TARGET', 'LIVEWRITE')), 'app-live');
  assert(gf1.status === 3 && ['listed in LIVE_STORAGE', 'not empty', 'backup was taken from'].every((t) => gf1.out.includes(t)), 'restore into the live bucket is refused');
  const r2 = await restoreFiles('32-restore-files', restoreEnv(), 'app-restore', '--after', first);
  const restored = s3.bucket('app-restore');
  assert(r2.status === 0 && restored.size === live.size && r2.out.includes(`file backup ${f1.out.match(/file backup (\S+):/)[1]}:`), `${restored.size} files restored in ${r2.seconds.toFixed(1)} s from the first file backup after that database backup`);
  assert([...live].every(([k, o]) => restored.get(k).body.equals(o.body) && restored.get(k).contentType === o.contentType && restored.get(k).cacheControl === o.cacheControl), 'every restored file has the same bytes, content type and cache setting');
  const gf2 = await restoreFiles('33-guard-bucket-not-empty', restoreEnv(), 'app-restore');
  assert(gf2.status === 3 && gf2.out.includes('not empty'), 'restore into a bucket that holds files is refused');

  // ── Verification ────────────────────────────────────────────────────────────────────────────
  const verify = (name) => node(name, 'verify-restore.js', ['--config', restoreEnv(), '--target-service', 'target', '--expected', `${OUT}/30-restore-db/fingerprint.tsv`, '--files-manifest', `${OUT}/32-restore-files/files-manifest.json`, '--out', `${OUT}/${name}`]);
  const v1 = await verify('40-verify');
  assert(v1.status === 0 && v1.out.includes('VERIFICATION PASSED'), `verification passed in ${v1.seconds.toFixed(1)} s`);
  const rows = (t) => Number((fs.readFileSync(`${OUT}/40-verify/tables.tsv`, 'utf8').match(new RegExp(`^${t}\\t\\d+\\t(\\d+)\\tyes`, 'm')) || [])[1]);
  const mustHoldRows = ['companies', 'users', 'project_members', 'consultant_assignments', 'projects', 'job_sites', 'attendance_records', 'labour_entries', 'delivery_records', 'site_inventory',
    'inventory_transactions', 'invoices', 'invoice_payments', 'finance_inflows', 'audit_logs', 'delivery_photos', 'delivery_documents', 'drawing_revisions', 'instruction_attachments', 'daily_report_photos', 'daily_report_revisions'];
  const without = mustHoldRows.filter((t) => !(rows(t) > 0));
  assert(without.length === 0, `every area was checked against real rows${without.length ? ` (none in ${without})` : ''}`);
  assert(rows('audit_logs') < auditNow, `the source kept growing (${auditNow} audit rows now, ${rows('audit_logs')} in the backup), and the fingerprint matches the backup exactly`);
  const compare = (name, target) => node(name, 'verify-restore.js', ['--config', restoreEnv(), '--target-service', target, '--source-service', 'source', '--without-files', '--out', `${OUT}/${name}`]);
  const vSource = await compare('41-verify-against-changed-source', 'target');
  assert(vSource.status === 1 && vSource.out.includes('FAIL table audit_logs') && vSource.out.match(/^FAIL table/gm).length === 1, 'compared with the source that has moved on, exactly audit_logs differs');
  const vSelf = await compare('42-verify-self', 'source');
  assert(vSelf.status === 2 && vSelf.out.includes('is the source database itself'), 'comparing a database with itself is refused');

  // ── Deliberate damage: each must be found, and only that ────────────────────────────────────
  const keep = (columns, from) => `CREATE SCHEMA keep; CREATE TABLE keep.t AS SELECT ${columns} FROM ${from};`;
  const dbDamage = [
    { name: '50-damage-deleted-rows',
      harm: `${keep('*', 'attendance_records ORDER BY id LIMIT 2')} DELETE FROM attendance_records WHERE id IN (SELECT id FROM keep.t);`,
      undo: 'INSERT INTO attendance_records SELECT * FROM keep.t; DROP SCHEMA keep CASCADE;',
      find: [/FAIL table attendance_records: expected \d+ rows, restored \d+ rows/, /FAIL area attendance/] },
    { name: '51-damage-amount',
      harm: `${keep('id, "totalAmount"', 'invoices ORDER BY id LIMIT 1')} UPDATE invoices SET "totalAmount" = "totalAmount" + 0.01 WHERE id IN (SELECT id FROM keep.t);`,
      undo: 'UPDATE invoices i SET "totalAmount" = k."totalAmount" FROM keep.t k WHERE k.id = i.id; DROP SCHEMA keep CASCADE;',
      find: [/FAIL table invoices: .*different content/, /FAIL area finance/] },
    { name: '52-damage-permission',
      harm: `${keep('id', 'users WHERE NOT "canViewFinance" ORDER BY id LIMIT 1')} UPDATE users SET "canViewFinance" = true WHERE id IN (SELECT id FROM keep.t);`,
      undo: 'UPDATE users SET "canViewFinance" = false WHERE id IN (SELECT id FROM keep.t); DROP SCHEMA keep CASCADE;',
      find: [/FAIL table users: .*different content/, /FAIL area roles and permissions/] },
    { name: '53-damage-index',
      harm: 'DROP INDEX "daily_report_photos_companyId_idx";',
      undo: 'CREATE INDEX "daily_report_photos_companyId_idx" ON daily_report_photos USING btree ("companyId");',
      find: [/FAIL schema indexes: .*/] },
  ];
  for (const d of dbDamage) {
    sql('target', `BEGIN; ${d.harm} COMMIT;`);
    const v = await verify(d.name);
    const otherTables = (v.out.match(/^FAIL table/gm) || []).length - (/FAIL table/.test(d.find[0].source) ? 1 : 0);
    assert(v.status === 1 && d.find.every((re) => re.test(v.out)) && otherTables === 0 && v.out.includes('VERIFICATION FAILED'), `${d.name}: found - ${(v.out.match(d.find[0]) || [''])[0]}`);
    sql('target', `BEGIN; ${d.undo} COMMIT;`);
  }
  const victim = 'daily-reports/reh/photos/2.jpg'; const kept = restored.get(victim);
  restored.delete(victim);
  const d1 = await verify('54-damage-removed-file');
  assert(d1.status === 1 && d1.out.includes(`FAIL file ${victim}`) && d1.out.includes('not in the restored storage') && d1.out.includes(', 1 problems'), '54-damage-removed-file: found');
  const bent = Buffer.from(kept.body); bent[10] ^= 1;
  restored.set(victim, { ...kept, body: bent });
  const d2 = await verify('55-damage-changed-file');
  assert(d2.status === 1 && d2.out.includes(`FAIL file ${victim}`) && d2.out.includes('content differs'), '55-damage-changed-file: found (same size, one changed bit)');
  restored.set(victim, kept);
  const v2 = await verify('56-verify-after-undo');
  assert(v2.status === 0 && v2.out.includes('VERIFICATION PASSED'), 'with the damage undone the verification passes again');

  // ── Retention, role, secrets ────────────────────────────────────────────────────────────────
  const p = await node('60-prune-dry-run', 'prune-backups.js', [], readEnv);
  assert(p.status === 0 && p.out.includes('0 objects would be removed'), 'the retention tool removes nothing from fresh backups');
  const role = sql('source', `BEGIN;
    ${fs.readFileSync(`${ROOT}/sql/backup-role.sql`, 'utf8').replace(/constructos_backup/g, 'kbk_rehearsal_role')}
    SET ROLE kbk_rehearsal_role;
    SELECT count(*) > 0 FROM public.users;
    SELECT has_table_privilege('public.users', 'insert'), has_table_privilege('public.users', 'update'), has_table_privilege('public.users', 'delete'), has_function_privilege('pg_control_system()', 'execute');
    ROLLBACK;`);
  assert(role.split(/\r?\n/).join(' ') === 't f|f|f|t', 'the read-only role reads the tables and the server identity and can not write (created inside a transaction and rolled back)');
  for (const f of fs.readdirSync(OUT, { recursive: true })) {
    const full = path.join(OUT, f);
    if (!fs.statSync(full).isFile()) continue;
    const content = fs.readFileSync(full);
    if (secrets.some((s) => content.includes(s))) throw new Error(`a secret is in ${f}`);
  }
  assert(true, 'no password or storage secret is in any log, state or report file');
  log(`${steps} checks in ${((Date.now() - started) / 1000).toFixed(0)} s; ${(v1.out.match(/\((\d+) rows\)/) || [])[1]} rows, encrypted dump ${goodDump.body.length} bytes`);
}

(async () => {
  const s3 = await startS3Stub(accounts);
  try {
    await rehearse(s3);
    log('REHEARSAL PASSED');
  } catch (err) {
    log(`REHEARSAL FAILED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    // Readable copies of the data and the keys do not stay behind.
    for (const d of fs.readdirSync(OUT)) for (const f of ['db.dump', 'toc.txt', 'restore-list.txt']) fs.rmSync(path.join(OUT, d, f), { force: true });
    fs.rmSync(PRIVATE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    await s3.close();
  }
})();
