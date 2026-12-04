/**
 * Graceful shutdown (src/utils/shutdown.ts): a request in flight is answered,
 * new connections are refused, the database client is closed after the server,
 * and the process exits 0 — or 1 when the time limit runs out first.
 */
import http from 'http';
import { EventEmitter } from 'events';
import { AddressInfo } from 'net';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { shutdown, onShutdownSignals, ShutdownOptions } from '../src/utils/shutdown';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

async function appWithSlowRoute(delayMs: number, events: string[] = []): Promise<{ app: FastifyInstance; port: number }> {
  const app = await buildApp();
  // `answered` is recorded on the server, when the handler returns.
  app.get('/__slow', async () => { await sleep(delayMs); events.push('answered'); return { done: true }; });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, port: (app.server.address() as AddressInfo).port };
}

function recorder(timeoutMs: number) {
  const events: string[] = [];
  const opts: ShutdownOptions = {
    timeoutMs,
    disconnect: async () => { events.push('disconnect'); },
    exit: (code) => { events.push(`exit ${code}`); },
    log: () => {},
  };
  return { events, opts };
}

afterAll(async () => {
  await prisma.$disconnect();
});

describe('graceful shutdown', () => {
  it('answers the request in flight, refuses new connections, then closes the database client and exits 0', async () => {
    const { events, opts } = recorder(5_000);
    const { app, port } = await appWithSlowRoute(600, events);

    const inFlight = get(port, '/__slow');
    await sleep(150);
    const stopping = shutdown(app, 'SIGTERM', opts);
    await sleep(50);

    await expect(get(port, '/__slow')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    const answered = await inFlight;
    await stopping;

    expect(answered).toEqual({ status: 200, body: JSON.stringify({ done: true }) });
    expect(events).toEqual(['answered', 'disconnect', 'exit 0']);
  });

  it('exits 1 when requests in flight outlast the time limit', async () => {
    const { app, port } = await appWithSlowRoute(1_500);
    const { events, opts } = recorder(200);

    const inFlight = get(port, '/__slow').catch(() => null);
    await sleep(100);
    const started = Date.now();
    const stopping = shutdown(app, 'SIGTERM', opts);
    while (!events.includes('exit 1') && Date.now() - started < 1_000) await sleep(20);

    expect(events[0]).toBe('exit 1');
    expect(Date.now() - started).toBeLessThan(1_000);
    await inFlight;
    await stopping;
    expect(events).toEqual(['exit 1', 'disconnect']);
  });

  it('starts on the first SIGTERM or SIGINT and exits at once on a second signal', async () => {
    const proc = new EventEmitter();
    let closeCalls = 0;
    const app = { close: () => { closeCalls += 1; return new Promise<void>(() => {}); } } as unknown as FastifyInstance;
    const { events, opts } = recorder(60_000);
    onShutdownSignals(app, opts, proc as unknown as NodeJS.Process);

    proc.emit('SIGTERM');
    await sleep(10);
    expect(closeCalls).toBe(1);
    expect(events).toEqual([]);

    proc.emit('SIGINT');
    expect(events).toEqual(['exit 1']);
    expect(closeCalls).toBe(1);
  });
});
