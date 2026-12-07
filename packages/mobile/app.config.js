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

module.exports = ({ config }) => {
  refusePlaceholderApiUrl(process.env);
  return config;
};
module.exports.refusePlaceholderApiUrl = refusePlaceholderApiUrl;
