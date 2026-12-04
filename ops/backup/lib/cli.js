#!/usr/bin/env node
'use strict';
// Small commands used by the shell scripts. Credentials come from the environment only.
//   cli.js extension
//   cli.js encrypt <from> <to>
//   cli.js put <STORE PREFIX> <key> <file>
//   cli.js db-manifest <work dir> <stamp> <ext> <tables>
const fs = require('fs');
const path = require('path');
const { openStore, sha256File } = require('./store');
const { encryptFile, extension } = require('./crypt');

async function fileInfo(file) { return { bytes: fs.statSync(file).size, sha256: await sha256File(file) }; }

async function main([command, ...args]) {
  if (command === 'extension') { console.log(extension()); return; }
  if (command === 'encrypt') { await encryptFile(args[0], args[1]); return; }
  if (command === 'put') {
    const store = openStore(args[0]);
    const { size, sha256 } = await store.put(args[1], args[2]);
    console.error(`uploaded ${args[1]} (${size} bytes, sha256 ${sha256.slice(0, 12)})`);
    return;
  }
  if (command === 'check-protection') {
    // The backup storage must keep earlier versions, so that nothing the backup server can do
    // removes or replaces a backup: object lock, or at least versioning.
    const mode = process.env.BACKUP_PROTECTION_CHECK || 'api';
    if (mode === 'manual') {
      console.error('backup storage protection: checked by hand (BACKUP_PROTECTION_CHECK=manual, see docs/BACKUP-RESTORE.md)');
      return;
    }
    if (mode !== 'api') throw new Error('BACKUP_PROTECTION_CHECK must be api or manual');
    const store = openStore(args[0]);
    if (!store.protection) throw new Error(`${store.describe()} cannot report versioning or object lock: use S3 storage, or BACKUP_PROTECTION_CHECK=manual after checking by hand`);
    const p = await store.protection();
    const text = `versioning ${p.versioning || 'not readable'}, object lock ${p.objectLock === null ? 'not readable' : p.objectLock ? 'on' : 'off'}`;
    if (p.objectLock === true || p.versioning === 'Enabled') { console.error(`backup storage protection: ${text}`); return; }
    if (p.denied.length) throw new Error(`the key may not read the bucket's ${p.denied.join(' and ')} setting (${text}): allow it, or check by hand and set BACKUP_PROTECTION_CHECK=manual`);
    throw new Error(`the backup bucket keeps no earlier versions (${text}): turn on object lock or versioning first`);
  }
  if (command === 'sha256') { console.log(await sha256File(args[0])); return; }
  if (command === 'db-manifest') {
    const [work, stamp, ext, tables] = args;
    const meta = Object.fromEntries(fs.readFileSync(path.join(work, 'fingerprint.tsv'), 'utf8').split(/\r?\n/)
      .map((l) => l.split('\t')).filter((p) => p[0] === 'meta').map((p) => [p[1], p[2]]));
    const manifest = {
      format: 1,
      kind: 'database',
      stamp,
      createdAt: new Date().toISOString(),
      databaseIdentity: meta.database_identity,
      serverVersion: meta.server_version,
      schema: meta.schema,
      tables: Number(tables),
      plain: { dump: await fileInfo(path.join(work, 'db.dump')), fingerprint: await fileInfo(path.join(work, 'fingerprint.tsv')) },
      encrypted: {
        [`${stamp}.dump.${ext}`]: await fileInfo(path.join(work, `db.dump.${ext}`)),
        [`${stamp}.fingerprint.tsv.${ext}`]: await fileInfo(path.join(work, `fingerprint.tsv.${ext}`)),
      },
    };
    fs.writeFileSync(path.join(work, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  throw new Error(`unknown command ${command}`);
}

main(process.argv.slice(2)).catch((err) => { console.error(`ERROR: ${err.message}`); process.exit(1); });
