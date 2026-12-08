#!/usr/bin/env bash
# End-to-end test of deploy.sh, compose.yml, the images and the Caddyfile.
# Runs on a throwaway machine only (the "Deploy check" workflow): it needs ports
# 80, 443 and 5432, and Docker. It starts its own PostgreSQL with TLS.
#
# Environment: PG_HOST (this machine's address as the containers see it).
set -euo pipefail

[ "${CI:-}" = true ] || { echo "stack-test.sh only runs on a CI machine" >&2; exit 1; }
SOURCE="$(git rev-parse --show-toplevel)"
HERE="$SOURCE/deploy/test"
WORK="$(mktemp -d)"
export APP_DIR="$WORK/app" CONFIG_DIR="$WORK/config" GITHUB_API=http://127.0.0.1:9100
export CURL_HOME="$WORK" HEALTH_TRIES=20 MIN_FREE_GB=4
APP=app.constructos.test
API=api.constructos.test
SITE=constructos.test
DB="$PG_HOST:5432/deploy_main"
HOST_IP="$(ip -4 route get 1.1.1.1 | awk '{ for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1) }')"
SPOOF=203.0.113.9
PASSED=0

pass() { PASSED=$((PASSED + 1)); echo "PASS $*"; }
bad()  { echo "FAIL $*" >&2; docker ps -a >&2 || true; docker logs --tail 60 constructos-api >&2 || true; docker logs --tail 60 constructos-caddy >&2 || true; exit 1; }

# expect_stop <description> <text in the output> <command...>
expect_stop() {
  local what="$1" text="$2"; shift 2
  if "$@" > "$WORK/out" 2>&1 < /dev/null; then cat "$WORK/out"; bad "$what: the command succeeded"; fi
  grep -qF -- "$text" "$WORK/out" || { cat "$WORK/out"; bad "$what: the output does not contain: $text"; }
  pass "$what"
}
expect_ok() {
  local what="$1"; shift
  "$@" > "$WORK/out" 2>&1 < /dev/null || { cat "$WORK/out"; bad "$what"; }
  cat "$WORK/out"
  pass "$what"
}
# Requests arrive from the machine's own address, not from 127.0.0.1.
req() { local host="$1" path="$2"; shift 2; curl -sS --max-time 60 --resolve "$host:443:$HOST_IP" "$@" "https://$host$path"; }
code() { req "$@" -o /dev/null -w '%{http_code}'; }
equals() { [ "$2" = "$3" ] || bad "$1: expected $3, got $2"; pass "$1 ($3)"; }

# Caddy's local certificate authority is not trusted by the machine.
echo insecure > "$WORK/.curlrc"

# ── A local origin whose main holds the releases under test ──────────────────
git clone --quiet "$SOURCE" "$WORK/work"
cd "$WORK/work"
git config user.name test; git config user.email test@example.invalid
git checkout --quiet -B main
A="$(git rev-parse HEAD)"
git commit --quiet --allow-empty -m 'second release'; B="$(git rev-parse HEAD)"
sed -i '1i process.exit(3);' packages/api/src/server.ts
git commit --quiet -am 'a release that cannot start'; BROKEN="$(git rev-parse HEAD)"
git checkout --quiet -b other "$A"
git commit --quiet --allow-empty -m 'not on main'; OFF_MAIN="$(git rev-parse HEAD)"
git clone --quiet --bare "$WORK/work" "$WORK/origin.git"
mkdir -p "$APP_DIR" "$CONFIG_DIR" "$WORK/checks"
git clone --quiet --branch main "$WORK/origin.git" "$APP_DIR/repo"
git -C "$APP_DIR/repo" fetch --quiet origin other
cd "$APP_DIR/repo"
DEPLOY="$APP_DIR/repo/deploy/deploy.sh"

