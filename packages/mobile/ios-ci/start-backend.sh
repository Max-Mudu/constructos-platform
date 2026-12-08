#!/usr/bin/env bash
# Starts a throwaway PostgreSQL and the API on this runner, applies the Prisma
# migrations and creates one company with its admin, then (seed-fixture.mjs)
# a project manager, a site supervisor and the records the flows read.
# The password is generated here, masked in the log and never printed.
set -euo pipefail
: "${OUT:?}" "${RUNNER_TEMP:?}" "${DATABASE_URL:?}"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../../.." && pwd)"
API_ORIGIN="http://localhost:3001"
DB_NAME="constructos_ios_ci"
# shellcheck source=api-ctl.sh
. "$HERE/api-ctl.sh"

show_logs() {
  echo "--- api.log (last 60 lines)"
  tail -n 60 "$OUT/logs/api.log" 2>/dev/null | scrub_log || true
  echo "--- postgres.log (last 30 lines)"
  tail -n 30 "$OUT/logs/postgres.log" 2>/dev/null || true
}
trap show_logs ERR

# PostgreSQL 16 (same major version as ci.yml).
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1
PG_FORMULA="postgresql@16"
# Before it installs anything, brew reads one of its own files inside the
# macOS sandbox, allowing 10 seconds, and stops if that fails ("Homebrew's
# files could not be checked inside the macOS sandbox"). It did in three
# jobs of runs 47937039724 and 47953638300 (its re-run included), one to
# three minutes into this step and before any download; the 10-second limit
# on a busy runner is the likely cause. Nothing is installed by then, so the
# install is tried up to three times, 30 seconds apart. A failed try leaves
# brew's error annotation on the run even when a later try succeeds.
if ! brew list --versions "$PG_FORMULA" >/dev/null 2>&1; then
  tries=1
  until brew install "$PG_FORMULA"; do
    if [ "$tries" -ge 3 ]; then
      echo "::error::brew install $PG_FORMULA failed $tries times"
      exit 1
    fi
    echo "::warning::brew install $PG_FORMULA failed on try $tries of 3 (load $(sysctl -n vm.loadavg 2>/dev/null || echo unknown)); trying again in 30 s"
    tries=$((tries + 1))
    sleep 30
  done
  [ "$tries" = 1 ] || echo "::notice::brew install $PG_FORMULA succeeded on try $tries of 3"
fi
PG_BIN="$(brew --prefix "$PG_FORMULA")/bin"
"$PG_BIN/postgres" --version

PGDATA_DIR="$RUNNER_TEMP/pgdata"
# Trust authentication, loopback only: nothing outside this runner can connect.
"$PG_BIN/initdb" -D "$PGDATA_DIR" -U postgres --auth=trust -E UTF8 --locale=C > "$OUT/logs/postgres-initdb.log"
"$PG_BIN/pg_ctl" -D "$PGDATA_DIR" -l "$OUT/logs/postgres.log" -o "-p 5432 -c listen_addresses=localhost" -w start
"$PG_BIN/createdb" -h localhost -p 5432 -U postgres "$DB_NAME"

# Schema.
cd "$REPO_ROOT/packages/api"
npx prisma generate
npx prisma migrate deploy

# How long one password check takes on this runner right now. The simulator
# was asked to boot in the previous step and its first boot can take the CPUs
# for minutes: in run 44535956687 one check took up to 11 s here, and on
# another runner a password hash took 30 s, a transaction passed its 5 s
# limit and the seeding below failed with HTTP 500.
echo "Runner: $(sysctl -n hw.ncpu) CPUs, $(( $(sysctl -n hw.memsize) / 1073741824 )) GB, time zone offset $(date +%z)"
node "$HERE/bcrypt-bench.mjs" "before the build, simulator still booting"

# So let the simulator finish booting before the API is started and seeded
# (launch.sh waited for this anyway, later). At most 10 minutes.
if [ -n "${SIM_UDID:-}" ]; then
  echo "Waiting for the simulator to finish booting before the API is started"
  BOOT_WAIT_START="$(date +%s)"
  perl -e 'alarm shift; exec @ARGV' 600 xcrun simctl bootstatus "$SIM_UDID" -b 2>&1 | tail -n 2 || true
  echo "Simulator boot wait ended after $(( $(date +%s) - BOOT_WAIT_START )) s"
  node "$HERE/bcrypt-bench.mjs" "before the build, simulator booted"
fi

# The API's environment (the throwaway database and the dummy CI values from
# the workflow), saved so later steps can restart it. Never printed.
( umask 077
  for name in NODE_ENV DATABASE_URL JWT_SECRET JWT_REFRESH_SECRET STORAGE_DRIVER DAILY_REPORT_AI_PROVIDER; do
    printf '%s=%q\n' "$name" "${!name:-}"
  done > "$RUNNER_TEMP/api.env" )

# API on localhost:3001, with the request-timing preload.
if ! api_start; then
  show_logs
  exit 1
fi

# Test company and user. Letters and digits only, with an upper-case letter
# and a digit to satisfy the password rules. Valid only for the database on
# this runner.
SMOKE_PASSWORD="Aa1$(openssl rand -hex 12)"
echo "::add-mask::$SMOKE_PASSWORD"
SMOKE_EMAIL="ios-ci-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-0}@example.com"
( umask 077; printf 'SMOKE_EMAIL=%s\nSMOKE_PASSWORD=%s\n' "$SMOKE_EMAIL" "$SMOKE_PASSWORD" > "$RUNNER_TEMP/smoke-credentials" )

# post <path> <json>: prints only the HTTP status, never the response body.
post() {
  curl -sS -o /dev/null -w '%{http_code}' -X POST "$API_ORIGIN/api/v1$1" -H 'Content-Type: application/json' --data "$2"
}

code="$(post /auth/register "{\"email\":\"$SMOKE_EMAIL\",\"password\":\"$SMOKE_PASSWORD\",\"firstName\":\"Ios\",\"lastName\":\"Smoke\",\"companyName\":\"iOS CI Smoke Co\"}")"
echo "Create test company and user: HTTP $code"
[ "$code" = 201 ]

code="$(post /auth/login "{\"email\":\"$SMOKE_EMAIL\",\"password\":\"$SMOKE_PASSWORD\"}")"
echo "API login with the generated password: HTTP $code"
[ "$code" = 200 ]

code="$(post /auth/login "{\"email\":\"$SMOKE_EMAIL\",\"password\":\"Wrong-password-1\"}")"
echo "API login with a wrong password: HTTP $code"
[ "$code" = 401 ]

# Project manager, site supervisor and the records the flows read. Appends
# PM_EMAIL and SUP_EMAIL to the credentials file.
API_ORIGIN="$API_ORIGIN" node "$REPO_ROOT/packages/mobile/ios-ci/seed-fixture.mjs" \
  "$RUNNER_TEMP/smoke-credentials" "$RUNNER_TEMP/fixture.json"

echo "Backend ready: PostgreSQL on localhost:5432, API on $API_ORIGIN, test user $SMOKE_EMAIL"
