#!/usr/bin/env node
'use strict';
// fetch-db.js manifest <latest | tier/stamp> <out dir>   downloads only manifest.json
// fetch-db.js data <out dir>                            downloads the backup named by that manifest,
//   checks every checksum before and after decryption, and leaves db.dump and fingerprint.tsv.
const fs = require('fs');
const path = require('path');
const { openStore, sha256File } = require('./store');
const { openDecryptor } = require('./crypt');

const STAMP = '\\d{8}T\\d{6}Z-[0-9a-f]{6}';

async function fetchManifest(store, which, out) {
  let tier; let stamp;
  if (which === 'latest') {
    const found = (await store.list('db/')).map((o) => o.key.match(new RegExp(`^db/(daily|weekly|monthly)/(${STAMP})\\.manifest\\.json$`))).filter(Boolean)
      .sort((a, b) => (a[2] < b[2] ? 1 : -1))[0];
    if (!found) throw new Error('no complete database backup found');
    [, tier, stamp] = found;
  } else {
    const m = which.match(new RegExp(`^(daily|weekly|monthly)/(${STAMP})$`));
    if (!m) throw new Error('--backup must be latest or <daily|weekly|monthly>/<stamp>');
    [, tier, stamp] = m;
  }
  const file = path.join(out, 'manifest.json');
  if (!(await store.get(`db/${tier}/${stamp}.manifest.json`, file))) throw new Error(`backup ${tier}/${stamp} does not exist`);
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.format !== 1 || manifest.kind !== 'database' || manifest.stamp !== stamp) throw new Error('the manifest does not belong to this backup');
  fs.writeFileSync(path.join(out, 'tier.txt'), tier);
  // Compare with the hash in the success notification of that backup before a real recovery.
  console.error(`backup ${tier}/${stamp} of ${manifest.createdAt}, manifest sha256 ${await sha256File(file)}`);
}

async function fetchData(store, out) {
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  const tier = fs.readFileSync(path.join(out, 'tier.txt'), 'utf8');
  const { stamp } = manifest;
  const decryptor = await openDecryptor();
  try {
    for (const [name, info] of Object.entries(manifest.encrypted)) {
      const part = name.startsWith(`${stamp}.dump.`) ? 'dump' : name.startsWith(`${stamp}.fingerprint.tsv.`) ? 'fingerprint' : null;
      if (!part || name.includes('/')) throw new Error(`unexpected entry ${name} in the manifest`);
      const encrypted = path.join(out, `${part}.encrypted`);
      const got = await store.get(`db/${tier}/${name}`, encrypted);
      if (!got) throw new Error(`${name} is missing from the backup storage`);
      if (got.size !== info.bytes || got.sha256 !== info.sha256) throw new Error(`${name} is damaged (checksum differs)`);
      const plain = path.join(out, part === 'dump' ? 'db.dump' : 'fingerprint.tsv');
      await decryptor.decrypt(encrypted, plain);
      if ((await sha256File(plain)) !== manifest.plain[part].sha256) throw new Error(`${part}: checksum differs after decryption`);
      fs.rmSync(encrypted);
    }
  } finally { await decryptor.close(); }
  for (const f of ['db.dump', 'fingerprint.tsv']) if (!fs.existsSync(path.join(out, f))) throw new Error(`the backup has no ${f}`);
  fs.rmSync(path.join(out, 'tier.txt'));
  console.error(`${manifest.tables} tables, checksums good before and after decryption`);
}

(async () => {
  const [mode, ...args] = process.argv.slice(2);
  const store = openStore('BACKUP');
  if (mode === 'manifest') await fetchManifest(store, args[0], args[1]);
  else if (mode === 'data') await fetchData(store, args[0]);
  else throw new Error('usage: see the first lines of this file');
})().catch((err) => { console.error(`ERROR: ${err.message}`); process.exitCode = 1; });
