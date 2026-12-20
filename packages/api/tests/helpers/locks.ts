import { Prisma } from '@prisma/client';
import { prisma } from '../../src/utils/prisma';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How many transactions on the test database wait for a row that another one holds. */
async function waiting(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE a.datname = current_database() AND l.granted = false AND l.locktype IN ('transactionid', 'tuple')`;
  return row?.n ?? 0;
}

/**
 * Makes changes that happen at the same moment certain instead of likely:
 * `hold` locks rows that each change needs at its end; the changes start, and
 * when all of them wait for a row, the held ones are released. A change that
 * checks something without locking it has then done so before any other ended.
 */
export async function atTheSameMoment<T>(
  hold: (tx: Prisma.TransactionClient) => Promise<unknown>, changes: Array<() => Promise<T>>,
): Promise<Array<PromiseSettledResult<T>>> {
  // Open connections first, so that the changes do not queue for one.
  await Promise.all(Array.from({ length: changes.length + 2 }, () => prisma.$queryRaw`SELECT 1`));
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held!: () => void;
  const isHeld = new Promise<void>((resolve) => { held = resolve; });
  const holder = prisma.$transaction(async (tx) => { await hold(tx); held(); await released; }, { timeout: 30_000, maxWait: 10_000 });
  await Promise.race([isHeld, holder]);
  const results = Promise.allSettled(changes.map((change) => change()));
  try {
    const end = Date.now() + 8_000;
    while (await waiting() < changes.length) {
      if (Date.now() > end) throw new Error(`fewer than ${changes.length} changes are waiting`);
      await sleep(10);
    }
  } finally {
    release();
    await holder;
  }
  return results;
}
