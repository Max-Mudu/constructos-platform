#!/usr/bin/env node
// Checks the API address a store build will embed, read from eas.json
// (build.production.env.EXPO_PUBLIC_API_URL), the one place it is set for
// both the EAS route and .github/workflows/android-release.yml.
//
// Usage: node check-api-url.js        prints the address; exit 1 if unusable
//        node check-api-url.js <url>  checks the given address instead
//
// Refused: the placeholder (the same rule as app.config.js), anything that is
// not https, a bare IP address, localhost, reserved test domains, credentials,
// a query or fragment, and a path other than /api/v1.
'use strict';
const fs = require('fs');
const path = require('path');
const { refusePlaceholderApiUrl } = require('../app.config.js');

const RESERVED_SUFFIXES = ['.localhost', '.local', '.test', '.example', '.invalid', '.internal'];
const RESERVED_HOSTS = new Set(['localhost', 'example.com', 'example.net', 'example.org']);

function checkStoreApiUrl(raw) {
  refusePlaceholderApiUrl({ EAS_BUILD_PROFILE: 'production', EXPO_PUBLIC_API_URL: raw });
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  const problems = [];
  if (url.protocol !== 'https:') problems.push('it must start with https://');
  if (host.includes(':') || /^[0-9.]+$/.test(host)) problems.push('it must use a host name, not an IP address');
  if ([...RESERVED_HOSTS].some((h) => host === h || host.endsWith(`.${h}`)) || RESERVED_SUFFIXES.some((s) => host.endsWith(s))) {
    problems.push(`${host} is a local or reserved name`);
  }
  if (url.username || url.password) problems.push('it must not contain credentials');
  if (url.search || url.hash) problems.push('it must not contain a query or fragment');
  if (url.pathname.replace(/\/+$/, '') !== '/api/v1') problems.push('its path must be /api/v1');
  if (problems.length) throw new Error(`EXPO_PUBLIC_API_URL is not usable for a store build: ${problems.join('; ')}.`);
  return raw.replace(/\/+$/, '');
}

function productionUrlFromEasJson(file = path.join(__dirname, '..', 'eas.json')) {
  const eas = JSON.parse(fs.readFileSync(file, 'utf8'));
  return eas?.build?.production?.env?.EXPO_PUBLIC_API_URL ?? '';
}

if (require.main === module) {
  try {
    const raw = process.argv[2] ?? productionUrlFromEasJson();
    process.stdout.write(`${checkStoreApiUrl(raw)}\n`);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

module.exports = { checkStoreApiUrl, productionUrlFromEasJson };
