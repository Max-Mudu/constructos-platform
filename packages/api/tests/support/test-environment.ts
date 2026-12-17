/**
 * The environment every API test file runs with (applied by tests/setup.ts).
 *
 * Tests get fixed, synthetic secrets and a local storage configuration. Any
 * setting that could reach an outside service (object storage, e-mail, the AI
 * provider) is removed, whatever the shell or a local .env file holds, so a
 * test run can never use real credentials. Database variables are handled by
 * tests/support/test-database.ts and are not touched here.
 */

/** Variables removed before any test module loads: credentials for outside services. */
export const OUTSIDE_SERVICE_PREFIXES = ['S3_', 'AWS_', 'R2_', 'CLOUDFLARE_', 'SMTP_', 'ANTHROPIC_'] as const;

/** Fixed test values. None of them is a real secret. */
export const SYNTHETIC_TEST_SETTINGS: Readonly<Record<string, string>> = {
  NODE_ENV: 'test',
  JWT_SECRET: 'test-secret-that-is-long-enough-32chars!!',
  JWT_REFRESH_SECRET: 'test-refresh-secret-long-enough-32chars!',
  FILE_URL_SECRET: 'test-file-url-secret-not-real-0000000000',
  STORAGE_DRIVER: 'local',
  DAILY_REPORT_AI_PROVIDER: 'fake',
};

/** Other variables that are removed so their defaults apply. */
const CLEARED = [
  'DEV_PRINT_ACCOUNT_LINKS', 'DAILY_REPORT_AI_FAKE_DRAFT_FILE', 'ALLOW_LOCAL_STORAGE_IN_PRODUCTION',
  'DAILY_REPORT_AI_MODEL', 'DAILY_REPORT_AI_TIMEOUT_MS',
  'DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY', 'DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY',
  'DAILY_REPORT_AI_COMPANY_ALLOWLIST', 'DAILY_REPORT_AI_MONTHLY_BUDGET_USD', 'DAILY_REPORT_AI_ALERT_EMAIL',
];

export function applyTestEnvironment(target: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(target)) {
    if (OUTSIDE_SERVICE_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix))) delete target[name];
  }
  for (const name of CLEARED) delete target[name];
  Object.assign(target, SYNTHETIC_TEST_SETTINGS);
}
