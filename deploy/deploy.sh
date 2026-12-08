#!/usr/bin/env bash
# Deploys one commit of main to this server, or rolls back to an earlier
# release. Run as the deploy user. Procedure: docs/VPS-DEPLOYMENT.md.
#
#   deploy.sh preflight --commit <sha> [--confirm-database <host:port/name>]
#   deploy.sh deploy    --commit <sha> [--confirm-database <host:port/name>]
#                       [--backup-ref "<where the backup is, when it was taken>"]
#   deploy.sh rollback  [--to <sha>]
#   deploy.sh status
#
# preflight  checks the commit and CI, builds the images and shows the state of
#            the migrations. Nothing running changes.
# deploy     preflight, then: backup gate and migrations (only when migrations
#            are pending), privileges of the API role, schema check, start, health check. If the new release
#            is not healthy, the previous one is started again.
# rollback   starts an earlier release that is still on the server. It never
#            touches the database.
#
# Without a terminal (GitHub Actions) every confirmation must be an argument.
set -euo pipefail
umask 022

APP_DIR="${APP_DIR:-/opt/constructos}"
export CONFIG_DIR="${CONFIG_DIR:-/etc/constructos}"
REPO_DIR="$APP_DIR/repo"
RELEASES_DIR="$APP_DIR/releases"
KEEP_RELEASES=3
MIN_FREE_GB="${MIN_FREE_GB:-8}"
GITHUB_REPO="${GITHUB_REPO:-Max-Mudu/constructos-platform}"
GITHUB_API="${GITHUB_API:-https://api.github.com}"
# The jobs of .github/workflows/ci.yml. All must have succeeded on the commit.
REQUIRED_CHECKS=(
  "API (tsc + jest)"
  "API migrations match schema.prisma"
  "Web (tsc + jest)"
  "Web (next build)"
  "Mobile (tsc)"
)

say()  { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die()  { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

need_commands() {
  local c
  for c in git docker curl jq flock tar df awk; do
    command -v "$c" >/dev/null || die "command not found: $c (run deploy/bootstrap-vps.sh)"
  done
  docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is not installed"
}

# Reads KEY=value lines without evaluating them.
read_setting() {
  awk -v key="$2" 'index($0, key "=") == 1 { v = substr($0, length(key) + 2) } END { sub(/\r$/, "", v); print v }' "$1"
}

check_private() {
  local file="$1" mode
  [ -r "$file" ] || die "$file is missing or not readable by $(id -un)"
  mode="$(stat -c '%a' "$file")"
  case "$mode" in
    *0) ;;
    *) die "$file can be read by other users (mode $mode). Run as root: chmod 0640 $file" ;;
  esac
}

# db_target <url>: host:port/name of a PostgreSQL URL (no user, no password).
db_target() {
  local rest="${1#*://}" hostport
  rest="${rest%%[?]*}"
  rest="${rest##*@}"
  hostport="${rest%%/*}"
  [[ "$hostport" == *:* ]] || hostport="$hostport:5432"
  printf '%s/%s' "$hostport" "${rest#*/}"
}

