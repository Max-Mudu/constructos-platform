/**
 * No light frame between the splash screen and the first screen
 * (app/_layout.tsx). While the session is restored at start-up, the root
 * stack shows an empty screen; React Navigation's default theme paints it
 * light grey (rgb 242, 242, 242) unless the stack gives its screens a
 * background. Run with `npm test` in packages/mobile.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const layout = source('app/_layout.tsx');
const background = /const SCREEN_BACKGROUND = '([^']+)';/.exec(layout)?.[1];

test('the root stack paints its screens with SCREEN_BACKGROUND and keeps its headers hidden', () => {
  assert.ok(background, 'app/_layout.tsx defines SCREEN_BACKGROUND');
  assert.match(
    layout,
    /<Stack screenOptions=\{\{ headerShown: false, contentStyle: \{ backgroundColor: SCREEN_BACKGROUND \} \}\} \/>/,
  );
});

test('that background is the splash screen colour, so the splash hands over to the same navy', () => {
  const app = JSON.parse(source('app.json')) as { expo: { plugins: unknown[] } };
  const splash = app.expo.plugins.find(
    (p): p is [string, { backgroundColor: string }] => Array.isArray(p) && p[0] === 'expo-splash-screen',
  );
  assert.ok(splash, 'app.json configures expo-splash-screen');
  assert.equal(background?.toLowerCase(), splash[1].backgroundColor.toLowerCase());
});

test("that background is also the screens' own background", () => {
  assert.match(source('src/components/Screen.tsx'), new RegExp(`safe:\\s*\\{ flex: 1, backgroundColor: '${background}' \\}`));
});
