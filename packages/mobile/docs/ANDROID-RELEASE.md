# Android release (Google Play)

Builds run on GitHub's Ubuntu runners through `.github/workflows/android-release.yml`, never on a
developer laptop. Google holds the app signing key (Play App Signing). The owner holds the
**upload key**; the workflow only reads it from the `play-release` environment.

## 1. Protect the environment first (before any secret exists)

GitHub: Settings > Environments > New environment > `play-release`.

1. **Deployment branches and tags:** "Selected branches and tags", add the rule `main` only.
2. **Required reviewers:** add the owner. Leave "Prevent self-review" off while the owner both
   starts and approves the build. Every release run then waits for that approval.
3. Leave "Allow administrators to bypass" off.

Only then add the secrets (step 3). Never add them as repository secrets: environment secrets
are released only to the `release` job, after the branch rule and the approval. The test job has
no environment and never references a secret; pull requests from forks get no secrets at all.

## 2. Create the upload key (owner, on the owner's own computer)

```bash
keytool -genkeypair -v -storetype PKCS12 -keystore constructos-upload.p12 \
  -alias constructos-upload -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=<legal company name>, O=<legal company name>, C=KE"
```

keytool asks for the keystore password twice; for PKCS12 the key password is the same one. Use a
long random password from a password manager. Keep the `.p12` and its password in two places
outside this repository (for example the password manager and an encrypted offline copy).
Never commit it (`*.keystore`, `*.jks` are ignored; a `.p12` must not be added either).

Record the certificate fingerprint (it is not secret):

```bash
keytool -list -v -keystore constructos-upload.p12 -alias constructos-upload | grep SHA256
```

A lost upload key can be replaced through Play Console support; the app signing key never
leaves Google.

## 3. Add the secrets to `play-release`

| Secret | Value |
|---|---|
| `ANDROID_UPLOAD_KEYSTORE_BASE64` | `base64 -w0 constructos-upload.p12` (macOS: `base64 -i constructos-upload.p12`; Windows PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("constructos-upload.p12"))`) |
| `ANDROID_UPLOAD_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_UPLOAD_KEY_ALIAS` | `constructos-upload` |
| `ANDROID_UPLOAD_KEY_PASSWORD` | the same password (PKCS12) |

Paste values in the GitHub page; do not put them in a file in the repository or in a chat.

## 4. Before the first release build

- `eas.json` `build.production.env.EXPO_PUBLIC_API_URL` holds the real `https://<api host>/api/v1`
  (merged to main). The workflow refuses the placeholder, plain HTTP, IP addresses and reserved
  names (`android-ci/check-api-url.js`).
- `app.json` `expo.version` is the versionName users see (now `1.0.0`).

## 5. Run it

Actions > **Android release build** > Run workflow, branch `main`, signing `upload-key`,
`version_code` empty (the UTC date and hour, `YYMMDDHH`, for example `26121014`) or a number
higher than every earlier upload. Approve the waiting `play-release` deployment.

The run builds the main commit it started from, checks it (`android-ci/check-release.sh`:
upload-key signer, package `com.constructos.app`, versionCode, targetSdk at least 36, no
`android:gwpAsanMode`, no cleartext traffic, Hermes bundle with the API address, `zipalign -P 16`
and 16 KB ELF alignment of every 64-bit library) and uploads a 7-day artifact with:

- `constructos-<version>-<code>-<sha8>.aab`: upload this to Play Console;
- `...-arm64.apk`: for side-loading on 64-bit ARM test phones (signed with the upload key, so a
  phone with a debug-signed build must uninstall that first);
- `...-checks.txt`: the check report.

The artifact of this public repository can be downloaded by signed-in GitHub users for 7 days;
delete it after the upload if that matters before launch.

**Signing: `throwaway-test-key`** proves the workflow without secrets (a key generated and
deleted inside the job, a reserved example.com address); it uploads only the check report.
Never upload anything built with it.

## versionCode

Every upload needs a higher versionCode than all earlier ones. The default `YYMMDDHH` grows with
time. If EAS Build is ever used instead (`appVersionSource: remote`), first set its remote
versionCode above the last one uploaded (`eas build:version:set`).
