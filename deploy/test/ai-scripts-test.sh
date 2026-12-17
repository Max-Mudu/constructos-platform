#!/usr/bin/env bash
# Tests deploy/ai/set-key.sh and deploy/ai/ai-switch.sh on a throwaway copy of
# api.env in a temporary folder (CONSTRUCTOS_AI_TEST_DIR): refusals, the lines
# written, the file replaced whole with mode 0640, dry runs that change
# nothing, and that the key is never printed. Nothing is sent anywhere and
# /etc/constructos is never touched. The key used is a throwaway value in the
# form of a key, not a real one.
set -euo pipefail
SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SET_KEY="$SOURCE/deploy/ai/set-key.sh"
SWITCH="$SOURCE/deploy/ai/ai-switch.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export CONSTRUCTOS_AI_TEST_DIR="$WORK/etc"
API="$CONSTRUCTOS_AI_TEST_DIR/api.env"
PASSED=0

pass()   { PASSED=$((PASSED + 1)); echo "PASS $*"; }
bad()    { echo "FAIL $*" >&2; exit 1; }
equals() { [ "$2" = "$3" ] || bad "$1: expected [$3], got [$2]"; pass "$1"; }
value()  { grep "^$1=" "$API" | tail -n 1 | cut -d= -f2-; }
sum()    { sha256sum "$API" | cut -d' ' -f1; }
# refuses <name> <expected message part> <command...>: exits non-zero, says why, changes nothing.
refuses() {
  local name="$1" part="$2" before; shift 2
  before="$(sum)"
  if "$@" > "$WORK/out" 2>&1; then cat "$WORK/out"; bad "$name: was accepted"; fi
  grep -qF -- "$part" "$WORK/out" || { cat "$WORK/out"; bad "$name: expected the message [$part]"; }
  [ "$(sum)" = "$before" ] || bad "$name: api.env was changed"
  pass "$name"
}
no_key_in() { if grep -qF -- "$KEY" "$1"; then bad "the key was printed"; fi; }

mkdir -p "$CONSTRUCTOS_AI_TEST_DIR"
# A file system without Unix modes (Git Bash on Windows): mode checks are skipped.
touch "$WORK/probe" && chmod 0600 "$WORK/probe"
if [ "$(stat -c '%a' "$WORK/probe")" = 600 ]; then MODES=1; else MODES=0; echo "NOTE: no Unix file modes here; mode checks skipped"; fi
export CONSTRUCTOS_AI_TEST_MODES="$MODES"

cat > "$API" <<'EOF'
# API container settings (test copy)
DATABASE_URL=postgresql://cos_app:x@db.example.test:25060/constructos
JWT_SECRET=aaaa
SMTP_HOST=smtp.example.test

# --- Daily Report AI ---
DAILY_REPORT_AI_PROVIDER=disabled

SENSITIVE_DATA_FIELDS=disabled
EOF
chmod 0640 "$API"
ORIGINAL="$(cat "$API")"

KEY="sk-ant-api03-$(head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n')"
OTHER_KEY="sk-ant-api03-$(head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n')"
ID1=0f8fad5b-d9cb-469f-a165-70867728950e
ID2=7c9e6679-7425-40de-944b-e07fc1f90ae7

# ── set-key.sh ───────────────────────────────────────────────────────────────
refuses "set-key: no key" "no key was given" bash -c "printf '\n' | '$SET_KEY'"
refuses "set-key: an Admin API key" "Admin API key" bash -c "printf 'sk-ant-admin01-%s\n' abcdefghijklmnopqrstuvwxyz0123456789 | '$SET_KEY'"
refuses "set-key: not a key" "does not look like an Anthropic API key" bash -c "printf 'hello world\n' | '$SET_KEY'"
refuses "set-key: an OAuth token" "does not look like an Anthropic API key" bash -c "printf 'sk-ant-oat01-%s\n' abcdefghijklmnopqrstuvwxyz0123456789 | '$SET_KEY'"
refuses "set-key: the key is never an argument" "set-key.sh" "$SET_KEY" --key "$KEY"
grep -q 'ANTHROPIC_API_KEY' "$API" && bad "a refused run wrote the key"

