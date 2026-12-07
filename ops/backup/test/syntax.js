'use strict';
// Parses every bash script (bash -n) and every JavaScript file (node --check) of ops/backup.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
let bad = 0; let count = 0;
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { walk(f); continue; }
    const text = fs.readFileSync(f, 'latin1');
    if (text.includes('\r')) { console.log(`CR line ending in ${f}`); bad++; }
    const cmd = f.endsWith('.sh') ? ['bash', ['-n', f]] : f.endsWith('.js') ? [process.execPath, ['--check', f]] : null;
    if (!cmd) continue;
    count++;
    const r = spawnSync(cmd[0], cmd[1], { encoding: 'utf8' });
    if (r.status !== 0) { console.log(`${f}: ${r.stderr || r.error}`); bad++; }
  }
})(root);
console.log(bad ? `SYNTAX FAILED: ${bad}` : `SYNTAX OK (${count} files)`);
process.exitCode = bad ? 1 : 0;
