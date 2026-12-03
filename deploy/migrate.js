// Migration step of deploy/deploy.sh. Runs inside the `migrate` image only.
//
//   migrate.js target                               print host:port/name
//   migrate.js status --confirm-database <target>   exit 0 up to date, 10 pending, 1 problem
//   migrate.js deploy --confirm-database <target>   apply pending migrations
//   migrate.js grants --confirm-database <target>   apply deploy/db/grants.sql
//
// Uses MIGRATION_DATABASE_URL only: a connection that may change the schema and
// is not a transaction pooler. The API container never receives it. The user,
// the password and the URL parameters are never printed.
'use strict';
const { spawnSync } = require('child_process');

function fail(message) {
  console.error(`migrate: ${message}`);
  process.exit(1);
}

// Same form as dist/scripts/create-first-company.js: host:port/name.
function describe(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (!/^postgres(ql)?:$/.test(url.protocol)) return null;
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!url.hostname || !name) return null;
  return `${url.hostname}:${url.port || '5432'}/${name}`;
}

const url = (process.env.MIGRATION_DATABASE_URL || '').trim();
if (!url) fail('MIGRATION_DATABASE_URL is not set');
const target = describe(url);
if (!target) fail('MIGRATION_DATABASE_URL is not a PostgreSQL URL with a host and a database name');

const [command, flag, confirmed] = process.argv.slice(2);
if (command === 'target') {
  console.log(target);
  process.exit(0);
}
if (!['status', 'deploy', 'grants'].includes(command)) fail('usage: target | status | deploy | grants');
if (flag !== '--confirm-database' || confirmed !== target) {
  fail(`the target database is not confirmed. If this is the right database: --confirm-database "${target}"`);
}

const args = command === 'grants'
  ? ['db', 'execute', '--schema', 'prisma/schema.prisma', '--file', '/app/deploy/db/grants.sql']
  : ['migrate', command];
const result = spawnSync('/app/node_modules/.bin/prisma', args, {
  env: { ...process.env, DATABASE_URL: url },
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const output = `${result.stdout || ''}${result.stderr || ''}`;
process.stdout.write(output);
if (result.error) fail(`could not run Prisma (${result.error.code || 'unknown error'})`);
if (result.status === 0) process.exit(0);
if (command === 'status') {
  // Only "the database is simply behind" counts as pending. A failed migration,
  // a migration the release does not contain, or no connection is a problem.
  const pending = /have not yet been applied/i.test(output);
  const problem = /have failed|not found locally|are different|P\d{4}|Error:/i.test(output);
  if (pending && !problem) process.exit(10);
}
process.exit(1);