printf '%s\n' "$KEY" | "$SET_KEY" --dry-run > "$WORK/out" 2>&1 || { cat "$WORK/out"; bad "set-key --dry-run"; }
no_key_in "$WORK/out"
equals "set-key --dry-run changes nothing" "$(cat "$API")" "$ORIGINAL"

printf '  %s  \r\n' "$KEY" | "$SET_KEY" > "$WORK/out" 2>&1 || { cat "$WORK/out"; bad "set-key"; }
no_key_in "$WORK/out"
grep -q "has the expected form (${#KEY} characters; not shown)" "$WORK/out" || { cat "$WORK/out"; bad "set-key: no confirmation"; }
grep -q 'AI drafting is still off' "$WORK/out" || bad "set-key: does not say that AI drafting is still off"
grep -q 'A docker restart keeps the old settings' "$WORK/out" || bad "set-key: no next step"
[ "$(value ANTHROPIC_API_KEY)" = "$KEY" ] || bad "set-key: the key line (spaces and CR trimmed)"
pass "set-key writes the key, trimmed, and never prints it"
equals "set-key keeps every other line in place" "$(grep -v '^ANTHROPIC_API_KEY=' "$API")" "$ORIGINAL"
if [ "$MODES" = 1 ]; then equals "set-key leaves api.env at 0640" "$(stat -c '%a' "$API")" 640; fi
equals "no temporary file is left" "$(find "$CONSTRUCTOS_AI_TEST_DIR" -name '.api.env.*' | wc -l | tr -d ' ')" 0

printf '%s\n' "$KEY" | "$SET_KEY" > "$WORK/out" 2>&1 || bad "set-key with the same key"
grep -q "It is the key already in" "$WORK/out" || bad "set-key with the same key: wrong message"
pass "set-key with the same key changes nothing"

INODE="$(stat -c '%i' "$API")"
printf '%s\n' "$OTHER_KEY" | "$SET_KEY" > "$WORK/out" 2>&1 || bad "set-key with another key"
equals "a second key replaces the first (one line)" "$(grep -c '^ANTHROPIC_API_KEY=' "$API")" 1
[ "$(value ANTHROPIC_API_KEY)" = "$OTHER_KEY" ] || bad "the second key"
if [ "$MODES" = 1 ]; then
  [ "$(stat -c '%i' "$API")" != "$INODE" ] || bad "api.env was edited in place, not replaced"
  pass "api.env is replaced whole (a new file renamed over it)"
fi

if [ "$MODES" = 1 ]; then
  chmod 0644 "$API"
  refuses "set-key refuses an api.env others can read" "expected 640" bash -c "printf '%s\n' '$KEY' | '$SET_KEY'"
  chmod 0640 "$API"
fi

# ── ai-switch.sh ─────────────────────────────────────────────────────────────
printf '%s\n' "$KEY" | "$SET_KEY" > /dev/null 2>&1
refuses "on: without a budget" "--budget-usd is required" "$SWITCH" on --companies "$ID1"
refuses "on: a budget that is not an amount" "--budget-usd must be an amount" "$SWITCH" on --budget-usd 20.505 --companies "$ID1"
refuses "on: a zero budget" "--budget-usd must be an amount" "$SWITCH" on --budget-usd 0.00 --companies "$ID1"
refuses "on: without companies" "--companies is required" "$SWITCH" on --budget-usd 20
refuses "on: an id that is not a company id" "is not a company id" "$SWITCH" on --budget-usd 20 --companies "$ID1,acme"
refuses "on: an empty company list" "named no company id" "$SWITCH" on --budget-usd 20 --companies ","
refuses "on: a bad alert address" "--alert-email must be one e-mail address" "$SWITCH" on --budget-usd 20 --companies "$ID1" --alert-email "a@b.test,c@d.test"
refuses "on: a bad daily cap" "--daily-cap must be a whole number" "$SWITCH" on --budget-usd 20 --companies "$ID1" --daily-cap 0
refuses "on: a bad model" "--model must be a Claude model id" "$SWITCH" on --budget-usd 20 --companies "$ID1" --model "gpt-x"
refuses "an unknown command" "ai-switch.sh" "$SWITCH" maybe
refuses "off takes no limits" "off takes no options" "$SWITCH" off --budget-usd 20

