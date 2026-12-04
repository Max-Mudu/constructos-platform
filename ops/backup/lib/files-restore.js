#!/usr/bin/env node
'use strict';
// Started by restore-files.sh: files-restore.js <latest | stamp> <out dir>
const fs = require('fs');
const path = require('path');
const { openStore, assertSafeKey, sha256File } = require('./store');
const { openDecryptor, extension } = require('./crypt');
const { refuseStorage } = require('./guard');

const CONCURRENCY = 4;

(async () => {
  const [which, out] = process.argv.slice(2);
  const backup = openStore('BACKUP');
  const target = openStore('TARGET');
  const ext = extension();
  const STAMP = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;
  let stamp = which;
  if (which === 'latest' || which.startsWith('after:')) {
    const found = (await backup.list('files/manifests/')).map((o) => o.key.match(/^files\/manifests\/(.+)\.objects\.txt$/)).filter(Boolean).map((m) => m[1]).sort();
    // after:<database backup stamp> = the first complete file backup made after that database backup.
    const after = which.startsWith('after:') ? which.slice(6).replace(/^.*\//, '') : null;
    if (after !== null && !STAMP.test(after)) throw new Error('--after needs the stamp of a database backup');
    stamp = after ? found.find((s) => s > after) : found[found.length - 1];
    if (!stamp) throw new Error(after ? `no complete file backup after ${after}` : 'no complete file backup found');
  }
  if (!STAMP.test(stamp)) throw new Error('--backup must be latest or a stamp');

  const decryptor = await openDecryptor();
  try {
    const encrypted = path.join(out, 'manifest.encrypted');
    const manifestFile = path.join(out, 'files-manifest.json');
    if (!(await backup.get(`files/manifests/${stamp}.manifest.json.${ext}`, encrypted))) throw new Error(`file backup ${stamp} does not exist`);
    await decryptor.decrypt(encrypted, manifestFile);
    fs.rmSync(encrypted);
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    if (manifest.format !== 1 || manifest.kind !== 'files' || manifest.stamp !== stamp) throw new Error('the manifest does not belong to this backup');
    const entries = Object.entries(manifest.objects);
    const list = path.join(out, 'objects.txt');
    if (await backup.get(`files/manifests/${stamp}.objects.txt`, list)) console.error(`object list sha256 ${await sha256File(list)}`);
    fs.rmSync(list, { force: true });
    console.error(`file backup ${stamp}: ${entries.length} objects, made with database backup ${manifest.databaseBackup}`);

    console.error(`target: ${target.describe()}`);
    const reasons = refuseStorage({
      target: target.describe(), confirmed: process.env.TARGET_CONFIRM, backup: backup.describe(), source: manifest.source,
      liveStorage: process.env.LIVE_STORAGE, existingObjects: (await target.list('')).length, anyName: process.env.TARGET_ANY_NAME === 'yes',
    });
    if (reasons.length) {
      for (const r of reasons) console.error(`REFUSED: ${r}`);
      fs.rmSync(manifestFile);
      process.exitCode = 3;
      return;
    }

    const queue = [...entries];
    const failures = [];
    let done = 0; let bytes = 0;
    const worker = async (n) => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const [key, info] = item;
        const enc = path.join(out, `w${n}.encrypted`);
        const plain = path.join(out, `w${n}.plain`);
        try {
          assertSafeKey(key);
          const got = await backup.get(info.object, enc);
          if (!got) throw new Error('its copy is missing from the backup storage');
          if (got.sha256 !== info.encryptedSha256) throw new Error('its copy is damaged (checksum differs)');
          await decryptor.decrypt(enc, plain);
          const put = await target.put(key, plain, { contentType: info.contentType || undefined, cacheControl: info.cacheControl || undefined });
          if (put.sha256 !== info.sha256 || put.size !== info.size) throw new Error('content differs after decryption');
          done++; bytes += put.size;
        } catch (err) { failures.push(`${key}: ${err.message}`); } finally {
          fs.rmSync(enc, { force: true }); fs.rmSync(plain, { force: true });
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, (_, n) => worker(n)));
    for (const f of failures) console.error(`FAILED ${f}`);
    console.error(`${done} of ${entries.length} objects restored (${bytes} bytes), ${failures.length} failed`);
    // Every good file is restored even when some fail: in a real recovery a partial result is worth having.
    if (failures.length) process.exitCode = 1;
  } finally { await decryptor.close(); }
})().catch((err) => { console.error(`ERROR: ${err.message}`); process.exitCode = 1; });
