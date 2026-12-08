# Deploying ConstructOS to one server (VPS)

How to run the API and the web app on one Ubuntu LTS server (about 4 vCPU and 8 GB of memory), with a managed PostgreSQL database and a private S3-compatible bucket from any provider. The files are in [`deploy/`](../deploy). Nothing deploys automatically.

Read together with [DEPLOYMENT.md](DEPLOYMENT.md) (first company, smoke tests, file storage, support) and [PRODUCTION-CONFIG.md](../packages/api/docs/PRODUCTION-CONFIG.md) (every API variable). Where those two describe Railway steps, this page replaces them. The root `docker-compose.yml` is for local development only and is not used here.

## What runs where

```text
Internet ── 80/443 ──> Caddy ──> web  (127.0.0.1:3000)
                         └─────> API  (127.0.0.1:3001, one container) ──> PostgreSQL, bucket, SMTP
```

| Address | Goes to |
|---|---|
| `https://app.<domain>/api/v1/*`, `/uploads/*`, `/health` | the API directly: the web app uses the API on its own origin, so the sign-in cookie works and the browser makes no cross-origin request |
| `https://app.<domain>/*` | the web app |
| `https://api.<domain>/*` | the API, for the phone apps |
| `https://<domain>/*` | the public website: the static pages in [`site/`](../site) of the deployed release |
| `https://www.<domain>/*` | a permanent redirect to `https://<domain>` |

`app.<domain>`, `api.<domain>` and `<domain>` stand for the three host names the owner chooses (`APP_DOMAIN`, `API_DOMAIN` and `SITE_DOMAIN` in `stack.env`).

- **Caddy** rather than Nginx: it obtains and renews the certificates itself, so there is no separate certificate tool to maintain. Streamed responses are not buffered. Live updates (`SSE_ENABLED`) stay off for the pilot.
- Images are **built on the server** from a commit of `main`. No image registry is needed, and the last three releases stay on the disk for rollback.
- Containers run in UTC, with a read-only disk, without extra privileges, with memory limits (API 1.5 GB, web 768 MB, Caddy 256 MB) and rotated logs. The API and web processes are not root.
- The API never applies migrations when it starts (`npm start` is `node dist/server.js`). They are a separate step with their own connection, `MIGRATION_DATABASE_URL` (the owner role), which the API container does not receive. The API connects as the application role `cos_app`, which can read and write rows but not change the schema.
- Both database connections verify the server's certificate (`sslaccept=strict` with the provider's CA file).

## What the owner does in person

Working time only; waiting for DNS or a provider's review comes on top. The times are estimates.

