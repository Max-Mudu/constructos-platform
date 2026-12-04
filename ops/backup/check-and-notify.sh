#!/usr/bin/env bash
# Runs the local age check and calls NOTIFY_HOOK when the last good backup is too old or incomplete.
#   check-and-notify.sh [--config /etc/constructos-backup/backup.env]
set -Eeuo pipefail
JOB="backup-check"
# shellcheck source=lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"
CONFIG="/etc/constructos-backup/backup.env"
if [ "${1:-}" = "--config" ]; then CONFIG="${2:?}"; fi
load_config "$CONFIG"
need_var NOTIFY_HOOK STATE_DIR
need node
rc=0
out="$(node "$HERE/check-backup.js" state)" || rc=$?
printf '%s\n' "$out" >&2
if [ "$rc" -ne 0 ]; then
  LAST_STEP="$(printf '%s\n' "$out" | grep -v '^OK' | tr '\n' ';')"
  [ "$rc" -ne 1 ] || rc=4
  exit "$rc"
fi
notify ok "backups are recent"
