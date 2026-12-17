#!/usr/bin/env bash
# Sets up the production settings of one ConstructOS server, once, after
# deploy/bootstrap-vps.sh --apply. Run as root, in a terminal: it asks questions.
#
#   setup-production.sh --dry-run    show the plan only: asks nothing, changes nothing
#   setup-production.sh              ask, then set everything up
#   setup-production.sh --force      the same when settings already exist: copies of
#                                    them are kept first in /root/constructos-settings-<time>/
#
# It asks only for what the providers gave you: the domain, a mailbox, the
# DigitalOcean database (host, doadmin password, CA certificate), the Resend key,
# the R2 and B2 endpoints and keys, and the backup public key (age1...).
# It then:
#   1. installs psql 16, age and Node.js if they are missing
#   2. creates or updates the database roles cos_app and constructos_backup with
#      new generated passwords (deploy/db/create-app-role.sql,
#      ops/backup/sql/backup-role.sql), always with certificate verification
#   3. writes /etc/constructos/api.env, migrate.env and stack.env from the examples
#      in deploy/ (root:deploy, 640) and the database CA certificate. With --force,
#      the AI drafting lines of the earlier api.env (deploy/ai/) are kept as they were
#   4. sets up the backups: account, /etc/constructos-backup, the scripts in
#      /opt/constructos/ops/backup and the systemd units (installed, not started)
#   5. makes the GitHub deploy key: the public half may only run deploy/remote.sh,
#      the private half is shown once and deleted
#   6. prints the next steps and the four GitHub secrets
# No secret is ever shown, logged or put on a command line, except the new deploy
# key, once, when you ask for it.
set -euo pipefail
umask 077
export LC_ALL=C

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_DIR=/etc/constructos
CERTS="$CONFIG_DIR/certs"
BACKUP_CONF=/etc/constructos-backup
BACKUP_HOME=/var/lib/constructos-backup
BACKUP_USER=constructos-backup
OPS=/opt/constructos/ops
UNITS=/etc/systemd/system
DEPLOY_USER=deploy
REMOTE=/opt/constructos/repo/deploy/remote.sh
HOST_KEY=/etc/ssh/ssh_host_ed25519_key.pub
DB_PORT=25060
DB_NAME=constructos
DB_ADMIN=doadmin
APP_BUCKET=constructos-prod
SETTINGS_FILES=(
  "$CONFIG_DIR/api.env" "$CONFIG_DIR/migrate.env" "$CONFIG_DIR/stack.env"
  "$BACKUP_CONF/backup.env" "$BACKUP_CONF/recipients.txt" "$BACKUP_CONF/pg_service.conf" "$BACKUP_CONF/pgpass"
)

DRY_RUN=0 FORCE=0 TEST_ANSWERS="" PRIVATE="" AUTH_KEYS="" ANSWER="" VALUE=""
DOMAIN="" ACME_EMAIL="" DB_HOST="" DB_ADMIN_PASSWORD="" RESEND_KEY="" SMTP_PORT=""
R2_ENDPOINT="" R2_KEY_ID="" R2_SECRET="" R2_READ_KEY_ID="" R2_READ_SECRET=""
B2_ENDPOINT="" B2_REGION="" B2_BUCKET="" B2_KEY_ID="" B2_KEY="" AGE_RECIPIENT="" NOTIFY_HOOK="" SERVER=""
COS_APP_PASSWORD="" BACKUP_DB_PASSWORD="" BACKUP_ROLE_READS="" KNOWN_HOSTS="" HOST_FINGERPRINT=""
declare -A ENV_VALUES=()

