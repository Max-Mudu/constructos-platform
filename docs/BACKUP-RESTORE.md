# ConstructOS — Backups and Restore

How the database and the stored files are backed up, how they are restored, and how a restore is proven correct. The tools are in [`ops/backup/`](../ops/backup/). They run on any Ubuntu server against any managed PostgreSQL and any S3-compatible storage; nothing in them is tied to one provider.

## 1. What is backed up

| What | How | When | Where |
|---|---|---|---|
| Database (`public` schema) | `pg_dump` custom format, plus a *fingerprint*: row count and content hash of every table, taken in the same database snapshot | Every 6 hours (00:15, 06:15, 12:15, 18:15 UTC) | Backup storage, `db/daily/`, `db/weekly/`, `db/monthly/` |
| Stored files (photos, documents, drawings, PDFs, logos) | Every object of the application's private bucket, copied one by one; only new or changed objects are uploaded | Every 6 hours, 30 minutes after the database backup | Backup storage, `files/objects/` |
| File manifest | For each object: its key, size, SHA-256, content type, and the database columns that refer to it | With every file backup | Backup storage, `files/manifests/` |

- **Encrypted before upload.** Every dump, fingerprint, file and file manifest is encrypted on the server with a public key (`age`, or GnuPG). The server holds only the public key, so it cannot read any backup, including its own.
- **Independent storage.** The backup storage is a different provider or account from the application's own bucket, with its own key.
- **Consistent.** The dump and its fingerprint come from one read-only transaction, so the backup describes one moment even while people are working.
- **Checked before upload.** The archive is read back (`pg_restore --list`) and must contain every table the database has. Every upload carries a signed SHA-256 and a signed `Content-MD5` of its content, so the storage service rejects a damaged transfer. A bucket with object lock retention requires `Content-MD5`.
- **Never overwritten.** Backup names contain the time and a random part. A changed file gets a new copy; the earlier copy stays until retention removes it.
- **Kept by the storage itself.** The backup bucket must have object lock, or at least versioning with earlier versions kept for the retention period (§5, step 6). Each run asks the bucket first and stops if it reports neither.

## 2. Recovery objectives

| | Design target | Measured |
|---|---|---|
| Recovery point (data that can be lost) | Database: at most 6 hours. Files: at most 6 hours. A provider's point-in-time recovery, where enabled, shortens this for the database. | Not measured with the production providers. |
| Recovery time (until the restored copy is verified) | 4 hours for pilot-sized data, of which most is creating the new database and bucket and changing settings. | Local rehearsal, 3 Dec 2026 (151 rows, 16 files): restore of the database 6 s, of the files 5 s, verification 2 s. These figures show that the steps work, not how long they take with real data and real providers. |

Measure both again at the first restore test with the real providers, then at every quarterly test, and record them in §9.

## 3. The tools

| File | Runs on | Does |
|---|---|---|
| `backup-db.sh` | Backup server | Dump, fingerprint, check, encrypt, upload. Exit code 0 only when everything is uploaded. |
| `backup-files.sh` | Backup server | Copies new and changed files, writes the manifest. Exit code 4 when the database names a file the bucket does not have. |
| `check-backup.js state` / `check-and-notify.sh` | Backup server | Age of the last good backups; notifies when they are too old. |
| `check-backup.js remote` | Monitoring machine | Reads the backup storage: the newest backups are recent and every object they need is there. |
| `restore-db.sh` | Trusted machine | Restores a database backup into a new, empty database. |
| `restore-files.sh` | Trusted machine | Restores the files into a new, empty bucket or directory. |
| `verify-restore.js` | Trusted machine | Proves that the restored database and files match the backup. |
| `prune-backups.js` | Trusted machine | Removes backups past their retention (shows first, removes only when confirmed). |
| `sql/backup-role.sql` | Database, once | Creates the read-only database role used for backups. |
| `systemd/` | Backup server | Timers for the backups and the hourly age check. |
| `test/` | Development machine | Unit tests and the full rehearsal (§10). |

Requirements: bash, Node.js 18 or newer (no packages to install), PostgreSQL client tools of the same major version as the server or newer (`pg_dump --version`), `age` (or GnuPG), `flock`.

## 4. Access

| Who or what | Holds | Can |
|---|---|---|
| Backup server | Read-only database role; read-only key for the application bucket; a key for the backup storage that can add objects and read the bucket's lock and versioning settings; the **public** encryption key | Make backups. It cannot read, list or decrypt backups. It can add objects; with object lock it cannot remove or replace a stored backup while the lock lasts, and with versioning a replaced or deleted object stays available as an earlier version for the retention period. |
| Owner (key custodian) | The **private** encryption key, offline (encrypted removable media or a password manager), plus a second copy in a separate place | Decrypt backups. Without this key no backup can be restored: keep two copies. |
| Operator doing a restore | A read/list key for the backup storage; the private key only for the duration of the restore | Restore into new, empty targets. |
| Monitoring | A read/list key for the backup storage | Run `check-backup.js remote`. |
| Retention (trusted machine) | A key for the backup storage that may delete | Run `prune-backups.js`. |

