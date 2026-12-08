#!/usr/bin/env node
// Cleartext-traffic check for a release APK or AAB.
// Usage: AAPT2=<path of aapt2> node check-cleartext.js <apk-or-aab>
// Fails (exit 1) when the manifest sets android:usesCleartextTraffic to
// anything but false, or names an android:networkSecurityConfig whose file
// sets cleartextTrafficPermitted to anything but false or cannot be read.
// A value given as a resource reference passes only when the resource is
// false in every configuration.
// aapt2 reads an APK directly. For an AAB, the base module's manifest,
// resource table and res/ folder (protobuf format) are repacked into a
// temporary APK that aapt2 reads the same way (with the JDK's jar tool).
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

class CheckFailed extends Error {}
const fail = (msg) => {
  throw new CheckFailed(msg);
};

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

// aapt2 dump xmltree attribute lines, for example
//   A: http://schemas.android.com/apk/res/android:usesCleartextTraffic(0x010104ec)=false
//   A: cleartextTrafficPermitted="true" (Raw: "true")
function cleanValue(raw) {
  let v = raw.trim().replace(/\s+\(Raw: ".*"\)$/, '');
  v = v.replace(/^\(type 0x[0-9a-fA-F]+\)/, '');
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  return v;
}

function attributes(dump) {
  const out = [];
  for (const line of dump.split(/\r?\n/)) {
    const m = line.match(/^\s*A: (.*?)(?:\((0x[0-9a-fA-F]+)\))?=(.*)$/);
    if (m) out.push({ name: m[1].slice(m[1].lastIndexOf(':') + 1), value: cleanValue(m[3]), line: line.trim() });
  }
  return out;
}

const isFalse = (v) => /^(false|0x0+|0)$/i.test(v);

// aapt2 dump resources: "resource 0x7f150000 xml/name" followed by one line
// per configuration, such as "() (file) res/xml/name.xml type=XML",
// "() false", "(v28) true" or "() @bool/other"; from the protobuf format of
// an AAB each line also ends with " src=<source file>".
function resourceTable(dump) {
  const byId = new Map();
  const byName = new Map();
  let entry = null;
  for (const line of dump.split(/\r?\n/)) {
    const r = line.match(/^\s*resource (0x[0-9a-fA-F]{8}) (\S+)/);
    if (r) {
      entry = { files: [], values: [] };
      byId.set(r[1].toLowerCase(), entry);
      byName.set(r[2].replace(/^[^:]*:/, ''), entry);
      continue;
    }
    if (/^\s*(type|Package) /.test(line)) entry = null;
    if (!entry) continue;
    const f = line.match(/\(file\) (\S+)/);
    if (f) entry.files.push(f[1]);
    const v = line.match(/^\s*\(([^)]*)\) (.*)$/);
    if (v) entry.values.push({ config: v[1], value: v[2].replace(/\s+src=.*$/, '').trim() });
  }
  return { byId, byName };
}

// The app's own resource that a reference such as @0x7f150000, @xml/name or
// @bool/name points to; undefined for anything else (framework resources too).
function lookup(table, value) {
  const ref = value.replace(/^@\+?\*?/, '');
  if (/^0x[0-9a-f]{8}$/i.test(ref)) return table.byId.get(ref.toLowerCase());
  if (/^android:/.test(ref)) return undefined;
  return table.byName.get(ref.replace(/^[^:]*:/, ''));
}

function filesOf(table, value) {
  const entry = lookup(table, value);
  return entry ? entry.files : [];
}

// Every value a boolean attribute can take: a literal as it is, a reference
// as its value in each configuration (followed through further references).
// null when a reference cannot be resolved.
function boolValues(table, value, config = '', depth = 0) {
  if (!value.startsWith('@')) return [{ value, config }];
  const entry = table && depth < 8 ? lookup(table, value) : undefined;
  if (!entry || !entry.values.length) return null;
  const out = [];
  for (const v of entry.values) {
    const more = boolValues(table, v.value, v.config || config, depth + 1);
    if (!more) return null;
    out.push(...more);
  }
  return out;
}

