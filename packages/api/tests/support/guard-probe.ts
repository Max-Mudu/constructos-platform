/**
 * Child-process probe for tests/test-database-guard.test.ts (not a test file).
 *
 *   tsx tests/support/guard-probe.ts setup   - loads the real jest setup file
 *     (tests/setup.ts), then the app's Prisma client, and runs a query, which is
 *     what every database test file does.
 *   tsx tests/support/guard-probe.ts global  - runs the real jest globalSetup.
 *   tsx tests/support/guard-probe.ts isolation - loads tests/setup.ts and the app
 *     environment, then prints which outside-service variable NAMES remain set.
 *
 * The test points it at an unreachable port, so even a broken guard cannot
 * reach a real database. "PROBE:" lines show how far it got.
 */
async function main(mode: string | undefined): Promise<void> {
  if (mode === 'setup') {
    require('../setup');
    console.log('PROBE: setup accepted the target; querying the database');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { prisma } = require('../../src/utils/prisma');
    try {
      await prisma.$queryRawUnsafe('select 1');
      console.log('PROBE: query succeeded');
    } finally {
      await prisma.$disconnect();
    }
    return;
  }
  if (mode === 'isolation') {
    require('../setup');
    // Loading the app environment applies the test-mode checks as well.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('../../src/utils/env');
    const { OUTSIDE_SERVICE_PREFIXES, SYNTHETIC_TEST_SETTINGS } = require('./test-environment');
    const outside = Object.keys(process.env).filter((k) =>
      (OUTSIDE_SERVICE_PREFIXES as readonly string[]).some((p) => k.toUpperCase().startsWith(p)));
    const synthetic = Object.keys(SYNTHETIC_TEST_SETTINGS).filter(
      (k) => process.env[k] === (SYNTHETIC_TEST_SETTINGS as Record<string, string>)[k]);
    console.log(`PROBE: isolation ${JSON.stringify({ outside, synthetic })}`);
    return;
  }
  if (mode === 'global') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const globalSetup = require('../global-setup').default as () => Promise<void>;
    await globalSetup();
    console.log('PROBE: globalSetup accepted the target');
    return;
  }
  throw new Error('usage: guard-probe.ts setup|global|isolation');
}

main(process.argv[2]).then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
