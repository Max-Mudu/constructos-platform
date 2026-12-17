# shellcheck shell=bash
# Shared by deploy/ai/set-key.sh and deploy/ai/ai-switch.sh (sourced, not run).
# Reads and rewrites the AI drafting lines of /etc/constructos/api.env.
#
# The file is never edited in place: a complete new copy is written next to it
# and renamed over it (an atomic replacement), owned by root, group deploy,
# mode 0640, like the other settings files. Values are never put on a command
# line or printed.
#
# CONSTRUCTOS_AI_TEST_DIR (deploy/test/ai-scripts-test.sh only): use that
# folder instead of /etc/constructos, skip the root and owner checks, and read
# the key from standard input instead of the terminal.

umask 077
export LC_ALL=C

if [ -n "${CONSTRUCTOS_AI_TEST_DIR:-}" ]; then
  TEST_MODE=1
  AI_CONFIG_DIR="$CONSTRUCTOS_AI_TEST_DIR"
else
  TEST_MODE=0
  AI_CONFIG_DIR=/etc/constructos
fi
API_ENV="$AI_CONFIG_DIR/api.env"
TMP_FILE=""
declare -A NEW_VALUES=()
declare -a NEW_ORDER=()
declare -A REMOVE_KEYS=()

say()  { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die()  { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

cleanup_tmp() {
  if [ -n "$TMP_FILE" ] && [ -e "$TMP_FILE" ]; then rm -f "$TMP_FILE"; fi
}
trap cleanup_tmp EXIT

# Checks that api.env exists and is root:deploy 0640 (only the owner checks are
# skipped in test mode), and that this runs as root.
check_api_env() {
  if [ "$TEST_MODE" = 0 ]; then
    [ "$(id -u)" = 0 ] || die "run this as root (sudo -i first)"
  fi
  [ -f "$API_ENV" ] || die "$API_ENV is missing: the server settings are made first (deploy/setup-production.sh)"
  local mode owner
  mode="$(stat -c '%a' "$API_ENV")"
  # CONSTRUCTOS_AI_TEST_MODES=0: the test runs on a file system without Unix modes.
  if [ "$TEST_MODE" = 0 ] || [ "${CONSTRUCTOS_AI_TEST_MODES:-1}" = 1 ]; then
    [ "$mode" = 640 ] || die "$API_ENV has mode $mode; expected 640. Run: chmod 0640 $API_ENV"
  fi
  if [ "$TEST_MODE" = 0 ]; then
    owner="$(stat -c '%U:%G' "$API_ENV")"
    [ "$owner" = root:deploy ] || die "$API_ENV belongs to $owner; expected root:deploy. Run: chown root:deploy $API_ENV"
  fi
}

# read_setting <KEY>: the value of the last KEY= line of api.env ('' if none).
# Never print it for ANTHROPIC_API_KEY.
read_setting() {
  awk -v key="$1" 'index($0, key "=") == 1 { v = substr($0, length(key) + 2) } END { sub(/\r$/, "", v); print v }' "$API_ENV"
}

# set_value <KEY> <value>: queued for write_api_env.
set_value() {
  if [ -z "${NEW_VALUES[$1]+set}" ]; then NEW_ORDER+=("$1"); fi
  NEW_VALUES[$1]="$2"
}

# remove_key <KEY>: queued for write_api_env.
remove_key() { REMOVE_KEYS[$1]=1; }

# write_api_env: a new api.env with the queued lines replaced (the first line of
# each key keeps its place, later duplicates are dropped), added at the end, or
# removed; every other line unchanged. Then renamed over the old file.
write_api_env() {
  local line key
  local -A written=()
  TMP_FILE="$(mktemp "$AI_CONFIG_DIR/.api.env.XXXXXX")" || die "cannot create a file in $AI_CONFIG_DIR"
  {
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]]; then
        key="${BASH_REMATCH[1]}"
        if [ -n "${REMOVE_KEYS[$key]+set}" ]; then continue; fi
        if [ -n "${NEW_VALUES[$key]+set}" ]; then
          if [ -z "${written[$key]+set}" ]; then printf '%s=%s\n' "$key" "${NEW_VALUES[$key]}"; written[$key]=1; fi
          continue
        fi
      fi
      printf '%s\n' "$line"
    done < "$API_ENV"
    for key in "${NEW_ORDER[@]}"; do
      if [ -z "${written[$key]+set}" ]; then printf '%s=%s\n' "$key" "${NEW_VALUES[$key]}"; fi
    done
  } > "$TMP_FILE" || die "could not write the new settings; $API_ENV was not changed"
  if [ "$TEST_MODE" = 0 ]; then chown root:deploy "$TMP_FILE" || die "chown failed; $API_ENV was not changed"; fi
  chmod 0640 "$TMP_FILE" || die "chmod failed; $API_ENV was not changed"
  mv -f "$TMP_FILE" "$API_ENV" || die "could not replace $API_ENV; it was not changed"
  TMP_FILE=""
}

# The same rules as the API (packages/api/src/utils/env.ts), so a value these
# scripts accept is never ignored at start-up.
KEY_RE='^sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20,250}$'
BUDGET_RE='^[0-9]{1,7}([.][0-9]{1,2})?$'
COUNT_RE='^[1-9][0-9]{0,5}$'
EMAIL_RE='^[^[:space:]@,;<>]+@[^[:space:]@,;<>]+[.][^[:space:]@,;<>]+$'
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
MODEL_RE='^claude-[a-z0-9]([a-z0-9.-]{0,62}[a-z0-9])?$'

valid_key()     { [[ "$1" =~ $KEY_RE ]]; }
valid_budget()  { [[ "$1" =~ $BUDGET_RE ]] && [[ "$1" =~ [1-9] ]]; }
valid_count()   { [[ "$1" =~ $COUNT_RE ]]; }
valid_email()   { [ "${#1}" -le 254 ] && [[ "$1" =~ $EMAIL_RE ]]; }
valid_uuid()    { [[ "$1" =~ $UUID_RE ]]; }
valid_model()   { [[ "$1" =~ $MODEL_RE ]]; }

# Whether the key line holds something shaped like an API key. Never prints it.
key_is_set() {
  local value
  value="$(read_setting ANTHROPIC_API_KEY)"
  valid_key "$value"
}

next_step() {
  info "The API reads these settings when its container is created. Deploy the commit that is"
  info "running now again (docs/AI-ACTIVATION.md): as deploy, ./deploy/deploy.sh preflight and then"
  info "./deploy/deploy.sh deploy with that commit. A docker restart keeps the old settings."
}
