/**
 * The API ends a refresh token as soon as it hands out the next one, and a
 * refresh token used twice signs the user out everywhere. So an app that is
 * closed halfway through saving a new pair must already hold the new one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

/** The phone's secure storage. Once the app is closed, no write finishes. */
const phone = {
  items: new Map<string, string>(),
  writesBeforeClosing: Infinity,
  async setItemAsync(key: string, value: string): Promise<void> {
    if (phone.writesBeforeClosing-- <= 0) return new Promise(() => {});
    phone.items.set(key, value);
  },
  getItemAsync: async (key: string) => phone.items.get(key) ?? null,
  deleteItemAsync: async (key: string) => { phone.items.delete(key); },
};
Object.assign(globalThis, { phone });
const STORAGE = 'export const { setItemAsync, getItemAsync, deleteItemAsync } = globalThis.phone;';
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'expo-secure-store'
    ? { url: `data:text/javascript,${encodeURIComponent(STORAGE)}`, format: 'module', shortCircuit: true }
    : next(specifier, context)),
});

const { saveTokens, getAccessToken, getRefreshToken } = await import('../src/auth/secureStorage.ts');

async function renewSession(writesBeforeClosing: number): Promise<void> {
  phone.writesBeforeClosing = Infinity;
  await saveTokens('old access', 'old refresh');
  phone.writesBeforeClosing = writesBeforeClosing;
  void saveTokens('new access', 'new refresh');
  await new Promise((resolve) => setImmediate(resolve));
}

test('an app closed halfway through saving a renewed session keeps the new refresh token', async () => {
  await renewSession(1);
  assert.equal(await getRefreshToken(), 'new refresh');
});

test('a renewed session is saved completely', async () => {
  await renewSession(2);
  assert.equal(await getAccessToken(), 'new access');
  assert.equal(await getRefreshToken(), 'new refresh');
});
