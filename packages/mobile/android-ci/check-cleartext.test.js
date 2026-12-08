#!/usr/bin/env node
// Fixture tests of check-cleartext.js, run by the test job before the build.
// Builds small APKs and AABs with aapt2: usesCleartextTraffic, a network
// security config and values given as resource references, with passing and
// failing variants, each checked as an APK and as an AAB. Also checks how
// references resolve on a resource table written out here.
// Usage: node check-cleartext.test.js [path of check-cleartext.js]
// aapt2 and android.jar come from the newest build-tools and platform in
// ANDROID_HOME, or from AAPT2 and ANDROID_JAR. Needs the JDK's jar tool.
// Ends with "CLEARTEXT FIXTURES: PASS"; exits 1 on any unexpected result.
'use strict';
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const script = path.resolve(process.argv[2] || path.join(__dirname, 'check-cleartext.js'));
const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });

function newest(dir, accept) {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort(byVersion).reverse() : [];
  for (const n of names) {
    const found = accept(path.join(dir, n));
    if (found) return found;
  }
  return null;
}
const home = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';
const exe = process.platform === 'win32' ? '.exe' : '';
const AAPT2 = process.env.AAPT2 || newest(path.join(home, 'build-tools'), (d) => (fs.existsSync(path.join(d, `aapt2${exe}`)) ? path.join(d, `aapt2${exe}`) : null));
const ANDROID_JAR = process.env.ANDROID_JAR || newest(path.join(home, 'platforms'), (d) => (fs.existsSync(path.join(d, 'android.jar')) ? path.join(d, 'android.jar') : null));
if (!AAPT2 || !ANDROID_JAR) {
  console.log('FAIL: aapt2 or android.jar not found (set ANDROID_HOME, or AAPT2 and ANDROID_JAR)');
  process.exit(1);
}
console.log(`aapt2: ${AAPT2}\nandroid.jar: ${ANDROID_JAR}\nchecking: ${script}`);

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

const tool = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// One case as an APK (binary resources) and an AAB (base module, protobuf).
function build(c, root) {
  const dir = path.join(root, c.name);
  write(
    path.join(dir, 'AndroidManifest.xml'),
    `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.cleartext">\n` +
      `  <application android:label="@string/app_name" ${c.app}/>\n</manifest>\n`,
  );
  write(path.join(dir, 'res/values/strings.xml'), '<resources><string name="app_name">Fixture</string></resources>\n');
  write(path.join(dir, 'res/xml/fixture_info.xml'), '<fixture-info kind="test"/>\n');
  if (c.nsc) write(path.join(dir, 'res/xml/network_security_config.xml'), `${c.nsc}\n`);
  if (c.values) write(path.join(dir, 'res/values/bools.xml'), `<resources>${c.values}</resources>\n`);
  if (c.valuesV28) write(path.join(dir, 'res/values-v28/bools.xml'), `<resources>${c.valuesV28}</resources>\n`);
  if (c.valuesNight) write(path.join(dir, 'res/values-night/bools.xml'), `<resources>${c.valuesNight}</resources>\n`);
  const compiled = path.join(dir, 'compiled.zip');
  tool(AAPT2, ['compile', '--dir', path.join(dir, 'res'), '-o', compiled]);
  const link = ['link', '-I', ANDROID_JAR, '--manifest', path.join(dir, 'AndroidManifest.xml'), '--min-sdk-version', '24', '--target-sdk-version', '36'];
  const apk = path.join(root, `${c.name}.apk`);
  tool(AAPT2, [...link, '-o', apk, compiled]);
  const proto = path.join(dir, 'proto.apk');
  tool(AAPT2, [...link, '--proto-format', '-o', proto, compiled]);
  // AAB layout: base/manifest/AndroidManifest.xml, base/resources.pb, base/res/.
  const x = path.join(dir, 'proto-x');
  fs.mkdirSync(x);
  tool('jar', ['--extract', '--file', proto], x);
  const b = path.join(dir, 'aab');
  fs.mkdirSync(path.join(b, 'base/manifest'), { recursive: true });
  fs.renameSync(path.join(x, 'AndroidManifest.xml'), path.join(b, 'base/manifest/AndroidManifest.xml'));
  fs.renameSync(path.join(x, 'resources.pb'), path.join(b, 'base/resources.pb'));
  fs.renameSync(path.join(x, 'res'), path.join(b, 'base/res'));
  write(path.join(b, 'BundleConfig.pb'), '');
  const aab = path.join(root, `${c.name}.aab`);
  tool('jar', ['--create', '--no-manifest', '--file', aab, '-C', b, '.']);
  return { apk, aab };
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
    const files = build(c, root);
    for (const [kind, file] of [['APK', files.apk], ['AAB', files.aab]]) {
      const r = spawnSync(process.execPath, [script, file], { encoding: 'utf8', env: { ...process.env, AAPT2 } });
      const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
      const base = path.basename(file);
      const ok =
        c.want === 'pass'
          ? r.status === 0 && out.startsWith(`OK ${kind} ${base}: no cleartext traffic`)
          : r.status === 1 && out.startsWith(`FAIL: ${kind} ${base}: `) && out.includes(c.want);
      runs++;
      report(ok, `${base}: expected ${c.want === 'pass' ? 'pass' : `failure "${c.want}"`}; exit ${r.status}: ${out}`);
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
