#!/usr/bin/env bash
# Restores a database backup into a NEW, EMPTY database. Run it on a trusted machine that holds the
# private key, never on the server that makes the backups.
#
#   restore-db.sh --config restore.env --target-service <name> --out <new directory> \
#                 [--backup <daily|weekly|monthly>/<stamp> | --backup latest] \
#                 [--any-name] --confirm-target <host:port/database>
#
# Without --confirm-target it shows the backup and the target, and stops.
# It never drops, cleans or overwrites anything: pg_restore runs in one transaction without
# --clean, so a failure leaves the target empty. The database itself is created by you beforehand.
set -Eeuo pipefail
JOB="restore-db"
# shellcheck source=lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

CONFIG="" SERVICE="" OUT="" BACKUP="latest" CONFIRM="" ANY_NAME="no"
while [ $# -gt 0 ]; do
  case "$1" in
    --config) CONFIG="${2:?}"; shift 2;;
    --target-service) SERVICE="${2:?}"; shift 2;;
    --out) OUT="${2:?}"; shift 2;;
    --backup) BACKUP="${2:?}"; shift 2;;
    --confirm-target) CONFIRM="${2:?}"; shift 2;;
    --any-name) ANY_NAME="yes"; shift;;
    *) die "unknown argument: $1";;
  esac
done
[ -n "$CONFIG" ] && [ -n "$SERVICE" ] && [ -n "$OUT" ] || die "--config, --target-service and --out are required"

load_config "$CONFIG"
need_var BACKUP_STORE DECRYPT_IDENTITY_FILE LIVE_DATABASES
export BACKUP_SCHEMA="${BACKUP_SCHEMA:-public}"
check_pg_files
need node psql pg_restore grep
export PGSERVICE="$SERVICE"
started="$(date +%s)"

[ ! -e "$OUT" ] || [ -z "$(ls -A "$OUT")" ] || die "$OUT is not empty: choose a new directory"
mkdir -p "$OUT"
if command -v cygpath >/dev/null 2>&1; then OUT="$(cygpath -m "$(cd "$OUT" && pwd)")"; fi
step "find backup $BACKUP"
node "$HERE/lib/fetch-db.js" manifest "$BACKUP" "$OUT"

step "check the target"
rc=0
TARGET_CONFIRM="$CONFIRM" TARGET_ANY_NAME="$ANY_NAME" node "$HERE/lib/check-target-db.js" "$OUT/manifest.json" || rc=$?
if [ "$rc" -ne 0 ]; then
  rm -f "$OUT/manifest.json" "$OUT/tier.txt"
  LAST_STEP="the target was refused; nothing was downloaded or changed"
  exit "$rc"
fi

step "download, check and decrypt"
node "$HERE/lib/fetch-db.js" data "$OUT"

# The public schema exists in every new database; the archive must not create it a second time.
pg_restore --list "$OUT/db.dump" > "$OUT/toc.txt"
grep -vE '^[0-9]+; [0-9]+ [0-9]+ (SCHEMA - |COMMENT - SCHEMA )public( |$)' "$OUT/toc.txt" > "$OUT/restore-list.txt"
step "restore (one transaction)"
pg_restore --no-password --no-owner --no-privileges --exit-on-error --single-transaction \
  --use-list="$OUT/restore-list.txt" --dbname="service=$SERVICE" "$OUT/db.dump"
step "update planner statistics"
psql -X -w -q -v ON_ERROR_STOP=1 -c "ANALYZE"
log "restored in $(( $(date +%s) - started )) s. Next: verify-restore.js --expected $OUT/fingerprint.tsv --target-service $SERVICE"
log "$OUT holds readable data: delete it when the verification is finished"
