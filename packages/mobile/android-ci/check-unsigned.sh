#!/usr/bin/env bash
# Confirms that release files carry no signature yet: no JAR signature files
# in the AAB or the APK, jarsigner reports the AAB unsigned, and apksigner
# refuses to verify the APK. Used after the unsigned build and again by
# sign-release.sh before it signs.
# Usage: check-unsigned.sh <aab> <apk>
set -euo pipefail
[ "$#" = 2 ] || { echo "usage: check-unsigned.sh <aab> <apk>"; exit 2; }
aab="$1"; apk="$2"
BT="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -n 1)"

fail() { echo "FAIL: $*"; exit 1; }

for f in "$aab" "$apk"; do
  [ -s "$f" ] || fail "$f is missing or empty"
  entries="$(unzip -Z1 "$f")"
  if grep -E '^META-INF/[^/]+\.(SF|RSA|DSA|EC)$' <<<"$entries"; then
    fail "$(basename "$f") already carries a JAR signature"
  fi
done

out="$(jarsigner -verify "$aab" 2>&1)" || true
grep -q 'jar is unsigned' <<<"$out" || { printf '%s\n' "$out"; fail "jarsigner does not report $(basename "$aab") as unsigned"; }

if out="$("$BT/apksigner" verify "$apk" 2>&1)"; then
  printf '%s\n' "$out"
  fail "$(basename "$apk") already carries an APK signature"
fi
grep -q 'DOES NOT VERIFY' <<<"$out" || { printf '%s\n' "$out"; fail "apksigner could not read $(basename "$apk")"; }

echo "OK unsigned: $(basename "$aab") and $(basename "$apk") carry no signature"