// { ok, text }: ok only when every value the attribute can take is false.
function judge(attr, table) {
  const values = boolValues(table, attr.value);
  if (!values) return { ok: false, text: `${attr.value}, a reference that cannot be resolved` };
  const shown = values.map((v) => (v.config ? `${v.value} (${v.config})` : v.value)).join(', ');
  return { ok: values.every((v) => isFalse(v.value)), text: attr.value.startsWith('@') ? `${attr.value} = ${shown}` : shown };
}

// An APK is returned as it is; an AAB's base module as a temporary proto APK.
function readableApk(file, work) {
  const entries = run('jar', ['--list', '--file', file]).split(/\r?\n/);
  if (!entries.includes('base/manifest/AndroidManifest.xml')) return { apk: file, kind: 'APK' };
  for (const e of ['base/resources.pb', 'base/res/']) {
    if (!entries.some((n) => n.startsWith(e))) fail(`${path.basename(file)} has no ${e}`);
  }
  const x = path.join(work, 'x');
  fs.mkdirSync(x);
  execFileSync('jar', ['--extract', '--file', path.resolve(file), 'base/manifest/AndroidManifest.xml', 'base/resources.pb', 'base/res'], {
    cwd: x,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const p = path.join(work, 'proto');
  fs.mkdirSync(p);
  fs.renameSync(path.join(x, 'base', 'manifest', 'AndroidManifest.xml'), path.join(p, 'AndroidManifest.xml'));
  fs.renameSync(path.join(x, 'base', 'resources.pb'), path.join(p, 'resources.pb'));
  fs.renameSync(path.join(x, 'base', 'res'), path.join(p, 'res'));
  const apk = path.join(work, 'base-proto.apk');
  run('jar', ['--create', '--no-manifest', '--file', apk, '-C', p, '.']);
  return { apk, kind: 'AAB' };
}

function check(file, aapt2) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cleartext-'));
  try {
    const { apk, kind } = readableApk(file, work);
    const label = `${kind} ${path.basename(file)}`;
    const manifest = attributes(run(aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk]));
    if (!manifest.some((a) => a.name === 'package')) fail(`${label}: could not read the manifest`);
    const notes = [];
    let table = null;
    const resources = () => (table = table || resourceTable(run(aapt2, ['dump', 'resources', apk])));
    const judged = (attrs) => attrs.map((a) => ({ a, j: judge(a, a.value.startsWith('@') ? resources() : null) }));
    const uses = judged(manifest.filter((a) => a.name === 'usesCleartextTraffic'));
    const allowed = uses.find((u) => !u.j.ok);
    if (allowed) fail(`${label}: android:usesCleartextTraffic is ${allowed.j.text} (${allowed.a.line})`);
    notes.push(`usesCleartextTraffic ${uses.length ? uses.map((u) => u.j.text).join('; ') : 'not set'}`);
    const configs = manifest.filter((a) => a.name === 'networkSecurityConfig');
    if (!configs.length) notes.push('no networkSecurityConfig');
    for (const a of configs) {
      const files = filesOf(resources(), a.value);
      if (!files.length) fail(`${label}: cannot find the file of android:networkSecurityConfig ${a.value}`);
      for (const f of files) {
        const dump = run(aapt2, ['dump', 'xmltree', '--file', f, apk]);
        if (!/^\s*E: network-security-config\b/m.test(dump)) fail(`${label}: ${f} is not a network security config`);
        const permitted = judged(attributes(dump).filter((x) => x.name === 'cleartextTrafficPermitted'));
        const bad = permitted.find((p) => !p.j.ok);
        if (bad) fail(`${label}: network security config ${f} permits cleartext traffic (${bad.a.line}${bad.a.value.startsWith('@') ? `; ${bad.j.text}` : ''})`);
        notes.push(`networkSecurityConfig ${f}: cleartextTrafficPermitted ${permitted.length ? permitted.map((p) => p.j.text).join('; ') : 'not set'}`);
      }
    }
    console.log(`OK ${label}: no cleartext traffic (${notes.join('; ')})`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file || !process.env.AAPT2) {
    console.error('usage: AAPT2=<path of aapt2> node check-cleartext.js <apk-or-aab>');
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

// Also used by check-allow-backup.js (reading APKs and AABs, resolving references).
module.exports = { CheckFailed, run, readableApk, attributes, cleanValue, isFalse, resourceTable, lookup, filesOf, boolValues, judge };
