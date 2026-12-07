# Android release (Google Play)

Builds run on GitHub's Ubuntu runners through `.github/workflows/android-release.yml`, never on a
developer laptop. Google holds the app signing key (Play App Signing). The owner holds the
**upload key**; the workflow reads it only in the `sign` job, from the `play-release` environment.

How an upload-key run works:

- `build` job: builds the release AAB (all ABIs) and an arm64 APK **unsigned** from the main commit
  the run started from. It has no environment, no secrets and no cache. It hands the unsigned files
  to the `sign` job as a 1-day artifact (unsigned files cannot be installed or uploaded to Play).
- `sign` job, in the `play-release` environment: waits for the reviewer's approval, downloads the
  unsigned files, signs the AAB with `jarsigner` and the APK with `apksigner`
  (`android-ci/sign-release.sh`), verifies the signatures and the certificate, deletes the key,
  runs every release check on the signed files (`android-ci/check-release.sh`) and uploads only the
  signed AAB, the signed APK and the check report. It runs no npm and no Gradle.

## 1. Create and protect the environment first

Do this **before the first upload-key run and before adding any secret**. A workflow run that names
an environment that does not exist yet creates it without any protection rules.

GitHub: Settings > Environments > New environment > `play-release` > Configure environment.

1. **Deployment branches and tags:** choose "Selected branches and tags" and add the rule `main`
   only.
2. **Required reviewers:** add the owner. Leave "Prevent self-review" unticked while the owner both
   starts and approves the run. Every upload-key run then waits for that approval before the
   `sign` job starts.
3. **Untick "Allow administrators to bypass configured protection rules".** GitHub ticks it by
   default for new environments; while it is ticked, an administrator's run skips the branch rule
   and the approval.
4. Save the protection rules.

Only then add the secrets (step 3 below). Never add them as repository secrets: environment
secrets are released only to the `sign` job, after the branch rule and the approval. The `build`
and test jobs have no environment and never reference a secret; pull requests from forks get no
secrets at all.

### Recommended: a ruleset on `main` (owner decision)

The `play-release` environment trusts whatever is on `main`: the workflow and the signing and
check scripts that run next to the upload key come from there. A branch ruleset makes every change
to `main` go through a reviewed pull request. Suggested set-up, Settings > Rules > Rulesets > New
branch ruleset: target the default branch, enforcement "Active", an empty bypass list, and the
rules "Restrict deletions", "Block force pushes", "Require a pull request before merging" and
"Require status checks to pass" (the CI checks). This repository's settings are not changed by
this pull request; the owner decides.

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

Record the certificate fingerprint (it is not secret; keytool asks for the password):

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
The signing tools read the passwords from the environment, never from a command line.

## 4. Before the first release build

- `eas.json` `build.production.env.EXPO_PUBLIC_API_URL` holds the real `https://<api host>/api/v1`
  (merged to main). The workflow refuses the placeholder, plain HTTP, IP addresses and reserved
  names (`android-ci/check-api-url.js`).
- `app.json` `expo.version` is the versionName users see (now `1.0.0`).
- `app.json` `expo.android.allowBackup` stays `false`, so the manifest has
  `android:allowBackup="false"`: Android cloud backup takes none of the app's data (the sign-in,
  offline entries waiting to sync, offline form lists). `tests/appConfig.test.ts` fails if it
  changes. Device-to-device transfer on Android 12 and later follows the data-extraction rules that
  `expo-secure-store` adds (shared preferences without the sign-in).

## 5. Run it

Actions > **Android release build** > Run workflow, branch `main`, signing `upload-key`,
`version_code` empty (the UTC date and hour, `YYMMDDHH`, for example `26121014`) or a number
higher than every earlier upload. When the `build` job has finished, the `sign` job waits:
approve the `play-release` deployment.

The `sign` job prints the SHA-256 of the upload certificate: it must match the fingerprint
recorded in step 2 (and, after the first upload, the upload key certificate in Play Console).
The checks (`android-ci/check-release.sh`, on the signed files) cover: the upload-key signer,
package `com.constructos.app`, versionCode, targetSdk at least 36, no `android:gwpAsanMode`, no
cleartext traffic (manifest and network security config, in the AAB and the APK), Hermes bundle
with the API address and without the placeholder, `zipalign -P 16` and 16 KB ELF alignment of
every 64-bit library, arm64 code in both files. The run uploads a 7-day artifact with:

- `constructos-<version>-<code>-<sha8>.aab`: upload this to Play Console;
- `...-arm64.apk`: for side-loading on 64-bit ARM test phones (signed with the upload key, so a
  phone with a debug-signed build must uninstall that first);
- `...-checks.txt`: the check report.

The artifact of this public repository can be downloaded by signed-in GitHub users for 7 days;
delete it after the upload if that matters before launch.

**Signing: `throwaway-test-key`** proves the workflow without secrets: the same unsigned build, a
key generated and deleted inside the job, the same signing script and checks, and a reserved
example.com address; it uploads only the check report. Never upload anything built with it. It
builds only a commit that is on a branch of this repository: pull request refs
(`refs/pull/...`) and commits that are on no branch are refused before anything from them runs.

## versionCode

Every upload needs a higher versionCode than all earlier ones. The default `YYMMDDHH` grows with
time. If EAS Build is ever used instead (`appVersionSource: remote`), first set its remote
versionCode above the last one uploaded (`eas build:version:set`).
