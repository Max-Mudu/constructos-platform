#!/usr/bin/env node
// Fixture tests of check-cleartext.js, run by the test job before the build.
// Builds small APKs and AABs with aapt2: usesCleartextTraffic, a network
// security config and values given as resource references, with passing and
// failing variants, each checked as an APK and as an AAB. Also checks how
// references resolve on a resource table written out here.
// Usage: node check-cleartext.test.js [path of check-cleartext.js]
// Fixtures: test-fixtures.js (aapt2 and android.jar from ANDROID_HOME, or
// AAPT2 and ANDROID_JAR; the JDK's jar tool).
// Ends with "CLEARTEXT FIXTURES: PASS"; exits 1 on any unexpected result.
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findTools, build, runCheck } = require('./test-fixtures.js');

const script = path.resolve(process.argv[2] || path.join(__dirname, 'check-cleartext.js'));
const tools = findTools();
console.log(`aapt2: ${tools.AAPT2}\nandroid.jar: ${tools.ANDROID_JAR}\nchecking: ${script}`);

const NSC = 'android:networkSecurityConfig="@xml/network_security_config"';
const config = (body) => `<network-security-config>${body}</network-security-config>`;
// want: "pass", or text the FAIL line must contain.
const CASES = [
  { name: 'nothing-set', app: '', want: 'pass' },
  { name: 'uses-false', app: 'android:usesCleartextTraffic="false"', want: 'pass' },
  { name: 'uses-true', app: 'android:usesCleartextTraffic="true"', want: 'android:usesCleartextTraffic is true' },
  { name: 'nsc-false', app: NSC, nsc: config('<base-config cleartextTrafficPermitted="false"/>'), want: 'pass' },
  { name: 'nsc-not-set', app: NSC, nsc: config('<base-config><trust-anchors><certificates src="system"/></trust-anchors></base-config>'), want: 'pass' },
  { name: 'nsc-base-true', app: NSC, nsc: config('<base-config cleartextTrafficPermitted="true"/>'), want: 'permits cleartext traffic' },
  {
    name: 'nsc-domain-true',
    app: `${NSC} android:usesCleartextTraffic="false"`,
    nsc: config('<base-config cleartextTrafficPermitted="false"/><domain-config cleartextTrafficPermitted="true"><domain includeSubdomains="true">example.com</domain></domain-config>'),
    want: 'permits cleartext traffic',
  },
  { name: 'nsc-not-a-file', app: 'android:networkSecurityConfig="@string/app_name"', want: 'cannot find the file of android:networkSecurityConfig' },
  { name: 'nsc-other-xml', app: 'android:networkSecurityConfig="@xml/fixture_info"', want: 'is not a network security config' },
  { name: 'uses-ref-false', app: 'android:usesCleartextTraffic="@bool/ct_off"', values: '<bool name="ct_off">false</bool>', want: 'pass' },
  {
    name: 'uses-ref-to-ref-false',
    app: 'android:usesCleartextTraffic="@bool/ct_alias"',
    values: '<bool name="ct_alias">@bool/ct_off</bool><bool name="ct_off">false</bool>',
    want: 'pass',
  },
  { name: 'uses-ref-true', app: 'android:usesCleartextTraffic="@bool/ct_on"', values: '<bool name="ct_on">true</bool>', want: 'android:usesCleartextTraffic is @' },
  {
    name: 'uses-ref-true-on-v28',
    app: 'android:usesCleartextTraffic="@bool/ct_mixed"',
    values: '<bool name="ct_mixed">false</bool>',
    valuesV28: '<bool name="ct_mixed">true</bool>',
    want: 'android:usesCleartextTraffic is @',
  },
  { name: 'nsc-ref-false', app: NSC, nsc: config('<base-config cleartextTrafficPermitted="@bool/ct_off"/>'), values: '<bool name="ct_off">false</bool>', want: 'pass' },
  { name: 'nsc-ref-true', app: NSC, nsc: config('<base-config cleartextTrafficPermitted="@bool/ct_on"/>'), values: '<bool name="ct_on">true</bool>', want: 'permits cleartext traffic' },
  {
    name: 'nsc-ref-true-at-night',
    app: NSC,
    nsc: config('<base-config cleartextTrafficPermitted="@bool/ct_mixed"/>'),
    values: '<bool name="ct_mixed">false</bool>',
    valuesNight: '<bool name="ct_mixed">true</bool>',
    want: 'permits cleartext traffic',
  },
];

