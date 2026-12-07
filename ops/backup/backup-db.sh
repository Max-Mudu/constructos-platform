#!/usr/bin/env bash
# Database backup: pg_dump (custom format) + fingerprint of the same moment, encrypted with a
# public key, uploaded to independent storage.
#
#   backup-db.sh [--config /etc/constructos-backup/backup.env]
#
# Exit code 0 only when every object is uploaded. Any failure calls NOTIFY_HOOK.
# Uploaded names: db/<daily|weekly|monthly>/<UTC time>-<random>.{dump.<ext>,fingerprint.tsv.<ext>,manifest.json}
# The manifest is uploaded last: a backup without a manifest is incomplete.
set -Eeuo pipefail
JOB="backup-db"
# shellcheck source=lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

CONFIG="/etc/constructos-backup/backup.env"
while [ $# -gt 0 ]; do
  case "$1" in
    --config) CONFIG="${2:?}"; shift 2;;
    *) die "unknown argument: $1";;
  esac
done

load_config "$CONFIG"
need_var NOTIFY_HOOK STATE_DIR WORK_DIR PGSERVICE ENCRYPT_PUBLIC_KEY_FILE BACKUP_STORE
export BACKUP_SCHEMA="${BACKUP_SCHEMA:-public}"
check_pg_files
need node psql pg_dump pg_restore find mktemp grep
take_lock
start_work
started="$(date +%s)"
CLI="$HERE/lib/cli.js"
ext="$(node "$CLI" extension)"

step "check that the backup storage keeps earlier versions"
node "$CLI" check-protection BACKUP

step "dump and fingerprint (service $PGSERVICE)"
export BACKUP_DUMP_FILE="$WORK/db.dump" BACKUP_DUMP_STATUS="$WORK/dump.status"
( cd "$HERE/sql" && psql -X -w -v schema="$BACKUP_SCHEMA" -f dump-in-snapshot.psql ) > "$WORK/fingerprint.tsv"
[ "$(cat "$WORK/dump.status" 2>/dev/null || echo missing)" = "0" ] || die "pg_dump failed (its message is above)"

step "check that the archive is readable and complete"
pg_restore --list "$WORK/db.dump" > "$WORK/toc.txt"
tables_dumped="$(grep -c ' TABLE DATA ' "$WORK/toc.txt" || true)"
tables_found="$(grep -c '^table' "$WORK/fingerprint.tsv" || true)"
[ "$tables_found" -gt 0 ] || die "the fingerprint lists no tables"
[ "$tables_dumped" = "$tables_found" ] || die "the archive holds $tables_dumped tables, the database $tables_found"

step "encrypt"
node "$CLI" encrypt "$WORK/db.dump" "$WORK/db.dump.$ext"
node "$CLI" encrypt "$WORK/fingerprint.tsv" "$WORK/fingerprint.tsv.$ext"

stamp="$(date -u +%Y%m%dT%H%M%SZ)-$(node -p 'require("crypto").randomBytes(3).toString("hex")')"
node "$CLI" db-manifest "$WORK" "$stamp" "$ext" "$tables_found"
rm -f "$WORK/db.dump" "$WORK/fingerprint.tsv"

# Every run goes to "daily"; the first good run of an ISO week and of a month is also kept longer.
tiers="daily"
week="$(date -u +%G-W%V)"; month="$(date -u +%Y-%m)"
[ "$(cat "$STATE_DIR/last-weekly" 2>/dev/null || true)" = "$week" ] || tiers="$tiers weekly"
[ "$(cat "$STATE_DIR/last-monthly" 2>/dev/null || true)" = "$month" ] || tiers="$tiers monthly"
for tier in $tiers; do
  step "upload to $tier"
  node "$CLI" put BACKUP "db/$tier/$stamp.dump.$ext" "$WORK/db.dump.$ext"
  node "$CLI" put BACKUP "db/$tier/$stamp.fingerprint.tsv.$ext" "$WORK/fingerprint.tsv.$ext"
  node "$CLI" put BACKUP "db/$tier/$stamp.manifest.json" "$WORK/manifest.json"
  case "$tier" in
    weekly) printf '%s\n' "$week" > "$STATE_DIR/last-weekly";;
    monthly) printf '%s\n' "$month" > "$STATE_DIR/last-monthly";;
  esac
done

step "record the result"
cp "$WORK/manifest.json" "$STATE_DIR/last-good-db.json.new"
mv "$STATE_DIR/last-good-db.json.new" "$STATE_DIR/last-good-db.json"
# The manifest hash goes into the notification: an independent record to check a backup against
# before it is used for a real recovery.
manifest_sha="$(node "$CLI" sha256 "$WORK/manifest.json")"
message="database backup $stamp done: $tables_found tables, manifest sha256 $manifest_sha, $(( $(date +%s) - started )) s, tiers: $tiers"
log "$message"
notify ok "$message"