| # | Step | About |
|---|---|---|
| 1 | Order the server: Ubuntu 24.04 LTS, 4 vCPU / 8 GB, region near the database | 15 min |
| 2 | Create the managed PostgreSQL database with backups and SSL enforcement on, download its CA certificate, restrict access to the server's address, and create the application role ([Database roles](#database-roles)) | 30 min |
| 3 | Create the private bucket and a key limited to it ([STORAGE-R2.md](../packages/api/docs/STORAGE-R2.md) §8) | 20 min |
| 4 | Create the SMTP account and verify the sending domain | 20 min, then up to a day for DNS |
| 5 | Choose the host names and create the DNS records ([Domain](#domain)) | 10 min, then up to an hour |
| 6 | Sign in to the server and run the bootstrap ([Server set-up](#server-set-up-once)) | 20 min |
| 7 | Fill in the three settings files | 20 min |
| 8 | Take and check a backup, run the first deploy | 30 min |
| 9 | Create the first company, run the smoke tests, verify the client addresses | 45 min |
| 10 | Approve the pull request with the domain lines, then build the Android app | 10 min, plus the build |

Steps 1 to 4 are independent. Step 4 takes the longest to become ready, so start it first.

## Domain

Create `app.<domain>`, `api.<domain>`, the bare `<domain>` and `www.<domain>`, each with an `A` record to the server's IPv4 address. Add `AAAA` records only if the server has working IPv6. There must be no proxying CDN in front: the client addresses rely on Caddy being the only proxy.

Then change exactly these lines in the repository. The address they hold now must not be used:

| File | Line | New value |
|---|---|---|
| `packages/web/.env.production` | 1, `NEXT_PUBLIC_API_URL` | `https://app.<domain>` (no trailing slash, no `/api/v1`) |
| `packages/mobile/eas.json` | 30, `build.production.env.EXPO_PUBLIC_API_URL` | `https://api.<domain>/api/v1` |
| `packages/mobile/eas.json` | 31, `build.production.env.EXPO_PUBLIC_WEB_URL` | `https://app.<domain>` (no trailing slash; "Forgot password?" opens `/forgot-password` there) |
| `packages/mobile/eas.json` | 32, `build.production.env.EXPO_PUBLIC_PRIVACY_URL` | the public privacy policy, for example `https://<site>/privacy.html` (login screen and Profile link to it) |

The server does not depend on the first line: the web image is built with `https://<APP_DOMAIN>` from `stack.env`, and `.env.production` is not copied into it. The Android app **does** depend on the second line (or on the `EXPO_PUBLIC_API_URL` of the EAS `preview` environment for a preview build): an app keeps the address it was built with.

## Server set-up (once)

1. Give root your SSH key and check that it works. Keep the provider's console access at hand.

   ```sh
   ssh-copy-id root@<server>
   ssh root@<server>
   ```

2. On the server, as root, copy the public key for the deploy user to `/root/deploy.pub`. Then get the script, look at the plan, and apply it:

   ```sh
   apt-get update && apt-get install -y git
   git clone https://github.com/Max-Mudu/constructos-platform.git /root/constructos-setup
   cd /root/constructos-setup
   git checkout --detach <reviewed commit>    # the commit of main you have reviewed, not whatever main is now
   less deploy/bootstrap-vps.sh               # read what it will run
   ./deploy/bootstrap-vps.sh --ssh-key-file /root/deploy.pub            # shows what it would do
   ./deploy/bootstrap-vps.sh --ssh-key-file /root/deploy.pub --apply
   ```

   It sets up the `deploy` user, key-only SSH, a firewall (SSH, 80 and 443 only), fail2ban, automatic security updates (with a reboot at 00:30 UTC when needed; the containers start again by themselves), UTC, swap and Docker. Running it again changes only what is missing.

3. **Before closing the session**, open a second terminal and check `ssh root@<server>` and `ssh deploy@<server>`.

Members of the `docker` group can become root on the server. Protect the deploy key like a root key, and give it a passphrase.

If the provider has its own network firewall, allow TCP 22, 80 and 443 there too.

## Settings with the wizard (once)

After the bootstrap, [`deploy/setup-production.sh`](../deploy/setup-production.sh) does the rest of the server set-up in one session, instead of the manual steps in [Database roles](#database-roles), [Settings files](#settings-files-once), the backup set-up and the deploy key of [Deploying from GitHub](#deploying-from-github-optional-later). As root, from the same reviewed checkout:

```sh
cd /root/constructos-setup
./deploy/setup-production.sh --dry-run     # the plan: asks nothing, changes nothing
./deploy/setup-production.sh
```

It asks only for what the providers give you: the domain, `ACME_EMAIL`, the DigitalOcean host, `doadmin` password and CA certificate (a file such as `/root/db-ca.crt`, or pasted), the Resend key, the R2 and B2 endpoints and key pairs, and the backup public key (`age1...`). It checks each answer and reads keys and passwords without showing them. Then it:

- creates or updates `cos_app` and `constructos_backup` with new generated passwords, as `doadmin` with `sslmode=verify-full` (`create-app-role.sql`, `ops/backup/sql/backup-role.sql`; direct read grants where `pg_read_all_data` cannot be granted);
- writes `/etc/constructos/api.env`, `migrate.env` and `stack.env` (root:deploy, 0640) from the examples, with generated JWT secrets, and `certs/db-ca.crt`;
- sets up the backups as in [BACKUP-RESTORE.md](BACKUP-RESTORE.md): account, `/etc/constructos-backup`, the root-owned copy in `/opt/constructos/ops/backup`, and the systemd units, installed but not started;
- makes the GitHub deploy key: the public half limited to `deploy/remote.sh`, the private half shown once when you ask for it, then deleted;
- prints the commands that start the backups after the first deploy, and the four `production` secrets (`DEPLOY_KNOWN_HOSTS` from the server's own host key, with its fingerprint).

It refuses to run while settings exist. `--force` first keeps a root-only copy in `/root/constructos-settings-<time>/`, then replaces everything, passwords included: deploy the current commit again afterwards. Apart from that one deploy key, no secret is shown, logged or put on a command line.

## Database roles

Two roles, on one database:

| Role | Used by | May |
|---|---|---|
| the owner role (`doadmin` on DigitalOcean) | `MIGRATION_DATABASE_URL`: migrations and the privileges step | change the schema |
| `cos_app` | `DATABASE_URL`: the running API | read and write rows; read the migration history; add audit rows but never change or remove them |

Once, as the owner role, connected to the app's database, run [`deploy/db/create-app-role.sql`](../deploy/db/create-app-role.sql), for example with `psql "<owner connection string>" -f deploy/db/create-app-role.sql`. It creates `cos_app` only if it does not exist yet and never contains a password: give a new role its password with `\password cos_app` in psql (it prompts for it), or use the one the provider's panel generated. It also sets the role's time limits. If the role was made by another administrator and cannot be changed, it says so instead of failing. Every deploy then applies [`deploy/db/grants.sql`](../deploy/db/grants.sql) after the migrations. That file also removes any access that a provider's own data-API roles have to the app's tables, and stops with a message naming the owner if `PUBLIC` can still create objects in schema `public` (only the schema's owner can revoke that). The deploy stops if `DATABASE_URL` uses a role that can change the schema.

- Do not enable row-level security on the app's tables: the API would then see no rows. If the provider offers a data API on the database, turn it off: the app does not use it.
- `DATABASE_URL` and `MIGRATION_DATABASE_URL` must name the same host, port and database; the deploy compares them before migrating.
- Both connections must verify the server certificate. Save the provider's CA certificate as `/etc/constructos/certs/db-ca.crt` (root:deploy, 0644, in a directory with mode 0755) and end both URLs with `?sslmode=require&sslaccept=strict&sslcert=/etc/constructos/certs/db-ca.crt`. Without `sslaccept=strict`, Prisma encrypts but does not check the certificate. The deploy refuses a URL unless it has exactly one each of `sslmode=require`, `sslaccept=strict` and `sslcert` naming a file in `/etc/constructos/certs`.
- Use direct (or session-mode) connections, not a transaction pooler. Add `&connection_limit=8` to `DATABASE_URL`: the smallest managed plans allow about 22 connections, and the migration step, the schema check and the first-company command each open their own while the API runs.
- A database restored from a provider backup may not keep `cos_app`'s password: set it again after a restore.

### DigitalOcean Managed PostgreSQL

The chosen database: PostgreSQL 16, Standard Edition, Frankfurt. Standard Edition has a downloadable CA certificate, which the deploy needs.

1. In the database's **Users & Databases** tab, add the database `constructos`. Its owner is `doadmin`, so `doadmin` also owns schema `public` (PostgreSQL 15 and later).
2. In **Network Access** (trusted sources), add only the server's IPv4 address. Remove any broader rule. IPv6 rules are not possible there; the containers connect over IPv4.
3. In **Connection details**, download the CA certificate and save it on the server as `/etc/constructos/certs/db-ca.crt`.
4. `MIGRATION_DATABASE_URL`: `doadmin`, database `constructos`, the direct connection (host and port `25060` from Connection details, not a connection pool). `DATABASE_URL`: `cos_app` on the same host, port and database. Both end with the TLS parameters above; `DATABASE_URL` also with `&connection_limit=8`.
5. Create `cos_app` with `create-app-role.sql` as `doadmin` (above). If you add it in the panel instead, the panel generates its password; run the script anyway, and read its warning if it cannot change the role.
6. The first deploy runs the migrations and `grants.sql` as `doadmin`. A message saying that every role can still create in schema `public` means the database's owner is not `doadmin`: run the `REVOKE` it prints as that owner, or recreate the database in the panel.

`doadmin` is not a superuser. The Deploy check runs the migrations, `create-app-role.sql`, `grants.sql` and the whole API suite (as `cos_app`) against PostgreSQL 16 with an owner role of that kind.

## Settings files (once)

As root on the server:

```sh
cd /opt/constructos/repo/deploy
install -m 0640 -o root -g deploy .env.production.example /etc/constructos/api.env
install -m 0640 -o root -g deploy migrate.env.example     /etc/constructos/migrate.env
install -m 0640 -o root -g deploy stack.env.example       /etc/constructos/stack.env
nano /etc/constructos/api.env     # then migrate.env and stack.env
```

- Generate each JWT secret with `openssl rand -hex 32` on the server and paste it straight into the file.
- Values are literal: no quotes, nothing after the value. A password inside a URL must be percent-encoded.
- `DATABASE_URL` uses `cos_app`; `MIGRATION_DATABASE_URL` uses the owner role, on the **same** database. Both carry the TLS parameters from [Database roles](#database-roles).
- The files stay in `/etc/constructos` (root owns them, only `deploy` may read them). They are never committed, and `deploy.sh` refuses to run if other users can read them.
- Keep a copy of the secrets in the owner's password manager.

After changing a setting, deploy the current commit again: only the containers whose settings changed are replaced. A change of `API_DOMAIN` needs this too, because the web app is rebuilt with it.

## Deploying

As `deploy` on the server:

```sh
cd /opt/constructos/repo && git pull --ff-only
./deploy/deploy.sh preflight --commit <full commit id on main>
```

`preflight` changes nothing that is running. It checks that the commit is on `main` and that the five CI jobs succeeded on it, builds the images, validates the proxy configuration, shows the migration target as `host:port/name`, asks you to type it, and lists the pending migrations.

If migrations are pending, read them and take a backup now. Then:

```sh
./deploy/deploy.sh deploy --commit <the same commit id>
```

In addition to the preflight steps, it:

1. **Backup gate**, only when migrations are pending: runs `BACKUP_CHECK_COMMAND` from `stack.env` if it is set (a command that succeeds only when a recent backup exists) and asks where the backup is. The answer is written to `/opt/constructos/releases.log`. Leave credentials out of it. A first deploy to an empty database also asks; answer that the database is empty.
2. **Migrations**: `prisma migrate deploy` with `MIGRATION_DATABASE_URL`. The old release is still serving requests, so every migration must work with it (add first, remove in a later release).
3. **Privileges**: `deploy/db/grants.sql`, on every deploy.
4. **Schema check** with the API's own connection: stops if the API would use a database without these migrations, or a role that can change the schema.
5. **Start**: the old API container is stopped before the new one starts, so there are never two. Expect a short interruption, and deploy outside working hours.
6. **Health check** through the proxy: `/health`, `/login`, and one API container. If it fails, the previous release is started again.

The first start also waits for the certificates. If that fails, check the DNS records and `docker logs constructos-caddy`. While experimenting, use the staging line in `stack.env.example`, because the certificate authority limits repeated attempts.

Then follow DEPLOYMENT.md: [First company and administrator](DEPLOYMENT.md#first-company-and-administrator) and [Smoke tests](DEPLOYMENT.md#smoke-tests). Where it says "in the API service's own environment", use `docker exec constructos-api`:

```sh
docker exec constructos-api node dist/scripts/create-first-company.js ... --confirm-production --dry-run
```

`./deploy/deploy.sh status` shows the releases, the last events and the containers.

## Client addresses

Caddy replaces `X-Forwarded-For` with the address of the connection, whatever the client sent. Both origins reach the API through exactly one proxy, so the setting is:

```text
TRUST_PROXY=1
```

The web build keeps its `/api/v1` rewrite (`API_INTERNAL_URL=http://api:3001`, the private container network). Caddy sends API calls to the API before they reach it; if one did pass through it, the header is forwarded unchanged and the result is the same.

Verify on the server after the first deploy, and after any change to the proxy or to `TRUST_PROXY`:

1. Sign in on the web app, and on a phone with mobile data. Run the query in [PRODUCTION-CONFIG.md §3](../packages/api/docs/PRODUCTION-CONFIG.md#3-client-address-and-trust_proxy): each row must show that device's public address. On this server that includes the **web** sign-in.
2. From your computer, send a marked request to each origin, with a header the proxy must discard:

   ```sh
   curl -s -H 'X-Forwarded-For: 203.0.113.9' https://api.<domain>/api/v1/address-check
   curl -s -H 'X-Forwarded-For: 203.0.113.9' https://app.<domain>/api/v1/address-check
   ```

   On the server, both lines must show your own public address as `remoteAddress`, and never `203.0.113.9`, `127.0.0.1` or a `172.` address:

   ```sh
   docker logs --since 5m constructos-api 2>&1 | grep address-check | grep -o '"remoteAddress":"[^"]*"'
   ```

3. Record the result. Leave `RATE_LIMIT_PER_USER` out of `api.env` until both checks pass and the owner decides to turn it on.

## Rollback

```sh
./deploy/deploy.sh rollback                  # to the previous release
./deploy/deploy.sh rollback --to <commit id> # to another one listed by `status`
```

This starts the earlier images and never touches the database. **A rollback does not undo a database migration:** any migration the newer release applied stays applied. Undoing one needs a corrective migration or a restore from the backup taken before the deploy, and that is the owner's decision. The earlier release runs against the newer schema, which works as long as migrations only add. Rolling back takes about as long as a restart, because nothing is built.

### When a migration fails

The previous release keeps running. Do not edit the database by hand and do not deploy again. Keep the output, find the cause with `preflight`, and fix it with a corrected migration through a pull request. If a migration is recorded as failed, resolving it (`prisma migrate resolve`) or restoring the backup is a decision for the owner, with the backup at hand.

## Deploying from GitHub (optional, later)

`.github/workflows/deploy-production.yml` runs the same script over SSH. It starts by hand only and stops at once while its secrets are missing. The server procedure above does not need it. To use it, the owner, in this order:

1. Creates the environment `production` (Settings → Environments) and sets its protection rules **before adding any secret**: a **required reviewer**, and deployment branches limited to `main`.
2. Creates a separate SSH key pair for it, without a passphrase, used for nothing else. On the server, adds the public key to `/home/deploy/.ssh/authorized_keys` as one line that limits it to the deploy wrapper:

   ```text
   restrict,command="/opt/constructos/repo/deploy/remote.sh" ssh-ed25519 AAAA... github-deploy
   ```

   With `restrict` and a forced command, the key opens no shell, no terminal and no forwarding; `deploy/remote.sh` accepts only `preflight`, `deploy` or `rollback` with checked arguments.
3. Adds these environment secrets: `DEPLOY_HOST`, `DEPLOY_SSH_KEY` (the private key), `DEPLOY_KNOWN_HOSTS` (the output of `ssh-keyscan <server>`, compared with the fingerprint in the provider's console) and `DEPLOY_DATABASE` (the migration target, `host:port/name`).

The repository is public, so the run only shows whether it succeeded. The details are in `/opt/constructos/github-deploy.log` on the server.

## Routine operation

| What | How |
|---|---|
| API log | `docker logs --since 1h constructos-api` |
| Proxy log (addresses without query strings or headers) | `docker logs --since 1h constructos-caddy` |
| Restart one container | `docker restart constructos-api` |
| Disk space | `df -h /`; old releases and build files are removed after each deploy |
| Certificates | renewed by Caddy; keep the `constructos_caddy_data` volume |
| Base images | pinned by version and digest in `deploy/`; update them through a pull request at least monthly |
| Backups | database and bucket, as in [DEPLOYMENT.md](DEPLOYMENT.md#backups-and-restore); the server itself holds no business data |
| Server lost | new server, same steps, same settings files from the password manager |

Watch `https://app.<domain>/health` from an outside monitor: 200 means that the API and the database answer, 503 that the database does not.

## How these files are tested

The "Deploy check" workflow runs for pull requests that change them. On throwaway runners it builds the images, runs `deploy.sh` end to end (refusals, migration gates, deploy, automatic return, rollback, proxy headers, client addresses, upload limit, logs), and applies the bootstrap twice. After a bootstrap it runs the settings wizard against a throwaway PostgreSQL 16 with TLS and a `doadmin` that is not a superuser: files and modes, both roles sign in, `deploy.sh` accepts the files, no secret in the output, the deploy key reaches only `remote.sh`, a second run is refused and `--force` replaces. It does not cover real DNS, public certificates, the chosen database provider (including its pooler and TLS), the bucket, SMTP, or the manual GitHub workflow's connection to a server. The first deploy is the first test of those.
