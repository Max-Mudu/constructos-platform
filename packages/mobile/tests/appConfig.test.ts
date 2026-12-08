/**
 * App configuration that must not change unnoticed: app.json as Expo reads
 * it, through app.config.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const requireCjs = createRequire(import.meta.url);

/** The config Expo builds from app.json (a build that is not the production profile). */
function expoConfig(): { android?: { allowBackup?: unknown } } {
  const { expo } = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8')) as { expo: object };
  const dynamic = requireCjs(path.join(ROOT, 'app.config.js')) as (ctx: { config: object }) => object;
  return dynamic({ config: expo });
}

test('[app-config] Android cloud backup takes no app data: android.allowBackup is false', () => {
  // Expo writes it to the manifest as android:allowBackup="false". Without it
  // Android's default is true.
  assert.equal(expoConfig().android?.allowBackup, false);
});
