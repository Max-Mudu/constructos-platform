/**
 * Test mode (NODE_ENV=test) must never reach an outside service: object
 * storage, e-mail or the AI provider. These checks run when the environment is
 * loaded (src/utils/env.ts), so the API refuses to start in test mode with
 * such a configuration. Messages name variables only, never their values.
 * Nothing here applies to development or production.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** True when `raw` is an http(s) URL whose host is this machine. */
export function isLoopbackUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1'));
}

/** True when `raw` names this machine as a host (no scheme). */
export function isLoopbackHost(raw: string): boolean {
  return LOOPBACK_HOSTS.has(raw.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1'));
}

export interface TestModeConfig {
  storageDriver: string;
  s3Endpoint: string;
  smtpHost: string;
  aiProvider: string;
}

/** Reasons a test-mode configuration could reach an outside service. Empty = isolated. */
export function testModeIsolationErrors(cfg: TestModeConfig): string[] {
  const errors: string[] = [];
  if (cfg.storageDriver === 's3' && !isLoopbackUrl(cfg.s3Endpoint)) {
    errors.push(
      'STORAGE_DRIVER=s3 needs S3_ENDPOINT on this machine (localhost, 127.0.0.1 or ::1) in test mode; ' +
      'use STORAGE_DRIVER=local for tests.',
    );
  }
  if (cfg.smtpHost.trim() !== '' && !isLoopbackHost(cfg.smtpHost)) {
    errors.push('SMTP_HOST must be empty or this machine in test mode.');
  }
  if (cfg.aiProvider === 'anthropic') {
    errors.push('DAILY_REPORT_AI_PROVIDER=anthropic is not allowed in test mode; use fake or disabled.');
  }
  return errors;
}
