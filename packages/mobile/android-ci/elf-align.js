#!/usr/bin/env node
// 16 KB page-size check for Android native libraries.
// Usage: node elf-align.js <dir> [<dir> ...]
// Finds every .so under the given folders and reads its ELF program headers.
// A 64-bit library passes when every PT_LOAD segment has p_align >= 0x4000 and
// p_offset and p_vaddr are congruent modulo p_align. 32-bit libraries are
// listed but not required to pass (Android requires 16 KB only for 64-bit).
// Exit 1 if a 64-bit library fails, a file is not ELF, or no 64-bit library is found.
'use strict';
const fs = require('fs');
const path = require('path');

const PT_LOAD = 1;
const PAGE_16K = 0x4000n;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name.endsWith('.so')) out.push(p);
  }
  return out;
}

function loadSegments(buf) {
  if (buf.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file');
  const is64 = buf[4] === 2;
  const le = buf[5] === 1;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => BigInt(le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const u64 = (o) => (le ? buf.readBigUInt64LE(o) : buf.readBigUInt64BE(o));
  const phoff = Number(is64 ? u64(0x20) : u32(0x1c));
  const phentsize = u16(is64 ? 0x36 : 0x2a);
  const phnum = u16(is64 ? 0x38 : 0x2c);
  const segs = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    if (Number(u32(o)) !== PT_LOAD) continue;
    segs.push(is64
      ? { offset: u64(o + 8), vaddr: u64(o + 16), align: u64(o + 48) }
      : { offset: u32(o + 4), vaddr: u32(o + 8), align: u32(o + 28) });
  }
  return { is64, segs };
}

function main(dirs) {
  let failed = 0;
  let checked64 = 0;
  for (const file of dirs.flatMap((d) => walk(d)).sort()) {
    let res;
    try {
      res = loadSegments(fs.readFileSync(file));
    } catch (err) {
      console.log(`FAIL ${file}: ${err.message}`);
      failed++;
      continue;
    }
    const minAlign = res.segs.reduce((m, s) => (s.align < m ? s.align : m), 1n << 62n);
    const congruent = res.segs.every((s) => s.align === 0n || s.offset % s.align === s.vaddr % s.align);
    const ok = res.segs.length > 0 && minAlign >= PAGE_16K && congruent;
    if (res.is64) {
      checked64++;
      if (!ok) failed++;
    }
    const tag = res.is64 ? (ok ? 'OK  ' : 'FAIL') : 'INFO';
    console.log(`${tag} ${file}: ${res.is64 ? '64' : '32'}-bit, ${res.segs.length} LOAD, min align 0x${minAlign.toString(16)}`);
  }
  console.log(`64-bit libraries checked: ${checked64}, failed: ${failed}`);
  return checked64 > 0 && failed === 0;
}

if (require.main === module) {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    console.error('usage: node elf-align.js <dir> [<dir> ...]');
    process.exit(2);
  }
  process.exit(main(dirs) ? 0 : 1);
}

module.exports = { loadSegments };
