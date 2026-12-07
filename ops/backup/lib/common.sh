# shellcheck shell=bash
# Shared by the backup and restore scripts. Source it after `set -Eeuo pipefail`.

umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JOB="${JOB:-backup}"
WORK=""
LAST_STEP="starting"

log() { printf '%s [%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$JOB" "$*" >&2; }
step() { LAST_STEP="$*"; log "$*"; }
die() { LAST_STEP="$*"; log "ERROR: $*"; exit 1; }

# The settings file holds credentials: it must belong to the account (or root) and be closed to others.
load_config() {
  local file="$1" mode
  [ -f "$file" ] || die "settings file not found: $file"
  if [ "$(uname -s)" = "Linux" ]; then
    mode="$(stat -c %a "$file")"
    case "$mode" in *00|*40) ;; *) die "$file must not be readable by other users (chmod 600, or 640 with a private group)";; esac
  fi
  set -a
  # shellcheck disable=SC1090
  . "$file"
  set +a
}

need() {
  local c
  for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "required program not found: $c"; done
}

need_var() {
  local v
  for v in "$@"; do [ -n "${!v:-}" ] || die "$v is not set"; done
}

# libpq ignores a password file that others can read, and then fails in a confusing way.
check_pg_files() {
  need_var PGSERVICEFILE PGPASSFILE
  local f mode
  for f in "$PGSERVICEFILE" "$PGPASSFILE"; do
    [ -f "$f" ] || die "file not found: $f"
    if [ "$(uname -s)" = "Linux" ]; then
      mode="$(stat -c %a "$f")"
      case "$mode" in 600|400) ;; *) die "$f must have mode 600";; esac
    fi
  done
  if grep -qiE '^[[:space:]]*password[[:space:]]*=' "$PGSERVICEFILE"; then
    die "PGSERVICEFILE holds a password: move it to PGPASSFILE"
  fi
  # A connection string or a password in the environment would win over the files.
  unset PGPASSWORD PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE DATABASE_URL
}

# One run at a time per job. The lock disappears with the process.
take_lock() {
  mkdir -p "$STATE_DIR"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$STATE_DIR/$JOB.lock"
    flock -n 9 || die "another $JOB run is still active"
  elif [ "$(uname -s)" = "Linux" ]; then
    die "required program not found: flock"
  else
    log "flock is not available here: running without a lock"
  fi
}

# notify <ok|warn|fail> <message>: calls NOTIFY_HOOK with status, job and message.
notify() {
  [ "${NOTIFY_HOOK:-}" = "none" ] && return 0
  "$NOTIFY_HOOK" "$1" "$JOB" "$2" >&2 || log "WARNING: the notification hook failed"
}

on_exit() {
  local rc=$?
  trap - EXIT
  [ -n "$WORK" ] && rm -rf "$WORK"
  if [ "$rc" -ne 0 ]; then
    log "FAILED (exit $rc) at: $LAST_STEP"
    if [ -n "${NOTIFY_HOOK:-}" ]; then
      if [ "$rc" -eq 4 ]; then notify warn "$LAST_STEP"; else notify fail "exit $rc at: $LAST_STEP"; fi
    fi
  fi
  exit "$rc"
}

start_work() {
  mkdir -p "$WORK_DIR"
  # A run that was killed cannot clean up after itself: remove its leftovers.
  find "$WORK_DIR" -mindepth 1 -maxdepth 1 -type d -name 'run.*' -mmin +1440 -exec rm -rf {} +
  WORK="$(mktemp -d "$WORK_DIR/run.XXXXXXXX")"
  # Native programs on Windows need a Windows path; on Linux this changes nothing.
  if command -v cygpath >/dev/null 2>&1; then WORK="$(cygpath -m "$WORK")"; fi
}

trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
