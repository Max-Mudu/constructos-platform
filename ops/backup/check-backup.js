#!/usr/bin/env node
'use strict';
// Is there a recent, complete backup? For monitoring; prints one line per check.
//   check-backup.js state   on the backup server: age of the last good runs recorded in STATE_DIR
//   check-backup.js remote  from another machine, with a read/list key for BACKUP_*: the newest
//                           backup in storage is recent and all of its objects are there
// Limits: MAX_DB_AGE_HOURS (default 13) and MAX_FILES_AGE_HOURS (default 26).
// Exit codes: 0 good, 1 the newest file backup reports missing files, 2 too old, missing or incomplete.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require('./lib/store');

const limits = { db: Number(process.env.MAX_DB_AGE_HOURS || 13), files: Number(process.env.MAX_FILES_AGE_HOURS || 26) };
for (const [k, v] of Object.entries(limits)) if (!(v > 0)) { console.error(`invalid age limit for ${k}`); process.exit(2); }

let worst = 0;
function report(level, text) {
  console.log(`${['OK', 'WARNING', 'CRITICAL'][level]} ${text}`);
  worst = Math.max(worst, level);
}
/** A time in the future is as wrong as an old one: the clock or the file cannot be trusted. */
function checkAge(kind, createdAt, detail) {
  const hours = (Date.now() - Date.parse(createdAt)) / 3_600_000;
  const good = Number.isFinite(hours) && hours <= limits[kind] && hours > -0.25;
  report(good ? 0 : 2, `last good ${kind} backup is ${Number.isFinite(hours) ? hours.toFixed(1) : '?'} h old (limit ${limits[kind]} h)${detail}`);
}

function checkState() {
  if (!process.env.STATE_DIR) throw new Error('STATE_DIR is not set');
  for (const kind of ['db', 'files']) {
    const file = path.join(process.env.STATE_DIR, `last-good-${kind}.json`);
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { report(2, `no good ${kind} backup is recorded`); continue; }
    checkAge(kind, data.createdAt, `, ${data.stamp}`);
    if (kind === 'files' && (data.missing > 0 || data.sizeDiffers > 0)) {
      report(1, `${data.missing} database file keys have no object, ${data.sizeDiffers} have another size`);
    }
  }
}

const stampTime = (stamp) => stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z.*$/, '$1-$2-$3T$4:$5:$6Z');

async function checkRemote() {
  const store = openStore('BACKUP');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosc-'));
  try {
    const sizes = new Map((await store.list('')).map((o) => [o.key, o.size]));
    const newest = (re) => [...sizes.keys()].map((k) => k.match(re)).filter(Boolean).sort((a, b) => (a[1] < b[1] ? 1 : -1))[0];
    const db = newest(/^db\/daily\/(.+)\.manifest\.json$/);
    if (!db) report(2, 'no complete database backup in storage');
    else {
      await store.get(db[0], path.join(tmp, 'm.json'));
      const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'm.json'), 'utf8'));
      checkAge('db', stampTime(db[1]), `, ${db[1]}`);
      const bad = Object.entries(manifest.encrypted).filter(([name, info]) => sizes.get(`db/daily/${name}`) !== info.bytes);
      report(bad.length ? 2 : 0, bad.length ? `database backup is incomplete: ${bad.map(([n]) => n).join(', ')}` : `database backup is complete (${Object.keys(manifest.encrypted).length} objects)`);
    }
    const files = newest(/^files\/manifests\/(.+)\.objects\.txt$/);
    if (!files) report(2, 'no complete file backup in storage');
    else {
      await store.get(files[0], path.join(tmp, 'o.txt'));
      const lines = fs.readFileSync(path.join(tmp, 'o.txt'), 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'));
      checkAge('files', stampTime(files[1]), `, ${files[1]}`);
      const bad = lines.filter(([name, size]) => sizes.get(name) !== Number(size));
      report(bad.length ? 2 : 0, bad.length ? `file backup is incomplete: ${bad.length} of ${lines.length} objects are missing or have another size, first ${bad[0][0]}` : `file backup is complete (${lines.length} objects)`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

(async () => {
  const mode = process.argv[2];
  if (mode === 'state') checkState();
  else if (mode === 'remote') await checkRemote();
  else throw new Error('usage: check-backup.js state|remote');
  process.exitCode = worst;
})().catch((err) => { console.log(`CRITICAL ${err.message}`); process.exitCode = 2; });
