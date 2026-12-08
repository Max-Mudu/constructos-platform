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

// ── Production build values ───────────────────────────────────────────────────

type Env = Record<string, string | undefined>;
const guards = requireCjs(path.join(ROOT, 'app.config.js')) as {
  refusePlaceholderApiUrl: (env: Env) => void;
  refuseUnusableSiteUrls: (env: Env) => void;
};

/** build.production.env in the committed eas.json. */
function committedProductionEnv(): Env {
  const eas = JSON.parse(fs.readFileSync(path.join(ROOT, 'eas.json'), 'utf8')) as { build: { production: { env: Env } } };
  return eas.build.production.env;
}

const USABLE: Env = {
  EAS_BUILD_PROFILE: 'production',
  EXPO_PUBLIC_API_URL: 'https://api.example.org/api/v1',
  EXPO_PUBLIC_WEB_URL: 'https://app.example.org',
  EXPO_PUBLIC_PRIVACY_URL: 'https://app.example.org/privacy.html',
};

test('[app-config] eas.json gives the production build real https addresses, and the build accepts them', () => {
  const env = committedProductionEnv();
  for (const name of ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_WEB_URL', 'EXPO_PUBLIC_PRIVACY_URL']) {
    assert.match(String(env[name]), /^https:\/\/[^/]+/, `${name} in eas.json`);
    assert.doesNotMatch(String(env[name]), /^https:\/\/[^/]+\.invalid(\/|$)/, `${name} in eas.json`);
  }
  assert.match(String(env['EXPO_PUBLIC_API_URL']), /^https:\/\/api\.[^/]+\/api\/v1$/);
  assert.doesNotThrow(() => guards.refusePlaceholderApiUrl({ ...env, EAS_BUILD_PROFILE: 'production' }));
  assert.doesNotThrow(() => guards.refuseUnusableSiteUrls({ ...env, EAS_BUILD_PROFILE: 'production' }));
});

test('[app-config] a production build refuses a missing, non-https or placeholder site or privacy address', () => {
  for (const name of ['EXPO_PUBLIC_WEB_URL', 'EXPO_PUBLIC_PRIVACY_URL']) {
    for (const bad of [undefined, '', 'app.example.org', 'http://app.example.org/privacy.html',
      'https://set-the-site-address.invalid/privacy.html', 'https://invalid', 'ftp://app.example.org']) {
      assert.throws(() => guards.refuseUnusableSiteUrls({ ...USABLE, [name]: bad }), new RegExp(name), `${name}=${String(bad)}`);
    }
  }
});

test('[app-config] usable https addresses pass, and builds other than production are not checked', () => {
  assert.doesNotThrow(() => guards.refuseUnusableSiteUrls(USABLE));
  assert.doesNotThrow(() => guards.refusePlaceholderApiUrl(USABLE));
  for (const profile of [undefined, 'preview', 'development']) {
    assert.doesNotThrow(() => guards.refuseUnusableSiteUrls({ EAS_BUILD_PROFILE: profile }));
  }
});

test('[app-config] the config Expo reads applies both checks', () => {
  const { expo } = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8')) as { expo: object };
  const dynamic = requireCjs(path.join(ROOT, 'app.config.js')) as (ctx: { config: object }) => object;
  const saved = { ...process.env };
  try {
    Object.assign(process.env, USABLE);
    assert.doesNotThrow(() => dynamic({ config: expo }));
    process.env['EXPO_PUBLIC_PRIVACY_URL'] = 'https://set-the-site-address.invalid/privacy.html';
    assert.throws(() => dynamic({ config: expo }), /EXPO_PUBLIC_PRIVACY_URL/);
  } finally {
    for (const key of Object.keys(USABLE)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
