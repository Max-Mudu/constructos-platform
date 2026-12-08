#!/usr/bin/env node
// Fixture tests of check-allow-backup.js, run by the test job before the build.
// Builds small APKs and AABs with aapt2 (test-fixtures.js) whose <application>
// sets android:allowBackup to false, to true, not at all, or to a resource
// reference, each checked as an APK and as an AAB; plus cases where false is
// set only somewhere else (on an <activity>, in another namespace).
// Usage: node check-allow-backup.test.js [path of check-allow-backup.js]
// Ends with "ALLOW BACKUP FIXTURES: PASS"; exits 1 on any unexpected result.
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findTools, build, runCheck } = require('./test-fixtures.js');

const script = path.resolve(process.argv[2] || path.join(__dirname, 'check-allow-backup.js'));
const tools = findTools();
console.log(`aapt2: ${tools.AAPT2}\nandroid.jar: ${tools.ANDROID_JAR}\nchecking: ${script}`);

const bools = (xml) => `<resources>${xml}</resources>`;
// want: "pass", or text the FAIL line must contain.
const CASES = [
  { name: 'backup-false', application: 'android:allowBackup="false"', want: 'pass' },
  { name: 'backup-true', application: 'android:allowBackup="true"', want: 'android:allowBackup is true' },
  { name: 'backup-not-set', application: '', want: 'android:allowBackup is not set on <application>' },
  { name: 'backup-ref-false', application: 'android:allowBackup="@bool/backup_off"', res: { 'values/bools.xml': bools('<bool name="backup_off">false</bool>') }, want: 'pass' },
  {
    name: 'backup-ref-to-ref-false',
    application: 'android:allowBackup="@bool/backup_alias"',
    res: { 'values/bools.xml': bools('<bool name="backup_alias">@bool/backup_off</bool><bool name="backup_off">false</bool>') },
    want: 'pass',
  },
  { name: 'backup-ref-true', application: 'android:allowBackup="@bool/backup_on"', res: { 'values/bools.xml': bools('<bool name="backup_on">true</bool>') }, want: 'android:allowBackup is @' },
  {
    name: 'backup-ref-true-on-v28',
    application: 'android:allowBackup="@bool/backup_mixed"',
    res: { 'values/bools.xml': bools('<bool name="backup_mixed">false</bool>'), 'values-v28/bools.xml': bools('<bool name="backup_mixed">true</bool>') },
    want: 'android:allowBackup is @',
  },
  {
    name: 'backup-false-on-activity-only',
    application: '',
    children: '<activity android:name=".Main" android:exported="false" android:allowBackup="false"/>',
    want: 'android:allowBackup is not set on <application>',
  },
  {
    name: 'backup-false-in-other-namespace',
    namespaces: 'xmlns:x="http://example.com/x"',
    application: 'x:allowBackup="false"',
    want: 'android:allowBackup is not set on <application>',
  },
];

let bad = 0;
let runs = 0;
const report = (ok, text) => {
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'BAD '} ${text}`);
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'allow-backup-fixtures-'));
try {
  for (const c of CASES) {
    const files = build({ root, ...c }, tools);
    for (const [kind, file] of [['APK', files.apk], ['AAB', files.aab]]) {
      const r = runCheck(script, file, kind, c.want, 'android:allowBackup ', tools.AAPT2);
      runs++;
      report(r.ok, r.line);
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// Which attributes belong to <application> in an xmltree dump.
const { applicationAttributes } = require(script);
const APP = [
  '    E: manifest (line=1)',
  '      A: package="com.example" (Raw: "com.example")',
  '        E: application (line=2)',
  '          A: http://schemas.android.com/apk/res/android:label(0x01010001)=@0x7f010000',
  "          T: '\\n'",
  '            E: activity (line=3)',
  '              A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false',
];
const own = applicationAttributes(APP.join('\n'));
report(own && own.length === 1 && own[0].name === 'label', `<application> attributes stop at its first child: ${own ? own.map((a) => a.name).join(',') : 'null'}`);
report(applicationAttributes(APP.slice(0, 2).join('\n')) === null, 'a manifest without <application> gives no attributes');
report(applicationAttributes([...APP, ...APP.slice(2)].join('\n')) === null, 'a manifest with two <application> elements gives no attributes');
const other = applicationAttributes([...APP.slice(0, 5), '            E: application-extra (line=3)', ...APP.slice(6)].join('\n'));
report(other && other.length === 1 && other[0].name === 'label', 'an element whose name only starts with "application" is not <application>');

const usage = spawnSync(process.execPath, [script, 'missing.apk'], { encoding: 'utf8', env: { ...process.env, AAPT2: '' } });
report(usage.status === 2, `without AAPT2: exit ${usage.status} (usage error, never a pass)`);

console.log(`${runs} fixture runs, 5 other cases, ${bad} unexpected`);
if (bad || runs !== CASES.length * 2) process.exit(1);
console.log('ALLOW BACKUP FIXTURES: PASS');
