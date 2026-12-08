/**
 * Push registration stays off unless the build sets EXPO_PUBLIC_PUSH_ENABLED
 * to exactly "true"; the log-out cleanup does not depend on it
 * (src/utils/pushCore.ts, wired in src/utils/push.ts; registration is called
 * at sign-in by app/login.tsx and at startup by app/_layout.tsx, the cleanup
 * at log-out by app/(tabs)/profile.tsx). Run with `npm test` in
 * packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  forgetPushToken, isPushEnabled, lookupPushToken, registerPush, type PushSteps,
} from '../src/utils/pushCore.ts';
import { withTimeout } from '../src/utils/withTimeout.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const TOKEN = 'ExponentPushToken[test]';

/** Device steps that record each call; the answers are given per test. */
function fakeSteps(opts: { available?: boolean; status?: string; afterPrompt?: string; token?: () => Promise<string> } = {}) {
  const calls: string[] = [];
  const steps: PushSteps = {
    available: () => { calls.push('available'); return opts.available ?? true; },
    ensureChannel: async () => { calls.push('channel'); },
    permissionStatus: async () => { calls.push('status'); return opts.status ?? 'undetermined'; },
    requestPermission: async () => { calls.push('prompt'); return opts.afterPrompt ?? 'granted'; },
    token: async () => { calls.push('token'); return opts.token ? opts.token() : TOKEN; },
  };
  return { steps, calls };
}

/** The log-out cleanup as profile.tsx runs it: the API call recorded, the lookup limited. */
async function logOutCleanup(steps: PushSteps, opts: { limitMs?: number; unregister?: (t: string) => Promise<void> } = {}) {
  const unregistered: string[] = [];
  await forgetPushToken(
    steps,
    opts.unregister ?? (async (t) => { unregistered.push(t); }),
    (lookup) => withTimeout(lookup, opts.limitMs ?? 5000),
  );
  return unregistered;
}

const OFF = isPushEnabled(undefined);
const ON = isPushEnabled('true');

describe('the build flag', () => {
  test('only the exact value "true" turns registration on', () => {
    assert.equal(ON, true);
    for (const value of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', 'on', ' true', 'true ', '"true"']) {
      assert.equal(isPushEnabled(value), false, `value ${JSON.stringify(value)}`);
    }
  });
});

describe('registration at sign-in and startup', () => {
  test('push off: no channel, no permission prompt, no token request', async () => {
    for (const status of ['undetermined', 'granted', 'denied']) {
      const { steps, calls } = fakeSteps({ status });
      assert.equal(await registerPush(OFF, steps), null);
      assert.deepEqual(calls, [], `permission ${status}`);
    }
  });

  test('push on, permission undecided: channel, then the prompt, then the token', async () => {
    const { steps, calls } = fakeSteps({ status: 'undetermined', afterPrompt: 'granted' });
    assert.equal(await registerPush(ON, steps), TOKEN);
    assert.deepEqual(calls, ['available', 'channel', 'status', 'prompt', 'token']);
  });

  test('push on, permission already granted: no prompt', async () => {
    const { steps, calls } = fakeSteps({ status: 'granted' });
    assert.equal(await registerPush(ON, steps), TOKEN);
    assert.deepEqual(calls, ['available', 'channel', 'status', 'token']);
  });

  test('push on, permission refused at the prompt: no token', async () => {
    const { steps, calls } = fakeSteps({ status: 'undetermined', afterPrompt: 'denied' });
    assert.equal(await registerPush(ON, steps), null);
    assert.deepEqual(calls, ['available', 'channel', 'status', 'prompt']);
  });

  test('push on, simulator, emulator or Expo Go on Android: nothing is asked', async () => {
    const { steps, calls } = fakeSteps({ available: false });
    assert.equal(await registerPush(ON, steps), null);
    assert.deepEqual(calls, ['available']);
  });
});

