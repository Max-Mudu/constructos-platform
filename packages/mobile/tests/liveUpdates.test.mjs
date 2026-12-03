/**
 * Live-updates provider (src/providers/SSEProvider.tsx), run by Node's own test
 * runner: node --test tests/liveUpdates.test.mjs (in packages/mobile).
 *
 * The real provider and the real react-native-sse run over a fake
 * XMLHttpRequest, a minimal stand-in for React's hooks, a fake auth store,
 * fake token storage and a fake API client. The fake client's get() behaves
 * like the real one: a 401 makes it refresh the session, so any request the
 * provider makes by itself shows up as a refresh.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const here = path.dirname(fileURLToPath(import.meta.url));

/** Compiles a TS/TSX/ESM file to CommonJS and evaluates it with `modules`. */
function load(file, modules) {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file.replace(/\.js$/, '.ts'),
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  const module = { exports: {} };
  const req = (id) => {
    if (!(id in modules)) throw new Error(`unexpected import: ${id}`);
    return modules[id];
  };
  compileFunction(outputText, ['module', 'exports', 'require'], { filename: file })(module, module.exports, req);
  return module.exports;
}

const jwt = (sub, n) => `h.${Buffer.from(JSON.stringify({ sub, n })).toString('base64url')}.s`;

// ─── Fakes ───────────────────────────────────────────────────────────────────

let xhrs;
class FakeXHR {
  static LOADING = 3; static DONE = 4;
  readyState = 0; status = 0; responseText = ''; aborted = false;
  open(_method, url) { this.url = url; }
  setRequestHeader() {}
  send() { xhrs.push(this); }
  abort() { this.aborted = true; }
  step(readyState, status, body) {
    this.readyState = readyState; this.status = status; this.responseText = body;
    this.onreadystatechange();
  }
  /** 200 and the first event. */
  accept() { this.step(3, 200, 'event: connected\ndata: {}\n\n'); }
  /** The server ends the stream normally. */
  end() { this.step(4, 200, this.responseText); }
  /** A refused connection, reported only when complete. */
  refuse(status) { this.step(4, status, '{}'); }
  networkError() { this.readyState = 4; this.status = 0; this.onerror(); }
}

let store, storedToken, refreshes, interceptors, slots, cursor, pendingEffects, Provider;

const react = {
  createContext: () => ({ Provider: 'provider' }),
  useContext: () => undefined,
  createElement: () => null,
  useState: (initial) => {
    const i = cursor++;
    slots[i] ??= { value: initial };
    return [slots[i].value, (v) => { slots[i].value = v; }];
  },
  useRef: (initial) => { const i = cursor++; return (slots[i] ??= { current: initial }); },
  useCallback: (fn) => { const i = cursor++; return (slots[i] ??= { fn }).fn; },
  useEffect: (fn, deps) => {
    const i = cursor++;
    const slot = (slots[i] ??= { deps: null, cleanup: undefined });
    if (slot.deps && deps.every((d, k) => Object.is(d, slot.deps[k]))) return;
    pendingEffects.push(() => { slot.cleanup?.(); slot.deps = deps; slot.cleanup = fn(); });
  },
};

function render() {
  cursor = 0;
  pendingEffects = [];
  Provider({ children: null });
  pendingEffects.forEach((run) => run());
}
function unmount() { slots.forEach((s) => s?.cleanup?.()); }

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const advance = async (ms, step = 500) => {
  for (let t = 0; t < ms; t += step) { mock.timers.tick(Math.min(step, ms - t)); await settle(); }
};
const tokens = () => xhrs.map((x) => decodeURIComponent(x.url.split('token=')[1]));
const last = () => xhrs[xhrs.length - 1];

/** An ordinary request of the app completed; it may have obtained a new token. */
async function ordinaryRequest({ newToken, ok = true } = {}) {
  if (newToken) storedToken = newToken;
  for (const h of interceptors.filter(Boolean)) {
    if (ok) h.onOk?.({ status: 200 });
    else await Promise.resolve(h.onError?.({ response: { status: 403 } })).catch(() => {});
  }
  await settle();
}

const ANA1 = jwt('ana', 1);
const ANA2 = jwt('ana', 2);
const BEN1 = jwt('ben', 1);

