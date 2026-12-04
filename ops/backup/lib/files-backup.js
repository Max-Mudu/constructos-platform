#!/usr/bin/env node
'use strict';
// Started by backup-files.sh. See that file for what it does and for the exit codes.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { openStore } = require('./store');
const { encryptFile, extension, publicKeyFile } = require('./crypt');
const { fileKeys } = require('./psql');

const CONCURRENCY = 4;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${file} is damaged: ${err.message}. Delete it to copy every file again.`);
  }
}
function writeAtomic(file, text) {
  fs.writeFileSync(`${file}.new`, text, { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}

async function main(work) {
  const started = Date.now();
  const source = openStore('SOURCE');
  const backup = openStore('BACKUP');
  if (source.describe() === backup.describe()) throw new Error('SOURCE and BACKUP are the same storage');
  const ext = extension();
  const stateDir = process.env.STATE_DIR;
  const indexFile = path.join(stateDir, 'file-index.json');
  // The index says which copy of each object is already uploaded. It is only valid for this
  // backup storage and this encryption key.
  const keyHash = crypto.createHash('sha256').update(fs.readFileSync(publicKeyFile())).digest('hex');
  const scope = `${backup.describe()} ${ext} ${keyHash}`;
  const previous = readJson(indexFile, { scope, objects: {} });
  const known = previous.scope === scope ? previous.objects : {};
  const index = Object.create(null);

  // Database first, bucket second: the application stores a file before it stores the row.
  const keys = fileKeys();
  const listing = await source.list();
  let uploaded = 0; let uploadedBytes = 0; let vanished = 0;

  const queue = [...listing];
  const failures = [];
  async function worker() {
    for (let item = queue.shift(); item && failures.length === 0; item = queue.shift()) {
      try {
        const old = Object.hasOwn(known, item.key) ? known[item.key] : null;
        if (old && old.version === item.version && old.size === item.size) { index[item.key] = old; continue; }
        const tmp = path.join(work, crypto.randomBytes(8).toString('hex'));
        const got = await source.get(item.key, tmp);
        if (!got) { vanished++; continue; } // deleted since the listing
        // A new name for every upload: encryption gives different bytes each time, so a copy that
        // an earlier manifest lists must never be replaced. The name says nothing about the file.
        const id = crypto.randomBytes(16).toString('hex');
        const object = `files/objects/${id.slice(0, 2)}/${id}.${ext}`;
        await encryptFile(tmp, `${tmp}.${ext}`);
        const put = await backup.put(object, `${tmp}.${ext}`);
        fs.rmSync(tmp); fs.rmSync(`${tmp}.${ext}`);
        index[item.key] = {
          version: item.version, size: got.size, sha256: got.sha256, contentType: got.contentType, cacheControl: got.cacheControl,
          object, encryptedSize: put.size, encryptedSha256: put.sha256,
        };
        uploaded++; uploadedBytes += got.size;
      } catch (err) { failures.push(`${item.key}: ${err.message}`); }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (failures.length > 0) {
    // Keep what was uploaded, so the next run continues from here.
    writeAtomic(indexFile, JSON.stringify({ scope, objects: { ...known, ...index } }));
    throw new Error(`could not copy ${failures[0]}`);
  }

  // A key may have been deleted, or a file added, while the copy ran: look again before reporting.
  let missing = [...keys.keys()].filter((k) => !index[k]);
  if (missing.length > 0) {
    const now = fileKeys();
    const still = [];
    for (const k of missing) if (now.has(k) && (await source.head(k)) === null) still.push(k);
    missing = still;
  }
  const wrongSize = [...keys].filter(([k, v]) => index[k] && v.size !== null && v.size !== index[k].size).map(([k]) => k);

  const stamp = `${new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const lastDb = readJson(path.join(stateDir, 'last-good-db.json'), null);
  const objects = {};
  for (const k of Object.keys(index).sort()) {
    objects[k] = { ...index[k], version: undefined, references: keys.has(k) ? keys.get(k).references : [] };
  }
  const manifest = {
    format: 1, kind: 'files', stamp, createdAt: new Date().toISOString(), source: source.describe(),
    databaseBackup: lastDb ? lastDb.stamp : null,
    objects,
    missingInStorage: missing.map((k) => ({ key: k, references: keys.get(k).references })),
    sizeDiffersFromDatabase: wrongSize,
  };
  const plain = path.join(work, 'manifest.json');
  fs.writeFileSync(plain, `${JSON.stringify(manifest, null, 1)}\n`);
  await encryptFile(plain, `${plain}.${ext}`);
  const base = `files/manifests/${stamp}`;
  const putManifest = await backup.put(`${base}.manifest.json.${ext}`, `${plain}.${ext}`);
  // Names, sizes and checksums of the encrypted copies: lets a key holder without the private key
  // check that nothing is missing. Uploaded last: a file backup without this list is incomplete.
  const lines = [`${base}.manifest.json.${ext}\t${putManifest.size}\t${putManifest.sha256}`];
  for (const o of Object.values(index)) lines.push(`${o.object}\t${o.encryptedSize}\t${o.encryptedSha256}`);
  const listFile = path.join(work, 'objects.txt');
  fs.writeFileSync(listFile, `${lines.join('\n')}\n`);
  const listPut = await backup.put(`${base}.objects.txt`, listFile);

  writeAtomic(indexFile, JSON.stringify({ scope, objects: index }));
  writeAtomic(path.join(stateDir, 'last-good-files.json'), `${JSON.stringify({
    kind: 'files', stamp, createdAt: manifest.createdAt, objects: lines.length - 1, missing: missing.length, sizeDiffers: wrongSize.length,
  }, null, 2)}\n`);

  for (const k of missing) console.log(`MISSING in storage: ${k} (${keys.get(k).references.join(', ')})`);
  for (const k of wrongSize) console.log(`SIZE differs from the database: ${k}`);
  const summary = `file backup ${stamp}: object list sha256 ${listPut.sha256}, ${lines.length - 1} objects (${uploaded} new, ${uploadedBytes} bytes; ${vanished} deleted meanwhile), ${keys.size} database keys, ${missing.length} missing, ${wrongSize.length} with another size, ${Math.round((Date.now() - started) / 1000)} s`;
  console.log(summary);
  return missing.length + wrongSize.length > 0 ? 4 : 0;
}

main(process.argv[2]).then((code) => { process.exitCode = code; }, (err) => {
  console.log(`file backup failed: ${err.message}`);
  process.exitCode = 1;
});
