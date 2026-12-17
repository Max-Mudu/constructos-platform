#!/usr/bin/env bash
# Switches AI drafting of daily reports on or off in /etc/constructos/api.env.
# Run as root on the server. Procedure: docs/AI-ACTIVATION.md.
#
#   ai-switch.sh status
#   ai-switch.sh off [--dry-run]
#   ai-switch.sh on  --budget-usd <amount> --companies <company id,company id,...>
#                    [--alert-email <address>] [--daily-cap <n>] [--monthly-cap <n>]
#                    [--model <model id>] [--dry-run]
#
# on   refuses without an API key in api.env (deploy/ai/set-key.sh), a monthly
#      budget in US dollars and at least one company id (the companies that may
#      use AI drafting; how to list the ids: docs/AI-ACTIVATION.md). It sets
#      DAILY_REPORT_AI_PROVIDER=anthropic and the given limits; options left
#      out keep their lines.
# off  sets DAILY_REPORT_AI_PROVIDER=disabled and keeps the other lines.
# Both take effect when the running commit is deployed again (deploy.sh
# preflight, then deploy); a docker restart keeps the old settings.
set -euo pipefail
# shellcheck source=deploy/ai/ai-env.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ai-env.sh"

usage() { sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

AI_KEYS=(DAILY_REPORT_AI_PROVIDER DAILY_REPORT_AI_MODEL DAILY_REPORT_AI_COMPANY_ALLOWLIST DAILY_REPORT_AI_MONTHLY_BUDGET_USD
         DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY DAILY_REPORT_AI_ALERT_EMAIL)

show_status() {
  local key value
  say "AI drafting settings in $API_ENV"
  for key in "${AI_KEYS[@]}"; do
    value="$(read_setting "$key")"
    printf '    %-40s %s\n' "$key" "${value:-(not set)}"
  done
  if key_is_set; then value="set"
  elif grep -q '^ANTHROPIC_API_KEY=.' "$API_ENV"; then value="set, but not in the form of an API key"
  else value="not set"; fi
  printf '    %-40s %s\n' ANTHROPIC_API_KEY "$value (never shown)"
  info "The running API uses these only if they were in place at the last deploy."
}

[ $# -ge 1 ] || { usage >&2; exit 2; }
COMMAND="$1"; shift
DRY_RUN=0 BUDGET="" COMPANIES="" ALERT_EMAIL="" DAILY_CAP="" MONTHLY_CAP="" MODEL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --budget-usd|--companies|--alert-email|--daily-cap|--monthly-cap|--model)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in
        --budget-usd) BUDGET="$2" ;;
        --companies) COMPANIES="$2" ;;
        --alert-email) ALERT_EMAIL="$2" ;;
        --daily-cap) DAILY_CAP="$2" ;;
        --monthly-cap) MONTHLY_CAP="$2" ;;
        --model) MODEL="$2" ;;
      esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

check_api_env

case "$COMMAND" in
  status)
    show_status
    exit 0 ;;
  off)
    [ -z "$BUDGET$COMPANIES$ALERT_EMAIL$DAILY_CAP$MONTHLY_CAP$MODEL" ] || die "off takes no options other than --dry-run"
    if [ "$(read_setting DAILY_REPORT_AI_PROVIDER)" = disabled ] && [ "$(grep -c '^DAILY_REPORT_AI_PROVIDER=' "$API_ENV")" = 1 ]; then
      say "AI drafting is already off in $API_ENV (DAILY_REPORT_AI_PROVIDER=disabled). Nothing was changed."
      info "If the running API still offers it, deploy the running commit again."
      exit 0
    fi
    set_value DAILY_REPORT_AI_PROVIDER disabled ;;
  on)
    key_is_set || die "there is no API key in $API_ENV. Store one first: deploy/ai/set-key.sh. Nothing was changed."
    [ -n "$BUDGET" ] || die "--budget-usd is required: the most AI drafting may cost in a calendar month (UTC), in US dollars. Nothing was changed."
    valid_budget "$BUDGET" || die "--budget-usd must be an amount in US dollars such as 20 or 20.50. Nothing was changed."
    [ -n "$COMPANIES" ] || die "--companies is required: the ids of the companies that may use AI drafting. Nothing was changed."
    IDS=""
    IFS=',' read -r -a PARTS <<< "$COMPANIES"
    for id in "${PARTS[@]}"; do
      id="${id//[[:space:]]/}"
      id="${id,,}"
      [ -n "$id" ] || continue
      valid_uuid "$id" || die "\"$id\" is not a company id (see \"Company ids\" in docs/AI-ACTIVATION.md). Nothing was changed."
      case ",$IDS," in *",$id,"*) continue ;; esac
      IDS="${IDS:+$IDS,}$id"
    done
    [ -n "$IDS" ] || die "--companies named no company id. Nothing was changed."
    if [ -n "$ALERT_EMAIL" ]; then valid_email "$ALERT_EMAIL" || die "--alert-email must be one e-mail address. Nothing was changed."; fi
    if [ -n "$DAILY_CAP" ]; then valid_count "$DAILY_CAP" || die "--daily-cap must be a whole number above 0. Nothing was changed."; fi
    if [ -n "$MONTHLY_CAP" ]; then valid_count "$MONTHLY_CAP" || die "--monthly-cap must be a whole number above 0. Nothing was changed."; fi
    if [ -n "$MODEL" ]; then valid_model "$MODEL" || die "--model must be a Claude model id such as claude-sonnet-5-5. Nothing was changed."; fi
    set_value DAILY_REPORT_AI_PROVIDER anthropic
    set_value DAILY_REPORT_AI_MONTHLY_BUDGET_USD "$BUDGET"
    set_value DAILY_REPORT_AI_COMPANY_ALLOWLIST "$IDS"
    if [ -n "$ALERT_EMAIL" ]; then set_value DAILY_REPORT_AI_ALERT_EMAIL "$ALERT_EMAIL"; fi
    if [ -n "$DAILY_CAP" ]; then set_value DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY "$DAILY_CAP"; fi
    if [ -n "$MONTHLY_CAP" ]; then set_value DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY "$MONTHLY_CAP"; fi
    if [ -n "$MODEL" ]; then set_value DAILY_REPORT_AI_MODEL "$MODEL"; fi ;;
  *)
    usage >&2
    exit 2 ;;
esac

say "$([ "$DRY_RUN" = 1 ] && echo 'Dry run: would set' || echo 'Setting') in $API_ENV:"
for key in "${NEW_ORDER[@]}"; do info "$key=${NEW_VALUES[$key]}"; done
if [ "$COMMAND" = on ] && [ -z "$ALERT_EMAIL" ] && [ -z "$(read_setting DAILY_REPORT_AI_ALERT_EMAIL)" ]; then
  info "No --alert-email: budget alerts are written to the API log only."
fi
if [ "$DRY_RUN" = 1 ]; then
  info "Nothing was changed."
  exit 0
fi
write_api_env
info "Done."
next_step