# check_db_url <file> <key>: the URL must make Prisma verify the server's
# certificate: exactly one sslmode=require, one sslaccept=strict and one sslcert
# naming a CA file in the certs folder. Values are never printed.
check_db_url() {
  local file="$1" key="$2" url query p mode=0 accept=0 cert=0 certfile=""
  local -a params=()
  url="$(read_setting "$CONFIG_DIR/$file" "$key")"
  [ -n "$url" ] || die "$key is empty in $file"
  case "$url" in postgres://*|postgresql://*) ;; *) die "$key in $file is not a PostgreSQL URL" ;; esac
  query=""
  if [[ "$url" == *[?]* ]]; then query="${url#*[?]}"; fi
  IFS='&' read -r -a params <<<"$query"
  for p in "${params[@]}"; do
    case "$p" in
      sslmode=require)  mode=$((mode + 1)) ;;
      sslmode=*)        die "$key in $file: sslmode must be require" ;;
      sslaccept=strict) accept=$((accept + 1)) ;;
      sslaccept=*)      die "$key in $file: sslaccept must be strict" ;;
      sslcert=/etc/constructos/certs/*) cert=$((cert + 1)); certfile="${p#sslcert=/etc/constructos/certs/}" ;;
      sslcert=*)        die "$key in $file: sslcert must name a file in /etc/constructos/certs" ;;
    esac
  done
  if [ "$mode" != 1 ] || [ "$accept" != 1 ] || [ "$cert" != 1 ]; then
    die "$key in $file must verify the server certificate: exactly one each of sslmode=require, sslaccept=strict and sslcert=/etc/constructos/certs/<CA file>"
  fi
  if ! [[ "$certfile" =~ ^[A-Za-z0-9._-]+$ ]] || [ ! -r "$CONFIG_DIR/certs/$certfile" ]; then
    die "the CA file named by sslcert= in $file is not in $CONFIG_DIR/certs"
  fi
}

load_config() {
  local file key value
  check_private "$CONFIG_DIR/api.env"
  check_private "$CONFIG_DIR/migrate.env"
  [ -r "$CONFIG_DIR/stack.env" ] || die "$CONFIG_DIR/stack.env is missing"
  for key in APP_DOMAIN API_DOMAIN SITE_DOMAIN ACME_EMAIL BACKUP_CHECK_COMMAND CADDY_GLOBAL_OPTIONS; do
    value="$(read_setting "$CONFIG_DIR/stack.env" "$key")"
    export "$key=$value"
  done
  for key in APP_DOMAIN API_DOMAIN SITE_DOMAIN ACME_EMAIL; do
    [ -n "${!key}" ] || die "$key is empty in stack.env"
  done
  for key in APP_DOMAIN API_DOMAIN SITE_DOMAIN; do
    [[ "${!key}" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || die "$key must be a host name only (no https://, no path)"
  done
  # Names only; values are never printed.
  for key in DATABASE_URL JWT_SECRET JWT_REFRESH_SECRET APP_URL CORS_ORIGIN TRUST_PROXY STORAGE_DRIVER; do
    [ -n "$(read_setting "$CONFIG_DIR/api.env" "$key")" ] || die "$key is empty in api.env"
  done
  for key in APP_URL CORS_ORIGIN; do
    [ "$(read_setting "$CONFIG_DIR/api.env" "$key")" = "https://$APP_DOMAIN" ] || die "$key in api.env must be exactly https://$APP_DOMAIN"
  done
  [ "$(read_setting "$CONFIG_DIR/api.env" STORAGE_DRIVER)" = s3 ] || die "STORAGE_DRIVER in api.env must be s3: the container disk is read-only"
  for file in api.env migrate.env; do
    if grep -qE '^[A-Za-z0-9_]+=["'\'']' "$CONFIG_DIR/$file"; then
      die "$file has a quoted value. Values are taken literally: remove the quotes"
    fi
  done
  [ -z "$(read_setting "$CONFIG_DIR/api.env" MIGRATION_DATABASE_URL)" ] || die "MIGRATION_DATABASE_URL belongs in migrate.env, not in api.env"
  check_db_url api.env DATABASE_URL
  check_db_url migrate.env MIGRATION_DATABASE_URL
  # Migrations must change the database the API uses. Compared before anything runs.
  [ "$(db_target "$(read_setting "$CONFIG_DIR/api.env" DATABASE_URL)")" = "$(db_target "$(read_setting "$CONFIG_DIR/migrate.env" MIGRATION_DATABASE_URL)")" ] \
    || die "DATABASE_URL and MIGRATION_DATABASE_URL point at different databases (host, port or name)"
}

# compose <sha> <args...>: the stack exactly as that release defines it.
compose() {
  local sha="$1"; shift
  RELEASE="$sha" docker compose --project-name constructos \
    --file "$RELEASES_DIR/$sha/deploy/compose.yml" --env-file /dev/null "$@"
}

current_release()  { if [ -L "$APP_DIR/current" ];  then basename "$(readlink "$APP_DIR/current")";  fi; }
previous_release() { if [ -L "$APP_DIR/previous" ]; then basename "$(readlink "$APP_DIR/previous")"; fi; }
point()            { ln -sfn "releases/$2" "$APP_DIR/$1"; }
record()           { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$APP_DIR/releases.log"; }

verify_commit() {
  local sha="$1" response name conclusion bad=0
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "--commit must be a full 40-character commit id"
  say "Commit $sha"
  git -C "$REPO_DIR" fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main'
  git -C "$REPO_DIR" merge-base --is-ancestor "$sha" refs/remotes/origin/main 2>/dev/null \
    || die "the commit is not on origin/main"
  info "on main: $(git -C "$REPO_DIR" log -1 --format='%s (%cI)' "$sha")"

  # Public repository: no token needed. filter=latest keeps the last attempt.
  response="$(curl -fsS --max-time 30 -H 'Accept: application/vnd.github+json' \
    "$GITHUB_API/repos/$GITHUB_REPO/commits/$sha/check-runs?filter=latest&per_page=100")" \
    || die "could not read the CI results from GitHub"
  for name in "${REQUIRED_CHECKS[@]}"; do
    # Every run with this name must be green; none at all is not green.
    conclusion="$(jq -r --arg name "$name" '
      [.check_runs[] | select(.name == $name and .app.slug == "github-actions") | (.conclusion // .status)]
      | if length == 0 then "missing" else (unique | join(",")) end' <<<"$response")" \
      || die "unexpected answer from GitHub about the CI results"
    info "CI $name: $conclusion"
    [ "$conclusion" = success ] || bad=1
  done
  [ "$bad" = 0 ] || die "required CI is not green on this commit"
}

prepare_release() {
  local sha="$1" dir="$RELEASES_DIR/$1" free
  say "Release files and images"
  free="$(df -Pk "$APP_DIR" | awk 'NR==2 { print int($4 / 1048576) }')"
  [ "$free" -ge "$MIN_FREE_GB" ] || die "only $free GB free on the disk, $MIN_FREE_GB GB needed for a build"
  if [ ! -f "$dir/.complete" ]; then
    rm -rf "$dir"
    mkdir -p "$dir"
    git -C "$REPO_DIR" archive "$sha" | tar -x -C "$dir"
    touch "$dir/.complete"
  fi
  compose "$sha" config --quiet
  compose "$sha" --profile tools build
  compose "$sha" pull --quiet --ignore-buildable
  # A mistake in the proxy configuration must not reach the running proxy.
  compose "$sha" run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
    || die "the proxy configuration is not valid: check APP_DOMAIN, API_DOMAIN, SITE_DOMAIN, ACME_EMAIL and CADDY_GLOBAL_OPTIONS (three different host names)"
  info "images built for $sha"
}

# Sets PENDING to 0 or 1. Only reads the database.
migration_status() {
  local sha="$1" target code=0
  say "Migration preflight"
  target="$(compose "$sha" run --rm --no-deps -T migrate target </dev/null)" || die "migrate.env is not usable"
  info "migration target database: $target"
  if [ -z "$CONFIRM_DATABASE" ]; then
    [ -t 0 ] || die "the target database is not confirmed: --confirm-database \"$target\""
    read -r -p "    Type the target exactly to continue: " CONFIRM_DATABASE
  fi
  [ "$CONFIRM_DATABASE" = "$target" ] || die "the confirmation does not match the migration target database"
  compose "$sha" run --rm --no-deps -T migrate status --confirm-database "$target" </dev/null || code=$?
  case "$code" in
    0)  PENDING=0; info "no migration is pending" ;;
    10) PENDING=1; info "migrations are pending (listed above)" ;;
    *)  die "prisma migrate status reports a problem (above). Nothing was changed" ;;
  esac
}

backup_gate() {
  say "Backup gate"
  if [ -n "$BACKUP_CHECK_COMMAND" ]; then
    # Split on spaces on purpose: a path and plain arguments, no shell evaluation.
    local -a check
    read -r -a check <<<"$BACKUP_CHECK_COMMAND"
    "${check[@]}" || die "the backup check failed: take a backup first"
    info "the backup check passed"
  else
    info "BACKUP_CHECK_COMMAND is not set: relying on the operator's confirmation only"
  fi
  if [ -z "$BACKUP_REF" ]; then
    [ -t 0 ] || die 'migrations are pending: --backup-ref "<where the backup is, when it was taken>" is required'
    read -r -p "    Where is the backup taken for this deploy, and when was it taken? " BACKUP_REF
  fi
  [ "${#BACKUP_REF}" -ge 8 ] || die "no usable backup reference was given"
  info "backup: $BACKUP_REF"
}

migrate() {
  local sha="$1"
  say "Applying migrations to $CONFIRM_DATABASE"
  record "$sha migrate database=$CONFIRM_DATABASE backup=$BACKUP_REF"
  compose "$sha" run --rm --no-deps -T migrate deploy --confirm-database "$CONFIRM_DATABASE" </dev/null \
    || die "a migration failed. The previous release is still running. Read the output above and docs/VPS-DEPLOYMENT.md, \"When a migration fails\""
  compose "$sha" run --rm --no-deps -T migrate status --confirm-database "$CONFIRM_DATABASE" </dev/null >/dev/null \
    || die "migrations are still pending or failed after the migration step"
}

grants() {
  say "Privileges of the application role"
  compose "$1" run --rm --no-deps -T migrate grants --confirm-database "$CONFIRM_DATABASE" </dev/null \
    || die "deploy/db/grants.sql failed (above). The running release was not changed"
}

# A request that goes through the proxy on this server, with its certificate.
probe() {
  local host="$1" path="$2"
  curl -sS -o /dev/null -w '%{http_code}' --max-time 10 \
    --resolve "$host:443:127.0.0.1" "https://$host$path" 2>/dev/null || true
}

healthy() {
  local tries="${HEALTH_TRIES:-30}" i api=000 web=000 count
  for ((i = 1; i <= tries; i++)); do
    api="$(probe "$API_DOMAIN" /health)"
    web="$(probe "$APP_DOMAIN" /login)"
    if [ "$api" = 200 ] && [ "$web" = 200 ]; then
      count="$(docker ps --quiet --filter label=com.docker.compose.project=constructos --filter label=com.docker.compose.service=api | wc -l)"
      [ "$count" -eq 1 ] || { info "expected one API container, found $count"; return 1; }
      info "API /health 200, web /login 200, one API container"
      return 0
    fi
    sleep 3
  done
  info "API /health: $api, web /login: $web"
  return 1
}

start_release() {
  local sha="$1"
  say "Starting $sha"
  compose "$sha" up --detach --no-build --wait --wait-timeout 180 api web || return 1
  compose "$sha" up --detach --no-build caddy || return 1
  healthy
}

prune_releases() {
  local dir sha n=0 current previous image
  current="$(current_release)"; previous="$(previous_release)"
  while IFS= read -r dir; do
    sha="$(basename "$dir")"
    n=$((n + 1))
    if [ "$n" -le "$KEEP_RELEASES" ] || [ "$sha" = "$current" ] || [ "$sha" = "$previous" ]; then continue; fi
    for image in api web migrate; do docker image rm "constructos-$image:$sha" >/dev/null 2>&1 || true; done
    rm -rf "${RELEASES_DIR:?}/$sha"
    info "removed old release $sha"
  done < <(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2-)
  docker image prune --force >/dev/null
  docker builder prune --force --keep-storage 6GB >/dev/null 2>&1 || true
}

cmd_preflight() {
  verify_commit "$COMMIT"
  prepare_release "$COMMIT"
  migration_status "$COMMIT"
  say "Preflight passed. Nothing running was changed."
}

cmd_deploy() {
  local old
  verify_commit "$COMMIT"
  prepare_release "$COMMIT"
  migration_status "$COMMIT"
  if [ "$PENDING" = 1 ]; then
    backup_gate
    migrate "$COMMIT"
  fi
  grants "$COMMIT"
  say "Schema check with the API's own connection"
  compose "$COMMIT" run --rm --no-deps -T api node check-schema.js </dev/null \
    || die "the API's database does not match this release. The running release was not changed"

  old="$(current_release)"
  if start_release "$COMMIT"; then
    if [ -n "$old" ] && [ "$old" != "$COMMIT" ]; then point previous "$old"; fi
    point current "$COMMIT"
    touch "$RELEASES_DIR/$COMMIT"
    record "$COMMIT deployed"
    prune_releases
    say "Deployed $COMMIT"
    info "Now run the smoke tests (docs/DEPLOYMENT.md, \"Smoke tests\")."
    return 0
  fi

  record "$COMMIT failed the health check"
  say "The new release is not healthy. Last API log lines:"
  docker logs --tail 40 constructos-api 2>&1 || true
  if [ -z "$old" ] || [ "$old" = "$COMMIT" ]; then
    die "there is no other release to return to; the containers were left as they are for inspection"
  fi
  if start_release "$old"; then
    record "$old restored automatically"
    die "returned to the previous release $old, which is healthy. Migrations that were applied stay applied"
  fi
  die "the previous release $old is not healthy either: check the database and docs/VPS-DEPLOYMENT.md"
}

cmd_rollback() {
  local to="${ROLLBACK_TO:-$(previous_release)}" from image
  from="$(current_release)"
  [ -n "$to" ] || die "no previous release is recorded. Choose one with --to <sha> (deploy.sh status lists them)"
  [[ "$to" =~ ^[0-9a-f]{40}$ ]] || die "--to must be a full 40-character commit id"
  [ "$to" != "$from" ] || die "$to is already the current release"
  [ -f "$RELEASES_DIR/$to/.complete" ] || die "release $to is no longer on this server; deploy a commit of main instead"
  for image in api web; do
    docker image inspect "constructos-$image:$to" >/dev/null 2>&1 || die "the $image image of $to is no longer on this server"
  done
  start_release "$to" || die "release $to is not healthy"
  point current "$to"
  # So that a second rollback cannot return to the release just left.
  rm -f "$APP_DIR/previous"
  record "$to rolled back from ${from:-none}"
  say "Rolled back to $to. The database was not changed."
}

cmd_status() {
  info "current:  $(current_release)"
  info "previous: $(previous_release)"
  info "on disk:"
  find "$RELEASES_DIR" -mindepth 2 -maxdepth 2 -name .complete -printf '      %h\n' 2>/dev/null | sed "s#$RELEASES_DIR/##"
  if [ -f "$APP_DIR/releases.log" ]; then say "Last events"; tail -n 10 "$APP_DIR/releases.log"; fi
  say "Containers"
  docker ps --filter label=com.docker.compose.project=constructos --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
}

main() {
  local command="${1:-}"
  COMMIT="" CONFIRM_DATABASE="" BACKUP_REF="" ROLLBACK_TO="" PENDING=""
  case "$command" in
    preflight|deploy|rollback|status) shift ;;
    *) usage; exit 2 ;;
  esac
  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || { usage; exit 2; }
    case "$1" in
      --commit)           COMMIT="$2" ;;
      --confirm-database) CONFIRM_DATABASE="$2" ;;
      --backup-ref)       BACKUP_REF="$2" ;;
      --to)               ROLLBACK_TO="$2" ;;
      *) usage; exit 2 ;;
    esac
    shift 2
  done
  # A line break would forge an entry in releases.log.
  BACKUP_REF="${BACKUP_REF//[$'\r\n']/ }"

  need_commands
  mkdir -p "$RELEASES_DIR"
  if [ "$command" = status ]; then cmd_status; return; fi
  exec 9>"$APP_DIR/.deploy.lock"
  flock -n 9 || die "another deploy is running"
  load_config
  "cmd_$command"
}

# The whole file is parsed before anything runs, so updating the checkout while
# a deploy is running is safe.
main "$@"
exit