node "$HERE/fake-github.js" "$WORK/checks" & FAKE=$!
trap 'kill $FAKE 2>/dev/null || true; docker rm -f test-pg >/dev/null 2>&1 || true' EXIT
curl -s --retry 20 --retry-delay 1 --retry-connrefused -o /dev/null http://127.0.0.1:9100/
checks() { # <sha> <conclusion of the web build>
  jq -n --arg web "$2" '{check_runs: ([
    "API (tsc + jest)", "API migrations match schema.prisma", "Web (tsc + jest)", "Mobile (tsc)"
    ] | map({name: ., status: "completed", conclusion: "success", app: {slug: "github-actions"}}))
    + [{name: "Web (next build)", status: "completed", conclusion: $web, app: {slug: "github-actions"}}]}' > "$WORK/checks/$1.json"
}

# ── PostgreSQL with TLS, a CA of its own, and the application role ───────────
PG_PASSWORD="$(openssl rand -hex 16)"; APP_PASSWORD="$(openssl rand -hex 16)"
mkdir -p "$WORK/pgtls" "$CONFIG_DIR/certs"
cd "$WORK/pgtls"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=test-db-ca -keyout ca.key -out ca.crt 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=other-ca -keyout other.key -out other.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=db -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=IP:%s\n' "$PG_HOST" > san.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile san.ext -out server.crt 2>/dev/null
cp ca.crt "$CONFIG_DIR/certs/db-ca.crt"; cp other.crt "$CONFIG_DIR/certs/other-ca.crt"
chmod 0644 server.crt server.key
docker run -d --name test-pg -p 5432:5432 -e POSTGRES_PASSWORD="$PG_PASSWORD" -e POSTGRES_DB=deploy_main \
  -v "$WORK/pgtls:/tls:ro" --entrypoint sh postgres:17-alpine -c \
  'install -o postgres -m 600 /tls/server.key /tmp/k && install -o postgres -m 644 /tls/server.crt /tmp/c &&
   exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/c -c ssl_key_file=/tmp/k' >/dev/null
for _ in $(seq 60); do docker exec test-pg pg_isready -q -U postgres -d deploy_main && break; sleep 1; done
sleep 2
psql_() { docker exec -i test-pg psql -v ON_ERROR_STOP=1 -q -U postgres "$@"; }
psql_ -c 'CREATE DATABASE deploy_other'
psql_ -d deploy_main < "$SOURCE/deploy/db/create-app-role.sql" > /dev/null
psql_ -d deploy_main -c "ALTER ROLE cos_app PASSWORD '$APP_PASSWORD'"
cd "$APP_DIR/repo"

# ── Settings with generated throwaway values ─────────────────────────────────
TLS="sslmode=require&sslaccept=strict&sslcert=/etc/constructos/certs/db-ca.crt"
# For a sed replacement: "&" and "|" must be escaped.
sedesc() { printf '%s' "$1" | sed 's/[&|\\]/\\&/g'; }
url() { echo "postgresql://${2:-postgres:$PG_PASSWORD}@$PG_HOST:5432/$1?schema=public&${3:-$TLS}"; }
set_api_env() { # <database> [user:password] [TLS parameters]
  (umask 027; sed -E \
    -e "s|^DATABASE_URL=.*|DATABASE_URL=$(sedesc "$(url "$1" "${2:-cos_app:$APP_PASSWORD}" "${3:-$TLS}")")|" \
    -e "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|" \
    -e "s|^JWT_REFRESH_SECRET=.*|JWT_REFRESH_SECRET=$(openssl rand -hex 32)|" \
    -e "s|^(APP_URL\|CORS_ORIGIN)=.*|\1=https://$APP|" \
    -e "s|^SMTP_HOST=.*|SMTP_HOST=smtp.example.invalid|" \
    "$SOURCE/deploy/.env.production.example" > "$CONFIG_DIR/api.env")
}
set_api_env deploy_main
set_migrate_env() { # [TLS parameters]
  (umask 027; sed "s|^MIGRATION_DATABASE_URL=.*|MIGRATION_DATABASE_URL=$(sedesc "$(url deploy_main "" "${1:-$TLS}")")|" "$SOURCE/deploy/migrate.env.example" > "$CONFIG_DIR/migrate.env")
}
set_migrate_env
set_stack_env() { # <backup check command>
  sed -e "s|^APP_DOMAIN=.*|APP_DOMAIN=$APP|" -e "s|^API_DOMAIN=.*|API_DOMAIN=$API|" -e "s|^SITE_DOMAIN=.*|SITE_DOMAIN=$SITE|" \
    -e "s|^ACME_EMAIL=.*|ACME_EMAIL=ops@example.invalid|" -e "s|^CADDY_GLOBAL_OPTIONS=.*|CADDY_GLOBAL_OPTIONS=local_certs|" \
    -e "s|^BACKUP_CHECK_COMMAND=.*|BACKUP_CHECK_COMMAND=$1|" "$SOURCE/deploy/stack.env.example" > "$CONFIG_DIR/stack.env"
}
set_stack_env /bin/false

