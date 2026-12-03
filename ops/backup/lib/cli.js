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
