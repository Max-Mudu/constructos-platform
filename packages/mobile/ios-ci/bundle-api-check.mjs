// Which API addresses the built JS bundle names. This build may only talk to
// the API started on the runner: every "<origin>/api/v1" in the bundle must be
// on this machine, the expected one must be among them, and no host under
// .invalid (the placeholder the production build profile holds) may appear.
// Usage: node bundle-api-check.mjs <main.jsbundle> <expected API URL>
// Prints the addresses found; exits 1 on anything else.
import { readFileSync } from 'node:fs';

const [file, expected] = process.argv.slice(2);
if (!file || !expected) {
  console.error('usage: node bundle-api-check.mjs <main.jsbundle> <expected API URL>');
  process.exit(2);
}

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
const problems = [];

const want = expected.replace(/\/+$/, '');
if (!LOOPBACK.has(hostOf(want))) problems.push(`the expected API URL is not on this runner: ${want}`);

// The bundle is Hermes bytecode or plain JS; its strings are readable either way.
const text = readFileSync(file, 'latin1');
const apiUrls = [...new Set(text.match(/https?:\/\/[A-Za-z0-9.-]+(?::\d+)?\/api\/v1/g) ?? [])].sort();
const placeholders = [...new Set(text.match(/https?:\/\/[A-Za-z0-9.-]*\.invalid(?![A-Za-z0-9-])/gi) ?? [])].sort();

console.log(`API addresses in the JS bundle: ${apiUrls.join(', ') || 'none'}`);
for (const url of apiUrls) {
  if (!LOOPBACK.has(hostOf(url))) problems.push(`another API address: ${url}`);
}
for (const url of placeholders) problems.push(`a placeholder address: ${url}`);
if (!apiUrls.includes(want)) problems.push(`${want} is not in the bundle`);

if (problems.length > 0) {
  for (const p of problems) console.log(`::error::JS bundle: ${p}`);
  process.exit(1);
}
console.log(`Only this runner's API is named in the JS bundle: ${want}`);