# ── Refusals before anything is built or changed ─────────────────────────────
expect_stop "a short commit id is refused" "full 40-character" "$DEPLOY" deploy --commit "${A:0:10}"
expect_stop "a commit that is not on main is refused" "not on origin/main" "$DEPLOY" deploy --commit "$OFF_MAIN"
expect_stop "a commit without CI results is refused" "CI is not green" "$DEPLOY" deploy --commit "$A"
checks "$A" failure
expect_stop "a commit with a failed CI job is refused" "CI is not green" "$DEPLOY" deploy --commit "$A"
checks "$A" success
chmod o+r "$CONFIG_DIR/api.env"
expect_stop "a world-readable settings file is refused" "can be read by other users" "$DEPLOY" deploy --commit "$A"
chmod o-r "$CONFIG_DIR/api.env"
set_api_env deploy_main "" "sslmode=require"
expect_stop "a database connection without certificate verification is refused" "must verify the server certificate" "$DEPLOY" deploy --commit "$A"
set_api_env deploy_main "" "sslaccept=strict&sslcert=/etc/constructos/certs/db-ca.crt"
expect_stop "a database URL without sslmode is refused" "must verify the server certificate" "$DEPLOY" deploy --commit "$A"
set_api_env deploy_main "" "sslmode=prefer&sslaccept=strict&sslcert=/etc/constructos/certs/db-ca.crt"
expect_stop "sslmode=prefer is refused" "sslmode must be require" "$DEPLOY" deploy --commit "$A"
set_api_env deploy_main "" "$TLS&sslmode=disable"
expect_stop "a second, weaker sslmode is refused" "sslmode must be require" "$DEPLOY" deploy --commit "$A"
set_api_env deploy_main "" "$TLS&sslaccept=strict"
expect_stop "a repeated parameter is refused" "exactly one each" "$DEPLOY" deploy --commit "$A"
set_api_env deploy_other
expect_stop "an API database other than the migration database is refused" "different databases" "$DEPLOY" deploy --commit "$A"
set_api_env deploy_main
set_migrate_env "sslmode=require&sslaccept=strict&sslcert=/etc/constructos/certs/missing.crt"
expect_stop "a missing CA file is refused" "is not in" "$DEPLOY" deploy --commit "$A"
set_migrate_env "sslmode=require&sslaccept=strict&sslcert=/etc/constructos/certs/other-ca.crt"
expect_stop "a database certificate from another CA is refused" "TLS" "$DEPLOY" preflight --commit "$A" --confirm-database "$DB"
set_migrate_env

# ── Preflight and the migration gates ────────────────────────────────────────
expect_stop "an unconfirmed database is refused" "--confirm-database \"$DB\"" "$DEPLOY" preflight --commit "$A"
expect_stop "a wrong database confirmation is refused" "does not match" "$DEPLOY" preflight --commit "$A" --confirm-database "$PG_HOST:5432/other"
expect_ok "preflight passes and reports pending migrations" "$DEPLOY" preflight --commit "$A" --confirm-database "$DB"
grep -q 'migrations are pending' "$WORK/out" || bad "pending migrations were not reported"
equals "preflight started no container" "$(docker ps -q --filter label=com.docker.compose.project=constructos | wc -l)" 0
expect_stop "a failing backup check stops the deploy" "backup check failed" "$DEPLOY" deploy --commit "$A" --confirm-database "$DB" --backup-ref "test backup"
set_stack_env /bin/true
expect_stop "pending migrations without a backup reference are refused" "--backup-ref" "$DEPLOY" deploy --commit "$A" --confirm-database "$DB"
set_api_env deploy_main "postgres:$PG_PASSWORD"
expect_stop "an API connection with the owner role is refused" "can change the schema" "$DEPLOY" deploy --commit "$A" --confirm-database "$DB" --backup-ref "test backup"
set_api_env deploy_main

