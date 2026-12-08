/**
 * Push notifications stay off unless the build sets EXPO_PUBLIC_PUSH_ENABLED
 * to exactly "true" (src/utils/pushCore.ts, wired in src/utils/push.ts and
 * called at sign-in by app/login.tsx, at startup by app/_layout.tsx and at
 * log-out by app/(tabs)/profile.tsx). Run with `npm test` in packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPushEnabled, lookupPushToken, registerPush, type PushSteps } from '../src/utils/pushCore.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

/** Device steps that record each call; the permission answers are given per test. */
function fakeSteps(opts: { available?: boolean; status?: string; afterPrompt?: string } = {}) {
  const calls: string[] = [];
  const steps: PushSteps = {
    available: () => { calls.push('available'); return opts.available ?? true; },
    ensureChannel: async () => { calls.push('channel'); },
    permissionStatus: async () => { calls.push('status'); return opts.status ?? 'undetermined'; },
    requestPermission: async () => { calls.push('prompt'); return opts.afterPrompt ?? 'granted'; },
    token: async () => { calls.push('token'); return 'ExponentPushToken[test]'; },
  };
  return { steps, calls };
}

describe('the build flag', () => {
  test('only the exact value "true" turns push on', () => {
    assert.equal(isPushEnabled('true'), true);
    for (const value of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', 'on', ' true', 'true ', '"true"']) {
      assert.equal(isPushEnabled(value), false, `value ${JSON.stringify(value)}`);
    }
  });
});

describe('push off (flag unset or not "true")', () => {
  test('sign-in and startup registration: no channel, no permission prompt, no token request', async () => {
    for (const status of ['undetermined', 'granted', 'denied']) {
      const { steps, calls } = fakeSteps({ status });
      assert.equal(await registerPush(isPushEnabled(undefined), steps), null);
      assert.deepEqual(calls, [], `permission ${status}`);
    }
  });

  test('the log-out token lookup returns null without asking the device', async () => {
    const { steps, calls } = fakeSteps({ status: 'granted' });
    assert.equal(await lookupPushToken(isPushEnabled('false'), steps), null);
    assert.deepEqual(calls, []);
  });
});

describe('push on (flag "true")', () => {
  const on = isPushEnabled('true');

  test('undecided permission: channel, then the prompt, then the token', async () => {
    const { steps, calls } = fakeSteps({ status: 'undetermined', afterPrompt: 'granted' });
    assert.equal(await registerPush(on, steps), 'ExponentPushToken[test]');
    assert.deepEqual(calls, ['available', 'channel', 'status', 'prompt', 'token']);
  });

  test('permission already granted: no prompt', async () => {
    const { steps, calls } = fakeSteps({ status: 'granted' });
    assert.equal(await registerPush(on, steps), 'ExponentPushToken[test]');
    assert.deepEqual(calls, ['available', 'channel', 'status', 'token']);
  });

  test('permission refused at the prompt: no token', async () => {
    const { steps, calls } = fakeSteps({ status: 'undetermined', afterPrompt: 'denied' });
    assert.equal(await registerPush(on, steps), null);
    assert.deepEqual(calls, ['available', 'channel', 'status', 'prompt']);
  });

  test('simulator, emulator or Expo Go on Android: nothing is asked', async () => {
    const { steps, calls } = fakeSteps({ available: false });
    assert.equal(await registerPush(on, steps), null);
    assert.equal(await lookupPushToken(on, steps), null);
    assert.deepEqual(calls, ['available', 'available']);
  });

  test('the log-out token lookup returns the token without prompting', async () => {
    const { steps, calls } = fakeSteps({ status: 'undetermined' });
    assert.equal(await lookupPushToken(on, steps), 'ExponentPushToken[test]');
    assert.deepEqual(calls, ['available', 'token']);
  });
});

describe('wiring', () => {
  const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  test('push.ts reads the flag directly from process.env, so the build can inline it', () => {
    assert.match(read('src/utils/push.ts'), /isPushEnabled\(process\.env\.EXPO_PUBLIC_PUSH_ENABLED\)/);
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

  test('no EAS build profile sets EXPO_PUBLIC_PUSH_ENABLED, so store builds have push off', () => {
    const eas = JSON.parse(read('eas.json')) as { build: Record<string, { env?: Record<string, string> }> };
    assert.ok(eas.build.production, 'eas.json has a production profile');
    for (const [name, profile] of Object.entries(eas.build)) {
      assert.equal(profile.env?.EXPO_PUBLIC_PUSH_ENABLED, undefined, `profile ${name}`);
    }
  });
});
