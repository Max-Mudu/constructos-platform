#!/usr/bin/env bash
# Runs deploy/setup-production.sh on the machine it runs on, as the owner does on
# the server: after bootstrap-vps.sh --apply, answering every question, here from
# a test-only answers file. The database is a throwaway PostgreSQL 16 with TLS and
# a CA of its own, with a "doadmin" that is not a superuser, as on DigitalOcean.
# Every key and password is a generated throwaway value; the provider endpoints
# are never contacted. Throwaway CI machine only.
set -euo pipefail
[ "${CI:-}" = true ] || { echo "setup-test.sh only runs on a CI machine" >&2; exit 1; }
SOURCE="$(git rev-parse --show-toplevel)"
WIZARD="$SOURCE/deploy/setup-production.sh"
WORK="$(mktemp -d)"
DOMAIN=constructos.test
DB_HOST=db.constructos.test
PASSED=0
cd "$WORK"

pass()   { PASSED=$((PASSED + 1)); echo "PASS $*"; }
bad()    { echo "FAIL $*" >&2; exit 1; }
equals() { [ "$2" = "$3" ] || bad "$1: expected [$3], got [$2]"; pass "$1"; }
same()   { [ "$2" = "$3" ] || bad "$1 (values not shown)"; pass "$1"; }
# The wizard's output without the throwaway deploy key.
show()   { sed '/BEGIN OPENSSH PRIVATE KEY/,/END OPENSSH PRIVATE KEY/d' "$1"; }
root()   { sudo "$@"; }
wizard() { sudo env CI=true "$WIZARD" "$@"; }
mode()   { sudo stat -c '%a %U:%G' "$1"; }
value()  { sudo grep -m1 "^$2=" "$1" | cut -d= -f2-; }
names()  { sudo grep -oE '^[A-Za-z0-9_]+=' "$1" | tr -d = | LC_ALL=C sort | tr '\n' ' '; }
login()  { # <user> <password>: current_user, connected with certificate verification
  PGPASSWORD="$2" psql -X -w -tA "host=$DB_HOST port=25060 dbname=constructos user=$1 sslmode=verify-full sslrootcert=$WORK/pgtls/ca.crt" -c 'SELECT current_user'
}
as_backup() { # <sql>: as the backup account, through its own service and password files
  (cd / && sudo -u constructos-backup env -i PATH="$PATH" PGSERVICEFILE=/etc/constructos-backup/pg_service.conf \
    PGPASSFILE=/etc/constructos-backup/pgpass psql -X -w -tA service=constructos_backup -c "$1")
}
psql_() { docker exec -i setup-pg psql -v ON_ERROR_STOP=1 -q -U postgres "$@"; }
sums()  { sudo sh -c 'sha256sum /etc/constructos/*.env /etc/constructos/certs/* /etc/constructos-backup/* /home/deploy/.ssh/authorized_keys'; }
section() { sed -n "/^==> $2/,/^==> /p" "$1"; }  # <output> <heading>: that part of the output
all_env() { sudo sh -c 'cat /etc/constructos/*.env'; }

# ── The server after bootstrap-vps.sh ────────────────────────────────────────
ssh-keygen -q -t ed25519 -N '' -C owner-admin -f admin
sudo install -D -m 0600 admin.pub /root/.ssh/authorized_keys
root "$SOURCE/deploy/bootstrap-vps.sh" --ssh-key-file admin.pub --apply > bootstrap.log 2>&1 || { cat bootstrap.log; bad "bootstrap-vps.sh --apply"; }
pass "bootstrap-vps.sh --apply"

if root "$WIZARD" < /dev/null > out0 2>&1; then cat out0; bad "the wizard ran without a terminal"; fi
grep -q 'run this in a terminal' out0 || { cat out0; bad "no terminal: wrong message"; }
pass "without a terminal it stops before asking anything"

snapshot() { sudo sh -c 'ls -la /etc/constructos /etc/systemd/system /opt/constructos /home/deploy/.ssh; ls -la /etc/constructos-backup /opt/constructos/ops /run/constructos-setup.* 2>&1; cat /home/deploy/.ssh/authorized_keys /etc/passwd; dpkg -l | grep ^ii' | sed 's/^total .*//'; }
snapshot > before
wizard --dry-run > plan 2>&1 || { cat plan; bad "--dry-run"; }
snapshot > after
diff before after || bad "--dry-run changed something"
grep -q 'Plan only' plan && grep -q 'no settings yet' plan || { cat plan; bad "--dry-run output"; }
cat plan
pass "--dry-run shows the plan and changes nothing"