say()  { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
ok()   { printf '  ok      %s\n' "$*"; }
why()  { printf '    %s\n' "$*"; }
die()  { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

cleanup() {
  if [ -n "$PRIVATE" ] && [ -d "$PRIVATE" ]; then
    if [ -f "$PRIVATE/github-deploy" ]; then shred -u "$PRIVATE/github-deploy" 2>/dev/null || rm -f "$PRIVATE/github-deploy"; fi
    rm -rf "$PRIVATE"
  fi
}

# ── Answers ──────────────────────────────────────────────────────────────────
# read_answer <hidden 0|1> <prompt>: one line into ANSWER. Hidden input is not
# echoed. With --test-answers (CI only) the lines come from that file instead.
read_answer() {
  local hidden="$1" prompt="$2"
  ANSWER=""
  if [ -n "$TEST_ANSWERS" ]; then
    printf '%s' "$prompt"
    IFS= read -r ANSWER <&3 || die "the test answers ended at: $prompt"
    if [ "$hidden" = 1 ]; then printf '(hidden)\n'; else printf '%s\n' "$ANSWER"; fi
  elif [ "$hidden" = 1 ]; then
    IFS= read -r -s -p "$prompt" ANSWER || die "the input ended"
    printf '(hidden)\n' >&2
  else
    IFS= read -r -p "$prompt" ANSWER || die "the input ended"
  fi
  ANSWER="${ANSWER%$'\r'}"
}

# read_line: one more line of a pasted text into ANSWER, without a prompt.
read_line() {
  if [ -n "$TEST_ANSWERS" ]; then IFS= read -r ANSWER <&3 || die "the test answers ended in a pasted text"
  else IFS= read -r ANSWER || die "the input ended"; fi
  ANSWER="${ANSWER%$'\r'}"
}

trim() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  printf '%s' "${v%"${v##*[![:space:]]}"}"
}

# ask <variable> <hidden 0|1> <check> <prompt> [default]
# The check function reads VALUE (the trimmed answer), may tidy it, and returns
# 0 (good), 1 (refused: asked again) or 2 (unusual: the owner may keep it).
ask() {
  local name="$1" hidden="$2" check="$3" prompt="$4" default="${5:-}" rc
  while :; do
    if [ -n "$default" ]; then read_answer "$hidden" "$prompt [$default]: "; else read_answer "$hidden" "$prompt: "; fi
    VALUE="$(trim "$ANSWER")"
    [ -n "$VALUE" ] || VALUE="$default"
    rc=0
    "$check" || rc=$?
    if [ "$rc" = 0 ]; then break; fi
    if [ "$rc" = 2 ]; then
      read_answer 0 "    Use it anyway? Type yes, or press Enter to type it again: "
      if [ "$ANSWER" = yes ]; then break; fi
    fi
  done
  printf -v "$name" '%s' "$VALUE"
  VALUE=""
}

is_host() { [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]] && [ ${#1} -le 253 ]; }

check_domain() {
  VALUE="${VALUE,,}"
  is_host "$VALUE" || { why "Type the domain name only, for example example.co.ke: no https://, no /, no spaces."; return 1; }
  case "$VALUE" in www.*|app.*|api.*) why "Type the bare domain, without www., app. or api."; return 1 ;; esac
}
check_email() {
  VALUE="${VALUE,,}"
  [[ "$VALUE" =~ ^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}$ ]] || { why "That is not an email address."; return 1; }
}
check_db_host() {
  VALUE="${VALUE,,}"
  is_host "$VALUE" || { why "Type the host name only (Connection details, Host): no port, user, database or https://."; return 1; }
}
check_password() {
  [[ "$VALUE" =~ ^[[:graph:]]{8,200}$ ]] || { why "Expected 8 to 200 characters without spaces."; return 1; }
}
check_resend() {
  [[ "$VALUE" =~ ^[[:graph:]]{10,200}$ ]] || { why "Expected the API key, without spaces."; return 1; }
  [[ "$VALUE" =~ ^re_[A-Za-z0-9_]{16,}$ ]] || { why "A Resend API key starts with re_."; return 2; }
}
check_smtp_port() {
  [[ "$VALUE" =~ ^(465|587)$ ]] || { why "Type 465 or 587."; return 1; }
}
check_r2_endpoint() {
  VALUE="${VALUE,,}"; VALUE="${VALUE%/}"; VALUE="${VALUE%"/$APP_BUCKET"}"; VALUE="${VALUE%/}"
  [[ "$VALUE" =~ ^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || { why "Expected https://<account id>.r2.cloudflarestorage.com (bucket settings, S3 API)."; return 1; }
  [[ "$VALUE" =~ \.r2\.cloudflarestorage\.com$ ]] || { why "An R2 address ends with .r2.cloudflarestorage.com."; return 2; }
}
check_r2_key_id() {
  [[ "$VALUE" =~ ^[[:alnum:]]{16,128}$ ]] || { why "Expected the Access Key ID: letters and digits only."; return 1; }
  [[ "$VALUE" =~ ^[0-9a-f]{32}$ ]] || { why "An R2 Access Key ID has 32 characters 0-9 a-f."; return 2; }
}
check_r2_secret() {
  [[ "$VALUE" =~ ^[[:alnum:]]{16,128}$ ]] || { why "Expected the Secret Access Key: letters and digits only."; return 1; }
  [[ "$VALUE" =~ ^[0-9a-f]{64}$ ]] || { why "An R2 Secret Access Key has 64 characters 0-9 a-f."; return 2; }
}
check_r2_read_key_id() {
  check_r2_key_id || return $?
  [ "$VALUE" != "$R2_KEY_ID" ] || { why "This is the read and write key again. Backups should use the Object Read only token."; return 2; }
}
check_b2_endpoint() {
  VALUE="${VALUE,,}"; VALUE="${VALUE%/}"
  [[ "$VALUE" == *://* ]] || VALUE="https://$VALUE"
  [[ "$VALUE" =~ ^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || { why "Expected https://s3.<region>.backblazeb2.com (bucket details, Endpoint)."; return 1; }
  [[ "$VALUE" =~ ^https://s3\.[a-z0-9-]+\.backblazeb2\.com$ ]] || { why "A B2 endpoint looks like s3.<region>.backblazeb2.com."; return 2; }
}
check_b2_region() {
  VALUE="${VALUE,,}"
  [[ "$VALUE" =~ ^[a-z0-9-]{2,40}$ ]] || { why "Expected a region such as eu-central-003."; return 1; }
}
check_b2_bucket() {
  [[ "$VALUE" =~ ^[A-Za-z0-9-]{6,63}$ ]] || { why "Expected the bucket name: 6 to 63 letters, digits or hyphens."; return 1; }
  [[ "$VALUE" =~ ^[a-z0-9][a-z0-9-]*[a-z0-9]$ ]] || { why "Bucket names for the S3 API are lower case."; return 2; }
}
check_b2_key_id() {
  [[ "$VALUE" =~ ^[[:alnum:]]{10,128}$ ]] || { why "Expected the keyID: letters and digits only."; return 1; }
  [[ "$VALUE" =~ ^[0-9a-f]{24,26}$ ]] || { why "A B2 application keyID has about 25 characters 0-9 a-f."; return 2; }
}
check_b2_key() {
  [[ "$VALUE" =~ ^[A-Za-z0-9+/=]{10,128}$ ]] || { why "Expected the applicationKey: letters, digits, + and / only."; return 1; }
  [[ "$VALUE" =~ ^K[0-9A-Za-z+/]{25,40}$ ]] || { why "A B2 applicationKey starts with K and has about 31 characters."; return 2; }
}
check_age() {
  if [[ "$VALUE" =~ (age1[a-z0-9]+) ]]; then VALUE="${BASH_REMATCH[1]}"; fi
  [[ "$VALUE" =~ ^age1[02-9ac-hj-np-z]{58}$ ]] || { why "Paste the line \"Public key: age1...\" from age-keygen (age1 and 58 more characters)."; return 1; }
  if command -v age >/dev/null && ! printf 'check' | age -r "$VALUE" >/dev/null 2>&1; then
    why "age does not accept this public key: check that it was copied completely."; return 1
  fi
}
check_notify_hook() {
  [ "$VALUE" != none ] || return 0
  [[ "$VALUE" =~ ^/[A-Za-z0-9._/-]+$ ]] || { why "Type none, or the full path of a program."; return 1; }
  if [ ! -f "$VALUE" ] || [ ! -x "$VALUE" ]; then why "$VALUE is not an executable file on this server."; return 1; fi
}
check_server() {
  VALUE="${VALUE,,}"
  [[ "$VALUE" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || is_host "$VALUE" || { why "Expected the server's IPv4 address or host name."; return 1; }
}

# ── Helpers ──────────────────────────────────────────────────────────────────
# Percent-encodes everything but A-Z a-z 0-9 . _ ~ - (a password inside a URL).
urlencode() {
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [A-Za-z0-9._~-]) out+="$c" ;;
      *) printf -v c '%%%02X' "'$c"; out+="$c" ;;
    esac
  done
  printf '%s' "$out"
}

pgpass_escape() { local v="${1//\\/\\\\}"; printf '%s' "${v//:/\\:}"; }

# write_pgpass <file> <host> <user> <password>
write_pgpass() {
  printf '%s:%s:*:%s:%s\n' "$(pgpass_escape "$2")" "$DB_PORT" "$(pgpass_escape "$3")" "$(pgpass_escape "$4")" > "$1"
  chmod 0600 "$1"
}

# conninfo <user> <CA file>: libpq connection string, always verifying the server.
conninfo() {
  printf 'host=%s port=%s dbname=%s user=%s sslmode=verify-full sslrootcert=%s connect_timeout=15 application_name=constructos-setup' \
    "$DB_HOST" "$DB_PORT" "$DB_NAME" "$1" "$2"
}

# as_admin [psql arguments...]: psql as doadmin. The password is in a private
# password file, never in the environment or on the command line.
as_admin() {
  PGPASSFILE="$PRIVATE/admin.pgpass" psql -X -q -w -v ON_ERROR_STOP=1 -v VERBOSITY=terse "$(conninfo "$DB_ADMIN" "$PRIVATE/db-ca.crt")" "$@"
}

# The SCRAM-SHA-256 verifier of the password on stdin, as psql's \password
# makes it: the server never receives the password itself.
SCRAM_JS='const c = require("crypto");
const pw = require("fs").readFileSync(0);
const salt = c.randomBytes(16);
const n = 4096;
const salted = c.pbkdf2Sync(pw, salt, n, 32, "sha256");
const hmac = (k, s) => c.createHmac("sha256", k).update(s).digest();
const stored = c.createHash("sha256").update(hmac(salted, "Client Key")).digest("base64");
const server = hmac(salted, "Server Key").toString("base64");
process.stdout.write("SCRAM-SHA-256$" + n + ":" + salt.toString("base64") + "$" + stored + ":" + server);'

# set_role_password <role> <password>
set_role_password() {
  local role="$1" verifier
  verifier="$(printf '%s' "$2" | node -e "$SCRAM_JS")" || die "Node.js could not compute the password hash"
  [[ "$verifier" =~ ^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$ ]] || die "the password hash has an unexpected form"
  if ! { printf '%s\n' "\\set verifier '$verifier'"; printf '%s\n' "ALTER ROLE $role PASSWORD :'verifier';"; } \
      | as_admin -f - > "$PRIVATE/psql.log" 2>&1; then
    sed 's/^/    /' "$PRIVATE/psql.log"
    die "could not set the password of $role as $DB_ADMIN. If $role was added in the DigitalOcean panel, delete it there and run this again."
  fi
}

# render_env <example> <output>: the example, with every NAME= line named in
# ENV_VALUES set to its value. Each name must be in the example exactly once.
render_env() {
  local example="$1" out="$2" line name
  local -A seen=()
  : > "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]] && [ -n "${ENV_VALUES[${BASH_REMATCH[1]}]+set}" ]; then
      name="${BASH_REMATCH[1]}"
      [ -z "${seen[$name]:-}" ] || die "$example sets $name twice"
      seen[$name]=1
      line="$name=${ENV_VALUES[$name]}"
    fi
    printf '%s\n' "$line" >> "$out"
  done < "$example"
  for name in "${!ENV_VALUES[@]}"; do
    [ -n "${seen[$name]:-}" ] || die "$example has no $name= line"
  done
}

# require_values <file> <name...>: each name has a value in the file.
require_values() {
  local file="$1" name; shift
  for name in "$@"; do
    grep -qE "^$name=.+" "$file" || die "$name has no value in $(basename "$file")"
  done
}

# AI drafting settings, made with deploy/ai/ (docs/AI-ACTIVATION.md).
AI_SETTING_KEYS=(DAILY_REPORT_AI_PROVIDER DAILY_REPORT_AI_MODEL DAILY_REPORT_AI_TIMEOUT_MS DAILY_REPORT_AI_COMPANY_ALLOWLIST
                 DAILY_REPORT_AI_MONTHLY_BUDGET_USD DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY
                 DAILY_REPORT_AI_ALERT_EMAIL ANTHROPIC_API_KEY)

# keep_ai_settings <earlier api.env> <new api.env>: the AI drafting lines of the
# earlier file replace those of the new one (a line of the template keeps its
# place; the others are added at the end), so --force neither switches AI
# drafting off nor loses its key. Values are not shown.
keep_ai_settings() {
  local old="$1" new="$2" line name key
  local -A old_values=() written=()
  local -a kept=()
  [ -f "$old" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    name="${BASH_REMATCH[1]}"
    for key in "${AI_SETTING_KEYS[@]}"; do
      if [ "$name" = "$key" ]; then old_values[$key]="${BASH_REMATCH[2]}"; fi
    done
  done < "$old"
  [ "${#old_values[@]}" -gt 0 ] || return 0
  {
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]] && [ -n "${old_values[${BASH_REMATCH[1]}]+set}" ]; then
        name="${BASH_REMATCH[1]}"
        if [ -z "${written[$name]+set}" ]; then printf '%s=%s\n' "$name" "${old_values[$name]}"; written[$name]=1; fi
        continue
      fi
      printf '%s\n' "$line"
    done < "$new"
    for key in "${AI_SETTING_KEYS[@]}"; do
      if [ -n "${old_values[$key]+set}" ] && [ -z "${written[$key]+set}" ]; then printf '%s=%s\n' "$key" "${old_values[$key]}"; fi
    done
  } > "$new.ai"
  mv -f "$new.ai" "$new"
  for key in "${AI_SETTING_KEYS[@]}"; do
    if [ -n "${old_values[$key]+set}" ]; then kept+=("$key"); fi
  done
  ok "kept from the earlier api.env: ${kept[*]}"
}

existing_settings() {
  local f
  for f in "${SETTINGS_FILES[@]}"; do if [ -e "$f" ]; then printf '%s\n' "$f"; fi; done
  if [ -f "$AUTH_KEYS" ] && grep -qF "command=\"$REMOTE\"" "$AUTH_KEYS"; then printf '%s\n' "$AUTH_KEYS (a GitHub deploy key)"; fi
}

detect_address() {
  ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }' || true
}

missing_packages() {
  local major=0
  if command -v psql >/dev/null; then major="$(psql --version | awk '{ split($3, v, "."); print v[1] + 0 }')"; fi
  if ! command -v pg_dump >/dev/null || [ "$major" -lt 16 ]; then printf 'postgresql-client-16 '; fi
  if ! command -v age >/dev/null; then printf 'age '; fi
  if ! command -v node >/dev/null || ! node -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' 2>/dev/null; then printf 'nodejs '; fi
}

preconditions() {
  local f
  [ "$(id -u)" = 0 ] || die "run this as root"
  # shellcheck source=/dev/null
  [ "$(. /etc/os-release && echo "$ID")" = ubuntu ] || die "this script is written for Ubuntu LTS"
  id "$DEPLOY_USER" >/dev/null 2>&1 || die "user $DEPLOY_USER is missing: run deploy/bootstrap-vps.sh --apply first"
  AUTH_KEYS="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)/.ssh/authorized_keys"
  if [ ! -d "$CONFIG_DIR" ] || [ ! -f "$REMOTE" ] || [ ! -f "$AUTH_KEYS" ]; then
    die "run deploy/bootstrap-vps.sh --apply first ($CONFIG_DIR, $REMOTE or $AUTH_KEYS is missing)"
  fi
  [ -f "$HOST_KEY" ] || die "$HOST_KEY is missing"
  for f in deploy/.env.production.example deploy/migrate.env.example deploy/stack.env.example deploy/db/create-app-role.sql \
           ops/backup/sql/backup-role.sql ops/backup/backup.env.example ops/backup/systemd/constructos-backup-db.timer; do
    [ -f "$REPO/$f" ] || die "$REPO/$f is missing: run this script from a checkout of the repository"
  done
}

# ── The plan ─────────────────────────────────────────────────────────────────
show_plan() {
  local found missing
  echo "Plan only: nothing is asked, written or changed. Run it without --dry-run to set up."
  say "Checks"
  ok "root on Ubuntu; bootstrap-vps.sh was applied (user $DEPLOY_USER, $CONFIG_DIR, $REMOTE)"
  missing="$(missing_packages)"
  if [ -n "$missing" ]; then info "would install first: $missing"; else ok "psql 16 or newer, age and Node.js 18 or newer are installed"; fi
  found="$(existing_settings)"
  if [ -z "$found" ]; then
    ok "no settings yet"
  else
    printf '%s\n' "$found" | sed 's/^/  EXISTS  /'
    if [ "$FORCE" = 1 ]; then info "--force: copies go to /root/constructos-settings-<time>/ first, then everything is written again"
    else info "a run stops here: add --force to replace them (copies are kept first)"; fi
  fi
  say "It asks for"
  info "the domain; a mailbox for certificate notices (ACME_EMAIL)"
  info "DigitalOcean: host, $DB_ADMIN password, CA certificate (a file such as /root/db-ca.crt, or pasted)"
  info "the Resend API key; the SMTP port (465, or 587)"
  info "R2: the S3 API address, the Object Read & Write key pair, the Object Read only key pair"
  info "B2: endpoint, region, bucket, the Write Only key pair"
  info "the backup public key line (Public key: age1...); NOTIFY_HOOK (none); this server's address for GitHub"
  say "Then, after you type yes"
  info "1. creates or updates cos_app and constructos_backup with new generated passwords, as $DB_ADMIN with"
  info "   sslmode=verify-full (deploy/db/create-app-role.sql, ops/backup/sql/backup-role.sql; direct read"
  info "   grants where pg_read_all_data cannot be granted)"
  info "2. writes $CONFIG_DIR/api.env, migrate.env and stack.env (root:$DEPLOY_USER, 640) from the examples in"
  info "   deploy/, with generated JWT secrets, and $CERTS/db-ca.crt"
  info "3. backups: user $BACKUP_USER, $BACKUP_CONF (backup.env, recipients.txt, pg_service.conf, pgpass,"
  info "   db-ca.pem; 600), $BACKUP_HOME, $OPS/backup, the systemd units in $UNITS (installed, not started)"
  info "4. a new GitHub deploy key: its public half in $AUTH_KEYS, limited to $REMOTE;"
  info "   the private half is shown once when you ask, then deleted"
  info "5. prints the backup commands for after the first deploy, and the GitHub secrets DEPLOY_HOST,"
  info "   DEPLOY_SSH_KEY, DEPLOY_KNOWN_HOSTS and DEPLOY_DATABASE"
}

# ── Steps ────────────────────────────────────────────────────────────────────
install_missing_packages() {
  local missing
  missing="$(missing_packages)"
  if [ -z "$missing" ]; then ok "psql, age and Node.js are installed"; return; fi
  say "Installing the tools the checks need: $missing"
  # Packages are installed with the usual umask, not this script's private one.
  # A new server often runs its first automatic updates now: wait for them.
  # shellcheck disable=SC2086 # one argument per package
  if ! ( umask 022; export DEBIAN_FRONTEND=noninteractive
         apt-get -o DPkg::Lock::Timeout=600 update -q && apt-get -o DPkg::Lock::Timeout=600 install -y -q $missing ) > "$PRIVATE/apt.log" 2>&1; then
    tail -n 20 "$PRIVATE/apt.log"; die "could not install $missing"
  fi
  missing="$(missing_packages)"
  [ -z "$missing" ] || die "still missing after the installation: $missing"
  ok "installed"
}

ask_ca() {
  local src
  while :; do
    read_answer 0 "   DigitalOcean CA certificate: its file on this server, or type paste [/root/db-ca.crt]: "
    src="$(trim "$ANSWER")"
    [ -n "$src" ] || src=/root/db-ca.crt
    if [ "$src" = paste ]; then
      info "Paste the certificate, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----:"
      : > "$PRIVATE/pasted.crt"
      while :; do
        read_line
        printf '%s\n' "$ANSWER" >> "$PRIVATE/pasted.crt"
        [[ "$ANSWER" != *"-----END CERTIFICATE-----"* ]] || break
      done
      src="$PRIVATE/pasted.crt"
    elif [ ! -f "$src" ]; then
      why "$src does not exist. Copy it to the server first (scp), or type paste."
      continue
    fi
    if ! openssl x509 -in "$src" -noout 2>/dev/null; then why "That is not a PEM certificate (ca-certificate.crt from Connection details)."; continue; fi
    if ! openssl x509 -in "$src" -noout -checkend 0 >/dev/null 2>&1; then why "That certificate has expired."; continue; fi
    cp "$src" "$PRIVATE/db-ca.crt"
    return
  done
}

ask_database() {
  local out
  while :; do
    ask DB_HOST 0 check_db_host "   DigitalOcean database host (Connection details, public network)"
    ask DB_ADMIN_PASSWORD 1 check_password "   $DB_ADMIN password (hidden)"
    ask_ca
    write_pgpass "$PRIVATE/admin.pgpass" "$DB_HOST" "$DB_ADMIN" "$DB_ADMIN_PASSWORD"
    if out="$(as_admin -tA -c 'SHOW server_version' 2>&1)"; then
      ok "connected to $DB_HOST:$DB_PORT/$DB_NAME as $DB_ADMIN, certificate verified (PostgreSQL ${out%% *})"
      return
    fi
    printf '%s\n' "$out" | sed 's/^/    /'
    why "Check the host, the password, the certificate, that the database \"$DB_NAME\" exists, and that"
    why "Trusted sources in DigitalOcean list this server's address. Then enter them again."
  done
}

ask_everything() {
  local detected
  say "Questions (hidden answers are not shown while you type or paste them)"
  ask DOMAIN 0 check_domain "1. The domain you bought, for example example.co.ke"
  ask ACME_EMAIL 0 check_email "2. Mailbox for certificate notices (ACME_EMAIL)"
  echo "3. Database"
  ask_database
  ask RESEND_KEY 1 check_resend "4. Resend API key, Sending access (hidden)"
  ask SMTP_PORT 0 check_smtp_port "5. SMTP port: 465, or 587 if 465 is blocked" 465
  ask R2_ENDPOINT 0 check_r2_endpoint "6. R2 S3 API address (bucket settings, without /$APP_BUCKET)"
  ask R2_KEY_ID 1 check_r2_key_id "7. R2 Object Read & Write token: Access Key ID (hidden)"
  ask R2_SECRET 1 check_r2_secret "   R2 Object Read & Write token: Secret Access Key (hidden)"
  ask R2_READ_KEY_ID 1 check_r2_read_key_id "8. R2 Object Read only token: Access Key ID (hidden)"
  ask R2_READ_SECRET 1 check_r2_secret "   R2 Object Read only token: Secret Access Key (hidden)"
  ask B2_ENDPOINT 0 check_b2_endpoint "9. B2 bucket Endpoint (s3.<region>.backblazeb2.com)"
  detected=""
  if [[ "$B2_ENDPOINT" =~ ^https://s3\.([a-z0-9-]+)\.backblazeb2\.com$ ]]; then detected="${BASH_REMATCH[1]}"; fi
  ask B2_REGION 0 check_b2_region "   B2 region" "$detected"
  ask B2_BUCKET 0 check_b2_bucket "   B2 bucket name"
  ask B2_KEY_ID 1 check_b2_key_id "10. B2 Write Only application key: keyID (hidden)"
  ask B2_KEY 1 check_b2_key "    B2 Write Only application key: applicationKey (hidden)"
  ask AGE_RECIPIENT 0 check_age "11. Backup public key (the line Public key: age1...)"
  ask NOTIFY_HOOK 0 check_notify_hook "12. NOTIFY_HOOK: none, or the path of a notification program" none
  detected="$(detect_address)"
  ask SERVER 0 check_server "13. This server's address, as GitHub reaches it (DEPLOY_HOST)" "$detected"
}

confirm() {
  say "Summary"
  info "web app       https://app.$DOMAIN"
  info "API           https://api.$DOMAIN"
  info "website       https://$DOMAIN (and www.$DOMAIN)"
  info "ACME_EMAIL    $ACME_EMAIL"
  info "database      $DB_HOST:$DB_PORT/$DB_NAME: migrations as $DB_ADMIN, the API as cos_app, backups as constructos_backup"
  info "email         smtp.resend.com:$SMTP_PORT as resend, from ConstructOS <no-reply@$DOMAIN>"
  info "files         $R2_ENDPOINT, bucket $APP_BUCKET"
  info "backups       $B2_ENDPOINT, region $B2_REGION, bucket $B2_BUCKET"
  info "backup key    $AGE_RECIPIENT"
  info "NOTIFY_HOOK   $NOTIFY_HOOK"
  info "DEPLOY_HOST   $SERVER"
  info "keys and passwords: entered, not shown"
  if [ "$FORCE" = 1 ] && [ -e /opt/constructos/current ]; then
    info "A release is running. The database passwords and JWT secrets change now: deploy the current"
    info "commit again right after this, or the API cannot open new database connections."
  fi
  while :; do
    read_answer 0 "Type yes to set this up, or no to stop: "
    case "$ANSWER" in yes) return ;; no) die "stopped before any setting was changed" ;; esac
  done
}

keep_copies() {
  local dest f
  dest="/root/constructos-settings-$(date -u +%Y%m%dT%H%M%SZ)"
  install -d -m 0700 -o root -g root "$dest"
  for f in "${SETTINGS_FILES[@]}" "$CERTS/db-ca.crt" "$BACKUP_CONF/db-ca.pem" "$AUTH_KEYS"; do
    if [ -e "$f" ]; then cp -p --parents "$f" "$dest/"; fi
  done
  chmod -R go-rwx "$dest"
  ok "copies of the earlier settings: $dest (root only; delete it when you no longer need it)"
}

setup_roles() {
  say "Database roles"
  if ! as_admin -f "$REPO/deploy/db/create-app-role.sql" > "$PRIVATE/psql.log" 2>&1; then
    sed 's/^/    /' "$PRIVATE/psql.log"; die "deploy/db/create-app-role.sql failed"
  fi
  if grep -q 'cannot change role cos_app' "$PRIVATE/psql.log"; then sed 's/^/    /' "$PRIVATE/psql.log"; fi
  set_role_password cos_app "$COS_APP_PASSWORD"
  ok "cos_app: ready, new password"

  # The file creates the role; on a second run that statement fails and the
  # rest still applies. The result is checked below instead.
  as_admin -v ON_ERROR_STOP=0 -f "$REPO/ops/backup/sql/backup-role.sql" > "$PRIVATE/backup-role.log" 2>&1 || true
  [ "$(as_admin -tA -c "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'constructos_backup'")" = t ] \
    || { sed 's/^/    /' "$PRIVATE/backup-role.log"; die "the role constructos_backup could not be created"; }
  [ "$(as_admin -tA -c "SELECT coalesce('default_transaction_read_only=on' = ANY(rolconfig), false) FROM pg_roles WHERE rolname = 'constructos_backup'")" = t ] \
    || { sed 's/^/    /' "$PRIVATE/backup-role.log"; die "constructos_backup is not read-only by default"; }
  if [ "$(as_admin -tA -c "SELECT pg_has_role('constructos_backup', 'pg_read_all_data', 'MEMBER')")" = t ]; then
    BACKUP_ROLE_READS="through pg_read_all_data"
  else
    as_admin > "$PRIVATE/psql.log" 2>&1 <<SQL || { sed 's/^/    /' "$PRIVATE/psql.log"; die "the direct read grants for constructos_backup failed"; }
GRANT USAGE ON SCHEMA public TO constructos_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO constructos_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO constructos_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE $DB_ADMIN IN SCHEMA public GRANT SELECT ON TABLES TO constructos_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE $DB_ADMIN IN SCHEMA public GRANT SELECT ON SEQUENCES TO constructos_backup;
SQL
    BACKUP_ROLE_READS="through direct grants (pg_read_all_data could not be granted), also tables $DB_ADMIN creates later"
  fi
  set_role_password constructos_backup "$BACKUP_DB_PASSWORD"
  ok "constructos_backup: read-only, reads $BACKUP_ROLE_READS, new password"

  write_pgpass "$PRIVATE/check.pgpass" "$DB_HOST" cos_app "$COS_APP_PASSWORD"
  [ "$(PGPASSFILE="$PRIVATE/check.pgpass" psql -X -w -tA "$(conninfo cos_app "$PRIVATE/db-ca.crt")" -c 'SELECT current_user' 2>&1)" = cos_app ] \
    || die "cos_app cannot sign in with its new password"
  ok "cos_app signs in with its new password"
}

write_settings() {
  local f url_tls="sslmode=require&sslaccept=strict&sslcert=$CERTS/db-ca.crt"
  say "Settings files"
  install -d -m 0755 -o root -g "$DEPLOY_USER" "$CERTS"
  install -m 0644 -o root -g "$DEPLOY_USER" "$PRIVATE/db-ca.crt" "$CERTS/db-ca.crt"
  ok "$CERTS/db-ca.crt"

  ENV_VALUES=(
    [DATABASE_URL]="postgresql://cos_app:$(urlencode "$COS_APP_PASSWORD")@$DB_HOST:$DB_PORT/$DB_NAME?$url_tls&connection_limit=8"
    [JWT_SECRET]="$(openssl rand -hex 32)"
    [JWT_REFRESH_SECRET]="$(openssl rand -hex 32)"
    [APP_URL]="https://app.$DOMAIN"
    [CORS_ORIGIN]="https://app.$DOMAIN"
    [TRUST_PROXY]=1
    [SMTP_HOST]=smtp.resend.com
    [SMTP_PORT]="$SMTP_PORT"
    [SMTP_USER]=resend
    [SMTP_PASS]="$RESEND_KEY"
    [SMTP_FROM]="ConstructOS <no-reply@$DOMAIN>"
    [STORAGE_DRIVER]=s3
    [S3_ENDPOINT]="$R2_ENDPOINT"
    [S3_BUCKET]="$APP_BUCKET"
    [S3_REGION]=auto
    [S3_ACCESS_KEY_ID]="$R2_KEY_ID"
    [S3_SECRET_ACCESS_KEY]="$R2_SECRET"
    [DAILY_REPORT_AI_PROVIDER]=disabled
    [SENSITIVE_DATA_FIELDS]=disabled
  )
  [ "${ENV_VALUES[JWT_SECRET]}" != "${ENV_VALUES[JWT_REFRESH_SECRET]}" ] || die "the two JWT secrets are equal"
  render_env "$REPO/deploy/.env.production.example" "$PRIVATE/api.env"
  require_values "$PRIVATE/api.env" "${!ENV_VALUES[@]}"
  keep_ai_settings "$CONFIG_DIR/api.env" "$PRIVATE/api.env"
  ENV_VALUES=([MIGRATION_DATABASE_URL]="postgresql://$DB_ADMIN:$(urlencode "$DB_ADMIN_PASSWORD")@$DB_HOST:$DB_PORT/$DB_NAME?$url_tls")
  render_env "$REPO/deploy/migrate.env.example" "$PRIVATE/migrate.env"
  ENV_VALUES=([APP_DOMAIN]="app.$DOMAIN" [API_DOMAIN]="api.$DOMAIN" [SITE_DOMAIN]="$DOMAIN" [ACME_EMAIL]="$ACME_EMAIL"
              [BACKUP_CHECK_COMMAND]="" [CADDY_GLOBAL_OPTIONS]="")
  render_env "$REPO/deploy/stack.env.example" "$PRIVATE/stack.env"
  ENV_VALUES=()
  for f in api.env migrate.env stack.env; do
    install -m 0640 -o root -g "$DEPLOY_USER" "$PRIVATE/$f" "$CONFIG_DIR/$f"
    ok "$CONFIG_DIR/$f"
  done
}

setup_backups() {
  local f
  say "Backups"
  if id "$BACKUP_USER" >/dev/null 2>&1; then ok "user $BACKUP_USER"; else
    useradd --system --home "$BACKUP_HOME" --shell /usr/sbin/nologin "$BACKUP_USER"
    ok "user $BACKUP_USER created"
  fi
  install -d -o "$BACKUP_USER" -g "$BACKUP_USER" -m 0700 "$BACKUP_CONF" "$BACKUP_HOME"
  install -d -o root -g root -m 0755 "$OPS"
  rm -rf "$OPS/backup.new"
  cp -r "$REPO/ops/backup" "$OPS/backup.new"
  # Owned by root, readable (scripts runnable) by the backup account, writable by nobody else.
  chown -R root:root "$OPS/backup.new"
  chmod -R u+rwX,go+rX,go-w "$OPS/backup.new"
  rm -rf "$OPS/backup"
  mv "$OPS/backup.new" "$OPS/backup"
  ok "$OPS/backup (root's copy of ops/backup from this checkout)"

  printf '%s\n' "$AGE_RECIPIENT" > "$PRIVATE/recipients.txt"
  printf '%s\n' "[constructos_backup]" "host=$DB_HOST" "port=$DB_PORT" "dbname=$DB_NAME" "user=constructos_backup" \
    "sslmode=verify-full" "sslrootcert=$BACKUP_CONF/db-ca.pem" > "$PRIVATE/pg_service.conf"
  write_pgpass "$PRIVATE/pgpass" "$DB_HOST" constructos_backup "$BACKUP_DB_PASSWORD"
  cp "$PRIVATE/db-ca.crt" "$PRIVATE/db-ca.pem"
  ENV_VALUES=(
    [BACKUP_S3_ENDPOINT]="$B2_ENDPOINT" [BACKUP_S3_BUCKET]="$B2_BUCKET" [BACKUP_S3_REGION]="$B2_REGION"
    [BACKUP_S3_ACCESS_KEY_ID]="$B2_KEY_ID" [BACKUP_S3_SECRET_ACCESS_KEY]="$B2_KEY" [BACKUP_PROTECTION_CHECK]=api
    [SOURCE_S3_ENDPOINT]="$R2_ENDPOINT" [SOURCE_S3_BUCKET]="$APP_BUCKET" [SOURCE_S3_REGION]=auto
    [SOURCE_S3_ACCESS_KEY_ID]="$R2_READ_KEY_ID" [SOURCE_S3_SECRET_ACCESS_KEY]="$R2_READ_SECRET" [NOTIFY_HOOK]="$NOTIFY_HOOK"
  )
  # backup.env is read by bash: every value must be safe without quotes.
  for f in "${!ENV_VALUES[@]}"; do
    [[ "${ENV_VALUES[$f]}" =~ ^[A-Za-z0-9._:/+=-]+$ ]] || die "the value for $f has characters backup.env cannot hold"
  done
  render_env "$REPO/ops/backup/backup.env.example" "$PRIVATE/backup.env"
  ENV_VALUES=()
  for f in backup.env recipients.txt pg_service.conf pgpass db-ca.pem; do
    install -m 0600 -o "$BACKUP_USER" -g "$BACKUP_USER" "$PRIVATE/$f" "$BACKUP_CONF/$f"
    ok "$BACKUP_CONF/$f"
  done

  for f in "$OPS"/backup/systemd/*; do install -m 0644 -o root -g root "$f" "$UNITS/$(basename "$f")"; done
  systemctl daemon-reload
  ok "systemd units installed in $UNITS; the timers are not started yet"

  # The backup account reaches the database through its own files.
  if [ "$(runuser -u "$BACKUP_USER" -- env -i PATH="$PATH" PGSERVICEFILE="$BACKUP_CONF/pg_service.conf" PGPASSFILE="$BACKUP_CONF/pgpass" \
        psql -X -w -tA "service=constructos_backup connect_timeout=15" -c "SELECT current_user || ' ' || current_setting('default_transaction_read_only')" 2>&1)" \
        != "constructos_backup on" ]; then
    die "the backup account cannot sign in to the database with $BACKUP_CONF/pg_service.conf and pgpass"
  fi
  ok "the backup account signs in as constructos_backup (read-only)"
}

deploy_key() {
  local line
  say "GitHub deploy key"
  ssh-keygen -q -t ed25519 -N '' -C github-deploy -f "$PRIVATE/github-deploy"
  line="restrict,command=\"$REMOTE\" $(cat "$PRIVATE/github-deploy.pub")"
  { grep -vF "command=\"$REMOTE\"" "$AUTH_KEYS" || true; printf '%s\n' "$line"; } > "$PRIVATE/authorized_keys"
  install -m 0600 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$PRIVATE/authorized_keys" "$AUTH_KEYS"
  ok "public half added to $AUTH_KEYS: it can only run $REMOTE"
  KNOWN_HOSTS="$SERVER $(awk '{ print $1 " " $2 }' "$HOST_KEY")"
  HOST_FINGERPRINT="$(ssh-keygen -lf "$HOST_KEY" | awk '{ print $2 }')"
  info "In GitHub: the repository, Settings, Environments, production (created first, with its required"
  info "reviewer and the main branch rule), Environment secrets. The private key goes in DEPLOY_SSH_KEY."
  while :; do
    read_answer 0 "Type SHOW to see the private key now (shown here once, then deleted from this server): "
    [ "$ANSWER" != SHOW ] || break
  done
  while :; do
    echo
    cat "$PRIVATE/github-deploy"
    echo
    while :; do
      read_answer 0 "Copy every line above, -----BEGIN to -----END, into DEPLOY_SSH_KEY. Type DONE when it is saved, or SHOW to see it again: "
      case "$ANSWER" in DONE|SHOW) break ;; esac
    done
    [ "$ANSWER" = SHOW ] || break
  done
  shred -u "$PRIVATE/github-deploy" 2>/dev/null || rm -f "$PRIVATE/github-deploy"
  ok "the private key is deleted from this server"
}

finish() {
  say "After the first deploy, start the backups (as root on this server)"
  info "systemctl start constructos-backup-db.service && echo DB-BACKUP-OK"
  info "systemctl start constructos-backup-files.service && echo FILES-BACKUP-OK"
  info "systemctl enable --now constructos-backup-db.timer constructos-backup-files.timer constructos-backup-check.timer"
  info "systemctl list-timers 'constructos-backup-*'"
  info "If a start fails: journalctl -u constructos-backup-db -n 40 --no-pager (or -files)"
  say "GitHub secrets: the repository, Settings, Environments, production, Environment secrets"
  info "DEPLOY_HOST         $SERVER"
  info "DEPLOY_SSH_KEY      the private key shown above (no longer on this server)"
  info "DEPLOY_KNOWN_HOSTS  $KNOWN_HOSTS"
  info "                    host key fingerprint $HOST_FINGERPRINT, the one your computer showed"
  info "                    at your first ssh to this server"
  info "DEPLOY_DATABASE     $DB_HOST:$DB_PORT/$DB_NAME"
  say "Next step: tell the lead: settings done"
}

main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY_RUN=1; shift ;;
      --force) FORCE=1; shift ;;
      --test-answers) [ $# -ge 2 ] || die "--test-answers needs a file"; TEST_ANSWERS="$2"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) usage; exit 2 ;;
    esac
  done
  if [ -n "$TEST_ANSWERS" ]; then
    # Test only: the CI test answers from a file. Never on a real server.
    [ "${CI:-}" = true ] || die "--test-answers is for the CI test only"
    exec 3< "$TEST_ANSWERS"
  fi
  preconditions
  if [ "$DRY_RUN" = 1 ]; then show_plan; return; fi
  [ -n "$TEST_ANSWERS" ] || [ -t 0 ] || die "run this in a terminal: it asks questions"
  unset PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE PGSSLMODE PGSSLROOTCERT PGOPTIONS
  local found
  found="$(existing_settings)"
  if [ -n "$found" ] && [ "$FORCE" != 1 ]; then
    printf '%s\n' "$found" | sed 's/^/  EXISTS  /'
    die "settings exist already. Nothing was changed. To replace them, run this again with --force (copies are kept first)."
  fi
  PRIVATE="$(mktemp -d /run/constructos-setup.XXXXXX)"
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  echo "ConstructOS production setup. It installs missing tools first; nothing else changes until you"
  echo "type yes after the summary."
  install_missing_packages
  ask_everything
  confirm
  COS_APP_PASSWORD="$(openssl rand -hex 24)"
  BACKUP_DB_PASSWORD="$(openssl rand -hex 24)"
  if [ -n "$found" ]; then keep_copies; fi
  setup_roles
  write_settings
  setup_backups
  deploy_key
  finish
}

main "$@"; exit
