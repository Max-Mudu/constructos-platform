'use strict';
// Runs one of the read-only files in ../sql through psql. The connection comes from a service
// name (PGSERVICEFILE) and PGPASSFILE; nothing about it is on the command line.
const path = require('path');
const { spawnSync } = require('child_process');

const SQL_DIR = path.join(__dirname, '..', 'sql');

function psqlFile(file, { service, vars = {} } = {}) {
  const env = { ...process.env, ...(service ? { PGSERVICE: service } : {}) };
  for (const name of ['PGPASSWORD', 'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGUSER', 'PGDATABASE', 'DATABASE_URL']) delete env[name];
  if (!env.PGSERVICE) throw new Error('PGSERVICE is not set');
  const args = ['-X', '-w'];
  for (const [k, v] of Object.entries({ schema: process.env.BACKUP_SCHEMA || 'public', ...vars })) args.push('-v', `${k}=${v}`);
  const r = spawnSync('psql', [...args, '-f', file], { cwd: SQL_DIR, env, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
  if (r.error) throw new Error(`cannot start psql: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`psql ${file} (service ${env.PGSERVICE}) exited ${r.status}: ${(r.stderr || '').trim().slice(0, 1500)}`);
  return r.stdout.split(/\r?\n/).filter((l) => l !== '').map((l) => l.split('\t'));
}

/** The file references of a database, one entry per key. */
function fileKeys(options) {
  const keys = new Map();
  for (const [table, column, key, size, sha] of psqlFile('file-keys.psql', options)) {
    const entry = keys.get(key) || { references: [], size: null, sha256: null };
    const ref = `${table}.${column}`;
    if (!entry.references.includes(ref)) entry.references.push(ref);
    if (size) entry.size = Number(size);
    if (sha) entry.sha256 = sha;
    keys.set(key, entry);
  }
  return keys;
}

module.exports = { psqlFile, fileKeys, SQL_DIR };
