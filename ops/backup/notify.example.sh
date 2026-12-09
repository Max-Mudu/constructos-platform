#!/usr/bin/env bash
# Example notification hook: notify.sh <ok|warn|fail> <job> <message>
# It reads two webhook addresses from files, so that they are not on a command line:
#   heartbeat-<job>.url  called after every good run; the monitoring service alerts when it stays away
#   alert.url            receives a short JSON text for a warning or a failure
set -euo pipefail
dir="/etc/constructos-backup"
status="${1:?}" job="${2:?}" message="${3:-}"
call() { # call <url> [curl arguments...]
  local url="$1"; shift
  printf 'url = "%s"\n' "$url" | curl --silent --show-error --fail --max-time 20 --retry 3 -K - "$@" > /dev/null
}
read_url() { # read_url <url file>
  [ -f "$1" ] || { echo "no $1" >&2; return 1; }
  cat "$1"
}
if [ "$status" = "ok" ]; then
  url="$(read_url "$dir/heartbeat-$job.url")"
  call "$url"
else
  text="$(printf '%s %s: %s' "$status" "$job" "$message" | tr -d '"\\' | tr '[:cntrl:]' ' ' | cut -c1-500)"
  alert="$(read_url "$dir/alert.url")"
  # Healthchecks e-mails only when a check changes state. If an earlier alert left the
  # alert check down, a plain ping first sets it up again, so this alert is a new "down"
  # and is e-mailed. Give the alert check an e-mail integration that reports "down" only.
  case "$alert" in */fail) call "${alert%/fail}" || true ;; esac
  call "$alert" -H 'content-type: application/json' --data-binary "{\"text\":\"$text\"}"
fi
