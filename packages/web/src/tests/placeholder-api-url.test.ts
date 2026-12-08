/**
 * A production build stops while NEXT_PUBLIC_API_URL is a placeholder under
 * .invalid, so no build can be made with an address that must not be used.
 * packages/web/.env.production holds the real address of the web app.
 */
import fs from 'fs';
import path from 'path';
import { refusePlaceholderApiUrl } from '../../api-proxy-target';

const ENV_PRODUCTION = path.resolve(__dirname, '../../.env.production');

function committedValue(): string {
  const line = fs.readFileSync(ENV_PRODUCTION, 'utf8').split(/\r?\n/).find((l) => l.startsWith('NEXT_PUBLIC_API_URL='));
  return (line ?? '').slice('NEXT_PUBLIC_API_URL='.length).trim();
}

describe('refusePlaceholderApiUrl', () => {
  it('accepts the committed .env.production value in a production build', () => {
    expect(() => refusePlaceholderApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: committedValue() }))
      .not.toThrow();
  });

  it('refuses any host under .invalid in production', () => {
    for (const url of ['https://set-the-api-address.invalid', 'https://x.invalid/', 'https://invalid']) {
      expect(() => refusePlaceholderApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: url })).toThrow(/placeholder/);
    }
  });

  it('accepts a real address in production, and anything outside production', () => {
    expect(() => refusePlaceholderApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'https://app.example.com' })).not.toThrow();
    expect(() => refusePlaceholderApiUrl({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'http://localhost:3001' })).not.toThrow();
    expect(() => refusePlaceholderApiUrl({ NODE_ENV: 'development', NEXT_PUBLIC_API_URL: committedValue() })).not.toThrow();
    expect(() => refusePlaceholderApiUrl({ NODE_ENV: 'test', NEXT_PUBLIC_API_URL: committedValue() })).not.toThrow();
  });

  it('the committed value is the web app origin over https and the earlier address is gone', () => {
    const url = new URL(committedValue());
    expect([url.protocol, url.hostname.startsWith('app.'), url.hostname.endsWith('.invalid')]).toEqual(['https:', true, false]);
    expect(committedValue()).toBe(url.origin);
    expect(fs.readFileSync(ENV_PRODUCTION, 'utf8')).not.toMatch(/railway/i);
  });
});
