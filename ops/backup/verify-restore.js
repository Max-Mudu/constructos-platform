#!/usr/bin/env node
'use strict';
// Proves that a restored database and its files match the backup. Reads only.
//
//   verify-restore.js --config restore.env --target-service <name> --out <report directory>
//                     (--expected <fingerprint.tsv> | --source-service <name>)
//                     [--files-manifest <files-manifest.json>] [--without-files]
//
//   --expected        the fingerprint taken in the same moment as the backup (use this normally)
//   --source-service  compare with a database that is still reachable and that nobody is changing
// The TARGET_* settings name the restored file storage. --config may be left out when the settings
// are already in the environment. Exit code 0 only if every check passes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { psqlFile, fileKeys } = require('./lib/psql');
const { openStore } = require('./lib/store');

/** What must be covered. `filled`: an empty table is a failure, because no real system has it empty. */
const AREAS = [
  { name: 'companies', tables: ['companies'], filled: true },
  { name: 'users', tables: ['users'], filled: true },
  { name: 'roles and permissions', tables: ['users', 'project_members', 'consultant_assignments', 'worker_assignments'] },
  { name: 'projects', tables: ['projects'], filled: true },
  { name: 'sites', tables: ['job_sites'], filled: true },
  { name: 'attendance', tables: ['attendance_records'] },
  { name: 'labour', tables: ['labour_entries', 'workers'] },
  { name: 'deliveries', tables: ['delivery_records', 'suppliers'] },
  { name: 'inventory', tables: ['site_inventory', 'inventory_transactions'] },
  { name: 'finance', tables: ['budgets', 'budget_line_items', 'invoices', 'invoice_line_items', 'invoice_payments', 'finance_inflows', 'variation_orders', 'consultant_cost_entries', 'marketing_budget_entries'] },
  { name: 'audit logs', tables: ['audit_logs'] },
  { name: 'file metadata', tables: ['delivery_photos', 'delivery_documents', 'drawing_revisions', 'instruction_attachments', 'daily_report_photos', 'daily_report_revisions'] },
  { name: 'migration history', tables: ['_prisma_migrations'], filled: true },
];

function parseArgs(argv) {
  const opt = {};
  const flags = { '--config': 'config', '--target-service': 'target', '--source-service': 'source', '--expected': 'expected', '--out': 'out', '--files-manifest': 'filesManifest' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--without-files') opt.withoutFiles = true;
    else if (flags[argv[i]] && argv[i + 1]) opt[flags[argv[i]]] = argv[++i];
    else throw new Error(`unknown or incomplete argument ${argv[i]}`);
  }
  if (!opt.target || !opt.out || Boolean(opt.expected) === Boolean(opt.source)) {
    throw new Error('--target-service, --out and exactly one of --expected or --source-service are required');
  }
  return opt;
}

/** Simple NAME=value lines, optionally quoted: the subset of shell syntax the example files use. */
function loadConfig(file) {
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)=(.*?)\s*$/);
    if (m) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