# ── First deploy ─────────────────────────────────────────────────────────────
expect_ok "the first release is deployed" "$DEPLOY" deploy --commit "$A" --confirm-database "$DB"
equals "API /health" "$(code "$API" /health)" 200
equals "API through the web origin" "$(code "$APP" /api/v1/auth/me)" 401
equals "uploaded files through the web origin" "$(code "$APP" /uploads/photos/x.jpg)" 401
equals "health check through the web origin" "$(code "$APP" /health)" 200
equals "the API's connections use TLS" "$(psql_ -d deploy_main -tAc "SELECT bool_and(s.ssl) AND count(*) > 0 FROM pg_stat_activity a JOIN pg_stat_ssl s USING (pid) WHERE a.usename = 'cos_app'")" t
equals "the application role cannot change audit history" "$(psql_ -d deploy_main -tAc "SELECT has_table_privilege('cos_app', 'audit_logs', 'UPDATE') OR has_table_privilege('cos_app', 'audit_logs', 'DELETE')")" f
equals "public registration is off" "$(code "$APP" /api/v1/auth/register -X POST -H 'content-type: application/json' -d '{}')" 403
equals "live updates are off" "$(code "$API" /api/v1/events)" 404
equals "http is redirected to https" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --resolve "$APP:80:$HOST_IP" "http://$APP/login")" "308 https://$APP/login"
equals "the web root redirects to the sign-in page" "$(req "$APP" / -o /dev/null -w '%{http_code} %{redirect_url}')" "307 https://$APP/login?next=%2F"
req "$APP" /login -D "$WORK/headers" -o /dev/null
for h in strict-transport-security x-content-type-options x-frame-options referrer-policy permissions-policy content-security-policy; do
  equals "web header $h is sent once" "$(grep -ci "^$h:" "$WORK/headers")" 1
done
if grep -qi '^x-powered-by:' "$WORK/headers"; then bad "X-Powered-By is sent"; fi
req "$APP" /api/v1/auth/me -D "$WORK/headers" -o /dev/null
equals "API headers are not doubled by the proxy" "$(grep -ci '^strict-transport-security:' "$WORK/headers")" 1

# The API's address is baked into the browser code; the old host is not.
docker exec constructos-web grep -rqF "https://$APP" .next/static || bad "the web origin is not in the web build"
if docker exec constructos-web grep -rqF railway.app .next; then bad "the web build mentions railway.app"; fi
pass "the web build uses its own origin for the API"

# ── Public website ───────────────────────────────────────────────────────────
equals "website home page" "$(code "$SITE" /)" 200
equals "website page without .html" "$(code "$SITE" /features)" 200
equals "www redirects to the bare domain" "$(req "www.$SITE" /pricing -o /dev/null -w '%{http_code} %{redirect_url}')" "301 https://$SITE/pricing"
equals "the site README is not served" "$(code "$SITE" /README.md)" 404
equals "an unknown page answers 404" "$(code "$SITE" /no-such-page)" 404
req "$SITE" /no-such-page -o "$WORK/page"
grep -qF 'Page not found' "$WORK/page" || bad "the website's 404 page is not served"
equals "the website accepts no POST" "$(code "$SITE" / -X POST)" 405
req "$SITE" / -D "$WORK/headers" -o /dev/null
grep -qi "^content-security-policy: default-src 'none'" "$WORK/headers" || bad "the website does not send its Content-Security-Policy"
equals "website HSTS header is sent once" "$(grep -ci '^strict-transport-security:' "$WORK/headers")" 1
pass "the public website is served from the release"

