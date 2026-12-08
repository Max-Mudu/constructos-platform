#!/usr/bin/env node
// android:allowBackup check for a release APK or AAB.
// Usage: AAPT2=<path of aapt2> node check-allow-backup.js <apk-or-aab>
// Passes only when the manifest's <application> element sets
// android:allowBackup to false: the literal false, or a resource reference
// that is false in every configuration. Not set fails (Android's default is
// true), and so does anything else. APKs and AABs are read, and references
// resolved, as in check-cleartext.js.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CheckFailed, run, readableApk, attributes, resourceTable, judge } = require('./check-cleartext.js');

const fail = (msg) => {
  throw new CheckFailed(msg);
};
const ANDROID_ALLOW_BACKUP = /^A: http:\/\/schemas\.android\.com\/apk\/res\/android:allowBackup[(=]/;

// The attributes of the <application> element in an aapt2 xmltree dump: the
// "A:" lines that follow "E: application" (before its text and child
// elements). null unless there is exactly one <application>.
function applicationAttributes(dump) {
  const lines = dump.split(/\r?\n/);
  const starts = lines.flatMap((l, i) => (/^\s*E: application(?:\s|$)/.test(l) ? [i] : []));
  if (starts.length !== 1) return null;
  const own = [];
  for (let i = starts[0] + 1; i < lines.length && /^\s*A: /.test(lines[i]); i++) own.push(lines[i]);
  return attributes(own.join('\n'));
}

function check(file, aapt2) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'allow-backup-'));
  try {
    const { apk, kind } = readableApk(file, work);
    const label = `${kind} ${path.basename(file)}`;
    const dump = run(aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk]);
    if (!attributes(dump).some((a) => a.name === 'package')) fail(`${label}: could not read the manifest`);
    const app = applicationAttributes(dump);
    if (!app) fail(`${label}: the manifest does not have exactly one <application> element`);
    const backup = app.filter((a) => ANDROID_ALLOW_BACKUP.test(a.line));
    if (!backup.length) fail(`${label}: android:allowBackup is not set on <application> (Android's default is true)`);
    let table = null;
    const resources = () => (table = table || resourceTable(run(aapt2, ['dump', 'resources', apk])));
    const judged = backup.map((a) => ({ a, j: judge(a, a.value.startsWith('@') ? resources() : null) }));
    const bad = judged.find((x) => !x.j.ok);
    if (bad) fail(`${label}: android:allowBackup is ${bad.j.text} (${bad.a.line})`);
    console.log(`OK ${label}: android:allowBackup ${judged.map((x) => x.j.text).join('; ')}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file || !process.env.AAPT2) {
    console.error('usage: AAPT2=<path of aapt2> node check-allow-backup.js <apk-or-aab>');
    process.exit(2);
  }
  try {
    check(file, process.env.AAPT2);
  } catch (err) {
    const detail = err instanceof CheckFailed ? err.message : `${err.message}${err.stderr ? `\n${err.stderr}` : ''}`;
    console.log(`FAIL: ${detail}`);
    process.exit(1);
  }
}

module.exports = { applicationAttributes };
