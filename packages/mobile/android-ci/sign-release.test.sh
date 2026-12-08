#!/usr/bin/env bash
# Tests of sign-release.sh's pinned certificate (PINNED_CERT_SHA256), run by
# the test job with its throwaway key: a pinned SHA-256 that differs from the
# key's certificate by one digit, or is not a SHA-256 fingerprint, stops
# sign-release.sh before anything is signed.
# Environment: UNSIGNED_AAB, UNSIGNED_APK, KEYSTORE, KEY_ALIAS, KS_PASS,
# KEY_PASS (as for sign-release.sh) and CERT_PIN, the key's fingerprint as
# keytool -list -v prints it ("SHA256: AB:CD:..."). Ends with
# "PIN TESTS: PASS"; exits 1 on any unexpected result.
set -euo pipefail

fail() { echo "FAIL: $*"; exit 1; }
[ -n "${CERT_PIN:-}" ] || fail "CERT_PIN is not set"
HERE="$(cd "$(dirname "$0")" && pwd)"
right="$(tr -d ' :\t\r\n' <<<"$CERT_PIN" | tr '[:upper:]' '[:lower:]')"
right="${right#sha256}"
[[ "$right" =~ ^[0-9a-f]{64}$ ]] || fail "CERT_PIN is not a SHA-256 fingerprint"
if [ "${right: -1}" = 0 ]; then flip=1; else flip=0; fi
one_off="${right:0:63}$flip"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cases=0
refused() { # <case> <pinned value> <expected FAIL text>
  local out
  if out="$(PINNED_CERT_SHA256="$2" SIGNED_AAB="$WORK/$1.aab" SIGNED_APK="$WORK/$1.apk" GITHUB_ENV= bash "$HERE/sign-release.sh" 2>&1)"; then
    printf '%s\n' "$out"
    fail "$1: sign-release.sh accepted the pinned value"
  fi
  grep -qF "FAIL: $3" <<<"$out" || { printf '%s\n' "$out"; fail "$1: refused, but not for the pinned certificate"; }
  if [ -e "$WORK/$1.aab" ] || [ -e "$WORK/$1.apk" ]; then fail "$1: a file was signed before the refusal"; fi
  if grep -q '^--- AAB' <<<"$out"; then fail "$1: signing started before the refusal"; fi
  echo "OK $1: refused before signing ($(grep -m 1 '^FAIL: ' <<<"$out"))"
  cases=$((cases + 1))
}

refused one-digit-off "$one_off" "the key certificate SHA-256 $right is not the pinned $one_off"
refused one-digit-off-keytool-format "SHA256: $(sed 's/../&:/g; s/:$//' <<<"$one_off" | tr '[:lower:]' '[:upper:]')" "the key certificate SHA-256 $right is not the pinned $one_off"
refused too-short "${right:0:62}" "PINNED_CERT_SHA256 is not a SHA-256 fingerprint"
refused not-hex "zz${right:2}" "PINNED_CERT_SHA256 is not a SHA-256 fingerprint"
echo "PIN TESTS: PASS ($cases cases)"