beforeEach(async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.XMLHttpRequest = FakeXHR;
  xhrs = []; refreshes = 0; interceptors = []; slots = [];
  storedToken = ANA1;
  store = { user: { id: 'ana' } };
  const useAuthStore = Object.assign((selector) => selector(store), { getState: () => store });
  const apiClient = {
    get: async () => { refreshes += 1; storedToken = jwt('ana', 100 + refreshes); return { data: {} }; },
    interceptors: {
      response: {
        use: (onOk, onError) => interceptors.push({ onOk, onError }) - 1,
        eject: (id) => { interceptors[id] = null; },
      },
    },
  };
  const sse = load(require.resolve('react-native-sse/src/EventSource.js'), {});
  ({ SSEProvider: Provider } = load(path.join(here, '../src/providers/SSEProvider.tsx'), {
    react: { ...react, __esModule: true, default: react },
    'react-native-sse': { __esModule: true, default: sse.default },
    '../auth/secureStorage': { getAccessToken: async () => storedToken },
    '../constants/api': { API_BASE_URL: 'http://api.test/api/v1' },
    '../store/auth.store': { useAuthStore },
    '../api/client': { apiClient },
  }));
});

afterEach(() => {
  unmount();
  mock.timers.reset();
});

async function openStream() {
  render();
  await settle();
  await advance(500);
  last().accept();
}

/** The server ends the stream at token expiry, then refuses the old token. */
async function expire() {
  last().end();
  await advance(5_000);
  last().refuse(401);
  await settle();
}

// ─── Tests ───────────────────────────────────────────────────────────────────

test('an idle app whose token expired: no refresh, one attempt with the old token, then silence', async () => {
  await openStream();
  await expire();
  await advance(60 * 60 * 1000, 5_000);
  assert.equal(refreshes, 0);
  assert.deepEqual(tokens(), [ANA1, ANA1]);
});

test('reconnects once when an ordinary request has obtained a new token for the same user', async () => {
  await openStream();
  await expire();
  await ordinaryRequest();                      // no new token: nothing to do
  await advance(60_000);
  assert.deepEqual(tokens(), [ANA1, ANA1]);

  await Promise.all([ordinaryRequest({ newToken: ANA2 }), ordinaryRequest()]);
  await advance(60_000);
  assert.deepEqual(tokens(), [ANA1, ANA1, ANA2]);
  assert.equal(refreshes, 0);
});

test('a failed ordinary request that obtained a new token counts too', async () => {
  await openStream();
  await expire();
  await ordinaryRequest({ newToken: ANA2, ok: false });
  await advance(1_000);
  assert.deepEqual(tokens(), [ANA1, ANA1, ANA2]);
});

test('a token already renewed when the old one is refused is used', async () => {
  await openStream();
  last().end();
  await advance(5_000);
  storedToken = ANA2;
  last().refuse(401);
  await settle();
  await advance(10_000);
  assert.deepEqual(tokens(), [ANA1, ANA1, ANA2]);
  assert.equal(refreshes, 0);
});

test('a token of another user is never used for this user\'s screen', async () => {
  await openStream();
  await expire();
  await ordinaryRequest({ newToken: BEN1 });
  await advance(60 * 60 * 1000, 5_000);
  assert.deepEqual(tokens(), [ANA1, ANA1]);
});

test('another user signing in closes the stream and opens one with their own token', async () => {
  await openStream();
  const anaStream = last();
  store = { user: { id: 'ben' } };
  storedToken = BEN1;
  render();
  await settle();
  await advance(60_000);
  assert.equal(anaStream.aborted, true);
  assert.deepEqual(tokens(), [ANA1, BEN1]);
});

test('signing out closes the stream and nothing reopens it', async () => {
  await openStream();
  const stream = last();
  store = { user: null };
  storedToken = null;
  render();
  await ordinaryRequest();
  await advance(60_000);
  assert.equal(stream.aborted, true);
  assert.equal(xhrs.length, 1);
});

for (const [name, fail] of [
  ['429', () => last().refuse(429)],
  ['503', () => last().refuse(503)],
  ['a network error', () => last().networkError()],
]) {
  test(`${name}: retries with a growing delay and never refreshes`, async () => {
    await openStream();
    last().end();
    await advance(5_000);
    const gaps = [];
    for (let i = 0; i < 4; i++) {
      const before = xhrs.length;
      fail();
      let waited = 0;
      while (xhrs.length === before && waited < 120_000) { await advance(500); waited += 500; }
      gaps.push(waited);
    }
    // 5, 10, 20, 40 s, plus the library's 500 ms before it connects.
    assert.deepEqual(gaps, [5_500, 10_500, 20_500, 40_500]);
    assert.equal(refreshes, 0);
  });
}

test('stays off when live updates are switched off', async () => {
  await openStream();
  last().end();
  await advance(5_000);
  last().refuse(404);
  await ordinaryRequest({ newToken: ANA2 });
  await advance(60 * 60 * 1000, 5_000);
  assert.deepEqual(tokens(), [ANA1, ANA1]);
});

test('leaves nothing registered on the API client after it unmounts', async () => {
  await openStream();
  unmount();
  assert.deepEqual(interceptors.filter(Boolean), []);
});
