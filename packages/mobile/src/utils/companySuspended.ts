/**
 * A company whose access is suspended: the API answers its users' sign-in,
 * token refresh and requests with 403 and this code. Plain TypeScript with no
 * React Native import, so it is unit-tested in Node
 * (tests/companySuspended.test.ts). The offline queue keeps an entry refused
 * this way pending, like after a 401 (offlineQueueCore.ts).
 */
export const COMPANY_SUSPENDED = 'COMPANY_SUSPENDED';

/** What the user is told; the same wording as in the web app. */
export const COMPANY_SUSPENDED_MESSAGE =
  "Your company's access is suspended. Contact your company administrator or ConstructOS support.";

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

/** The HTTP answer an axios-shaped error carries, or null when there was none. */
function responseOf(err: unknown): Record<string, unknown> | null {
  return asRecord(asRecord(err)?.['response']);
}

/** True for an axios-shaped error carrying the API's answer to a suspended company's request. */
export function isCompanySuspendedError(err: unknown): boolean {
  const response = responseOf(err);
  return response?.['status'] === 403 && asRecord(response['data'])?.['code'] === COMPANY_SUSPENDED;
}

/**
 * What the sign-in screen says when signing in failed. configError: the
 * build has no usable server address (shown as is). devApiUrl: added to the
 * no-connection message in development builds only.
 */
export function signInFailureMessage(err: unknown, configError: string | null, devApiUrl: string | null): string {
  if (configError) return configError;
  const response = responseOf(err);
  if (!response) {
    return `Cannot reach the server. Check your connection and try again.${devApiUrl ? `\n\nAPI: ${devApiUrl}` : ''}`;
  }
  if (isCompanySuspendedError(err)) return COMPANY_SUSPENDED_MESSAGE;
  const error = asRecord(response['data'])?.['error'];
  return typeof error === 'string' ? error : 'Login failed. Please check your credentials.';
}

/**
 * What the live-update connection does after it failed: stop until the next
 * sign-in, stop until the app returns to the foreground, refresh the access
 * token and reconnect, or reconnect with back-off.
 */
export type LiveUpdateRetry = 'stop' | 'stop_until_foreground' | 'refresh_then_retry' | 'retry';

/** The code in the API's answer text (JSON), also when the text was cut short; null without one. */
function answerCode(text: string | null | undefined): string | null {
  if (!text) return null;
  try {
    const code = asRecord(JSON.parse(text))?.['code'];
    return typeof code === 'string' ? code : null;
  } catch {
    return /"code"\s*:\s*"([A-Z_]+)"/.exec(text)?.[1] ?? null;
  }
}

/**
 * By the HTTP status of the failed live-update connection (0 when there was
 * no answer) and the text of its answer. 404: live updates are switched off
 * on the server; the connection stops until the next sign-in. 403
 * COMPANY_SUSPENDED: the company's access is suspended; it stops until the
 * app returns to the foreground, when it tries once more (the company may
 * have been reactivated meanwhile). Retrying either at once would only keep
 * sending the token in the URL. 401: the access token expired; refresh it,
 * then reconnect. Anything else, another 403 included: reconnect with
 * back-off.
 */
export function liveUpdateRetry(httpStatus: number, answerText?: string | null): LiveUpdateRetry {
  if (httpStatus === 404) return 'stop';
  if (httpStatus === 403 && answerCode(answerText) === COMPANY_SUSPENDED) return 'stop_until_foreground';
  if (httpStatus === 401) return 'refresh_then_retry';
  return 'retry';
}