// The files under res/ that a case needs.
function resOf(c) {
  const res = {};
  if (c.nsc) res['xml/network_security_config.xml'] = c.nsc;
  if (c.values) res['values/bools.xml'] = `<resources>${c.values}</resources>`;
  if (c.valuesV28) res['values-v28/bools.xml'] = `<resources>${c.valuesV28}</resources>`;
  if (c.valuesNight) res['values-night/bools.xml'] = `<resources>${c.valuesNight}</resources>`;
  return res;
}

let bad = 0;
let runs = 0;
const report = (ok, text) => {
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'BAD '} ${text}`);
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleartext-fixtures-'));
try {
  for (const c of CASES) {
    const files = build({ root, name: c.name, application: c.app, res: resOf(c) }, tools);
    for (const [kind, file] of [['APK', files.apk], ['AAB', files.aab]]) {
      const r = runCheck(script, file, kind, c.want, 'no cleartext traffic', tools.AAPT2);
      runs++;
      report(r.ok, r.line);
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// Reference resolution on a resource table as aapt2 dump resources prints it
// (from an AAB, lines end with " src=..."): only false in every configuration passes.
const { resourceTable, judge } = require(script);
const table = resourceTable(
  [
    'Package name=com.example id=7f',
    '  type bool id=01 entryCount=7',
    '    resource 0x7f010000 bool/off',
    '      () false',
    '    resource 0x7f010001 bool/mixed',
    '      () false',
    '      (v28) true',
    '    resource 0x7f010002 bool/alias',
    '      () @bool/off',
    '    resource 0x7f010003 bool/loop',
    '      () @bool/loop',
    '    resource 0x7f010004 bool/alias_mixed',
    '      () @bool/mixed',
    '    resource 0x7f010005 bool/off_src',
    '      () false src=/home/runner/work/app/res/values/bools.xml:3',
    '    resource 0x7f010006 bool/mixed_src',
    '      () false src=/home/runner/work/app/res/values/bools.xml:4',
    '      (night-v8) true src=/home/runner/work/app/res/values-night/bools.xml:2',
    '  type string id=02 entryCount=1',
    '    resource 0x7f020000 string/s',
    '      () "false"',
  ].join('\n'),
);
const UNITS = [
  ['false', true],
  ['0x0', true],
  ['true', false],
  ['0xffffffff', false],
  ['@bool/off', true],
  ['@0x7f010000', true],
  ['@bool/alias', true],
  ['@bool/off_src', true],
  ['@bool/mixed', false],
  ['@0x7f010001', false],
  ['@bool/alias_mixed', false],
  ['@bool/mixed_src', false],
  ['@bool/loop', false],
  ['@0x7f019999', false],
  ['@android:bool/off', false],
  ['@string/s', false],
  ['@null', false],
  ['?0x7f030000', false],
];
for (const [value, pass] of UNITS) {
  const j = judge({ value }, table);
  report(j.ok === pass, `${value}: expected ${pass ? 'pass' : 'fail'}, got ${j.ok ? 'pass' : 'fail'} (${j.text})`);
}
const noTable = judge({ value: '@bool/off' }, null);
report(!noTable.ok, `@bool/off without a resource table: ${noTable.ok ? 'pass' : 'fail'} (${noTable.text})`);

const usage = spawnSync(process.execPath, [script, 'missing.apk'], { encoding: 'utf8', env: { ...process.env, AAPT2: '' } });
report(usage.status === 2, `without AAPT2: exit ${usage.status} (usage error, never a pass)`);

console.log(`${runs} fixture runs, ${UNITS.length + 2} other cases, ${bad} unexpected`);
if (bad || runs !== CASES.length * 2) process.exit(1);
console.log('CLEARTEXT FIXTURES: PASS');
