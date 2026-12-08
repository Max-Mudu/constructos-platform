#!/usr/bin/env bash
# Signs the unsigned release files of .github/workflows/android-release.yml
# with one key and verifies the result: the AAB with jarsigner, the APK with
# apksigner. The sign job (upload key) and the test job (throwaway key) both
# run this script, so every test run exercises the release signing steps.
# Runs only JDK tools and the Android build-tools: no npm, no Gradle.
#
# Environment:
#   UNSIGNED_AAB, UNSIGNED_APK  inputs; refused if they carry any signature
#   SIGNED_AAB, SIGNED_APK      outputs; must not exist yet
#   KEYSTORE, KEY_ALIAS         the key (PKCS12 or JKS keystore file)
#   KS_PASS, KEY_PASS           keystore and key passwords. The tools read them
#                               from these variables (-storepass:env,
#                               --ks-pass env:); they are never command-line
#                               arguments.
#   PINNED_CERT_SHA256          optional: the SHA-256 the key's certificate must
#                               have (hex; colons, case and a leading "SHA256:"
#                               as keytool -list -v prints it do not matter).
#                               When set, any other key is refused before
#                               anything is signed.
# Prints the SHA-256 of the key's certificate and, in GitHub Actions, sets
# CERT_SHA256 for check-release.sh. Ends with "SIGNING: PASS"; exits 1 on the
# first failure.
set -euo pipefail

fail() { echo "FAIL: $*"; exit 1; }
norm() { tr -d ': \r' | tr 'A-F' 'a-f'; }

for v in UNSIGNED_AAB UNSIGNED_APK SIGNED_AAB SIGNED_APK KEYSTORE KEY_ALIAS KS_PASS KEY_PASS; do
  [ -n "${!v:-}" ] || fail "$v is not set"
done
HERE="$(cd "$(dirname "$0")" && pwd)"
BT="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -n 1)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
echo "build-tools: $BT"

bash "$HERE/check-unsigned.sh" "$UNSIGNED_AAB" "$UNSIGNED_APK"
[ ! -e "$SIGNED_AAB" ] && [ ! -e "$SIGNED_APK" ] || fail "an output file already exists"
[ -s "$KEYSTORE" ] || fail "the keystore file is missing or empty"

echo "--- Key"
if ! out="$(keytool -exportcert -keystore "$KEYSTORE" -storepass:env KS_PASS -alias "$KEY_ALIAS" -file "$WORK/key-cert.der" 2>&1)"; then
  printf '%s\n' "$out"
  fail "cannot read the key's certificate (keystore file, alias or password)"
fi
want="$(sha256sum "$WORK/key-cert.der" | cut -d' ' -f1)"
certinfo="$(keytool -printcert -file "$WORK/key-cert.der")"
sed -n -e 's/^\(Owner: .*\)/  \1/p' -e 's/^\(Valid from: .*\)/  \1/p' -e 's/^\(Subject Public Key Algorithm: .*\)/  \1/p' <<<"$certinfo"
keyalg="$(sed -n 's/^Subject Public Key Algorithm: //p' <<<"$certinfo")"
case "$keyalg" in
  *RSA*) sigalg=SHA256withRSA ;;
  *EC*) sigalg=SHA256withECDSA ;;
  *) fail "unsupported key algorithm '$keyalg' (RSA or EC expected)" ;;
esac
echo "Key certificate SHA-256: $want"
if [ -n "${PINNED_CERT_SHA256:-}" ]; then
  pin="$(tr -d ' :\t\r\n' <<<"$PINNED_CERT_SHA256" | tr '[:upper:]' '[:lower:]')"
  pin="${pin#sha-256}"; pin="${pin#sha256}"
  [[ "$pin" =~ ^[0-9a-f]{64}$ ]] || fail "PINNED_CERT_SHA256 is not a SHA-256 fingerprint (64 hexadecimal digits)"
  [ "$pin" = "$want" ] || fail "the key certificate SHA-256 $want is not the pinned $pin"
  echo "OK the key certificate matches the pinned SHA-256"