# ── The web app runs under its Content-Security-Policy in a real browser ─────
chrome() { timeout 90 google-chrome --headless=new --no-sandbox --disable-gpu --ignore-certificate-errors \
  --host-resolver-rules="MAP $APP $HOST_IP" --enable-logging=stderr --v=0 --virtual-time-budget=10000 --dump-dom "$1"; }
# Control: a policy violation is visible in this log.
chrome "data:text/html,<meta http-equiv=Content-Security-Policy content=\"script-src 'none'\"><script>1</script>" > /dev/null 2> "$WORK/chrome-control.log" || true
grep -qi 'content security policy' "$WORK/chrome-control.log" || bad "the browser log does not show a policy violation (control)"
chrome "https://$APP/login" > "$WORK/login.html" 2> "$WORK/chrome.log" || true
grep -qi '<input' "$WORK/login.html" || bad "the sign-in page did not render in the browser"
if grep -i 'content security policy' "$WORK/chrome.log"; then bad "the web app breaks its Content-Security-Policy"; fi
pass "the sign-in page loads in a browser without a policy violation"

# ── Client addresses ─────────────────────────────────────────────────────────
address_of() { docker logs constructos-api 2>&1 | grep -F "/api/v1/$1" | jq -r 'select(.req) | .req.remoteAddress' | tail -n 1; }
code "$API" /api/v1/probe-direct -H "X-Forwarded-For: $SPOOF" >/dev/null
code "$APP" /api/v1/probe-web -H "X-Forwarded-For: $SPOOF" -H "X-Real-IP: $SPOOF" >/dev/null
curl -s -o /dev/null -H 'X-Forwarded-For: 198.51.100.7' http://127.0.0.1:3000/api/v1/probe-rewrite
sleep 1
equals "API origin: the API sees the real client" "$(address_of probe-direct)" "$HOST_IP"
equals "web origin: the API sees the real client" "$(address_of probe-web)" "$HOST_IP"
equals "web rewrite: forwards the proxy's header unchanged" "$(address_of probe-rewrite)" 198.51.100.7
if docker logs constructos-api 2>&1 | grep -qF "$SPOOF"; then bad "an address written by the client reached the API log"; fi
pass "X-Forwarded-For written by a client is discarded"

# ── Upload limit ─────────────────────────────────────────────────────────────
head -c $((24 * 1024 * 1024)) /dev/zero > "$WORK/24m"; head -c $((28 * 1024 * 1024)) /dev/zero > "$WORK/28m"
echo "INFO 24 MiB body to the API without a session: $(code "$API" /api/v1/auth/login -X POST -H 'content-type: application/octet-stream' --data-binary "@$WORK/24m" || true)"
equals "a body over the limit is refused" "$(code "$API" /api/v1/auth/login -X POST -H 'content-type: application/json' --data-binary "@$WORK/28m" || true)" 413

# ── Containers ───────────────────────────────────────────────────────────────
for c in api web; do
  equals "$c does not run as root" "$(docker exec "constructos-$c" id -u)" 1000
  equals "$c runs in UTC" "$(docker exec "constructos-$c" date +%Z)" UTC
done
if docker exec constructos-api env | grep -q MIGRATION; then bad "the API container has the migration connection"; fi
pass "the API container does not have the migration connection"
equals "3000 and 3001 listen on 127.0.0.1 only" "$(ss -Hltn '( sport = :3000 or sport = :3001 )' | awk '{ print $4 }' | sort | tr '\n' ' ')" "127.0.0.1:3000 127.0.0.1:3001 "
if RELEASE="$A" APP_DOMAIN=$APP API_DOMAIN=$API SITE_DOMAIN=$SITE ACME_EMAIL=x docker compose -p constructos -f "$APP_DIR/current/deploy/compose.yml" up -d --no-build --scale api=2 api > "$WORK/out" 2>&1; then bad "a second API container was started"; fi
pass "a second API container cannot be started"
docker exec constructos-api node dist/scripts/create-first-company.js \
  --company-name "Test Builders" --currency KES --country Kenya --timezone Africa/Nairobi \
  --admin-email admin@example.invalid --admin-first-name Ada --admin-last-name Admin \
  --confirm-production --dry-run > "$WORK/out" 2>&1 || { cat "$WORK/out"; bad "the first-company command (dry run)"; }
