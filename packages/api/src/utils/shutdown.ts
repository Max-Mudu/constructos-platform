import type { FastifyInstance } from 'fastify';

/**
 * Graceful stop on SIGTERM / SIGINT (a deploy, `docker stop`, Ctrl+C).
 *
 * The server stops accepting connections, lets the requests in flight finish,
 * closes the database client and exits 0. If that takes longer than
 * SHUTDOWN_TIMEOUT_MS it exits 1 anyway, before the container runtime's own
 * limit (30 s in deploy/compose.yml) would kill the process. A second signal
 * exits at once.
 *
 * An open live-update stream (SSE_ENABLED) keeps its connection until the time
 * limit; live updates are off in production.
 */
export const SHUTDOWN_TIMEOUT_MS = 20_000;

export interface ShutdownOptions {
  timeoutMs:  number;
  disconnect: () => Promise<void>;
  exit:       (code: number) => void;
  log:        (message: string) => void;
}

export async function shutdown(app: FastifyInstance, signal: string, opts: ShutdownOptions): Promise<void> {
  opts.log(`${signal} received: no new connections, waiting up to ${opts.timeoutMs} ms for requests in flight`);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    opts.log('requests in flight did not finish in time: exiting');
    opts.exit(1);
  }, opts.timeoutMs);

  let code = 0;
  try {
    // Refuses new connections, answers 503 on kept-alive ones, closes idle
    // ones, and resolves when the requests in flight have been answered.
    await app.close();
  } catch {
    code = 1;
    opts.log('the server did not close cleanly');
  }
  try {
    await opts.disconnect();
  } catch {
    code = 1;
    opts.log('the database client did not close cleanly');
  }
  clearTimeout(timer);
  if (timedOut) return;
  opts.log(code === 0 ? 'stopped' : 'stopped with errors');
  opts.exit(code);
}

/** Calls shutdown() on the first SIGTERM or SIGINT; a second one exits at once. */
export function onShutdownSignals(
  app: FastifyInstance,
  opts: ShutdownOptions,
  proc: Pick<NodeJS.Process, 'on'> = process,
): void {
  let started = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    proc.on(signal, () => {
      if (started) {
        opts.log(`${signal} received again: exiting now`);
        opts.exit(1);
        return;
      }
      started = true;
      void shutdown(app, signal, opts);
    });
  }
}
