/**
 * Links from the app to the company's site: the privacy policy (login screen
 * and Profile) and the web app's password reset ("Forgot password?").
 *
 * The addresses are build values, EXPO_PUBLIC_PRIVACY_URL and
 * EXPO_PUBLIC_WEB_URL. Expo inlines them only where the code reads
 * `process.env.EXPO_PUBLIC_...` directly, so the screens read them and pass
 * them in. A production build stops without usable https addresses
 * (app.config.js, refuseUnusableSiteUrls); other builds may leave them unset,
 * and then the link is not offered.
 */

/** An http(s) address with a host. No URL parser: React Native's URL is incomplete. */
const LINK = /^https?:\/\/[^\s/?#@]+(?:[/?#][^\s]*)?$/i;

/** The address from a build value without trailing slashes, or null if unset or not an http(s) address. */
export function linkFromBuildValue(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!LINK.test(value)) return null;
  return value.replace(/\/+$/, '');
}

/** Where "Privacy policy" leads (EXPO_PUBLIC_PRIVACY_URL), or null if the build has none. */
export function privacyPolicyUrl(raw: string | undefined): string | null {
  return linkFromBuildValue(raw);
}

/** Where "Forgot password?" leads: the web app's reset page (EXPO_PUBLIC_WEB_URL), or null if the build has none. */
export function forgotPasswordUrl(raw: string | undefined): string | null {
  const site = linkFromBuildValue(raw);
  return site ? `${site}/forgot-password` : null;
}