grep -qF "$DB" "$WORK/out" || bad "the first-company command does not name the database"
pass "the first-company command runs in the API container (dry run)"
echo "INFO image sizes:"; docker images --format '{{.Repository}} {{.Size}}' | grep '^constructos-' | sort -u
echo "INFO memory:"; docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'

# ── Second release, rollback, a release that cannot start ────────────────────
checks "$B" success; checks "$BROKEN" success
# ── The forced command of the GitHub deploy key ──────────────────────────────
REMOTE="$APP_DIR/repo/deploy/remote.sh"
expect_stop "remote: an unknown action is refused" "unknown action" env SSH_ORIGINAL_COMMAND="status" "$REMOTE"
expect_stop "remote: a shell command after the arguments is refused" "full commit id" env SSH_ORIGINAL_COMMAND="preflight --commit $A;touch $WORK/pwned --confirm-database $DB" "$REMOTE"
expect_stop "remote: an unknown option is refused" "unknown option" env SSH_ORIGINAL_COMMAND="preflight --commit $A --exec sh" "$REMOTE"
[ ! -e "$WORK/pwned" ] || bad "remote: a command was executed"
expect_ok "remote: a preflight runs deploy.sh" env SSH_ORIGINAL_COMMAND="preflight --commit $A --confirm-database $DB" "$REMOTE"
grep -q 'Preflight passed' "$APP_DIR/github-deploy.log" || bad "remote: the output is not in github-deploy.log"
pass "remote: the output stays on the server"

expect_ok "a second release needs no backup when nothing is pending" "$DEPLOY" deploy --commit "$B" --confirm-database "$DB"
equals "current release" "$(basename "$(readlink "$APP_DIR/current")")" "$B"
expect_stop "a release that cannot start is replaced by the previous one" "returned to the previous release $B" "$DEPLOY" deploy --commit "$BROKEN" --confirm-database "$DB"
equals "API /health after the automatic return" "$(code "$API" /health)" 200
equals "running API image" "$(docker inspect -f '{{.Config.Image}}' constructos-api)" "constructos-api:$B"
equals "current release is unchanged" "$(basename "$(readlink "$APP_DIR/current")")" "$B"
expect_ok "rollback to the previous release" "$DEPLOY" rollback
equals "running API image" "$(docker inspect -f '{{.Config.Image}}' constructos-api)" "constructos-api:$A"
equals "running web image" "$(docker inspect -f '{{.Config.Image}}' constructos-web)" "constructos-web:$A"
expect_stop "a second rollback needs an explicit release" "Choose one with --to" "$DEPLOY" rollback
expect_ok "status" "$DEPLOY" status

# ── Nothing secret in the proxy log, also when the API is down ───────────────
code "$APP" '/reset-password?token=LOGCANARY1' -H 'Authorization: Bearer LOGCANARY2' -H 'Referer: https://x.invalid/?t=LOGCANARY3' >/dev/null
code "$API" '/api/v1/events?token=LOGCANARY4' >/dev/null
start="$(date +%s%N)"; docker stop constructos-api >/dev/null
echo "INFO the API container stopped in $((($(date +%s%N) - start) / 1000000)) ms"
equals "the proxy answers 502 while the API is down" "$(code "$API" '/api/v1/x?token=LOGCANARY5')" 502
equals "restart" "$(docker start constructos-api)" constructos-api
docker logs constructos-caddy > "$WORK/caddy.log" 2>&1
grep -q '/reset-password' "$WORK/caddy.log" || bad "the access log has no entry for the request (control)"
grep -q '"level":"error"' "$WORK/caddy.log" || bad "the proxy error was not logged (control)"
if grep -o 'LOGCANARY[0-9]' "$WORK/caddy.log"; then bad "a token or a header reached the proxy log"; fi
pass "no query string, credential or referrer in the proxy log"

echo "ALL $PASSED CHECKS PASSED"
