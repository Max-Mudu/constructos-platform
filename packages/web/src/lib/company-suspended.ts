/**
 * A company whose access is suspended: the API answers its users' sign-in,
 * token refresh and requests with 403 and this code. The web app then ends
 * the session as signing out does (signOutSuspendedSession) and the sign-in
 * page says why.
 */
export const COMPANY_SUSPENDED = 'COMPANY_SUSPENDED';

/** What the user is told, on the sign-in page and wherever such a request failed. */
export const COMPANY_SUSPENDED_MESSAGE =
  "Your company's access is suspended. Contact your company administrator or ConstructOS support.";

/** True for the API's answer to a request of a suspended company's user. */
export function isCompanySuspended(status: number, code: unknown): boolean {
  return status === 403 && code === COMPANY_SUSPENDED;
}

/** The sign-out route, as authApi.logout calls it (lib/api.ts). */
const LOGOUT_PATH = '/api/v1/auth/logout';

/**
 * Asks the server to end the session the tab held, as signing out does: the
 * access token and the refresh cookie are sent, so the server revokes that
 * refresh token and clears the cookie. Called once, by the auth store when
 * it ends the session (suspendSession). Sent with fetch directly, never
 * through the API client: its answer starts no token refresh and no second
 * sign-out. Best effort: whatever the answer, also none, the promise
 * resolves and nothing else happens.
 */
export function signOutSuspendedSession(accessToken: string): Promise<void> {
  try {
    return fetch(LOGOUT_PATH, {
      method:      'POST',
      headers:     { Authorization: `Bearer ${accessToken}` },
      credentials: 'include',
      // Still sent if the page is closed right after.
      keepalive:   true,
    }).then(() => undefined, () => undefined);
  } catch {
    // No fetch at all (or it threw before sending): nothing more to do.
    return Promise.resolve();
  }
}