- Credentials are kept in files of mode 600: the settings file (`/etc/constructos-backup/backup.env`), a libpq service file and a libpq password file. No password, key or connection string is ever passed on a command line. The scripts refuse a service file that contains a password.
- The backup scripts refuse to run when the "public key" file contains a private key.
- Use `sslmode=verify-full` in the service file for a database reached over a network.
- Choose a provider for the backup storage that offers both an add-only key and object lock (for example Backblaze B2). A provider whose keys always include delete rights is acceptable only with object lock on.

## 5. One-time set-up of the backup server

1. **Packages.** `postgresql-client-<server major version>` (from the PostgreSQL apt repository when Ubuntu's own version is older than the server), `age`, `nodejs`, `curl`.
2. **Account and folders.**
   ```sh
   sudo useradd --system --home /var/lib/constructos-backup --shell /usr/sbin/nologin constructos-backup
   sudo install -d -o constructos-backup -g constructos-backup -m 700 /etc/constructos-backup /var/lib/constructos-backup
   sudo install -d -o root -g root -m 755 /opt/constructos/ops
   # copy ops/backup to /opt/constructos/ops/backup (owned by root, not writable by the backup account)
   ```
   On the application server, `/opt/constructos` already exists and belongs to the `deploy` user (`deploy/bootstrap-vps.sh`): leave its owner as it is, or deploys stop.
3. **Encryption key (on the owner's trusted machine, never on the server).**
   ```sh
   age-keygen -o constructos-backup.key       # private key: store offline, two copies
   age-keygen -y constructos-backup.key       # prints the public key (age1...)
   ```
   Put the public key line into `/etc/constructos-backup/recipients.txt` on the server.
   With GnuPG instead: `ENCRYPT_TOOL=gpg`, the exported public key (`gpg --export --armor`) as `ENCRYPT_PUBLIC_KEY_FILE`; for a restore, the exported private key as `DECRYPT_IDENTITY_FILE` and its passphrase in a file named by `DECRYPT_PASSPHRASE_FILE`.
4. **Database role.** As a database administrator, run `sql/backup-role.sql`, then `\password constructos_backup` in psql. Where `pg_read_all_data` cannot be granted, use the direct grants listed at the end of that file.
5. **Connection files** (`/etc/constructos-backup/pg_service.conf` and `pgpass`, mode 600, owner `constructos-backup`), as shown in `backup.env.example`. For a managed database, use the direct connection or a session-mode pooler; a transaction-mode pooler does not work with `pg_dump`.
6. **Storage keys.**
   - Application bucket: a key that can only read and list.
   - Backup storage (another provider or account) **must** keep earlier versions. Example for Backblaze B2 (not yet tried with a B2 account; check the names in the B2 console):
     - Create a private bucket with **Object Lock** enabled, and set a default retention of 30 days in Compliance mode. B2 keeps earlier versions of every object by default; keep the lifecycle setting "keep all versions", or one that deletes earlier versions no sooner than 30 days after they stop being current.
     - Create an application key restricted to that bucket with only `writeFiles` and `readBucketRetentions` (plus `readBuckets` if B2 asks for it to answer the versioning question). It has no `deleteFiles`, `listFiles` or `readFiles`.
     - With another provider: object lock (or bucket lock) with a default retention of at least 30 days, or versioning with a lifecycle rule that keeps noncurrent versions for at least 30 days; a key without delete rights where offered.
   - Lifecycle rules on the backup storage: abort incomplete uploads after 1 day. Retention of current backups is done by `prune-backups.js` (§8), because the file copies must be kept as long as a kept backup needs them, whatever their age. In a versioned bucket its deletions leave earlier versions, which the bucket's own rule removes after the period above.
   - Each backup run asks the bucket for its object lock and versioning settings and stops when it reports neither. If the provider does not answer these questions for an add-only key, check the settings by hand in the provider's console after every change to the bucket, record the check, and set `BACKUP_PROTECTION_CHECK=manual`.
7. **Settings.** Copy `backup.env.example` to `/etc/constructos-backup/backup.env` (mode 600) and fill it in. Copy `notify.example.sh` to `/etc/constructos-backup/notify.sh` (mode 700) and put the alert and heartbeat addresses in the files it names.
8. **First runs**, as the backup account:
   ```sh
   sudo -u constructos-backup bash /opt/constructos/ops/backup/backup-db.sh
   sudo -u constructos-backup bash /opt/constructos/ops/backup/backup-files.sh
   sudo -u constructos-backup bash -c 'set -a; . /etc/constructos-backup/backup.env; node /opt/constructos/ops/backup/check-backup.js state'
   ```
9. **Timers.**
   ```sh
   sudo cp /opt/constructos/ops/backup/systemd/* /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now constructos-backup-db.timer constructos-backup-files.timer constructos-backup-check.timer
   systemctl list-timers 'constructos-backup-*'
   ```
10. **Restore test** (§7 and §9) before the system is used for real work.

## 6. Monitoring

- **Every run** calls the notification hook: `ok` after success (the message includes the SHA-256 of the backup's manifest or object list: keep these messages, they are an independent record of what each backup was), `warn` when a file backup found a database key without a stored file, `fail` with the failing step otherwise. A failing run always exits non-zero.
- **Heartbeat.** The example hook calls a heartbeat address after each good run. Configure the monitoring service to alert when the database heartbeat is missing for more than 13 hours or the file heartbeat for more than 26 hours. This also catches a server that is down, where no hook can run.
- **Hourly age check** (`constructos-backup-check.timer`): alerts when the last good database backup is older than `MAX_DB_AGE_HOURS` (13) or the last good file backup older than `MAX_FILES_AGE_HOURS` (26).
- **Independent check**, daily from another machine with a read/list key: `node check-backup.js remote`. Exit code 0 good, 1 warning, 2 critical. It confirms that the newest backups are in the backup storage and complete, so it does not depend on the backup server reporting about itself.
- `journalctl -u 'constructos-backup-*'` shows every run.

## 7. Restore

Restore always goes into a **new, empty** database and a **new, empty** bucket. The tools never drop, clean or overwrite anything, and they refuse a target when:

- it is listed in `LIVE_DATABASES` / `LIVE_STORAGE` (these lists must be filled in, or nothing runs);
- it is the database the backup was taken from, recognised by the database server's own identity (its system identifier from `pg_control_system()`), not only by its address. Where the provider does not let the restoring account execute `pg_control_system()`, the tool reports the identity as unavailable; the other refusals still apply, `--any-name` is refused, and before confirming, run `SELECT current_database(), inet_server_addr(), inet_server_port();` on both the live database and the target and check by hand that they differ. On a managed PostgreSQL service, confirm at the first restore test whether the identity is available (for DigitalOcean Managed PostgreSQL this is not yet checked);
- it is the bucket the backup was taken from or the backup storage (compared by endpoint and bucket name);
- it already contains tables, types, functions or objects;
- `--confirm-target` does not repeat exactly the target the tool shows;
- its name does not contain `restore` or `drill`, unless `--any-name` is given — which is accepted for a database only on a different database server than the source.

For a database, a restore can never change existing data even if every name check were passed: the target must be empty, and the restore runs in one transaction without dropping anything, so it fails on the first table that already exists. For files, the only hard barrier is that the target bucket must be empty: names are compared as written, so the same bucket reached through another endpoint name is not recognised. A live bucket that has been emptied can therefore be restored into — which is also exactly what a recovery of a lost bucket does. Read the target the tool prints before confirming.

Work on a trusted machine, not on the backup server.

1. **Prepare.**
   - Create the new database (for example a new managed database project, or `constructos_restore` on a test server) and a new bucket (for example `constructos-restore`). On a managed provider that publishes tables through a data API by default, turn that off for the new database before restoring.
   - Copy `restore.env.example`, fill it in, mode 600. Put the private key into a private place for the duration of the restore (for example `/run/user/<uid>/`), and the target database into the service file under a name of its own.
2. **Choose the backup.** List the backup storage (`db/daily/`, `db/weekly/`, `db/monthly/`); a backup counts only when its `.manifest.json` exists. `latest` picks the newest. Each success notification records the backup's manifest SHA-256, and the restore prints the same hash: for a real recovery, check that they match. If the backup server may have been compromised, choose a backup made before that time.
3. **Look first.** Run without `--confirm-target`: the tool prints the backup and the target and stops.
   ```sh
   bash ops/backup/restore-db.sh --config restore.env --target-service restore_target \
     --out ~/restore-db-1 --backup daily/<stamp>
   ```
4. **Restore the database.** Repeat with `--confirm-target <host:port/database>` exactly as printed. It downloads the backup, checks every checksum before and after decryption, and restores in a single transaction: if anything fails, the target stays empty.
5. **Restore the files** from the first file backup made after that database backup:
   ```sh
   bash ops/backup/restore-files.sh --config restore.env --out ~/restore-files-1 \
     --after daily/<stamp>                              # shows the target and stops
   bash ops/backup/restore-files.sh --config restore.env --out ~/restore-files-2 \
     --after daily/<stamp> --confirm-target s3:<host>/<bucket>
   ```
   Each file is checked against its SHA-256 after decryption and written with its original content type.
6. **Verify** (read-only):
   ```sh
   node ops/backup/verify-restore.js --config restore.env --target-service restore_target \
     --expected ~/restore-db-1/fingerprint.tsv \
     --files-manifest ~/restore-files-2/files-manifest.json --out ~/verify-1
   ```
   It must end with `VERIFICATION PASSED`. It checks:
   - every table: row count and content hash equal to the moment of the backup;
   - the structure: columns, constraints, indexes, enum values, views, triggers and row-level security, and every sequence;
   - companies, users, projects and sites are present and not empty; roles and permissions (user roles, finance access, project memberships, consultant and worker assignments), attendance, labour, deliveries, inventory, finance, audit logs, file metadata and the migration history are each compared;
   - business figures a person can recognise (users per role, attendance per status, labour hours, invoice and payment totals per currency, newest audit entry), printed for review, and compared with the source when `--source-service` is used on a source nobody is changing;
   - every file key in the restored database (found by column name, inside JSON documents too) exists in the restored storage, with the size and checksum recorded in the database and in the manifest.
   A file deleted by a user between the database backup and the file backup can show as missing: take it from an earlier file backup with `--backup <stamp>` into another new directory.
7. **Clean up.** Delete the `--out` directories (they contain readable data) and the private key copy.

### Real recovery

After steps 1–6 succeed:

1. Stop the API, so nothing is written to the old database meanwhile.
2. Point the API's `DATABASE_URL` and the `S3_*` settings at the restored database and bucket (the application's own database role needs the usual rights on the restored tables), and deploy. Do not run the demo seed.
3. Set new values for `JWT_SECRET` and `JWT_REFRESH_SECRET`, so that every user signs in again.
4. Run the smoke tests of [DEPLOYMENT.md](DEPLOYMENT.md#smoke-tests).
5. Tell users which period of work has to be entered again: everything after the time of the backup.
6. Point the backup server at the new database and bucket, and run both backups at once.
7. Record the incident: what failed, which backup was restored, the measured recovery time, the checks that passed.

## 8. Retention

| Kind | Kept |
|---|---|
| Database, `db/daily/` | 14 days |
| Database, `db/weekly/` (first backup of each ISO week) | 35 days |
| Database, `db/monthly/` (first backup of each month) | 366 days |
| File backups | Every file backup of the last 14 days, one per week for 35 days, one per month for 366 days; each file copy as long as one of these needs it |

The three newest complete backups of each kind are always kept, and nothing younger than 7 days is removed. Run from a trusted machine, weekly:

```sh
node ops/backup/prune-backups.js                                       # shows what would be removed
node ops/backup/prune-backups.js --apply --confirm-storage s3:<host>/<bucket>
```

The periods can be changed with `KEEP_DAILY_DAYS`, `KEEP_WEEKLY_DAYS` and `KEEP_MONTHLY_DAYS`. Agree the periods with the data retention policy before the commercial launch.

### Deleted data and backups

When a company's data is deleted at its request, the deletion applies to the live database and the live bucket. Copies of that data remain in the encrypted backups until those backups expire: up to 14 days in daily, 35 days in weekly and 366 days in monthly database backups, and file copies for as long as one of these backups needs them, plus up to 7 days before removal and the 30 days for which the backup storage keeps earlier versions. That is at most about 13 months after the deletion. Backups are not edited to remove single records. Nobody can read them without the private key, and they are used only to restore the system. If a backup made before a deletion is ever restored, repeat every deletion made since that backup's time, from the record kept of each deletion, before the restored system is used again.

## 9. Restore tests

| When | What |
|---|---|
| Before the first real use | Full restore (§7 steps 1–7) from the real backup storage into new targets, with the real providers. |
| Every quarter, and after any change to the backup set-up or a provider | The same. |
| Monthly | `check-backup.js remote`, and a restore of the newest database backup into a new database with verification. |

Record each test: date, backup used, who ran it, the times of each step, the verification result, problems found.

## 10. Rehearsal and tests

- `node ops/backup/test/syntax.js` checks the syntax of every script.
- `node --test ops/backup/test/unit.test.js` runs the unit tests (in a checkout with the repository's packages installed): request signing (against the AWS published examples and, in the storage tests, against the AWS SDK's own signer), storage access with a write-only key, the restore refusals, retention, the age check, and the failure notification.
- `ops/backup/test/rehearse.js` runs everything end to end on two throwaway local databases and an in-memory S3-compatible service: backup while rows are being written, encryption, a restore refused for each of the reasons in §7, restore, verification, and deliberate damage (deleted rows, a changed amount, a changed permission, a dropped index, a removed file, a file with one changed bit) that the verification must report. See the first lines of the file for how to start it.
