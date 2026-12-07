/**
 * Public sign-up on the web app: offered only when the build sets
 * NEXT_PUBLIC_ALLOW_PUBLIC_REGISTRATION to exactly "true". Keep it in step with
 * the API's ALLOW_PUBLIC_REGISTRATION, which is off in production, so the web
 * app never offers a sign-up the API refuses. Next.js builds the value into the
 * browser code: changing it needs a new build.
 */
export function publicRegistrationEnabled(): boolean {
  return process.env.NEXT_PUBLIC_ALLOW_PUBLIC_REGISTRATION === 'true';
}

/** Shown instead of a sign-up link or form: the same words as the mobile app. */
export const ADMIN_CREATES_ACCOUNTS = 'Contact your company administrator to create an account.';
