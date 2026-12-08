// Small APK and AAB files built with aapt2, for the fixture tests of the
// manifest checks (check-cleartext.test.js, check-allow-backup.test.js).
// aapt2 and android.jar come from AAPT2 and ANDROID_JAR, or from the newest
// build-tools and platform in ANDROID_HOME. Needs the JDK's jar tool.
'use strict';
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });

function newest(dir, accept) {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort(byVersion).reverse() : [];
  for (const n of names) {
    const found = accept(path.join(dir, n));
    if (found) return found;
  }
  return null;
}

// { AAPT2, ANDROID_JAR }; prints FAIL and exits 1 when either is missing.
function findTools() {
  const home = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';
  const exe = process.platform === 'win32' ? '.exe' : '';
  const inDir = (file) => (d) => (fs.existsSync(path.join(d, file)) ? path.join(d, file) : null);
  const AAPT2 = process.env.AAPT2 || newest(path.join(home, 'build-tools'), inDir(`aapt2${exe}`));
  const ANDROID_JAR = process.env.ANDROID_JAR || newest(path.join(home, 'platforms'), inDir('android.jar'));
  if (!AAPT2 || !ANDROID_JAR) {
    console.log('FAIL: aapt2 or android.jar not found (set ANDROID_HOME, or AAPT2 and ANDROID_JAR)');
    process.exit(1);
  }
  return { AAPT2, ANDROID_JAR };
}

const tool = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// One fixture as an APK (binary resources) and an AAB (base module, protobuf),
// written to <root>/<name>.apk and <root>/<name>.aab.
//   application  attributes of <application>
//   children     elements inside <application>
//   namespaces   extra xmlns declarations of <manifest>
//   res          files under res/, for example { 'values/bools.xml': '<resources>...</resources>' }
// Every fixture also has res/values/strings.xml (app_name) and res/xml/fixture_info.xml.
function build({ root, name, application = '', children = '', namespaces = '', res = {} }, { AAPT2, ANDROID_JAR }) {
  const dir = path.join(root, name);
  write(
    path.join(dir, 'AndroidManifest.xml'),
    `<manifest xmlns:android="http://schemas.android.com/apk/res/android" ${namespaces} package="com.example.fixture">\n` +
      `  <application android:label="@string/app_name" ${application}>${children}</application>\n</manifest>\n`,
  );
  write(path.join(dir, 'res/values/strings.xml'), '<resources><string name="app_name">Fixture</string></resources>\n');
  write(path.join(dir, 'res/xml/fixture_info.xml'), '<fixture-info kind="test"/>\n');
  for (const [file, text] of Object.entries(res)) write(path.join(dir, 'res', file), `${text}\n`);
  const compiled = path.join(dir, 'compiled.zip');
  tool(AAPT2, ['compile', '--dir', path.join(dir, 'res'), '-o', compiled]);
  const link = ['link', '-I', ANDROID_JAR, '--manifest', path.join(dir, 'AndroidManifest.xml'), '--min-sdk-version', '24', '--target-sdk-version', '36'];
  const apk = path.join(root, `${name}.apk`);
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
  const aab = path.join(root, `${name}.aab`);
  tool('jar', ['--create', '--no-manifest', '--file', aab, '-C', b, '.']);
  return { apk, aab };
}

// Runs a check script (AAPT2=... node <script> <file>) on a fixture.
// want "pass": exit 0 and "OK <APK|AAB> <file>: <okText>"; otherwise exit 1
// and "FAIL: <APK|AAB> <file>: ..." containing want.
function runCheck(script, file, kind, want, okText, AAPT2) {
  const r = spawnSync(process.execPath, [script, file], { encoding: 'utf8', env: { ...process.env, AAPT2 } });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  const base = path.basename(file);
  const ok =
    want === 'pass'
      ? r.status === 0 && out.startsWith(`OK ${kind} ${base}: ${okText}`)
      : r.status === 1 && out.startsWith(`FAIL: ${kind} ${base}: `) && out.includes(want);
  return { ok, line: `${base}: expected ${want === 'pass' ? 'pass' : `failure "${want}"`}; exit ${r.status}: ${out}` };
}

module.exports = { findTools, build, runCheck };
