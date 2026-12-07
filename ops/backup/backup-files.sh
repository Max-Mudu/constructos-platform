#!/usr/bin/env bash
# Copies every object of the application's private bucket to independent storage, encrypted with
# the public key, and writes a manifest that links database file keys to the copies.
#
#   backup-files.sh [--config /etc/constructos-backup/backup.env]
#
# Only new or changed objects are uploaded. A copy is never overwritten: a changed object gets a
# new name, so earlier versions stay until the retention tool removes them.
# Exit codes: 0 done; 4 done, but the database names files the bucket does not have; else failed.
set -Eeuo pipefail
JOB="backup-files"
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
need_var NOTIFY_HOOK STATE_DIR WORK_DIR PGSERVICE ENCRYPT_PUBLIC_KEY_FILE BACKUP_STORE SOURCE_STORE
export BACKUP_SCHEMA="${BACKUP_SCHEMA:-public}"
check_pg_files
need node psql find mktemp
take_lock
start_work

step "check that the backup storage keeps earlier versions"
node "$HERE/lib/cli.js" check-protection BACKUP

step "copy files"
rc=0
node "$HERE/lib/files-backup.js" "$WORK" > "$WORK/result.txt" || rc=$?
cat "$WORK/result.txt" >&2
message="$(tail -n 1 "$WORK/result.txt")"
if [ "$rc" -ne 0 ]; then LAST_STEP="${message:-file backup failed}"; exit "$rc"; fi
log "$message"
notify ok "$message"
