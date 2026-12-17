#!/usr/bin/env bash
# Stores the Anthropic API key for AI drafting in /etc/constructos/api.env.
# Run as root on the server, in a terminal. Procedure: docs/AI-ACTIVATION.md.
#
#   set-key.sh             asks for the key (typed or pasted; not shown), checks
#                          its form and writes it as ANTHROPIC_API_KEY
#   set-key.sh --dry-run   the same checks; writes nothing
#   set-key.sh --remove    deletes the ANTHROPIC_API_KEY line
#
# The key is never an argument, never shown and never logged. It does not
# switch AI drafting on (deploy/ai/ai-switch.sh does), and the API uses a new
# key only after the running commit is deployed again.
set -euo pipefail
# shellcheck source=deploy/ai/ai-env.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ai-env.sh"

usage() { sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

DRY_RUN=0 REMOVE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --remove) REMOVE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

check_api_env

if [ "$REMOVE" = 1 ]; then
  if ! grep -q '^ANTHROPIC_API_KEY=' "$API_ENV"; then
    say "No ANTHROPIC_API_KEY line in $API_ENV. Nothing was changed."
    exit 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    say "Dry run: would delete the ANTHROPIC_API_KEY line from $API_ENV. Nothing was changed."
    exit 0
  fi
  remove_key ANTHROPIC_API_KEY
  write_api_env
  say "ANTHROPIC_API_KEY deleted from $API_ENV."
  if [ "$(read_setting DAILY_REPORT_AI_PROVIDER)" = anthropic ]; then
    info "DAILY_REPORT_AI_PROVIDER is still anthropic: after the next deploy AI drafting is unavailable"
    info "(no key). Switch it off as well: deploy/ai/ai-switch.sh off"
  fi
  next_step
  info "Also delete the key in the Claude Console (API keys) if it is no longer used."
  exit 0
fi

KEY_VALUE=""
if [ "$TEST_MODE" = 1 ]; then
  IFS= read -r KEY_VALUE || die "no key was given"
else
  [ -t 0 ] || die "run this in a terminal: the key is typed or pasted here, never passed as an argument or a file"
  IFS= read -r -s -p "Paste the Anthropic API key (it is not shown), then press Enter: " KEY_VALUE || die "the input ended"
  printf '(hidden)\n' >&2
fi
KEY_VALUE="${KEY_VALUE%$'\r'}"
KEY_VALUE="${KEY_VALUE#"${KEY_VALUE%%[![:space:]]*}"}"
KEY_VALUE="${KEY_VALUE%"${KEY_VALUE##*[![:space:]]}"}"

case "$KEY_VALUE" in
  '') die "no key was given. Nothing was changed." ;;
  sk-ant-admin*) die "that is an Admin API key, which cannot draft reports. Create an ordinary API key in the AI drafting workspace. Nothing was changed." ;;
esac
valid_key "$KEY_VALUE" || die "that does not look like an Anthropic API key (sk-ant-api..., letters, digits, - and _ only). Nothing was changed."

say "The key has the expected form (${#KEY_VALUE} characters; not shown)."
if [ "$(read_setting ANTHROPIC_API_KEY)" = "$KEY_VALUE" ]; then
  KEY_VALUE=""
  info "It is the key already in $API_ENV. Nothing was changed."
  exit 0
fi
if [ "$DRY_RUN" = 1 ]; then
  KEY_VALUE=""
  info "Dry run: would write it as ANTHROPIC_API_KEY in $API_ENV. Nothing was changed."
  exit 0
fi
set_value ANTHROPIC_API_KEY "$KEY_VALUE"
KEY_VALUE=""
write_api_env
info "Written as ANTHROPIC_API_KEY in $API_ENV (root:deploy, 0640)."
if [ "$(read_setting DAILY_REPORT_AI_PROVIDER)" = anthropic ]; then
  info "AI drafting is switched on: the new key is used after the next deploy."
else
  info "AI drafting is still off. To switch it on: deploy/ai/ai-switch.sh on ... (docs/AI-ACTIVATION.md)."
fi
next_step
