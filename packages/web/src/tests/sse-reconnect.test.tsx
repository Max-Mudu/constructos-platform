/**
 * Live-updates reconnect. The server closes a stream when the access token it
 * opened with expires. The provider gets a fresh token through the shared
 * refresh before reconnecting, waits longer after each failure, and never
 * signs the user out because a refresh could not be made.
 */
import { act, render } from '@testing-library/react';
import { SSEProvider } from '@/providers/SSEProvider';
import { configureApiClient } from '@/lib/api';

let token: string | null = 'old';
jest.mock('@/store/auth.store', () => ({ getAccessToken: () => token }));

class FakeEventSource {
  static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = 0;
  onerror: (() => void) | null = null;
  listeners = new Map<string, (e: unknown) => void>();
  constructor(public url: string) { FakeEventSource.all.push(this); }
  addEventListener(type: string, fn: (e: unknown) => void) { this.listeners.set(type, fn); }
  close() { this.readyState = 2; }
  open() { this.readyState = 1; this.listeners.get('connected')?.({}); }
  /** The server refused the connection (non-200). */
  reject() { this.readyState = 2; this.onerror?.(); }
  /** An open stream ended; the browser would reconnect. */
  drop() { this.readyState = 0; this.onerror?.(); }
}

type Reply = { status: number; body?: unknown } | 'network-error';
let refreshReply: Reply;
let probeReply: Reply;
let calls: string[];
const onUnauthorized = jest.fn();

const last = () => FakeEventSource.all[FakeEventSource.all.length - 1];
const tokenOf = (es: FakeEventSource) => new URL(es.url, 'http://x').searchParams.get('token');
const advance = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const refreshes = () => calls.filter((c) => c.endsWith('/auth/refresh')).length;

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Math, 'random').mockReturnValue(0);
  token = 'old';
  calls = [];
  FakeEventSource.all = [];
  onUnauthorized.mockReset();
  refreshReply = { status: 200, body: { user: { id: 'u' }, accessToken: 'new' } };
  probeReply = { status: 401 };
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  (globalThis as Record<string, unknown>).fetch = jest.fn(async (url: string) => {
    calls.push(url);
    const r = url.endsWith('/auth/refresh') ? refreshReply : probeReply;
    if (r === 'network-error') throw new TypeError('Failed to fetch');
    return { ok: r.status === 200, status: r.status, json: async () => r.body ?? {} };
  });
  configureApiClient(() => token, onUnauthorized, (_user, t) => { token = t; });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function openThenExpire(): Promise<void> {
  render(<SSEProvider><div /></SSEProvider>);
  await advance(200);
  last().open();
  await act(async () => { last().drop(); });
  await advance(5_000);                          // first retry still has the old token
  await act(async () => { last().reject(); });   // the server refuses it
  await advance(0);
}

it('an expired token is refreshed once and the stream reopens with the new one', async () => {
  await openThenExpire();
  await advance(60_000);
  expect(refreshes()).toBe(1);
  expect(tokenOf(last())).toBe('new');
  last().open();
  const opened = FakeEventSource.all.length;
  await advance(600_000);
  expect(FakeEventSource.all).toHaveLength(opened);
  expect(onUnauthorized).not.toHaveBeenCalled();
});

it.each<[string, Reply]>([
  ['429', { status: 429 }],
  ['503', { status: 503 }],
  ['a network error', 'network-error'],
])('refresh answered with %s: no sign-out, and it recovers later', async (_name, reply) => {
  refreshReply = reply;
  await openThenExpire();
  expect(refreshes()).toBe(1);
  expect(onUnauthorized).not.toHaveBeenCalled();
  expect(token).toBe('old');

  refreshReply = { status: 200, body: { user: { id: 'u' }, accessToken: 'new' } };
  await advance(60_000);
  if (tokenOf(last()) !== 'new') {
    await act(async () => { last().reject(); });
    await advance(60_000);
  }
  expect(tokenOf(last())).toBe('new');
  expect(onUnauthorized).not.toHaveBeenCalled();
});

it('does not ask for a refresh when the server is limiting requests', async () => {
  probeReply = { status: 429 };
  await openThenExpire();
  expect(refreshes()).toBe(0);
});

it('uses a token another call already refreshed instead of refreshing again', async () => {
  render(<SSEProvider><div /></SSEProvider>);
  await advance(200);
  token = 'newer';
  await act(async () => { last().reject(); });
  await advance(60_000);
  expect(refreshes()).toBe(0);
  expect(tokenOf(last())).toBe('newer');
});

it('a connection refused again after a refresh does not refresh repeatedly, and waits longer each time', async () => {
  render(<SSEProvider><div /></SSEProvider>);
  await advance(200);
  const gaps: number[] = [];
  for (let i = 0; i < 4; i++) {
    const before = FakeEventSource.all.length;
    const t0 = Date.now();
    await act(async () => { last().reject(); });
    while (FakeEventSource.all.length === before) await advance(1_000);
    gaps.push(Date.now() - t0);
  }
  expect(refreshes()).toBe(1);
  expect(gaps[1]).toBeGreaterThan(gaps[0]);
  expect(gaps[2]).toBeGreaterThan(gaps[1]);
  expect(gaps[3]).toBeGreaterThan(gaps[2]);
});

it('stops for good when live updates are switched off', async () => {
  probeReply = { status: 404 };
  await openThenExpire();
  const n = FakeEventSource.all.length;
  await advance(600_000);
  expect(refreshes()).toBe(0);
  expect(FakeEventSource.all).toHaveLength(n);
});