# ── A throwaway PostgreSQL 16 with TLS, reached by a host name ───────────────
mkdir pgtls
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=test-db-ca -keyout pgtls/ca.key -out pgtls/ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$DB_HOST" -keyout pgtls/server.key -out pgtls/server.csr 2>/dev/null
printf 'subjectAltName=DNS:%s\n' "$DB_HOST" > pgtls/san.ext
openssl x509 -req -in pgtls/server.csr -CA pgtls/ca.crt -CAkey pgtls/ca.key -CAcreateserial -days 2 -extfile pgtls/san.ext -out pgtls/server.crt 2>/dev/null
chmod 0644 pgtls/server.crt pgtls/server.key
echo "127.0.0.1 $DB_HOST" | sudo tee -a /etc/hosts > /dev/null
# The image trusts every local TCP connection by default. Here, as on the
# provider, TCP needs TLS and a password; only the container's own socket is trusted.
docker pull --quiet postgres:16-alpine > /dev/null
docker run -d --name setup-pg --network host -e PGPORT=25060 -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  -v "$WORK/pgtls:/tls:ro" --entrypoint sh postgres:16-alpine -c \
  'install -o postgres -m 600 /tls/server.key /tmp/k && install -o postgres -m 644 /tls/server.crt /tmp/c &&
   printf "local all all trust\nhostssl all all 127.0.0.1/32 scram-sha-256\n" > /tmp/hba && chmod 644 /tmp/hba &&
   exec docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 -c ssl=on -c ssl_cert_file=/tmp/c -c ssl_key_file=/tmp/k -c hba_file=/tmp/hba' > /dev/null
trap 'docker rm -f setup-pg > /dev/null 2>&1 || true' EXIT
for _ in $(seq 90); do
  if docker exec setup-pg pg_isready -q -h 127.0.0.1; then break; fi
  sleep 1
done
docker exec setup-pg pg_isready -q -h 127.0.0.1 || { docker logs setup-pg; bad "PostgreSQL did not start"; }
DOADMIN_PASSWORD="AVNS_$(openssl rand -hex 12)"
psql_ <<SQL
CREATE ROLE doadmin LOGIN PASSWORD '$DOADMIN_PASSWORD' CREATEDB CREATEROLE;
CREATE DATABASE constructos OWNER doadmin;
SQL
equals "doadmin is not a superuser" "$(psql_ -tAc "SELECT rolsuper FROM pg_roles WHERE rolname = 'doadmin'")" f

