/**
 * Live-updates reconnect. The server closes a stream when the access token it
 * opened with expires. The provider never refreshes the session: it waits,
 * without sending the refused token again, until an ordinary request has put a
 * new token for the same user in the auth store.
 */
import { act, render } from '@testing-library/react';
import { SSEProvider } from '@/providers/SSEProvider';
import { useAuthStore } from '@/store/auth.store';
import type { AuthUser } from '@/lib/types';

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

const ana = { id: 'ana' } as AuthUser;
const ben = { id: 'ben' } as AuthUser;
let probe: number | 'network-error';
let calls: string[];

const all = () => FakeEventSource.all;
const last = () => all()[all().length - 1];
const tokens = () => all().map((es) => new URL(es.url, 'http://x').searchParams.get('token'));
const advance = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const signIn = (user: AuthUser, token: string) => act(async () => { useAuthStore.getState().setAuth(user, token); });

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Math, 'random').mockReturnValue(0);
  FakeEventSource.all = [];
  calls = [];
  probe = 401;
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  (globalThis as Record<string, unknown>).fetch = jest.fn(async (url: string) => {
    calls.push(url);
    if (probe === 'network-error') throw new TypeError('Failed to fetch');
    return { ok: false, status: probe, json: async () => ({}) };
  });
  useAuthStore.getState().setAuth(ana, 'old');
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function openStream(): Promise<void> {
  render(<SSEProvider><div /></SSEProvider>);
  await advance(200);
  last().open();
}

/** The stream ends at token expiry and the server refuses the old token. */
async function expire(): Promise<void> {
  await act(async () => { last().drop(); });
  await advance(5_000);
  await act(async () => { last().reject(); });
  await advance(0);
}

it('an idle tab whose token expired: no refresh call, one attempt with the old token, then silence', async () => {
  await openStream();
  await expire();
  await advance(60 * 60 * 1000);
  expect(calls).toEqual(['/api/v1/events']);      // only the one token-less probe
  expect(tokens()).toEqual(['old', 'old']);       // the open stream and one attempt
  expect(useAuthStore.getState().user).toEqual(ana);
});

it('reconnects once when an ordinary request has obtained a new token for the same user', async () => {
  await openStream();
  await expire();
  await advance(60 * 60 * 1000);
  await signIn(ana, 'new');
  expect(tokens()).toEqual(['old', 'old', 'new']);
  last().open();
  await advance(60 * 60 * 1000);
  expect(all()).toHaveLength(3);
});

it('a new token arriving while the refused token is being checked is used', async () => {
  await openStream();
  await act(async () => { last().drop(); });
  await advance(5_000);
  await act(async () => { last().reject(); useAuthStore.getState().setAuth(ana, 'new'); });
  await advance(60_000);
  expect(tokens()).toEqual(['old', 'old', 'new']);
});

it('a new token does not disturb an open stream', async () => {
  await openStream();
  await signIn(ana, 'new');
  await advance(60_000);
  expect(tokens()).toEqual(['old']);
  expect(last().readyState).toBe(FakeEventSource.OPEN);
});

it('another user signing in closes the open stream for good', async () => {
  await openStream();
  await signIn(ben, 'ben-1');
  expect(last().readyState).toBe(FakeEventSource.CLOSED);
  await signIn(ben, 'ben-2');
  await signIn(ana, 'ana-2');
  await advance(60 * 60 * 1000);
  expect(tokens()).toEqual(['old']);
});

it('another user signing in while disconnected opens nothing', async () => {
  await openStream();
  await expire();
  await signIn(ben, 'ben-1');
  await advance(60 * 60 * 1000);
  expect(tokens()).toEqual(['old', 'old']);
});

it('another user signing in before the first connection opens nothing', async () => {
  render(<SSEProvider><div /></SSEProvider>);
  await signIn(ben, 'ben-1');
  await advance(60_000);
  expect(all()).toHaveLength(0);
});

it('signing out closes the stream', async () => {
  await openStream();
  await act(async () => { useAuthStore.getState().clearAuth(); });
  await advance(60_000);
  expect(last().readyState).toBe(FakeEventSource.CLOSED);
  expect(all()).toHaveLength(1);
});

it.each([429, 503, 'network-error'] as const)('%s: waits longer each time, never refreshes, stops after 10 retries', async (answer) => {
  probe = answer;
  render(<SSEProvider><div /></SSEProvider>);
  await advance(200);
  const gaps: number[] = [];
  for (let i = 0; i < 10; i++) {
    const before = all().length;
    const t0 = Date.now();
    await act(async () => { last().reject(); });
    while (all().length === before) await advance(5_000);
    gaps.push(Math.round((Date.now() - t0) / 1000));
  }
  expect(gaps).toEqual([5, 10, 20, 40, 60, 60, 60, 60, 60, 60]);
  await act(async () => { last().reject(); });
  await advance(60 * 60 * 1000);
  expect(all()).toHaveLength(11);
  expect(calls.filter((c) => c.includes('/auth/'))).toEqual([]);
});

it('stays off when live updates are switched off, even after a new token', async () => {
  probe = 404;
  await openStream();
  await expire();
  await signIn(ana, 'new');
  await advance(60 * 60 * 1000);
  expect(tokens()).toEqual(['old', 'old']);
});
