#!/usr/bin/env bash
# Checks the signed release files of .github/workflows/android-release.yml,
# the same files that are uploaded.
# Environment: AAB, APK, CERT_SHA256 (expected signer, hex), API_URL,
# VERSION_CODE, VERSION_NAME, TARGET_SDK (minimum Play accepts), REPORT (file).
# Prints every result and ends with "RESULT: PASS"; exits 1 on the first
# failed requirement, after printing it.
set -euo pipefail
: "${AAB:?}" "${APK:?}" "${CERT_SHA256:?}" "${API_URL:?}" "${VERSION_CODE:?}" "${VERSION_NAME:?}" "${TARGET_SDK:?}" "${REPORT:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"
BT="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -n 1)"
WORK="$(mktemp -d)"
exec > >(tee "$REPORT") 2>&1

fail() { echo "FAIL: $*"; exit 1; }
norm() { tr -d ': \r' | tr 'A-F' 'a-f'; }
abspath() { printf '%s/%s' "$(cd "$(dirname "$1")" && pwd)" "$(basename "$1")"; }
want="$(norm <<<"$CERT_SHA256")"

echo "build-tools: $BT"
echo "AAB: $(basename "$AAB") $(stat -c %s "$AAB") bytes sha256 $(sha256sum "$AAB" | cut -d' ' -f1)"
echo "APK: $(basename "$APK") $(stat -c %s "$APK") bytes sha256 $(sha256sum "$APK" | cut -d' ' -f1)"

echo "--- Signing"
aab_cert="$(keytool -printcert -jarfile "$AAB")"
{ grep -E 'Owner:|SHA256:' <<<"$aab_cert" || true; } | sed 's/^\s*/  AAB /'
if grep -q 'CN=Android Debug' <<<"$aab_cert"; then fail "AAB is signed with the Android debug key"; fi
[ "$(grep -c 'SHA256:' <<<"$aab_cert")" = 1 ] || fail "AAB must have exactly one signer"
got="$(sed -n 's/.*SHA256: *//p' <<<"$aab_cert" | norm)"
[ "$got" = "$want" ] || fail "AAB signer $got is not the expected key"
echo "OK AAB signed by the expected key"
apk_cert="$("$BT/apksigner" verify --print-certs "$APK" 2>&1)" || { printf '%s\n' "$apk_cert"; fail "the APK signature does not verify"; }
sed 's/^/  APK /' <<<"$apk_cert"
[ "$(grep -c 'certificate SHA-256 digest' <<<"$apk_cert")" = 1 ] || fail "APK must have exactly one signer"
got="$(sed -n 's/.*certificate SHA-256 digest: *//p' <<<"$apk_cert" | norm)"
[ "$got" = "$want" ] || fail "APK signer $got is not the expected key"
echo "OK APK verifies and is signed by the expected key"

echo "--- APK identity"
badging="$("$BT/aapt2" dump badging "$APK")"
{ grep -E "^(package|sdkVersion|targetSdkVersion|native-code|uses-permission)" <<<"$badging" || true; } | sed 's/^/  /'
grep -q "^package: name='com.constructos.app' versionCode='$VERSION_CODE' versionName='$VERSION_NAME'" <<<"$badging" \
  || fail "package name, versionCode or versionName differ from com.constructos.app / $VERSION_CODE / $VERSION_NAME"
target="$(sed -n "s/^targetSdkVersion:'\([0-9]*\)'.*/\1/p" <<<"$badging")"
[ "${target:-0}" -ge "$TARGET_SDK" ] || fail "targetSdkVersion $target is below $TARGET_SDK"
grep -q "^native-code: 'arm64-v8a'$" <<<"$badging" || fail "the APK must contain arm64-v8a code only"
echo "OK package, version, targetSdk $target, arm64-v8a only"

echo "--- Manifest: GWP-ASan default"
tree="$("$BT/aapt2" dump xmltree --file AndroidManifest.xml "$APK")"
if grep -qi 'gwpAsanMode' <<<"$tree"; then fail "APK manifest sets android:gwpAsanMode (must stay the platform default)"; fi
unzip -p "$AAB" base/manifest/AndroidManifest.xml > "$WORK/aab-manifest.pb"
if grep -a -q 'gwpAsanMode' "$WORK/aab-manifest.pb"; then fail "AAB manifest sets android:gwpAsanMode"; fi
echo "OK no android:gwpAsanMode in either manifest"

echo "--- Cleartext traffic (manifest and network security config)"
AAPT2="$BT/aapt2" node "$HERE/check-cleartext.js" "$APK" || fail "the APK allows cleartext traffic or could not be checked"
AAPT2="$BT/aapt2" node "$HERE/check-cleartext.js" "$AAB" || fail "the AAB allows cleartext traffic or could not be checked"

echo "--- Backup: android:allowBackup false (app.json expo.android.allowBackup)"
AAPT2="$BT/aapt2" node "$HERE/check-allow-backup.js" "$APK" || fail "the APK manifest does not set android:allowBackup to false"
AAPT2="$BT/aapt2" node "$HERE/check-allow-backup.js" "$AAB" || fail "the AAB manifest does not set android:allowBackup to false"

echo "--- JS bundle"
for pair in "AAB:base/assets/index.android.bundle:$AAB" "APK:assets/index.android.bundle:$APK"; do
  name="${pair%%:*}"; rest="${pair#*:}"; entry="${rest%%:*}"; file="${rest#*:}"
  unzip -p "$file" "$entry" > "$WORK/$name.bundle"
  [ "$(head -c 8 "$WORK/$name.bundle" | od -An -tx1 | tr -d ' \n')" = "c61fbc03c103191f" ] || fail "$name bundle is not Hermes bytecode"
  grep -a -q -F "$API_URL" "$WORK/$name.bundle" || fail "$name bundle does not contain the API address"
  # The development-only emulator fallback (src/constants/resolveApiUrl.ts) is
  # compiled in but unused when EXPO_PUBLIC_API_URL is set, so it is not refused.
  if grep -a -q -F 'set-the-api-address.invalid' "$WORK/$name.bundle"; then fail "$name bundle contains the placeholder address"; fi
  echo "OK $name bundle: Hermes, contains $API_URL, not the placeholder"
done

echo "--- 16 KB page size"
"$BT/zipalign" -c -P 16 4 "$APK" || fail "zipalign -c -P 16 failed on the APK"
echo "OK zipalign -c -P 16 4 on the APK"
mkdir -p "$WORK/aab-lib" "$WORK/apk-lib"
# jar extracts a folder with everything below it (unzip wildcards differ by build).
(cd "$WORK/aab-lib" && jar --extract --file "$(abspath "$AAB")" base/lib)
(cd "$WORK/apk-lib" && jar --extract --file "$(abspath "$APK")" lib)
echo "AAB ABIs: $(ls "$WORK/aab-lib/base/lib" | tr '\n' ' ')"
[ -d "$WORK/aab-lib/base/lib/arm64-v8a" ] || fail "AAB has no arm64-v8a libraries"
node "$HERE/elf-align.js" "$WORK/aab-lib" "$WORK/apk-lib" || fail "a 64-bit library is not 16 KB aligned"

rm -rf "$WORK"
echo "RESULT: PASS"
