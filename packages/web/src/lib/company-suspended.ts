/**
 * A company whose access is suspended: the API answers its users' sign-in,
 * token refresh and requests with 403 and this code. The web app then clears
 * the session as on sign-out and the sign-in page says why.
 */
export const COMPANY_SUSPENDED = 'COMPANY_SUSPENDED';

/** What the user is told, on the sign-in page and wherever such a request failed. */
export const COMPANY_SUSPENDED_MESSAGE =
  "Your company's access is suspended. Contact your company administrator or ConstructOS support.";

/** True for the API's answer to a request of a suspended company's user. */
export function isCompanySuspended(status: number, code: unknown): boolean {
  return status === 403 && code === COMPANY_SUSPENDED;
}