# ── Answers: throwaway values in the providers' shapes ───────────────────────
RESEND="re_$(openssl rand -hex 16)"
R2_ID="$(openssl rand -hex 16)"; R2_SECRET="$(openssl rand -hex 32)"
R2_RO_ID="$(openssl rand -hex 16)"; R2_RO_SECRET="$(openssl rand -hex 32)"
B2_ID="005$(openssl rand -hex 11)"
B2_KEY="$(openssl rand -base64 60 | tr -dc 'A-Za-z0-9')"; B2_KEY="K005${B2_KEY:0:27}"
R2_URL="https://$(openssl rand -hex 16).r2.cloudflarestorage.com"
AGE_KEY=age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p   # the example key of age's README
[ ${#B2_KEY} = 31 ] || bad "test setup: the B2 key has ${#B2_KEY} characters"
# One line per answer, in the order the wizard asks. Some are wrong on purpose
# first: the wizard must ask again (or ask before keeping an unusual value).
printf '%s\n' "not a domain" "$DOMAIN" "ops@$DOMAIN" "$DB_HOST" "$DOADMIN_PASSWORD" "$WORK/pgtls/ca.crt" \
  "$RESEND" 587 "$R2_URL/constructos-prod" "$R2_ID" "$(openssl rand -hex 32 | cut -c1-63)" "" "$R2_SECRET" \
  "$R2_RO_ID" "$R2_RO_SECRET" "s3.eu-central-003.backblazeb2.com" "" constructos-backup-ci "$B2_ID" "$B2_KEY" \
  "age1notakey" "Public key: $AGE_KEY" "" "" yes SHOW DONE > answers1

if root env -u CI "$WIZARD" --test-answers answers1 > out00 2>&1; then bad "--test-answers was accepted without CI=true"; fi
grep -q 'for the CI test only' out00 || { cat out00; bad "--test-answers without CI=true: wrong message"; }
pass "the test answers are refused unless CI=true is set as well"

# ── First run ────────────────────────────────────────────────────────────────
wizard --test-answers answers1 > out1 2>&1 || { show out1; bad "the wizard (first run)"; }
grep -q 'Type the domain name only' out1 && grep -q 'Use it anyway' out1 && grep -q 'Paste the line' out1 \
  || { show out1; bad "the wizard did not ask again after wrong answers"; }
pass "the wizard runs, and asks again after wrong answers"

for f in api.env migrate.env stack.env; do equals "/etc/constructos/$f" "$(mode "/etc/constructos/$f")" "640 root:deploy"; done
equals "/etc/constructos/certs" "$(mode /etc/constructos/certs)" "755 root:deploy"
equals "/etc/constructos/certs/db-ca.crt" "$(mode /etc/constructos/certs/db-ca.crt)" "644 root:deploy"
equals "/etc/constructos" "$(mode /etc/constructos)" "750 root:deploy"
for d in /etc/constructos-backup /var/lib/constructos-backup; do equals "$d" "$(mode "$d")" "700 constructos-backup:constructos-backup"; done
for f in backup.env recipients.txt pg_service.conf pgpass db-ca.pem; do
  equals "/etc/constructos-backup/$f" "$(mode "/etc/constructos-backup/$f")" "600 constructos-backup:constructos-backup"
done
equals "/opt/constructos stays the deploy user's" "$(mode /opt/constructos)" "755 deploy:deploy"
equals "/opt/constructos/ops" "$(mode /opt/constructos/ops)" "755 root:root"
equals "/opt/constructos/ops/backup/backup-db.sh" "$(mode /opt/constructos/ops/backup/backup-db.sh)" "755 root:root"
equals "/opt/constructos/ops/backup/lib/common.sh" "$(mode /opt/constructos/ops/backup/lib/common.sh)" "644 root:root"
equals "nothing in the copied scripts is writable by others" "$(sudo find /opt/constructos/ops -perm /022 | wc -l)" 0
equals "deploy's authorized_keys" "$(mode /home/deploy/.ssh/authorized_keys)" "600 deploy:deploy"
equals "no private folder is left in /run" "$(sudo sh -c 'ls -d /run/constructos-setup.* 2>/dev/null | wc -l')" 0

API=/etc/constructos/api.env
equals "api.env holds exactly the names of the launch sheet" "$(names "$API")" \
  "APP_URL CORS_ORIGIN DAILY_REPORT_AI_PROVIDER DATABASE_URL JWT_REFRESH_SECRET JWT_SECRET S3_ACCESS_KEY_ID S3_BUCKET S3_ENDPOINT S3_REGION S3_SECRET_ACCESS_KEY SENSITIVE_DATA_FIELDS SMTP_FROM SMTP_HOST SMTP_PASS SMTP_PORT SMTP_USER STORAGE_DRIVER TRUST_PROXY "
equals "migrate.env holds one name" "$(names /etc/constructos/migrate.env)" "MIGRATION_DATABASE_URL "
equals "stack.env holds the six names" "$(names /etc/constructos/stack.env)" \
  "ACME_EMAIL API_DOMAIN APP_DOMAIN BACKUP_CHECK_COMMAND CADDY_GLOBAL_OPTIONS SITE_DOMAIN "
# Control first: the same search finds a name that is there.
equals "control: the search below reads the settings files" "$(all_env | grep -c '^TRUST_PROXY=')" 1
if all_env | grep -E '^(ALLOW_PUBLIC_REGISTRATION|SSE_ENABLED|SITE_SCOPE_STRICT|DEV_PRINT_ACCOUNT_LINKS|RATE_LIMIT_PER_USER|CI|AWS_[A-Z0-9_]*)='; then
  bad "a setting that must stay out is in a settings file"
fi
pass "no ALLOW_PUBLIC_REGISTRATION, SSE_ENABLED, SITE_SCOPE_STRICT, DEV_PRINT_ACCOUNT_LINKS, RATE_LIMIT_PER_USER, CI or AWS_*"
for kv in "APP_URL=https://app.$DOMAIN" "CORS_ORIGIN=https://app.$DOMAIN" TRUST_PROXY=1 SMTP_HOST=smtp.resend.com SMTP_PORT=587 \
          SMTP_USER=resend "SMTP_FROM=ConstructOS <no-reply@$DOMAIN>" STORAGE_DRIVER=s3 "S3_ENDPOINT=$R2_URL" S3_BUCKET=constructos-prod \
          S3_REGION=auto DAILY_REPORT_AI_PROVIDER=disabled SENSITIVE_DATA_FIELDS=disabled; do
  equals "api.env ${kv%%=*}" "$(value "$API" "${kv%%=*}")" "${kv#*=}"
done
same "api.env SMTP_PASS is the Resend key" "$(value "$API" SMTP_PASS)" "$RESEND"
same "api.env S3_ACCESS_KEY_ID is the read and write key" "$(value "$API" S3_ACCESS_KEY_ID)" "$R2_ID"
same "api.env S3_SECRET_ACCESS_KEY is the read and write key" "$(value "$API" S3_SECRET_ACCESS_KEY)" "$R2_SECRET"
JWT1="$(value "$API" JWT_SECRET)"; JWT2="$(value "$API" JWT_REFRESH_SECRET)"
[[ "$JWT1" =~ ^[0-9a-f]{64}$ && "$JWT2" =~ ^[0-9a-f]{64}$ && "$JWT1" != "$JWT2" ]] || bad "the JWT secrets are not two different 64-character values"
pass "two different generated JWT secrets"
DB_URL="$(value "$API" DATABASE_URL)"
[[ "$DB_URL" =~ ^postgresql://cos_app:([0-9a-f]{48})@db\.constructos\.test:25060/constructos\?sslmode=require\&sslaccept=strict\&sslcert=/etc/constructos/certs/db-ca\.crt\&connection_limit=8$ ]] \
  || bad "DATABASE_URL does not have the expected form"
COS_PW="${BASH_REMATCH[1]}"
pass "DATABASE_URL: cos_app, generated password, certificate verification, connection_limit=8"
same "MIGRATION_DATABASE_URL: doadmin with certificate verification" "$(value /etc/constructos/migrate.env MIGRATION_DATABASE_URL)" \
  "postgresql://doadmin:$DOADMIN_PASSWORD@$DB_HOST:25060/constructos?sslmode=require&sslaccept=strict&sslcert=/etc/constructos/certs/db-ca.crt"
for kv in "APP_DOMAIN=app.$DOMAIN" "API_DOMAIN=api.$DOMAIN" "SITE_DOMAIN=$DOMAIN" "ACME_EMAIL=ops@$DOMAIN" BACKUP_CHECK_COMMAND= CADDY_GLOBAL_OPTIONS=; do
  equals "stack.env ${kv%%=*}" "$(value /etc/constructos/stack.env "${kv%%=*}")" "${kv#*=}"
done
same "db-ca.crt is the database CA" "$(sudo cat /etc/constructos/certs/db-ca.crt)" "$(cat pgtls/ca.crt)"

B=/etc/constructos-backup
for kv in BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com BACKUP_S3_BUCKET=constructos-backup-ci \
          BACKUP_S3_REGION=eu-central-003 BACKUP_PROTECTION_CHECK=api "SOURCE_S3_ENDPOINT=$R2_URL" SOURCE_S3_BUCKET=constructos-prod \
          SOURCE_S3_REGION=auto NOTIFY_HOOK=none PGSERVICE=constructos_backup ENCRYPT_TOOL=age STATE_DIR=/var/lib/constructos-backup/state \
          ENCRYPT_PUBLIC_KEY_FILE=/etc/constructos-backup/recipients.txt BACKUP_S3_FORCE_PATH_STYLE=true MAX_DB_AGE_HOURS=13; do
  equals "backup.env ${kv%%=*}" "$(value "$B/backup.env" "${kv%%=*}")" "${kv#*=}"
done
same "backup.env BACKUP_S3 key is the B2 write-only key" "$(value "$B/backup.env" BACKUP_S3_ACCESS_KEY_ID):$(value "$B/backup.env" BACKUP_S3_SECRET_ACCESS_KEY)" "$B2_ID:$B2_KEY"
same "backup.env SOURCE_S3 key is the R2 read-only key" "$(value "$B/backup.env" SOURCE_S3_ACCESS_KEY_ID):$(value "$B/backup.env" SOURCE_S3_SECRET_ACCESS_KEY)" "$R2_RO_ID:$R2_RO_SECRET"
equals "recipients.txt" "$(sudo cat "$B/recipients.txt")" "$AGE_KEY"
equals "pg_service.conf" "$(sudo cat "$B/pg_service.conf" | tr '\n' ' ')" \
  "[constructos_backup] host=$DB_HOST port=25060 dbname=constructos user=constructos_backup sslmode=verify-full sslrootcert=$B/db-ca.pem "
same "db-ca.pem is the database CA" "$(sudo cat "$B/db-ca.pem")" "$(cat pgtls/ca.crt)"
BACKUP_PW="$(sudo cut -d: -f5 "$B/pgpass")"
[[ "$(sudo cut -d: -f1-4 "$B/pgpass")" == "$DB_HOST:25060:*:constructos_backup" && "$BACKUP_PW" =~ ^[0-9a-f]{48}$ ]] || bad "pgpass does not have the expected form"
pass "pgpass: one line for constructos_backup with a generated password"

for t in db files check; do
  for u in service timer; do [ -f "/etc/systemd/system/constructos-backup-$t.$u" ] || bad "constructos-backup-$t.$u is not installed"; done
  equals "constructos-backup-$t.timer is not enabled" "$(systemctl is-enabled "constructos-backup-$t.timer" 2>&1 || true)" disabled
  equals "constructos-backup-$t.timer is not running" "$(systemctl is-active "constructos-backup-$t.timer" 2>&1 || true)" inactive
done

# ── The roles sign in with the generated passwords ───────────────────────────
# Controls first: the test database refuses a wrong password and a connection without TLS.
if login doadmin "wrong-$DOADMIN_PASSWORD" > /dev/null 2>&1; then bad "control: a wrong password was accepted"; fi
if PGPASSWORD="$DOADMIN_PASSWORD" psql -X -w "host=$DB_HOST port=25060 dbname=constructos user=doadmin sslmode=disable" -c 'SELECT 1' > /dev/null 2>&1; then
  bad "control: a connection without TLS was accepted"
fi
equals "control: doadmin signs in with its password" "$(login doadmin "$DOADMIN_PASSWORD")" doadmin
pass "controls: a wrong password and a connection without TLS are refused"
equals "cos_app signs in with the password in api.env" "$(login cos_app "$COS_PW")" cos_app
if login cos_app "wrong-$COS_PW" > /dev/null 2>&1; then bad "a wrong cos_app password was accepted"; fi
pass "a wrong cos_app password is refused"
equals "constructos_backup signs in with the password in pgpass" "$(login constructos_backup "$BACKUP_PW")" constructos_backup
equals "the backup account signs in through its own files, read-only" \
  "$(as_backup "SELECT current_user || ' ' || current_setting('default_transaction_read_only')")" "constructos_backup on"
equals "doadmin cannot grant pg_read_all_data here, so the direct grants were used" \
  "$(psql_ -d constructos -tAc "SELECT pg_has_role('constructos_backup', 'pg_read_all_data', 'MEMBER')")" f
PGPASSWORD="$DOADMIN_PASSWORD" psql -X -q -w "host=$DB_HOST port=25060 dbname=constructos user=doadmin sslmode=verify-full sslrootcert=$WORK/pgtls/ca.crt" \
  -c 'CREATE TABLE later_table (x int)' -c 'INSERT INTO later_table VALUES (1)'
equals "the backup role reads a table doadmin creates later" "$(as_backup 'SELECT count(*) FROM later_table')" 1
equals "cos_app has its time limits" "$(psql_ -d constructos -tAc "SELECT array_to_string(rolconfig, ',') FROM pg_roles WHERE rolname = 'cos_app'")" \
  "statement_timeout=60s,idle_in_transaction_session_timeout=30s,search_path=public"

# ── deploy.sh accepts the settings (it stops later, at the made-up commit) ───
if (cd / && root -u deploy /opt/constructos/repo/deploy/deploy.sh preflight --commit "$(printf '%040d' 0)" \
      --confirm-database "$DB_HOST:25060/constructos") > deploy.out 2>&1; then
  bad "deploy.sh accepted a made-up commit"
fi
grep -q 'the commit is not on origin/main' deploy.out || { cat deploy.out; bad "deploy.sh refused the settings"; }
pass "deploy.sh accepts the settings files (its own checks of api.env, migrate.env and stack.env)"

# ── The backup tooling runs as the backup account with these settings ────────
root systemctl start constructos-backup-check.service > /dev/null 2>&1 || true
for _ in $(seq 10); do
  root journalctl -u constructos-backup-check.service --no-pager > check.log 2>&1 || true
  if grep -q 'no good db backup is recorded' check.log; then break; fi
  sleep 1
done
grep -q 'no good db backup is recorded' check.log || { cat check.log; bad "the backup age check did not run with the written settings"; }
pass "the backup age check runs under systemd as the backup account (no backup yet, as expected)"

# ── Nothing secret in the output; the deploy key shown once ──────────────────
no_secrets() { # <output file> <values...>
  local f="$1" s n=0; shift
  grep -qF "$DOMAIN" "$f" || bad "control: the output does not contain the domain"
  for s in "$@"; do
    [ -n "$s" ] || bad "an empty value in the secret list"
    if grep -qF -- "$s" "$f"; then bad "a secret value appears in the wizard's output"; fi
    n=$((n + 1))
  done
  pass "no secret value appears in the output ($n values checked)"
}
no_secrets out1 "$DOADMIN_PASSWORD" "$RESEND" "$R2_ID" "$R2_SECRET" "$R2_RO_ID" "$R2_RO_SECRET" "$B2_ID" "$B2_KEY" "$COS_PW" "$BACKUP_PW" "$JWT1" "$JWT2"
equals "the private deploy key is shown once" "$(grep -c -- '-----BEGIN OPENSSH PRIVATE KEY-----' out1)" 1
# Where the wizard writes (its own folder in /run is checked above). Text files
# only: the runner's home template brings programs that contain this text.
if sudo grep -rlI -e '-----BEGIN OPENSSH PRIVATE KEY-----' /etc/constructos /etc/constructos-backup /home/deploy/.ssh /opt/constructos/ops 2>/dev/null; then
  bad "a private key was left on the server"
fi
pass "no private key is left in the settings, the backup files or deploy's .ssh"
equals "one GitHub deploy key, limited to remote.sh" "$(sudo grep -c '^restrict,command="/opt/constructos/repo/deploy/remote.sh" ssh-ed25519 ' /home/deploy/.ssh/authorized_keys)" 1
equals "the output ends with the next step" "$(tail -n 1 out1)" "==> Next step: tell the lead: settings done"
grep -q 'systemctl enable --now constructos-backup-db.timer constructos-backup-files.timer constructos-backup-check.timer' out1 \
  || bad "the backup commands are not printed"
pass "the backup commands are printed"

# ── The four GitHub secrets work as the workflow uses them ───────────────────
section out1 'GitHub secrets' > secrets
sed -n '/-----BEGIN OPENSSH PRIVATE KEY-----/,/-----END OPENSSH PRIVATE KEY-----/p' out1 > deploy_key
chmod 0600 deploy_key
HOST="$(sed -nE 's/^ +DEPLOY_HOST +([^ ]+)$/\1/p' secrets)"
sed -nE 's/^ +DEPLOY_KNOWN_HOSTS +(.+)$/\1/p' secrets > known_hosts
[[ "$HOST" =~ ^[0-9.]+$ ]] || bad "DEPLOY_HOST is not this runner's address: [$HOST]"
equals "DEPLOY_KNOWN_HOSTS is one line for DEPLOY_HOST" "$(wc -l < known_hosts) $(cut -d' ' -f1 known_hosts)" "1 $HOST"
equals "DEPLOY_DATABASE" "$(sed -nE 's/^ +DEPLOY_DATABASE +(.+)$/\1/p' secrets)" "$DB_HOST:25060/constructos"
grep -qF "$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{ print $2 }')" secrets || bad "the host key fingerprint is not printed"
pass "the host key fingerprint is printed"
if ssh -i deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=known_hosts -o BatchMode=yes \
     "deploy@$HOST" status > ssh.out 2>&1; then
  bad "the deploy key ran a command that remote.sh must refuse"
fi
grep -q 'refused: unknown action' ssh.out || { cat ssh.out; bad "the deploy key did not reach deploy/remote.sh"; }
pass "DEPLOY_SSH_KEY with DEPLOY_KNOWN_HOSTS reaches only deploy/remote.sh on DEPLOY_HOST"
ssh -i admin -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o BatchMode=yes deploy@127.0.0.1 true || bad "the owner's own key no longer works for deploy"
pass "the owner's key still signs in as deploy"

# ── A second run without --force changes nothing ─────────────────────────────
sums > sums1
if wizard --test-answers answers1 > out2 2>&1; then show out2; bad "a second run without --force was accepted"; fi
grep -q 'settings exist already' out2 || { show out2; bad "a second run: wrong message"; }
sums > sums2
diff sums1 sums2 || bad "a refused second run changed a file"
pass "a second run without --force refuses and changes nothing"

# ── AI drafting switched on with deploy/ai/ (as root, on the real files) ─────
# A throwaway value in the form of an API key: never sent anywhere.
AI_KEY="sk-ant-api03-$(openssl rand -hex 48)"
AI_COMPANY=0f8fad5b-d9cb-469f-a165-70867728950e
printf 'ANTHROPIC_API_KEY=%s\n' "$AI_KEY" | sudo tee -a "$API" > /dev/null
root "$SOURCE/deploy/ai/ai-switch.sh" on --budget-usd 20 --companies "$AI_COMPANY" --alert-email "ops@$DOMAIN" > out-ai 2>&1 \
  || { cat out-ai; bad "ai-switch.sh on, as root on the set-up server"; }
equals "ai-switch.sh on leaves api.env at 640 root:deploy" "$(mode "$API")" "640 root:deploy"
equals "ai-switch.sh on: provider" "$(value "$API" DAILY_REPORT_AI_PROVIDER)" anthropic
no_secrets out-ai "$AI_KEY"
root "$SOURCE/deploy/ai/ai-switch.sh" status > out-ai 2>&1 || { cat out-ai; bad "ai-switch.sh status"; }
grep -q 'ANTHROPIC_API_KEY *set (never shown)' out-ai || { cat out-ai; bad "ai-switch.sh status: the key"; }
no_secrets out-ai "$AI_KEY"

# ── --force: copies first, new passwords; pg_read_all_data where it can be granted
psql_ -c 'GRANT pg_read_all_data TO doadmin WITH ADMIN OPTION'
{ printf '%s\n' "$DOMAIN" "ops@$DOMAIN" "$DB_HOST" "$DOADMIN_PASSWORD" paste; cat pgtls/ca.crt
  printf '%s\n' "$RESEND" "" "$R2_URL" "$R2_ID" "$R2_SECRET" "$R2_RO_ID" "$R2_RO_SECRET" "https://s3.eu-central-003.backblazeb2.com" \
    eu-central-003 constructos-backup-ci "$B2_ID" "$B2_KEY" "$AGE_KEY" none "" yes SHOW SHOW DONE; } > answers3
wizard --force --test-answers answers3 > out3 2>&1 || { show out3; bad "the wizard with --force"; }
COPIES="$(sudo sh -c 'ls -d /root/constructos-settings-*')"
equals "--force keeps one copy of the earlier settings" "$(printf '%s\n' "$COPIES" | wc -l)" 1
equals "the copy is root's only" "$(mode "$COPIES")" "700 root:root"
for f in etc/constructos/api.env etc/constructos/migrate.env etc/constructos/stack.env etc/constructos/certs/db-ca.crt \
         etc/constructos-backup/backup.env etc/constructos-backup/pgpass home/deploy/.ssh/authorized_keys; do
  sudo test -f "$COPIES/$f" || bad "the copy lacks $f"
done
same "the copy holds the earlier api.env" "$(sudo grep '^JWT_SECRET=' "$COPIES/etc/constructos/api.env")" "JWT_SECRET=$JWT1"
equals "nothing in the copy is open to others" "$(sudo find "$COPIES" -perm /077 | wc -l)" 0
pass "the copy holds the earlier settings"
[[ "$(value "$API" DATABASE_URL)" =~ ^postgresql://cos_app:([0-9a-f]{48})@ ]] || bad "DATABASE_URL after --force"
COS_PW2="${BASH_REMATCH[1]}"; BACKUP_PW2="$(sudo cut -d: -f5 "$B/pgpass")"
[ "$COS_PW2" != "$COS_PW" ] && [ "$BACKUP_PW2" != "$BACKUP_PW" ] && [ "$(value "$API" JWT_SECRET)" != "$JWT1" ] || bad "--force did not generate new values"
pass "--force generates new passwords and JWT secrets"
equals "cos_app signs in with its new password" "$(login cos_app "$COS_PW2")" cos_app
if login cos_app "$COS_PW" > /dev/null 2>&1; then bad "the earlier cos_app password still works"; fi
pass "the earlier cos_app password no longer works"
equals "constructos_backup signs in with its new password" "$(login constructos_backup "$BACKUP_PW2")" constructos_backup
equals "the backup account still signs in through its files" "$(as_backup 'SELECT current_user')" constructos_backup
equals "where doadmin may grant it, the backup role reads through pg_read_all_data" \
  "$(psql_ -d constructos -tAc "SELECT pg_has_role('constructos_backup', 'pg_read_all_data', 'MEMBER')")" t
equals "SMTP_PORT default" "$(value "$API" SMTP_PORT)" 465
same "a pasted CA certificate" "$(sudo cat /etc/constructos/certs/db-ca.crt)" "$(cat pgtls/ca.crt)"
equals "the key can be shown again on request" "$(grep -c -- '-----BEGIN OPENSSH PRIVATE KEY-----' out3)" 2
equals "still one GitHub deploy key" "$(sudo grep -c 'command="/opt/constructos/repo/deploy/remote.sh"' /home/deploy/.ssh/authorized_keys)" 1
no_secrets out3 "$DOADMIN_PASSWORD" "$RESEND" "$R2_ID" "$R2_SECRET" "$R2_RO_ID" "$R2_RO_SECRET" "$B2_ID" "$B2_KEY" "$COS_PW2" "$BACKUP_PW2" \
  "$(value "$API" JWT_SECRET)" "$(value "$API" JWT_REFRESH_SECRET)" "$AI_KEY"

# ── --force keeps the AI drafting lines; ai-switch.sh off ────────────────────
grep -q 'kept from the earlier api.env: DAILY_REPORT_AI_PROVIDER' out3 || { show out3; bad "--force does not report the AI lines it kept"; }
equals "--force keeps DAILY_REPORT_AI_PROVIDER" "$(value "$API" DAILY_REPORT_AI_PROVIDER)" anthropic
equals "--force keeps one DAILY_REPORT_AI_PROVIDER line" "$(sudo grep -c '^DAILY_REPORT_AI_PROVIDER=' "$API")" 1
equals "--force keeps the AI monthly budget" "$(value "$API" DAILY_REPORT_AI_MONTHLY_BUDGET_USD)" 20
equals "--force keeps the AI company allowlist" "$(value "$API" DAILY_REPORT_AI_COMPANY_ALLOWLIST)" "$AI_COMPANY"
equals "--force keeps the AI alert address" "$(value "$API" DAILY_REPORT_AI_ALERT_EMAIL)" "ops@$DOMAIN"
same "--force keeps the API key" "$(value "$API" ANTHROPIC_API_KEY)" "$AI_KEY"
root "$SOURCE/deploy/ai/ai-switch.sh" off > out-ai 2>&1 || { cat out-ai; bad "ai-switch.sh off"; }
equals "ai-switch.sh off" "$(value "$API" DAILY_REPORT_AI_PROVIDER)" disabled
equals "ai-switch.sh off leaves api.env at 640 root:deploy" "$(mode "$API")" "640 root:deploy"

echo
echo "The wizard's output in the first run (throwaway values, deploy key removed):"
show out1
echo
echo "ALL SETUP CHECKS PASSED ($PASSED)"
