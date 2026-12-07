#!/usr/bin/env bash
# Example notification hook: notify.sh <ok|warn|fail> <job> <message>
# It reads two webhook addresses from files, so that they are not on a command line:
#   heartbeat-<job>.url  called after every good run; the monitoring service alerts when it stays away
#   alert.url            receives a short JSON text for a warning or a failure
set -euo pipefail
dir="/etc/constructos-backup"
status="${1:?}" job="${2:?}" message="${3:-}"
send() { # send <url file> [curl arguments...]
  local file="$1"; shift
  [ -f "$file" ] || { echo "no $file" >&2; return 1; }
  printf 'url = "%s"\n' "$(cat "$file")" | curl --silent --show-error --fail --max-time 20 --retry 3 -K - "$@" > /dev/null
}
if [ "$status" = "ok" ]; then
  send "$dir/heartbeat-$job.url"
else
  text="$(printf '%s %s: %s' "$status" "$job" "$message" | tr -d '"\\' | tr '[:cntrl:]' ' ' | cut -c1-500)"
  send "$dir/alert.url" -H 'content-type: application/json' --data-binary "{\"text\":\"$text\"}"
fi
