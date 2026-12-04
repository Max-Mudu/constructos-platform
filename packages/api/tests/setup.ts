import path from 'path';
import { resolveTestDatabaseFromEnvironment, type TestDatabaseTarget } from './support/test-database';
import { applyTestEnvironment } from './support/test-environment';

const ENV_FILE = path.resolve(__dirname, '../.env');

// Validate the test database BEFORE anything can import Prisma. The tests
// delete every row, so a missing or unsafe target throws here: jest reports
// "Test suite failed to run" and no test touches a database. There is no
// fallback to DATABASE_URL. Rules: tests/support/test-database.ts.
let target: TestDatabaseTarget;
try {
  target = resolveTestDatabaseFromEnvironment({ envFile: ENV_FILE });
} catch (err) {
  delete process.env['DATABASE_URL'];
  throw err;
}

// Only the database settings come from packages/api/.env. Everything else is
// a fixed, synthetic test value, and settings that could reach an outside
// service (storage, e-mail, AI provider) are removed from the environment.
applyTestEnvironment(process.env);
process.env['DATABASE_URL'] = target.url;