function parseFingerprint(rows) {
  const out = { table: new Map(), sequence: new Map(), schema: new Map(), meta: new Map() };
  for (const [kind, name, ...values] of rows) {
    if (!out[kind]) throw new Error(`unknown fingerprint line ${kind}`);
    out[kind].set(name, values);
  }
  if (out.table.size === 0) throw new Error('the fingerprint lists no tables');
  return out;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.config) loadConfig(opt.config);
  fs.mkdirSync(opt.out, { recursive: true });
  const lines = [];
  let failed = 0;
  const say = (text) => { lines.push(text); console.log(text); };
  const check = (good, text) => { if (!good) failed++; say(`${good ? 'ok  ' : 'FAIL'} ${text}`); };

  const expected = parseFingerprint(opt.expected
    ? fs.readFileSync(opt.expected, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => l.split('\t'))
    : psqlFile('fingerprint-only.psql', { service: opt.source }));
  const found = parseFingerprint(psqlFile('fingerprint-only.psql', { service: opt.target }));
  const identity = (f) => (f.meta.get('database_identity') || [''])[0];
  if (/^\d+\/\d+$/.test(identity(found)) && identity(found) === identity(expected)) {
    throw new Error('the target is the source database itself: there is nothing to verify');
  }

  // 1. Every table: row count and content.
  const report = ['table\texpected_rows\trestored_rows\tcontent_equal'];
  const different = new Set();
  let rowsTotal = 0;
  for (const name of [...new Set([...expected.table.keys(), ...found.table.keys()])].sort()) {
    const a = expected.table.get(name); const b = found.table.get(name);
    const same = Boolean(a && b) && a[0] === b[0] && a[1] === b[1];
    if (a) rowsTotal += Number(a[0]);
    if (!same) {
      different.add(name);
      check(false, `table ${name}: expected ${a ? `${a[0]} rows` : 'no such table'}, restored ${b ? `${b[0]} rows` : 'no such table'}${a && b && a[0] === b[0] ? ', different content' : ''}`);
    }
    report.push(`${name}\t${a ? a[0] : 'absent'}\t${b ? b[0] : 'absent'}\t${same ? 'yes' : 'NO'}`);
  }
  fs.writeFileSync(path.join(opt.out, 'tables.tsv'), `${report.join('\n')}\n`);
  check(different.size === 0, `row counts and content of ${expected.table.size} tables (${rowsTotal} rows), ${different.size} differ`);

  // 2. Structure and sequences.
  for (const kind of ['schema', 'sequence']) {
    for (const name of new Set([...expected[kind].keys(), ...found[kind].keys()])) {
      const a = (expected[kind].get(name) || ['absent']).join(' '); const b = (found[kind].get(name) || ['absent']).join(' ');
      check(a === b, `${kind} ${name}: ${a === b ? `identical (${a.split(' ')[0]})` : `expected ${a}, restored ${b}`}`);
    }
  }

  // 3. The areas that must be covered.
  for (const area of AREAS) {
    const absent = area.tables.filter((t) => !found.table.has(t) || !expected.table.has(t));
    const empty = area.filled && !absent.length && area.tables.some((t) => Number(found.table.get(t)[0]) === 0);
    const bad = area.tables.filter((t) => different.has(t));
    const counts = area.tables.map((t) => `${t} ${found.table.has(t) ? found.table.get(t)[0] : 'absent'}`).join(', ');
    check(!absent.length && !empty && !bad.length, `area ${area.name}: ${counts}${empty ? ' (empty)' : ''}${bad.length ? ` (different: ${bad.join(', ')})` : ''}`);
  }

  // 4. Business figures a person can recognise.
  const figures = psqlFile('domain-figures.psql', { service: opt.target }).map((r) => r.join(': '));
  const sourceFigures = opt.source ? psqlFile('domain-figures.psql', { service: opt.source }).map((r) => r.join(': ')) : null;
  for (const f of figures) say(`     ${f}`);
  if (sourceFigures) check(figures.join('\n') === sourceFigures.join('\n'), `${figures.length} business figures equal to the source`);
  const orphans = figures.find((f) => f.startsWith('users without a company row'));
  check(orphans === 'users without a company row: 0', orphans || 'users without a company row: not reported');

  // 5. Files: every key in the restored database exists in the restored storage with the right content.
  for (const [t, c] of psqlFile('other-key-columns.psql', { service: opt.target })) say(`     note: ${t}.${c} is not treated as a stored file`);
  if (opt.withoutFiles) say('     files were NOT checked (--without-files)');
  else {
    const store = openStore('TARGET');
    const keys = fileKeys({ service: opt.target });
    const manifest = opt.filesManifest ? JSON.parse(fs.readFileSync(opt.filesManifest, 'utf8')) : null;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosv-'));
    const problems = [];
    let good = 0;
    try {
      const all = new Map([...keys].map(([k, v]) => [k, { size: v.size, sha256: v.sha256, from: v.references.join(', ') }]));
      for (const [k, v] of Object.entries(manifest ? manifest.objects : {})) {
        const db = all.get(k);
        if (db && db.sha256 && db.sha256 !== v.sha256) problems.push(`${k}: the manifest and the database record different checksums`);
        if (db && db.size !== null && db.size !== v.size) problems.push(`${k}: the manifest and the database record different sizes`);
        all.set(k, { size: v.size, sha256: v.sha256, from: db ? db.from : 'manifest only' });
      }
      for (const [k, want] of all) {
        let got = null;
        try { got = await store.get(k, path.join(tmp, 'f')); } catch (err) { problems.push(`${k}: ${err.message}`); continue; }
        if (!got) problems.push(`${k} (${want.from}): not in the restored storage`);
        else if (want.size !== null && want.size !== got.size) problems.push(`${k} (${want.from}): ${got.size} bytes instead of ${want.size}`);
        else if (want.sha256 && want.sha256 !== got.sha256) problems.push(`${k} (${want.from}): content differs`);
        else good++;
      }
      const unlisted = manifest ? [...keys.keys()].filter((k) => !manifest.objects[k]) : [];
      if (unlisted.length) say(`     note: ${unlisted.length} database keys are not in the file manifest`);
      fs.writeFileSync(path.join(opt.out, 'files.txt'), `${problems.join('\n')}\n`);
      for (const p of problems.slice(0, 50)) say(`FAIL file ${p}`);
      check(problems.length === 0, `files: ${keys.size} keys in the database, ${all.size} objects checked, ${good} good, ${problems.length} problems${manifest ? '' : ' (no manifest given: content checked only where the database holds a checksum)'}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  say(failed === 0 ? 'VERIFICATION PASSED' : `VERIFICATION FAILED: ${failed} checks`);
  fs.writeFileSync(path.join(opt.out, 'verification.txt'), `${lines.join('\n')}\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => { console.log(`VERIFICATION FAILED: ${err.message}`); process.exitCode = 2; });
