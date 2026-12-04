#!/usr/bin/env bash
# Started by dump-in-snapshot.psql. The connection comes from PGSERVICE, PGSERVICEFILE and
# PGPASSFILE: no host, user or password is on the command line.
# psql ignores the exit code of a shell command, so it is written to a file.
set -u
rc=1
if [ -n "${BACKUP_SNAPSHOT:-}" ]; then
  pg_dump --format=custom --no-owner --no-privileges --no-password \
    --schema="$BACKUP_SCHEMA" --snapshot="$BACKUP_SNAPSHOT" --file="$BACKUP_DUMP_FILE" 1>&2
  rc=$?
fi
echo "$rc" > "$BACKUP_DUMP_STATUS"
