#!/usr/bin/env node
'use strict';
// Removes backups that are past their retention. Run it on a trusted machine, NOT on the server
// that makes the backups, with a BACKUP_* key that may list, read and delete.
//   prune-backups.js                                     shows what would be removed
//   prune-backups.js --apply --confirm-storage <name>    removes it; <name> is printed by the first form
// Retention: KEEP_DAILY_DAYS (14), KEEP_WEEKLY_DAYS (35), KEEP_MONTHLY_DAYS (366). The three newest
// complete backups of each kind are always kept.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require('./lib/store');
const { planRetention, DEFAULTS } = require('./lib/retention');

function days(name, fallback) {
  const v = Number(process.env[name] || fallback);
  if (!Number.isInteger(v) || v < 1) throw new Error(`${name} must be a whole number of days`);
  return v;
}

(async () => {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirm = args.includes('--confirm-storage') ? args[args.indexOf('--confirm-storage') + 1] : null;
  const store = openStore('BACKUP');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosp-'));
  try {
    const readList = async (key) => {
      const f = path.join(tmp, 'list.txt');
      if (!(await store.get(key, f))) return '';
      return fs.readFileSync(f, 'utf8');
    };
    const { remove, notes } = await planRetention(await store.list(''), readList, {
      dailyDays: days('KEEP_DAILY_DAYS', DEFAULTS.dailyDays),
      weeklyDays: days('KEEP_WEEKLY_DAYS', DEFAULTS.weeklyDays),
      monthlyDays: days('KEEP_MONTHLY_DAYS', DEFAULTS.monthlyDays),
    });
    console.log(`storage: ${store.describe()}`);
    for (const n of notes) console.log(n);
    if (!apply) {
      for (const k of remove) console.log(`would remove ${k}`);
      console.log(`${remove.length} objects would be removed. Nothing was changed.`);
      return;
    }
    if (confirm !== store.describe()) throw new Error(`--confirm-storage must be exactly ${store.describe()}`);
    for (const k of remove) await store.delete(k);
    console.log(`${remove.length} objects removed`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((err) => { console.error(`ERROR: ${err.message}`); process.exitCode = 1; });
