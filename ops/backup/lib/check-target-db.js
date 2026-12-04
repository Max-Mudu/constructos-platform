#!/usr/bin/env node
'use strict';
// check-target-db.js <manifest.json>: exits 0 only if the PGSERVICE database may be restored into.
const fs = require('fs');
const { psqlFile } = require('./psql');
const { refuseDatabase } = require('./guard');

try {
  const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const rows = psqlFile('restore-target-state.psql', { vars: { ignore: process.env.RESTORE_IGNORE_SCHEMAS || '' } });
  const meta = Object.fromEntries(rows.filter((r) => r[0] === 'meta').map((r) => [r[1], r[2]]));
  const address = `${meta.host}:${meta.port}/${meta.database_name}`;
  console.error(`target: ${address} (${meta.existing_objects} existing objects)`);
  const reasons = refuseDatabase({
    address,
    confirmed: process.env.TARGET_CONFIRM,
    identity: meta.database_identity,
    sourceIdentity: manifest.databaseIdentity,
    existingObjects: Number(meta.existing_objects),
    liveDatabases: process.env.LIVE_DATABASES,
    anyName: process.env.TARGET_ANY_NAME === 'yes',
  });
  for (const r of reasons) console.error(`REFUSED: ${r}`);
  process.exitCode = reasons.length ? 3 : 0;
} catch (err) { console.error(`ERROR: ${err.message}`); process.exitCode = 1; }