else
  echo "No pinned certificate SHA-256 (PINNED_CERT_SHA256 is not set)"
fi

echo "--- AAB: jarsigner ($sigalg)"
if ! out="$(jarsigner -keystore "$KEYSTORE" -storepass:env KS_PASS -keypass:env KEY_PASS \
    -sigalg "$sigalg" -digestalg SHA-256 -signedjar "$SIGNED_AAB" "$UNSIGNED_AAB" "$KEY_ALIAS" 2>&1)"; then
  printf '%s\n' "$out"
  fail "jarsigner could not sign the AAB"
fi
sed 's/^/  /' <<<"$out"
out="$(jarsigner -verify "$SIGNED_AAB" 2>&1)" || { printf '%s\n' "$out"; fail "jarsigner -verify failed on the AAB"; }
sed 's/^/  /' <<<"$out"
grep -q '^jar verified\.' <<<"$out" || fail "the AAB signature does not verify"
if grep -qi 'unsigned entries' <<<"$out"; then fail "the AAB has unsigned entries"; fi
certs="$(keytool -printcert -jarfile "$SIGNED_AAB")"
[ "$(grep -c 'SHA256:' <<<"$certs")" = 1 ] || fail "the AAB must have exactly one signer"
got="$(sed -n 's/.*SHA256: *//p' <<<"$certs" | norm)"
[ "$got" = "$want" ] || fail "AAB signer $got is not the key $want"
echo "OK AAB signed and verified, signer SHA-256 $got"

echo "--- APK: apksigner"
if ! out="$("$BT/apksigner" sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" --ks-pass env:KS_PASS --key-pass env:KEY_PASS \
    --lib-page-alignment 16384 --v4-signing-enabled false --out "$SIGNED_APK" "$UNSIGNED_APK" 2>&1)"; then
  printf '%s\n' "$out"
  fail "apksigner could not sign the APK"
fi
out="$("$BT/apksigner" verify --verbose --print-certs "$SIGNED_APK" 2>&1)" || { printf '%s\n' "$out"; fail "the APK signature does not verify"; }
# Signer lines are "Signer #1 certificate ...", "V2 Signer: certificate ..." or
# "V3.0 Signer: certificate ...", depending on the apksigner version and scheme.
{ grep -E '^(Verifies|Verified using|Number of signers|.*certificate (DN|SHA-256 digest):)' <<<"$out" || true; } | sed 's/^/  /'
grep -qx 'Verifies' <<<"$out" || fail "the APK signature does not verify"
grep -qE '^Verified using v[23] scheme .*: true$' <<<"$out" || fail "the APK has no v2 or v3 signature"
grep -qx 'Number of signers: 1' <<<"$out" || fail "the APK must have exactly one signer"
[ "$(grep -c 'certificate SHA-256 digest:' <<<"$out")" = 1 ] || fail "the APK must have exactly one signer certificate"
got="$(sed -n 's/.*certificate SHA-256 digest: *//p' <<<"$out" | norm)"
[ "$got" = "$want" ] || fail "APK signer $got is not the key $want"
echo "OK APK signed and verified, signer SHA-256 $got"

echo "Signed AAB: $(basename "$SIGNED_AAB") $(stat -c %s "$SIGNED_AAB") bytes sha256 $(sha256sum "$SIGNED_AAB" | cut -d' ' -f1)"
echo "Signed APK: $(basename "$SIGNED_APK") $(stat -c %s "$SIGNED_APK") bytes sha256 $(sha256sum "$SIGNED_APK" | cut -d' ' -f1)"
if [ -n "${GITHUB_ENV:-}" ]; then echo "CERT_SHA256=$want" >> "$GITHUB_ENV"; fi
echo "SIGNING: PASS"
