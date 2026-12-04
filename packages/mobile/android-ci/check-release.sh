#!/usr/bin/env bash
# Checks the release outputs of .github/workflows/android-release.yml.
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
want="$(printf '%s' "$CERT_SHA256" | norm)"

echo "build-tools: $BT"
echo "AAB: $(basename "$AAB") $(stat -c %s "$AAB") bytes sha256 $(sha256sum "$AAB" | cut -d' ' -f1)"
echo "APK: $(basename "$APK") $(stat -c %s "$APK") bytes sha256 $(sha256sum "$APK" | cut -d' ' -f1)"

echo "--- Signing"
aab_cert="$(keytool -printcert -jarfile "$AAB")"
printf '%s\n' "$aab_cert" | grep -E 'Owner:|SHA256:' | sed 's/^\s*/  AAB /'
printf '%s\n' "$aab_cert" | grep -q 'CN=Android Debug' && fail "AAB is signed with the Android debug key"
[ "$(printf '%s\n' "$aab_cert" | grep -c 'SHA256:')" = 1 ] || fail "AAB must have exactly one signer"
got="$(printf '%s\n' "$aab_cert" | sed -n 's/.*SHA256: *//p' | norm)"
[ "$got" = "$want" ] || fail "AAB signer $got is not the expected key"
echo "OK AAB signed by the expected key"
apk_cert="$("$BT/apksigner" verify --print-certs "$APK")"
printf '%s\n' "$apk_cert" | sed 's/^/  APK /'
[ "$(printf '%s\n' "$apk_cert" | grep -c 'certificate SHA-256 digest')" = 1 ] || fail "APK must have exactly one signer"
got="$(printf '%s\n' "$apk_cert" | sed -n 's/.*certificate SHA-256 digest: *//p' | norm)"
[ "$got" = "$want" ] || fail "APK signer $got is not the expected key"
echo "OK APK verifies and is signed by the expected key"

echo "--- APK identity"
badging="$("$BT/aapt2" dump badging "$APK")"
printf '%s\n' "$badging" | grep -E "^(package|sdkVersion|targetSdkVersion|native-code|uses-permission)" | sed 's/^/  /'
printf '%s\n' "$badging" | grep -q "^package: name='com.constructos.app' versionCode='$VERSION_CODE' versionName='$VERSION_NAME'" \
  || fail "package name, versionCode or versionName differ from com.constructos.app / $VERSION_CODE / $VERSION_NAME"
target="$(printf '%s\n' "$badging" | sed -n "s/^targetSdkVersion:'\([0-9]*\)'.*/\1/p")"
[ "${target:-0}" -ge "$TARGET_SDK" ] || fail "targetSdkVersion $target is below $TARGET_SDK"
printf '%s\n' "$badging" | grep -q "^native-code: 'arm64-v8a'$" || fail "the APK must contain arm64-v8a code only"
echo "OK package, version, targetSdk $target, arm64-v8a only"

echo "--- Manifest: GWP-ASan default and no cleartext traffic"
tree="$("$BT/aapt2" dump xmltree --file AndroidManifest.xml "$APK")"
printf '%s\n' "$tree" | grep -qi 'gwpAsanMode' && fail "APK manifest sets android:gwpAsanMode (must stay the platform default)"
printf '%s\n' "$tree" | grep -A0 'usesCleartextTraffic' | grep -q '=true\|0xffffffff' && fail "APK allows cleartext traffic"
unzip -p "$AAB" base/manifest/AndroidManifest.xml > "$WORK/aab-manifest.pb"
grep -a -q 'gwpAsanMode' "$WORK/aab-manifest.pb" && fail "AAB manifest sets android:gwpAsanMode"
echo "OK no android:gwpAsanMode in either manifest; APK does not allow cleartext traffic"

echo "--- JS bundle"
for pair in "AAB:base/assets/index.android.bundle:$AAB" "APK:assets/index.android.bundle:$APK"; do
  name="${pair%%:*}"; rest="${pair#*:}"; entry="${rest%%:*}"; file="${rest#*:}"
  unzip -p "$file" "$entry" > "$WORK/$name.bundle"
  [ "$(head -c 8 "$WORK/$name.bundle" | od -An -tx1 | tr -d ' \n')" = "c61fbc03c103191f" ] || fail "$name bundle is not Hermes bytecode"
  grep -a -q -F "$API_URL" "$WORK/$name.bundle" || fail "$name bundle does not contain the API address"
  # The development-only emulator fallback (src/constants/resolveApiUrl.ts) is
  # compiled in but unused when EXPO_PUBLIC_API_URL is set, so it is not refused.
  grep -a -q -F 'set-the-api-address.invalid' "$WORK/$name.bundle" && fail "$name bundle contains the placeholder address"
  echo "OK $name bundle: Hermes, contains $API_URL, not the placeholder"
done

echo "--- 16 KB page size"
"$BT/zipalign" -c -P 16 4 "$APK" || fail "zipalign -c -P 16 failed on the APK"
echo "OK zipalign -c -P 16 4 on the APK"
mkdir -p "$WORK/aab-lib" "$WORK/apk-lib"
unzip -q "$AAB" 'base/lib/*' -d "$WORK/aab-lib"
unzip -q "$APK" 'lib/*' -d "$WORK/apk-lib"
echo "AAB ABIs: $(ls "$WORK/aab-lib/base/lib" | tr '\n' ' ')"
ls "$WORK/aab-lib/base/lib" | grep -qx arm64-v8a || fail "AAB has no arm64-v8a libraries"
node "$HERE/elf-align.js" "$WORK/aab-lib" "$WORK/apk-lib" || fail "a 64-bit library is not 16 KB aligned"

rm -rf "$WORK"
echo "RESULT: PASS"
