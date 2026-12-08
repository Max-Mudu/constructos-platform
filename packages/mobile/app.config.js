// Expo reads app.json and passes it here as `config`; nothing is changed.
// A production build stops while EXPO_PUBLIC_API_URL is still a placeholder
// (a host under .invalid, as in eas.json), so no app can be built with an
// address that must not be used.
function refusePlaceholderApiUrl(env) {
  if (env.EAS_BUILD_PROFILE !== 'production') return;
  let host = '';
  try {
    host = new URL(env.EXPO_PUBLIC_API_URL || '').hostname;
  } catch {
    host = '';
  }
  if (host === '' || host === 'invalid' || host.endsWith('.invalid')) {
    throw new Error(
      'EXPO_PUBLIC_API_URL for the production build is missing or still the placeholder in eas.json ' +
      '(build.production.env). Set the real API address, https://<api host>/api/v1.',
    );
  }
}

// The site addresses the app links to: the web app ("Forgot password?" on
// the login screen) and the privacy policy (login screen and Profile). A
// production build stops while either is missing, not https, or still the
// placeholder in eas.json (a host under .invalid).
const SITE_URLS = [
  ['EXPO_PUBLIC_WEB_URL', 'the web app address, https://<site host>'],
  ['EXPO_PUBLIC_PRIVACY_URL', 'the privacy policy address, https://<site host>/privacy.html'],
];

function refuseUnusableSiteUrls(env) {
  if (env.EAS_BUILD_PROFILE !== 'production') return;
  for (const [name, what] of SITE_URLS) {
    let url = null;
    try {
      url = new URL(env[name] || '');
    } catch {
      url = null;
    }
    const host = url ? url.hostname : '';
    if (!url || url.protocol !== 'https:' || host === '' || host === 'invalid' || host.endsWith('.invalid')) {
      throw new Error(
        `${name} for the production build is missing, not https, or still the placeholder in eas.json ` +
        `(build.production.env). Set ${what}.`,
      );
    }
  }
}

module.exports = ({ config }) => {
  refusePlaceholderApiUrl(process.env);
  refuseUnusableSiteUrls(process.env);
  return config;
};
module.exports.refusePlaceholderApiUrl = refusePlaceholderApiUrl;
module.exports.refuseUnusableSiteUrls = refuseUnusableSiteUrls;
