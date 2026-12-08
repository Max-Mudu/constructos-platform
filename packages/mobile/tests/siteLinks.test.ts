/**
 * The privacy policy link (login screen and Profile) and "Forgot password?"
 * (login screen): where they lead for a given build value
 * (src/utils/siteLinks.ts), and that the screens read the build values in the
 * form Expo inlines into the app. Run with `npm test` in packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { forgotPasswordUrl, linkFromBuildValue, privacyPolicyUrl } from '../src/utils/siteLinks.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('link targets', () => {
  test('the privacy policy link opens the configured address', () => {
    assert.equal(privacyPolicyUrl('https://app.example.org/privacy.html'), 'https://app.example.org/privacy.html');
    assert.equal(privacyPolicyUrl(' https://app.example.org/privacy.html '), 'https://app.example.org/privacy.html');
  });

  test('"Forgot password?" opens the web app\'s reset page, with or without a trailing slash', () => {
    assert.equal(forgotPasswordUrl('https://app.example.org'), 'https://app.example.org/forgot-password');
    assert.equal(forgotPasswordUrl('https://app.example.org/'), 'https://app.example.org/forgot-password');
    // A development build may point at a local web app.
    assert.equal(forgotPasswordUrl('http://localhost:3000'), 'http://localhost:3000/forgot-password');
  });

  test('no link without a usable address (never "undefined/forgot-password")', () => {
    for (const raw of [undefined, '', '   ', 'undefined', 'app.example.org', 'javascript:alert(1)', 'ftp://app.example.org', 'https://']) {
      assert.equal(linkFromBuildValue(raw), null, String(raw));
      assert.equal(privacyPolicyUrl(raw), null, String(raw));
      assert.equal(forgotPasswordUrl(raw), null, String(raw));
    }
  });
});

describe('screens', () => {
  test('the login screen offers "Privacy policy" and "Forgot password?" from the build values', () => {
    const login = source('app/login.tsx');
    assert.match(login, /privacyPolicyUrl\(process\.env\.EXPO_PUBLIC_PRIVACY_URL\)/);
    assert.match(login, /forgotPasswordUrl\(process\.env\.EXPO_PUBLIC_WEB_URL\)/);
    assert.match(login, />Privacy policy</);
    assert.match(login, /Linking\.openURL\(url\)/);
  });

  test('Profile offers "Privacy policy" from the build value', () => {
    const profile = source('app/(tabs)/profile.tsx');
    assert.match(profile, /privacyPolicyUrl\(process\.env\.EXPO_PUBLIC_PRIVACY_URL\)/);
    assert.match(profile, />Privacy policy</);
    assert.match(profile, /Linking\.openURL\(PRIVACY_URL\)/);
  });
});