"$SWITCH" on --budget-usd 20 --companies "$ID1" --dry-run > "$WORK/out" 2>&1 || { cat "$WORK/out"; bad "on --dry-run"; }
grep -q 'Dry run: would set' "$WORK/out" || bad "on --dry-run: wrong message"
equals "on --dry-run changes nothing" "$(value DAILY_REPORT_AI_PROVIDER)" disabled

"$SWITCH" on --budget-usd 25.50 --companies " ${ID1^^}, $ID2,$ID1 " --alert-email ops@example.test --daily-cap 20 \
  > "$WORK/out" 2>&1 || { cat "$WORK/out"; bad "on"; }
no_key_in "$WORK/out"
equals "on: provider" "$(value DAILY_REPORT_AI_PROVIDER)" anthropic
equals "on: budget" "$(value DAILY_REPORT_AI_MONTHLY_BUDGET_USD)" 25.50
equals "on: companies in lower case, once each" "$(value DAILY_REPORT_AI_COMPANY_ALLOWLIST)" "$ID1,$ID2"
equals "on: alert address" "$(value DAILY_REPORT_AI_ALERT_EMAIL)" ops@example.test
equals "on: daily cap" "$(value DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY)" 20
equals "on: options left out are not written" "$(grep -c '^DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY=\|^DAILY_REPORT_AI_MODEL=' "$API" || true)" 0
equals "on: the provider line keeps its place" "$(grep -n '^DAILY_REPORT_AI_PROVIDER=' "$API" | cut -d: -f1)" 7
[ "$(value ANTHROPIC_API_KEY)" = "$KEY" ] || bad "on changed the key"
if [ "$MODES" = 1 ]; then equals "on leaves api.env at 0640" "$(stat -c '%a' "$API")" 640; fi

"$SWITCH" status > "$WORK/out" 2>&1 || bad "status"
no_key_in "$WORK/out"
grep -q 'ANTHROPIC_API_KEY *set (never shown)' "$WORK/out" || { cat "$WORK/out"; bad "status: the key"; }
grep -q "DAILY_REPORT_AI_COMPANY_ALLOWLIST *$ID1,$ID2" "$WORK/out" || bad "status: the companies"
pass "status shows the settings and only whether a key is set"

"$SWITCH" on --budget-usd 30 --companies "$ID2" > /dev/null 2>&1 || bad "on, a second time"
equals "on again: the new budget" "$(value DAILY_REPORT_AI_MONTHLY_BUDGET_USD)" 30
equals "on again: the alert address left as it was" "$(value DAILY_REPORT_AI_ALERT_EMAIL)" ops@example.test
equals "on again: one line per setting" "$(grep -c '^DAILY_REPORT_AI_' "$API")" 5

"$SWITCH" off > "$WORK/out" 2>&1 || bad "off"
equals "off: provider disabled" "$(value DAILY_REPORT_AI_PROVIDER)" disabled
equals "off: the limits stay for the next time" "$(value DAILY_REPORT_AI_MONTHLY_BUDGET_USD)" 30
"$SWITCH" off > "$WORK/out" 2>&1 || bad "off, a second time"
grep -q 'already off' "$WORK/out" || bad "off again: wrong message"
pass "off a second time changes nothing"

"$SET_KEY" --remove > "$WORK/out" 2>&1 || bad "set-key --remove"
equals "--remove deletes the key line" "$(grep -c '^ANTHROPIC_API_KEY=' "$API" || true)" 0
refuses "on: refused without a key" "there is no API key" "$SWITCH" on --budget-usd 20 --companies "$ID1"
"$SET_KEY" --remove > "$WORK/out" 2>&1 || bad "set-key --remove, a second time"
grep -q 'Nothing was changed' "$WORK/out" || bad "--remove again: wrong message"
pass "--remove a second time changes nothing"

echo
echo "ALL AI SCRIPT CHECKS PASSED ($PASSED)"
