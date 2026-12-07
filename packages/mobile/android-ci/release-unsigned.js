#!/usr/bin/env node
// Makes the generated android/app/build.gradle (expo prebuild) build the
// release variant without a signing config, so bundleRelease and
// assembleRelease produce unsigned files. The template signs release builds
// with the debug key; .github/workflows/android-release.yml signs them later,
// in a separate step (android-ci/sign-release.sh).
//
// Usage: node release-unsigned.js <path to android/app/build.gradle>
// Removes the signingConfig line of buildTypes.release and prints the block.
// Exit 1 unless exactly one such line was found and the release block then
// names no signing config at all.
'use strict';
const fs = require('fs');

function releaseBlock(lines) {
  const types = lines.findIndex((l) => /^\s*buildTypes\s*\{\s*$/.test(l));
  if (types < 0) throw new Error('no "buildTypes {" line');
  const indentOf = (l) => l.match(/^\s*/)[0].length;
  const typesIndent = indentOf(lines[types]);
  for (let i = types + 1; i < lines.length; i++) {
    if (/^\s*\}\s*$/.test(lines[i]) && indentOf(lines[i]) <= typesIndent) break;
    if (/^\s*release\s*\{\s*$/.test(lines[i])) {
      const indent = indentOf(lines[i]);
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s*\}\s*$/.test(lines[j]) && indentOf(lines[j]) === indent) return { start: i, end: j };
      }
      throw new Error('the release block has no closing brace');
    }
  }
  throw new Error('no "release {" block inside buildTypes');
}

function makeReleaseUnsigned(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const { start, end } = releaseBlock(lines);
  const body = lines.slice(start + 1, end);
  const signing = body.filter((l) => /^\s*signingConfig\s+signingConfigs\.debug\s*$/.test(l));
  if (signing.length !== 1) {
    throw new Error(`expected one "signingConfig signingConfigs.debug" line in buildTypes.release, found ${signing.length}`);
  }
  const kept = body.filter((l) => !/^\s*signingConfig\s+signingConfigs\.debug\s*$/.test(l));
  if (kept.some((l) => /\bsigningConfig\b/.test(l))) {
    throw new Error('buildTypes.release still names a signing config');
  }
  const out = [...lines.slice(0, start + 1), ...kept, ...lines.slice(end)];
  return { text: out.join(eol), block: out.slice(start, start + kept.length + 2) };
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node release-unsigned.js <android/app/build.gradle>');
    process.exit(2);
  }
  try {
    const { text, block } = makeReleaseUnsigned(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, text);
    console.log('buildTypes.release without a signing config:');
    console.log(block.join('\n'));
  } catch (err) {
    console.error(`release-unsigned: ${file}: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { makeReleaseUnsigned };
