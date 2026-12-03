// Runs in the API image with the API's own DATABASE_URL, after the migration
// step and before the new release takes traffic. Fails when the database the
// API will use is missing a migration of this release, which is what happens
// when DATABASE_URL and MIGRATION_DATABASE_URL point at different databases.
// Read-only. Prints migration names, never connection details.
'use strict';
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');

const dir = path.join(__dirname, 'prisma', 'migrations');
const expected = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
const prisma = new PrismaClient({ log: [] });

prisma.$queryRawUnsafe('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')
  .then((rows) => {
    const applied = new Set(rows.map((r) => r.migration_name));
    const missing = expected.filter((name) => !applied.has(name));
    if (missing.length > 0) {
      console.error(`check-schema: the API's database is missing ${missing.length} migration(s): ${missing.join(', ')}`);
      return 1;
    }
    console.log(`check-schema: all ${expected.length} migrations are present in the API's database`);
    return 0;
  })
  .catch((err) => {
    // The message can contain the host name; the code is enough to act on.
    console.error(`check-schema: cannot read _prisma_migrations with the API's DATABASE_URL (${err.code || err.errorCode || err.name}). ` +
      'The API role needs to connect and to SELECT from "_prisma_migrations".');
    return 1;
  })
  .then(async (code) => { await prisma.$disconnect().catch(() => {}); process.exit(code); });