describe('cleanup at log-out (whatever the build flag)', () => {
  test('push off, permission already granted: looks up the token and unregisters it, without prompting', async () => {
    const { steps, calls } = fakeSteps({ status: 'granted' });
    assert.equal(await registerPush(OFF, steps), null);
    assert.deepEqual(await logOutCleanup(steps), [TOKEN]);
    assert.deepEqual(calls, ['available', 'status', 'token']);
  });

  test('push off, permission undetermined or denied: no token call, no API call, no prompt', async () => {
    for (const status of ['undetermined', 'denied']) {
      const { steps, calls } = fakeSteps({ status });
      assert.equal(await registerPush(OFF, steps), null);
      assert.deepEqual(await logOutCleanup(steps), [], `permission ${status}`);
      assert.deepEqual(calls, ['available', 'status'], `permission ${status}`);
    }
  });

  test('push on behaves the same: granted unregisters, otherwise nothing', async () => {
    assert.equal(ON, true);
    const granted = fakeSteps({ status: 'granted' });
    assert.deepEqual(await logOutCleanup(granted.steps), [TOKEN]);
    assert.deepEqual(granted.calls, ['available', 'status', 'token']);
    const undecided = fakeSteps({ status: 'undetermined' });
    assert.deepEqual(await logOutCleanup(undecided.steps), []);
    assert.deepEqual(undecided.calls, ['available', 'status']);
  });

  test('simulator, emulator or Expo Go on Android: nothing is asked', async () => {
    const { steps, calls } = fakeSteps({ available: false, status: 'granted' });
    assert.equal(await lookupPushToken(steps), null);
    assert.deepEqual(await logOutCleanup(steps), []);
    assert.deepEqual(calls, ['available', 'available']);
  });

  test('a lookup that does not answer in time is given up and log-out goes on', { timeout: 2000 }, async () => {
    const { steps } = fakeSteps({ status: 'granted', token: () => new Promise<string>(() => {}) });
    assert.deepEqual(await logOutCleanup(steps, { limitMs: 20 }), []);
  });

  test('a failing lookup or a failing API call does not stop log-out', async () => {
    const failingLookup = fakeSteps({ status: 'granted', token: async () => { throw new Error('no token'); } });
    assert.deepEqual(await logOutCleanup(failingLookup.steps), []);
    const { steps } = fakeSteps({ status: 'granted' });
    await assert.doesNotReject(logOutCleanup(steps, { unregister: async () => { throw new Error('offline'); } }));
  });
});

describe('wiring', () => {
  const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  test('push.ts reads the flag directly from process.env, so the build can inline it', () => {
    assert.match(read('src/utils/push.ts'), /isPushEnabled\(process\.env\.EXPO_PUBLIC_PUSH_ENABLED\)/);
  });

  test('in push.ts the flag gates registration only, not the log-out cleanup', () => {
    const uses = read('src/utils/push.ts').split(/\r?\n/).filter((line) => /\bPUSH_ENABLED\b/.test(line)).map((l) => l.trim());
    assert.deepEqual(uses, [
      'export const PUSH_ENABLED: boolean = isPushEnabled(process.env.EXPO_PUBLIC_PUSH_ENABLED);',
      'return registerPush(PUSH_ENABLED, deviceSteps);',
    ]);
    assert.match(read('app/(tabs)/profile.tsx'), /forgetPushTokenAtLogOut\(/);
  });

  test('only src/utils/push.ts asks for notification permission, creates a channel or requests a token', () => {
    const deviceCalls = /\b(requestPermissionsAsync|getPermissionsAsync|setNotificationChannelAsync|getExpoPushTokenAsync|getDevicePushTokenAsync)\b/;
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (/\.tsx?$/.test(entry.name) && deviceCalls.test(read(rel))) found.push(rel);
      }
    };
    walk('app');
    walk('src');
    assert.deepEqual(found, ['src/utils/push.ts']);
  });

  test('no EAS build profile sets EXPO_PUBLIC_PUSH_ENABLED, so store builds have registration off', () => {
    const eas = JSON.parse(read('eas.json')) as { build: Record<string, { env?: Record<string, string> }> };
    assert.ok(eas.build.production, 'eas.json has a production profile');
    for (const [name, profile] of Object.entries(eas.build)) {
      assert.equal(profile.env?.EXPO_PUBLIC_PUSH_ENABLED, undefined, `profile ${name}`);
    }
  });
});
