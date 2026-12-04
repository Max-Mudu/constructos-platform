#!/usr/bin/env bash
# Restores the stored files into a NEW, EMPTY bucket or directory (TARGET_* settings). Run it on a
# trusted machine that holds the private key.
#
#   restore-files.sh --config restore.env --out <new directory> \
#                    [--after <database backup, as daily/<stamp>> | --backup <stamp> | --backup latest] \
#                    [--any-name] --confirm-target <s3:host/bucket or dir:path>
#
# Without --confirm-target it shows the backup and the target, and stops. Nothing is ever deleted or overwritten.
set -Eeuo pipefail
JOB="restore-files"
# shellcheck source=lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

CONFIG="" OUT="" BACKUP="latest" CONFIRM="" ANY_NAME="no"
while [ $# -gt 0 ]; do
  case "$1" in
    --config) CONFIG="${2:?}"; shift 2;;
    --out) OUT="${2:?}"; shift 2;;
    --backup) BACKUP="${2:?}"; shift 2;;
    --after) BACKUP="after:${2:?}"; shift 2;;
    --confirm-target) CONFIRM="${2:?}"; shift 2;;
    --any-name) ANY_NAME="yes"; shift;;
    *) die "unknown argument: $1";;
  esac
done
[ -n "$CONFIG" ] && [ -n "$OUT" ] || die "--config and --out are required"
load_config "$CONFIG"
need_var BACKUP_STORE TARGET_STORE DECRYPT_IDENTITY_FILE LIVE_STORAGE
need node
[ ! -e "$OUT" ] || [ -z "$(ls -A "$OUT")" ] || die "$OUT is not empty: choose a new directory"
mkdir -p "$OUT"
if command -v cygpath >/dev/null 2>&1; then OUT="$(cygpath -m "$(cd "$OUT" && pwd)")"; fi
step "restore files from backup $BACKUP"
TARGET_CONFIRM="$CONFIRM" TARGET_ANY_NAME="$ANY_NAME" node "$HERE/lib/files-restore.js" "$BACKUP" "$OUT"
